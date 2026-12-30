/**
 * 模型规格回填 —— 自定义端点的模型，窗口 / 最大输出 / 价格从哪来。
 *
 * 背景：pi 的 `modelFromJson`（provider-composer.js）对 `models.json` 里没写的字段
 * 一律兜底成 `contextWindow = 128000` / `maxTokens = 16384` / 价格全 0。
 * 中转站、代理端点的模型 id 又常常和官方不一样（点 vs 横线、带日期后缀），
 * 于是页脚「上下文占用 6.2%」其实是拿 128k 当分母算出来的假数（2026-12-18）。
 *
 * 这里做的事：拿 pi **随包发的内置目录**（`pi-ai/providers/all`，40+ 个提供商、
 * 一千多个模型，含 `contextWindow` / `maxTokens` / `cost`）当字典，按归一化后的
 * id 查，命中就把官方规格写进 `models.json`。零新依赖、零联网。
 *
 * 规则（用户 2026-12-18 定的）：
 *   - 归一化后**唯一命中**（命中多条但规格完全一致也算唯一）→ 用目录里的窗口 /
 *     最大输出 / 官方价；
 *   - 命中多条且规格不一致、或一个都没命中 → 窗口 1M、最大输出 128K，**不给价格**
 *     （没命中就没有「官方价」可言，乱填会让人按错的钱算账）。
 *
 * 为什么「规格一致的多条」算命中：同一个模型常同时出现在 anthropic / bedrock /
 * opencode / radius 等好几个提供商里，规格与价格一模一样（`claude-haiku-5-5`
 * 就是 6 条全同）。把它们当成歧义丢掉，等于白扔了本来正确的官方价。
 * 规格不一致（区域价不同、窗口不同）才真的无法裁决 —— 那种情况才走兜底。
 */
import { getAllBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";

/** 没命中 / 歧义时的窗口（token）。 */
export const FALLBACK_CONTEXT_WINDOW = 1_000_000;
/** 没命中 / 歧义时的最大输出（token）。 */
export const FALLBACK_MAX_TOKENS = 128_000;

export type ModelCostRates = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

export type ModelCostTier = ModelCostRates & { inputTokensAbove: number };

/** 与 pi 的 `ModelCostSchema` 同形（美元 / 百万 token）。 */
export type ModelCost = ModelCostRates & {
  imageOutput?: number;
  tiers?: ModelCostTier[];
};

export type ModelSpec = {
  contextWindow: number;
  maxTokens: number;
  /** 官方价；没命中 / 歧义时不给。 */
  cost?: ModelCost;
  /** catalog = pi 内置目录命中；default = 兜底。 */
  source: "catalog" | "default";
};

/** 结尾的日期后缀：`-1214` / `-20250101` / `-2025-01-01`（最多剥两段）。 */
const DATE_SUFFIX = /[-_.](?:\d{4}-\d{2}-\d{2}|\d{8}|\d{6}|\d{4})$/;

/**
 * 归一化模型 id，让「同一个模型的不同写法」能对上：
 * 小写 → 剥掉结尾的日期后缀 → 去掉所有分隔符（点 / 横线 / 下划线 / 空格）。
 *
 * 例：`claude-haiku-5.5` → `claudehaiku55`（对上目录里的 `claude-haiku-5-5`）；
 * `deepseek-v4.1-flash-1214` → `deepseekv41flash`。
 *
 * 故意不做的事：不猜厂商前缀、不做模糊匹配 —— 猜错会把 A 模型的价格安到 B 模型上。
 */
export function normalizeModelId(modelId: string): string {
  let id = modelId.trim().toLowerCase();
  for (let i = 0; i < 2; i++) {
    const next = id.replace(DATE_SUFFIX, "");
    if (next === id) break;
    id = next;
  }
  return id.replace(/[-_.\s]/g, "");
}

function isRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function sanitizeRates(source: Record<string, unknown>): ModelCostRates | undefined {
  const { input, output, cacheRead, cacheWrite } = source;
  // 四个费率都是必填（pi 的 ModelCostSchema 要求）—— 缺一个就整份不采用，
  // 宁可不给价格，也不给一份半截的。
  if (!isRate(input) || !isRate(output) || !isRate(cacheRead) || !isRate(cacheWrite)) {
    return undefined;
  }
  return { input, output, cacheRead, cacheWrite };
}

function sanitizeTier(raw: unknown): ModelCostTier | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const source = raw as Record<string, unknown>;
  const rates = sanitizeRates(source);
  const above = source["inputTokensAbove"];
  if (!rates || !isRate(above) || above <= 0) return undefined;
  return { inputTokensAbove: above, ...rates };
}

