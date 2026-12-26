/**
 * bot-crud —— Bot 增删改查、主 Bot 不可删、软删除。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { withTempHome } from "./helpers.ts";
import { BotRegistry, PRIMARY_BOT_ID } from "../server/bots/registry.ts";
import { ProtocolError } from "../server/protocol/errors.ts";
import { paths } from "../server/paths.ts";
import {
  ensurePrimaryBotPrompt,
  PRIMARY_BOT_PROMPT,
} from "../server/prompts/store.ts";

test("创建 Bot 后落盘并可读回", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.create({ name: "Tester", workspacePath: "/tmp/ws" });

    assert.ok(fs.existsSync(paths.botConfigFile(bot.id)));
    assert.equal(bots.get(bot.id).name, "Tester");
    assert.equal(bots.get(bot.id).workspacePath, "/tmp/ws");
    assert.equal(bots.get(bot.id).isPrimary, false);
  });
});

test("创建时建立配套目录", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.create({ name: "Tester", workspacePath: "/tmp/ws" });
    assert.ok(fs.existsSync(paths.sessionsDir(bot.id)));
    assert.ok(fs.existsSync(paths.botSkillsDir(bot.id)));
    // blobs 不再在创建时建 —— 首次上传附件时由 writeFileAtomic 按需建
    assert.equal(fs.existsSync(paths.blobsDir(bot.id)), false);
  });
});

test("bot.json 含项目约定的软删除字段", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.create({ name: "Tester", workspacePath: "/tmp/ws" });
    const raw = JSON.parse(fs.readFileSync(paths.botConfigFile(bot.id), "utf8"));
    assert.equal(typeof raw.id, "string");
    assert.equal(typeof raw.created_at, "number");
    assert.equal(typeof raw.modified_at, "number");
    assert.equal(raw.is_del, false);
  });
});

test("update 是 patch 语义，未传的字段不变", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.create({ name: "Tester", workspacePath: "/tmp/ws", description: "测试用" });
    const createdAt = JSON.parse(fs.readFileSync(paths.botConfigFile(bot.id), "utf8")).created_at;
    const updated = bots.update(bot.id, { name: "Renamed" });

    assert.equal(updated.name, "Renamed");
    assert.equal(updated.description, "测试用");
    assert.equal(updated.workspacePath, "/tmp/ws");
    // patch 不得改创建时间
    const raw = JSON.parse(fs.readFileSync(paths.botConfigFile(bot.id), "utf8"));
    assert.equal(raw.created_at, createdAt);
    assert.ok(raw.modified_at >= createdAt);
  });
});

test("删除是软删除：文件仍在，is_del=true，且不再列出", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.create({ name: "Tester", workspacePath: "/tmp/ws" });
    bots.delete(bot.id);

    assert.ok(fs.existsSync(paths.botConfigFile(bot.id)), "软删除不应删文件");
    const raw = JSON.parse(fs.readFileSync(paths.botConfigFile(bot.id), "utf8"));
    assert.equal(raw.is_del, true);

    assert.equal(bots.list().length, 0);
    assert.throws(() => bots.get(bot.id), (err: unknown) => {
      assert.ok(err instanceof ProtocolError);
      assert.equal(err.code, "NOT_FOUND");
      return true;
    });
  });
});

test("主 Bot 不可删除 → PRIMARY_BOT_IMMUTABLE", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    bots.ensurePrimary("/tmp/ws");

    assert.throws(() => bots.delete(PRIMARY_BOT_ID), (err: unknown) => {
      assert.ok(err instanceof ProtocolError);
      assert.equal(err.code, "PRIMARY_BOT_IMMUTABLE");
      return true;
    });
  });
});

test("ensurePrimary 给主 Bot 写入初始提示词", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    bots.ensurePrimary("/tmp/ws");
    assert.equal(
      fs.readFileSync(paths.botPromptFile(PRIMARY_BOT_ID), "utf8"),
      `${PRIMARY_BOT_PROMPT}\n`,
    );
  });
});

test("主 Bot 提示词已存在时不覆盖（用户在页面上改过的不动）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    bots.ensurePrimary("/tmp/ws");
    fs.writeFileSync(paths.botPromptFile(PRIMARY_BOT_ID), "我自己写的职责\n");

    bots.ensurePrimary("/tmp/ws");
    assert.equal(
      fs.readFileSync(paths.botPromptFile(PRIMARY_BOT_ID), "utf8"),
      "我自己写的职责\n",
    );
  });
});

test("老安装升级：主 Bot 已存在但没有 AGENT.md 时补上", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    bots.ensurePrimary("/tmp/ws");
    fs.rmSync(paths.botPromptFile(PRIMARY_BOT_ID));

    bots.ensurePrimary("/tmp/ws");
    assert.equal(
      fs.readFileSync(paths.botPromptFile(PRIMARY_BOT_ID), "utf8"),
      `${PRIMARY_BOT_PROMPT}\n`,
    );
  });
});

test("ensurePrimary 幂等", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const a = bots.ensurePrimary("/tmp/ws");
    const b = bots.ensurePrimary("/tmp/other");
    assert.equal(a.id, b.id);
    assert.equal(a.isPrimary, true);
    assert.equal(bots.list().length, 1);
  });
});

test("list 把主 Bot 排在前面", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    bots.ensurePrimary("/tmp/ws");
    bots.create({ name: "Zeta", workspacePath: "/tmp/z" });
    bots.create({ name: "Alpha", workspacePath: "/tmp/a" });

    const list = bots.list();
    assert.equal(list.length, 3);
    assert.equal(list[0]!.id, PRIMARY_BOT_ID);
    assert.equal(list[0]!.isPrimary, true);
  });
});

test("重复 id 抛 CONFLICT", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    bots.create({ name: "Tester", workspacePath: "/tmp/ws", id: "dup" });
    assert.throws(
      () => bots.create({ name: "Again", workspacePath: "/tmp/ws", id: "dup" }),
      (err: unknown) => {
        assert.ok(err instanceof ProtocolError);
        assert.equal(err.code, "CONFLICT");
        return true;
      },
    );
  });
});

test("来源标注格式可持久化", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.create({ name: "Tester", workspacePath: "/tmp/ws" });
    bots.update(bot.id, {}, { channelSourceLabel: "[飞书 · {sender}]" });
    assert.equal(bots.getExtra(bot.id).channelSourceLabel, "[飞书 · {sender}]");
  });
});
