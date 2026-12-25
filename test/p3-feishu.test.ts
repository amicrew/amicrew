/**
 * P3 飞书单聊测试。
 *
 * 覆盖：
 *   - 凭证配置读写（合并语义、0600、不回显 secret）
 *   - 来源标注（默认 / 自定义 / 关闭）
 *   - 白名单为空 → 拒绝所有人（不建连接）
 *   - 入站去重（同 platformEventId 只跑一次）
 *   - 跨重启去重（从 session 文件重建）
 *   - 出站投递（回合完成 → 发回飞书）
 *
 * 全部用假通道 + 假调度器，不连真实飞书、不调真实模型。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex, toMessage } from "../server/storage/index.ts";
import { ChannelManager } from "../server/channels/manager.ts";
import { readFeishuConfig, writeFeishuConfig } from "../server/channels/config.ts";
import type { ChannelState, MessageSource, Turn } from "../server/protocol/types.ts";
import type { ChannelLike, InboundMessage } from "../server/channels/types.ts";

/** 假通道：记录所有出站调用。 */
class FakeChannel implements ChannelLike {
  state: ChannelState = "disconnected";
  detail: string | undefined;
  connected = false;
  readonly sent: { chatId: string; text: string; replyTo?: string }[] = [];
  readonly processing: string[] = [];
  readonly botId: string;
  #onMessage: (msg: InboundMessage) => void | Promise<void>;

  constructor(botId: string, onMessage: (msg: InboundMessage) => void | Promise<void>) {
    this.botId = botId;
    this.#onMessage = onMessage;
  }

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

  async markProcessing(messageId: string): Promise<void> {
    this.processing.push(messageId);
  }

  async clearProcessing(): Promise<void> {}

  /** 模拟飞书推来一条消息。 */
  async deliver(msg: Partial<InboundMessage> & { platformEventId: string }): Promise<void> {
    await this.#onMessage({
      chatId: "oc_xxx",
      senderId: "ou_xxx",
      senderName: "张三",
      text: "你好",
      messageId: msg.platformEventId,
      createdAt: Date.now(),
      ...msg,
    });
  }
}

/** 假调度器：记录提交，不跑模型。 */
class FakeScheduler {
  readonly submits: {
    origin: string;
    botId: string;
    text: string;
    source: MessageSource;
    platformEventId?: string;
  }[] = [];
  #n = 0;

  async submit(
    origin: "ui" | "channel",
    input: {
      botId: string;
      text: string;
      source: MessageSource;
      platformEventId?: string;
    },
  ): Promise<{ messageId: string; turnId: string; queued: boolean }> {
    this.submits.push({ origin, ...input });
    this.#n += 1;
    return { messageId: `msg_${this.#n}`, turnId: `turn_${this.#n}`, queued: false };
  }
}

type Harness = {
  bots: BotRegistry;
  manager: ChannelManager;
  scheduler: FakeScheduler;
  channels: Map<string, FakeChannel>;
};

function makeHarness(): Harness {
  const bots = new BotRegistry();
  const bus = new EventBus();
  const index = new SessionIndex();
  const scheduler = new FakeScheduler();
  const channels = new Map<string, FakeChannel>();

  const manager = new ChannelManager({
    bots,
    scheduler,
    index,
    bus,
    createChannel: (botId, _config, handlers) => {
      const ch = new FakeChannel(botId, handlers.onMessage);
      channels.set(botId, ch);
      return ch;
    },
  });

  return { bots, manager, scheduler, channels };
}

function makeBot(bots: BotRegistry, name = "飞书 Bot"): string {
  return bots.create({ name, workspacePath: process.cwd() }).id;
}

// ── 配置 ────────────────────────────────────────────────────────────────

