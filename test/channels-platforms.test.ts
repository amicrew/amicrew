/**
 * 多平台渠道 —— 配置、平台规格与各通道的协议归一化。
 *
 * 全部用假 fetch / 假 WebSocket 驱动，**不连任何真实平台**：
 *   - 配置：合并语义、密钥不回显、必填校验、旧扁平形状兼容；
 *   - 规格：视图里带表单结构，密钥只给「有没有配」；
 *   - 各平台：入站归一化（单聊 + 白名单 + 文本）、出站调用形状、凭证自检。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { ChannelManager } from "../server/channels/manager.ts";
import {
  readChannelConfig,
  writeChannelConfig,
  isConfigured,
} from "../server/channels/config.ts";
import { PLATFORM_IDS, PLATFORMS } from "../server/channels/platforms.ts";
import { TelegramChannel } from "../server/channels/telegramChannel.ts";
import { FeishuChannel } from "../server/channels/feishuChannel.ts";
import { DiscordChannel } from "../server/channels/discordChannel.ts";
import { SlackChannel } from "../server/channels/slackChannel.ts";
import { MattermostChannel } from "../server/channels/mattermostChannel.ts";
import { DingTalkChannel } from "../server/channels/dingtalkChannel.ts";
import { chunkText } from "../server/channels/net.ts";
import type { ChannelConfig } from "../server/channels/config.ts";
import type { FetchLike, WebSocketLike } from "../server/channels/net.ts";
import type { InboundMessage } from "../server/channels/types.ts";
import type { ChannelState, MessageSource } from "../server/protocol/types.ts";

// ── 测试替身 ────────────────────────────────────────────────────────────

/** 假 JSON 响应（httpJson 只用 ok / status / text）。 */
function jsonRes(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    text: async () => JSON.stringify(data),
  } as unknown as Response;
}

type Call = { url: string; method: string; body: unknown; headers: Record<string, string> };

/** 记录调用的假 fetch。 */
function makeFetch(
  handler: (call: Call, init?: RequestInit) => unknown | Promise<unknown>,
): FetchLike & { calls: Call[] } {
  const calls: Call[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    calls.push(call);
    const out = await handler(call, init);
    return out instanceof Response ? out : jsonRes(out);
  }) as FetchLike & { calls: Call[] };
  fn.calls = calls;
  return fn;
}

/** 假 WebSocket：测试手动 open / emit / close。 */
class FakeSocket implements WebSocketLike {
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  readonly sent: unknown[] = [];
  closed = false;

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.({ code: code ?? 1000, reason: reason ?? "" });
  }
  /** 模拟握手完成。 */
  open(): void {
    this.onopen?.({});
  }
  /** 模拟平台推来一帧。 */
  emit(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

type SocketRecord = { url: string; headers?: Record<string, string>; socket: FakeSocket };

function makeSockets(): { records: SocketRecord[]; create: (url: string, headers?: Record<string, string>) => WebSocketLike } {
  const records: SocketRecord[] = [];
  return {
    records,
    create: (url, headers) => {
      const socket = new FakeSocket();
      records.push({ url, ...(headers ? { headers } : {}), socket });
      return socket;
    },
  };
}

function config(platform: ChannelConfig["platform"], credentials: Record<string, string>, allowedUsers: string[]): ChannelConfig {
  return { platform, enabled: true, allowedUsers, credentials };
}

/** 轮询等待条件成立（通道的收包循环是异步的）。 */
async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("等待超时");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** 长轮询用的「挂到被 abort」响应。 */
function hangUntilAbort(init?: RequestInit): Promise<never> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
  });
}

// ── 配置层 ──────────────────────────────────────────────────────────────

