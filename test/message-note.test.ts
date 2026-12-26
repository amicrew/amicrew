/**
 * `amicrew_message` 的**留言**通道（P4）。
 *
 * 与渠道出站是两条路：
 *   - 出站（`ou_*` / `oc_*` / 缺省）→ 飞书，受白名单约束；
 *   - 留言（`to:"main"` / `to:"bot_xxx"`）→ 某个 Bot 的**主会话**，不进飞书、不触发回合。
 *
 * 覆盖：
 *   1. 工具层：`main` / `bot_xxx` 走留言通道，来源带定时任务身份；其余目标仍走出站；
 *   2. 运行时层：留言真的落进主会话 JSONL（`details.note = true`）、推 `message.created`、
 *      **不建回合**（没有 `turn.*`）、不改 `bot.status`；
 *   3. 跨线：定时任务的独立会话留言 → 落到主会话文件，独立会话文件里没有它。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { RuntimePool } from "../server/runtime/runtimePool.ts";
import { toMessage } from "../server/storage/index.ts";
import { paths } from "../server/paths.ts";
import {
  createMessageTool,
  type MessageSender,
  type NoteNotifier,
  type SendMessageInput,
  type SendMessageResult,
} from "../server/channels/tool.ts";
import type { EventEnvelope, MessageSource } from "../server/protocol/types.ts";

// ── 工具层 ──────────────────────────────────────────────────────────────

type ToolResult = {
  content: { type: string; text: string }[];
  isError?: boolean;
  details?: unknown;
};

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

function fakeSender() {
  const sent: { botId: string; input: SendMessageInput }[] = [];
  const sender: MessageSender = {
    async sendMessage(botId, input): Promise<SendMessageResult> {
      sent.push({ botId, input });
      return {
        channelId: "feishu",
        target: input.to ?? "oc_default",
        targetKind: input.to?.startsWith("ou_") ? "open_id" : "chat",
        usedDefaultTarget: input.to === undefined,
        textLength: input.text.length,
      };
    },
  };
  return { sender, sent };
}

function fakeNotes(opts: { fail?: Error } = {}) {
  const calls: { targetBotId: string; text: string; source: MessageSource }[] = [];
  const notes: NoteNotifier = {
    async notify(targetBotId, input) {
      if (opts.fail) throw opts.fail;
      calls.push({ targetBotId, text: input.text, source: input.source });
      return { botId: targetBotId, messageId: "msg_note_1" };
    },
  };
  return { notes, calls };
}

test("amicrew_message · to:\"main\" 走留言通道，来源带定时任务身份", async () => {
  const { sender, sent } = fakeSender();
  const { notes, calls } = fakeNotes();
  const tool = createMessageTool({
    botId: "bot_self",
    sender,
    notes,
    getCurrentSource: () => ({ kind: "cron", taskId: "task_1", taskName: "每日构建巡检" }),
  });

  const res = await callTool(tool, { text: "构建 3 个失败", to: "main" });
  assert.equal(res.isError, undefined);
  assert.equal(sent.length, 0, "留言不该走飞书出站");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.targetBotId, "bot_self");
  assert.deepEqual(calls[0]!.source, {
    kind: "note",
    fromBotId: "bot_self",
    taskId: "task_1",
    taskName: "每日构建巡检",
  });
});

test("amicrew_message · to:\"<botId>\" 留言到指定 Bot 的主会话", async () => {
  const { sender, sent } = fakeSender();
  const { notes, calls } = fakeNotes();
  const tool = createMessageTool({
    botId: "bot_self",
    botName: "Note Tester",
    sender,
    notes,
    // 普通对话里留言：没有任务身份
    getCurrentSource: () => ({ kind: "user" }),
  });

  const res = await callTool(tool, { text: "顺手提一句", to: "bot_other" });
  assert.equal(res.isError, undefined);
  assert.equal(sent.length, 0);
  assert.equal(calls[0]!.targetBotId, "bot_other");
  // 名字快照进 source：收件方重建 txt 时没有名字表，只能靠它
  assert.deepEqual(calls[0]!.source, {
    kind: "note",
    fromBotId: "bot_self",
    fromBotName: "Note Tester",
  });
});

test("amicrew_message · 派发回合里禁止留言（结果自动回投，否则同一结论贴两遍）", async () => {
  const { sender } = fakeSender();
  const { notes, calls } = fakeNotes();
  const tool = createMessageTool({
    botId: "bot_self",
    sender,
    notes,
    getCurrentSource: () => ({
      kind: "bot",
      role: "dispatch",
      fromBotId: "bot_chief",
      fromBotName: "Amy",
      dispatchId: "dsp_1",
    }),
  });

  const toMain = await callTool(tool, { text: "今日瓜正文", to: "main" });
  assert.equal(toMain.isError, true);
  assert.match(toMain.content[0]!.text, /派发/);
  const toOther = await callTool(tool, { text: "今日瓜正文", to: "bot_other" });
  assert.equal(toOther.isError, true);
  assert.equal(calls.length, 0, "派发回合不该往任何会话留言");
});

test("amicrew_message · 渠道目标仍然走出站（留言分支不抢）", async () => {
  const { sender, sent } = fakeSender();
  const { notes, calls } = fakeNotes();
  const tool = createMessageTool({ botId: "bot_self", sender, notes });

  await callTool(tool, { text: "给你", to: "ou_2" });
  await callTool(tool, { text: "普通发一条" });

  assert.equal(calls.length, 0, "渠道目标不该进留言通道");
  assert.deepEqual(
    sent.map((s) => s.input.to),
    ["ou_2", undefined],
  );
});

test("amicrew_message · 留言失败如实报错（bot 不存在 / 未接入）", async () => {
  const { sender } = fakeSender();
  const failing = fakeNotes({ fail: new Error("Bot bot_ghost 不存在") });
  const tool = createMessageTool({ botId: "bot_self", sender, notes: failing.notes });
  const err = await callTool(tool, { text: "hi", to: "bot_ghost" });
  assert.equal(err.isError, true);
  assert.match(err.content[0]!.text, /不存在/);

  const noNotes = createMessageTool({ botId: "bot_self", sender });
  const notWired = await callTool(noNotes, { text: "hi", to: "main" });
  assert.equal(notWired.isError, true);
  assert.match(notWired.content[0]!.text, /未接入留言通道/);
});

// ── 运行时层（真实 pool + BotRuntime，不需要模型凭证） ──────────────────

function setup(home: string) {
  const bots = new BotRegistry();
  const bus = new EventBus();
  const events: EventEnvelope[] = [];
  bus.subscribe({
    push: (envelope) => events.push(envelope),
    replay: () => ({ events: [], gap: false }),
  });
  const pool = new RuntimePool({ bots, bus });
  // 与 `server/index.ts` 的装配一致：留言正文要带来源标注
  pool.setFormatSourceLabel((_botId, source) => {
    if (source.kind === "note") {
      if (source.taskName) return `[定时任务「${source.taskName}」留言]`;
      return `[Bot「${source.fromBotName ?? source.fromBotId}」 留言]`;
    }
    return undefined;
  });
  const bot = bots.create({ name: "Note Tester", workspacePath: path.join(home, "ws") });
  return { bots, bus, events, pool, botId: bot.id };
}

/** 会话文件里所有 custom_message 条目的 details（按行解析）。 */
function noteEntries(file: string | undefined): Record<string, unknown>[] {
  if (!file || !fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.type === "custom_message")
    .map((entry) => (entry.details ?? {}) as Record<string, unknown>);
}

