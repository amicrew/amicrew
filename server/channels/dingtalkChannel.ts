/**
 * 钉钉通道 —— 机器人 Stream 模式（长连接）。
 *
 * 选 Stream 模式而不是 webhook：不需要公网地址。
 * 流程：取 accessToken → `gateway/connections/open` 换带票据的 wss 地址 → 长连接收消息。
 *
 * v1 边界：只处理**单聊文本**（`conversationType === "1"`）。群聊、图片 / 文件不处理。
 *
 * 出站限制：回复走平台给的 `sessionWebhook`（有效期约 2 小时，只存在内存里）——
 * 超过有效期没新消息时，主动发消息会失败并如实报错，不假装发出去。
 */
import type { ChannelState } from "../protocol/types.ts";
import { isAllowed, StateHolder, type ChannelOptions } from "./common.ts";
import { chunkText, httpJson, JsonSocket, type SocketHandle } from "./net.ts";
import type { ChannelLike } from "./types.ts";

const API = "https://api.dingtalk.com";
/** 单条消息上限（钉钉机器人文本的稳妥值）。 */
const TEXT_LIMIT = 5000;
/** accessToken 提前多久刷新（毫秒）。 */
const TOKEN_SAFETY_MS = 60_000;

type DingTalkFrame = {
  type?: string;
  headers?: { messageId?: string; topic?: string };
  data?: unknown;
};

type DingTalkBotMessage = {
  conversationId?: string;
  conversationType?: string;
  senderStaffId?: string;
  senderId?: string;
  senderNick?: string;
  msgtype?: string;
  text?: { content?: string };
  msgId?: string;
  createAt?: string | number;
  sessionWebhook?: string;
};

export class DingTalkChannel implements ChannelLike {
  readonly #config: ChannelOptions["config"];
  readonly #onMessage: ChannelOptions["onMessage"];
  readonly #log: NonNullable<ChannelOptions["log"]>;
  readonly #fetchImpl: ChannelOptions["fetchImpl"];
  readonly #state: StateHolder;
  readonly #socket: JsonSocket;
  /** chatId → sessionWebhook（只在内存，进程重启就没了）。 */
  readonly #webhooks = new Map<string, string>();
  #token: { value: string; expiresAt: number } | undefined;

