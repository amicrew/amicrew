/**
 * 模型错误分类 —— 429 静默修复的回归。
 *
 * 背景：pi 把 provider 异常包成 assistant message（stopReason="error" + errorMessage），
 * amicrew 之前不读它 → 429 被当成「回合正常结束但零输出」。这里锁住分类行为与
 * 「turn.failed + model.quota_exhausted」的产出。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyModelError,
  formatModelErrorMessage,
  modelErrorCode,
  parseProviderStatus,
} from "../server/runtime/modelError.ts";
import { TurnRecorder } from "../server/runtime/eventAdapter.ts";

const QUOTA_429 = '429: {"error":{"message":"You exceeded your current quota, please check your plan and billing details."}}';

test("分类：配额耗尽（OpenAI 文案）", () => {
  const info = classifyModelError({ role: "assistant", stopReason: "error", errorMessage: QUOTA_429 });
  assert.ok(info);
  assert.equal(info.kind, "quota_exhausted");
  assert.equal(info.status, 429);
  assert.equal(info.retryable, false);
  assert.equal(modelErrorCode(info), "RATE_LIMITED");
  assert.match(formatModelErrorMessage(info), /模型配额已耗尽/);
});

test("分类：配额耗尽（Z.ai 1308 / 套餐用量上限）", () => {
  const info = classifyModelError({
    role: "assistant",
    stopReason: "error",
    errorMessage: '{"code":1308,"message":"您的套餐用量已达上限，请稍后再试"}',
  });
  assert.ok(info);
  assert.equal(info.kind, "quota_exhausted");
});

test("分类：瞬时限流不是配额耗尽", () => {
  const info = classifyModelError({
    role: "assistant",
    stopReason: "error",
    errorMessage: "429 Too Many Requests",
  });
  assert.ok(info);
  assert.equal(info.kind, "rate_limited");
  assert.equal(info.status, 429);
  assert.equal(info.retryable, true);
  assert.equal(modelErrorCode(info), "RATE_LIMITED");
});

test("分类：凭证失效 / 上下文超限 / 其它", () => {
  const auth = classifyModelError({
    role: "assistant",
    stopReason: "error",
    errorMessage: "401 Unauthorized: invalid api key",
  });
  assert.equal(auth?.kind, "auth");
  assert.equal(modelErrorCode(auth!), "UNAUTHORIZED");

  const ctx = classifyModelError({
    role: "assistant",
    stopReason: "error",
    errorMessage: "This model's maximum context length is 8192 tokens",
  });
  assert.equal(ctx?.kind, "context_overflow");
  assert.equal(modelErrorCode(ctx!), "PAYLOAD_TOO_LARGE");

  const other = classifyModelError({
    role: "assistant",
    stopReason: "error",
    errorMessage: "Provider finish_reason: content_filter",
  });
  assert.equal(other?.kind, "other");
  assert.equal(modelErrorCode(other!), "INTERNAL");
});

test("分类：MiniMax 真实 429 文案（2026-11-22 现场样本）", () => {
  const raw =
    'Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"当前已达到 Token Plan 用量上限。为避免调用中断，请升级 Token Plan 套餐，或购买积分补充用量并开启积分自动消耗。\\n(2067)"},"request_id":"075242e06ec79b1d39146537ee3688a0"}';
  const info = classifyModelError({ role: "assistant", stopReason: "error", errorMessage: raw });
  assert.ok(info);
  // 外层 type 是 rate_limit_error，但正文说的是「用量上限」→ 配额耗尽
  assert.equal(info.kind, "quota_exhausted");
  assert.equal(info.status, 429);
  assert.equal(info.retryable, false);
  assert.equal(modelErrorCode(info), "RATE_LIMITED");
});

test("分类：中文瞬时限流不算配额耗尽", () => {
  const info = classifyModelError({
    role: "assistant",
    stopReason: "error",
    errorMessage: "429 请求过于频繁，请稍后再试",
  });
  assert.equal(info?.kind, "rate_limited");
  assert.equal(info?.retryable, true);
});

test("展示文案保留到 500 字：参数超限的真实上限不被切掉", () => {
  // 真实形态：`400 {...}` 前缀占掉一大截，上限数字藏在 JSON 中后段。
  const body = JSON.stringify({
    error: {
      message: "Invalid request: max_tokens is too large",
      type: "invalid_request_error",
      param: "max_tokens",
      note: "x".repeat(120),
      limit: "max_tokens 上限为 8192，请调小后重试",
    },
  });
  const info = classifyModelError({ role: "assistant", stopReason: "error", errorMessage: `400 ${body}` });
  assert.ok(info);
  const shown = formatModelErrorMessage(info);
  assert.ok(body.length > 200, "样本本身要超过旧的 200 字上限才有意义");
  assert.match(shown, /上限为 8192/);
  // 仍受 500 字上限约束（summary + 冒号 + 原文）
  assert.ok(shown.length <= 500 + 20);
});

test("非错误消息不算模型错误", () => {
  assert.equal(classifyModelError({ role: "assistant", stopReason: "stop" }), undefined);
  assert.equal(classifyModelError({ role: "assistant", stopReason: "aborted" }), undefined);
  assert.equal(classifyModelError(undefined), undefined);
});

test("状态码解析", () => {
  assert.equal(parseProviderStatus("429: {\"error\":{}}"), 429);
  assert.equal(parseProviderStatus("429 Too Many Requests"), 429);
  assert.equal(parseProviderStatus("HTTP 503 Service Unavailable"), 503);
  assert.equal(parseProviderStatus("something went wrong"), undefined);
});

test("429 配额耗尽 → turn.failed + model.quota_exhausted", () => {
  const rec = new TurnRecorder({
    botId: "b1",
    sessionId: "s1",
    turnId: "t1",
    inputMessageId: "m1",
  });
  rec.handle({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: QUOTA_429 } } as never);
  rec.handle({ type: "agent_end" } as never);
  const settled = rec.handle({ type: "agent_settled", aborted: false } as never);

  const topics = settled.map((e) => e.topic);
  assert.ok(topics.includes("model.quota_exhausted"), "缺少 model.quota_exhausted 信号");
  assert.ok(topics.includes("turn.failed"), "回合没有被判为失败");

  const turn = rec.snapshot();
  assert.equal(turn.status, "failed");
  assert.equal(turn.error?.code, "RATE_LIMITED");
  assert.match(turn.error?.message ?? "", /模型配额已耗尽/);

  // agent_end 不能把失败覆盖成成功
  const failed = settled.find((e) => e.topic === "turn.failed");
  assert.ok(failed);
  assert.equal((failed.data as { turn: { status: string } }).turn.status, "failed");
});

/**
 * 配额耗尽时必须告诉用户怎么脱身。
 *
 * 这时**任何消息都会撞同一个 429**，不提 `/model`，用户就只能干等额度重置
 * （飞书侧连模型下拉框都没有）。
 */
