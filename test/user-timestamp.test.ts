/**
 * 用户消息时间戳 —— 请求前注入，不落盘。
 *
 * 守两件事：
 *   1. 格式与范围（谁能加、谁不能加、加在哪）；
 *   2. 装配（`context` 钩子是否真的接上了，且**就地改不返回新数组**）——
 *      上一轮 P4 就吃过「逻辑写好了但装配没接上」的亏，所以装配也要测。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatStamp,
  isUserAuthored,
  stampUserMessages,
  type StampMessage,
} from "../server/runtime/timestamp.ts";
import { createAmiCrewExtension, type AmiCrewExtensionOptions } from "../server/runtime/extensions.ts";

const TZ = "Asia/Shanghai";
/** 2026-11-27T06:01:00Z = 北京时间 14:01 */
const AT = Date.UTC(2026, 10, 27, 6, 1, 0);

test("格式：本机时区、分钟精度、带年份、不带偏移标签", () => {
  assert.equal(formatStamp(AT, TZ), "[2026-11-27 14:01]");
});

test("午夜归一到 00:xx（Intl 会给 24 点）", () => {
  assert.equal(formatStamp(Date.UTC(2026, 10, 26, 16, 5, 0), TZ), "[2026-11-27 00:05]");
});

test("字符串正文：前缀加在最前", () => {
  const messages: StampMessage[] = [{ role: "user", content: "消息增加时间戳功能", timestamp: AT }];
  stampUserMessages(messages, TZ);
  assert.equal(messages[0]!.content, "[2026-11-27 14:01] 消息增加时间戳功能");
});

test("多模态正文：并进首个文本块，不凭空多出一个块", () => {
  const blocks = [
    { type: "text", text: "看这张图" },
    { type: "image", data: "AA==", mimeType: "image/png" },
  ];
  const messages: StampMessage[] = [{ role: "custom", customType: "amicrew.message", content: blocks, timestamp: AT }];
  stampUserMessages(messages, TZ);
  assert.equal((messages[0]!.content as typeof blocks).length, 2);
  assert.equal(blocks[0]!.text, "[2026-11-27 14:01] 看这张图");
});

test("多模态正文：首块不是文本 → 前面补一个文本块", () => {
  const blocks = [{ type: "image", data: "AA==", mimeType: "image/png" }];
  const messages: StampMessage[] = [{ role: "user", content: blocks, timestamp: AT }];
  stampUserMessages(messages, TZ);
  assert.deepEqual(messages[0]!.content, [
    { type: "text", text: "[2026-11-27 14:01]" },
    { type: "image", data: "AA==", mimeType: "image/png" },
  ]);
});

test("Bot 回复、工具结果、回合元数据一律不加", () => {
  const messages: StampMessage[] = [
    { role: "assistant", content: [{ type: "text", text: "收到" }], timestamp: AT },
    { role: "toolResult", content: "ok", timestamp: AT },
    { role: "custom", customType: "amicrew.turn", content: "", timestamp: AT },
    { role: "custom", customType: "amicrew.steer", content: "补充", timestamp: AT },
  ];
  const before = JSON.stringify(messages);
  stampUserMessages(messages, TZ);
  assert.equal(JSON.stringify(messages), before);
});

test("用户消息的两种形态都算：role=user 与 customType=amicrew.message", () => {
  assert.equal(isUserAuthored({ role: "user" }), true);
  assert.equal(isUserAuthored({ role: "custom", customType: "amicrew.message" }), true);
  // 历史遗留的 mypy.* / mypi.* 会话也要认（读旧会话时才会出现）
  assert.equal(isUserAuthored({ role: "custom", customType: "mypi.message" }), true);
  assert.equal(isUserAuthored({ role: "custom", customType: "mypy.message" }), true);
  assert.equal(isUserAuthored({ role: "custom", customType: "amicrew.turn" }), false);
  assert.equal(isUserAuthored({ role: "assistant" }), false);
});

test("没有 timestamp 的消息原样放过（不编一个时刻）", () => {
  const messages: StampMessage[] = [{ role: "user", content: "老消息" }];
  stampUserMessages(messages, TZ);
  assert.equal(messages[0]!.content, "老消息");
});

test("同一份历史渲染两次字节一致（不破坏 prompt cache 前缀）", () => {
  const make = (): StampMessage[] => [{ role: "user", content: "同一句话", timestamp: AT }];
  const a = make();
  const b = make();
  stampUserMessages(a, TZ);
  stampUserMessages(b, TZ);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

/** 假 pi：只实现扩展用到的那两个方法。 */
function factoryOf(opts: AmiCrewExtensionOptions) {
  const handlers = new Map<string, (event: unknown) => unknown>();
  const ext = createAmiCrewExtension(opts) as unknown as { factory: (pi: unknown) => void };
  ext.factory({
    on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler),
  });
  const handler = handlers.get("context");
  assert.ok(handler, "扩展应注册 context 钩子");
  return handler as (event: { type: "context"; messages: StampMessage[] }) => unknown;
}

test("装配：context 钩子就地改写，且不返回 messages", () => {
  const hook = factoryOf({ getPrompt: () => ({ sections: {} }) });
  const messages: StampMessage[] = [{ role: "user", content: "你好", timestamp: AT }];
  const result = hook({ type: "context", messages });
  // 返回新数组会让 pi 走 restoreSystemMessages 重排前缀 → 必须返回 undefined
  assert.equal(result, undefined);
  assert.match(String(messages[0]!.content), /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] 你好$/);
});