  constructor(opts: ChannelOptions) {
    this.#config = opts.config;
    this.#onMessage = opts.onMessage;
    this.#log = opts.log ?? (() => {});
    this.#fetchImpl = opts.fetchImpl;
    this.#state = new StateHolder(opts.onState);
    this.#socket = new JsonSocket({
      resolveUrl: () => this.#openConnection(),
      onOpen: () => undefined,
      onMessage: (msg, sock) => this.#onFrame(msg as DingTalkFrame, sock),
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
      throw new Error("钉钉白名单为空，拒绝所有用户");
    }
    await this.#accessToken();
    await this.#socket.start();
    this.#log("info", `钉钉已连接（白名单 ${this.#config.allowedUsers.length} 人）`);
  }

  async disconnect(): Promise<void> {
    await this.#socket.stop();
    this.#state.set("disconnected");
  }

  /** 凭证自检：能取到 accessToken 即有效。 */
  async verify(): Promise<string | undefined> {
    await this.#accessToken();
    return "凭证有效（已取得 accessToken）";
  }

  async send(chatId: string, text: string, _replyTo?: string): Promise<void> {
    const hook = this.#webhooks.get(chatId);
    if (!hook) {
      throw new Error(
        "钉钉会话已过期（sessionWebhook 约 2 小时有效）—— 先在钉钉里给机器人发一条消息",
      );
    }
    for (const part of chunkText(text, TEXT_LIMIT)) {
      await httpJson(hook, {
        method: "POST",
        body: { msgtype: "text", text: { content: part } },
        ...(this.#fetchImpl ? { fetchImpl: this.#fetchImpl } : {}),
      });
    }
  }

  /** 取 accessToken（带缓存，快过期才重新取）。 */
  async #accessToken(): Promise<string> {
    const cached = this.#token;
    if (cached && Date.now() < cached.expiresAt - TOKEN_SAFETY_MS) return cached.value;
    const res = (await httpJson(`${API}/v1.0/oauth2/accessToken`, {
      method: "POST",
      body: {
        appKey: this.#config.credentials.clientId ?? "",
        appSecret: this.#config.credentials.clientSecret ?? "",
      },
      ...(this.#fetchImpl ? { fetchImpl: this.#fetchImpl } : {}),
    })) as { accessToken?: string; expireIn?: number };
    if (!res.accessToken) throw new Error("钉钉取 accessToken 失败（Client ID / Secret 是否正确？）");
    this.#token = {
      value: res.accessToken,
      expiresAt: Date.now() + Number(res.expireIn ?? 7200) * 1000,
    };
    return res.accessToken;
  }

  /** 换带票据的 Stream 地址（每次重连都要重新取）。 */
  async #openConnection(): Promise<string> {
    const token = await this.#accessToken();
    const res = (await httpJson(`${API}/v1.0/gateway/connections/open`, {
      method: "POST",
      headers: { "x-acs-dingtalk-access-token": token },
      body: {
        clientId: this.#config.credentials.clientId ?? "",
        clientSecret: this.#config.credentials.clientSecret ?? "",
        subscriptions: [
          { type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" },
          { type: "EVENT", topic: "*" },
        ],
        ua: "amicrew",
        localIp: "127.0.0.1",
      },
      ...(this.#fetchImpl ? { fetchImpl: this.#fetchImpl } : {}),
    })) as { endpoint?: string; ticket?: string };
    if (!res.endpoint || !res.ticket) throw new Error("钉钉未返回 Stream 地址（机器人是否开启了 Stream 模式？）");
    return `${res.endpoint}?ticket=${encodeURIComponent(res.ticket)}`;
  }

  async #onFrame(frame: DingTalkFrame, sock: SocketHandle): Promise<void> {
    const messageId = frame.headers?.messageId;
    // 每个帧都要 ack，否则平台会重投。
    if (messageId) sock.send({ code: 200, headers: { messageId }, message: "OK", data: "{}" });

    if (frame.type === "SYSTEM") {
      if (frame.headers?.topic === "disconnect") {
        this.#log("info", "钉钉要求重连");
        sock.close();
      }
      return;
    }
    // 事件订阅（EVENT）v1 不处理，只处理机器人消息回调。
    if (frame.type !== "CALLBACK") return;

    let payload: DingTalkBotMessage | undefined;
    try {
      payload = typeof frame.data === "string" ? (JSON.parse(frame.data) as DingTalkBotMessage) : (frame.data as DingTalkBotMessage);
    } catch {
      return;
    }
    if (payload) await this.#handle(payload);
  }

  async #handle(msg: DingTalkBotMessage): Promise<void> {
    // v1 只做单聊（1 = 单聊，2 = 群聊）。
    if (String(msg.conversationType ?? "") !== "1") return;

    const senderId = String(msg.senderStaffId ?? msg.senderId ?? "");
    if (!senderId) return;
    if (!isAllowed(this.#config, senderId)) {
      this.#log("info", `钉钉用户不在白名单：${senderId}`);
      return;
    }

    const chatId = String(msg.conversationId ?? "");
    if (!chatId) return;
    // 先记下回复地址 —— 纯文本之外的类型也要记，否则用户接着发文字时回不去。
    if (msg.sessionWebhook) this.#webhooks.set(chatId, msg.sessionWebhook);

    const text = msg.msgtype === "text" ? String(msg.text?.content ?? "").trim() : "";
    if (!text) {
      this.#log("info", `钉钉消息类型暂不支持：${msg.msgtype ?? "未知"}`);
      return;
    }

    const name = typeof msg.senderNick === "string" ? msg.senderNick.trim() : "";
    await this.#onMessage({
      platformEventId: `dt:${String(msg.msgId ?? "")}`,
      chatId,
      senderId,
      ...(name ? { senderName: name } : {}),
      text,
      messageId: String(msg.msgId ?? ""),
      createdAt: Number(msg.createAt) || Date.now(),
    });
  }
}
