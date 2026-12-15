/**
 * 连续对话 —— 调度器分流（轮内补充 / 下一轮）与竞态。
 *
 * 覆盖轮内补充 / 下一轮分流与竞态的 5 条验收。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TurnScheduler,
  type BotRuntimeLike,
  type RuntimeProvider,
} from "../server/runtime/turnScheduler.ts";
import type { ContinuityService } from "../server/runtime/continuity.ts";
import type { JudgeVerdict } from "../server/runtime/continuityJudge.ts";
import { ProtocolError } from "../server/protocol/errors.ts";

let seq = 0;

/** 可控的假运行时。 */
class FakeRuntime implements BotRuntimeLike {
  isBusy = false;
  sent: { text: string }[] = [];
  steerCalls: { text: string; messageId?: string }[] = [];
  activeTurnId: string | undefined;
  #resolveIdle: (() => void) | undefined;
  #idle = new Promise<void>((r) => {
    this.#resolveIdle = r;
  });

  async send(input: { text: string; source: unknown }, ids?: { messageId: string; turnId: string }) {
    this.isBusy = true;
    this.sent.push({ text: input.text });
    this.activeTurnId = ids?.turnId ?? `t${++seq}`;
    return {
      messageId: ids?.messageId ?? `m${seq}`,
      turnId: ids?.turnId ?? `t${seq}`,
    };
  }

  async steer(text: string, opts?: { messageId?: string }): Promise<boolean> {
    this.steerCalls.push({ text, ...(opts?.messageId ? { messageId: opts.messageId } : {}) });
    return true;
  }

  async abort(): Promise<boolean> {
    return true;
  }

  async waitIdle(): Promise<void> {
    await this.#idle;
  }

  /** 结束当前回合。 */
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

/** 可编排的假连续对话服务。 */
class FakeContinuity implements ContinuityService {
  enabled = true;
  judgeCalls: string[] = [];
  steerCalls: { text: string; messageId: string }[] = [];
  /** 判定结论（按调用次序循环）。 */
  verdicts: JudgeVerdict[] = [];
  /** steer 是否成功（false = 回合刚结束）。 */
  steerResult = true;
  /** judge 是否抛错（模拟判定不可用）。 */
  judgeThrows = false;

  async judge(ctx: { text: string }): Promise<JudgeVerdict> {
    this.judgeCalls.push(ctx.text);
    if (this.judgeThrows) throw new Error("judge down");
    return this.verdicts.shift() ?? "next";
  }

  async steer(ctx: { text: string; messageId: string }): Promise<boolean> {
    this.steerCalls.push({ text: ctx.text, messageId: ctx.messageId });
    return this.steerResult;
  }
}

const source = { kind: "user" } as const;

function setup(opts?: { continuity?: FakeContinuity }) {
  const pool = new FakePool();
  const continuity = opts?.continuity ?? new FakeContinuity();
  const sched = new TurnScheduler(pool, { continuity });
  return { pool, continuity, sched };
}

test("UI 忙 + 判定为相关 → 插进当前回合（disposition=steer）", async () => {
  const { pool, continuity, sched } = setup();
  continuity.verdicts = ["steer"];
  await sched.submit("ui", { botId: "leo", text: "帮我做个网页", source });

  const res = await sched.submit("ui", { botId: "leo", text: "风格要科技感", source });

  assert.equal(res.disposition, "steer");
  assert.equal(res.queued, false);
  assert.equal(sched.queueLength("leo"), 0);
  // 没有开新回合
  assert.equal(pool.runtimes.get("leo")!.sent.length, 1);
  // steer 带上了分配出去的 messageId
  assert.equal(continuity.steerCalls.length, 1);
  assert.equal(continuity.steerCalls[0]!.text, "风格要科技感");
  assert.equal(continuity.steerCalls[0]!.messageId, res.messageId);
  // 归属回合 = 当前活跃的那一轮
  assert.equal(res.turnId, pool.runtimes.get("leo")!.activeTurnId);
});

test("UI 忙 + 判定为无关 → 排下一轮（disposition=queued）", async () => {
  const { pool, continuity, sched } = setup();
  continuity.verdicts = ["next"];
  await sched.submit("ui", { botId: "leo", text: "帮我做个网页", source });

  const res = await sched.submit("ui", { botId: "leo", text: "做完再帮我做个门户", source });

  assert.equal(res.disposition, "queued");
  assert.equal(res.queued, true);
  assert.equal(sched.queueLength("leo"), 1);
  assert.equal(continuity.steerCalls.length, 0);

  // 当前回合结束 → 队列里的自动跑
  pool.runtimes.get("leo")!.finish();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pool.runtimes.get("leo")!.sent.length, 2);
  assert.equal(pool.runtimes.get("leo")!.sent[1]!.text, "做完再帮我做个门户");
});

