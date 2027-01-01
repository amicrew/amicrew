/**
 * amicrew 协议客户端。
 *
 * JSON-RPC 2.0 over HTTP POST `/rpc`，
 * 服务端推送走 SSE `/events`。
 */

export type JsonRpcId = string | number;

export type RpcError = {
  code: string;
  message: string;
  data?: unknown;
};

/** 工作目录里的一项目录 / 文件（`file.tree` 返回）。 */
export type WorkspaceEntry = {
  name: string;
  kind: "dir" | "file";
  size?: number;
  /** 断掉的软链（前端置灰）。 */
  broken?: boolean;
};

/** 目录选择器里的一个子目录（`fs.listDirs` 返回）。 */
export type DirEntry = {
  name: string;
  /** 绝对路径。 */
  path: string;
};

/** `fs.listDirs` 的返回：当前目录 + 上一级 + 一层子目录。 */
export type DirListing = {
  path: string;
  /** 上一级；已在文件系统根时为 null。 */
  parent: string | null;
  entries: DirEntry[];
  /** 子目录太多被截断（前端提示用地址栏跳）。 */
  truncated: boolean;
  home: string;
  drives: string[];
};

export class RpcFailure extends Error {
  readonly code: string;
  readonly data: unknown;
  constructor(err: RpcError) {
    super(err.message);
    this.name = "RpcFailure";
    this.code = err.code;
    this.data = err.data;
  }
}

let seq = 0;

async function post(body: unknown): Promise<unknown> {
  const res = await fetch("/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new RpcFailure({
      code: "HTTP_ERROR",
      message: `HTTP ${res.status} ${res.statusText}`,
    });
  }
  return res.json();
}

/**
 * 调用一个 RPC 方法。
 *
 * 走 HTTP 长连接（fetch + await），不依赖 WebSocket —— 这里是
 * 「请求-响应走 HTTP，事件走 SSE」的双通道模型。
 */
export async function call<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  const id = `c${++seq}`;
  const res = (await post({
    jsonrpc: "2.0",
    id,
    method,
    params,
  })) as { result?: T; error?: RpcError };

  if (res.error) throw new RpcFailure(res.error);
  return res.result as T;
}

/**
 * 上传一个附件，拿到协议层的 Attachment（`ref` 是不透明句柄，不是路径）。
 *
 * 直接发**原始二进制**（不是 multipart）—— 少一层解析，少一处出错点。
 * 文件名走 `X-File-Name`（URI 编码，中文文件名不会乱码）。
 */
export async function uploadFile(
  botId: string,
  file: File,
): Promise<Attachment> {
  const res = await fetch(`/upload?botId=${encodeURIComponent(botId)}`, {
    method: "POST",
    headers: {
      "Content-Type": file.type || "application/octet-stream",
      "X-File-Name": encodeURIComponent(file.name),
    },
    body: file,
  });
  const body = (await res.json()) as Attachment | { error?: RpcError };
  if (!res.ok || (body as { error?: RpcError }).error) {
    const err = (body as { error?: RpcError }).error;
    throw new RpcFailure(err ?? { code: "HTTP_ERROR", message: `HTTP ${res.status}` });
  }
  return body as Attachment;
}

// ── 类型（严格对齐 server/protocol/types.ts）────────────────────────

export type BotStatus = "idle" | "running" | "completed" | "failed";
export type ThinkingLevel = "off" | "low" | "medium" | "high" | "xhigh" | "follow";
export type ChannelState = "connected" | "reconnecting" | "disconnected";
export type TurnStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "aborted"
  /** 进程没走到收尾（服务重启 / 被杀）—— 读侧由 running 壳推断 */
  | "interrupted";
export type ToolCallStatus = "pending" | "running" | "completed" | "failed";

export type Bot = {
  id: string;
  name: string;
  /** 头像预设 id（内置 SVG 小角色）；缺省 = 用名称首字 */
  avatar?: string;
  tag?: string;
  /** 一句话职责描述（进系统提示词 bots 段） */
  description?: string;
  isPrimary: boolean;
  workspacePath: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  skillIds: string[];
  mcpIds: string[];
  sessionId?: string;
  /** 配过的渠道（每个平台一条；未配置的平台不在里面）。 */
  channels?: { platform: string; enabled: boolean; state: ChannelState }[];
  /** 渠道消息的来源标注前缀（默认「飞书」；置空则关闭标注） */
  channelSourceLabel?: string;
  cronTaskIds: string[];
  status: BotStatus;
  lastInputAt?: number;
  lastDurationMs?: number;
  lastPromptPreview?: string;
};

/**
 * 侧栏聚合项（`inbox.summary`）—— 一个 Bot 的排序时间 / 未读时间线 / 角标数。
 *
 * `replyAts` 是主会话里**每轮终答复**的时间戳，服务端给的是时间线而不是
 * 未读数：已读水位也在服务端（`readAt`），减一下才知道未读数。
 */
export type InboxEntry = {
  botId: string;
  /** 主会话最后一条 entry 的时间 —— 列表按它倒序（仿 IM） */
  lastMessageAt?: number;
  /** 终答复时间戳（升序），与本机已读时间戳比较得未读数 */
  replyAts: number[];
  /** 待执行（approved + running）任务数 */
  tasks: number;
  /** 待审批的提案数 */
  proposals: number;
};

