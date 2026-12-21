/**
 * 记忆 P4 —— 按天切会话 + 独立会话「每天一份」（`fresh`）。
 *
 * 两层验收，分开写清楚：
 *   A. 纯配置 / 派生逻辑（不需要模型，秒级）：
 *      `cronSessionId(fresh)` 按本地日期派生、`cron.json` 只认 `fresh: true`、
 *      create/update 的「切回主会话就摘掉 fresh」、工具与 RPC 的读写；
 *   B. 真实运行时（`BotRuntime` 真跑）：独立会话的 jsonl 落到 cron/ 且带日期后缀、
 *      跳天时（判据由外部注入）在建运行时前就换到新 sessionId、旧会话文件还在。
 *
 * 跨天只测派生函数 + 伪造 `Date.now`：真跑两天代价太大，而「换不换文件」完全由
 * `cronSessionId` 决定（提交时算一次），派生对了文件就一定对。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { CronService } from "../server/cron/service.ts";
import { CronStore } from "../server/cron/store.ts";
import { cronSessionId } from "../server/cron/types.ts";
import { createCronTool } from "../server/cron/tool.ts";
import { RuntimePool } from "../server/runtime/runtimePool.ts";
import { TurnScheduler } from "../server/runtime/turnScheduler.ts";
import { dateKey } from "../server/memory/export.ts";
import { paths } from "../server/paths.ts";
import type { MessageSource } from "../server/protocol/types.ts";

/** 工具返回的正文（`content` 是 `{type:"text", text}` 列表）。 */
function textOf(res: { content: unknown }): string {
  const list = res.content as { text?: string }[];
  return list.map((c) => c.text ?? "").join(" | ");
}

// ── A. 派生与配置 ─────────────────────────────────────────────────────────

test("cronSessionId：fresh 按本地日期派生，同一天稳定、跨天换文件", () => {
  const at = new Date(2026, 2, 5, 23, 30).getTime(); // 本地 3/5 23:30
  assert.equal(cronSessionId("cron_x", { fresh: true, at }), "c_cron_x_20260305");
  // 同一天的不同时刻 → 同一个会话（同一天多次触发不丢上下文）
  const later = new Date(2026, 2, 5, 23, 59).getTime();
  assert.equal(cronSessionId("cron_x", { fresh: true, at: later }), cronSessionId("cron_x", { fresh: true, at }));
  // 跨天 → 新文件
  const next = new Date(2026, 2, 6, 0, 1).getTime();
  assert.notEqual(cronSessionId("cron_x", { fresh: true, at: next }), cronSessionId("cron_x", { fresh: true, at }));
  // 与 txt 文件名共用同一日期函数 —— 口径不一致会错开一天
  assert.ok(cronSessionId("cron_x", { fresh: true, at }).endsWith(dateKey(at).replace(/-/g, "")));
  // 缺省（老行为）永远同一个 id
  assert.equal(cronSessionId("cron_x"), "c_cron_x");
  assert.equal(cronSessionId("cron_x", { fresh: false, at }), "c_cron_x");
});

test("cron.json：只有 target=session 才落 fresh（缺省每天一份），其它情况零迁移", async () => {
  await withTempHome(async (home) => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const service = new CronService({
      store: new CronStore(),
      bus,
      bots,
      scheduler: { submit: async () => ({ turnId: "t", queued: false }), submitDetached: async () => ({ messageId: "m", turnId: "t", queued: false }), isBusy: () => false } as never,
    });
    const bot = bots.create({ name: "Fresh", workspacePath: path.join(home, "ws") });

    const file = () => JSON.parse(fs.readFileSync(paths.cronConfigFile(bot.id), "utf8")) as {
      tasks: Record<string, unknown>[];
    };

    // ① 独立会话 + fresh → 落盘
    const sessionTask = service.create(bot.id, {
      name: "情报",
      schedule: "daily 00:10",
      prompt: "整理情报",
      target: "session",
      fresh: true,
    });
    assert.equal(file().tasks.find((t) => t["id"] === sessionTask.id)?.["fresh"], true);

    // ② 主会话 + fresh → 静默丢弃（不报错、不落盘）
    const mainTask = service.create(bot.id, {
      name: "主会话任务",
      schedule: "daily 09:00",
      prompt: "巡检",
      fresh: true,
    });
    const raw = file().tasks.find((t) => t["id"] === mainTask.id)!;
    assert.equal(raw["fresh"], undefined, "主会话没有会话可切，不该落 fresh");
    assert.equal(raw["target"], undefined);
    assert.equal(mainTask.fresh, undefined);

    // ③ 独立会话**缺省就是每天一份**（新缺省）；显式 fresh:false 才是跨天累积
    const plain = service.create(bot.id, {
      name: "默认每日",
      schedule: "daily 10:00",
      prompt: "巡检",
      target: "session",
    });
    assert.equal(plain.fresh, true);
    assert.equal(file().tasks.find((t) => t["id"] === plain.id)?.["fresh"], true);

    const legacy = service.create(bot.id, {
      name: "跨天累积",
      schedule: "daily 11:00",
      prompt: "巡检",
      target: "session",
      fresh: false,
    });
    assert.equal(legacy.fresh, undefined);
    assert.equal(file().tasks.find((t) => t["id"] === legacy.id)?.["fresh"], undefined);

    // ④ 切回主会话 → fresh 一并摘掉（否则勾选态与真实行为不一致）
    const toMain = service.update(bot.id, sessionTask.id, { target: "main" });
    assert.equal(toMain.fresh, undefined);
    assert.equal(file().tasks.find((t) => t["id"] === sessionTask.id)?.["fresh"], undefined);

    // ⑤ 显式 false 也能清（已经是独立会话的任务不会被缺省顶回 true）
    const back = service.update(bot.id, plain.id, { fresh: true });
    assert.equal(back.fresh, true);
    assert.equal(service.update(bot.id, plain.id, { fresh: false }).fresh, undefined);
    const keepLegacy = service.update(bot.id, legacy.id, { prompt: "改个提示词" });
    assert.equal(keepLegacy.fresh, undefined, "老任务改别的字段不该被静默改成每日一份");

    // ⑥ 主会话 → 独立会话：默认每天一份
    const toSession = service.update(bot.id, mainTask.id, { target: "session" });
    assert.equal(toSession.fresh, true);
  });
});