test("判定不可用（抛错）→ 降级为「下一轮」，消息不丢不报错", async () => {
  const { continuity, sched } = setup();
  continuity.judgeThrows = true;
  await sched.submit("ui", { botId: "leo", text: "first", source });

  const res = await sched.submit("ui", { botId: "leo", text: "second", source });
  assert.equal(res.disposition, "queued");
  assert.equal(sched.queueLength("leo"), 1);
});

test("判定期间回合结束（steer 失败）→ 退化成新开一轮，不报错", async () => {
  const { pool, continuity, sched } = setup();
  continuity.verdicts = ["steer"];
  continuity.steerResult = false;
  await sched.submit("ui", { botId: "leo", text: "first", source });

  const res = await sched.submit("ui", { botId: "leo", text: "second", source });
  // 回合已结束 → 不会卡在 running，也不会抛错
  assert.ok(res.disposition === "started" || res.disposition === "queued");
  assert.equal(continuity.steerCalls.length, 1);

  // 消息最终会被执行（开新一轮或排在队首）
  pool.runtimes.get("leo")!.finish();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pool.runtimes.get("leo")!.sent.length, 2);
  assert.equal(pool.runtimes.get("leo")!.sent[1]!.text, "second");
});

test("cron / Bot 派发不参与判定：忙时纯排队", async () => {
  const { continuity, sched } = setup();
  await sched.submit("ui", { botId: "leo", text: "first", source });

  const res = await sched.submit("cron", { botId: "leo", text: "定时任务", source });
  assert.equal(res.disposition, "queued");
  assert.equal(continuity.judgeCalls.length, 0);
  assert.equal(continuity.steerCalls.length, 0);
});

test("连续对话关闭 → 退回旧行为：UI 忙时抛 BOT_BUSY", async () => {
  const { pool, continuity, sched } = setup();
  continuity.enabled = false;
  await sched.submit("ui", { botId: "leo", text: "first", source });

  await assert.rejects(
    () => sched.submit("ui", { botId: "leo", text: "second", source }),
    (err: unknown) => {
      assert.ok(err instanceof ProtocolError);
      assert.equal(err.code, "BOT_BUSY");
      return true;
    },
  );
  assert.equal(pool.runtimes.get("leo")!.sent.length, 1);
});

test("同一 Bot 的判定串行：落地顺序 = 到达顺序", async () => {
  const { continuity, sched } = setup();
  continuity.verdicts = ["steer", "steer"];
  await sched.submit("ui", { botId: "leo", text: "first", source });

  const order: string[] = [];
  continuity.judge = async (ctx: { text: string }) => {
    order.push(`judge:${ctx.text}`);
    await new Promise((r) => setTimeout(r, 5));
    return "steer";
  };
  continuity.steer = async (ctx: { text: string }) => {
    order.push(`steer:${ctx.text}`);
    return true;
  };

  await Promise.all([
    sched.submit("ui", { botId: "leo", text: "a", source }),
    sched.submit("ui", { botId: "leo", text: "b", source }),
  ]);

  assert.deepEqual(order, ["judge:a", "steer:a", "judge:b", "steer:b"]);
});

test("steer 不登记新的投递目标（回复随当前回合回去）", async () => {
  const pool = new FakePool();
  const continuity = new FakeContinuity();
  continuity.verdicts = ["steer"];
  const registered: string[] = [];
  const sched = new TurnScheduler(pool, {
    continuity,
    delivery: {
      register: (turnId) => {
        registered.push(turnId);
      },
    },
  });

  await sched.submit(
    "ui",
    { botId: "leo", text: "first", source },
    { delivery: { botId: "leo", chatId: "c1" } },
  );
  const before = registered.length;
  assert.equal(before, 1);

  await sched.submit(
    "ui",
    { botId: "leo", text: "风格要科技感", source },
    { delivery: { botId: "leo", chatId: "c1" } },
  );
  // steer 不开新回合 → 不该登记新的投递目标
  assert.equal(registered.length, before);
  assert.equal(sched.queueLength("leo"), 0);
});
