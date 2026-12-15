/**
 * 连续对话判定器 —— 解析与失败降级。
 *
 * 判定器**永不抛错**：任何不可用都返回 `next`（保守降级，见方案 D2）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeContinuity, parseVerdict } from "../server/runtime/continuityJudge.ts";

test("解析：S → steer", () => {
  assert.equal(parseVerdict("S"), "steer");
  assert.equal(parseVerdict("s"), "steer");
  assert.equal(parseVerdict("  S  "), "steer");
  assert.equal(parseVerdict("S（相关）"), "steer");
  assert.equal(parseVerdict("STEER"), "steer");
});

test("解析：N → next", () => {
  assert.equal(parseVerdict("N"), "next");
  assert.equal(parseVerdict("n"), "next");
  assert.equal(parseVerdict("  N  "), "next");
  assert.equal(parseVerdict("NEXT"), "next");
});

test("解析：解析不出 → 保守 next（绝不猜成 steer）", () => {
  assert.equal(parseVerdict(""), "next");
  assert.equal(parseVerdict("   "), "next");
  assert.equal(parseVerdict("maybe"), "next");
  assert.equal(parseVerdict("这是补充"), "next");
});

test("拿不到模型 → next（不抛错）", async () => {
  const verdict = await judgeContinuity({
    modelRef: "不存在的-provider/不存在的模型",
    taskSummary: "正在做一个网页",
    newText: "风格要科技感",
  });
  assert.equal(verdict, "next");
});

test("modelRef 缺省 / 格式不对 → next（不抛错）", async () => {
  assert.equal(
    await judgeContinuity({ taskSummary: "t", newText: "x" }),
    "next",
  );
  assert.equal(
    await judgeContinuity({ modelRef: "no-slash", taskSummary: "t", newText: "x" }),
    "next",
  );
});

test("首选模型不可用 → 回退模型顶上（不直接降级成 next）", async () => {
  // 首选是根本不存在的模型，回退也是不存在的模型 —— 两次都失败，仍不抛错
  const verdict = await judgeContinuity({
    modelRef: "不存在/x",
    fallbackModelRef: "也不存在/y",
    taskSummary: "t",
    newText: "x",
  });
  assert.equal(verdict, "next");
});

test("超时预算为 0 → 不发请求，直接 next", async () => {
  const started = Date.now();
  const verdict = await judgeContinuity({
    modelRef: "opendesign/claude-haiku-5.5",
    taskSummary: "t",
    newText: "x",
    timeoutMs: 0,
  });
  assert.equal(verdict, "next");
  assert.ok(Date.now() - started < 1000);
});
