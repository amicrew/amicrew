/**
 * seq-monotonic —— 事件序号严格递增、补发连续、缺口检测。
 *
 * 注意：`EventBus` 的起始 seq 默认取**进程启动时刻**（见 `EventBusOptions.startSeq`），
 * 目的是让「重启」在 `replay()` 里可被确定性识别。所以断言精确 seq 值的用例
 * 都显式传 `startSeq: 0`；与重启相关的用例则用默认值。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventBus, MAX_BUFFER_ENTRIES } from "../server/events/bus.ts";

/** 固定起点，便于断言精确 seq 值。 */
const busFromZero = () => new EventBus({ startSeq: 0 });

test("seq 严格递增", () => {
  const bus = busFromZero();
  let prev = 0;
  for (let i = 0; i < 100; i++) {
    const env = bus.emit("notice", { level: "info", title: `t${i}` });
    assert.ok(env.seq > prev, `seq 未递增: ${env.seq} <= ${prev}`);
    prev = env.seq;
  }
  assert.equal(bus.seq, 100);
});

test("默认起始 seq 是启动时刻量级（重启安全的前提）", () => {
  const bus = new EventBus();
  // 量级检查：远大于「从 1 开始计数」可能到达的范围（单进程一天也就百万级）
  assert.ok(bus.seq > 1_600_000_000_000, `起始 seq 太小: ${bus.seq}`);
});

test("订阅者按 seq 顺序收到事件", () => {
  const bus = busFromZero();
  const seen: number[] = [];
  bus.subscribe({ push: (e) => seen.push(e.seq), replay: (s) => bus.replay(s) });
  for (let i = 0; i < 10; i++) bus.emit("notice", { level: "info", title: "x" });
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("补发：Last-Event-ID 之后的连续事件", () => {
  const bus = busFromZero();
  for (let i = 0; i < 10; i++) bus.emit("notice", { level: "info", title: `t${i}` });
  const { events, gap } = bus.replay(5);
  assert.equal(gap, false);
  assert.deepEqual(events.map((e) => e.seq), [6, 7, 8, 9, 10]);
});

test("补发：缓冲已滚过 → gap", () => {
  const bus = busFromZero();
  for (let i = 0; i < MAX_BUFFER_ENTRIES + 100; i++) {
    bus.emit("notice", { level: "info", title: `t${i}` });
  }
  const { events, gap } = bus.replay(1);
  assert.equal(gap, true);
  assert.equal(events.length, 0);
});

test("缓冲上限生效（条数）", () => {
  const bus = busFromZero();
  for (let i = 0; i < MAX_BUFFER_ENTRIES + 50; i++) {
    bus.emit("notice", { level: "info", title: `t${i}` });
  }
  assert.ok(bus.bufferSize <= MAX_BUFFER_ENTRIES);
  assert.equal(bus.oldestSeq, bus.seq - bus.bufferSize + 1);
});

test("sync.required 事件带 fromSeq 与 reason", () => {
  const bus = busFromZero();
  const env = bus.emitSyncRequired(42, "gap");
  assert.equal(env.topic, "sync.required");
  assert.deepEqual(env.data, { fromSeq: 42, reason: "gap" });
});

test("取消订阅后不再收到事件", () => {
  const bus = busFromZero();
  const seen: number[] = [];
  const off = bus.subscribe({ push: (e) => seen.push(e.seq), replay: (s) => bus.replay(s) });
  bus.emit("notice", { level: "info", title: "a" });
  off();
  bus.emit("notice", { level: "info", title: "b" });
  assert.deepEqual(seen, [1]);
  assert.equal(bus.subscriberCount, 0);
});

test("服务重启后：客户端的旧 seq → gap（需重建快照）", () => {
  // 客户端持有上个进程的 seq=100，新进程才发出第一条事件
  const bus = new EventBus();
  bus.emit("notice", { level: "info", title: "a" });
  const { events, gap } = bus.replay(100);
  assert.equal(gap, true);
  assert.equal(events.length, 0);
});

test("重启竞态：新进程已发的事件数超过旧游标，仍必须判 gap", () => {
  // 真实场景：浏览器重连有 3s 左右的退避，期间服务端可能已经发出几十条事件
  // （启动事件 + 重启窗口内进来的消息）。
  // 旧实现只靠 `fromSeq > #seq` 判断重启 —— 这里 50 > 3，会被误判成「连续」：
  // 既不补发正确区间，也不发 sync.required，页面要刷新才看到新消息。
  const bus = new EventBus();
  for (let i = 0; i < 50; i++) bus.emit("notice", { level: "info", title: `t${i}` });
  const { events, gap } = bus.replay(3); // 3 来自上一个进程
  assert.equal(gap, true);
  assert.equal(events.length, 0);
});

test("客户端已是最新（fromSeq === 当前 seq）→ 不补发也不 gap", () => {
  const bus = new EventBus();
  bus.emit("notice", { level: "info", title: "a" });
  const { events, gap } = bus.replay(bus.seq);
  assert.equal(gap, false);
  assert.equal(events.length, 0);
});
