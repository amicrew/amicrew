/**
 * 联网搜索的两家适配器：DeepSeek Search/Fetch 与 Exa Search/Contents。
 *
 * 统一形状：
 *   search → { provider, query, results: [{ title, url, snippet, date?, content? }] }
 *   fetch  → { provider, url, title, content }
 *
 * 接第三家厂商：在 {@link ADAPTERS} 里加一个适配器 —— 不要做「用户自定义请求模板」。
 *
 * API 形状（2026-12 文档）：
 *   DeepSeek  POST {base}/v1/tools/search  { query, count, need_content }  → { results:[{title,url,snippet,summary,content,date}] }
 *             POST {base}/v1/tools/fetch   { url }                        → { title, content }
 *             Authorization: Bearer <key>
 *   Exa       POST {base}/search           { query, numResults, contents:{text,total} } → { results:[{title,url,text,publishedDate,author}] }
 *             POST {base}/contents         { urls:[url], text:true }              → { results:[{title,url,text}] }
 *             x-api-key: <key>
 */
import type { WebsearchProviderConfig, WebsearchProviderId } from "./config.ts";

export type SearchResult = {
  title: string;
  url: string;
  /** 一两句摘要（给模型看的）。 */
  snippet: string;
  date?: string;
  /** 仅 `withContent` 时才有：页面正文（可能被截断）。 */
  content?: string;
};

export type SearchOutput = {
  provider: WebsearchProviderId;
  query: string;
  results: SearchResult[];
};

export type FetchOutput = {
  provider: WebsearchProviderId;
  url: string;
  title: string;
  content: string;
};

export type ProviderCallOptions = {
  /** 期望返回条数（缺省用配置里的 maxResults）。 */
  count?: number;
  /** 搜索时是否顺便带回正文。 */
  withContent?: boolean;
  signal?: AbortSignal;
};

/** 正文回传给模型的上限（字符）—— 再长也只是白烧上下文。 */
export const CONTENT_LIMIT = 8000;

export class WebsearchError extends Error {
  /** HTTP 状态（有的话）。 */
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "WebsearchError";
    if (status !== undefined) this.status = status;
  }
}

export const DEFAULT_BASE_URL: Record<WebsearchProviderId, string> = {
  deepseek: "https://api.deepseek.com",
  exa: "https://api.exa.ai",
};

export const REQUEST_TIMEOUT_MS = 25_000;

