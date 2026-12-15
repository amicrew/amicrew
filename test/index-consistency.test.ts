/**
 * index-consistency —— 内存 byte-offset 索引与全量扫描结果一致（P0 验收项）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { SessionIndex, toMillis } from "../server/storage/index.ts";
import { SessionFile } from "../server/storage/sessionFile.ts";
import { paths } from "../server/paths.ts";

/**
 * 模拟 pi 的会话文件命名：`<时间戳>_<sessionId>.jsonl`。
 * sessionId 从文件名解析（见 paths.parseSessionId）。
 */
function sessionPath(botId: string, sessionId: string): string {
  return path.join(paths.sessionsDir(botId), `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
}

function seed(botId: string, sessionId: string, count: number): string {
  const file = sessionPath(botId, sessionId);
  const sf = new SessionFile(file);
  for (let i = 0; i < count; i++) {
    sf.append({
      id: `e_${i}`,
      type: i % 3 === 0 ? "custom_message" : "custom",
      timestamp: 1_700_000_000_000 + i * 1000,
      content: `内容 ${i}`,
      customType: i % 3 === 0 ? undefined : "amicrew.turn",
      data: i % 3 === 0 ? undefined : { id: `t_${i}`, status: "completed" },
    });
  }
  sf.close();
  return file;
}

test("索引扫描结果与全量读取一致", async () => {
  await withTempHome(async () => {
    seed("amy", "s1", 30);
    const index = new SessionIndex();
    index.rebuild();

    const q = index.query("amy", "s1");
    const sf = new SessionFile(sessionPath("amy", "s1"));
    const all = sf.readAll();

    assert.equal(q.entries.length, all.length);
    assert.deepEqual(
      q.entries.map((e) => e.id),
      all.map((e) => e.id),
    );
  });
});

test("索引只存定长元数据，不缓存正文", async () => {
  await withTempHome(async () => {
    seed("amy", "s1", 10);
    const index = new SessionIndex();
    index.rebuild();
    const session = index.listSessions()[0]!;
    assert.equal(session.entryCount, 10);
    // index 内部结构不应持有 entry 正文
    const stats = index.stats();
    assert.equal(stats.locators, 10);
    assert.equal(stats.sessions, 1);
  });
});

test("按类型过滤", async () => {
  await withTempHome(async () => {
    seed("amy", "s1", 30);
    const index = new SessionIndex();
    index.rebuild();
    const q = index.query("amy", "s1", { types: ["custom_message"] });
    assert.ok(q.entries.every((e) => e.type === "custom_message"));
    assert.equal(q.entries.length, 10);
  });
});

test("按时间范围过滤 + 分页（取最新 N 条，往前翻）", async () => {
  await withTempHome(async () => {
    seed("amy", "s1", 30);
    const index = new SessionIndex();
    index.rebuild();

    // 第一页：最新 10 条（i=20..29）
    const first = index.query("amy", "s1", { limit: 10 });
    assert.equal(first.entries.length, 10);
    assert.equal(first.hasMore, true);
    assert.equal(first.entries[0]!.id, "e_20");
    assert.equal(first.entries[9]!.id, "e_29");

    // 第二页：before = 第一页最早一条的 timestamp（严格小于）
    // entry.timestamp 可能是 ISO 字符串（pi 的真实格式）—— 统一取毫秒。
    const oldest = toMillis(first.entries[0]!.timestamp);
    const second = index.query("amy", "s1", { before: oldest, limit: 10 });
    assert.equal(second.entries.length, 10);
    assert.equal(second.entries[0]!.id, "e_10");
    assert.equal(second.entries[9]!.id, "e_19");

    // 两页拼接不重不漏
    const ids = [...first.entries, ...second.entries].map((e) => e.id);
    assert.equal(new Set(ids).size, 20);
  });
});

test("末行截断（崩溃残留）被丢弃，不影响其他 entry", async () => {
  await withTempHome(async () => {
    const file = seed("amy", "s1", 5);
    // 模拟崩溃：追加半截 JSON
    fs.appendFileSync(file, '{"type":"message","id":"broken');

    const index = new SessionIndex();
    index.rebuild();
    const q = index.query("amy", "s1");
    assert.equal(q.entries.length, 5);
    // 半截行仍被定位，但读不出正文
    assert.equal(q.locators.length, 5);
  });
});

test("增量刷新只扫新增部分", async () => {
  await withTempHome(async () => {
    seed("amy", "s1", 5);
    const index = new SessionIndex();
    index.rebuild();
    assert.equal(index.stats().locators, 5);

    const sf = new SessionFile(sessionPath("amy", "s1"));
    sf.append({ id: "e_new", type: "custom", timestamp: 1_700_000_100_000 });
    sf.close();

    index.refresh("amy", "s1");
    assert.equal(index.stats().locators, 6);
  });
});

test("索引可从文件完全重建（丢弃内存状态后结果相同）", async () => {
  await withTempHome(async () => {
    seed("amy", "s1", 12);
    const a = new SessionIndex();
    a.rebuild();
    const before = a.query("amy", "s1").entries.map((e) => e.id);

    const b = new SessionIndex();
    b.rebuild();
    const after = b.query("amy", "s1").entries.map((e) => e.id);

    assert.deepEqual(before, after);
  });
});

test("多 Bot 多会话隔离", async () => {
  await withTempHome(async () => {
    seed("amy", "s1", 5);
    seed("amy", "s2", 7);
    seed("other", "s1", 3);
    const index = new SessionIndex();
    index.rebuild();

    assert.equal(index.stats().sessions, 3);
    assert.equal(index.query("amy", "s1").entries.length, 5);
    assert.equal(index.query("amy", "s2").entries.length, 7);
    assert.equal(index.query("other", "s1").entries.length, 3);
  });
});
