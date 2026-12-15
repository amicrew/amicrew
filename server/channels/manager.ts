/**
 * 渠道管理器 —— 按 Bot 管理飞书通道的生命周期与消息投递。
 *
 * 边界：
 *   - **一个 Bot 一条渠道**：不设全局注册表、不做跨 Bot 路由、不设默认 Bot。
 *   - **渠道不感知 pi / AgentSession**：只做「平台事件 → 入站消息」和
 *     「回合结果 → 平台回复」两件事。
 *   - 飞书单聊与 UI **共用同一条会话**（每 Bot 一条）—— 所以这里不做 chat→session 映射。
 *
 * 幂等：飞书可能重投同一事件，SDK 只能做进程内去重；跨重启的去重靠
 * **从 session 文件重建** —— `custom_message.details.platformEventId` 是唯一真相。
 */
import { BotRegistry } from "../bots/registry.ts";
import { EventBus } from "../events/bus.ts";
import { SessionIndex } from "../storage/index.ts";
import { ensureDir, paths, readJsonFile, writeJsonFile } from "../paths.ts";
import { uploads, UploadService } from "../storage/uploads.ts";
import type { ChannelState, MessageSource, Turn } from "../protocol/types.ts";
import { readFeishuConfig, writeFeishuConfig, deleteFeishuConfig } from "./config.ts";
import { FeishuChannel } from "./feishuChannel.ts";
import type { SendMessageInput, SendMessageResult } from "./tool.ts";
import type {
  ChannelLike,
  ChannelView,
  FeishuConfig,
  InboundMessage,
  SchedulerLike,
} from "./types.ts";

/** 渠道 id（v1 只有飞书，但结构上允许扩展）。 */
export const FEISHU_CHANNEL_ID = "feishu";

/** 出站投递上下文。 */
type PendingDelivery = {
  botId: string;
  chatId: string;
  /**
   * 回复到哪条飞书消息。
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
   * 默认创建真实的飞书长连接通道。
   */
  createChannel?: (
    botId: string,
    config: FeishuConfig,
    handlers: {
      onMessage: (msg: InboundMessage) => void | Promise<void>;
      onState: (state: ChannelState, detail?: string) => void;
      log: (level: "info" | "warn" | "error", message: string) => void;
    },
  ) => ChannelLike;
};

export class ChannelManager {
  #bots: BotRegistry;
  #scheduler: SchedulerLike;
  #index: SessionIndex;
  #bus: EventBus;
  #log: (level: "info" | "warn" | "error", message: string) => void;
  #createChannel: NonNullable<ChannelManagerOptions["createChannel"]>;
  /** 入站附件落盘（默认写 Bot 工作目录）。 */
  readonly #uploads: UploadService;
  /** botId → 已建立的通道 */
  readonly #channels = new Map<string, ChannelLike>();
  /** turnId → 出站投递上下文 */
  readonly #pending = new Map<string, PendingDelivery>();
  /** botId → 已处理过的平台事件 id（跨重启重建） */
  readonly #seen = new Map<string, Set<string>>();
  /** botId → 最近一次入站所在的会话（定时任务创建时的投递目标） */
  readonly #lastChat = new Map<string, { channelId: string; chatId: string }>();

  constructor(opts: ChannelManagerOptions) {
    this.#bots = opts.bots;
    this.#scheduler = opts.scheduler;
    this.#index = opts.index;
    this.#bus = opts.bus;
    this.#log = opts.log ?? (() => {});
    this.#uploads = opts.attachments ?? uploads;
    this.#createChannel =
      opts.createChannel ??
      ((_botId, config, handlers) =>
        new FeishuChannel({
          config,
          onMessage: handlers.onMessage,
          onState: handlers.onState,
          log: handlers.log,
        }));
  }

  // ── 生命周期 ────────────────────────────────────────────────────────

  /** 启动所有已配置且启用的通道（服务启动时调用）。 */
  async startAll(): Promise<void> {
    for (const bot of this.#bots.list()) {
      const config = readFeishuConfig(bot.id);
      if (!config?.enabled) continue;
      try {
        await this.start(bot.id);
      } catch (err) {
        this.#log("error", `Bot ${bot.name} 的飞书通道启动失败：${errText(err)}`);
      }
    }
  }

