/**
 * 「添加提供商」卡片视图：把同一产品的区域 / 套餐变体合并成一张卡（6 张合并卡），
 * 并按「常用 / 更多提供商」两档展示。只作用于展示与接入面板，不改后端目录与落盘的 provider id。
 */

export type CardProvider = {
  id: string;
  name: string;
  keyName?: string;
  modelCount: number;
  configured: boolean;
};

export type VariantGroup = {
  key: string;
  label: string;
  options: { value: string; label: string }[];
  /** 仅当当前维度值等于指定值时显示（如小米 Token Plan 的区域切换） */
  showWhen?: { key: string; equals: string };
};

export type VariantSpec = {
  providerId: string;
  /** 切换项完整名称（如「月之暗面 Kimi For Coding（Coding 套餐）」），也参与搜索 */
  label: string;
  dims: Record<string, string>;
};

type MergedSpec = {
  key: string;
  title: string;
  subtitle: string;
  groups: VariantGroup[];
  variants: VariantSpec[];
  defaultDims: Record<string, string>;
  keywords: string;
};

export type ProviderCard<P extends CardProvider = CardProvider> = {
  key: string;
  title: string;
  subtitle?: string;
  merged: boolean;
  groups: VariantGroup[];
  variants: VariantSpec[];
  defaultDims: Record<string, string>;
  /** 目录里实际存在的成员提供商 */
  providers: P[];
  /** 尚未接入的成员提供商 */
  availableProviders: P[];
  modelCount: number;
  searchText: string;
};

const MERGED_SPECS: MergedSpec[] = [
  {
    key: "kimi",
    title: "月之暗面 Kimi",
    subtitle: "国内 / 国际 / Coding 套餐",
    groups: [
      {
        key: "v",
        label: "版本",
        options: [
          { value: "moonshotai-cn", label: "国内" },
          { value: "moonshotai", label: "国际" },
          { value: "kimi-coding", label: "月之暗面 Kimi For Coding（Coding 套餐）" },
        ],
      },
    ],
    variants: [
      { providerId: "moonshotai-cn", label: "月之暗面 Kimi 国内", dims: { v: "moonshotai-cn" } },
      { providerId: "moonshotai", label: "月之暗面 Kimi 国际", dims: { v: "moonshotai" } },
      {
        providerId: "kimi-coding",
        label: "月之暗面 Kimi For Coding（Coding 套餐）",
        dims: { v: "kimi-coding" },
      },
    ],
    defaultDims: { v: "moonshotai-cn" },
    keywords: "kimi moonshot 月之暗面 套餐 coding",
  },
  {
    key: "glm",
    title: "智谱 GLM",
    subtitle: "按量 / Coding 套餐",
    groups: [
      {
        key: "v",
        label: "计费",
        options: [
          { value: "zai", label: "按量" },
          { value: "zai-coding-cn", label: "智谱 GLM Coding（Coding 套餐）" },
        ],
      },
    ],
    variants: [
      { providerId: "zai", label: "智谱 GLM 按量", dims: { v: "zai" } },
      { providerId: "zai-coding-cn", label: "智谱 GLM Coding（Coding 套餐）", dims: { v: "zai-coding-cn" } },
    ],
    defaultDims: { v: "zai" },
    keywords: "glm zai 智谱 智谱清言 套餐 coding bigmodel",
  },
  {
    key: "minimax",
    title: "MiniMax",
    subtitle: "国内 / 国际",
    groups: [
      {
        key: "v",
        label: "区域",
        options: [
          { value: "minimax-cn", label: "国内" },
          { value: "minimax", label: "国际" },
        ],
      },
    ],
    variants: [
      { providerId: "minimax-cn", label: "MiniMax 国内", dims: { v: "minimax-cn" } },
      { providerId: "minimax", label: "MiniMax 国际", dims: { v: "minimax" } },
    ],
    defaultDims: { v: "minimax-cn" },
    keywords: "minimax 海螺",
  },
  {
    key: "qwen-plan",
    title: "阿里 Qwen Token Plan",
    subtitle: "Team / Individual · 国内 / 国际",
    groups: [
      {
        key: "plan",
        label: "套餐",
        options: [
          { value: "team", label: "Team" },
          { value: "individual", label: "Individual" },
        ],
      },
      {
        key: "region",
        label: "区域",
        options: [
          { value: "cn", label: "国内" },
          { value: "intl", label: "国际" },
        ],
      },
    ],
    variants: [
      { providerId: "qwen-token-plan-cn", label: "阿里 Qwen Token Plan Team 国内", dims: { plan: "team", region: "cn" } },
      { providerId: "qwen-token-plan", label: "阿里 Qwen Token Plan Team 国际", dims: { plan: "team", region: "intl" } },
      {
        providerId: "qwen-token-plan-individual-cn",
        label: "阿里 Qwen Token Plan Individual 国内",
        dims: { plan: "individual", region: "cn" },
      },
      {
        providerId: "qwen-token-plan-individual",
        label: "阿里 Qwen Token Plan Individual 国际",
        dims: { plan: "individual", region: "intl" },
      },
    ],
    defaultDims: { plan: "team", region: "cn" },
    keywords: "qwen 千问 通义 阿里 aliyun dashscope token plan 套餐",
  },
  {
    key: "xiaomi",
    title: "小米 MiMo",
    subtitle: "按量 / Token Plan",
    groups: [
      {
        key: "mode",
        label: "方式",
        options: [
          { value: "payg", label: "按量" },
          { value: "token", label: "Token Plan" },
        ],
      },
      {
        key: "region",
        label: "区域",
        options: [
          { value: "cn", label: "国内" },
          { value: "sgp", label: "新加坡" },
          { value: "ams", label: "欧洲" },
        ],
        showWhen: { key: "mode", equals: "token" },
      },
    ],
    variants: [
      { providerId: "xiaomi", label: "小米 MiMo 按量", dims: { mode: "payg" } },
      { providerId: "xiaomi-token-plan-cn", label: "小米 MiMo Token Plan 国内", dims: { mode: "token", region: "cn" } },
      { providerId: "xiaomi-token-plan-sgp", label: "小米 MiMo Token Plan 新加坡", dims: { mode: "token", region: "sgp" } },
      { providerId: "xiaomi-token-plan-ams", label: "小米 MiMo Token Plan 欧洲", dims: { mode: "token", region: "ams" } },
    ],
    defaultDims: { mode: "payg", region: "cn" },
    keywords: "xiaomi mimo 小米",
  },
  {
    key: "opencode",
    title: "OpenCode",
    subtitle: "标准（Zen） / Go",
    groups: [
      {
        key: "v",
        label: "版本",
        options: [
          { value: "opencode", label: "标准（Zen）" },
          { value: "opencode-go", label: "Go" },
        ],
      },
    ],
    variants: [
      { providerId: "opencode", label: "OpenCode 标准（Zen）", dims: { v: "opencode" } },
      { providerId: "opencode-go", label: "OpenCode Go", dims: { v: "opencode-go" } },
    ],
    defaultDims: { v: "opencode" },
    keywords: "opencode zen go",
  },
];

