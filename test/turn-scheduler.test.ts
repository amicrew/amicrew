/**
 * 回合调度器 —— 单 Bot 串行、UI 忙时拒绝、渠道忙时排队。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { TurnScheduler, type BotRuntimeLike, type RuntimeProvider } from "../server/runtime/turnScheduler.ts";
import { ProtocolError } from "../server/protocol/errors.ts";

/** 可控的假运行时：手动控制回合完成时机。 */
let globalSeq = 0;

class FakeRuntime implements BotRuntimeLike {
  isBusy = false;
  sent: { text: string; source: unknown }[] = [];
  #resolveIdle: (() => void) | undefined;
  #idle = new Promise<void>((r) => {
    this.#resolveIdle = r;
  });
  steerCalls: string[] = [];
  /** 命中的扩展命令（模拟已注册命令）。 */
  commands = new Set<string>();
  commandCalls: string[] = [];

  async tryRunCommand(text: string): Promise<boolean> {
    const name = text.slice(1).split(/\s+/, 1)[0] ?? "";
    if (!this.commands.has(name)) return false;
    this.commandCalls.push(text);
    return true;
  }

  async send(input: { text: string; source: unknown }, ids?: { messageId: string; turnId: string }) {
    this.isBusy = true;
    this.sent.push({ text: input.text, source: input.source });
    globalSeq++;
    return {
      messageId: ids?.messageId ?? `m${globalSeq}`,
      turnId: ids?.turnId ?? `t${globalSeq}`,
    };
  }

  async steer(text: string): Promise<boolean> {
    this.steerCalls.push(text);
    return true;
  }

  async abort(): Promise<boolean> {
    this.isBusy = false;
    this.#resolveIdle?.();
    return true;
  }

  async waitIdle(): Promise<void> {
    await this.#idle;
  }

  /** 结束当前回合。 */
  finish(): void {
    this.isBusy = false;
    this.#resolveIdle?.();
    this.#idle = new Promise<void>((r) => {
      this.#resolveIdle = r;
    });
  }
}

class FakePool implements RuntimeProvider {
  runtimes = new Map<string, FakeRuntime>();

  get(botId: string): Promise<BotRuntimeLike> {
    let rt = this.runtimes.get(botId);
    if (!rt) {
      rt = new FakeRuntime();
      this.runtimes.set(botId, rt);
    }
    return Promise.resolve(rt);
  }

  peek(botId: string): BotRuntimeLike | undefined {
    return this.runtimes.get(botId);
  }

  isBusy(botId: string): boolean {
    return this.runtimes.get(botId)?.isBusy ?? false;
  }
}

/** 带独立会话能力的替身（`openCron`）。 */
class DetachedPool extends FakePool {
  cronRuntimes = new Map<string, FakeRuntime>();
  opened: { botId: string; sessionId: string }[] = [];

  openCron(botId: string, sessionId: string): Promise<BotRuntimeLike> {
    this.opened.push({ botId, sessionId });
    const key = `${botId}::${sessionId}`;
    let rt = this.cronRuntimes.get(key);
    if (!rt) {
      rt = new FakeRuntime();
      this.cronRuntimes.set(key, rt);
    }
    return Promise.resolve(rt);
  }
}

const source = { kind: "user" } as const;

test("UI 提交：正常返回 messageId / turnId", async () => {
  const pool = new FakePool();
  const sched = new TurnScheduler(pool);
  const res = await sched.submit("ui", { botId: "amy", text: "hi", source });
  assert.match(res.messageId, /^msg_/);
  assert.match(res.turnId, /^turn_/);
  assert.equal(res.queued, false);
});

test("UI 忙时 → BOT_BUSY（不排队）", async () => {
  const pool = new FakePool();
  const sched = new TurnScheduler(pool);
  await sched.submit("ui", { botId: "amy", text: "first", source });

  await assert.rejects(
    () => sched.submit("ui", { botId: "amy", text: "second", source }),
    (err: unknown) => {
      assert.ok(err instanceof ProtocolError);
      assert.equal(err.code, "BOT_BUSY");
      return true;
    },
  );
  assert.equal(sched.queueLength("amy"), 0);
});

test("渠道忙时 → 排队，返回 queued=true", async () => {
  const pool = new FakePool();
  const sched = new TurnScheduler(pool);
  await sched.submit("ui", { botId: "amy", text: "first", source });

  const queued = await sched.submit("channel", { botId: "amy", text: "second", source });
  // 立即返回，不等回合跑完
  assert.equal(queued.queued, true);
  assert.equal(sched.queueLength("amy"), 1);

  // 前一个回合结束 → 队列里的自动跑
  pool.runtimes.get("amy")!.finish();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pool.runtimes.get("amy")!.sent.length, 2);
  assert.equal(pool.runtimes.get("amy")!.sent[1]!.text, "second");
});

test("跨 Bot 并行：不同 Bot 互不阻塞", async () => {
  const pool = new FakePool();
  const sched = new TurnScheduler(pool);
  const a = await sched.submit("ui", { botId: "amy", text: "a", source });
  const b = await sched.submit("ui", { botId: "other", text: "b", source });
  assert.notEqual(a.turnId, b.turnId);
  assert.equal(pool.runtimes.get("amy")!.sent.length, 1);
  assert.equal(pool.runtimes.get("other")!.sent.length, 1);
});

test("扩展命令旁路：命中命令 → 不建回合", async () => {
  const pool = new FakePool();
  const sched = new TurnScheduler(pool);
  const rt = await pool.get("amy");
  (rt as FakeRuntime).commands.add("ping");

  const res = await sched.submit("ui", { botId: "amy", text: "/ping", source });
  assert.equal(res.command, true);
  assert.equal(res.queued, false);
  // 没有发消息 —— 命令不进模型上下文
  assert.equal((rt as FakeRuntime).sent.length, 0);
  assert.deepEqual((rt as FakeRuntime).commandCalls, ["/ping"]);
});