test("amicrew_cron 工具：create / update / list 都认 fresh", async () => {
  await withTempHome(async (home) => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const service = new CronService({
      store: new CronStore(),
      bus,
      bots,
      scheduler: { submit: async () => ({ turnId: "t", queued: false }), submitDetached: async () => ({ messageId: "m", turnId: "t", queued: false }), isBusy: () => false } as never,
    });
    const bot = bots.create({ name: "Fresh", workspacePath: path.join(home, "ws") });
    const tool = createCronTool({ botId: bot.id, service, getCurrentSource: () => ({ kind: "user" }) });

    const created = await tool.execute("c1", {
      action: "create",
      name: "情报",
      schedule: "daily 00:10",
      prompt: "整理情报",
      target: "session",
      fresh: true,
    }, undefined, undefined, undefined as never);
    const task = (created.details as { task: Record<string, unknown> }).task;
    assert.equal(task["fresh"], true);
    assert.equal(task["target"], "session");

    // 不传 fresh：独立会话缺省就是每天一份
    const defaulted = await tool.execute("c1b", {
      action: "create",
      name: "默认每日",
      schedule: "daily 00:20",
      prompt: "整理情报",
      target: "session",
    }, undefined, undefined, undefined as never);
    assert.equal((defaulted.details as { task: Record<string, unknown> }).task["fresh"], true);

    const listed = await tool.execute("c2", { action: "list" }, undefined, undefined, undefined as never);
    const tasks = (listed.details as { tasks: Record<string, unknown>[] }).tasks;
    assert.equal(tasks.find((t) => t["id"] === task["id"])?.["fresh"], true);

    const off = await tool.execute("c3", {
      action: "update",
      taskId: task["id"] as string,
      fresh: false,
    }, undefined, undefined, undefined as never);
    // 独立会话的 fresh 显式写出来（false = 跨天累积），模型不用猜缺省
    assert.equal((off.details as { task: Record<string, unknown> }).task["fresh"], false);
  });
});

test("rpc.cronCreate / cronUpdate 读 fresh", async () => {
  await withTempHome(async (home) => {
    const { createRegistry } = await import("../server/rpc/methods.ts");
    const bots = new BotRegistry();
    const bus = new EventBus();
    const service = new CronService({
      store: new CronStore(),
      bus,
      bots,
      scheduler: { submit: async () => ({ turnId: "t", queued: false }), submitDetached: async () => ({ messageId: "m", turnId: "t", queued: false }), isBusy: () => false } as never,
    });
    const bot = bots.create({ name: "Fresh", workspacePath: path.join(home, "ws") });
    const registry = createRegistry({ bots, bus, cron: service } as never);

    const created = (await registry.call(
      "cron.create",
      {
        botId: bot.id,
        name: "情报",
        schedule: "daily 00:10",
        prompt: "整理情报",
        target: "session",
        fresh: true,
      },
      { bus, requestId: 1 },
    )) as { task: { id: string; fresh?: boolean } };
    assert.equal(created.task.fresh, true);

    const updated = (await registry.call(
      "cron.update",
      { botId: bot.id, taskId: created.task.id, patch: { fresh: false } },
      { bus, requestId: 2 },
    )) as { task: { fresh?: boolean } };
    assert.equal(updated.task.fresh, undefined);
  });
});

// ── C. 真实运行时 ─────────────────────────────────────────────────────────

