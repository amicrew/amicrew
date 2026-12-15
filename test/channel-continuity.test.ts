/**
 * 连续对话 —— **飞书渠道路径**（回执 + 结果投递）。
 *
 * P11 的遗留缺口：渠道路径没有端到端验证过
 * （临时实例连不了真飞书，只能靠读码自证）。
 *
 * 这里用「假通道 + 真实 TurnScheduler + 真实 ChannelManager」把这条路径钉死：
 *   - 忙 + 判定 steer → 回执「已插入当前任务」；**不开新回合**；
 *     当前回合的结果**投递回飞书**（登记在活跃回合上）。
 *   - 忙 + 判定 next  → 回执「已排队」；当前回合结束后自动跑下一轮；
 *     那一轮的结果**投递回飞书**（队列项沿用同一个 turnId，投递目标不丢）。
 *   - 判定失败        → 降级为排队（**绝不 steer**：误判会污染正在跑的任务）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { ChannelManager } from "../server/channels/manager.ts";
import { writeFeishuConfig } from "../server/channels/config.ts";
import { TurnScheduler, type BotRuntimeLike, type BuiltinRunner } from "../server/runtime/turnScheduler.ts";
import { runBuiltinCommand } from "../server/runtime/commands.ts";
import type { ContinuityService } from "../server/runtime/continuity.ts";
import type { JudgeVerdict } from "../server/runtime/continuityJudge.ts";
import type { ChannelState, MessageSource, Turn } from "../server/protocol/types.ts";
import type { ChannelLike, InboundMessage } from "../server/channels/types.ts";

/** 可控的假运行时（回合的忙/闲由测试驱动）。 */
class FakeRuntime implements BotRuntimeLike {
  isBusy = false;
  activeTurnId: string | undefined;
  readonly sent: { text: string; turnId: string }[] = [];
  readonly steerCalls: string[] = [];
  #idleWaiters: (() => void)[] = [];

  async send(
    input: { text: string; source: MessageSource },
    ids?: { messageId: string; turnId: string },
  ): Promise<{ messageId: string; turnId: string }> {
    this.isBusy = true;
    const turnId = ids?.turnId ?? "turn_new";
    this.activeTurnId = turnId;
    this.sent.push({ text: input.text, turnId });
    return { messageId: ids?.messageId ?? "msg_new", turnId };
  }

  async steer(text: string): Promise<boolean> {
    this.steerCalls.push(text);
    return true;
  }

  async abort(): Promise<boolean> {
    return true;
  }

  async waitIdle(): Promise<void> {
    while (this.isBusy) {
      await new Promise<void>((r) => this.#idleWaiters.push(r));
    }
  }

  /** 结束当前回合（放行 waitIdle）。 */
  finish(): void {
    this.isBusy = false;
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const w of waiters) w();
  }
}

/** 假判定器：可指定判定结果，或让它抛错。 */
class FakeContinuity implements ContinuityService {
  enabled = true;
  verdict: JudgeVerdict = "next";
  throwOnJudge = false;
  readonly judged: string[] = [];
  readonly steerCalls: { text: string; messageId?: string }[] = [];
  #runtime: FakeRuntime;

  constructor(runtime: FakeRuntime) {
    this.#runtime = runtime;
  }

  async judge(ctx: { text: string }): Promise<JudgeVerdict> {
    this.judged.push(ctx.text);
    if (this.throwOnJudge) throw new Error("判定器炸了");
    return this.verdict;
  }

  /** 代理到运行时（真实实现里这一步会落盘 + 广播）。 */
  async steer(ctx: { text: string; messageId?: string }): Promise<boolean> {
    this.steerCalls.push({ text: ctx.text, ...(ctx.messageId ? { messageId: ctx.messageId } : {}) });
    return this.#runtime.steer(ctx.text);
  }
}

/** 假通道：记录出站调用（含 replyTo）。 */
class FakeChannel implements ChannelLike {
  state: ChannelState = "disconnected";
  detail: string | undefined;
  readonly sent: { chatId: string; text: string; replyTo?: string }[] = [];
  readonly marked: string[] = [];
  #onMessage: (msg: InboundMessage) => void | Promise<void>;

  constructor(onMessage: (msg: InboundMessage) => void | Promise<void>) {
    this.#onMessage = onMessage;
  }

