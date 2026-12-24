/**
 * Bot 编排（派发）服务 + 工具。
 *
 * 覆盖：建 bot、派发链路（派发 → 目标 bot 回合 → 收口 → 回投主 bot）、
 *       工具各 action、全部护栏（深度 1 / 禁自派 / 限额）、状态聚合。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { withTempHome } from "./helpers.ts";
import { paths } from "../server/paths.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { BotDispatchStore } from "../server/bots/dispatch/store.ts";
import {
  BotDispatchService,
  MAX_BOTS,
  MAX_CONCURRENT_DISPATCHES,
  MAX_PROMPT_LENGTH,
  type DispatchTurnSubmitter,
} from "../server/bots/dispatch/service.ts";
import { createBotTool } from "../server/bots/tool.ts";
import { readPrompt } from "../server/prompts/store.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import { SessionIndex } from "../server/storage/index.ts";
import type { MessageSource, Turn } from "../server/protocol/types.ts";

/** 假的回合提交器：记录调用，按调用次序发不同的 turnId。 */
class FakeSubmitter implements DispatchTurnSubmitter {
  calls: {
    origin: string;
    input: { botId: string; text: string; source: MessageSource };
    opts?: { delivery?: { botId: string; chatId: string; channelId?: string; replyTo?: string } };
  }[] = [];
  failWith: Error | undefined;
  #seq = 0;

  async submit(
    origin: "ui" | "channel" | "cron" | "bot",
    input: { botId: string; text: string; source: MessageSource },
    opts?: { delivery?: { botId: string; chatId: string; channelId?: string; replyTo?: string } },
  ): Promise<{ messageId: string; turnId: string; queued: boolean }> {
    this.calls.push({ origin, input, ...(opts ? { opts } : {}) });
    if (this.failWith) throw this.failWith;
    this.#seq += 1;
    return {
      messageId: `msg_${this.#seq}`,
      turnId: `turn_${this.#seq}`,
      queued: false,
    };
  }
}

type Harness = {
  bots: BotRegistry;
  bus: EventBus;
  store: BotDispatchStore;
  service: BotDispatchService;
  submitter: FakeSubmitter;
  primaryId: string;
  workerId: string;
};

function setup(harness: Harness): Harness {
  harness.bots = new BotRegistry();
  harness.bus = new EventBus();
  harness.store = new BotDispatchStore();
  harness.submitter = new FakeSubmitter();
  harness.service = new BotDispatchService({
    bots: harness.bots,
    bus: harness.bus,
    scheduler: harness.submitter,
    store: harness.store,
    resolveChat: (botId) => ({ channelId: "feishu", chatId: `chat_${botId}` }),
    runtimeState: (botId) => ({
      runningTurnId: botId === harness.workerId ? "turn_running" : undefined,
      queueLength: 0,
    }),
    abortTurn: async () => true,
  });
  harness.primaryId = harness.bots.ensurePrimary(os.homedir()).id;
  harness.workerId = harness.bots.create({
    name: "小明",
    workspacePath: os.homedir(),
  }).id;
  return harness;
}

function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn_1",
    botId: "bot_x",
    sessionId: "s1",
    inputMessageId: "m1",
    status: "completed",
    answer: "构建通过，产物 12MB",
    createdAt: Date.now(),
    ...overrides,
  };
}

// ── 工具调用helper ───────────────────────────────────────────────────────

type ToolResult = {
  content: { type: string; text: string }[];
  details?: unknown;
  isError?: boolean;
};

/** 测试里同步等待的上限（真实值 30s，太长）。 */
const TEST_SYNC_WAIT_MS = 50;

async function callTool(
  h: Harness,
  params: Record<string, unknown>,
  source?: MessageSource,
): Promise<ToolResult> {
  return callToolAs(h, h.primaryId, true, params, source);
}

