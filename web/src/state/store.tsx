/**
 * 应用上下文 —— Provider + hooks。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  type Dispatch,
  type ReactNode,
} from "react";
import { rpc, RpcFailure, type Bot, type Message, type MessageSource, type PendingItem, type ToolCall, type Turn, type UiRequest } from "../lib/rpc";
import { subscribeEvents, type AmiCrewEvent } from "../lib/events";
import { notifyTurnDone } from "../lib/notify";
import { requestWorkspaceRefresh } from "../lib/workspaceBus";
import { initialState, reducer, type Action, type AppState, type AsyncTaskTag } from "./reducer";
import { streamBuffer } from "./streamBuffer";

type AppContextValue = {
  state: AppState;
  dispatch: Dispatch<Action>;
  /** 发送一条用户输入。返回是否发送成功（失败时输入要留在框里）。 */
  send: (
    text: string,
    opts?: {
      modelId?: string;
      thinkingLevel?: string;
      /** 附件句柄（上传返回的 ref）—— 服务端按句柄查真实文件。 */
      attachments?: { ref: string }[];
    },
  ) => Promise<boolean>;
  /** 中断当前回合。 */
  stop: () => Promise<void>;
  /** 选择 Bot（并加载它的历史）。 */
  selectBot: (botId: string) => Promise<void>;
  /** 往前翻一页历史（更早的 N 对）。 */
  loadOlder: () => Promise<void>;
  /** 刷新 Bot 列表。 */
  refreshBots: () => Promise<void>;
  /** 提示条。 */
  toast: (text: string, kind?: "info" | "error") => void;
  /** 应答扩展交互请求。value 为 null 表示取消。 */
  respondUi: (value: string | boolean | null) => Promise<void>;
  /** 标记某 Bot 已读到 at（已读水位存服务端）。 */
  markRead: (botId: string, at: number) => Promise<void>;
};

const AppContext = createContext<AppContextValue | null>(null);

/** 历史默认加载几对「用户消息 + bot 的那一轮」。 */
const DEFAULT_PAGE_PAIRS = 5;

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp 必须在 AppProvider 内使用");
  return ctx;
}

