/**
 * 插件清单 —— 读写、启停同步、外来包保留。
 *
 * 不测真实安装（要网络）；安装路径由 pi 的包管理器负责。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { readPluginFile, upsertPlugin, removePlugin } from "../server/plugins/store.ts";
import { PluginManager, derivePluginId } from "../server/plugins/manager.ts";

test("插件 id 推导：npm / git / 本地路径", () => {
  assert.equal(derivePluginId("npm:pi-mcp-adapter"), "pi-mcp-adapter");
  assert.equal(derivePluginId("npm:pi-mcp-adapter@7.0.1"), "pi-mcp-adapter");
  assert.equal(derivePluginId("npm:@scope/pkg@1.0.0"), "@scope/pkg");
  assert.equal(derivePluginId("git:https://github.com/foo/bar.git"), "bar");
  assert.equal(derivePluginId("D:/dev/my-plugin"), "my-plugin");
});

test("清单文件：不存在 → 空清单；写入后可读回", async () => {
  await withTempHome((home) => {
    const file = path.join(home, "plugins.json");
    assert.deepEqual(readPluginFile(), { version: 1, plugins: [] });

    upsertPlugin({
      id: "demo",
      source: "npm:demo",
      enabled: true,
      installedAt: "2026-01-01T00:00:00.000Z",
    });
    const read = readPluginFile();
    assert.equal(read.plugins.length, 1);
    assert.equal(read.plugins[0]!.source, "npm:demo");
    assert.ok(fs.existsSync(file));

    removePlugin("demo");
    assert.equal(readPluginFile().plugins.length, 0);
  });
});

test("清单文件损坏 → 当作空清单，不抛", async () => {
  await withTempHome((home) => {
    fs.writeFileSync(path.join(home, "plugins.json"), "{ not json");
    assert.deepEqual(readPluginFile(), { version: 1, plugins: [] });
  });
});

test("同步：启用的插件进 settings.packages，停用的摘掉", async () => {
  await withTempHome((home) => {
    const manager = new PluginManager({ cwd: home, agentDir: home });
    upsertPlugin({
      id: "demo",
      source: "npm:demo",
      enabled: true,
      installedAt: "2026-01-01T00:00:00.000Z",
    });
    manager.syncEnabledToSettings();

    const settingsFile = path.join(home, "settings.json");
    const packages = (): string[] =>
      (JSON.parse(fs.readFileSync(settingsFile, "utf8")).packages ?? []) as string[];
    assert.deepEqual(packages(), ["npm:demo"]);

    manager.setEnabled("demo", false);
    assert.deepEqual(packages(), []);

    manager.setEnabled("demo", true);
    assert.deepEqual(packages(), ["npm:demo"]);
  });
});

test("同步：外来包的过滤字段不被拍平", async () => {
  await withTempHome((home) => {
    fs.writeFileSync(
      path.join(home, "settings.json"),
      JSON.stringify({ packages: [{ source: "npm:with-filter", extensions: ["-x"] }] }),
    );
    const manager = new PluginManager({ cwd: home, agentDir: home });
    manager.syncEnabledToSettings();

    const packages = (JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8")).packages ??
      []) as unknown[];
    assert.deepEqual(packages, [{ source: "npm:with-filter", extensions: ["-x"] }]);
  });
});

test("同步：内容没变时不重写 settings.json", async () => {
  await withTempHome((home) => {
    const file = path.join(home, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ packages: ["npm:demo"], theme: "dark" }));
    const before = fs.statSync(file).mtimeMs;
    const manager = new PluginManager({ cwd: home, agentDir: home });
    upsertPlugin({
      id: "demo",
      source: "npm:demo",
      enabled: true,
      installedAt: "2026-01-01T00:00:00.000Z",
    });
    manager.syncEnabledToSettings();
    assert.equal(fs.statSync(file).mtimeMs, before, "内容没变就不该重写文件");
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).theme, "dark");
  });
});

test("同步：外来包（pi CLI 装的）原样保留", async () => {
  await withTempHome((home) => {
    fs.writeFileSync(
      path.join(home, "settings.json"),
      JSON.stringify({ packages: ["npm:from-pi-cli"] }),
    );
    const manager = new PluginManager({ cwd: home, agentDir: home });
    upsertPlugin({
      id: "demo",
      source: "npm:demo",
      enabled: true,
      installedAt: "2026-01-01T00:00:00.000Z",
    });
    manager.syncEnabledToSettings();

    const packages = (JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8")).packages ??
      []) as string[];
    assert.ok(packages.includes("npm:from-pi-cli"));
    assert.ok(packages.includes("npm:demo"));
    assert.deepEqual(manager.listForeign(), ["npm:from-pi-cli"]);
  });
});
