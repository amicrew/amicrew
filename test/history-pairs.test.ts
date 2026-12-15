/**
 * 历史成对分页 —— `message.list` 的 pairs 模式。
 *
 * 背景：消息列表默认只加载最近 5 对「用户消息 + bot 的那一轮」，
 * 往上滚再加载更早的 5 对。分页单位必须是「对」——
 * 按条切会把一问一答劈成两半，看起来像丢了消息。
 *
 * 覆盖：
 *   - selectPairPage 的窗口计算（最近 N 对 / 往前翻页 / hasMore / 无配对退化）
 *   - message.list 走 pairs 模式时的真实行为（读会话文件 → 只返回最近 N 对）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { paths } from "../server/paths.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { SessionFile, type SessionEntry } from "../server/storage/sessionFile.ts";
import { selectPairPage } from "../server/storage/history.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import type { Message, Turn } from "../server/protocol/types.ts";

// ── 纯函数层 ────────────────────────────────────────────────────────────

function mkMessage(i: number, turnId?: string): Message {
  return {
    id: `msg_${i}`,
    botId: "leo",
    sessionId: "s1",
    role: "user",
    source: { kind: "user" } as Message["source"],
    text: `问 ${i}`,
    createdAt: 1000 + i * 10,
    ...(turnId ? { turnId } : {}),
  };
}

function mkTurn(i: number): Turn {
  return {
    id: `turn_${i}`,
    botId: "leo",
    sessionId: "s1",
    inputMessageId: `msg_${i}`,
    status: "completed",
    answer: `答 ${i}`,
    createdAt: 1001 + i * 10,
  };
}

test("selectPairPage：取最近 N 对，含过程（回合）", () => {
  const messages = [1, 2, 3, 4, 5, 6, 7].map((i) => mkMessage(i, `turn_${i}`));
  const turns = [1, 2, 3, 4, 5, 6, 7].map(mkTurn);

  const page = selectPairPage(messages, turns, { pairs: 3 });

  assert.deepEqual(
    page.messages.map((m) => m.id),
    ["msg_5", "msg_6", "msg_7"],
  );
  assert.deepEqual(
    page.turns.map((t) => t.id),
    ["turn_5", "turn_6", "turn_7"],
  );
  assert.equal(page.hasMore, true);
  assert.equal(page.before, messages[4]!.createdAt);
});

test("selectPairPage：往前翻页（before）拿到更早的 N 对", () => {
  const messages = [1, 2, 3, 4, 5, 6, 7].map((i) => mkMessage(i, `turn_${i}`));
  const turns = [1, 2, 3, 4, 5, 6, 7].map(mkTurn);

  const first = selectPairPage(messages, turns, { pairs: 3 });
  const second = selectPairPage(messages, turns, { pairs: 3, before: first.before! });

  assert.deepEqual(
    second.messages.map((m) => m.id),
    ["msg_2", "msg_3", "msg_4"],
  );
  assert.deepEqual(
    second.turns.map((t) => t.id),
    ["turn_2", "turn_3", "turn_4"],
  );
  assert.equal(second.hasMore, true);
});

test("selectPairPage：翻到头时 hasMore=false 且不再返回更早的东西", () => {
  const messages = [1, 2, 3].map((i) => mkMessage(i, `turn_${i}`));
  const turns = [1, 2, 3].map(mkTurn);

  const page = selectPairPage(messages, turns, { pairs: 5 });
  assert.equal(page.messages.length, 3);
  assert.equal(page.hasMore, false);

  const older = selectPairPage(messages, turns, { pairs: 5, before: page.before! });
  assert.deepEqual(older.messages, []);
  assert.equal(older.hasMore, false);
});

test("selectPairPage：没有配对的历史（只有消息）时退化成按消息取", () => {
  const messages = [1, 2, 3, 4].map((i) => mkMessage(i));
  const page = selectPairPage(messages, [], { pairs: 2 });
  assert.deepEqual(
    page.messages.map((m) => m.id),
    ["msg_3", "msg_4"],
  );
  assert.equal(page.hasMore, true);
});

test("selectPairPage：不带 turnId 的消息只要落在窗口里也一起返回", () => {
  const messages = [
    mkMessage(1, "turn_1"),
    { ...mkMessage(2), id: "msg_x", turnId: undefined },
    mkMessage(3, "turn_3"),
  ];
  const turns = [mkTurn(1), mkTurn(3)];
  // 只有 2 个配对锚点（msg_1 / msg_3）→ 取 2 对时窗口从 msg_1 开始，
  // 中间那条没有 turnId 的消息落在窗口里 → 一起返回。
  const page = selectPairPage(messages, turns, { pairs: 2 });
  assert.deepEqual(
    page.messages.map((m) => m.id),
    ["msg_1", "msg_x", "msg_3"],
  );
});

// ── RPC 层（真读会话文件）────────────────────────────────────────────────

function sessionFile(botId: string, sessionId: string): string {
  return path.join(paths.sessionsDir(botId), `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
}

/** 写一段会话：count 对「用户消息 + 回合」（回合带一段过程）。 */
function writeSession(botId: string, sessionId: string, count: number): void {
  const sf = new SessionFile(sessionFile(botId, sessionId));
  let leafId: string | undefined;
  let seq = 0;
  const append = (entry: Record<string, unknown>): void => {
    seq += 1;
    const id = `e${seq}`;
    sf.append({ ...entry, id, ...(leafId ? { parentId: leafId } : {}) } as SessionEntry);
    leafId = id;
  };

  for (let i = 1; i <= count; i += 1) {
    const turnId = `turn_${i}`;
    const msgId = `msg_${i}`;
    const createdAt = 1000 + i * 100;
    append({
      type: "custom_message",
      customType: "amicrew.message",
      timestamp: new Date(createdAt).toISOString(),
      content: `问 ${i}`,
      details: {
        botId,
        sessionId,
        messageId: msgId,
        turnId,
        createdAt,
        text: `问 ${i}`,
        source: { kind: "user" },
      },
    });
    append({
      type: "custom",
      customType: "amicrew.turn",
      timestamp: new Date(createdAt + 5).toISOString(),
      data: {
        id: turnId,
        botId,
        sessionId,
        inputMessageId: msgId,
        status: "running",
        createdAt: createdAt + 10,
      },
    });
    // 一条 assistant message（过程）→ 回合里能重建出过程块
    append({
      type: "message",
      timestamp: new Date(createdAt + 20).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text: `过程 ${i}` }],
        timestamp: createdAt + 20,
      },
    });
    // 终态壳（同名覆盖 running 壳）
    append({
      type: "custom",
      customType: "amicrew.turn",
      timestamp: new Date(createdAt + 30).toISOString(),
      data: {
        id: turnId,
        botId,
        sessionId,
        inputMessageId: msgId,
        status: "completed",
        answer: `答 ${i}`,
        createdAt: createdAt + 10,
      },
    });
  }
  sf.close();
}

