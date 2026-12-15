/**
 * 回合读侧重建 —— 重启/崩溃后的恢复能力。
 *
 * 背景（真实缺陷）：
 *   - 回合快照过去只在 `agent_settled` 落盘，进程被杀就什么都不剩：
 *     刷新后只剩用户气泡，点停止报 `NOT_FOUND`。
 *   - 现在回合起点先落一条 `running` 壳，收尾再落终态（同 id，读时后者胜）；
 *     `process[]` 不再自己存，改从 pi 的 message entry 重建 ——
 *     pi 是**逐条实时落盘**的，工具调用、工具结果、耗时都在里面。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { SessionFile, type SessionEntry } from "../server/storage/sessionFile.ts";
import { assembleTurns } from "../server/storage/turns.ts";
import { paths } from "../server/paths.ts";

function sessionFile(botId: string, sessionId: string): string {
  return path.join(paths.sessionsDir(botId), `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
}

/** 追加一条 entry（自动接 parentId，模拟 pi 的 appendMessage）。 */
function makeWriter(botId: string, sessionId: string) {
  const sf = new SessionFile(sessionFile(botId, sessionId));
  let leafId: string | undefined;
  let seq = 0;
  const write = (entry: Omit<SessionEntry, "id" | "parentId"> & { id?: string }): string => {
    seq += 1;
    const id = entry.id ?? `e${seq}`;
    sf.append({ ...entry, id, ...(leafId ? { parentId: leafId } : {}) } as SessionEntry);
    leafId = id;
    return id;
  };
  return {
    write,
    close: () => sf.close(),
  };
}

function userMessage(turnId: string, text: string): Omit<SessionEntry, "id"> {
  return {
    type: "custom_message",
    customType: "amicrew.message",
    timestamp: new Date().toISOString(),
    content: text,
    details: { botId: "leo", sessionId: "s1", messageId: `msg_${turnId}`, turnId, text },
  };
}

function shell(turnId: string, extra: Record<string, unknown> = {}): Omit<SessionEntry, "id"> {
  return {
    type: "custom",
    customType: "amicrew.turn",
    timestamp: new Date().toISOString(),
    data: {
      id: turnId,
      botId: "leo",
      sessionId: "s1",
      inputMessageId: `msg_${turnId}`,
      createdAt: 1000,
      ...extra,
    },
  };
}

function assistant(content: unknown[], extra: Record<string, unknown> = {}): Omit<SessionEntry, "id"> {
  return {
    type: "message",
    timestamp: new Date().toISOString(),
    message: { role: "assistant", content, timestamp: 1000, ...extra },
  };
}

function toolResult(toolCallId: string, text: string, durationMs: number): Omit<SessionEntry, "id"> {
  return {
    type: "message",
    timestamp: new Date().toISOString(),
    message: {
      role: "toolResult",
      toolCallId,
      toolName: "bash",
      content: [{ type: "text", text }],
      isError: false,
      durationMs,
      timestamp: 1000,
    },
  };
}

test("起点 running 壳 + 终态壳 = 一个回合，取终态", async () => {
  await withTempHome(async () => {
    const w = makeWriter("leo", "s1");
    w.write(userMessage("t1", "你好"));
    w.write(shell("t1", { status: "running" }));
    w.write(assistant([{ type: "text", text: "你好呀" }]));
    w.write(shell("t1", { status: "completed", answer: "你好呀", endedAt: 2000 }));
    w.close();

    const index = new SessionIndex();
    index.rebuild();
    const turns = assembleTurns(index.branchEntries("leo", "s1"));

    assert.equal(turns.length, 1, "同一回合的两条壳要去重");
    assert.equal(turns[0]!.status, "completed");
    assert.equal(turns[0]!.answer, "你好呀");
  });
});

test("只有 running 壳 → interrupted（进程被杀/重启）", async () => {
  await withTempHome(async () => {
    const w = makeWriter("leo", "s1");
    w.write(userMessage("t1", "跑到一半"));
    w.write(shell("t1", { status: "running" }));
    w.write(assistant([{ type: "thinking", thinking: "想想" }]));
    w.write(assistant([{ type: "text", text: "半截答" }]));
    w.close();

    const index = new SessionIndex();
    index.rebuild();
    const [turn] = assembleTurns(index.branchEntries("leo", "s1"));

    assert.equal(turn!.status, "interrupted");
    assert.equal(turn!.error?.code, "INTERRUPTED");
    // 关键：跑到哪一步要能看见
    assert.deepEqual(
      (turn!.process ?? []).map((b) => b.kind),
      ["thinking", "text"],
    );
    assert.equal(turn!.answer, "半截答");
  });
});