  /** 启动某 Bot 的通道。 */
  async start(botId: string): Promise<void> {
    const existing = this.#channels.get(botId);
    if (existing) return;

    const config = readFeishuConfig(botId);
    if (!config) throw new Error(`Bot ${botId} 未配置飞书渠道`);
    if (!config.enabled) {
      this.#setBotChannelState(botId, "disconnected");
      return;
    }
    // 安全默认：白名单为空 = 拒绝所有人事。
    // 这条检查放在 manager 层（而不是具体通道实现里），
    // 保证「准入策略」不依赖某个 SDK 的行为。
    if (config.allowedUsers.length === 0) {
      this.#setBotChannelState(botId, "disconnected", "白名单为空，已拒绝所有用户");
      throw new Error("飞书单聊白名单为空，拒绝所有用户");
    }

    // 跨重启去重：从 session 文件重建已处理过的平台事件 id。
    this.#seen.set(botId, this.#rebuildSeen(botId));

    const channel = this.#createChannel(botId, config, {
      onMessage: (msg) => this.handleInbound(botId, msg),
      onState: (state, detail) => this.#onChannelState(botId, state, detail),
      log: (level, message) => this.#log(level, `[${botId}] ${message}`),
    });
    this.#channels.set(botId, channel);
    try {
      await channel.connect();
    } catch (err) {
      this.#channels.delete(botId);
      this.#setBotChannelState(botId, "disconnected", errText(err));
      throw err;
    }
  }

  /** 停止某 Bot 的通道。 */
  async stop(botId: string): Promise<void> {
    const channel = this.#channels.get(botId);
    if (!channel) return;
    this.#channels.delete(botId);
    await channel.disconnect();
    this.#setBotChannelState(botId, "disconnected");
  }

  /** 停止全部通道（服务关闭时调用）。 */
  async disposeAll(): Promise<void> {
    for (const botId of [...this.#channels.keys()]) {
      await this.stop(botId);
    }
  }

  /** Bot 被删除时清理通道与凭证。 */
  async remove(botId: string): Promise<void> {
    await this.stop(botId);
    deleteFeishuConfig(botId);
    this.#seen.delete(botId);
  }

  // ── 配置 ────────────────────────────────────────────────────────────

  /** 写入渠道配置。 */
  async configure(
    botId: string,
    patch: Partial<Omit<FeishuConfig, "appSecret">> & { appSecret?: string },
  ): Promise<ChannelView> {
    const before = readFeishuConfig(botId);
    const after = writeFeishuConfig(botId, patch);
    // 白名单或凭证变了 → 必须重启通道才生效。
    const needRestart =
      !before ||
      before.appId !== after.appId ||
      before.appSecret !== after.appSecret ||
      before.enabled !== after.enabled ||
      before.allowedUsers.join(",") !== after.allowedUsers.join(",");
    if (needRestart) {
      await this.stop(botId);
      if (after.enabled) {
        try {
          await this.start(botId);
        } catch (err) {
          this.#log("warn", `Bot ${botId} 通道重启失败：${errText(err)}`);
        }
      }
    }
    return this.view(botId);
  }

  /** 启用 / 停用渠道。 */
  async setEnabled(botId: string, enabled: boolean): Promise<ChannelView> {
    const config = readFeishuConfig(botId);
    if (!config) throw new Error(`Bot ${botId} 未配置飞书渠道`);
    return this.configure(botId, { enabled });
  }

  /** 渠道视图（不含凭证）。 */
  view(botId: string): ChannelView {
    const config = readFeishuConfig(botId);
    const channel = this.#channels.get(botId);
    return {
      platform: "feishu",
      state: channel?.state ?? "disconnected",
      enabled: config?.enabled ?? false,
      hasCredentials: !!config?.appId,
      allowedUsers: config?.allowedUsers ?? [],
      dmMode: "allowlist",
      ...(channel?.detail ? { detail: channel.detail } : {}),
    };
  }

  /** 测试连接：返回当前状态与细节。 */
  async test(botId: string): Promise<{ state: ChannelState; detail?: string }> {
    const channel = this.#channels.get(botId);
    if (!channel) {
      const config = readFeishuConfig(botId);
      if (!config) return { state: "disconnected", detail: "未配置飞书凭证" };
      if (!config.enabled) return { state: "disconnected", detail: "渠道已停用" };
      return { state: "disconnected", detail: "通道未运行" };
    }
    const status = channel.state === "connected" ? "connected" : channel.state;
    return { state: status, ...(channel.detail ? { detail: channel.detail } : {}) };
  }

  // ── 来源标注 ────────────────────────────────────────────────────────

  /**
   * 生成渠道消息的来源标注：`[<前缀> · <发送者>]`。
   *
   * 前缀取 Bot 配置的 `channelSourceLabel`（默认「飞书」）；
   * 置空字符串则**关闭**来源标注（返回 undefined）。
   */
  formatSourceLabel(botId: string, source: MessageSource): string | undefined {
    if (source.kind !== "channel") return undefined;
    let prefix = "飞书";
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
   * 不必真的连上飞书。
   */
  async handleInbound(botId: string, msg: InboundMessage): Promise<void> {
    const seen = this.#seen.get(botId) ?? new Set<string>();
    this.#seen.set(botId, seen);
    if (seen.has(msg.platformEventId)) {
      this.#log("info", `[${botId}] 重复事件已忽略：${msg.platformEventId}`);
      return;
    }
    // 先标记再提交 —— 防止同事件并发进来跑两次模型。
    seen.add(msg.platformEventId);

    const source: MessageSource = {
      kind: "channel",
      channelId: FEISHU_CHANNEL_ID,
      channelName: "飞书",
      senderName: msg.senderName,
    };

    // 记下当前会话：定时任务创建时用它绑定投递目标（结果回到这个会话）。
    this.#lastChat.set(botId, { channelId: FEISHU_CHANNEL_ID, chatId: msg.chatId });
    // 同步落盘 —— 进程重启后内存态就没了（重启通知要回投到飞书）。
    this.#rememberChat(botId, msg.chatId);

    try {
      const result = await this.#scheduler.submit("channel", {
        botId,
        text: this.#composeInboundText(botId, msg),
        source,
        platformEventId: msg.platformEventId,
      });

      const channel = this.#channels.get(botId);

      // 命令（内置 `/model` / pi 扩展命令）不建回合 → 没有 assistant 消息可回传，
      // 得直接作答；否则会落到下面的 markProcessing，给用户留一个永远不结束的
      // 「处理中」表情（这正是实现内置命令前扩展命令在飞书上的表现）。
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
        chatId: msg.chatId,
        replyTo: msg.messageId,
      });

      if (result.queued) {
        // 排下一轮：回执说明「会处理的，但得等当前任务做完」
        await channel?.send(
          msg.chatId,
          "⏳ 已排队，当前任务完成后处理",
          msg.messageId,
        );
        return;
      }

      // 排队时也要让用户知道「已收到」—— 飞书侧先给个处理中表情。
      await channel?.markProcessing(msg.messageId);
    } catch (err) {
      this.#log("error", `[${botId}] 渠道消息提交失败：${errText(err)}`);
      const channel = this.#channels.get(botId);
      await channel?.send(msg.chatId, `⚠️ 无法处理你的消息：${errText(err)}`, msg.messageId);
    }
  }

  /**
   * 把入站附件落盘，并拼出交给模型的文本。
   *
   * 图片 / 文件 / 语音一律**先落盘再给路径**（不转 base64 进上下文）：
   * 截图内联会长期占上下文，而工作目录里的文件模型随时能 `read`。
   *
   * 落点固定为 `工作目录/channels/<渠道id>/` —— 不污染工作目录根：
   * 聊天发来的截图不该混在用户的代码文件中间，归一个子目录里好找也好清。
   *
   * 单个附件落盘失败**不废掉整条消息** —— 在清单里如实标一句
   * 「保存失败」，用户和模型都能看到发生了什么（静默丢弃更难排查）。
   */
  #composeInboundText(botId: string, msg: InboundMessage): string {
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
          { subdir: `channels/${FEISHU_CHANNEL_ID}` },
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
        `你收到了以下附件，已保存到工作目录的 channels/${FEISHU_CHANNEL_ID}/ 下，需要时用 read 工具按路径读取：\n${lines.join("\n")}`,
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
   * **目标空间被钉死**：只允许发到「本 Bot 最近会话」或「白名单内用户的 open_id」。
   * 渠道是单聊 + allowlist，若出站允许任意 chat_id，一次提示词注入就能把
   * 上下文甩进陌生会话 —— 这条不能放开。
   *
   * 未配置渠道 / 渠道停用 → 直接抛错（调用方即工具，如实回报失败）。
   */
  async sendMessage(botId: string, input: SendMessageInput): Promise<SendMessageResult> {
    const text = input.text?.trim();
    if (!text) throw new Error("消息正文不能为空");

    const config = readFeishuConfig(botId);
    if (!config) {
      throw new Error(`Bot ${botId} 未配置消息渠道（没有飞书凭证）——无法主动发消息`);
    }
    if (!config.enabled) {
      throw new Error(`Bot ${botId} 的飞书渠道已停用——无法主动发消息`);
    }

    const chat = this.resolveChat(botId);
    const to = input.to?.trim();
    let target: string;
    let targetKind: "chat" | "open_id";
    let usedDefaultTarget = false;

    if (!to) {
      if (!chat) {
        throw new Error(
          "本 Bot 还没有可用的会话 —— 先在飞书里给它发一条消息，或用 to 指定白名单用户的 open_id",
        );
      }
      target = chat.chatId;
      targetKind = "chat";
      usedDefaultTarget = true;
    } else if (to.startsWith("ou_")) {
      if (!config.allowedUsers.includes(to)) {
        throw new Error(`open_id ${to} 不在本 Bot 的飞书白名单内，拒绝发送`);
      }
      target = to;
      targetKind = "open_id";
    } else if (to.startsWith("oc_")) {
      if (chat?.chatId !== to) {
        throw new Error(
          `会话 ${to} 不是本 Bot 的会话，拒绝发送（只允许本 Bot 最近会话或白名单用户）`,
        );
      }
      target = to;
      targetKind = "chat";
    } else {
      throw new Error(`无法识别的目标「${to}」：需要 oc_ 开头的会话 id 或 ou_ 开头的 open_id`);
    }

    // 通道可能没跑起来（Bot 是服务启动后新建的，或上次建连失败）—— 就地拉起。
    let channel = this.#channels.get(botId);
    if (!channel) {
      await this.start(botId);
      channel = this.#channels.get(botId);
      if (!channel) throw new Error(`Bot ${botId} 的飞书通道未能启动`);
    }

    await channel.send(target, text);

    return {
      channelId: FEISHU_CHANNEL_ID,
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
  registerDelivery(turnId: string, target: { botId: string; chatId: string; replyTo?: string }): void {
    this.#pending.set(turnId, {
      botId: target.botId,
      chatId: target.chatId,
      ...(target.replyTo ? { replyTo: target.replyTo } : {}),
    });
  }

  /**
   * 取某 Bot 最近一次入站所在的会话。
   *
   * 定时任务创建时用它绑定投递目标 —— 用户在飞书里建的任务，
   * 结果要回到那个会话。从界面建的任务没有会话 → 返回 undefined（结果只在界面可见）。
   *
   * **内存优先，落盘兜底**：进程刚重启时内存里没有，
   * 但磁盘上还有上一次记的（重启通知就靠它回到飞书）。
   */
  resolveChat(botId: string): { channelId: string; chatId: string } | undefined {
    const cached = this.#lastChat.get(botId);
    if (cached) return cached;
    const persisted = readJsonFile<{ channel_id: string; chat_id: string }>(paths.lastChatFile(botId));
    if (!persisted?.chat_id) return undefined;
    return { channelId: persisted.channel_id || FEISHU_CHANNEL_ID, chatId: persisted.chat_id };
  }

  /** 把「上次在哪个会话」落盘（失败不影响主流程）。 */
  #rememberChat(botId: string, chatId: string): void {
    try {
      ensureDir(paths.botDir(botId));
      writeJsonFile(paths.lastChatFile(botId), {
        channel_id: FEISHU_CHANNEL_ID,
        chat_id: chatId,
        updated_at: Date.now(),
      });
    } catch {
      /* ignore */
    }
  }

  /**
   * 回合结束 → 投递回飞书。
   *
   * 由 RuntimePool 的回合结束回调驱动（见 server/index.ts 的接线）。
   */
  async handleTurnFinished(turn: Turn): Promise<void> {
    const pending = this.#pending.get(turn.id);
    if (!pending) return;
    this.#pending.delete(turn.id);

    const channel = this.#channels.get(pending.botId);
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
      // 只有挂在某条消息下时才需要清「处理中」表情
      if (pending.replyTo) {
        await channel.clearProcessing(pending.replyTo, failed);
      }
      this.#bus.emit(
        "turn.delivered",
        { turnId: turn.id, channelId: FEISHU_CHANNEL_ID, state: "delivered" },
        { botId: pending.botId, turnId: turn.id },
      );
    } catch (err) {
      this.#log("error", `[${pending.botId}] 回合结果投递失败：${errText(err)}`);
      this.#bus.emit(
        "turn.delivered",
        {
          turnId: turn.id,
          channelId: FEISHU_CHANNEL_ID,
          state: "failed",
          error: errText(err),
        },
        { botId: pending.botId, turnId: turn.id },
      );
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

  #onChannelState(botId: string, state: ChannelState, detail?: string): void {
    this.#setBotChannelState(botId, state, detail);
  }

  #setBotChannelState(botId: string, state: ChannelState, detail?: string): void {
    try {
      const bot = this.#bots.get(botId);
      // enabled 取**渠道配置**而不是旧的 bot.channel ——
      // bot.channel 里的 enabled 是上一次写回的值，刚改完配置时会是陈旧的。
      const config = readFeishuConfig(botId);
      const channel = {
        platform: "feishu" as const,
        enabled: config?.enabled ?? false,
        state,
      };
      this.#bots.update(botId, { channel });
      this.#bus.emit("bot.status", { botId, status: bot.status, channel }, { botId });
    } catch {
      // Bot 可能已删除 —— 忽略
    }
  }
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