test("渠道配置 · 合并语义：密钥留空保留、null 清除、必填缺失拒写", () => {
  withTempHome(() => {
    const bots = new BotRegistry();
    const botId = bots.create({ name: "B", workspacePath: process.cwd() }).id;

    // 必填缺失 → 拒写（不留半截配置）
    assert.throws(
      () => writeChannelConfig(botId, "telegram", { credentials: { botToken: "" } }),
      /凭证不完整/,
    );
    assert.equal(readChannelConfig(botId, "telegram"), undefined);

    writeChannelConfig(botId, "telegram", {
      credentials: { botToken: "  123:ABC  " },
      allowedUsers: ["1", "1", " 2 "],
    });
    const first = readChannelConfig(botId, "telegram")!;
    assert.equal(first.credentials.botToken, "123:ABC", "凭证应去掉首尾空白");
    assert.deepEqual(first.allowedUsers, ["1", "2"], "白名单应去重 + 去空白");

    // 只改白名单 → 密钥必须保留
    const second = writeChannelConfig(botId, "telegram", { allowedUsers: ["9"] });
    assert.equal(second.credentials.botToken, "123:ABC");
    assert.deepEqual(second.allowedUsers, ["9"]);

    // 显式 null → 清除（此时必填缺失，拒写）
    assert.throws(
      () => writeChannelConfig(botId, "telegram", { credentials: { botToken: null } }),
      /凭证不完整/,
    );

    // 文件权限 0600（POSIX）
    const file = path.join(process.env.AMICREW_HOME!, "bots", botId, "telegram.json");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
  });
});

test("渠道配置 · 旧的扁平飞书配置仍可读（不迁移也能用）", () => {
  withTempHome(() => {
    const bots = new BotRegistry();
    const botId = bots.create({ name: "B", workspacePath: process.cwd() }).id;
    const file = path.join(process.env.AMICREW_HOME!, "bots", botId, "feishu.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ appId: "cli_old", appSecret: "s_old", allowedUsers: ["ou_1"], enabled: false }),
    );

    const cfg = readChannelConfig(botId, "feishu")!;
    assert.equal(cfg.credentials.appId, "cli_old");
    assert.equal(cfg.credentials.appSecret, "s_old");
    assert.deepEqual(cfg.allowedUsers, ["ou_1"]);
    assert.equal(cfg.enabled, false);
    assert.equal(isConfigured(cfg), true);
  });
});

test("渠道规格 · 六个平台都在，视图带表单结构且不漏密钥", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const manager = new ChannelManager({
      bots,
      scheduler: { submit: async () => ({ messageId: "m", turnId: "t", queued: false }) },
      index: new SessionIndex(),
      bus,
      createChannel: () => {
        throw new Error("不该建通道");
      },
    });
    const botId = bots.create({ name: "B", workspacePath: process.cwd() }).id;

    const views = manager.views(botId);
    assert.deepEqual(
      views.map((v) => v.platform),
      PLATFORM_IDS,
      "视图应覆盖全部平台（含未配置的）",
    );
    for (const v of views) {
      assert.equal(v.configured, false);
      assert.ok(v.fields.length > 0, `${v.platform} 应有表单字段`);
      assert.ok(v.setup.length > 0, `${v.platform} 应有接入步骤`);
    }

    writeChannelConfig(botId, "slack", {
      credentials: { botToken: "xoxb-secret", appToken: "xapp-secret" },
      allowedUsers: ["U1"],
    });
    const slack = manager.view(botId, "slack");
    assert.equal(slack.configured, true);
    const secrets = slack.fields.filter((f) => f.secret);
    assert.equal(secrets.length, 2);
    for (const f of secrets) {
      assert.equal(f.set, true, "密钥字段只回「已配置」");
      assert.equal((f as { value?: string }).value, undefined, "密钥不得回显");
    }
    assert.equal(JSON.stringify(slack).includes("xoxb-secret"), false);
    assert.equal(JSON.stringify(slack).includes("xapp-secret"), false);
    assert.deepEqual(slack.allowedUsers, ["U1"]);
    assert.equal(PLATFORMS.slack.label, "Slack");
  });
});

// ── 分片 ────────────────────────────────────────────────────────────────

test("长文本按上限分片，优先在换行处切", () => {
  assert.deepEqual(chunkText("短", 10), ["短"]);
  const text = `${"a".repeat(8)}\n${"b".repeat(8)}`;
  const parts = chunkText(text, 10);
  assert.equal(parts.length, 2);
  assert.equal(parts[0], "a".repeat(8));
  assert.equal(parts.join(""), text.replace(/\n/g, ""), "分片拼回去不能丢字");
});

