/**
 * 联网搜索工具 —— `amicrew_websearch`。
 *
 * 两个动作：
 *   search：搜网页，返回 [{title, url, snippet, date?, content?}]；`withContent:true` 时顺带带回正文
 *   fetch ：读一个网页的正文（标题 + Markdown）
 *
 * 注册范围：所有 Bot（不分主 / 普通）。**没有可用服务商时不注册**（不白占上下文）。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { WebsearchService } from "./service.ts";

export type WebsearchToolOptions = {
  service: WebsearchService;
  /** 每次建会话时判一次：没有可用服务商就别注册。 */
  enabled?: () => boolean;
};

const ACTIONS = ["search", "fetch"] as const;

const WEBSEARCH_TOOL_PARAMS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [...ACTIONS],
      description: "search=搜网页；fetch=抓取一个网页的正文（Markdown）。",
    },
    query: {
      type: "string",
      description:
        "search 用：搜索词。支持 `site:` / `-site:` / 引号精确短语 等（deepseek）；exa 是语义检索，" +
        "写自然语言需求更对味。",
    },
    url: {
      type: "string",
      description: "fetch 用：要读的网页地址（http:// 或 https://）。",
    },
    count: {
      type: "number",
      description: "search 用：返回条数（1–20，缺省用配置里的值）。",
    },
    withContent: {
      type: "boolean",
      description: "search 用：true = 搜索结果顺带带回页面正文（token 会多不少，只在确实需要时开）。",
    },
    provider: {
      type: "string",
      enum: ["deepseek", "exa"],
      description:
        "可选：临时指定服务商（不填用默认）。精确关键词 / site: 用 deepseek；模糊语义 / 找同类页面用 exa。",
    },
  },
  required: ["action"],
} as const;

export function createWebsearchTool(opts: WebsearchToolOptions): ToolDefinition {
  return {
    name: "amicrew_websearch",
    label: "联网搜索",
    description:
      "联网搜索与读网页。action=search 搜网页（返回标题 / 链接 / 摘要，可带正文）；" +
      "action=fetch 读一个网页的正文。服务商在 配置 › 联网搜索 里配置（deepseek：关键词；exa：语义）。",
    promptSnippet: "amicrew_websearch：联网搜索（search）与读网页正文（fetch）",
    parameters: WEBSEARCH_TOOL_PARAMS as never,
    async execute(_toolCallId: string, params: unknown) {
      const args = (params ?? {}) as Record<string, unknown>;
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (!(ACTIONS as readonly string[]).includes(action)) {
        return errorResult(`action 必须是以下之一：${ACTIONS.join(" / ")}`);
      }
      const provider = typeof args.provider === "string" && args.provider.trim() ? args.provider.trim() : undefined;
      const count = typeof args.count === "number" ? args.count : undefined;
      const withContent = args.withContent === true;

      try {
        if (action === "search") {
          const query = typeof args.query === "string" ? args.query : "";
          if (!query.trim()) return errorResult("search 需要 query");
          const out = await opts.service.search(query, {
            ...(provider ? { provider } : {}),
            ...(count !== undefined ? { count } : {}),
            withContent,
          });
          return okResult({ ok: true, ...out });
        }
        const url = typeof args.url === "string" ? args.url : "";
        if (!url.trim()) return errorResult("fetch 需要 url");
        const out = await opts.service.fetch(url, provider ? { provider } : {});
        return okResult({ ok: true, ...out });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

function okResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: `错误：${message}` }],
    details: { ok: false, error: message },
    isError: true,
  };
}
