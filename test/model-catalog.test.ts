/**
 * 模型规格回填（server/models/catalog.ts + backfillCustomModels）。
 *
 * 钉住三件事：
 *   1. 归一化能把「点 vs 横线 / 带日期后缀」对上；
 *   2. 唯一命中给目录值，歧义 / 没命中给 1M / 128K 且**不给价格**；
 *   3. 回填只补缺的字段，不覆盖用户手写的合法值，且第二次跑是空操作。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  FALLBACK_CONTEXT_WINDOW,
  FALLBACK_MAX_TOKENS,
  buildModelEntry,
  normalizeModelId,
  resolveModelSpec,
} from "../server/models/catalog.ts";
import { backfillCustomModels } from "../server/models/providers.ts";
import { withTempHome } from "./helpers.ts";

test("normalizeModelId：点 / 横线 / 大小写 / 日期后缀都对上", () => {
  assert.equal(normalizeModelId("claude-haiku-5.5"), normalizeModelId("claude-haiku-5-5"));
  assert.equal(normalizeModelId("  Claude-Haiku-5.5 "), "claudehaiku55");
  assert.equal(normalizeModelId("deepseek-v4.1-flash-1214"), "deepseekv41flash");
  assert.equal(normalizeModelId("gpt-5-2025-01-01"), "gpt5");
  // 单个数字的版本号不是日期后缀，不能剥
  assert.equal(normalizeModelId("claude-haiku-5-5"), "claudehaiku55");
});

test("唯一命中：拿到目录里的窗口 / 最大输出 / 官方价", () => {
  const spec = resolveModelSpec("claude-haiku-5.5");
  assert.equal(spec.source, "catalog");
  assert.equal(spec.contextWindow, 1_000_000);
  assert.equal(spec.maxTokens, 128_000);
  assert.ok(spec.cost, "命中就应该带官方价");
  const cost = spec.cost!;
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    assert.equal(typeof cost[key], "number", `cost.${key} 必须是数字`);
    assert.ok(Number.isFinite(cost[key]) && cost[key] >= 0);
  }
  // 阶梯价要么整份合法、要么没有 —— 不允许半截
  if (cost.tiers) {
    for (const tier of cost.tiers) {
      assert.ok(tier.inputTokensAbove > 0);
      assert.equal(typeof tier.input, "number");
    }
  }
});

test("没命中：1M / 128K，不给价格", () => {
  const spec = resolveModelSpec("minimax-m4");
  assert.equal(spec.source, "default");
  assert.equal(spec.contextWindow, FALLBACK_CONTEXT_WINDOW);
  assert.equal(spec.maxTokens, FALLBACK_MAX_TOKENS);
  assert.equal(spec.cost, undefined);
});

test("歧义（多条命中且规格不一致）：走兜底，不给价格", () => {
  const spec = resolveModelSpec("deepseek-v4.1-flash-1214");
  assert.equal(spec.source, "default");
  assert.equal(spec.contextWindow, FALLBACK_CONTEXT_WINDOW);
  assert.equal(spec.maxTokens, FALLBACK_MAX_TOKENS);
  assert.equal(spec.cost, undefined);
});

test("buildModelEntry：id / name 原样，规格带上", () => {
  const entry = buildModelEntry("claude-haiku-5.5");
  assert.equal(entry.id, "claude-haiku-5.5");
  assert.equal(entry.name, "claude-haiku-5.5");
  assert.equal(entry.contextWindow, 1_000_000);
  assert.ok(entry.cost);

  const miss = buildModelEntry("minimax-m4");
  assert.equal(miss.contextWindow, FALLBACK_CONTEXT_WINDOW);
  assert.equal(miss.maxTokens, FALLBACK_MAX_TOKENS);
  assert.equal("cost" in miss, false, "没命中就不该写 cost 字段");
});

test("backfillCustomModels：只补缺的，不覆盖手写值，第二次是空操作", async () => {
  await withTempHome((home) => {
    const file = path.join(home, "models.json");
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          providers: {
            myproxy: {
              name: "myproxy",
              baseUrl: "https://example.test",
              api: "anthropic-messages",
              models: [
                { id: "claude-haiku-5.5", name: "claude-haiku-5.5" }, // 全缺
                {
                  id: "deepseek-v4.1-flash-1214",
                  name: "flash",
                  contextWindow: 200_000, // 手写值，不能被覆盖
                  maxTokens: 8_000,
                },
                { id: "minimax-m4", name: "minimax-m4" },
              ],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const first = backfillCustomModels();
    assert.equal(first.changed, true);
    assert.equal(first.filled.length, 2, "手写齐全的那条不该动");

    const after = JSON.parse(fs.readFileSync(file, "utf8")) as {
      providers: Record<string, { models: Record<string, unknown>[] }>;
    };
    const models = after.providers["myproxy"]!.models;
    const haiku = models.find((m) => m["id"] === "claude-haiku-5.5")!;
    assert.equal(haiku["contextWindow"], 1_000_000);
    assert.equal(haiku["maxTokens"], 128_000);
    assert.ok(haiku["cost"], "命中目录的要补官方价");

    const flash = models.find((m) => m["id"] === "deepseek-v4.1-flash-1214")!;
    assert.equal(flash["contextWindow"], 200_000, "手写窗口不能被覆盖");
    assert.equal(flash["maxTokens"], 8_000, "手写最大输出不能被覆盖");
    assert.equal("cost" in flash, false, "歧义不给价格");

    const minimax = models.find((m) => m["id"] === "minimax-m4")!;
    assert.equal(minimax["contextWindow"], FALLBACK_CONTEXT_WINDOW);
    assert.equal(minimax["maxTokens"], FALLBACK_MAX_TOKENS);
    assert.equal("cost" in minimax, false);

    // 幂等：再跑一次什么都不改
    const second = backfillCustomModels();
    assert.equal(second.changed, false);
    assert.deepEqual(second.filled, []);
  });
});

test("backfillCustomModels：models.json 不存在 / 坏掉都不抛", async () => {
  await withTempHome(() => {
    assert.deepEqual(backfillCustomModels(), { changed: false, filled: [] });
  });
  await withTempHome((home) => {
    fs.writeFileSync(path.join(home, "models.json"), "{ 这不是 JSON", "utf8");
    assert.deepEqual(backfillCustomModels(), { changed: false, filled: [] });
  });
});