// ── Telegram ────────────────────────────────────────────────────────────

test("Telegram · 私聊白名单文本入站；群聊 / 非白名单 / 非文本按规则处理", async () => {
  const msgs: InboundMessage[] = [];
  let served = false;
  const fetchImpl = makeFetch((call, init) => {
    if (call.url.endsWith("/getMe")) return { ok: true, result: { id: 42, username: "amy_bot" } };
    if (call.url.endsWith("/getUpdates")) {
      if (served) return hangUntilAbort(init);
      served = true;
      return {
        ok: true,
        result: [
          // 白名单内私聊文本 → 应入站
          {
            update_id: 100,
            message: {
              message_id: 7,
              date: 1700000000,
              text: "你好",
              from: { id: 111, first_name: "张三" },
              chat: { id: 111, type: "private" },
            },
          },
          // 群聊 → 忽略
          {
            update_id: 101,
            message: {
              message_id: 8,
              text: "群里的话",
              from: { id: 111 },
              chat: { id: -500, type: "supergroup" },
            },
          },
          // 非白名单 → 忽略
          {
            update_id: 102,
            message: {
              message_id: 9,
              text: "陌生人",
              from: { id: 999 },
              chat: { id: 999, type: "private" },
            },
          },
          // 非文本 → 回一句说明，不入站
          {
            update_id: 103,
            message: {
              message_id: 10,
              from: { id: 111, first_name: "张三" },
              chat: { id: 111, type: "private" },
            },
          },
        ],
      };
    }
    if (call.url.endsWith("/sendMessage")) return { ok: true, result: { message_id: 1 } };
    return { ok: true, result: {} };
  });

  const ch = new TelegramChannel({
    config: config("telegram", { botToken: "123:ABC" }, ["111"]),
    onMessage: (m) => {
      msgs.push(m);
    },
    fetchImpl,
  });
  try {
    await ch.connect();
    await waitFor(() => msgs.length > 0);
  } finally {
    await ch.disconnect();
  }

  assert.equal(msgs.length, 1, "只有白名单私聊文本应入站");
  const m = msgs[0]!;
  assert.equal(m.platformEventId, "tg:100");
  assert.equal(m.chatId, "111");
  assert.equal(m.senderId, "111");
  assert.equal(m.senderName, "张三");
  assert.equal(m.text, "你好");
  assert.equal(m.messageId, "7");
  assert.equal(m.createdAt, 1700000000 * 1000);

  const sent = fetchImpl.calls.filter((c) => c.url.endsWith("/sendMessage"));
  assert.equal(sent.length, 1, "非文本消息应回一句说明");
  assert.match(String((sent[0]!.body as { text: string }).text), /暂不支持/);
});

test("Telegram · 出站分片 + 凭证自检", async () => {
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/getMe")) return { ok: true, result: { id: 42, username: "amy_bot" } };
    return { ok: true, result: { message_id: 1 } };
  });
  const ch = new TelegramChannel({
    config: config("telegram", { botToken: "123:ABC" }, ["111"]),
    onMessage: () => undefined,
    fetchImpl,
  });

  assert.match(String(await ch.verify()), /@amy_bot/);

  await ch.send("111", "x".repeat(5000), "7");
  const sends = fetchImpl.calls.filter((c) => c.url.endsWith("/sendMessage"));
  assert.equal(sends.length, 2, "5000 字应按 4096 分成两条");
  assert.equal((sends[0]!.body as { chat_id: string }).chat_id, "111");
  assert.equal((sends[0]!.body as { reply_to_message_id: number }).reply_to_message_id, 7);
  assert.equal((sends[0]!.body as { text: string }).text.length, 4096);
});

