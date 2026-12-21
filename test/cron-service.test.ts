/**
 * 定时任务服务 + 工具 + 调度器。
 *
 * 覆盖：CRUD、触发链路（fire → 提交回合 → 回合结束记结果）、
 *       工具各 action、护栏、调度器的到点判定 / 重入压制 / 迟到跳过。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { cronBody, withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { CronStore } from "../server/cron/store.ts";
import { CronService, type CronTurnSubmitter } from "../server/cron/service.ts";
import { cronSessionId } from "../server/cron/types.ts";
import { CronScheduler } from "../server/cron/scheduler.ts";
import { createCronTool } from "../server/cron/tool.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import { SessionIndex } from "../server/storage/index.ts";
import type { MessageSource, Turn } from "../server/protocol/types.ts";

/** 假的回合提交器。 */
class FakeSubmitter implements CronTurnSubmitter {
  calls: {
    origin: string;
    input: { botId: string; text: string; source: MessageSource };
  }[] = [];
  /** 独立会话的提交（`target=session`）。 */
  detachedCalls: {
    input: { botId: string; text: string; source: MessageSource };
    sessionId: string;
  }[] = [];
  turnId = "turn_fake1";
  failWith: Error | undefined;

  async submit(
    origin: "ui" | "channel" | "cron",
    input: { botId: string; text: string; source: MessageSource },
  ): Promise<{ messageId: string; turnId: string; queued: boolean }> {
    this.calls.push({ origin, input });
    if (this.failWith) throw this.failWith;
    return { messageId: "msg_fake1", turnId: this.turnId, queued: false };
  }

  async submitDetached(
    input: { botId: string; text: string; source: MessageSource },
    sessionId: string,
  ): Promise<{ messageId: string; turnId: string; queued: boolean }> {
    this.detachedCalls.push({ input, sessionId });
    if (this.failWith) throw this.failWith;
    return { messageId: "msg_fake1", turnId: this.turnId, queued: false };
  }
}

type Harness = {
  bots: BotRegistry;
  bus: EventBus;
  store: CronStore;
  service: CronService;
  submitter: FakeSubmitter;
  botId: string;
  cronScheduler: CronScheduler;
};

function setup(harness: Harness): Harness {
  harness.bots = new BotRegistry();
  harness.bus = new EventBus();
  harness.store = new CronStore();
  harness.submitter = new FakeSubmitter();
  harness.service = new CronService({
    store: harness.store,
    bus: harness.bus,
    bots: harness.bots,
    scheduler: harness.submitter,
  });
  harness.cronScheduler = new CronScheduler({
    service: harness.service,
    store: harness.store,
    lateThresholdMs: 90_000,
  });
  harness.botId = harness.bots.create({ name: "测试 Bot", workspacePath: os.homedir() }).id;
  return harness;
}

function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn_fake1",
    botId: "bot_x",
    sessionId: "s1",
    inputMessageId: "m1",
    status: "completed",
    answer: "构建通过，产物 12MB",
    createdAt: Date.now(),
    ...overrides,
  };
}

// ── 服务 CRUD ────────────────────────────────────────────────────────────

test("创建任务：落盘 + 算出下次触发 + 同步 cron_task_ids + 发事件", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const events: string[] = [];
    h.bus.subscribe({ push: (e) => events.push(e.topic), replay: () => ({ events: [], gap: false }) });

    const task = h.service.create(h.botId, {
      name: "每日构建巡检",
      schedule: "daily 09:00",
      prompt: "检查构建",
    });

    assert.equal(task.name, "每日构建巡检");
    assert.equal(task.schedule.kind, "cron");
    assert.ok(task.nextRunAt !== undefined);
    // 任务不带投递目标（结果留在会话里）
    assert.equal("delivery" in task, false);
    // bot.json 的 cron_task_ids 同步
    assert.deepEqual(h.bots.get(h.botId).cronTaskIds, [task.id]);
    assert.ok(events.includes("cron.task.created"));
  });
});

