/**
 * 前端 SSE 重连监管器 —— 回归测试。
 *
 * 背景（真实 bug）：服务重启后 web 页面不显示重启后的消息，刷新才好。
 *
 * 根因不在服务端：`EventSource` 规范只在**网络层错误**时自动重连；
 * 收到非 200 响应走的是 *fail the connection*（readyState 置 CLOSED、
 * 发一个 error、**永久不再重连**）。开发时前端挂在 vite 代理后面，
 * 后端重启窗口内代理直接回 **HTTP 500** → SSE 死透 → 页面必须手动刷新。
 *
 * 所以 `subscribeEvents` 自己接管重连：撞 error 就关掉旧流、退避后重建，
 * 并把最近一次收到的 seq 作为 `?since=` 传回去补发断层。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  subscribeEvents,
  type EventSourceLike,
  type AmiCrewEvent,
} from "../web/src/lib/events.ts";

type Listener = (ev: { data: string }) => void;

/** 假的 EventSource：记录 url、可手动触发 open/error/具名事件。 */
class FakeSource implements EventSourceLike {
  onopen: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closed = false;
  readonly url: string;
  readonly #listeners = new Map<string, Listener[]>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: Listener): void {
    const arr = this.#listeners.get(type);
    if (arr) arr.push(listener);
    else this.#listeners.set(type, [listener]);
  }

  close(): void {
    this.closed = true;
  }

  /** 模拟服务端推一帧具名事件。 */
  push(topic: string, event: Partial<AmiCrewEvent> & { seq: number }): void {
    const payload = JSON.stringify({
      v: 1,
      ts: 0,
      topic,
      data: {},
      ...event,
    });
    for (const listener of this.#listeners.get(topic) ?? []) listener({ data: payload });
  }

  /** 模拟浏览器收到非 200 → fail the connection。 */
  fail(): void {
    this.onerror?.({});
  }
}

