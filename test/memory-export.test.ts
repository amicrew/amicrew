/**
 * 实时 txt 导出（记忆原料）。
 *
 * 守四件事：
 *   1. 格式（时间戳带完整日期、剥前置时刻、多行原样、空行分段）；
 *   2. 该导 / 不该导（主会话导、独立会话不导、失败/中断也要导）；
 *   3. 来源不写死「用户」（定时任务 / 派发 / 留言 / 重启通知）；
 *   4. 单条截断（20k + 标记）、整日缺失重建（不碰已存在的 txt）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { paths } from "../server/paths.ts";
import { SessionFile, type SessionEntry } from "../server/storage/sessionFile.ts";
import { SessionIndex } from "../server/storage/index.ts";
import {
  MAX_ENTRY_CHARS,
  appendTurn,
  dateKey,
  describeSource,
  ensureDayTxt,
  renderItem,
  stripLeadingStamp,
  truncateEntry,
} from "../server/memory/export.ts";

const TZ = "Asia/Shanghai";
/** 2026-11-29 09:14 北京时间 */
const AT = Date.UTC(2026, 10, 29, 1, 14, 0);
const DAY = "2026-11-29";

function read(file: string | undefined): string {
  assert.ok(file, "应返回文件路径");
  return fs.readFileSync(file, "utf8");
}

test("日期键按本地时区（跨时区不会和文件名错开）", () => {
  assert.equal(dateKey(AT, TZ), DAY);
  // 同一时刻在 UTC 是 01:14 —— 仍是同一天；换成 UTC-8 则是前一天 17:14
  assert.equal(dateKey(AT, "America/Los_Angeles"), "2026-11-28");
});

test("剥前置时刻：只剥行首那一个，正文里的不动", () => {
  assert.equal(stripLeadingStamp("[2026-11-29 09:14] 你好"), "你好");
  assert.equal(stripLeadingStamp("你好 [2026-11-29 09:14]"), "你好 [2026-11-29 09:14]");
});

test("截断：≤20k 原样，>20k 截到 20k 并带标记", () => {
  assert.equal(truncateEntry("x".repeat(MAX_ENTRY_CHARS)), "x".repeat(MAX_ENTRY_CHARS));
  const long = truncateEntry("y".repeat(MAX_ENTRY_CHARS + 5000));
  assert.ok(long.startsWith("y".repeat(MAX_ENTRY_CHARS)));
  assert.match(long, /原文见 jsonl/);
});

test("格式：时间戳带完整日期，用户与 Bot 各一段，多行原样保留", () => {
  const block = renderItem(
    { at: AT, userText: "[2026-11-29 09:14] 一二\n三", answer: "- 列表\n- 第二项" },
    TZ,
  );
  assert.equal(
    block,
    [
      "[2026-11-29 09:14] 用户：",
      "一二",
      "三",
      "",
      "[2026-11-29 09:14] Bot：",
      "- 列表",
      "- 第二项",
      "",
      "",
    ].join("\n"),
  );
});

test("追加到当日 txt：文件名是本地时区日期，正文剥掉前置时刻", async () => {
  await withTempHome(async () => {
    const file = appendTurn("leo", { at: AT, userText: "[2026-11-29 09:14] 你好", answer: "在" }, { tz: TZ });
    assert.equal(file, paths.sessionTxtFile("leo", DAY));
    const body = read(file);
    assert.match(body, /^\[2026-11-29 09:14\] 用户：\n你好\n/);
    assert.ok(!body.includes("[2026-11-29 09:14] [2026-11-29 09:14]"), "不应双时间");

    // 第二次追加是「写第二段」而不是覆盖
    appendTurn("leo", { at: AT + 60_000, userText: "再看一眼" }, { tz: TZ });
    const again = read(file);
    assert.match(again, /再看一眼/);
    assert.match(again, /你好/, "第一段必须还在");
  });
});

test("独立会话（cron / 做梦）不导出", async () => {
  await withTempHome(async () => {
    const file = appendTurn("leo", { at: AT, userText: "梦里的对话", answer: "梦里的答复" }, { ephemeral: true, tz: TZ });
    assert.equal(file, undefined);
    assert.equal(fs.existsSync(paths.sessionTxtFile("leo", DAY)), false);
  });
});

test("已完成但空答复：只写 prompt 那一行", async () => {
  await withTempHome(async () => {
    const file = appendTurn("leo", { at: AT, userText: "这一轮没说话", answer: "" }, { tz: TZ });
    const body = read(file);
    assert.match(body, /用户：\n这一轮没说话/);
    assert.ok(!body.includes("Bot："), "没有答复也没有结局标注时不该有 Bot 段");
  });
});

