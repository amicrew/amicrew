/**
 * 轮内补充（steer）的落盘与配对。
 *
 * 关键点：
 *   - `amicrew.steer` 是 `type:"custom"` 条目 → **不进模型上下文**；
 *   - 展示层靠它把用户插的那句话显示出来（pi 落的是原生 role:"user"，不认）；
 *   - 成对分页时它**不能当锚点**（否则会把一对劈成两半）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isSteerEntry, toMessage } from "../server/storage/index.ts";
import { selectPairPage } from "../server/storage/history.ts";
import type { Message, Turn } from "../server/protocol/types.ts";

/** 造一条 steer 条目（appendCustomEntry 的结构：数据在 entry.data）。 */
function steerEntry(data: Record<string, unknown>) {
  return {
    type: "custom",
    customType: "amicrew.steer",
    data,
    id: "e1",
    timestamp: new Date().toISOString(),
  } as never;
}

test("amicrew.steer 条目被识别", () => {
  assert.equal(isSteerEntry(steerEntry({})), true);
  // 上一代产品名（mypi）落盘的 steer 也要认（读旧会话时才会出现）
  assert.equal(
    isSteerEntry({ type: "custom", customType: "mypi.steer", data: {} } as never),
    true,
  );
  assert.equal(
    isSteerEntry({ type: "custom", customType: "amicrew.turn", data: {} } as never),
    false,
  );
  assert.equal(
    isSteerEntry({ type: "custom_message", customType: "amicrew.message" } as never),
    false,
  );
});

test("steer 条目 → Message（带 turnId / steered 标记）", () => {
  const msg = toMessage(
    steerEntry({
      botId: "leo",
      sessionId: "s1",
      messageId: "msg_1",
      turnId: "turn_1",
      createdAt: 1700000000000,
      text: "风格要科技感",
      source: { kind: "user" },
      steered: true,
    }),
  ) as Message;

  assert.equal(msg.id, "msg_1");
  assert.equal(msg.text, "风格要科技感");
  assert.equal(msg.turnId, "turn_1");
  assert.equal(msg.createdAt, 1700000000000);
  assert.equal(msg.steered, true);
  assert.deepEqual(msg.source, { kind: "user" });
});

test("非 steer 条目 → toMessage 返回 undefined", () => {
  assert.equal(toMessage({ type: "custom", customType: "amicrew.turn", data: {} } as never), undefined);
});

/** 造一条普通用户消息。 */
function userMessage(id: string, turnId: string, createdAt: number): Message {
  return {
    id,
    botId: "leo",
    sessionId: "s1",
    role: "user",
    source: { kind: "user" },
    text: id,
    createdAt,
    turnId,
  };
}

/** 造一条回合。 */
function turn(id: string, createdAt: number): Turn {
  return {
    id,
    botId: "leo",
    sessionId: "s1",
    status: "completed",
    createdAt,
    answer: "done",
    process: [],
  } as unknown as Turn;
}

test("成对分页：steer 消息不当锚点（不把一对劈成两半）", () => {
  const messages: Message[] = [
    userMessage("m1", "t1", 1000),
    userMessage("m2", "t2", 2000),
    { ...userMessage("m3", "t2", 2500), steered: true, text: "补充一句" },
    userMessage("m4", "t3", 3000),
  ];
  const turns: Turn[] = [turn("t1", 1010), turn("t2", 2010), turn("t3", 3010)];

  const page = selectPairPage(messages, turns, { pairs: 2 });

  // 两对 = t2 与 t3（锚点是 m2、m4，不是 m3）
  assert.equal(page.turns.length, 2);
  assert.deepEqual(page.turns.map((t) => t.id), ["t2", "t3"]);
  // steer 消息在窗口里（它属于那一对）
  assert.ok(page.messages.some((m) => m.id === "m3"));
  // 但它没有把 m2 挤出去
  assert.ok(page.messages.some((m) => m.id === "m2"));
});

test("成对分页：只有 steer 消息时不产生锚点（退化成按消息取）", () => {
  const messages: Message[] = [
    { ...userMessage("m1", "t1", 1000), steered: true },
    { ...userMessage("m2", "t1", 1100), steered: true },
  ];
  const turns: Turn[] = [turn("t1", 1010)];
  const page = selectPairPage(messages, turns, { pairs: 1 });
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0]!.id, "m2");
});

// ── 附件还原（读侧）────────────────────────────────────────────────────

test("普通消息条目 → 还原 attachments", () => {
  const att = {
    id: "att_ab12",
    kind: "image",
    name: "截图.png",
    mimeType: "image/png",
    size: 70,
    ref: "att_ab12",
  };
  const msg = toMessage({
    type: "custom_message",
    customType: "amicrew.message",
    id: "e1",
    timestamp: new Date().toISOString(),
    details: {
      botId: "leo",
      sessionId: "s1",
      messageId: "msg_1",
      createdAt: 1700000000000,
      text: "这张图里是什么",
      source: { kind: "user" },
      attachments: [att],
    },
  } as never) as Message as Message & { attachments?: unknown };

  assert.deepEqual(msg.attachments, [att]);
});

test("steer 条目 → 还原 attachments", () => {
  const msg = toMessage(
    steerEntry({
      botId: "leo",
      sessionId: "s1",
      messageId: "msg_2",
      turnId: "turn_1",
      createdAt: 1700000000000,
      text: "再补一张",
      source: { kind: "user" },
      steered: true,
      attachments: [{ id: "att_cd34", kind: "file", name: "需求.txt", ref: "att_cd34" }],
    }),
  ) as Message & { attachments?: unknown };

  assert.deepEqual(msg.attachments, [
    { id: "att_cd34", kind: "file", name: "需求.txt", ref: "att_cd34" },
  ]);
});

test("畸形附件条目被丢弃，不炸整页消息", () => {
  const msg = toMessage({
    type: "custom_message",
    customType: "amicrew.message",
    id: "e1",
    timestamp: new Date().toISOString(),
    details: {
      botId: "leo",
      sessionId: "s1",
      messageId: "msg_3",
      createdAt: 1700000000000,
      text: "x",
      source: { kind: "user" },
      // 缺 ref / kind 非法 / 不是对象 —— 全部丢掉
      attachments: [
        { id: "a1", kind: "file", name: "ok.txt", ref: "a1" },
        { id: "a2", kind: "file", name: "no-ref.txt" },
        { id: "a3", kind: "weird", name: "bad-kind", ref: "a3" },
        "att_string",
      ],
    },
  } as never) as Message & { attachments?: unknown };

  assert.deepEqual(msg.attachments, [{ id: "a1", kind: "file", name: "ok.txt", ref: "a1" }]);
});

test("没有 attachments 字段时不凭空造一个", () => {
  const msg = toMessage(
    steerEntry({
      botId: "leo",
      sessionId: "s1",
      messageId: "msg_4",
      createdAt: 1700000000000,
      text: "纯文字",
      source: { kind: "user" },
      steered: true,
    }),
  ) as Message & { attachments?: unknown };
  assert.equal(msg.attachments, undefined);
});
