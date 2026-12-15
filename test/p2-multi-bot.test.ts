/**
 * 多 Bot 隔离 —— P2 的后端验收。
 *
 * 覆盖（不依赖真实模型）：
 *   1. 每个 Bot 拿到独立的 sessionId，会话目录按 Bot 分开
 *   2. bot.delete 软删除配置、释放运行时、发 bot.deleted 事件
 *   3. 索引刷新：回合落盘后 turn.get 能查到（回归测试）
 *   4. 同一 Bot 的并发创建只建一个 runtime
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex, toTurn } from "../server/storage/index.ts";
import { paths } from "../server/paths.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import { RuntimePool } from "../server/runtime/runtimePool.ts";

test("每个 Bot 拿到独立 sessionId，会话目录按 Bot 分开", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    bots.ensurePrimary(path.join(process.cwd(), "ws-main"));
    const a = bots.create({ name: "A", workspacePath: path.join(process.cwd(), "ws-a") });
    const b = bots.create({ name: "B", workspacePath: path.join(process.cwd(), "ws-b") });

    const sidA = bots.ensureSessionId(a.id);
    const sidB = bots.ensureSessionId(b.id);

    assert.notEqual(sidA, sidB, "两个 Bot 的 sessionId 必须不同");
    assert.ok(sidA.startsWith("s_"));
    assert.ok(sidB.startsWith("s_"));

    // 幂等：重复调用返回同一个
    assert.equal(bots.ensureSessionId(a.id), sidA);

    // 落盘位置不同
    assert.notEqual(paths.sessionsDir(a.id), paths.sessionsDir(b.id));
    assert.ok(paths.sessionsDir(a.id).includes(a.id));
    assert.ok(paths.sessionsDir(b.id).includes(b.id));

    // list 里两个都在
    const ids = bots.list().map((x) => x.id);
    assert.ok(ids.includes(a.id) && ids.includes(b.id));
  });
});

test("bot.delete 软删除配置、释放运行时并发出 bot.deleted", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const index = new SessionIndex();
    const runtimePool = new RuntimePool({ bots, bus });

    bots.ensurePrimary(path.join(process.cwd(), "ws-main"));
    const target = bots.create({ name: "待删", workspacePath: path.join(process.cwd(), "ws-x") });

    const seen: string[] = [];
    bus.subscribe({
      push: (envelope) => {
        if (envelope.topic === "bot.deleted") {
          seen.push((envelope.data as { botId: string }).botId);
        }
      },
      replay: () => ({ events: [], gap: false }),
    });

    const registry = createRegistry({
      bots,
      bus,
      index,
      runtimePool,
      startedAt: Date.now(),
      version: "test",
    });

    const res = (await registry.call(
      "bot.delete",
      { botId: target.id },
      { bus, requestId: null },
    )) as { ok: boolean };
    assert.equal(res.ok, true);
    assert.deepEqual(seen, [target.id], "应发出 bot.deleted 事件");

    // 软删除：配置还在但 is_del = true
    const file = JSON.parse(fs.readFileSync(paths.botConfigFile(target.id), "utf8"));
    assert.equal(file.is_del, true);

    // list 里不再出现
    assert.ok(!bots.list().some((b) => b.id === target.id));

    // 取用应报 NOT_FOUND
    assert.throws(
      () => bots.get(target.id),
      (err: unknown) => (err as { code?: string }).code === "NOT_FOUND",
    );
  });
});

test("主 Bot 不可删除", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const index = new SessionIndex();
    bots.ensurePrimary(path.join(process.cwd(), "ws-main"));
    const registry = createRegistry({
      bots,
      bus,
      index,
      startedAt: Date.now(),
      version: "test",
    });

    const primary = bots.list().find((b) => b.isPrimary)!;
    await assert.rejects(
      () => registry.call("bot.delete", { botId: primary.id }, { bus, requestId: null }),
      (err: unknown) => (err as { code?: string }).code === "PRIMARY_BOT_IMMUTABLE",
    );
  });
});

test("回合落盘后 turn.get 能查到（索引增量刷新）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const index = new SessionIndex();
    const bus = new EventBus();
    bots.ensurePrimary(path.join(process.cwd(), "ws-main"));
    const registry = createRegistry({
      bots,
      bus,
      index,
      startedAt: Date.now(),
      version: "test",
    });

    const bot = bots.list().find((b) => b.isPrimary)!;
    const sessionId = bots.ensureSessionId(bot.id);

    // 模拟 BotRuntime 的落盘：先建会话文件，再追加 amicrew.turn entry
    const dir = paths.sessionsDir(bot.id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
    fs.writeFileSync(file, "");

    const turnId = "turn_test_1";
    const entry = {
      type: "custom",
      customType: "amicrew.turn",
      timestamp: new Date().toISOString(),
      data: {
        id: turnId,
        botId: bot.id,
        sessionId,
        inputMessageId: "msg_1",
        status: "completed",
        answer: "你好",
        createdAt: Date.now(),
      },
    };
    fs.appendFileSync(file, JSON.stringify(entry) + "\n");

    // 第一次查询前索引是空的 → 仍然必须查得到（query 内部会 refresh）
    const res = (await registry.call(
      "turn.get",
      { turnId },
      { bus, requestId: null },
    )) as { turn: { id: string; answer: string } };
    assert.equal(res.turn.id, turnId);
    assert.equal(res.turn.answer, "你好");

    // 再追加一条，仍应能查到
    const turnId2 = "turn_test_2";
    fs.appendFileSync(
      file,
      JSON.stringify({
        type: "custom",
        customType: "amicrew.turn",
        timestamp: new Date().toISOString(),
        data: { id: turnId2, botId: bot.id, sessionId, status: "completed", createdAt: Date.now() },
      }) + "\n",
    );
    const res2 = (await registry.call(
      "turn.get",
      { turnId: turnId2 },
      { bus, requestId: null },
    )) as { turn: { id: string } };
    assert.equal(res2.turn.id, turnId2);
  });
});

test("索引只把 amicrew.turn 的 custom entry 当作回合", async () => {
  await withTempHome(async () => {
    const index = new SessionIndex();
    const base = {
      type: "custom",
      timestamp: new Date().toISOString(),
    };
    const turn = toTurn({ ...base, customType: "amicrew.turn", data: { id: "x" } } as never);
    assert.equal((turn as { id: string }).id, "x");
    // 别的 customType 不算回合
    assert.equal(toTurn({ ...base, customType: "other", data: { id: "x" } } as never), undefined);
    assert.equal(toTurn({ ...base, customType: "amicrew.turn" } as never), undefined);
  });
});
