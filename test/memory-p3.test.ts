/**
 * 记忆 P3：MEMORY.md 底座。
 *
 * 守六件事：
 *   1. 两区解析 / 渲染往返（续行、围栏、字数口径）；
 *   2. 近期区 7 天窗口由**代码**滚出；
 *   3. 超预算**拒绝写入**且文件未变（不产生备份噪音）；
 *   4. 游标 `through` 先校验后写盘（不在 pendingDates 内不推进）；
 *   5. `brief` 的选片：首次 30 天、有游标只给 pending、缺日重建、120KB 截断；
 *   6. 注入侧 1.25 倍截断兜底，且记忆为空时系统提示词与改动前一致。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { paths } from "../server/paths.ts";
import { SessionFile, type SessionEntry } from "../server/storage/sessionFile.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { dateKey, MAX_SUMMARY_CHARS } from "../server/memory/export.ts";
import {
  DEFAULT_LONG_PERCENT,
  DEFAULT_TOTAL_LIMIT,
  MAX_TOTAL_LIMIT,
  MIN_TOTAL_LIMIT,
  normalizeBudget,
  readBudget,
} from "../server/memory/budget.ts";
import {
  PROMPT_TRUNCATE_FACTOR,
  loadMemory,
  loadMemoryForPrompt,
  parseEntries,
  parseMemory,
  readMemoryState,
  renderMemory,
  usageOf,
  writeMemory,
  writeMemoryState,
} from "../server/memory/store.ts";
import { MemoryService } from "../server/memory/service.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { EventBus } from "../server/events/bus.ts";
import { RuntimePool } from "../server/runtime/runtimePool.ts";
import { ensureBuiltinSkills, globalSkillFile } from "../server/skills/templates.ts";
import {
  buildPromptPlan,
  MEMORY_SECTION_PREFIX,
  SECTION_BOT_PROMPT,
  SECTION_GLOBAL_PROMPT,
  SECTION_MEMORY,
  SECTION_USER_PROFILE,
} from "../server/runtime/prompts.ts";

const BOT = { id: "amy", name: "Amy", workspacePath: "/tmp/ws" } as const;
// 用真实「现在」作基准：近期区只留 7 天，写死日期会随日历推移失效。
const NOW = Date.now();
const TODAY = dateKey(NOW);
const YESTERDAY = dateKey(NOW - 86_400_000);
const LONG_AGO = dateKey(NOW - 40 * 86_400_000);

/** 建一个 bot.json（预算用）。 */
function writeBot(home: string, budget?: { totalLimit?: number; longPercent?: number }): void {
  const dir = path.join(home, "bots", "amy");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "bot.json"),
    JSON.stringify({
      id: "amy",
      name: "Amy",
      is_primary: true,
      workspace_path: "/tmp/ws",
      skill_ids: [],
      mcp_ids: [],
      cron_task_ids: [],
      status: "idle",
      created_at: 1,
      modified_at: 1,
      is_del: false,
      ...(budget
        ? {
            memory: {
              ...(budget.totalLimit !== undefined ? { total_limit: budget.totalLimit } : {}),
              ...(budget.longPercent !== undefined ? { long_percent: budget.longPercent } : {}),
            },
          }
        : {}),
    }),
  );
}

type ToolResult = {
  content: { type: string; text: string }[];
  isError?: boolean;
  details?: unknown;
};

/** 调工具（pi 的 execute 签名比测试关心的大，这里只喂前面两个参数）。 */
function callTool(tool: unknown, params: Record<string, unknown>): Promise<ToolResult> {
  const exec = (tool as { execute: (...args: unknown[]) => Promise<ToolResult> }).execute;
  return exec.call(tool, "call_1", params, undefined, undefined, {});
}

/** 目录不存在时返回空列表（备份目录是懒建的）。 */
function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function writeTxt(botId: string, date: string, body: string): void {
  fs.mkdirSync(paths.sessionsDir(botId), { recursive: true });
  fs.writeFileSync(paths.sessionTxtFile(botId, date), body);
}

