/**
 * Mattermost 通道 —— WebSocket 收事件 + REST 发消息。
 *
 * 不需要公网地址：WebSocket 由本机主动连出去（握手带 `Authorization`）。
 *
 * v1 边界：只处理**私信文本**（`posted` 事件且 `channel_type === "D"`）。
 * 频道 / 群消息一律忽略；图片 / 文件不处理。
 */
import type { ChannelState } from "../protocol/types.ts";
import { isAllowed, StateHolder, type ChannelOptions } from "./common.ts";
import { chunkText, httpJson, JsonSocket, type SocketHandle } from "./net.ts";
import type { ChannelLike } from "./types.ts";

/** 单条消息上限（Mattermost 帖子硬上限 16383，这里取一个稳妥值）。 */
const TEXT_LIMIT = 4000;
/** 心跳间隔（毫秒）—— 服务端会掐掉长时间没动静的连接。 */
const PING_INTERVAL_MS = 30_000;

type MattermostFrame = {
  event?: string;
  data?: Record<string, unknown>;
  broadcast?: { channel_id?: string };
  seq?: number;
};

type MattermostPost = {
  id?: string;
  channel_id?: string;
  user_id?: string;
  message?: string;
  create_at?: number;
};

export class MattermostChannel implements ChannelLike {
  readonly #config: ChannelOptions["config"];
  readonly #onMessage: ChannelOptions["onMessage"];
  readonly #log: NonNullable<ChannelOptions["log"]>;
  readonly #fetchImpl: ChannelOptions["fetchImpl"];
  readonly #state: StateHolder;
  readonly #socket: JsonSocket;
  readonly #base: string;
  #selfId: string | undefined;
  #ping: NodeJS.Timeout | undefined;
  #seq = 0;

  constructor(opts: ChannelOptions) {
    this.#config = opts.config;
    this.#onMessage = opts.onMessage;
    this.#log = opts.log ?? (() => {});
    this.#fetchImpl = opts.fetchImpl;
    this.#state = new StateHolder(opts.onState);
    this.#base = (this.#config.credentials.serverUrl ?? "").trim().replace(/\/+$/, "");
    this.#socket = new JsonSocket({
      resolveUrl: async () => `${this.#base.replace(/^http/, "ws")}/api/v4/websocket`,
      headers: () => ({ authorization: `Bearer ${this.#config.credentials.token ?? ""}` }),
      onOpen: (sock) => this.#startPing(sock),
      onMessage: (msg) => this.#onFrame(msg as MattermostFrame),
      onClosed: () => this.#clearPing(),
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
      throw new Error("Mattermost 白名单为空，拒绝所有用户");
    }
    if (!this.#base) throw new Error("Mattermost 服务器地址未配置");
    const me = await this.#me();
    this.#selfId = me.id;
    await this.#socket.start();
    this.#log("info", `Mattermost 已连接：@${me.username ?? "?"}（白名单 ${this.#config.allowedUsers.length} 人）`);
  }

  async disconnect(): Promise<void> {
    await this.#socket.stop();
    this.#state.set("disconnected");
  }

  /** 凭证自检：`GET /users/me`。 */
  async verify(): Promise<string | undefined> {
    const me = await this.#me();
    return `@${me.username ?? "?"}（id ${me.id ?? "?"}）`;
  }

  async send(chatId: string, text: string, replyTo?: string): Promise<void> {
    for (const part of chunkText(text, TEXT_LIMIT)) {
      await this.#rest("/api/v4/posts", "POST", {
        channel_id: chatId,
        message: part,
        ...(replyTo ? { root_id: replyTo } : {}),
      });
    }
  }

  async #rest(path: string, method: "GET" | "POST", body?: unknown): Promise<unknown> {
    return httpJson(`${this.#base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.#config.credentials.token ?? ""}` },
      ...(body !== undefined ? { body } : {}),
      ...(this.#fetchImpl ? { fetchImpl: this.#fetchImpl } : {}),
    });
  }

  async #me(): Promise<{ id?: string; username?: string }> {
    return (await this.#rest("/api/v4/users/me", "GET")) as { id?: string; username?: string };
  }

  async #onFrame(frame: MattermostFrame): Promise<void> {
    if (frame.event === "hello") {
      this.#log("info", "Mattermost WebSocket 就绪");
      return;
    }
    if (frame.event !== "posted") return;

    const data = frame.data ?? {};
    // v1 只做私信：频道 / 群消息一律忽略。
    if (data.channel_type !== "D") return;

    let post: MattermostPost | undefined;
    try {
      post = typeof data.post === "string" ? (JSON.parse(data.post) as MattermostPost) : (data.post as MattermostPost);
    } catch {
      return;
    }
    if (!post?.id || !post.user_id) return;
    if (post.user_id === this.#selfId) return;

    const senderId = String(post.user_id);
    if (!isAllowed(this.#config, senderId)) {
      this.#log("info", `Mattermost 用户不在白名单：${senderId}`);
      return;
    }

    const text = typeof post.message === "string" ? post.message.trim() : "";
    if (!text) return;

    const rawName = typeof data.sender_name === "string" ? data.sender_name : "";
    const name = rawName.replace(/^@/, "").trim();
    await this.#onMessage({
      platformEventId: `mm:${post.id}`,
      chatId: String(post.channel_id ?? frame.broadcast?.channel_id ?? ""),
      senderId,
      ...(name ? { senderName: name } : {}),
      text,
      messageId: String(post.id),
      createdAt: Number(post.create_at) || Date.now(),
    });
  }

  #startPing(sock: SocketHandle): void {
    this.#clearPing();
    const timer = setInterval(() => {
      this.#seq += 1;
      sock.send({ seq: this.#seq, action: "ping" });
    }, PING_INTERVAL_MS);
    timer.unref?.();
    this.#ping = timer;
  }

  #clearPing(): void {
    if (this.#ping) {
      clearInterval(this.#ping);
      this.#ping = undefined;
    }
  }
}