/** 只读状态（不需要 dispatch 的组件用这个，避免多余重渲染）。 */
export function useAppState(): AppState {
  return useApp().state;
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initialState);

  /**
   * 当前选中的 Bot —— 走 ref，不走 state。
   *
   * 事件订阅在挂载时建立一次（空依赖 effect），handleEvent 因此永远持有
   * **首次渲染**的闭包，其 state 是 initialState（currentBotId = null）。
   * 服务重启后 SSE 重连 → 服务端判定 seq 断层 → 发 sync.required →
   * reloadCurrent() 读 state.currentBotId 拿到 null → 静默不刷新，
   * 于是「重启后的新消息不显示」。
   * 用 ref 持有最新值，闭包过期也读得到。
   */
  const currentBotIdRef = useRef<string | null>(null);
  useEffect(() => {
    currentBotIdRef.current = state.currentBotId;
  }, [state.currentBotId]);

  /** Bot 列表 —— 同样走 ref：事件回调里要按 id 查名字（完成提示的标题用）。 */
  const botsRef = useRef<Bot[]>([]);
  useEffect(() => {
    botsRef.current = state.bots;
  }, [state.bots]);

  /** 往前翻页的游标（走 ref，避免闭包拿到过期的 state） */
  const historyCursorRef = useRef<{ hasMore: boolean; before: number | null }>({
    hasMore: false,
    before: null,
  });
  useEffect(() => {
    historyCursorRef.current = {
      hasMore: state.historyHasMore,
      before: state.historyBefore,
    };
  }, [state.historyHasMore, state.historyBefore]);
  /** 翻页进行中（防重复触发） */
  const loadingOlderRef = useRef(false);

  // toast 必须**身份稳定** —— 它会被组件放进 useEffect / useCallback 的依赖里。
  // 每次渲染都新建函数的话：请求失败 → toast → state 变 → 重渲染 → toast 换身份
  // → 依赖变化 → effect 重跑 → 再失败 → 死循环（弹不完的 toast）。
  const toast = useCallback((text: string, kind: "info" | "error" = "info") => {
    dispatch({ type: "toast/show", text, kind });
    window.setTimeout(() => dispatch({ type: "toast/hide" }), 2600);
  }, []);

  // ── 初始加载 ────────────────────────────────────────────────
  /** 组件是否还挂着（引导流程可能跨重启重试，卸后不许再 dispatch）。 */
  const mountedRef = useRef(false);

  /**
   * 引导：拉 Bot / 模型 / 设置 → 选中第一个 Bot → 载历史与排队。
   *
   * 抽成函数是因为它有两个调用点：首次挂载，以及「重连时还没选中任何 Bot」。
   * 后者很常见：页面恰好在服务重启窗口里打开 → botList() 直接失败 →
   * currentBotId 永远是 null → 就算 SSE 重连成功、sync.required 到达，
   * reloadCurrent() 也会因读不到 botId 而默默什么都不做。
   */
  async function bootstrap(): Promise<void> {
    try {
      const [{ bots }, { models }, settings] = await Promise.all([
        rpc.botList(),
        rpc.modelList(),
        rpc.settingsGet().catch(() => ({}) as { defaultThinkingLevel?: string }),
      ]);
      if (!mountedRef.current) return;
      dispatch({ type: "bots/loaded", bots });
      // 同步写 ref：下面的 loadAsyncRunning 要按 Bot 列表查分身，
      // 而 SSE 的 onOpen 往往早于 bootstrap 完成（那时 botsRef 还是空的）。
      botsRef.current = bots;
      // 侧栏的异步任务行（独立会话定时 / 分身）—— 页面刷新后靠它恢复
      void loadAsyncRunning();
      dispatch({ type: "models/loaded", models });
      dispatch({ type: "settings/loaded", settings });
      // 有没有接上模型 —— 左栏「配置」靠它提醒。辅助信息，不阻断引导。
      void rpc
        .modelProviders()
        .then(({ providers }) => {
          if (mountedRef.current) {
            dispatch({
              type: "providers/configured",
              configured: providers.some((p) => p.configured),
            });
          }
        })
        .catch(() => {
          // 拉不到就不提醒：宁可少一个提醒，也不要误报「没配模型」
        });
      // 侧栏聚合（未读 / 角标 / 排序）不阻断引导：拉不到就等事件再补
      void loadInbox();
      const first = bots[0];
      if (first) {
        // 同步写 ref：下面 loadHistory 之后若立刻来一次 sync.required，
        // 不能等 state→ref 的那个 effect（它要等一次渲染）。
        currentBotIdRef.current = first.id;
        dispatch({ type: "bot/selected", botId: first.id });
        await loadHistory(first.id);
        // 刷新页面 / 重连后排队队列不能凭空消失
        await loadQueues();
      }
    } catch (err) {
      if (mountedRef.current) toast(`加载失败：${describe(err)}`, "error");
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    void bootstrap();
    return () => {
      mountedRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── 事件订阅 ────────────────────────────────────────────────
  /**
   * 拉一次「正在跑的异步任务」（独立会话定时任务 + 分身）。
   *
   * 事件是增量的，页面一重载就没了 —— 侧栏的异步任务标签靠它恢复初值。
   * 只在连上时拉一次，不轮询（后续变化由 cron.run.* / avatar.* 事件维护）。
   */
  async function loadAsyncRunning(): Promise<void> {
    const tasks: Record<string, AsyncTaskTag[]> = {};
    const push = (botId: string, tag: AsyncTaskTag): void => {
      (tasks[botId] ??= []).push(tag);
    };
    try {
      const { tasks: cronTasks } = await rpc.cronList();
      for (const t of cronTasks) {
        if (t.target !== "session" || !t.running) continue;
        push(t.botId, {
          kind: "cron",
          id: t.id,
          label: t.name,
          startedAt: t.running?.startedAt ?? Date.now(),
        });
      }
    } catch {
      // 拉不到就算了：不该因为一个辅助标识把页面初始化拖失败
    }
    try {
      const botIds = botsRef.current.map((b) => b.id);
      const lists = await Promise.all(
        botIds.map((id) =>
          rpc
            .avatarList({ botId: id, limit: 20 })
            .then((r) => ({ id, avatars: r.avatars }))
            .catch(() => ({ id, avatars: [] })),
        ),
      );
      for (const { id, avatars } of lists) {
        for (const a of avatars) {
          if (a.status !== "running" && a.status !== "queued" && !a.pendingDelivery) continue;
          push(id, {
            kind: "avatar",
            id: a.id,
            label: a.title ?? a.id,
            startedAt: a.startedAt,
            ...(a.pendingDelivery ? { done: true } : {}),
          });
        }
      }
    } catch {
      // 同上
    }
    dispatch({ type: "async/loaded", tasks });
  }

  /**
   * 拉一次侧栏聚合（未读时间线 / 任务角标 / 排序时间 / 已读水位）。
   *
   * 时间线和已读水位都在服务端，未读数由侧栏相减。辅助信息，失败就静默等下一次事件。
   */
  async function loadInbox(): Promise<void> {
    try {
      const { bots: entries, readAt } = await rpc.inboxSummary();
      if (!mountedRef.current) return;
      dispatch({ type: "inbox/loaded", entries, readAt });
      // 一次性迁移：老版本把水位存浏览器 localStorage，升级后服务端是空的
      // —— 不搬过去的话，升级后第一次打开角标会全亮一遍。
      void migrateLocalReadAt(readAt);
    } catch {
      // 不打断主流程
    }
  }

  /**
   * 把老版本存在 localStorage 的已读水位搬到服务端（只搬一次）。
   *
   * 服务端已有水位就什么都不做；搬完删掉本地键，避免下次又搬。
   */
  async function migrateLocalReadAt(server: Record<string, number>): Promise<void> {
    if (Object.keys(server).length > 0) return;
    let local: Record<string, number> = {};
    try {
      const raw = window.localStorage.getItem("amicrew:readAt");
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const [botId, at] of Object.entries(parsed ?? {})) {
        if (typeof at === "number" && Number.isFinite(at)) local[botId] = at;
      }
    } catch {
      return;
    }
    if (Object.keys(local).length === 0) return;
    let latest = server;
    for (const [botId, at] of Object.entries(local)) {
      try {
        const res = await rpc.inboxMarkRead({ botId, at });
        latest = res.readAt;
      } catch {
        return; // 搬失败就留着本地键，下次再试
      }
    }
    try {
      window.localStorage.removeItem("amicrew:readAt");
    } catch {
      // 隐私模式删不掉：无害，服务端已有水位后上面的守卫就不会再进
    }
    if (mountedRef.current) dispatch({ type: "inbox/readAt", readAt: latest });
  }

  /**
   * 标记某 Bot 已读到 `at`（水位存服务端，只增不减）。
   *
   * 失败只告警不弹 toast：这是后台辅助动作，下次切过去还会再试。
   */
  const markRead = useCallback(async (botId: string, at: number): Promise<void> => {
    try {
      const { readAt } = await rpc.inboxMarkRead({ botId, at });
      if (mountedRef.current) dispatch({ type: "inbox/readAt", readAt });
    } catch {
      // 静默：下个渲染周期还会重试
    }
  }, []);

  /**
   * 防抖后刷新聚合 —— 一轮回合会连着推 message / turn / bot.status 多条事件，
   * 每条都拉一遍纯属浪费；攒 600ms 拿最终态。
   */
  const inboxTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (inboxTimerRef.current !== null) window.clearTimeout(inboxTimerRef.current);
    };
  }, []);
  function scheduleInbox(): void {
    if (inboxTimerRef.current !== null) return;
    inboxTimerRef.current = window.setTimeout(() => {
      inboxTimerRef.current = null;
      void loadInbox();
    }, 600);
  }

  useEffect(() => {
    const unsubscribe = subscribeEvents(handleEvent, {
      onOpen: () => {
        dispatch({ type: "connection/changed", connected: true });
        void loadAsyncRunning();
        void loadInbox();
      },
      onError: () => dispatch({ type: "connection/changed", connected: false }),
    });
    return unsubscribe;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleEvent(e: AmiCrewEvent): void {
    const data = e.data as Record<string, unknown>;
    const turnId = (data.turnId as string | undefined) ?? e.turnId;
    // 事件的归属 Bot（envelope 层带的 filter）。多 Bot 并行时用来隔离。
    const botId = (data.botId as string | undefined) ?? e.botId ?? "";

    switch (e.topic) {
      case "message.created": {
        const message = data.message as Message | undefined;
        if (message) dispatch({ type: "message/added", message });
        // 有新动静 → 排序时间变了（仿 IM：谁刚说话谁靠上）
        scheduleInbox();
        return;
      }

      case "message.updated": {
        const message = data.message as { id?: string; cancelled?: boolean } | undefined;
        if (message?.id && message.cancelled) {
          dispatch({ type: "message/cancelled", messageId: message.id });
        }
        return;
      }

      case "turn.created": {
        if (!turnId) return;
        // 回合骨架必须**立即**进 reducer —— 否则进行中的回合没有 Turn 对象，
        // 流式文本（delta）写进缓冲区也没人订阅，界面会一直空白。
        dispatch({
          type: "turn/upserted",
          turn: {
            id: turnId,
            botId,
            sessionId: e.sessionId ?? "",
            inputMessageId: (data.inputMessageId as string | undefined) ?? "",
            status: "running",
            createdAt: e.ts,
          },
        });
        dispatch({ type: "run/started", turnId, botId });
        return;
      }

      case "turn.started": {
        if (!turnId) return;
        dispatch({ type: "run/started", turnId, botId });
        dispatch({
          type: "turn/patched",
          turnId,
          patch: {
            status: "running",
            ...(typeof data.modelId === "string" ? { modelId: data.modelId } : {}),
          },
        });
        return;
      }

      // 高频：只写缓冲区，不进 reducer
      case "turn.output.delta": {
        if (!turnId) return;
        const seq = typeof data.seq === "number" ? data.seq : undefined;
        if (seq === undefined) {
          // 老服务端没有块序号 —— 只能追加到整段正文
          streamBuffer.appendText(turnId, String(data.text ?? ""));
          return;
        }
        // 正文分段（与 thinking / 工具调用共用一套 seq，按发生顺序展示）
        const isNew = streamBuffer.appendSegment(turnId, seq, String(data.text ?? ""));
        if (isNew) {
          dispatch({ type: "turn/block", turnId, block: { kind: "text", seq } });
        }
        return;
      }

      case "turn.output.snapshot": {
        if (!turnId) return;
        streamBuffer.setText(turnId, String(data.text ?? ""));
        dispatch({ type: "turn/patched", turnId, patch: { answer: String(data.text ?? "") } });
        return;
      }

      // 用量更新（每次 LLM 请求结束后）—— 状态栏实时刷新
      case "turn.usage": {
        if (!turnId) return;
        const usage = data.usage as Turn["usage"];
        const requests = typeof data.requests === "number" ? data.requests : undefined;
        dispatch({
          type: "turn/patched",
          turnId,
          patch: { ...(usage ? { usage } : {}), ...(requests !== undefined ? { requests } : {}) },
        });
        return;
      }

      case "turn.thinking": {
        if (!turnId) return;
        const seq = typeof data.seq === "number" ? data.seq : undefined;
        if (seq === undefined) return; // 老服务端没有块序号，无法保序
        // 文本进缓冲区（高频，不触发 re-render）；
        // 只有**新块**才进 reducer（结构性变化，低频）。
        const isNew = streamBuffer.setThinking(turnId, seq, String(data.text ?? ""));
        if (isNew) {
          dispatch({ type: "turn/block", turnId, block: { kind: "thinking", seq } });
        }
        return;
      }

      case "turn.tool.started":
      case "turn.tool.updated":
      case "turn.tool.ended": {
        if (!turnId) return;
        // 工具调用进 reducer 的 turn.process —— 卡片能实时出现，
        // 并按服务端给的 seq 与 thinking 块交错排序。
        // 回合结束后由 turn/upserted 的权威快照替换。
        const call = toToolCall(data);
        const seq = typeof data.seq === "number" ? data.seq : undefined;
        if (!call || seq === undefined) return;
        dispatch({ type: "turn/block", turnId, block: { kind: "tool", seq, toolCall: call } });
        return;
      }

      case "turn.completed":
      case "turn.aborted":
      case "turn.failed": {
        const turn = data.turn as Turn | undefined;
        // 完成提示（声音 / tab 计数）—— 旁路，不进 reducer。
        // source 由服务端随终态事件发出：只有用户发起的回合才提示。
        const status =
          turn?.status ??
          (e.topic === "turn.failed" ? "failed" : e.topic === "turn.aborted" ? "aborted" : "completed");
        const doneBotId = turn?.botId ?? botId;
        notifyTurnDone(
          data.source as MessageSource | undefined,
          status,
          botsRef.current.find((b) => b.id === doneBotId)?.name,
        );
        // 回合里可能新建了文件 → 右栏工作目录跟着刷新（与提示音同一个信号）
        requestWorkspaceRefresh(doneBotId);
        if (turn) {
          dispatch({ type: "turn/upserted", turn });
          if (turn.answer) streamBuffer.setText(turn.id, turn.answer);
          // 文本已进 reducer 的 Turn 快照 —— 清掉实时缓冲，否则长会话会一直涨内存
          streamBuffer.clear(turn.id);
        }
        dispatch({ type: "run/finished", turnId: turn?.id ?? turnId ?? "", botId: turn?.botId ?? botId });
        // 新一轮终答复落地 → 未读数与排序都要更新
        scheduleInbox();
        return;
      }

      case "bot.status": {
        // 只带变化字段 —— 必须合并，不能整体替换（否则会把 name 等字段抹成空）
        const botId = data.botId as string | undefined;
        if (!botId) return;
        dispatch({
          type: "bots/patched",
          botId,
          patch: {
            status: data.status as Bot["status"],
            ...(typeof data.lastInputAt === "number"
              ? { lastInputAt: data.lastInputAt }
              : {}),
            ...(typeof data.elapsedMs === "number"
              ? { lastDurationMs: data.elapsedMs }
              : {}),
            ...(Array.isArray(data.channels)
              ? { channels: data.channels as Bot["channels"] }
              : {}),
          },
        });
        return;
      }

      case "bot.updated":
      case "bot.created": {
        const bot = data.bot as Bot | undefined;
        if (bot) dispatch({ type: "bots/updated", bot });
        return;
      }

      case "bot.deleted": {
        const botId = data.botId as string | undefined;
        if (!botId) return;
        dispatch({ type: "bots/removed", botId });
        return;
      }

      // 定时任务变化 —— 只打版本号，具体列表由配置页自己拉
      case "cron.task.created":
      case "cron.task.updated":
      case "cron.task.deleted": {
        dispatch({ type: "cron/changed" });
        return;
      }

      // 任务列表变化 —— 只打版本号，页面自己重拉
      case "task.changed": {
        dispatch({ type: "task/changed" });
        // 侧栏角标里的「任务 / 提案」跟着变
        scheduleInbox();
        return;
      }

      // 定时运行 —— 维护独立会话的「异步任务」标签
      case "cron.run.started":
      case "cron.run.completed": {
        dispatch({ type: "cron/changed" });
        const run = data.run as
          | {
              id?: string;
              botId?: string;
              taskId?: string;
              status?: string;
              error?: string;
              target?: string;
              startedAt?: number;
            }
          | undefined;
        const runBotId = run?.botId ?? botId;
        // 独立会话的定时任务不写 bot.status（那是主会话的）→ 侧栏标签靠这里维护
        if (run?.target === "session" && run.taskId && runBotId) {
          const taskName = typeof data.taskName === "string" ? data.taskName : undefined;
          dispatch(
            e.topic === "cron.run.started"
              ? {
                  type: "async/added",
                  botId: runBotId,
                  tag: {
                    kind: "cron",
                    id: run.taskId,
                    ...(taskName ? { label: taskName } : {}),
                    startedAt: run.startedAt ?? Date.now(),
                  },
                }
              : { type: "async/removed", botId: runBotId, kind: "cron", id: run.taskId },
          );
        }
        return;
      }

      // 分身 —— 维护侧栏的「分身」标签
      case "avatar.started":
      case "avatar.completed":
      case "avatar.delivered": {
        const avatar = data.avatar as
          | {
              id?: string;
              botId?: string;
              title?: string;
              startedAt?: number;
              pendingDelivery?: boolean;
            }
          | undefined;
        const avatarBotId = avatar?.botId ?? botId;
        if (avatar?.id && avatarBotId) {
          if (e.topic === "avatar.started") {
            dispatch({
              type: "async/added",
              botId: avatarBotId,
              tag: {
                kind: "avatar",
                id: avatar.id,
                label: avatar.title ?? avatar.id,
                startedAt: avatar.startedAt ?? Date.now(),
              },
            });
          } else if (e.topic === "avatar.completed" && avatar.pendingDelivery) {
            // 跑完了但主会话还在忙 —— 不撤，改成绿勾（原地替换）
            dispatch({
              type: "async/added",
              botId: avatarBotId,
              tag: {
                kind: "avatar",
                id: avatar.id,
                label: avatar.title ?? avatar.id,
                startedAt: avatar.startedAt ?? Date.now(),
                done: true,
              },
            });
          } else {
            // 结果已经投进主会话（或根本不需挂）—— 标签撤掉
            dispatch({ type: "async/removed", botId: avatarBotId, kind: "avatar", id: avatar.id });
          }
        }
        return;
      }

      // Bot 编排：派发开始 / 结束 —— 同理只打版本号
      case "bot.dispatch.started":
      case "bot.dispatch.completed": {
        dispatch({ type: "dispatch/changed" });
        return;
      }

      // 排队变化（已加入任务 / 下一轮）—— 服务端推的是全量快照，直接替换。
      case "queue.updated": {
        const id = (data.botId as string | undefined) || botId;
        if (!id) return;
        dispatch({
          type: "queue/updated",
          botId: id,
          steer: Array.isArray(data.steer) ? (data.steer as PendingItem[]) : [],
          next: Array.isArray(data.next) ? (data.next as PendingItem[]) : [],
        });
        return;
      }

      case "notice": {
        const level = data.level as string | undefined;
        const title = String(data.title ?? "");
        if (title) toast(title, level === "error" ? "error" : "info");
        return;
      }

      // 扩展交互请求（pi 扩展的 ctx.ui.select/confirm/input）
      case "ui.request": {
        const requestId = String(data.requestId ?? "");
        if (!requestId) return;
        const request: UiRequest = {
          requestId,
          method: (data.method as UiRequest["method"]) ?? "confirm",
          title: String(data.title ?? ""),
          ...(Array.isArray(data.options) ? { options: data.options.map(String) } : {}),
          ...(typeof data.message === "string" ? { message: data.message } : {}),
          ...(typeof data.placeholder === "string" ? { placeholder: data.placeholder } : {}),
          ...(typeof data.timeoutMs === "number" ? { timeoutMs: data.timeoutMs } : {}),
          ...(botId ? { botId } : {}),
        };
        dispatch({ type: "ui/request", request });
        return;
      }

      case "sync.required": {
        // 事件缺口（典型：服务重启，seq 从新进程重新起算）—— 重拉当前 Bot 历史。
        // 若此刻连 Bot 都还没加载出来（页面恰在重启窗口里打开），
        // reloadCurrent() 会因读不到 botId 而静默返回，于是「重连了但什么都不显示」——
        // 改走完整引导。
        if (currentBotIdRef.current) void reloadCurrent();
        else void bootstrap();
        return;
      }

      default:
        return;
    }
  }

  async function loadHistory(botId: string, opts?: { before?: number }): Promise<void> {
    try {
      const res = await rpc.messageList({
        botId,
        // 成对分页：默认只取最近 5 对（一问一答），翻页时带 before 取更早的
        pairs: DEFAULT_PAGE_PAIRS,
        ...(opts?.before !== undefined ? { before: opts.before } : {}),
      });
      if (opts?.before !== undefined) {
        // 往前翻页：并到已有历史前面（不替换）
        dispatch({
          type: "history/prepended",
          messages: res.messages,
          turns: res.turns,
          hasMore: res.hasMore,
          before: res.before ?? null,
        });
        return;
      }
      dispatch({
        type: "history/loaded",
        messages: res.messages,
        turns: res.turns,
        hasMore: res.hasMore,
        before: res.before ?? null,
      });
      // 页面刷新后，服务端会把运行中回合的**实时快照**并进 turns；
      // 把快照里的过程文本回填到流式缓冲，否则刷新后的实时区是空的。
      for (const turn of res.turns) {
        if (turn.status === "running" || turn.status === "queued") seedBuffer(turn);
      }
    } catch (err) {
      toast(`读取历史失败：${describe(err)}`, "error");
    }
  }

  async function reloadCurrent(): Promise<void> {
    const botId = currentBotIdRef.current;
    if (!botId) return;
    await loadHistory(botId);
    // 排队状态也跟着复位 —— 事件缺口期间的入队/出队一条都没收到。
    await loadQueues(botId);
  }

  /** 拉一次排队快照（页面打开 / 切 Bot / 事件缺口后）。 */
  async function loadQueues(botId?: string): Promise<void> {
    try {
      const { queues } = await rpc.queueList(botId);
      dispatch({ type: "queue/loaded", queues });
    } catch {
      // 拉不到就当没有排队 —— 不弹错（不影响主流程）
    }
  }

  /**
   * 往前翻一页历史（更早的 N 对）。
   *
   * 游标走 ref 而不是 state：翻页由滚动事件触发，
   * 拿 state 会闭包过期（同一批老坑）。
   */
  async function loadOlder(): Promise<void> {
    const botId = currentBotIdRef.current;
    if (!botId) return;
    const cursor = historyCursorRef.current;
    if (!cursor.hasMore || cursor.before === null) return;
    if (loadingOlderRef.current) return; // 防重复触发
    loadingOlderRef.current = true;
    try {
      await loadHistory(botId, { before: cursor.before });
    } finally {
      loadingOlderRef.current = false;
    }
  }

  // ── 动作 ────────────────────────────────────────────────────
  async function selectBot(botId: string): Promise<void> {
    dispatch({ type: "bot/selected", botId });
    await loadHistory(botId);
    // 切换 Bot → 换一份排队视图（别的 Bot 的队列不显示在这里）
    await loadQueues(botId);
  }

  async function refreshBots(): Promise<void> {
    try {
      const { bots } = await rpc.botList();
      dispatch({ type: "bots/loaded", bots });
    } catch (err) {
      toast(`刷新 Bot 失败：${describe(err)}`, "error");
    }
  }

  /**
   * 发一条用户消息。
   *
   * 返回**是否成功**：失败时调用方（Composer）必须把输入留在框里 ——
   * 「发送失败 + 内容被清空」是用户最难自查的一类坑（他只看到消息没出现，
   * 根本不知道自己的话去哪了）。
   *
   * 乐观回显：先插一条「发送中」气泡，服务端回显到达后由 reducer 收起来。
   * 这样点完发送就能看到自己的话 —— 不再依赖 RPC 往返（慢网 / 服务端忙时
   * 那段等待看起来就像「消息没发出去」）。
   */
  async function send(
    text: string,
    opts: {
      modelId?: string;
      thinkingLevel?: string;
      attachments?: { ref: string }[];
    } = {},
  ): Promise<boolean> {
    const botId = state.currentBotId;
    if (!botId) return false;
    const clientToken = crypto.randomUUID();
    // 斜杠命令不建回合（列表里不会有它的位置）→ 不做乐观回显，免得留一个幽灵气泡。
    const optimistic = !text.startsWith("/");
    if (optimistic) {
      dispatch({
        type: "pending/added",
        pending: {
          id: `local:${clientToken}`,
          clientToken,
          botId,
          text,
          createdAt: Date.now(),
        },
      });
    }
    try {
      const result = await rpc.messageSend({
        botId,
        text,
        clientToken,
        ...(opts.modelId ? { modelId: opts.modelId } : {}),
        ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
        ...(opts.attachments && opts.attachments.length > 0
          ? { attachments: opts.attachments }
          : {}),
      });
      // 服务端已接手：收起「发送中」气泡。
      // 正常情况下服务端在开跑前就推了 `message.created`（回显先到，reducer 已经
      // 把气泡摘了，这里是 no-op）；这里是兜底 —— 万一事件丢了，气泡也不会永远挂着。
      if (optimistic) dispatch({ type: "pending/removed", clientToken });
      // 内置斜杠命令（/model）不建回合 → 消息列表里不会有东西，
      // 得把服务端的回复回显给用户（只取首行摘要，完整列表看飞书/下次）。
      if (result.reply) toast(result.reply.split("\n")[0]!, "info");
      // 连续对话：Bot 忙时消息不会丢，而是分流到「插进当前回合 / 排下一轮」。
      // 去向由右下角的排队面板展示（服务端会推 `queue.updated`），
      // 不再用 toast —— toast 一闪而过，看不出「还挂着什么」。
      return true;
    } catch (err) {
      const why =
        err instanceof RpcFailure && err.code === "BOT_BUSY"
          ? "Bot 正忙"
          : describe(err);
      if (optimistic) {
        // 气泡留在列表里标红（用户能看见「哪句话没发出去」），同时输入框也回填
        // —— 刷新页面气泡就没了，回填才是真兜底。
        dispatch({ type: "pending/failed", clientToken, error: why });
      }
      toast(`发送失败：${why} —— 输入已保留，可直接重发`, "error");
      return false;
    }
  }

  async function stop(): Promise<void> {
    const turnId = state.runningTurnId;
    if (!turnId) return;
    try {
      const { aborted } = await rpc.turnAbort(turnId);
      toast(aborted ? "已停止本轮运行" : "该回合已经结束了");
    } catch (err) {
      toast(`停止失败：${describe(err)}`, "error");
    }
  }

  /** 应答扩展交互请求 —— 回包后立即收起弹窗。 */
  async function respondUi(value: string | boolean | null): Promise<void> {
    const request = state.uiRequest;
    if (!request) return;
    dispatch({ type: "ui/close" });
    try {
      await rpc.uiRespond(request.requestId, value);
    } catch (err) {
      // 请求可能已超时（服务端作废）—— 不打扰用户
      if (err instanceof RpcFailure && err.code === "NOT_FOUND") return;
      toast(`应答失败：${describe(err)}`, "error");
    }
  }

  const value = useMemo<AppContextValue>(
    () => ({
      state,
      dispatch,
      send,
      stop,
      selectBot,
      loadOlder,
      refreshBots,
      toast,
      respondUi,
      markRead,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

function describe(err: unknown): string {
  if (err instanceof RpcFailure) return `${err.code}: ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * 用回合快照回填流式缓冲。
 *
 * 页面刷新后缓冲区是空的，但服务端快照里带着完整的过程文本
 * （thinking / 正文段）—— 不回填的话，刷新后的实时区会是一片空白。
 */
function seedBuffer(turn: Turn): void {
  for (const block of turn.process ?? []) {
    if (block.kind === "thinking" && block.seq !== undefined && block.text) {
      streamBuffer.setThinking(turn.id, block.seq, block.text);
    }
    if (block.kind === "text" && block.seq !== undefined && block.text) {
      streamBuffer.setSegment(turn.id, block.seq, block.text);
    }
  }
  if (turn.answer) streamBuffer.setText(turn.id, turn.answer);
}

/**
 * 工具事件 → ToolCall。
 *
 * 三种事件的载荷不同：
 *   started —— 完整 toolCall
 *   updated —— 增量字段（toolCallId / name / status / resultSummary）
 *   ended   —— 完整 toolCall
 */
function toToolCall(data: Record<string, unknown>): ToolCall | null {
  const raw = data.toolCall as ToolCall | undefined;
  if (raw && typeof raw.id === "string") return raw;
  const id = typeof data.toolCallId === "string" ? data.toolCallId : null;
  if (!id) return null;
  const status = typeof data.status === "string" ? data.status : "running";
  return {
    id,
    name: typeof data.name === "string" ? data.name : "tool",
    status: status as ToolCall["status"],
    ...(typeof data.resultSummary === "string"
      ? { resultSummary: data.resultSummary }
      : {}),
  };
}

/** 合并工具调用（供组件使用）。 */
export { mergeToolCalls } from "./reducer";
export type { ToolCall };
