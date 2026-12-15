/**
 * prompt-rpc —— prompt.get / prompt.set。
 *
 * 覆盖：三个作用域的读写、bot 级按 botId 隔离、清空内容、非法 scope、未知 bot。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { withTempHome } from "./helpers.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { paths } from "../server/paths.ts";
import type { RpcContext } from "../server/rpc/registry.ts";

function makeRegistry(bots: BotRegistry) {
  return createRegistry({
    bots,
    bus: new EventBus(),
    index: new SessionIndex(),
    startedAt: Date.now(),
    version: "test",
  });
}

/** RPC 上下文（提示词方法不写事件，字段只为满足签名）。 */
const CTX: RpcContext = { bus: undefined, requestId: "test" };

test("全局提示词读写 GLOBAL.md", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const registry = makeRegistry(bots);

    // 新装：文件缺失，prompt.get 先按仓库模板铺一份（不是空串）
    const fresh = (await registry.call("prompt.get", { scope: "global" }, CTX)) as {
      text: string;
      mode?: string;
    };
    assert.match(fresh.text, /用户问 amicrew 自身/, "缺失时应用默认模板初始化");
    assert.equal(fresh.mode, "append", "注入方式默认追加");

    const saved = (await registry.call("prompt.set", {
      scope: "global",
      text: "全局规则",
    }, CTX)) as { path: string; text: string };
    assert.equal(saved.text, "全局规则\n");
    assert.equal(fs.readFileSync(paths.globalPromptFile, "utf8"), "全局规则\n");

    const read = (await registry.call("prompt.get", { scope: "global" }, CTX)) as { text: string };
    assert.equal(read.text, "全局规则\n");
  });
});

test("全局提示词的注入方式存在 settings.json，与正文分开", async () => {
  await withTempHome(async () => {
    const registry = makeRegistry(new BotRegistry());

    const saved = (await registry.call(
      "prompt.set",
      { scope: "global", text: "全局规则", mode: "replace" },
      CTX,
    )) as { mode?: string };
    assert.equal(saved.mode, "replace");

    const settings = JSON.parse(fs.readFileSync(paths.settingsFile, "utf8")) as {
      globalPromptMode?: string;
    };
    assert.equal(settings.globalPromptMode, "replace");

    // 已存在别的键时不能被抹掉（settings.json 是 pi 与 amicrew 共用的）
    fs.writeFileSync(paths.settingsFile, JSON.stringify({ defaultThinkingLevel: "high" }));
    await registry.call("prompt.set", { scope: "global", text: "全局规则", mode: "append" }, CTX);
    const merged = JSON.parse(fs.readFileSync(paths.settingsFile, "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(merged.globalPromptMode, "append");
    assert.equal(merged.defaultThinkingLevel, "high");
  });
});

test("mode 只能给 global，非法值报错", async () => {
  await withTempHome(async () => {
    const registry = makeRegistry(new BotRegistry());
    await assert.rejects(
      registry.call("prompt.set", { scope: "user", text: "x", mode: "replace" }, CTX),
      /mode 只对 scope=global/,
    );
    await assert.rejects(
      registry.call("prompt.set", { scope: "global", text: "x", mode: "sideways" }, CTX),
      /Invalid mode/,
    );
  });
});

test("USER 偏好读写 USER.md", async () => {
  await withTempHome(async () => {
    const registry = makeRegistry(new BotRegistry());
    await registry.call("prompt.set", { scope: "user", text: "用户画像" }, CTX);
    assert.equal(fs.readFileSync(paths.userProfileFile, "utf8"), "用户画像\n");
  });
});

test("Bot 级提示词按 botId 隔离", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const b1 = bots.create({ name: "B1", workspacePath: "/tmp/ws" });
    const b2 = bots.create({ name: "B2", workspacePath: "/tmp/ws" });
    const registry = makeRegistry(bots);

    await registry.call("prompt.set", { scope: "bot", botId: b1.id, text: "只给 B1" }, CTX);
    assert.equal(fs.readFileSync(paths.botPromptFile(b1.id), "utf8"), "只给 B1\n");
    assert.equal(fs.existsSync(paths.botPromptFile(b2.id)), false);

    const read = (await registry.call("prompt.get", { scope: "bot", botId: b1.id }, CTX)) as {
      text: string;
    };
    assert.equal(read.text, "只给 B1\n");
  });
});

test("空串 = 清空内容（文件保留）", async () => {
  await withTempHome(async () => {
    const registry = makeRegistry(new BotRegistry());
    await registry.call("prompt.set", { scope: "global", text: "有内容" }, CTX);
    await registry.call("prompt.set", { scope: "global", text: "" }, CTX);
    assert.equal(fs.readFileSync(paths.globalPromptFile, "utf8"), "");
  });
});

test("非法 scope / 未知 bot 报错", async () => {
  await withTempHome(async () => {
    const registry = makeRegistry(new BotRegistry());
    await assert.rejects(() => registry.call("prompt.get", { scope: "nope" }, CTX), /scope/);
    await assert.rejects(() => registry.call("prompt.get", { scope: "bot" }, CTX), /botId/);
    await assert.rejects(
      () => registry.call("prompt.get", { scope: "bot", botId: "ghost" }, CTX),
      /not found/i,
    );
  });
});
