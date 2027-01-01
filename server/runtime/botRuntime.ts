/**
 * BotRuntime —— 每 Bot 一个 pi AgentSession 的封装。
 *
 * 设计要点：
 *   - 复用 pi 的持久化、压缩、技能、工具与扩展钩子，不重造 pi。
 *   - 用户输入统一走 `custom_message` entry（customType = "amicrew.message"）：
 *     content 进 LLM 上下文，details 存结构化来源 —— 单一真相，不做双写。
 *   - 回合元数据走 `custom` entry（customType = "amicrew.turn"），不进 LLM 上下文。
 *
 * 回合触发方式：`appendCustomMessageEntry`（落盘）+ `pi.sendMessage(..., { triggerTurn: true })`
 * （触发模型回合）。前者让输入进入 session 文件成为真相，后者让模型立刻看到它。
 * 两者各司其职，不重复 —— 下一回合 pi 从文件重建上下文时只会看到一次。
 */
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { EventBus } from "../events/bus.ts";
import { log, logError } from "../log.ts";
import fs from "node:fs";
import { paths, ensureDir } from "../paths.ts";
import { effectiveDefaultThinkingLevel } from "../settings.ts";
import { ProtocolError } from "../protocol/errors.ts";
import type { Attachment, Bot, MessageSource, Turn, Usage } from "../protocol/types.ts";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { uploads, resolveAttachments } from "../storage/uploads.ts";
import { TurnRecorder, type TurnContext } from "./eventAdapter.ts";
import { appendTurn } from "../memory/export.ts";
import type { MemoryService } from "../memory/service.ts";
import { createMemoryTool } from "../memory/tool.ts";
import { createHistoryTool } from "../memory/history.ts";
import { createWebsearchTool } from "../websearch/tool.ts";
import type { WebsearchService } from "../websearch/service.ts";
import { createAvatarTool } from "../avatar/tool.ts";
import type { AvatarService } from "../avatar/service.ts";
import type { PendingItem, QueueFeed } from "./queueFeed.ts";
import { reconcilePendingSteer } from "./queueFeed.ts";
import { createAmiCrewExtension } from "./extensions.ts";
import { buildPromptPlan } from "./prompts.ts";
import { getModelRuntime, resolveUsableModel } from "./modelRuntime.ts";
import { readDefaultModel } from "../models/credentials.ts";
import { ensureDefaultModel } from "../models/providers.ts";
import {
  AMICREW_MESSAGE_CUSTOM_TYPE,
  AMICREW_PROMPT_CUSTOM_TYPE,
  AMICREW_STEER_CUSTOM_TYPE,
  AMICREW_STEER_CANCELLED_CUSTOM_TYPE,
  AMICREW_TURN_CUSTOM_TYPE,
} from "../storage/amicrewTypes.ts";
import { shortId } from "../protocol/ids.ts";
import { createAmiCrewUIContext } from "./uiBridge.ts";
import { createCronTool } from "../cron/tool.ts";
import { createTaskTool } from "../tasks/tool.ts";
import { createSelfUpdateTool } from "../selfupdate/tool.ts";
import { createBotTool } from "../bots/tool.ts";
import type { BotRegistry } from "../bots/registry.ts";
import { createMessageTool, type MessageSender, type NoteNotifier } from "../channels/tool.ts";
import type { SkillService } from "../skills/service.ts";
import type { McpService } from "../mcp/service.ts";
import type { SelfUpdateService } from "../selfupdate/service.ts";
import type { CronService } from "../cron/service.ts";
import type { CronTurnContext } from "../cron/types.ts";
import type { BotDispatchService } from "../bots/dispatch/service.ts";
import type { TaskService } from "../tasks/service.ts";

/**
 * 轮内补充的内部条目 —— 比推给前端的 `PendingItem` 多两项。
 *
 * pi 的 steering 队列只存文本，撤回（点 X）只能「清空再重插」，
 * 所以本地必须自己留着重新插回去所需的原始素材。
 */
export type SteerPending = PendingItem & {
  /** pi 队列里实际存的文本（带附件说明时与展示的 text 不同）。 */
  queuedText: string;
  /** 图片不在文本里 —— 重插时要原样带回去，否则撤回一条就把别人的图搞丢。 */
  images: ImageContent[];
};

export type BotRuntimeOptions = {
  bot: Bot;
  sessionId: string;
  /**
   * 会话文件所在目录（缺省 `bots/<botId>/sessions/`）。
   *
   * 定时任务的独立会话传 `bots/<botId>/cron/` —— 目录决定「这条线进不进索引」，
   * 因为 `SessionIndex` 只扫 `sessions/`。
   */
  sessionDir?: string;
  /**
   * 「隐形」运行时：不向事件总线推任何东西（定时任务的独立会话用）。
   *
   * 它不写 `bot.status`、不推 `message.created` / `turn.*` —— 前端收不到它的任何信号，
   * 主对话视图与 `running` 态不会被串。比「前端按 sessionId 过滤」稳：
   * 那是漏一个 topic 就露一次，这里是白名单式的关死。
   *
   * 代价：独立会话的实时进度不可见（进度改由 `cron.run.*` 承担）。
   */
  ephemeral?: boolean;
  /**
   * 分身会话：不注册 `amicrew_selfupdate`（重启会中断所有会话）。
   * `amicrew_bot` 与 bots 段照常给 —— 分身就是「同一个我，另开一条线」。
   */
  isAvatar?: boolean;
  bus: EventBus;
  /** 注入到用户输入正文的来源标注（渠道输入用；UI 输入传 undefined）。 */
  formatSourceLabel?: (botId: string, source: MessageSource) => string | undefined;
  /** 回合开始回调（把 Bot 状态写成 running 并广播）。 */
  onTurnStarted?: (info: { turnId: string; startedAt: number }) => void;
  /**
   * 回合结束回调（用于回写 Bot 状态：running / completed / failed）。
   *
   * `source` 是本回合的来源 —— 已清空 `#turnCtx` 之前先存下来传出去，
   * 下游（任务 runner 的静默锚点、cron 的忙判定）靠它区分「用户说的」和「系统发的」。
   */
  onTurnFinished?: (turn: Turn, source?: MessageSource) => void;
  /**
   * 定时任务服务（提供 `amicrew_cron` 工具）。
   * 不传则该 Bot **不注册**定时任务工具。
   */
  cron?: CronService;
  /**
   * 排队快照推送出口（连续对话的「排队消息」面板用）。
   *
   * 不传也能正常工作 —— 不传就不推事件（单测直接 new 的场景）。
   */
  queueFeed?: QueueFeed;
  /**
   * 自更新服务（提供 `amicrew_selfupdate` 工具）。
   * 不传则**任何** Bot 都不注册自更新工具；
   * 传了也只有**主 bot** 会注册（重启会中断所有会话）。
   */
  selfUpdate?: SelfUpdateService;
  /**
   * Bot 编排服务（提供 `amicrew_bot` 工具）。
   * 不传则**任何** Bot 都不注册该工具；传了则每个 Bot 都注册，
   * 但权限分两档：主 bot（含分身）可建 / 改 / 删 Bot + 派活，普通 bot 只能查。
   */
  dispatch?: BotDispatchService;
  /**
   * 任务服务（提供 `amicrew_task` 工具）。
   * 不传则任何 Bot 都不注册该工具。
   */
  tasks?: TaskService;
  /**
   * 消息发送器（提供 `amicrew_message` 工具）。
   *
   * 不传则任何 Bot 都不注册该工具；传了则**每个 Bot 都注册**（不分主 / 普通）。
   * 能否发出取决于该 Bot 自己的渠道配置 —— 没配就如实报错。
   */
  message?: MessageSender;
  /**
   * 留言通道（`amicrew_message to:"main"` / `to:"<botId>"` 的落地实现）。
   *
   * 与 `message` 分开：那个是**出站到渠道**（飞书），这个是**入站到某个 Bot 的主会话**
   * —— 目标空间、失败语义、安全边界都不同，合成一个回调只会让两边都变脏。
   * 不传则工具只支持渠道出站。
   */
  notes?: NoteNotifier;
  /**
   * 技能服务 —— 决定**哪些技能对这个 Bot 可见**（被禁用的挡在系统提示之外）。
   *
   * 不传则不做技能过滤（pi 发现什么就全给）。
   */
  skills?: SkillService;
  /**
   * MCP 服务 —— 决定**这个 Bot 能连哪些 MCP 服务器**。
   *
   * 通过 pi 官方的 `createMcpExtension({ loadConfig })` 钩子注入：
   * 扩展在 `session_start` 时调它，按 Bot 的 `mcpIds` 白名单过滤。
   * 不传则不注入 loader（pi 读全局 `mcp.json`，所有 server 都连）。
   */
  mcp?: McpService;
  /**
   * 记忆服务（提供 `amicrew_memory` 工具）。
   *
   * 不传则任何 Bot 都不注册该工具；传了则**每个 Bot 都注册** ——
   * 记忆是每个 Bot 自己的事实底座，不分主 / 普通。
   */
  memory?: MemoryService;
  /**
   * 联网搜索服务（提供 `amicrew_websearch` 工具）。
   *
   * 不传则任何 Bot 都不注册；传了则**每个 Bot 都注册**。
   * 没配置可用服务商时工具仍在、调用会报错并指路（不在建会话时判 ——
   * 用户在配置页改了之后，已存在的 runtime 不会重建，那会让「刚改完却不能用」）。
   */
  websearch?: WebsearchService;
  /** 分身服务（提供 `amicrew_avatar` 工具）。不传则不注册；传了每个 Bot 都注册。 */
  avatar?: AvatarService;
  /** 列出全部 Bot（供系统提示词 bots 段用）；不传则没有 bots 段。 */
  listBots?: () => Bot[];
};