/** 指定「谁在调用」以及它有没有管理权。 */
async function callToolAs(
  h: Harness,
  botId: string,
  allowManage: boolean,
  params: Record<string, unknown>,
  source?: MessageSource,
): Promise<ToolResult> {
  const tool = createBotTool({
    botId,
    service: h.service,
    getCurrentSource: () => source,
    allowManage,
    syncWaitTimeoutMs: TEST_SYNC_WAIT_MS,
  });
  const exec = tool.execute as unknown as (
    id: string,
    p: unknown,
    signal: undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<ToolResult>;
  return exec("call_1", params, undefined, undefined, {});
}

// ── 建 bot ────────────────────────────────────────────────────────────────

test("工具 create：建出 bot（落盘 + sessionId + 事件 + 默认工作目录）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const events: string[] = [];
    h.bus.subscribe({ push: (e) => events.push(e.topic), replay: () => ({ events: [], gap: false }) });

    const res = await callTool(h, { action: "create", name: "构建巡检", botPrompt: "只负责构建" });
    assert.equal(res.isError, undefined);
    const details = res.details as {
      ok: boolean;
      bot: { id: string; name: string; workspacePath: string; isPrimary: boolean };
    };
    assert.equal(details.ok, true);
    assert.equal(details.bot.name, "构建巡检");
    assert.equal(details.bot.isPrimary, false);
    // 默认工作目录在该 bot 自己的目录下（不落在用户家目录）
    assert.match(details.bot.workspacePath, /bots[/\\]bot_/);

    // 落盘 + sessionId
    const bot = h.bots.get(details.bot.id);
    assert.ok(bot.sessionId);
    // 提示词不是 bot.json 字段 —— 落在 AGENT.md
    assert.equal(readPrompt("bot", details.bot.id).text, "只负责构建\n");
    assert.ok(events.includes("bot.created"));
  });
});

test("工具 create：缺 name 报错", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, { action: "create" });
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /错误/);
  });
});

test("工具 create：指定的工作目录必须已存在（模型不乱建目录）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const missing = await callTool(h, {
      action: "create",
      name: "x",
      workspacePath: "/definitely/not/here",
    });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0]!.text, /不存在/);

    const ok = await callTool(h, {
      action: "create",
      name: "y",
      workspacePath: os.homedir(),
    });
    assert.equal(ok.isError, undefined);
  });
});

test("工具 update / delete / list / get", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const created = await callTool(h, { action: "create", name: "巡检" });
    const botId = (created.details as { bot: { id: string } }).bot.id;

    const updated = await callTool(h, { action: "update", botId, name: "巡检 2", tag: "构建" });
    assert.equal((updated.details as { ok: boolean }).ok, true);
    assert.equal(h.bots.get(botId).name, "巡检 2");
    assert.equal(h.bots.get(botId).tag, "构建");

    const listed = await callTool(h, { action: "list" });
    assert.ok((listed.details as { count: number }).count >= 2);

    const got = await callTool(h, { action: "get", botId });
    assert.equal((got.details as { bot: { name: string } }).bot.name, "巡检 2");

    const deleted = await callTool(h, { action: "delete", botId });
    assert.equal((deleted.details as { ok: boolean }).ok, true);
    assert.equal(h.bots.list().some((b) => b.id === botId), false);
  });
});

test("主 Bot 不可删除", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, { action: "delete", botId: h.primaryId });
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /不可删除/);
  });
});

// ── 派发链路 ──────────────────────────────────────────────────────────────

test("工具 prompt：提交目标 bot 的回合（origin=bot，source 带派发信息）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, {
      action: "prompt",
      botId: h.workerId,
      prompt: "检查构建并给结论",
    });
    assert.equal(res.isError, undefined);
    const details = res.details as { ok: boolean; dispatchId: string; status: string; note?: string };
    assert.equal(details.ok, true);
    assert.equal(details.status, "timeout");
    // 等不到结果时，提醒主 bot 先回用户一句「已派发」
    assert.match(details.note ?? "", /已派发/);

    assert.equal(h.submitter.calls.length, 1);
    const call = h.submitter.calls[0]!;
    assert.equal(call.origin, "bot");
    assert.equal(call.input.botId, h.workerId);
    assert.equal(call.input.text, "检查构建并给结论");
    assert.deepEqual(call.input.source, {
      kind: "bot",
      role: "dispatch",
      fromBotId: h.primaryId,
      fromBotName: "Amy",
      dispatchId: details.dispatchId,
    });
  });
});

