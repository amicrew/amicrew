/**
 * Bot 编排端到端：主 bot 派活 → 子 bot 回合 → 结果留言贴回主 bot 主会话 → 投递飞书。
 *
 * 全部用假通道 + 假运行时，不连真实飞书、不调真实模型。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import os from "node:os";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { ChannelManager } from "../server/channels/manager.ts";
import { writeFeishuConfig } from "../server/channels/config.ts";
import { TurnScheduler, type BotRuntimeLike } from "../server/runtime/turnScheduler.ts";
import { BotDispatchService } from "../server/bots/dispatch/service.ts";
import { BotDispatchStore } from "../server/bots/dispatch/store.ts";
import { createBotTool } from "../server/bots/tool.ts";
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

/** 假运行时：按 botId 记录提交，不跑模型。 */
class FakeRuntime implements BotRuntimeLike {
  isBusy = false;
  readonly sent: { botId: string; text: string; source: MessageSource }[] = [];
  lastIds: { messageId: string; turnId: string } | undefined;
  readonly botId: string;

  constructor(botId: string) {
    this.botId = botId;
  }

  async send(
    input: { text: string; source: MessageSource },
    ids?: { messageId: string; turnId: string },
  ): Promise<{ messageId: string; turnId: string }> {
    this.sent.push({ botId: this.botId, text: input.text, source: input.source });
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

test("主 bot 派活 → 子 bot 回合 → 结果留言贴回主 bot → 投递飞书", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const index = new SessionIndex();
    const primary = bots.ensurePrimary(os.homedir());
    const worker = bots.create({ name: "小明", workspacePath: os.homedir() });

    const runtimes = new Map<string, FakeRuntime>();
    const pool = {
      get: async (botId: string) => {
        let rt = runtimes.get(botId);
        if (!rt) {
          rt = new FakeRuntime(botId);
          runtimes.set(botId, rt);
        }
        return rt;
      },
      peek: (botId: string) => runtimes.get(botId),
      isBusy: () => false,
    };
    const scheduler = new TurnScheduler(pool);

    const channel = new FakeChannel();
    writeFeishuConfig(primary.id, {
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
    scheduler.setDeliveryRegistry({
      register: (turnId, target) => channels.registerDelivery(turnId, target),
    });
    await channels.start(primary.id);

    // ── ① 飞书里来了一条消息（主 bot 收到）───────────────────────
    await channels.handleInbound(primary.id, {
      platformEventId: "om_1",
      chatId: "oc_chat_1",
      senderId: "ou_1",
      senderName: "张三",
      text: "让小明去查一下构建",
      messageId: "om_1",
      createdAt: Date.now(),
    });

    // ── ② 模型调用 amicrew_bot 派活 ──────────────────────────────────
    const notes: { botId: string; text: string; source: MessageSource }[] = [];
    const channelSent: string[] = [];
    const service = new BotDispatchService({
      bots,
      bus,
      scheduler,
      store: new BotDispatchStore(),
      notes: async (botId, input) => {
        notes.push({ botId, ...input });
        return { botId, messageId: `msg_note_${notes.length}` };
      },
      sendToChannel: async (botId, text) => {
        channelSent.push(text);
        return {};
      },
      resolveChat: (botId) => channels.resolveChat(botId),
    });
    const tool = createBotTool({
      botId: primary.id,
      service,
      getCurrentSource: () => ({
        kind: "channel",
        channelId: "feishu",
        channelName: "飞书",
        senderName: "张三",
      }),
    });
    const exec = tool.execute as unknown as (
      id: string,
      p: unknown,
      s: undefined,
      u: undefined,
      c: unknown,
    ) => Promise<{ content: { type: string; text: string }[]; details?: unknown; isError?: boolean }>;

    const res = await exec(
      "call_1",
      { action: "prompt", botId: worker.id, prompt: "检查构建并给结论" },
      undefined,
      undefined,
      {},
    );
    assert.equal(res.isError, undefined);
    const dispatchId = (res.details as { dispatchId: string }).dispatchId;

    // 子 bot 收到了派发
    const workerRuntime = runtimes.get(worker.id)!;
    assert.equal(workerRuntime.sent.length, 1);
    assert.equal(workerRuntime.sent[0]!.text, "检查构建并给结论");
    assert.deepEqual(workerRuntime.sent[0]!.source, {
      kind: "bot",
      role: "dispatch",
      fromBotId: primary.id,
      // 名字快照 —— 子 bot 侧 txt 原料靠它显示「谁派给我的」
      fromBotName: "Amy",
      dispatchId,
    });

    // ── ③ 子 bot 回合结束 → 收口 + 回投主 bot ─────────────────────
    const turnId = workerRuntime.lastIds!.turnId;
    const turn: Turn = {
      id: turnId,
      botId: worker.id,
      sessionId: "s1",
      inputMessageId: "m1",
      status: "completed",
      answer: "构建通过，产物 12MB",
      createdAt: Date.now(),
    };
    await channels.handleTurnFinished(turn);
    service.onTurnFinished(turn);
    // 回投是异步提交（submit → pool.get → runtime.send）—— 等一拍
    await new Promise((r) => setTimeout(r, 20));

    // 记录已收口
    const record = service.getDispatch(primary.id, dispatchId);
    assert.equal(record.status, "completed");
    assert.equal(record.answer, "构建通过，产物 12MB");

    // 结果作为留言贴回主 bot 主会话（以子 bot 名义、左侧结果消息）
    assert.equal(notes.length, 1);
    const back = notes[0]!;
    assert.equal(back.botId, primary.id);
    assert.equal(back.source.kind, "bot");
    assert.equal((back.source as { role?: string }).role, "result");
    assert.equal((back.source as { fromBotId?: string }).fromBotId, worker.id);
    assert.equal((back.source as { fromBotName?: string }).fromBotName, "小明");
    assert.equal((back.source as { dispatchId?: string }).dispatchId, dispatchId);
    assert.equal((back.source as { status?: string }).status, "completed");
    assert.match(back.text, /构建通过/);
    // 渠道那边直接发一份
    assert.equal(channelSent.length, 1);
    assert.match(channelSent[0]!, /构建通过/);
    // 主 bot 主会话里没有再多跑一轮（不再唤醒）
    assert.equal(runtimes.get(primary.id)?.sent.length ?? 0, 1);

    // 回投回合里再派发 → 被护栏挡住（深度 1）
    const guardedTool = createBotTool({
      botId: primary.id,
      service,
      getCurrentSource: () => ({
        kind: "bot",
        role: "result",
        fromBotId: worker.id,
        dispatchId,
      }),
    });
    const exec2 = guardedTool.execute as unknown as (
      id: string,
      p: unknown,
      s: undefined,
      u: undefined,
      c: unknown,
    ) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
    const blocked = await exec2(
      "call_3",
      { action: "prompt", botId: worker.id, prompt: "再来一次" },
      undefined,
      undefined,
      {},
    );
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0]!.text, /深度 1/);
  });
});

test("派发的输入带来源标注（子 bot 知道是谁派给它的）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const primary = bots.ensurePrimary(os.homedir());
    const worker = bots.create({ name: "小明", workspacePath: os.homedir() });

    // 与 index.ts 接线一致的标注逻辑
    const source: MessageSource = {
      kind: "bot",
      role: "dispatch",
      fromBotId: primary.id,
      dispatchId: "dsp_1",
    };
    const from = bots.tryGet(source.fromBotId);
    const name = from?.name ?? source.fromBotId;
    const label = source.role === "dispatch" ? `[派发 · Bot「${name}」]` : "";
    assert.equal(label, "[派发 · Bot「Amy」]");
  });
});