test("未命中命令 → 照常建回合", async () => {
  const pool = new FakePool();
  const sched = new TurnScheduler(pool);
  const res = await sched.submit("ui", { botId: "amy", text: "/nope", source });
  assert.equal(res.command, undefined);
  assert.equal(pool.runtimes.get("amy")!.sent.length, 1);
});

test("cron 提示词不走命令旁路", async () => {
  const pool = new FakePool();
  const sched = new TurnScheduler(pool);
  const rt = await pool.get("amy");
  (rt as FakeRuntime).commands.add("ping");

  const res = await sched.submit("cron", { botId: "amy", text: "/ping", source });
  assert.equal(res.command, undefined);
  assert.equal((rt as FakeRuntime).sent.length, 1);
});

test("单 Bot 串行：同一时刻只有一个回合在跑", async () => {
  const pool = new FakePool();
  const sched = new TurnScheduler(pool);
  await sched.submit("ui", { botId: "amy", text: "first", source });
  await sched.submit("channel", { botId: "amy", text: "second", source });
  await new Promise((r) => setTimeout(r, 10));
  // 第二个还没开始
  assert.equal(pool.runtimes.get("amy")!.sent.length, 1);
  assert.equal(sched.queueLength("amy"), 1);
});

// ── 独立会话（submitDetached）────────────────────────────────────────────

test("submitDetached：不占主会话的串行锁，主会话回合在跑时照样能起", async () => {
  const pool = new DetachedPool();
  const sched = new TurnScheduler(pool);
  await sched.submit("ui", { botId: "amy", text: "主会话在忙", source });
  assert.equal(pool.isBusy("amy"), true);

  const res = await sched.submitDetached(
    { botId: "amy", text: "后台跑", source: { kind: "cron", taskId: "t1", taskName: "巡检" } },
    "c_t1",
  );

  // 立刻开跑，不进队列、不报 BOT_BUSY
  assert.equal(res.queued, false);
  assert.equal(res.disposition, "started");
  assert.match(res.turnId, /^turn_/);
  assert.equal(sched.queueLength("amy"), 0, "独立会话不参与主会话队列");
  assert.deepEqual(pool.opened, [{ botId: "amy", sessionId: "c_t1" }]);
  assert.equal(pool.cronRuntimes.get("amy::c_t1")!.sent[0]!.text, "后台跑");
  // 主会话的运行时一点没被碰
  assert.equal(pool.runtimes.get("amy")!.sent.length, 1);
});

test("submitDetached：同一 sessionId 复用同一条会话（累积上下文）", async () => {
  const pool = new DetachedPool();
  const sched = new TurnScheduler(pool);
  await sched.submitDetached({ botId: "amy", text: "第一次", source }, "c_t1");
  await sched.submitDetached({ botId: "amy", text: "第二次", source }, "c_t1");
  const rt = pool.cronRuntimes.get("amy::c_t1")!;
  assert.deepEqual(
    rt.sent.map((s) => s.text),
    ["第一次", "第二次"],
  );
  assert.equal(pool.cronRuntimes.size, 1);
});

test("submitDetached：调度器的运行时来源不支持独立会话 → UNSUPPORTED", async () => {
  const sched = new TurnScheduler(new FakePool());
  await assert.rejects(
    () => sched.submitDetached({ botId: "amy", text: "后台跑", source }, "c_t1"),
    (err: unknown) => {
      assert.ok(err instanceof ProtocolError);
      assert.equal(err.code, "UNSUPPORTED");
      return true;
    },
  );
});

/** 起回合就失败（模拟运行时 dispose / 模型不可用等服务启动期异常）。 */
class FailingRuntime extends FakeRuntime {
  failNext = false;
  override async send(input: { text: string; source: unknown }, ids?: { messageId: string; turnId: string }) {
    if (this.failNext) {
      this.failNext = false;
      this.sent.push({ text: input.text, source: input.source });
      throw new Error("5xx 服务不可用");
    }
    return super.send(input, ids);
  }
}

class FailingPool extends FakePool {
  override runtimes = new Map<string, FailingRuntime>();
  override get(botId: string): Promise<BotRuntimeLike> {
    let rt = this.runtimes.get(botId);
    if (!rt) {
      rt = new FailingRuntime();
      this.runtimes.set(botId, rt);
    }
    return Promise.resolve(rt);
  }
}

test("队列项启动失败：后面排队的人不被连坐清空（以前会 #queues.delete）", async () => {
  const pool = new FailingPool();
  const sched = new TurnScheduler(pool);

  await sched.submit("ui", { botId: "amy", text: "第一轮", source });
  await sched.submit("channel", { botId: "amy", text: "会失败的一条", source });
  await sched.submit("channel", { botId: "amy", text: "被连坐的一条", source });
  assert.equal(sched.queueLength("amy"), 2);

  // 第一轮结束 → drain 取出「会失败的一条」，它起不来
  pool.runtimes.get("amy")!.failNext = true;
  pool.runtimes.get("amy")!.finish();
  await new Promise((r) => setTimeout(r, 30));

  // 「被连坐的一条」仍在（旧实现这里会被 #queues.delete 一起清掉）
  assert.deepEqual(
    sched.pendingQueue("amy").map((i) => i.text),
    ["被连坐的一条"],
  );

  // 它随后照常跑起来
  pool.runtimes.get("amy")!.finish();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(
    pool.runtimes.get("amy")!.sent.map((s) => s.text),
    ["第一轮", "会失败的一条", "被连坐的一条"],
  );
});
