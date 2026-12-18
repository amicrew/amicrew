/**
 * MCP 服务 —— 配置增删改查 / 校验 / per-Bot 过滤 / RPC 层。
 *
 * 覆盖三件容易出错的事：
 *   1. `mcp.json` 是**唯一权威**（pi 原生读它）—— 写坏了 pi 连不上，校验必须挡住
 *   2. 命名空间冲突（`a-b` 与 `a_b`）—— pi 会拒绝后一个
 *   3. per-Bot 过滤：`mcpIds` 空 = 继承全部，`["*"]` = 一个都不用
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { McpService } from "../server/mcp/service.ts";
import { MCP_NONE } from "../server/mcp/types.ts";

/** 写一份 mcp.json。 */
function writeConfig(home: string, content: unknown): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "mcp.json"), JSON.stringify(content, null, 2));
}

/** 读回 mcp.json。 */
function readConfig(home: string): {
  mcpServers?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
} {
  return JSON.parse(fs.readFileSync(path.join(home, "mcp.json"), "utf8"));
}

test("读取：能列出 mcp.json 里的服务器", async () => {
  await withTempHome((home) => {
    writeConfig(home, {
      mcpServers: {
        filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."] },
        docs: { url: "https://example.com/mcp" },
      },
    });
    const svc = new McpService();
    const { servers } = svc.list();
    assert.equal(servers.length, 2);
    const fs1 = servers.find((s) => s.name === "filesystem");
    assert.equal(fs1?.transport, "stdio");
    assert.equal(fs1?.command, "npx");
    assert.deepEqual(fs1?.args, ["-y", "@modelcontextprotocol/server-filesystem", "."]);
    assert.equal(fs1?.enabled, true);
    assert.equal(fs1?.exposure, "codemode");
    const docs = servers.find((s) => s.name === "docs");
    assert.equal(docs?.transport, "http");
    assert.equal(docs?.url, "https://example.com/mcp");
  });
});

test("校验：非法条目仍会被列出，但带错误（pi 会跳过它）", async () => {
  await withTempHome((home) => {
    writeConfig(home, {
      mcpServers: {
        good: { command: "npx" },
        bad: { type: "sse", url: "https://example.com/sse" },
        nameless: { nothing: true },
      },
    });
    const svc = new McpService();
    const { servers } = svc.list();
    assert.equal(servers.length, 3);
    assert.equal(servers.find((s) => s.name === "good")?.error, undefined);
    assert.ok(servers.find((s) => s.name === "bad")?.error, "sse 应被拒");
    assert.ok(servers.find((s) => s.name === "nameless")?.error, "缺 command/url 应被拒");
  });
});

test("校验：命名空间冲突（a-b 与 a_b）会被标出来", async () => {
  await withTempHome((home) => {
    writeConfig(home, {
      mcpServers: {
        "my-tool": { command: "npx" },
        my_tool: { command: "npx" },
      },
    });
    const svc = new McpService();
    const { servers } = svc.list();
    const clash = servers.find((s) => s.name === "my_tool");
    assert.ok(clash?.error?.includes("冲突"), "后一个应被标记为冲突");
  });
});

test("写入：save 会落到 mcp.json，且保留其它顶层键", async () => {
  await withTempHome((home) => {
    writeConfig(home, {
      autoEnableCodemode: false,
      mcpServers: { keep: { command: "npx" } },
    });
    const svc = new McpService();
    const saved = svc.save({
      name: "docs",
      transport: "http",
      url: "https://example.com/mcp",
      description: "文档检索",
    });
    assert.equal(saved.name, "docs");
    assert.equal(saved.transport, "http");
    const raw = readConfig(home);
    assert.equal(raw.autoEnableCodemode, false, "顶层其它键要保留");
    assert.ok(raw.mcpServers?.keep, "原有条目要保留");
    assert.equal(raw.mcpServers?.docs?.url, "https://example.com/mcp");
  });
});

test("写入：save 会拒绝命名空间冲突与非法值", async () => {
  await withTempHome((home) => {
    const svc = new McpService();
    svc.save({ name: "my-tool", transport: "stdio", command: "npx" });
    assert.throws(() => svc.save({ name: "my_tool", transport: "stdio", command: "npx" }), /冲突/);
    assert.throws(() => svc.save({ name: "bad name", transport: "stdio", command: "npx" }), /名字/);
    assert.throws(() => svc.save({ name: "x", transport: "stdio" }), /command/);
    assert.throws(() => svc.save({ name: "y", transport: "http" }), /url/);
  });
});

