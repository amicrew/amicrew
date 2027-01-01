/**
 * 协议资源类型。
 *
 * 字段名与协议保持 camelCase；落盘到 bot.json 时转 snake_case（见 bots/registry.ts）。
 */

export type BotStatus = "idle" | "running" | "completed" | "failed";

/**
 * 思考强度。
 *
 * `xhigh`（极高）对应 pi 的 `xhigh` —— pi 只在模型的 `thinkingLevelMap` 显式映射了它时
 * 才提供这一档，否则 `setThinkingLevel` 会自动夹到模型支持的档位，所以这里可以放心透传。
 * `follow` 是 amicrew 自己的：跟随全局默认（settings.json 的 `defaultThinkingLevel`）。
 */
export type ThinkingLevel = "off" | "low" | "medium" | "high" | "xhigh" | "follow";

export type ChannelState = "connected" | "reconnecting" | "disconnected";

export type Bot = {
  id: string;
  name: string;
  /**
   * 头像预设 id（内置 SVG 小角色，见 `bots/avatars.ts` 的白名单）。
   *
   * 缺省 / 空串 = 没有头像，界面用**名称首字**兜底。
   */
  avatar?: string;
  tag?: string;
  /** 一句话职责描述，拼进系统提示词的 bots 段；留空则回退用 tag。 */
  description?: string;
  isPrimary: boolean;
  workspacePath: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  skillIds: string[];
  mcpIds: string[];
  /** v1：每 Bot 一条会话（UI 与渠道共用）。对应 sessions/ 下的唯一真相文件。 */
  sessionId?: string;
  /**
   * 这个 Bot 配了哪些渠道、各自什么状态（凭证存在该 Bot 目录的 `<platform>.json`）。
   * 只列**配过**的平台；未配置的平台不在里面。
   */
  channels?: { platform: string; enabled: boolean; state: ChannelState }[];
  /**
   * 渠道消息的来源标注前缀（默认 = 平台显示名，如「飞书」「Telegram」）。
   * 标注格式：`[<前缀> · <发送者>]`。置空字符串则**关闭**来源标注。
   */
  channelSourceLabel?: string;
  cronTaskIds: string[];
  status: BotStatus;
  lastInputAt?: number;
  lastDurationMs?: number;
  lastPromptPreview?: string;
};

export type Session = {
  id: string;
  botId: string;
  title?: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
};

export type MessageSource =
  | { kind: "user" }
  | { kind: "channel"; channelId: string; channelName: string; senderName?: string }
  | { kind: "cron"; taskId: string; taskName: string }
  /**
   * 留言：另一个会话往本会话追加的一句话（`amicrew_message to:"main"` / `to:"<botId>"`）。
   *
   * 只进上下文、**不触发回合** —— 典型用法是定时任务的独立会话
   * 把结论甩回主会话（那时 `taskId` / `taskName` 带着任务身份）。
   */
  | {
      kind: "note";
      fromBotId: string;
      /**
       * 留言方名字的**快照**（留言那一刻的名字）。
       *
       * 为什么不靠 id 现场查：txt 原料的重建路径（`memory/export.ts` 的 `collectDay`）
       * 只有 `details.source`、没有 Bot 名字表，查不到就只能写 id，
       * 于是 txt 与网页（显示名字）对不上。快照的副作用是**改名后历史仍记旧名** ——
       * 这是期望行为：记录忠实于当时，而不是「现在看起来叫什么」。
       */
      fromBotName?: string;
      taskId?: string;
      taskName?: string;
    }
  /**
   * 服务重启后的系统通知。
   *
   * 不是用户说的话 —— 是「我刚重启过」这条事实，作为一次输入投进会话，
   * 让模型知道自己重启过并接着汇报（见 server/selfupdate/）。
   */
  | { kind: "restart"; reason: string }
  /**
   * Bot 编排输入（派发 / 结果回投）。
   *
   * - `role: "dispatch"` —— 主 bot 把任务派给子 bot（子 bot 侧看到「谁派给我」）；
   * - `role: "result"` —— 子 bot 跑完，结果回投主 bot（主 bot 侧看到「谁交的活」）。
   *
   * 深度 1：派发进来 / 回投的回合里不能再派发（见 `server/bots/tool.ts` 护栏）。
   */
  /**
   * 分身输入（同一 Bot 的另一条并发执行线，上下文独立）。
   *
   * - `role: "task"` —— 分身自己的那一轮（独立会话，用完即弃）；
   * - `role: "result"` —— 分身跑完，结果作为一条留言直接贴进主会话（不触发回合）。
   *
   * 深度 1：分身里不能再开分身（见 `server/avatar/tool.ts` 护栏）。
   */
  | {
      kind: "avatar";
      role: "task" | "result";
      avatarId: string;
      /** 分身任务的一行标题（缺省取 task 首行截断）。 */
      title?: string;
      /** 仅 result：这次分身的结局（消息列表按它决定徽标颜色）。 */
      status?: AvatarStatus;
      /** 仅 result：跑了多久（毫秒）。 */
      durationMs?: number;
      /** 仅 result：true 表示这条结果作为回合输入触发主会话继续处理（不是纯展示留言）。 */
      triggerTurn?: boolean;
    }
  | {
      kind: "bot";
      role: "dispatch" | "result";
      /** 来源 bot（派发方 / 产出方）。 */
      fromBotId: string;
      /** 来源 bot 名字的快照（理由同 `note.fromBotName`）。 */
      fromBotName?: string;
      /** 关联的派发记录 id。 */
      dispatchId: string;
      /** 仅 result：这次派发的结局（消息列表按它决定徽标颜色）。 */
      status?: "completed" | "failed" | "aborted";
      /** 仅 result：子 Bot 跑了多久（毫秒）。 */
      durationMs?: number;
      /** 仅 result：true 表示这条结果作为回合输入触发发起方继续处理（不是纯展示留言）。 */
      triggerTurn?: boolean;
    };

