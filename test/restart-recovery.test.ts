/**
 * 重启会话恢复。
 *
 * 覆盖 1-8 条：纯函数反扫、窗口判定、主会话恢复、cron 独立会话恢复、
 * 幂等、接手即让位、单实例锁、cron 跳过条件。
 *
 * 第 9 条（另一个 bot 的主会话被 `disposeAll` 强杀后能被恢复）要用真实
 * runtime 跑，属于临时实例上的回归，不在单测范围。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { CronService, type CronTurnSubmitter } from "../server/cron/service.ts";
import { CronStore } from "../server/cron/store.ts";
import { cronSessionId } from "../server/cron/types.ts";
import { paths } from "../server/paths.ts";
import { findLastTurnShell } from "../server/storage/turns.ts";
import { RestartRecovery, RECOVERY_WINDOW_MS, recoveryNote } from "../server/runtime/restartRecovery.ts";
import type { SubmitOrigin } from "../server/runtime/turnScheduler.ts";
import type { EventEnvelope, MessageSource } from "../server/protocol/types.ts";

// ── 会话文件构造 ──────────────────────────────────────────────────────

const HOUR = 3600_000;

/** 一条 `amicrew.turn` 壳（起点 running / 终点终态，同 id）。 */
function turnShell(turnId: string, status: string, at: number) {
  return {
    type: "custom",
    customType: "amicrew.turn",
    id: `e_${turnId}_${status}`,
    timestamp: new Date(at).toISOString(),
    data: {
      id: turnId,
      botId: "bot_x",
      sessionId: "s_x",
      inputMessageId: "msg_1",
      status,
      createdAt: at,
    },
  };
}

/** 一条用户消息 entry（回合起点标记）。 */
function userEntry(turnId: string, at: number) {
  return {
    type: "custom_message",
    customType: "amicrew.message",
    id: `m_${turnId}`,
    timestamp: new Date(at).toISOString(),
    details: { turnId, source: { kind: "ui" }, createdAt: at },
  };
}

function writeJsonl(file: string, entries: unknown[], opts: { trailingNewline?: boolean } = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = entries.map((e) => JSON.stringify(e)).join("\n");
  fs.writeFileSync(file, opts.trailingNewline === false ? body : `${body}\n`, "utf8");
}

/** 在指定目录里按 pi 的命名规则造一个会话文件。 */
function sessionFilePath(dir: string, sessionId: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(dir, `${stamp}_${sessionId}.jsonl`);
}

// ── 提交器替身 ────────────────────────────────────────────────────────

class FakeSubmitter implements CronTurnSubmitter {
  calls: {
    origin: SubmitOrigin;
    input: { botId: string; text: string; source: MessageSource };
    opts?: { delivery?: { botId: string; chatId: string } };
  }[] = [];
  detachedCalls: { input: { botId: string; text: string; source: MessageSource }; sessionId: string }[] = [];
  failWith: Error | undefined;

  async submit(
    origin: SubmitOrigin,
    input: { botId: string; text: string; source: MessageSource },
    opts?: { delivery?: { botId: string; chatId: string } },
  ): Promise<{ messageId: string; turnId: string; queued: boolean }> {
    this.calls.push({ origin, input, ...(opts ? { opts } : {}) });
    if (this.failWith) throw this.failWith;
    return { messageId: "msg_1", turnId: "turn_new1", queued: false };
  }

  async submitDetached(
    input: { botId: string; text: string; source: MessageSource },
    sessionId: string,
  ): Promise<{ messageId: string; turnId: string; queued: boolean }> {
    this.detachedCalls.push({ input, sessionId });
    if (this.failWith) throw this.failWith;
    return { messageId: "msg_1", turnId: "turn_cron1", queued: false };
  }
}

type Harness = {
  bots: BotRegistry;
  submitter: FakeSubmitter;
  cron: CronService;
  events: EventEnvelope[];
  botId: string;
  home: string;
  /** 造主会话文件（返回文件路径与 sessionId）。 */
  mainSession: (entries: unknown[], opts?: { trailingNewline?: boolean }) => {
    sessionId: string;
    file: string;
  };
  recovery: (opts?: { bootAt?: number; windowMs?: number }) => RestartRecovery;
};

