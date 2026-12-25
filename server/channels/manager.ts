/**
 * 渠道管理器 —— 按 `botId + platform` 管理通道的生命周期与消息投递。
 *
 * 边界：
 *   - **一个 Bot 可以配多条渠道**（每个平台一条，各自启停）；不设全局注册表、
 *     不做跨 Bot 路由、不设默认 Bot。
 *   - **渠道不感知 pi / AgentSession**：只做「平台事件 → 入站消息」和
 *     「回合结果 → 平台回复」两件事。
 *   - 渠道与 UI **共用同一条会话**（每 Bot 一条）—— 所以这里不做 chat→session 映射。
 *
 * 幂等：平台可能重投同一事件，通道只能做进程内去重；跨重启的去重靠
 * **从 session 文件重建** —— `custom_message.details.platformEventId` 是唯一真相。
 *
 * 准入（v1 所有平台一致）：单聊 + 白名单，**白名单为空 = 拒绝所有人**。
 * 这条检查放在 manager 层（而不是具体通道实现里），保证准入策略不依赖某个平台的 SDK 行为。
 */
import { BotRegistry } from "../bots/registry.ts";
import { EventBus } from "../events/bus.ts";
import { SessionIndex } from "../storage/index.ts";
import { ensureDir, paths, readJsonFile, writeJsonFile } from "../paths.ts";
import { uploads, UploadService } from "../storage/uploads.ts";
import type { ChannelState, MessageSource, Turn } from "../protocol/types.ts";
import {
  deleteAllChannelConfigs,
  isConfigured,
  readChannelConfig,
  writeChannelConfig,
  type ChannelConfigPatch,
} from "./config.ts";
import { DingTalkChannel } from "./dingtalkChannel.ts";
import { DiscordChannel } from "./discordChannel.ts";
import { FeishuChannel } from "./feishuChannel.ts";
import { MattermostChannel } from "./mattermostChannel.ts";
import { isPlatformId, PLATFORM_IDS, PLATFORMS, type PlatformId } from "./platforms.ts";
import { SlackChannel } from "./slackChannel.ts";
import { TelegramChannel } from "./telegramChannel.ts";
import type { SendMessageInput, SendMessageResult } from "./tool.ts";
import type {
  ChannelConfig,
  ChannelHandlers,
  ChannelLike,
  ChannelView,
  InboundMessage,
  SchedulerLike,
} from "./types.ts";

/** 渠道 id（历史常量：默认平台仍是飞书）。 */
export const FEISHU_CHANNEL_ID = "feishu";

/** 每个平台最多记多少个见过的会话（防止无界增长）。 */
const MAX_KNOWN_CHATS = 50;

/** 出站投递上下文。 */
type PendingDelivery = {
  botId: string;
  platform: PlatformId;
  chatId: string;
  /**
   * 回复到哪条消息。
   * 定时任务的结果**不挂**在旧消息下 → 这个字段为空（结果作为新消息发到会话）。
   */
  replyTo?: string;
};

export type ChannelManagerOptions = {
  bots: BotRegistry;
  scheduler: SchedulerLike;
  index: SessionIndex;
  bus: EventBus;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  /**
   * 入站附件落盘用的服务（默认全局 `uploads`）。
   *
   * 可注入是为了可测 —— 测试不能往真实工作目录写文件。
   */
  attachments?: UploadService;
  /**
   * 通道工厂（测试注入假通道用）。
   * 默认按 `config.platform` 创建对应平台的真实通道。
   */
  createChannel?: (botId: string, config: ChannelConfig, handlers: ChannelHandlers) => ChannelLike;
};

/** `botId + platform` → Map 键。 */
function channelKey(botId: string, platform: PlatformId): string {
  return `${botId}:${platform}`;
}

export class ChannelManager {
  #bots: BotRegistry;
  #scheduler: SchedulerLike;
  #index: SessionIndex;
  #bus: EventBus;
  #log: (level: "info" | "warn" | "error", message: string) => void;
  #createChannel: NonNullable<ChannelManagerOptions["createChannel"]>;
  /** 入站附件落盘（默认写 Bot 工作目录）。 */
  readonly #uploads: UploadService;
  /** `botId:platform` → 已建立的通道 */
  readonly #channels = new Map<string, ChannelLike>();
  /** turnId → 出站投递上下文 */
  readonly #pending = new Map<string, PendingDelivery>();
  /** `botId:platform` → 已处理过的平台事件 id（跨重启重建） */
  readonly #seen = new Map<string, Set<string>>();
  /** botId → 最近一次入站所在的会话（定时任务创建时的投递目标） */
  readonly #lastChat = new Map<string, { channelId: string; chatId: string }>();
  /** `botId:platform` → 见过的会话 id（出站目标校验用） */
  readonly #knownChats = new Map<string, Map<string, number>>();