const SAMPLE = `## 长期
- [2026-11-20] 用户偏好：中文回答、干练直接
- [2026-11-21] 决定：记忆用单文件 + 两区
  续行：不拆多文件

## 近期
- [${TODAY}] 未完成：P5 待验收
`;

// ── 解析 / 渲染 ──────────────────────────────────────────────────────────

test("两区解析：续行进上一条，围栏被剥掉", () => {
  const zones = parseMemory("```markdown\n" + SAMPLE + "```\n");
  assert.equal(zones.long.length, 2);
  assert.equal(zones.long[1]!.date, "2026-11-21");
  assert.match(zones.long[1]!.text, /续行：不拆多文件/);
  assert.equal(zones.recent.length, 1);
});

test("渲染往返：两区顺序固定，空区只留标题", () => {
  const zones = parseMemory(SAMPLE);
  const text = renderMemory(zones);
  assert.match(text, /^## 长期\n/);
  assert.ok(text.indexOf("## 近期") > text.indexOf("## 长期"));
  assert.deepEqual(parseMemory(text), zones);
  assert.equal(renderMemory({ long: [], recent: [] }), "## 长期\n\n## 近期\n");
});

test("字数口径：不含标题行与空行", () => {
  const zones = parseMemory(SAMPLE);
  const usage = usageOf(zones);
  const expected =
    "- [2026-11-20] 用户偏好：中文回答、干练直接".length +
    "- [2026-11-21] 决定：记忆用单文件 + 两区\n  续行：不拆多文件".length +
    `- [${TODAY}] 未完成：P5 待验收`.length;
  assert.equal(usage.total, expected);
  assert.equal(usage.long, expected - usage.recent);
});

test("没有日期的条目也能解析（用户手写），续行不会丢", () => {
  const entries = parseEntries("- 无日期一条\n  第二行\n- [2026-11-01] 有日期");
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.date, undefined);
  assert.match(entries[0]!.text, /第二行/);
  assert.equal(entries[1]!.date, "2026-11-01");
});

// ── 预算 ────────────────────────────────────────────────────────────────

test("预算：夹取范围 + 派生两区上限（加起来正好等于总量）", () => {
  const def = normalizeBudget();
  assert.equal(def.totalLimit, DEFAULT_TOTAL_LIMIT);
  assert.equal(def.longPercent, DEFAULT_LONG_PERCENT);
  assert.equal(def.longLimit, 1600);
  assert.equal(def.recentLimit, 1600);
  // 近期区要装得下 7 天 × （200 字摘要 + `- [YYYY-MM-DD] ` 前缀）
  assert.ok(
    def.recentLimit >= 7 * (MAX_SUMMARY_CHARS + 16),
    `近期预算 ${def.recentLimit} 装不下 7 条摘要`,
  );

  assert.equal(normalizeBudget({ totalLimit: 10 }).totalLimit, MIN_TOTAL_LIMIT);
  assert.equal(normalizeBudget({ totalLimit: 99_999 }).totalLimit, MAX_TOTAL_LIMIT);
  assert.equal(normalizeBudget({ longPercent: 5 }).longPercent, 30);
  assert.equal(normalizeBudget({ longPercent: 200 }).longPercent, 90);

  const custom = normalizeBudget({ totalLimit: 3000, longPercent: 60 });
  assert.equal(custom.longLimit, 1800);
  assert.equal(custom.recentLimit, 1200);
});

test("预算按 Bot 现读（bot.json › memory），缺省走 DEFAULT_TOTAL_LIMIT", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    assert.equal(readBudget("amy").totalLimit, DEFAULT_TOTAL_LIMIT);
    writeBot(home, { totalLimit: 3000, longPercent: 60 });
    assert.equal(readBudget("amy").longLimit, 1800);
  });
});

// ── 写入 ────────────────────────────────────────────────────────────────