test("飞书 · 凭证自检：取 tenant_access_token", async () => {
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/auth/v3/tenant_access_token/internal")) {
      return { code: 0, msg: "ok", tenant_access_token: "t-abc" };
    }
    return {};
  });
  const ch = new FeishuChannel({
    config: config("feishu", { appId: "cli_1", appSecret: "s1" }, ["ou_1"]),
    onMessage: () => undefined,
    fetchImpl,
  });

  assert.match(String(await ch.verify()), /tenant_access_token/);
  assert.deepEqual(fetchImpl.calls[0]!.body, { app_id: "cli_1", app_secret: "s1" });

  // 凭证不对 → 飞书返回非 0 code，要抛错（上层据此报「凭证无效」）
  const bad = new FeishuChannel({
    config: config("feishu", { appId: "cli_1", appSecret: "bad" }, ["ou_1"]),
    onMessage: () => undefined,
    fetchImpl: makeFetch(() => ({ code: 10014, msg: "app secret invalid" })),
  });
  await assert.rejects(() => bad.verify(), /app secret invalid/);
});

test("Telegram · 白名单为空 → 拒绝所有人（不建连）", async () => {
  const fetchImpl = makeFetch(() => ({ ok: true, result: {} }));
  const ch = new TelegramChannel({
    config: config("telegram", { botToken: "123:ABC" }, []),
    onMessage: () => undefined,
    fetchImpl,
  });
  await assert.rejects(() => ch.connect(), /白名单为空/);
  assert.equal(fetchImpl.calls.length, 0, "不该发任何请求");
});

// ── Discord ─────────────────────────────────────────────────────────────

test("Discord · Gateway 握手（identify / 心跳）+ 私信白名单入站 + 出站", async () => {
  const msgs: InboundMessage[] = [];
  const { records, create } = makeSockets();
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/gateway")) return { url: "wss://gateway.discord.gg" };
    if (call.url.endsWith("/users/@me")) return { id: "bot1", username: "amy" };
    return {};
  });

  const ch = new DiscordChannel({
    config: config("discord", { botToken: "MT-token" }, ["u1"]),
    onMessage: (m) => {
      msgs.push(m);
    },
    fetchImpl,
    createWebSocket: create,
  });

  const connecting = ch.connect();
  await waitFor(() => records.length > 0);
  const { url, socket } = records[0]!;
  assert.match(url, /^wss:\/\/gateway\.discord\.gg\?v=10&encoding=json$/);
  socket.open();
  await connecting;

  // Hello → 应回 identify（带 DIRECT_MESSAGES | MESSAGE_CONTENT）
  socket.emit({ op: 10, d: { heartbeat_interval: 45000 } });
  const identify = socket.sent.find((m) => (m as { op: number }).op === 2) as {
    op: number;
    d: { token: string; intents: number };
  };
  assert.ok(identify, "收到 Hello 后应发 identify");
  assert.equal(identify.d.token, "MT-token");
  assert.equal(identify.d.intents, (1 << 12) | (1 << 15));

  // READY → 记下自己
  socket.emit({
    op: 0,
    t: "READY",
    s: 1,
    d: { user: { id: "bot1", username: "amy" }, session_id: "sess", resume_gateway_url: "wss://resume" },
  });

  // 白名单内私信 → 入站
  socket.emit({
    op: 0,
    t: "MESSAGE_CREATE",
    s: 2,
    d: {
      id: "m1",
      channel_id: "c1",
      content: "在吗",
      timestamp: "2026-12-17T02:00:00.000Z",
      author: { id: "u1", username: "zhangsan", global_name: "张三" },
    },
  });
  // 服务器消息 → 忽略
  socket.emit({
    op: 0,
    t: "MESSAGE_CREATE",
    s: 3,
    d: { id: "m2", channel_id: "c2", guild_id: "g1", content: "群里", author: { id: "u1" } },
  });
  // 非白名单 → 忽略
  socket.emit({
    op: 0,
    t: "MESSAGE_CREATE",
    s: 4,
    d: { id: "m3", channel_id: "c3", content: "陌生人", author: { id: "u9" } },
  });
  // 机器人自己 → 忽略
  socket.emit({
    op: 0,
    t: "MESSAGE_CREATE",
    s: 5,
    d: { id: "m4", channel_id: "c1", content: "我自己", author: { id: "bot1" } },
  });

  await waitFor(() => msgs.length > 0);
  assert.equal(msgs.length, 1);
  const m = msgs[0]!;
  assert.equal(m.platformEventId, "dc:m1");
  assert.equal(m.chatId, "c1");
  assert.equal(m.senderId, "u1");
  assert.equal(m.senderName, "张三");
  assert.equal(m.text, "在吗");
  assert.equal(m.createdAt, Date.parse("2026-12-17T02:00:00.000Z"));

  // 平台要心跳 → 立即回
  socket.emit({ op: 1 });
  assert.ok(socket.sent.some((s) => (s as { op: number }).op === 1 && (s as { d: number }).d === 5));

  // 出站：POST 到频道，带 message_reference
  await ch.send("c1", "答复", "m1");
  const post = fetchImpl.calls.find((c) => c.method === "POST" && c.url.includes("/channels/c1/messages"))!;
  assert.equal((post.body as { content: string }).content, "答复");
  assert.deepEqual((post.body as { message_reference: unknown }).message_reference, { message_id: "m1" });
  assert.equal(post.headers.authorization, "Bot MT-token");

  await ch.disconnect();
});