test("配额耗尽的报错里带 /model 指引；瞬时限流不带", () => {
  const quota = new TurnRecorder({
    botId: "b1",
    sessionId: "s1",
    turnId: "t1",
    inputMessageId: "m1",
  });
  quota.handle({
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: QUOTA_429 },
  } as never);
  quota.handle({ type: "agent_end" } as never);
  quota.handle({ type: "agent_settled", aborted: false } as never);
  assert.match(quota.snapshot().error?.message ?? "", /\/model/);

  const transient = new TurnRecorder({
    botId: "b1",
    sessionId: "s1",
    turnId: "t2",
    inputMessageId: "m2",
  });
  transient.handle({
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "429 Too Many Requests" },
  } as never);
  transient.handle({ type: "agent_end" } as never);
  transient.handle({ type: "agent_settled", aborted: false } as never);
  assert.doesNotMatch(transient.snapshot().error?.message ?? "", /\/model/);
});

test("瞬时限流 → turn.failed，但不触发 model.quota_exhausted", () => {
  const rec = new TurnRecorder({
    botId: "b1",
    sessionId: "s1",
    turnId: "t1",
    inputMessageId: "m1",
  });
  rec.handle({
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "429 Too Many Requests" },
  } as never);
  rec.handle({ type: "agent_end" } as never);
  const settled = rec.handle({ type: "agent_settled", aborted: false } as never);

  const topics = settled.map((e) => e.topic);
  assert.ok(topics.includes("turn.failed"));
  assert.ok(!topics.includes("model.quota_exhausted"));
  assert.equal(rec.snapshot().error?.code, "RATE_LIMITED");
});