/**
 * 留言通道的类型定义在 `channels/tool.ts`（与工具同一处），这里只转手。
 */
export type { NoteNotifier } from "../channels/tool.ts";

export type SendInput = {
  text: string;
  source: MessageSource;
  /** 渠道幂等键；UI 输入无。 */
  platformEventId?: string;
  /** 本回合临时指定模型（`provider/modelId`）。 */
  modelId?: string;
  /** 本回合临时指定思考级别。 */
  thinkingLevel?: string;
  /** 附件句柄（上传 id）—— 运行时按句柄查真实文件。 */
  attachmentRefs?: string[];
};

export type SendResult = {
  messageId: string;
  turnId: string;
};

/** 预分配的 id —— 排队时先分配，轮到执行时沿用。 */
export type SendIds = { messageId: string; turnId: string };

/**
 * 从 settings 的 `defaultTools` 里取出 `+name` / `-name` 修饰项。
 *
 * pi 的 `defaultTools` 语义：普通名字替换默认工具集，`+name` / `-name` 在其上增删。
 * 这里只取修饰项 —— 普通名字不能透传给 `createAgentSession({ tools })`：
 * 那是 allowlist 语义，会把 amicrew_cron、MCP 工具等一并禁掉。
 *
 * 返回空数组表示「没有修饰项」，调用方必须原样不传 `tools`（空数组同样会被当 allowlist）。
 */
function readToolModifiers(settingsManager: SettingsManager): string[] {
  const raw = settingsManager.getSettings().defaultTools;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is string =>
      typeof entry === "string" && (entry.startsWith("+") || entry.startsWith("-")),
  );
}

/** 全局默认模型引用（`provider/modelId`）—— 每次现读 settings.json，不缓存。 */
function globalDefaultModelRef(): string | undefined {
  const def = readDefaultModel();
  return def ? `${def.provider}/${def.modelId}` : undefined;
}

export class BotRuntime {
  readonly botId: string;
  readonly sessionId: string;

  #bot: Bot;
  /** 可变 Bot 引用容器：sections 回调每次回合重新读。 */
  #holder: { bot: Bot };
  #bus: EventBus;
  #session: AgentSession;
  #sessionManager: SessionManager;
  /**
   * 扩展 API 句柄的共享容器（静态 create 里拿不到实例 this）。
   *
   * **必须每次现取，不能缓存快照**：pi 在 `session.reload()` 时会作废旧的扩展 ctx
   * （旧 ctx 调任何方法都抛 "This extension ctx is stale after session replacement or reload"），
   * 同时重新执行扩展 factory —— factory 里的 `onApi` 会把**新的** ctx 写回这个容器。
   * 缓存旧 ctx 的话，重载后的第一轮对话必然失败。
   */
  #apiHolder: { pi?: ExtensionAPI } = {};
  #recorder: TurnRecorder | undefined;
  /** 当前回合的原始指令（用户原话）—— 判定器拼任务摘要用。 */
  #currentInputText: string | undefined;
  #pending: Promise<void> | undefined;
  #pendingResolve: (() => void) | undefined;
  #formatSourceLabel: ((botId: string, source: MessageSource) => string | undefined) | undefined;
  #onTurnStarted: ((info: { turnId: string; startedAt: number }) => void) | undefined;
  #onTurnFinished: ((turn: Turn, source?: MessageSource) => void) | undefined;
  /** 当前回合的来源（定时任务工具据此判来源、审计、防递归）。 */
  #turnCtx: CronTurnContext;
  /** 技能变更过 —— 下个回合开始前重载资源（系统提示里的技能清单）。 */
  #resourcesDirty = false;
  /**
   * 已插进当前回合、**还没被模型消费**的输入（轮内补充）。
   *
   * pi 的 steering 队列只存文本，没有 id —— 所以这里跟着 pi 的 `queue_update`
   * 事件同步：pi 把文本从队列里摘掉（= 模型看到了）时，对应条目也删掉。
   */
  #pendingSteer: SteerPending[] = [];
  /**
   * 正在「清空再重插」重排轮内补充（见 `cancelSteer`）。
   *
   * `clearQueue()` 会**同步**发一条 `queue_update(steering: [])` —— 不屏蔽的话
   * `#reconcileSteer` 会把本地清单整份清空，紧接着重插回去的项就没人认领了。
   */
  #steerRearranging = false;
  /** 排队快照的推送出口（不传则不推事件，测试/无 bus 场景照常工作）。 */
  #queueFeed: QueueFeed | undefined;
  /** 隐形运行时：`#emit` / `#publishQueue` 直接丢弃（见 `BotRuntimeOptions.ephemeral`）。 */
  #ephemeral: boolean;
  #disposed = false;

  private constructor(init: {
    bot: Bot;
    sessionId: string;
    bus: EventBus;
    session: AgentSession;
    sessionManager: SessionManager;
    turnCtx: CronTurnContext;
    formatSourceLabel?: (botId: string, source: MessageSource) => string | undefined;
    onTurnStarted?: (info: { turnId: string; startedAt: number }) => void;
    onTurnFinished?: (turn: Turn, source?: MessageSource) => void;
    /** 排队快照推送出口（连续对话的「排队消息」面板用）。 */
    queueFeed?: QueueFeed;
    /** 隐形运行时（不推任何事件）。 */
    ephemeral?: boolean;
  }) {
    this.botId = init.bot.id;
    this.sessionId = init.sessionId;
    this.#bot = init.bot;
    this.#holder = { bot: init.bot };
    this.#bus = init.bus;
    this.#session = init.session;
    this.#sessionManager = init.sessionManager;
    this.#turnCtx = init.turnCtx;
    this.#formatSourceLabel = init.formatSourceLabel;
    this.#onTurnStarted = init.onTurnStarted;
    this.#onTurnFinished = init.onTurnFinished;
    this.#queueFeed = init.queueFeed;
    this.#ephemeral = init.ephemeral === true;
  }

  /**
   * 推一条事件（隐形运行时直接丢弃）。
   *
   * 所有 `#bus.emit` 都必须走这里 —— 漏一处就会把独立会话的信号漏进主对话视图。
   */
  #emit(...args: Parameters<EventBus["emit"]>): void {
    if (this.#ephemeral) return;
    this.#bus.emit(...args);
  }

  /** 推一次排队快照（隐形运行时不推 —— 队列面板属于主会话）。 */
  #publishQueue(): void {
    if (this.#ephemeral) return;
    this.#queueFeed?.publish(this.botId);
  }

