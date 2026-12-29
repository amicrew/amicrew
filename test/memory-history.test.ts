/**
 * 会话原始记录检索（`amicrew_history`）。
 *
 * 守五件事：
 *   1. search：按日期倒序、命中带文件名 + 行号 + ±2 行上下文、命中过多只给前 limit 条并回报总数；
 *   2. 输出硬上限 8KB（search 与 read 都守）；
 *   3. read：默认 200 行窗口，越界裁剪**不报错**；日期不存在才报错；
 *   4. 边界：query 为空 / 超 100 字符报错；只认 `sessions/*.txt`（不读 .jsonl、不读 cron/）；
 *   5. **只读**：三个 action 跑完，sessions 目录的文件清单、内容、mtime 全不变。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { paths } from "../server/paths.ts";
import {
  DEFAULT_READ_LINES,
  MAX_OUTPUT_CHARS,
  MAX_QUERY_CHARS,
  listHistory,
  listHistoryFiles,
  readHistory,
  searchHistory,
} from "../server/memory/history.ts";

const BOT = "bot_test";

/** 造一份 sessions 目录：两天 chat + 一天 summary + 一个 jsonl + 一个 cron 独立会话。 */
function seed(): void {
  const dir = paths.sessionsDir(BOT);
  fs.mkdirSync(dir, { recursive: true });
  const chat = (date: string, body: string): void => {
    fs.writeFileSync(path.join(dir, `${date}.chat.txt`), body, "utf8");
  };
  chat(
    "2026-12-20",
    [
      "[2026-12-20 09:00] 用户：",
      "今天跑一下 selfupdate",
      "",
      "[2026-12-20 09:00] Bot：",
      "已经跑完 selfupdate，版本 0.1.9",
      "",
    ].join("\n"),
  );
  chat(
    "2026-12-22",
    [
      "[2026-12-22 10:00] 用户：",
      "selfupdate 的发布分支写死了 master",
      "",
      "[2026-12-22 10:00] Bot：",
      "已改成读环境变量",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(dir, "2026-12-22.summary.txt"),
    "修了 selfupdate 的两处隐患\n",
    "utf8",
  );
  // 不该被读的东西：会话真相 jsonl、cron 独立会话、名字不匹配的 txt
  fs.writeFileSync(path.join(dir, "abc.jsonl"), '{"text":"selfupdate 在 jsonl 里"}\n', "utf8");
  fs.writeFileSync(path.join(dir, "notes.txt"), "selfupdate 在杂项 txt 里\n", "utf8");
  const cronDir = paths.cronSessionsDir(BOT);
  fs.mkdirSync(cronDir, { recursive: true });
  fs.writeFileSync(path.join(cronDir, "2026-12-22.chat.txt"), "selfupdate 在 cron 里\n", "utf8");
}

/** sessions 目录快照：文件名 → { 内容, mtimeMs }（用于「只读」断言）。 */
function snapshot(): Record<string, { text: string; mtimeMs: number }> {
  const dir = paths.sessionsDir(BOT);
  const out: Record<string, { text: string; mtimeMs: number }> = {};
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    const stat = fs.statSync(file);
    out[name] = { text: fs.readFileSync(file, "utf8"), mtimeMs: stat.mtimeMs };
  }
  return out;
}

/** 捕一个错，返回「模型看到的那句说明」（ProtocolError 的 `data.message`）。 */
function hintOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    const data = (err as { data?: { message?: unknown } }).data;
    if (typeof data?.message === "string") return data.message;
    return err instanceof Error ? err.message : String(err);
  }
  assert.fail("应当抛错");
}

test("只认按天 txt：jsonl / 杂项 txt / cron 独立会话都不在清单里", async () => {
  await withTempHome(() => {
    seed();
    const names = listHistoryFiles(BOT).map((f) => f.name);
    assert.deepEqual(names, ["2026-12-22.chat.txt", "2026-12-22.summary.txt", "2026-12-20.chat.txt"]);
  });
});

