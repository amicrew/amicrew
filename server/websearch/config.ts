/**
 * 联网搜索配置（`~/.amicrew/websearch.json`，权限 0600）。
 *
 * 只支持内置的两家服务商：`deepseek`（关键词搜索，支持 site: 等运算符）与
 * `exa`（语义检索）。**不做自定义服务商模板** —— 接第三家的正确方式是加一个
 * 适配器函数（见 `providers.ts`），而不是让用户写字段映射。
 *
 * 文件形状：
 * ```json
 * {
 *   "defaultProvider": "deepseek",
 *   "providers": {
 *     "deepseek": { "enabled": true, "apiKey": "sk-...", "baseUrl": "", "maxResults": 5 },
 *     "exa":      { "enabled": true, "apiKey": "...",    "baseUrl": "", "maxResults": 5 }
 *   }
 * }
 * ```
 * `baseUrl` 留空 = 官方地址（可填代理 / 中转）。
 * apiKey 只在服务端读写，**永不下发前端**（RPC 视图只给 `hasKey`）。
 */
import { paths, readJsonFile, writeJsonFile } from "../paths.ts";

export type WebsearchProviderId = "deepseek" | "exa";
/** 顺序即「自动」时的优先级：exa 在前（免费通道无需 Key，开箱即用）。 */
export const WEBSEARCH_PROVIDERS: readonly WebsearchProviderId[] = ["exa", "deepseek"];

export type WebsearchProviderConfig = {
  enabled: boolean;
  apiKey: string;
  /** 留空 = 用官方地址。 */
  baseUrl: string;
  /** 默认返回条数（1–20）。 */
  maxResults: number;
};

export type WebsearchConfig = {
  /** 默认服务商；空串 = 自动（第一个可用的）。 */
  defaultProvider: WebsearchProviderId | "";
  providers: Record<WebsearchProviderId, WebsearchProviderConfig>;
};

export const DEFAULT_MAX_RESULTS = 5;
export const MAX_RESULTS_RANGE = { min: 1, max: 20 } as const;

/**
 * exa 默认启用：不填 API Key 也能用官方免费通道（`mcp.exa.ai`，并发受限）。
 * deepseek 必须自己填 Key，所以默认不启用。
 */
export const DEFAULT_CONFIG: WebsearchConfig = {
  defaultProvider: "",
  providers: {
    deepseek: { enabled: false, apiKey: "", baseUrl: "", maxResults: DEFAULT_MAX_RESULTS },
    exa: { enabled: true, apiKey: "", baseUrl: "", maxResults: DEFAULT_MAX_RESULTS },
  },
};

/** 该服务商是否**必须**填 API Key 才能用（exa 有免费通道，可以不填）。 */
export function requiresApiKey(id: WebsearchProviderId): boolean {
  return id !== "exa";
}

export function isWebsearchProviderId(v: unknown): v is WebsearchProviderId {
  return typeof v === "string" && (WEBSEARCH_PROVIDERS as readonly string[]).includes(v);
}

function normalizeProvider(raw: unknown, fallback: WebsearchProviderConfig): WebsearchProviderConfig {
  if (!raw || typeof raw !== "object") return { ...fallback };
  const r = raw as Record<string, unknown>;
  const n = Number(r.maxResults);
  const maxResults =
    Number.isFinite(n) && Number.isInteger(n) && n >= MAX_RESULTS_RANGE.min && n <= MAX_RESULTS_RANGE.max
      ? n
      : fallback.maxResults;
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : fallback.enabled,
    apiKey: typeof r.apiKey === "string" ? r.apiKey.trim() : fallback.apiKey,
    baseUrl: typeof r.baseUrl === "string" ? r.baseUrl.trim().replace(/\/+$/, "") : fallback.baseUrl,
    maxResults,
  };
}

/** 宽松归一化：文件坏值一律退回默认（这个文件每次工具调用都读）。 */
export function normalizeWebsearchConfig(raw: Record<string, unknown> = {}): WebsearchConfig {
  const providers = (raw.providers && typeof raw.providers === "object"
    ? raw.providers
    : {}) as Record<string, unknown>;
  return {
    defaultProvider: isWebsearchProviderId(raw.defaultProvider) ? raw.defaultProvider : "",
    providers: {
      deepseek: normalizeProvider(providers.deepseek, DEFAULT_CONFIG.providers.deepseek),
      exa: normalizeProvider(providers.exa, DEFAULT_CONFIG.providers.exa),
    },
  };
}