test("正常回合仍然是 completed（回归）", () => {
  const rec = new TurnRecorder({
    botId: "b1",
    sessionId: "s1",
    turnId: "t1",
    inputMessageId: "m1",
  });
  rec.handle({
    type: "message_end",
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "你好" }] },
  } as never);
  rec.handle({ type: "agent_end" } as never);
  const settled = rec.handle({ type: "agent_settled", aborted: false } as never);

  assert.deepEqual(
    settled.map((e) => e.topic),
    ["turn.completed"],
  );
  const turn = rec.snapshot();
  assert.equal(turn.status, "completed");
  assert.equal(turn.error, undefined);
  assert.equal(turn.answer, "你好");
});

test("自动重试成功后回合仍是 completed（回归）", () => {
  const rec = new TurnRecorder({
    botId: "b1",
    sessionId: "s1",
    turnId: "t1",
    inputMessageId: "m1",
  });
  // 第一次调用撞了瞬时限流
  rec.handle({
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "429 Too Many Requests" },
  } as never);
  assert.equal(rec.snapshot().status, "failed");
  // pi 自动重试
  const retryStart = rec.handle({
    type: "auto_retry_start",
    attempt: 1,
    maxAttempts: 3,
    delayMs: 1000,
    errorMessage: "429 Too Many Requests",
  } as never);
  assert.equal(retryStart[0]?.topic, "notice");
  assert.match(String((retryStart[0]?.data as { title?: string }).title), /自动重试/);
  // 模型这次正常作答
  rec.handle({
    type: "message_end",
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "好了" }] },
  } as never);
  // pi 的真实顺序：成功的那条 message_end 先发，auto_retry_end 紧随其后
  rec.handle({ type: "auto_retry_end", success: true, attempt: 1 } as never);
  assert.equal(rec.snapshot().status, "running");
  assert.equal(rec.snapshot().error, undefined);
  rec.handle({ type: "agent_end" } as never);
  const settled = rec.handle({ type: "agent_settled", aborted: false } as never);

  assert.deepEqual(
    settled.map((e) => e.topic),
    ["turn.completed"],
  );
  const turn = rec.snapshot();
  assert.equal(turn.status, "completed");
  assert.equal(turn.error, undefined);
  assert.equal(turn.answer, "好了");
});

test("自动重试失败（success:false）仍然是 failed", () => {
  const rec = new TurnRecorder({
    botId: "b1",
    sessionId: "s1",
    turnId: "t1",
    inputMessageId: "m1",
  });
  rec.handle({
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "503 Service Unavailable" },
  } as never);
  rec.handle({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1000 } as never);
  rec.handle({
    type: "auto_retry_end",
    success: false,
    attempt: 3,
    finalError: "503 Service Unavailable",
  } as never);
  rec.handle({ type: "agent_end" } as never);
  const settled = rec.handle({ type: "agent_settled", aborted: false } as never);
  assert.ok(settled.some((e) => e.topic === "turn.failed"));
  assert.equal(rec.snapshot().status, "failed");
});

test("自动重试期间用户点停止 → aborted（不是 failed）", () => {
  const rec = new TurnRecorder({
    botId: "b1",
    sessionId: "s1",
    turnId: "t1",
    inputMessageId: "m1",
  });
  rec.handle({
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "429 Too Many Requests" },
  } as never);
  rec.handle({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1000 } as never);
  rec.requestAbort();
  rec.handle({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" } as never);
  rec.handle({ type: "agent_end" } as never);
  const settled = rec.handle({ type: "agent_settled", aborted: true } as never);
  assert.ok(settled.some((e) => e.topic === "turn.aborted"));
  assert.equal(rec.snapshot().status, "aborted");
});