test("增删定时任务都发 bot.updated —— 界面「定时 N 个」靠它刷新", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    // 只改 bot.json 不发事件的话，主对话页那格数字要到刷新页面才变
    const seen: string[][] = [];
    h.bus.subscribe({
      push: (e) => {
        if (e.topic !== "bot.updated") return;
        const bot = (e.data as { bot?: { cronTaskIds: string[] } }).bot;
        if (bot) seen.push(bot.cronTaskIds);
      },
      replay: () => ({ events: [], gap: false }),
    });

    const task = h.service.create(h.botId, {
      name: "每日构建巡检",
      schedule: "daily 09:00",
      prompt: "检查构建",
    });
    assert.deepEqual(seen.at(-1), [task.id]);

    h.service.remove(h.botId, task.id);
    assert.deepEqual(seen.at(-1), []);
  });
});

test("创建任务：参数与调度校验", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    assert.throws(() => h.service.create(h.botId, { name: " ", schedule: "daily 09:00", prompt: "x" }));
    assert.throws(() => h.service.create(h.botId, { name: "x", schedule: "daily 09:00", prompt: " " }));
    assert.throws(() =>
      h.service.create(h.botId, { name: "x", schedule: "不是 cron", prompt: "y" }),
    );
  });
});

test("更新任务：改调度重算下次触发；停用清空下次触发", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, {
      name: "巡检",
      schedule: "daily 09:00",
      prompt: "跑一下",
    });
    const first = task.nextRunAt!;

    const updated = h.service.update(h.botId, task.id, { schedule: "daily 21:00" });
    assert.notEqual(updated.nextRunAt, first);

    const disabled = h.service.setEnabled(h.botId, task.id, false);
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.nextRunAt, undefined);
  });
});

test("删除任务：软删 + 同步 ids + 发事件", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, { name: "x", schedule: "daily 09:00", prompt: "y" });
    h.service.remove(h.botId, task.id);
    assert.equal(h.service.list(h.botId).length, 0);
    assert.deepEqual(h.bots.get(h.botId).cronTaskIds, []);
    assert.throws(() => h.service.get(h.botId, task.id));
  });
});

// ── 触发链路 ──────────────────────────────────────────────────────────────

test("fire：提交回合（origin=cron，source.kind=cron，登记投递目标）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, { name: "巡检", schedule: "daily 09:00", prompt: "跑一下" });
    void h.service.fire(task);

    assert.equal(h.submitter.calls.length, 1);
    const call = h.submitter.calls[0]!;
    assert.equal(call.origin, "cron");
    assert.equal(cronBody(call.input.text), "跑一下");
    // 头部：只有触发说明，不带时刻（时刻由 runtime 的 context 钩子统一注入）
    assert.match(call.input.text, /^本次任务由定时任务「巡检」触发。\n\n/);
    assert.deepEqual(call.input.source, { kind: "cron", taskId: task.id, taskName: "巡检" });
  });
});

test("闸门：verdict.prompt 整体替换正文（任务 runner 的正文来自任务列表）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    // 任务自带的 prompt 是占位文案，真实正文由闸门现拼
    const task = h.service.create(h.botId, {
      name: "任务",
      schedule: "*/2 * * * *",
      prompt: "【占位】看到这段说明闸门没生效",
    });
    h.service.setGate(() => ({ allow: true, prompt: "【任务执行】\n任务描述：修 bug" }));

    await h.service.fire(task);

    assert.equal(h.submitter.calls.length, 1);
    assert.equal(
      cronBody(h.submitter.calls[0]!.input.text),
      "【任务执行】\n任务描述：修 bug",
      "闸门给了 prompt 就必须用上 —— 否则任务列表形同虚设，模型只看到占位文案",
    );
  });
});

test("闸门：verdict.note 前置说明（不替换正文）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, { name: "任务执行", schedule: "daily 09:00", prompt: "继续" });
    h.service.setGate(() => ({ allow: true, note: "距上次已过 20 分钟" }));

    await h.service.fire(task);

    assert.equal(cronBody(h.submitter.calls[0]!.input.text), "距上次已过 20 分钟\n\n继续");
  });
});

test("闸门：prompt 与 note 同时给时 prompt 优先", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, { name: "任务", schedule: "*/2 * * * *", prompt: "占位" });
    h.service.setGate(() => ({ allow: true, prompt: "真实正文", note: "说明" }));

    await h.service.fire(task);

    assert.equal(cronBody(h.submitter.calls[0]!.input.text), "真实正文");
  });
});

