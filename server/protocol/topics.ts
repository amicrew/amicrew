/**
 * 事件 topic 注册表 —— 单一来源。
 *
 * v1 只实现 Bot / 回合 / 用量 / 系统类 topic；
 * 记忆（memory.*）、审阅（review.*）属 v3，渠道（turn.delivered）属 P3 —— 但全部在此登记，
 * 以便 protocol-registry 测试做「协议 ↔ 实现」双向校验。
 */

export const TOPICS = [
  // Bot
  "bot.created",
  "bot.updated",
  "bot.deleted",
  "bot.status",
  // Bot 编排（派发）
  "bot.dispatch.started",
  "bot.dispatch.completed",
  // 分身（同一 Bot 的另一条并发执行线）
  "avatar.started",
  "avatar.completed",
  "avatar.delivered",
  // 消息与回合
  "message.created",
  "message.updated",
  "turn.created",
  "turn.started",
  "turn.output.delta",
  "turn.output.snapshot",
  "turn.usage",
  "turn.thinking",
  "turn.tool.started",
  "turn.tool.updated",
  "turn.tool.ended",
  "turn.completed",
  "turn.failed",
  "turn.aborted",
  "turn.delivered",
  // 排队（连续对话的可见性）：全量快照，前端直接替换
  "queue.updated",
  // 模型
  "model.quota_exhausted",
  // 文件
  "file.changed",
  // 定时任务
  "cron.task.created",
  "cron.task.updated",
  "cron.task.deleted",
  "cron.run.started",
  "cron.run.completed",
  // 任务列表（提案 / 审批 / 执行 / 完成）
  "task.changed",
  // 记忆（v3）
  "memory.entry.created",
  "memory.entry.updated",
  "memory.entry.invalidated",  // 审阅（v3）
  "review.batch.ready",
  "review.item.updated",
  // 用量与系统
  "usage.updated",
  "notice",
  "heartbeat",
  "presence.updated",
  "sync.required",
  // 扩展交互
  "ui.request",
] as const;

export type Topic = (typeof TOPICS)[number];

export function isTopic(value: string): value is Topic {
  return (TOPICS as readonly string[]).includes(value);
}

/**
 * v1 实际会发出的 topic。
 * 未实现的 topic 仍需登记（协议完整性），但客户端收到时按「未知 topic 忽略」处理。
 */
export const ACTIVE_TOPICS_V1: ReadonlySet<Topic> = new Set<Topic>([
  "bot.created",
  "bot.updated",
  "bot.deleted",
  "bot.status",
  "bot.dispatch.started",
  "bot.dispatch.completed",
  "avatar.started",
  "avatar.completed",
  "avatar.delivered",
  "message.created",
  "message.updated",
  "turn.created",
  "turn.started",
  "turn.output.delta",
  "turn.output.snapshot",
  "turn.usage",
  "turn.thinking",
  "turn.tool.started",
  "turn.tool.updated",
  "turn.tool.ended",
  "turn.completed",
  "turn.failed",
  "turn.aborted",
  "turn.delivered",
  "queue.updated",
  "model.quota_exhausted",
  "file.changed",
  "cron.task.created",
  "cron.task.updated",
  "cron.task.deleted",
  "cron.run.started",
  "cron.run.completed",
  "task.changed",
  "usage.updated",
  "notice",
  "heartbeat",
  "sync.required",
  "ui.request",
]);
