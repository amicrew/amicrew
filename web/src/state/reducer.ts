/**
 * 应用状态 —— useReducer + Context（不引 Redux/Zustand）。
 *
 * 状态边界：
 *   - **低频结构化状态**（Bot 列表、历史消息、回合快照、模型列表）→ reducer
 *   - **高频流式文本**（delta）→ streamBuffer（React 之外，见 streamBuffer.ts）
 */
import type { Bot, InboxEntry, Message, ModelInfo, PendingBucket, ProcessBlock, ToolCall, Turn, UiRequest } from "../lib/rpc.ts";

export type AppState = {
  bots: Bot[];
  currentBotId: string | null;
  messages: Message[];
  turns: Turn[];
  /** 还有更早的历史吗（成对分页用） */
  historyHasMore: boolean;
  /** 更早一页的游标（成对分页用）：null = 已经到头 */
  historyBefore: number | null;
  models: ModelInfo[];
  /**
   * 有没有接上任何 LLM 提供商。
   *
   * null = 还不知道（引导没跑完）；false = 一个都没配 —— 左栏「配置」要在这时提醒。
   * 只在引导和模型页改动后刷新，别处不轮询。
   */
  providerConfigured: boolean | null;
  /**
   * 当前 Bot 的历史是否已加载完。
   *
   * 空态欢迎页要等它为 true 才显示 —— 否则切到有历史的 Bot 时，
   * 请求还没回来就先闪一下「有什么我可以帮你的」。
   */
  historyLoaded: boolean;
  /** 全局配置（settings.json）—— 目前只有默认思考强度。 */
  settings: { defaultThinkingLevel?: string; defaultModelAuto?: boolean };
  /** 当前 Bot 是否有进行中的回合 */
  running: boolean;
  /** 当前回合 id（用于 stop / steer） */
  runningTurnId: string | null;
  connected: boolean;
  /** 定时任务数据版本号 —— 每次 cron 事件 +1，页面据此重新拉取。 */
  cronVersion: number;
  /**
   * 各 Bot 正在跑的**异步任务**：botId → 条目列表（定时 / 分身）。
   *
   * 独立会话不写 `bot.status`（那是主会话的），所以侧栏的「异步任务」标签只能靠这里。
   * 主会话的运行状态仍由 `bot.status` 的 dot 表达，两者互不干扰。
   */
  asyncTasks: Record<string, AsyncTaskTag[]>;
  /** 任务列表数据版本号 —— 每次 task.changed 事件 +1。 */
  taskVersion: number;
  /** 派发记录数据版本号 —— 每次 bot.dispatch.* 事件 +1。 */
  dispatchVersion: number;
  /**
   * 侧栏聚合（未读时间线 / 任务角标 / 排序时间）—— botId → 聚合项。
   *
   * 走整份替换：「每轮终答复时间线」是服务端算出来的，增量语义对不上号。
   */
  inbox: Record<string, InboxEntry>;
  /**
   * 已读水位（botId → 最后读到的消息时间戳）—— 存服务端。
   *
   * 原先存 localStorage：按 origin 隔离，localhost:5176 / 127.0.0.1:5175
   * 各一份，换地址角标就全亮（2026-12-28 实遇）。现在由服务端统一持有。
   */
  readAt: Record<string, number>;
  /**
   * 各 Bot 排队中的输入（已加入任务 / 下一轮）。
   *
   * 服务端推的是**全量快照** —— 条目何时消失由 pi / 调度器决定，
   * 增量语义对不上号。所以这里直接整份替换。
   */
  pendingQueues: Record<string, PendingBucket>;
  toast: { text: string; kind: "info" | "error" } | null;
  /** 待应答的扩展交互请求 —— 同时只会有一个。 */
  uiRequest: UiRequest | null;
  /**
   * 已点「发送」但服务端还没回显的消息（乐观回显）。
   *
   * 只存**当前 Bot** 的：切 Bot 时清空（别的 Bot 的待发项不该串到当前视图）。
   */
  pendingSends: PendingSend[];
};

/**
 * 乐观回显的待发消息。
 *
 * `id` 用 `local:` 前缀，和服务端 id 不撞；`clientToken` 是去重键 ——
 * 服务端回显（`message.created`）不带 token，所以按「同文本 + 仍处于 sending」匹配。
 */
/** 侧栏上的一枚异步任务标签（定时 / 分身）。 */
export type AsyncTaskTag = {
  kind: "cron" | "avatar";
  /** 任务 id / 分身 id */
  id: string;
  /** 任务名 / 分身标题 */
  label?: string;
  /** 开始时间戳 —— 侧栏用来算「已运行时长」 */
  startedAt: number;
  /**
   * 已跑完、但结果还没投进主会话（主会话正忙）—— 转圈改成绿勾，投递后消失。
   */
  done?: boolean;
};

