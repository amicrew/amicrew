/**
 * 任务 runner：生命周期（队列空即停用）、两级闸门、心跳 reconcile、回合结束兜底。
 *
 * 覆盖 runner 里能用单测验证的部分。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { withTempHome } from "./helpers.ts";
import { EventBus } from "../server/events/bus.ts";
import { CronStore } from "../server/cron/store.ts";
import { CronService } from "../server/cron/service.ts";
import { TaskStore } from "../server/tasks/store.ts";
import { TaskService } from "../server/tasks/service.ts";
import { TaskRunner, SILENCE_MS, MAX_ATTEMPTS } from "../server/tasks/runner.ts";
import type { MessageSource, Turn } from "../server/protocol/types.ts";

type Ctx = {
  tasks: TaskService;
  runner: TaskRunner;
  cron: CronService;
  cronStore: CronStore;
  taskStore: TaskStore;
  busy: { value: boolean };
};

function makeCtx(): Ctx {
  const bus = new EventBus();
  const cronStore = new CronStore();
  const cron = new CronService({
    store: cronStore,
    bus,
    bots: { update: () => ({}) } as never,
    scheduler: {
      submit: async () => ({ messageId: "m1", turnId: "t1", queued: false }),
    } as never,
  });
  const taskStore = new TaskStore();
  const tasks = new TaskService({ store: taskStore, bus });
  const busy = { value: false };
  const runner = new TaskRunner({
    tasks,
    cron,
    isBusy: () => busy.value,
  });
  // 与生产装配一致：任务表变化 → runner 收敛
  tasks.setChangeHook((botId) => runner.sync(botId));
  return { tasks, runner, cron, cronStore, taskStore, busy };
}

function runnerTask(ctx: Ctx) {
  return ctx.cron.listInternal("leo").find((t) => t.taskRunner === true);
}

test("建任务 → runner 创建并启用；删空 → 停用", async () => {
  await withTempHome(async () => {
    const ctx = makeCtx();
    ctx.runner.sync("leo");
    assert.equal(runnerTask(ctx), undefined, "队列空时不该建 runner");

    const task = ctx.tasks.create("leo", { description: "写周报" });
    const rt = runnerTask(ctx);
    assert.ok(rt, "有可用任务 → runner 应存在");
    assert.equal(rt!.enabled, true);
    assert.equal(rt!.internal, true);
    assert.equal(rt!.taskRunner, true);
    assert.ok(rt!.nextRunAt, "启用时应排好下次触发");

    // 完成 → 队列空 → 停用
    ctx.tasks.reportStatus("leo", task.id, "done", "完事");
    const after = runnerTask(ctx);
    assert.equal(after?.enabled, false);
    assert.equal(ctx.tasks.state("leo").runnerDisabledReason, "queue-empty");
  });
});

test("runner 用固定 id，反复启停不产生孤儿任务", async () => {
  await withTempHome(async () => {
    const ctx = makeCtx();
    for (let i = 0; i < 5; i++) {
      const t = ctx.tasks.create("leo", { description: `任务 ${i}` });
      ctx.tasks.reportStatus("leo", t.id, "done");
    }
    const internals = ctx.cron.listInternal("leo");
    assert.equal(internals.length, 1, `应只有一条内部任务，实际 ${internals.length}`);
    assert.equal(internals[0]!.id, "cron_taskrunner_leo");
  });
});

test("闸门：队列空 → 不执行且静默（不落盘）", async () => {
  await withTempHome(async () => {
    const ctx = makeCtx();
    const task = ctx.tasks.create("leo", { description: "A" });
    const rt = runnerTask(ctx)!;
    ctx.tasks.reportStatus("leo", task.id, "done");

    const before = ctx.cronStore.get("leo", rt.id)?.lastRun;
    const verdict = await ctx.runner.gate(rt);
    assert.equal(verdict.allow, false);
    assert.equal(verdict.silent, true, "队列空必须静默，否则每 2 分钟写一次盘");
    assert.deepEqual(ctx.cronStore.get("leo", rt.id)?.lastRun, before);
  });
});

test("闸门：Bot 忙 → 退避，任务是 approved 不丢", async () => {
  await withTempHome(async () => {
    const ctx = makeCtx();
    const task = ctx.tasks.create("leo", { description: "A" });
    const rt = runnerTask(ctx)!;
    ctx.busy.value = true;

    const verdict = await ctx.runner.gate(rt);
    assert.equal(verdict.allow, false);
    assert.match(String(verdict.reason), /bot 执行中/);
    assert.equal(ctx.tasks.get("leo", task.id)?.status, "approved");
  });
});

test("闸门：静默不足 10 分钟 → 退避，且原因去抖", async () => {
  await withTempHome(async () => {
    const ctx = makeCtx();
    ctx.tasks.create("leo", { description: "A" });
    const rt = runnerTask(ctx)!;
    ctx.tasks.patchState("leo", { lastTurnEndAt: Date.now() - 60_000 });

    const first = await ctx.runner.gate(rt);
    assert.equal(first.allow, false);
    assert.equal(first.silent, undefined, "首次应记录（它是退避生效的证据）");

    const second = await ctx.runner.gate(rt);
    assert.equal(second.silent, true, "同样的原因重复出现应去抖");
  });
});

test("闸门：允许时把正文换成队首任务内容", async () => {
  await withTempHome(async () => {
    const ctx = makeCtx();
    const blocker = ctx.tasks.create("leo", { description: "急事", priority: "blocker" });
    ctx.tasks.create("leo", { description: "一般事" });
    const rt = runnerTask(ctx)!;
    // 静默期已过
    ctx.tasks.patchState("leo", { lastTurnEndAt: Date.now() - SILENCE_MS - 1000 });

    const verdict = await ctx.runner.gate(rt);
    assert.equal(verdict.allow, true);
    assert.ok(verdict.prompt, "应给 prompt 覆盖正文");
    assert.match(verdict.prompt!, /急事/);
    assert.match(verdict.prompt!, new RegExp(blocker.id));
    assert.doesNotMatch(verdict.prompt!, /一般事/);

    const after = ctx.tasks.get("leo", blocker.id)!;
    assert.equal(after.status, "running");
    assert.ok(after.startedAt);
    assert.ok(after.heartbeatAt);
    assert.equal(after.attempts, 1);
  });
});

test("回合结束：记静默锚点 + 兜底标 done；失败则标 failed", async () => {
  await withTempHome(async () => {
    const ctx = makeCtx();
    const ok = ctx.tasks.create("leo", { description: "会成功的" });
    const fail = ctx.tasks.create("leo", { description: "会失败的" });

    ctx.tasks.markRunning("leo", ok.id);
    ctx.runner.onTurnFinished(turnOf("leo", "completed"));
    assert.equal(ctx.tasks.get("leo", ok.id)?.status, "done");
    assert.ok(ctx.tasks.state("leo").lastTurnEndAt);

    ctx.tasks.markRunning("leo", fail.id);
    ctx.runner.onTurnFinished(turnOf("leo", "failed", "模型报错"));
    const f = ctx.tasks.get("leo", fail.id)!;
    assert.equal(f.status, "failed");
    assert.equal(f.lastError, "模型报错");
  });
});

test("心跳超时 → 退回 approved；超尝试上限 → failed", async () => {
  await withTempHome(async () => {
    const ctx = makeCtx();
    const a = ctx.tasks.create("leo", { description: "卡死的" });
    ctx.tasks.markRunning("leo", a.id);
    // 心跳打到 40 分钟前
    ctx.taskStore.patch("leo", a.id, { heartbeatAt: Date.now() - 40 * 60_000 });

    ctx.runner.sync("leo");
    const after = ctx.tasks.get("leo", a.id)!;
    assert.equal(after.status, "approved", "超时应退回队列，否则永久堵死");
    assert.match(String(after.lastError), /执行超时/);

    // 模拟已重试到上限
    ctx.taskStore.patch("leo", a.id, {
      status: "running",
      attempts: MAX_ATTEMPTS,
      heartbeatAt: Date.now() - 40 * 60_000,
    });
    ctx.runner.sync("leo");
    assert.equal(ctx.tasks.get("leo", a.id)?.status, "failed");
  });
});

test("Bot 正忙时不 reconcile（长任务不能被打断）", async () => {
  await withTempHome(async () => {
    const ctx = makeCtx();
    const a = ctx.tasks.create("leo", { description: "长任务" });
    ctx.tasks.markRunning("leo", a.id);
    ctx.taskStore.patch("leo", a.id, { heartbeatAt: Date.now() - 40 * 60_000 });
    ctx.busy.value = true;

    ctx.runner.sync("leo");
    assert.equal(ctx.tasks.get("leo", a.id)?.status, "running");
  });
});

test("闸门：上一回合是任务 prompt → 不等 10 分钟，接着干下一条", async () => {
  await withTempHome(async () => {
    const ctx = makeCtx();
    const first = ctx.tasks.create("leo", { description: "第一条" });
    ctx.tasks.create("leo", { description: "第二条" });
    const rt = runnerTask(ctx)!;

    // 第一轮：静默期早已过 → 放行
    ctx.tasks.patchState("leo", { lastTurnEndAt: Date.now() - SILENCE_MS - 1000 });
    const v1 = await ctx.runner.gate(rt);
    assert.equal(v1.allow, true);
    assert.match(v1.prompt!, /第一条/);

    // 回合结束（Bot 按提示词自己标了 done，所以此刻队列里没有 running）
    ctx.tasks.reportStatus("leo", first.id, "done", "已完成");
    ctx.runner.onTurnFinished(turnOf("leo", "completed"));

    // 下个 tick 只隔了几十秒 —— 上一回合是任务 prompt，必须放行
    const v2 = await ctx.runner.gate(rt);
    assert.equal(v2.allow, true, "任务队列应连着跑，不被 10 分钟静默拦住");
    assert.match(v2.prompt!, /第二条/);
  });
});

test("闸门：上一回合是用户消息 → 仍然等 10 分钟静默", async () => {
  await withTempHome(async () => {
    const ctx = makeCtx();
    ctx.tasks.create("leo", { description: "排队的" });
    const rt = runnerTask(ctx)!;

    // 一次用户回合结束（没经过闸门）1 分钟前
    ctx.runner.onTurnFinished(turnOf("leo", "completed"));
    ctx.tasks.patchState("leo", { lastTurnEndAt: Date.now() - 60_000 });

    const verdict = await ctx.runner.gate(rt);
    assert.equal(verdict.allow, false);
    assert.match(String(verdict.reason), /未满 10 分钟/);
  });
});

function turnOf(botId: string, status: Turn["status"], error?: string): Turn {
  const source: MessageSource = { kind: "cron", taskId: "cron_taskrunner_leo", taskName: "任务" };
  void source;
  return {
    id: "turn_1",
    botId,
    sessionId: "sess_1",
    inputMessageId: "msg_1",
    status,
    createdAt: Date.now(),
    endedAt: Date.now(),
    ...(error ? { error: { code: "X", message: error } } : {}),
  };
}