test("message.list：pairs 模式只返回最近 N 对，且带上过程", async () => {
  await withTempHome(async () => {
    const botId = "leo";
    writeSession(botId, "s1", 12);

    const registry = createRegistry({
      bots: new BotRegistry(),
      bus: new EventBus(),
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
    });

    const res = (await registry.call(
      "message.list",
      { botId, pairs: 5 },
      { bus: new EventBus(), requestId: 1 },
    )) as { messages: Message[]; turns: Turn[]; hasMore: boolean; before: number | null };

    assert.equal(res.messages.length, 5, "只返回最近 5 条用户消息");
    assert.equal(res.turns.length, 5, "只返回最近 5 轮");
    assert.equal(res.messages[0]!.text, "问 8");
    assert.equal(res.messages[4]!.text, "问 12");
    assert.equal(res.hasMore, true);
    // 过程块跟着回合一起回来
    assert.ok(res.turns[4]!.process?.length, "回合带过程块");
  });
});

test("message.list：before 翻页拿到更早的对，且与首页不重不漏", async () => {
  await withTempHome(async () => {
    const botId = "leo";
    writeSession(botId, "s1", 12);

    const registry = createRegistry({
      bots: new BotRegistry(),
      bus: new EventBus(),
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
    });
    const bus = new EventBus();

    const first = (await registry.call(
      "message.list",
      { botId, pairs: 5 },
      { bus, requestId: 1 },
    )) as { messages: Message[]; before: number | null };

    const second = (await registry.call(
      "message.list",
      { botId, pairs: 5, before: first.before! },
      { bus, requestId: 2 },
    )) as { messages: Message[]; hasMore: boolean };

    assert.deepEqual(
      second.messages.map((m) => m.text),
      ["问 3", "问 4", "问 5", "问 6", "问 7"],
    );
    // 两页不重叠
    const overlap = second.messages.filter((m) => first.messages.some((x) => x.id === m.id));
    assert.equal(overlap.length, 0);
    assert.equal(second.hasMore, true);
  });
});

test("message.list：不带 pairs 时行为不变（返回全部）", async () => {
  await withTempHome(async () => {
    const botId = "leo";
    writeSession(botId, "s1", 4);

    const registry = createRegistry({
      bots: new BotRegistry(),
      bus: new EventBus(),
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
    });

    const res = (await registry.call(
      "message.list",
      { botId },
      { bus: new EventBus(), requestId: 1 },
    )) as { messages: Message[]; turns: Turn[] };

    assert.equal(res.messages.length, 4);
    assert.equal(res.turns.length, 4);
  });
});
