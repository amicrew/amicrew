/**
 * `amicrew_message`（主动发消息）测试。
 *
 * 覆盖：
 *   - 未配置渠道 / 渠道停用 → 发送失败（如实报错，不静默吞掉）
 *   - 缺省目标 = 本 Bot 最近会话
 *   - 目标空间被钉死：白名单内 open_id 可发；白名单外 open_id、别人的 chat_id 一律拒绝
 *   - 通道没跑起来时就地拉起
 *   - 工具层：参数校验 + 错误走 isError
 *
 * 全部用假通道，不连真实飞书。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { ChannelManager } from "../server/channels/manager.ts";
import { writeFeishuConfig } from "../server/channels/config.ts";
import { createMessageTool, MAX_MESSAGE_TEXT_LENGTH } from "../server/channels/tool.ts";
import type { ChannelState } from "../server/protocol/types.ts";
import type { ChannelLike, InboundMessage } from "../server/channels/types.ts";

/** 假通道：记录出站调用。 */
class FakeChannel implements ChannelLike {
  state: ChannelState = "disconnected";
  detail: string | undefined;
  readonly sent: { chatId: string; text: string }[] = [];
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
  async send(chatId: string, text: string): Promise<void> {
    this.sent.push({ chatId, text });
  }
  async markProcessing(): Promise<void> {}
  async clearProcessing(): Promise<void> {}

  /** 模拟飞书推来一条消息（建立「最近会话」）。 */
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

class FakeScheduler {
  #n = 0;
  async submit(): Promise<{ messageId: string; turnId: string; queued: boolean }> {
    this.#n += 1;
    return { messageId: `msg_${this.#n}`, turnId: `turn_${this.#n}`, queued: false };
  }
}

function makeHarness() {
  const bots = new BotRegistry();
  const bus = new EventBus();
  const channels = new Map<string, FakeChannel>();
  const manager = new ChannelManager({
    bots,
    scheduler: new FakeScheduler(),
    index: new SessionIndex(),
    bus,
    createChannel: (botId, _config, handlers) => {
      const ch = new FakeChannel(handlers.onMessage);
      channels.set(botId, ch);
      return ch;
    },
  });
  return { bots, manager, channels };
}

/** 统一 execute 的调用形状（pi 的 ToolDefinition 签名带 ctx 参数）。 */
type ToolResult = { isError?: boolean; content: { text: string }[]; details?: unknown };
function callTool(
  tool: ReturnType<typeof createMessageTool>,
  params: Record<string, unknown>,
): Promise<ToolResult> {
  const exec = tool.execute as unknown as (
    id: string,
    p: unknown,
    signal: undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<ToolResult>;
  return exec("call_1", params, undefined, undefined, {});
}

function makeBot(bots: BotRegistry, name = "消息 Bot"): string {
  return bots.create({ name, workspacePath: process.cwd() }).id;
}

function configure(botId: string, patch: { enabled?: boolean; allowedUsers?: string[] } = {}) {
  writeFeishuConfig(botId, {
    appId: "cli_a",
    appSecret: "secret_a",
    allowedUsers: patch.allowedUsers ?? ["ou_1"],
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
  });
}

// ── 失败路径 ────────────────────────────────────────────────────────────

test("amicrew_message · 未配置渠道 → 发送失败", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    await assert.rejects(
      () => h.manager.sendMessage(botId, { text: "hello" }),
      /未配置消息渠道/,
    );
  });
});

test("amicrew_message · 渠道停用 → 发送失败", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    configure(botId, { enabled: false });
    await assert.rejects(() => h.manager.sendMessage(botId, { text: "hi" }), /已停用/);
  });
});

test("amicrew_message · 没有会话记录又不指定目标 → 发送失败", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    configure(botId);
    await assert.rejects(() => h.manager.sendMessage(botId, { text: "hi" }), /还没有可用的会话/);
  });
});