export type MessageSource =
  | { kind: "user" }
  | { kind: "channel"; channelId: string; channelName: string; senderName?: string }
  | { kind: "cron"; taskId: string; taskName: string }
  /** 留言：另一个会话（通常是定时任务的独立会话）甩回本对话的一句话，不触发回合。 */
  | {
      kind: "note";
      fromBotId: string;
      /** 留言方名字的快照（重建 txt 原料时靠它，不必再查注册表） */
      fromBotName?: string;
      taskId?: string;
      taskName?: string;
    }
  /** 服务重启后的系统通知（不是用户说的话） */
  | { kind: "restart"; reason: string }
  /** 分身（同一 Bot 的并发执行线）：分身自己那一轮 / 结果贴回主会话 */
  | {
      kind: "avatar";
      role: "task" | "result";
      avatarId: string;
      title?: string;
      /** 仅 result：分身结局（决定徽标颜色）。 */
      status?: "queued" | "running" | "completed" | "failed" | "aborted";
      /** 仅 result：跑了多久（毫秒）。 */
      durationMs?: number;
      /** 仅 result：true 表示作为回合输入触发主会话继续处理。 */
      triggerTurn?: boolean;
    }
  /** Bot 编排：派发（子 bot 侧）/ 结果回投（主 bot 侧） */
  | {
      kind: "bot";
      role: "dispatch" | "result";
      fromBotId: string;
      /** 来源 bot 名字的快照（历史条目改名后仍显示旧名） */
      fromBotName?: string;
      dispatchId: string;
      /** 仅 result：派发结局（决定徽标颜色）。 */
      status?: "completed" | "failed" | "aborted";
      /** 仅 result：子 Bot 跑了多久（毫秒）。 */
      durationMs?: number;
      /** 仅 result：true 表示作为回合输入触发发起方继续处理。 */
      triggerTurn?: boolean;
    };

export type Attachment = {
  id: string;
  kind: "image" | "file";
  name: string;
  mimeType?: string;
  size?: number;
  /** 不透明句柄（附件 id），不是文件路径 —— 服务端按它查自己的索引。 */
  ref: string;
};

export type Message = {
  id: string;
  botId: string;
  sessionId: string;
  role: "user";
  source: MessageSource;
  text: string;
  attachments?: Attachment[];
  createdAt: number;
  turnId?: string;
  platformEventId?: string;
  /** 结果类消息背后那一轮的 token 用量（分身结果等；消息列表在结果脚注里显示开销）。 */
  usage?: Usage;
  /** true = 留言（后台结果贴回 / amicrew_message to:main）：进上下文与消息列表，不触发回合。 */
  note?: boolean;
  /** true = 轮内补充（插进正在跑的那一回合，不新开一轮）。 */
  steered?: boolean;
  /** true = 这条在排队面板上被点了 X 撤回（模型永远看不到它）。 */
  cancelled?: boolean;
};

/** 一条还挂着的输入（排队面板用）。 */
export type PendingItem = {
  messageId: string;
  text: string;
  createdAt: number;
  turnId?: string;
};

/** 某个 Bot 的排队快照。 */
export type PendingBucket = {
  /** 已加入当前任务（模型下一次 LLM 调用会看到）。 */
  steer: PendingItem[];
  /** 排在下一轮（当前任务结束后处理）。 */
  next: PendingItem[];
};

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** 命中 prompt cache 的 token 数 */
  cacheReadTokens?: number;
  /** 写入 prompt cache 的 token 数 */
  cacheWriteTokens?: number;
  /** 当前上下文占用的 token 数 */
  contextTokens?: number;
  /** 模型上下文窗口上限 */
  contextWindow?: number;
  /** 上下文占用百分比（0-100） */
  contextPercent?: number;
  costUsd?: number;
};

export type ToolCall = {
  id: string;
  name: string;
  argsSummary?: string;
  resultSummary?: string;
  resultRef?: string;
  status: ToolCallStatus;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
};

/**
 * 过程块 —— 按发生顺序排列（thinking / 正文 / 工具调用交错）。
 *
 * seq 是服务端给的块序号（客户端据此排序）；历史回合（老数据）可能没有 seq。
 */
export type ProcessBlock =
  | { kind: "thinking"; seq?: number; text?: string }
  /** 一条 assistant 消息的正文段 */
  | { kind: "text"; seq?: number; text?: string }
  | { kind: "tool"; seq?: number; toolCall: ToolCall };

export type Turn = {
  id: string;
  botId: string;
  sessionId: string;
  inputMessageId: string;
  status: TurnStatus;
  answer?: string;
  process?: ProcessBlock[];
  usage?: Usage;
  /** 本回合的 LLM 请求次数 */
  requests?: number;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  error?: { code: string; message: string; kind?: string };
  delivery?: { channelId: string; state: "pending" | "delivered" | "failed"; error?: string };
};

export type ModelInfo = {
  id: string;
  provider: string;
  name: string;
  enabled: boolean;
  isDefault?: boolean;
};

/** 自定义端点支持的两种协议（与 pi 的 api id 一一对应）。 */
export type CustomApi = "openai-completions" | "anthropic-messages";

/** 登录流程里要问用户的一个字段（pi 的 `AuthPrompt` 的 JSON 形态）。 */
export type ProviderPrompt = {
  type: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  options?: { id: string; label: string; description?: string }[];
};

/** `model.probe` 返回的一个模型（规格取自 pi 内置目录）。 */
export type ProbeModel = { id: string; contextWindow: number; maxTokens: number };

/** `model.import.scan` 的一个可导入项摘要（不含任何密钥）。 */
export type ImportScanItem = { label: string; detail: string };

/** 本机检测到的一个 CLI 模型配置来源。 */
export type ImportScanSource = {
  id: string;
  name: string;
  path: string;
  importable: boolean;
  items: ImportScanItem[];
  note?: string;
};

/** `model.import.apply` 单个来源的导入结果（只含名称，不含密钥）。 */
export type ImportSourceResult = { id: string; name: string; imported: string[]; skipped: string[] };

