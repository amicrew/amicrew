/**
 * 定时任务独立会话 —— 执行线（P2）。
 *
 * 用真实的 `RuntimePool` + `BotRuntime` 跑，但不需要模型凭证：
 * 没有可用模型时回合必然失败，而这里关心的全是**与模型无关**的事实 ——
 *
 *   1. 会话文件落在 `bots/<botId>/cron/`（不在 `sessions/`，所以不进索引）；
 *   2. 第二次触发复用同一个 jsonl（上下文累积）；
 *   3. 回合结束后临时 runtime 被 dispose（用完即弃）；
 *   4. 主会话的 `bot.status` 一点没动；
 *   5. 总线上一丁点该会话的事件都没有（`ephemeral`）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import type { EventEnvelope } from "../server/protocol/types.ts";
import { CronService } from "../server/cron/service.ts";
import { CronStore } from "../server/cron/store.ts";
import { RuntimePool } from "../server/runtime/runtimePool.ts";
import { TurnScheduler } from "../server/runtime/turnScheduler.ts";
import { cronSessionId } from "../server/cron/types.ts";
import { paths } from "../server/paths.ts";

type Harness = {
  bots: BotRegistry;
  bus: EventBus;
  events: EventEnvelope[];
  pool: RuntimePool;
  scheduler: TurnScheduler;
  service: CronService;
  botId: string;
  home: string;
};

function setup(home: string): Harness {
  const bots = new BotRegistry();
  const bus = new EventBus();
  const events: EventEnvelope[] = [];
  bus.subscribe({
    push: (envelope) => events.push(envelope),
    replay: () => ({ events: [], gap: false }),
  });
  const pool = new RuntimePool({ bots, bus });
  const scheduler = new TurnScheduler(pool);
  const service = new CronService({
    store: new CronStore(),
    bus,
    bots,
    scheduler,
  });
  // 与 `server/index.ts` 的装配一致：记账要注册在**两个**清单上 ——
  // 一条任务跑在主会话归主清单，跑在独立会话归 cron 清单（同一个回合只走其中一条）。
  pool.addOnTurnFinished((turn) => service.onTurnFinished(turn));
  pool.addOnCronTurnFinished((turn) => service.onTurnFinished(turn));
  const bot = bots.create({ name: "Cron Tester", workspacePath: path.join(home, "ws") });
  return { bots, bus, events, pool, scheduler, service, botId: bot.id, home };
}

/** 等某个回合彻底结束（含其副作用：记账 + dispose 定时器）。 */
async function waitIdle(h: Harness, taskId: string): Promise<void> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (!h.service.isInflight(taskId) && h.pool.cronRuntimeCount === 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`等待回合结束超时（inflight=${h.service.isInflight(taskId)}）`);
}

/** 独立会话文件（不存在返回 undefined）。 */
function sessionFile(h: Harness, taskId: string): string | undefined {
  return paths.findSessionFileIn(paths.cronSessionsDir(h.botId), cronSessionId(taskId));
}

/** 数会话文件里的用户消息条数（累积的证据）。 */
function countUserMessages(file: string): number {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.includes("amicrew.message"))
    .length;
}

test("target=session：会话文件落在 cron/ 目录，主会话状态与事件都不受影响", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const statusBefore = h.bots.get(h.botId).status;

    const task = h.service.create(h.botId, {
      name: "巡检",
      schedule: "daily 09:00",
      prompt: "检查构建",
      target: "session",
      fresh: false,
    });
    await h.service.fire(task);
    await waitIdle(h, task.id);

    // ① 会话文件在 cron/ 下，且 sessionId 由任务 id 派生
    const file = sessionFile(h, task.id);
    assert.ok(file, "独立会话的 jsonl 应出现在 bots/<id>/cron/");
    assert.ok(file!.endsWith(`_${cronSessionId(task.id)}.jsonl`));
    // ② 不在 sessions/ —— 这就是「不进索引 / 不进主对话视图」的落地方式
    assert.equal(paths.findSessionFile(h.botId, cronSessionId(task.id)), undefined);

    // ③ 主会话状态没被动过
    assert.equal(h.bots.get(h.botId).status, statusBefore);

    // ④ 总线上没有任何该会话的回合 / 消息 / 状态事件
    const leaked = h.events
      .map((e) => e.topic)
      .filter((t) => t.startsWith("turn.") || t === "message.created" || t === "bot.status");
    assert.deepEqual(leaked, [], `独立会话不该往总线推事件，实际推了：${leaked.join(", ")}`);

    // ⑤ 记账仍然发生（failed 是因为本机没有模型凭证，与隔离无关）
    const runs = h.service.listRuns(h.botId, task.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.target, "session");
  });
});

test("第二次触发复用同一个会话文件（上下文累积）", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const task = h.service.create(h.botId, {
      name: "巡检",
      schedule: "daily 09:00",
      prompt: "检查构建",
      target: "session",
      fresh: false,
    });

    await h.service.fire(task);
    await waitIdle(h, task.id);
    const file = sessionFile(h, task.id);
    assert.ok(file);
    const first = countUserMessages(file!);
    assert.equal(first, 1);

    await h.service.fire(task);
    await waitIdle(h, task.id);

    // 还是同一个文件（不是新会话），且第二轮看得到第一轮
    assert.equal(sessionFile(h, task.id), file);
    assert.equal(countUserMessages(file!), 2);

    // 两轮都在同一个文件里 → 第二次触发时模型能看到上一次的内容
    const runs = h.service.listRuns(h.botId, task.id);
    assert.equal(runs.length, 2);
  });
});

test("独立会话回合结束后临时 runtime 被丢弃（用完即弃）", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const task = h.service.create(h.botId, {
      name: "巡检",
      schedule: "daily 09:00",
      prompt: "检查构建",
      target: "session",
    });

    await h.service.fire(task);
    // 回合进行中它必须在（第二轮才能拿到同一条会话）；
    // 回合若结束得极快，这里可能已经是 0 —— 不当作失败（真正要断言的是收尾后的 0）。
    assert.ok(h.pool.cronRuntimeCount <= 1);
    await waitIdle(h, task.id);
    assert.equal(h.pool.cronRuntimeCount, 0, "回合结束后应 dispose 并摘掉");
    // 主会话池永远不放它
    assert.equal(h.pool.size, 0);
  });
});

test("target=main 仍然走主会话（不进 cron/ 目录）", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const task = h.service.create(h.botId, {
      name: "巡检",
      schedule: "daily 09:00",
      prompt: "检查构建",
    });
    await h.service.fire(task);
    await waitIdle(h, task.id);
    assert.equal(sessionFile(h, task.id), undefined);
    assert.equal(h.pool.size, 1, "主会话 runtime 应常驻池中");
    // 主会话的回合事件照常推（这是与独立会话的关键区别）
    assert.ok(h.events.some((e) => e.topic.startsWith("turn.")));
  });
});
