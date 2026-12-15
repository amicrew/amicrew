/**
 * 前端 Bot 列表合并 —— 快照不能把「运行中」打回「完成」。
 *
 * 背景（真实缺陷的第二条路径）：`bot.list` / `bot.updated` 带回的是
 * **读盘那一刻**的快照，`bot.status` 事件是实时的。两者交叉时若直接用
 * 快照覆盖，会把 SSE 刚推来的「运行中」打回快照里的「完成」——
 * bot 明明在调用工具，左栏却显示「完成」。
 *
 * 判据用协议已有的 `lastInputAt`（回合起点）：它标识「这份状态属于哪一轮」。
 *
 * 注：reducer 只用 `import type` 引 rpc.ts，无运行时依赖 → 可以在 Node 里直接测。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { reducer, initialState, type AppState } from "../web/src/state/reducer.ts";
import type { Bot } from "../web/src/lib/rpc.ts";

function bot(over: Partial<Bot> = {}): Bot {
  return {
    id: "amy",
    name: "Amy",
    isPrimary: true,
    workspacePath: "/tmp/ws",
    skillIds: [],
    mcpIds: [],
    cronTaskIds: [],
    status: "idle",
    ...over,
  };
}

function stateWith(bots: Bot[]): AppState {
  return { ...initialState, bots, currentBotId: bots[0]?.id ?? null };
}

test("bots/loaded：快照更旧时保留已知的 running（不回退成 completed）", () => {
  // 已收到 SSE 的 running 事件（回合起点 2000）
  const known = bot({ status: "running", lastInputAt: 2000 });
  // 随后到达的快照是**更早**读到的（回合起点 1000，状态 completed）
  const snapshot = bot({ status: "completed", lastInputAt: 1000 });

  const next = reducer(stateWith([known]), { type: "bots/loaded", bots: [snapshot] });

  assert.equal(next.bots[0]!.status, "running", "快照更旧 → 保留 running");
  assert.equal(next.bots[0]!.lastInputAt, 2000);
});

test("bots/loaded：快照更新时采用快照（不顽固保留旧状态）", () => {
  const known = bot({ status: "running", lastInputAt: 1000 });
  const snapshot = bot({ status: "completed", lastInputAt: 2000 });

  const next = reducer(stateWith([known]), { type: "bots/loaded", bots: [snapshot] });

  assert.equal(next.bots[0]!.status, "completed", "快照更新 → 用快照");
  assert.equal(next.bots[0]!.lastInputAt, 2000);
});

test("bots/loaded：快照更旧时，其余字段仍取快照的（只保留运行状态）", () => {
  const known = bot({ status: "running", lastInputAt: 2000, name: "Amy" });
  const snapshot = bot({ status: "completed", lastInputAt: 1000, name: "Amy改名了" });

  const next = reducer(stateWith([known]), { type: "bots/loaded", bots: [snapshot] });

  assert.equal(next.bots[0]!.status, "running");
  assert.equal(next.bots[0]!.name, "Amy改名了", "非状态字段应取快照");
});

test("bots/loaded：没有已知记录时直接用快照", () => {
  const snapshot = bot({ status: "completed", lastInputAt: 1000 });

  const next = reducer(initialState, { type: "bots/loaded", bots: [snapshot] });

  assert.equal(next.bots[0]!.status, "completed");
  assert.equal(next.currentBotId, "amy");
});

test("bots/updated：更旧的整份 bot 同样不能打回 running", () => {
  const known = bot({ status: "running", lastInputAt: 2000 });
  const stale = bot({ status: "completed", lastInputAt: 1000 });

  const next = reducer(stateWith([known]), { type: "bots/updated", bot: stale });

  assert.equal(next.bots[0]!.status, "running");
});

test("bots/patched：SSE 的 running 事件正常生效", () => {
  const known = bot({ status: "completed", lastInputAt: 1000 });

  const next = reducer(stateWith([known]), {
    type: "bots/patched",
    botId: "amy",
    patch: { status: "running", lastInputAt: 2000 },
  });

  assert.equal(next.bots[0]!.status, "running");
  assert.equal(next.bots[0]!.lastInputAt, 2000);
});

test("bots/loaded：缺失 lastInputAt 时按「无信息」处理，采用快照", () => {
  const known = bot({ status: "running", lastInputAt: 2000 });
  const snapshot = bot({ status: "completed" }); // 没有 lastInputAt

  const next = reducer(stateWith([known]), { type: "bots/loaded", bots: [snapshot] });

  assert.equal(next.bots[0]!.status, "completed");
});
