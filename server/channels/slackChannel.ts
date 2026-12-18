/**
 * Slack 通道 —— Socket Mode 长连接。
 *
 * 选 Socket Mode 而不是 Events API webhook：不需要公网地址。
 * 需要两个凭证：Bot Token（`xoxb-`，发消息 / 查用户）与 App Token（`xapp-`，开连接）。
 *
 * v1 边界：只处理**私信文本**（`message` 事件且 `channel_type === "im"`）。
 * 频道 / 群消息、机器人自己的消息、编辑 / 撤回等子类型一律忽略。
 *
 * Socket Mode 的规矩：每个信封都必须 ack（回 `envelope_id`），否则平台会重投。
 */
import type { ChannelState } from "../protocol/types.ts";
import { isAllowed, NameCache, StateHolder, type ChannelOptions } from "./common.ts";
import { chunkText, httpJson, JsonSocket, type SocketHandle } from "./net.ts";
import type { ChannelLike } from "./types.ts";

const API = "https://slack.com/api";
/** 单条消息上限（Slack 文本块上限 3000）。 */
const TEXT_LIMIT = 3000;

type SlackEnvelope = {
  type?: string;
  envelope_id?: string;
  reason?: string;
  payload?: { event?: Record<string, unknown> };
};

export class SlackChannel implements ChannelLike {
  readonly #config: ChannelOptions["config"];
  readonly #onMessage: ChannelOptions["onMessage"];
  readonly #log: NonNullable<ChannelOptions["log"]>;
  readonly #fetchImpl: ChannelOptions["fetchImpl"];
  readonly #state: StateHolder;
  readonly #socket: JsonSocket;
  readonly #names = new NameCache();
  #botUserId: string | undefined;

  constructor(opts: ChannelOptions) {
    this.#config = opts.config;
    this.#onMessage = opts.onMessage;
    this.#log = opts.log ?? (() => {});
    this.#fetchImpl = opts.fetchImpl;
    this.#state = new StateHolder(opts.onState);
    this.#socket = new JsonSocket({
      resolveUrl: () => this.#openConnection(),
      onOpen: () => undefined,
      onMessage: (msg, sock) => this.#onFrame(msg as SlackEnvelope, sock),
      onState: (state, detail) => this.#state.set(state, detail),
      log: this.#log,
      ...(opts.createWebSocket ? { createWebSocket: opts.createWebSocket } : {}),
    });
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
      throw new Error("Slack 白名单为空，拒绝所有用户");
    }
    // 先确认 Bot Token 有效并记住自己的 id（用来过滤自己的消息）。
    const auth = await this.#authTest();
    this.#botUserId = auth.userId;
    await this.#socket.start();
    this.#log("info", `Slack 已连接：${auth.team ?? "?"}（白名单 ${this.#config.allowedUsers.length} 人）`);
  }

  async disconnect(): Promise<void> {
    await this.#socket.stop();
    this.#state.set("disconnected");
  }

  /** 凭证自检：`auth.test`。 */
  async verify(): Promise<string | undefined> {
    const auth = await this.#authTest();
    return `${auth.team ?? "?"} · ${auth.user ?? "?"}`;
  }

  async send(chatId: string, text: string, replyTo?: string): Promise<void> {
    for (const part of chunkText(text, TEXT_LIMIT)) {
      const res = (await this.#api("chat.postMessage", this.#config.credentials.botToken ?? "", {
        channel: chatId,
        text: part,
        ...(replyTo ? { thread_ts: replyTo } : {}),
      })) as { ok?: boolean; error?: string };
      if (res.ok !== true) throw new Error(`Slack 发送失败：${res.error ?? "未知错误"}`);
    }
  }

  /** 调一个 Slack Web API 方法（JSON 请求 + Bearer）。 */
  async #api(method: string, token: string, body?: unknown): Promise<unknown> {
    const res = (await httpJson(`${API}/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      ...(body !== undefined ? { body } : {}),
      ...(this.#fetchImpl ? { fetchImpl: this.#fetchImpl } : {}),
    })) as { ok?: boolean; error?: string };
    if (res.ok === false) throw new Error(`Slack ${method} 失败：${res.error ?? "未知错误"}`);
    return res;
  }

  async #authTest(): Promise<{ userId?: string; user?: string; team?: string }> {
    const res = (await this.#api("auth.test", this.#config.credentials.botToken ?? "")) as {
      user_id?: string;
      user?: string;
      team?: string;
    };
    return { userId: res.user_id, user: res.user, team: res.team };
  }

  /** 取 Socket Mode 连接地址（每次重连都要重新取 —— 票据会过期）。 */
  async #openConnection(): Promise<string> {
    const res = (await this.#api(
      "apps.connections.open",
      this.#config.credentials.appToken ?? "",
    )) as { url?: string };
    if (!res.url) throw new Error("Slack 未返回 Socket Mode 地址（App Token 是否带 connections:write？）");
    return res.url;
  }

  async #onFrame(frame: SlackEnvelope, sock: SocketHandle): Promise<void> {
    // 每个信封都必须 ack —— 不 ack 平台会重投。
    if (frame.envelope_id) sock.send({ envelope_id: frame.envelope_id });

    if (frame.type === "hello") {
      this.#log("info", "Slack Socket Mode 就绪");
      return;
    }
    if (frame.type === "disconnect") {
      this.#log("info", `Slack 要求重连：${frame.reason ?? "未知原因"}`);
      sock.close();
      return;
    }
    if (frame.type !== "events_api") return;
    await this.#handleEvent(frame.payload?.event);
  }

  async #handleEvent(event: Record<string, unknown> | undefined): Promise<void> {
    if (!event || event.type !== "message") return;
    // v1 只做私信。
    if (event.channel_type !== "im") return;
    // 机器人 / 应用自己发的消息、编辑、撤回、加入频道等子类型一律忽略。
    if (event.bot_id || event.subtype) return;

    const senderId = typeof event.user === "string" ? event.user : "";
    if (!senderId || senderId === this.#botUserId) return;
    if (!isAllowed(this.#config, senderId)) {
      this.#log("info", `Slack 用户不在白名单：${senderId}`);
      return;
    }

    const text = typeof event.text === "string" ? event.text.trim() : "";
    if (!text) return;

    const channel = String(event.channel ?? "");
    const ts = String(event.ts ?? "");
    const senderName = await this.#names.resolve(senderId, () => this.#fetchUserName(senderId));
    await this.#onMessage({
      platformEventId: `slack:${channel}:${ts}`,
      chatId: channel,
      senderId,
      ...(senderName ? { senderName } : {}),
      text,
      messageId: ts,
      createdAt: Number(ts) * 1000 || Date.now(),
    });
  }

  /** 查显示名（需要 users:read；查不到就留空，来源标注退化成 `[Slack]`）。 */
  async #fetchUserName(userId: string): Promise<string | undefined> {
    const res = (await this.#api("users.info", this.#config.credentials.botToken ?? "", {
      user: userId,
    })) as { user?: { real_name?: string; name?: string; profile?: { display_name?: string } } };
    const user = res.user;
    return user?.profile?.display_name || user?.real_name || user?.name;
  }
}