function setup(home: string): Harness {
  const bots = new BotRegistry();
  const bus = new EventBus();
  const events: EventEnvelope[] = [];
  bus.subscribe({
    push: (envelope) => events.push(envelope),
    replay: () => ({ events: [], gap: false }),
  });
  const submitter = new FakeSubmitter();
  const cron = new CronService({ store: new CronStore(), bus, bots, scheduler: submitter });
  const bot = bots.create({ name: "Recovery Tester", workspacePath: path.join(home, "ws") });
  const sessionId = bots.ensureSessionId(bot.id);

  const mainSession: Harness["mainSession"] = (entries, opts) => {
    const file = sessionFilePath(paths.sessionsDir(bot.id), sessionId);
    writeJsonl(file, entries, opts ?? {});
    return { sessionId, file };
  };

  const recovery: Harness["recovery"] = (opts = {}) =>
    new RestartRecovery({
      bots,
      cron,
      scheduler: submitter,
      windowMs: opts.windowMs,
      bootAt: opts.bootAt,
    });

  return { bots, submitter, cron, events, botId: bot.id, home, mainSession, recovery };
}

// ── 1. 纯函数：尾部反扫 ───────────────────────────────────────────────

test("findLastTurnShell：末条 running 命中，末条终态不命中", () => {
  const at = Date.now();
  const running = [userEntry("turn_1", at), turnShell("turn_1", "running", at)].map((e) =>
    JSON.stringify(e),
  );
  const hit = findLastTurnShell(running.join("\n"));
  assert.equal(hit?.turnId, "turn_1");
  assert.equal(hit?.status, "running");

  const done = [
    userEntry("turn_1", at),
    turnShell("turn_1", "running", at),
    turnShell("turn_1", "completed", at + 10),
  ].map((e) => JSON.stringify(e));
  assert.equal(findLastTurnShell(done.join("\n"))?.status, "completed");
});

test("findLastTurnShell：末行半截 → 跳过该行，仍命中前一条", () => {
  const at = Date.now();
  const text = [
    JSON.stringify(userEntry("turn_1", at)),
    JSON.stringify(turnShell("turn_1", "running", at)),
    '{"type":"custom","customType":"amicrew.turn","data":{"id":"turn_2"',
  ].join("\n");
  const hit = findLastTurnShell(text);
  assert.equal(hit?.turnId, "turn_1");
  // 半截行解析不了 → 不上报为「最后一条 entry 的时刻」
  assert.equal(hit?.lastEntryAt, at);
});

test("findLastTurnShell：首行被窗口切断（半截 JSON）也能命中后面那条", () => {
  const at = Date.now();
  const text = [
    '{"type":"custom","customType":"amicrew.tur', // 被截断的首行
    JSON.stringify(turnShell("turn_9", "running", at)),
  ].join("\n");
  assert.equal(findLastTurnShell(text)?.turnId, "turn_9");
});

test("findLastTurnShell：没有任何回合壳 → undefined", () => {
  assert.equal(findLastTurnShell(JSON.stringify(userEntry("turn_1", Date.now()))), undefined);
  assert.equal(findLastTurnShell(""), undefined);
});

// ── 2. detect：窗口与「非末条悬空不管」────────────────────────────────

test("检测：24h 内的 running 壳才恢复（超窗口不恢复）", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const old = Date.now() - RECOVERY_WINDOW_MS - HOUR;
    h.mainSession([userEntry("turn_old", old), turnShell("turn_old", "running", old)]);

    const outcome = await h.recovery().run();
    assert.equal(outcome.recovered.length, 0);
    assert.equal(h.submitter.calls.length, 0);
  });
});

test("检测：更早的悬空壳不触发（只看末条）", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const now = Date.now();
    h.mainSession([
      // 更早那一轮被打断，但后面又跑完了新一轮 → 不补
      turnShell("turn_old", "running", now - 2 * HOUR),
      turnShell("turn_new", "running", now - HOUR),
      turnShell("turn_new", "completed", now - HOUR + 1000),
    ]);

    const outcome = await h.recovery().run();
    assert.equal(outcome.recovered.length, 0);
  });
});

// ── 3. 主会话恢复 ─────────────────────────────────────────────────────