/**
 * 预置一条历史的会话文件。
 *
 * 为什么要这一步：pi 的 `SessionManager._persist()` 在**首次建文件**时要求
 * 会话里已经有 `role:user|assistant` 的 message 条目（`_hasConversation()`）。
 * 一个全新建、只收到留言的会话会默默留在内存，直到第一次真实对话才整份落盘。
 * 这是 pi 刻意的行为（不建空文件），留言本身不负责改变它 ——
 * 所以这里造一段历史，把「已有对话的主会话」这条真实路径测出来。
 */
function seedHistory(botId: string, sessionId: string): string {
  const dir = paths.sessionsDir(botId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
  const header = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: new Date().toISOString(),
    cwd: dir,
  };
  const message = {
    type: "message",
    id: "m_seed",
    parentId: null,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: "你好", timestamp: Date.now() },
  };
  fs.writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
  return file;
}

test("留言落进主会话：进文件、推 message.created、不建回合", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    seedHistory(h.botId, h.bots.ensureSessionId(h.botId));
    const runtime = await h.pool.get(h.botId);
    const statusBefore = h.bots.get(h.botId).status;

    const res = await h.pool.notifyMain(h.botId, {
      text: "构建失败了 3 个",
      source: { kind: "note", fromBotId: h.botId, taskId: "task_1", taskName: "每日构建巡检" },
    });
    assert.equal(res.botId, h.botId);

    // 1) 落盘：一条 custom_message，details 带 note 标记与来源
    const file = paths.findSessionFile(h.botId, runtime.sessionId);
    assert.ok(file, "主会话文件应存在");
    const entries = noteEntries(file);
    const note = entries.find((e) => e.messageId === res.messageId);
    assert.ok(note, "留言应写入会话文件");
    assert.equal(note.note, true);
    assert.equal(note.text, "构建失败了 3 个");
    assert.deepEqual(note.source, {
      kind: "note",
      fromBotId: h.botId,
      taskId: "task_1",
      taskName: "每日构建巡检",
    });

    // 2) 正文带来源标注（模型看得出这是留言，不是用户插话）
    const raw = fs.readFileSync(file, "utf8");
    assert.match(raw, /\[定时任务「每日构建巡检」留言\] 构建失败了 3 个/);

    // 3) 事件：只有 message.created（且带 note 来源），没有任何回合事件
    const topics = h.events.map((e) => e.topic);
    assert.ok(topics.includes("message.created"));
    assert.equal(
      topics.some((t) => t.startsWith("turn.")),
      false,
      "留言不该参与回合",
    );
    const created = h.events.find((e) => e.topic === "message.created")!;
    const message = (created.data as { message: { source: MessageSource; text: string } }).message;
    assert.equal(message.source.kind, "note");
    assert.equal(message.text, "构建失败了 3 个");

    // 4) `bot.status` 不变（留言不是回合）
    assert.equal(h.bots.get(h.botId).status, statusBefore);
  });
});

