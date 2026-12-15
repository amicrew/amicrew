/**
 * prompts —— 系统提示词拼装。
 *
 * 覆盖：文件位置、段顺序、空文件不产生 section、bot 级文件按 botId 隔离、
 * 身份并入 bot_prompt、全局提示词的追加 / 替换两种注入方式。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import {
  buildPromptPlan,
  SECTION_BOT_PROMPT,
  SECTION_GLOBAL_PROMPT,
  SECTION_USER_PROFILE,
} from "../server/runtime/prompts.ts";
import { paths } from "../server/paths.ts";

const BOT = { id: "b1", name: "Leo", workspacePath: "/tmp/ws" } as const;

/** 写 settings.json（注入方式在全局配置里）。 */
function writeSettings(home: string, value: unknown): void {
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify(value));
}

test("有内容的段按固定顺序注入", async () => {
  await withTempHome(async (home) => {
    fs.writeFileSync(path.join(home, "GLOBAL.md"), "全局规则");
    fs.writeFileSync(path.join(home, "USER.md"), "用户画像");
    fs.mkdirSync(path.join(home, "bots", "b1"), { recursive: true });
    fs.writeFileSync(path.join(home, "bots", "b1", "AGENT.md"), "Bot 规则");

    const { sections, systemPrompt } = buildPromptPlan(BOT);
    assert.equal(systemPrompt, undefined, "默认是追加模式");
    assert.deepEqual(Object.keys(sections), [
      SECTION_GLOBAL_PROMPT,
      SECTION_BOT_PROMPT,
      SECTION_USER_PROFILE,
    ]);
    assert.equal(sections[SECTION_GLOBAL_PROMPT], "全局规则");
    assert.equal(sections[SECTION_USER_PROFILE], "用户画像");
    // 身份不再单独成段：名字 + 工作目录由代码补在 bot_prompt 段前面
    assert.match(sections[SECTION_BOT_PROMPT]!, /^你是「Leo」/);
    assert.match(sections[SECTION_BOT_PROMPT]!, /\/tmp\/ws/);
    assert.match(sections[SECTION_BOT_PROMPT]!, /Bot 规则$/);
  });
});

test("bot 级提示词只属于对应 bot", async () => {
  await withTempHome(async (home) => {
    fs.mkdirSync(path.join(home, "bots", "b1"), { recursive: true });
    fs.writeFileSync(path.join(home, "bots", "b1", "AGENT.md"), "只给 b1");
    fs.mkdirSync(path.join(home, "bots", "b2"), { recursive: true });
    fs.writeFileSync(path.join(home, "bots", "b2", "AGENT.md"), "只给 b2");

    assert.match(buildPromptPlan(BOT).sections[SECTION_BOT_PROMPT]!, /只给 b1$/);
    assert.match(
      buildPromptPlan({ ...BOT, id: "b2" }).sections[SECTION_BOT_PROMPT]!,
      /只给 b2$/,
    );
  });
});

test("缺失或空文件不产生 section；bot_prompt 恒在（名称兜底）", async () => {
  await withTempHome(async (home) => {
    fs.mkdirSync(path.join(home, "bots", "b1"), { recursive: true });
    fs.writeFileSync(path.join(home, "bots", "b1", "AGENT.md"), "   \n");
    // 空的全局提示词文件（不写它的话会被模板播种，那就不算「空」了）
    fs.writeFileSync(path.join(home, "GLOBAL.md"), "");

    const { sections } = buildPromptPlan(BOT);
    assert.equal(sections[SECTION_GLOBAL_PROMPT], undefined);
    assert.equal(sections[SECTION_USER_PROFILE], undefined);
    // AGENT.md 空也要有名称 —— 模型至少得知道自己是谁、在哪个目录
    assert.ok(sections[SECTION_BOT_PROMPT]!.includes("Leo"));
  });
});

test("全局提示词文件位置固定；缺失时按仓库模板生成", async () => {
  await withTempHome(async (home) => {
    assert.equal(paths.globalPromptFile, path.join(home, "GLOBAL.md"));
    assert.equal(paths.botPromptFile("b1"), path.join(home, "bots", "b1", "AGENT.md"));
    assert.equal(paths.userProfileFile, path.join(home, "USER.md"));

    // 新装：buildPromptPlan 顺手把模板铺成 ~/.amicrew/GLOBAL.md
    const { sections } = buildPromptPlan(BOT);
    assert.ok(fs.existsSync(paths.globalPromptFile), "缺失时应按模板生成");
    assert.match(sections[SECTION_GLOBAL_PROMPT] ?? "", /用户问 amicrew 自身/);
  });
});

test("替换模式：整段 systemPrompt 覆盖，不再有 sections", async () => {
  await withTempHome(async (home) => {
    writeSettings(home, { globalPromptMode: "replace" });
    fs.writeFileSync(path.join(home, "GLOBAL.md"), "全局规则");
    fs.writeFileSync(path.join(home, "USER.md"), "用户画像");
    fs.mkdirSync(path.join(home, "bots", "b1"), { recursive: true });
    fs.writeFileSync(path.join(home, "bots", "b1", "AGENT.md"), "Bot 规则");

    const plan = buildPromptPlan(BOT);
    assert.deepEqual(plan.sections, {}, "替换模式不注入 section");
    const text = plan.systemPrompt;
    assert.ok(text, "替换模式必须给出整段提示词");
    // 全局提示词站 preamble 位置（不套标签），amicrew 自己的段带标签
    assert.ok(text.startsWith("全局规则"), "全局提示词应在最前且不加标签");
    assert.ok(!text.includes("<global_prompt>"), "preamble 位置不加标签");
    assert.match(text, /<bot_prompt>\s*[\s\S]*Bot 规则[\s\S]*<\/bot_prompt>/);
    assert.match(text, /<user_profile>\s*用户画像\s*<\/user_profile>/);
  });
});

test("追加模式不受 settings 里其它键影响", async () => {
  await withTempHome(async (home) => {
    writeSettings(home, { defaultThinkingLevel: "high", globalPromptMode: "append" });
    fs.writeFileSync(path.join(home, "GLOBAL.md"), "全局规则");
    const plan = buildPromptPlan(BOT);
    assert.equal(plan.systemPrompt, undefined);
    assert.equal(plan.sections[SECTION_GLOBAL_PROMPT], "全局规则");
  });
});