test("主会话：running 壳 → 恰好一次 submit(\"restart\")，正文含 turnId 且不说「继续」", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const at = Date.now() - HOUR;
    h.mainSession([userEntry("turn_x", at), turnShell("turn_x", "running", at)]);

    const outcome = await h.recovery().run();
    assert.deepEqual(
      outcome.recovered.map((r) => r.turnId),
      ["turn_x"],
    );

    assert.equal(h.submitter.calls.length, 1);
    const call = h.submitter.calls[0]!;
    assert.equal(call.origin, "restart");
    assert.equal(call.input.botId, h.botId);
    assert.ok(call.input.text.includes("turn_x"), "正文要指到具体回合");
    assert.ok(call.input.text.includes("不要重复执行已经生效的操作"));
    assert.ok(!call.input.text.includes("现在继续"));
    assert.deepEqual(call.input.source, {
      kind: "restart",
      reason: "服务重启，恢复被中断的回合",
    });
  });
});

test("主会话：delivery 沿用 resolveChat（原来在哪聊就回哪）", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const at = Date.now() - HOUR;
    h.mainSession([turnShell("turn_x", "running", at)]);

    const recovery = new RestartRecovery({
      bots: h.bots,
      cron: h.cron,
      scheduler: h.submitter,
      resolveChat: () => ({ channelId: "feishu", chatId: "oc_1" }),
    });
    await recovery.run();
    assert.deepEqual(h.submitter.calls[0]?.opts?.delivery, {
      botId: h.botId,
      chatId: "oc_1",
      channelId: "feishu",
    });
  });
});

// ── 4. cron 独立会话恢复 ──────────────────────────────────────────────

test("cron：独立会话被中断 → 一次独立会话提交，sessionId 与派生的一致", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const task = h.cron.create(h.botId, {
      name: "做梦",
      schedule: "daily 03:00",
      prompt: "整理记忆",
      target: "session",
      fresh: false,
    });
    const sessionId = cronSessionId(task.id);
    const at = Date.now() - HOUR;
    writeJsonl(sessionPathIn(h.home, h.botId, sessionId), [
      userEntry("turn_c", at),
      turnShell("turn_c", "running", at),
    ]);

    const outcome = await h.recovery().run();
    assert.equal(outcome.recovered.length, 1);
    assert.equal(outcome.recovered[0]!.kind, "cron");

    // 走 fire() → submitDetached（独立会话），而不是主会话 submit
    assert.equal(h.submitter.calls.length, 0);
    assert.equal(h.submitter.detachedCalls.length, 1);
    assert.equal(h.submitter.detachedCalls[0]!.sessionId, sessionId);
    assert.ok(h.submitter.detachedCalls[0]!.input.text.includes("turn_c"));

    // 记账：发起事件里带 recovery 标记（这一轮进 cron_runs，且与到点触发区分开）
    const started = h.events.find((e) => e.topic === "cron.run.started");
    assert.ok(started, "应该发出 cron.run.started");
    const run = (started!.data as { run: { recovery?: boolean; target?: string; taskId: string } }).run;
    assert.equal(run.recovery, true);
    assert.equal(run.target, "session");
    assert.equal(run.taskId, task.id);
  });
});

test("cron：`fresh` 的按天会话也能匹配到任务", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const task = h.cron.create(h.botId, {
      name: "做梦",
      schedule: "daily 03:00",
      prompt: "整理记忆",
      target: "session",
      fresh: true,
    });
    const sessionId = cronSessionId(task.id, { fresh: true });
    const at = Date.now() - HOUR;
    writeJsonl(sessionPathIn(h.home, h.botId, sessionId), [turnShell("turn_f", "running", at)]);

    await h.recovery().run();
    assert.equal(h.submitter.detachedCalls[0]?.sessionId, sessionId);
  });
});

// ── 5. 幂等 ──────────────────────────────────────────────────────────

test("幂等：连跑两次只恢复一次", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const at = Date.now() - HOUR;
    h.mainSession([turnShell("turn_x", "running", at)]);

    const first = await h.recovery().run();
    const second = await h.recovery().run();

    assert.equal(first.recovered.length, 1);
    assert.equal(second.recovered.length, 0);
    assert.equal(h.submitter.calls.length, 1);
  });
});

test("幂等：提交失败回滚记账，下次重启重试", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const at = Date.now() - HOUR;
    h.mainSession([turnShell("turn_x", "running", at)]);

    h.submitter.failWith = new Error("模型不可用");
    const first = await h.recovery().run();
    assert.equal(first.recovered.length, 0);

    h.submitter.failWith = undefined;
    const second = await h.recovery().run();
    assert.equal(second.recovered.length, 1);
    assert.equal(h.submitter.calls.length, 2);
  });
});