test("P3 · 凭证配置：合并语义 + 不回显 secret + 0600", () => {
  withTempHome(() => {
    const bots = new BotRegistry();
    const botId = bots.create({ name: "B", workspacePath: process.cwd() }).id;

    assert.equal(readFeishuConfig(botId), undefined);

    const first = writeFeishuConfig(botId, {
      appId: "cli_a",
      appSecret: "secret_a",
      allowedUsers: ["ou_1", "ou_2", "ou_1"],
    });
    assert.equal(first.appId, "cli_a");
    assert.equal(first.allowedUsers.length, 2, "白名单应去重");

    // 只改白名单 → secret 必须保留
    const second = writeFeishuConfig(botId, { allowedUsers: ["ou_3"] });
    assert.equal(second.appSecret, "secret_a", "未传 appSecret 时必须保留原值");
    assert.equal(second.appId, "cli_a");
    assert.deepEqual(second.allowedUsers, ["ou_3"]);

    // 文件权限 0600（POSIX）
    const file = path.join(process.env.AMICREW_HOME!, "bots", botId, "feishu.json");
    assert.ok(fs.existsSync(file));
    if (process.platform !== "win32") {
      const mode = fs.statSync(file).mode & 0o777;
      assert.equal(mode, 0o600, `权限应为 0600，实际 ${mode.toString(8)}`);
    }
    // 文件里明文存 secret（服务端需要用它建连），但 RPC 视图不暴露
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(raw.credentials.appSecret, "secret_a");
  });
});

test("P3 · 渠道视图不含 appSecret", () => {
  withTempHome(() => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    writeFeishuConfig(botId, {
      appId: "cli_a",
      appSecret: "secret_a",
      allowedUsers: ["ou_1"],
    });
    const view = h.manager.view(botId);
    assert.equal(view.configured, true);
    assert.equal(view.enabled, true);
    assert.deepEqual(view.allowedUsers, ["ou_1"]);
    assert.equal(JSON.stringify(view).includes("secret_a"), false, "视图不得包含 secret");
  });
});

// ── 来源标注 ────────────────────────────────────────────────────────────

test("P3 · 来源标注：默认「飞书」/ 自定义 / 关闭", () => {
  withTempHome(() => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    const src: MessageSource = {
      kind: "channel",
      channelId: "feishu",
      channelName: "飞书",
      senderName: "张三",
    };

    assert.equal(h.manager.formatSourceLabel(botId, src), "[飞书 · 张三]");

    h.bots.update(botId, {}, { channelSourceLabel: "IM" });
    assert.equal(h.manager.formatSourceLabel(botId, src), "[IM · 张三]");

    h.bots.update(botId, {}, { channelSourceLabel: "" });
    assert.equal(
      h.manager.formatSourceLabel(botId, src),
      undefined,
      "空前缀应关闭来源标注",
    );

    // UI 输入不产生标注
    assert.equal(h.manager.formatSourceLabel(botId, { kind: "user" }), undefined);
  });
});

// ── 准入 ────────────────────────────────────────────────────────────────

test("P3 · 白名单为空 → 拒绝所有人（不建立连接）", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    writeFeishuConfig(botId, { appId: "cli_a", appSecret: "s", allowedUsers: [] });

    await assert.rejects(() => h.manager.start(botId), /白名单为空/);
    assert.equal(h.channels.get(botId), undefined, "白名单为空时不应创建通道");
    assert.equal(h.manager.view(botId).state, "disconnected");
  });
});

test("P3 · 白名单非空 → 建立连接并置为 connected", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    writeFeishuConfig(botId, { appId: "cli_a", appSecret: "s", allowedUsers: ["ou_1"] });

    await h.manager.start(botId);
    assert.equal(h.channels.get(botId)?.connected, true);
    assert.equal(h.manager.view(botId).state, "connected");

    await h.manager.stop(botId);
    assert.equal(h.channels.get(botId)?.connected, false);
    assert.equal(h.manager.view(botId).state, "disconnected");
  });
});

// ── 入站 ────────────────────────────────────────────────────────────────