test("写入：近期区超 7 天的条目由代码滚出", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    const old = dateKey(NOW - 8 * 86_400_000);
    const zones = parseMemory(
      `## 长期\n- [${old}] 长期条目不受窗口影响\n\n## 近期\n- [${old}] 过期了\n- [${TODAY}] 保留\n`,
    );
    const result = writeMemory("amy", zones, { source: "ai", now: NOW });
    assert.equal(result.expired, 1);
    const text = fs.readFileSync(paths.botMemoryFile("amy"), "utf8");
    assert.ok(!text.includes("过期了"), "近期区 8 天前的条目应被滚出");
    assert.match(text, /长期条目不受窗口影响/);
    assert.match(text, /保留/);
  });
});

test("超预算：拒绝写入、文件未变、不产生备份", async () => {
  await withTempHome(async (home) => {
    writeBot(home, { totalLimit: 500 });
    writeMemory("amy", parseMemory(`## 长期\n- [${TODAY}] 原有内容\n\n## 近期\n`), {
      source: "ai",
      now: NOW,
    });
    const before = fs.readFileSync(paths.botMemoryFile("amy"), "utf8");
    const backupsBefore = listDir(paths.botMemoryBackupDir("amy")).length;

    const huge = parseMemory(`## 长期\n- [${TODAY}] ${"字".repeat(600)}\n\n## 近期\n`);
    assert.throws(
      () => writeMemory("amy", huge, { source: "ai", now: NOW }),
      (err: unknown) => {
        const e = err as { code?: string; data?: { usage?: { total: number } } };
        assert.equal(e.code, "INVALID_ARGUMENT");
        assert.ok((e.data?.usage?.total ?? 0) > 500, "错误里要带各区字数");
        return true;
      },
    );
    assert.equal(fs.readFileSync(paths.botMemoryFile("amy"), "utf8"), before);
    assert.equal(listDir(paths.botMemoryBackupDir("amy")).length, backupsBefore, "被拒绝的写入不留下备份");
  });
});

test("合规写入：备份旧文件、原子落盘", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    writeMemory("amy", parseMemory(`## 长期\n- [${TODAY}] 第一版\n\n## 近期\n`), {
      source: "ai",
      now: NOW,
    });
    const result = writeMemory(
      "amy",
      parseMemory(`## 长期\n- [${TODAY}] 第二版\n\n## 近期\n- [${TODAY}] 新条目\n`),
      { source: "ai", now: NOW },
    );
    assert.match(fs.readFileSync(paths.botMemoryFile("amy"), "utf8"), /第二版/);
    assert.ok(result.backup, "第二次写入应当留下备份");
    assert.match(result.backup!, /-ai\.md$/);
    const backups = fs.readdirSync(paths.botMemoryBackupDir("amy"));
    assert.deepEqual(backups, [result.backup]);
    assert.match(
      fs.readFileSync(path.join(paths.botMemoryBackupDir("amy"), result.backup!), "utf8"),
      /第一版/,
    );
  });
});

test("备份轮转：8 天前的备份被清掉，非备份命名的文件不动", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    const dir = paths.botMemoryBackupDir("amy");
    fs.mkdirSync(dir, { recursive: true });
    const stale = `${dateKey(NOW - 8 * 86_400_000)}_101010-ai.md`;
    const fresh = `${dateKey(NOW - 1 * 86_400_000)}_101010-ui.md`;
    fs.writeFileSync(path.join(dir, stale), "旧");
    fs.writeFileSync(path.join(dir, fresh), "新");
    fs.writeFileSync(path.join(dir, "笔记.md"), "用户手放的");

    writeMemory("amy", parseMemory(`## 长期\n- [${TODAY}] 有内容\n\n## 近期\n`), {
      source: "ai",
      now: NOW,
    });
    const left = fs.readdirSync(dir);
    assert.ok(!left.includes(stale), "8 天前的备份应被清掉");
    assert.ok(left.includes(fresh));
    assert.ok(left.includes("笔记.md"), "不匹配命名规则的文件不碰");
  });
});

// ── 注入 ────────────────────────────────────────────────────────────────

