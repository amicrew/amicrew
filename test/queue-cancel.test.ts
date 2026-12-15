/**
 * 排队项撤回（面板上点 X）。
 *
 * 两处排队的删除语义不同：
 *   - 下一轮排队：从调度器队列里摘掉，摘掉就不跑；
 *   - 已加入当前任务：消息**已经落盘**并进了 pi 的 steering 队列，
 *     而 pi 只提供 `clearQueue()`（清空并返回全部文本）—— 只能「清空再重插」。
 *     撤回本身另落一条标记，消息流里那句话才不会看起来像正常发出的。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcilePendingSteer } from "../server/runtime/queueFeed.ts";
import {
  TurnScheduler,
  type BotRuntimeLike,
  type RuntimeProvider,
} from "../server/runtime/turnScheduler.ts";
import {
  isSteerCancelledEntry,
  steerCancelledId,
} from "../server/storage/index.ts";

const source = { kind: "user" } as const;

// ── 对齐用 `queuedText`（pi 队列里的原文），不是展示文本 ────────────

test("steer 对齐：优先按 queuedText 比对", () => {
  // 带文件附件时展示 text 与 pi 队列里的文本不同 —— 按 text 比会永远对不上
  const pending = [
    {
      messageId: "m1",
      text: "看这个",
      queuedText: "看这个\n\n用户上传了以下文件：…",
      createdAt: 1,
    },
  ];
  assert.deepEqual(
    reconcilePendingSteer(pending, ["看这个\n\n用户上传了以下文件：…"]),
    pending,
  );
  // pi 里已经是空队列 → 当作已被模型消费
  assert.deepEqual(reconcilePendingSteer(pending, []), []);
});

// ── 下一轮排队：撤回 = 出队 ───────────────────────────────────────

class FakeRuntime implements BotRuntimeLike {
  isBusy = false;
  sent: string[] = [];
  #resolveIdle: (() => void) | undefined;
  #idle = new Promise<void>((r) => {
    this.#resolveIdle = r;
  });
  async send(input: { text: string }): Promise<{ messageId: string; turnId: string }> {
    this.isBusy = true;
    this.sent.push(input.text);
    return { messageId: `m${this.sent.length}`, turnId: `t${this.sent.length}` };
  }
  async steer(): Promise<boolean> {
    return true;
  }
  async abort(): Promise<boolean> {
    return true;
  }
  /** 真实运行时是「等回合真的结束」—— drian 靠它不提前出队。 */
  async waitIdle(): Promise<void> {
    await this.#idle;
  }
  async tryRunCommand(): Promise<boolean> {
    return false;
  }
  finish(): void {
    this.isBusy = false;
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

async function queueTwo(): Promise<{ sched: TurnScheduler; pool: FakePool; ids: string[] }> {
  const pool = new FakePool();
  const sched = new TurnScheduler(pool);
  await sched.submit("ui", { botId: "leo", text: "first", source });
  const a = await sched.submit("channel", { botId: "leo", text: "second", source });
  const b = await sched.submit("channel", { botId: "leo", text: "third", source });
  return { sched, pool, ids: [a.messageId, b.messageId] };
}

test("撤回下一轮排队：摘掉那条，其余按原顺序保留", async () => {
  const { sched, ids } = await queueTwo();
  assert.deepEqual(
    sched.pendingQueue("leo").map((i) => i.text),
    ["second", "third"],
  );

  assert.equal(sched.cancelPending("leo", ids[0]!), true);
  assert.deepEqual(
    sched.pendingQueue("leo").map((i) => i.text),
    ["third"],
  );
});

test("撤回下一轮排队：撤不存在的 id → false，队列不动", async () => {
  const { sched } = await queueTwo();
  assert.equal(sched.cancelPending("leo", "nope"), false);
  assert.equal(sched.cancelPending("empty-bot", "nope"), false);
  assert.equal(sched.queueLength("leo"), 2);
});

test("撤回下一轮排队：撤掉最后一条，队列清空且不再开跑", async () => {
  const { sched, pool, ids } = await queueTwo();
  sched.cancelPending("leo", ids[0]!);
  sched.cancelPending("leo", ids[1]!);
  assert.equal(sched.queueLength("leo"), 0);

  // 当前回合结束 —— 队列是空的，不该再跑任何东西
  pool.runtimes.get("leo")!.finish();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(pool.runtimes.get("leo")!.sent, ["first"]);
});

// ── 已加入当前任务：撤回标记的落盘结构 ─────────────────────────────

const cancelledEntry = (data: Record<string, unknown>) =>
  ({ type: "custom", customType: "amicrew.steer.cancelled", data, id: "e1" }) as never;

test("撤回标记条目被识别，且能取出 messageId", () => {
  const entry = cancelledEntry({ messageId: "msg_1", botId: "leo" });
  assert.equal(isSteerCancelledEntry(entry), true);
  assert.equal(steerCancelledId(entry), "msg_1");
});

test("撤回标记：畸形条目当作没标记（磁盘内容不可信）", () => {
  assert.equal(steerCancelledId(cancelledEntry({})), undefined);
  assert.equal(steerCancelledId(cancelledEntry({ messageId: 42 })), undefined);
  // 别的 customType 不算撤回标记
  assert.equal(
    steerCancelledId({ type: "custom", customType: "amicrew.steer", data: { messageId: "m" } } as never),
    undefined,
  );
  // 落盘的正常消息也不算
  assert.equal(
    steerCancelledId({ type: "custom_message", customType: "amicrew.message" } as never),
    undefined,
  );
});