test("P3 · 入站消息带来源与幂等键提交回合", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    writeFeishuConfig(botId, { appId: "cli_a", appSecret: "s", allowedUsers: ["ou_1"] });
    await h.manager.start(botId);

    const ch = h.channels.get(botId)!;
    await ch.deliver({ platformEventId: "om_1", text: "在吗" });

    assert.equal(h.scheduler.submits.length, 1);
    const sub = h.scheduler.submits[0]!;
    assert.equal(sub.origin, "channel");
    assert.equal(sub.botId, botId);
    assert.equal(sub.text, "在吗", "提交的是原始文本，标注由运行时加");
    assert.equal(sub.platformEventId, "om_1", "必须带平台事件 id 作为幂等键");
    assert.deepEqual(sub.source, {
      kind: "channel",
      channelId: "feishu",
      channelName: "飞书",
      senderName: "张三",
    });
    assert.deepEqual(ch.processing, ["om_1"], "应加「处理中」表情");
  });
});

test("P3 · 重复事件只处理一次", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    writeFeishuConfig(botId, { appId: "cli_a", appSecret: "s", allowedUsers: ["ou_1"] });
    await h.manager.start(botId);

    const ch = h.channels.get(botId)!;
    await ch.deliver({ platformEventId: "om_dup" });
    await ch.deliver({ platformEventId: "om_dup" });
    await ch.deliver({ platformEventId: "om_dup" });

    assert.equal(h.scheduler.submits.length, 1, "同一事件不应触发多次回合");
  });
});

test("P3 · 跨重启去重：从 session 文件重建已处理事件", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    writeFeishuConfig(botId, { appId: "cli_a", appSecret: "s", allowedUsers: ["ou_1"] });

    // 模拟一次已落盘的历史消息（details.platformEventId 是唯一真相）
    const dir = path.join(process.env.AMICREW_HOME!, "bots", botId, "sessions");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "20260101_120000_sess_old.jsonl");
    fs.writeFileSync(
      file,
      [
        JSON.stringify({
          id: "e1",
          type: "custom_message",
          customType: "amicrew.message",
          timestamp: new Date().toISOString(),
          content: "[飞书 · 张三] 你好",
          details: {
            botId,
            sessionId: "sess_old",
            messageId: "msg_old",
            turnId: "turn_old",
            platformEventId: "om_old",
            source: { kind: "channel", channelId: "feishu", channelName: "飞书" },
          },
        }),
        "",
      ].join("\n"),
      "utf8",
    );

    // 新建索引（模拟服务重启后 rebuild）
    const index2 = new SessionIndex();
    index2.rebuild();
    const scheduler2 = new FakeScheduler();
    const channels2 = new Map<string, FakeChannel>();
    const manager2 = new ChannelManager({
      bots: h.bots,
      scheduler: scheduler2,
      index: index2,
      bus: new EventBus(),
      createChannel: (botId2, _c, handlers) => {
        const ch = new FakeChannel(botId2, handlers.onMessage);
        channels2.set(botId2, ch);
        return ch;
      },
    });

    await manager2.start(botId);
    const ch2 = channels2.get(botId)!;
    // 重启前处理过的事件 → 应被忽略
    await ch2.deliver({ platformEventId: "om_old" });
    assert.equal(scheduler2.submits.length, 0, "重启前的事件不应再次触发");
    // 新事件 → 正常处理
    await ch2.deliver({ platformEventId: "om_new" });
    assert.equal(scheduler2.submits.length, 1);
  });
});

// ── 出站 ────────────────────────────────────────────────────────────────

test("P3 · 回合完成后投递回飞书（带 replyTo）", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    writeFeishuConfig(botId, { appId: "cli_a", appSecret: "s", allowedUsers: ["ou_1"] });
    await h.manager.start(botId);

    const ch = h.channels.get(botId)!;
    await ch.deliver({ platformEventId: "om_1" });
    const turnId = h.scheduler.submits[0] ? "turn_1" : "";

    const turn: Turn = {
      id: turnId,
      botId,
      sessionId: "sess",
      inputMessageId: "msg_1",
      status: "completed",
      answer: "在的，有什么可以帮你？",
      createdAt: Date.now(),
    };
    await h.manager.handleTurnFinished(turn);

    assert.equal(ch.sent.length, 1);
    assert.equal(ch.sent[0]!.chatId, "oc_xxx");
    assert.equal(ch.sent[0]!.text, "在的，有什么可以帮你？");
    assert.equal(ch.sent[0]!.replyTo, "om_1", "应回复到原消息");
  });
});