test("Discord · 鉴权失败（4004）不重连", async () => {
  const { records, create } = makeSockets();
  const fetchImpl = makeFetch(() => ({ url: "wss://gateway.discord.gg" }));
  const ch = new DiscordChannel({
    config: config("discord", { botToken: "bad" }, ["u1"]),
    onMessage: () => undefined,
    fetchImpl,
    createWebSocket: create,
  });
  const connecting = ch.connect();
  await waitFor(() => records.length > 0);
  records[0]!.socket.open();
  await connecting;
  records[0]!.socket.onclose?.({ code: 4004, reason: "Authentication failed" });
  assert.equal(ch.state, "disconnected");
  await ch.disconnect();
});

// ── Slack ───────────────────────────────────────────────────────────────

test("Slack · Socket Mode：ack 信封 + 私信白名单入站 + 出站", async () => {
  const msgs: InboundMessage[] = [];
  const { records, create } = makeSockets();
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/auth.test")) return { ok: true, user_id: "BOT", user: "amy", team: "acme" };
    if (call.url.endsWith("/apps.connections.open")) return { ok: true, url: "wss://slack-socket/xyz" };
    if (call.url.endsWith("/users.info")) return { ok: true, user: { profile: { display_name: "张三" } } };
    if (call.url.endsWith("/chat.postMessage")) return { ok: true, ts: "1.1" };
    return { ok: true };
  });

  const ch = new SlackChannel({
    config: config("slack", { botToken: "xoxb-1", appToken: "xapp-1" }, ["U1"]),
    onMessage: (m) => {
      msgs.push(m);
    },
    fetchImpl,
    createWebSocket: create,
  });

  const connecting = ch.connect();
  await waitFor(() => records.length > 0);
  assert.equal(records[0]!.url, "wss://slack-socket/xyz");
  records[0]!.socket.open();
  await connecting;

  const socket = records[0]!.socket;
  socket.emit({ type: "hello" });

  // 白名单内私信 → 入站 + ack
  socket.emit({
    envelope_id: "env-1",
    type: "events_api",
    payload: {
      event: { type: "message", channel_type: "im", user: "U1", text: "你好", channel: "D1", ts: "1700000000.000100" },
    },
  });
  // 频道消息 → 忽略（但仍要 ack）
  socket.emit({
    envelope_id: "env-2",
    type: "events_api",
    payload: { event: { type: "message", channel_type: "channel", user: "U1", text: "频道", channel: "C1", ts: "1.1" } },
  });
  // 机器人消息 → 忽略
  socket.emit({
    envelope_id: "env-3",
    type: "events_api",
    payload: { event: { type: "message", channel_type: "im", bot_id: "B1", text: "bot", channel: "D1", ts: "1.2" } },
  });
  // 非白名单 → 忽略
  socket.emit({
    envelope_id: "env-4",
    type: "events_api",
    payload: { event: { type: "message", channel_type: "im", user: "U9", text: "陌生人", channel: "D2", ts: "1.3" } },
  });

  await waitFor(() => msgs.length > 0);
  assert.equal(msgs.length, 1);
  const m = msgs[0]!;
  assert.equal(m.platformEventId, "slack:D1:1700000000.000100");
  assert.equal(m.chatId, "D1");
  assert.equal(m.senderId, "U1");
  assert.equal(m.senderName, "张三");
  assert.equal(m.text, "你好");

  const acks = socket.sent.filter((s) => (s as { envelope_id?: string }).envelope_id);
  assert.deepEqual(
    acks.map((a) => (a as { envelope_id: string }).envelope_id),
    ["env-1", "env-2", "env-3", "env-4"],
    "每个信封都要 ack",
  );

  await ch.send("D1", "答复", "1700000000.000100");
  const post = fetchImpl.calls.find((c) => c.url.endsWith("/chat.postMessage"))!;
  assert.equal((post.body as { channel: string }).channel, "D1");
  assert.equal((post.body as { thread_ts: string }).thread_ts, "1700000000.000100");
  assert.equal(post.headers.authorization, "Bearer xoxb-1");

  await ch.disconnect();
});

