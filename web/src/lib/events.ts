/**
 * 事件类型 —— amicrew 回合事件。
 */

export type EventTopic =
  | "message.created"
  | "message.updated"
  | "turn.created"
  | "turn.started"
  | "turn.output.delta"
  | "turn.output.snapshot"
  | "turn.usage"
  | "turn.thinking"
  | "turn.tool.started"
  | "turn.tool.updated"
  | "turn.tool.ended"
  | "turn.completed"
  | "turn.aborted"
  | "turn.failed"
  | "queue.updated"
  | "model.quota_exhausted"
  | "bot.created"
  | "bot.updated"
  | "bot.deleted"
  | "bot.status"
  | "bot.dispatch.started"
  | "bot.dispatch.completed"
  | "avatar.started"
  | "avatar.completed"
  | "avatar.delivered"
  | "notice"
  | "sync.required"
  | "cron.task.created"
  | "cron.task.updated"
  | "cron.task.deleted"
  | "cron.run.started"
  | "cron.run.completed"
  | "task.changed"
  | "ui.request"
  | "heartbeat";

export type AmiCrewEvent = {
  v: number;
  seq: number;
  ts: number;
  topic: EventTopic;
  data: Record<string, unknown>;
  botId?: string;
  sessionId?: string;
  turnId?: string;
};

export type EventListener = (e: AmiCrewEvent) => void;

export type EventConnection = {
  onOpen: () => void;
  onError: () => void;
};

/** EventSource 里我们用到的那一小片接口（测试可注入假实现）。 */
export type EventSourceLike = {
  onopen: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  addEventListener(type: string, listener: (ev: { data: string }) => void): void;
  close(): void;
};

/**
 * 必须与服务端的 `ACTIVE_TOPICS_V1` 同步：服务端每帧都带 `event: <topic>`，
 * 而 EventSource 只会把帧交给**对应名字**的监听器 —— 表里漏一个 topic，
 * 该事件就静默丢失（`message` 监听器在具名事件下不会触发）。
 */
const EVENT_TOPICS: EventTopic[] = [
  "message.created",
  "message.updated",
  "turn.created",
  "turn.started",
  "turn.output.delta",
  "turn.output.snapshot",
  "turn.usage",
  "turn.thinking",
  "turn.tool.started",
  "turn.tool.updated",
  "turn.tool.ended",
  "turn.completed",
  "turn.aborted",
  "turn.failed",
  "queue.updated",
  "model.quota_exhausted",
  "bot.created",
  "bot.updated",
  "bot.deleted",
  "bot.status",
  "bot.dispatch.started",
  "bot.dispatch.completed",
  "avatar.started",
  "avatar.completed",
  "avatar.delivered",
  "notice",
  "sync.required",
  "cron.task.created",
  "cron.task.updated",
  "cron.task.deleted",
  "cron.run.started",
  "cron.run.completed",
  "task.changed",
  "ui.request",
  "heartbeat",
];

export type SubscribeOptions = {
  /** 建流函数（测试注入用）；默认 `new EventSource(url)`。 */
  createSource?: (url: string) => EventSourceLike;
  /** 首次重连延迟，默认 500ms。 */
  minDelayMs?: number;
  /** 重连延迟上限，默认 10s。 */
  maxDelayMs?: number;
  /**
   * 多久没收到任何帧（含心跳）就判定连接已死并重建，默认 30s。
   *
   * 服务端每 10s 发一个 `heartbeat` 事件，丢两个就重建。
   */
  idleTimeoutMs?: number;
  /** 探活检查间隔，默认 2s。 */
  watchdogIntervalMs?: number;
};

/**
 * SSE 订阅，**自带重连监管**。
 *
 * 为什么不能只靠浏览器的 EventSource 自动重连：
 *
 * 规范里 EventSource 只在**网络层错误**（连不上、连接被重置）时自动重连；
 * 一旦收到非 200 响应，走的是 *fail the connection* —— readyState 置 CLOSED、
 * 发一个 error、**永久不再重连**。
 *
 * 而开发时前端挂在 vite 代理后面，后端重启窗口内代理会直接回 **HTTP 500**
 * （vite 的 proxy error handler 写死的 500）。于是：重启 → SSE 撞 500 →
 * EventSource 死透 → 服务端已经起来、重启后的消息也都产生了，页面却一条不显示，
 * 只能手动刷新。这就是「重启后 web 不显示新消息」的真正根因。
 *
 * 所以这里自己接管重连：
 *   - 记住最近一次收到的 seq，重连时用 `?since=<seq>` 补发断层区间；
 *   - 按 seq 去重，重连补发与实时流重叠也不会重复渲染；
 *   - 指数退避（500ms → 10s 封顶），永不放弃。
 *
 * 还有更隐转的一种死法：连接**半开挂死**，连 `onerror` 都不触发。
 * 后端重启时 vite 代理对已经流出响应头的 SSE 连接什么都不做
 * （它只处理 `!res.headersSent` 的情形），浏览器那条 EventSource 就永远
 * 停在 OPEN，以为一切正常。既然浏览器不报错，就只能靠数据自己判断：
 * 服务端每 10s 发一个可观测的 `heartbeat` 事件，这里看到任意帧就刷新
 * `lastSeenAt`，超时（默认 30s）就主动 close + 重建。
 */