/** 一个模型提供商（内置或 `models.json` 里的自定义端点）。 */
export type ProviderInfo = {
  id: string;
  name: string;
  baseUrl?: string;
  builtin: boolean;
  /** API key 登录方式的名字；没有 = 不能靠填 key 接入。 */
  keyName?: string;
  /** 支持订阅登录（OAuth）时的名字 —— 网页端暂未接入。 */
  subscription?: string;
  modelCount: number;
  /** 已选（启用）的模型数。 */
  enabledCount: number;
  sampleModels: string[];
  configured: boolean;
  source?: string;
  sourceLabel?: string;
  credentialType?: "api_key" | "oauth";
  /** 已配置时才带全量模型。 */
  models?: {
    id: string;
    name: string;
    /** 当前生效的最大输入（token）。 */
    contextWindow: number;
    /** 当前生效的最大输出（token）。 */
    maxTokens: number;
    /** 当前生效的「收不收图」。 */
    vision: boolean;
    /** 改过上下文规格（`models.json` 里有 modelOverrides）。 */
    overridden: boolean;
    /** 是否已选中（启用）。缺省全选；取消勾选后不参与可选模型。 */
    enabled: boolean;
  }[];
};

/** `auth.login` 的两种结果：成了，或者还缺一个字段。 */
export type LoginOutcome =
  | { status: "ok"; provider: string; info: ProviderInfo }
  | { status: "needs_input"; prompts: ProviderPrompt[]; notices: string[] };

/**
 * 消息塑形配置（`~/.amicrew/settings.json` 的 `shaping` 段，全局一份）。
 *
 * 两个 token 数都是**估算值**：钩子只能拿到消息，拿不到 usage，
 * 引擎自己按 CJK 感知规则估（中文 0.75 token/字，其余 4 字符/token）。
 */
export type ShapingConfig = {
  enabled: boolean;
  /** 起点之后、已结束轮折叠后的历史 token 上限；0 = 不设上限 */
  budgetTokens: number;
  /** 切点比例：留下约这么多预算，其余整批摘要 */
  keepRatio: number;
  summaryPrompt: string;
  summaryMaxTokens: number;
  /** `provider/modelId`；空 = 跟随该次请求的模型 */
  summaryModel: string;
  /** 摘要调用的思考强度；只有低/中/高（摘要不跟随 Bot，也没有 off） */
  summaryThinking: "low" | "medium" | "high";
  summaryTimeoutMs: number;
};

/** 提示词作用域。 */
export type PromptScope = "global" | "user" | "bot";

/** 联网搜索：服务商 id（只支持内置两家）。 */
export type WebsearchProviderId = "deepseek" | "exa";

/** 一个搜索服务商的 RPC 视图（**永不带 apiKey**，只给 hasKey）。 */
export type WebsearchProviderView = {
  id: WebsearchProviderId;
  enabled: boolean;
  hasKey: boolean;
  baseUrl: string;
  defaultBaseUrl: string;
  maxResults: number;
};

export type WebsearchConfig = {
  defaultProvider: WebsearchProviderId | "";
  providers: WebsearchProviderView[];
};

/** `websearch.update` 的 patch：apiKey 空串=保留原值，null=清空。 */
export type WebsearchPatch = {
  defaultProvider?: WebsearchProviderId | "";
  providers?: Partial<
    Record<
      WebsearchProviderId,
      { enabled?: boolean; apiKey?: string | null; baseUrl?: string; maxResults?: number }
    >
  >;
};

/** 提示词文件（一个作用域对应一个文件）。 */
export type PromptFile = {
  scope: PromptScope;
  botId?: string;
  /** 实际落盘路径（展示给用户，便于手工改文件）。 */
  path: string;
  text: string;
};

// ── 记忆（MEMORY.md）─────────────────────────────

/** 各区字数（= 两区条目行字符数之和，不含标题行与空行）。 */
export type MemoryUsage = { long: number; recent: number; total: number };

/** 该 Bot 生效中的记忆预算（派生值已算好）。 */
export type MemoryBudget = {
  totalLimit: number;
  longPercent: number;
  longLimit: number;
  recentLimit: number;
};

/** `memory-state.json`：提取游标与上次做梦结果。 */
export type MemoryState = {
  lastExtractDate?: string;
  lastDreamAt?: number;
  lastDreamStatus?: "ok" | "failed";
  lastDreamError?: string;
};

/** 一份历史版本（`memory-backup/YYYY-MM-DD_HHMMSS-<ai|ui>.md`）。 */
export type MemoryBackupItem = {
  name: string;
  at: string;
  source: "ai" | "ui";
  bytes: number;
};

/**
 * 扩展交互请求。
 *
 * pi 扩展的 `ctx.ui.select/confirm/input` 会被服务端转成这个请求，
 * 页面渲染成弹窗，用户选择后回 `ui.respond`。
 */
export type UiRequest = {
  requestId: string;
  method: "select" | "confirm" | "input";
  title: string;
  options?: string[];
  message?: string;
  placeholder?: string;
  timeoutMs?: number;
  /** 发起请求的 Bot（多 Bot 并行时用于标注）。 */
  botId?: string;
};

/** 调度定义。 */
export type CronSchedule =
  | { kind: "cron"; expr: string; tz: string }
  | { kind: "once"; at: number };

export type CronRunStatus = "running" | "completed" | "failed" | "skipped";

export type CronRun = {
  id: string;
  taskId: string;
  botId: string;
  turnId?: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  status: CronRunStatus;
  summary?: string;
  error?: string;
  /** 这次执行跑在独立会话上（缺省 = 主会话）。 */
  target?: "session";
};

export type CronTask = {
  id: string;
  botId: string;
  name: string;
  schedule: CronSchedule;
  prompt: string;
  enabled: boolean;
  createdBy?: { kind: "user" | "channel"; name?: string };
  /** 最后一次主动修改的操作者（调度器推进下次触发等系统行为不算）。 */
  updatedBy?: { kind: "user" | "channel" | "bot"; name?: string };
  /** 执行位置：缺省 = 主会话；session = 任务专属的独立会话（后台跑，不影响主对话）。 */
  target?: "main" | "session";
  /** 独立会话「每天一份」：缺省就是 true（每次触发按日期换会话）；显式 false = 跨天累积。仅 target=session 有意义。 */
  fresh?: boolean;
  /** 忙时退避（只有开启时才有该字段）。**只对主会话生效**，独立会话不会有。 */
  busy?: { mode: "defer"; retryMs?: number; idleMs?: number };
  lastRun?: CronRun;
  /**
   * 正在执行的回合（只有 `cron.list` 带）。
   *
   * `lastRun` 里永远没有 `status: "running"`，所以“正在跑”只能从这里拿。
   */
  running?: { turnId: string; startedAt: number };
  nextRunAt?: number;
  createdAt: number;
  modifiedAt: number;
};