test("amicrew_message · 白名单外的 open_id → 拒绝", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    configure(botId, { allowedUsers: ["ou_1"] });
    await assert.rejects(
      () => h.manager.sendMessage(botId, { text: "hi", to: "ou_stranger" }),
      /不在本 Bot 的飞书白名单内/,
    );
  });
});

test("amicrew_message · 别人的 chat_id → 拒绝", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    configure(botId);
    await h.manager.start(botId);
    await h.channels.get(botId)!.deliver({ platformEventId: "evt_1" });

    await assert.rejects(
      () => h.manager.sendMessage(botId, { text: "hi", to: "oc_someone_else" }),
      /不是本 Bot 的会话/,
    );
  });
});

test("amicrew_message · 无法识别的目标 → 拒绝", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    configure(botId);
    await assert.rejects(
      () => h.manager.sendMessage(botId, { text: "hi", to: "张三" }),
      /无法识别的目标/,
    );
  });
});

test("amicrew_message · 空正文 → 拒绝", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    configure(botId);
    await assert.rejects(() => h.manager.sendMessage(botId, { text: "   " }), /不能为空/);
  });
});

// ── 成功路径 ────────────────────────────────────────────────────────────

test("amicrew_message · 缺省发到本 Bot 最近会话", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    configure(botId);
    await h.manager.start(botId);
    await h.channels.get(botId)!.deliver({ platformEventId: "evt_1", chatId: "oc_bot" });

    const res = await h.manager.sendMessage(botId, { text: "学习进度提醒" });
    assert.equal(res.channelId, "feishu");
    assert.equal(res.target, "oc_bot");
    assert.equal(res.targetKind, "chat");
    assert.equal(res.usedDefaultTarget, true);
    assert.equal(res.textLength, 6);

    assert.deepEqual(h.channels.get(botId)!.sent, [
      { chatId: "oc_bot", text: "学习进度提醒" },
    ]);
  });
});

test("amicrew_message · 白名单内 open_id 可直接发", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    configure(botId, { allowedUsers: ["ou_1", "ou_2"] });
    await h.manager.start(botId);

    const res = await h.manager.sendMessage(botId, { text: "给你", to: "ou_2" });
    assert.equal(res.target, "ou_2");
    assert.equal(res.targetKind, "open_id");
    assert.equal(res.usedDefaultTarget, false);
    assert.deepEqual(h.channels.get(botId)!.sent, [{ chatId: "ou_2", text: "给你" }]);
  });
});

test("amicrew_message · 通道没跑起来时就地拉起", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    configure(botId);
    // 故意不调 start —— 模拟「Bot 是服务启动后新建的、通道还没连」
    assert.equal(h.channels.has(botId), false);

    await h.manager.sendMessage(botId, { text: "hi", to: "ou_1" });
    assert.equal(h.channels.has(botId), true, "应已建立通道");
    assert.equal(h.channels.get(botId)!.sent.length, 1);
  });
});

// ── 工具层 ──────────────────────────────────────────────────────────────

test("amicrew_message 工具 · 参数校验与错误标记", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    const tool = createMessageTool({ botId, sender: h.manager });

    // 缺 text
    const noText = await callTool(tool, {});
    assert.equal(noText.isError, true);
    assert.match(noText.content[0]!.text, /缺少参数 text/);

    // 超长
    const tooLong = await callTool(tool, { text: "x".repeat(MAX_MESSAGE_TEXT_LENGTH + 1) });
    assert.equal(tooLong.isError, true);
    assert.match(tooLong.content[0]!.text, /消息太长/);

    // 未配置渠道 → 失败如实回报（不抛异常给宿主）
    const noChannel = await callTool(tool, { text: "hi" });
    assert.equal(noChannel.isError, true);
    assert.match(noChannel.content[0]!.text, /未配置消息渠道/);

    // 配好渠道 → 成功，返回投递事实
    configure(botId);
    await h.manager.start(botId);
    const ok = await callTool(tool, { text: "开工了", to: "ou_1" });
    const details = ok.details as Record<string, unknown>;
    assert.equal(details.ok, true);
    assert.equal(details.target, "ou_1");
    assert.equal(details.textLength, 3);
  });
});