test("空记忆不产生 memory 段（系统提示词与改动前一致）", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    fs.writeFileSync(path.join(home, "GLOBAL.md"), "全局规则");
    fs.writeFileSync(path.join(home, "USER.md"), "用户画像");
    fs.writeFileSync(path.join(home, "bots", "amy", "AGENT.md"), "Bot 规则");
    const plan = buildPromptPlan(BOT);
    assert.deepEqual(Object.keys(plan.sections), [
      SECTION_GLOBAL_PROMPT,
      SECTION_BOT_PROMPT,
      SECTION_USER_PROFILE,
    ]);
    assert.equal(plan.sections[SECTION_MEMORY], undefined);
  });
});

test("有记忆 → 第 4 段带固定前缀，且排在最后", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    fs.writeFileSync(path.join(home, "GLOBAL.md"), "全局规则");
    fs.writeFileSync(paths.botMemoryFile("amy"), `## 长期\n- [${TODAY}] 记住这条\n\n## 近期\n`);
    const plan = buildPromptPlan(BOT);
    assert.deepEqual(Object.keys(plan.sections), [
      SECTION_GLOBAL_PROMPT,
      SECTION_BOT_PROMPT,
      SECTION_MEMORY,
    ]);
    assert.ok(plan.sections[SECTION_MEMORY]!.startsWith(MEMORY_SECTION_PREFIX));
    assert.match(plan.sections[SECTION_MEMORY]!, /记住这条/);
  });
});

test("老 settings 里的 replace 模式不再影响记忆段（照旧注入 sections）", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    fs.writeFileSync(path.join(home, "GLOBAL.md"), "全局规则");
    fs.writeFileSync(
      path.join(home, "settings.json"),
      JSON.stringify({ globalPromptMode: "replace" }),
    );
    fs.writeFileSync(paths.botMemoryFile("amy"), `## 长期\n- [${TODAY}] 记忆正文\n\n## 近期\n`);
    const plan = buildPromptPlan(BOT);
    assert.ok(plan.sections[SECTION_MEMORY]);
    assert.match(plan.sections[SECTION_MEMORY]!, new RegExp(`^${MEMORY_SECTION_PREFIX}`));
    assert.match(plan.sections[SECTION_MEMORY]!, /记忆正文/);
  });
});

test("手改文件到 3000 字符 → 注入被截到 1.25 倍并带提示行", async () => {
  await withTempHome(async (home) => {
    writeBot(home, { totalLimit: 2000 });
    const lines = Array.from({ length: 30 }, (_, i) => `- [${TODAY}] 第${i}条 ${"x".repeat(80)}`);
    fs.writeFileSync(paths.botMemoryFile("amy"), `## 长期\n${lines.join("\n")}\n\n## 近期\n`);
    const raw = fs.readFileSync(paths.botMemoryFile("amy"), "utf8");
    assert.ok(raw.length > 2500, `样本要超过上限（实际 ${raw.length}）`);

    const injected = loadMemoryForPrompt("amy");
    assert.ok(injected, "有内容就该注入");
    const cap = Math.round(DEFAULT_TOTAL_LIMIT * PROMPT_TRUNCATE_FACTOR);
    assert.ok(injected!.length <= cap + 20, `截断后应接近 ${cap} 字符（实际 ${injected!.length}）`);
    assert.match(injected!, /记忆过长已截断/);
  });
});

// ── service：brief / write / append / remove ─────────────────────────────

test("brief（首次）：只喂最近 30 天，suggestThrough = 实际最后一天", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    writeTxt("amy", LONG_AGO, `[${LONG_AGO} 10:00] 用户：\n四十天前的旧事\n`);
    writeTxt("amy", YESTERDAY, `[${YESTERDAY} 10:00] 用户：\n昨天的事\n`);
    writeTxt("amy", TODAY, `[${TODAY} 09:00] 用户：\n今天的事\n`);

    const brief = new MemoryService().brief("amy", { now: NOW });
    assert.equal(brief.memory, "");
    assert.deepEqual(brief.pendingDates, [LONG_AGO, YESTERDAY, TODAY].sort());
    assert.match(brief.txt, /昨天的事/);
    assert.match(brief.txt, /今天的事/);
    assert.ok(!brief.txt.includes("四十天前的旧事"), "首次不回看 30 天以前");
    assert.equal(brief.suggestThrough, TODAY);
    assert.equal(brief.truncated, false);
  });
});