test("target=session：走 submitDetached（sessionId 由任务 id 派生），不登记投递", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, {
      name: "巡检",
      schedule: "daily 09:00",
      prompt: "跑一下",
      target: "session",
    });

    await h.service.fire(task);

    // 不进主会话的提交通道
    assert.equal(h.submitter.calls.length, 0);
    const d = h.submitter.detachedCalls[0]!;
    // 独立会话缺省「每天一份」→ sessionId 带日期后缀
    assert.equal(d.sessionId, cronSessionId(task.id, { fresh: true }));
    assert.equal(d.input.botId, h.botId);
    assert.deepEqual(d.input.source, { kind: "cron", taskId: task.id, taskName: "巡检" });
    // 头与主会话一致
    assert.match(d.input.text, /^本次任务由定时任务「巡检」触发。\n\n/);
    assert.equal(cronBody(d.input.text), "跑一下");

    // 显式 fresh:false 才是固定的 c_<taskId>（跨天累积）
    const legacy = h.service.create(h.botId, {
      name: "累积",
      schedule: "daily 10:00",
      prompt: "跑一下",
      target: "session",
      fresh: false,
    });
    await h.service.fire(legacy);
    assert.equal(h.submitter.detachedCalls[1]!.sessionId, `c_${legacy.id}`);
  });
});

test("target=session：走独立会话，主会话一条不发", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, {
      name: "巡检",
      schedule: "daily 09:00",
      prompt: "跑一下",
      target: "session",
    });

    await h.service.fire(task);

    assert.equal(h.submitter.detachedCalls.length, 1);
    assert.equal(h.submitter.calls.length, 0);
    assert.equal(task.target, "session");
  });
});

test("internal 任务不加触发头（它是内部任务，不是用户配的定时任务）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, {
      name: "任务执行",
      schedule: "*/20 * * * *",
      prompt: "继续",
      internal: true,
    });

    await h.service.fire(task);

    assert.equal(h.submitter.calls[0]!.input.text, "继续");
  });
});

test("普通任务（非 internal）照常加头", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, {
      name: "巡检",
      schedule: "daily 09:00",
      prompt: "看看该不该动手",
    });

    await h.service.fire(task);

    assert.match(
      h.submitter.calls[0]!.input.text,
      /^本次任务由定时任务「巡检」触发。\n\n看看该不该动手$/,
    );
  });
});

test("闸门：拒绝则不提交，记 skipped", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, { name: "任务执行", schedule: "daily 09:00", prompt: "继续" });
    h.service.setGate(() => ({ allow: false, reason: "会话已推进" }));

    await h.service.fire(task);

    assert.equal(h.submitter.calls.length, 0);
    assert.equal(h.service.get(h.botId, task.id).lastRun?.status, "skipped");
  });
});

test("回合结束：记执行结果 + 更新 lastRun + 发事件", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, { name: "巡检", schedule: "daily 09:00", prompt: "跑一下" });
    void h.service.fire(task);

    const events: string[] = [];
    h.bus.subscribe({ push: (e) => events.push(e.topic), replay: () => ({ events: [], gap: false }) });

    h.service.onTurnFinished(makeTurn({ botId: h.botId, durationMs: 4200 }));

    const runs = h.service.listRuns(h.botId, task.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.status, "completed");
    assert.equal(runs[0]!.summary, "构建通过，产物 12MB");
    assert.equal(runs[0]!.durationMs, 4200);

    const reloaded = h.service.get(h.botId, task.id);
    assert.equal(reloaded.lastRun?.status, "completed");
    assert.ok(events.includes("cron.run.completed"));
  });
});

test("回合失败：记 failed + 错误信息", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, { name: "巡检", schedule: "daily 09:00", prompt: "跑一下" });
    void h.service.fire(task);
    h.service.onTurnFinished(
      makeTurn({ botId: h.botId, status: "failed", error: { code: "INTERNAL", message: "模型挂了" } }),
    );
    const runs = h.service.listRuns(h.botId, task.id);
    assert.equal(runs[0]!.status, "failed");
    assert.equal(runs[0]!.error, "模型挂了");
  });
});

test("提交失败：记 failed，不抛异常", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    h.submitter.failWith = new Error("Bot 正忙");
    const task = h.service.create(h.botId, { name: "巡检", schedule: "daily 09:00", prompt: "跑一下" });
    const res = await h.service.fire(task);
    assert.match(res.error ?? "", /Bot 正忙/);
    const runs = h.service.listRuns(h.botId, task.id);
    assert.equal(runs[0]!.status, "failed");
  });
});