export type PendingSend = {
  id: string;
  clientToken: string;
  botId: string;
  text: string;
  createdAt: number;
  /** true = 已经失败（气泡标红，可点重发）。 */
  failed?: boolean;
  /** 失败原因（气泡上展示）。 */
  error?: string;
};

export const initialState: AppState = {
  bots: [],
  currentBotId: null,
  messages: [],
  turns: [],
  historyHasMore: false,
  historyBefore: null,
  models: [],
  providerConfigured: null,
  historyLoaded: false,
  settings: {},
  running: false,
  runningTurnId: null,
  connected: false,
  cronVersion: 0,
  asyncTasks: {},
  taskVersion: 0,
  dispatchVersion: 0,
  inbox: {},
  readAt: {},
  pendingQueues: {},
  toast: null,
  uiRequest: null,
  pendingSends: [],
};

export type Action =
  | { type: "bots/loaded"; bots: Bot[] }
  | { type: "bots/updated"; bot: Bot }
  | { type: "bots/patched"; botId: string; patch: Partial<Bot> }
  | { type: "bots/removed"; botId: string }
  | { type: "inbox/loaded"; entries: InboxEntry[]; readAt: Record<string, number> }
  | { type: "inbox/readAt"; readAt: Record<string, number> }
  | { type: "bot/selected"; botId: string }
  | { type: "history/loaded"; messages: Message[]; turns: Turn[]; hasMore?: boolean; before?: number | null }
  /** 往前翻页：把更早的一页**并到已有历史前面**（不替换） */
  | { type: "history/prepended"; messages: Message[]; turns: Turn[]; hasMore?: boolean; before?: number | null }
  | { type: "message/added"; message: Message }
  /** 消息被撤回（只改已有那条的标记，不增删）。 */
  | { type: "message/cancelled"; messageId: string }
  /** 乐观回显：立即插入一条「发送中」气泡。 */
  | { type: "pending/added"; pending: PendingSend }
  /** 发送失败：把该条标红（保留在列表里，可重发）。 */
  | { type: "pending/failed"; clientToken: string; error: string }
  /** 发送成功/放弃：移除该条。 */
  | { type: "pending/removed"; clientToken: string }
  | { type: "turn/upserted"; turn: Turn }
  | { type: "turn/patched"; turnId: string; patch: Partial<Turn> }
  /**
   * 过程块增量 —— 按服务端给的 seq 排序，
   * 保证 thinking 与工具调用按**发生顺序**展示。
   */
  | { type: "turn/block"; turnId: string; block: ProcessBlock }
  | { type: "run/started"; turnId: string; botId: string }
  | { type: "run/finished"; turnId: string; botId: string }
  | { type: "models/loaded"; models: ModelInfo[] }
  | { type: "providers/configured"; configured: boolean }
  | { type: "settings/loaded"; settings: { defaultThinkingLevel?: string; defaultModelAuto?: boolean } }
  | { type: "cron/changed" }
  /** 异步任务（定时 / 分身）开始 / 结束某一个（只影响侧栏标签） */
  | { type: "async/added"; botId: string; tag: AsyncTaskTag }
  | { type: "async/removed"; botId: string; kind: AsyncTaskTag["kind"]; id: string }
  /** 整份替换（从 cron.list + avatar.list 恢复初值） */
  | { type: "async/loaded"; tasks: Record<string, AsyncTaskTag[]> }
  | { type: "task/changed" }
  | { type: "dispatch/changed" }
  /** 排队快照（全量替换该 Bot 的） */
  | { type: "queue/updated"; botId: string; steer: PendingBucket["steer"]; next: PendingBucket["next"] }
  /** 拉取全量排队（页面打开 / 切换 Bot / 事件缺口后复位） */
  | { type: "queue/loaded"; queues: ({ botId: string } & PendingBucket)[] }
  | { type: "connection/changed"; connected: boolean }
  | { type: "toast/show"; text: string; kind?: "info" | "error" }
  | { type: "toast/hide" }
  | { type: "ui/request"; request: UiRequest }
  | { type: "ui/close" };

/**
 * 把一份 Bot 快照并进现有列表，**保留更新的运行状态**。
 *
 * 背景：`bot.list` / `bot.updated` 带回的是**读盘那一刻**的快照，
 * 而 `bot.status` 事件是实时的。两者交叉时，若直接用快照覆盖，
 * 会把 SSE 刚推来的「运行中」打回快照里的「完成」——
 * 于是 bot 明明在调用工具，左栏却显示「完成」。
 *
 * 判据用协议已有的 `lastInputAt`（回合起点）：它标识了「这份状态属于哪一轮」。
 * 快照的回合比已知的旧 → 保留已知的；否则用快照的。
 */