/**
 * 把目录里的 cost 洗成能安全写进 `models.json` 的形状。
 *
 * 只白名单 copy 已知字段：运行时模型对象的 `cost` 可能带 `total` / `totalFromProvider`
 * 这类「本次请求实际花了多少」的字段，写进配置文件会被 pi 当成价格读。
 * 阶梯价（`tiers`）只要有一条不合法就**整份不采用** —— 悄悄丢掉阶梯会把
 * 长上下文的价算低。
 */
function sanitizeCost(raw: unknown): ModelCost | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const source = raw as Record<string, unknown>;
  const rates = sanitizeRates(source);
  if (!rates) return undefined;

  const cost: ModelCost = { ...rates };
  const imageOutput = source["imageOutput"];
  if (isRate(imageOutput)) cost.imageOutput = imageOutput;

  const tiers = source["tiers"];
  if (tiers !== undefined) {
    if (!Array.isArray(tiers) || tiers.length === 0) return undefined;
    const cleaned: ModelCostTier[] = [];
    for (const tier of tiers) {
      const hit = sanitizeTier(tier);
      if (!hit) return undefined;
      cleaned.push(hit);
    }
    cost.tiers = cleaned;
  }
  return cost;
}

type CatalogEntry = {
  contextWindow: number;
  maxTokens: number;
  cost?: ModelCost;
  /** 用来判「多条命中是否完全一致」；没有价格 = 空串。 */
  costKey: string;
};

let catalogIndex: Map<string, CatalogEntry[]> | undefined;

/** 建索引：归一化 id → 所有同名条目（内置目录是包里的静态数据，进程内建一次就够）。 */
function buildIndex(): Map<string, CatalogEntry[]> {
  const map = new Map<string, CatalogEntry[]>();
  for (const provider of getBuiltinProviders()) {
    let models: unknown[];
    try {
      models = getAllBuiltinModels(provider) as unknown[];
    } catch {
      continue; // 某个提供商构造失败不该拖垮整张表
    }
    for (const raw of models) {
      const model = raw as {
        type?: unknown;
        id?: unknown;
        contextWindow?: unknown;
        maxTokens?: unknown;
        cost?: unknown;
      };
      // 只要对话模型（目录里还有 image / classifier）。
      if (model.type !== "chat" || typeof model.id !== "string" || model.id === "") continue;
      const { contextWindow, maxTokens } = model;
      if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
        continue;
      }
      if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens <= 0) {
        continue;
      }
      const cost = sanitizeCost(model.cost);
      const entry: CatalogEntry = {
        contextWindow,
        maxTokens,
        ...(cost ? { cost } : {}),
        costKey: cost ? JSON.stringify(cost) : "",
      };
      const key = normalizeModelId(model.id);
      const list = map.get(key);
      if (list) list.push(entry);
      else map.set(key, [entry]);
    }
  }
  return map;
}

/**
 * 查一个模型 id 的规格。
 *
 * 命中唯一（多条但规格完全一致也算）→ 目录值；否则 → 1M / 128K、不给价格。
 */
export function resolveModelSpec(modelId: string): ModelSpec {
  catalogIndex ??= buildIndex();
  const hits = catalogIndex.get(normalizeModelId(modelId));
  const first = hits?.[0];
  if (first) {
    const unanimous = (hits ?? []).every(
      (hit) =>
        hit.contextWindow === first.contextWindow &&
        hit.maxTokens === first.maxTokens &&
        hit.costKey === first.costKey,
    );
    if (unanimous) {
      return {
        contextWindow: first.contextWindow,
        maxTokens: first.maxTokens,
        ...(first.cost ? { cost: first.cost } : {}),
        source: "catalog",
      };
    }
  }
  return {
    contextWindow: FALLBACK_CONTEXT_WINDOW,
    maxTokens: FALLBACK_MAX_TOKENS,
    source: "default",
  };
}

/** `models.json` 里一条自定义模型条目（带规格）。 */
export type ModelEntryWithSpec = {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  cost?: ModelCost;
};

/** 给自定义端点造一条模型条目：id / name 保持原样，规格按 `resolveModelSpec` 填。 */
export function buildModelEntry(modelId: string): ModelEntryWithSpec {
  const spec = resolveModelSpec(modelId);
  return {
    id: modelId,
    name: modelId,
    contextWindow: spec.contextWindow,
    maxTokens: spec.maxTokens,
    ...(spec.cost ? { cost: spec.cost } : {}),
  };
}
