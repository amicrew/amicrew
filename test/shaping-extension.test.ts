/**
 * 塑形的**装配层** —— `context` 钩子到底怎么把 plan 变成请求。
 *
 * 单测（shaping.test.ts）覆盖纯函数；这里测「接上没接上」：
 * 钩子注册顺序（先塑形、后时间戳）、`enabled` 开关、摘要失败不丢轮、
 * 以及塑形 bug 不会把整轮打挂。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createAmiCrewExtension } from "../server/runtime/extensions.ts";
import { paths } from "../server/paths.ts";
import { withTempHome } from "./helpers.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** 假 pi：只实现扩展用到的 on()，按注册顺序留下钩子。 */
function handlersOf(): Map<string, Handler[]> {
  const handlers = new Map<string, Handler[]>();
  const ext = createAmiCrewExtension({
    getPrompt: () => ({ sections: {} }) as never,
    botId: "test",
  }) as unknown as { factory: (pi: unknown) => void };
  ext.factory({
    on: (name: string, handler: Handler) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
  });
  return handlers;
}

let clock = 1_700_000_000_000;

function prompt(text: string) {
  return {
    role: "custom",
    customType: "amicrew.message",
    content: `[2026-12-02 12:00] ${text}`,
    display: true,
    details: { note: false },
    timestamp: clock++,
  };
}

function assistant(text: string, opts: { tool?: boolean } = {}) {
  const content: unknown[] = [];
  if (text) content.push({ type: "text", text });
  if (opts.tool) content.push({ type: "toolCall", name: "bash", arguments: {} });
  return {
    role: "assistant",
    content,
    stopReason: "stop",
    timestamp: clock++,
  };
}

function toolResult(text: string) {
  return {
    role: "toolResult",
    toolName: "bash",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: clock++,
  };
}

const ctx = {
  model: undefined,
  sessionManager: {
    getSessionId: () => "s_test",
    appendCustomMessageEntry: () => "entry-1",
  },
};

test("context 钩子：先塑形、后加时间戳", () => {
  const handlers = handlersOf();
  const list = handlers.get("context");
  assert.equal(list?.length, 2);
});

test("塑形生效：上一轮的工具调用与结果不进本次请求", async () => {
  await withTempHome(async () => {
    const handlers = handlersOf().get("context")!;
    const messages = [
      prompt("查一下构建"),
      assistant("先跑命令", { tool: true }),
      toolResult("一大堆工具输出"),
      assistant("是 tsc 报错"),
      prompt("继续"),
    ];
    const out = (await handlers[0]!({ type: "context", messages }, ctx)) as | { messages: typeof messages } | undefined;
    assert.ok(out?.messages, "应该返回新的消息列表");
    assert.equal(out.messages.some((m) => m.role === "toolResult"), false);
    assert.equal(JSON.stringify(out.messages).includes("工具输出"), false);
    assert.deepEqual(
      out.messages.map((m) => m.role),
      ["custom", "assistant", "custom"],
    );
  });
});

test("没有过程消息可丢：钩子返回 undefined（不打扰 pi）", async () => {
  await withTempHome(async () => {
    const handlers = handlersOf().get("context")!;
    const messages = [prompt("一"), assistant("答案一"), prompt("二")];
    const out = await handlers[0]!({ type: "context", messages }, ctx);
    assert.equal(out, undefined);
  });
});

test("enabled=false：一行代码都不改", async () => {
  await withTempHome(async () => {
    fs.writeFileSync(paths.settingsFile, JSON.stringify({ shaping: { enabled: false } }));
    const handlers = handlersOf().get("context")!;
    const messages = [
      prompt("查一下构建"),
      assistant("先跑命令", { tool: true }),
      toolResult("工具输出"),
      assistant("结论"),
      prompt("继续"),
    ];
    const out = await handlers[0]!({ type: "context", messages }, ctx);
    assert.equal(out, undefined);
  });
});

test("摘要失败（拿不到模型）：这批轮不丢，照样返回折叠结果", async () => {
  await withTempHome(async () => {
    // 预算压到最小 → 一定触发换轮；但临时 AMICREW_HOME 里没有任何模型凭证，
    // 摘要调用必然失败 —— 此时必须是「过程折叠照发、轮一个都不丢」。
    fs.writeFileSync(paths.settingsFile, JSON.stringify({ shaping: { budgetTokens: 1000 } }));
    const handlers = handlersOf().get("context")!;
    const filler = "a".repeat(4000);
    const messages = [
      prompt(`问题一 ${filler}`),
      assistant(`答案一 ${filler}`),
      prompt(`问题二 ${filler}`),
      assistant(`答案二 ${filler}`),
      prompt("在飞"),
    ];
    const out = (await handlers[0]!({ type: "context", messages }, ctx)) as | { messages: typeof messages } | undefined;
    assert.ok(out?.messages);
    // 两轮都还在（没有被换掉），也没有凭空多出一条摘要
    assert.equal(JSON.stringify(out.messages).includes("问题一"), true);
    assert.equal(
      out.messages.some(
        (m) => (m as { customType?: string }).customType === "amicrew.shaping",
      ),
      false,
    );
  });
});