function mergeBotSnapshot(current: Bot[], incoming: Bot): Bot {
  const known = current.find((b) => b.id === incoming.id);
  if (!known) return incoming;
  const knownAt = known.lastInputAt;
  const incomingAt = incoming.lastInputAt;
  // 快照没带回合起点 → 无从比较 → 用快照（它是服务端给出的权威值）。
  if (knownAt === undefined || incomingAt === undefined) return incoming;
  // 快照更旧 → 保留已知的运行状态，但其余字段（名字/模型等）仍取快照的。
  if (incomingAt < knownAt) {
    return { ...incoming, status: known.status, lastInputAt: knownAt };
  }
  return incoming;
}

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "bots/loaded": {
      const bots = action.bots.map((b) => mergeBotSnapshot(state.bots, b));
      const currentBotId =
        state.currentBotId && bots.some((b) => b.id === state.currentBotId)
          ? state.currentBotId
          : (bots[0]?.id ?? null);
      return { ...state, bots, currentBotId };
    }

    case "bots/updated": {
      // 列表里没有它 = 新建的 Bot（bot.created 事件走的就是这条）——
      // 只 map 不追加的话，别的标签页 / 渠道里建的 Bot 永远要手动刷新才出现。
      if (!state.bots.some((b) => b.id === action.bot.id)) {
        return { ...state, bots: [...state.bots, action.bot] };
      }
      const bots = state.bots.map((b) =>
        b.id === action.bot.id ? mergeBotSnapshot(state.bots, action.bot) : b,
      );
      return { ...state, bots };
    }

    // 局部更新（bot.status 等只带变化字段的事件）
    case "bots/patched": {      const bots = state.bots.map((b) =>
        b.id === action.botId ? { ...b, ...action.patch } : b,
      );
      return { ...state, bots };
    }

    case "inbox/loaded": {
      const inbox: Record<string, InboxEntry> = {};
      for (const entry of action.entries) inbox[entry.botId] = entry;
      return { ...state, inbox, readAt: action.readAt };
    }

    case "inbox/readAt": {
      return { ...state, readAt: action.readAt };
    }

    case "bots/removed": {
      const bots = state.bots.filter((b) => b.id !== action.botId);
      const currentBotId =
        state.currentBotId === action.botId ? (bots[0]?.id ?? null) : state.currentBotId;
      return {
        ...state,
        bots,
        currentBotId,
        ...(state.currentBotId === action.botId
          ? {
              messages: [],
              turns: [],
              running: false,
              runningTurnId: null,
              pendingSends: [],
              historyLoaded: false,
            }
          : {}),
      };
    }

    case "bot/selected": {
      if (action.botId === state.currentBotId) return state;
      // 切 Bot 时清空当前视图的数据，避免串味。
      // 同时把目标 Bot 的运行状态带过来 —— 切过去时它可能正在跑。
      const target = state.bots.find((b) => b.id === action.botId);
      const running = target?.status === "running";
      return {
        ...state,
        currentBotId: action.botId,
        messages: [],
        turns: [],
        historyLoaded: false,
        historyHasMore: false,
        historyBefore: null,
        running,
        runningTurnId: null,
        // 待发气泡只属于原来那个 Bot，切走就清掉
        pendingSends: [],
      };
    }

    case "history/loaded": {
      // 重新加载历史时把「正在跑的那一轮」也恢复出来 ——
      // 服务端会把运行中回合的实时快照并进 turns（它还没落盘）。
      const active = action.turns.find((t) => t.status === "running" || t.status === "queued");
      return {
        ...state,
        messages: action.messages,
        turns: action.turns,
        historyLoaded: true,
        historyHasMore: action.hasMore ?? false,
        historyBefore: action.before ?? null,
        // 没有活跃回合 → 运行态清掉（bot.json 里的 status 可能是上次残留的）
        running: !!active,
        runningTurnId: active?.id ?? null,
        // 重载历史时也收一下待发气泡：那几条可能已经落盘了（刷新前的成功发送）
        pendingSends: action.messages.reduce(dropFirstSending, state.pendingSends),
      };
    }

    // 往前翻页：更早的一页**插到前面**（按 id 去重，保留时间顺序）
    case "history/prepended": {
      const messages = mergeById(state.messages, action.messages);
      const turns = mergeById(state.turns, action.turns);
      return {
        ...state,
        messages,
        turns,
        historyHasMore: action.hasMore ?? state.historyHasMore,
        historyBefore: action.before ?? state.historyBefore,
      };
    }

    // 只接收**当前 Bot** 的消息 —— 多 Bot 并行时别的事件不能污染当前视图
    case "message/added": {
      if (action.message.botId !== state.currentBotId) return state;
      if (state.messages.some((m) => m.id === action.message.id)) return state;
      return {
        ...state,
        messages: [...state.messages, action.message],
        // 乐观回显去重：服务端回显到了 → 把对应的「发送中」气泡收起来。
        // 按「同文本 + 仍未失败」匹配：协议回显不带 clientToken。
        // 先取最早一条 —— 连发两条相同文本时，第一条回显收第一条，顺序不会乱。
        pendingSends: dropFirstSending(state.pendingSends, action.message),
      };
    }

    case "message/cancelled": {
      // 只改状态不复插 —— 撤回的那条已经在列表里了（它当初真的发出去了）。
      const idx = state.messages.findIndex((m) => m.id === action.messageId);
      if (idx < 0 || state.messages[idx]!.cancelled) return state;
      const messages = state.messages.slice();
      messages[idx] = { ...messages[idx]!, cancelled: true };
      return { ...state, messages };
    }

    case "pending/added": {
      if (action.pending.botId !== state.currentBotId) return state;
      return { ...state, pendingSends: [...state.pendingSends, action.pending] };
    }

    case "pending/failed": {
      return {
        ...state,
        pendingSends: state.pendingSends.map((p) =>
          p.clientToken === action.clientToken ? { ...p, failed: true, error: action.error } : p,
        ),
      };
    }

    case "pending/removed": {
      const pendingSends = state.pendingSends.filter((p) => p.clientToken !== action.clientToken);
      return pendingSends.length === state.pendingSends.length ? state : { ...state, pendingSends };
    }

    case "turn/upserted": {
      if (action.turn.botId !== state.currentBotId) return state;
      const idx = state.turns.findIndex((t) => t.id === action.turn.id);
      const turns =
        idx >= 0
          ? state.turns.map((t, i) => (i === idx ? action.turn : t))
          : [...state.turns, action.turn];
      return { ...state, turns };
    }

    case "turn/patched": {
      const turns = state.turns.map((t) =>
        t.id === action.turnId ? { ...t, ...action.patch } : t,
      );
      return { ...state, turns };
    }

    // 过程块实时进过程区 —— 回合结束后由 turn/upserted 的权威快照覆盖。
    case "turn/block": {
      const turns = state.turns.map((t) => {
        if (t.id !== action.turnId) return t;
        const process = [...(t.process ?? [])];
        const seq = action.block.seq;
        if (seq === undefined) {
          // 老数据（无 seq）：直接追加
          process.push(action.block);
          return { ...t, process };
        }
        const idx = process.findIndex((p) => p.seq === seq);
        const prev = idx >= 0 ? process[idx] : undefined;
        if (prev) {
          // 同序号的块：工具块补字段，thinking / 正文块直接替换
          // （它们的正文在流式缓冲里，不进 reducer）
          process[idx] =
            prev.kind === "tool" && action.block.kind === "tool"
              ? {
                  kind: "tool",
                  seq,
                  toolCall: { ...prev.toolCall, ...action.block.toolCall },
                }
              : action.block;
        } else {
          // 按 seq 插入（事件乱序时也能排对）
          const at = process.findIndex((p) => p.seq !== undefined && p.seq > seq);
          if (at >= 0) process.splice(at, 0, action.block);
          else process.push(action.block);
        }
        return { ...t, process };
      });
      return { ...state, turns };
    }

    case "run/started":
      if (action.botId !== state.currentBotId) return state;
      return { ...state, running: true, runningTurnId: action.turnId };

    case "run/finished":
      if (action.botId !== state.currentBotId) return state;
      return {
        ...state,
        running: false,
        runningTurnId: state.runningTurnId === action.turnId ? null : state.runningTurnId,
      };

    case "models/loaded":
      return { ...state, models: action.models };

    case "providers/configured":
      return { ...state, providerConfigured: action.configured };

    case "settings/loaded":
      return { ...state, settings: action.settings };

    // 定时任务变了 —— 页面重新拉列表（具体数据不放在 reducer 里，量小且只在配置页用）
    case "cron/changed":
      return { ...state, cronVersion: state.cronVersion + 1 };

    case "async/added": {
      const cur = state.asyncTasks[action.botId] ?? [];
      const at = cur.findIndex((t) => t.kind === action.tag.kind && t.id === action.tag.id);
      // 已有同一条 → 原地替换（「运行中 → 已完成待投递」就是靠这个翻成绿勾）
      if (at >= 0) {
        const next = cur.slice();
        next[at] = action.tag;
        return { ...state, asyncTasks: { ...state.asyncTasks, [action.botId]: next } };
      }
      return {
        ...state,
        asyncTasks: { ...state.asyncTasks, [action.botId]: [...cur, action.tag] },
      };
    }

    case "async/removed": {
      const cur = state.asyncTasks[action.botId];
      if (!cur) return state;
      const next = cur.filter((t) => !(t.kind === action.kind && t.id === action.id));
      if (next.length === cur.length) return state;
      const map = { ...state.asyncTasks };
      // 空数组就删 key —— 否则会攒下一堆无意义的空项
      if (next.length) map[action.botId] = next;
      else delete map[action.botId];
      return { ...state, asyncTasks: map };
    }

    case "async/loaded":
      return { ...state, asyncTasks: action.tasks };

    // 任务列表变了 —— 同理，只打版本号
    case "task/changed":
      return { ...state, taskVersion: state.taskVersion + 1 };

    // 派发记录变了 —— 同理，只打版本号
    case "dispatch/changed":
      return { ...state, dispatchVersion: state.dispatchVersion + 1 };

    case "queue/updated": {
      const { steer, next } = action;
      // 两处都空 → 直接删掉这个 Bot 的条目（面板据此隐藏）
      if (steer.length === 0 && next.length === 0) {
        if (!state.pendingQueues[action.botId]) return state;
        const queues = { ...state.pendingQueues };
        delete queues[action.botId];
        return { ...state, pendingQueues: queues };
      }
      return {
        ...state,
        pendingQueues: { ...state.pendingQueues, [action.botId]: { steer, next } },
      };
    }

    case "queue/loaded": {
      // 全量替换（服务端是权威）：先全清，再写入非空的。
      const queues: Record<string, PendingBucket> = {};
      for (const q of action.queues) {
        if (q.steer.length === 0 && q.next.length === 0) continue;
        queues[q.botId] = { steer: q.steer, next: q.next };
      }
      return { ...state, pendingQueues: queues };
    }

    case "connection/changed":
      return { ...state, connected: action.connected };

    case "toast/show":
      return {
        ...state,
        toast: { text: action.text, kind: action.kind ?? "info" },
      };

    case "toast/hide":
      return { ...state, toast: null };

    // 扩展交互请求 —— 新请求覆盖旧的（扩展不应并发提问）。
    case "ui/request":
      return { ...state, uiRequest: action.request };

    case "ui/close":
      return { ...state, uiRequest: null };

    default:
      return state;
  }
}

