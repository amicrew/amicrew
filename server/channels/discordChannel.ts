/**
 * Discord 通道 —— Gateway 长连接（v10）。
 *
 * 选 Gateway 而不是 Interactions / Webhook：不需要公网地址，本机起服务就能收私信。
 *
 * v1 边界：只处理**私信文本**（`MESSAGE_CREATE` 且没有 `guild_id`）。
 * 群 / 频道消息一律忽略；图片 / 文件不处理。
 *
 * 需要的权限：Bot 页打开 `MESSAGE CONTENT INTENT`（否则收不到正文）。
 */
import type { ChannelState } from "../protocol/types.ts";
import { isAllowed, StateHolder, type ChannelOptions } from "./common.ts";
import { chunkText, httpJson, JsonSocket, type SocketHandle } from "./net.ts";
import type { ChannelLike } from "./types.ts";

const API = "https://discord.com/api/v10";
/** DIRECT_MESSAGES (1<<12) | MESSAGE_CONTENT (1<<15)。 */
const INTENTS = (1 << 12) | (1 << 15);
/** 单条消息上限（Discord 硬上限 2000）。 */
const TEXT_LIMIT = 2000;
/** 这些关闭码不重连（要人去改配置）。 */
const FATAL_CLOSE_CODES = new Set([4004, 4013, 4014]);

type GatewayFrame = {
  op?: number;
  t?: string;
  s?: number | null;
  d?: Record<string, unknown>;
};

export class DiscordChannel implements ChannelLike {
  readonly #config: ChannelOptions["config"];
  readonly #onMessage: ChannelOptions["onMessage"];
  readonly #log: NonNullable<ChannelOptions["log"]>;
  readonly #fetchImpl: ChannelOptions["fetchImpl"];
  readonly #state: StateHolder;
  readonly #socket: JsonSocket;
  #selfId: string | undefined;
  #sessionId: string | undefined;
  #resumeUrl: string | undefined;
  #seq: number | null = null;
  #wantResume = false;
  #heartbeat: NodeJS.Timeout | undefined;