  async connect(): Promise<void> {
    this.state = "connected";
  }
  async disconnect(): Promise<void> {
    this.state = "disconnected";
  }
  async send(chatId: string, text: string, replyTo?: string): Promise<void> {
    this.sent.push({ chatId, text, ...(replyTo ? { replyTo } : {}) });
  }
  async markProcessing(messageId: string): Promise<void> {
    this.marked.push(messageId);
  }
  async clearProcessing(): Promise<void> {}

  /** 模拟飞书推来一条消息。 */
  async deliver(msg: Partial<InboundMessage> & { platformEventId: string }): Promise<void> {
    await this.#onMessage({
      chatId: "oc_bot",
      senderId: "ou_1",
      text: "你好",
      messageId: msg.platformEventId,
      createdAt: Date.now(),
      ...msg,
    });
  }
}

const tick = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms));

/** 等到条件成立（最多 2s）。 */
async function waitFor(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (cond()) return;
    await tick(20);
  }
  throw new Error(`等待超时：${what}`);
}

function makeHarness(
  verdict: JudgeVerdict = "next",
  builtins?: BuiltinRunner,
) {
  const bots = new BotRegistry();
  const bus = new EventBus();
  const runtime = new FakeRuntime();
  const continuity = new FakeContinuity(runtime);
  continuity.verdict = verdict;

  const scheduler = new TurnScheduler(
    {
      get: async () => runtime,
      peek: () => runtime,
      isBusy: () => runtime.isBusy,
    },
    { continuity, ...(builtins ? { builtins } : {}) },
  );

  const channels = new Map<string, FakeChannel>();
  const manager = new ChannelManager({
    bots,
    scheduler,
    index: new SessionIndex(),
    bus,
    createChannel: (botId, _config, handlers) => {
      const ch = new FakeChannel(handlers.onMessage);
      channels.set(botId, ch);
      return ch;
    },
  });

  const botId = bots.create({ name: "连续对话 Bot", workspacePath: process.cwd() }).id;
  writeFeishuConfig(botId, {
    appId: "cli_a",
    appSecret: "secret_a",
    allowedUsers: ["ou_1"],
    enabled: true,
  });

  return { bots, bus, runtime, continuity, scheduler, manager, channels, botId };
}

