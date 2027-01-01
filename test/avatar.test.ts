/**
 * 分身（同一 Bot 的另一条并发执行线）—— 服务 / 工具 / `/avatar` 命令。
 *
 * 覆盖：spawn 落盘 + 事件 + 独立会话提交、回合结束收口 + 回投主会话、
 *       并发上限、深度 1、`/avatar` 命令、启动兜底、bash 闸门、来源标签。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { AvatarStore } from "../server/avatar/store.ts";
import {
  AvatarService,
  MAX_CONCURRENT_AVATARS,
  formatAvatarResult,
} from "../server/avatar/service.ts";
import { avatarSessionId } from "../server/avatar/types.ts";
import { createAvatarTool } from "../server/avatar/tool.ts";
import { guardBash } from "../server/runtime/bashGuard.ts";
import { describeSource } from "../server/memory/export.ts";
import { runBuiltinCommand, type CommandDeps } from "../server/runtime/commands.ts";
import { createRegistry } from "../server/rpc/methods.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { paths } from "../server/paths.ts";
import type { MessageSource, Turn } from "../server/protocol/types.ts";

/** 调工具：pi 的 execute 签名有 5 个参数，测试里只关心前两个。 */
async function execTool(
  tool: { execute: unknown },
  params: unknown,
): Promise<{ isError?: boolean; content: { text: string }[]; details: Record<string, unknown> }> {
  const exec = tool.execute as unknown as (
    id: string,
    p: unknown,
    signal: undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<{ isError?: boolean; content: { text: string }[]; details: Record<string, unknown> }>;
  return exec("call_1", params, undefined, undefined, {});
}

/** 假的回合提交器：记录主会话 / 独立会话的调用。 */
class FakeSubmitter {
  mainCalls: {
    origin: string;
    input: { botId: string; text: string; source: MessageSource };
    opts?: { delivery?: { botId: string; chatId: string; channelId?: string } };
  }[] = [];
  detachedCalls: {
    input: { botId: string; text: string; source: MessageSource };
    sessionId: string;
    kind: string;
  }[] = [];
  failWith: Error | undefined;
  #seq = 0;

  async submit(
    origin: "ui" | "channel" | "cron" | "bot",
    input: { botId: string; text: string; source: MessageSource },
    opts?: { delivery?: { botId: string; chatId: string; channelId?: string } },
  ): Promise<{ messageId: string; turnId: string; queued: boolean }> {
    this.mainCalls.push({ origin, input, ...(opts ? { opts } : {}) });
    if (this.failWith) throw this.failWith;
    this.#seq += 1;
    return { messageId: `msg_${this.#seq}`, turnId: `turn_${this.#seq}`, queued: false };
  }

  async submitDetached(
    input: { botId: string; text: string; source: MessageSource },
    sessionId: string,
    kind: "cron" | "avatar",
  ): Promise<{ messageId: string; turnId: string; queued: boolean }> {
    this.detachedCalls.push({ input, sessionId, kind });
    if (this.failWith) throw this.failWith;
    this.#seq += 1;
    return { messageId: `msg_${this.#seq}`, turnId: `turn_${this.#seq}`, queued: false };
  }
}

type Harness = {
  bots: BotRegistry;
  bus: EventBus;
  store: AvatarStore;
  service: AvatarService;
  submitter: FakeSubmitter;
  notes: { botId: string; text: string; source: MessageSource; usage?: unknown }[];
  prompts: { botId: string; text: string; source: MessageSource }[];
  channelSent: string[];
  botId: string;
  events: string[];
  /** 主会话是否正忙（测 pendingDelivery 用）。 */
  mainBusy: boolean;
};

function setup(h: Harness): Harness {
  h.bots = new BotRegistry();
  h.bus = new EventBus();
  h.events = [];
  h.bus.subscribe({
    push: (envelope) => h.events.push(envelope.topic),
    replay: () => ({ events: [], gap: false }),
  });
  h.store = new AvatarStore();
  h.submitter = new FakeSubmitter();
  h.notes = [];
  h.prompts = [];
  h.channelSent = [];
  h.mainBusy = false;
  h.service = new AvatarService({
    bots: h.bots,
    bus: h.bus,
    scheduler: h.submitter,
    store: h.store,
    resolveChat: (botId) => ({ channelId: "feishu", chatId: `chat_${botId}` }),
    notes: async (botId, input) => {
      h.notes.push({ botId, ...input });
      return { botId, messageId: `msg_note_${h.notes.length}` };
    },
    prompts: async (botId, input) => {
      h.prompts.push({ botId, ...input });
      return { botId, messageId: `msg_prompt_${h.prompts.length}` };
    },
    sendToChannel: async (botId, text) => {
      h.channelSent.push(`${botId}:${text}`);
      return {};
    },
    isMainBusy: () => h.mainBusy,
  });
  h.botId = h.bots.ensurePrimary(os.homedir()).id;
  return h;
}

function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn_1",
    botId: "",
    sessionId: "s_x",
    inputMessageId: "msg_1",
    status: "completed",
    createdAt: Date.now() - 1000,
    durationMs: 1000,
    answer: "调研完了，结论是 xxx",
    ...overrides,
  } as Turn;
}