test("brief（有游标）：只给晚于游标的日期", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    writeTxt("amy", YESTERDAY, `[${YESTERDAY} 10:00] 用户：\n昨天的事\n`);
    writeTxt("amy", TODAY, `[${TODAY} 09:00] 用户：\n今天的事\n`);
    fs.writeFileSync(paths.botMemoryFile("amy"), `## 长期\n- [${YESTERDAY}] 已有记忆\n\n## 近期\n`);
    writeMemoryState("amy", { lastExtractDate: YESTERDAY });

    const brief = new MemoryService().brief("amy", { now: NOW });
    assert.deepEqual(brief.pendingDates, [TODAY]);
    assert.ok(!brief.txt.includes("昨天的事"));
    assert.match(brief.txt, /今天的事/);
    assert.equal(brief.suggestThrough, TODAY);
  });
});

test("brief：没有待整理内容时 txt 为空、没有 suggestThrough", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    writeTxt("amy", YESTERDAY, `[${YESTERDAY} 10:00] 用户：\n昨天的事\n`);
    writeMemoryState("amy", { lastExtractDate: YESTERDAY });
    const brief = new MemoryService().brief("amy", { now: NOW });
    assert.deepEqual(brief.pendingDates, []);
    assert.equal(brief.txt, "");
    assert.equal(brief.suggestThrough, undefined);
  });
});

test("brief：某天 txt 缺失但 jsonl 有终态回合 → 先重建再取", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    const at = NOW - 3_600_000;
    const date = dateKey(at);
    const file = path.join(paths.sessionsDir("amy"), `2026-01-01T00-00-00-000Z_s1.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const sf = new SessionFile(file);
    sf.append({
      id: "e1",
      type: "custom_message",
      customType: "amicrew.message",
      timestamp: new Date(at).toISOString(),
      details: { botId: "amy", sessionId: "s1", messageId: "msg_t1", turnId: "t1", text: "只有 jsonl" },
    } as SessionEntry);
    sf.append({
      id: "e2",
      parentId: "e1",
      type: "custom",
      customType: "amicrew.turn",
      timestamp: new Date(at + 5_000).toISOString(),
      data: {
        id: "t1",
        botId: "amy",
        sessionId: "s1",
        inputMessageId: "msg_t1",
        createdAt: at,
        status: "completed",
        answer: "重建出来的答复",
        endedAt: at + 5_000,
      },
    } as SessionEntry);
    sf.close();

    const index = new SessionIndex();
    index.rebuild();
    const brief = new MemoryService({ index }).brief("amy", { now: NOW });
    assert.match(brief.txt, /只有 jsonl/);
    assert.match(brief.txt, /重建出来的答复/);
    assert.ok(fs.existsSync(paths.sessionTxtFile("amy", date)), "重建后应当有 txt 文件");
    assert.equal(brief.suggestThrough, date);
  });
});

test("brief：单天原料超 120KB → 截断并推进到那一天（不会永远卡住）", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    writeTxt("amy", TODAY, `[${TODAY} 09:00] 用户：\n${"长".repeat(150_000)}\n`);
    const brief = new MemoryService().brief("amy", { now: NOW });
    assert.equal(brief.truncated, true);
    assert.ok(brief.txt.length <= 120_000 + 100);
    assert.equal(brief.suggestThrough, TODAY);
  });
});

test("write：合规 → 文件更新 + 游标前进 + 备份一份", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    writeTxt("amy", YESTERDAY, `[${YESTERDAY} 10:00] 用户：\n昨天的事\n`);
    writeTxt("amy", TODAY, `[${TODAY} 09:00] 用户：\n今天的事\n`);
    const service = new MemoryService();

    const out = service.write(
      "amy",
      {
        text: `## 长期\n- [${YESTERDAY}] 决定：先跑通 txt 导出\n\n## 近期\n- [${TODAY}] 未完成：验收 P5\n`,
        through: TODAY,
      },
      { now: NOW },
    );
    assert.equal(out.lastExtract, TODAY);
    assert.match(fs.readFileSync(paths.botMemoryFile("amy"), "utf8"), /先跑通 txt 导出/);
    assert.equal(readMemoryState("amy").lastExtractDate, TODAY);
    // 首次写入没有旧内容 → 不产生空备份；再写一次才有
    assert.equal(out.backup, undefined);
    service.write("amy", { text: `## 长期\n- [${TODAY}] 又一条\n\n## 近期\n` });
    assert.ok(readMemoryState("amy").lastExtractDate);
  });
});