// ── 调度器 ────────────────────────────────────────────────────────────────

test("调度器：到点触发并推进下次触发", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, { name: "巡检", schedule: "daily 09:00", prompt: "跑一下" });
    // 把下次触发拨到过去 → 已到期
    h.store.upsert(h.botId, { ...task, nextRunAt: Date.now() - 1000 });

    await h.cronScheduler.tick();
    assert.equal(h.submitter.calls.length, 1);

    const after = h.service.get(h.botId, task.id);
    assert.ok(after.nextRunAt! > Date.now());
  });
});

test("调度器：迟到超过阈值 → 跳过不补跑", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, { name: "巡检", schedule: "daily 09:00", prompt: "跑一下" });
    // 迟了 5 分钟（> 90s 阈值）
    h.store.upsert(h.botId, { ...task, nextRunAt: Date.now() - 300_000 });

    await h.cronScheduler.tick();
    assert.equal(h.submitter.calls.length, 0);
    const after = h.service.get(h.botId, task.id);
    assert.equal(after.lastRun?.status, "skipped");
    assert.match(after.lastRun?.error ?? "", /错过/);
    // 下次触发已推进
    assert.ok(after.nextRunAt! > Date.now());
  });
});

// ── 重启恢复期补跑 ──────────────────────────────────────────────────────

/** 恢复期专用调度器：真实默认窗口（10min / 60s）+ 注入启动时刻。 */
function startupScheduler(h: Harness, bootTs: number | undefined): CronScheduler {
  return new CronScheduler({ service: h.service, store: h.store, lateThresholdMs: 90_000, bootTs });
}

test("调度器：恢复期内迟到 5 分钟 → 补跑（不记 skipped、正文不变）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const now = Date.now();
    const task = h.service.create(h.botId, { name: "巡检", schedule: "daily 09:00", prompt: "跑一下" });
    h.store.upsert(h.botId, { ...task, nextRunAt: now - 300_000 });

    const logs: string[] = [];
    const scheduler = new CronScheduler({
      service: h.service,
      store: h.store,
      lateThresholdMs: 90_000,
      bootTs: now,
      log: (level, message) => logs.push(`${level}:${message}`),
    });
    await scheduler.tick(now);

    assert.equal(h.submitter.calls.length, 1);
    // 补跑与正常到点同构：正文里不带任何「补跑」字样
    assert.equal(h.submitter.calls[0]!.input.text.includes("补跑"), false);
    assert.notEqual(h.service.get(h.botId, task.id).lastRun?.status, "skipped");
    assert.ok(h.service.get(h.botId, task.id).nextRunAt! > now);
    // 只有日志能看出来这是补的
    assert.ok(logs.some((l) => l.startsWith("info:") && l.includes("补跑")));
  });
});

test("调度器：恢复期内迟到 15 分钟 → 仍跳过并推进", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const now = Date.now();
    const task = h.service.create(h.botId, { name: "巡检", schedule: "daily 09:00", prompt: "跑一下" });
    h.store.upsert(h.botId, { ...task, nextRunAt: now - 900_000 });

    await startupScheduler(h, now).tick(now);

    assert.equal(h.submitter.calls.length, 0);
    const after = h.service.get(h.botId, task.id);
    assert.equal(after.lastRun?.status, "skipped");
    assert.match(after.lastRun?.error ?? "", /错过/);
    assert.ok(after.nextRunAt! > now);
  });
});

test("调度器：恢复期外迟到 5 分钟 → 跳过（窗口只属于启动时刻）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const now = Date.now();
    const task = h.service.create(h.botId, { name: "巡检", schedule: "daily 09:00", prompt: "跑一下" });
    h.store.upsert(h.botId, { ...task, nextRunAt: now - 300_000 });

    // 启动已过 5 分钟 → 不再享有 10 分钟窗口
    await startupScheduler(h, now - 300_000).tick(now);

    assert.equal(h.submitter.calls.length, 0);
    assert.equal(h.service.get(h.botId, task.id).lastRun?.status, "skipped");
  });
});