// ── 6. 接手即让位 ────────────────────────────────────────────────────

test("接手即让位：本进程启动后已有新 entry → 不恢复", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const at = Date.now() - HOUR;
    // 壳是旧的，但之后有人已经接着说了一句（启动后写的）
    h.mainSession([
      turnShell("turn_x", "running", at),
      userEntry("turn_y", Date.now() + 1000),
    ]);

    const outcome = await h.recovery({ bootAt: Date.now() }).run();
    assert.equal(outcome.recovered.length, 0);
    assert.equal(h.submitter.calls.length, 0);
  });
});

// ── 7. 单实例锁 ──────────────────────────────────────────────────────

test("锁：另一个活着的实例在跑 → 整体跳过", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const at = Date.now() - HOUR;
    h.mainSession([turnShell("turn_x", "running", at)]);

    // 父进程一定活着，且不是当前进程
    fs.mkdirSync(paths.stateDir, { recursive: true });
    fs.writeFileSync(
      paths.instanceLockFile,
      JSON.stringify({ pid: process.ppid, startedAt: Date.now() }),
      "utf8",
    );

    const outcome = await h.recovery().run();
    assert.equal(outcome.reason, "other-instance");
    assert.equal(h.submitter.calls.length, 0);
  });
});

test("锁：锁里的 pid 已死 → 正常接管", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const at = Date.now() - HOUR;
    h.mainSession([turnShell("turn_x", "running", at)]);

    fs.mkdirSync(paths.stateDir, { recursive: true });
    // 999999 超出常见 pid 上限，几乎必然不存在
    fs.writeFileSync(
      paths.instanceLockFile,
      JSON.stringify({ pid: 999999, startedAt: Date.now() }),
      "utf8",
    );

    const outcome = await h.recovery().run();
    assert.equal(outcome.recovered.length, 1);
  });
});

// ── 8. cron 跳过条件 ─────────────────────────────────────────────────

test("cron 跳过：任务已删 → 不恢复", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const task = h.cron.create(h.botId, {
      name: "临时任务",
      schedule: "daily 03:00",
      prompt: "x",
      target: "session",
      fresh: false,
    });
    const sessionId = cronSessionId(task.id);
    const at = Date.now() - HOUR;
    writeJsonl(sessionPathIn(h.home, h.botId, sessionId), [
      turnShell("turn_c", "running", at),
    ]);

    h.cron.remove(h.botId, task.id);

    const outcome = await h.recovery().run();
    assert.equal(outcome.recovered.length, 0);
    assert.equal(h.submitter.detachedCalls.length, 0);
  });
});

test("cron 跳过：任务已在执行 → 不恢复（避免双跑）", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    const task = h.cron.create(h.botId, {
      name: "在跑的任务",
      schedule: "daily 03:00",
      prompt: "x",
      target: "session",
      fresh: false,
    });
    const sessionId = cronSessionId(task.id);
    const at = Date.now() - HOUR;
    writeJsonl(sessionPathIn(h.home, h.botId, sessionId), [turnShell("turn_c", "running", at)]);

    // 先触发一次，让任务进入 inflight（回合不会结束 → 一直是「在跑」）
    await h.cron.fire(task);
    assert.equal(h.cron.isInflight(task.id), true);
    h.submitter.detachedCalls.length = 0;

    const outcome = await h.recovery().run();
    assert.equal(outcome.recovered.length, 0);
    assert.equal(h.submitter.detachedCalls.length, 0);
  });
});

// ── 文案 ─────────────────────────────────────────────────────────────

test("恢复文案：说明「发生了什么 + 别重放」，不出现「继续」祈使", () => {
  const note = recoveryNote("turn_abc");
  assert.ok(note.includes("turn_abc"));
  assert.ok(note.includes("服务重启"));
  assert.ok(note.includes("不要重复执行已经生效的操作"));
  assert.ok(!note.includes("现在继续"));
});

/** `bots/<botId>/cron/` 下的会话文件路径。 */
function sessionPathIn(home: string, botId: string, sessionId: string): string {
  return sessionFilePath(path.join(home, "bots", botId, "cron"), sessionId);
}