test("spawn：记录落盘 + avatar.started + 分身独立会话提交", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const avatar = await h.service.spawn(h.botId, { task: "调研一下 xxx 的异步任务实现" });

    assert.equal(avatar.status, "running");
    assert.equal(avatar.sessionId, avatarSessionId(avatar.id));
    assert.ok(h.submitter.detachedCalls.length === 1);
    const call = h.submitter.detachedCalls[0]!;
    assert.equal(call.kind, "avatar");
    assert.equal(call.sessionId, avatarSessionId(avatar.id));
    assert.equal(call.input.source.kind, "avatar");
    assert.equal((call.input.source as { role: string }).role, "task");
    assert.equal(call.input.text, "调研一下 xxx 的异步任务实现");
    // 主会话一点没动
    assert.equal(h.submitter.mainCalls.length, 0);
    // 事件
    assert.ok(h.events.includes("avatar.started"));
    // 记录落盘在 avatars.jsonl
    assert.ok(h.store.get(h.botId, avatar.id));
    assert.equal(h.store.get(h.botId, avatar.id)!.status, "running");
  }));

test("回合结束：收敛终态 + avatar.completed + 结果作为留言贴回主会话（不开回合）", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const avatar = await h.service.spawn(h.botId, { task: "做点事", title: "调研" });
    const turnId = h.submitter.detachedCalls.length ? `turn_1` : "";
    h.service.onTurnFinished(makeTurn({ id: turnId, botId: h.botId }));
    await new Promise((r) => setTimeout(r, 0));

    const record = h.store.get(h.botId, avatar.id)!;
    assert.equal(record.status, "completed");
    assert.equal(record.answer, "调研完了，结论是 xxx");
    assert.ok(record.summary && record.summary.length <= 200);
    assert.ok(record.endedAt !== undefined);
    assert.ok(record.durationMs !== undefined);
    assert.ok(h.events.includes("avatar.completed"));

    // 主会话一点没动（不再 submit 开一轮）
    assert.equal(h.submitter.mainCalls.length, 0);

    // 结果走留言通道：正文就是答复原文，来源带 avatar/result + 结局 + 耗时
    assert.equal(h.notes.length, 1);
    const note = h.notes[0]!;
    assert.equal(note.botId, h.botId);
    assert.equal(note.text, "调研完了，结论是 xxx");
    assert.equal(note.source.kind, "avatar");
    assert.equal((note.source as { role: string }).role, "result");
    assert.equal((note.source as { status?: string }).status, "completed");
    assert.ok((note.source as { durationMs?: number }).durationMs !== undefined);
    // 不再带「请核实」那类给模型看的尾巴
    assert.doesNotMatch(note.text, /请核实/);

    // 渠道那边直接发一份
    assert.equal(h.channelSent.length, 1);
    assert.match(h.channelSent[0]!, /调研完了/);
  }));

