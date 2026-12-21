/**
 * 提示词注入的装配层 —— 扩展的 `before_agent_start` / `context_with_system`
 * 到底怎么用 `PromptPlan`。
 *
 * 为什么要单独测：`buildPromptPlan` 只管拼字符串（`prompts.test.ts` 已覆盖），
 * 真正把它塞进 pi 的是这两个 handler。上一轮（P4 留言通道）就吃过亏 ——
 * 逻辑写好了但装配没接上，测试只测了工具实例，结果是假绿。
 * 这里从 `createAmiCrewExtension` 侧起手，测的是「装配」而不是「拼装」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAmiCrewExtension, type AmiCrewExtensionOptions } from "../server/runtime/extensions.ts";
import { AMICREW_PREAMBLE } from "../server/runtime/prompts.ts";

type Event = {
  type: "before_agent_start";
  messageType: "user" | "custom";
  prompt: string;
  systemPromptOptions: { sections?: Record<string, string> } & Record<string, unknown>;
};

/** 扩展对象的形态有两种（工厂函数 / 带 factory 的对象），统一取工厂。 */
function factoryOfExtension(ext: unknown): (pi: unknown) => void {
  if (typeof ext === "function") return ext as (pi: unknown) => void;
  const factory = (ext as { factory?: unknown }).factory;
  if (typeof factory !== "function") throw new Error("不是扩展");
  return factory as (pi: unknown) => void;
}

/** 假 pi：把扩展注册的所有 handler 按事件名收进 Map。 */
function handlersOf(opts: AmiCrewExtensionOptions): Map<string, (event: unknown) => unknown> {
  const handlers = new Map<string, (event: unknown) => unknown>();
  factoryOfExtension(createAmiCrewExtension(opts))({
    on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler),
  });
  return handlers;
}

/** 只取 `before_agent_start` 钩子。 */
function startHookOf(opts: AmiCrewExtensionOptions): (event: Event) => unknown {
  const start = handlersOf(opts).get("before_agent_start");
  assert.ok(start, "扩展应注册 before_agent_start 钩子");
  return start as (event: Event) => unknown;
}

function event(prompt = "hi"): Event {
  return {
    type: "before_agent_start",
    messageType: "user",
    prompt,
    systemPromptOptions: { sections: { preamble: "pi 自己的前言" } },
  };
}

test("只合并 sections，不覆盖整段提示词", () => {
  const hook = startHookOf({ getPrompt: () => ({ sections: { bot_prompt: "Bot 规则" } }) });
  const ev = event();
  const result = hook(ev);
  assert.equal(result, undefined, "不能返回 systemPrompt —— 那会顶掉 pi 的 tools / rules");
  assert.deepEqual(ev.systemPromptOptions.sections, {
    preamble: "pi 自己的前言",
    bot_prompt: "Bot 规则",
  });
});

test("渠道来源标注照旧改写（不因为提示词注入被跳过）", () => {
  const hook = startHookOf({
    getPrompt: () => ({ sections: { bot_prompt: "Bot 规则" } }),
    transformUserMessage: (text) => `[飞书 · 张三] ${text}`,
  });
  const ev = event("原文");
  hook(ev);
  assert.equal(ev.prompt, "[飞书 · 张三] 原文");
});

test("custom 消息不套渠道标注，但提示词照旧注入", () => {
  const hook = startHookOf({
    getPrompt: () => ({ sections: { bot_prompt: "Bot 规则" } }),
    transformUserMessage: (text) => `[飞书 · 张三] ${text}`,
  });
  const ev = { ...event("定时任务正文"), messageType: "custom" as const };
  hook(ev);
  assert.equal(ev.prompt, "定时任务正文");
  assert.deepEqual(ev.systemPromptOptions.sections, {
    preamble: "pi 自己的前言",
    bot_prompt: "Bot 规则",
  });
});

test("装配层接上了 context_with_system：请求前摘掉 pi 的 preamble / docs / cwd", () => {
  const handlers = handlersOf({ getPrompt: () => ({ sections: {} }) });
  const trim = handlers.get("context_with_system");
  assert.ok(trim, "扩展应注册 context_with_system 钩子（否则摘段没地方生效）");

  const head = {
    role: "system",
    content: "",
    toolsAdded: [{ name: "read" }],
    sections: {
      preamble: "pi 自己的前言",
      tools: "<tools>…</tools>",
      rules: "<rules>…</rules>",
      docs: "<docs>…</docs>",
      cwd: "<cwd>C:/ws</cwd>",
      bot_prompt: "<bot_prompt>Bot 规则</bot_prompt>",
    },
  };
  const messages = [head, { role: "user", content: "hi" }];
  // 就地改写、不返回新数组 —— 头部 system 消息（带 toolsAdded）必须留在原位
  const result = trim({ type: "context_with_system", messages }) as
    | { messages?: unknown[] }
    | undefined;
  assert.equal(result, undefined, "不应返回新数组（就地改写）");
  assert.equal(messages[0], head, "头部 system 消息仍在 index 0");
  assert.deepEqual(head.toolsAdded, [{ name: "read" }]);
  assert.equal(head.sections.preamble, AMICREW_PREAMBLE);
  assert.equal("docs" in head.sections, false);
  assert.equal("cwd" in head.sections, false);
  assert.equal(head.sections.tools, "<tools>…</tools>");
  assert.equal(head.sections.rules, "<rules>…</rules>");
  assert.equal(head.sections.bot_prompt, "<bot_prompt>Bot 规则</bot_prompt>");
});