test("write：through 不在待提取日期里 → 报错且文件未变", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    writeTxt("amy", TODAY, `[${TODAY} 09:00] 用户：\n今天的事\n`);
    const before = "## 长期\n- [2026-11-01] 原样\n\n## 近期\n";
    fs.writeFileSync(paths.botMemoryFile("amy"), before);
    const service = new MemoryService();

    assert.throws(
      () =>
        service.write("amy", {
          text: `## 长期\n- [${TODAY}] 新的\n\n## 近期\n`,
          through: dateKey(NOW + 5 * 86_400_000),
        }),
      /不在待提取日期里/,
    );
    assert.throws(
      () => service.write("amy", { text: `## 长期\n- [${TODAY}] 新\n\n## 近期\n`, through: "xx" }),
      /YYYY-MM-DD/,
    );
    assert.equal(fs.readFileSync(paths.botMemoryFile("amy"), "utf8"), before);
    assert.equal(readMemoryState("amy").lastExtractDate, undefined);
  });
});

test("write：through 比已有游标还早 → 不推进（防重复做梦）", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    writeMemoryState("amy", { lastExtractDate: TODAY });
    assert.throws(
      () => new MemoryService().write("amy", { text: `## 长期\n\n## 近期\n`, through: YESTERDAY }),
      /不晚于已提取到的日期/,
    );
  });
});

test("write：整份必须带两区标题；只传一个区 → 拒绝（防静默清空另一区）", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    assert.throws(
      () => new MemoryService().write("amy", { text: "- [2026-11-01] 没有标题" }),
      /必须包含/,
    );
  });
});

test("单区写入只换该区，另一区原样", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    fs.writeFileSync(
      paths.botMemoryFile("amy"),
      `## 长期\n- [2026-11-01] 长期保留\n\n## 近期\n- [${TODAY}] 旧的近期\n`,
    );
    new MemoryService().write("amy", {
      zone: "recent",
      text: `- [${TODAY}] 新的近期\n`,
    });
    const text = fs.readFileSync(paths.botMemoryFile("amy"), "utf8");
    assert.match(text, /长期保留/);
    assert.match(text, /新的近期/);
    assert.ok(!text.includes("旧的近期"));
  });
});

test("append 自动补今天日期；remove 按 1-based 序号删", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    fs.writeFileSync(paths.botMemoryFile("amy"), `## 长期\n\n## 近期\n`);
    const service = new MemoryService();
    service.append("amy", { zone: "long", text: "- 用户喜欢干练直接的沟通" }, { now: NOW });
    service.append("amy", { zone: "long", text: `- [2026-11-01] 有日期的` }, { now: NOW });

    const read = service.read("amy");
    assert.deepEqual(read.long, [
      `- [${TODAY}] 用户喜欢干练直接的沟通`,
      `- [2026-11-01] 有日期的`,
    ]);

    service.remove("amy", { zone: "long", index: 2 });
    assert.deepEqual(service.read("amy").long, [`- [${TODAY}] 用户喜欢干练直接的沟通`]);
    assert.throws(() => service.remove("amy", { zone: "long", index: 9 }), /没有第 9 条/);
  });
});