test("Slack · App Token 无效 → 连接失败如实报错", async () => {
  const { create } = makeSockets();
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/auth.test")) return { ok: true, user_id: "BOT" };
    if (call.url.endsWith("/apps.connections.open")) return { ok: false, error: "invalid_auth" };
    return { ok: true };
  });
  const ch = new SlackChannel({
    config: config("slack", { botToken: "xoxb-1", appToken: "xapp-bad" }, ["U1"]),
    onMessage: () => undefined,
    fetchImpl,
    createWebSocket: create,
  });
  await assert.rejects(() => ch.connect(), /invalid_auth/);
});

// ── Mattermost ──────────────────────────────────────────────────────────

test("Mattermost · 握手带鉴权头 + 私信白名单入站 + 出站", async () => {
  const msgs: InboundMessage[] = [];
  const { records, create } = makeSockets();
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/api/v4/users/me")) return { id: "me", username: "amy" };
    if (call.url.endsWith("/api/v4/posts")) return { id: "p1" };
    return {};
  });

  const ch = new MattermostChannel({
    config: config("mattermost", { serverUrl: "https://mm.example.com/", token: "tok" }, ["u1"]),
    onMessage: (m) => {
      msgs.push(m);
    },
    fetchImpl,
    createWebSocket: create,
  });

  const connecting = ch.connect();
  await waitFor(() => records.length > 0);
  assert.equal(records[0]!.url, "wss://mm.example.com/api/v4/websocket");
  assert.equal(records[0]!.headers?.authorization, "Bearer tok", "握手必须带鉴权头");
  records[0]!.socket.open();
  await connecting;

  const socket = records[0]!.socket;
  socket.emit({ event: "hello" });

  const post = (over: Record<string, unknown> = {}) => ({
    id: "p1",
    channel_id: "c1",
    user_id: "u1",
    message: "你好",
    create_at: 1700000000000,
    ...over,
  });

  socket.emit({
    event: "posted",
    data: { channel_type: "D", sender_name: "@zhangsan", post: JSON.stringify(post()) },
    broadcast: { channel_id: "c1" },
  });
  // 频道消息 → 忽略
  socket.emit({
    event: "posted",
    data: { channel_type: "O", sender_name: "@zhangsan", post: JSON.stringify(post({ id: "p2" })) },
  });
  // 自己发的 → 忽略
  socket.emit({
    event: "posted",
    data: { channel_type: "D", sender_name: "@amy", post: JSON.stringify(post({ id: "p3", user_id: "me" })) },
  });
  // 非白名单 → 忽略
  socket.emit({
    event: "posted",
    data: { channel_type: "D", sender_name: "@x", post: JSON.stringify(post({ id: "p4", user_id: "u9" })) },
  });

  await waitFor(() => msgs.length > 0);
  assert.equal(msgs.length, 1);
  const m = msgs[0]!;
  assert.equal(m.platformEventId, "mm:p1");
  assert.equal(m.chatId, "c1");
  assert.equal(m.senderName, "zhangsan", "显示名去掉 @ 前缀");
  assert.equal(m.text, "你好");
  assert.equal(m.createdAt, 1700000000000);

  await ch.send("c1", "答复", "p1");
  const sent = fetchImpl.calls.find((c) => c.url.endsWith("/api/v4/posts"))!;
  assert.equal((sent.body as { channel_id: string }).channel_id, "c1");
  assert.equal((sent.body as { root_id: string }).root_id, "p1");
  assert.equal(sent.headers.authorization, "Bearer tok");

  await ch.disconnect();
});

