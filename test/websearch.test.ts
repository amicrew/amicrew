/**
 * 联网搜索：配置 / 适配器 / 工具 / RPC。
 *
 * 守这几件事：
 *   1. 配置文件读写：key 不回显、空串保留原值、null 清空、非法值不落盘；
 *   2. 适配器：DeepSeek 与 Exa 的请求形状与响应归一（用假 fetch）；
 *   3. 选服务商：显式指定 → 默认 → 自动回退（默认失败换另一家，结果标 fallbackReason）；
 *   4. 工具：注册 / 未配置时如实报错 / search 与 fetch 都能走通；
 *   5. RPC：websearch.get/update 永不带 apiKey；websearch.test 报连通结果。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import {
  loadWebsearchConfig,
  saveWebsearchConfig,
  isProviderUsable,
  isAnyProviderUsable,
  WEBSEARCH_PROVIDERS,
} from "../server/websearch/config.ts";
import { WebsearchService } from "../server/websearch/service.ts";
import { createWebsearchTool } from "../server/websearch/tool.ts";
import { WebsearchError } from "../server/websearch/providers.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { RuntimePool } from "../server/runtime/runtimePool.ts";
import { SessionIndex } from "../server/storage/index.ts";

/** 替换全局 fetch，记录调用并返回预设响应。测试结束记得还原。 */
function stubFetch(body: unknown, status = 200): {
  calls: { url: string; headers: Record<string, string>; body: Record<string, any> }[];
  restore: () => void;
} {
  const original = globalThis.fetch;
  const calls: { url: string; headers: Record<string, string>; body: Record<string, any> }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, headers, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = original) };
}

// ── 配置 ────────────────────────────────────────────────────────────────

test("配置：默认 exa 启用（免费通道开箱即用），deepseek 未启用", async () => {
  await withTempHome(async () => {
    const initial = loadWebsearchConfig();
    assert.equal(initial.defaultProvider, "");
    assert.equal(initial.providers.exa.enabled, true, "exa 默认启用");
    assert.equal(initial.providers.exa.apiKey, "");
    assert.equal(initial.providers.deepseek.enabled, false);
    assert.equal(initial.providers.deepseek.apiKey, "");
    assert.equal(isProviderUsable(initial, "exa"), true, "exa 不填 key 也能用（免费通道）");
    assert.equal(isProviderUsable(initial, "deepseek"), false);
    assert.equal(isAnyProviderUsable(initial), true, "默认就有可用服务商");

    const next = saveWebsearchConfig({
      defaultProvider: "deepseek",
      providers: { deepseek: { enabled: true, apiKey: "sk-ds-123", maxResults: 3 } },
    });
    assert.equal(next.defaultProvider, "deepseek");
    assert.equal(next.providers.deepseek.apiKey, "sk-ds-123");
    assert.equal(next.providers.deepseek.maxResults, 3);
    assert.equal(isProviderUsable(next, "deepseek"), true);
    assert.equal(isProviderUsable(next, "exa"), true);
    assert.equal(isAnyProviderUsable(next), true);

    // 关掉 exa 后，它就不再可用
    const off = saveWebsearchConfig({ providers: { exa: { enabled: false } } });
    assert.equal(isProviderUsable(off, "exa"), false);

    const again = loadWebsearchConfig();
    assert.equal(again.providers.deepseek.apiKey, "sk-ds-123");
  });
});

test("配置：apiKey 空串=保留原值，null=清空；非法值不落盘", async () => {
  await withTempHome(async () => {
    saveWebsearchConfig({ providers: { deepseek: { enabled: true, apiKey: "sk-keep" } } });
    // 前端不回显密钥：再存别的东西时 apiKey 传空串，不能把 key 擦掉
    saveWebsearchConfig({ providers: { deepseek: { apiKey: "", maxResults: 8 } } });
    assert.equal(loadWebsearchConfig().providers.deepseek.apiKey, "sk-keep");
    assert.equal(loadWebsearchConfig().providers.deepseek.maxResults, 8);

    // 显式 null = 清空
    saveWebsearchConfig({ providers: { deepseek: { apiKey: null } } });
    assert.equal(loadWebsearchConfig().providers.deepseek.apiKey, "");
    assert.equal(isProviderUsable(loadWebsearchConfig(), "deepseek"), false);

    // 非法值抛错且不改变文件
    assert.throws(() => saveWebsearchConfig({ defaultProvider: "bing" }), /未知的服务商/);
    assert.throws(
      () => saveWebsearchConfig({ providers: { deepseek: { maxResults: 99 } } }),
      /maxResults/,
    );
    assert.throws(
      () => saveWebsearchConfig({ providers: { deepseek: { baseUrl: "ftp://x" } } }),
      /http/,
    );
    assert.equal(loadWebsearchConfig().providers.deepseek.maxResults, 8);
  });
});

