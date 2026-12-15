/**
 * 回合过程区：thinking 与工具调用按发生顺序排列，thinking 不合并。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { TurnRecorder } from "../server/runtime/eventAdapter.ts";

type Rec = TurnRecorder;

function newRecorder(): Rec {
  return new TurnRecorder({
    botId: "b1",
    sessionId: "s1",
    turnId: "t1",
    inputMessageId: "m1",
  });
}

/** 模拟一条 assistant 消息：思考 → 正文。 */
function assistantMessage(rec: Rec, thinking: string, text: string): void {
  rec.handle({ type: "message_start", message: { role: "assistant" } } as never);
  if (thinking) {
    rec.handle({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: thinking },
    } as never);
  }
  if (text) {
    rec.handle({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: text },
    } as never);
  }
  rec.handle({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      content: [
        ...(thinking ? [{ type: "thinking", thinking }] : []),
        ...(text ? [{ type: "text", text }] : []),
      ],
    },
  } as never);
}

test("thinking 分块：不跨消息合并", () => {
  const rec = newRecorder();
  assistantMessage(rec, "先想想", "第一段");
  assistantMessage(rec, "再想想", "第二段");

  const process = rec.snapshot().process ?? [];
  const thinking = process.filter((b) => b.kind === "thinking");
  assert.equal(thinking.length, 2, "两段思考应该是两块");
  assert.deepEqual(
    thinking.map((b) => (b.kind === "thinking" ? b.text : "")),
    ["先想想", "再想想"],
  );
});

test("工具调用与 thinking 按发生顺序交错", () => {
  const rec = newRecorder();
  assistantMessage(rec, "思考一", "");
  rec.handle({
    type: "tool_execution_start",
    toolCallId: "tc1",
    toolName: "read",
    args: { path: "a" },
  } as never);
  rec.handle({
    type: "tool_execution_end",
    toolCallId: "tc1",
    toolName: "read",
    result: "ok",
    isError: false,
  } as never);
  assistantMessage(rec, "思考二", "");

  const process = rec.snapshot().process ?? [];
  assert.deepEqual(
    process.map((b) => b.kind),
    ["thinking", "tool", "thinking"],
  );
  // seq 单调递增 —— 客户端据此排序
  const seqs = process.map((b) => b.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
});

test("thinking 增量事件带块序号，文本是当前块的累积全文", () => {
  const rec = newRecorder();
  rec.handle({ type: "message_start", message: { role: "assistant" } } as never);
  const e1 = rec.handle({
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", delta: "abc" },
  } as never);
  const e2 = rec.handle({
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", delta: "def" },
  } as never);

  const d1 = e1[0]?.data as { seq: number; text: string };
  const d2 = e2[0]?.data as { seq: number; text: string };
  assert.equal(e1[0]?.topic, "turn.thinking");
  assert.equal(d1.text, "abc");
  assert.equal(d2.text, "abcdef", "thinking 是替换语义：发当前块累积全文");
  assert.equal(d1.seq, d2.seq, "同一块序号不变");
});

test("最终答复只取最后一条正文，不与过程中的正文拼接", () => {
  const rec = newRecorder();
  assistantMessage(rec, "", "第一段正文");
  assistantMessage(rec, "", "第二段正文");

  // 答复区只展示最后的正文；前面的正文仍在过程区里。
  assert.equal(rec.snapshot().answer, "第二段正文");
  const texts = (rec.snapshot().process ?? [])
    .filter((b) => b.kind === "text")
    .map((b) => (b.kind === "text" ? b.text : ""));
  assert.deepEqual(texts, ["第一段正文", "第二段正文"], "过程中的正文各成一段，不合并");
});

test("最后一条消息没有正文时，答复保留上一条正文", () => {
  const rec = newRecorder();
  assistantMessage(rec, "", "结论在这里");
  // 工具调用后又起了一条没有正文的消息（只有思考）
  assistantMessage(rec, "再确认一下", "");

  assert.equal(rec.snapshot().answer, "结论在这里");
});

test("正文也进过程区，与 thinking / 工具调用按发生顺序交错", () => {
  const rec = newRecorder();
  assistantMessage(rec, "思考一", "先说一句");
  rec.handle({
    type: "tool_execution_start",
    toolCallId: "tc1",
    toolName: "read",
    args: { path: "a" },
  } as never);
  rec.handle({
    type: "tool_execution_end",
    toolCallId: "tc1",
    toolName: "read",
    result: "ok",
    isError: false,
  } as never);
  assistantMessage(rec, "思考二", "再说一句");

  const process = rec.snapshot().process ?? [];
  assert.deepEqual(
    process.map((b) => b.kind),
    ["thinking", "text", "tool", "thinking", "text"],
  );
  const texts = process.filter((b) => b.kind === "text").map((b) => (b.kind === "text" ? b.text : ""));
  assert.deepEqual(texts, ["先说一句", "再说一句"], "每条消息的正文各成一段，不合并");
  // 序号严格递增 —— 客户端据此排序
  const seqs = process.map((b) => b.seq);
  for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i]! > seqs[i - 1]!);
});

