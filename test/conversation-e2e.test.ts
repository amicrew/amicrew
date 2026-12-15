/**
 * 对话闭环端到端 —— 真实模型、真实 session 文件。
 *
 * 默认跳过：需要模型凭证与网络。
 * 开启：AMICREW_E2E=1 AMICREW_E2E_AUTH=~/.pi/agent node --test test/conversation-e2e.test.ts
 *
 * 验收（P1）：
 *   - 用户输入在 session 文件里**只出现一次**；
 *   - 事件序列完整：message.created → turn.created → turn.started → turn.output.* → turn.completed；
 *   - message.list / turn.get 能读回消息与回合；
 *   - 同一 clientToken 重复调用不产生第二个回合。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withTempHome } from "./helpers.ts";

const ENABLED = process.env.AMICREW_E2E === "1";
const AUTH_SRC = process.env.AMICREW_E2E_AUTH ?? path.join(os.homedir(), ".pi", "agent");

/** 复制本机 pi 的模型凭证到临时 agentDir。 */
function seedCredentials(): boolean {
  if (!fs.existsSync(path.join(AUTH_SRC, "auth.json"))) return false;
  for (const f of ["auth.json", "models.json", "settings.json"]) {
    const p = path.join(AUTH_SRC, f);
    if (fs.existsSync(p)) fs.copyFileSync(p, path.join(process.env.AMICREW_HOME!, f));
  }
  return true;
}

test("对话闭环：输入只落盘一次 + 事件完整 + 可读回", async (t) => {
  if (!ENABLED) {
    t.skip("需要 AMICREW_E2E=1 与模型凭证");
    return;
  }

  await withTempHome(async () => {
    if (!seedCredentials()) {
      t.skip("本机没有可用的模型凭证");
      return;
    }

    const { BotRegistry } = await import("../server/bots/registry.ts");
    const { EventBus } = await import("../server/events/bus.ts");
    const { SessionIndex } = await import("../server/storage/index.ts");
    const { RuntimePool } = await import("../server/runtime/runtimePool.ts");
    const { TurnScheduler } = await import("../server/runtime/turnScheduler.ts");
    const { IdempotencyStore } = await import("../server/idempotency/store.ts");
    const { createRegistry } = await import("../server/rpc/methods.ts");

    const bots = new BotRegistry();
    const bus = new EventBus();
    const index = new SessionIndex();
    const bot = bots.ensurePrimary(path.join(process.env.AMICREW_HOME!, "ws"));
    bots.ensureSessionId(bot.id);

    const pool = new RuntimePool({ bots, bus });
    const scheduler = new TurnScheduler(pool);
    const idem = new IdempotencyStore();
    const registry = createRegistry({
      bots, bus, index,
      startedAt: Date.now(), version: "0.1.0",
      runtimePool: pool, scheduler, idempotency: idem,
    });

    const topics: string[] = [];
    bus.subscribe({ push: (e) => topics.push(e.topic), replay: (s) => bus.replay(s) });

    const send = await registry.call(
      "message.send",
      { botId: bot.id, text: "用一句话回答：1+1 等于几？", clientToken: "e2e-tok-1" },
      { bus, requestId: "e2e" },
    ) as { messageId: string; turnId: string };

    // 幂等：同 token 重复调用返回同一结果
    const again = await registry.call(
      "message.send",
      { botId: bot.id, text: "用一句话回答：1+1 等于几？", clientToken: "e2e-tok-1" },
      { bus, requestId: "e2e" },
    ) as { messageId: string; turnId: string };
    assert.deepEqual(again, send);

    // 等回合结束
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (topics.includes("turn.completed")) break;
    }

    assert.ok(topics.includes("turn.completed"), "回合未在预期时间内完成");
    assert.ok(topics.includes("message.created"));
    assert.ok(topics.includes("turn.created"));
    assert.ok(topics.includes("turn.started"));
    assert.ok(topics.includes("turn.output.snapshot"));

    // 输入在 session 文件里只出现一次
    const dir = path.join(process.env.AMICREW_HOME!, "bots", bot.id, "sessions");
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1, "应当只有一条会话文件");
    const lines = fs
      .readFileSync(path.join(dir, files[0]!), "utf8")
      .trim()
      .split("\n");
    const customMessages = lines
      .map((l) => JSON.parse(l))
      .filter((e) => e.type === "custom_message");
    assert.equal(customMessages.length, 1, "用户输入应只落盘一次");

    // message.list 能读回
    const list = (await registry.call(
      "message.list",
      { botId: bot.id },
      { bus, requestId: "e2e" },
    )) as { messages: unknown[]; turns: unknown[] };
    assert.equal(list.messages.length, 1);
    assert.equal(list.turns.length, 1);

    const msg = list.messages[0] as { id: string; text: string; createdAt: number };
    assert.equal(msg.id, send.messageId);
    assert.equal(typeof msg.createdAt, "number", "createdAt 必须是毫秒数");

    // turn.get 能读回
    const got = (await registry.call(
      "turn.get",
      { turnId: send.turnId },
      { bus, requestId: "e2e" },
    )) as { turn: { status: string; answer?: string } };
    assert.equal(got.turn.status, "completed");
    assert.ok((got.turn.answer ?? "").length > 0, "回合应有答复");

    pool.disposeAll();
  });
});