/** 造一个已完成的回合（用于触发结果投递）。 */
function finishedTurn(id: string, answer: string): Turn {
  return {
    id,
    botId: "b",
    sessionId: "s",
    status: "completed",
    answer,
    blocks: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as Turn;
}

// ── steer ───────────────────────────────────────────────────────────────

test("渠道 · 忙且判定 steer → 回执「已插入」+ 不开新回合 + 结果投递回飞书", async () => {
  await withTempHome(async () => {
    const h = makeHarness("steer");
    await h.manager.start(h.botId);
    const channel = h.channels.get(h.botId)!;

    // 一个正在跑的回合（来自 web 侧）
    h.runtime.isBusy = true;
    h.runtime.activeTurnId = "turn_active";

    await channel.deliver({
      platformEventId: "evt_1",
      text: "风格要科技感",
      messageId: "om_1",
    });

    // 回执：告诉用户这句话没丢
    assert.equal(
      channel.sent[0]?.text,
      "✅ 已插入当前任务（模型会在本轮里看到它）",
      "应回执「已插入当前任务」",
    );
    assert.equal(channel.sent[0]?.chatId, "oc_bot");
    assert.deepEqual(h.runtime.steerCalls, ["风格要科技感"], "应插进当前回合");
    assert.equal(h.runtime.sent.length, 0, "steer 不应开新回合");

    // 当前回合结束后，结果要回到飞书
    await h.manager.handleTurnFinished(finishedTurn("turn_active", "门户做好了"));
    assert.equal(channel.sent[1]?.text, "门户做好了", "结果应投递回飞书");
    assert.equal(channel.sent[1]?.replyTo, "om_1", "结果应挂在触发该回合的那条消息下");
  });
});

test("渠道 · 忙且判定 steer · 当前回合已有投递目标 → 不覆盖", async () => {
  await withTempHome(async () => {
    const h = makeHarness("steer");
    await h.manager.start(h.botId);
    const channel = h.channels.get(h.botId)!;

    h.runtime.isBusy = true;
    h.runtime.activeTurnId = "turn_active";
    // 这一轮是从飞书发起的（已有投递目标）
    h.manager.registerDelivery("turn_active", {
      botId: h.botId,
      chatId: "oc_bot",
      replyTo: "om_first",
    });

    await channel.deliver({
      platformEventId: "evt_1",
      text: "再补一句",
      messageId: "om_2",
    });

    await h.manager.handleTurnFinished(finishedTurn("turn_active", "做完了"));
    const answer = channel.sent.find((s) => s.text === "做完了");
    assert.ok(answer, "结果应投递");
    assert.equal(answer.replyTo, "om_first", "不应覆盖原有投递目标（否则回错消息）");
  });
});

// ── next（排队） ────────────────────────────────────────────────────────

test("渠道 · 忙且判定 next → 回执「已排队」+ 当前回合结束后自动跑下一轮 + 结果投递", async () => {
  await withTempHome(async () => {
    const h = makeHarness("next");
    await h.manager.start(h.botId);
    const channel = h.channels.get(h.botId)!;

    h.runtime.isBusy = true;
    h.runtime.activeTurnId = "turn_active";

    await channel.deliver({
      platformEventId: "evt_1",
      text: "做完再帮我做个门户",
      messageId: "om_1",
    });

    assert.equal(
      channel.sent[0]?.text,
      "⏳ 已排队，当前任务完成后处理",
      "应回执「已排队」",
    );
    assert.equal(h.runtime.sent.length, 0, "忙时不该开新回合");

    // 当前回合结束 → 队列里的项自动跑
    h.runtime.finish();
    await waitFor(() => h.runtime.sent.length > 0, "队列项未被执行");
    assert.equal(h.runtime.sent[0]?.text, "做完再帮我做个门户");
    assert.equal(h.runtime.steerCalls.length, 0, "不该 steer");

    // 那一轮的结果也要回到飞书（队列项沿用同一个 turnId）
    const queuedTurnId = h.runtime.sent[0]!.turnId;
    await h.manager.handleTurnFinished(finishedTurn(queuedTurnId, "门户做好了"));
    assert.equal(channel.sent[1]?.text, "门户做好了", "排队那一轮的结果应投递回飞书");
    assert.equal(channel.sent[1]?.replyTo, "om_1");
  });
});

test("渠道 · 判定失败 → 降级为排队（绝不 steer）", async () => {
  await withTempHome(async () => {
    const h = makeHarness("next");
    h.continuity.throwOnJudge = true;
    await h.manager.start(h.botId);
    const channel = h.channels.get(h.botId)!;

    h.runtime.isBusy = true;
    h.runtime.activeTurnId = "turn_active";

    await channel.deliver({
      platformEventId: "evt_1",
      text: "随便说点什么",
      messageId: "om_1",
    });

    assert.equal(
      channel.sent[0]?.text,
      "⏳ 已排队，当前任务完成后处理",
      "判定失败应降级为排队",
    );
    assert.equal(h.runtime.steerCalls.length, 0, "判定失败时绝不 steer");
  });
});

/**
 * 内置命令在渠道路径上必须有回包。
 *
 * 坑：`submit()` 返回 `command: true` 时**没有回合** → 没有 assistant 消息可投递。
 * 早期渠道侧没接这个分支，会落到 `markProcessing`，给用户留一个永不结束的
 * 「处理中」表情（pi 扩展命令在飞书上就是这个表现）。
 */
test("渠道 · /model 命令：直接回包、不开回合、不留处理中表情", async () => {
  await withTempHome(async () => {
    const switched: string[] = [];
    const h = makeHarness("next", (text, botId) =>
      runBuiltinCommand(text, botId, {
        getModelRef: () => "minimax-cn/MiniMax-M3.1-Flash",
        setModelRef: (_id, ref) => switched.push(ref),
        listModels: () => [
          { id: "MiniMax-M3.1-Flash", provider: "minimax-cn", name: "MiniMax", enabled: true },
          { id: "deepseek-chat", provider: "deepseek", name: "DeepSeek", enabled: true },
        ],
        resolveModel: async () => ({ model: {} }),
      }),
    );
    await h.manager.start(h.botId);
    const channel = h.channels.get(h.botId)!;

    await channel.deliver({ platformEventId: "evt_cmd", text: "/model 2", messageId: "om_cmd" });

    assert.deepEqual(switched, ["deepseek/deepseek-chat"], "应写回 Bot 的模型");
    assert.match(channel.sent[0]?.text ?? "", /已切换模型/, "命令回包要发回飞书");
    assert.equal(channel.sent[0]?.replyTo, "om_cmd", "回包挂在原消息上");
    assert.equal(h.runtime.sent.length, 0, "命令不建回合");
    assert.deepEqual(channel.marked, [], "不该留处理中表情");
  });
});