export function subscribeEvents(
  onEvent: EventListener,
  connection?: EventConnection,
  opts: SubscribeOptions = {},
): () => void {
  const createSource =
    opts.createSource ??
    ((url: string) => new EventSource(url) as unknown as EventSourceLike);
  const minDelay = opts.minDelayMs ?? 500;
  const maxDelay = opts.maxDelayMs ?? 10_000;
  const idleTimeout = opts.idleTimeoutMs ?? 30_000;
  const watchdogInterval = opts.watchdogIntervalMs ?? 2_000;

  let lastSeq = 0;
  let lastSeenAt = Date.now();
  let source: EventSourceLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let watchdog: ReturnType<typeof setInterval> | null = null;
  let attempt = 0;
  let closed = false;

  function handle(payload: string): void {
    // 活性时间戳要在 seq 去重**之前**刷新：心跳的 seq 不递增（取当前最大值），
    // 会被去重逻辑拦下，但它恰恰是连接还活着的主要证据。
    lastSeenAt = Date.now();
    let parsed: AmiCrewEvent;
    try {
      parsed = JSON.parse(payload) as AmiCrewEvent;
    } catch {
      return; // 忽略无法解析的帧
    }
    // 心跳只用于活性探知：不上抛给业务层，也不推进断点游标。
    // 游标停在最后一个**真实事件**上，重连补发才会把中间的业务事件全带上。
    if (parsed.topic === "heartbeat") return;
    // 按 seq 去重：断线补发与实时流可能重叠同一事件
    if (typeof parsed.seq === "number" && parsed.seq > 0) {
      if (parsed.seq <= lastSeq) return;
      lastSeq = parsed.seq;
    }
    onEvent(parsed);
  }

  /** 长时间收不到任何帧（尤其心跳）→ 连接已死，主动重建。 */
  function checkAlive(): void {
    if (closed || !source) return;
    if (Date.now() - lastSeenAt > idleTimeout) scheduleReconnect();
  }

  function scheduleReconnect(): void {
    if (closed) return;
    const dying = source;
    source = null;
    try {
      dying?.close();
    } catch {
      /* 已关闭 */
    }
    if (timer) return; // 已经排上了
    const delay = Math.min(maxDelay, minDelay * 2 ** attempt);
    attempt = Math.min(attempt + 1, 16);
    timer = setTimeout(() => {
      timer = null;
      connect();
    }, delay);
  }

  function connect(): void {
    if (closed) return;
    lastSeenAt = Date.now();
    const es = createSource(lastSeq > 0 ? `/events?since=${lastSeq}` : "/events");
    source = es;

    es.onopen = () => {
      attempt = 0;
      connection?.onOpen();
    };
    es.onerror = () => {
      connection?.onError();
      scheduleReconnect();
    };

    es.addEventListener("message", (ev) => handle(ev.data));
    for (const topic of EVENT_TOPICS) es.addEventListener(topic, (ev) => handle(ev.data));
  }

  connect();

  watchdog = setInterval(checkAlive, watchdogInterval);
  // 浏览器环境是 number，没有 unref；Node 环境下避免挂住单测进程。
  (watchdog as unknown as { unref?: () => void }).unref?.();

  // 页面从后台回来（或网络恢复）时不等超时就先核一次 ——
  // 笔记本休眠、切网导致的半开连接，等 30s 用户会觉得「卡住了」。
  // 用 globalThis 探测：本文件也会被 Node 端的类型检查拉进来，
  // 那里没有 DOM lib，直接写 document/window 会报 TS2584。
  type DomTarget = {
    addEventListener(type: string, listener: () => void): void;
    removeEventListener(type: string, listener: () => void): void;
  };
  const doc = (globalThis as { document?: DomTarget & { visibilityState?: string } }).document;
  const win = (globalThis as { window?: DomTarget }).window;

  const onVisibility = (): void => {
    if (doc?.visibilityState === "visible") checkAlive();
  };
  const onOnline = (): void => checkAlive();

  doc?.addEventListener("visibilitychange", onVisibility);
  win?.addEventListener("online", onOnline);

  return () => {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (watchdog) {
      clearInterval(watchdog);
      watchdog = null;
    }
    doc?.removeEventListener("visibilitychange", onVisibility);
    win?.removeEventListener("online", onOnline);
    const dying = source;
    source = null;
    try {
      dying?.close();
    } catch {
      /* 已关闭 */
    }
  };
}