test("并发上限：超出 MAX_CONCURRENT_AVATARS 被拒", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    for (let i = 0; i < MAX_CONCURRENT_AVATARS; i++) {
      await h.service.spawn(h.botId, { task: `任务 ${i}` });
    }
    await assert.rejects(
      () => h.service.spawn(h.botId, { task: "又一个" }),
      /上限/,
    );
    // 前面跑完一个 → 又能开
    h.service.onTurnFinished(makeTurn({ id: "turn_1", botId: h.botId }));
    const again = await h.service.spawn(h.botId, { task: "现在可以了" });
    assert.equal(again.status, "running");
  }));

test("深度 1：分身自己的回合里不能再开分身", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const tool = createAvatarTool({
      botId: h.botId,
      service: h.service,
      getCurrentSource: () => ({ kind: "avatar", role: "task", avatarId: "av_x", title: "x" }),
    });
    const res = await execTool(tool, { action: "spawn", task: "再开一个" });
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /深度 1/);
    assert.equal(h.submitter.detachedCalls.length, 0);

    // 但主会话里可以开（source 是 user）
    const tool2 = createAvatarTool({
      botId: h.botId,
      service: h.service,
      getCurrentSource: () => ({ kind: "user" }),
    });
    const res2 = await execTool(tool2, { action: "spawn", task: "开一个" });
    assert.equal(res2.isError, undefined);
    assert.ok(String(res2.details.avatarId).startsWith("av_"));
  }));

test("spawn 带 promptText：prompt 记进主会话（右侧），结果带 token 开销", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const avatar = await h.service.spawn(h.botId, {
      task: "调研一下 xxx",
      title: "调研",
      promptText: "/avatar 调研一下 xxx",
    });
    // prompt 走「旁路 prompt」通道（不是留言 —— 留言是左侧结果类消息）
    assert.equal(h.notes.length, 0);
    assert.equal(h.prompts.length, 1);
    assert.equal(h.prompts[0]!.text, "/avatar 调研一下 xxx");
    assert.equal(h.prompts[0]!.source.kind, "avatar");
    assert.equal((h.prompts[0]!.source as { role: string }).role, "task");
    assert.equal((h.prompts[0]!.source as { avatarId: string }).avatarId, avatar.id);

    // 跑完：结果带 usage（消息列表在左侧结果的脚注里显示开销）
    h.service.onTurnFinished(
      makeTurn({
        id: "turn_1",
        botId: h.botId,
        usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500, costUsd: 0.0021 },
      }),
    );
    assert.equal(h.notes.length, 1);
    assert.deepEqual(h.notes[0]!.usage, {
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1500,
      costUsd: 0.0021,
    });
    assert.equal(h.store.get(h.botId, avatar.id)!.usage?.totalTokens, 1500);
  }));

test("spawn 不带 promptText：不额外记 prompt（工具开的分身，prompt 已在回合里）", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    await h.service.spawn(h.botId, { task: "做点事" });
    assert.equal(h.prompts.length, 0);
  }));

test("工具 spawn 的返回带「先回用户一句」的 note", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const tool = createAvatarTool({
      botId: h.botId,
      service: h.service,
      getCurrentSource: () => ({ kind: "user" }),
    });
    const res = await execTool(tool, { action: "spawn", task: "做个长活" });
    assert.match(String(res.details.note), /已开启分身任务/);
    assert.match(String(res.details.note), /结束本回合/);
  }));

test("/avatar 命令：无参给用法，有参触发分身，不建主会话回合", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const deps: CommandDeps = {
      getModelRef: () => undefined,
      setModelRef: () => {},
      listModels: () => [],
      resolveModel: async () => undefined,
      spawnAvatar: async (botId, task) => {
        const a = await h.service.spawn(botId, { task });
        return { avatarId: a.id };
      },
    };
    const usage = await runBuiltinCommand("/avatar", h.botId, deps);
    assert.match(usage!.reply.split("\n")[0]!, /用法：\/avatar/);

    const ok = await runBuiltinCommand("/avatar 调研一下 xxx", h.botId, deps);
    assert.match(ok!.reply.split("\n")[0]!, /已开启分身任务/);
    assert.equal(h.submitter.detachedCalls.length, 1);
    assert.equal(h.submitter.detachedCalls[0]!.input.text, "调研一下 xxx");
    assert.equal(h.submitter.mainCalls.length, 0);

    // 没接 spawnAvatar 时如实说
    const noRunner = await runBuiltinCommand("/avatar x", h.botId, {
      ...deps,
      spawnAvatar: undefined,
    });
    assert.match(noRunner!.reply, /不支持分身/);
  }));

