/**
 * 排队消息面板 —— 服务端的排队快照与前端渲染口径。
 *
 * 两条真相（pi 的 steering 队列 / 调度器自己的队列）合成一个快照，
 * 面板才能在一个地方显示「已加入任务」与「下一轮排队」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { QueueFeed, reconcilePendingSteer, type PendingItem } from "../server/runtime/queueFeed.ts";
import { EventBus } from "../server/events/bus.ts";
import {
  TurnScheduler,
  type BotRuntimeLike,
  type RuntimeProvider,
} from "../server/runtime/turnScheduler.ts";
import type { ContinuityService } from "../server/runtime/continuity.ts";
import type { JudgeVerdict } from "../server/runtime/continuityJudge.ts";

const item = (text: string, id = text): PendingItem => ({
  messageId: id,
  text,
  createdAt: 1,
});

// ── reconcilePendingSteer：pi 队列只有文本，按多重集对齐 ──────────────

test("steer 对齐：pi 里没有的条目视为已被消费", () => {
  const pending = [item("风格要科技感")];
  assert.deepEqual(reconcilePendingSteer(pending, []), []);
  assert.deepEqual(reconcilePendingSteer(pending, ["风格要科技感"]), pending);
});

test("steer 对齐：清单一空就返回空（不报错）", () => {
  assert.deepEqual(reconcilePendingSteer([], ["随便"]), []);
});

test("steer 对齐：同一句话两条时按 pi 剩余条数保留（FIFO，留旧的）", () => {
  const first = { ...item("再来一遍"), messageId: "m1", createdAt: 1 };
  const second = { ...item("再来一遍"), messageId: "m2", createdAt: 2 };
  const pending = [first, second];
  // pi 只剩一条 → 留旧的那条（pi 的 indexOf 从队头摘）
  assert.deepEqual(reconcilePendingSteer(pending, ["再来一遍"]), [first]);
  // pi 两条都在 → 都留
  assert.deepEqual(reconcilePendingSteer(pending, ["再来一遍", "再来一遍"]), pending);
});

test("steer 对齐：不同文本各算各的", () => {
  const pending = [item("A"), item("B")];
  assert.deepEqual(reconcilePendingSteer(pending, ["B"]), [item("B")]);
});

// ── QueueFeed：两处队列合成一个快照并推事件 ────────────────────────

test("QueueFeed 快照 = 两处来源的合并", () => {
  const bus = new EventBus();
  const feed = new QueueFeed({ bus });
  feed.setSources({
    steer: () => [item("插进当前轮")],
    next: () => [item("排下一轮"), item("还有一条")],
  });
  const snap = feed.snapshot("leo");
  assert.equal(snap.steer.length, 1);
  assert.equal(snap.next.length, 2);
});

test("QueueFeed.publish 推 queue.updated，且带全量快照", () => {
  const bus = new EventBus();
  const feed = new QueueFeed({ bus });
  const seen: { topic: string; data: unknown }[] = [];
  bus.subscribe({
    push: (e) => seen.push({ topic: e.topic, data: e.data }),
    replay: () => ({ events: [], gap: false }),
  });
  feed.setSources({ steer: () => [item("A")], next: () => [item("B")] });
  feed.publish("leo");

  const evt = seen.find((e) => e.topic === "queue.updated");
  assert.ok(evt, "应该推出 queue.updated");
  const data = evt.data as { botId: string; steer: PendingItem[]; next: PendingItem[] };
  assert.equal(data.botId, "leo");
  assert.deepEqual(
    data.steer.map((i) => i.text),
    ["A"],
  );
  assert.deepEqual(
    data.next.map((i) => i.text),
    ["B"],
  );
});

test("QueueFeed 没有来源时返回空快照（不炸）", () => {
  const feed = new QueueFeed({ bus: new EventBus() });
  assert.deepEqual(feed.snapshot("leo"), { steer: [], next: [] });
});

// ── TurnScheduler：入队 / 出队与快照同步 ────────────────────────────

let seq = 0;
class FakeRuntime implements BotRuntimeLike {
  isBusy = false;
  activeTurnId: string | undefined;
  #resolveIdle: (() => void) | undefined;
  #idle = new Promise<void>((r) => {
    this.#resolveIdle = r;
  });

  async send(input: { text: string }, ids?: { messageId: string; turnId: string }) {
    this.isBusy = true;
    this.activeTurnId = ids?.turnId ?? `t${++seq}`;
    return { messageId: ids?.messageId ?? `m${seq}`, turnId: ids?.turnId ?? `t${seq}` };
  }
  async steer(): Promise<boolean> {
    return true;
  }
  async abort(): Promise<boolean> {
    return true;
  }
  async waitIdle(): Promise<void> {
    await this.#idle;
  }
  finish(): void {
    this.isBusy = false;
    this.activeTurnId = undefined;
    this.#resolveIdle?.();
    this.#idle = new Promise<void>((r) => {
      this.#resolveIdle = r;
    });
  }
}

class FakePool implements RuntimeProvider {
  runtimes = new Map<string, FakeRuntime>();
  get(botId: string): Promise<BotRuntimeLike> {
    let rt = this.runtimes.get(botId);
    if (!rt) {
      rt = new FakeRuntime();
      this.runtimes.set(botId, rt);
    }
    return Promise.resolve(rt);
  }
  peek(botId: string): BotRuntimeLike | undefined {
    return this.runtimes.get(botId);
  }
  isBusy(botId: string): boolean {
    return this.runtimes.get(botId)?.isBusy ?? false;
  }
}

const continuityNext: ContinuityService = {
  enabled: true,
  judge: async (): Promise<JudgeVerdict> => "next",
  steer: async () => true,
};

function setupScheduler(feed?: QueueFeed) {
  const pool = new FakePool();
  const sched = new TurnScheduler(pool, {
    continuity: continuityNext,
    ...(feed ? { queueFeed: feed } : {}),
  });
  return { pool, sched };
}

test("下一轮排队：入队后快照里有它，出队后消失", async () => {
  const bus = new EventBus();
  const feed = new QueueFeed({ bus });
  const { pool, sched } = setupScheduler(feed);
  feed.setSources({ steer: () => [], next: (botId) => sched.pendingQueue(botId) });

  const source = { kind: "user" } as const;
  await sched.submit("ui", { botId: "leo", text: "第一条", source });
  // 忙 → 第二条排队
  const queued = await sched.submit("ui", { botId: "leo", text: "第二条", source });
  assert.equal(queued.disposition, "queued");

  const pending = sched.pendingQueue("leo");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.text, "第二条");
  assert.equal(pending[0]!.messageId, queued.messageId);
  assert.ok(pending[0]!.createdAt > 0);

  // 当前回合结束 → 队列项开跑 → 快照里不再有它
  pool.runtimes.get("leo")!.finish();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sched.pendingQueue("leo").length, 0);
});

test("下一轮排队为空时返回空数组（面板据此隐藏）", () => {
  const { sched } = setupScheduler();
  assert.deepEqual(sched.pendingQueue("nobody"), []);
});
