/**
 * 渠道层 —— 平台消息 ↔ 统一会话。
 *
 * 分层原则：**渠道只服务单个 Bot，不感知 pi / AgentSession**。
 * 渠道的职责只有三件：
 *   1. 平台事件归一化（平台原始事件 → 统一入站消息）
 *   2. 准入与去重（白名单 + 跨重启幂等）
 *   3. 结果投递（把回合输出发回平台）
 *
 * 渠道不设全局注册表、不做跨 Bot 路由、不设默认 Bot —— 每个 Bot 的每条渠道
 * 由 ChannelManager 按 `botId + platform` 独立持有。
 *
 * v1 边界（所有平台一致）：**只做单聊 + 白名单准入 + 文本消息**。
 * 群聊 / @ 门控 / 附件（飞书除外）都不做 —— 平台规格见 `platforms.ts`。
 */
import type { ChannelState, MessageSource } from "../protocol/types.ts";
import type { ChannelConfig } from "./config.ts";
import type { FieldSpec, PlatformId } from "./platforms.ts";

export type { ChannelConfig };

/**
 * 对外暴露的渠道视图 —— **绝不包含密钥**。
 *
 * 前端渠道页按 `fields` 自动渲染表单：非密钥字段带 `value`（回显），
 * 密钥字段只带 `set: true/false`（留空 = 不修改）。
 */
export type ChannelView = {
  platform: PlatformId;
  /** 平台显示名（也是来源标注的默认前缀）。 */
  label: string;
  blurb: string;
  state: ChannelState;
  enabled: boolean;
  /** 凭证是否齐全（缺必填项 = 通道不会启动）。 */
  configured: boolean;
  /** 表单字段（含回显值）。 */
  fields: (FieldSpec & { value?: string; set?: boolean })[];
  /** 单聊白名单（平台用户 id）—— 不是密钥，可以回显。 */
  allowedUsers: string[];
  allowlistLabel: string;
  allowlistHint: string;
  allowlistPlaceholder: string;
  /** 接入步骤。 */
  setup: string[];
  /** 单聊准入模式：v1 固定 allowlist。 */
  dmMode: "allowlist";
  /** 最近一次错误详情（供 UI 提示）。 */
  detail?: string;
};

/**
 * 入站附件 —— 渠道已经把内容从平台下载下来了，**尚未落盘**。
 *
 * 落盘由 ChannelManager 做（那里才知道 botId 与工作目录）。
 * 渠道层只负责「把平台的文件 id 变成字节」，不碰文件系统。
 */
export type InboundAttachment = {
  kind: "image" | "file" | "audio" | "video";
  /** 建议落盘名：有原名用原名，图片/语音由渠道按时间戳生成。 */
  fileName: string;
  mimeType?: string;
  bytes: Buffer;
};

/** 入站消息（渠道归一化后的结果）。 */
export type InboundMessage = {
  /** 平台事件 id —— 幂等键，跨重启有效。 */
  platformEventId: string;
  /** 平台会话 id —— 回复时用。 */
  chatId: string;
  /** 发送者 id（平台用户 id）。 */
  senderId: string;
  /**
   * 发送者显示名。
   *
   * **查不到真名时留空**（不降级成 id 短码）——
   * 一个 Bot 只配专用渠道，来源标注退化成 `[平台名]` 即可，
   * 不把一串 id 短码混进 LLM 上下文。
   */
  senderName?: string;
  /** 消息正文（不含来源标注）。 */
  text: string;
  /** 原始消息 id（用于 replyTo）。 */
  messageId: string;
  /**
   * 附件（图片/文件/语音/视频）。
   *
   * 落盘到工作目录后，路径会拼进 `text` 交给模型 —— 不做 base64 内联，
   * 截图长期占上下文，而工作目录里的文件模型随时能 `read`。
   */
  attachments?: InboundAttachment[];
  /** 收到时间（毫秒）。 */
  createdAt: number;
};

/** 出站投递。 */
export type OutboundDelivery = {
  channelId: string;
  chatId: string;
  /** 回复到哪条消息。 */
  replyTo?: string;
  text: string;
};

/**
 * 渠道的最小能力集。
 *
 * 抽成接口是为了可测 —— 测试注入假通道，不必连真实平台。
 * `markProcessing` / `clearProcessing` / `verify` 是可选能力：
 * 不是每个平台都有「处理中」表情，凭证自检也只有需要时才实现。
 */
export interface ChannelLike {
  readonly state: ChannelState;
  readonly detail?: string;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  send(chatId: string, text: string, replyTo?: string): Promise<void>;
  /** 加「处理中」表情 / 状态。 */
  markProcessing?(messageId: string): Promise<void>;
  /** 去掉「处理中」表情；失败时换一个失败标记。 */
  clearProcessing?(messageId: string, failed?: boolean): Promise<void>;
  /**
   * 凭证自检（不建长连接）：成功返回一句说明（如机器人名字），失败抛错。
   * 给「测试连接」用 —— 通道没跑起来时也能验证凭证对不对。
   */
  verify?(): Promise<string | undefined>;
}

/** 通道工厂的入参（测试注入假通道用）。 */
export type ChannelHandlers = {
  onMessage: (msg: InboundMessage) => void | Promise<void>;
  onState: (state: ChannelState, detail?: string) => void;
  log: (level: "info" | "warn" | "error", message: string) => void;
};

/** 渠道提交回合所需的最小能力（TurnScheduler 已符合）。 */
export interface SchedulerLike {
  submit(
    origin: "ui" | "channel" | "cron",
    input: {
      botId: string;
      text: string;
      source: MessageSource;
      platformEventId?: string;
    },
    opts?: { delivery?: { botId: string; chatId: string; channelId?: string; replyTo?: string } },
  ): Promise<{
    messageId: string;
    turnId: string;
    queued: boolean;
    /** true = 这次输入被当作命令执行了（内置 `/model` / pi 扩展命令），**没有回合**。 */
    command?: boolean;
    /** 内置命令的回复文本（多行，首行是摘要）；扩展命令没有。 */
    reply?: string;
    /** 连续对话：这次输入的去向（started / steer / queued）。 */
    disposition?: "started" | "steer" | "queued";
  }>;
}