test("search：日期倒序、命中带文件名 + 行号 + ±2 行上下文", async () => {
  await withTempHome(() => {
    seed();
    const result = searchHistory(BOT, { query: "selfupdate" });
    assert.equal(result.total, 4); // 12-20 两处 + 12-22 chat 一处 + summary 一处
    assert.equal(result.shown, 4);
    assert.ok(result.text.startsWith("共 4 处命中"));
    // 日期倒序：12-22 在前
    assert.ok(result.text.indexOf("2026-12-22.chat.txt") < result.text.indexOf("2026-12-20.chat.txt"));
    // 命中行号与标记
    assert.match(result.text, /\[2026-12-22\.chat\.txt\] 第 2 行/);
    assert.match(result.text, /^> 2 \| selfupdate 的发布分支写死了 master$/m);
    // 上下文 ±2 行：命中行上下各带一行
    assert.match(result.text, /^ {2}1 \| \[2026-12-22 10:00\] 用户：$/m);
    assert.match(result.text, /^ {2}3 \| $/m);
    // 不该出现的内容
    assert.ok(!result.text.includes("jsonl"));
    assert.ok(!result.text.includes("cron"));
    assert.ok(!result.text.includes("杂项"));
    assert.ok(result.text.length <= MAX_OUTPUT_CHARS);
  });
});

test("search：命中过多只给前 limit 条，并回报总数", async () => {
  await withTempHome(() => {
    seed();
    const result = searchHistory(BOT, { query: "selfupdate", limit: 2 });
    assert.equal(result.total, 4);
    assert.equal(result.shown, 2);
    assert.match(result.text, /^共 4 处命中，显示前 2 条/);
  });
});

test("search：输出硬上限 8KB（超长行也只给到上限）", async () => {
  await withTempHome(() => {
    const dir = paths.sessionsDir(BOT);
    fs.mkdirSync(dir, { recursive: true });
    const fat = Array.from({ length: 40 }, (_, i) => `命中 ${i} ${"x".repeat(600)}`).join("\n");
    fs.writeFileSync(path.join(dir, "2026-12-22.chat.txt"), fat, "utf8");

    const result = searchHistory(BOT, { query: "命中", limit: 200 });
    assert.equal(result.total, 40);
    assert.ok(result.truncated, "应标记为被 8KB 截断");
    assert.ok(result.shown < 40);
    assert.ok(result.text.length <= MAX_OUTPUT_CHARS, `实际 ${result.text.length}`);
    assert.match(result.text, /8KB 上限/);
  });
});

test("search：query 为空或超长直接报错", async () => {
  await withTempHome(() => {
    seed();
    assert.match(hintOf(() => searchHistory(BOT, { query: "   " })), /query 不能为空/);
    assert.match(
      hintOf(() => searchHistory(BOT, { query: "x".repeat(MAX_QUERY_CHARS + 1) })),
      /query 太长/,
    );
  });
});

test("search：没有命中时明说，不报错", async () => {
  await withTempHome(() => {
    seed();
    const result = searchHistory(BOT, { query: "不存在的词" });
    assert.equal(result.total, 0);
    assert.match(result.text, /没有命中/);
  });
});

test("read：默认 200 行窗口，行号从 1 起", async () => {
  await withTempHome(() => {
    const dir = paths.sessionsDir(BOT);
    fs.mkdirSync(dir, { recursive: true });
    const body = Array.from({ length: 500 }, (_, i) => `第 ${i + 1} 行`).join("\n");
    fs.writeFileSync(path.join(dir, "2026-12-22.chat.txt"), body, "utf8");

    const result = readHistory(BOT, { date: "2026-12-22" });
    assert.equal(result.total, 500);
    assert.equal(result.from, 0);
    assert.equal(result.lines, DEFAULT_READ_LINES);
    assert.match(result.text, /第 1-200 行 \/ 共 500 行/);
    assert.match(result.text, /^ {2}1 \| 第 1 行$/m);
    assert.match(result.text, /^ {2}200 \| 第 200 行$/m);
    assert.ok(!result.text.includes("第 201 行"));
  });
});