test("回合结束：记结果 + 发事件 + 回投主 bot（带投递目标）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const events: string[] = [];
    h.bus.subscribe({ push: (e) => events.push(e.topic), replay: () => ({ events: [], gap: false }) });

    const res = await callTool(h, { action: "prompt", botId: h.workerId, prompt: "跑一下" });
    const dispatchId = (res.details as { dispatchId: string }).dispatchId;

    h.service.onTurnFinished(
      makeTurn({ id: "turn_1", botId: h.workerId, status: "completed", durationMs: 31000 }),
    );

    const record = h.service.getDispatch(h.primaryId, dispatchId);
    assert.equal(record.status, "completed");
    assert.equal(record.answer, "构建通过，产物 12MB");
    assert.equal(record.summary, "构建通过，产物 12MB");
    assert.equal(record.durationMs, 31000);
    assert.ok(events.includes("bot.dispatch.started"));
    assert.ok(events.includes("bot.dispatch.completed"));

    // 回投主 bot
    assert.equal(h.submitter.calls.length, 2);
    const back = h.submitter.calls[1]!;
    assert.equal(back.origin, "bot");
    assert.equal(back.input.botId, h.primaryId);
    assert.deepEqual(back.input.source, {
      kind: "bot",
      role: "result",
      fromBotId: h.workerId,
      fromBotName: "小明",
      dispatchId,
    });
    assert.deepEqual(back.opts?.delivery, {
      botId: h.primaryId,
      chatId: `chat_${h.primaryId}`,
      channelId: "feishu",
    });
    // 回投文本带目标名与结论
    assert.match(back.input.text, /小明/);
    assert.match(back.input.text, /构建通过/);
    // 提醒主 bot 先核实
    assert.match(back.input.text, /核实/);
  });
});

test("回合失败：记 failed + 错误信息，仍然回投主 bot", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, { action: "prompt", botId: h.workerId, prompt: "跑一下" });
    const dispatchId = (res.details as { dispatchId: string }).dispatchId;

    h.service.onTurnFinished(
      makeTurn({
        id: "turn_1",
        botId: h.workerId,
        status: "failed",
        answer: undefined,
        error: { code: "INTERNAL", message: "模型挂了" },
      }),
    );

    const record = h.service.getDispatch(h.primaryId, dispatchId);
    assert.equal(record.status, "failed");
    assert.equal(record.error, "模型挂了");
    // 失败也要回投 —— 主 bot 得知道失败了
    assert.equal(h.submitter.calls.length, 2);
  });
});

test("派发提交失败：记 failed，不吞异常", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    h.submitter.failWith = new Error("Bot 不存在");
    const res = await callTool(h, { action: "prompt", botId: h.workerId, prompt: "跑一下" });
    assert.equal(res.isError, true);
    const records = h.service.listDispatches(h.primaryId);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.status, "failed");
  });
});

test("工具 prompt：同步等到结果直接返回 answer，且不再回投", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const pending = callTool(h, {
      action: "prompt",
      botId: h.workerId,
      prompt: "跑一下",
    });
    // 等一拍，让派发先提交
    await new Promise((r) => setTimeout(r, 10));
    h.service.onTurnFinished(makeTurn({ id: "turn_1", botId: h.workerId }));

    const res = await pending;
    const details = res.details as { status: string; answer?: string };
    assert.equal(details.status, "completed");
    assert.equal(details.answer, "构建通过，产物 12MB");
    // 结果已经通过工具返回给调用方 —— 不再回投（只有派发那一次 submit）
    assert.equal(h.submitter.calls.length, 1);
  });
});

test("工具 prompt：同步等待超时 → 转异步，跑完后回投主 bot", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, { action: "prompt", botId: h.workerId, prompt: "跑一下" });
    assert.equal((res.details as { status: string }).status, "timeout");
    assert.equal(h.submitter.calls.length, 1);

    h.service.onTurnFinished(makeTurn({ id: "turn_1", botId: h.workerId }));
    assert.equal(h.submitter.calls.length, 2);
    assert.equal(h.submitter.calls[1]!.input.botId, h.primaryId);
  });
});

test("工具 result / history：取派发结果与记录", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, { action: "prompt", botId: h.workerId, prompt: "跑一下" });
    const dispatchId = (res.details as { dispatchId: string }).dispatchId;
    h.service.onTurnFinished(makeTurn({ id: "turn_1", botId: h.workerId }));

    const got = await callTool(h, { action: "result", dispatchId });
    const dispatch = (got.details as { dispatch: { status: string; answer: string } }).dispatch;
    assert.equal(dispatch.status, "completed");
    assert.equal(dispatch.answer, "构建通过，产物 12MB");

    const history = await callTool(h, { action: "history" });
    const dispatches = (history.details as { dispatches: { id: string }[] }).dispatches;
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0]!.id, dispatchId);
  });
});