test("调度器：恢复期外迟到 60s → 照跑（原 90s 语义未变）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const now = Date.now();
    const task = h.service.create(h.botId, { name: "巡检", schedule: "daily 09:00", prompt: "跑一下" });
    h.store.upsert(h.botId, { ...task, nextRunAt: now - 60_000 });

    await startupScheduler(h, now - 300_000).tick(now);

    assert.equal(h.submitter.calls.length, 1);
  });
});

test("调度器：start() 记下启动时刻 → 首轮 tick 就走补跑窗口", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, { name: "巡检", schedule: "daily 09:00", prompt: "跑一下" });
    h.store.upsert(h.botId, { ...task, nextRunAt: Date.now() - 300_000 });

    // 只靠 start() 自己记 bootTs（不注入）—— 验生产路径的接线
    const scheduler = new CronScheduler({
      service: h.service,
      store: h.store,
      intervalMs: 60_000,
      lateThresholdMs: 90_000,
    });
    scheduler.start();
    try {
      await scheduler.tick();
    } finally {
      scheduler.stop();
    }

    assert.equal(h.submitter.calls.length, 1);
  });
});

test("调度器：重入压制（上一次还在跑就跳过本次）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, { name: "巡检", schedule: "daily 09:00", prompt: "跑一下" });
    h.store.upsert(h.botId, { ...task, nextRunAt: Date.now() - 1000 });

    await h.cronScheduler.tick();
    assert.equal(h.submitter.calls.length, 1);
    // 回合未结束 → in-flight

    h.store.upsert(h.botId, { ...h.service.get(h.botId, task.id), nextRunAt: Date.now() - 1000 });
    await h.cronScheduler.tick();
    assert.equal(h.submitter.calls.length, 1); // 没有第二次触发
    assert.equal(h.service.get(h.botId, task.id).lastRun?.status, "skipped");
  });
});

test("调度器：一次性任务执行完自动停用", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, {
      name: "一次性",
      schedule: "at 2020-01-01T00:00",
      prompt: "跑一下",
    });
    // once 型且时刻已过 → 记跳过并停用
    await h.cronScheduler.tick();
    const after = h.service.get(h.botId, task.id);
    assert.equal(after.enabled, false);
    assert.equal(after.lastRun?.status, "skipped");
  });
});

// ── 工具 ──────────────────────────────────────────────────────────────────

type ToolCall = (params: Record<string, unknown>) => Promise<{
  content: { type: string; text: string }[];
  details?: unknown;
  isError?: boolean;
}>;

async function callTool(
  h: Harness,
  params: Record<string, unknown>,
  source?: MessageSource,
): Promise<{ content: { type: string; text: string }[]; details?: unknown; isError?: boolean }> {
  const tool = createCronTool({
    botId: h.botId,
    service: h.service,
    getCurrentSource: () => source,
  });
  const exec = tool.execute as unknown as (
    id: string,
    p: unknown,
    signal: undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<{ content: { type: string; text: string }[]; details?: unknown; isError?: boolean }>;
  return exec("call_1", params, undefined, undefined, {});
}

test("工具 create：返回 nextRuns 让模型自证", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, {
      action: "create",
      name: "每日巡检",
      schedule: "daily 09:00",
      prompt: "检查构建",
    });
    assert.equal(res.isError, undefined);
    const details = res.details as { ok: boolean; nextRuns: number[]; task: { id: string } };
    assert.equal(details.ok, true);
    assert.equal(details.nextRuns.length, 3);
    assert.ok(details.task.id);
  });
});

test("工具 create：缺参数返回错误（模型能读到并重试）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, { action: "create", name: "x" });
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /错误/);
  });
});

test("工具 list / update / disable / enable / delete / history", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const created = await callTool(h, {
      action: "create",
      name: "每日巡检",
      schedule: "daily 09:00",
      prompt: "检查构建",
    });
    const taskId = (created.details as { task: { id: string } }).task.id;

    const listed = await callTool(h, { action: "list" });
    assert.equal((listed.details as { count: number }).count, 1);

    const updated = await callTool(h, { action: "update", taskId, schedule: "daily 21:00" });
    assert.equal((updated.details as { ok: boolean }).ok, true);

    const disabled = await callTool(h, { action: "disable", taskId });
    assert.equal((disabled.details as { task: { enabled: boolean } }).task.enabled, false);

    const enabled = await callTool(h, { action: "enable", taskId });
    assert.equal((enabled.details as { task: { enabled: boolean } }).task.enabled, true);

    const history = await callTool(h, { action: "history", taskId });
    assert.equal((history.details as { count: number }).count, 0);

    const deleted = await callTool(h, { action: "delete", taskId });
    assert.equal((deleted.details as { ok: boolean }).ok, true);
    assert.equal(h.service.list(h.botId).length, 0);
  });
});