test("P3 · 回合失败时投递失败提示", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    writeFeishuConfig(botId, { appId: "cli_a", appSecret: "s", allowedUsers: ["ou_1"] });
    await h.manager.start(botId);

    const ch = h.channels.get(botId)!;
    await ch.deliver({ platformEventId: "om_1" });

    const turn: Turn = {
      id: "turn_1",
      botId,
      sessionId: "sess",
      inputMessageId: "msg_1",
      status: "failed",
      error: { code: "INTERNAL", message: "模型不可用" },
      createdAt: Date.now(),
    };
    await h.manager.handleTurnFinished(turn);

    assert.equal(ch.sent.length, 1);
    assert.match(ch.sent[0]!.text, /模型不可用/);
  });
});

test("P3 · 非渠道回合不投递", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    writeFeishuConfig(botId, { appId: "cli_a", appSecret: "s", allowedUsers: ["ou_1"] });
    await h.manager.start(botId);

    const ch = h.channels.get(botId)!;
    const turn: Turn = {
      id: "turn_ui",
      botId,
      sessionId: "sess",
      inputMessageId: "msg_ui",
      status: "completed",
      answer: "UI 的回复",
      createdAt: Date.now(),
    };
    await h.manager.handleTurnFinished(turn);
    assert.equal(ch.sent.length, 0, "UI 回合不应投递到飞书");
  });
});

// ── web 回合同步到渠道 ─────────────────────────────────────────────────

test("web 回合（user）完成 → 同时发到已接入渠道的最近会话", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    writeFeishuConfig(botId, { appId: "cli_a", appSecret: "s", allowedUsers: ["ou_1"] });
    await h.manager.start(botId);
    const ch = h.channels.get(botId)!;
    // 先在飞书聊一句 → 记下最近会话
    await ch.deliver({ platformEventId: "om_1", text: "在吗", messageId: "om_1" });
    ch.sent.length = 0;

    const turn: Turn = {
      id: "turn_web",
      botId,
      sessionId: "sess",
      inputMessageId: "msg_web",
      status: "completed",
      answer: "我在 web 里回的",
      createdAt: Date.now(),
    };
    await h.manager.handleTurnFinished(turn, { kind: "user" });
    assert.equal(ch.sent.length, 1, "应该同步一份到渠道");
    assert.equal(ch.sent[0]!.text, "我在 web 里回的");
    assert.equal(ch.sent[0]!.replyTo, undefined, "不是回复某条消息 → 作为新消息发");
  });
});

test("web 回合：失败 / 中止不往渠道发；非 user 来源（定时）不同步", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    writeFeishuConfig(botId, { appId: "cli_a", appSecret: "s", allowedUsers: ["ou_1"] });
    await h.manager.start(botId);
    const ch = h.channels.get(botId)!;
    await ch.deliver({ platformEventId: "om_1", text: "在吗", messageId: "om_1" });
    ch.sent.length = 0;

    const base: Turn = {
      id: "turn_x",
      botId,
      sessionId: "sess",
      inputMessageId: "msg_x",
      status: "failed",
      answer: "不该发",
      createdAt: Date.now(),
    };
    await h.manager.handleTurnFinished(base, { kind: "user" });
    await h.manager.handleTurnFinished(
      { ...base, id: "turn_cron", status: "completed", answer: "定时任务的结论" },
      { kind: "cron", taskId: "t1", taskName: "每日巡检" },
    );
    assert.equal(ch.sent.length, 0, "失败回合 / 定时任务都不应同步到渠道");
  });
});

