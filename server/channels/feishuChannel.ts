/**
 * 飞书单聊通道 —— 基于 `@larksuiteoapi/node-sdk` 的 `LarkChannel`。
 *
 * 关键选择：
 *   - **WebSocket 长连接**（`transport: 'websocket'`）—— 本机不需要公网地址，
 *     也不需要 Encrypt Key / Verification Token。
 *   - v1 **只做单聊**：准入靠 `policy.dmMode = 'allowlist'` + `dmAllowlist`；
 *     群聊由 SDK 直接 reject（`group_not_allowed`），上层再按 chatType 兜底忽略。
 *   - 白名单为空 = **拒绝所有人**（安全默认）。这条在 SDK 之上再校验一次，
 *     不依赖 SDK 对空数组的语义。
 *
 * 不做的事（v1 明确排除）：群聊、@ 门控、mentionAll 处理、卡片流式回复、话题群。
 *
 * ## 入站附件
 *
 * 图片 / 文件 / 语音 / 视频消息一律**把内容下载下来**交给上层落盘，
 * 再在提示词里给绝对路径让模型自己 `read`。
 * 不内联 base64：截图会长期占据上下文，而工作目录里的文件随时能读。
 * 下载需要飞书权限 `im:resource`（获取与上传图片或文件资源）。
 * 表情包（sticker）不支持下载，直接跳过。
 */
import {
  createLarkChannel,
  LoggerLevel,
  type LarkChannel,
  type NormalizedMessage,
  type RejectEvent,
  type ResourceDescriptor,
} from "@larksuiteoapi/node-sdk";
import type { ChannelState } from "../protocol/types.ts";
import type { ChannelOptions } from "./common.ts";
import { httpJson } from "./net.ts";
import type { InboundAttachment, InboundMessage } from "./types.ts";

const OPEN_API = "https://open.feishu.cn/open-apis";

/** 处理中表情（飞书 reaction_key）。 */
export const REACTION_IN_PROGRESS = "Typing";
/** 失败表情（飞书 reaction_key）。 */
export const REACTION_FAILURE = "CrossMark";

/**
 * 单个入站附件的上限（20MB）—— 与 `uploads.save` 的上限对齐。
 *
 * 飞书侧允许 100MB，但这里先把 >20MB 的挡在内存之外：
 * 读进来也存不下，白白占一次内存。
 */
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** 一条消息最多处理几个资源 —— 防止一条消息塞十几个文件把回合拖死。 */
const MAX_RESOURCES_PER_MESSAGE = 10;

/** 飞书通道的构造入参（与其他平台同形）。 */
export type FeishuChannelOptions = ChannelOptions;

export class FeishuChannel {
  readonly botId: string;
  readonly #config: ChannelOptions["config"];
  readonly #fetchImpl: ChannelOptions["fetchImpl"];
  readonly #channel: LarkChannel;
  readonly #onMessage: (msg: InboundMessage) => void | Promise<void>;
  readonly #onState?: (state: ChannelState, detail?: string) => void;
  readonly #log: (level: "info" | "warn" | "error", message: string) => void;
  /**
   * openId → 显示名缓存（避免每条消息都查 contact API）。
   * 值 `null` = 已查过但**查不到真名**（如未开通 contact 权限）——
   * 负缓存同样必要，否则每条消息都会去撞一次必然 403 的接口。
   */
  readonly #nameCache = new Map<string, string | null>();
  #state: ChannelState = "disconnected";
  #detail: string | undefined;

