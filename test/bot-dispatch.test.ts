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
import { RuntimePool } from "../server/runtime/runtimePool.ts";
import { SelfUpdateService } from "../server/selfupdate/service.ts";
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
  notes: { botId: string; text: string; source: MessageSource }[];
  channelSent: string[];
  primaryId: string;
  workerId: string;
};

function setup(harness: Harness): Harness {
  harness.bots = new BotRegistry();
  harness.bus = new EventBus();
  harness.store = new BotDispatchStore();
  harness.submitter = new FakeSubmitter();
  harness.notes = [];
  harness.channelSent = [];
  harness.service = new BotDispatchService({
    bots: harness.bots,
    bus: harness.bus,
    scheduler: harness.submitter,
    store: harness.store,
    notes: async (botId, input) => {
      harness.notes.push({ botId, ...input });
      return { botId, messageId: `msg_note_${harness.notes.length}` };
    },
    sendToChannel: async (botId, text) => {
      harness.channelSent.push(`${botId}:${text}`);
      return {};
    },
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

async function callTool(
  h: Harness,
  params: Record<string, unknown>,
  source?: MessageSource,
): Promise<ToolResult> {
  return callToolAs(h, h.primaryId, params, source);
}

/** 指定「谁在调用」。 */
async function callToolAs(
  h: Harness,
  botId: string,
  params: Record<string, unknown>,
  source?: MessageSource,
  allowManage = true,
): Promise<ToolResult> {
  const tool = createBotTool({
    botId,
    service: h.service,
    getCurrentSource: () => source,
    allowManage,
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

/** 符合四章节规范的提示词（身份 / 使命 / 沟通风格 / 边界）。 */
const SPEC_PROMPT = [
  "## 身份",
  "你是构建巡检助手。",
  "",
  "## 使命",
  "检查构建是否通过并给出结论。",
  "",
  "## 沟通风格",
  "结论先行，用数字说话。",
  "",
  "## 边界",
  "只读检查，不改代码。",
].join("\n");

// ── 建 bot ────────────────────────────────────────────────────────────────

test("工具 create：建出 bot（落盘 + sessionId + 事件 + 默认工作目录）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const events: string[] = [];
    h.bus.subscribe({ push: (e) => events.push(e.topic), replay: () => ({ events: [], gap: false }) });

    const res = await callTool(h, { action: "create", name: "构建巡检", botPrompt: SPEC_PROMPT });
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
    assert.equal(readPrompt("bot", details.bot.id).text, `${SPEC_PROMPT}\n`);
    assert.ok(events.includes("bot.created"));
  });
});

test("工具 create：头像 / 描述 / 标签 / 工作目录落盘，模型与思考等级不传则跟随系统默认", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, {
      action: "create",
      name: "狗仔",
      avatar: "sky",
      description: "八卦搭子",
      tag: "八卦",
    });
    assert.equal(res.isError, undefined);
    const botId = (res.details as { bot: { id: string; avatar?: string } }).bot.id;
    const bot = h.bots.get(botId);
    assert.equal(bot.avatar, "sky");
    assert.equal(bot.description, "八卦搭子");
    assert.equal(bot.tag, "八卦");
    assert.equal(bot.modelId, undefined, "不传 modelId 就不写 model_id");
    assert.equal(bot.thinkingLevel, undefined, "不传 thinkingLevel 就不写 thinking_level");
  });
});

test("工具 create：传了 modelId / thinkingLevel 就落盘", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, {
      action: "create",
      name: "指定模型",
      modelId: "anthropic/claude-sonnet-4",
      thinkingLevel: "high",
    });
    assert.equal(res.isError, undefined);
    const botId = (res.details as { bot: { id: string } }).bot.id;
    const bot = h.bots.get(botId);
    assert.equal(bot.modelId, "anthropic/claude-sonnet-4");
    assert.equal(bot.thinkingLevel, "high");
  });
});

test("工具 create：botPrompt 缺基础章节被拒绝（不落盘）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const before = h.bots.list().length;
    const res = await callTool(h, { action: "create", name: "x", botPrompt: "只负责构建" });
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /缺少基础章节/);
    assert.match(res.content[0]!.text, /## 身份/);
    assert.equal(h.bots.list().length, before, "不合规的提示词不建 bot");
  });
});

