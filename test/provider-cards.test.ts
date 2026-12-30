/**
 * 「添加提供商」合并变体 + 常用 / 更多两档（`web/src/lib/providerCards.ts` 纯逻辑）。
 *
 * 覆盖：43 个含对话模型的内置 id 合并成 32 张卡（常用 12 顺序、更多 20 字母序）、套餐切换项完整名称、
 * 面板内变体切换定位（含 Qwen 两维、小米按量 / Token Plan 条件区域组）、已配置成员禁用/隐藏、搜索命中。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildProviderCards,
  initialVariant,
  optionTarget,
  selectProviderCards,
  visibleGroups,
  type CardProvider,
} from "../web/src/lib/providerCards.ts";

const ALL_BUILTIN_IDS = [
  "openai", "anthropic", "google", "deepseek", "openrouter", "moonshotai-cn", "zai", "minimax-cn",
  "qwen-token-plan-cn", "xai", "groq", "mistral", "amazon-bedrock", "ant-ling", "azure", "baseten",
  "cerebras", "cloudflare-ai-gateway", "cloudflare-workers-ai", "fireworks", "github-copilot",
  "google-vertex", "huggingface", "kimi-coding", "meta", "minimax", "moonshotai", "nvidia",
  "openai-codex", "opencode", "opencode-go", "qwen-token-plan", "qwen-token-plan-individual",
  "qwen-token-plan-individual-cn", "radius", "together", "vercel-ai-gateway", "xiaomi",
  "xiaomi-token-plan-ams", "xiaomi-token-plan-cn", "xiaomi-token-plan-sgp", "zai-coding-cn",
  "google-ai-ultra",
  // 注：typesafe 是纯分类器提供商（0 个对话模型），后端 listProviders 不下发，不在卡片输入里。
];

const NAMES: Record<string, string> = {
  deepseek: "DeepSeek",
  anthropic: "Anthropic",
  openai: "[OI]",
  google: "Google",
  openrouter: "OpenRouter",
  xai: "xAI",
};

function fakeProviders(configuredIds: string[] = []): CardProvider[] {
  return ALL_BUILTIN_IDS.map((id) => ({
    id,
    name: NAMES[id] ?? id.toUpperCase(),
    keyName: id === "openai-codex" ? undefined : `${id} API key`,
    modelCount: 4,
    configured: configuredIds.includes(id),
  }));
}

test("43 个含对话模型的内置提供商合并成 32 张卡：常用 12 顺序正确、更多 20 按字母序", () => {
  const cards = buildProviderCards(fakeProviders());
  const { common, more, total } = selectProviderCards(cards, "");
  assert.equal(total, 32);
  assert.equal(common.length, 12);
  assert.equal(more.length, 20);
  assert.deepEqual(
    common.map((c) => c.key),
    ["deepseek", "kimi", "glm", "minimax", "qwen-plan", "xiaomi", "anthropic", "openai", "google", "openrouter", "xai", "opencode"],
  );
  assert.deepEqual(
    common.map((c) => c.title),
    [
      "DeepSeek", "月之暗面 Kimi", "智谱 GLM", "MiniMax", "阿里 Qwen Token Plan", "小米 MiMo",
      "Anthropic", "[OI]", "Google", "OpenRouter", "xAI", "OpenCode",
    ],
  );

  // 标题按字母序、且不含任何合并卡或 Kimi For Coding 独立卡
  const moreTitles = more.map((c) => c.title);
  assert.deepEqual(moreTitles, [...moreTitles].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1)));
  assert.ok(!more.some((c) => c.key === "kimi-coding"));
  assert.ok(more.some((c) => c.key === "google-ai-ultra"));

  const glm = common.find((c) => c.key === "glm")!;
  assert.equal(glm.subtitle, "按量 / Coding 套餐");

  // OpenCode 卡片副标题与面板单选项都带 Zen 说明
  const opencode = common.find((c) => c.key === "opencode")!;
  assert.equal(opencode.subtitle, "标准（Zen） / Go");
  assert.ok(opencode.groups[0]?.options.some((o) => o.label === "标准（Zen）"));
  assert.equal(opencode.groups[0]?.options.some((o) => o.label === "标准"), false);
});

test("套餐切换项显示完整名称", () => {
  const cards = buildProviderCards(fakeProviders());
  const kimi = cards.find((c) => c.key === "kimi")!;
  const glm = cards.find((c) => c.key === "glm")!;
  assert.ok(kimi.variants.some((v) => v.label === "月之暗面 Kimi For Coding（Coding 套餐）"));
  assert.ok(glm.variants.some((v) => v.label === "智谱 GLM Coding（Coding 套餐）"));
});

test("变体切换定位：Kimi 默认国内，Coding 套餐切到 kimi-coding；Qwen 两维组合正确定位", () => {
  const cards = buildProviderCards(fakeProviders());
  const kimi = cards.find((c) => c.key === "kimi")!;
  assert.equal(initialVariant(kimi).provider.id, "moonshotai-cn");
  const kimiCoding = optionTarget(kimi, kimi.defaultDims, "v", "kimi-coding");
  assert.equal(kimiCoding.variant?.providerId, "kimi-coding");

  const qwen = cards.find((c) => c.key === "qwen-plan")!;
  assert.equal(initialVariant(qwen).provider.id, "qwen-token-plan-cn");
  const ind = optionTarget(qwen, qwen.defaultDims, "plan", "individual");
  assert.equal(ind.variant?.providerId, "qwen-token-plan-individual-cn");
  const indIntl = optionTarget(qwen, ind.dims, "region", "intl");
  assert.equal(indIntl.variant?.providerId, "qwen-token-plan-individual");
});

test("小米 MiMo：默认按量不显示区域，切 Token Plan 后显示区域并定位到对应区域端点", () => {
  const cards = buildProviderCards(fakeProviders());
  const xm = cards.find((c) => c.key === "xiaomi")!;
  assert.deepEqual(visibleGroups(xm, xm.defaultDims).map((g) => g.key), ["mode"]);
  assert.equal(initialVariant(xm).provider.id, "xiaomi");

  const token = optionTarget(xm, xm.defaultDims, "mode", "token");
  assert.equal(token.variant?.providerId, "xiaomi-token-plan-cn");
  assert.deepEqual(visibleGroups(xm, token.dims).map((g) => g.key), ["mode", "region"]);

  const ams = optionTarget(xm, token.dims, "region", "ams");
  assert.equal(ams.variant?.providerId, "xiaomi-token-plan-ams");

  // 从 Token Plan（欧洲）切回按量：仍能命中 xiaomi（忽略 region 维度）
  const payg = optionTarget(xm, ams.dims, "mode", "payg");
  assert.equal(payg.variant?.providerId, "xiaomi");
});

test("已配置成员不再作为默认可选变体；全部变体已配置时卡片从添加列表隐藏", () => {
  const partial = selectProviderCards(buildProviderCards(fakeProviders(["moonshotai-cn"])), "").common;
  const kimi = partial.find((c) => c.key === "kimi")!;
  assert.ok(kimi);
  assert.equal(initialVariant(kimi).provider.id, "moonshotai");

  const fullSel = selectProviderCards(
    buildProviderCards(fakeProviders(["moonshotai-cn", "moonshotai", "kimi-coding"])),
    "",
  );
  assert.equal(fullSel.total, 31);
  assert.ok(!fullSel.common.some((c) => c.key === "kimi"));
  assert.equal(fullSel.common.length, 11);
});

test("搜索：「套餐」「Coding」「zai-coding-cn」都能找到合并卡，且折叠的更多项也参与搜索", () => {
  const cards = buildProviderCards(fakeProviders());
  assert.deepEqual(
    selectProviderCards(cards, "套餐").searchResults.map((c) => c.key).sort(),
    ["glm", "kimi", "qwen-plan"].sort(),
  );
  assert.deepEqual(
    selectProviderCards(cards, "Coding").searchResults.map((c) => c.key).sort(),
    ["glm", "kimi"],
  );
  assert.deepEqual(
    selectProviderCards(cards, "zai-coding-cn").searchResults.map((c) => c.key),
    ["glm"],
  );
  // Groq 在「更多」里，搜索时走 searchResults 直接可见
  assert.deepEqual(
    selectProviderCards(cards, "groq").searchResults.map((c) => c.key),
    ["groq"],
  );
  assert.equal(selectProviderCards(cards, "不存在的提供商xyz").searchResults.length, 0);
});