test("实时快照在跑时，running 壳不被误判成 interrupted", async () => {
  await withTempHome(async () => {
    const w = makeWriter("leo", "s1");
    w.write(userMessage("t1", "正在跑"));
    w.write(shell("t1", { status: "running" }));
    w.close();

    const index = new SessionIndex();
    index.rebuild();
    const [turn] = assembleTurns(index.branchEntries("leo", "s1"), { activeTurnId: "t1" });
    assert.equal(turn!.status, "running");
  });
});

test("process 从 pi 的 message entry 重建（顺序 / seq / 耗时 / 结果）", async () => {
  await withTempHome(async () => {
    const w = makeWriter("leo", "s1");
    w.write(userMessage("t1", "跑个命令"));
    w.write(shell("t1", { status: "running" }));
    w.write(
      assistant([
        { type: "thinking", thinking: "先看目录" },
        { type: "text", text: "我查一下" },
        { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "pwd" } },
      ]),
    );
    w.write(toolResult("call_1", "/home/user", 42));
    w.write(assistant([{ type: "text", text: "在 /home/user" }]));
    w.write(shell("t1", { status: "completed", endedAt: 2000 }));
    w.close();

    const index = new SessionIndex();
    index.rebuild();
    const [turn] = assembleTurns(index.branchEntries("leo", "s1"));
    const process = turn!.process ?? [];

    assert.deepEqual(
      process.map((b) => b.kind),
      ["thinking", "text", "tool", "text"],
      "顺序必须与发生顺序一致",
    );
    assert.deepEqual(
      process.map((b) => b.seq),
      [1, 2, 3, 4],
      "seq 从 1 开始单调递增（与流式记录器同一套规则）",
    );

    const tool = process[2] as Extract<(typeof process)[number], { kind: "tool" }>;
    assert.equal(tool.toolCall.name, "bash");
    assert.equal(tool.toolCall.status, "completed");
    assert.equal(tool.toolCall.durationMs, 42);
    assert.equal(tool.toolCall.resultSummary, "/home/user");
    assert.match(tool.toolCall.argsSummary ?? "", /pwd/);

    // 壳里没写 answer / usage / requests —— 全从消息重建
    assert.equal(turn!.answer, "在 /home/user");
    assert.equal(turn!.requests, 2);
  });
});

test("用量与请求次数从 assistant 消息累加", async () => {
  await withTempHome(async () => {
    const w = makeWriter("leo", "s1");
    w.write(userMessage("t1", "两轮"));
    w.write(shell("t1", { status: "running" }));
    w.write(
      assistant([{ type: "text", text: "一" }], {
        usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 0, totalTokens: 115 },
        provider: "deepseek",
        model: "deepseek-flash",
      }),
    );
    w.write(
      assistant([{ type: "text", text: "二" }], {
        usage: { input: 20, output: 7, cacheRead: 200, cacheWrite: 0, totalTokens: 227 },
        provider: "deepseek",
        model: "deepseek-flash",
      }),
    );
    w.write(shell("t1", { status: "completed", endedAt: 2000 }));
    w.close();

    const index = new SessionIndex();
    index.rebuild();
    const [turn] = assembleTurns(index.branchEntries("leo", "s1"));

    assert.equal(turn!.requests, 2);
    assert.equal(turn!.usage?.inputTokens, 30);
    assert.equal(turn!.usage?.outputTokens, 12);
    assert.equal(turn!.usage?.cacheReadTokens, 300);
  });
});

test("废弃分支（fork 后回退）不出现在当前分支里", async () => {
  await withTempHome(async () => {
    const sf = new SessionFile(sessionFile("leo", "s1"));
    sf.append({
      id: "root",
      type: "custom_message",
      customType: "amicrew.message",
      timestamp: new Date().toISOString(),
      content: "起点",
      details: { botId: "leo", sessionId: "s1", messageId: "msg_root", turnId: "t0", text: "起点" },
    } as SessionEntry);
    // 分支 A（被放弃）
    sf.append({
      id: "a1",
      parentId: "root",
      type: "message",
      timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "废弃分支" }] },
    } as SessionEntry);
    // 分支 B（当前 leaf）
    sf.append({
      id: "b1",
      parentId: "root",
      type: "message",
      timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "保留分支" }] },
    } as SessionEntry);
    sf.close();

    const index = new SessionIndex();
    index.rebuild();
    const ids = index.branchEntries("leo", "s1").map((e) => e.id);
    assert.deepEqual(ids, ["root", "b1"], "只跟 leaf 的 parentId 链");

    const queried = index.query("leo", "s1").entries.map((e) => e.id);
    assert.deepEqual(queried, ["root", "b1"], "分页查询也要按分支过滤");
  });
});