test("启动兜底：遗留的 running 记录标 failed 并贴一条提示", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    await h.service.spawn(h.botId, { task: "会被重启打断", title: "半路活" });
    h.notes.length = 0;
    h.service.sweepOnBoot();

    const records = h.service.list(h.botId, { limit: 10 });
    assert.equal(records.length, 1);
    assert.equal(records[0]!.status, "failed");
    assert.match(records[0]!.error ?? "", /重启/);
    assert.equal(h.submitter.mainCalls.length, 0);
    assert.equal(h.notes.length, 1);
    assert.match(h.notes[0]!.text, /被打断/);
  }));

test("bash 闸门：分身回合算自治（危险命令照样拦）", () => {
  const AVATAR: MessageSource = { kind: "avatar", role: "task", avatarId: "av_1", title: "调研" };
  // 软规则（git 强推）只在自治回合拦 —— 用户交互回合放行
  assert.equal(guardBash("git push -f origin main", { source: AVATAR }).decision, "block");
  assert.equal(guardBash("git push -f origin main", { source: { kind: "user" } }).decision, "allow");
});

test("来源标签：describeSource 对两种 role 都给得出来", () => {
  assert.equal(
    describeSource({ kind: "avatar", role: "task", avatarId: "av_1", title: "调研" }),
    "分身「调研」",
  );
  assert.equal(
    describeSource({ kind: "avatar", role: "result", avatarId: "av_1", title: "调研" }),
    "分身结果「调研」",
  );
});

test("结果正文：完成给答复原文，失败给原因", () => {
  const base = {
    id: "av_1",
    botId: "b1",
    title: "调研",
    task: "t",
    startedAt: 0,
    durationMs: 42000,
    createdAt: 0,
    modifiedAt: 0,
  };
  assert.equal(
    formatAvatarResult({ ...base, status: "completed", answer: "结论" }),
    "结论",
  );
  assert.equal(
    formatAvatarResult({ ...base, status: "completed" }),
    "（无输出）",
  );
  assert.equal(
    formatAvatarResult({ ...base, status: "failed", error: "模型报错" }),
    "分身任务失败：模型报错",
  );
  assert.equal(formatAvatarResult({ ...base, status: "aborted" }), "分身任务已中止：已中止");
});

test("RPC avatar.list：正常返回记录", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    await h.service.spawn(h.botId, { task: "跑点活" });
    const registry = createRegistry({
      bots: h.bots,
      bus: h.bus,
      index: new SessionIndex(),
      startedAt: Date.now(),
      version: "test",
      avatar: h.service,
    });
    const res = (await registry.call("avatar.list", { botId: h.botId }, { botId: h.botId } as never)) as {
      avatars: { id: string }[];
    };
    assert.equal(res.avatars.length, 1);
    assert.ok(res.avatars[0]!.id.startsWith("av_"));
    // 文件落在 avatars.jsonl
    assert.ok(paths.avatarsFile(h.botId).length > 0);
  }));

test("主会话忙：结果先挂起（pendingDelivery），空闲后 flush 补投", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const avatar = await h.service.spawn(h.botId, { task: "做点事", title: "调研" });
    // 主会话正忙
    h.mainBusy = true;
    h.service.onTurnFinished(makeTurn({ id: "turn_1", botId: h.botId }));

    // 挂起：记录标了 pendingDelivery，但还没投进主会话
    const record = h.store.get(h.botId, avatar.id)!;
    assert.equal(record.status, "completed");
    assert.equal(record.pendingDelivery, true);
    assert.equal(h.notes.length, 0);

    // 主会话空了 → 补投
    h.mainBusy = false;
    h.service.flushPendingDelivery(h.botId);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(h.notes.length, 1);
    assert.equal(h.notes[0]!.text, "调研完了，结论是 xxx");
    assert.equal(h.store.get(h.botId, avatar.id)!.pendingDelivery, false);
  }));