test("工具 update：botPrompt 缺基础章节被拒绝（原内容不动）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const created = await callTool(h, { action: "create", name: "巡检", botPrompt: SPEC_PROMPT });
    const botId = (created.details as { bot: { id: string } }).bot.id;

    const bad = await callTool(h, { action: "update", botId, botPrompt: "只有身份\n## 身份\n我是巡检" });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0]!.text, /缺少基础章节/);
    assert.equal(readPrompt("bot", botId).text, `${SPEC_PROMPT}\n`);

    const ok = await callTool(h, { action: "update", botId, botPrompt: `${SPEC_PROMPT}\n- 多了\n` });
    assert.equal(ok.isError, undefined);
    assert.match(readPrompt("bot", botId).text, /多了/);
  });
});

test("工具 create：未知头像预设报错（不落盘）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const before = h.bots.list().length;
    const res = await callTool(h, { action: "create", name: "x", avatar: "nope" });
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /头像/);
    assert.equal(h.bots.list().length, before);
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

test("工具 prompt：派出去就返回（不等待执行），提醒先回用户一句", async () => {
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
    assert.equal(details.status, "running");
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

test("回合结束：记结果 + 发事件 + 结果作为留言贴回发起方主会话", async () => {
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

    // 结果走留言贴回发起方主会话（不再开一轮）
    assert.equal(h.submitter.calls.length, 1);
    assert.equal(h.notes.length, 1);
    const note = h.notes[0]!;
    assert.equal(note.botId, h.primaryId);
    assert.equal(note.text, "构建通过，产物 12MB");
    assert.deepEqual(note.source, {
      kind: "bot",
      role: "result",
      fromBotId: h.workerId,
      fromBotName: "小明",
      dispatchId,
      status: "completed",
      durationMs: 31000,
    });
    // 渠道那边直接发一份
    assert.equal(h.channelSent.length, 1);
    assert.match(h.channelSent[0]!, /构建通过/);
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
    assert.equal(h.notes.length, 1);
    assert.match(h.notes[0]!.text, /派发任务失败：模型挂了/);
    assert.equal((h.notes[0]!.source as { status?: string }).status, "failed");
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

// ── 工具注册范围：所有 bot 都注册 amicrew_bot，主 bot 全量、普通 bot 能查能派活（不能管 Bot）──

test("所有 bot 都注册 amicrew_bot：主 bot 全量，普通 bot 能派活（schema 里没有管 Bot 的动作）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const pool = new RuntimePool({ bots, bus: new EventBus() });
    const primary = bots.ensurePrimary(os.homedir());
    const worker = bots.create({ name: "小明", workspacePath: os.homedir() });
    pool.setDispatchService(
      new BotDispatchService({
        bots,
        bus: new EventBus(),
        scheduler: { submit: async () => ({ messageId: "m", turnId: "t", queued: false }) },
        store: new BotDispatchStore(),
      }),
    );

    const primaryRt = await pool.get(primary.id);
    const primaryTool = primaryRt.toolDefinition("amicrew_bot") as unknown as {
      parameters: { properties: { action: { enum: string[] } } };
    };
    assert.ok(primaryTool, "主 bot 应有 amicrew_bot");
    assert.ok(primaryTool.parameters.properties.action.enum.includes("create"));

    const workerRt = await pool.get(worker.id);
    const workerTool = workerRt.toolDefinition("amicrew_bot") as unknown as {
      parameters: { properties: { action: { enum: string[] }; name?: unknown } };
    };
    assert.ok(workerTool, "普通 bot 也应有 amicrew_bot");
    assert.deepEqual(workerTool.parameters.properties.action.enum.sort(), [
      "abort",
      "get",
      "history",
      "list",
      "prompt",
      "result",
      "status",
    ]);
    assert.equal(workerTool.parameters.properties.name, undefined, "管 Bot 的参数不暴露");
  });
});

test("普通 bot：能查能派活，调 create / update / delete 被拒", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    for (const action of ["create", "update", "delete"]) {
      const res = await callToolAs(h, h.workerId, { action, name: "x", botId: h.primaryId }, undefined, false);
      assert.equal(res.isError, true, `${action} 应被拒`);
      assert.match(res.content[0]!.text, /不能创建/);
    }
    assert.equal(h.bots.list().length, 2, "没建出东西来");

    // 派活允许（不能派给自己）
    const selfPrompt = await callToolAs(
      h,
      h.workerId,
      { action: "prompt", botId: h.workerId, prompt: "帮我查一下" },
      undefined,
      false,
    );
    assert.equal(selfPrompt.isError, true, "不能派给自己");
    const prompted = await callToolAs(
      h,
      h.workerId,
      { action: "prompt", botId: h.primaryId, prompt: "帮我查一下" },
      undefined,
      false,
    );
    assert.equal(prompted.isError, undefined, "普通 bot 可以派活");

    // 查是允许的
    for (const params of [
      { action: "list" },
      { action: "get", botId: h.primaryId },
      { action: "status", botId: h.primaryId },
      { action: "history" },
    ]) {
      const res = await callToolAs(h, h.workerId, params, undefined, false);
      assert.equal(res.isError, undefined, `${params.action} 应允许`);
    }
  });
});