test("来源不写死「用户」：定时任务 / 派发 / 留言各自标注", () => {
  const cases: [Parameters<typeof describeSource>[0], string][] = [
    [undefined, "用户"],
    [{ kind: "user" }, "用户"],
    [{ kind: "channel", channelId: "feishu", channelName: "飞书" }, "用户（飞书）"],
    [{ kind: "cron", taskId: "c1", taskName: "每日情报" }, "定时任务「每日情报」"],
    // Bot 名字取自 source 快照（重建路径没有名字表）；没快照才退回 id
    [{ kind: "note", fromBotId: "bot_x1", fromBotName: "Allen" }, "Bot「Allen」 留言"],
    [{ kind: "note", fromBotId: "bot_x1" }, "Bot「bot_x1」 留言"],
    [{ kind: "note", fromBotId: "leo", taskName: "复盘" }, "定时任务「复盘」 留言"],
    [{ kind: "restart", reason: "x" }, "系统通知（重启）"],
    [
      { kind: "bot", role: "dispatch", fromBotId: "bot_x1", fromBotName: "Allen", dispatchId: "d1" },
      "派发 · Bot「Allen」",
    ],
    [
      { kind: "bot", role: "result", fromBotId: "bot_x1", fromBotName: "Wild", dispatchId: "d1" },
      "结果 · Bot「Wild」",
    ],
  ];
  for (const [source, expected] of cases) assert.equal(describeSource(source), expected);

  const block = renderItem(
    {
      at: AT,
      source: { kind: "cron", taskId: "c1", taskName: "每日情报" },
      userText: "扫描今天的新闻",
      answer: "三条要闻",
    },
    TZ,
  );
  assert.match(block, /\[2026-11-29 09:14\] 定时任务「每日情报」：\n扫描今天的新闻/);
  assert.match(block, /\[2026-11-29 09:14\] Bot：\n三条要闻/);
});

test("失败 / 中断也要写进 txt（不能让人读成「做完了没说」）", () => {
  const failed = renderItem(
    { at: AT, userText: "跑一下", outcome: { status: "failed", note: "额度已用尽" } },
    TZ,
  );
  assert.match(failed, /Bot：\n（本轮失败：额度已用尽）/);

  const aborted = renderItem(
    { at: AT, userText: "跑一下", answer: "半截答复", outcome: { status: "aborted" } },
    TZ,
  );
  assert.match(aborted, /Bot：\n半截答复\n（已中断）/);

  // 失败轮有半截答复时，两样都留着（网页上也是两者都显示）
  const partial = renderItem(
    { at: AT, userText: "跑一下", answer: "说到一半", outcome: { status: "failed" } },
    TZ,
  );
  assert.match(partial, /Bot：\n说到一半\n（本轮失败）/);
});

test("空白正文不产生文件（留言 / 空输入没有回合以外的东西）", async () => {
  await withTempHome(async () => {
    const file = appendTurn("leo", { at: AT, userText: "  \n " }, { tz: TZ });
    assert.equal(file, undefined);
    assert.equal(fs.existsSync(paths.sessionTxtFile("leo", DAY)), false);
  });
});

