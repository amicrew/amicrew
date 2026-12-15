/**
 * MCP 的 **Bot 级作用域** —— `bots/<id>/mcp.json`。
 *
 * 钉住四件事（都是这次功能的边界，坏掉会以很隐蔽的方式出错）：
 *   1. 从 Bot 页安装**只写该 Bot 的文件**，全局 `mcp.json` 一个字节不动
 *   2. 「生效列表」= 本 Bot 专属 + 全局中按白名单继承到的；白名单外的不出现
 *   3. loader 的口径与「生效列表」一致（页面显示的就是 pi 真会连的）
 *   4. 不能从 Bot 页删/停全局条目 —— 那会影响所有 Bot，必须拒绝并指路
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { McpService } from "../server/mcp/service.ts";
import { McpMarket } from "../server/mcp/market.ts";
import { findInstalledName, readMcpMarketState } from "../server/mcp/marketStore.ts";
import { paths } from "../server/paths.ts";
import { MCP_NONE } from "../server/mcp/types.ts";

function writeGlobal(home: string, servers: Record<string, unknown>): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(home, "mcp.json"),
    JSON.stringify({ mcpServers: servers }, null, 2),
  );
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

const PLATFORM_FETCH = {
  "linux/mac": [{ mcpServers: { fetch: { command: "uvx", args: ["mcp-server-fetch"] } } }],
  windows: [],
};

function mockFetch(platform: Record<string, unknown>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/platform")) {
      return new Response(JSON.stringify({ Code: 200, Success: true, Data: platform }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ Code: 200, Success: true, Data: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

test("Bot 级安装：只写 bots/<id>/mcp.json，全局不动", async () => {
  await withTempHome(async (home) => {
    writeGlobal(home, { globalOnly: { command: "npx" } });
    const before = fs.readFileSync(paths.mcpFile, "utf8");

    const svc = new McpService();
    svc.save({ name: "mine", transport: "stdio", command: "uvx", args: ["x"] }, "b1");

    // 全局文件逐字节没变
    assert.equal(fs.readFileSync(paths.mcpFile, "utf8"), before);

    // Bot 文件里有，全局里没有
    const botFile = readJson(paths.botMcpFile("b1")) as {
      mcpServers?: Record<string, { command?: string }>;
    };
    assert.equal(botFile.mcpServers?.mine?.command, "uvx");
    assert.equal(svc.get("mine"), undefined);
    assert.equal(svc.get("mine", "b1")?.command, "uvx");
  });
});

test("生效列表：本 Bot 专属 + 白名单继承；白名单外的不出现", async () => {
  await withTempHome(async (home) => {
    writeGlobal(home, {
      a: { command: "npx" },
      b: { command: "npx" },
      c: { command: "npx" },
    });
    const svc = new McpService();
    svc.save({ name: "mine", transport: "stdio", command: "uvx" }, "b1");

    // 继承全部
    const all = svc.effective("b1", []);
    assert.deepEqual(
      all.servers.map((s) => `${s.name}:${s.scope}`),
      ["mine:bot", "a:global", "b:global", "c:global"],
    );

    // 白名单：只剩 a
    const some = svc.effective("b1", ["a"]);
    assert.deepEqual(
      some.servers.map((s) => `${s.name}:${s.scope}`),
      ["mine:bot", "a:global"],
    );

    // 一个都不用：本 Bot 专属仍然生效
    const none = svc.effective("b1", [MCP_NONE]);
    assert.deepEqual(
      none.servers.map((s) => `${s.name}:${s.scope}`),
      ["mine:bot"],
    );
  });
});

test("loader 口径与生效列表一致，且同名时 Bot 条目覆盖全局", async () => {
  await withTempHome(async (home) => {
    writeGlobal(home, {
      shared: { command: "npx", args: ["global-version"] },
      onlyGlobal: { command: "npx" },
    });
    const svc = new McpService();
    svc.save(
      { name: "shared", transport: "stdio", command: "uvx", args: ["bot-version"] },
      "b1",
    );

    const ctx = { cwd: home, isProjectTrusted: () => false } as never;
    const loader = svc.createLoader(() => ({ id: "b1", mcpIds: [] }));
    const loaded = loader(ctx);

    assert.deepEqual(
      loaded.servers.map((s) => s.name).sort(),
      ["onlyGlobal", "shared"],
    );
    const shared = loaded.servers.find((s) => s.name === "shared");
    const config = shared?.config as { command?: string; args?: string[] };
    assert.equal(config.command, "uvx");
    assert.deepEqual(config.args, ["bot-version"]);
    // 覆盖了就不该出现两条
    assert.equal(loaded.servers.filter((s) => s.name === "shared").length, 1);
  });
});

test("不能从 Bot 页删/停全局条目 —— 拒绝并指路", async () => {
  await withTempHome(async (home) => {
    writeGlobal(home, { onlyGlobal: { command: "npx" } });
    const svc = new McpService();

    // remove 返回 false（没删到东西，也就不会误删全局）
    assert.equal(svc.remove("onlyGlobal", "b1"), false);
    assert.ok(svc.get("onlyGlobal"), "全局条目应该还在");

    // setEnabled 抛错，且错误里明确说「去配置 › MCP 改」
    assert.throws(
      () => svc.setEnabled("onlyGlobal", false, "b1"),
      /继承自全局配置.*配置 › MCP/,
    );
    assert.equal(svc.get("onlyGlobal")?.enabled, true);
  });
});

test("市场安装到 Bot：写 Bot 文件，来源记录按作用域隔离", async () => {
  await withTempHome(async (home) => {
    writeGlobal(home, {});
    const mcp = new McpService();
    const market = new McpMarket({ fetchImpl: mockFetch(PLATFORM_FETCH), mcp });

    const res = await market.install("modelcontextprotocol", "fetch", { botId: "b1" });
    assert.equal(res.serverName, "fetch");

    // 装进了 Bot 文件，全局文件还是空的
    const botFile = readJson(paths.botMcpFile("b1")) as {
      mcpServers?: Record<string, { command?: string }>;
    };
    assert.equal(botFile.mcpServers?.fetch?.command, "uvx");
    const globalFile = readJson(paths.mcpFile) as { mcpServers?: Record<string, unknown> };
    assert.deepEqual(globalFile.mcpServers, {});

    // 来源记录：Bot 作用域能查到，全局作用域查不到
    const state = readMcpMarketState();
    assert.equal(findInstalledName(state, "modelcontextprotocol", "fetch", "b1"), "fetch");
    assert.equal(findInstalledName(state, "modelcontextprotocol", "fetch"), undefined);
  });
});

test("从 Bot 卸载不碰全局同名条目", async () => {
  await withTempHome(async (home) => {
    writeGlobal(home, { fetch: { command: "npx", args: ["global-one"] } });
    const mcp = new McpService();
    mcp.save({ name: "fetch", transport: "stdio", command: "uvx" }, "b1");

    const market = new McpMarket({ fetchImpl: mockFetch(PLATFORM_FETCH), mcp });
    const res = market.uninstall("fetch", "b1");
    assert.equal(res.ok, true);

    // Bot 的那条没了，全局的那条还在
    assert.equal(mcp.get("fetch", "b1"), undefined);
    assert.equal(mcp.get("fetch")?.command, "npx");
  });
});