test("分身会话注册 amicrew_bot（与主 bot 同源，可管可派），但不注册 amicrew_selfupdate", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const pool = new RuntimePool({ bots, bus: new EventBus() });
    const primary = bots.ensurePrimary(os.homedir());
    pool.setDispatchService(
      new BotDispatchService({
        bots,
        bus: new EventBus(),
        scheduler: { submit: async () => ({ messageId: "m", turnId: "t", queued: false }) },
        store: new BotDispatchStore(),
      }),
    );
    pool.setSelfUpdateService(
      new SelfUpdateService({ bots, cwd: os.homedir(), gate: async () => ({ ok: true, duration_ms: 0, steps: [] }) }),
    );

    const mainRt = await pool.get(primary.id);
    assert.ok(mainRt.toolDefinition("amicrew_bot"));
    assert.ok(mainRt.toolDefinition("amicrew_selfupdate"));

    const avatarRt = await pool.openDetached(primary.id, "a_test", "avatar");
    assert.ok(avatarRt.toolDefinition("amicrew_bot"), "分身应有 amicrew_bot（与主 bot 同源）");
    assert.equal(avatarRt.toolDefinition("amicrew_selfupdate"), undefined, "分身不应有 amicrew_selfupdate");
  });
});

// ── 护栏 ────────────────────────────────────────────────────────────

test("护栏：被别的 Bot 派活时不能再往外派（深度 1）", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const source: MessageSource = {
      kind: "bot",
      role: "dispatch",
      fromBotId: h.primaryId,
      dispatchId: "dsp_x",
    };
    const res = await callToolAs(h, h.workerId, {
      action: "prompt",
      botId: h.primaryId,
      prompt: "转手派活",
    }, source);
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /深度 1/);

    // 只读仍然允许
    const status = await callToolAs(h, h.workerId, { action: "status", botId: h.primaryId }, source);
    assert.equal(status.isError, undefined);
  });
});

// ── continueOnResult：派发结果回来后自动继续交互 ─────────────────────────

test("continueOnResult=true：结果作为回合输入回投发起方并带 delivery，不留言也不直发原文；字段落盘可读", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, {
      action: "prompt",
      botId: h.workerId,
      prompt: "跑测试",
      continueOnResult: true,
    });
    const dispatchId = (res.details as { dispatchId: string }).dispatchId;
    assert.equal(res.details && (res.details as { continueOnResult?: boolean }).continueOnResult, true);
    assert.equal(h.service.getDispatch(h.primaryId, dispatchId).continueOnResult, true);

    h.service.onTurnFinished(
      makeTurn({
        id: h.service.getDispatch(h.primaryId, dispatchId).turnId!,
        botId: h.workerId,
        status: "completed",
        durationMs: 5000,
      }),
    );
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(h.notes.length, 0);
    assert.equal(h.channelSent.length, 0);
    assert.equal(h.submitter.calls.length, 2);
    const cont = h.submitter.calls[1]!;
    assert.equal(cont.origin, "bot");
    assert.equal(cont.input.botId, h.primaryId);
    assert.equal(cont.input.text, "构建通过，产物 12MB");
    const src = cont.input.source as { kind: string; role: string; triggerTurn?: boolean };
    assert.equal(src.kind, "bot");
    assert.equal(src.role, "result");
    assert.equal(src.triggerTurn, true);
    assert.deepEqual(cont.opts?.delivery, {
      botId: h.primaryId,
      chatId: `chat_${h.primaryId}`,
      channelId: "feishu",
    });
  });
});

