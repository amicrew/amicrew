/**
 * 渠道层的网络小工具 —— 四个长连接平台共用。
 *
 * 为什么不引 SDK / `ws` 之类的依赖：Node 22+ 自带 `fetch` 与全局 `WebSocket`
 * （握手头可自定义），这几个平台的协议又都很薄，自己实现更可控、也少一层升级风险。
 *
 * 这里只做两件事：
 *   - `httpJson`：带统一错误信息的 JSON 请求；
 *   - `JsonSocket`：自动重连的 JSON WebSocket（平台各自的握手 / 心跳由通道实现）。
 */
import type { ChannelState } from "../protocol/types.ts";

/** 最小 fetch 形状（测试注入假实现）。 */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** 最小 WebSocket 形状（测试注入假实现）。 */
export type WebSocketLike = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
};

export type CreateWebSocket = (url: string, headers?: Record<string, string>) => WebSocketLike;

/** 默认用全局 WebSocket（Node 22+；`headers` 用于握手鉴权，如 Mattermost）。 */
export const defaultCreateWebSocket: CreateWebSocket = (url, headers) =>
  new WebSocket(url, headers ? { headers } : undefined) as unknown as WebSocketLike;

/** HTTP 错误（带状态码与平台返回的原文）。 */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

function pickErrorMessage(data: unknown, fallback: string): string {
  if (typeof data === "string" && data.trim()) return data.trim().slice(0, 400);
  if (data && typeof data === "object") {
    const d = data as Record<string, unknown>;
    for (const key of ["message", "error_description", "error", "msg", "detail"]) {
      const v = d[key];
      if (typeof v === "string" && v.trim()) return v.trim().slice(0, 400);
    }
  }
  return fallback.slice(0, 400);
}

export type HttpJsonOptions = {
  method?: string;
  headers?: Record<string, string>;
  /** 对象会被 JSON.stringify；不给则不带 body。 */
  body?: unknown;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
};

/**
 * 发一个 JSON 请求并解析响应。
 *
 * 非 2xx 抛 `HttpError`（消息取平台返回的原文，不把整坨 JSON 甩给用户）。
 */
