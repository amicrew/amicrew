/**
 * 扩展交互桥 —— pi 的 `ctx.ui.select/confirm/input` → amicrew 的 `ui.request` 事件。
 *
 * 参照 pi 的 rpc 模式实现（`modes/rpc/rpc-mode.js` 的 createDialogPromise）：
 * 服务端发起请求 → 客户端回 `ui.respond` → 扩展拿到结果。
 *
 * 关键约束：**没有客户端回包时不能挂死扩展** —— 超时后按方法返回默认值
 * （select/input → undefined，confirm → false），扩展走「用户取消」分支。
 */
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { EventBus } from "../events/bus.ts";
import { shortId } from "../protocol/ids.ts";

/** 交互方法 —— 与 RPC 的 method 字段一致。 */
export type UiRequestMethod = "select" | "confirm" | "input";

export type UiRequestPayload = {
  requestId: string;
  method: UiRequestMethod;
  title: string;
  /** select 的候选项。 */
  options?: string[];
  /** confirm 的正文。 */
  message?: string;
  /** input 的占位提示。 */
  placeholder?: string;
  timeoutMs: number;
};

/** 默认超时（协议示例 300000ms）。 */
const DEFAULT_TIMEOUT_MS = 300_000;

type Pending = {
  resolve: (value: unknown) => void;
  timer: NodeJS.Timeout;
};

/**
 * 待回包的交互请求表 —— 进程级单例。
 *
 * 之所以不做成实例注入：请求可能来自任意 Bot 的任意扩展实例，
 * 而回包入口只有一个（RPC `ui.respond`）。用模块级表最直接。
 */
class UiRequestBroker {
  #pending = new Map<string, Pending>();

  /** 发起一个交互请求，等客户端回包。 */
  request(
    payload: Omit<UiRequestPayload, "requestId" | "timeoutMs">,
    bus: EventBus,
    opts: { botId: string; sessionId: string; timeoutMs?: number },
  ): Promise<unknown> {
    const requestId = shortId("uiq");
    const timeoutMs = Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
    const full: UiRequestPayload = { ...payload, requestId, timeoutMs };

    return new Promise<unknown>((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        resolve(undefined);
      }, timeoutMs);
      // 不因为超时未处理而吊住进程
      timer.unref?.();
      this.#pending.set(requestId, { resolve, timer });

      bus.emit(
        "ui.request",
        {
          requestId,
          method: full.method,
          title: full.title,
          ...(full.options ? { options: full.options } : {}),
          ...(full.message ? { message: full.message } : {}),
          ...(full.placeholder ? { placeholder: full.placeholder } : {}),
          timeoutMs,
        },
        { botId: opts.botId, sessionId: opts.sessionId },
      );
    });
  }

  /** 客户端回包。返回 false 表示请求已超时/不存在。 */
  respond(requestId: string, value: unknown): boolean {
    const pending = this.#pending.get(requestId);
    if (!pending) return false;
    this.#pending.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(value);
    return true;
  }

  /** 关停时作废所有待回包请求（扩展侧收到 undefined → 走取消分支）。 */
  cancelAll(): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.resolve(undefined);
      this.#pending.delete(id);
    }
  }

  get pendingCount(): number {
    return this.#pending.size;
  }
}

export const uiBroker = new UiRequestBroker();

/**
 * 主题替身 —— amicrew 是 Web 服务，没有终端主题。
 *
 * pi 的 rpc 模式用真主题；这里给一个「原样返回文本」的替身：
 * TUI 专用扩展（要画组件）本来就不该在 amicrew 里跑，
 * 而只调用 `theme.fg(...)` 之类做文字着色的扩展不会因此崩。
 */
function stubTheme(): never {
  return new Proxy(
    {},
    {
      get: () => (text: string) => text,
    },
  ) as never;
}

export type AmiCrewUIContextOptions = {
  bus: EventBus;
  botId: string;
  sessionId: string;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  /**
   * 隐形会话（定时任务的独立会话）。
   *
   * 整个会话不在界面上显示，没人能看到对话框 —— 所以交互一律当「用户取消」
   * 立即返回，`notice` 直接丢弃。否则扩展一句 `ctx.ui.confirm` 会让回合
   * 白痴 5 分钟等一个永远没人回答的问题，而且请求事件会泄到看不见的会话上。
   */
  silent?: boolean;
};

/**
 * 构造 pi 扩展用的 UI 上下文。
 *
 * 只有 select / confirm / input / notify 有实质行为；
 * 其余（TUI 组件、编辑器、状态栏）一律 no-op —— amicrew 没有终端。
 */
export function createAmiCrewUIContext(opts: AmiCrewUIContextOptions): ExtensionUIContext {
  const { bus, botId, sessionId } = opts;
  const silent = opts.silent === true;

  const request = async (
    payload: Omit<UiRequestPayload, "requestId" | "timeoutMs">,
    timeoutMs?: number,
  ): Promise<unknown> => (silent ? undefined : uiBroker.request(payload, bus, { botId, sessionId, timeoutMs }));

  const ui = {
    // ── 有实质行为的四个 ──────────────────────────────────────
    select: async (title: string, options: string[], o?: { timeout?: number }) => {
      const value = await request({ method: "select", title, options }, o?.timeout);
      return typeof value === "string" ? value : undefined;
    },
    confirm: async (title: string, message: string, o?: { timeout?: number }) => {
      const value = await request({ method: "confirm", title, message }, o?.timeout);
      return value === true;
    },
    input: async (title: string, placeholder?: string, o?: { timeout?: number }) => {
      const value = await request(
        { method: "input", title, ...(placeholder ? { placeholder } : {}) },
        o?.timeout,
      );
      return typeof value === "string" ? value : undefined;
    },
    notify: (message: string, type?: "info" | "warning" | "error") => {
      if (silent) return;
      bus.emit(
        "notice",
        { level: type === "error" ? "error" : "info", title: message },
        { botId, sessionId },
      );
    },

    // ── TUI 专用能力：amicrew 没有终端，一律 no-op ────────────────
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    custom: async () => undefined,
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    get theme() {
      return stubTheme();
    },
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "Theme switching is not supported in amicrew" }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
  };

  return ui as unknown as ExtensionUIContext;
}