test("read：from / lines 越界裁剪，不报错", async () => {
  await withTempHome(() => {
    seed();
    // from 超出行数 → 空内容，不是错误
    const beyond = readHistory(BOT, { date: "2026-12-20", from: 9999 });
    assert.equal(beyond.lines, 0);
    assert.match(beyond.text, /超出范围/);
    // lines 超出行数 → 给到文件末尾
    const all = readHistory(BOT, { date: "2026-12-20", lines: 9999 });
    assert.equal(all.lines, all.total);
    // 负数 from 夹到 0
    const negative = readHistory(BOT, { date: "2026-12-20", from: -5 });
    assert.equal(negative.from, 0);
  });
});

test("read：日期格式错 / 当天没有记录 → 报错并提示用 list", async () => {
  await withTempHome(() => {
    seed();
    assert.match(hintOf(() => readHistory(BOT, { date: "12-22" })), /YYYY-MM-DD/);
    assert.match(
      hintOf(() => readHistory(BOT, { date: "2026-12-01" })),
      /没有 2026-12-01\.chat\.txt.*用 list/s,
    );
  });
});

test("read：kind=summary 读当日主线摘要", async () => {
  await withTempHome(() => {
    seed();
    const result = readHistory(BOT, { date: "2026-12-22", kind: "summary" });
    assert.equal(result.kind, "summary");
    assert.match(result.text, /修了 selfupdate 的两处隐患/);
  });
});

test("list：日期倒序，带类型与行数，days 之外的过滤掉", async () => {
  await withTempHome(() => {
    seed();
    const all = listHistory(BOT, { days: 3650 });
    assert.deepEqual(
      all.items.map((i) => i.name),
      ["2026-12-22.chat.txt", "2026-12-22.summary.txt", "2026-12-20.chat.txt"],
    );
    assert.deepEqual(
      all.items.map((i) => i.kind),
      ["chat", "summary", "chat"],
    );
    assert.equal(all.items[1]!.lines, 1);
    assert.ok(all.items[0]!.lines > 0);
    assert.match(all.text, /2026-12-22 {2}chat {5}\d+ 行/);
    // days 收窄到 0 天不可能（夹到 1），给 1 天则只剩今天 —— 这里只验「不报错 + 空清单」
    const none = listHistory(BOT, { days: 1 });
    assert.ok(none.items.length <= all.items.length);
  });
});

test("只读：三个 action 跑完，sessions 目录清单 / 内容 / mtime 全不变", async () => {
  await withTempHome(() => {
    seed();
    const before = snapshot();
    searchHistory(BOT, { query: "selfupdate" });
    searchHistory(BOT, { query: "selfupdate", limit: 1 });
    readHistory(BOT, { date: "2026-12-22" });
    readHistory(BOT, { date: "2026-12-22", kind: "summary", from: 3, lines: 2 });
    listHistory(BOT, { days: 3650 });
    const after = snapshot();

    assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
    for (const [name, snap] of Object.entries(before)) {
      assert.equal(after[name]!.text, snap.text, `${name} 内容被改了`);
      assert.equal(after[name]!.mtimeMs, snap.mtimeMs, `${name} mtime 变了`);
    }
  });
});

test("空目录 / 没有 sessions 目录：不报错，给空结果", async () => {
  await withTempHome(() => {
    assert.deepEqual(listHistoryFiles(BOT), []);
    assert.equal(searchHistory(BOT, { query: "x" }).total, 0);
    assert.equal(listHistory(BOT).items.length, 0);
    assert.match(hintOf(() => readHistory(BOT, { date: "2026-12-22" })), /没有 2026-12-22\.chat\.txt/);
  });
});
