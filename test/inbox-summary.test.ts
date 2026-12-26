/**
 * inbox.summary —— 侧栏聚合（排序时间 / 未读时间线 / 任务角标）。
 *
 * 关注的不是「消息原文」，而是三件侧栏要数的事：
 *   1. lastMessageAt = 最后一条**对外可见的答复**时间（终答复 endedAt / 结果类留言）——
 *      回合进行中的中间产物（正在流式写盘的 message entry）**不**抬高排序
 *   2. replyAts = 每轮**终答复**的时间（running 壳与空答复都不算）
 *   3. tasks / proposals 计数口径（approved+running / proposed）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { SessionFile } from "../server/storage/sessionFile.ts";
import { paths } from "../server/paths.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import { TaskService } from "../server/tasks/service.ts";
import { TaskStore } from "../server/tasks/store.ts";

function sessionPath(botId: string, sessionId: string): string {
  return path.join(paths.sessionsDir(botId), `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
}

/** 一条回合壳（`running` 或终态）。 */
function turnEntry(args: {
  id: string;
  status: string;
  timestamp: number;
  answer?: string;
  endedAt?: number;
  inputMessageId?: string;
}) {
  return {
    id: `e_${args.id}_${args.status}`,
    type: "custom",
    customType: "amicrew.turn",
    timestamp: args.timestamp,
    data: {
      id: args.id,
      status: args.status,
      ...(args.inputMessageId !== undefined ? { inputMessageId: args.inputMessageId } : {}),
      ...(args.answer !== undefined ? { answer: args.answer } : {}),
      ...(args.endedAt !== undefined ? { endedAt: args.endedAt } : {}),
    },
  };
}

/** 一条用户消息（custom_message + details.source）。 */
function userEntry(id: string, timestamp: number) {
  return {
    id,
    type: "custom_message",
    timestamp,
    content: "你好",
    details: {
      messageId: id,
      source: { kind: "user" },
      text: "你好",
      createdAt: timestamp,
    },
  };
}

test("inbox.summary：最后消息时间 / 终答复时间线 / 任务角标", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const index = new SessionIndex();
    const primary = bots.ensurePrimary(path.join(process.cwd(), "ws"));
    const sessionId = bots.ensureSessionId(primary.id);

    const store = new TaskStore();
    const tasks = new TaskService({ store, bus });
    const ctx = { bus, requestId: null };

    // 一待批（proposed）+ 两已批（一个 running）
    tasks.propose(primary.id, { description: "待批的活" });
    const a = tasks.create(primary.id, { description: "要干的活 A" });
    tasks.create(primary.id, { description: "要干的活 B" });
    store.patch(primary.id, a.id, { status: "running" });

    const sf = new SessionFile(sessionPath(primary.id, sessionId));
    sf.append(userEntry("m1", 1_700_000_001_000));
    sf.append(turnEntry({ id: "t1", status: "running", timestamp: 1_700_000_002_000 }));
    sf.append(
      turnEntry({
        id: "t1",
        status: "completed",
        timestamp: 1_700_000_003_000,
        answer: "第一轮答复",
        endedAt: 1_700_000_003_500,
      }),
    );
    // 空答复（纯工具轮）不进未读
    sf.append(
      turnEntry({
        id: "t2",
        status: "completed",
        timestamp: 1_700_000_004_000,
        answer: "   ",
        endedAt: 1_700_000_004_500,
      }),
    );
    sf.append(
      turnEntry({
        id: "t3",
        status: "completed",
        timestamp: 1_700_000_005_000,
        answer: "第二轮答复",
        endedAt: 1_700_000_005_500,
      }),
    );
    sf.close();

    index.rebuild();

    const registry = createRegistry({
      bots,
      bus,
      index,
      startedAt: Date.now(),
      version: "test",
      tasks,
    });

    const res = (await registry.call("inbox.summary", {}, ctx)) as {
      bots: {
        botId: string;
        lastMessageAt?: number;
        replyAts: number[];
        tasks: number;
        proposals: number;
      }[];
      now: number;
    };

    const entry = res.bots.find((b) => b.botId === primary.id);
    assert.ok(entry, "主 Bot 必须有聚合项");
    // 排序时间取「最后一条对外可见的答复」（终答复 endedAt），不是落盘的原始 entry
    assert.equal(entry.lastMessageAt, 1_700_000_005_500);
    assert.deepEqual(entry.replyAts, [1_700_000_003_500, 1_700_000_005_500]);
    assert.equal(entry.tasks, 2, "approved + running 各算一个");
    assert.equal(entry.proposals, 1);
    assert.equal(typeof res.now, "number");
  });
});