  constructor(opts: ChannelOptions) {
    this.#config = opts.config;
    this.#onMessage = opts.onMessage;
    this.#log = opts.log ?? (() => {});
    this.#fetchImpl = opts.fetchImpl;
    this.#state = new StateHolder(opts.onState);
    this.#socket = new JsonSocket({
      resolveUrl: () => this.#resolveGateway(),
      onOpen: () => undefined, // 握手在收到 Hello（op 10）之后发
      onMessage: (msg, sock) => this.#onFrame(msg as GatewayFrame, sock),
      onClosed: () => this.#clearHeartbeat(),
      shouldReconnect: ({ code }) => !FATAL_CLOSE_CODES.has(code ?? 0),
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
      throw new Error("Discord 白名单为空，拒绝所有用户");
    }
    await this.#socket.start();
    this.#log("info", `Discord 已连接（白名单 ${this.#config.allowedUsers.length} 人）`);
  }

  async disconnect(): Promise<void> {
    await this.#socket.stop();
    this.#state.set("disconnected");
  }

  /** 凭证自检：`GET /users/@me`。 */
  async verify(): Promise<string | undefined> {
    const me = (await this.#rest("/users/@me", "GET")) as { id?: string; username?: string };
    return `@${me.username ?? "?"}（id ${me.id ?? "?"}）`;
  }

  async send(chatId: string, text: string, replyTo?: string): Promise<void> {
    for (const part of chunkText(text, TEXT_LIMIT)) {
      await this.#rest(`/channels/${encodeURIComponent(chatId)}/messages`, "POST", {
        content: part,
        ...(replyTo ? { message_reference: { message_id: replyTo } } : {}),
      });
    }
  }

  async #rest(path: string, method: "GET" | "POST", body?: unknown): Promise<unknown> {
    return httpJson(`${API}${path}`, {
      method,
      headers: { authorization: `Bot ${this.#config.credentials.botToken ?? ""}` },
      ...(body !== undefined ? { body } : {}),
      ...(this.#fetchImpl ? { fetchImpl: this.#fetchImpl } : {}),
    });
  }

  async #resolveGateway(): Promise<string> {
    // 断线重连优先用 READY 里给的 resume 地址（更快、也能续上会话）。
    const base =
      this.#wantResume && this.#resumeUrl
        ? this.#resumeUrl
        : ((await this.#rest("/gateway", "GET")) as { url?: string }).url;
    if (!base) throw new Error("Discord 未返回 Gateway 地址");
    return `${base}?v=10&encoding=json`;
  }

  async #onFrame(frame: GatewayFrame, sock: SocketHandle): Promise<void> {
    if (typeof frame.s === "number") this.#seq = frame.s;

    switch (frame.op) {
      case 10: {
        // Hello：开始心跳，然后 identify 或 resume。
        const interval = Number(frame.d?.heartbeat_interval ?? 41250);
        this.#startHeartbeat(sock, interval);
        if (this.#wantResume && this.#sessionId && this.#seq !== null) {
          sock.send({
            op: 6,
            d: {
              token: this.#config.credentials.botToken ?? "",
              session_id: this.#sessionId,
              seq: this.#seq,
            },
          });
        } else {
          sock.send({
            op: 2,
            d: {
              token: this.#config.credentials.botToken ?? "",
              intents: INTENTS,
              properties: { os: "linux", browser: "amicrew", device: "amicrew" },
            },
          });
        }
        break;
      }
      case 1:
        // 平台要一个立即心跳
        sock.send({ op: 1, d: this.#seq });
        break;
      case 7:
        // Reconnect：断开当前连接，让 JsonSocket 重连（带 resume）
        this.#wantResume = true;
        sock.close();
        break;
      case 9:
        // Invalid Session：会话失效，下次重新 identify
        this.#wantResume = false;
        this.#sessionId = undefined;
        this.#seq = null;
        this.#log("warn", "Discord 会话失效，重新登录");
        break;
      case 0:
        await this.#onDispatch(frame);
        break;
      default:
        break;
    }
  }

  async #onDispatch(frame: GatewayFrame): Promise<void> {
    const d = frame.d ?? {};
    if (frame.t === "READY") {
      const user = d.user as { id?: string; username?: string } | undefined;
      this.#selfId = user?.id;
      this.#sessionId = typeof d.session_id === "string" ? d.session_id : undefined;
      this.#resumeUrl = typeof d.resume_gateway_url === "string" ? d.resume_gateway_url : undefined;
      this.#wantResume = true;
      this.#log("info", `Discord 登录成功：@${user?.username ?? "?"}`);
      return;
    }
    if (frame.t === "RESUMED") {
      this.#log("info", "Discord 会话已恢复");
      return;
    }
    if (frame.t !== "MESSAGE_CREATE") return;

    const author = d.author as { id?: string; bot?: boolean; username?: string; global_name?: string } | undefined;
    if (!author?.id || author.bot) return;
    if (author.id === this.#selfId) return;
    // v1 只做私信：服务器里的消息一律忽略。
    if (d.guild_id) return;

    const senderId = String(author.id);
    if (!isAllowed(this.#config, senderId)) {
      this.#log("info", `Discord 用户不在白名单：${senderId}`);
      return;
    }

    const text = typeof d.content === "string" ? d.content.trim() : "";
    if (!text) {
      this.#log("info", "Discord 消息没有正文（未开启 MESSAGE CONTENT INTENT，或只发了附件）");
      return;
    }

    const name = author.global_name ?? author.username;
    const timestamp = typeof d.timestamp === "string" ? Date.parse(d.timestamp) : NaN;
    await this.#onMessage({
      platformEventId: `dc:${String(d.id)}`,
      chatId: String(d.channel_id),
      senderId,
      ...(name ? { senderName: name } : {}),
      text,
      messageId: String(d.id),
      createdAt: Number.isFinite(timestamp) ? timestamp : Date.now(),
    });
  }

  #startHeartbeat(sock: SocketHandle, intervalMs: number): void {
    this.#clearHeartbeat();
    const timer = setInterval(() => sock.send({ op: 1, d: this.#seq }), intervalMs);
    timer.unref?.();
    this.#heartbeat = timer;
  }

  #clearHeartbeat(): void {
    if (this.#heartbeat) {
      clearInterval(this.#heartbeat);
      this.#heartbeat = undefined;
    }
  }
}