  constructor(opts: ChannelManagerOptions) {
    this.#bots = opts.bots;
    this.#scheduler = opts.scheduler;
    this.#index = opts.index;
    this.#bus = opts.bus;
    this.#log = opts.log ?? (() => {});
    this.#uploads = opts.attachments ?? uploads;
    this.#createChannel = opts.createChannel ?? ((_botId, config, handlers) => createChannel(config, handlers));
  }

  // ── 生命周期 ────────────────────────────────────────────────────────

  /** 启动所有已配置且启用的通道（服务启动时调用）。 */
  async startAll(): Promise<void> {
    for (const bot of this.#bots.list()) {
      for (const platform of PLATFORM_IDS) {
        const config = readChannelConfig(bot.id, platform);
        if (!config?.enabled) continue;
        try {
          await this.start(bot.id, platform);
        } catch (err) {
          this.#log("error", `Bot ${bot.name} 的${PLATFORMS[platform].label}通道启动失败：${errText(err)}`);
        }
      }
    }
  }

  /** 启动某 Bot 某平台的通道。 */
  async start(botId: string, platform: PlatformId = FEISHU_CHANNEL_ID): Promise<void> {
    const key = channelKey(botId, platform);
    if (this.#channels.has(key)) return;

    const label = PLATFORMS[platform].label;
    const config = readChannelConfig(botId, platform);
    if (!config) throw new Error(`Bot ${botId} 未配置${label}渠道`);
    if (!config.enabled) {
      this.#publishBotChannels(botId);
      return;
    }
    if (!isConfigured(config)) {
      this.#publishBotChannels(botId);
      throw new Error(`Bot ${botId} 的${label}渠道凭证不完整`);
    }
    // 安全默认：白名单为空 = 拒绝所有人。
    if (config.allowedUsers.length === 0) {
      this.#publishBotChannels(botId);
      throw new Error(`${label}单聊白名单为空，拒绝所有用户`);
    }

    // 跨重启去重：从 session 文件重建已处理过的平台事件 id。
    this.#seen.set(key, this.#rebuildSeen(botId));
    this.#seedKnownChats(botId, platform);

    const channel = this.#createChannel(botId, config, {
      onMessage: (msg) => this.handleInbound(botId, msg, platform),
      onState: () => this.#onChannelState(botId),
      log: (level, message) => this.#log(level, `[${botId}/${platform}] ${message}`),
    });
    this.#channels.set(key, channel);
    try {
      await channel.connect();
    } catch (err) {
      this.#channels.delete(key);
      this.#publishBotChannels(botId);
      throw err;
    }
  }

  /** 停止某 Bot 某平台的通道。 */
  async stop(botId: string, platform: PlatformId = FEISHU_CHANNEL_ID): Promise<void> {
    const key = channelKey(botId, platform);
    const channel = this.#channels.get(key);
    if (!channel) return;
    this.#channels.delete(key);
    await channel.disconnect();
    this.#publishBotChannels(botId);
  }

  /** 停止某 Bot 的全部通道。 */
  async stopAll(botId: string): Promise<void> {
    for (const platform of PLATFORM_IDS) {
      await this.stop(botId, platform);
    }
  }

  /** 停止全部通道（服务关闭时调用）。 */
  async disposeAll(): Promise<void> {
    for (const key of [...this.#channels.keys()]) {
      const [botId, platform] = splitKey(key);
      await this.stop(botId, platform);
    }
  }

  /** Bot 被删除时清理通道与凭证。 */
  async remove(botId: string): Promise<void> {
    await this.stopAll(botId);
    deleteAllChannelConfigs(botId);
    for (const platform of PLATFORM_IDS) {
      const key = channelKey(botId, platform);
      this.#seen.delete(key);
      this.#knownChats.delete(key);
    }
    this.#lastChat.delete(botId);
  }

  // ── 配置 ────────────────────────────────────────────────────────────

  /** 写入渠道配置（凭证 / 白名单 / 启停变了就重启通道）。 */
  async configure(
    botId: string,
    platform: PlatformId,
    patch: ChannelConfigPatch,
  ): Promise<ChannelView> {
    const before = readChannelConfig(botId, platform);
    const after = writeChannelConfig(botId, platform, patch);
    const needRestart =
      !before ||
      before.enabled !== after.enabled ||
      before.allowedUsers.join(",") !== after.allowedUsers.join(",") ||
      JSON.stringify(before.credentials) !== JSON.stringify(after.credentials);
    if (needRestart) {
      await this.stop(botId, platform);
      if (after.enabled) {
        try {
          await this.start(botId, platform);
        } catch (err) {
          this.#log("warn", `Bot ${botId} 的${PLATFORMS[platform].label}通道重启失败：${errText(err)}`);
        }
      }
    }
    this.#publishBotChannels(botId);
    return this.view(botId, platform);
  }

  /** 启用 / 停用渠道。 */
  async setEnabled(botId: string, platform: PlatformId, enabled: boolean): Promise<ChannelView> {
    const config = readChannelConfig(botId, platform);
    if (!config) throw new Error(`Bot ${botId} 未配置${PLATFORMS[platform].label}渠道`);
    return this.configure(botId, platform, { enabled });
  }

  /** 某平台某 Bot 的渠道视图（不含密钥）。 */
  view(botId: string, platform: PlatformId = FEISHU_CHANNEL_ID): ChannelView {
    const spec = PLATFORMS[platform];
    const config = readChannelConfig(botId, platform);
    const channel = this.#channels.get(channelKey(botId, platform));
    return {
      platform,
      label: spec.label,
      blurb: spec.blurb,
      state: channel?.state ?? "disconnected",
      enabled: config?.enabled ?? false,
      configured: isConfigured(config),
      fields: spec.fields.map((f) => {
        const value = config?.credentials[f.key] ?? "";
        return f.secret ? { ...f, set: value !== "" } : { ...f, value };
      }),
      allowedUsers: config?.allowedUsers ?? [],
      allowlistLabel: spec.allowlistLabel,
      allowlistHint: spec.allowlistHint,
      allowlistPlaceholder: spec.allowlistPlaceholder,
      setup: spec.setup,
      dmMode: "allowlist",
      ...(channel?.detail ? { detail: channel.detail } : {}),
    };
  }

  /** 该 Bot 的全部平台视图（含未配置的，前端据此渲染平台列表）。 */
  views(botId: string): ChannelView[] {
    return PLATFORM_IDS.map((platform) => this.view(botId, platform));
  }

  /**
   * 测试连接。
   *
   * 通道在跑 → 直接报状态；没跑 → 用**临时通道**做一次凭证自检
   * （不建长连接），这样「填完凭证点测试」也能立刻知道对不对。
   */
  async test(
    botId: string,
    platform: PlatformId = FEISHU_CHANNEL_ID,
  ): Promise<{ state: ChannelState; detail?: string; verified?: boolean }> {
    const label = PLATFORMS[platform].label;
    const running = this.#channels.get(channelKey(botId, platform));
    if (running) {
      return { state: running.state, ...(running.detail ? { detail: running.detail } : {}) };
    }

    const config = readChannelConfig(botId, platform);
    if (!config) return { state: "disconnected", detail: `未配置${label}凭证` };
    if (!config.enabled) return { state: "disconnected", detail: "渠道已停用" };
    if (!isConfigured(config)) return { state: "disconnected", detail: "凭证不完整" };

    let temp: ChannelLike | undefined;
    try {
      temp = this.#createChannel(botId, config, {
        onMessage: () => undefined,
        onState: () => undefined,
        log: () => undefined,
      });
      if (!temp.verify) {
        return { state: "disconnected", detail: "通道未运行（启用后自动连接）" };
      }
      const info = await temp.verify();
      return {
        state: "disconnected",
        detail: `凭证有效${info ? `：${info}` : ""}（通道未运行）`,
        verified: true,
      };
    } catch (err) {
      return { state: "disconnected", detail: `凭证无效：${errText(err)}`, verified: false };
    } finally {
      await temp?.disconnect().catch(() => undefined);
    }
  }

  // ── 来源标注 ────────────────────────────────────────────────────────

  /**
   * 生成渠道消息的来源标注：`[<前缀> · <发送者>]`。
   *
   * 前缀取 Bot 配置的 `channelSourceLabel`（缺省 = 平台显示名）；
   * 置空字符串则**关闭**来源标注（返回 undefined）。
   */
  formatSourceLabel(botId: string, source: MessageSource): string | undefined {
    if (source.kind !== "channel") return undefined;
    let prefix = isPlatformId(source.channelId)
      ? PLATFORMS[source.channelId].label
      : (source.channelName ?? "渠道");
    try {
      const bot = this.#bots.get(botId);
      if (bot.channelSourceLabel !== undefined) prefix = bot.channelSourceLabel;
    } catch {
      // Bot 可能已删除 —— 用默认前缀
    }
    if (!prefix) return undefined;
    const sender = source.senderName?.trim();
    return sender ? `[${prefix} · ${sender}]` : `[${prefix}]`;
  }

  // ── 入站 ────────────────────────────────────────────────────────────

  /**
   * 入站消息处理（平台事件 → 回合）。
   *
   * 公开是为了让测试与验收脚本能直接驱动这条路径，
   * 不必真的连上平台。
   */
  async handleInbound(
    botId: string,
    msg: InboundMessage,
    platform: PlatformId = FEISHU_CHANNEL_ID,
  ): Promise<void> {
    const key = channelKey(botId, platform);
    const seen = this.#seen.get(key) ?? new Set<string>();
    this.#seen.set(key, seen);
    if (seen.has(msg.platformEventId)) {
      this.#log("info", `[${botId}/${platform}] 重复事件已忽略：${msg.platformEventId}`);
      return;
    }
    // 先标记再提交 —— 防止同事件并发进来跑两次模型。
    seen.add(msg.platformEventId);

    const source: MessageSource = {
      kind: "channel",
      channelId: platform,
      channelName: PLATFORMS[platform].label,
      senderName: msg.senderName,
    };

    // 记下当前会话：定时任务创建时用它绑定投递目标（结果回到这个会话）。
    this.#lastChat.set(botId, { channelId: platform, chatId: msg.chatId });
    this.#rememberChat(botId, platform, msg.chatId);
    this.#noteKnownChat(botId, platform, msg.chatId);

    try {
      const result = await this.#scheduler.submit("channel", {
        botId,
        text: this.#composeInboundText(botId, msg, platform),
        source,
        platformEventId: msg.platformEventId,
      });

      const channel = this.#channels.get(key);

      // 命令（内置 `/model` / pi 扩展命令）不建回合 → 没有 assistant 消息可回传，
      // 得直接作答；否则会落到下面的 markProcessing，给用户留一个永远不结束的
      // 「处理中」表情。
      if (result.command) {
        if (result.reply) {
          await channel?.send(msg.chatId, result.reply, msg.messageId);
        }
        return;
      }

      if (result.disposition === "steer") {
        // 插进了当前回合：回复随**当前那一轮**回去。
        // 别覆盖当前回合已有的投递目标（那会把答复发去别的会话）。
        if (!this.#pending.has(result.turnId)) {
          this.#pending.set(result.turnId, {
            botId,
            platform,
            chatId: msg.chatId,
            replyTo: msg.messageId,
          });
        }
        // 回执：用户得知道这句话没丢、也不用等下一轮
        await channel?.send(
          msg.chatId,
          "✅ 已插入当前任务（模型会在本轮里看到它）",
          msg.messageId,
        );
        return;
      }

      this.#pending.set(result.turnId, {
        botId,
        platform,
        chatId: msg.chatId,
        replyTo: msg.messageId,
      });

      if (result.queued) {
        // 排下一轮：回执说明「会处理的，但得等当前任务做完」
        await channel?.send(msg.chatId, "⏳ 已排队，当前任务完成后处理", msg.messageId);
        return;
      }

      // 排队时也要让用户知道「已收到」—— 平台侧先给个处理中标记。
      await channel?.markProcessing?.(msg.messageId);
    } catch (err) {
      this.#log("error", `[${botId}/${platform}] 渠道消息提交失败：${errText(err)}`);
      const channel = this.#channels.get(key);
      await channel?.send(msg.chatId, `⚠️ 无法处理你的消息：${errText(err)}`, msg.messageId);
    }
  }

  /**
   * 把入站附件落盘，并拼出交给模型的文本。
   *
   * 图片 / 文件 / 语音一律**先落盘再给路径**（不转 base64 进上下文）：
   * 截图内联会长期占上下文，而工作目录里的文件模型随时能 `read`。
   *
   * 落点固定为 `工作目录/channels/<平台id>/` —— 不污染工作目录根：
   * 聊天发来的截图不该混在用户的代码文件中间，归一个子目录里好找也好清。
   *
   * 单个附件落盘失败**不废掉整条消息** —— 在清单里如实标一句
   * 「保存失败」，用户和模型都能看到发生了什么（静默丢弃更难排查）。
   */
  #composeInboundText(botId: string, msg: InboundMessage, platform: PlatformId): string {
    const lines: string[] = [];
    for (const att of msg.attachments ?? []) {
      const label = `${att.fileName}（${att.mimeType ?? "未知类型"}，${formatBytes(att.bytes.length)}）`;
      try {
        const saved = this.#uploads.save(
          botId,
          {
            name: att.fileName,
            ...(att.mimeType ? { mimeType: att.mimeType } : {}),
            bytes: att.bytes,
          },
          { subdir: `channels/${platform}` },
        );
        const filePath = this.#uploads.pathOf(botId, saved.ref);
        if (!filePath) throw new Error("落盘后找不到文件路径");
        lines.push(
          `- ${saved.name}（${saved.mimeType ?? "未知类型"}，${formatBytes(saved.size)}）：${filePath}`,
        );
      } catch (err) {
        this.#log("warn", `[${botId}] 入站附件落盘失败（${att.fileName}）：${errText(err)}`);
        lines.push(`- ${label}：保存失败（${errText(err)}）`);
      }
    }

    const parts: string[] = [];
    if (msg.text.trim()) parts.push(msg.text);
    if (lines.length > 0) {
      parts.push(
        `你收到了以下附件，已保存到工作目录的 channels/${platform}/ 下，需要时用 read 工具按路径读取：\n${lines.join("\n")}`,
      );
    }
    return parts.join("\n\n");
  }

  // ── 出站 ────────────────────────────────────────────────────────────

  /**
   * 主动发消息（`amicrew_message` 工具的落地实现）。
   *
   * 与 `handleTurnFinished` 的区别：这里没有回合，是 Bot 自己决定说话。
   *
   * **目标空间被钉死**：只允许发到「本 Bot 白名单内的用户」或「本 Bot 见过的会话」。
   * 渠道是单聊 + allowlist，若出站允许任意 chat_id，一次提示词注入就能把
   * 上下文甩进陌生会话 —— 这条不能放开。
   *
   * 目标写法：
   *   - 缺省 = 本 Bot 最近一次入站所在的会话；
   *   - `ou_*` / `oc_*` = 飞书的白名单用户 / 本 Bot 会话（历史写法）；
   *   - `<平台>:<会话id>` = 指定平台的会话（必须是本 Bot 见过的会话）。
   */
  async sendMessage(botId: string, input: SendMessageInput): Promise<SendMessageResult> {
    const text = input.text?.trim();
    if (!text) throw new Error("消息正文不能为空");

    const to = input.to?.trim();
    let platform: PlatformId;
    let target: string;
    let targetKind: "chat" | "open_id" = "chat";
    let usedDefaultTarget = false;

    if (!to) {
      const chat = this.resolveChat(botId);
      if (!chat) {
        // 把「完全没配」和「配了但还没聊过」分开说 —— 排查时一眼看出差在哪。
        const configured = PLATFORM_IDS.filter((p) => readChannelConfig(botId, p));
        if (configured.length === 0) {
          throw new Error(`Bot ${botId} 未配置消息渠道（没有渠道凭证）——无法主动发消息`);
        }
        if (!configured.some((p) => readChannelConfig(botId, p)?.enabled)) {
          throw new Error(`Bot ${botId} 的渠道已停用——无法主动发消息`);
        }
        throw new Error(
          "本 Bot 还没有可用的会话 —— 先在渠道里给它发一条消息，或用 to 指定白名单内的用户",
        );
      }
      platform = isPlatformId(chat.channelId) ? chat.channelId : FEISHU_CHANNEL_ID;
      target = chat.chatId;
      usedDefaultTarget = true;
    } else if (to.startsWith("ou_")) {
      platform = "feishu";
      target = to;
      targetKind = "open_id";
      const config = readChannelConfig(botId, platform);
      if (!config?.allowedUsers.includes(to)) {
        throw new Error(`open_id ${to} 不在本 Bot 的飞书白名单内，拒绝发送`);
      }
    } else if (to.startsWith("oc_")) {
      platform = "feishu";
      target = to;
      if (!this.#isKnownChat(botId, platform, to)) {
        throw new Error(`会话 ${to} 不是本 Bot 的会话，拒绝发送（只允许本 Bot 最近会话或白名单用户）`);
      }
    } else if (to.includes(":")) {
      const idx = to.indexOf(":");
      const platformId = to.slice(0, idx);
      const chatId = to.slice(idx + 1);
      if (!isPlatformId(platformId) || !chatId) {
        throw new Error(`无法识别的目标「${to}」：平台部分需要是 ${PLATFORM_IDS.join(" / ")}`);
      }
      platform = platformId;
      target = chatId;
      if (!this.#isKnownChat(botId, platform, chatId)) {
        throw new Error(
          `会话 ${chatId} 不是本 Bot 在${PLATFORMS[platform].label}上见过的会话，拒绝发送`,
        );
      }
    } else {
      throw new Error(
        `无法识别的目标「${to}」：需要 ou_ / oc_ 开头的飞书 id，或「平台:会话id」（如 telegram:123456）`,
      );
    }

    const label = PLATFORMS[platform].label;
    const config = readChannelConfig(botId, platform);
    if (!config) throw new Error(`Bot ${botId} 未配置消息渠道（没有${label}凭证）——无法主动发消息`);
    if (!config.enabled) throw new Error(`Bot ${botId} 的${label}渠道已停用——无法主动发消息`);

    // 通道可能没跑起来（Bot 是服务启动后新建的，或上次建连失败）—— 就地拉起。
    const key = channelKey(botId, platform);
    let channel = this.#channels.get(key);
    if (!channel) {
      await this.start(botId, platform);
      channel = this.#channels.get(key);
      if (!channel) throw new Error(`Bot ${botId} 的${label}通道未能启动`);
    }

    await channel.send(target, text);

    return {
      channelId: platform,
      target,
      targetKind,
      usedDefaultTarget,
      textLength: text.length,
    };
  }

  /**
   * 登记一个回合的出站投递目标。
   *
   * 由 TurnScheduler 在回合**启动前**调用 —— 回合有可能在 submit 返回前就结束
   * （模型立即报错等边界），晚一步登记就会丢投递。
   *
   * 定时任务走这条路径：结果作为**新消息**发到会话（replyTo 留空），
   * 不挂在创建任务时那条可能已经过去很久的旧消息下。
   */
  registerDelivery(
    turnId: string,
    target: { botId: string; chatId: string; channelId?: string; replyTo?: string },
  ): void {
    const platform = this.#resolveDeliveryPlatform(target.botId, target.chatId, target.channelId);
    if (!platform) {
      // 认不出平台就不登记 —— 宁可结果留在会话里，也不能投到别的平台去。
      this.#log("warn", `[${target.botId}] 认不出投递平台（chat=${target.chatId}），本轮结果只留在会话里`);
      return;
    }
    this.#pending.set(turnId, {
      botId: target.botId,
      platform,
      chatId: target.chatId,
      ...(target.replyTo ? { replyTo: target.replyTo } : {}),
    });
  }

  /**
   * 取某 Bot 最近一次入站所在的会话。
   *
   * 定时任务创建时用它绑定投递目标 —— 用户在渠道里建的任务，
   * 结果要回到那个会话。从界面建的任务没有会话 → 返回 undefined（结果只在界面可见）。
   *
   * **内存优先，落盘兜底**：进程刚重启时内存里没有，
   * 但磁盘上还有上一次记的（重启通知就靠它回到渠道）。
   */
  resolveChat(botId: string): { channelId: string; chatId: string } | undefined {
    const cached = this.#lastChat.get(botId);
    if (cached) return cached;
    const persisted = readJsonFile<{ channel_id: string; chat_id: string }>(paths.lastChatFile(botId));
    if (!persisted?.chat_id) return undefined;
    return { channelId: persisted.channel_id || FEISHU_CHANNEL_ID, chatId: persisted.chat_id };
  }

  /** 把「上次在哪个会话」落盘（失败不影响主流程）。 */
  #rememberChat(botId: string, platform: PlatformId, chatId: string): void {
    try {
      ensureDir(paths.botDir(botId));
      writeJsonFile(paths.lastChatFile(botId), {
        channel_id: platform,
        chat_id: chatId,
        updated_at: Date.now(),
      });
    } catch {
      /* ignore */
    }
  }

  /** 记一个见过的会话（出站目标校验用；满了就丢最久没用的）。 */
  #noteKnownChat(botId: string, platform: PlatformId, chatId: string): void {
    const key = channelKey(botId, platform);
    const map = this.#knownChats.get(key) ?? new Map<string, number>();
    this.#knownChats.set(key, map);
    map.delete(chatId);
    map.set(chatId, Date.now());
    while (map.size > MAX_KNOWN_CHATS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  /** 进程刚起来时，用落盘的「最近会话」把已知会话补上。 */
  #seedKnownChats(botId: string, platform: PlatformId): void {
    const persisted = readJsonFile<{ channel_id: string; chat_id: string }>(paths.lastChatFile(botId));
    if (persisted?.chat_id && (persisted.channel_id || FEISHU_CHANNEL_ID) === platform) {
      this.#noteKnownChat(botId, platform, persisted.chat_id);
    }
  }

  #isKnownChat(botId: string, platform: PlatformId, chatId: string): boolean {
    return this.#knownChats.get(channelKey(botId, platform))?.has(chatId) ?? false;
  }

  /**
   * 投递目标属于哪个平台：显式指定 > 见过的会话 > 最近会话 > 唯一在跑的那条通道。
   *
   * 最后一条兜底是为了「只配了一条渠道」的常见情况：会话 id 对不上时
   * 也没必要把结果丢掉（chatId 是显式给的，平台只有一个可选）。
   */
  #resolveDeliveryPlatform(
    botId: string,
    chatId: string,
    channelId?: string,
  ): PlatformId | undefined {
    if (channelId && isPlatformId(channelId)) return channelId;
    for (const platform of PLATFORM_IDS) {
      if (this.#isKnownChat(botId, platform, chatId)) return platform;
    }
    const last = this.resolveChat(botId);
    if (last && last.chatId === chatId && isPlatformId(last.channelId)) return last.channelId;

    const running = PLATFORM_IDS.filter((p) => this.#channels.has(channelKey(botId, p)));
    return running.length === 1 ? running[0] : undefined;
  }

  /**
   * 回合结束 → 投递回渠道。
   *
   * 由 RuntimePool 的回合结束回调驱动（见 server/index.ts 的接线）。
   *
   * 两类来源两种投递：
   *   - 渠道来的回合（#pending 有登记）→ 回到**发起它的那个会话**（带 replyTo）；
   *   - web 里用户说的回合（source.kind === "user"）→ 这个 Bot 接了渠道就**顺带同步一份**
   *     到最近会话（「默认同时向消息渠道发消息」）。定时 / 派发 / 留言 / 重启等系统来源不镜像。
   */
  async handleTurnFinished(turn: Turn, source?: MessageSource): Promise<void> {
    const pending = this.#pending.get(turn.id);
    if (!pending) {
      if (source?.kind === "user") await this.#mirrorTurn(turn);
      return;
    }
    this.#pending.delete(turn.id);

    const channel = this.#channels.get(channelKey(pending.botId, pending.platform));
    if (!channel) return;

    const failed = turn.status === "failed" || turn.status === "aborted";
    // 配额耗尽：提醒用户自己脱身（不会自动重试）
    const resumeHint =
      turn.error?.kind === "quota_exhausted"
        ? "\n（额度已耗尽：请稍后手动重试，或发送 /model 切换模型）"
        : "";
    const body = failed
      ? `⚠️ 回合${turn.status === "failed" ? "失败" : "已中止"}：${turn.error?.message ?? "未知原因"}${resumeHint}`
      : (turn.answer ?? "（无输出）");

    try {
      await channel.send(pending.chatId, body, pending.replyTo);
      // 只有挂在某条消息下时才需要清「处理中」标记
      if (pending.replyTo) {
        await channel.clearProcessing?.(pending.replyTo, failed);
      }
      this.#bus.emit(
        "turn.delivered",
        { turnId: turn.id, channelId: pending.platform, state: "delivered" },
        { botId: pending.botId, turnId: turn.id },
      );
    } catch (err) {
      this.#log("error", `[${pending.botId}/${pending.platform}] 回合结果投递失败：${errText(err)}`);
      this.#bus.emit(
        "turn.delivered",
        {
          turnId: turn.id,
          channelId: pending.platform,
          state: "failed",
          error: errText(err),
        },
        { botId: pending.botId, turnId: turn.id },
      );
    }
  }

  /**
   * web 回合的答复同步到渠道最近会话（不挂 replyTo，作为新消息发）。
   *
   * 只在**有答复**时发：失败 / 中止不是「回复用户」，不往渠道甩报错。
   * 渠道没跑（或这个 Bot 根本没接渠道 → 没有最近会话）就安静跳过。
   */
  async #mirrorTurn(turn: Turn): Promise<void> {
    if (turn.status !== "completed") return;
    const answer = turn.answer?.trim();
    if (!answer) return;
    const chat = this.resolveChat(turn.botId);
    if (!chat || !isPlatformId(chat.channelId)) return;
    const channel = this.#channels.get(channelKey(turn.botId, chat.channelId));
    if (!channel) return;
    try {
      await channel.send(chat.chatId, answer);
    } catch (err) {
      this.#log("warn", `[${turn.botId}/${chat.channelId}] 回合结果同步到渠道失败：${errText(err)}`);
    }
  }

  // ── 内部 ────────────────────────────────────────────────────────────

  /**
   * 从 session 文件重建已处理过的平台事件 id。
   *
   * 真相源是 `custom_message.details.platformEventId`，
   * 不另建去重文件。
   */
  #rebuildSeen(botId: string): Set<string> {
    const seen = new Set<string>();
    try {
      this.#index.rescan();
      for (const session of this.#index.listSessions()) {
        if (session.botId !== botId) continue;
        const q = this.#index.query(botId, session.sessionId, { types: ["custom_message"] });
        for (const entry of q.entries) {
          const details = entry.details as Record<string, unknown> | undefined;
          const pid = details?.platformEventId;
          if (typeof pid === "string" && pid) seen.add(pid);
        }
      }
    } catch (err) {
      this.#log("warn", `[${botId}] 重建渠道去重表失败：${errText(err)}`);
    }
    return seen;
  }

  /** 通道状态变了：把新快照写回 bot.json 并推给界面。 */
  #onChannelState(botId: string): void {
    this.#publishBotChannels(botId);
  }

  /** 把「配了哪些渠道、各自什么状态」同步进 bot.json（界面与派发都读它）。 */
  #publishBotChannels(botId: string): void {
    try {
      const bot = this.#bots.get(botId);
      const channels = this.#snapshotChannels(botId);
      this.#bots.update(botId, { channels });
      this.#bus.emit("bot.status", { botId, status: bot.status, channels }, { botId });
    } catch {
      // Bot 可能已删除 —— 忽略
    }
  }

  #snapshotChannels(
    botId: string,
  ): { platform: PlatformId; enabled: boolean; state: ChannelState }[] {
    const out: { platform: PlatformId; enabled: boolean; state: ChannelState }[] = [];
    for (const platform of PLATFORM_IDS) {
      const config = readChannelConfig(botId, platform);
      if (!config) continue;
      const channel = this.#channels.get(channelKey(botId, platform));
      out.push({
        platform,
        enabled: config.enabled,
        state: channel?.state ?? "disconnected",
      });
    }
    return out;
  }
}

/** 按平台创建真实通道。 */
function createChannel(config: ChannelConfig, handlers: ChannelHandlers): ChannelLike {
  const opts = {
    config,
    onMessage: handlers.onMessage,
    onState: handlers.onState,
    log: handlers.log,
  };
  switch (config.platform) {
    case "feishu":
      return new FeishuChannel(opts);
    case "telegram":
      return new TelegramChannel(opts);
    case "discord":
      return new DiscordChannel(opts);
    case "slack":
      return new SlackChannel(opts);
    case "mattermost":
      return new MattermostChannel(opts);
    case "dingtalk":
      return new DingTalkChannel(opts);
  }
}

/** `botId:platform` → 拆回两部分（botId 本身不含冒号）。 */
function splitKey(key: string): [string, PlatformId] {
  const idx = key.lastIndexOf(":");
  return [key.slice(0, idx), key.slice(idx + 1) as PlatformId];
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** 文件大小（给模型看的清单里用）。 */
function formatBytes(size: number | undefined): string {
  if (!size || size <= 0) return "0 B";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}
