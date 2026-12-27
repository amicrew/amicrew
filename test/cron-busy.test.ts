/**
 * 定时任务「忙时退避」（`busy.mode === "defer"`）。
 *
 * 覆盖四条要害：
 *   1. 到点但忙 → 把 nextRunAt 改成 `now + retryMs`（**不是**推到明天），只记一条 skipped；
 *   2. 重试静默 —— 同一次退避里后续重试不再落盘 / 发事件；
 *   3. 放弃条件 —— 重试点越过下一次正式触发点就归位，且不重复执行；
 *   4. 未开退避的任务行为与改动前完全一致（cron.json 里不出现 busy 字段）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { CronStore } from "../server/cron/store.ts";
import { CronService, type CronTurnSubmitter } from "../server/cron/service.ts";
import { CronScheduler } from "../server/cron/scheduler.ts";
import { createCronTool } from "../server/cron/tool.ts";
import { paths } from "../server/paths.ts";
import type { MessageSource } from "../server/protocol/types.ts";

class FakeSubmitter implements CronTurnSubmitter {
  calls: { botId: string; text: string }[] = [];

  async submit(
    _origin: "ui" | "channel" | "cron",
    input: { botId: string; text: string; source: MessageSource },
  ): Promise<{ messageId: string; turnId: string; queued: boolean }> {
    this.calls.push({ botId: input.botId, text: input.text });
    return { messageId: "msg_fake1", turnId: `turn_fake${this.calls.length}`, queued: false };
  }

  async submitDetached(
    input: { botId: string; text: string },
    _sessionId: string,
  ): Promise<{ messageId: string; turnId: string; queued: boolean }> {
    this.calls.push({ botId: input.botId, text: input.text });
    return { messageId: "msg_fake1", turnId: `turn_fake${this.calls.length}`, queued: false };
  }
}

type Harness = {
  bots: BotRegistry;
  bus: EventBus;
  store: CronStore;
  service: CronService;
  submitter: FakeSubmitter;
  scheduler: CronScheduler;
  botId: string;
  /** 跳过的执行事件（静默重试不发事件，所以这里只数「可见」的那些）。 */
  skips: string[];
  busy: { value: boolean };
};

function setup(opts: { isBotBusy?: boolean } = {}): Harness {
  const bots = new BotRegistry();
  const bus = new EventBus();
  const store = new CronStore();
  const submitter = new FakeSubmitter();
  const service = new CronService({
    store,
    bus,
    bots,
    scheduler: submitter,
  });
  const busy = { value: opts.isBotBusy ?? false };
  const scheduler = new CronScheduler({
    service,
    store,
    lateThresholdMs: 90_000,
    isBotBusy: () => busy.value,
  });
  const skips: string[] = [];
  bus.subscribe({
    push: (event) => {
      if (event.topic === "cron.run.completed") {
        const run = (event.data as { run: { status: string; error?: string } }).run;
        if (run.status === "skipped") skips.push(run.error ?? "");
      }
    },
    replay: () => ({ events: [], gap: false }),
  });
  const botId = bots.create({ name: "测试 Bot", workspacePath: os.homedir() }).id;
  return { bots, bus, store, service, submitter, scheduler, botId, skips, busy };
}

