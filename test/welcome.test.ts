/**
 * 首次安装的欢迎词 —— 种子回合的落盘与读回。
 *
 * 三个必须成立的性质：
 *   ① UI 读得到（`assembleTurns` 能还原出这条回合，正文就是欢迎词）；
 *   ② 不进 LLM 上下文（会话里没有 user / assistant 消息，只有 custom entry）；
 *   ③ pi 之后能正常接着写（`SessionManager.open` 打开后追加一条消息能落盘）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withTempHome } from "./helpers.ts";
import { BotRegistry } from "../server/bots/registry.ts";
import { seedWelcomeTurn, WELCOME_TEXT } from "../server/bots/welcome.ts";
import { paths } from "../server/paths.ts";
import { SessionFile } from "../server/storage/sessionFile.ts";
import { assembleTurns } from "../server/storage/turns.ts";

test("全新安装：主 Bot 的首条会话里有一条欢迎回合", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.ensurePrimary();
    const sessionId = bots.ensureSessionId(bot.id);

    assert.equal(seedWelcomeTurn(bot, sessionId), true);

    const file = paths.findSessionFile(bot.id, sessionId);
    assert.ok(file, "会话文件应已落盘");
    const turns = assembleTurns(new SessionFile(file!).readAll());
    assert.equal(turns.length, 1);
    assert.equal(turns[0]!.status, "completed");
    assert.equal(turns[0]!.answer, WELCOME_TEXT);
    assert.equal(turns[0]!.botId, bot.id);
  });
});

test("欢迎词不进 LLM 上下文（只有 custom entry，没有 user / assistant 消息）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.ensurePrimary();
    const sessionId = bots.ensureSessionId(bot.id);
    seedWelcomeTurn(bot, sessionId);

    const entries = new SessionFile(paths.findSessionFile(bot.id, sessionId)!).readAll();
    assert.equal(
      entries.filter((e) => e.type === "message").length,
      0,
      "不应有 message entry —— 首条若是 assistant，部分 provider 会直接报错",
    );
    assert.ok(entries.some((e) => e.type === "custom" && e.customType === "amicrew.turn"));
  });
});

test("pi 能接着写：打开种子会话后追加消息能落盘", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.ensurePrimary();
    const sessionId = bots.ensureSessionId(bot.id);
    seedWelcomeTurn(bot, sessionId);

    const file = paths.findSessionFile(bot.id, sessionId)!;
    const before = fs.statSync(file).size;
    const sm = SessionManager.open(file, paths.sessionsDir(bot.id), bot.workspacePath);
    sm.appendMessage({ role: "user", content: [{ type: "text", text: "你好" }] } as never);
    assert.ok(fs.statSync(file).size > before, "追加后文件应变大");

    // 追加的是真消息 → 读侧仍能还原出欢迎回合 + 新消息
    const entries = new SessionFile(file).readAll();
    assert.equal(assembleTurns(entries).length, 1);
    assert.ok(entries.some((e) => e.type === "message"));
  });
});

test("幂等：已有会话文件时不重复种", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.ensurePrimary();
    const sessionId = bots.ensureSessionId(bot.id);

    assert.equal(seedWelcomeTurn(bot, sessionId), true);
    assert.equal(seedWelcomeTurn(bot, sessionId), false);
    const dir = paths.sessionsDir(bot.id);
    assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl")).length, 1);
  });
});
