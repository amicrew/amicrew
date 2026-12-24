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
  mainCalls: { origin: string; input: { botId: string; text: string; source: MessageSource } }[] = [];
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
  ): Promise<{ messageId: string; turnId: string; queued: boolean }> {
    this.mainCalls.push({ origin, input });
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
  botId: string;
  events: string[];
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
  h.service = new AvatarService({
    bots: h.bots,
    bus: h.bus,
    scheduler: h.submitter,
    store: h.store,
    resolveChat: (botId) => ({ channelId: "feishu", chatId: `chat_${botId}` }),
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

test("回合结束：收敛终态 + avatar.completed + 回投主会话", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    const avatar = await h.service.spawn(h.botId, { task: "做点事", title: "调研" });
    const turnId = h.submitter.detachedCalls.length ? `turn_1` : "";
    h.service.onTurnFinished(makeTurn({ id: turnId, botId: h.botId }));

    const record = h.store.get(h.botId, avatar.id)!;
    assert.equal(record.status, "completed");
    assert.equal(record.answer, "调研完了，结论是 xxx");
    assert.ok(record.summary && record.summary.length <= 200);
    assert.ok(record.endedAt !== undefined);
    assert.ok(record.durationMs !== undefined);
    assert.ok(h.events.includes("avatar.completed"));

    // 回投主会话
    assert.equal(h.submitter.mainCalls.length, 1);
    const call = h.submitter.mainCalls[0]!;
    assert.equal(call.origin, "bot");
    assert.equal(call.input.source.kind, "avatar");
    assert.equal((call.input.source as { role: string }).role, "result");
    assert.match(call.input.text, /分身任务完成/);
    assert.match(call.input.text, /调研/);
    assert.match(call.input.text, /先核实|请核实/);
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

test("启动兜底：遗留的 running 记录标 failed 并回投一条提示", () =>
  withTempHome(async () => {
    const h = setup({} as Harness);
    await h.service.spawn(h.botId, { task: "会被重启打断", title: "半路活" });
    h.submitter.mainCalls.length = 0;
    h.service.sweepOnBoot();

    const records = h.service.list(h.botId, { limit: 10 });
    assert.equal(records.length, 1);
    assert.equal(records[0]!.status, "failed");
    assert.match(records[0]!.error ?? "", /重启/);
    assert.equal(h.submitter.mainCalls.length, 1);
    assert.match(h.submitter.mainCalls[0]!.input.text, /被打断/);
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

test("回投文本格式：标题 + 耗时 + 明细 + 核实提示", () => {
  const text = formatAvatarResult({
    id: "av_1",
    botId: "b1",
    title: "调研",
    task: "t",
    status: "completed",
    answer: "结论",
    startedAt: 0,
    durationMs: 42000,
    createdAt: 0,
    modifiedAt: 0,
  });
  assert.match(text.split("\n")[0]!, /🟣 分身任务完成 - 调研 · 42s/);
  assert.match(text, /结论/);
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
