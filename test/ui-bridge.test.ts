/**
 * 扩展交互桥 —— pi 的 ctx.ui.select/confirm/input → ui.request → ui.respond。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "../server/events/bus.ts";
import { createAmiCrewUIContext, uiBroker } from "../server/runtime/uiBridge.ts";

/** 收集 ui.request 事件。 */
function collectUiRequests(bus: EventBus): { requestId: string; method: string }[] {
  const out: { requestId: string; method: string }[] = [];
  bus.subscribe({
    push: (envelope) => {
      if (envelope.topic !== "ui.request") return;
      const data = envelope.data as { requestId?: string; method?: string };
      out.push({ requestId: data.requestId ?? "", method: data.method ?? "" });
    },
    replay: () => ({ events: [], gap: false }),
  });
  return out;
}

test("select：发 ui.request，回包后拿到选项", async () => {
  const bus = new EventBus();
  const requests = collectUiRequests(bus);
  const ui = createAmiCrewUIContext({ bus, botId: "amy", sessionId: "s1" });

  const pending = ui.select("选一个", ["A", "B"]);
  // 等事件派发
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.method, "select");

  assert.equal(uiBroker.respond(requests[0]!.requestId, "B"), true);
  assert.equal(await pending, "B");
});

test("confirm：回 true → true；回 false → false", async () => {
  const bus = new EventBus();
  const requests = collectUiRequests(bus);
  const ui = createAmiCrewUIContext({ bus, botId: "amy", sessionId: "s1" });

  const yes = ui.confirm("继续吗", "确认执行");
  await new Promise((r) => setTimeout(r, 5));
  uiBroker.respond(requests[0]!.requestId, true);
  assert.equal(await yes, true);

  const no = ui.confirm("继续吗", "确认执行");
  await new Promise((r) => setTimeout(r, 5));
  uiBroker.respond(requests[1]!.requestId, false);
  assert.equal(await no, false);
});

test("input：回包文本；回包 null → undefined", async () => {
  const bus = new EventBus();
  const requests = collectUiRequests(bus);
  const ui = createAmiCrewUIContext({ bus, botId: "amy", sessionId: "s1" });

  const pending = ui.input("名字？", "请输入");
  await new Promise((r) => setTimeout(r, 5));
  uiBroker.respond(requests[0]!.requestId, "amicrew");
  assert.equal(await pending, "amicrew");

  const cancelled = ui.input("名字？");
  await new Promise((r) => setTimeout(r, 5));
  uiBroker.respond(requests[1]!.requestId, null);
  assert.equal(await cancelled, undefined);
});

test("超时：没有客户端回包 → 返回默认值，不挂死", async () => {
  const bus = new EventBus();
  const ui = createAmiCrewUIContext({ bus, botId: "amy", sessionId: "s1" });

  // 超时定时器是 unref 的（不吊住进程），所以这里自己拿一个 ref 定时器把事件循环撑住：
  // 否则 Node 22 的 test runner 会在 promise 未决时判定「事件循环已空」并取消用例。
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const sel = ui.select("选一个", ["A"], { timeout: 20 });
    assert.equal(await sel, undefined);

    const confirm = ui.confirm("继续吗", "…", { timeout: 20 });
    assert.equal(await confirm, false);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("回包给不存在的请求 → false（不抛）", () => {
  assert.equal(uiBroker.respond("uiq_not_exist", "x"), false);
});

test("silent（独立会话）：交互立即当「取消」，不发 ui.request", async () => {
  const bus = new EventBus();
  const requests = collectUiRequests(bus);
  const notices: string[] = [];
  bus.subscribe({
    push: (envelope) => {
      if (envelope.topic === "notice") notices.push(envelope.topic);
    },
    replay: () => ({ events: [], gap: false }),
  });
  const ui = createAmiCrewUIContext({ bus, botId: "amy", sessionId: "c_t1", silent: true });

  // 不等超时、不留悬空请求 —— 后台线没人看得到对话框
  assert.equal(await ui.select("选一个", ["A"]), undefined);
  assert.equal(await ui.confirm("继续吗", "确认"), false);
  assert.equal(await ui.input("名字？"), undefined);
  ui.notify("后台提示", "info");

  assert.equal(requests.length, 0);
  assert.equal(notices.length, 0);
});