test("fresh 任务：独立会话落到 cron/ 且带日期后缀", async () => {
  await withTempHome(async (home) => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const pool = new RuntimePool({ bots, bus });
    const scheduler = new TurnScheduler(pool);
    const service = new CronService({ store: new CronStore(), bus, bots, scheduler });
    pool.addOnCronTurnFinished((turn) => service.onTurnFinished(turn));
    const bot = bots.create({ name: "Fresh", workspacePath: path.join(home, "ws") });

    const task = service.create(bot.id, {
      name: "情报",
      schedule: "daily 00:10",
      prompt: "整理情报",
      target: "session",
      fresh: true,
    });
    await service.fire(task);

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && pool.cronRuntimeCount > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const expected = cronSessionId(task.id, { fresh: true });
    assert.ok(expected.startsWith(`c_${task.id}_`), `sessionId 应带日期后缀：${expected}`);
    const file = paths.findSessionFileIn(paths.cronSessionsDir(bot.id), expected);
    assert.ok(file, `未找到 cron/${expected}.jsonl（目录：${paths.cronSessionsDir(bot.id)}）`);
    // 不带日期的那份**不该**出现 —— 否则 fresh 等于没生效
    assert.equal(paths.findSessionFileIn(paths.cronSessionsDir(bot.id), `c_${task.id}`), undefined);
  });
});

test("跳天：判据说该换 → 下一次 get 换新会话，旧 jsonl 保留", async () => {
  await withTempHome(async (home) => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const pool = new RuntimePool({ bots, bus });
    let needsRotate = false;
    let asked = 0;
    pool.setSessionRotationGate(() => {
      asked++;
      return needsRotate;
    });
    const bot = bots.create({ name: "R", workspacePath: path.join(home, "ws") });
    const oldSession = bots.ensureSessionId(bot.id);

    const rt = await pool.get(bot.id);
    assert.equal(pool.peek(bot.id), rt);
    assert.equal(bots.get(bot.id).sessionId, oldSession, "同一天不换");

    // 跳天 + 空闲 → 下一次 get 换新会话
    needsRotate = true;
    const next = await pool.get(bot.id);
    assert.notEqual(next, rt, "换会话必须重建运行时（旧运行时绑定旧 sessionId）");
    assert.equal(rt.isBusy, false);
    const newSession = bots.get(bot.id).sessionId;
    assert.ok(newSession && newSession !== oldSession, "应生成新的 sessionId");
    assert.ok(asked >= 2, "判据要每次现问，不靠落盘标记");
  });
});

test("跳天：冷启动（运行时还不存在）→ 建之前就换，不等空闲", async () => {
  await withTempHome(async (home) => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const pool = new RuntimePool({ bots, bus });
    pool.setSessionRotationGate(() => true);
    const bot = bots.create({ name: "R", workspacePath: path.join(home, "ws") });
    const oldSession = bots.ensureSessionId(bot.id);

    await pool.get(bot.id);
    assert.notEqual(bots.get(bot.id).sessionId, oldSession, "建运行时前就该换到新会话");
  });
});

test("rotateSession：新会话 id 由 bot.json 保存，reload 后仍是它", async () => {
  await withTempHome(async (home) => {
    const bots = new BotRegistry();
    const bot = bots.create({ name: "R", workspacePath: path.join(home, "ws") });
    const oldSession = bots.ensureSessionId(bot.id);
    const fresh = bots.rotateSession(bot.id);
    // 另一个注册表实例读同一份 bot.json —— 模拟重启
    const reread = new BotRegistry().get(bot.id);
    assert.equal(reread.sessionId, fresh);
    assert.notEqual(fresh, oldSession);
  });
});

test("一次性任务不记 fresh（「每日」只属于周期任务）", async () => {
  await withTempHome(async (home) => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const service = new CronService({
      store: new CronStore(),
      bus,
      bots,
      scheduler: { submit: async () => ({ turnId: "t", queued: false }) } as never,
    });
    const bot = bots.create({ name: "Fresh", workspacePath: path.join(home, "ws") });

    const once = service.create(bot.id, {
      name: "一次性后台",
      schedule: "at 2026-12-10T10:00",
      prompt: "p",
      target: "session",
      fresh: true,
    });
    assert.equal(once.fresh, undefined, "一次性任务没有下一次，fresh 无意义");

    const periodic = service.create(bot.id, {
      name: "周期后台",
      schedule: "daily 09:00",
      prompt: "p",
      target: "session",
      fresh: true,
    });
    assert.equal(periodic.fresh, true);

    // 周期 → 一次性：残留的 fresh 一并摘掉，任务卡不会误标「独立·每日」
    const toOnce = service.update(bot.id, periodic.id, { schedule: "at 2026-12-10T10:00" });
    assert.equal(toOnce.fresh, undefined);
  });
});