/** 一条分身结果留言（custom_message + details.source.kind=avatar）。 */
function avatarResultEntry(id: string, timestamp: number) {
  return {
    id,
    type: "custom_message",
    customType: "amicrew.message",
    timestamp,
    content: "[分身结果 · 调研] 结论",
    details: {
      messageId: id,
      source: { kind: "avatar", role: "result", avatarId: "av_1", title: "调研" },
      text: "结论",
      createdAt: timestamp,
      note: true,
    },
  };
}

test("inbox.summary：分身结果留言算未读（以 Bot 名义发出）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const index = new SessionIndex();
    const primary = bots.ensurePrimary(path.join(process.cwd(), "ws"));
    const sessionId = bots.ensureSessionId(primary.id);

    const sf = new SessionFile(sessionPath(primary.id, sessionId));
    sf.append(
      turnEntry({
        id: "t1",
        status: "completed",
        timestamp: 1_700_000_001_000,
        answer: "答复",
        endedAt: 1_700_000_001_500,
      }),
    );
    sf.append(avatarResultEntry("m_av", 1_700_000_002_000));
    sf.close();
    index.rebuild();

    const registry = createRegistry({
      bots,
      bus,
      index,
      startedAt: Date.now(),
      version: "test",
    });
    const res = (await registry.call("inbox.summary", {}, { bus, requestId: null })) as {
      bots: { botId: string; replyAts: number[] }[];
    };
    const entry = res.bots.find((b) => b.botId === primary.id);
    assert.ok(entry);
    assert.deepEqual(entry.replyAts, [1_700_000_001_500, 1_700_000_002_000]);
  });
});

/** 一条留言 / 派发回投结果（custom_message + 对应 details.source）。 */
function noteEntry(
  id: string,
  timestamp: number,
  source: Record<string, unknown>,
) {
  return {
    id,
    type: "custom_message",
    customType: "amicrew.message",
    timestamp,
    content: "结果",
    details: { messageId: id, source, text: "结果", createdAt: timestamp, note: true },
  };
}

test("inbox.summary：留言与派发回投结果都算未读", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const index = new SessionIndex();
    const primary = bots.ensurePrimary(path.join(process.cwd(), "ws"));
    const sessionId = bots.ensureSessionId(primary.id);

    const sf = new SessionFile(sessionPath(primary.id, sessionId));
    sf.append(
      turnEntry({
        id: "t1",
        status: "completed",
        timestamp: 1_700_000_001_000,
        answer: "答复",
        endedAt: 1_700_000_001_500,
      }),
    );
    sf.append(
      noteEntry("m_note", 1_700_000_002_000, {
        kind: "note",
        fromBotId: "bot_a",
        fromBotName: "狗仔",
        taskId: "t",
        taskName: "每日今日瓜",
      }),
    );
    sf.append(
      noteEntry("m_dsp", 1_700_000_003_000, {
        kind: "bot",
        role: "result",
        fromBotId: "bot_b",
        fromBotName: "阿正",
        dispatchId: "d1",
        status: "completed",
      }),
    );
    sf.close();
    index.rebuild();

    const registry = createRegistry({
      bots,
      bus: new EventBus(),
      index,
      startedAt: Date.now(),
      version: "test",
    });
    const res = (await registry.call("inbox.summary", {}, { bus: new EventBus(), requestId: null })) as {
      bots: { botId: string; replyAts: number[] }[];
    };
    const entry = res.bots.find((b) => b.botId === primary.id);
    assert.ok(entry);
    assert.deepEqual(entry.replyAts, [1_700_000_001_500, 1_700_000_002_000, 1_700_000_003_000]);
  });
});

test("inbox.summary：没有会话的 Bot 不造假时间", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const index = new SessionIndex();
    bots.ensurePrimary(path.join(process.cwd(), "ws"));
    const fresh = bots.create({ name: "新兵", workspacePath: path.join(process.cwd(), "ws2") });

    const registry = createRegistry({
      bots,
      bus: new EventBus(),
      index,
      startedAt: Date.now(),
      version: "test",
    });
    const ctx = { bus: new EventBus(), requestId: null };

    const res = (await registry.call("inbox.summary", {}, ctx)) as {
      bots: { botId: string; lastMessageAt?: number; replyAts: number[] }[];
    };
    const entry = res.bots.find((b) => b.botId === fresh.id);
    assert.ok(entry);
    assert.equal(entry.lastMessageAt, undefined);
    assert.deepEqual(entry.replyAts, []);
  });
});

