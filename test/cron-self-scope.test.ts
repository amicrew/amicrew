/**
 * 定时任务工具 —— 自毁口子的护栏。
 *
 * 规则：定时任务触发的回合里禁止一切写操作（否则「定时 → 模型 → 再建定时」会指数放大），
 * **唯一例外是 delete / disable 本任务自己** —— 自毁不会自增殖，却能让跑飞的任务自己停下来。
 *
 * 这组用例盯的就是「例外不能变成缺口」：除 delete/disable 自己以外一律还得挡住。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCronTool } from "../server/cron/tool.ts";
import type { CronTask } from "../server/cron/types.ts";
import type { MessageSource } from "../server/protocol/types.ts";

const SELF = "task-self";
const OTHER = "task-other";

type Call = { op: string; args: unknown[] };

/** 假服务：只记录调用，不落盘（这里测的是护栏，不是服务本身）。 */
function fakeService(calls: Call[]) {
  const task = (id: string): CronTask =>
    ({
      id,
      botId: "amy",
      name: id,
      prompt: "p",
      schedule: { kind: "cron", expr: "*/10 * * * *", tz: "Asia/Shanghai" },
      enabled: true,
    }) as CronTask;

  return {
    list: () => {
      calls.push({ op: "list", args: [] });
      return [task(SELF), task(OTHER)];
    },
    get: (_b: string, id: string) => {
      calls.push({ op: "get", args: [id] });
      return task(id);
    },
    listRuns: () => {
      calls.push({ op: "listRuns", args: [] });
      return [];
    },
    create: (_b: string, input: unknown) => {
      calls.push({ op: "create", args: [input] });
      return task("new");
    },
    update: (_b: string, id: string, patch: unknown) => {
      calls.push({ op: "update", args: [id, patch] });
      return task(id);
    },
    setEnabled: (_b: string, id: string, enabled: boolean) => {
      calls.push({ op: "setEnabled", args: [id, enabled] });
      return task(id);
    },
    remove: (_b: string, id: string) => {
      calls.push({ op: "remove", args: [id] });
    },
    fire: (t: CronTask) => {
      calls.push({ op: "fire", args: [t.id] });
      return { turnId: "t1" };
    },
  };
}

/** 跑一次工具调用，返回 { blocked, details }。 */
async function run(source: MessageSource | undefined, args: Record<string, unknown>) {
  const calls: Call[] = [];
  const tool = createCronTool({
    botId: "amy",
    service: fakeService(calls) as never,
    getCurrentSource: () => source,
  });
  const res = (await (tool.execute as unknown as (
    id: string,
    params: unknown,
  ) => Promise<unknown>)("call-1", args)) as {
    isError?: boolean;
    details?: { ok?: boolean; error?: string };
  };
  return { blocked: res.isError === true, error: res.details?.error, calls, res };
}

const cronSource: MessageSource = { kind: "cron", taskId: SELF, taskName: "self" };
const userSource: MessageSource = { kind: "user" };

// ── 放行：只对自己 ────────────────────────────────────────────────────────

test("定时任务回合：disable 自己 → 放行", async () => {
  const r = await run(cronSource, { action: "disable", taskId: SELF });
  assert.equal(r.blocked, false, r.error);
  assert.deepEqual(r.calls, [{ op: "setEnabled", args: [SELF, false] }]);
});

test("定时任务回合：delete 自己 → 放行", async () => {
  const r = await run(cronSource, { action: "delete", taskId: SELF });
  assert.equal(r.blocked, false, r.error);
  assert.deepEqual(r.calls, [{ op: "remove", args: [SELF] }]);
});

// ── 挡住：例外不能变成缺口 ────────────────────────────────────────────────

test("定时任务回合：delete 别的任务 → 挡住", async () => {
  const r = await run(cronSource, { action: "delete", taskId: OTHER });
  assert.equal(r.blocked, true);
  assert.deepEqual(r.calls, [], "被挡住时不该碰到服务");
});

test("定时任务回合：disable 别的任务 → 挡住", async () => {
  const r = await run(cronSource, { action: "disable", taskId: OTHER });
  assert.equal(r.blocked, true);
  assert.deepEqual(r.calls, []);
});

test("定时任务回合：enable 自己 → 放行（once 被误停用时能自救）", async () => {
  const r = await run(cronSource, { action: "enable", taskId: SELF });
  assert.equal(r.blocked, false, r.error);
  assert.deepEqual(r.calls, [{ op: "setEnabled", args: [SELF, true] }]);
});

test("定时任务回合：enable 别的任务 → 挡住", async () => {
  const r = await run(cronSource, { action: "enable", taskId: OTHER });
  assert.equal(r.blocked, true);
  assert.deepEqual(r.calls, []);
});

test("定时任务回合：update 自己 → 放行（触发后自调频的刚需）", async () => {
  const r = await run(cronSource, { action: "update", taskId: SELF, schedule: "every 30m" });
  assert.equal(r.blocked, false, r.error);
  assert.deepEqual(r.calls, [{ op: "update", args: [SELF, { schedule: "every 30m" }] }]);
});

test("定时任务回合：update 别的任务 → 挡住", async () => {
  const r = await run(cronSource, { action: "update", taskId: OTHER, schedule: "every 30m" });
  assert.equal(r.blocked, true);
  assert.deepEqual(r.calls, []);
});
test("定时任务回合：create → 挡住（套娃的根）", async () => {
  const r = await run(cronSource, { action: "create", name: "x", schedule: "every 10m", prompt: "p" });
  assert.equal(r.blocked, true);
  assert.deepEqual(r.calls, []);
});

test("定时任务回合：run_now 自己 → 挡住（会重入）", async () => {
  const r = await run(cronSource, { action: "run_now", taskId: SELF });
  assert.equal(r.blocked, true);
  assert.deepEqual(r.calls, []);
});

test("定时任务回合：delete 缺 taskId → 挡住（不能当成删自己）", async () => {
  const r = await run(cronSource, { action: "delete" });
  assert.equal(r.blocked, true);
  assert.deepEqual(r.calls, []);
});

test("定时任务回合：list / history 仍可读", async () => {
  const list = await run(cronSource, { action: "list" });
  assert.equal(list.blocked, false, list.error);
  const hist = await run(cronSource, { action: "history", taskId: OTHER });
  assert.equal(hist.blocked, false, hist.error);
});

// ── 用户回合不受影响 ──────────────────────────────────────────────────────

test("用户回合：create / 改动别人的任务照旧放行", async () => {
  const c = await run(userSource, { action: "create", name: "x", schedule: "every 10m", prompt: "p" });
  assert.equal(c.blocked, false, c.error);
  const d = await run(userSource, { action: "delete", taskId: OTHER });
  assert.equal(d.blocked, false, d.error);
});