test("工具 run_now：立即触发一次", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const created = await callTool(h, {
      action: "create",
      name: "每日巡检",
      schedule: "daily 09:00",
      prompt: "检查构建",
    });
    const taskId = (created.details as { task: { id: string } }).task.id;
    const res = await callTool(h, { action: "run_now", taskId });
    assert.equal((res.details as { ok: boolean }).ok, true);
    assert.equal(h.submitter.calls.length, 1);
    assert.equal(h.submitter.calls[0]!.origin, "cron");
  });
});

test("护栏：定时任务触发的回合里禁止写操作", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const source: MessageSource = { kind: "cron", taskId: "cron_x", taskName: "旧任务" };
    const res = await callTool(
      h,
      { action: "create", name: "x", schedule: "daily 09:00", prompt: "y" },
      source,
    );
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /不允许/);

    // 只读操作仍然允许
    const list = await callTool(h, { action: "list" }, source);
    assert.equal(list.isError, undefined);
  });
});

test("工具 create：记录创建者（审计）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const source: MessageSource = { kind: "channel", channelId: "feishu", channelName: "飞书", senderName: "张三" };
    await callTool(h, { action: "create", name: "x", schedule: "daily 09:00", prompt: "y" }, source);
    const task = h.service.list(h.botId)[0]!;
    assert.deepEqual(task.createdBy, { kind: "channel", name: "张三" });
  });
});

// ── RPC 层 ───────────────────────────────────────────────────────────────

test("RPC：cron.* 方法可用", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const registry = createRegistry({
      bots: h.bots,
      bus: h.bus,
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
      cron: h.service,
    });

    const created = (await registry.call(
      "cron.create",
      {
        botId: h.botId,
        name: "每日巡检",
        schedule: "daily 09:00",
        prompt: "跑一下",
      },
      { bus: h.bus, requestId: 1 },
    )) as { task: { id: string; name: string } };
    assert.equal(created.task.name, "每日巡检");

    const listed = (await registry.call("cron.list", { botId: h.botId }, { bus: h.bus, requestId: 2 })) as {
      tasks: { id: string }[];
    };
    assert.equal(listed.tasks.length, 1);

    const taskId = created.task.id;
    const toggled = (await registry.call(
      "cron.toggle",
      { botId: h.botId, taskId, enabled: false },
      { bus: h.bus, requestId: 3 },
    )) as { task: { enabled: boolean } };
    assert.equal(toggled.task.enabled, false);

    const runs = (await registry.call("cron.runs", { botId: h.botId, taskId }, { bus: h.bus, requestId: 4 })) as {
      runs: unknown[];
    };
    assert.equal(runs.runs.length, 0);

    const deleted = (await registry.call(
      "cron.delete",
      { botId: h.botId, taskId },
      { bus: h.bus, requestId: 5 },
    )) as { ok: boolean };
    assert.equal(deleted.ok, true);
    assert.equal(h.service.list(h.botId).length, 0);
  });
});

test("Bot 删除时停掉其全部定时任务", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    h.service.create(h.botId, { name: "a", schedule: "daily 09:00", prompt: "x" });
    h.service.create(h.botId, { name: "b", schedule: "daily 10:00", prompt: "y" });
    assert.equal(h.service.list(h.botId).length, 2);

    h.service.removeBot(h.botId);
    assert.equal(h.service.list(h.botId).length, 0);
  });
});

test("执行目标：create 带 target=session 会落盘；缺省是主会话", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const main = h.service.create(h.botId, {
      name: "主会话任务",
      schedule: "daily 09:00",
      prompt: "跑一下",
    });
    const session = h.service.create(h.botId, {
      name: "独立会话任务",
      schedule: "daily 10:00",
      prompt: "后台跑",
      target: "session",
    });
    assert.equal(main.target, undefined);
    assert.equal(session.target, "session");
    // 落盘只有 session 那条带 target
    assert.equal(h.store.get(h.botId, main.id)?.target, undefined);
    assert.equal(h.store.get(h.botId, session.id)?.target, "session");
  });
});