test("正文 delta 事件带块序号", () => {
  const rec = newRecorder();
  rec.handle({ type: "message_start", message: { role: "assistant" } } as never);
  const e1 = rec.handle({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "abc" },
  } as never);
  const e2 = rec.handle({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "def" },
  } as never);

  const d1 = e1[0]?.data as { seq?: number; text: string };
  const d2 = e2[0]?.data as { seq?: number; text: string };
  assert.equal(e1[0]?.topic, "turn.output.delta");
  assert.equal(d1.text, "abc", "delta 是追加语义");
  assert.equal(d2.text, "def");
  assert.equal(d1.seq, d2.seq, "同一段正文序号不变");
});

test("LLM 请求次数：每条 assistant 消息计一次，用量累加", () => {
  const rec = new TurnRecorder({
    botId: "b1",
    sessionId: "s1",
    turnId: "t1",
    inputMessageId: "m1",
  });
  const assistant = (input: number, output: number): void => {
    rec.handle({ type: "message_start", message: { role: "assistant" } } as never);
    rec.handle({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "x" }],
        usage: { input, output, totalTokens: input + output },
      },
    } as never);
  };
  assistant(100, 20);
  assistant(200, 40);

  const snap = rec.snapshot();
  assert.equal(snap.requests, 2);
  assert.equal(snap.usage?.inputTokens, 300);
  assert.equal(snap.usage?.outputTokens, 60);
});

test("用量上报回调：带上下文占用与请求次数", async () => {
  const reports: { usage: { contextPercent?: number }; requests: number }[] = [];
  const rec = new TurnRecorder(
    { botId: "b1", sessionId: "s1", turnId: "t1", inputMessageId: "m1" },
    {
      getContextUsage: () => ({ tokens: 5000, contextWindow: 200_000, percent: 2.5 }),
      onUsage: (p) => reports.push({ usage: p.usage, requests: p.requests }),
    },
  );

  rec.handle({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "hi" }],
      usage: { input: 100, output: 10 },
    },
  } as never);

  // onUsage 走微任务（等 pi 把消息落盘后再读上下文）
  await Promise.resolve();
  assert.equal(reports.length, 1);
  assert.equal(reports[0]!.requests, 1);
  assert.equal(reports[0]!.usage.contextPercent, 2.5);
  // 终态快照也能同步读到上下文占用
  assert.equal(rec.snapshot().usage?.contextWindow, 200_000);
});

test("中断的回合不被 agent_end 置成 completed", () => {
  const rec = newRecorder();
  rec.handle({ type: "message_start", message: { role: "assistant" } } as never);
  rec.handle({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "半截" },
  } as never);
  rec.requestAbort();
  rec.handle({ type: "agent_end", messages: [] } as never);
  rec.handle({ type: "agent_settled", aborted: true } as never);
  assert.equal(rec.snapshot().status, "aborted");
  assert.equal(rec.snapshot().answer, "半截", "已产出的部分文本要保留");
});

test("终态事件带输入来源（前端据此判断要不要给完成提示）", () => {
  const rec = new TurnRecorder({
    botId: "b1",
    sessionId: "s1",
    turnId: "t1",
    inputMessageId: "m1",
    source: { kind: "cron", taskId: "c1", taskName: "每日巡检" },
  });
  rec.handle({ type: "agent_end", messages: [] } as never);
  const events = rec.handle({ type: "agent_settled", aborted: false } as never);
  const settled = events.find((e) => e.topic === "turn.completed");
  assert.ok(settled, "应该发出终态事件");
  assert.deepEqual(
    (settled.data as { source?: unknown }).source,
    { kind: "cron", taskId: "c1", taskName: "每日巡检" },
  );

  // 没给来源时不带这个字段（老数据 / 单测直接 new 的记录器）
  const plain = newRecorder();
  plain.handle({ type: "agent_end", messages: [] } as never);
  const plainSettled = plain
    .handle({ type: "agent_settled", aborted: false } as never)
    .find((e) => e.topic === "turn.completed");
  assert.ok(plainSettled);
  assert.equal("source" in (plainSettled.data as object), false);
});