test("flush 幂等：重复调不会重复投递", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    await h.service.spawn(h.botId, { task: "做点事" });
    h.mainBusy = true;
    h.service.onTurnFinished(makeTurn({ id: "turn_1", botId: h.botId }));
    h.mainBusy = false;
    h.service.flushPendingDelivery(h.botId);
    h.service.flushPendingDelivery(h.botId);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(h.notes.length, 1);
  }));

test("启动兜底：遗留 pendingDelivery 的分身直接补投", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const avatar = await h.service.spawn(h.botId, { task: "做点事", title: "调研" });
    h.mainBusy = true;
    h.service.onTurnFinished(makeTurn({ id: "turn_1", botId: h.botId }));
    assert.equal(h.notes.length, 0);

    // 重启（新进程内存里没有 #pendingDelivery 了，只能靠盘里的 pending_delivery 恢复）
    const h2 = setup({} as Harness);
    // 复用手上的 store（同一个临时 home）
    h2.store = h.store;
    h2.service = new AvatarService({
      bots: h2.bots,
      bus: h2.bus,
      scheduler: h2.submitter,
      store: h.store,
      notes: async (botId, input) => {
        h2.notes.push({ botId, ...input });
        return { botId, messageId: `msg_note_${h2.notes.length}` };
      },
    });
    h2.service.sweepOnBoot();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(h2.notes.length, 1);
    assert.equal(h2.notes[0]!.text, "调研完了，结论是 xxx");
    assert.equal(h.store.get(h.botId, avatar.id)!.pendingDelivery, false);
  }));

// ── continueOnResult：分身结果回来后自动继续交互 ─────────────────────────

test("continueOnResult 默认不落字段，设 true 时持久化到 avatars.jsonl", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const def = await h.service.spawn(h.botId, { task: "默认只展示" });
    assert.equal(def.continueOnResult, undefined);
    assert.equal(h.store.get(h.botId, def.id)!.continueOnResult, undefined);

    const cont = await h.service.spawn(h.botId, { task: "结果回来继续处理", continueOnResult: true });
    assert.equal(cont.continueOnResult, true);
    assert.equal(h.store.get(h.botId, cont.id)!.continueOnResult, true);
  }));

test("continueOnResult=true：结果触发主会话回合（带 triggerTurn 与渠道投递目标），不走留言也不直发原文", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const avatar = await h.service.spawn(h.botId, {
      task: "调研一下",
      title: "并行调研",
      continueOnResult: true,
    });
    h.service.onTurnFinished(makeTurn({ id: avatar.turnId!, botId: h.botId }));
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(h.notes.length, 0);
    assert.equal(h.channelSent.length, 0);
    assert.equal(h.submitter.mainCalls.length, 1);
    const call = h.submitter.mainCalls[0]!;
    assert.equal(call.origin, "bot");
    assert.equal(call.input.botId, h.botId);
    assert.equal(call.input.text, "调研完了，结论是 xxx");
    const src = call.input.source as { kind: string; role: string; triggerTurn?: boolean; status?: string };
    assert.equal(src.kind, "avatar");
    assert.equal(src.role, "result");
    assert.equal(src.triggerTurn, true);
    assert.equal(src.status, "completed");
    assert.deepEqual(call.opts?.delivery, {
      botId: h.botId,
      chatId: `chat_${h.botId}`,
      channelId: "feishu",
    });
    assert.ok(h.events.includes("avatar.delivered"));
  }));