// ── 钉钉 ────────────────────────────────────────────────────────────────

test("钉钉 · Stream 模式：取票据 + ack + 单聊白名单入站 + 走 sessionWebhook 出站", async () => {
  const msgs: InboundMessage[] = [];
  const { records, create } = makeSockets();
  const fetchImpl = makeFetch((call) => {
    if (call.url.endsWith("/oauth2/accessToken")) return { accessToken: "AT", expireIn: 7200 };
    if (call.url.endsWith("/gateway/connections/open")) {
      return { endpoint: "wss://ding-stream/abc", ticket: "T1" };
    }
    if (call.url.includes("oapi.dingtalk.com/robot/sendBySession")) return { errcode: 0 };
    return {};
  });

  const ch = new DingTalkChannel({
    config: config("dingtalk", { clientId: "ding1", clientSecret: "sec" }, ["staff1"]),
    onMessage: (m) => {
      msgs.push(m);
    },
    fetchImpl,
    createWebSocket: create,
  });

  const connecting = ch.connect();
  await waitFor(() => records.length > 0);
  assert.equal(records[0]!.url, "wss://ding-stream/abc?ticket=T1");
  records[0]!.socket.open();
  await connecting;

  const open = fetchImpl.calls.find((c) => c.url.endsWith("/gateway/connections/open"))!;
  assert.equal(open.headers["x-acs-dingtalk-access-token"], "AT");
  const subs = (open.body as { subscriptions: { type: string; topic: string }[] }).subscriptions;
  assert.ok(subs.some((x) => x.topic === "/v1.0/im/bot/messages/get"), "必须订阅机器人消息回调");

  const socket = records[0]!.socket;
  const botMsg = (over: Record<string, unknown> = {}) => ({
    conversationId: "conv1",
    conversationType: "1",
    senderStaffId: "staff1",
    senderNick: "张三",
    msgtype: "text",
    text: { content: "你好" },
    msgId: "msg1",
    createAt: "1700000000000",
    sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=abc",
    ...over,
  });

  socket.emit({
    type: "CALLBACK",
    headers: { messageId: "mid-1", topic: "/v1.0/im/bot/messages/get" },
    data: JSON.stringify(botMsg()),
  });
  // 群聊 → 忽略
  socket.emit({
    type: "CALLBACK",
    headers: { messageId: "mid-2", topic: "/v1.0/im/bot/messages/get" },
    data: JSON.stringify(botMsg({ conversationType: "2", msgId: "msg2" })),
  });
  // 非白名单 → 忽略
  socket.emit({
    type: "CALLBACK",
    headers: { messageId: "mid-3", topic: "/v1.0/im/bot/messages/get" },
    data: JSON.stringify(botMsg({ senderStaffId: "staff9", msgId: "msg3" })),
  });

  await waitFor(() => msgs.length > 0);
  assert.equal(msgs.length, 1);
  const m = msgs[0]!;
  assert.equal(m.platformEventId, "dt:msg1");
  assert.equal(m.chatId, "conv1");
  assert.equal(m.senderId, "staff1");
  assert.equal(m.senderName, "张三");
  assert.equal(m.text, "你好");

  const acks = socket.sent.filter((s) => (s as { code?: number }).code === 200);
  assert.deepEqual(
    acks.map((a) => (a as { headers: { messageId: string } }).headers.messageId),
    ["mid-1", "mid-2", "mid-3"],
    "每个帧都要 ack",
  );

  // 出站走 sessionWebhook
  await ch.send("conv1", "答复");
  const hook = fetchImpl.calls.find((c) => c.url.includes("sendBySession"))!;
  assert.equal((hook.body as { msgtype: string }).msgtype, "text");
  assert.equal((hook.body as { text: { content: string } }).text.content, "答复");

  await ch.disconnect();
});

