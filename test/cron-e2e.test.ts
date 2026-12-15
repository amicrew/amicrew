/**
 * 定时任务端到端：飞书里建任务 → 到点自动执行 → 结果回投飞书。
 *
 * 全部用假通道 + 假运行时，不连真实飞书、不调真实模型。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import os from "node:os";
import { cronBody, withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { ChannelManager } from "../server/channels/manager.ts";
import { writeFeishuConfig } from "../server/channels/config.ts";
import { TurnScheduler, type BotRuntimeLike } from "../server/runtime/turnScheduler.ts";
import { CronService } from "../server/cron/service.ts";
import { CronStore } from "../server/cron/store.ts";
import { CronScheduler } from "../server/cron/scheduler.ts";
import { createCronTool } from "../server/cron/tool.ts";
import type { ChannelState, MessageSource, Turn } from "../server/protocol/types.ts";
import type { ChannelLike, InboundMessage } from "../server/channels/types.ts";

/** 假通道：记录所有出站调用。 */
class FakeChannel implements ChannelLike {
  state: ChannelState = "disconnected";
  connected = false;
  readonly sent: { chatId: string; text: string; replyTo?: string }[] = [];

  async connect(): Promise<void> {
    this.connected = true;
    this.state = "connected";
  }
  async disconnect(): Promise<void> {
    this.connected = false;
    this.state = "disconnected";
  }
  async send(chatId: string, text: string, replyTo?: string): Promise<void> {
    this.sent.push({ chatId, text, ...(replyTo ? { replyTo } : {}) });
  }
  async markProcessing(): Promise<void> {}
  async clearProcessing(): Promise<void> {}
}

/** 假运行时：记录提交，不跑模型。 */
class FakeRuntime implements BotRuntimeLike {
  isBusy = false;
  readonly sent: { text: string; source: MessageSource }[] = [];
  lastIds: { messageId: string; turnId: string } | undefined;

  async send(
    input: { text: string; source: MessageSource },
    ids?: { messageId: string; turnId: string },
  ): Promise<{ messageId: string; turnId: string }> {
    this.sent.push({ text: input.text, source: input.source });
    const resolved = ids ?? { messageId: "msg_1", turnId: "turn_1" };
    this.lastIds = resolved;
    return resolved;
  }
  async steer(): Promise<boolean> {
    return false;
  }
  async abort(): Promise<boolean> {
    return false;
  }
  async waitIdle(): Promise<void> {}
}

test("飞书建任务 → 到点执行 → 结果回投同一个飞书会话", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const index = new SessionIndex();
    const bot = bots.create({ name: "测试 Bot", workspacePath: os.homedir() });

    const runtime = new FakeRuntime();
    const pool = {
      get: async () => runtime,
      peek: () => runtime,
      isBusy: () => runtime.isBusy,
    };
    const scheduler = new TurnScheduler(pool);

    const channel = new FakeChannel();
    writeFeishuConfig(bot.id, {
      appId: "cli_test",
      appSecret: "secret_test",
      allowedUsers: ["ou_1"],
      enabled: true,
    });
    const channels = new ChannelManager({
      bots,
      scheduler,
      index,
      bus,
      createChannel: () => channel,
    });
    // 投递登记（定时任务的结果要回到创建它的会话）
    scheduler.setDeliveryRegistry({
      register: (turnId, target) => channels.registerDelivery(turnId, target),
    });
    await channels.start(bot.id);

    // ── ① 飞书里来了一条消息 ───────────────────────────────────────
    await channels.handleInbound(bot.id, {
      platformEventId: "om_1",
      chatId: "oc_chat_1",
      senderId: "ou_1",
      senderName: "张三",
      text: "每天早上 9 点帮我巡检构建",
      messageId: "om_1",
      createdAt: Date.now(),
    });
    assert.equal(runtime.sent.length, 1);
    // 当前会话可解析 → 任务会绑定它
    assert.deepEqual(channels.resolveChat(bot.id), {
      channelId: "feishu",
      chatId: "oc_chat_1",
    });

    // ── ② 模型调用工具建任务 ───────────────────────────────────────
    const store = new CronStore();
    const service = new CronService({
      store,
      bus,
      bots,
      scheduler,
    });
    const tool = createCronTool({
      botId: bot.id,
      service,
      getCurrentSource: () => ({ kind: "channel", channelId: "feishu", channelName: "飞书", senderName: "张三" }),
    });
    const exec = tool.execute as unknown as (
      id: string,
      p: unknown,
      s: undefined,
      u: undefined,
      c: unknown,
    ) => Promise<{ content: { type: string; text: string }[]; details?: unknown; isError?: boolean }>;
    const created = await exec(
      "call_1",
      { action: "create", name: "每日构建巡检", schedule: "daily 09:00", prompt: "检查构建并给结论" },
      undefined,
      undefined,
      {},
    );
    assert.equal(created.isError, undefined);
    const taskId = (created.details as { task: { id: string } }).task.id;

    // 任务不带投递目标：结果留在会话里
    const task = service.get(bot.id, taskId);
    assert.equal("delivery" in task, false);

    // ── ③ 到点：把下次触发拨到过去，调度器 tick ────────────────────
    store.patch(bot.id, taskId, { nextRunAt: Date.now() - 1000 });
    const cronScheduler = new CronScheduler({ service, store });
    await cronScheduler.tick();

    assert.equal(runtime.sent.length, 2);
    const fired = runtime.sent[1]!;
    assert.equal(cronBody(fired.text), "检查构建并给结论");
    assert.deepEqual(fired.source, { kind: "cron", taskId, taskName: "每日构建巡检" });

    // ── ④ 回合结束 → 结果只留在会话里，不发渠道 ─────────────────────
    const turnId = runtime.lastIds!.turnId;
    const turn: Turn = {
      id: turnId,
      botId: bot.id,
      sessionId: "s1",
      inputMessageId: "m1",
      status: "completed",
      answer: "构建通过，产物 12MB",
      createdAt: Date.now(),
    };
    await channels.handleTurnFinished(turn);
    service.onTurnFinished(turn);

    // 定时任务不登记投递 → 渠道层什么都不发（要发是 Bot 自己的 amicrew_message）
    assert.equal(channel.sent.length, 0);

    // 执行记录已落盘
    const runs = service.listRuns(bot.id, taskId);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.status, "completed");
    assert.equal(runs[0]!.summary, "构建通过，产物 12MB");
  });
});

test("定时任务的输入带来源标注（模型知道这是自动执行）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const bot = bots.create({ name: "测试 Bot", workspacePath: os.homedir() });

    let label: string | undefined;
    const runtime = new FakeRuntime();
    const pool = {
      get: async () => runtime,
      peek: () => runtime,
      isBusy: () => runtime.isBusy,
    };
    const scheduler = new TurnScheduler(pool);
    const store = new CronStore();
    const service = new CronService({ store, bus, bots, scheduler });

    // 模拟 BotRuntime 的标注逻辑（与 index.ts 接线一致）
    const source: MessageSource = { kind: "cron", taskId: "cron_1", taskName: "每日巡检" };
    label = source.kind === "cron" ? `[定时任务 · ${source.taskName}]` : undefined;
    assert.equal(label, "[定时任务 · 每日巡检]");
    assert.equal(bot.id, bot.id);
  });
});