test("启停：停用保留条目（enabled:false），再启用则删掉该键", async () => {
  await withTempHome((home) => {
    const svc = new McpService();
    svc.save({ name: "docs", transport: "http", url: "https://example.com/mcp" });
    svc.setEnabled("docs", false);
    assert.equal(readConfig(home).mcpServers?.docs?.enabled, false);
    assert.equal(svc.get("docs")?.enabled, false);
    svc.setEnabled("docs", true);
    assert.equal(readConfig(home).mcpServers?.docs?.enabled, undefined);
    assert.equal(svc.get("docs")?.enabled, true);
  });
});

test("删除：remove 会从文件里移除条目", async () => {
  await withTempHome((home) => {
    const svc = new McpService();
    svc.save({ name: "docs", transport: "http", url: "https://example.com/mcp" });
    assert.equal(svc.remove("docs"), true);
    assert.equal(svc.remove("docs"), false);
    assert.equal(svc.list().servers.length, 0);
  });
});

test("per-Bot 过滤：空 = 继承全部；['*'] = 一个都不用；否则是白名单", () => {
  const svc = new McpService();
  const all = ["a", "b", "c"];
  assert.deepEqual(svc.allowedFor([], all), all);
  assert.deepEqual(svc.allowedFor(undefined, all), all);
  assert.deepEqual(svc.allowedFor([MCP_NONE], all), []);
  assert.deepEqual(svc.allowedFor(["a", "c"], all), ["a", "c"]);
});

test("per-Bot 过滤：loader 只把白名单里的 server 交给 pi", async () => {
  await withTempHome((home) => {
    writeConfig(home, {
      mcpServers: {
        a: { command: "npx" },
        b: { command: "npx" },
      },
    });
    const svc = new McpService();
    // 伪造 pi 的 ExtensionContext（loader 只用到 cwd / isProjectTrusted）
    const ctx = { cwd: home, isProjectTrusted: () => false } as never;
    const all = svc.createLoader(() => ({ id: "b1", mcpIds: [] }));
    const some = svc.createLoader(() => ({ id: "b1", mcpIds: ["a"] }));
    const none = svc.createLoader(() => ({ id: "b1", mcpIds: [MCP_NONE] }));

    assert.equal(all(ctx).servers.length, 2);
    assert.deepEqual(some(ctx).servers.map((s) => s.name), ["a"]);
    assert.equal(none(ctx).servers.length, 0);
  });
});

test("per-Bot 过滤：项目级 mcp.json 在信任时被读取，未信任时不读", async () => {
  await withTempHome((home) => {
    writeConfig(home, { mcpServers: { a: { command: "npx" } } });
    const projectDir = path.join(home, "project", ".pi");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "mcp.json"),
      JSON.stringify({ mcpServers: { b: { command: "npx" } } }),
    );
    const svc = new McpService();
    const loader = svc.createLoader(() => ({ id: "b1", mcpIds: [] }));
    const trusted = loader({
      cwd: path.join(home, "project"),
      isProjectTrusted: () => true,
    } as never);
    const untrusted = loader({
      cwd: path.join(home, "project"),
      isProjectTrusted: () => false,
    } as never);
    assert.deepEqual(trusted.servers.map((s) => s.name).sort(), ["a", "b"]);
    assert.deepEqual(untrusted.servers.map((s) => s.name), ["a"]);
  });
});

test("全新安装：没有 mcp.json 时 loader 不报错；文件坏掉仍然要报", async () => {
  await withTempHome((home) => {
    const svc = new McpService();
    const loader = svc.createLoader(() => ({ id: "b1", mcpIds: [] }));
    const ctx = { cwd: home, isProjectTrusted: () => false } as never;

    // 全新安装：全局 mcp.json 根本不存在 → 没有 server，也**没有错误**
    // （errors 非空会让 pi 在第一次对话时弹「MCP servers need attention」）
    const fresh = loader(ctx);
    assert.deepEqual(fresh.servers, []);
    assert.deepEqual(fresh.errors, []);

    // 边界：文件存在但坏了 → 必须报出来，不能静默吞掉
    fs.writeFileSync(path.join(home, "mcp.json"), "{ not json");
    const broken = loader(ctx);
    assert.equal(broken.servers.length, 0);
    assert.equal(broken.errors.length, 1);
  });
});
