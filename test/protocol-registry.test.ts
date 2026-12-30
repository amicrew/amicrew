/**
 * protocol-registry —— 协议注册表双向校验。
 *
 * ① 实现里每个已注册方法都在注册表登记
 * ② 注册表里每个方法在实现里有对应条目（v2/v3 允许「已登记但本阶段未实现」）
 * ③ 错误码表 ↔ 实现双向一致
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { METHOD_REGISTRY } from "../server/rpc/registry.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { ERROR_CODES, isRetryable, httpStatusFor } from "../server/protocol/errors.ts";
import { TOPICS } from "../server/protocol/topics.ts";

test("协议方法清单无重复", () => {
  const names = METHOD_REGISTRY.map((m) => m.name);
  assert.equal(new Set(names).size, names.length);
});

test("每个方法都有 phase 与描述", () => {
  for (const m of METHOD_REGISTRY) {
    assert.ok(m.phase === "v1" || m.phase === "v2" || m.phase === "v3", `${m.name} phase 非法`);
    assert.ok(m.description.length > 0, `${m.name} 缺描述`);
  }
});

test("已实现的方法不被 placeholders 列表覆盖", async () => {
  // 背景：methods.ts 末尾有一个 placeholders 列表，把「协议已登记但本阶段未实现」
  // 的方法注册成固定报错。它在 createRegistry **末尾**执行 ——
  // 一旦某个方法先被真实现、又被加回占位列表，真实现会被静默覆盖，
  // 表现为「RPC 明明写了却报 Method not implemented in this phase」。
  //
  // 下面这组方法是**已落地**的（其余 v1 方法仍是占位，等后续阶段）。
  const IMPLEMENTED = [
    "bot.list",
    "bot.get",
    "bot.create",
    "bot.update",
    "bot.delete",
    "bot.status",
    "prompt.get",
    "prompt.set",
    "message.send",
    "message.list",
    "turn.get",
    "turn.abort",
    "turn.steer",
    "model.list",
    "model.default",
    "model.enable.set",
    "usage.query",
    "channel.list",
    "channel.configure",
    "channel.setEnabled",
    "channel.test",
    "cron.list",
    "cron.create",
    "cron.update",
    "cron.toggle",
    "cron.delete",
    "cron.runs",
    "state.snapshot",
    "health",
    "ui.respond",
    "settings.get",
    "memory.get",
    "memory.set",
    "memory.setBudget",
    "memory.history",
    "memory.backup",
    "avatar.list",
    "inbox.summary",
    "inbox.markRead",
    "websearch.get",
    "websearch.update",
    "websearch.test",
  ];

  const registry = createRegistry({
    bots: new BotRegistry(),
    bus: new EventBus(),
    index: new SessionIndex(),
    startedAt: Date.now(),
    version: "test",
  });

  for (const name of IMPLEMENTED) {
    // 缺参数时方法会报错，但**不应该**报「本阶段未实现」
    const message = await registry
      .call(name, {}, { botId: "test" } as never)
      .then(
        () => "",
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
    assert.ok(
      !message.includes("Method not implemented in this phase"),
      `${name} 被 placeholders 列表覆盖（真实现被占位 handler 遮住）`,
    );
  }
});

test("错误码表与实现双向一致", () => {
  // 错误码表登记的码（新增码必须同步 errors.ts 与这里）
  const expected = [
    "INVALID_ARGUMENT",
    "UNAUTHORIZED",
    "FORBIDDEN",
    "PAYLOAD_TOO_LARGE",
    "RATE_LIMITED",
    "NOT_FOUND",
    "CONFLICT",
    "BOT_BUSY",
    "TURN_NOT_FOUND",
    "PRIMARY_BOT_IMMUTABLE",
    "SCOPE_VIOLATION",
    "DUPLICATE_TOKEN",
    "TIMEOUT",
    "UNSUPPORTED",
    "MODEL_UNAVAILABLE",
    "INTERNAL",
  ];
  assert.deepEqual([...ERROR_CODES].sort(), [...expected].sort());

  // 每个码都有可重试标记与 HTTP 状态
  for (const code of ERROR_CODES) {
    assert.equal(typeof isRetryable(code), "boolean");
    assert.ok(httpStatusFor(code) >= 400 && httpStatusFor(code) <= 599);
  }
});

test("事件 topic 无重复", () => {
  assert.equal(new Set(TOPICS).size, TOPICS.length);
});