/** 一次分身（同一 Bot 的并发执行线）。 */
export type AvatarTask = {
  id: string;
  botId: string;
  title?: string;
  task: string;
  status: "queued" | "running" | "completed" | "failed" | "aborted";
  turnId?: string;
  sessionId?: string;
  answer?: string;
  summary?: string;
  error?: string;
  /** 跑完了但主会话还在忙、结果暂未投进主会话（侧栏显示绿勾）。 */
  pendingDelivery?: boolean;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  createdAt: number;
  modifiedAt: number;
};

// ── 任务列表 ─────────────────────────────────────────────────────────

export type TaskStatus =
  | "proposed"
  | "approved"
  | "running"
  | "done"
  | "failed"
  | "rejected";

export type TaskSource =
  | { kind: "user" }
  | { kind: "bot" }
  | { kind: "task"; parentId: string };

export type TaskPriority = "blocker" | "normal" | "backlog";

export type BotTask = {
  id: string;
  botId: string;
  description: string;
  reason?: string;
  source: TaskSource;
  status: TaskStatus;
  priority: TaskPriority;
  proposedAt: number;
  /** 创建时刻（服务端与 proposedAt 同时写入；列表按它从新到旧排）。 */
  createdAt: number;
  modifiedAt?: number;
  decidedAt?: number;
  startedAt?: number;
  finishedAt?: number;
  heartbeatAt?: number;
  attempts: number;
  lastError?: string;
  rejectReason?: string;
  note?: string;
};

export type TaskListState = {
  lastTurnEndAt?: number;
  /** runner 静默窗（毫秒）；缺省 10 分钟，0 = 只在 Bot 正在跑回合时退避。 */
  runnerIdleMs?: number;
  runnerDisabledReason?: string;
  lastBackoffReason?: string;
};

// ── Bot 编排（派发）──────────────────────────────────────────────────

export type BotDispatchStatus =
  | "running"
  | "queued"
  | "completed"
  | "failed"
  | "aborted"
  | "timeout";

export type BotDispatch = {
  id: string;
  requesterBotId: string;
  targetBotId: string;
  targetName?: string;
  prompt: string;
  status: BotDispatchStatus;
  turnId?: string;
  sessionId?: string;
  answer?: string;
  summary?: string;
  error?: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  createdAt: number;
  modifiedAt: number;
};

// ── 方法封装 ────────────────────────────────────────────────────────────

/** 渠道平台 id（与后端 `server/channels/platforms.ts` 一致）。 */
export type PlatformId = "feishu" | "telegram" | "discord" | "slack" | "mattermost" | "dingtalk";

/** 渠道表单的一个字段（后端规格；前端照着渲染，不写死）。 */
export type ChannelField = {
  key: string;
  label: string;
  /** 密钥：不回显，留空 = 不修改。 */
  secret?: boolean;
  required?: boolean;
  placeholder?: string;
  help?: string;
  /** 非密钥字段的回显值。 */
  value?: string;
  /** 密钥字段是否已配置。 */
  set?: boolean;
};

/** 一个平台的渠道视图（含表单规格，密钥永不回显）。 */
export type ChannelView = {
  platform: PlatformId;
  label: string;
  blurb: string;
  state: ChannelState;
  enabled: boolean;
  /** 凭证是否齐全。 */
  configured: boolean;
  fields: ChannelField[];
  allowedUsers: string[];
  allowlistLabel: string;
  allowlistHint: string;
  allowlistPlaceholder: string;
  setup: string[];
  dmMode: "allowlist";
  detail?: string;
};

/** 技能（pi 的 Agent Skills）。 */
export type Skill = {
  id: string;
  name: string;
  description: string;
  scope: "global" | "bot";
  botId?: string;
  enabled: boolean;
  filePath?: string;
  baseDir?: string;
  disableModelInvocation?: boolean;
  /** 加载诊断（如缺 description）—— 有值说明 pi 不会加载它 */
  error?: string;
};

/** 技能市场里的一条（ModelScope）。 */
export type MarketSkill = {
  owner: string;
  name: string;
  displayName: string;
  description: string;
  downloads: number;
  likes: number;
  category?: string;
  categoryName?: string;
  source: string;
  sourceUrl?: string;
  updatedAt?: number;
  /** 已安装到本地时的本地技能 id。 */
  installedId?: string;
};

export type McpTransport = "stdio" | "http";

/** 市场里的一个 MCP 服务（列表项）。 */
export type MarketMcp = {
  owner: string;
  name: string;
  displayName: string;
  description: string;
  categories: string[];
  callVolume: number;
  /** 托管型：需先在 ModelScope 部署，匿名装不了。 */
  hosted: boolean;
  source?: string;
  sourceUrl?: string;
  license?: string;
  updatedAt?: number;
  fromSiteAuthor?: string;
  /** 已装到 mcp.json 时的 server 名。 */
  installedName?: string;
};

/** 市场 MCP 的一个可安装启动配置变体。 */
export type McpVariant = {
  name: string;
  platform: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  env: Record<string, string>;
  headers: Record<string, string>;
};