/** 常用 12 项（按方案顺序；前 6 个合并卡 + DeepSeek 在最前，其余按列表）。 */
const COMMON_ORDER = [
  "deepseek",
  "kimi",
  "glm",
  "minimax",
  "qwen-plan",
  "xiaomi",
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "xai",
  "opencode",
] as const;

function buildCard<P extends CardProvider>(spec: MergedSpec, providers: P[]): ProviderCard<P> | undefined {
  const byId = new Map(providers.map((p) => [p.id, p]));
  const members = spec.variants.map((v) => byId.get(v.providerId)).filter((p): p is P => !!p);
  if (members.length === 0) return undefined;
  // 目录里暂时不存在的成员从 variants 中剔除，避免选中一个不存在的 id。
  const variants = spec.variants.filter((v) => byId.has(v.providerId));
  const availableProviders = members.filter((p) => !p.configured) as P[];
  const groups = spec.groups
    .map((g) => ({ ...g, options: g.options.filter((o) => variants.some((v) => v.dims[g.key] === o.value)) }))
    .filter((g) => g.options.length > 0);

  // 补全默认维度里缺失的分组值（例如小米默认按量不带 region，取区域组第一项 cn）。
  const defaultDims = { ...spec.defaultDims };
  for (const g of groups) {
    if (defaultDims[g.key] === undefined && g.options[0]) defaultDims[g.key] = g.options[0].value;
  }

  const searchText = [
    spec.title,
    spec.subtitle,
    spec.key,
    spec.keywords,
    ...groups.flatMap((g) => g.options.map((o) => o.label)),
    ...spec.variants.flatMap((v) => [v.providerId, v.label]),
    ...members.map((p) => p.name),
  ]
    .join(" ")
    .toLowerCase();

  return {
    key: spec.key,
    title: spec.title,
    subtitle: spec.subtitle,
    merged: true,
    groups,
    variants,
    defaultDims,
    providers: members,
    availableProviders,
    modelCount: availableProviders.reduce((sum, p) => sum + p.modelCount, 0),
    searchText,
  };
}