test("执行目标：update 传 main 摘掉字段（切回主会话）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, {
      name: "任务",
      schedule: "daily 09:00",
      prompt: "跑一下",
      target: "session",
    });
    const back = h.service.update(h.botId, task.id, { target: "main" });
    assert.equal(back.target, undefined);
    const again = h.service.update(h.botId, task.id, { target: "session" });
    assert.equal(again.target, "session");
  });
});

test("执行目标：内部任务 / 任务 runner 不允许独立会话", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    assert.throws(
      () =>
        h.service.create(h.botId, {
          name: "任务执行",
          schedule: "every 20m",
          prompt: "继续",
          internal: true,
          target: "session",
        }),
      /内部任务不支持独立会话/,
    );
    assert.throws(
      () =>
        h.service.create(h.botId, {
          name: "runner",
          schedule: "every 5m",
          prompt: "跑队列",
          taskRunner: true,
          target: "session",
        }),
      /内部任务不支持独立会话/,
    );
  });
});

test("RPC：cron.create / cron.update 支持 target", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const registry = createRegistry({
      bots: h.bots,
      bus: h.bus,
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
      cron: h.service,
    });

    const created = (await registry.call(
      "cron.create",
      {
        botId: h.botId,
        name: "后台任务",
        schedule: "daily 09:00",
        prompt: "跑一下",
        target: "session",
      },
      { bus: h.bus, requestId: 1 },
    )) as { task: { id: string; target?: string } };
    assert.equal(created.task.target, "session");

    // 非法值当没传（向前兼容，不炸也不误投）
    const bogus = (await registry.call(
      "cron.create",
      {
        botId: h.botId,
        name: "写错值",
        schedule: "daily 09:00",
        prompt: "跑一下",
        target: "sessoin",
      },
      { bus: h.bus, requestId: 2 },
    )) as { task: { target?: string } };
    assert.equal(bogus.task.target, undefined);

    const updated = (await registry.call(
      "cron.update",
      { botId: h.botId, taskId: created.task.id, patch: { target: "main" } },
      { bus: h.bus, requestId: 3 },
    )) as { task: { target?: string } };
    assert.equal(updated.task.target, undefined);
  });
});

test("RPC：cron.update 传 busy: null 能摘掉退避", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const registry = createRegistry({
      bots: h.bots,
      bus: h.bus,
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
      cron: h.service,
    });

    const created = (await registry.call(
      "cron.create",
      {
        botId: h.botId,
        name: "带退避",
        schedule: "daily 09:00",
        prompt: "跑一下",
        busy: { mode: "defer", idleMs: 20 * 60_000, retryMs: 10 * 60_000 },
      },
      { bus: h.bus, requestId: 1 },
    )) as { task: { id: string; busy?: { mode: string } } };
    assert.equal(created.task.busy?.mode, "defer");

    // 「取消勾选退避」发的是 patch.busy = null —— 必须真的摘掉，不能被当成没传
    const off = (await registry.call(
      "cron.update",
      { botId: h.botId, taskId: created.task.id, patch: { busy: null } },
      { bus: h.bus, requestId: 2 },
    )) as { task: { busy?: unknown } };
    assert.equal(off.task.busy, undefined);
    assert.equal(h.service.list(h.botId)[0]?.busy, undefined);

    // 字符串形态同样能关：`"run"` 等价于不落盘
    await registry.call(
      "cron.update",
      {
        botId: h.botId,
        taskId: created.task.id,
        patch: { busy: { mode: "defer" } },
      },
      { bus: h.bus, requestId: 3 },
    );
    const run = (await registry.call(
      "cron.update",
      { botId: h.botId, taskId: created.task.id, patch: { busy: "run" } },
      { bus: h.bus, requestId: 4 },
    )) as { task: { busy?: unknown } };
    assert.equal(run.task.busy, undefined);
  });
});

// ── P3：停止与标识 ──────────────────────────────────────────────────────

