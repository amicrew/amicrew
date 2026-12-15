/**
 * 连续对话配置：默认判定模型 / 思考等级 / 覆盖率。
 *
 * 判定模型是「分流的关键路径」，它的默认值一变就要能被测试盯住 ——
 * 否则改坏成「判定恒定降级」也没人发现（2026-12-10 就栽过：maxTokens 16 + thinking 模型）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CONTINUITY,
  DEFAULT_JUDGE_MODEL,
  DEFAULT_JUDGE_THINKING,
  normalizeContinuity,
} from "../server/settings.ts";

test("默认判定模型是 deepseek-v4.1-flash、思考 low", () => {
  assert.equal(DEFAULT_JUDGE_MODEL, "opendesign/deepseek-v4.1-flash");
  assert.equal(DEFAULT_JUDGE_THINKING, "low");
  assert.equal(DEFAULT_CONTINUITY.judgeModel, DEFAULT_JUDGE_MODEL);
  assert.equal(DEFAULT_CONTINUITY.judgeThinking, DEFAULT_JUDGE_THINKING);
});

test("缺省配置 → 走默认值（不用自己填 judgeModel / judgeThinking）", () => {
  const c = normalizeContinuity({});
  assert.ok(c);
  assert.equal(c.judgeModel, DEFAULT_JUDGE_MODEL);
  assert.equal(c.judgeThinking, DEFAULT_JUDGE_THINKING);
  assert.equal(c.judgeMaxTokens, 512);
});

test("配了 judgeThinking 就用配置值；写错的话回落到默认", () => {
  assert.equal(normalizeContinuity({ judgeThinking: "off" })?.judgeThinking, "off");
  assert.equal(normalizeContinuity({ judgeThinking: "high" })?.judgeThinking, "high");
  // 拼错 / 不支持的等级不能把判定搞坏，直接忽略
  assert.equal(normalizeContinuity({ judgeThinking: "OFF" })?.judgeThinking, DEFAULT_JUDGE_THINKING);
  assert.equal(normalizeContinuity({ judgeThinking: "none" })?.judgeThinking, DEFAULT_JUDGE_THINKING);
  assert.equal(normalizeContinuity({ judgeThinking: 3 })?.judgeThinking, DEFAULT_JUDGE_THINKING);
});

test("judgeModel 可以覆盖；空串当作没配", () => {
  assert.equal(normalizeContinuity({ judgeModel: "a/b" })?.judgeModel, "a/b");
  assert.equal(normalizeContinuity({ judgeModel: "" })?.judgeModel, DEFAULT_JUDGE_MODEL);
});
