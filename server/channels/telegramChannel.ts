/**
 * Telegram 通道 —— Bot API 长轮询。
 *
 * 选长轮询（`getUpdates`）而不是 webhook：不需要公网地址、不需要证书，
 * 本机起服务就能收消息。
 *
 * v1 边界：只处理**私聊文本**。群聊、频道、图片 / 文件 / 语音一律不处理
 * （非文本会回一句说明，免得用户以为机器人死了）。
 */
import type { ChannelState } from "../protocol/types.ts";
import { isAllowed, sleep, StateHolder, type ChannelOptions } from "./common.ts";
import { chunkText, errText, httpJson } from "./net.ts";
import type { ChannelLike, InboundMessage } from "./types.ts";

const API = "https://api.telegram.org";
/** 长轮询的等待时长（秒）。 */
const POLL_TIMEOUT_S = 25;
/** 单次请求的总超时（毫秒）—— 略大于长轮询时长。 */
const REQUEST_TIMEOUT_MS = (POLL_TIMEOUT_S + 15) * 1000;
/** 单条消息上限（Telegram 硬上限 4096）。 */
const TEXT_LIMIT = 4096;

type TelegramUpdate = {
  update_id: number;
  message?: {
    message_id: number;
    date?: number;
    text?: string;
    caption?: string;
    from?: { id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string };
    chat?: { id: number; type?: string };
  };
};

export class TelegramChannel implements ChannelLike {
  readonly #config: ChannelOptions["config"];
  readonly #onMessage: ChannelOptions["onMessage"];
  readonly #log: NonNullable<ChannelOptions["log"]>;
  readonly #fetchImpl: ChannelOptions["fetchImpl"];
  readonly #state: StateHolder;
  #offset = 0;
  #stopped = true;
  #abort: AbortController | undefined;
  #loop: Promise<void> | undefined;
  #failures = 0;

  constructor(opts: ChannelOptions) {
    this.#config = opts.config;
    this.#onMessage = opts.onMessage;
    this.#log = opts.log ?? (() => {});
    this.#fetchImpl = opts.fetchImpl;
    this.#state = new StateHolder(opts.onState);
  }

  get state(): ChannelState {
    return this.#state.state;
  }

  get detail(): string | undefined {
    return this.#state.detail;
  }

  async connect(): Promise<void> {
    if (this.#config.allowedUsers.length === 0) {
      this.#state.set("disconnected", "白名单为空，已拒绝所有用户");
      throw new Error("Telegram 白名单为空，拒绝所有用户");
    }
    const me = await this.#getMe();
    this.#stopped = false;
    this.#failures = 0;
    this.#abort = new AbortController();
    this.#state.set("connected");
    this.#log("info", `Telegram 已连接：@${me.username ?? "?"}（白名单 ${this.#config.allowedUsers.length} 人）`);
    this.#loop = this.#poll();
  }

  async disconnect(): Promise<void> {
    this.#stopped = true;
    this.#abort?.abort();
    this.#abort = undefined;
    await this.#loop?.catch(() => undefined);
    this.#loop = undefined;
    this.#state.set("disconnected");
  }

  /** 凭证自检：`getMe`。 */
  async verify(): Promise<string | undefined> {
    const me = await this.#getMe();
    return `@${me.username ?? "?"}（id ${me.id}）`;
  }

  async send(chatId: string, text: string, replyTo?: string): Promise<void> {
    for (const part of chunkText(text, TEXT_LIMIT)) {
      await this.#call("sendMessage", {
        chat_id: chatId,
        text: part,
        ...(replyTo && Number.isFinite(Number(replyTo))
          ? { reply_to_message_id: Number(replyTo) }
          : {}),
      });
    }
  }

  async #getMe(): Promise<{ id: number; username?: string }> {
    return (await this.#call("getMe", {})) as { id: number; username?: string };
  }

  /** 调一个 Bot API 方法，返回 `result`。 */
  async #call(method: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    const token = this.#config.credentials.botToken ?? "";
    const res = (await httpJson(`${API}/bot${token}/${method}`, {
      method: "POST",
      body,
      ...(signal ? { signal } : {}),
      ...(this.#fetchImpl ? { fetchImpl: this.#fetchImpl } : {}),
    })) as { ok?: boolean; result?: unknown; description?: string; error_code?: number };
    if (res.ok !== true) {
      throw new Error(`Telegram ${method} 失败：${res.description ?? `错误码 ${res.error_code ?? "?"}`}`);
    }
    return res.result;
  }

  async #poll(): Promise<void> {
    while (!this.#stopped) {
      const abort = this.#abort;
      if (!abort) return;
      try {
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
        const updates = (await this.#call(
          "getUpdates",
          { offset: this.#offset, timeout: POLL_TIMEOUT_S, allowed_updates: ["message"] },
          signal,
        )) as TelegramUpdate[];
        this.#failures = 0;
        if (this.#state.state !== "connected") this.#state.set("connected");
        for (const update of updates ?? []) {
          if (typeof update?.update_id !== "number") continue;
          this.#offset = Math.max(this.#offset, update.update_id + 1);
          await this.#handle(update);
          if (this.#stopped) return;
        }
      } catch (err) {
        if (this.#stopped) return;
        this.#failures += 1;
        const detail = errText(err);
        this.#state.set("reconnecting", detail);
        this.#log("warn", `Telegram 轮询失败：${detail}`);
        await sleep(Math.min(1000 * 2 ** (this.#failures - 1), 30_000));
      }
    }
  }

  async #handle(update: TelegramUpdate): Promise<void> {
    const msg = update.message;
    if (!msg?.from || !msg.chat) return;
    if (msg.from.is_bot) return;
    // v1 只做私聊：群 / 频道 / 超级群一律忽略。
    if (msg.chat.type !== "private") return;

    const senderId = String(msg.from.id);
    if (!isAllowed(this.#config, senderId)) {
      this.#log("info", `Telegram 用户不在白名单：${senderId}`);
      return;
    }

    const text = (msg.text ?? msg.caption ?? "").trim();
    if (!text) {
      // 非文本消息：v1 不处理，但回一句说明，别让用户以为机器人卡住了。
      await this.send(String(msg.chat.id), "（v1 暂不支持图片 / 文件 / 语音，请发文字）").catch(
        () => undefined,
      );
      return;
    }

    const name =
      [msg.from.first_name, msg.from.last_name].filter(Boolean).join(" ").trim() ||
      msg.from.username;
    const inbound: InboundMessage = {
      platformEventId: `tg:${update.update_id}`,
      chatId: String(msg.chat.id),
      senderId,
      ...(name ? { senderName: name } : {}),
      text,
      messageId: String(msg.message_id),
      createdAt: (msg.date ?? Math.floor(Date.now() / 1000)) * 1000,
    };
    await this.#onMessage(inbound);
  }
}