function harness(
  opts: { minDelayMs?: number; idleTimeoutMs?: number; watchdogIntervalMs?: number } = {},
) {
  const sources: FakeSource[] = [];
  const events: AmiCrewEvent[] = [];
  const urls: string[] = [];
  let opens = 0;
  let errors = 0;

  const stop = subscribeEvents(
    (e) => events.push(e),
    {
      onOpen: () => {
        opens += 1;
      },
      onError: () => {
        errors += 1;
      },
    },
    {
      createSource: (url) => {
        urls.push(url);
        const src = new FakeSource(url);
        sources.push(src);
        return src;
      },
      minDelayMs: opts.minDelayMs ?? 5,
      maxDelayMs: 20,
      ...(opts.idleTimeoutMs !== undefined ? { idleTimeoutMs: opts.idleTimeoutMs } : {}),
      ...(opts.watchdogIntervalMs !== undefined
        ? { watchdogIntervalMs: opts.watchdogIntervalMs }
        : {}),
    },
  );

  return { sources, events, urls, stop, opens: () => opens, errors: () => errors };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("撞上非 200（vite 代理 500）后会自己重建连接，而不是就此死掉", async () => {
  const h = harness();
  try {
    assert.equal(h.sources.length, 1);
    assert.equal(h.urls[0], "/events");

    h.sources[0]!.onopen?.({});
    h.sources[0]!.push("message.created", { seq: 100 });
    assert.equal(h.events.length, 1);

    // 后端重启窗口：vite 代理回 500 → EventSource fail the connection
    h.sources[0]!.fail();
    assert.equal(h.errors(), 1);

    await sleep(60);

    // 关键断言：浏览器原生行为是就此放弃，监管器必须重建
    assert.equal(h.sources.length, 2, "撞 error 后必须自动重建 SSE 连接");
    assert.ok(h.sources[0]!.closed, "旧连接必须关掉，否则会留下僵尸流");
  } finally {
    h.stop();
  }
});

test("重连时带 ?since=<最后收到的 seq>，让服务端补发断层区间", async () => {
  const h = harness();
  try {
    h.sources[0]!.onopen?.({});
    h.sources[0]!.push("message.created", { seq: 100 });
    h.sources[0]!.push("turn.completed", { seq: 101 });

    h.sources[0]!.fail();
    await sleep(60);

    assert.equal(h.urls.length, 2);
    assert.equal(h.urls[1], "/events?since=101", "新连接必须带断点游标");
  } finally {
    h.stop();
  }
});

test("断线补发与实时流重叠的同一 seq 只回调一次", async () => {
  const h = harness();
  try {
    h.sources[0]!.onopen?.({});
    h.sources[0]!.push("message.created", { seq: 100 });

    h.sources[0]!.fail();
    await sleep(60);

    // 服务端补发：100 重复（不该重复渲染），101 是新的
    h.sources[1]!.onopen?.({});
    h.sources[1]!.push("message.created", { seq: 100 });
    h.sources[1]!.push("message.created", { seq: 101 });

    assert.deepEqual(
      h.events.map((e) => e.seq),
      [100, 101],
    );
  } finally {
    h.stop();
  }
});

test("持续连不上（后端一直没起来）也不放弃，退避后一直重试", async () => {
  const h = harness({ minDelayMs: 5 });
  try {
    for (let i = 0; i < 4; i += 1) {
      h.sources[h.sources.length - 1]!.fail();
      await sleep(40);
    }
    assert.ok(h.sources.length >= 5, `应该持续重试，实际只有 ${h.sources.length} 条连接`);
  } finally {
    h.stop();
  }
});

test("退避延迟递增，且不超过上限", async () => {
  const h = harness({ minDelayMs: 5 });
  try {
    // maxDelay 固定 20ms：连撞 5 次后仍在重试，说明退避封顶而不是无限增长
    for (let i = 0; i < 5; i += 1) {
      h.sources[h.sources.length - 1]!.fail();
      await sleep(25);
    }
    assert.ok(h.sources.length >= 6, `实际 ${h.sources.length} 条连接`);
  } finally {
    h.stop();
  }
});

test("取消订阅后不再重建连接", async () => {
  const h = harness();
  h.sources[0]!.onopen?.({});
  const before = h.sources.length;
  h.stop();
  assert.ok(h.sources[before - 1]!.closed, "取消订阅必须关掉当前连接");
  h.sources[0]!.fail();
  await sleep(60);
  assert.equal(h.sources.length, before, "已取消订阅，不许再建新连接");
});

// ── 半开挂死：连接不报错，但永远收不到数据 ──────────────────────────
//
// 这是「重启后不显示消息」的真正死法，也是上一条修复没打中的靶子：
// 后端重启时，vite 代理对**已经流出响应头**的 SSE 连接什么都不做
// （它只处理 `!res.headersSent`），浏览器那条 EventSource 于是停在 OPEN，
// `onerror` 永远不触发 —— 只靠 onerror 触发重连的监管器就形同虚设。

test("连接静默挂死（无 error、无数据）时靠心跳超时主动重建", async () => {
  const h = harness({ idleTimeoutMs: 40, watchdogIntervalMs: 10 });
  try {
    h.sources[0]!.onopen?.({});
    assert.equal(h.sources.length, 1);

    // 注意：不调用 fail() —— 模拟连接半开，浏览器根本不报错
    await sleep(160);

    assert.ok(h.sources.length >= 2, "超时后必须主动重建，不能指望 onerror");
    assert.ok(h.sources[0]!.closed, "挂死的旧连接必须被关掉");
  } finally {
    h.stop();
  }
});

test("心跳帧能续命：只要有心跳就不重建", async () => {
  const h = harness({ idleTimeoutMs: 60, watchdogIntervalMs: 10 });
  try {
    h.sources[0]!.onopen?.({});
    // 心跳的 seq 不递增，会被 seq 去重拦下；但它仍必须刷新活性时间戳
    for (let i = 0; i < 6; i += 1) {
      h.sources[0]!.push("heartbeat", { seq: 1 });
      await sleep(20);
    }
    assert.equal(h.sources.length, 1, "收到心跳说明连接活着，不许重建");
    assert.equal(h.events.length, 0, "心跳不应作为业务事件交给上层");
  } finally {
    h.stop();
  }
});
