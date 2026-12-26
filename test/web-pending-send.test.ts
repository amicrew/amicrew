/**
 * 乐观回显（P19）—— 点发送后用户消息立即出现在列表里。
 *
 * 背景：`message.created` 事件由服务端在**开跑之前**发出，但它终究是一次
 * 服务端往返：网络慢 / 服务端忙时那段等待看起来就是「消息没发出去」。
 * 所以前端先插一条本地气泡，服务端回显到了再收起来。
 *
 * 这里测的是收/放的判定规则（纯函数，无 DOM）：
 *  - 回显按「同文本 + 仍未失败」匹配，先到先收；
 *  - 已标红的不收（那条要留在列表里告诉用户「这句没发出去」）；
 *  - 切 Bot / 换 Bot 快照要清空（别的 Bot 的待发项不该串到当前视图）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { reducer, initialState, type AppState, type PendingSend } from "../web/src/state/reducer.ts";
import type { Message } from "../web/src/lib/rpc.ts";

function pending(over: Partial<PendingSend> = {}): PendingSend {
  const token = over.clientToken ?? "tok-1";
  return {
    id: `local:${token}`,
    clientToken: token,
    botId: "amy",
    text: "帮我做个网页",
    createdAt: 1000,
    ...over,
  };
}

function userMessage(over: Partial<Message> = {}): Message {
  return {
    id: "msg-1",
    botId: "amy",
    sessionId: "s1",
    role: "user",
    source: { kind: "user" },
    text: "帮我做个网页",
    createdAt: 1001,
    ...over,
  };
}

/** 造一个「已经选中 amy」的初始状态。 */
function ready(over: Partial<AppState> = {}): AppState {
  return { ...initialState, currentBotId: "amy", ...over };
}

test("点发送 → 气泡立刻进列表", () => {
  const next = reducer(ready(), { type: "pending/added", pending: pending() });
  assert.equal(next.pendingSends.length, 1);
  assert.equal(next.pendingSends[0]!.text, "帮我做个网页");
});

test("别的 Bot 的待发项不进当前视图", () => {
  const next = reducer(ready(), {
    type: "pending/added",
    pending: pending({ botId: "other" }),
  });
  assert.equal(next.pendingSends.length, 0);
});

test("服务端回显到了 → 待发气泡收起（不重复显示两条）", () => {
  const withPending = ready({ pendingSends: [pending()] });
  const next = reducer(withPending, { type: "message/added", message: userMessage() });
  assert.equal(next.pendingSends.length, 0);
  assert.equal(next.messages.length, 1);
});

test("回显顺序不乱：两条同文本，先到先收", () => {
  const withPending = ready({
    pendingSends: [pending({ clientToken: "a" }), pending({ clientToken: "b" })],
  });
  const next = reducer(withPending, { type: "message/added", message: userMessage() });
  assert.deepEqual(
    next.pendingSends.map((p) => p.clientToken),
    ["b"],
  );
});

test("已标红的待发气泡不被回显收走（否则用户以为它发出去了）", () => {
  const failed = ready({ pendingSends: [pending()] });
  const red = reducer(failed, { type: "pending/failed", clientToken: "tok-1", error: "网络断了" });
  assert.equal(red.pendingSends[0]!.failed, true);

  const next = reducer(red, { type: "message/added", message: userMessage() });
  assert.equal(next.pendingSends.length, 1, "标红那条要留着");
  assert.equal(next.pendingSends[0]!.error, "网络断了");
});

test("用户发的消息只收用户来源的回显（cron / 渠道不误收）", () => {
  const withPending = ready({ pendingSends: [pending()] });
  const cron = reducer(withPending, {
    type: "message/added",
    message: userMessage({
      id: "msg-2",
      source: { kind: "cron", taskId: "t1", taskName: "巡检" },
    }),
  });
  assert.equal(cron.pendingSends.length, 1);
});

test("成功后按 clientToken 移除（兜底：回显事件丢了也不会永远挂着）", () => {
  const withPending = ready({ pendingSends: [pending()] });
  const next = reducer(withPending, { type: "pending/removed", clientToken: "tok-1" });
  assert.equal(next.pendingSends.length, 0);
});

test("切 Bot 清空待发气泡", () => {
  const withPending = ready({
    bots: [
      {
        id: "other",
        name: "Other",
        isPrimary: false,
        workspacePath: "/tmp",
        skillIds: [],
        mcpIds: [],
        cronTaskIds: [],
        status: "idle",
      },
    ],
    pendingSends: [pending()],
  });
  const next = reducer(withPending, { type: "bot/selected", botId: "other" });
  assert.equal(next.pendingSends.length, 0);
});

test("重载历史时顺手收掉已落盘的待发气泡（刷新前的成功发送）", () => {
  const withPending = ready({ pendingSends: [pending()] });
  const next = reducer(withPending, {
    type: "history/loaded",
    messages: [userMessage()],
    turns: [],
  });
  assert.equal(next.pendingSends.length, 0);
});

// ── 侧栏异步任务标签：运行中 → 已完成待投递（绿勾）原地替换 ────────────

test("async/added 同一条 id：原地替换（转圈 → 绿勾），不重复加一行", () => {
  let state: AppState = reducer(initialState, {
    type: "async/added",
    botId: "amy",
    tag: { kind: "avatar", id: "av_1", label: "调研", startedAt: 100 },
  });
  assert.equal(state.asyncTasks.amy?.length, 1);
  assert.equal(state.asyncTasks.amy?.[0]?.done, undefined);

  // 跑完但主会话忙 → 同一条 id 带 done 再来
  state = reducer(state, {
    type: "async/added",
    botId: "amy",
    tag: { kind: "avatar", id: "av_1", label: "调研", startedAt: 100, done: true },
  });
  assert.equal(state.asyncTasks.amy?.length, 1);
  assert.equal(state.asyncTasks.amy?.[0]?.done, true);

  // 投递完 → 撤掉
  state = reducer(state, {
    type: "async/removed",
    botId: "amy",
    kind: "avatar",
    id: "av_1",
  });
  assert.equal(state.asyncTasks.amy, undefined);
});