test("独立会话留言 → 落到主会话文件，独立会话文件里没有它", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    seedHistory(h.botId, h.bots.ensureSessionId(h.botId));
    const cron = await h.pool.openCron(h.botId, "c_task_9");
    const main = await h.pool.get(h.botId);

    await h.pool.notifyMain(h.botId, {
      text: "这条要去主会话",
      source: { kind: "note", fromBotId: h.botId, taskId: "task_9", taskName: "巡检" },
    });

    const mainFile = paths.findSessionFile(h.botId, main.sessionId)!;
    const cronFile = paths.findSessionFileIn(
      paths.cronSessionsDir(h.botId),
      cron.sessionId,
    );
    assert.ok(noteEntries(mainFile).some((e) => e.text === "这条要去主会话"));
    if (cronFile) {
      assert.equal(
        noteEntries(cronFile).some((e) => e.text === "这条要去主会话"),
        false,
        "留言不该写进独立会话",
      );
    }
  });
});

// ── 旁路 prompt（`/avatar <任务>` 这类不建回合的输入） ────────────────────

test("旁路 prompt 落进主会话：右侧气泡看得到，不进模型上下文", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    seedHistory(h.botId, h.bots.ensureSessionId(h.botId));
    const runtime = await h.pool.get(h.botId);

    const res = await h.pool.notifyMainPrompt(h.botId, {
      text: "/avatar 调研一下",
      source: { kind: "avatar", role: "task", avatarId: "av_1", title: "调研一下" },
    });

    const file = paths.findSessionFile(h.botId, runtime.sessionId)!;
    const lines = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const promptEntry = lines.find(
      (e) =>
        e.type === "custom" &&
        e.customType === "amicrew.prompt" &&
        (e.data as { messageId?: string } | undefined)?.messageId === res.messageId,
    );
    assert.ok(promptEntry, "应写入 amicrew.prompt 旁路条目");
    // custom 条目不是 custom_message → 不进模型上下文
    assert.equal(
      lines.some(
        (e) =>
          e.type === "custom_message" &&
          typeof e.content === "string" &&
          e.content.includes("/avatar 调研一下"),
      ),
      false,
      "旁路 prompt 不该进模型上下文",
    );
    // 读侧还原成一条消息（toMessage 认它）
    const msg = toMessage(promptEntry as never) as
      | { text?: string; source?: MessageSource; createdAt?: number }
      | undefined;
    assert.equal(msg?.text, "/avatar 调研一下");
    assert.equal(msg?.source?.kind, "avatar");
    assert.equal(typeof msg?.createdAt, "number");
    // 事件：message.created，没有任何回合事件
    assert.ok(h.events.some((e) => e.topic === "message.created"));
    assert.equal(
      h.events.some((e) => e.topic.startsWith("turn.")),
      false,
      "旁路 prompt 不该开回合",
    );
  });
});

// ── 装配（回归：曾漏把 notes 接进运行时，工具那半边能力静默失效） ─────────

test("装配：pool 建的运行时里 amicrew_message 真的接通留言通道", async () => {
  await withTempHome(async (home) => {
    const h = setup(home);
    // 工具只在「有渠道发送器」时注册（留言不依赖渠道，但注册条件跟着它）；
    // 这里给个假发送器，模拟 index.ts 无条件 setMessageService 的装配。
    const { sender, sent } = fakeSender();
    h.pool.setMessageService(sender);
    seedHistory(h.botId, h.bots.ensureSessionId(h.botId));
    const main = await h.pool.get(h.botId);
    const cron = await h.pool.openCron(h.botId, "c_task_wiring");

    const tool = cron.toolDefinition("amicrew_message");
    assert.ok(tool, "独立会话应当注册 amicrew_message");

    const res = await callTool(tool as unknown as ReturnType<typeof createMessageTool>, {
      text: "装配检查",
      to: "main",
    });
    assert.notEqual(res.isError, true, res.content[0]?.text);
    const payload = JSON.parse(res.content[0]!.text) as { kind: string; targetBotId: string };
    assert.equal(payload.kind, "note", "to:\"main\" 必须走留言通道，不能落到渠道出站");
    assert.equal(payload.targetBotId, h.botId);
    assert.equal(sent.length, 0, "留言不该发到飞书");

    const mainFile = paths.findSessionFile(h.botId, main.sessionId)!;
    assert.ok(noteEntries(mainFile).some((e) => e.text === "装配检查"));
  });
});