export function loadWebsearchConfig(): WebsearchConfig {
  let raw: Record<string, unknown> = {};
  try {
    raw = readJsonFile<Record<string, unknown>>(paths.websearchFile) ?? {};
  } catch {
    raw = {};
  }
  return normalizeWebsearchConfig(raw && typeof raw === "object" ? raw : {});
}

/** 某服务商是否可用（启用，且要么不需要 Key、要么填了 Key）。 */
export function isProviderUsable(cfg: WebsearchConfig, id: WebsearchProviderId): boolean {
  const p = cfg.providers[id];
  if (!p.enabled) return false;
  return requiresApiKey(id) ? p.apiKey.trim() !== "" : true;
}

/** 是否至少有一家可用（决定注册不注册 `amicrew_websearch` 工具）。 */
export function isAnyProviderUsable(cfg: WebsearchConfig): boolean {
  return WEBSEARCH_PROVIDERS.some((id) => isProviderUsable(cfg, id));
}

export class WebsearchConfigError extends Error {}

/**
 * 写配置（只写 patch 里出现的字段）。严格校验：非法值抛 {@link WebsearchConfigError}、不落盘。
 *
 * `apiKey` 语义：`undefined` / 空串 = 保留原值（前端不回显密钥）；`null` = 清空。
 */
export function saveWebsearchConfig(patch: Record<string, unknown>): WebsearchConfig {
  const next = loadWebsearchConfig();

  if ("defaultProvider" in patch) {
    const v = patch.defaultProvider;
    if (v === "" || v === null) next.defaultProvider = "";
    else if (isWebsearchProviderId(v)) next.defaultProvider = v;
    else throw new WebsearchConfigError(`未知的服务商：${String(v)}`);
  }

  const providersPatch = patch.providers;
  if (providersPatch !== undefined) {
    if (!providersPatch || typeof providersPatch !== "object" || Array.isArray(providersPatch)) {
      throw new WebsearchConfigError("providers 必须是对象");
    }
    for (const [id, raw] of Object.entries(providersPatch as Record<string, unknown>)) {
      if (!isWebsearchProviderId(id)) throw new WebsearchConfigError(`未知的服务商：${id}`);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new WebsearchConfigError(`providers.${id} 必须是对象`);
      }
      const r = raw as Record<string, unknown>;
      const cur = next.providers[id];

      if ("enabled" in r) {
        if (typeof r.enabled !== "boolean") throw new WebsearchConfigError(`providers.${id}.enabled 必须是布尔值`);
        cur.enabled = r.enabled;
      }
      if ("apiKey" in r) {
        const v = r.apiKey;
        if (v === null) cur.apiKey = "";
        else if (typeof v === "string") {
          if (v.trim() !== "") cur.apiKey = v.trim();
        } else throw new WebsearchConfigError(`providers.${id}.apiKey 必须是字符串或 null`);
      }
      if ("baseUrl" in r) {
        const v = r.baseUrl;
        if (v === null || v === "") cur.baseUrl = "";
        else if (typeof v === "string") {
          const trimmed = v.trim().replace(/\/+$/, "");
          if (trimmed !== "" && !/^https?:\/\//i.test(trimmed)) {
            throw new WebsearchConfigError(`providers.${id}.baseUrl 必须以 http:// 或 https:// 开头`);
          }
          cur.baseUrl = trimmed;
        } else throw new WebsearchConfigError(`providers.${id}.baseUrl 必须是字符串`);
      }
      if ("maxResults" in r) {
        const n = Number(r.maxResults);
        if (!Number.isInteger(n) || n < MAX_RESULTS_RANGE.min || n > MAX_RESULTS_RANGE.max) {
          throw new WebsearchConfigError(
            `providers.${id}.maxResults 必须是 ${MAX_RESULTS_RANGE.min}–${MAX_RESULTS_RANGE.max} 的整数`,
          );
        }
        cur.maxResults = n;
      }
    }
  }

  writeJsonFile(paths.websearchFile, next, 0o600);
  return next;
}