test("read 回报各区字数与游标状态", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    fs.writeFileSync(paths.botMemoryFile("amy"), SAMPLE);
    writeMemoryState("amy", { lastExtractDate: "2026-11-29" });
    const out = new MemoryService().read("amy");
    const usage = usageOf(parseMemory(SAMPLE));
    assert.deepEqual(out.usage, usage);
    assert.equal(out.state.lastExtractDate, "2026-11-29");
    assert.equal(out.long.length, 2);
    assert.equal(out.path, paths.botMemoryFile("amy"));
  });
});

test("loadMemory：文件不存在也算空两区（不抛错）", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    const view = loadMemory("amy");
    assert.equal(view.text, "");
    assert.equal(view.usage.total, 0);
    assert.equal(view.budget.totalLimit, DEFAULT_TOTAL_LIMIT);
  });
});

// ── 内置技能模板 ─────────────────────────────────────────────────────────

test("内置技能：首次启动铺 amicrew-greet，做梦 skill 不再落地", async () => {
  await withTempHome(async () => {
    assert.deepEqual(ensureBuiltinSkills(), ["amicrew-greet"], "首次启动应铺全局内置技能");
    assert.ok(fs.existsSync(globalSkillFile("amicrew-greet")), "amicrew-greet 应落到全局技能目录");
    assert.equal(fs.existsSync(globalSkillFile("amicrew_dream")), false, "做梦 skill 不该再落地");
    // 已存在不动：再跑一次不覆盖
    fs.writeFileSync(globalSkillFile("amicrew-greet"), "用户改过的");
    assert.deepEqual(ensureBuiltinSkills(), [], "已存在的技能不该被覆盖");
    assert.equal(fs.readFileSync(globalSkillFile("amicrew-greet"), "utf8"), "用户改过的");
  });
});

// ── 装配（回归：逻辑写好了但没接进运行时，工具一调才发现未接入） ─────────

test("装配：pool 建的运行时里 amicrew_memory 真的接通了", async () => {
  await withTempHome(async (home) => {
    const bots = new BotRegistry();
    const pool = new RuntimePool({ bots, bus: new EventBus() });
    const bot = bots.create({ name: "Memory Tester", workspacePath: path.join(home, "ws") });
    // 与 `server/index.ts` 的装配一致
    pool.setMemoryService(new MemoryService());
    writeTxt(bot.id, TODAY, `[${TODAY} 09:00] 用户：\n装配探针\n`);

    const rt = await pool.get(bot.id);
    const tool = rt.toolDefinition("amicrew_memory");
    assert.ok(tool, "每个 bot 都该注册 amicrew_memory");

    const brief = await callTool(tool!, { action: "brief" });
    assert.notEqual(brief.isError, true, brief.content[0]?.text);
    const payload = JSON.parse(brief.content[0]!.text) as {
      pendingDates: string[];
      txt: string;
      suggestThrough?: string;
    };
    assert.deepEqual(payload.pendingDates, [TODAY]);
    assert.match(payload.txt, /装配探针/);
    assert.equal(payload.suggestThrough, TODAY);

    const write = await callTool(tool!, {
      action: "write",
      text: `## 长期\n- [${TODAY}] 装配写入了\n\n## 近期\n`,
      through: payload.suggestThrough,
    });
    assert.notEqual(write.isError, true, write.content[0]?.text);
    assert.match(fs.readFileSync(paths.botMemoryFile(bot.id), "utf8"), /装配写入了/);
    assert.equal(readMemoryState(bot.id).lastExtractDate, TODAY);

    // 超预算的报错要带回各区字数（模型据此删减，不然只能瞎猜）
    const rejected = await callTool(tool!, {
      action: "append",
      zone: "long",
      text: `- [${TODAY}] ${"字".repeat(3500)}`,
    });
    assert.equal(rejected.isError, true);
    const details = rejected.details as { usage?: { total: number }; budget?: { totalLimit: number } };
    assert.ok((details.usage?.total ?? 0) > 0);
    assert.equal(details.budget?.totalLimit, DEFAULT_TOTAL_LIMIT);
  });
});

// ── service：summary（每日主线摘要） ────────────────────────────────────

