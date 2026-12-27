/**
 * 工具清单自愈 —— 回归测试。
 *
 * 背景（2026-12-27）：启动时 `avatarService.sweepOnBoot()` 先给主会话写了一条留言，
 * 触发了一次「还没有 amicrew_bot / amicrew_selfupdate」的 runtime 创建；随后
 * `setSelfUpdateService` 只清理了已缓存的 `#runtimes`，看不见正在创建中的那个 ——
 * 建完的旧装配运行时被塞回池子，pi 把「这两个工具被移除」记进了会话转录。
 *
 * pi 恢复会话时 `toolsRemoved` 里记过的工具**永远停用**，之后每轮都缺。
 *
 * 两条护栏：
 *   1. 装配变更时，正在创建中的 runtime 必须按新装配重建；
 *   2. 会话转录里被记过 `toolsRemoved` 的 amicrew 工具，本次注册回来了就补激活。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { paths } from "../server/paths.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { RuntimePool } from "../server/runtime/runtimePool.ts";
import { BotRuntime } from "../server/runtime/botRuntime.ts";
import { BotDispatchService } from "../server/bots/dispatch/service.ts";
import { BotDispatchStore } from "../server/bots/dispatch/store.ts";
import { SelfUpdateService } from "../server/selfupdate/service.ts";
import { CronService } from "../server/cron/service.ts";
import { CronStore } from "../server/cron/store.ts";
import type { Bot } from "../server/protocol/types.ts";

test("装配变更时：正在创建中的 runtime 按新装配重建（不漏工具）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const pool = new RuntimePool({ bots, bus });
    const primary = bots.ensurePrimary(os.homedir());

    // 先发起创建（此刻还没有 dispatch / selfupdate），再装服务 —— 模拟启动竞态
    const pending = pool.get(primary.id);
    pool.setDispatchService(
      new BotDispatchService({
        bots,
        bus,
        scheduler: { submit: async () => ({ messageId: "m", turnId: "t", queued: false }) } as never,
        store: new BotDispatchStore(),
      }),
    );
    pool.setSelfUpdateService(
      new SelfUpdateService({
        bots,
        cwd: os.homedir(),
        gate: async () => ({ ok: true, duration_ms: 0, steps: [] }),
      }),
    );

    const rt = await pending;
    assert.ok(rt.activeToolNames().includes("amicrew_bot"), "重建后应带上 amicrew_bot");
    assert.ok(rt.activeToolNames().includes("amicrew_selfupdate"), "重建后应带上 amicrew_selfupdate");
    rt.dispose();
  });
});

test("会话转录里被记过 toolsRemoved 的 amicrew 工具，注册回来就补激活", async () => {
  await withTempHome(async (home) => {
    const bot = {
      id: "amy",
      name: "Amy",
      isPrimary: true,
      workspacePath: path.join(home, "ws"),
      skillIds: [],
      mcpIds: [],
      cronTaskIds: [],
      status: "idle",
    } as Bot;
    const bus = new EventBus();
    const bots = new BotRegistry();

    // 伪造一份转录：曾经声明过 amicrew_cron，随后又被记成 toolsRemoved
    const dir = paths.sessionsDir(bot.id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "2026-12-27T00-00-00-000Z_s_test1.jsonl");
    const now = new Date().toISOString();
    const decl = (name: string) => ({ name, description: "d", parameters: { type: "object", properties: {} } });
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "s_test1", timestamp: now, cwd: bot.workspacePath }),
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: now,
        message: {
          role: "system",
          content: "",
          timestamp: Date.now(),
          sections: { tools: "<tools>\n- read\n- bash\n- amicrew_cron\n</tools>" },
          toolsAdded: [decl("read"), decl("bash"), decl("amicrew_cron")],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "a2",
        parentId: "a1",
        timestamp: now,
        message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() },
      }),
      JSON.stringify({
        type: "message",
        id: "a3",
        parentId: "a2",
        timestamp: now,
        message: { role: "system", content: "", timestamp: Date.now(), toolsRemoved: [{ name: "amicrew_cron" }] },
      }),
    ];
    fs.writeFileSync(file, lines.join("\n") + "\n");

    const cronService = new CronService({
      store: new CronStore(),
      bus,
      bots,
      scheduler: { submit: async () => ({ messageId: "m", turnId: "t", queued: false }) } as never,
    });
    const rt = await BotRuntime.create({
      bot,
      sessionId: "s_test1",
      bus,
      cron: cronService,
    });
    assert.ok(
      rt.activeToolNames().includes("amicrew_cron"),
      `被记过 toolsRemoved 的 amicrew 工具应补激活，实际：${rt.activeToolNames().join(",")}`,
    );
    rt.dispose();
  });
});
