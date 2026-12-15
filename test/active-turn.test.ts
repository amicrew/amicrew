/**
 * 运行中的回合（**未落盘**）—— 停止按钮与页面刷新都要靠它。
 *
 * 背景：Turn 快照只在回合结束时写进 session 文件，
 * 所以 `turn.abort` 若只扫落盘索引，对正在跑的回合必然 NOT_FOUND
 * （历史上真实出现过的缺陷）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import type { Turn } from "../server/protocol/types.ts";

/** 假的运行时池：只有一个 "活跃回合"，不落盘。 */
function fakePool(activeTurn: Turn) {
  let aborted = 0;
  const runtime = {
    isBusy: true,
    activeTurnId: activeTurn.id,
    activeTurn: () => activeTurn,
    abort: async () => {
      aborted += 1;
      return true;
    },
    steer: async () => true,
    waitIdle: async () => {},
  };
  return {
    pool: {
      findTurnBotId: (turnId: string) =>
        turnId === activeTurn.id ? activeTurn.botId : undefined,
      findRuntime: (turnId: string) => (turnId === activeTurn.id ? runtime : undefined),
      activeTurn: (botId: string) => (botId === activeTurn.botId ? activeTurn : undefined),
      activeTurnById: (turnId: string) =>
        turnId === activeTurn.id ? activeTurn : undefined,
      peek: (botId: string) => (botId === activeTurn.botId ? runtime : undefined),
      isBusy: () => true,
      get: async () => runtime,
    } as never,
    abortCount: () => aborted,
  };
}

function activeTurnFixture(botId: string): Turn {
  return {
    id: "turn_live",
    botId,
    sessionId: "s1",
    inputMessageId: "msg_live",
    status: "running",
    answer: "半截答复",
    process: [
      { kind: "thinking", seq: 1, text: "想一想" },
      { kind: "text", seq: 2, text: "半截答复" },
    ],
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, contextPercent: 3 },
    requests: 1,
    createdAt: 1000,
  };
}

test("turn.abort 能中止未落盘的运行中回合", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.ensurePrimary("/tmp/ws");
    const fixture = activeTurnFixture(bot.id);
    const { pool, abortCount } = fakePool(fixture);

    const registry = createRegistry({
      bots,
      bus: new EventBus(),
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
      runtimePool: pool,
    });

    const res = (await registry.call("turn.abort", { turnId: fixture.id }, {
      botId: bot.id,
    } as never)) as { aborted: boolean };
    assert.equal(res.aborted, true);
    assert.equal(abortCount(), 1);
  });
});

test("turn.get 能取到未落盘回合的实时快照", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.ensurePrimary("/tmp/ws");
    const fixture = activeTurnFixture(bot.id);
    const { pool } = fakePool(fixture);

    const registry = createRegistry({
      bots,
      bus: new EventBus(),
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
      runtimePool: pool,
    });

    const res = (await registry.call("turn.get", { turnId: fixture.id }, {
      botId: bot.id,
    } as never)) as { turn: Turn };
    assert.equal(res.turn.id, fixture.id);
    assert.equal(res.turn.status, "running");
    assert.deepEqual(
      res.turn.process?.map((b) => b.kind),
      ["thinking", "text"],
    );
  });
});

test("message.list 把运行中回合并进 turns（刷新后能恢复）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.ensurePrimary("/tmp/ws");
    const fixture = activeTurnFixture(bot.id);
    const { pool } = fakePool(fixture);

    const registry = createRegistry({
      bots,
      bus: new EventBus(),
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
      runtimePool: pool,
    });

    const res = (await registry.call("message.list", { botId: bot.id }, {
      botId: bot.id,
    } as never)) as { turns: Turn[] };
    assert.equal(res.turns.length, 1);
    assert.equal(res.turns[0]!.id, fixture.id);
    assert.equal(res.turns[0]!.status, "running");
  });
});

test("不存在的回合仍然报 NOT_FOUND", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.ensurePrimary("/tmp/ws");
    const { pool } = fakePool(activeTurnFixture(bot.id));

    const registry = createRegistry({
      bots,
      bus: new EventBus(),
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
      runtimePool: pool,
    });

    await assert.rejects(
      () => registry.call("turn.abort", { turnId: "turn_nope" }, { botId: bot.id } as never),
      (err: { code?: string }) => err.code === "NOT_FOUND",
    );
  });
});

test("turn.abort 按 turnId 定位运行时 —— 独立会话在跑时不会误停主会话", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.ensurePrimary("/tmp/ws");
    const fixture = activeTurnFixture(bot.id);
    const cronTurnId = "turn_cron1";

    let mainAborts = 0;
    let cronAborts = 0;
    const mainRuntime = { abort: async () => ((mainAborts += 1), true) };
    const cronRuntime = {
      isBusy: true,
      activeTurnId: cronTurnId,
      activeTurn: () => ({ ...fixture, id: cronTurnId }),
      abort: async () => ((cronAborts += 1), true),
    };

    // 主会话也在跑（peek(botId) 只会拿到它）—— 按 turnId 找才不会停错
    const pool = {
      findRuntime: (turnId: string) => (turnId === cronTurnId ? cronRuntime : undefined),
      findTurnBotId: (turnId: string) => (turnId === cronTurnId ? bot.id : undefined),
      activeTurnById: (turnId: string) =>
        turnId === cronTurnId ? { ...fixture, id: cronTurnId } : undefined,
      peek: () => mainRuntime,
      get: async () => mainRuntime,
      isBusy: () => true,
      activeTurn: () => fixture,
    } as never;

    const registry = createRegistry({
      bots,
      bus: new EventBus(),
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
      runtimePool: pool,
    });

    const res = (await registry.call("turn.abort", { turnId: cronTurnId }, {
      botId: bot.id,
    } as never)) as { aborted: boolean };
    assert.equal(res.aborted, true);
    assert.equal(cronAborts, 1);
    assert.equal(mainAborts, 0, "不该把主会话的回合一起停掉");
  });
});