/**
 * 附件描述。
 *
 * `ref` 是**不透明句柄**（附件 id），不是文件路径 ——
 * 客户端不能自报路径，否则等于让它指定服务端读哪个文件。
 * 服务端按 ref 查索引拿真实路径（见 server/storage/uploads.ts）。
 */
export type Attachment = {
  id: string;
  kind: "image" | "file";
  name: string;
  mimeType?: string;
  size?: number;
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
  /** 渠道输入的平台事件 id：幂等去重键，跨重启有效。UI 输入无此字段。 */
  platformEventId?: string;
  /**
   * 这条消息背后那一轮的 token 用量（结果类消息才有：分身结果等）。
   *
   * 结果类消息不进回合（不建 Turn），用量只能挂在消息上 —— 消息列表据此
   * 在左侧结果的脚注里显示这一趟的开销。
   */
  usage?: Usage;
  /**
   * true = 这条是**留言**（`amicrew_message to:"main"` / 后台结果贴回），
   * 不是谁对 Bot 说的话。只进上下文与消息列表，不触发回合。
   */
  note?: boolean;
  /**
   * true = 这条是**轮内补充**（steer）—— 插进正在跑的那一回合，不新开一轮。
   * 展示层据此标注「已插入当前任务」。
   */
  steered?: boolean;
  /**
   * true = 这条在排队面板上被用户点了 X 撤回。
   *
   * 只对 steered 消息有意义：它已经落盘进消息流了，撤回只能补一条标记，
   * 展示层标成灰色「已撤回」——否则消息流会与事实不符（模型永远看不到它）。
   */
  cancelled?: boolean;
};

export type ToolCallStatus = "pending" | "running" | "completed" | "failed";

export type ToolCall = {
  id: string;
  name: string;
  /** 参数摘要（不含大正文） */
  argsSummary?: string;
  /** 结果摘要（不含大正文） */
  resultSummary?: string;
  /** 大结果存 blobs/ 时的引用 */
  resultRef?: string;
  status: ToolCallStatus;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
};

/** `interrupted` = 进程没走到收尾（被杀 / 重启 / 断电），读侧由 running 壳推断出来。 */
export type TurnStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "aborted"
  | "interrupted";

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** 命中 prompt cache 的 token 数（provider 上报） */
  cacheReadTokens?: number;
  /** 写入 prompt cache 的 token 数 */
  cacheWriteTokens?: number;
  /** 当前上下文占用的 token 数（**最新一次请求后**的估算值，不累加） */
  contextTokens?: number;
  /** 模型上下文窗口上限 */
  contextWindow?: number;
  /** 上下文占用百分比（0-100，取最新一次请求后的值） */
  contextPercent?: number;
  costUsd?: number;
};

/**
 * 过程块 —— 按**发生顺序**排列（thinking / 正文 / 工具调用交错）。
 *
 * seq 是块序号：客户端据此排序，增量事件（turn.thinking / turn.output.delta /
 * turn.tool.*）与终态快照（Turn.process）用同一套序号，两边顺序不会错位。
 */
export type ProcessBlock =
  | { kind: "thinking"; seq: number; text?: string }
  /** 一条 assistant 消息的正文段（**不跨消息合并**） */
  | { kind: "text"; seq: number; text?: string }
  | { kind: "tool"; seq: number; toolCall: ToolCall };