test("运行中的任务：cron.list 带 running，回合结束就摘掉", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    h.submitter.turnId = "turn_run1";
    const task = h.service.create(h.botId, {
      name: "巡检",
      schedule: "daily 09:00",
      prompt: "检查构建",
      target: "session",
    });

    // 提交成功但回合还没结束 → 界面要靠它转圈 / 拿 turnId 停止
    const fired = await h.service.fire(task);
    assert.equal(fired.turnId, "turn_run1");
    const running = h.service.list(h.botId).find((t) => t.id === task.id)?.running;
    assert.equal(running?.turnId, "turn_run1");
    assert.ok(typeof running?.startedAt === "number");
    assert.deepEqual(h.service.runningOf(task.id), running);

    // 停止 → 回合以 aborted 结束 → 记账成 failed + error 可读
    h.service.onTurnFinished(
      makeTurn({ id: "turn_run1", botId: h.botId, status: "aborted", error: { message: "已中止" } as never }),
    );
    assert.equal(h.service.runningOf(task.id), undefined);
    assert.equal(
      h.service.list(h.botId).find((t) => t.id === task.id)?.running,
      undefined,
      "回合结束后不该再显示运行中",
    );
    const runs = h.service.listRuns(h.botId, task.id);
    assert.equal(runs[0]!.status, "failed");
    assert.equal(runs[0]!.error, "已中止");
  });
});

test("cron.run.started 事件带 run.target —— 前端靠它决定要不要转圈", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const events: { topic: string; data: Record<string, unknown> }[] = [];
    h.bus.subscribe({
      push: (e) => events.push({ topic: e.topic, data: e.data as Record<string, unknown> }),
      replay: () => ({ events: [], gap: false }),
    });

    const sessionTask = h.service.create(h.botId, {
      name: "后台巡检",
      schedule: "daily 09:00",
      prompt: "检查构建",
      target: "session",
    });
    await h.service.fire(sessionTask);
    const started = events.find((e) => e.topic === "cron.run.started");
    assert.equal((started?.data.run as { target?: string }).target, "session");

    // 主会话任务不带 target（老行为，前端据此当普通运行处理）
    const mainTask = h.service.create(h.botId, {
      name: "主会话巡检",
      schedule: "daily 10:00",
      prompt: "检查构建",
    });
    await h.service.fire(mainTask);
    const startedAll = events.filter((e) => e.topic === "cron.run.started");
    const mainRun = startedAll[startedAll.length - 1]!.data.run as { target?: string };
    assert.equal(mainRun.target, undefined);
  });
});

// ── 审计：操作人 / 操作时间 ──────────────────────────────────────────────

test("操作人：创建不记 updatedBy，主动改过才记；调度器推进不动它", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, {
      name: "审计",
      schedule: "daily 09:00",
      prompt: "p",
      createdBy: { kind: "user" },
    });
    assert.equal(task.updatedBy, undefined, "只是创建，还不算「改过」");

    const edited = h.service.update(h.botId, task.id, { prompt: "改过" }, { kind: "user" });
    assert.deepEqual(edited.updatedBy, { kind: "user" });
    assert.ok(edited.modifiedAt > task.modifiedAt);

    // 调度器行为：推进 nextRunAt / 写 lastRun 走 store.patch → 审计字段不动
    const before = edited.modifiedAt;
    h.store.patch(h.botId, task.id, { nextRunAt: Date.now() + 60_000 });
    const reread = h.service.get(h.botId, task.id);
    assert.deepEqual(reread.updatedBy, { kind: "user" });
    assert.equal(reread.modifiedAt, before);
  });
});

test("amicrew_cron list：带上创建者 / 操作人与可读时间", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const task = h.service.create(h.botId, {
      name: "情报",
      schedule: "daily 09:00",
      prompt: "p",
      createdBy: { kind: "user" },
    });
    h.service.update(h.botId, task.id, { prompt: "改过" }, { kind: "bot" });

    const tool = createCronTool({
      botId: h.botId,
      service: h.service,
      getCurrentSource: () => ({ kind: "cron", taskId: "self", taskName: "self" }),
    });
    const listed = (await tool.execute(
      "c1",
      { action: "list" },
      undefined,
      undefined,
      undefined as never,
    )) as { details: { tasks: Record<string, unknown>[] } };
    const item = listed.details.tasks.find((t) => t["id"] === task.id)!;
    assert.equal(item["createdBy"], "用户");
    assert.equal(item["updatedBy"], "Bot");
    assert.match(String(item["createdAtText"]), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.match(String(item["updatedAtText"]), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });
});
