/**
 * 用量提取：缓存 token 与费用。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { accumulateUsage, extractUsage } from "../server/runtime/usage.ts";

test("usage 形态：input/output/cacheRead/cacheWrite + cost 对象", () => {
  const usage = extractUsage({
    role: "assistant",
    usage: {
      input: 120,
      output: 340,
      cacheRead: 2048,
      cacheWrite: 512,
      totalTokens: 3020,
      cost: { input: 0.0001, output: 0.001, cacheRead: 0.0002, cacheWrite: 0.0003, total: 0.0016 },
    },
  });

  assert.ok(usage);
  assert.equal(usage.inputTokens, 120);
  assert.equal(usage.outputTokens, 340);
  assert.equal(usage.cacheReadTokens, 2048);
  assert.equal(usage.cacheWriteTokens, 512);
  assert.equal(usage.costUsd, 0.0016, "cost 是分项对象，要取 total");
});

test("老形态：cost 是数字", () => {
  const usage = extractUsage({
    role: "assistant",
    usage: { input: 10, output: 20, cost: 0.5 },
  });
  assert.equal(usage?.costUsd, 0.5);
});

test("只有缓存命中也算有效用量", () => {
  const usage = extractUsage({
    role: "assistant",
    usage: { input: 0, output: 0, cacheRead: 100 },
  });
  assert.equal(usage?.cacheReadTokens, 100);
});

test("没有 usage → undefined", () => {
  assert.equal(extractUsage({ role: "assistant" }), undefined);
  assert.equal(extractUsage(undefined), undefined);
});

test("accumulateUsage：token 累加，上下文占用取最新一次", () => {
  const first = accumulateUsage(undefined, {
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    cacheReadTokens: 10,
    contextTokens: 1000,
    contextWindow: 200_000,
    contextPercent: 0.5,
    costUsd: 0.01,
  });
  assert.equal(first.inputTokens, 100);

  const second = accumulateUsage(first, {
    inputTokens: 200,
    outputTokens: 80,
    totalTokens: 280,
    cacheReadTokens: 20,
    contextTokens: 1300,
    contextWindow: 200_000,
    contextPercent: 0.65,
    costUsd: 0.02,
  });

  assert.equal(second.inputTokens, 300, "输入 token 累加");
  assert.equal(second.outputTokens, 130, "输出 token 累加");
  assert.equal(second.cacheReadTokens, 30, "缓存读累加");
  assert.equal(second.totalTokens, 430);
  assert.equal(second.costUsd!.toFixed(2), "0.03");
  assert.equal(second.contextTokens, 1300, "上下文占用取最新值，不累加");
  assert.equal(second.contextPercent, 0.65);
});
