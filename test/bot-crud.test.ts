/**
 * bot-crud —— Bot 增删改查、主 Bot 不可删、软删除。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import { BotRegistry, PRIMARY_BOT_ID } from "../server/bots/registry.ts";
import { ProtocolError } from "../server/protocol/errors.ts";
import { paths } from "../server/paths.ts";
import {
  ensurePrimaryBotPrompt,
  PRIMARY_BOT_PROMPT_FALLBACK,
  primaryBotPromptTemplate,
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

test("update 传空串 = 清掉标签 / 描述（落盘不留空串）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.create({
      name: "Tester",
      workspacePath: "/tmp/ws",
      description: "测试用",
      tag: "测试",
    });
    const updated = bots.update(bot.id, { tag: "", description: "" });
    assert.equal(updated.tag, undefined);
    assert.equal(updated.description, undefined);
    const raw = JSON.parse(fs.readFileSync(paths.botConfigFile(bot.id), "utf8")) as {
      tag?: string;
      description?: string;
    };
    assert.equal(raw.tag, undefined);
    assert.equal(raw.description, undefined);
  });
});

test("create 传空串 avatar / tag / description 不落空字段", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const bot = bots.create({ name: "Tester", workspacePath: "/tmp/ws", avatar: "", tag: "", description: "" });
    assert.equal(bot.avatar, undefined);
    assert.equal(bot.tag, undefined);
    assert.equal(bot.description, undefined);
    const raw = JSON.parse(fs.readFileSync(paths.botConfigFile(bot.id), "utf8")) as Record<string, unknown>;
    assert.equal("avatar" in raw, false);
    assert.equal("tag" in raw, false);
    assert.equal("description" in raw, false);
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

test("ensurePrimary 给主 Bot 写入初始提示词（按仓库 prompts/BOTCHIEF.md 模板）", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    bots.ensurePrimary("/tmp/ws");
    const template = primaryBotPromptTemplate();
    assert.ok(template, "仓库 prompts/BOTCHIEF.md 必须存在");
    assert.equal(fs.readFileSync(paths.botPromptFile(PRIMARY_BOT_ID), "utf8").trim(), template.trim());
  });
});

test("主 Bot 首次创建带名称 / 头像 / 描述、不带标签", async () => {
  await withTempHome(async () => {
    const bots = new BotRegistry();
    const primary = bots.ensurePrimary("/tmp/ws");
    assert.equal(primary.name, "Amy");
    assert.equal(primary.avatar, "sunny");
    assert.equal(primary.description, "AmiCrew的主Bot，拥有管理其他Bot的能力，也拥有改进AmiCrew的能力。");
    assert.equal(primary.tag, undefined, "主 Bot 初始化不带标签");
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
    const template = primaryBotPromptTemplate()!;
    assert.equal(
      fs.readFileSync(paths.botPromptFile(PRIMARY_BOT_ID), "utf8").trim(),
      template.trim(),
    );
  });
});

test("模板缺失时退回一句身份定位（删掉模板不该让启动失败）", async () => {
  await withTempHome(async () => {
    const prev = process.env.AMICREW_REPO_ROOT;
    process.env.AMICREW_REPO_ROOT = os.tmpdir();
    try {
      ensurePrimaryBotPrompt("bot_x");
      assert.equal(
        fs.readFileSync(paths.botPromptFile("bot_x"), "utf8"),
        `${PRIMARY_BOT_PROMPT_FALLBACK}\n`,
      );
    } finally {
      if (prev === undefined) delete process.env.AMICREW_REPO_ROOT;
      else process.env.AMICREW_REPO_ROOT = prev;
    }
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

test("ensurePrimary 初始化主 Bot 专属技能（不落全局、其他 Bot 看不到）", async () => {
  await withTempHome(async (home) => {
    const bots = new BotRegistry();
    bots.ensurePrimary("/tmp/ws");
    const primarySkill = path.join(home, "bots", PRIMARY_BOT_ID, "skills", "amicrew-selfupdate", "SKILL.md");
    assert.ok(fs.existsSync(primarySkill), "主 Bot 应拿到 amicrew-selfupdate 技能");
    assert.ok(!fs.existsSync(path.join(home, "skills", "amicrew-selfupdate")), "不能落到全局技能目录");
    const other = bots.create({ name: "Tester", workspacePath: "/tmp/ws2" });
    assert.ok(
      !fs.existsSync(path.join(home, "bots", other.id, "skills", "amicrew-selfupdate")),
      "其他 Bot 不应拿到主 Bot 专属技能",
    );
  });
});

test("主 Bot 专属技能已存在时不覆盖（用户改过的版本优先）", async () => {
  await withTempHome(async (home) => {
    const bots = new BotRegistry();
    bots.ensurePrimary("/tmp/ws");
    const file = path.join(home, "bots", PRIMARY_BOT_ID, "skills", "amicrew-selfupdate", "SKILL.md");
    fs.writeFileSync(file, "我自己改过的技能\n");
    bots.ensurePrimary("/tmp/ws");
    assert.equal(fs.readFileSync(file, "utf8"), "我自己改过的技能\n");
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
