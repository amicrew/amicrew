/**
 * MCP 的 RPC 层 —— `mcp.*` 方法与 Bot 级白名单。
 *
 * 覆盖：
 *   - mcp.list / get / save / setEnabled / remove 的真实行为（落到 mcp.json）
 *   - mcp.setBotServers 把白名单写进 bot.json，并广播 bot.updated
 *   - 非法参数报 INVALID_ARGUMENT（而不是把错误吞掉）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { McpService } from "../server/mcp/service.ts";

function makeRegistry(mcp: McpService) {
  return createRegistry({
    bots: new BotRegistry(),
    bus: new EventBus(),
    index: new SessionIndex(),
    startedAt: Date.now(),
    version: "test",
    mcp,
  });
}

test("mcp.save → mcp.list：新建的服务器能被列出来", async () => {
  await withTempHome(async (home) => {
    const registry = makeRegistry(new McpService());
    const ctx = { bus: new EventBus(), requestId: 1 };

    await registry.call(
      "mcp.save",
      { name: "docs", transport: "http", url: "https://example.com/mcp" },
      ctx,
    );

    const res = (await registry.call("mcp.list", {}, ctx)) as {
      servers: { name: string; url?: string }[];
    };
    assert.equal(res.servers.length, 1);
    assert.equal(res.servers[0]!.name, "docs");
    assert.equal(res.servers[0]!.url, "https://example.com/mcp");
    // 真的落到了 mcp.json
    const raw = JSON.parse(fs.readFileSync(path.join(home, "mcp.json"), "utf8"));
    assert.ok(raw.mcpServers.docs);
  });
});

test("mcp.save：非法参数报 INVALID_ARGUMENT", async () => {
  await withTempHome(async () => {
    const registry = makeRegistry(new McpService());
    const ctx = { bus: new EventBus(), requestId: 1 };
    await assert.rejects(
      () => registry.call("mcp.save", { name: "x", transport: "stdio" }, ctx),
      /command/,
    );
    await assert.rejects(
      () => registry.call("mcp.save", { name: "x", transport: "ftp", url: "https://x" }, ctx),
      /transport/,
    );
  });
});

test("mcp.setEnabled / mcp.remove：启停与删除", async () => {
  await withTempHome(async () => {
    const registry = makeRegistry(new McpService());
    const ctx = { bus: new EventBus(), requestId: 1 };
    await registry.call(
      "mcp.save",
      { name: "docs", transport: "http", url: "https://example.com/mcp" },
      ctx,
    );

    const off = (await registry.call("mcp.setEnabled", { name: "docs", enabled: false }, ctx)) as {
      server: { enabled: boolean };
    };
    assert.equal(off.server.enabled, false);

    await registry.call("mcp.remove", { name: "docs" }, ctx);
    const res = (await registry.call("mcp.list", {}, ctx)) as { servers: unknown[] };
    assert.equal(res.servers.length, 0);
  });
});

test("mcp.setBotServers：白名单写进 bot.json，并广播 bot.updated", async () => {
  await withTempHome(async (home) => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const seen: string[] = [];
    bus.subscribe({
      push: (envelope) => {
        if (envelope.topic === "bot.updated") {
          seen.push((envelope.data as { bot: { id: string } }).bot.id);
        }
      },
      replay: () => ({ events: [], gap: false }),
    });
    const registry = createRegistry({
      bots,
      bus,
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
      mcp: new McpService(),
    });
    const bot = bots.create({ name: "小助手", workspacePath: home });

    await registry.call("mcp.setBotServers", { botId: bot.id, mcpIds: ["a", "b"] }, {
      bus,
      requestId: 1,
    });

    const saved = JSON.parse(
      fs.readFileSync(path.join(home, "bots", bot.id, "bot.json"), "utf8"),
    );
    assert.deepEqual(saved.mcp_ids, ["a", "b"]);
    assert.ok(seen.includes(bot.id), "应广播 bot.updated");

    // 空数组 = 继承全部
    await registry.call("mcp.setBotServers", { botId: bot.id, mcpIds: [] }, { bus, requestId: 2 });
    const cleared = JSON.parse(
      fs.readFileSync(path.join(home, "bots", bot.id, "bot.json"), "utf8"),
    );
    assert.deepEqual(cleared.mcp_ids, []);
  });
});
