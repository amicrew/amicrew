/**
 * Bot 状态回写 —— 回合**开始**与**结束**各写一次。
 *
 * 为什么开始也要写：
 * `status` 是**持久化**字段（bot.json），而"回合进行中"是瞬时状态。
 * 只在回合结束时写的话，回合进行中磁盘上仍是**上一轮**的 completed ——
 * 于是任何"重新读 bot"的路径（bot.list / bot.updated 事件 / state.snapshot /
 * 渠道状态事件 / amicrew_bot 工具）都会把正在干活的 bot 报成「完成」。
 * 新开页面时最明显：SSE 只推送连接之后的事件，之前的 running 收不到，
 * 界面只能靠 bot.list —— 于是显示「完成」。
 *
 * 写盘与广播放在一起、且**先写后广播**：
 * 收到事件再去读 bot 的客户端，两边看到的必须一致。
 */
import type { BotRegistry } from "../bots/registry.ts";
import type { EventBus } from "../events/bus.ts";
import type { BotStatus, Turn } from "../protocol/types.ts";

/** 回合开始：状态置 running。 */
export function markBotRunning(opts: {
  bots: BotRegistry;
  bus: EventBus;
  botId: string;
  sessionId: string;
  turnId: string;
  /** 回合起点时间 —— 与回合结束时写入的 lastInputAt 同一个值，避免界面跳变。 */
  startedAt: number;
}): void {
  const { bots, bus, botId, sessionId, turnId, startedAt } = opts;
  try {
    bots.update(botId, { status: "running", lastInputAt: startedAt });
  } catch {
    // 落盘失败也要往下走 —— 否则界面永远停在「完成」，比状态陈旧更糟
  }
  try {
    bus.emit(
      "bot.status",
      {
        botId,
        status: "running" satisfies BotStatus,
        runningTurnId: turnId,
        // 回合起点 —— 客户端靠它比较「哪一份状态更新」（快照 vs 事件）。
        lastInputAt: startedAt,
      },
      { botId, sessionId, turnId },
    );
  } catch {
    // Bot 可能已被删除 —— 忽略
  }
}

/** 回合结束：状态置终态。 */
export function markBotFinished(opts: {
  bots: BotRegistry;
  bus: EventBus;
  botId: string;
  turnId: string;
  /** 回合终态（Turn.status）。 */
  turnStatus: Turn["status"];
  createdAt: number;
  durationMs?: number;
}): void {
  const { bots, bus, botId, turnId, turnStatus, createdAt, durationMs } = opts;
  // aborted（用户打断）不算失败，回落到 idle；其余按终态映射。
  const status: BotStatus =
    turnStatus === "failed" ? "failed" : turnStatus === "aborted" ? "idle" : "completed";
  try {
    bots.update(botId, {
      status,
      lastInputAt: createdAt,
      ...(durationMs !== undefined ? { lastDurationMs: durationMs } : {}),
    });
  } catch {
    // Bot 可能已被删除 —— 忽略
  }
  try {
    bus.emit(
      "bot.status",
      {
        botId,
        status,
        ...(durationMs !== undefined ? { elapsedMs: durationMs } : {}),
        lastInputAt: createdAt,
      },
      { botId },
    );
  } catch {
    // Bot 可能已被删除 —— 忽略
  }
}
