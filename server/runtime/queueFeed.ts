/**
 * 排队消息聚合 —— 「已加入任务 / 下一轮排队」的单一出口。
 *
 * 排队的真相分散在两处：
 *   - **轮内补充（steer）** 在 pi 的 steering 队列里（`BotRuntime` 跟着 pi 的
 *     `queue_update` 事件同步一份）；
 *   - **下一轮排队** 在 `TurnScheduler` 自己的队列里。
 *
 * 前端只需要「这个 Bot 现在挂了几条、都是什么」，不需要知道它们分别住在哪，
 * 所以这里把两处合成一个快照，并在任一处变化时推一次 `queue.updated`。
 *
 * 为什么推**全量快照**而不是增量：条目消失的时机由 pi / 调度器决定
 * （steer 被模型消费、下一轮出队开跑），增量语义在这种「外部决定消失」的
 * 场景下容易对不上号；全量快照天然幂等，前端直接替换即可。
 */
import type { EventBus } from "../events/bus.ts";

/** 一条挂着的输入。 */
export type PendingItem = {
  messageId: string;
  text: string;
  createdAt: number;
  /** 轮内补充归属的回合（下一轮排队的项没有——它还没有回合）。 */
  turnId?: string;
};

/** 某个 Bot 的排队快照。 */
export type PendingBucket = {
  /** 已加入当前任务（模型在下一次 LLM 调用时会看到）。 */
  steer: PendingItem[];
  /** 排在下一轮（当前任务结束后处理）。 */
  next: PendingItem[];
};

type Sources = {
  steer: (botId: string) => PendingItem[];
  next: (botId: string) => PendingItem[];
};

/**
 * 把本地「轮内补充」清单与 pi 的 steering 队列对齐。
 *
 * pi 的队列只存**文本**，没有 id，所以只能按文本做多重集匹配：
 * 同一句话发两次时 pi 眼里是两条相同文本，按「pi 里还剩几条就留几条」
 * （从旧到新取）对齐 FIFO 语义。
 *
 * `queuedText`：pi 队列里实际存的文本（带附件说明时与展示的 `text` 不同）。
 * 有就按它比对 —— 否则带文件附件的轮内补充永远匹配不上，面板上永不消失。
 *
 * @returns 对齐后的清单（长度变少 = 有条目被模型消费了）。
 */
export function reconcilePendingSteer<T extends { text: string; queuedText?: string }>(
  pending: readonly T[],
  steering: readonly string[],
): T[] {
  if (pending.length === 0) return [];
  const remaining = new Map<string, number>();
  for (const text of steering) remaining.set(text, (remaining.get(text) ?? 0) + 1);
  const kept: T[] = [];
  for (const item of pending) {
    const key = item.queuedText ?? item.text;
    const left = remaining.get(key) ?? 0;
    if (left <= 0) continue;
    remaining.set(key, left - 1);
    kept.push(item);
  }
  return kept;
}

export class QueueFeed {
  #bus: EventBus;
  /** 后置注入：构造时 runtimePool 与 scheduler 都还不存在（互相依赖）。 */
  #sources: Sources = { steer: () => [], next: () => [] };

  constructor(deps: { bus: EventBus }) {
    this.#bus = deps.bus;
  }

  setSources(sources: Sources): void {
    this.#sources = sources;
  }

  snapshot(botId: string): PendingBucket {
    return { steer: this.#sources.steer(botId), next: this.#sources.next(botId) };
  }

  /** 推一次全量快照（任一处排队变化时调用）。 */
  publish(botId: string): void {
    this.#bus.emit("queue.updated", { botId, ...this.snapshot(botId) }, { botId });
  }
}
