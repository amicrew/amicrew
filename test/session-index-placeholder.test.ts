/**
 * session-index-placeholder —— 会话索引的「占位符毒化」回归测试。
 *
 * 背景：pi 不建空会话文件（`SessionManager.create()` 只在内存里建，
 * `_persist()` 要等第一条消息才落盘）。轮转（rotateSession）会在这之前
 * 把新 sessionId 写进 bot.json —— 于是存在一个真空窗：
 *
 *   1. 侧栏轮询触发 `ensure(botId, 新 sessionId)` → 文件还不存在；
 *   2. 旧实现把一个**不存在的路径**写进索引 map，占住了这个 key；
 *   3. 真文件随后落盘，`rescan()` 见 key 已存在就跳过 → 该会话永远 0 条；
 *   4. message.list / turn.get / inbox.summary 全读不到 → 页面上看不到新消息，
 *      只有重启（rebuild）才恢复。
 *
 * 这里把这条链路钉死：占位项不得入索引 map，文件落盘后必须能自动接上。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { SessionFile } from "../server/storage/sessionFile.ts";
import { paths } from "../server/paths.ts";

/** 模拟 pi 的会话文件命名：`<时间戳>_<sessionId>.jsonl`。 */
function sessionPath(botId: string, sessionId: string): string {
  return path.join(paths.sessionsDir(botId), `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
}

test("文件尚未落盘时 ensure 不占住索引 key", async () => {
  await withTempHome(async () => {
    const index = new SessionIndex();
    index.rebuild();

    // 轮转后：新 sessionId 已写进 bot.json，但文件还没落盘
    const entry = index.ensure("amy", "s_rotated");
    assert.equal(entry.placeholder, true);
    assert.equal(entry.locators.length, 0);

    // 关键：占位项**不能**进索引 map —— 否则真实文件落盘后进不来
    assert.equal(index.stats().sessions, 0);
    // 也没有幽灵会话出现在列表里
    assert.equal(index.listSessions().length, 0);
    // 查询读不到内容（而不是崩）
    assert.equal(index.query("amy", "s_rotated").entries.length, 0);
    assert.deepEqual(index.timestamps("amy", "s_rotated"), []);
  });
});

test("占位之后文件落盘 → 索引自动接上（无需重启）", async () => {
  await withTempHome(async () => {
    const index = new SessionIndex();
    index.rebuild();

    // 1) 真空窗：文件不存在，先被查询过一次
    index.ensure("amy", "s_rotated");
    index.timestamps("amy", "s_rotated");
    index.listSessions();

    // 2) pi 落盘真实文件（文件名带时间戳前缀，路径 ≠ 占位路径）
    const file = sessionPath("amy", "s_rotated");
    const sf = new SessionFile(file);
    for (let i = 0; i < 3; i++) {
      sf.append({ id: `e_${i}`, type: "custom_message", timestamp: 1_700_000_000_000 + i * 1000 });
    }
    sf.close();

    // 3) 侧栏轮询再查一次 → 必须能看到这 3 条
    const sessions = index.listSessions();
    const hit = sessions.find((s) => s.sessionId === "s_rotated");
    assert.ok(hit, "新会话必须出现在会话列表里");
    assert.equal(hit!.entryCount, 3);
    assert.equal(path.resolve(hit!.file), path.resolve(file), "必须指向真实文件，而不是占位路径");

    assert.equal(index.query("amy", "s_rotated").entries.length, 3);
    assert.equal(index.timestamps("amy", "s_rotated").length, 3);
  });
});

test("索引指向的文件消失 → 自动改指真实文件（轮转自愈）", async () => {
  await withTempHome(async () => {
    const index = new SessionIndex();
    index.rebuild();

    // 先有文件，建索引
    const file = sessionPath("amy", "s_old");
    const sf = new SessionFile(file);
    sf.append({ id: "e_0", type: "custom_message", timestamp: 1_700_000_000_000 });
    sf.close();
    index.rescan();
    assert.equal(index.query("amy", "s_old").entries.length, 1);

    // 旧文件被删，同 sessionId 的新文件出现（不同时间戳前缀）
    fs.unlinkSync(file);
    const file2 = path.join(paths.sessionsDir("amy"), `2026-01-02T00-00-00-000Z_s_old.jsonl`);
    const sf2 = new SessionFile(file2);
    sf2.append({ id: "e_1", type: "custom_message", timestamp: 1_700_000_100_000 });
    sf2.close();

    index.refresh("amy", "s_old");
    const q = index.query("amy", "s_old");
    assert.equal(q.entries.length, 1);
    assert.equal(q.entries[0]!.id, "e_1");
  });
});

test("rescan 遇到路径不一致时重新索引（而不是跳过）", async () => {
  await withTempHome(async () => {
    const index = new SessionIndex();
    index.rebuild();

    // 手动塞一条「路径不对」的索引项（模拟历史遗留的脏状态）
    const bogus = path.join(paths.sessionsDir("amy"), "s_x.jsonl");
    index.ensure("amy", "s_x");
    // 真实文件用的是带时间戳前缀的名字
    const real = path.join(paths.sessionsDir("amy"), `2026-01-01T00-00-00-000Z_s_x.jsonl`);
    const sf = new SessionFile(real);
    sf.append({ id: "e_0", type: "custom_message", timestamp: 1_700_000_000_000 });
    sf.close();

    index.rescan();
    const hit = index.listSessions().find((s) => s.sessionId === "s_x");
    assert.ok(hit);
    assert.equal(path.resolve(hit!.file), path.resolve(real));
    assert.equal(hit!.entryCount, 1);
    assert.ok(!fs.existsSync(bogus));
  });
});