/** 合并工具调用：按 id 覆盖，保留顺序。 */
export function mergeToolCalls(
  existing: ToolCall[] | undefined,
  incoming: ToolCall[],
): ToolCall[] {
  const base = existing ?? [];
  const map = new Map(base.map((c) => [c.id, c]));
  for (const call of incoming) {
    const prev = map.get(call.id);
    map.set(call.id, prev ? { ...prev, ...call } : call);
  }
  return [...map.values()];
}

/**
 * 合并两批历史条目 —— 按 id 去重（后来者覆盖），再按 createdAt 升序。
 *
 * 翻页时新一页与已有历史可能有重叠（边界那一对）→ 必须去重，
 * 否则同一条消息会显示两遍。
 */
/**
 * 服务端回显了一条用户消息 → 收起对应的「发送中」气泡。
 *
 * 只收 **未失败** 的（失败的那条已经明明白白告诉用户「没发出去」，
 * 不能因为别处来了一条同文本的消息就默默消失）。
 * 匹配键是文本 —— 服务端回显不带 clientToken（协议没这个字段，
 * 加它要改服务端且旧会话历史读不出来，收益不抵成本）。
 */
function dropFirstSending(pending: PendingSend[], echo: Message): PendingSend[] {
  if (pending.length === 0) return pending;
  if (echo.source.kind !== "user") return pending;
  const idx = pending.findIndex((p) => !p.failed && p.text === echo.text);
  if (idx < 0) return pending;
  return [...pending.slice(0, idx), ...pending.slice(idx + 1)];
}

function mergeById<T extends { id: string; createdAt: number }>(base: T[], incoming: T[]): T[] {
  if (incoming.length === 0) return base;
  const map = new Map(base.map((item) => [item.id, item]));
  for (const item of incoming) {
    const prev = map.get(item.id);
    map.set(item.id, prev ? { ...prev, ...item } : item);
  }
  return [...map.values()].sort((a, b) => a.createdAt - b.createdAt);
}