/** 一个 MCP 服务器（对应 `~/.amicrew/mcp.json` 里的一条）。 */
export type McpServer = {
  name: string;
  transport: McpTransport;
  /** stdio → `command args...`；http → url。 */
  target: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  cwd?: string;
  enabled: boolean;
  exposure: "codemode" | "deferred" | "direct" | "hidden";
  /**
   * 条目来源 —— 只在「某个 Bot 的生效列表」里出现：
   * `global` = 从全局继承（只读），`bot` = 本 Bot 专属（可改）。
   */
  scope?: "global" | "bot";
  description?: string;
  timeout?: number;
  /** 校验错误 —— 有值说明 pi 会跳过这条配置 */
  error?: string;
};

export const rpc = {
  health: () => call<{ ok: boolean; version: string }>("health"),
  botList: () => call<{ bots: Bot[] }>("bot.list"),
  /** 侧栏聚合：排序时间 / 未读时间线 / 任务与提案角标 / 已读水位（一次拉完所有 Bot） */
  inboxSummary: () =>
    call<{ bots: InboxEntry[]; now: number; readAt: Record<string, number> }>("inbox.summary"),
  /** 标记某 Bot 已读到 at（水位存服务端，只增不减） */
  inboxMarkRead: (params: { botId: string; at: number }) =>
    call<{ readAt: Record<string, number> }>("inbox.markRead", params),
  botCreate: (params: {
    name: string;
    /** 头像预设 id（见 components/avatars.tsx） */
    avatar?: string;
    /** Bot 提示词（落 `bots/<id>/AGENT.md`），不是 bot.json 字段 */
    prompt?: string;
    tag?: string;
    /** 一句话职责描述 */
    description?: string;
    modelId?: string;
    /** 缺省时后端用用户主目录 */
    workspacePath?: string;
    /** 默认定时寒暄（缺省 true） */
    greetingSchedule?: boolean;
  }) => call<{ bot: Bot }>("bot.create", params),
  botDelete: (params: { botId: string }) => call<{ ok: true }>("bot.delete", params),
  botUpdate: (params: {
    botId: string;
    patch: Partial<
      Pick<
        Bot,
        "name" | "avatar" | "tag" | "description" | "workspacePath" | "modelId" | "thinkingLevel"
      >
    > & {
      /** Bot 提示词：服务端写进 `bots/<id>/AGENT.md` */
      prompt?: string;
    };
  }) => call<{ bot: Bot }>("bot.update", params),
  messageSend: (params: {
    botId: string;
    text: string;
    clientToken?: string;
    modelId?: string;
    thinkingLevel?: string;
    /** 附件句柄（上传返回的 ref）—— 服务端按句柄查真实文件。 */
    attachments?: { ref: string }[];
  }) => call<{
    messageId: string;
    turnId: string;
    queued?: boolean;
    command?: boolean;
    /** 内置斜杠命令的回复（多行，首行是摘要）。 */
    reply?: string;
    /** 这次输入的去向：started（开了新一轮）/ steer（插进当前回合）/ queued（排下一轮）。 */
    disposition?: "started" | "steer" | "queued";
  }>("message.send", params),
  /**
   * 列消息与回合。
   *
   * `pairs` = 成对分页：取最近 N 对「用户消息 + 它开启的那一轮」，
   * 带上 `before` 则取比它更早的 N 对（翻页用）。
   */
  messageList: (params: {
    botId: string;
    before?: number;
    limit?: number;
    pairs?: number;
  }) =>
    call<{
      messages: Message[];
      turns: Turn[];
      hasMore?: boolean;
      before?: number | null;
    }>("message.list", params),
  turnGet: (turnId: string) => call<{ turn: Turn }>("turn.get", { turnId }),
  turnAbort: (turnId: string) => call<{ aborted: boolean }>("turn.abort", { turnId }),
  turnSteer: (turnId: string, text: string) =>
    call<{ ok: boolean }>("turn.steer", { turnId, text }),
  modelList: () => call<{ models: ModelInfo[] }>("model.list"),
  modelDefault: (provider: string, modelId: string) =>
    call<{ ok: boolean }>("model.default", { provider, modelId }),
  /** 提供商目录（内置 + 自定义端点）与是否已配置。 */
  modelProviders: () => call<{ providers: ProviderInfo[] }>("model.providers"),
  /**
   * 存 API key。`answers` 按 pi 提问顺序给；给不全会返回 `needs_input`
   * （什么都不写盘），补齐后重调。
   */
  authLogin: (provider: string, answers: string[]) =>
    call<LoginOutcome>("auth.login", { provider, answers }),
  authLogout: (provider: string) =>
    call<{ ok: boolean; defaultChangedTo?: string }>("auth.logout", { provider }),
  /** 加自定义端点；给了 `apiKey` 就顺手把凭证存上。 */
  providerAdd: (input: {
    id: string;
    name?: string;
    baseUrl: string;
    api: CustomApi;
    models: string[];
    apiKey?: string;
  }) => call<{ provider: ProviderInfo; needsInput?: ProviderPrompt[] }>("model.provider.add", input),
  providerRemove: (provider: string) =>
    call<{ ok: boolean; defaultChangedTo?: string }>("model.provider.remove", { provider }),
  /** 只读扫描本机已有 CLI 的模型配置（不联网、不写盘、不回传密钥）。 */
  modelImportScan: () => call<{ sources: ImportScanSource[] }>("model.import.scan"),
  /** 按勾选来源复制模型凭证与自定义端点，并自动选定默认模型。 */
  modelImportApply: (sourceIds: string[]) =>
    call<{ results: ImportSourceResult[] }>("model.import.apply", { sourceIds }),
  /**
   * 探测自定义端点的模型列表 —— 兼作连通性测试。
   *
   * 表单未提交时传 `{ baseUrl, api, apiKey }`；已连接的端点重新打开模型选择
   * 弹窗时只传 `{ provider }`（走已存凭证，密钥不回显）。
   */
  modelProbe: (
    input: { provider: string } | { baseUrl: string; api: CustomApi; apiKey: string },
  ) => call<{ models: ProbeModel[] }>("model.probe", input),
  /**
   * 重选某个提供商已启用的模型。
   *
   * 内置提供商记在 settings.json（pi 的目录删不掉模型）；自定义端点直接改写
   * models.json 的 models 数组。取消勾选的恰好是当前默认模型时，返回值里的
   * `defaultChangedTo` 是新选中的默认模型。
   */
  modelEnableSet: (provider: string, modelIds: string[]) =>
    call<{ provider: ProviderInfo; defaultChangedTo?: string }>("model.enable.set", {
      provider,
      modelIds,
    }),
  /**
   * 改某个模型的上下文规格（最大输入 / 最大输出），写 `models.json` 的 modelOverrides。
   *
   * 字段不传 = 不动；`null` = 删掉这一项（回到缺省）；正整数 = 写入。
   */
  modelLimitsSet: (input: {
    provider: string;
    modelId: string;
    contextWindow?: number | null;
    maxTokens?: number | null;
    /** 收不收图；`null` = 删掉这一项（回到目录缺省）。 */
    vision?: boolean | null;
  }) => call<{ provider: ProviderInfo }>("model.limits.set", input),
  /** 全局配置（settings.json）—— 目前只有默认思考强度；返回的是实际生效值（缺省「高」）。 */
  settingsGet: () => call<{ defaultThinkingLevel?: string; defaultModelAuto?: boolean }>("settings.get"),
  /** 写全局配置；`defaultThinkingLevel` 传 `null` = 删掉这个键（回到缺省「高」）。 */
  settingsUpdate: (patch: { defaultThinkingLevel?: string | null }) =>
    call<{ defaultThinkingLevel?: string; defaultModelAuto?: boolean }>("settings.update", { patch }),
  // ── 消息塑形─────────────────────
  /** 读塑形配置；`defaults` 是引擎里的默认值（「恢复默认」不必在前端硬编码）。 */
  shapingGet: () => call<{ config: ShapingConfig; defaults: ShapingConfig }>("shaping.get"),
  // ── 联网搜索─────────────────────
  /** 读联网搜索配置（不含 key，只有 hasKey）。 */
  websearchGet: () => call<{ config: WebsearchConfig }>("websearch.get"),
  websearchUpdate: (patch: WebsearchPatch) =>
    call<{ config: WebsearchConfig }>("websearch.update", { patch }),
  /** 用当前配置搜一次；失败也返回 ok:false 而不是抛错。 */
  websearchTest: (params: { query?: string; provider?: WebsearchProviderId } = {}) =>
    call<{
      ok: boolean;
      provider?: WebsearchProviderId;
      resultCount?: number;
      sample?: { title: string; url: string };
      error?: string;
    }>("websearch.test", params),
  /** 只写传了的字段；服务端校验失败报 INVALID_ARGUMENT。 */
  shapingUpdate: (patch: Partial<ShapingConfig>) =>
    call<{ config: ShapingConfig }>("shaping.update", { patch }),
  // ── 提示词──────────────────────────────────────────
  /** 读提示词：global=GLOBAL.md，user=USER.md，bot=bots/{id}/AGENT.md。 */
  promptGet: (params: { scope: PromptScope; botId?: string }) =>
    call<PromptFile>("prompt.get", params),
  /** 写提示词；text 为空串 = 清空内容（保留空文件）。 */
  promptSet: (params: {
    scope: PromptScope;
    botId?: string;
    text: string;
  }) =>
    call<PromptFile>("prompt.set", params),
  // ── 记忆────────────────────────────────────
  /** 读 MEMORY.md 正文 + 预算 + 各区字数 + 提取状态（全部 Bot 级）。 */
  memoryGet: (botId: string) =>
    call<{
      path: string;
      text: string;
      usage: MemoryUsage;
      budget: MemoryBudget;
      state: MemoryState;
      backupCount: number;
    }>("memory.get", { botId }),
  /**
   * 整份保存。超预算抛 `INVALID_ARGUMENT`，`data.usage` 带各区字数（页面标红用）。
   * 缺两区标题时服务端自动归到「长期」区，并把规范化后的正文回传。
   */
  memorySet: (botId: string, text: string) =>
    call<{ usage: MemoryUsage; text: string; expired: number }>("memory.set", { botId, text }),
  /** 调预算；不传的字段保持不变。 */
  memorySetBudget: (params: { botId: string; totalLimit?: number; longPercent?: number }) =>
    call<{ budget: MemoryBudget }>("memory.setBudget", params),
  memoryHistory: (botId: string, limit?: number) =>
    call<{ items: MemoryBackupItem[] }>(
      "memory.history",
      limit === undefined ? { botId } : { botId, limit },
    ),
  /** 读一份历史版本的全文（只读，不做 diff / 一键回滚）。 */
  memoryBackup: (botId: string, name: string) =>
    call<MemoryBackupItem & { text: string }>("memory.backup", { botId, name }),
  usageQuery: (botId?: string) =>
    call<{
      rows: {
        botId: string;
        date: string;
        modelId?: string;
        inputTokens: number;
        outputTokens: number;
        costUsd: number;
      }[];
    }>("usage.query", botId ? { botId } : {}),
  /** 列出该 Bot 全部平台的渠道（含未配置的）。 */
  channelList: (botId: string) => call<{ channels: ChannelView[] }>("channel.list", { botId }),
  channelConfigure: (params: {
    botId: string;
    platform: PlatformId;
    /** 凭证补丁：密钥留空 = 不修改（不传该键）；非密钥字段传 null = 显式清空。 */
    credentials?: Record<string, string | null>;
    allowedUsers?: string[];
    sourceLabel?: string;
    enabled?: boolean;
  }) => call<{ channel: ChannelView }>("channel.configure", params),
  channelSetEnabled: (botId: string, platform: PlatformId, enabled: boolean) =>
    call<{ ok: true; channel: ChannelView }>("channel.setEnabled", { botId, platform, enabled }),
  channelTest: (botId: string, platform: PlatformId) =>
    call<{ state: ChannelState; detail?: string; verified?: boolean }>("channel.test", {
      botId,
      platform,
    }),

  // ── 消息与回合─────────────────────────────────────
  /**
   * 排队中的输入（「已加入任务 / 下一轮」）。
   *
   * 不传 botId → 列出所有 Bot。
   */
  queueList: (botId?: string) =>
    call<{ queues: ({ botId: string } & PendingBucket)[] }>(
      "queue.list",
      botId ? { botId } : {},
    ),

  /**
   * 撤回一条还在排队、模型还没看到的输入。
   *
   * `bucket` 必填 —— 两处排队的删除语义不同（出队 / clearQueue 重插）。
   */
  queueCancel: (params: { botId: string; messageId: string; bucket: "steer" | "next" }) =>
    call<{ cancelled: boolean }>("queue.cancel", params),

  // ── 定时任务────────────────────────────────────────
  /** 回包扩展交互请求。value 为 string | boolean | null（null = 取消）。 */
  uiRespond: (requestId: string, value: string | boolean | null) =>
    call<{ ok: true }>("ui.respond", { requestId, value }),

  // ── 定时任务────────────────────────────────────────
  /** 不传 botId → 列出所有 Bot 的任务。 */
  cronList: (botId?: string) => call<{ tasks: CronTask[] }>("cron.list", botId ? { botId } : {}),
  cronCreate: (params: {
    botId: string;
    name: string;
    /** cron 表达式或简写（daily 09:00 / every 30m / at <ISO>）。 */
    schedule: string;
    prompt: string;
    timezone?: string;
    enabled?: boolean;
    /** 执行位置；缺省主会话。 */
    target?: "main" | "session";
    /** 独立会话每天一份（缺省 true）；仅 target=session 时生效。 */
    fresh?: boolean;
    /** 忙时退避；不传 = 到点直接跑。**只对主会话生效**。 */
    busy?: { mode: "defer"; retryMs?: number; idleMs?: number };
    clientToken?: string;
  }) => call<{ task: CronTask }>("cron.create", params),
  cronUpdate: (params: {
    botId: string;
    taskId: string;
    patch: {
      name?: string;
      prompt?: string;
      schedule?: string;
      timezone?: string;
      enabled?: boolean;
      /** 传 "main" = 改回主会话（服务端会摘掉该字段）。 */
      target?: "main" | "session";
      /** 独立会话每天一份（缺省 true；服务端会在切回主会话时自动清掉）。 */
      fresh?: boolean;
      /** 传 null = 关掉退避（服务端会摘掉该字段）。**只对主会话生效**。 */
      busy?: { mode: "defer"; retryMs?: number; idleMs?: number } | null;
    };
  }) => call<{ task: CronTask }>("cron.update", params),
  cronToggle: (params: { botId: string; taskId: string; enabled: boolean }) =>
    call<{ task: CronTask }>("cron.toggle", params),
  cronDelete: (params: { botId: string; taskId: string }) =>
    call<{ ok: true; taskId: string }>("cron.delete", params),
  /** 列分身记录（最新在前）。 */
  avatarList: (params: { botId: string; limit?: number }) =>
    call<{ avatars: AvatarTask[] }>("avatar.list", params),
  /** 执行记录（最新在前）；before 为 startedAt 排他上界，用于翻页。 */
  cronRuns: (params: { botId: string; taskId: string; limit?: number; before?: number }) =>
    call<{ runs: CronRun[] }>("cron.runs", params),

  // ── 任务列表 ────────────────────────────────────────────────────────

  taskList: (params: { botId: string; includeRejected?: boolean }) =>
    call<{
      tasks: BotTask[];
      state: TaskListState;
      available: number;
      proposed: number;
      /** 执行中的条数（runner 已领走、回合未结束）。 */
      running: number;
      /** runner 是否启用（区分「在等下一次检查」和「停用了」）。 */
      runnerEnabled: boolean;
      /** runner 下次检查时刻（界面倒计时圈用它）。 */
      runnerNextRunAt?: number;
    }>("task.list", params),
  /** runner 设置：静默窗（毫秒）；null = 恢复缺省 10 分钟。 */
  taskRunnerConfig: (params: { botId: string; idleMs: number | null }) =>
    call<{ state: TaskListState }>("task.runnerConfig", params),
  /** 立即执行队首任务（跳过静默期与 2 分钟 tick）。 */
  taskRunNow: (params: { botId: string }) => call<{ ok: true }>("task.runNow", params),
  taskCreate: (params: {
    botId: string;
    description: string;
    reason?: string;
    priority?: TaskPriority;
  }) => call<{ task: BotTask }>("task.create", params),
  taskDecide: (params: { botId: string; taskId: string; approve: boolean; reason?: string }) =>
    call<{ task: BotTask }>("task.decide", params),
  taskUpdate: (params: {
    botId: string;
    taskId: string;
    description?: string;
    reason?: string;
    priority?: TaskPriority;
  }) => call<{ task: BotTask }>("task.update", params),
  taskRetry: (params: { botId: string; taskId: string }) =>
    call<{ task: BotTask }>("task.retry", params),
  taskDelete: (params: { botId: string; taskId: string }) =>
    call<{ ok: true; taskId: string }>("task.delete", params),

  // ── Bot 编排（派发记录）──────────────────────────────────────────
  /** 派发记录（最新在前）；不传 botId → 全部 Bot。 */
  botDispatchList: (params?: { botId?: string; limit?: number }) =>
    call<{ dispatches: BotDispatch[] }>("bot.dispatch.list", params ?? {}),

  // ── 文件─────────────────────────────────────────
  /** 列一层工作目录；`path` 为相对路径（"" = 根）。 */
  fileTree: (params: { botId: string; path?: string }) =>
    call<{ path: string; entries: WorkspaceEntry[] }>("file.tree", params),
  /** 在系统文件管理器里打开该 Bot 的工作目录（服务端 spawn，浏览器做不到）。 */
  fileReveal: (params: { botId: string }) =>
    call<{ ok: true; path: string }>("file.reveal", params),
  /** 列任意目录下的一层子目录（工作目录选择器用）；不传 path = 用户主目录。 */
  fsListDirs: (params?: { path?: string }) => call<DirListing>("fs.listDirs", params ?? {}),

  // ── 技能─────────────────────────────────────────────
  /** 列技能；传 botId → 该 Bot 可见的（全局 + 专属）。 */
  skillList: (botId?: string) => call<{ skills: Skill[] }>("skill.list", botId ? { botId } : {}),
  /** 取技能详情（含 SKILL.md 全文）。 */
  skillGet: (params: { id: string; botId?: string }) =>
    call<{ skill: Skill & { content: string; body: string } }>("skill.get", params),
  /** 新建 / 修改技能（frontmatter 由服务端统一生成）。 */
  skillSave: (params: {
    id: string;
    botId?: string;
    name?: string;
    description: string;
    content: string;
    disableModelInvocation?: boolean;
  }) => call<{ skill: Skill }>("skill.save", params),
  /** 删除技能（连目录一起删）。 */
  skillDelete: (params: { id: string; botId?: string }) =>
    call<{ ok: true }>("skill.delete", params),
  /** 启停技能；不传 botId → 全局启停。 */
  skillSetEnabled: (params: { id: string; botId?: string; enabled: boolean }) =>
    call<{ skill: Skill }>("skill.setEnabled", params),

  // ── 技能市场（ModelScope）────────────────────────────────────────
  /** 搜索技能市场。 */
  skillMarketSearch: (params?: { query?: string; page?: number; size?: number; category?: string }) =>
    call<{ total: number; items: MarketSkill[] }>("skill.market.search", params ?? {}),
  /** 市场分类目录。 */
  skillMarketCategories: () =>
    call<{ categories: { id: string; name: string }[] }>("skill.market.categories", {}),
  /** 市场技能详情（含文件清单）。 */
  skillMarketDetail: (params: { owner: string; name: string }) =>
    call<{ skill: MarketSkill & { files: string[] } }>("skill.market.detail", params),
  /** 从市场安装技能（传 botId → 装到该 Bot 的专属目录）。 */
  skillMarketInstall: (params: { owner: string; name: string; botId?: string }) =>
    call<{ id: string; dir: string; files: string[]; sourceUrl?: string }>(
      "skill.market.install",
      params,
    ),
  /** 卸载市场技能（删本地目录）。 */
  skillMarketUninstall: (params: { id: string; botId?: string }) =>
    call<{ ok: boolean; dir?: string }>("skill.market.uninstall", params),

  // ── MCP──────────────────────────────────────────────
  /** 列 MCP 服务器（配置在 `~/.amicrew/mcp.json`）。 */
  mcpList: (params?: { botId?: string }) =>
    call<{ servers: McpServer[]; error?: string }>("mcp.list", params ?? {}),
  /** 取单个 MCP 服务器。 */
  mcpGet: (params: { name: string }) =>
    call<{ server: McpServer }>("mcp.get", params),
  /** 新建 / 修改 MCP 服务器。 */
  mcpSave: (params: {
    name: string;
    transport: McpTransport;
    command?: string;
    args?: string[];
    url?: string;
    env?: Record<string, string>;
    headers?: Record<string, string>;
    cwd?: string;
    enabled?: boolean;
    exposure?: McpServer["exposure"];
    description?: string;
    timeout?: number;
    /** 传了 = 写该 Bot 的专属配置（只对它生效）；不传 = 全局。 */
    botId?: string;
  }) => call<{ server: McpServer }>("mcp.save", params),
  /** 删除 MCP 服务器。 */
  mcpRemove: (params: { name: string; botId?: string }) =>
    call<{ ok: true }>("mcp.remove", params),
  /** 启用 / 停用 MCP 服务器。 */
  mcpSetEnabled: (params: { name: string; enabled: boolean; botId?: string }) =>
    call<{ server: McpServer }>("mcp.setEnabled", params),
  /**
   * 设置某个 Bot 允许使用的 MCP 服务器。
   * `mcpIds`：空数组 = 继承全局全部；`["*"]` = 一个都不用；其它 = 白名单。
   */
  mcpSetBotServers: (params: { botId: string; mcpIds: string[] }) =>
    call<{ bot: Bot }>("mcp.setBotServers", params),

  // ── MCP 市场（ModelScope）────────────────────────────────────────
  /** 搜索 MCP 市场。 */
  mcpMarketSearch: (params?: {
    query?: string;
    page?: number;
    size?: number;
    category?: string;
    botId?: string;
  }) => call<{ total: number; items: MarketMcp[] }>("mcp.market.search", params ?? {}),
  /** 市场分类（带数量）。 */
  mcpMarketCategories: () =>
    call<{ categories: { id: string; name: string; count: number }[] }>(
      "mcp.market.categories",
      {},
    ),
  /** 取可安装的启动配置（全部变体）。 */
  mcpMarketVariants: (params: { owner: string; name: string }) =>
    call<{ variants: McpVariant[] }>("mcp.market.variants", params),
  /** 安装（写入全局或该 Bot 的 mcp.json）。 */
  mcpMarketInstall: (params: {
    owner: string;
    name: string;
    variantIndex?: number;
    serverName?: string;
    env?: Record<string, string>;
    args?: string[];
    /** 传了 = 装给这个 Bot 自己用（不污染全局）。 */
    botId?: string;
  }) =>
    call<{ serverName: string; variant: McpVariant; updated: boolean }>(
      "mcp.market.install",
      params,
    ),
  /** 卸载（从对应作用域的文件里删掉）。 */
  mcpMarketUninstall: (params: { serverName: string; botId?: string }) =>
    call<{ ok: boolean }>("mcp.market.uninstall", params),
};