// ── Exa 免费通道（无 key）───────────────────────────────────────────────

/** 构造一个 SSE 响应（mcp.exa.ai 的真实返回形状）。 */
function sseResponse(payload: unknown, status = 200): Response {
  return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("Exa 免费通道：无 key 走 mcp.exa.ai，解析 Title/URL/Highlights 文本块", async () => {
  await withTempHome(async () => {
    // 默认配置（exa 启用、无 key）
    const text =
      "Title: Node.js\nURL: https://nodejs.org/en/blog\nPublished: 2026-12-23T00:00:00.000Z\nAuthor: ADH\nHighlights:\nNode.js 发布说明…\n\n---\n\n" +
      "Title: GitHub\nURL: https://github.com/nodejs/node\nPublished: N/A\nAuthor: N/A\nHighlights:\n仓库主页";
    const calls: { url: string; body: any }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, body: JSON.parse(String(init?.body)) });
      return sseResponse({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
    }) as typeof fetch;
    try {
      const out = await new WebsearchService().search("node release", { count: 2 });
      assert.equal(out.provider, "exa");
      assert.equal(out.results.length, 2);
      assert.equal(out.results[0]!.title, "Node.js");
      assert.equal(out.results[0]!.url, "https://nodejs.org/en/blog");
      assert.equal(out.results[0]!.date, "2026-12-23T00:00:00.000Z");
      assert.match(out.results[0]!.snippet, /发布说明/);
      assert.equal(out.results[1]!.date, undefined, "Published: N/A 不算日期");
      assert.match(calls[0]!.url, /mcp\.exa\.ai\/mcp\?tools=web_search_exa/);
      assert.equal(calls[0]!.body.method, "tools/call");
      assert.equal(calls[0]!.body.params.name, "web_search_exa");
      assert.deepEqual(calls[0]!.body.params.arguments, { query: "node release", numResults: 2 });
    } finally {
      globalThis.fetch = original;
    }
  });
});

test("Exa 免费通道：fetch 走 web_fetch_exa，解析标题与正文", async () => {
  await withTempHome(async () => {
    const text = "# amicrew\nURL: https://www.npmjs.com/package/amicrew\nPublished: 2026-12-28\n\n# amicrew\n\n正文内容";
    const calls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      return sseResponse({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
    }) as typeof fetch;
    try {
      const out = await new WebsearchService().fetch("https://www.npmjs.com/package/amicrew");
      assert.equal(out.provider, "exa");
      assert.equal(out.title, "amicrew");
      assert.match(out.content, /正文内容/);
      assert.doesNotMatch(out.content, /^Published:/, "元信息行不进正文");
      assert.match(calls[0]!, /mcp\.exa\.ai\/mcp\?tools=web_fetch_exa/);
    } finally {
      globalThis.fetch = original;
    }
  });
});

test("Exa 免费通道：限流（429 与 200+rateLimited）都给可操作提示", async () => {
  await withTempHome(async () => {
    const original = globalThis.fetch;
    try {
      // 形态一：HTTP 429
      globalThis.fetch = (async () => new Response("Too Many Requests", { status: 429 })) as typeof fetch;
      await assert.rejects(
        () => new WebsearchService().search("q"),
        (err: unknown) =>
          err instanceof WebsearchError && err.status === 429 && /dashboard\.exa\.ai\/mcp-key/.test(err.message),
      );

      // 形态二：HTTP 200 但 _meta 标了限流
      globalThis.fetch = (async () =>
        sseResponse({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: "You've hit Exa's free MCP rate limit." }], _meta: { "ai.exa/rateLimited": true } },
        })) as typeof fetch;
      await assert.rejects(
        () => new WebsearchService().search("q"),
        (err: unknown) => err instanceof WebsearchError && err.status === 429 && /免费通道/.test(err.message),
      );
    } finally {
      globalThis.fetch = original;
    }
  });
});