/** 用 SessionFile 造一条真实会话（自动接 parentId，模拟 pi 的 append）。 */
function makeWriter(botId: string, sessionId: string) {
  const file = path.join(paths.sessionsDir(botId), `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sf = new SessionFile(file);
  let leafId: string | undefined;
  let seq = 0;
  const write = (entry: Omit<SessionEntry, "id" | "parentId">): string => {
    seq += 1;
    const id = `e${seq}`;
    sf.append({ ...entry, id, ...(leafId ? { parentId: leafId } : {}) } as SessionEntry);
    leafId = id;
    return id;
  };
  return { write, close: () => sf.close() };
}

function userMessage(turnId: string, text: string): SessionEntry {
  return {
    id: `u_${turnId}`,
    type: "custom_message",
    customType: "amicrew.message",
    timestamp: new Date(AT).toISOString(),
    content: text,
    details: { botId: "leo", sessionId: "s1", messageId: `msg_${turnId}`, turnId, text },
  } as SessionEntry;
}

function shell(turnId: string, extra: Record<string, unknown>): SessionEntry {
  return {
    id: `t_${turnId}_${Object.keys(extra).join("_")}`,
    type: "custom",
    customType: "amicrew.turn",
    timestamp: new Date(AT).toISOString(),
    data: { id: turnId, botId: "leo", sessionId: "s1", inputMessageId: `msg_${turnId}`, createdAt: AT, ...extra },
  } as SessionEntry;
}

test("整日缺失重建：按时间正序，未收尾的壳标成中断", async () => {
  await withTempHome(async () => {
    const w = makeWriter("leo", "s1");
    w.write(userMessage("t1", "第一句"));
    w.write(shell("t1", { status: "running" }));
    w.write(shell("t1", { status: "completed", answer: "第一答", endedAt: AT + 5_000 }));
    w.write(userMessage("t2", "第二句"));
    w.write(shell("t2", { status: "running" }));
    w.close();

    const index = new SessionIndex();
    index.rebuild();
    const result = ensureDayTxt(
      "leo",
      DAY,
      [{ sessionId: "s1", entries: index.branchEntries("leo", "s1") }],
      { tz: TZ },
    );
    // t1 走完、t2 只留 running 壳 → 读侧推断为 interrupted，同样进原料
    assert.deepEqual(result, { written: true, entries: 2 });
    const body = fs.readFileSync(paths.sessionTxtFile("leo", DAY), "utf8");
    assert.match(body, /用户：\n第一句/);
    assert.match(body, /Bot：\n第一答/);
    assert.match(body, /用户：\n第二句/);
    assert.match(body, /（回合未正常结束：回合未正常结束（服务重启或进程退出））/);
  });
});

test("整日重建：已存在就不动（不覆盖已有原料）", async () => {
  await withTempHome(async () => {
    const original = appendTurn("leo", { at: AT, userText: "原样保留" }, { tz: TZ });
    const result = ensureDayTxt(
      "leo",
      DAY,
      [
        {
          sessionId: "s1",
          entries: [
            userMessage("t1", "jsonl 里的另一句"),
            shell("t1", { status: "completed", answer: "答复", endedAt: AT + 1_000 }),
          ],
        },
      ],
      { tz: TZ },
    );
    assert.deepEqual(result, { written: false, entries: 0 });
    assert.match(read(original), /原样保留/);
    assert.ok(!read(original).includes("jsonl 里的另一句"));
  });
});

test("txt 不会被当成会话索引进去（jsonl 才是真相）", async () => {
  await withTempHome(async () => {
    appendTurn("leo", { at: AT, userText: "只有 txt" }, { tz: TZ });
    const index = new SessionIndex();
    index.rebuild();
    assert.deepEqual(
      index.branchEntries("leo", DAY),
      [],
      `${DAY}.txt 不该被索引成会话`,
    );
  });
});

/**
 * 装配回归：`#finishTurn` 里到底有没有调导出。
 *
 * 上一轮 P4 吃过「逻辑写好了但装配没接上」的亏，所以这两条走**真实 BotRuntime**
 * （真 session 文件、真回合收尾），只断言「文件出没出现、用户那句在不在」——
 * 这一轮在没有可用模型时会失败，但导出发生在收尾，与模型成败无关。
 */
const AMBIENT_MODEL_KEYS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
];
const HAS_AMBIENT_MODEL_KEY = AMBIENT_MODEL_KEYS.some((k) => Boolean(process.env[k]));

async function runOneTurn(opts: { ephemeral?: boolean; text: string }): Promise<void> {
  const { EventBus } = await import("../server/events/bus.ts");
  const { BotRuntime } = await import("../server/runtime/botRuntime.ts");
  const bot = {
    id: "leo",
    name: "Leo",
    isPrimary: true,
    workspacePath: path.join(paths.root, "ws"),
    skillIds: [],
    mcpIds: [],
    cronTaskIds: [],
    status: "idle" as const,
  };
  const bus = new EventBus();
  // 等**回合收尾**而不是等事件：独立运行时（ephemeral）不推事件，
  // 只能靠 onTurnFinished 回调（导出就发生在这之后一拍）。
  let done!: () => void;
  const finished = new Promise<void>((resolve) => {
    done = resolve;
  });
  const rt = await BotRuntime.create({
    bot,
    sessionId: opts.ephemeral ? "c_probe" : "s_probe",
    ...(opts.ephemeral ? { sessionDir: paths.cronSessionsDir("leo"), ephemeral: true } : {}),
    bus,
    onTurnFinished: () => done(),
  });
  try {
    await rt.send({ text: opts.text, source: { kind: "user" } });
  } catch {
    // 没有可用模型时 send 可能直接抛 —— 回合收尾仍会发生
  }
  await Promise.race([finished, new Promise((r) => setTimeout(r, 8000))]);
}

test(
  "主会话跑一轮 → 当日 txt 出现用户那段",
  { skip: HAS_AMBIENT_MODEL_KEY && "本机有模型凭证，跳过真实调用" },
  async () => {
    await withTempHome(async () => {
      await runOneTurn({ text: "主会话装配探针" });
      const dir = paths.sessionsDir("leo");
      const txt = fs.readdirSync(dir).find((f) => f.endsWith(".txt"));
      assert.ok(txt, "主会话回合结束后应当出现当日 txt");
      const body = fs.readFileSync(path.join(dir, txt), "utf8");
      assert.match(body, /\] 用户：\n主会话装配探针/);
      assert.match(body, /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]/, "时间戳必须带完整日期");
    });
  },
);

test(
  "独立会话跑一轮 → 不产生 txt（梦境不进原料）",
  { skip: HAS_AMBIENT_MODEL_KEY && "本机有模型凭证，跳过真实调用" },
  async () => {
    await withTempHome(async () => {
      await runOneTurn({ text: "独立会话装配探针", ephemeral: true });
      const dir = paths.sessionsDir("leo");
      const txt = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".txt")) : [];
      assert.deepEqual(txt, [], "独立会话不该写 sessions/*.txt");
    });
  },
);
