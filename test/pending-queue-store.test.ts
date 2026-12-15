/**
 * 「下一轮」队列落盘 —— 重启不丢排队中的消息。
 *
 * 起因：2026-12-10 用户两条消息被判成「下一轮」挂起，紧接着自更新重启，
 * 队列纯内存，原地蒸发（session 里查无此消息，idempotency 却记着 queued）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  TurnScheduler,
  type BotRuntimeLike,
  type RuntimeProvider,
} from "../server/runtime/turnScheduler.ts";
import { PendingQueueStore } from "../server/runtime/pendingQueueStore.ts";

let seq = 0;

class QuietRuntime implements BotRuntimeLike {
  isBusy = false;
  sent: string[] = [];
  activeTurnId: string | undefined;
  #resolveIdle: (() => void) | undefined;
  #idle = new Promise<void>((r) => {
    this.#resolveIdle = r;
  });

  async send(input: { text: string }, ids?: { messageId: string; turnId: string }) {
    this.isBusy = true;
    this.sent.push(input.text);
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

class QuietPool implements RuntimeProvider {
  runtimes = new Map<string, QuietRuntime>();
  get(botId: string): Promise<BotRuntimeLike> {
    let rt = this.runtimes.get(botId);
    if (!rt) {
      rt = new QuietRuntime();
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

const source = { kind: "cron", taskId: "t1", taskName: "测试任务" } as const;

function tmpFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amicrew-queue-"));
  return path.join(dir, "pending-queue.json");
}

test("入队即落盘；撤回落盘后该项消失", async () => {
  const file = tmpFile();
  const store = new PendingQueueStore(file);
  const pool = new QuietPool();
  const sched = new TurnScheduler(pool, { queueStore: store });

  await sched.submit("cron", { botId: "leo", text: "first", source });
  const res = await sched.submit("cron", { botId: "leo", text: "second", source });
  assert.equal(res.queued, true);

  const saved = store.load();
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.input.text, "second");
  assert.equal(saved[0]!.ids.messageId, res.messageId);

  assert.equal(sched.cancelPending("leo", res.messageId), true);
  assert.equal(store.load().length, 0);
});

test("出队开跑后落盘清空（已在跑的项不该被当成「排队中」恢复）", async () => {
  const file = tmpFile();
  const store = new PendingQueueStore(file);
  const pool = new QuietPool();
  const sched = new TurnScheduler(pool, { queueStore: store });

  await sched.submit("cron", { botId: "leo", text: "first", source });
  await sched.submit("cron", { botId: "leo", text: "second", source });
  assert.equal(store.load().length, 1);

  pool.runtimes.get("leo")!.finish();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.load().length, 0);
  assert.equal(pool.runtimes.get("leo")!.sent.length, 2);
});

test("重启后 restorePending 把排队的消息接回来并接着跑", async () => {
  const file = tmpFile();
  const store = new PendingQueueStore(file);

  // 第一个进程：入队后「被杀」（不再 finish）
  const pool1 = new QuietPool();
  const sched1 = new TurnScheduler(pool1, { queueStore: store });
  await sched1.submit("cron", { botId: "leo", text: "first", source });
  await sched1.submit("cron", { botId: "leo", text: "排队中", source });
  const pending = store.load();
  assert.equal(pending.length, 1);

  // 第二个进程：全新的 scheduler + 全新的运行时池
  const pool2 = new QuietPool();
  const sched2 = new TurnScheduler(pool2, { queueStore: store });
  sched2.restorePending(store.load());

  // 新进程里没有回合在跑 → 恢复的项立即被 drain 取走开跑（队列随之清空）
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pool2.runtimes.get("leo")!.sent.length, 1);
  assert.equal(pool2.runtimes.get("leo")!.sent[0], "排队中");
  assert.equal(sched2.queueLength("leo"), 0);
  assert.equal(store.load().length, 0);
});

test("落盘文件损坏 → 当没有排队项（不抛错、不挡启动）", () => {
  const file = tmpFile();
  fs.writeFileSync(file, "{ 这不是 JSON", "utf8");
  const store = new PendingQueueStore(file);
  assert.deepEqual(store.load(), []);
});

test("超过 24h 的排队项不恢复（补跑旧消息等于服务中邪）", () => {
  const file = tmpFile();
  const store = new PendingQueueStore(file);
  const old = Date.now() - 25 * 3600_000;
  store.save([
    {
      botId: "leo",
      input: { botId: "leo", text: "两天前的补充", source },
      ids: { messageId: "msg_old", turnId: "turn_old" },
      createdAt: old,
    },
  ]);

  const pool = new QuietPool();
  const sched = new TurnScheduler(pool, { queueStore: store });
  assert.equal(sched.restorePending(store.load()), 0);
  assert.equal(sched.queueLength("leo"), 0);
});
