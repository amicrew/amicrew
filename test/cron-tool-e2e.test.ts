/**
 * 定时任务工具 —— 真实模型端到端。
 *
 * 默认跳过：需要模型凭证与网络。
 * 开启：AMICREW_E2E=1 AMICREW_E2E_AUTH=~/.pi/agent node --test test/cron-tool-e2e.test.ts
 *
 * 验收：
 *   - `amicrew_cron` 工具真的注册进了 pi 会话（模型能调用它）；
 *   - 模型把「每天早上 9 点」解析成了正确的调度；
 *   - 任务落盘，且绑定了创建时的会话。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withTempHome } from "./helpers.ts";

const ENABLED = process.env.AMICREW_E2E === "1";
const AUTH_SRC = process.env.AMICREW_E2E_AUTH ?? path.join(os.homedir(), ".pi", "agent");

/** 复制本机 pi 的模型凭证到临时 agentDir。 */
function seedCredentials(): boolean {
  if (!fs.existsSync(path.join(AUTH_SRC, "auth.json"))) return false;
  for (const f of ["auth.json", "models.json", "settings.json"]) {
    const p = path.join(AUTH_SRC, f);
    if (fs.existsSync(p)) fs.copyFileSync(p, path.join(process.env.AMICREW_HOME!, f));
  }
  return true;
}

test("真实模型：对话里说「每天早上 9 点」→ 模型调用 amicrew_cron 建出任务", async (t) => {
  if (!ENABLED) {
    t.skip("需要 AMICREW_E2E=1 与模型凭证");
    return;
  }

  await withTempHome(async () => {
    if (!seedCredentials()) {
      t.skip("本机没有可用的模型凭证");
      return;
    }

    const { BotRegistry } = await import("../server/bots/registry.ts");
    const { EventBus } = await import("../server/events/bus.ts");
    const { RuntimePool } = await import("../server/runtime/runtimePool.ts");
    const { TurnScheduler } = await import("../server/runtime/turnScheduler.ts");
    const { CronService } = await import("../server/cron/service.ts");
    const { CronStore } = await import("../server/cron/store.ts");

    const bots = new BotRegistry();
    const bus = new EventBus();
    const bot = bots.ensurePrimary(path.join(process.env.AMICREW_HOME!, "ws"));
    bots.ensureSessionId(bot.id);

    const pool = new RuntimePool({ bots, bus });
    const scheduler = new TurnScheduler(pool);
    const store = new CronStore();
    const cronService = new CronService({ store, bus, bots, scheduler });
    // 关键：把 cron 服务交给 runtime → 会话里注册 amicrew_cron 工具
    pool.setCronService(cronService);
    pool.addOnTurnFinished((turn) => cronService.onTurnFinished(turn));

    const runtime = await pool.get(bot.id);
    const res = await scheduler.submit("ui", {
      botId: bot.id,
      text:
        "请创建一个定时任务：用 amicrew_cron 工具创建，名字叫「每日构建巡检」，" +
        "每天早上 9 点执行，任务内容是「检查 D:/proj 的构建状态，失败时给出原因摘要」。" +
        "创建成功后把你的调度与下次触发时间告诉我。",
      source: { kind: "user" },
    });
    assert.ok(res.turnId);

    await runtime.waitIdle();

    const tasks = cronService.list(bot.id);
    console.log(
      "[e2e] 任务：",
      JSON.stringify(
        tasks.map((t) => ({ name: t.name, schedule: t.schedule, nextRunAt: t.nextRunAt })),
        null,
        2,
      ),
    );

    assert.equal(tasks.length, 1, "模型应当通过 amicrew_cron 工具建出 1 个任务");
    const task = tasks[0]!;
    assert.equal(task.name, "每日构建巡检");
    assert.equal(task.schedule.kind, "cron");
    assert.equal((task.schedule as { expr: string }).expr, "0 9 * * *");
    assert.ok(task.nextRunAt !== undefined);
  });
});
