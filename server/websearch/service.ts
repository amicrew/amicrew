/**
 * 联网搜索服务 —— 选服务商、回退、暴露给工具与 RPC 的统一入口。
 *
 * 选服务商顺序：
 *   1. 调用方显式指定 `provider`（必须已启用且有 key，否则报错）
 *   2. 配置的 `defaultProvider`
 *   3. 第一个可用的服务商
 * 默认服务商失败且还有别的可用服务商 → 自动回退一次（结果里 `provider` 标出走的哪家）。
 */
import {
  WEBSEARCH_PROVIDERS,
  isProviderUsable,
  loadWebsearchConfig,
  requiresApiKey,
  type WebsearchConfig,
  type WebsearchProviderId,
} from "./config.ts";
import {
  ADAPTERS,
  WebsearchError,
  type FetchOutput,
  type ProviderCallOptions,
  type SearchOutput,
} from "./providers.ts";

export type WebsearchOutcome<TOut> = TOut & {
  /** 默认服务商失败后换了一家时，这里是补救原因。 */
  fallbackReason?: string;
};

export type WebsearchServiceOptions = {
  /** 测试注入；缺省每次读取 `~/.amicrew/websearch.json`。 */
  loadConfig?: () => WebsearchConfig;
};

export class WebsearchService {
  #loadConfig: () => WebsearchConfig;

  constructor(opts: WebsearchServiceOptions = {}) {
    this.#loadConfig = opts.loadConfig ?? loadWebsearchConfig;
  }

  /** 当前配置（读盘）。 */
  config(): WebsearchConfig {
    return this.#loadConfig();
  }

  /**
   * 候选服务商序列（按顺序试）。
   * 显式指定时只有那一家；否则「默认 → 其它可用」。
   */
  #candidates(cfg: WebsearchConfig, requested?: string): WebsearchProviderId[] {
    if (requested !== undefined && requested !== "") {
      if (!(WEBSEARCH_PROVIDERS as readonly string[]).includes(requested)) {
        throw new WebsearchError(`未知的搜索服务商：${requested}（可选：${WEBSEARCH_PROVIDERS.join(" / ")}）`);
      }
      const id = requested as WebsearchProviderId;
      if (!isProviderUsable(cfg, id)) {
        throw new WebsearchError(
          requiresApiKey(id)
            ? `服务商「${id}」未启用或未配置 API Key（到 配置 › 联网搜索 里设置）`
            : `服务商「${id}」未启用（到 配置 › 联网搜索 里开启）`,
        );
      }
      return [id];
    }
    const usable = WEBSEARCH_PROVIDERS.filter((id) => isProviderUsable(cfg, id));
    if (usable.length === 0) {
      throw new WebsearchError(
        "没有可用的搜索服务商：到 配置 › 联网搜索 里启用 exa 或 deepseek",
      );
    }
    const def = cfg.defaultProvider;
    if (def && usable.includes(def)) {
      return [def, ...usable.filter((id) => id !== def)];
    }
    return usable;
  }

  async search(
    query: string,
    opts: ProviderCallOptions & { provider?: string } = {},
  ): Promise<WebsearchOutcome<SearchOutput>> {
    const q = query.trim();
    if (!q) throw new WebsearchError("query 不能为空");
    const reasons: string[] = [];
    const cfg = this.#loadConfig();
    const candidates = this.#candidates(cfg, opts.provider);
    let lastErr: unknown;
    for (let i = 0; i < candidates.length; i++) {
      const id = candidates[i]!;
      try {
        const out = await ADAPTERS[id].search(cfg.providers[id], q, opts);
        return i === 0 ? out : { ...out, fallbackReason: reasons.join("；") };
      } catch (err) {
        lastErr = err;
        reasons.push(`${id}: ${errText(err)}`);
      }
    }
    if (candidates.length > 1) {
      throw new WebsearchError(`搜索失败（${candidates.join(" / ")} 都试过）：${reasons.join("；")}`);
    }
    throw lastErr instanceof Error ? lastErr : new WebsearchError(String(lastErr));
  }

  async fetch(
    url: string,
    opts: ProviderCallOptions & { provider?: string } = {},
  ): Promise<WebsearchOutcome<FetchOutput>> {
    const u = url.trim();
    if (!/^https?:\/\//i.test(u)) throw new WebsearchError("url 必须是 http:// 或 https:// 开头的地址");
    const cfg = this.#loadConfig();
    const candidates = this.#candidates(cfg, opts.provider);
    const reasons: string[] = [];
    let lastErr: unknown;
    for (let i = 0; i < candidates.length; i++) {
      const id = candidates[i]!;
      try {
        const out = await ADAPTERS[id].fetch(cfg.providers[id], u, opts);
        return i === 0 ? out : { ...out, fallbackReason: reasons.join("；") };
      } catch (err) {
        lastErr = err;
        reasons.push(`${id}: ${errText(err)}`);
      }
    }
    if (candidates.length > 1) {
      throw new WebsearchError(`抓取失败（${candidates.join(" / ")} 都试过）：${reasons.join("；")}`);
    }
    throw lastErr instanceof Error ? lastErr : new WebsearchError(String(lastErr));
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