export async function httpJson(url: string, opts: HttpJsonOptions = {}): Promise<unknown> {
  const doFetch = opts.fetchImpl ?? (fetch as unknown as FetchLike);
  const res = await doFetch(url, {
    method: opts.method ?? "GET",
    headers: {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.headers ?? {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (!res.ok) {
    throw new HttpError(res.status, `${res.status} ${pickErrorMessage(data, text || res.statusText)}`);
  }
  return data ?? {};
}

/** 把长文本按上限分片（优先在换行处切，避免把一行代码切两半）。 */
export function chunkText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    // 换行太靠前（切出来一大半空）就硬切。
    if (cut < limit * 0.6) cut = limit;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) out.push(rest);
  return out;
}

/** 往平台发消息的句柄。 */
export type SocketHandle = {
  send(data: unknown): void;
  /** 主动断开（平台要求重连时用；断开后由 `JsonSocket` 走重连）。 */
  close(): void;
};

/** `JsonSocket` 的配置。 */
export type JsonSocketOptions = {
  /** 每次（重）连接前解析地址 —— 带票据的地址会过期，必须重新取。 */
  resolveUrl: () => Promise<string>;
  /** 握手头（如 Mattermost 的 Authorization）。 */
  headers?: () => Record<string, string> | undefined;
  /** 连接建立后（发 identify / 订阅等）。 */
  onOpen: (sock: SocketHandle) => void | Promise<void>;
  onMessage: (msg: unknown, sock: SocketHandle) => void | Promise<void>;
  /** 连接断开后（清心跳定时器等）。 */
  onClosed?: () => void;
  /**
   * 断开时是否重连。返回 false = 不重连（鉴权失败这类要人处理的情况）。
   * 缺省 = 总是重连。
   */
  shouldReconnect?: (info: { code?: number; reason?: string }) => boolean;
  onState?: (state: ChannelState, detail?: string) => void;
  createWebSocket?: CreateWebSocket;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  /** 重连退避（毫秒）：[首次, 上限]。 */
  backoffMs?: [number, number];
};

/**
 * 自动重连的 JSON WebSocket。
 *
 * `start()` 只等**第一次**连接的结果：连上即 resolve，连不上（或首次就断）即 reject ——
 * 这样通道的 `connect()` 能如实报错，而不是「假装连上了」。
 * 之后的断开走后台重连（状态 `reconnecting`）。
 */
export class JsonSocket {
  readonly #opts: JsonSocketOptions;
  readonly #create: CreateWebSocket;
  readonly #log: (level: "info" | "warn" | "error", message: string) => void;
  #ws: WebSocketLike | undefined;
  #stopped = true;
  #attempt = 0;
  #timer: NodeJS.Timeout | undefined;
  #first: { resolve: () => void; reject: (err: Error) => void } | undefined;
  #opened = false;

  constructor(opts: JsonSocketOptions) {
    this.#opts = opts;
    this.#create = opts.createWebSocket ?? defaultCreateWebSocket;
    this.#log = opts.log ?? (() => {});
  }

  async start(): Promise<void> {
    this.#stopped = false;
    this.#attempt = 0;
    this.#opened = false;
    await new Promise<void>((resolve, reject) => {
      this.#first = { resolve, reject };
      void this.#connect();
    });
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    const ws = this.#ws;
    this.#ws = undefined;
    this.#opts.onClosed?.();
    try {
      ws?.close(1000, "bye");
    } catch {
      // 忽略
    }
    this.#opts.onState?.("disconnected");
  }

  async #connect(): Promise<void> {
    if (this.#stopped) return;
    let url: string;
    try {
      url = await this.#opts.resolveUrl();
    } catch (err) {
      this.#handleFailure(err);
      return;
    }
    if (this.#stopped) return;

    let ws: WebSocketLike;
    try {
      ws = this.#create(url, this.#opts.headers?.());
    } catch (err) {
      this.#handleFailure(err);
      return;
    }
    this.#ws = ws;
    const handle: SocketHandle = {
      send: (data) => {
        try {
          ws.send(JSON.stringify(data));
        } catch (err) {
          this.#log("warn", `发送失败：${errText(err)}`);
        }
      },
      close: () => {
        try {
          ws.close(1000, "restart");
        } catch {
          // 忽略
        }
      },
    };

    ws.onopen = () => {
      this.#attempt = 0;
      this.#opened = true;
      this.#opts.onState?.("connected");
      const first = this.#first;
      this.#first = undefined;
      first?.resolve();
      void Promise.resolve(this.#opts.onOpen(handle)).catch((err) => {
        this.#log("error", `连接后初始化失败：${errText(err)}`);
      });
    };
    ws.onmessage = (ev) => {
      const raw = ev.data;
      if (typeof raw !== "string") return;
      let msg: unknown;
      try {
        msg = JSON.parse(raw);
      } catch {
        this.#log("warn", "收到非 JSON 帧，已忽略");
        return;
      }
      void Promise.resolve(this.#opts.onMessage(msg, handle)).catch((err) => {
        this.#log("error", `处理平台消息失败：${errText(err)}`);
      });
    };
    ws.onerror = () => {
      // 浏览器语义：`error` 之后必定跟 `close`，统一在 onclose 处理。
    };
    ws.onclose = (ev) => {
      if (this.#ws !== ws) return;
      this.#ws = undefined;
      this.#opts.onClosed?.();
      if (this.#stopped) return;
      const info = { code: ev.code, reason: ev.reason };
      if (this.#opts.shouldReconnect && !this.#opts.shouldReconnect(info)) {
        const err = new Error(`连接被平台关闭（${ev.code ?? "?"} ${ev.reason ?? ""}）`.trim());
        const first = this.#first;
        this.#first = undefined;
        this.#opts.onState?.("disconnected", err.message);
        if (first) first.reject(err);
        else this.#log("error", err.message);
        return;
      }
      this.#scheduleReconnect(`连接断开（${ev.code ?? "?"}）`);
    };
  }

  #handleFailure(err: unknown): void {
    const first = this.#first;
    if (first) {
      this.#first = undefined;
      const error = err instanceof Error ? err : new Error(String(err));
      this.#opts.onState?.("disconnected", error.message);
      first.reject(error);
      return;
    }
    this.#scheduleReconnect(errText(err));
  }

  #scheduleReconnect(detail: string): void {
    if (this.#stopped) return;
    const [base, max] = this.#opts.backoffMs ?? [1000, 30_000];
    const delay = Math.min(base * 2 ** this.#attempt, max);
    this.#attempt += 1;
    this.#log("warn", `${detail} —— ${Math.round(delay / 100) / 10}s 后重连`);
    this.#opts.onState?.(this.#opened ? "reconnecting" : "disconnected", detail);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#connect();
    }, delay);
    this.#timer.unref?.();
  }
}

export function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