test("continueOnResult=true：失败触发继续回合，中止只展示；默认 false 不写 continue_on_result", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const r1 = await callTool(h, {
      action: "prompt",
      botId: h.workerId,
      prompt: "任务1",
      continueOnResult: true,
    });
    const id1 = (r1.details as { dispatchId: string }).dispatchId;
    h.service.onTurnFinished(
      makeTurn({
        id: h.service.getDispatch(h.primaryId, id1).turnId!,
        botId: h.workerId,
        status: "failed",
        answer: undefined,
        error: { code: "INTERNAL", message: "子 Bot 报错" },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.submitter.calls.length, 2);
    assert.match(h.submitter.calls[1]!.input.text, /子 Bot 报错/);

    const r2 = await callTool(h, {
      action: "prompt",
      botId: h.workerId,
      prompt: "任务2",
      continueOnResult: true,
    });
    const id2 = (r2.details as { dispatchId: string }).dispatchId;
    h.service.onTurnFinished(
      makeTurn({
        id: h.service.getDispatch(h.primaryId, id2).turnId!,
        botId: h.workerId,
        status: "aborted",
        answer: undefined,
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.submitter.calls.length, 3);
    assert.equal(h.notes.length, 1);
    assert.equal(h.channelSent.length, 1);
    assert.ok(id1 !== id2);

    const r3 = await callTool(h, { action: "prompt", botId: h.workerId, prompt: "任务3" });
    const id3 = (r3.details as { dispatchId: string }).dispatchId;
    assert.equal(h.service.getDispatch(h.primaryId, id3).continueOnResult, undefined);
    assert.match(String((r3.details as { note?: string }).note), /它干完后结果会回到这个会话。/);
  });
});

test("continueOnResult=true：触发回合失败时降级为留言 + 渠道直发", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const res = await callTool(h, {
      action: "prompt",
      botId: h.workerId,
      prompt: "跑测试",
      continueOnResult: true,
    });
    assert.ok((res.details as { dispatchId: string }).dispatchId);
    // 只在回投时让 submit 失败
    h.submitter.failWith = new Error("发起方运行时不可用");

    // 回投这条已提交的派发
    const turnId = h.service.listDispatches(h.primaryId)[0]!.turnId!;
    h.service.onTurnFinished(makeTurn({ id: turnId, botId: h.workerId }));
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(h.notes.length, 1);
    assert.equal(h.notes[0]!.text, "构建通过，产物 12MB");
    assert.equal((h.notes[0]!.source as { triggerTurn?: boolean }).triggerTurn, undefined);
    assert.equal(h.channelSent.length, 1);
  });
});

test("工具 note 话术：continueOnResult=false / true 用各自话术且无括号注解", async () => {
  await withTempHome(async () => {
    const h = setup({} as Harness);
    const resFalse = await callTool(h, {
      action: "prompt",
      botId: h.workerId,
      prompt: "任务A",
    });
    const noteFalse = String((resFalse.details as { note?: string }).note);
    assert.match(noteFalse, /它干完后结果会回到这个会话。/);
    assert.doesNotMatch(noteFalse, /我再接着往下处理/);

    const resTrue = await callTool(h, {
      action: "prompt",
      botId: h.workerId,
      prompt: "任务B",
      continueOnResult: true,
    });
    const noteTrue = String((resTrue.details as { note?: string }).note);
    assert.match(noteTrue, /它干完后结果回到这个会话，我再接着往下处理。/);
    assert.doesNotMatch(noteTrue, /「[^」]*（[^」]*」/);
  });
});
