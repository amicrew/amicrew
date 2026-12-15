/**
 * 渠道层 —— 飞书单聊（v1）。
 *
 * 分层原则：**渠道只服务单个 Bot，不感知 pi / AgentSession**。
 * 渠道的职责只有三件：
 *   1. 平台事件归一化（飞书原始事件 → 统一入站消息）
 *   2. 准入与去重（白名单 + 跨重启幂等）
 *   3. 结果投递（把回合输出发回平台）
 *
 * 渠道不设全局注册表、不做跨 Bot 路由、不设默认 Bot —— 每个 Bot 的渠道
 * 由 ChannelManager 按 botId 独立持有。
 */
import type { MessageSource } from "../protocol/types.ts";

/** 飞书渠道配置（存 `~/.amicrew/bots/{botId}/feishu.json`，权限 0600）。 */
export type FeishuConfig = {
  appId: string;
  appSecret: string;
  /** 单聊白名单（open_id 列表）。**空数组 = 拒绝所有人**（安全默认）。 */
  allowedUsers: string[];
  /** 是否启用该渠道。 */
  enabled: boolean;
};

/** 对外暴露的渠道视图 —— **绝不包含 appSecret**。 */
export type ChannelView = {
  platform: "feishu";
  state: "connected" | "reconnecting" | "disconnected";
  enabled: boolean;
  /** 是否已配置凭证（不暴露内容）。 */
  hasCredentials: boolean;
  /** 白名单（open_id）—— 这不是密钥，可以回显。 */
  allowedUsers: string[];
  /** 单聊准入模式：v1 固定 allowlist。 */
  dmMode: "allowlist";
  /** 最近一次错误详情（供 UI 提示）。 */
  detail?: string;
};

/**
 * 入站附件 —— 渠道已经把内容从平台下载下来了，**尚未落盘**。
 *
 * 落盘由 ChannelManager 做（那里才知道 botId 与工作目录）。
 * 渠道层只负责「把 fileKey 变成字节」，不碰文件系统。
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
  /** 平台会话 id（飞书 chat_id）—— 回复时用。 */
  chatId: string;
  /** 发送者 id（飞书 open_id）。 */
  senderId: string;
  /**
   * 发送者显示名。
   *
   * **查不到真名时留空**（不降级成 open_id 短码）——
   * 一个 Bot 只配一条专用渠道，来源标注退化成 `[飞书]` 即可，
   * 不把 open_id 短码混进 LLM 上下文。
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
  /** 回复到哪条消息（飞书 replyTo）。 */
  replyTo?: string;
  text: string;
};

/**
 * 渠道的最小能力集。
 *
 * 抽成接口是为了可测 —— 测试注入假通道，不必连真实飞书。
 */
export interface ChannelLike {
  readonly state: "connected" | "reconnecting" | "disconnected";
  readonly detail?: string;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  send(chatId: string, text: string, replyTo?: string): Promise<void>;
  /** 加「处理中」表情。 */
  markProcessing(messageId: string): Promise<void>;
  /** 去掉「处理中」表情；失败时换 CrossMark。 */
  clearProcessing(messageId: string, failed?: boolean): Promise<void>;
}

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
    opts?: { delivery?: { botId: string; chatId: string; replyTo?: string } },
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