function buildSingleCard<P extends CardProvider>(p: P): ProviderCard<P> {
  return {
    key: p.id,
    title: p.name,
    merged: false,
    groups: [],
    variants: [{ providerId: p.id, label: p.name, dims: { v: p.id } }],
    defaultDims: { v: p.id },
    providers: [p],
    availableProviders: p.configured ? [] : [p],
    modelCount: p.modelCount,
    searchText: `${p.id} ${p.name}`.toLowerCase(),
  };
}

/** 生成全部卡片（含全部成员已配置的卡，调用方按需过滤）。 */
export function buildProviderCards<P extends CardProvider>(providers: P[]): ProviderCard<P>[] {
  const mergedByKey = new Map<string, ProviderCard<P>>();
  for (const spec of MERGED_SPECS) {
    const card = buildCard(spec, providers);
    if (card) mergedByKey.set(spec.key, card);
  }

  const consumedIds = new Set(MERGED_SPECS.flatMap((s) => s.variants.map((v) => v.providerId)));
  const singles = providers.filter((p) => !consumedIds.has(p.id)).map(buildSingleCard);
  return [...singles, ...mergedByKey.values()];
}

export function isCommonCard(card: ProviderCard): boolean {
  return (COMMON_ORDER as readonly string[]).includes(card.key);
}

/** 按可用状态与搜索词挑出要展示的卡片：搜索时合并成一档（避免「更多」折叠藏掉结果）。 */
export function selectProviderCards<P extends CardProvider>(
  cards: ProviderCard<P>[],
  query: string,
): { common: ProviderCard<P>[]; more: ProviderCard<P>[]; searchResults: ProviderCard<P>[]; total: number } {
  const available = cards.filter((c) => c.availableProviders.length > 0);
  const q = query.trim().toLowerCase();
  const searchResults = q ? available.filter((c) => c.searchText.includes(q)) : [];
  const rank = new Map<string, number>(COMMON_ORDER.map((k, i) => [k, i]));
  const common = available
    .filter(isCommonCard)
    .sort((a, b) => (rank.get(a.key) ?? 99) - (rank.get(b.key) ?? 99));
  const more = available
    .filter((c) => !isCommonCard(c))
    .sort((a, b) => (a.title.toLowerCase() < b.title.toLowerCase() ? -1 : a.title.toLowerCase() > b.title.toLowerCase() ? 1 : 0));
  return { common, more, searchResults, total: available.length };
}

export function findCardByProvider<P extends CardProvider>(cards: ProviderCard<P>[], providerId: string | undefined): ProviderCard<P> | undefined {
  if (!providerId) return undefined;
  return cards.find((c) => c.providers.some((p) => p.id === providerId));
}

/** 一组维度值对应的实际提供商 id：匹配变体声明的所有维度（忽略变体不关心的维度，如按量的小米不看 region）。 */
export function variantForDims(card: ProviderCard, dims: Record<string, string>): VariantSpec | undefined {
  return card.variants.find((v) => Object.entries(v.dims).every(([k, val]) => dims[k] === val));
}

/** 打开卡片时选中的默认变体：优先默认维度对应的未配置项，否则第一个未配置成员。 */
export function initialVariant<P extends CardProvider>(card: ProviderCard<P>): { provider: P; dims: Record<string, string> } {
  const def = variantForDims(card, card.defaultDims);
  const provider =
    card.availableProviders.find((p) => p.id === def?.providerId) ?? card.availableProviders[0]!;
  return { provider, dims: { ...card.defaultDims, ...(card.variants.find((v) => v.providerId === provider.id)?.dims ?? {}) } };
}

export function visibleGroups(card: ProviderCard, dims: Record<string, string>): VariantGroup[] {
  return card.groups.filter((g) => !g.showWhen || dims[g.showWhen.key] === g.showWhen.equals);
}

/** 某个切换选项在当前其它维度下的落点（判断选中态与是否因已配置而禁用）。 */
export function optionTarget(
  card: ProviderCard,
  dims: Record<string, string>,
  groupKey: string,
  value: string,
): { dims: Record<string, string>; variant?: VariantSpec } {
  const nextDims = { ...dims, [groupKey]: value };
  return { dims: nextDims, variant: variantForDims(card, nextDims) };
}