  /**
   * 创建（或恢复）一个 Bot 的运行时。
   *
   * sessionId 由 amicrew 生成；pi 的 SessionManager 负责读写文件。
   * 文件名由 pi 决定（`<时间戳>_<sessionId>.jsonl`），见 paths.findSessionFile。
   */
  static async create(opts: BotRuntimeOptions): Promise<BotRuntime> {
    const { bot, sessionId, bus } = opts;
    const sessionDir = opts.sessionDir ?? paths.sessionsDir(bot.id);
    ensureDir(sessionDir);

    const sessionManager = BotRuntime.#openSessionManager(bot, sessionId, sessionDir);

    // 可变引用：Bot 配置变更时更新，sections 回调每次回合重新读
    const holder: { bot: Bot } = { bot };
    const apiHolder: { pi?: ExtensionAPI } = {};

    // 当前回合的来源（定时任务工具靠它判来源 / 审计 / 防递归）。
    // 必须在 extensionFactories 之前声明 —— getPrompt 会在回合开始时读它。
    const turnCtx: CronTurnContext = {};

    // settings 实例三处共用（loader / session / 读 defaultTools），
    // 免得各自 new 一份、读到不同时刻的磁盘内容。
    const settingsManager = SettingsManager.create(bot.workspacePath, paths.root);

    const loader = new DefaultResourceLoader({
      cwd: bot.workspacePath,
      agentDir: paths.root,
      settingsManager,
      // Bot 专属技能目录（全局的 `~/.amicrew/skills` 是 pi 的默认发现目录，不用传）。
      ...(opts.skills && fs.existsSync(paths.botSkillsDir(bot.id))
        ? { additionalSkillPaths: [paths.botSkillsDir(bot.id)] }
        : {}),
      // 技能过滤：只把**启用中**的技能交给 pi（禁用清单在 skills.json）。
      // 过滤逻辑在 SkillService 里（按**文件路径**过滤 —— 名字会重复）。
      ...(opts.skills
        ? { skillsOverride: opts.skills.skillsOverride(bot.id) }
        : {}),
      extensionFactories: [
        // CLI 才自带的内建扩展：SDK 会话必须自己注入，否则 codemode / MCP 都不会加载。
        // codemode 注册为 inactive，靠 settings 的 defaultTools `+codemode` 激活；
        // mcp 在 session_start 时读 agentDir 下的 mcp.json 并连接 server。
        createCodemodeExtension(),
        // MCP：全局条目按 Bot 的 `mcpIds` 白名单过滤（空 = 继承全部），
        // 再叠上这个 Bot 自己的 `bots/<id>/mcp.json`（不受白名单影响）。
        // loader 在 session_start 时被调用，读的是当时的 Bot 配置。
        createMcpExtension(
          opts.mcp
            ? {
                loadConfig: opts.mcp.createLoader(() => ({
                  id: holder.bot.id,
                  mcpIds: holder.bot.mcpIds,
                })),
              }
            : {},
        ),
        createAmiCrewExtension({
          botId: bot.id,
          // 每次回合重新读配置：GLOBAL.md / AGENT.md / USER.md 改了立即生效
          getPrompt: () =>
            buildPromptPlan(holder.bot, {
              ...(opts.listBots ? { bots: opts.listBots() } : {}),
            }),
          // bash 闸门的自治/交互判定：读本回合来源（每回合在 #runTurn 里写）
          getSource: () => turnCtx.source,
          onApi: (api) => {
            apiHolder.pi = api;
          },
        }),
      ],
    });

    // amicrew 的 thinkingLevel 多一个 "follow"（跟随 Bot/全局默认），pi 不认这个值；
    // 跟随的落到全局默认（settings.json，缺省「高」）。
    const thinkingLevel = resolveThinkingLevel(bot.thinkingLevel);

    // 注意：createAgentSession 只在**没传** resourceLoader 时才调 reload()，
    // 传了就必须自己 reload，否则扩展 / 技能一个都没加载。
    await loader.reload();

    // defaultTools 里的 `+name` / `-name` 修饰项要在**恢复会话**时重新叠加：
    // pi 恢复已有会话时，用会话 transcript 里记录的 tool loadout 覆盖 `defaultTools` 设置，
    // 而 codemode 这类 `defaultActive:false` 的工具不会自动补回 → 恢复后 codemode 直接消失。
    // 传 modifier 形式的 tools，pi 会把它当 `defaultToolModifiers` 叠加回恢复的 loadout；
    // 纯 `+x/-x` 列表不会退化成 allowlist，不会误伤 amicrew_cron 与 MCP 工具。
    const toolModifiers = readToolModifiers(settingsManager);

    // Bot 级模型：显式传入的 model 优先于 session 里恢复的模型；
    // Bot 没配就用全局默认（settings.json 的 defaultProvider/defaultModel）——
    // 否则「先开服务、后配模型」的会话建出来没有模型，回对话页一发言就报错。
    const modelRuntime = await getModelRuntime();
    const resolved = await resolveUsableModel(bot.modelId ?? globalDefaultModelRef());

    // 工具清单：定时任务（每 Bot 一份）+ 自更新（**仅主 bot** —— 重启会中断所有会话）。
    const customTools: ToolDefinition[] = [];
    if (opts.cron) {
      customTools.push(
        createCronTool({
          botId: bot.id,
          service: opts.cron,
          getCurrentSource: () => turnCtx.source,
        }),
      );
    }
    if (opts.tasks) {
      customTools.push(
        createTaskTool({
          botId: bot.id,
          service: opts.tasks,
          getCurrentSource: () => turnCtx.source,
        }),
      );
    }
    if (opts.selfUpdate && bot.isPrimary && !opts.isAvatar) {
      customTools.push(
        createSelfUpdateTool({
          botId: bot.id,
          service: opts.selfUpdate,
          getCurrentSource: () => turnCtx.source,
        }),
      );
    }
    // Bot 编排：**所有 bot 都注册**；主 bot（含分身）全量，普通 bot 能查能派活（不能建 / 改 / 删 Bot）。
    if (opts.dispatch) {
      customTools.push(
        createBotTool({
          botId: bot.id,
          service: opts.dispatch,
          getCurrentSource: () => turnCtx.source,
          allowManage: bot.isPrimary,
          ...(opts.cron ? { cron: opts.cron } : {}),
        }),
      );
    }
    // 主动发消息：**每个 bot** 都注册（与主 / 普通身份无关）。
    if (opts.message) {
      customTools.push(
        createMessageTool({
          botId: bot.id,
          botName: bot.name,
          sender: opts.message,
          ...(opts.notes ? { notes: opts.notes } : {}),
          // 留言来源要能带上「这句话是哪个定时任务说的」——取当前回合来源即可。
          getCurrentSource: () => turnCtx.source,
        }),
      );
    }

    // 长期记忆：**每个 bot** 都注册（日常 append / 读取都走它）。
    if (opts.memory) {
      customTools.push(createMemoryTool({ botId: bot.id, service: opts.memory }));
    }

    // 会话原始记录：**每个 bot** 都注册（纯只读，不依赖任何 service —— 只扫 sessions/*.txt）。
    customTools.push(createHistoryTool({ botId: bot.id }));

    // 联网搜索：**每个 bot** 都注册（服务商 / key 在每次调用时现读配置）。
    if (opts.websearch) {
      customTools.push(createWebsearchTool({ service: opts.websearch }));
    }

    // 分身：**每个 bot** 都注册（开独立上下文的并发执行线，跑完回投本会话）。
    if (opts.avatar) {
      customTools.push(
        createAvatarTool({
          botId: bot.id,
          service: opts.avatar,
          getCurrentSource: () => turnCtx.source,
        }),
      );
    }

    const { session } = await createAgentSession({
      cwd: bot.workspacePath,
      agentDir: paths.root,
      settingsManager,
      sessionManager,
      resourceLoader: loader,
      modelRuntime,
      // 空数组**不能**传：那会变成 allowlist，把所有工具禁掉。
      ...(toolModifiers.length > 0 ? { tools: toolModifiers } : {}),
      ...(resolved ? { model: resolved.model as never } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(customTools.length > 0 ? { customTools } : {}),
    });

    // ── 工具清单自愈 ───────────────────────────────────────────────
    //
    // pi 恢复已有会话时，按 transcript 里记录的 loadout 还原工具清单，且
    // `toolsRemoved` 里记过的工具**永远停用**（`_restoreToolsFromTranscript`）。
    // 一旦某次会话撞上「运行时没带上这些工具」的时刻（启动竞态），之后每轮都缺，
    // 再也不会恢复。
    //
    // amicrew 注册的这组工具是本运行时的能力声明（不是用户手动关掉的）——
    // 这次注册回来了就该能看见。被 settings `defaultTools` 的 `-name`
    // 明确排除的除外（那是用户的选择）。
    {
      const active = new Set(session.getActiveToolNames());
      const excluded = new Set(
        toolModifiers.filter((m) => m.startsWith("-")).map((m) => m.slice(1)),
      );
      const missing = customTools
        .map((t) => t.name)
        .filter((name) => !active.has(name) && !excluded.has(name));
      if (missing.length > 0) session.setActiveToolsByName([...active, ...missing]);
    }

    // 扩展宿主绑定 —— **必须**调 bindExtensions：
    // pi 的 `session_start` 事件是在这里触发的（createAgentSession 自己不调），
    // 不绑定的话扩展的 session_start 逻辑（连 MCP server、初始化状态）全都不执行，
    // `ctx.ui` 也永远是 noOp（hasUI=false）→ 交互分支直接走「取消」。
    //
    // **不 await**：扩展的 session_start 里若向用户提问（ctx.ui.confirm），
    // await 会把 runtime 创建卡到用户回答为止（最长 5 分钟）—— 服务不能这样。
    // `_extensionsBound` 在 bindExtensions 里是**同步**置位的，所以后台跑不影响后续逻辑。
    void session
      .bindExtensions({
        uiContext: createAmiCrewUIContext({
          bus,
          botId: bot.id,
          sessionId,
          log: (level, message) => log(`[amicrew:extension:${bot.id}:${level}] ${message}`),
          // 独立会话：交互一律当「用户取消」立即返回（没人看得到对话框）。
          ...(opts.ephemeral ? { silent: true } : {}),
        }),
        // "rpc" = 无终端但有请求-响应式 UI 通道 —— 与 amicrew 的形态一致。
        mode: "rpc",
        commandContextActions: {
          waitForIdle: () => session.waitForIdle(),
          reload: async () => {
            await session.reload();
          },
          // amicrew 的会话由 amicrew 管理（一个 Bot 一条会话），不支持扩展换会话/分叉。
          newSession: async () => ({ cancelled: true }),
          fork: async () => ({ cancelled: true }),
          navigateTree: async () => ({ cancelled: true }),
          switchSession: async () => ({ cancelled: true }),
        },
        onError: (err) => {
          log(
            `[amicrew:extension:${bot.id}:error] ${err.extensionPath} · ${err.event} · ${err.error}`,
          );
        },
      })
      .catch((err: unknown) => {
        log(
          `[amicrew:extension:${bot.id}:error] bindExtensions 失败：${err instanceof Error ? err.message : String(err)}`,
        );
      });

    const runtime = new BotRuntime({
      bot,
      sessionId,
      bus,
      session,
      sessionManager,
      turnCtx,
      ...(opts.formatSourceLabel ? { formatSourceLabel: opts.formatSourceLabel } : {}),
      ...(opts.onTurnStarted ? { onTurnStarted: opts.onTurnStarted } : {}),
      ...(opts.onTurnFinished ? { onTurnFinished: opts.onTurnFinished } : {}),
      ...(opts.queueFeed ? { queueFeed: opts.queueFeed } : {}),
      ...(opts.ephemeral ? { ephemeral: true } : {}),
    });
    runtime.#holder.bot = bot;
    runtime.#apiHolder = apiHolder;
    runtime.#wire();
    return runtime;
  }

  /** 打开（必要时新建）会话。 */
  static #openSessionManager(bot: Bot, sessionId: string, dir: string): SessionManager {
    ensureDir(dir);
    const existing = paths.findSessionFileIn(dir, sessionId);
    if (existing) {
      return SessionManager.open(existing, dir, bot.workspacePath);
    }
    return SessionManager.create(bot.workspacePath, dir, { id: sessionId });
  }