export type Turn = {
  id: string;
  botId: string;
  sessionId: string;
  inputMessageId: string;
  status: TurnStatus;
  /** 最终答复正文 */
  answer?: string;
  /** 过程块（按发生顺序） */
  process?: ProcessBlock[];
  usage?: Usage;
  /** 本回合的 LLM 请求次数（每条 assistant 消息 = 1 次） */
  requests?: number;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  error?: { code: string; message: string; kind?: string };
  /** 出站投递状态（渠道回合） */
  delivery?: {
    channelId: string;
    state: "pending" | "delivered" | "failed";
    error?: string;
  };
};

export type FileNode = {
  name: string;
  path: string;
  kind: "file" | "dir";
  size?: number;
  children?: FileNode[];
};

export type Skill = {
  id: string;
  name: string;
  description: string;
  scope: "global" | "bot";
  botId?: string;
  enabled: boolean;
  /** SKILL.md 的绝对路径 */
  filePath?: string;
  /** 技能根目录 */
  baseDir?: string;
  /** 只能 `/skill:name` 显式调用（不进系统提示） */
  disableModelInvocation?: boolean;
  /** 加载诊断（如缺 description）—— 有值说明 pi 不会加载它 */
  error?: string;
};

export type Model = {
  id: string;
  provider: string;
  name: string;
  enabled: boolean;
  /** Token 只写不回显 */
  hasApiKey?: boolean;
};

export type UsageRow = {
  botId?: string;
  date: string;
  modelId?: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
};

/**
 * 派发状态。
 *
 * - `running` —— 子 bot 正在跑；
 * - `queued` —— 子 bot 正忙，已排队等它空闲；
 * - `completed` / `failed` / `aborted` —— 终态；
 * - `timeout` —— 等待超时（**子 bot 可能仍在跑**，记录随后会被改写）。
 */
export type BotDispatchStatus =
  | "running"
  | "queued"
  | "completed"
  | "failed"
  | "aborted"
  | "timeout";

/**
 * 一次派发（主 bot → 子 bot）的记录。
 *
 * 落盘见 `server/bots/dispatch/store.ts`（snake_case + id / created_at / modified_at / is_del）。
 */
export type BotDispatch = {
  id: string;
  /** 发起方 bot（只有主 bot 会发起）。 */
  requesterBotId: string;
  /** 目标 bot。 */
  targetBotId: string;
  /** 目标 bot 名（冗余存一份，便于展示与审计）。 */
  targetName?: string;
  /** 派过去的指令原文。 */
  prompt: string;
  status: BotDispatchStatus;
  /** 子 bot 的回合 id。 */
  turnId?: string;
  /** 子 bot 的会话 id。 */
  sessionId?: string;
  /** 子 bot 的最终答复（截断 8000 字）。 */
  answer?: string;
  /** 摘要（200 字），列表展示用。 */
  summary?: string;
  error?: string;
  /** 跑完后结果回到发起方会话时，是否自动触发一轮继续处理（默认 false=只展示）。 */
  continueOnResult?: boolean;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  createdAt: number;
  modifiedAt: number;
};

export type AvatarStatus = "queued" | "running" | "completed" | "failed" | "aborted";

/**
 * 一次分身（同一 Bot 的并发执行线）。
 *
 * 与派发的区别：执行者是**同一个我**（同一份提示词 / 技能 / 工作目录），
 * 只是上下文独立；跑完把结果回投本 Bot 主会话。落盘见 `server/avatar/store.ts`。
 */
export type AvatarTask = {
  id: string;
  botId: string;
  /** 一行标题（缺省取 task 首行截断）。 */
  title?: string;
  /** 交给分身的任务描述原文。 */
  task: string;
  status: AvatarStatus;
  turnId?: string;
  /** 分身会话 id（`a_<id>`）。 */
  sessionId?: string;
  answer?: string;
  summary?: string;
  error?: string;
  /** 分身回合的 token 用量（跑完才有）。 */
  usage?: Usage;
  /**
   * 跑完了但主会话还在运行中 —— 结果暂时投不进去，先挂着。
   *
   * 侧栏的分身行据此把转圈画成绿勾；主会话回合结束、结果投递进主会话后清掉。
   */
  pendingDelivery?: boolean;
  /** 跑完后结果回到主会话时，是否自动触发一轮继续处理（默认 false=只展示）。 */
  continueOnResult?: boolean;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  createdAt: number;
  modifiedAt: number;
};

export type EventEnvelope<T = unknown> = {
  v: 1;
  seq: number;
  ts: number;
  topic: string;
  botId?: string;
  sessionId?: string;
  turnId?: string;
  data: T;
};

export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

export type JsonRpcSuccess = {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
};

export type JsonRpcFailure = {
  jsonrpc: "2.0";
  id: string | number | null;
  error: { code: string; message: string; data?: unknown };
};

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;