  constructor(opts: FeishuChannelOptions) {
    this.botId = "";
    this.#config = opts.config;
    this.#fetchImpl = opts.fetchImpl;
    this.#onMessage = opts.onMessage;
    this.#onState = opts.onState;
    this.#log = opts.log ?? (() => {});

    this.#channel = createLarkChannel({
      appId: opts.config.credentials.appId ?? "",
      appSecret: opts.config.credentials.appSecret ?? "",
      transport: "websocket",
      source: "amicrew",
      includeRawEvent: false,
      policy: {
        // v1 只做单聊白名单；群聊相关策略一律不给（保持关闭）。
        dmMode: "allowlist",
        dmAllowlist: [...opts.config.allowedUsers],
      },
      safety: {
        // SDK 内部去重（进程内）；跨重启去重由上层从 session 文件重建。
        dedup: { ttl: 24 * 60 * 60 * 1000, maxEntries: 2048 },
        // 同一 chat 的消息串行处理 —— 避免同一用户的连续输入并发进模型。
        chatQueue: { enabled: true },
      },
      outbound: {
        // 沿用 SDK 默认分片上限，不自定义分片规则。
        textChunkLimit: 8000,
        retry: { maxAttempts: 3, baseDelayMs: 500 },
      },
      loggerLevel: LoggerLevel.info,
    });

    this.#wire();
  }

  get state(): ChannelState {
    return this.#state;
  }

  get detail(): string | undefined {
    return this.#detail;
  }

  /** 接入长连接。 */
  async connect(): Promise<void> {
    if (this.#config.allowedUsers.length === 0) {
      // 安全默认：白名单为空 = 拒绝所有人，此时不该建立连接。
      this.#setState("disconnected", "白名单为空，已拒绝所有用户");
      throw new Error("飞书单聊白名单为空，拒绝所有用户");
    }
    await this.#channel.connect();
    this.#setState("connected");
    this.#log("info", `飞书长连接已建立（白名单 ${this.#config.allowedUsers.length} 人）`);
  }

  /** 凭证自检：能取到 tenant_access_token 即 appId / appSecret 有效。 */
  async verify(): Promise<string | undefined> {
    const res = (await httpJson(`${OPEN_API}/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      body: {
        app_id: this.#config.credentials.appId ?? "",
        app_secret: this.#config.credentials.appSecret ?? "",
      },
      ...(this.#fetchImpl ? { fetchImpl: this.#fetchImpl } : {}),
    })) as { code?: number; msg?: string; tenant_access_token?: string };
    if (res.code !== 0 || !res.tenant_access_token) {
      throw new Error(`飞书凭证无效：${res.msg ?? `错误码 ${res.code ?? "?"}`}`);
    }
    return "凭证有效（已取得 tenant_access_token）";
  }

  /** 断开长连接。 */
  async disconnect(): Promise<void> {
    try {
      await this.#channel.disconnect();
    } catch (err) {
      this.#log("warn", `断开飞书连接失败：${errText(err)}`);
    }
    this.#setState("disconnected");
  }

  /**
   * 投递文本到某个会话。
   *
   * - `replyTo` 让飞书用户能沿原问题找到答复。
   * - 用 markdown 输入（模型输出就是 markdown）。
   */
  async send(chatId: string, text: string, replyTo?: string): Promise<void> {
    await this.#channel.send(chatId, { markdown: text }, replyTo ? { replyTo } : undefined);
  }

  /** 加"处理中"表情。 */
  async markProcessing(messageId: string): Promise<void> {
    try {
      await this.#channel.addReaction(messageId, REACTION_IN_PROGRESS);
    } catch {
      // 表情是锦上添花，失败不影响主流程
    }
  }

  /** 去掉"处理中"表情；失败时换成 CrossMark。 */
  async clearProcessing(messageId: string, failed = false): Promise<void> {
    try {
      await this.#channel.removeReactionByEmoji(messageId, REACTION_IN_PROGRESS);
      if (failed) await this.#channel.addReaction(messageId, REACTION_FAILURE);
    } catch {
      // 同上
    }
  }

  /**
   * 查询显示名（带缓存）。
   *
   * **查不到真名时返回 `undefined`** —— 不降级成 open_id 短码：
   * 一个 Bot 只配一条专用渠道，来源标注退化成 `[飞书]` 就够，
   * 也避免把一串 open_id 短码混进 LLM 上下文。
   */
  async resolveSenderName(openId: string): Promise<string | undefined> {
    if (this.#nameCache.has(openId)) {
      return this.#nameCache.get(openId) ?? undefined;
    }
    try {
      const res = await this.#channel.rawClient.contact.v3.user.get({
        path: { user_id: openId },
        params: { user_id_type: "open_id" },
      });
      // 优先 nickname（用户自己设的昵称），其次 name（通讯录姓名）。
      // 企业通讯录里 name 常是系统生成的占位名（如「用户053276」），nickname 才是用户认识的名字。
      const user = (res as { data?: { user?: { name?: string; nickname?: string } } })?.data?.user;
      const name = user?.nickname?.trim() || user?.name?.trim();
      if (name) {
        this.#nameCache.set(openId, name);
        return name;
      }
    } catch {
      // 无 contact 权限或用户不在通讯录 —— 负缓存，避免反复撞接口
    }
    this.#nameCache.set(openId, null);
    return undefined;
  }

  #wire(): void {
    this.#channel.on("message", (msg: NormalizedMessage) => {
      void this.#handleMessage(msg);
    });
    this.#channel.on("reject", (evt: RejectEvent) => {
      this.#log("info", `飞书消息被拒绝（${evt.reason}，sender=${evt.senderId}）`);
    });
    this.#channel.on("error", (err) => {
      this.#detail = errText(err);
      this.#log("error", `飞书通道错误：${this.#detail}`);
      this.#setState("reconnecting", this.#detail);
    });
    this.#channel.on("reconnecting", () => this.#setState("reconnecting"));
    this.#channel.on("reconnected", () => {
      this.#detail = undefined;
      this.#setState("connected");
    });
  }

  async #handleMessage(msg: NormalizedMessage): Promise<void> {
    // v1 只处理单聊；群聊一律忽略。
    if (msg.chatType !== "p2p") return;
    // 白名单双保险（不依赖 SDK 对空数组的语义）。
    if (!this.#config.allowedUsers.includes(msg.senderId)) {
      this.#log("info", `飞书单聊用户不在白名单：${msg.senderId}`);
      return;
    }

    const attachments = await this.#downloadResources(msg);
    // 去掉 `![image](img_key)` / `<file key=.../>` 这类占位标记：
    // fileKey 对模型毫无意义，真正的可用物是落盘后的路径。
    const text = stripResourceTags(msg.content ?? "");
    // 纯附件消息（只有图/文件、没有文字）也要处理。
    if (!text && attachments.length === 0) return;

    const senderName = await this.resolveSenderName(msg.senderId);
    await this.#onMessage({
      platformEventId: msg.messageId,
      chatId: msg.chatId,
      senderId: msg.senderId,
      ...(senderName ? { senderName } : {}),
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      messageId: msg.messageId,
      createdAt: msg.createTime || Date.now(),
    });
  }

  /**
   * 把消息里的资源逐个下载成字节。
   *
   * 单个资源失败**不废掉整条消息** —— 用户可能同时发了图和文件，
   * 其中一个拉不下来，剩下的文字与文件仍应该进模型。
   */
  async #downloadResources(msg: NormalizedMessage): Promise<InboundAttachment[]> {
    const resources = (msg.resources ?? []).slice(0, MAX_RESOURCES_PER_MESSAGE);
    const out: InboundAttachment[] = [];
    for (const res of resources) {
      const kind = toAttachmentKind(res.type);
      // 表情包等不支持下载的资源直接跳过（飞书接口不支持）。
      if (!kind) continue;
      try {
        const { bytes, contentType } = await this.#downloadOne(msg.messageId, res, kind);
        out.push({
          kind,
          fileName: suggestName(kind, res.fileName, contentType, msg.createTime),
          ...(contentType ? { mimeType: contentType } : {}),
          bytes,
        });
      } catch (err) {
        this.#log(
          "warn",
          `飞书附件下载失败（${res.type} ${res.fileKey}，需要有 im:resource 权限）：${errText(err)}`,
        );
      }
    }
    return out;
  }

  /** 下载单个资源（流式读入内存，超上限即中断）。 */
  async #downloadOne(
    messageId: string,
    res: ResourceDescriptor,
    kind: InboundAttachment["kind"],
  ): Promise<{ bytes: Buffer; contentType?: string }> {
    const resp = await this.#channel.rawClient.im.v1.messageResource.get({
      // 飞书这个接口只认 image / file 两类，音频视频都走 file。
      params: { type: kind === "image" ? "image" : "file" },
      path: { message_id: messageId, file_key: res.fileKey },
    });
    const contentType = pickContentType(resp.headers);
    const stream = resp.getReadableStream();
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream as AsyncIterable<Buffer | string>) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_ATTACHMENT_BYTES) {
        stream.destroy();
        throw new Error(`附件超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB，已跳过`);
      }
      chunks.push(buf);
    }
    if (total === 0) throw new Error("下载到空内容");
    return { bytes: Buffer.concat(chunks), ...(contentType ? { contentType } : {}) };
  }

  #setState(state: ChannelState, detail?: string): void {
    this.#state = state;
    this.#detail = detail;
    this.#onState?.(state, detail);
  }
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** SDK 的资源类型 → 我们支持的附件类型（不支持 → undefined）。 */
function toAttachmentKind(type: ResourceDescriptor["type"]): InboundAttachment["kind"] | undefined {
  switch (type) {
    case "image":
    case "file":
    case "audio":
    case "video":
      return type;
    default:
      return undefined;
  }
}

