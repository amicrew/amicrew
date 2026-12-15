/**
 * 会话文件名解析 + 索引枚举去重。
 *
 * 真实缺陷（线上跑出来的）：每条消息与回合在页面上**显示两遍**。
 *
 * 成因链：
 *   1. amicrew 的 sessionId 形如 `s_g9t7ciyn2oht`（**含下划线**）；
 *   2. `paths.parseSessionId` 用 `lastIndexOf("_")` 切 → 得到 `g9t7ciyn2oht`；
 *   3. `rescan()` 按错 id 建了 Map key `amy/g9t7ciyn2oht`；
 *   4. 而 bot.json 里是完整 id，`ensure("amy", "s_g9t7ciyn2oht")` 又按 `findSessionFile` 
 *      找到**同一个文件**，建了第二个 key `amy/s_g9t7ciyn2oht`；
 *   5. `message.list` 遍历 `listSessions()` → 同一个文件被遍历两次
 *      → 整份历史重复返回。
 *
 * 这里锁两层：解析必须保留完整 id；枚举必须按文件去重（防历史脏 key）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { SessionIndex } from "../server/storage/index.ts";
import { SessionFile } from "../server/storage/sessionFile.ts";
import { paths } from "../server/paths.ts";

function sessionPath(botId: string, sessionId: string): string {
  return path.join(paths.sessionsDir(botId), `2026-11-23T14-46-27-244Z_${sessionId}.jsonl`);
}

function seed(botId: string, sessionId: string, count: number): string {
  const file = sessionPath(botId, sessionId);
  const sf = new SessionFile(file);
  for (let i = 0; i < count; i++) {
    sf.append({
      id: `e_${i}`,
      type: "custom_message",
      timestamp: 1_700_000_000_000 + i * 1000,
      content: `内容 ${i}`,
      details: {
        messageId: `msg_${i}`,
        botId,
        sessionId,
        createdAt: 1_700_000_000_000 + i * 1000,
        text: `内容 ${i}`,
        source: { kind: "user" },
      },
    });
  }
  sf.close();
  return file;
}

test("parseSessionId 保留含下划线的 sessionId", () => {
  assert.equal(
    paths.parseSessionId("2026-11-23T14-46-27-244Z_s_g9t7ciyn2oht.jsonl"),
    "s_g9t7ciyn2oht",
  );
  // 不含下划线的 id 照旧
  assert.equal(paths.parseSessionId("2026-11-22T03-05-04-993Z_abc12345.jsonl"), "abc12345");
  // 非 jsonl
  assert.equal(paths.parseSessionId("notes.txt"), undefined);
});

test("同一会话文件只枚举一次（ensure 与 rescan 不会撞出两条）", async () => {
  await withTempHome(async () => {
    const file = seed("amy", "s_g9t7ciyn2oht", 3);
    const index = new SessionIndex();

    // 两条路径都走一遍：rescan（启动时）+ ensure（按 bot.json 的 sessionId 取）
    index.listSessions();
    index.query("amy", "s_g9t7ciyn2oht");

    const sessions = index.listSessions().filter((s) => s.botId === "amy");
    assert.equal(sessions.length, 1, "同一个文件不能枚举两次");
    assert.equal(sessions[0]!.sessionId, "s_g9t7ciyn2oht");
    assert.equal(sessions[0]!.file, file);
  });
});

test("错 id 也不会让同一文件重复枚举（历史遗留的脏 key）", async () => {
  await withTempHome(async () => {
    seed("amy", "s_g9t7ciyn2oht", 3);
    const index = new SessionIndex();
    // 模拟旧代码的调用方式：先按「被吃掉前缀」的 id 查一次
    index.query("amy", "g9t7ciyn2oht");
    // 再按正确 id 查一次
    index.query("amy", "s_g9t7ciyn2oht");

    const sessions = index.listSessions().filter((s) => s.botId === "amy");
    assert.equal(sessions.length, 1, "两个 key 指向同一个文件 → 只算一个会话");
  });
});

test("消息查询不重复（message.list 遍历会话列表的输入侧）", async () => {
  await withTempHome(async () => {
    seed("amy", "s_g9t7ciyn2oht", 5);
    const index = new SessionIndex();
    index.query("amy", "s_g9t7ciyn2oht");

    // 复刻 message.list 的做法：遍历 listSessions 逐个 query
    const messages = [];
    for (const s of index.listSessions().filter((x) => x.botId === "amy")) {
      const q = index.query("amy", s.sessionId, { types: ["custom_message"] });
      for (const e of q.entries) {
        const details = e.details as { messageId?: string } | undefined;
        if (details?.messageId) messages.push(details.messageId);
      }
    }
    assert.equal(messages.length, 5);
    assert.equal(new Set(messages).size, 5, "不该有重复的 messageId");
  });
});
