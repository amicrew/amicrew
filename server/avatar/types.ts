/**
 * 分身 —— 服务内部类型与限额。
 *
 * 协议侧（camelCase）的 `AvatarTask` / `AvatarStatus` 见 `server/protocol/types.ts`。
 */
import type { MessageSource, Usage } from "../protocol/types.ts";

/** 提交回合所需的最小能力（TurnScheduler 已符合）。 */
export interface AvatarTurnSubmitter {
  /** 提交到独立会话（分身自己的那一轮）。 */
  submitDetached?(
    input: { botId: string; text: string; source: MessageSource },
    sessionId: string,
    kind: "cron" | "avatar",
  ): Promise<{ messageId: string; turnId: string; queued: boolean }>;
  /** 提交到本 Bot 主会话（`continueOnResult` 自动继续时触发主会话回合用）。 */
  submit?(
    origin: "ui" | "channel" | "cron" | "restart" | "bot",
    input: { botId: string; text: string; source: MessageSource },
    opts?: { delivery?: { botId: string; chatId: string; channelId?: string; replyTo?: string } },
  ): Promise<{ messageId: string; turnId: string; queued: boolean }>;
}

/** 解析某 Bot 当前的会话（判断要不要把结果同步发一份到渠道）。 */
export type AvatarChatResolver = (botId: string) => { channelId: string; chatId: string } | undefined;

/** 往某 Bot 主会话追加一条留言（不触发回合）。 */
export type AvatarNoteNotifier = (
  botId: string,
  input: { text: string; source: MessageSource; usage?: Usage },
) => Promise<{ botId: string; messageId: string }>;

/**
 * 旁路 prompt 回声：把用户敲的那句话记进主会话消息列表（不进模型上下文）。
 *
 * 与 `AvatarNoteNotifier` 的区别：那条是「结果」（左侧 Bot 消息），
 * 这条是「触发词」（右侧用户气泡）。
 */
export type AvatarPromptNotifier = (
  botId: string,
  input: { text: string; source: MessageSource },
) => Promise<{ botId: string; messageId: string }>;

/** 护栏限额（对齐派发）。 */
/** 每 Bot 同时在跑的分身数上限。 */
export const MAX_CONCURRENT_AVATARS = 4;
/** 任务描述长度上限（字符）。 */
export const MAX_TASK_LENGTH = 8000;
/** 结果正文截断长度。 */
export const MAX_ANSWER_LENGTH = 8000;
/** 摘要长度。 */
export const SUMMARY_MAX = 200;
/** 每 Bot 保留的分身记录条数。 */
export const AVATAR_KEEP = 200;

/** 一个分身的会话 id：`a_<avatarId>`（一个分身一份，不复用）。 */
export function avatarSessionId(avatarId: string): string {
  return `a_${avatarId}`;
}

/** 标题缺省值：任务首行截断 60 字。 */
export function defaultAvatarTitle(task: string): string {
  const first = task.trim().split(/\r?\n/)[0] ?? "";
  const text = first.trim();
  return text.length > 60 ? `${text.slice(0, 59)}…` : text || "分身任务";
}