test("summary：落 sessions/<date>.summary.txt，近期区一天一条，同日期重写不重复", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    fs.writeFileSync(paths.botMemoryFile("amy"), `## 长期\n- [${YESTERDAY}] 用户让记的事\n\n## 近期\n`);
    const service = new MemoryService();

    const out = service.summary(
      "amy",
      { date: TODAY, text: "把定时任务的 delivery 拿掉，触发和发送彻底分开。" },
      { now: NOW },
    );
    assert.ok(fs.existsSync(paths.sessionSummaryFile("amy", TODAY)));
    assert.equal(
      fs.readFileSync(paths.sessionSummaryFile("amy", TODAY), "utf8").trim(),
      "把定时任务的 delivery 拿掉，触发和发送彻底分开。",
    );
    assert.deepEqual(
      loadMemory("amy").zones.recent.map((e) => e.date),
      [TODAY],
    );
    // 长期区一字不动：摘要只进近期区
    assert.match(loadMemory("amy").text, /用户让记的事/);
    assert.equal(out.usage.recent > 0, true);

    // 同一天重跑：覆盖，不长出第二行
    service.summary("amy", { date: TODAY, text: "第二版主线。" }, { now: NOW });
    assert.deepEqual(
      loadMemory("amy").zones.recent.map((e) => e.text),
      ["第二版主线。"],
    );
    assert.equal(fs.readFileSync(paths.sessionSummaryFile("amy", TODAY), "utf8").trim(), "第二版主线。");
  });
});

test("summary：长摘要照写、一个字都不切（长度以模型返回为准）", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    const service = new MemoryService();
    const long = "字".repeat(MAX_SUMMARY_CHARS + 50);
    service.summary("amy", { date: TODAY, text: long }, { now: NOW });
    assert.equal(fs.readFileSync(paths.sessionSummaryFile("amy", TODAY), "utf8").trim(), long);
    assert.deepEqual(
      loadMemory("amy").zones.recent.map((e) => e.text),
      [long],
    );
  });
});

test("summary：through 推进游标；brief 的 days 按日切好", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    writeTxt("amy", YESTERDAY, `[${YESTERDAY} 10:00] 用户：\n昨天的事\n`);
    writeTxt("amy", TODAY, `[${TODAY} 09:00] 用户：\n今天的事\n`);
    const service = new MemoryService();

    const brief = service.brief("amy", { now: NOW });
    assert.deepEqual(
      brief.days.map((d) => d.date),
      [YESTERDAY, TODAY],
    );
    assert.match(brief.days[0]!.txt, /昨天的事/);
    assert.match(brief.days[1]!.txt, /今天的事/);

    service.summary("amy", { date: YESTERDAY, text: "昨天那条主线。" }, { now: NOW });
    assert.equal(readMemoryState("amy").lastExtractDate, undefined);
    service.summary(
      "amy",
      { date: TODAY, text: "今天那条主线。", through: brief.suggestThrough },
      { now: NOW },
    );
    assert.equal(readMemoryState("amy").lastExtractDate, TODAY);
    assert.equal(service.brief("amy", { now: NOW }).pendingDates.length, 0);
  });
});

test("summary：近期区只留最近 7 天，第 8 天自动滚出", async () => {
  await withTempHome(async (home) => {
    writeBot(home);
    const service = new MemoryService();
    const day = (n: number) => dateKey(NOW - n * 86_400_000);
    for (let n = 7; n >= 1; n--) {
      service.summary("amy", { date: day(n), text: `第 ${n} 天主线。` }, { now: NOW });
    }
    assert.equal(loadMemory("amy").zones.recent.length, 7);

    service.summary("amy", { date: day(0), text: "今天主线。" }, { now: NOW });
    const dates = loadMemory("amy").zones.recent.map((e) => e.date);
    assert.equal(dates.length, 8);
    // 再写一天（第 8 天前那条自然滚出）
    service.summary("amy", { date: day(8), text: "八天前的主线。" }, { now: NOW });
    const after = loadMemory("amy").zones.recent.map((e) => e.date);
    assert.ok(!after.includes(day(8)), "超出 7 天窗口的条目不应留在近期区");
    assert.equal(after.length, 8);
  });
});
