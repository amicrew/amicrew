/**
 * Bot 运行状态 —— 「回合进行中」必须是**持久化**真相。
 *
 * 背景（真实缺陷）：`bot.status` 只在回合**结束**时落盘，回合进行中磁盘上
 * 仍是上一轮的 completed。于是任何"重新读 bot"的路径都把正在干活的 bot
 * 报成「完成」：
 *   - `bot.list` / `state.snapshot`（页面刷新、新开标签页）
 *   - `bot.updated` 事件（改配置时带的是整份 bot）
 *   - `amicrew_bot` 工具的 status / list
 *   - 渠道状态变化事件带的是磁盘上的 bot.status
 *
 * 覆盖：
 *   - 回合开始 → 状态写成 running（且广播出去）
 *   - 回合结束 → 状态写成终态（completed / failed / idle）
 *   - 进程被杀留下的 running → 启动对账时复位为 idle
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { markBotFinished, markBotRunning } from "../server/runtime/botStatus.ts";

function setup() {
  const bots = new BotRegistry();
  const bus = new EventBus();
  const bot = bots.create({ name: "Tester", workspacePath: "/tmp/ws" });
  return { bots, bus, bot };
}

test("回合开始 → 状态落盘为 running（读得到，不只是广播）", () => {
  withTempHome(() => {
    const { bots, bus, bot } = setup();

    markBotRunning({
      bots,
      bus,
      botId: bot.id,
      sessionId: "s1",
      turnId: "t1",
      startedAt: 1000,
    });

    // 关键断言：重新读磁盘（= 新的 bot.list 会看到的值）必须是 running。
    assert.equal(bots.get(bot.id).status, "running");
    assert.equal(bots.list()[0]!.status, "running");
    assert.equal(bots.get(bot.id).lastInputAt, 1000);
  });
});

test("回合开始 → 广播 bot.status(running)，带回合起点", () => {
  withTempHome(() => {
    const { bots, bus, bot } = setup();
    const seen: { topic: string; data: Record<string, unknown> }[] = [];
    bus.subscribe({ push: (e) => seen.push(e as never), replay: () => ({ events: [], gap: false }) });

    markBotRunning({
      bots,
      bus,
      botId: bot.id,
      sessionId: "s1",
      turnId: "t1",
      startedAt: 1000,
    });

    const evt = seen.find((e) => e.topic === "bot.status");
    assert.ok(evt, "应广播 bot.status");
    assert.equal(evt!.data.status, "running");
    assert.equal(evt!.data.runningTurnId, "t1");
    assert.equal(evt!.data.lastInputAt, 1000);
  });
});

test("回合结束 → 状态写成终态 completed", () => {
  withTempHome(() => {
    const { bots, bus, bot } = setup();

    markBotRunning({
      bots, bus, botId: bot.id, sessionId: "s1", turnId: "t1", startedAt: 1000,
    });
    markBotFinished({
      bots, bus, botId: bot.id, turnId: "t1", turnStatus: "completed", createdAt: 1000, durationMs: 4200,
    });

    assert.equal(bots.get(bot.id).status, "completed");
    assert.equal(bots.get(bot.id).lastDurationMs, 4200);
  });
});

test("回合失败 → 状态写成 failed", () => {
  withTempHome(() => {
    const { bots, bus, bot } = setup();

    markBotFinished({
      bots, bus, botId: bot.id, turnId: "t1", turnStatus: "failed", createdAt: 1000,
    });

    assert.equal(bots.get(bot.id).status, "failed");
  });
});

test("回合被打断（aborted）→ 状态写成 idle（不算失败）", () => {
  withTempHome(() => {
    const { bots, bus, bot } = setup();

    markBotFinished({
      bots, bus, botId: bot.id, turnId: "t1", turnStatus: "aborted", createdAt: 1000,
    });

    assert.equal(bots.get(bot.id).status, "idle");
  });
});

test("启动对账：残留的 running 复位为 idle，其余不动", () => {
  withTempHome(() => {
    const { bots, bot } = setup();
    const other = bots.create({ name: "Other", workspacePath: "/tmp/ws2" });

    bots.update(bot.id, { status: "running" });
    bots.update(other.id, { status: "completed" });

    const reset = bots.resetStaleRunning();

    assert.deepEqual(reset, [bot.id]);
    assert.equal(bots.get(bot.id).status, "idle");
    assert.equal(bots.get(other.id).status, "completed");
    // 复位不应动别的字段
    assert.equal(bots.get(other.id).name, "Other");
  });
});

test("Bot 被删除后回写状态不抛错（只影响广播）", () => {
  withTempHome(() => {
    const { bots, bus, bot } = setup();
    bots.delete(bot.id);

    assert.doesNotThrow(() => {
      markBotRunning({
        bots, bus, botId: bot.id, sessionId: "s1", turnId: "t1", startedAt: 1000,
      });
    });
  });
});
