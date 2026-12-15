/**
 * MCP 市场（ModelScope MCP 广场）—— 搜索 / 分类 / 启动配置 / 安装 / 卸载。
 *
 * 用假 fetch 测，不打真网络。钉住四件真实踩过的事：
 *   1. 列表接口是 **PUT**（不是 GET），body 字段名首字母大写
 *   2. `/platform` 的 owner **必须带 `@`**，否则 404
 *   3. 安装写的是 `~/.amicrew/mcp.json`（pi 原生读的那份），不是自造存储
 *   4. 安装不覆盖用户手写的同名配置，也不破坏已装条目的更新路径
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { withTempHome } from "./helpers.ts";
import { McpMarket } from "../server/mcp/market.ts";
import { McpService } from "../server/mcp/service.ts";
import { readMcpMarketState } from "../server/mcp/marketStore.ts";
import { paths } from "../server/paths.ts";

const PLATFORM_FETCH = {
  "linux/mac": [
    { mcpServers: { fetch: { command: "uvx", args: ["mcp-server-fetch"] } } },
  ],
  windows: [],
};

const PLATFORM_ENV = {
  "linux/mac": [
    {
      mcpServers: {
        "amap-maps": {
          command: "npx",
          args: ["-y", "@amap/amap-maps-mcp-server"],
          env: { AMAP_MAPS_API_KEY: "" },
        },
      },
    },
  ],
  windows: [],
};

const PLATFORM_MULTI = {
  "linux/mac": [
    { mcpServers: { "multi-a": { command: "uvx", args: ["a"] } } },
    { mcpServers: { "multi-b": { command: "uvx", args: ["b"] } } },
  ],
  windows: [{ mcpServers: { "multi-win": { command: "npx", args: ["win"] } } }],
};

function mockFetch(platform: Record<string, unknown>): {
  fetchImpl: typeof fetch;
  calls: { url: string; method: string; body?: string }[];
} {
  const calls: { url: string; method: string; body?: string }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    calls.push({ url, method, ...(typeof init?.body === "string" ? { body: init.body } : {}) });

    if (url.includes("/api/v1/dolphin/mcpServers")) {
      return new Response(
        JSON.stringify({
          Code: 200,
          Success: true,
          Data: {
            FiledAgg: {
              Category: [
                { Value: "developer-tools", Count: 3806 },
                { Value: "browser-automation", Count: 618 },
                { Value: "no-count-cat", Count: 0 },
              ],
            },
            McpServer: {
              TotalCount: 2,
              McpServers: [
                {
                  Name: "fetch",
                  ChineseName: "Fetch网页内容抓取",
                  Abstract: "retrieve web pages",
                  AbstractCN: "抓取网页内容",
                  Category: ["browser-automation"],
                  CallVolume: 337267292,
                  Hosted: true,
                  FromSite: "github",
                  FromSitePath: "modelcontextprotocol",
                  FromSiteUrl: "https://github.com/modelcontextprotocol/servers",
                  Licencse: "MIT License",
                  GmtUpdated: 1795515566,
                },
                {
                  Name: "amap-maps",
                  ChineseName: "高德地图",
                  Abstract: "amap",
                  Category: ["location-services"],
                  CallVolume: 100,
                  Hosted: false,
                  FromSitePath: "amap",
                },
              ],
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/platform")) {
      return new Response(JSON.stringify({ Code: 200, Success: true, Data: platform }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

test("搜索：走 PUT，字段首字母大写，解析出条目", async () => {
  await withTempHome(async () => {
    const { fetchImpl, calls } = mockFetch(PLATFORM_FETCH);
    const market = new McpMarket({ fetchImpl });

    const res = await market.search({ query: "fetch", page: 1, size: 20 });
    assert.equal(res.total, 2);
    assert.equal(res.items.length, 2);

    const listCall = calls[0];
    assert.ok(listCall, "应当发过一次列表请求");
    assert.equal(listCall.method, "PUT");
    const body = JSON.parse(listCall.body ?? "{}") as Record<string, unknown>;
    assert.equal(body.PageSize, 20);
    assert.equal(body.PageNumber, 1);
    assert.equal(body.Query, "fetch");

    const fetchItem = res.items[0];
    assert.ok(fetchItem, "应当解析出条目");
    assert.equal(fetchItem.owner, "modelcontextprotocol");
    assert.equal(fetchItem.name, "fetch");
    assert.equal(fetchItem.displayName, "Fetch网页内容抓取");
    // 描述优先中文
    assert.equal(fetchItem.description, "抓取网页内容");
    assert.equal(fetchItem.hosted, true);
    assert.equal(fetchItem.callVolume, 337267292);
    // 未安装时没有 installedName
    assert.equal(fetchItem.installedName, undefined);
  });
});

test("分类：从 FiledAgg 取，带中文名与数量，跳过 0 计数", async () => {
  await withTempHome(async () => {
    const { fetchImpl } = mockFetch(PLATFORM_FETCH);
    const market = new McpMarket({ fetchImpl });
    const cats = await market.categories();
    const ids = cats.map((c) => c.id);
    assert.deepEqual(ids, ["developer-tools", "browser-automation"]);
    const dev = cats.find((c) => c.id === "developer-tools");
    assert.equal(dev?.name, "开发者工具");
    assert.equal(dev?.count, 3806);
    // 按数量倒序
    assert.equal(cats[0]?.id, "developer-tools");
  });
});

test("启动配置：owner 自动补 @，windows 排在前面", async () => {
  await withTempHome(async () => {
    const { fetchImpl, calls } = mockFetch(PLATFORM_MULTI);
    const market = new McpMarket({ fetchImpl });
    const variants = await market.variants("modelcontextprotocol", "fetch");
    // owner 必须带 @（URL 里编码成 %40）
    assert.ok(
      calls.some((c) => c.url.includes("/%40modelcontextprotocol/fetch/platform")),
      "owner 应被带上 @（编码为 %40）",
    );
    // windows 优先
    assert.equal(variants[0]?.name, "multi-win");
    assert.equal(variants[0]?.platform, "windows");
    assert.equal(variants.length, 3);
    // 已带 @ 也不重复加
    const before = calls.length;
    await market.variants("@modelcontextprotocol", "fetch");
    assert.equal(calls.length, before + 1);
    assert.ok(!calls.some((c) => c.url.includes("@@")) && !calls.some((c) => c.url.includes("%40%40")));
  });
});

test("安装：写进 mcp.json（pi 读的那份），并记来源", async () => {
  await withTempHome(async () => {
    const { fetchImpl } = mockFetch(PLATFORM_FETCH);
    const mcp = new McpService();
    const market = new McpMarket({ fetchImpl, mcp });

    const res = await market.install("modelcontextprotocol", "fetch");
    assert.equal(res.serverName, "fetch");
    assert.equal(res.updated, false);

    // 真的落到了 mcp.json
    const file = JSON.parse(fs.readFileSync(paths.mcpFile, "utf8")) as {
      mcpServers: Record<string, { command?: string; args?: string[] }>;
    };
    assert.equal(file.mcpServers.fetch?.command, "uvx");
    assert.deepEqual(file.mcpServers.fetch?.args, ["mcp-server-fetch"]);

    // 来源记录
    const state = readMcpMarketState();
    assert.equal(state.installed.fetch?.owner, "modelcontextprotocol");
    assert.equal(state.installed.fetch?.name, "fetch");

    // 市场列表能标出已安装
    const list = await market.search({});
    assert.equal(list.items[0]?.installedName, "fetch");
  });
});

test("安装：环境变量占位符原样写入，用户填的值覆盖它", async () => {
  await withTempHome(async () => {
    const { fetchImpl } = mockFetch(PLATFORM_ENV);
    const market = new McpMarket({ fetchImpl, mcp: new McpService() });

    await market.install("amap", "amap-maps", { env: { AMAP_MAPS_API_KEY: "real-key" } });
    const file = JSON.parse(fs.readFileSync(paths.mcpFile, "utf8")) as {
      mcpServers: Record<string, { env?: Record<string, string> }>;
    };
    assert.equal(file.mcpServers["amap-maps"]?.env?.AMAP_MAPS_API_KEY, "real-key");
  });
});

test("安装：重装同一源 = 更新同一条，不新建", async () => {
  await withTempHome(async () => {
    const { fetchImpl } = mockFetch(PLATFORM_FETCH);
    const market = new McpMarket({ fetchImpl, mcp: new McpService() });

    await market.install("modelcontextprotocol", "fetch");
    const again = await market.install("modelcontextprotocol", "fetch");
    assert.equal(again.serverName, "fetch");
    assert.equal(again.updated, true);
    const file = JSON.parse(fs.readFileSync(paths.mcpFile, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    assert.equal(Object.keys(file.mcpServers).length, 1);
  });
});

test("安装：不覆盖用户手写的同名配置，自动换名", async () => {
  await withTempHome(async () => {
    const mcp = new McpService();
    // 用户自己写的 fetch（不在市场来源记录里）
    mcp.save({ name: "fetch", transport: "stdio", command: "my-own-binary" });

    const { fetchImpl } = mockFetch(PLATFORM_FETCH);
    const market = new McpMarket({ fetchImpl, mcp });
    const res = await market.install("modelcontextprotocol", "fetch");

    assert.equal(res.serverName, "fetch-2");
    const file = JSON.parse(fs.readFileSync(paths.mcpFile, "utf8")) as {
      mcpServers: Record<string, { command?: string }>;
    };
    // 用户那条原封不动
    assert.equal(file.mcpServers.fetch?.command, "my-own-binary");
    assert.equal(file.mcpServers["fetch-2"]?.command, "uvx");
  });
});

test("卸载：从 mcp.json 删掉并清来源记录", async () => {
  await withTempHome(async () => {
    const { fetchImpl } = mockFetch(PLATFORM_FETCH);
    const market = new McpMarket({ fetchImpl, mcp: new McpService() });
    await market.install("modelcontextprotocol", "fetch");

    const res = market.uninstall("fetch");
    assert.equal(res.ok, true);
    const file = JSON.parse(fs.readFileSync(paths.mcpFile, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    assert.equal(file.mcpServers.fetch, undefined);
    assert.equal(readMcpMarketState().installed.fetch, undefined);
  });
});

test("托管型：拿不到启动配置时报可读错误，不假装能装", async () => {
  await withTempHome(async () => {
    // 空 platform（真实世界里托管型返回 500 / 空）
    const { fetchImpl } = mockFetch({ "linux/mac": [], windows: [] });
    const market = new McpMarket({ fetchImpl, mcp: new McpService() });
    await assert.rejects(
      () => market.install("bailian", "BailianAutoMcp"),
      /没有可用的本地启动配置/,
    );
    // 不应该写进 mcp.json
    assert.equal(fs.existsSync(paths.mcpFile), false);
  });
});

test("变体下标越界时明确报错", async () => {
  await withTempHome(async () => {
    const { fetchImpl } = mockFetch(PLATFORM_FETCH);
    const market = new McpMarket({ fetchImpl, mcp: new McpService() });
    await assert.rejects(() => market.install("x", "y", { variantIndex: 5 }), /越界/);
  });
});

test("安装：可覆盖启动参数（上游 macOS 占位路径在 Windows 上必须改）", async () => {
  await withTempHome(async () => {
    const { fetchImpl } = mockFetch({
      "linux/mac": [
        {
          mcpServers: {
            filesystem: {
              command: "npx",
              args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users/username/Desktop"],
            },
          },
        },
      ],
      windows: [],
    });
    const market = new McpMarket({ fetchImpl, mcp: new McpService() });

    await market.install("modelcontextprotocol", "filesystem", {
      args: ["-y", "@modelcontextprotocol/server-filesystem", "D:\work"],
    });
    const file = JSON.parse(fs.readFileSync(paths.mcpFile, "utf8")) as {
      mcpServers: Record<string, { args?: string[] }>;
    };
    assert.deepEqual(file.mcpServers.filesystem?.args, [
      "-y",
      "@modelcontextprotocol/server-filesystem",
      "D:\work",
    ]);
  });
});