test("钉钉 · 没有 sessionWebhook（会话过期）→ 主动发消息如实报错", async () => {
  const fetchImpl = makeFetch(() => ({ accessToken: "AT", expireIn: 7200 }));
  const ch = new DingTalkChannel({
    config: config("dingtalk", { clientId: "ding1", clientSecret: "sec" }, ["staff1"]),
    onMessage: () => undefined,
    fetchImpl,
  });
  await assert.rejects(() => ch.send("conv-unknown", "hi"), /sessionWebhook/);
});

// ── 管理器：多平台 ──────────────────────────────────────────────────────

test("ChannelManager · 一个 Bot 可配多条渠道，入站来源带平台，出站目标被钉死", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bus = new EventBus();
    const submits: { source: MessageSource; text: string }[] = [];
    const sent: { platform: string; chatId: string; text: string }[] = [];
    const manager = new ChannelManager({
      bots,
      scheduler: {
        submit: async (_origin, input) => {
          submits.push({ source: input.source, text: input.text });
          return { messageId: "m1", turnId: "t1", queued: false };
        },
      },
      index: new SessionIndex(),
      bus,
      createChannel: (botId, cfg) => ({
        state: "connected" as ChannelState,
        detail: undefined,
        connect: async () => undefined,
        disconnect: async () => undefined,
        send: async (chatId: string, text: string) => {
          sent.push({ platform: `${botId}:${cfg.platform}`, chatId, text });
        },
        verify: async () => `${cfg.platform} ok`,
      }),
    });

    const botId = bots.create({ name: "B", workspacePath: process.cwd() }).id;
    await manager.configure(botId, "telegram", {
      credentials: { botToken: "123:ABC" },
      allowedUsers: ["111"],
    });
    await manager.configure(botId, "slack", {
      credentials: { botToken: "xoxb-1", appToken: "xapp-1" },
      allowedUsers: ["U1"],
    });

    // 两条渠道都在跑，bot.json 里也记了两条
    const bot = bots.get(botId);
    assert.deepEqual(
      (bot.channels ?? []).map((c) => c.platform).sort(),
      ["slack", "telegram"],
    );
    assert.equal(manager.view(botId, "telegram").state, "connected");

    // 两个平台各来一条消息
    await manager.handleInbound(
      botId,
      { platformEventId: "tg:1", chatId: "111", senderId: "111", text: "电报", messageId: "1", createdAt: 1 },
      "telegram",
    );
    await manager.handleInbound(
      botId,
      { platformEventId: "slack:1", chatId: "D1", senderId: "U1", text: "slack", messageId: "1", createdAt: 1 },
      "slack",
    );
    assert.deepEqual(
      submits.map((s) => (s.source as { channelId: string }).channelId),
      ["telegram", "slack"],
    );
    assert.equal((submits[0]!.source as { channelName: string }).channelName, "Telegram");

    // 缺省目标 = 最近会话（slack）
    const res = await manager.sendMessage(botId, { text: "提醒" });
    assert.equal(res.channelId, "slack");
    assert.equal(res.target, "D1");
    assert.equal(res.usedDefaultTarget, true);

    // 显式指定平台 + 见过的会话 → 可以
    const tg = await manager.sendMessage(botId, { text: "给电报", to: "telegram:111" });
    assert.equal(tg.channelId, "telegram");
    assert.equal(tg.target, "111");

    // 没见过的会话 → 拒绝（防止提示词注入把内容甩进陌生会话）
    await assert.rejects(
      () => manager.sendMessage(botId, { text: "hi", to: "telegram:999" }),
      /不是本 Bot 在Telegram上见过的会话/,
    );
    await assert.rejects(
      () => manager.sendMessage(botId, { text: "hi", to: "wechat:1" }),
      /无法识别的目标/,
    );

    // 通道在跑 → 直接报状态
    const running = await manager.test(botId, "telegram");
    assert.equal(running.state, "connected");

    // 通道停了 → 用临时通道做凭证自检（不建长连接）
    await manager.stop(botId, "telegram");
    const verify = await manager.test(botId, "telegram");
    assert.equal(verify.verified, true);
    assert.match(String(verify.detail), /telegram ok/);
  });
});
