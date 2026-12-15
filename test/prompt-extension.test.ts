/**
 * 提示词注入的装配层 —— 扩展的 `before_agent_start` 到底怎么用 `PromptPlan`。
 *
 * 为什么要单独测：`buildPromptPlan` 只管拼字符串（`prompts.test.ts` 已覆盖），
 * 真正把它塞进 pi 的是这个 handler。上一轮（P4 留言通道）就吃过亏 ——
 * 逻辑写好了但装配没接上，测试只测了工具实例，结果是假绿。
 * 这里从 `createAmiCrewExtension` 侧起手，测的是「装配」而不是「拼装」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAmiCrewExtension, type AmiCrewExtensionOptions } from "../server/runtime/extensions.ts";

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

/** 假 pi：只实现扩展用到的那两个方法。 */
function factoryOf(opts: AmiCrewExtensionOptions) {
  const handlers = new Map<string, (event: unknown) => unknown>();
  factoryOfExtension(createAmiCrewExtension(opts))({
    on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler),
  });
  const start = handlers.get("before_agent_start");
  assert.ok(start, "扩展应注册 before_agent_start 钩子");
  return start as (event: Event) => { systemPrompt?: string } | undefined;
}

function event(prompt = "hi"): Event {
  return {
    type: "before_agent_start",
    messageType: "user",
    prompt,
    systemPromptOptions: { sections: { preamble: "pi 自己的前言" } },
  };
}

test("追加模式：只合并 sections，不改整段提示词", () => {
  const hook = factoryOf({ getPrompt: () => ({ sections: { bot_prompt: "Bot 规则" } }) });
  const ev = event();
  const result = hook(ev);
  assert.equal(result?.systemPrompt, undefined);
  assert.deepEqual(ev.systemPromptOptions.sections, {
    preamble: "pi 自己的前言",
    bot_prompt: "Bot 规则",
  });
});

test("替换模式：返回 systemPrompt，且不再动 sections", () => {
  const hook = factoryOf({
    getPrompt: () => ({ sections: {}, systemPrompt: "全局规则\n\n<bot_prompt>\nBot 规则\n</bot_prompt>" }),
  });
  const ev = event();
  const result = hook(ev);
  assert.equal(result?.systemPrompt, "全局规则\n\n<bot_prompt>\nBot 规则\n</bot_prompt>");
  // 替换模式下 pi 忽略 sections —— 我们也不该往里写（写了会让人误以为还有一段）
  assert.deepEqual(ev.systemPromptOptions.sections, { preamble: "pi 自己的前言" });
});

test("替换模式仍然会改写渠道来源标注（不能提前 return 把它跳过）", () => {
  const hook = factoryOf({
    getPrompt: () => ({ sections: {}, systemPrompt: "全局规则" }),
    transformUserMessage: (text) => `[飞书 · 张三] ${text}`,
  });
  const ev = event("原文");
  const result = hook(ev);
  assert.equal(ev.prompt, "[飞书 · 张三] 原文");
  assert.equal(result?.systemPrompt, "全局规则");
});

test("custom 消息不套渠道标注，但提示词照旧注入", () => {
  const hook = factoryOf({
    getPrompt: () => ({ sections: {}, systemPrompt: "全局规则" }),
    transformUserMessage: (text) => `[飞书 · 张三] ${text}`,
  });
  const ev = { ...event("定时任务正文"), messageType: "custom" as const };
  const result = hook(ev);
  assert.equal(ev.prompt, "定时任务正文");
  assert.equal(result?.systemPrompt, "全局规则");
});