// ── 护栏 ──────────────────────────────────────────────────────────────────

test("护栏：不能把任务派发给自己", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, {
      action: "prompt",
      botId: h.primaryId,
      prompt: "跑一下",
    });
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /自己/);
  });
});

test("护栏：定时任务触发的回合里只读", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const source: MessageSource = { kind: "cron", taskId: "cron_x", taskName: "旧任务" };
    const created = await callTool(h, { action: "create", name: "x" }, source);
    assert.equal(created.isError, true);
    assert.match(created.content[0]!.text, /不允许/);

    const prompted = await callTool(h, { action: "prompt", botId: h.workerId, prompt: "y" }, source);
    assert.equal(prompted.isError, true);

    // 只读仍然允许
    const list = await callTool(h, { action: "list" }, source);
    assert.equal(list.isError, undefined);
  });
});

test("护栏：结果回投的回合里禁止再派发（深度 1）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const source: MessageSource = {
      kind: "bot",
      role: "result",
      fromBotId: h.workerId,
      dispatchId: "dsp_x",
    };
    const res = await callTool(h, { action: "prompt", botId: h.workerId, prompt: "y" }, source);
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /深度 1/);

    // 只读仍然允许
    const status = await callTool(h, { action: "status", botId: h.workerId }, source);
    assert.equal(status.isError, undefined);
  });
});

test("护栏：派发指令长度上限", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, {
      action: "prompt",
      botId: h.workerId,
      prompt: "x".repeat(MAX_PROMPT_LENGTH + 1),
    });
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /过长/);
  });
});

test("护栏：同时在跑的派发有上限", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    for (let i = 0; i < MAX_CONCURRENT_DISPATCHES; i++) {
      await callTool(h, { action: "prompt", botId: h.workerId, prompt: `任务 ${i}` });
    }
    const res = await callTool(h, { action: "prompt", botId: h.workerId, prompt: "再来一个" });
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /上限/);
  });
});

test("护栏：Bot 数量有上限", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    // 已有一个主 bot + 一个 worker
    for (let i = h.bots.list().length; i < MAX_BOTS; i++) {
      await callTool(h, { action: "create", name: `bot ${i}` });
    }
    const res = await callTool(h, { action: "create", name: "再多一个" });
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /上限/);
  });
});

// ── 状态 ──────────────────────────────────────────────────────────────────

test("工具 status：聚合配置 + 运行时 + 最近派发", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    await callTool(h, { action: "prompt", botId: h.workerId, prompt: "跑一下" });

    const res = await callTool(h, { action: "status", botId: h.workerId });
    const bot = (res.details as { bot: Record<string, unknown> }).bot;
    assert.equal(bot.name, "小明");
    assert.equal(bot.runningTurnId, "turn_running");
    assert.equal(bot.queueLength, 0);
    assert.equal(bot.channelEnabled, false);
    assert.equal(bot.cronTaskCount, 0);
    assert.equal((bot.recentDispatch as { status: string }).status, "running");
  });
});

// ── 存储 ──────────────────────────────────────────────────────────────────

test("存储：同 id 后写的覆盖先写的（状态更新只追加不重写）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, { action: "prompt", botId: h.workerId, prompt: "跑一下" });
    const dispatchId = (res.details as { dispatchId: string }).dispatchId;
    h.service.onTurnFinished(makeTurn({ id: "turn_1", botId: h.workerId }));

    const all = h.store.list(h.primaryId);
    assert.equal(all.length, 1);
    assert.equal(all[0]!.status, "completed");
    // 落盘字段是 snake_case（协议字段才是 camelCase）
    const raw = fs.readFileSync(paths.botDispatchesFile(h.primaryId), "utf8");
    assert.match(raw, /"requester_bot_id"/);
    assert.match(raw, /"target_bot_id"/);
    assert.match(raw, /"created_at"/);
    assert.match(raw, /"is_del"/);
    // 三行（提交前 / 提交后拿到 turnId / 回合收口），读的时候按 id 归并成一条
    assert.equal(raw.trim().split("\n").length, 3);
  });
});