test("到点但忙 → nextRunAt 改成 now+retryMs（不是明天），只记一条 skipped", async () => {
  await withTempHome(async () => {
    const h = setup({ isBotBusy: true });
    const task = h.service.create(h.botId, {
      name: "做梦",
      schedule: "daily 09:00",
      prompt: "整理今天的记录",
      busy: { mode: "defer", retryMs: 10 * 60_000, idleMs: 5 * 60_000 },
    });
    assert.deepEqual(task.busy, { mode: "defer", retryMs: 600_000, idleMs: 300_000 });

    // 固定一个基准时刻（本地时区 10:00）—— 否则测试跑在 08:50-09:00 之间时，
    // 下一次正式触发（今天 09:00）会落在 10 分钟重试窗口内，退避直接放弃（时间相关的假红）。
    const base = new Date(2026, 0, 1, 10, 0, 0, 0).getTime();
    const due = base - 1000;
    h.store.patch(h.botId, task.id, { nextRunAt: due });

    await h.scheduler.tick(due + 2000);
    assert.equal(h.submitter.calls.length, 0, "忙的时候不插队");
    assert.equal(h.skips.length, 1);
    assert.match(h.skips[0]!, /等空闲/);

    const after = h.service.get(h.botId, task.id)!;
    // 关键：只推 10 分钟，不是推到明天这个点（那会丢掉整天的执行）
    assert.ok(after.nextRunAt! >= due + 2000 + 10 * 60_000 - 5);
    assert.ok(after.nextRunAt! < due + 2000 + 11 * 60_000);

    // 下一次重试仍然忙 → 静默（不落盘、不发事件）
    await h.scheduler.tick(after.nextRunAt! + 100);
    assert.equal(h.skips.length, 1, "同一次退避只记一条");
    assert.equal(h.submitter.calls.length, 0);

    // 空闲后正常执行一次
    h.busy.value = false;
    const retryAt = h.service.get(h.botId, task.id)!.nextRunAt!;
    await h.scheduler.tick(retryAt + 100);
    assert.equal(h.submitter.calls.length, 1);
    // 执行完照常推进到明天下一个正式触发点
    assert.ok(h.service.get(h.botId, task.id)!.nextRunAt! > retryAt);
  });
});

test("退避跨过下一次触发点 → 记「未等到空闲」并归位，不重复执行", async () => {
  await withTempHome(async () => {
    const h = setup({ isBotBusy: true });
    const task = h.service.create(h.botId, {
      name: "每半小时",
      schedule: "*/30 * * * *",
      prompt: "跑一下",
      busy: { mode: "defer", retryMs: 45 * 60_000 },
    });

    // 固定一个整半点作为 due（本地时区），让推算确定
    const base = new Date(2026, 0, 1, 10, 0, 0, 0).getTime();
    h.store.patch(h.botId, task.id, { nextRunAt: base });

    await h.scheduler.tick(base + 2000);
    assert.equal(h.submitter.calls.length, 0);
    assert.equal(h.skips.length, 1);
    assert.match(h.skips[0]!, /未等到空闲/);

    const after = h.service.get(h.botId, task.id)!;
    // 归位到下一次正式触发（10:30），而不是 an arbitrary 10:47
    assert.equal(after.nextRunAt, base + 30 * 60_000);

    // 到点且空闲 → 跑一次；之前放弃的那次不再补跑
    h.busy.value = false;
    await h.scheduler.tick(base + 30 * 60_000 + 2000);
    assert.equal(h.submitter.calls.length, 1);
  });
});

test("一次性任务遇到忙 → 记「等空闲超时」并停用（没有下一次可以重试）", async () => {
  await withTempHome(async () => {
    const h = setup({ isBotBusy: true });
    const task = h.service.create(h.botId, {
      name: "一次性",
      schedule: `at ${new Date(Date.now() + 60_000).toISOString()}`,
      prompt: "提醒我",
      busy: { mode: "defer" },
    });
    h.store.patch(h.botId, task.id, { nextRunAt: Date.now() - 1000 });

    await h.scheduler.tick();
    const after = h.service.get(h.botId, task.id)!;
    assert.equal(after.enabled, false);
    assert.equal(after.nextRunAt, undefined);
    assert.equal(after.lastRun?.status, "skipped");
    assert.match(after.lastRun?.error ?? "", /等空闲/);
    assert.equal(h.submitter.calls.length, 0);
  });
});

test("未开退避：忙也照常跑，cron.json 里不出现 busy 字段（零迁移）", async () => {
  await withTempHome(async () => {
    const h = setup({ isBotBusy: true });
    const task = h.service.create(h.botId, {
      name: "巡检",
      schedule: "daily 09:00",
      prompt: "跑一下",
    });
    assert.equal(task.busy, undefined);
    h.store.patch(h.botId, task.id, { nextRunAt: Date.now() - 1000 });

    await h.scheduler.tick();
    assert.equal(h.submitter.calls.length, 1, "没开退避不该被拦");

    const raw = JSON.parse(fs.readFileSync(paths.cronConfigFile(h.botId), "utf8")) as {
      tasks: Record<string, unknown>[];
    };
    assert.equal("busy" in raw.tasks[0]!, false);
  });
});