  /** 订阅 pi 事件并转发到 amicrew 事件总线。 */
  #wire(): void {
    this.#session.subscribe((event) => {
      // 轮内补充的消费时机由 pi 决定 —— 它在把 steering 文本交给模型时
      // 先把文本从队列里摘掉再发 `queue_update`，这里据此同步本地清单。
      if (event.type === "queue_update") {
        if (this.#reconcileSteer(event.steering)) this.#publishQueue();
        return;
      }
      const recorder = this.#recorder;
      if (!recorder) return;
      const adapted = recorder.handle(event);
      for (const item of adapted) {
        this.#emit(item.topic, item.data, {
          botId: this.botId,
          sessionId: this.sessionId,
          turnId: recorder.ctx.turnId,
        });
      }
      if (event.type === "agent_settled") {
        this.#finishTurn(recorder);
      }
    });
  }

  /**
   * 把本地「轮内补充」清单与 pi 的 steering 队列对齐。
   *
   * @returns 清单是否发生变化（调用方据此决定要不要推事件）。
   */
  #reconcileSteer(steering: readonly string[]): boolean {
    // 重排期间本地清单与 pi 队列**必然**不一致 —— 这时对齐会把清单清掉。
    if (this.#steerRearranging) return false;
    if (this.#pendingSteer.length === 0) return false;
    const kept = reconcilePendingSteer(this.#pendingSteer, steering);
    if (kept.length === this.#pendingSteer.length) return false;
    this.#pendingSteer = kept;
    return true;
  }

  /**
   * 回合起点先落一条 `running` 壳。
   *
   * 落盘失败就没人知道这一轮存在过 —— 重启后既不显示「已中断」也无法中止，
   * 所以这里失败必须报错，不能像收尾那样吞掉。
   */
  #appendTurnShell(recorder: TurnRecorder): void {
    const snapshot = recorder.snapshot();
    const { answer: _answer, process: _process, usage: _usage, ...shell } = snapshot;
    this.#sessionManager.appendCustomEntry(AMICREW_TURN_CUSTOM_TYPE, {
      ...shell,
      status: "running",
    });
  }

  /** 回合彻底结束：落盘 Turn 快照，释放 busy 标记。 */
  #finishTurn(recorder: TurnRecorder): void {
    // 回合结束 → 轮内补充的窗口关了（pi 也把 steering 队列清空了）
    if (this.#pendingSteer.length > 0) {
      this.#pendingSteer = [];
      this.#publishQueue();
    }
    try {
      this.#sessionManager.appendCustomEntry(AMICREW_TURN_CUSTOM_TYPE, recorder.snapshot());
    } catch (err) {
      // 落盘失败不阻断服务，但必须留痕 —— 静默失败等于这一轮凭空消失
      logError(
        `[amicrew] 回合落盘失败 ${recorder.ctx.turnId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
    // 导出当日 txt（记忆原料）。此刻快照已是终态，且早于 #currentInputText 清空。
    // 独立会话（cron）内部自己判掉 —— 后台线的输出不该进原料。
    this.#exportTurnTxt(recorder);
    // 来源要在清空 #turnCtx 之前存下来 —— 下游靠它判「这一轮是谁说的」。
    const source = this.#turnCtx.source;
    this.#recorder = undefined;
    this.#turnCtx.source = undefined;
    this.#currentInputText = undefined;
    try {
      this.#onTurnFinished?.(recorder.snapshot(), source);
    } catch {
      // 回写状态失败不应影响回合结果
    }
    const resolve = this.#pendingResolve;
    this.#pendingResolve = undefined;
    this.#pending = undefined;
    resolve?.();
  }

  /**
   * 把本回合导出到当日 txt（记忆原料）。
   *
   * 失败不抛 —— 导出是副产物，磁盘异常不该把已经跑完的回合变成失败。
   */
  #exportTurnTxt(recorder: TurnRecorder): void {
    const snapshot = recorder.snapshot();
    const status = snapshot.status;
    // 失败 / 中断也要进原料：否则“没做成”在复盘里会变成“做完了什么都没说”
    const outcome =
      status === "failed"
        ? {
            status: "failed" as const,
            ...(snapshot.error?.message ? { note: snapshot.error.message } : {}),
          }
        : status === "aborted"
          ? { status: "aborted" as const }
          : undefined;
    const file = appendTurn(
      this.botId,
      {
        at: snapshot.endedAt ?? Date.now(),
        // 这一轮的 prompt 是用户说的、定时任务触发的还是派发的 —— txt 里如实写
        ...(this.#turnCtx.source ? { source: this.#turnCtx.source } : {}),
        userText: recorder.inputText ?? "",
        // 失败轮的半截答复在网页上也会显示，这里同样保留
        ...(snapshot.answer ? { answer: snapshot.answer } : {}),
        ...(outcome ? { outcome } : {}),
      },
      { ephemeral: this.#ephemeral },
    );
    if (file === undefined && !this.#ephemeral && recorder.inputText?.trim()) {
      logError(`[amicrew] 对话 txt 导出失败 ${this.botId}/${recorder.ctx.turnId}`);
    }
  }

  /** 运行时是否正忙（有回合进行中）。 */
  get isBusy(): boolean {
    return this.#pending !== undefined;
  }

  /** 已插进当前回合、还没被模型消费的输入（按到达顺序）。 */
  get pendingSteer(): readonly PendingItem[] {
    // 剥掉内部字段（queuedText / images）—— 推给前端的只有面板要的三项。
    return this.#pendingSteer.map(({ messageId, text, createdAt, turnId }) => ({
      messageId,
      text,
      createdAt,
      ...(turnId ? { turnId } : {}),
    }));
  }

  /**
   * 当前活跃回合的 id（没有进行中的回合时为 undefined）。
   *
   * 回合**结束才落盘** —— 运行中的回合在 session 文件里查不到，
   * 停止 / 打断 / 页面刷新都要靠它。
   */
  get activeTurnId(): string | undefined {
    return this.#recorder?.ctx.turnId;
  }

  /**
   * 当前活跃回合的**实时快照**（未落盘）。
   *
   * 页面刷新后要把「回复到一半」的那一轮原样恢复出来，
   * 靠的就是这个快照（含过程块全文与用量）。
   */
  activeTurn(): Turn | undefined {
    return this.#recorder?.snapshot();
  }

  /** 当前 Bot 配置引用（用于刷新名称 / 工作目录 / 模型等）。 */
  get bot(): Bot {
    return this.#bot;
  }

  /**
   * 取这个运行时里**已注册的工具定义**（含 `execute`）。
   *
   * 用于诊断 / 测试：「这个能力是不是真的接进了这条线」——
   * 光看构造参数不够，装配漏掉一个字段就是静默失效（工具还在，一调才报未接入）。
   */
  toolDefinition(name: string): ToolDefinition | undefined {
    return this.#session.getToolDefinition(name);
  }

  /** 当前生效（会声明给模型）的工具名 —— 诊断 / 测试用。 */
  activeToolNames(): string[] {
    return this.#session.getActiveToolNames();
  }

  /** 当前模型引用（`provider/modelId`）—— 判定器默认用 Bot 自己的模型。 */
  get modelRef(): string | undefined {
    return this.#currentModelRef();
  }

  /**
   * 当前正在进行的任务的摘要 —— 给「连续对话判定器」用。
   *
   * 只给**原始指令 + 最近用到的工具名**：判定要的是「在干什么」的粗粒度信息，
   * 整段历史塞进去既花钱又容易把判定带偏。
   *
   * 没有进行中的回合时返回 undefined（调用方据此走「下一轮」）。
   */
  currentTaskSummary(): string | undefined {
    if (!this.isBusy) return undefined;
    const instruction = this.#currentInputText?.trim();
    if (!instruction) return undefined;
    const tools = this.#recorder?.toolCalls
      .map((c) => c.name)
      .filter((n, i, arr) => arr.indexOf(n) === i)
      .slice(-5);
    if (!tools || tools.length === 0) return instruction;
    return `${instruction}\n（正在用到的工具：${tools.join("、")}）`;
  }

  /** 更新 Bot 配置引用（不重建 session）。 */
  updateBot(bot: Bot): void {
    this.#bot = bot;
    this.#holder.bot = bot;
  }

  /**
   * 标记资源已变更（技能 / MCP 配置）—— 下个回合开始前重载。
   *
   * 为什么不立即重载：会话正在流式输出时 pi 不允许 reload
   * （"Wait for the current response to finish before reloading"），
   * 所以推迟到**下一回合开始前**（那时会话空闲，重载安全）。
   */
  markResourcesDirty(): void {
    this.#resourcesDirty = true;
  }

  /**
   * 立即重载资源（会话空闲时）。
   *
   * `session.reload()` 会同时做两件事：
   *   1. 重载 resourceLoader —— 系统提示里的技能清单更新；
   *   2. 重启扩展并重发 `session_start` —— MCP 扩展重新读配置、重连 server。
   *
   * 忙则直接返回 false —— 调用方转而走 `markResourcesDirty()` 的延迟路径。
   */
  async reloadResources(): Promise<boolean> {
    if (this.isBusy || this.#disposed) return false;
    try {
      await this.#session.reload();
      this.#resourcesDirty = false;
      return true;
    } catch (err) {
      log(
        `[amicrew:resources] 重载失败：${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * 发送输入并触发一个回合。
   *
   * 立即返回 messageId / turnId；回合在后台跑，事件通过总线推送。
   */
  async send(input: SendInput, ids?: SendIds): Promise<SendResult> {
    if (this.#disposed) {
      throw new ProtocolError("INTERNAL", "Runtime disposed", { botId: this.botId });
    }
    const messageId = ids?.messageId ?? shortId("msg");
    const turnId = ids?.turnId ?? shortId("turn");

    const label = this.#formatSourceLabel?.(this.botId, input.source);
    // content 是**给 LLM 看的**那一份（带来源标注）；
    // details.text 存**用户原话**供协议层展示 —— 两者分开，
    // 避免 UI 里出现「徽标写着飞书、气泡里又写一遍 [飞书]」的重复。
    const attachments = this.#resolveAttachments(input.attachmentRefs);
    const textForModel = label ? `${label} ${input.text}` : input.text;
    const content = this.#buildContent(textForModel, attachments);

    // createdAt 必须是**消息创建时刻**，不能用 pi 落盘的 entry.timestamp ——
    // 后者是回合结束时刻，会让时间线里「回合」排到它的输入消息前面。
    const createdAt = Date.now();
    // 记录本回合的来源（定时任务工具据此判来源 / 审计 / 防递归）。
    this.#turnCtx.source = input.source;
    // 记录本回合的原始指令 —— 连续对话判定器用它拼「当前在干什么」。
    this.#currentInputText = input.text;
    const details = {
      botId: this.botId,
      sessionId: this.sessionId,
      messageId,
      turnId,
      createdAt,
      text: input.text,
      source: input.source,
      ...(input.platformEventId ? { platformEventId: input.platformEventId } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    };

    // 注意：**不**在这里手动 appendCustomMessageEntry。
    // pi 在 message_end 时会自动把 role="custom" 的消息落盘（agent-session.js:819），
    // 手动再写一次会导致同一输入在 session 文件里出现两条 —— 下一回合重建上下文时
    // 模型会看到重复的用户输入。

    // Bot 配置可能刚改过模型 —— 配置改了立即生效，不用重建 runtime。
    // 放在建消息之前：模型不可用时直接报错，不留下一条没有回合的用户消息。
    await this.#applyOverrides(input);
    // 模型不收图就别把图片交给 pi —— 它会把图静默换成占位符，用户以为模型看见了。
    this.#assertImagesSupported(attachments);

    // 技能 / MCP 配置变更后重载资源（让系统提示与 MCP 连接是最新的）。
    // 会话空闲（send 是回合的起点），此刻 reload 安全。
    if (this.#resourcesDirty) {
      await this.reloadResources();
    }

    this.#emit(
      "message.created",
      {
        message: {
          id: messageId,
          botId: this.botId,
          sessionId: this.sessionId,
          role: "user",
          source: input.source,
          text: input.text,
          createdAt,
          turnId,
          ...(attachments.length > 0 ? { attachments } : {}),
        },
      },
      { botId: this.botId, sessionId: this.sessionId, turnId },
    );

    // 2) 建立回合记录
    const ctx: TurnContext = {
      botId: this.botId,
      sessionId: this.sessionId,
      turnId,
      inputMessageId: messageId,
      // 来源交给记录器：终态事件要带它（前端判断这一轮是不是用户发起的）
      source: input.source,
    };

    const recorder = new TurnRecorder(ctx, {
      modelId: this.#currentModelRef(),
      // 本回合输入正文交给记录器（#currentInputText 会被 steer 覆盖）——
      // 回合结束时导出 txt 用它
      inputText: input.text,
      // 上下文占用用 pi 自己算（它知道压缩后的真实投影）
      getContextUsage: () => this.#session.getContextUsage(),
      // 每次 LLM 请求结束 → 推一次用量（状态栏实时刷新）
      onUsage: (payload) => {
        this.#emit(
          "turn.usage",
          { turnId, ...payload },
          { botId: this.botId, sessionId: this.sessionId, turnId },
        );
      },
    });
    this.#recorder = recorder;
    this.#emit(
      "turn.created",
      { turnId, botId: this.botId, inputMessageId: messageId, status: "queued" },
      { botId: this.botId, sessionId: this.sessionId, turnId },
    );
    // 3) 触发模型回合（sendMessage 是同步的，回合在后台跑）
    // 现取扩展 API —— 资源重载（技能 / MCP 配置变更）后 pi 会换掉旧的 ctx。
    const pi = this.#apiHolder.pi;
    if (!pi) {
      recorder.fail("INTERNAL", "Extension API unavailable");
      throw new ProtocolError("INTERNAL", "Extension API unavailable", { botId: this.botId });
    }

    // 回合真的要跑起来了 —— 这时才把 Bot 状态写成 running。
    //
    // 放在 !pi 检查**之后**：回合起不来就不该报「运行中」。
    // 放在 sendMessage **之前**：sendMessage 抛错时下面的 catch 会写终态（failed），
    // 顺序反了就会卡在 running。
    //
    // 状态回写（写盘 + 广播）交给上层 —— 它同时持有 registry 与 bus。
    // 没有上层时（单测直接 new BotRuntime）退化为只广播。
    if (this.#onTurnStarted) {
      this.#onTurnStarted({ turnId, startedAt: recorder.createdAt });
    } else {
      this.#emit(
        "bot.status",
        { botId: this.botId, status: "running", runningTurnId: turnId },
        { botId: this.botId, sessionId: this.sessionId, turnId },
      );
    }

    this.#pending = new Promise<void>((resolve) => {
      this.#pendingResolve = resolve;
    });

    try {
      pi.sendMessage(
        { customType: AMICREW_MESSAGE_CUSTOM_TYPE, content, display: true, details },
        { triggerTurn: true },
      );
      // 用户消息此刻已经落盘 —— 紧跟其后写回合起点壳。
      // 进程若在回合中途被杀，读侧就能凭这条 running 判定「意外中断」
      // 并继续用 pi 的 message entry 重建过程块。
      this.#appendTurnShell(recorder);
    } catch (err) {
      recorder.fail("INTERNAL", err instanceof Error ? err.message : String(err));
      this.#finishTurn(recorder);
      this.#emit(
        "turn.failed",
        { turn: recorder.snapshot(), source: input.source },
        { botId: this.botId, sessionId: this.sessionId, turnId },
      );
      throw new ProtocolError("INTERNAL", "Failed to start turn", { botId: this.botId });
    }

    return { messageId, turnId };
  }

  /**
   * 往本会话追加一条「留言」：进上下文、进消息列表，但**不触发回合**。
   *
   * 用途：定时任务的独立会话把结论甩回主会话（`amicrew_message to:"main"`），
   * 其它 Bot 也能往这个 Bot 的主会话留言（`to:"<botId>"`）。
   *
   * 与 `send` 的区别：不建回合、不写 `bot.status`、不动 `#turnCtx` ——
   * 它只是「往对话里贴一句话」，下一回合模型自然会看到。
   *
   * 落盘时机由 pi 决定：会话**还没有任何真实对话**时，pi 不会建文件
   * （`SessionManager._persist()` 的 `_hasConversation()` 闸门，刻意不建空文件），
   * 此时留言只在内存，直到该会话第一次真实回合才整份落盘。已对话过的会话直接 append。
   * 这里不绕过这个闸门 —— 手写文件会与 pi 的内存（`flushed` / leaf 链）打架。
   */
  async appendNote(input: {
    text: string;
    source: MessageSource;
    usage?: Usage;
  }): Promise<{ messageId: string }> {
    if (this.#disposed) {
      throw new ProtocolError("INTERNAL", "Runtime disposed", { botId: this.botId });
    }
    const text = input.text.trim();
    if (!text) throw new ProtocolError("INVALID_ARGUMENT", "留言正文不能为空");

    const messageId = shortId("msg");
    const createdAt = Date.now();
    // 与 send 同一套标注：content 给模型看（带来源），details.text 存原话供 UI 展示。
    const label = this.#formatSourceLabel?.(this.botId, input.source);
    const content = label ? `${label} ${text}` : text;
    const details = {
      botId: this.botId,
      sessionId: this.sessionId,
      messageId,
      createdAt,
      text,
      source: input.source,
      /** 标记：这条是留言（不是谁对 Bot 说的话）。刷新后仍能认出来。 */
      note: true,
      ...(input.usage ? { usage: input.usage } : {}),
    };

    // `triggerTurn:false` → 只追加。会话正忙时 pi 会攒到本回合结束再落盘
    //（它保证不把消息插在 tool call 与结果之间），顺序由 pi 管。
    await this.#session.sendCustomMessage(
      { customType: AMICREW_MESSAGE_CUSTOM_TYPE, content, display: true, details },
      { triggerTurn: false },
    );

    this.#emit(
      "message.created",
      {
        message: {
          id: messageId,
          botId: this.botId,
          sessionId: this.sessionId,
          role: "user",
          source: input.source,
          text,
          note: true,
          ...(input.usage ? { usage: input.usage } : {}),
          createdAt,
        },
      },
      { botId: this.botId, sessionId: this.sessionId },
    );

    return { messageId };
  }

  /**
   * 旁路输入的回声：把用户敲的那句话记进消息列表（**不进模型上下文**）。
   *
   * 用于 `/avatar <任务>` 这类不建回合的输入 —— 它们没有回合，
   * 但消息列表里应该看得到用户说了什么（右侧气泡，带来源与时间），
   * 与分身结果（左侧）成对。
   */
  async appendPrompt(input: {
    text: string;
    source: MessageSource;
  }): Promise<{ messageId: string }> {
    if (this.#disposed) {
      throw new ProtocolError("INTERNAL", "Runtime disposed", { botId: this.botId });
    }
    const text = input.text.trim();
    if (!text) throw new ProtocolError("INVALID_ARGUMENT", "输入正文不能为空");

    const messageId = shortId("msg");
    const createdAt = Date.now();
    const details = {
      botId: this.botId,
      sessionId: this.sessionId,
      messageId,
      createdAt,
      text,
      source: input.source,
    };
    try {
      this.#sessionManager.appendCustomEntry(AMICREW_PROMPT_CUSTOM_TYPE, details);
    } catch (err) {
      logError(
        `[amicrew] 旁路 prompt 落盘失败 ${messageId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }

    this.#emit(
      "message.created",
      {
        message: {
          id: messageId,
          botId: this.botId,
          sessionId: this.sessionId,
          role: "user",
          source: input.source,
          text,
          createdAt,
        },
      },
      { botId: this.botId, sessionId: this.sessionId },
    );

    return { messageId };
  }

  /**
   * 把附件句柄解析成附件元信息（查不到就报错，不静默丢弃）。
   */
  #resolveAttachments(refs?: string[]): Attachment[] {
    return resolveAttachments(uploads, this.botId, refs);
  }

  /**
   * 组装给模型看的输入：文本 + 图片。
   *
   * 图片走 base64 直接进上下文（模型真的「看见」它）。
   * 其它文件只给**绝对路径**，让模型按需 `read` —— 不把 20MB 的 PDF
   * 塞进上下文，那是浪费且通常会超限。
   */
  #composeInput(
    text: string,
    attachments: Attachment[],
  ): { text: string; images: ImageContent[] } {
    if (attachments.length === 0) return { text, images: [] };
    const images: ImageContent[] = [];
    const files: string[] = [];
    for (const att of attachments) {
      if (att.kind === "image") {
        const bytes = uploads.read(this.botId, att.ref);
        if (bytes) {
          images.push({
            type: "image",
            data: bytes.toString("base64"),
            mimeType: att.mimeType ?? "image/png",
          });
          continue;
        }
      }
      const p = uploads.pathOf(this.botId, att.ref);
      if (p) files.push(`- ${att.name}（${att.mimeType ?? "未知类型"}，${formatBytes(att.size)}）：${p}`);
    }
    const parts: string[] = [];
    if (text.trim()) parts.push(text);
    if (files.length > 0) {
      parts.push(`用户上传了以下文件，需要时用 read 工具按路径读取：\n${files.join("\n")}`);
    }
    return { text: parts.join("\n\n"), images };
  }

  /**
   * 图片附件要求当前模型支持图片输入。
   *
   * pi 对 `input` 不含 image 的模型会把图片块静默替换成占位符，回合照常成功 ——
   * 用户以为模型看见了图，其实没有。这里直接报错，让用户知道并去开启或换模型。
   */
  #assertImagesSupported(attachments: Attachment[]): void {
    if (!attachments.some((a) => a.kind === "image")) return;
    const model = this.#session.model as
      | { provider?: string; id?: string; input?: string[] }
      | undefined;
    if (!model) return;
    if (Array.isArray(model.input) && model.input.includes("image")) return;
    const ref = model.provider && model.id ? `${model.provider}/${model.id}` : "当前模型";
    throw new ProtocolError(
      "UNSUPPORTED",
      `模型 ${ref} 未启用图片输入，图片会被丢弃。请在 配置 › 模型 勾选该模型的「图片」（模型确实支持时），或改用支持图片的模型后重发。`,
      { botId: this.botId, modelId: ref },
    );
  }

  /** 把输入组装成 pi 的 content（无图时退化为纯字符串，省一层包装）。 */
  #buildContent(
    text: string,
    attachments: Attachment[],
  ): string | (TextContent | ImageContent)[] {
    const { text: head, images } = this.#composeInput(text, attachments);
    if (images.length === 0) return head;
    return [{ type: "text", text: head || "（见附图）" }, ...images];
  }

  /**
   * 应用本回合的模型 / 思考级别覆盖。
   *
   * 优先级：本回合显式传入 > Bot 配置 > 保持现状。
   * 覆盖只影响本回合 —— 下一回合会重新按 Bot 配置对齐（自动恢复）。
   *
   * 模型**解析不出来或切不过去必须报错**。早期实现静默保留旧模型，
   * 结果是「切了 deepseek，请求还是打到 MiniMax」，用户只能从 429 的报错正文里
   * 猜自己根本没切成功 —— 这类静默回退比失败更糟。
   *
   * 同一个模型**每回合都重新取一次对象**：用户在「模型」页改了规格（窗口 / 最大输出 /
   * 收不收图）之后，下一个回合就得用新的，不能等切模型或重启。
   */
  async #applyOverrides(input: SendInput): Promise<void> {
    // 优先级：本回合显式传入 > Bot 配置 > 全局默认。
    // 全局默认这一层不能少：Bot 没配模型时（全新安装的默认状态）会话里可能还没有
    // 模型，用户刚在「模型」页配好就回对话页发言 —— 不回退到全局默认就只能报错。
    let wantModel = input.modelId ?? this.#bot.modelId ?? globalDefaultModelRef();
    // 这一层的来源是不是「全局默认」—— 全局默认可能停在某个已失效的模型上
    // （凭证删了 / 换了厂商），但用户没亲手指定过它，那就重选一个而不是报错。
    const fromGlobalDefault = !input.modelId && !this.#bot.modelId;
    if (!wantModel) {
      // 三处都没配（刚 `auth import` 或刚接上第一个提供商）→ 自动选第一个可用模型，
      // 不把「模型不可用」这个报错扔给用户。
      const auto = await ensureDefaultModel();
      if (auto) wantModel = `${auto.provider}/${auto.modelId}`;
    }
    if (wantModel) {
      const current = this.#session.model;
      const sameRef = !!current && `${current.provider}/${current.id}` === wantModel;
      let resolved = await resolveUsableModel(wantModel);
      if (!resolved && fromGlobalDefault) {
        // 全局默认解析不出来（凭证没了 / 模型下线）：让 ensureDefaultModel 重选一次，
        // 选中了就接着用新默认；没选中（确实一个可用的都没有）再走下边的报错。
        const auto = await ensureDefaultModel();
        if (auto) {
          wantModel = `${auto.provider}/${auto.modelId}`;
          resolved = await resolveUsableModel(wantModel);
        }
      }
      if (!resolved) {
        // 切不过去必须报错；同一个模型只是暂时解析不出来（凭证刚被删 / 目录抖动）
        // 就保持现状，别把正在用的模型打成不可用。
        if (!sameRef) {
          throw new ProtocolError(
            "MODEL_UNAVAILABLE",
            `模型不可用：${wantModel}（未在模型目录中找到，或未配置该 provider 的凭证）。` +
              `当前默认模型是 ${globalDefaultModelRef() ?? "（未设置）"}，可在 配置 › 模型 修改`,
            { botId: this.botId, modelId: wantModel },
          );
        }
      } else if (!sameRef) {
        try {
          await this.#session.setModel(resolved.model as never);
        } catch (err) {
          throw new ProtocolError(
            "MODEL_UNAVAILABLE",
            `切换到模型 ${wantModel} 失败：${err instanceof Error ? err.message : String(err)}。` +
              `当前默认模型是 ${globalDefaultModelRef() ?? "（未设置）"}，可在 配置 › 模型 修改`,
            { botId: this.botId, modelId: wantModel },
          );
        }
      } else {
        // 同模型：只把运行时里最新的规格同步给会话（`session.model` 就是 `agent.state.model`）。
        // 不走 setModel —— 它会往 transcript 追加一条「模型变更」并重置思考级别，
        // 改个规格不该在会话里留痕。
        this.#session.agent.state.model = resolved.model as never;
      }
    }

    const wantThinking = input.thinkingLevel ?? this.#bot.thinkingLevel;
    const piThinking = resolveThinkingLevel(wantThinking);
    if (piThinking && this.#session.thinkingLevel !== piThinking) {
      try {
        this.#session.setThinkingLevel(piThinking);
      } catch {
        // 级别不被该模型支持 —— 保持现状
      }
    }
  }

  /** 当前模型引用（provider/modelId）。 */
  #currentModelRef(): string | undefined {
    const model = this.#session.model;
    if (model) return `${model.provider}/${model.id}`;
    return this.#bot.modelId ?? globalDefaultModelRef();
  }

  /** 打断当前回合。 */
  async abort(): Promise<boolean> {
    if (!this.isBusy) return false;
    // 先打标记：pi 的 agent_end 先于 agent_settled 发出，
    // 不打标记的话被中断的回合会被置成 completed（界面显示「已完成」）。
    this.#recorder?.requestAbort();
    await this.#session.abort();
    return true;
  }

  /**
   * 尝试把输入当成**扩展命令**执行。
   *
   * pi 的 `session.prompt()` 在建模与落盘**之前**先派发扩展命令
   * （agent-session.js 的 `_tryExecuteExtensionCommand`）—— 命令命中就直接执行，
   * 既不进模型上下文，也不写进会话文件。所以命令天然是「旁路」语义。
   *
   * 没命中任何已注册命令时返回 false —— 调用方照常建回合。
   *
   * 注意：命令执行期间扩展若自己调 `pi.sendMessage` 触发了模型回合，
   * 该回合**不经过 amicrew 的 TurnRecorder**，因此不会回传到渠道（见方案约定）。
   */
  async tryRunCommand(text: string): Promise<boolean> {
    if (!text.startsWith("/")) return false;
    const name = text.slice(1).split(/\s+/, 1)[0] ?? "";
    if (!name) return false;
    let matched = false;
    try {
      matched = this.#session.extensionRunner.getCommand(name) !== undefined;
    } catch {
      matched = false;
    }
    if (!matched) return false;

    try {
      await this.#session.prompt(text, { source: "rpc" });
      this.#emit(
        "notice",
        { level: "info", title: `已执行扩展命令 /${name}` },
        { botId: this.botId, sessionId: this.sessionId },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.#emit(
        "notice",
        { level: "error", title: `扩展命令 /${name} 执行失败：${message}` },
        { botId: this.botId, sessionId: this.sessionId },
      );
    }
    return true;
  }

  /**
   * 向进行中的回合插入指令（轮内补充）。
   *
   * pi 的 `session.steer()` 语义：当前 assistant 回合的 tool call 执行完后、
   * 下一次 LLM 调用前注入 —— 正是「轮内排队」要的效果。
   *
   * **落盘**：pi 会把 steer 落成原生 `role:"user"` 条目，而 amicrew 展示层只认
   * `custom_message` → 用户在 web 上看不到自己插的那句话，刷新后也没有。
   * 所以这里补一条 `type:"custom"` + `amicrew.steer` 的条目（**不进模型上下文** ——
   * pi 已经把原文写进上下文了，再用 custom_message 会让模型看到两遍）。
   *
   * @param opts.messageId 用调度器分配的 id（保证前端能对上这条消息）。
   * @returns false = 当前没有进行中的回合（调用方据此退化成新开一轮）。
   */
  async steer(
    text: string,
    opts?: { source?: MessageSource; messageId?: string; attachmentRefs?: string[] },
  ): Promise<boolean> {
    if (!this.isBusy) return false;
    const turnId = this.activeTurnId;
    if (!turnId) return false;

    const attachments = this.#resolveAttachments(opts?.attachmentRefs);
    this.#assertImagesSupported(attachments);
    const composed = this.#composeInput(text, attachments);
    await this.#session.steer(composed.text, composed.images.length > 0 ? composed.images : undefined);

    const messageId = opts?.messageId ?? shortId("msg");
    const createdAt = Date.now();
    const source: MessageSource = opts?.source ?? { kind: "user" };
    const details = {
      botId: this.botId,
      sessionId: this.sessionId,
      messageId,
      turnId,
      createdAt,
      text,
      source,
      steered: true,
      ...(attachments.length > 0 ? { attachments } : {}),
    };

    try {
      this.#sessionManager.appendCustomEntry(AMICREW_STEER_CUSTOM_TYPE, details);
    } catch (err) {
      // 落盘失败不阻断 steer —— 模型已经看到了这句话；
      // 只是刷新页面后看不到（比整条消息丢了好）。
      logError(
        `[amicrew] steer 落盘失败 ${messageId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }

    this.#emit(
      "message.created",
      {
        message: {
          id: messageId,
          botId: this.botId,
          sessionId: this.sessionId,
          role: "user",
          source,
          text,
          createdAt,
          turnId,
          steered: true,
          ...(attachments.length > 0 ? { attachments } : {}),
        },
      },
      { botId: this.botId, sessionId: this.sessionId, turnId },
    );

    // 登记进「还没被模型消费」清单 —— pi 把它交给模型时
    // 会发 `queue_update`，那时才从清单里滑出（面板上跟着消失）。
    //
    // 注意：pi 收到要等下一轮工具跑完，所以这条**可能挂几秒到几十秒** ——
    // 正是用户想看到的那段「已排队」窗口。
    this.#pendingSteer = [
      ...this.#pendingSteer,
      { messageId, text, queuedText: composed.text, createdAt, turnId, images: composed.images },
    ];
    this.#publishQueue();
    return true;
  }

  /**
   * 撤回一条还没被模型消费的轮内补充（排队面板上点 X）。
   *
   * pi 没有「移除单条」的 API，只有 `clearQueue()`（清空并返回全部文本）——
   * 所以只能「清空 → 把剩下的按原顺序重插」：
   *   - 文本用 pi 退回的原文（保证与它自己的队列一致）；
   *   - 图片从本地清单补回（`clearQueue` 只退文本）；
   *   - followUp 队列会被一并清掉 —— amicrew 从不使用它，可接受。
   *
   * @returns false = 这条已经不在队列里（刚被模型消费 / 已撤回过的同一条）。
   */
  async cancelSteer(messageId: string): Promise<boolean> {
    const idx = this.#pendingSteer.findIndex((i) => i.messageId === messageId);
    if (idx < 0) return false;
    const item = this.#pendingSteer[idx]!;
    // 剩下要保留的项（必须在 clearQueue 之前算 —— 它触发的 queue_update 会动清单）。
    const rest = this.#pendingSteer.filter((_, i) => i !== idx);

    // 回合结束那一瞬与点 X 的竞态：pi 已经把队列清空，没什么可撤的了。
    if (this.isBusy) {
      // pi 队列与本地清单按到达顺序一一对应；长度不符时退化为本地文本重插，
      // 宁可按自己的记录插回去，也不要错位把别人的话重插一遍。
      this.#steerRearranging = true;
      try {
        const cleared = this.#session.clearQueue().steering;
        const aligned = cleared.length === this.#pendingSteer.length;
        for (const [i, kept] of rest.entries()) {
          const text = aligned
            ? (cleared[i < idx ? i : i + 1] ?? kept.queuedText)
            : kept.queuedText;
          try {
            await this.#session.steer(
              text,
              kept.images.length > 0 ? kept.images : undefined,
            );
          } catch (err) {
            // 重插失败不能把剩下的整批搞丢 —— 能插几条是几条，但必须留痕。
            logError(
              `[amicrew] steer 撤回重插失败 ${kept.messageId}:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
      } finally {
        this.#steerRearranging = false;
      }
    }

    this.#pendingSteer = rest;
    this.#publishQueue();

    // 落盘撤回标记：否则刷新后那句话又变回一条正常发出的消息。
    try {
      this.#sessionManager.appendCustomEntry(AMICREW_STEER_CANCELLED_CUSTOM_TYPE, {
        botId: this.botId,
        sessionId: this.sessionId,
        messageId: item.messageId,
        ...(item.turnId ? { turnId: item.turnId } : {}),
        cancelledAt: Date.now(),
      });
    } catch (err) {
      logError(
        `[amicrew] steer 撤回标记落盘失败 ${messageId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }

    this.#emit(
      "message.updated",
      { message: { id: item.messageId, botId: this.botId, sessionId: this.sessionId, cancelled: true } },
      { botId: this.botId, sessionId: this.sessionId, ...(item.turnId ? { turnId: item.turnId } : {}) },
    );
    return true;
  }

  /** 等待当前回合结束（测试与优雅关闭用）。 */
  async waitIdle(): Promise<void> {
    while (this.#pending) {
      await this.#pending;
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    try {
      this.#session.dispose();
    } catch {
      /* ignore */
    }
  }
}

/**
 * amicrew 的 thinkingLevel → pi 的取值。
 *
 * amicrew 多一个 "follow"（跟随 Bot / 全局默认），pi 不认这个值 —— 传 undefined 即为跟随。
 * `xhigh`（极高）是 pi 的原生档位：模型没映射它时，`setThinkingLevel` 自己会夹到支持的档位。
 */
export function toPiThinkingLevel(
  level: string | undefined,
): "off" | "low" | "medium" | "high" | "xhigh" | undefined {
  if (level === undefined || level === "follow") return undefined;
  if (
    level === "off" ||
    level === "low" ||
    level === "medium" ||
    level === "high" ||
    level === "xhigh"
  ) {
    return level;
  }
  return undefined;
}

/**
 * Bot 实际生效的思考强度：Bot 显式配置 > 全局默认（settings.json，缺省「高」）。
 *
 * 「跟随」（`follow` / 没写）早先是传 undefined 让 pi 自己兜底，缺省档位随模型而变；
 * 现在统一落到全局默认，所以这里要显式解析出来再传。
 * 全局默认若是 pi 原生但 amicrew 不透传的档位（minimal / max），仍然返回 undefined ——
 * pi 会自己去读 settings.json，行为与以前一致。
 */
function resolveThinkingLevel(
  level: string | undefined,
): "off" | "low" | "medium" | "high" | "xhigh" | undefined {
  return toPiThinkingLevel(level) ?? toPiThinkingLevel(effectiveDefaultThinkingLevel());
}

/** 人类可读的文件体积（给模型看的提示文本用）。 */
function formatBytes(size: number | undefined): string {
  if (!size || size <= 0) return "未知大小";
  if (size < 1024) return `${size}B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`;
  return `${(size / 1024 / 1024).toFixed(1)}MB`;
}