test("web 回合：没接过渠道（无最近会话）时安静跳过", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    const turn: Turn = {
      id: "turn_web",
      botId,
      sessionId: "sess",
      inputMessageId: "msg_web",
      status: "completed",
      answer: "没人看的回复",
      createdAt: Date.now(),
    };
    await h.manager.handleTurnFinished(turn, { kind: "user" });
    assert.equal(h.channels.size, 0, "没有渠道时不该建通道");
  });
});

// ── 杂项 ────────────────────────────────────────────────────────────────

test("P3 · 展示用原话：来源标注只留给 LLM", () => {
  const base = {
    type: "custom_message",
    customType: "amicrew.message",
    botId: "amy",
    sessionId: "sess",
  };

  // 新条目：details.text 是用户原话 → 展示用它（content 里的标注留给 LLM）
  const fresh = toMessage({
    ...base,
    content: "[飞书] 你好",
    details: {
      messageId: "msg_1",
      botId: "amy",
      sessionId: "sess",
      text: "你好",
      source: { kind: "channel", channelId: "feishu", channelName: "飞书" },
    },
  }) as { text: string };
  assert.equal(fresh.text, "你好", "有 details.text 时展示原话");

  // 老条目（没有 details.text）→ 渠道来源剥掉前缀
  const legacyCh = toMessage({
    ...base,
    content: "[飞书 · 张三] 你好",
    details: {
      messageId: "msg_2",
      botId: "amy",
      sessionId: "sess",
      source: { kind: "channel", channelId: "feishu", channelName: "飞书" },
    },
  }) as { text: string };
  assert.equal(legacyCh.text, "你好", "老渠道条目应剥掉来源标注前缀");

  // 老条目里的 open_id 短码不算名字 → 徽标只显示渠道
  const legacyShort = toMessage({
    ...base,
    content: "[飞书 · ou_b120d40b] 你好",
    details: {
      messageId: "msg_4",
      botId: "amy",
      sessionId: "sess",
      source: {
        kind: "channel",
        channelId: "feishu",
        channelName: "飞书",
        senderName: "ou_b120d40b",
      },
    },
  }) as { text: string; source: { senderName?: string } };
  assert.equal(legacyShort.text, "你好");
  assert.equal(legacyShort.source.senderName, undefined, "open_id 短码不应当显示名");

  // 老条目但来源是 UI → 原样（不能误伤用户自己写的方括号）
  const legacyUi = toMessage({
    ...base,
    content: "[TODO] 修一下",
    details: {
      messageId: "msg_3",
      botId: "amy",
      sessionId: "sess",
      source: { kind: "user" },
    },
  }) as { text: string };
  assert.equal(legacyUi.text, "[TODO] 修一下", "UI 来源的老条目不应被剥");
});

test("P3 · 拿不到真名时只展示渠道（不显示 open_id 短码）", () => {
  withTempHome(() => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    // 没拿到真名 → senderName 缺省 → 标注退化成 [飞书]
    const src: MessageSource = {
      kind: "channel",
      channelId: "feishu",
      channelName: "飞书",
    };
    assert.equal(h.manager.formatSourceLabel(botId, src), "[飞书]");
    // 有真名 → 仍然带发送者
    assert.equal(
      h.manager.formatSourceLabel(botId, { ...src, senderName: "张三" }),
      "[飞书 · 张三]",
    );
  });
});

test("P3 · 移除 Bot 时停通道并删凭证", async () => {
  await withTempHome(async () => {
    const h = makeHarness();
    const botId = makeBot(h.bots);
    writeFeishuConfig(botId, { appId: "cli_a", appSecret: "s", allowedUsers: ["ou_1"] });
    await h.manager.start(botId);

    await h.manager.remove(botId);
    assert.equal(h.channels.get(botId)?.connected, false);
    assert.equal(readFeishuConfig(botId), undefined, "凭证应被删除");
  });
});