function baseOf(id: WebsearchProviderId, cfg: WebsearchProviderConfig): string {
  return (cfg.baseUrl || DEFAULT_BASE_URL[id]).replace(/\/+$/, "");
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n[已截断，原文 ${text.length} 字符]`;
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: combined,
    });
  } catch (err) {
    const name = (err as Error)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new WebsearchError(`请求超时（${REQUEST_TIMEOUT_MS / 1000}s）：${url}`);
    }
    throw new WebsearchError(`请求失败：${(err as Error)?.message ?? String(err)}`);
  }
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const errObj = parsed.error as Record<string, unknown> | string | undefined;
      if (typeof errObj === "string") detail = errObj;
      else if (errObj && typeof errObj.message === "string") detail = errObj.message;
      else if (typeof parsed.message === "string") detail = parsed.message;
    } catch {
      /* 保持原文片段 */
    }
    throw new WebsearchError(`HTTP ${res.status}：${detail}`, res.status);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new WebsearchError(`响应不是 JSON：${text.slice(0, 200)}`);
  }
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function clampCount(n: number | undefined, fallback: number): number {
  const v = n ?? fallback;
  if (!Number.isFinite(v)) return fallback;
  return Math.max(1, Math.min(50, Math.round(v)));
}

// ── DeepSeek ────────────────────────────────────────────────────────────

async function deepseekSearch(
  cfg: WebsearchProviderConfig,
  query: string,
  opts: ProviderCallOptions,
): Promise<SearchOutput> {
  const count = clampCount(opts.count, cfg.maxResults);
  const data = (await postJson(
    `${baseOf("deepseek", cfg)}/v1/tools/search`,
    { Authorization: `Bearer ${cfg.apiKey}` },
    { query, count, ...(opts.withContent ? { need_content: true } : {}) },
    opts.signal,
  )) as { results?: unknown[] };
  const results: SearchResult[] = (data.results ?? []).map((raw) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const snippet = str(r.summary) || str(r.snippet);
    const out: SearchResult = {
      title: str(r.title),
      url: str(r.url),
      snippet: clip(snippet, 1200),
    };
    const date = str(r.date);
    if (date) out.date = date;
    const content = str(r.content);
    if (content) out.content = clip(content, CONTENT_LIMIT);
    return out;
  });
  return { provider: "deepseek", query, results };
}

async function deepseekFetch(
  cfg: WebsearchProviderConfig,
  url: string,
  opts: ProviderCallOptions,
): Promise<FetchOutput> {
  const data = (await postJson(
    `${baseOf("deepseek", cfg)}/v1/tools/fetch`,
    { Authorization: `Bearer ${cfg.apiKey}` },
    { url },
    opts.signal,
  )) as Record<string, unknown>;
  return {
    provider: "deepseek",
    url,
    title: str(data.title),
    content: clip(str(data.content), CONTENT_LIMIT),
  };
}

// ── Exa ─────────────────────────────────────────────────────────────────

async function exaSearch(
  cfg: WebsearchProviderConfig,
  query: string,
  opts: ProviderCallOptions,
): Promise<SearchOutput> {
  const count = clampCount(opts.count, cfg.maxResults);
  const body: Record<string, unknown> = {
    query,
    numResults: count,
    ...(opts.withContent ? { contents: { text: { maxCharacters: CONTENT_LIMIT } } } : {}),
  };
  const data = (await postJson(
    `${baseOf("exa", cfg)}/search`,
    { "x-api-key": cfg.apiKey },
    body,
    opts.signal,
  )) as { results?: unknown[] };
  const results: SearchResult[] = (data.results ?? []).map((raw) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const text = str(r.text);
    // Exa 没有独立 snippet 字段：拿 highlights 或 text 开头当摘要。
    const highlights = Array.isArray(r.highlights) ? (r.highlights as unknown[]) : [];
    const snippet = highlights.length
      ? highlights.map((h) => str(h)).filter(Boolean).join(" … ")
      : text;
    const out: SearchResult = {
      title: str(r.title),
      url: str(r.url),
      snippet: clip(snippet, 1200),
    };
    const date = str(r.publishedDate);
    if (date) out.date = date;
    if (text) out.content = clip(text, CONTENT_LIMIT);
    return out;
  });
  return { provider: "exa", query, results };
}

async function exaFetch(
  cfg: WebsearchProviderConfig,
  url: string,
  opts: ProviderCallOptions,
): Promise<FetchOutput> {
  const data = (await postJson(
    `${baseOf("exa", cfg)}/contents`,
    { "x-api-key": cfg.apiKey },
    { urls: [url], text: { maxCharacters: CONTENT_LIMIT } },
    opts.signal,
  )) as { results?: unknown[] };
  const r = ((data.results ?? [])[0] ?? {}) as Record<string, unknown>;
  return {
    provider: "exa",
    url,
    title: str(r.title),
    content: clip(str(r.text), CONTENT_LIMIT),
  };
}

// ── 适配器表 ────────────────────────────────────────────────────────────

export const ADAPTERS: Record<
  WebsearchProviderId,
  {
    search: (
      cfg: WebsearchProviderConfig,
      query: string,
      opts: ProviderCallOptions,
    ) => Promise<SearchOutput>;
    fetch: (
      cfg: WebsearchProviderConfig,
      url: string,
      opts: ProviderCallOptions,
    ) => Promise<FetchOutput>;
  }
> = {
  deepseek: { search: deepseekSearch, fetch: deepseekFetch },
  exa: { search: exaSearch, fetch: exaFetch },
};
