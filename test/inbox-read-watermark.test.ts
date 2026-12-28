/**
 * 已读水位（inbox.markRead / inbox.summary 的 readAt）—— 存服务端。
 *
 * 原先存浏览器 localStorage：按 origin 隔离，换端口角标就全亮一遍。
 * 这里钉住三件事：
 *   1. inbox.summary 带回 readAt（前端一次请求就够）
 *   2. inbox.markRead 推进水位并落盘到 state/read-watermarks.json
 *   3. 水位**只增不减** —— 旧请求 / 回退的 at 不能覆盖更大的值
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { paths } from "../server/paths.ts";
import { createRegistry } from "../server/rpc/methods.ts";

test("inbox.markRead：推进水位并落盘，inbox.summary 带回", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(path.join(process.cwd(), "ws"));
    const registry = createRegistry({
      bots,
      bus: new EventBus(),
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
    });
    const ctx = { bus: new EventBus(), requestId: null };

    // 初始没有水位
    const before = (await registry.call("inbox.summary", {}, ctx)) as {
      readAt: Record<string, number>;
    };
    assert.deepEqual(before.readAt, {});

    const res = (await registry.call(
      "inbox.markRead",
      { botId: primary.id, at: 1_700_000_005_500 },
      ctx,
    )) as { readAt: Record<string, number> };
    assert.equal(res.readAt[primary.id], 1_700_000_005_500);

    // 落盘：state/read-watermarks.json
    const file = paths.readWatermarkFile;
    assert.ok(fs.existsSync(file), "水位文件应已写入");
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8")) as {
      version: number;
      readAt: Record<string, number>;
    };
    assert.equal(onDisk.version, 1);
    assert.equal(onDisk.readAt[primary.id], 1_700_000_005_500);

    // 下一次 inbox.summary 直接带回
    const after = (await registry.call("inbox.summary", {}, ctx)) as {
      readAt: Record<string, number>;
    };
    assert.equal(after.readAt[primary.id], 1_700_000_005_500);
  });
});

test("inbox.markRead：水位只增不减", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(path.join(process.cwd(), "ws"));
    const registry = createRegistry({
      bots,
      bus: new EventBus(),
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
    });
    const ctx = { bus: new EventBus(), requestId: null };

    await registry.call("inbox.markRead", { botId: primary.id, at: 2_000 }, ctx);
    // 更小的 at（并发旧请求 / 客户端回退）不许把水位拉回去
    const res = (await registry.call(
      "inbox.markRead",
      { botId: primary.id, at: 1_000 },
      ctx,
    )) as { readAt: Record<string, number> };
    assert.equal(res.readAt[primary.id], 2_000);
  });
});

test("inbox.markRead：缺 at 报 INVALID_ARGUMENT", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary(path.join(process.cwd(), "ws"));
    const registry = createRegistry({
      bots,
      bus: new EventBus(),
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
    });
    await assert.rejects(
      () =>
        registry.call(
          "inbox.markRead",
          { botId: primary.id },
          { bus: new EventBus(), requestId: null },
        ),
      (err: unknown) =>
        err instanceof Error && err.message.includes("at"),
    );
  });
});

test("inbox.summary：水位文件损坏按空处理，不崩", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    bots.ensurePrimary(path.join(process.cwd(), "ws"));
    fs.mkdirSync(path.dirname(paths.readWatermarkFile), { recursive: true });
    fs.writeFileSync(paths.readWatermarkFile, "{ 这不是 json");

    const registry = createRegistry({
      bots,
      bus: new EventBus(),
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
    });
    const res = (await registry.call(
      "inbox.summary",
      {},
      { bus: new EventBus(), requestId: null },
    )) as { readAt: Record<string, number> };
    assert.deepEqual(res.readAt, {});
  });
});