test("continueOnResult=true：失败也触发继续回合，主动中止只展示不触发", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const a1 = await h.service.spawn(h.botId, { task: "会失败的活", continueOnResult: true });
    h.service.onTurnFinished(
      makeTurn({
        id: a1.turnId!,
        botId: h.botId,
        status: "failed",
        answer: undefined,
        error: { code: "INTERNAL", message: "模型限流" },
      } as Partial<Turn>),
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.submitter.mainCalls.length, 1);
    assert.match(h.submitter.mainCalls[0]!.input.text, /模型限流/);

    const a2 = await h.service.spawn(h.botId, { task: "被中止的活", continueOnResult: true });
    h.service.onTurnFinished(
      makeTurn({ id: a2.turnId!, botId: h.botId, status: "aborted", answer: undefined }),
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.submitter.mainCalls.length, 1);
    assert.equal(h.notes.length, 1);
    assert.equal(h.channelSent.length, 1);
  }));

test("continueOnResult=true：主会话忙先挂 pendingDelivery，flush 后触发回合；启动兜底只展示", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const avatar = await h.service.spawn(h.botId, { task: "忙时测试", continueOnResult: true });
    h.mainBusy = true;
    h.service.onTurnFinished(makeTurn({ id: avatar.turnId!, botId: h.botId }));
    assert.equal(h.submitter.mainCalls.length, 0);
    assert.equal(h.notes.length, 0);
    assert.equal(h.store.get(h.botId, avatar.id)!.pendingDelivery, true);

    h.mainBusy = false;
    h.service.flushPendingDelivery(h.botId);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.submitter.mainCalls.length, 1);
    assert.equal(h.notes.length, 0);

    // 再来一条挂起的，模拟重启进程：sweepOnBoot 只走留言补投，不自动触发
    const avatar2 = await h.service.spawn(h.botId, { task: "重启前挂起", continueOnResult: true });
    h.mainBusy = true;
    h.service.onTurnFinished(makeTurn({ id: avatar2.turnId!, botId: h.botId }));

    const h2 = setup({} as Harness);
    h2.store = h.store;
    const service2 = new AvatarService({
      bots: h2.bots,
      bus: h2.bus,
      scheduler: h2.submitter,
      store: h.store,
      resolveChat: (botId) => ({ channelId: "feishu", chatId: `chat_${botId}` }),
      notes: async (botId, input) => {
        h2.notes.push({ botId, ...input });
        return { botId, messageId: `msg_${h2.notes.length}` };
      },
      sendToChannel: async (botId, text) => {
        h2.channelSent.push(`${botId}:${text}`);
        return {};
      },
    });
    service2.sweepOnBoot();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h2.submitter.mainCalls.length, 0);
    assert.equal(h2.notes.length, 1);
  }));

test("continueOnResult=true：触发继续回合抛错时降级为留言 + 渠道，结果不丢", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const avatar = await h.service.spawn(h.botId, { task: "降级测试", continueOnResult: true });
    h.submitter.failWith = new Error("主会话调度异常");
    h.service.onTurnFinished(makeTurn({ id: avatar.turnId!, botId: h.botId }));
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(h.notes.length, 1);
    assert.equal(h.notes[0]!.text, "调研完了，结论是 xxx");
    assert.equal((h.notes[0]!.source as { triggerTurn?: boolean }).triggerTurn, undefined);
    assert.equal(h.channelSent.length, 1);
  }));

test("工具 note 话术区分两种模式，且引导话术不带括号注解", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const tool = createAvatarTool({
      botId: h.botId,
      service: h.service,
      getCurrentSource: () => ({ kind: "user" }),
    });
    const resFalse = await execTool(tool, { action: "spawn", task: "任务A" });
    assert.match(String(resFalse.details.note), /已开启分身任务，完成后结果会直接回到这个会话。/);
    assert.equal(resFalse.details.continueOnResult, false);

    const resTrue = await execTool(tool, { action: "spawn", task: "任务B", continueOnResult: true });
    assert.match(String(resTrue.details.note), /已开启分身任务，它干完后结果回到这个会话，我再接着处理。/);
    assert.equal(resTrue.details.continueOnResult, true);
    assert.doesNotMatch(String(resTrue.details.note), /「[^」]*（[^」]*」/);
  }));