test("开退避后再关掉 → 字段被摘掉（行为回到「到点直接跑」）", async () => {
  await withTempHome(async () => {
    const h = setup({ isBotBusy: true });
    const task = h.service.create(h.botId, {
      name: "巡检",
      schedule: "daily 09:00",
      prompt: "跑一下",
      busy: { mode: "defer", retryMs: 30 * 60_000 },
    });
    const off = h.service.update(h.botId, task.id, { busy: "run" });
    assert.equal(off.busy, undefined);

    const raw = JSON.parse(fs.readFileSync(paths.cronConfigFile(h.botId), "utf8")) as {
      tasks: Record<string, unknown>[];
    };
    assert.equal("busy" in raw.tasks[0]!, false);
  });
});

test("工具入口：busy=defer + 分钟旋钮 → 落成 ms；busy=run 清掉（主会话）", async () => {
  await withTempHome(async () => {
    const h = setup();
    const tool = createCronTool({
      service: h.service,
      botId: h.botId,
      getCurrentSource: () => undefined,
    });
    const exec = tool.execute as unknown as (
      id: string,
      params: unknown,
      s: undefined,
      u: undefined,
      c: unknown,
    ) => Promise<{ details?: unknown; isError?: boolean }>;

    await exec(
      "t1",
      {
        action: "create",
        name: "做梦",
        schedule: "daily 00:10",
        prompt: "整理记录",
        busy: "defer",
        busyIdleMinutes: 5,
        busyRetryMinutes: 15,
      },
      undefined,
      undefined,
      {},
    );
    const task = h.service.list(h.botId)[0]!;
    assert.deepEqual(task.busy, { mode: "defer", retryMs: 900_000, idleMs: 300_000 });

    await exec(
      "t2",
      { action: "update", taskId: task.id, busy: "run" },
      undefined,
      undefined,
      {},
    );
    assert.equal(h.service.get(h.botId, task.id)!.busy, undefined);
  });
});

test("忙时退避只对主会话生效：独立会话 create/update 都报错，老数据残留自动失效", async () => {
  await withTempHome(async () => {
    const h = setup({ isBotBusy: true });

    // create：独立会话 + defer → 报错（不静默丢弃，否则「以为开了退避」却到点硬插队）
    assert.throws(
      () =>
        h.service.create(h.botId, {
          name: "后台",
          schedule: "daily 09:00",
          prompt: "跑一下",
          target: "session",
          busy: { mode: "defer" },
        }),
      /忙时退避只对主会话生效/,
    );

    // update：主会话任务切到独立会话 + 显式 defer → 同样报错
    const main = h.service.create(h.botId, {
      name: "主会话",
      schedule: "daily 09:00",
      prompt: "跑一下",
      busy: { mode: "defer" },
    });
    assert.throws(
      () => h.service.update(h.botId, main.id, { target: "session", busy: "defer" }),
      /忙时退避只对主会话生效/,
    );

    // 切到独立会话（不带 busy）→ 退避被摘掉，不再落盘
    const switched = h.service.update(h.botId, main.id, { target: "session" });
    assert.equal(switched.busy, undefined);
    const raw = JSON.parse(fs.readFileSync(paths.cronConfigFile(h.botId), "utf8")) as {
      tasks: Record<string, unknown>[];
    };
    assert.equal("busy" in raw.tasks.find((t) => t["id"] === switched.id)!, false);

    // 老数据：cron.json 里独立会话带 busy → 读回来不认，到点也不退避
    raw.tasks.find((t) => t["id"] === switched.id)!["busy"] = { mode: "defer", retryMs: 600_000 };
    fs.writeFileSync(paths.cronConfigFile(h.botId), JSON.stringify(raw), "utf8");
    assert.equal(new CronStore().get(h.botId, switched.id)?.busy, undefined);

    h.store.patch(h.botId, switched.id, { nextRunAt: Date.now() - 1000 });
    await h.scheduler.tick();
    assert.equal(h.submitter.calls.length, 1, "独立会话不该被退避拦住");
  });
});