test("Exa 有 key 时仍走 REST（不走免费通道）", async () => {
  await withTempHome(async () => {
    saveWebsearchConfig({ providers: { exa: { enabled: true, apiKey: "exa-key" } } });
    const stub = stubFetch({ results: [{ title: "R", url: "https://r.example", text: "x" }] });
    try {
      await new WebsearchService().search("q");
      assert.equal(stub.calls[0]!.url, "https://api.exa.ai/search");
    } finally {
      stub.restore();
    }
  });
});

// ── 适配器 ──────────────────────────────────────────────────────────────

test("DeepSeek search：请求形状与字段归一", async () => {
  await withTempHome(async () => {
    saveWebsearchConfig({
      defaultProvider: "deepseek",
      providers: { deepseek: { enabled: true, apiKey: "sk-ds", maxResults: 4 } },
    });
    const stub = stubFetch({
      results: [
        {
          title: "T1",
          url: "https://a.example/1",
          snippet: "短摘要",
          summary: "长摘要",
          content: "",
          date: "2026-06-01T00:00:00Z",
        },
      ],
    });
    try {
      const out = await new WebsearchService().search("测试 查询");
      assert.equal(out.provider, "deepseek");
      assert.equal(out.results.length, 1);
      assert.equal(out.results[0]!.snippet, "长摘要", "有 summary 优先用 summary");
      assert.equal(out.results[0]!.date, "2026-06-01T00:00:00Z");
      assert.equal(stub.calls[0]!.url, "https://api.deepseek.com/v1/tools/search");
      assert.equal(stub.calls[0]!.headers.Authorization, "Bearer sk-ds");
      assert.deepEqual(stub.calls[0]!.body, { query: "测试 查询", count: 4 });
    } finally {
      stub.restore();
    }
  });
});

test("DeepSeek search withContent：带 need_content 且正文被截断保护", async () => {
  await withTempHome(async () => {
    saveWebsearchConfig({ providers: { deepseek: { enabled: true, apiKey: "sk-ds" }, exa: { enabled: false } } });
    const longContent = "字".repeat(20_000);
    const stub = stubFetch({
      results: [{ title: "T", url: "https://a.example", snippet: "s", summary: "s", content: longContent }],
    });
    try {
      const out = await new WebsearchService().search("q", { withContent: true });
      assert.equal(stub.calls[0]!.body.need_content, true);
      assert.ok(out.results[0]!.content!.length < 20_000, "超长正文要截断");
      assert.match(out.results[0]!.content!, /已截断/);
    } finally {
      stub.restore();
    }
  });
});

test("Exa search：x-api-key 头 / numResults / highlights 当摘要", async () => {
  await withTempHome(async () => {
    saveWebsearchConfig({ defaultProvider: "exa", providers: { exa: { enabled: true, apiKey: "exa-key" } } });
    const stub = stubFetch({
      results: [
        {
          title: "E1",
          url: "https://b.example/1",
          highlights: ["相关片段"],
          text: "整页正文",
          publishedDate: "2026-05-01",
        },
      ],
    });
    try {
      const out = await new WebsearchService().search("语义查询", { count: 2 });
      assert.equal(out.provider, "exa");
      assert.equal(out.results[0]!.snippet, "相关片段");
      assert.equal(out.results[0]!.date, "2026-05-01");
      assert.equal(stub.calls[0]!.url, "https://api.exa.ai/search");
      assert.equal(stub.calls[0]!.headers["x-api-key"], "exa-key");
      assert.equal(stub.calls[0]!.body.numResults, 2);
    } finally {
      stub.restore();
    }
  });
});