/** 从响应头取 MIME（去掉 `; charset=...`）。 */
function pickContentType(headers: unknown): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  const raw = (headers as Record<string, unknown>)["content-type"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value.split(";")[0]?.trim() || undefined;
}

/** MIME → 扩展名（用于给没名字的图片/语音生成文件名）。 */
const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "audio/opus": "opus",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/amr": "amr",
  "audio/silk": "silk",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
};

/** 没拿到 MIME 时的兼底扩展名。 */
const DEFAULT_EXT: Record<InboundAttachment["kind"], string> = {
  image: "png",
  file: "bin",
  audio: "opus",
  video: "mp4",
};

/**
 * 给附件定一个落盘名。
 *
 * 文件/视频尽量用用户原本的文件名（他能认出来），
 * 图片/语音在飞书侧本来就没有名字，改成 `image-20261130-213000.png` 这种
 * —— 既不与历史文件撞名，也一眼看出是哪条消息来的。
 */
function suggestName(
  kind: InboundAttachment["kind"],
  fileName: string | undefined,
  contentType: string | undefined,
  at: number,
): string {
  if ((kind === "file" || kind === "video") && fileName?.trim()) return fileName.trim();
  const ext = (contentType && MIME_EXT[contentType.toLowerCase()]) || DEFAULT_EXT[kind];
  return `${kind}-${formatStamp(at)}.${ext}`;
}

/** `20261130-213045`（本地时间）。 */
function formatStamp(at: number): string {
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

/**
 * 去掉正文里的资源占位标记。
 *
 * SDK 归一化后图片是 `![image](img_key)`、文件是 `<file key="..." name="..."/>`。
 * fileKey 对模型没用（下载不到），留着只是噪音。
 */
export function stripResourceTags(content: string): string {
  return content
    .replace(/!\[image\]\([^)]*\)/g, "")
    .replace(/<file key="[^"]*"[^>]*\/>/g, "")
    .replace(/<audio key="[^"]*"[^>]*\/>/g, "")
    .replace(/<video key="[^"]*"[^>]*\/>/g, "")
    .replace(/<folder key="[^"]*"[^>]*\/>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