test("存储：跨 bot 归并（listAll 能看到别的 bot 收到的派发）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    await callTool(h, { action: "prompt", botId: h.workerId, prompt: "跑一下" });
    const all = h.store.listAll();
    assert.equal(all.length, 1);
    assert.equal(all[0]!.targetBotId, h.workerId);
    assert.equal(all[0]!.requesterBotId, h.primaryId);
  });
});

// ── RPC ───────────────────────────────────────────────────────────────────

test("RPC：bot.dispatch.list 可用", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    await callTool(h, { action: "prompt", botId: h.workerId, prompt: "跑一下" });

    const registry = createRegistry({
      bots: h.bots,
      bus: h.bus,
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
      dispatch: h.service,
    });
    const res = (await registry.call(
      "bot.dispatch.list",
      { botId: h.primaryId },
      { bus: h.bus, requestId: 1 },
    )) as { dispatches: { targetBotId: string }[] };
    assert.equal(res.dispatches.length, 1);
    assert.equal(res.dispatches[0]!.targetBotId, h.workerId);
  });
});

// ── 普通 Bot 的权限档（allowManage: false）──────────────────────────────

test("普通 Bot：schema 里没有 create / update / delete", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const workerTool = createBotTool({
      botId: h.workerId,
      service: h.service,
      getCurrentSource: () => undefined,
      allowManage: false,
    });
    const params = workerTool.parameters as unknown as {
      properties: Record<string, { enum?: string[] }>;
    };
    const actions = params.properties.action!.enum!;
    assert.deepEqual(actions.sort(), [
      "abort",
      "get",
      "history",
      "list",
      "prompt",
      "result",
      "status",
    ]);

    // 管 Bot 的参数（name / botPrompt …）也不暴露，省上下文
    assert.equal(params.properties.name, undefined);
    assert.equal(params.properties.botPrompt, undefined);

    // 主 bot 仍然是全量
    const adminTool = createBotTool({
      botId: h.primaryId,
      service: h.service,
      getCurrentSource: () => undefined,
      allowManage: true,
    });
    const adminParams = adminTool.parameters as unknown as {
      properties: Record<string, { enum?: string[] }>;
    };
    assert.ok(adminParams.properties.action!.enum!.includes("create"));
    assert.ok(adminParams.properties.name);
  });
});

test("普通 Bot：调 create / update / delete 被拒", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    for (const action of ["create", "update", "delete"]) {
      const res = await callToolAs(h, h.workerId, false, { action, name: "x", botId: h.workerId });
      assert.equal(res.isError, true, `${action} 应被拒`);
      assert.match(res.content[0]!.text, /没有管理权限/);
    }
    // 没建出东西来
    assert.equal(h.bots.list().length, 2);
  });
});

test("普通 Bot：可以看状态、派活、取结果", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const list = await callToolAs(h, h.workerId, false, { action: "list" });
    assert.equal(list.isError, undefined);

    const status = await callToolAs(h, h.workerId, false, {
      action: "status",
      botId: h.primaryId,
    });
    assert.equal(status.isError, undefined);

    const prompted = await callToolAs(h, h.workerId, false, {
      action: "prompt",
      botId: h.primaryId,
      prompt: "帮我查一下今天的计划",
    });
    assert.equal(prompted.isError, undefined);
    const details = prompted.details as { ok: boolean; dispatchId: string; targetBotId: string };
    assert.equal(details.targetBotId, h.primaryId);
    // 派发记在发起方名下
    assert.equal(h.store.get(h.workerId, details.dispatchId)?.requesterBotId, h.workerId);

    // 自己的派发历史能看，别人的看不到
    const history = await callToolAs(h, h.workerId, false, { action: "history" });
    assert.equal((history.details as { count: number }).count, 1);
    const primaryHistory = await callTool(h, { action: "history" });
    assert.equal((primaryHistory.details as { count: number }).count, 0);
  });
});

test("护栏：被别的 Bot 派活时不能再往外派（深度 1）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const source: MessageSource = {
      kind: "bot",
      role: "dispatch",
      fromBotId: h.primaryId,
      dispatchId: "dsp_x",
    };
    const res = await callToolAs(h, h.workerId, false, {
      action: "prompt",
      botId: h.primaryId,
      prompt: "转手派活",
    }, source);
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /深度 1/);

    // 只读仍然允许
    const status = await callToolAs(h, h.workerId, false, { action: "status", botId: h.primaryId }, source);
    assert.equal(status.isError, undefined);
  });
});