test("inbox.summary：回合进行中（只有 running 壳 + 中间产物）不抬高排序时间", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const index = new SessionIndex();
    const primary = bots.ensurePrimary(path.join(process.cwd(), "ws"));
    const sessionId = bots.ensureSessionId(primary.id);

    const sf = new SessionFile(sessionPath(primary.id, sessionId));
    sf.append(
      turnEntry({
        id: "t1",
        status: "completed",
        timestamp: 1_700_000_001_000,
        answer: "上一轮答复",
        endedAt: 1_700_000_001_500,
      }),
    );
    // 新一轮在跑：running 壳 + pi 写进来的中间 assistant 条目（时间更新）
    sf.append(turnEntry({ id: "t2", status: "running", timestamp: 1_700_000_009_000 }));
    sf.append({
      id: "a_intermediate",
      type: "message",
      timestamp: 1_700_000_009_500,
      message: { role: "assistant", content: "正在思考…" },
    });
    sf.close();
    index.rebuild();

    const registry = createRegistry({
      bots,
      bus: new EventBus(),
      index,
      startedAt: Date.now(),
      version: "test",
    });
    const res = (await registry.call("inbox.summary", {}, { bus: new EventBus(), requestId: null })) as {
      bots: { botId: string; lastMessageAt?: number; replyAts: number[] }[];
    };
    const entry = res.bots.find((b) => b.botId === primary.id);
    assert.ok(entry);
    // 排序时间仍停在上一轮的答复 —— 正在跑的 Bot 不会因为中间产物窜到列表最上面
    assert.equal(entry.lastMessageAt, 1_700_000_001_500);
    assert.deepEqual(entry.replyAts, [1_700_000_001_500]);
  });
});

test("inbox.summary：被派发的回合不算未读、不抬排序（只在消息列表里可见）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const index = new SessionIndex();
    const primary = bots.ensurePrimary(path.join(process.cwd(), "ws"));
    const worker = bots.create({ name: "狗仔", workspacePath: path.join(process.cwd(), "ws2") });
    const sessionId = bots.ensureSessionId(worker.id);

    const sf = new SessionFile(sessionPath(worker.id, sessionId));
    // 上一轮（用户自己问的）—— 这一轮算未读、是排序时间
    sf.append(
      turnEntry({
        id: "t1",
        status: "completed",
        timestamp: 1_700_000_001_000,
        answer: "上一轮答复",
        endedAt: 1_700_000_001_500,
      }),
    );
    // 被派发来的任务：派发指令消息 + 它开的那个回合
    sf.append({
      id: "m_dispatch",
      type: "custom_message",
      customType: "amicrew.message",
      timestamp: 1_700_000_009_000,
      content: "[派发 · Bot「Amy」] 查一下今日八卦",
      details: {
        messageId: "msg_dispatch",
        turnId: "t_dispatch",
        source: {
          kind: "bot",
          role: "dispatch",
          fromBotId: primary.id,
          fromBotName: "Amy",
          dispatchId: "dsp_1",
        },
        text: "查一下今日八卦",
        createdAt: 1_700_000_009_000,
      },
    });
    sf.append(
      turnEntry({
        id: "t_dispatch",
        status: "completed",
        timestamp: 1_700_000_009_500,
        inputMessageId: "msg_dispatch",
        answer: "查到了：……",
        endedAt: 1_700_000_010_000,
      }),
    );
    sf.close();
    index.rebuild();

    const registry = createRegistry({
      bots,
      bus: new EventBus(),
      index,
      startedAt: Date.now(),
      version: "test",
    });
    const res = (await registry.call("inbox.summary", {}, { bus: new EventBus(), requestId: null })) as {
      bots: { botId: string; lastMessageAt?: number; replyAts: number[] }[];
    };
    const entry = res.bots.find((b) => b.botId === worker.id);
    assert.ok(entry);
    assert.deepEqual(entry.replyAts, [1_700_000_001_500]);
    assert.equal(entry.lastMessageAt, 1_700_000_001_500);
  });
});