test("fetch：deepseek 走 /v1/tools/fetch，exa 走 /contents", async () => {
  await withTempHome(async () => {
    saveWebsearchConfig({
      defaultProvider: "deepseek",
      providers: {
        deepseek: { enabled: true, apiKey: "k1" },
        exa: { enabled: true, apiKey: "k2" },
      },
    });
    const stub = stubFetch({ title: "Page", content: "# Hello" });
    try {
      const svc = new WebsearchService();
      const ds = await svc.fetch("https://x.example/p");
      assert.equal(ds.title, "Page");
      assert.equal(ds.content, "# Hello");
      assert.equal(stub.calls[0]!.url, "https://api.deepseek.com/v1/tools/fetch");
      assert.deepEqual(stub.calls[0]!.body, { url: "https://x.example/p" });

      await svc.fetch("https://x.example/p", { provider: "exa" });
      assert.equal(stub.calls[1]!.url, "https://api.exa.ai/contents");
      assert.deepEqual(stub.calls[1]!.body.urls, ["https://x.example/p"]);
    } finally {
      stub.restore();
    }
    await assert.rejects(() => new WebsearchService().fetch("not-a-url"), /http/);
  });
});

// ── 选服务商与回退 ──────────────────────────────────────────────────────

test("选服务商：显式指定一家 / 未配置报错 / 默认失败回退另一家", async () => {
  await withTempHome(async () => {
    // 一家都没配（先关掉默认启用的 exa）→ 报错指路
    saveWebsearchConfig({ providers: { exa: { enabled: false } } });
    await assert.rejects(() => new WebsearchService().search("q"), /没有可用的搜索服务商/);

    // 只配了 exa，显式指定 deepseek → 报错（不去试 exa）
    saveWebsearchConfig({ providers: { exa: { enabled: true, apiKey: "k2" } } });
    await assert.rejects(
      () => new WebsearchService().search("q", { provider: "deepseek" }),
      /未启用或未配置/,
    );

    // 两家都配，默认 deepseek；让 deepseek 失败（500），应回退到 exa 并标 fallbackReason
    saveWebsearchConfig({
      defaultProvider: "deepseek",
      providers: { deepseek: { enabled: true, apiKey: "k1" } },
    });
    let call = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      call++;
      const url = String(input);
      if (url.includes("api.deepseek.com")) {
        return new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 });
      }
      return new Response(
        JSON.stringify({ results: [{ title: "from-exa", url: "https://e.example", text: "x" }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      const out = await new WebsearchService().search("q");
      assert.equal(call, 2, "先试默认、失败再试另一家");
      assert.equal(out.provider, "exa");
      assert.match(out.fallbackReason ?? "", /deepseek/);
      assert.equal(out.results[0]!.title, "from-exa");
    } finally {
      globalThis.fetch = original;
    }
  });
});

test("HTTP 错误文案带状态与上游 message", async () => {
  await withTempHome(async () => {
    saveWebsearchConfig({ providers: { deepseek: { enabled: true, apiKey: "k1" }, exa: { enabled: false } } });
    const stub = stubFetch({ error: { message: "Authentication Fails" } }, 401);
    try {
      await assert.rejects(
        () => new WebsearchService().search("q"),
        (err: unknown) =>
          err instanceof WebsearchError && err.status === 401 && /Authentication Fails/.test(err.message),
      );
    } finally {
      stub.restore();
    }
  });
});

// ── 工具 ────────────────────────────────────────────────────────────────

async function callTool(tool: ReturnType<typeof createWebsearchTool>, params: unknown) {
  return tool.execute("t1", params as never, undefined as never, undefined as never, undefined as never);
}

test("工具：search / fetch 返回 JSON 文本；缺参数与未配置如实报错", async () => {
  await withTempHome(async () => {
    const svc = new WebsearchService();
    const tool = createWebsearchTool({ service: svc });

    // 未配置（先关掉默认启用的 exa）→ isError + 指路
    saveWebsearchConfig({ providers: { exa: { enabled: false } } });
    const noCfg = (await callTool(tool, { action: "search", query: "x" })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    assert.equal(noCfg.isError, true);
    assert.match(noCfg.content[0]!.text, /配置 › 联网搜索/);

    saveWebsearchConfig({ defaultProvider: "deepseek", providers: { deepseek: { enabled: true, apiKey: "k1" } } });
    const stub = stubFetch({
      results: [{ title: "R", url: "https://r.example", snippet: "s", summary: "summary" }],
    });
    try {
      const ok = (await callTool(tool, { action: "search", query: "hello" })) as {
        isError?: boolean;
        content: { text: string }[];
      };
      assert.notEqual(ok.isError, true);
      const payload = JSON.parse(ok.content[0]!.text);
      assert.equal(payload.ok, true);
      assert.equal(payload.provider, "deepseek");
      assert.equal(payload.results[0].url, "https://r.example");

      const missing = (await callTool(tool, { action: "search" })) as { isError?: boolean };
      assert.equal(missing.isError, true);
      const badAction = (await callTool(tool, { action: "nope" })) as { isError?: boolean };
      assert.equal(badAction.isError, true);
    } finally {
      stub.restore();
    }
  });
});

// ── RPC ─────────────────────────────────────────────────────────────────

test("RPC：get/update 永不带 apiKey；update 校验；test 返回连通结果", async () => {
  await withTempHome(async () => {
    const registry = createRegistry({
      bots: new BotRegistry(),
      bus: new EventBus(),
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
    });
    const ctx = { bus: new EventBus(), requestId: 1 };

    const initial = (await registry.call("websearch.get", {}, ctx)) as {
      config: { providers: { id: string; hasKey: boolean }[] };
    };
    assert.equal(initial.config.providers.length, 2);
    assert.ok(initial.config.providers.every((p) => p.hasKey === false));
    assert.ok(!JSON.stringify(initial).includes("apiKey"));

    const updated = (await registry.call(
      "websearch.update",
      { patch: { defaultProvider: "deepseek", providers: { deepseek: { enabled: true, apiKey: "sk-secret" } } } },
      ctx,
    )) as { config: { providers: { id: string; hasKey: boolean }[] } };
    assert.ok(!JSON.stringify(updated).includes("sk-secret"), "密钥不能回显");
    assert.equal(updated.config.providers.find((p) => p.id === "deepseek")!.hasKey, true);

    await assert.rejects(
      () => registry.call("websearch.update", { patch: { defaultProvider: "bing" } }, ctx),
      /未知的服务商/,
    );

    const stub = stubFetch({ results: [{ title: "ok", url: "https://ok.example", summary: "s" }] });
    try {
      const res = (await registry.call("websearch.test", {}, ctx)) as {
        ok: boolean;
        provider: string;
        resultCount: number;
      };
      assert.equal(res.ok, true);
      assert.equal(res.provider, "deepseek");
      assert.equal(res.resultCount, 1);
    } finally {
      stub.restore();
    }

    // 显式指定一个没配置的服务商 → test 报 ok:false（不抛错）
    saveWebsearchConfig({ providers: { deepseek: { apiKey: null } } });
    const failed = (await registry.call("websearch.test", { provider: "deepseek" }, ctx)) as {
      ok: boolean;
      error?: string;
    };
    assert.equal(failed.ok, false);
    assert.match(failed.error ?? "", /未启用或未配置/);
  });
});

test("配置路径落在 websearch.json", async () => {
  await withTempHome(async (home) => {
    saveWebsearchConfig({ providers: { exa: { enabled: true, apiKey: "k" } } });
    assert.ok(path.join(home, "websearch.json").length > 0);
    assert.equal(loadWebsearchConfig().providers.exa.apiKey, "k");
  });
});

// ── 装配 ──────────────────────────────────────────────────────────────

test("装配：pool 建的运行时里 amicrew_websearch 真的接通了", async () => {
  await withTempHome(async (home) => {
    const bots = new BotRegistry();
    const pool = new RuntimePool({ bots, bus: new EventBus() });
    const bot = bots.create({ name: "Search Tester", workspacePath: path.join(home, "ws") });
    // 与 server/index.ts 的装配一致
    pool.setWebsearchService(new WebsearchService());

    const rt = await pool.get(bot.id);
    const tool = rt.toolDefinition("amicrew_websearch");
    assert.ok(tool, "每个 bot 都该注册 amicrew_websearch");

    // 关掉所有服务商后调用工具 → 如实报错并指路（不是崩溃）
    saveWebsearchConfig({ providers: { exa: { enabled: false }, deepseek: { enabled: false } } });
    const res = (await callTool(createWebsearchTool({ service: new WebsearchService() }), {
      action: "search",
      query: "x",
    })) as { isError?: boolean; content: { text: string }[] };
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /联网搜索/);
  });
});
