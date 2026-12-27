/**
 * prompts —— 系统提示词拼装。
 *
 * 覆盖：文件位置、段顺序、空文件不产生 section、bot 级文件按 botId 隔离、
 * 身份并入 bot_prompt、请求前摘掉 pi 的 preamble / docs / cwd。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "./helpers.ts";
import {
  AMICREW_PREAMBLE,
  buildPromptPlan,
  trimPiSystemPrompt,
  SECTION_BOT_PROMPT,
  SECTION_BOTS,
  SECTION_GLOBAL_PROMPT,
  SECTION_USER_PROFILE,
} from "../server/runtime/prompts.ts";
import { paths } from "../server/paths.ts";

const BOT = { id: "b1", name: "Amy", workspacePath: "/tmp/ws" } as const;

/** 写 settings.json（全局配置）。 */
function writeSettings(home: string, value: unknown): void {
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify(value));
}

test("有内容的段按固定顺序注入", async () => {
  await withTempHome(async (home) => {
    fs.writeFileSync(path.join(home, "GLOBAL.md"), "全局规则");
    fs.writeFileSync(path.join(home, "USER.md"), "用户画像");
    fs.mkdirSync(path.join(home, "bots", "b1"), { recursive: true });
    fs.writeFileSync(path.join(home, "bots", "b1", "AGENT.md"), "Bot 规则");

    const { sections } = buildPromptPlan(BOT);
    assert.deepEqual(Object.keys(sections), [
      SECTION_GLOBAL_PROMPT,
      SECTION_BOT_PROMPT,
      SECTION_USER_PROFILE,
    ]);
    assert.equal(sections[SECTION_GLOBAL_PROMPT], "全局规则");
    assert.equal(sections[SECTION_USER_PROFILE], "用户画像");
    // 身份不再单独成段：名字 + 工作目录由代码补在 bot_prompt 段前面
    assert.match(sections[SECTION_BOT_PROMPT]!, /^你是「Amy」/);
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

test("bots 段：列出其他 Bot、排除自己，顺序在 global 与 bot 之间", async () => {
  await withTempHome(async (home) => {
    fs.writeFileSync(path.join(home, "GLOBAL.md"), "全局规则");
    const mk = (b: {
      id: string;
      name: string;
      tag?: string;
      description?: string;
    }) =>
      ({
        ...b,
        isPrimary: false,
        workspacePath: `/tmp/${b.id}`,
        skillIds: [],
        mcpIds: [],
        cronTaskIds: [],
        status: "idle" as const,
      });
    const bots = [
      mk({ id: "b1", name: "Amy", tag: "主 bot" }),
      mk({ id: "b2", name: "小明", tag: "巡检", description: "构建巡检" }),
      mk({ id: "b3", name: "小红", tag: "八卦" }),
      mk({ id: "b4", name: "小刚" }),
    ];
    const { sections } = buildPromptPlan(BOT, { bots });
    assert.deepEqual(Object.keys(sections), [
      SECTION_GLOBAL_PROMPT,
      SECTION_BOTS,
      SECTION_BOT_PROMPT,
    ]);
    const text = sections[SECTION_BOTS]!;
    // 排除自己
    assert.ok(!text.includes("b1 "));
    assert.ok(text.includes("amicrew_bot（action=prompt）"));
    // description 优先
    assert.match(text, /- b2 小明（巡检）：构建巡检$/m);
    // description 为空回退 tag
    assert.match(text, /- b3 小红（八卦）：八卦$/m);
    // 两者都空只写 id 与名称
    assert.match(text, /- b4 小刚$/m);
  });
});

test("bots 段：只有自己时不产生该段", async () => {
  await withTempHome(async () => {
    const { sections } = buildPromptPlan(BOT, {
      bots: [
        {
          id: "b1",
          name: "Amy",
          isPrimary: true,
          workspacePath: "/tmp/ws",
          skillIds: [],
          mcpIds: [],
          cronTaskIds: [],
          status: "idle",
        },
      ],
    });
    assert.equal(sections[SECTION_BOTS], undefined);
    // 不传 opts.bots 同样没有该段
    assert.equal(buildPromptPlan(BOT).sections[SECTION_BOTS], undefined);
  });
});

test("bots 段：普通 Bot（canDispatch=false）引导语只引导去查，不引导派活", async () => {
  await withTempHome(async () => {
    const bots = [
      { id: "b1", name: "Amy", workspacePath: "/tmp/ws" },
      { id: "b2", name: "小明", tag: "巡检", workspacePath: "/tmp/ws" },
    ] as never;
    const admin = buildPromptPlan(BOT, { bots }).sections[SECTION_BOTS]!;
    assert.match(admin, /action=prompt/);
    const worker = buildPromptPlan(BOT, { bots, canDispatch: false }).sections[SECTION_BOTS]!;
    assert.match(worker, /action=get \/ status/);
    assert.doesNotMatch(worker, /action=prompt/);
    // 清单本身照常列出
    assert.match(worker, /- b2 小明/);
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
    assert.ok(sections[SECTION_BOT_PROMPT]!.includes("Amy"));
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

test("注入方式只有一种：老 settings 里的 replace 不再起作用", async () => {
  await withTempHome(async (home) => {
    // 老安装的 settings.json 可能还留着 `globalPromptMode: "replace"` —— 忽略它，
    // 不能因此退回「整段顶掉 pi 提示词」的老行为。
    writeSettings(home, { globalPromptMode: "replace" });
    fs.writeFileSync(path.join(home, "GLOBAL.md"), "全局规则");
    const plan = buildPromptPlan(BOT);
    assert.equal(plan.sections[SECTION_GLOBAL_PROMPT], "全局规则");
  });
});

test("settings 里其它键不影响注入", async () => {
  await withTempHome(async (home) => {
    writeSettings(home, { defaultThinkingLevel: "high" });
    fs.writeFileSync(path.join(home, "GLOBAL.md"), "全局规则");
    const plan = buildPromptPlan(BOT);
    assert.equal(plan.sections[SECTION_GLOBAL_PROMPT], "全局规则");
  });
});

// ── 请求前摘掉 pi 的 preamble / docs / cwd ──────────────────

test("头部 system 消息：换开场白、删 docs / cwd，tools / rules / skills 与工具声明保留", () => {
  const head = {
    role: "system",
    content: "",
    toolsAdded: [{ name: "read" }],
    sections: {
      preamble: "You are a coding assistant running inside pi, a coding agent harness.",
      tools: "<tools>\n- read: …\n</tools>",
      rules: "<rules>\n- Be concise\n</rules>",
      docs: "<docs>\nPi documentation…\n</docs>",
      skills: "<skills>\n…\n</skills>",
      cwd: "<cwd>\nC:/ws\n</cwd>",
      global_prompt: "<global_prompt>\n全局规则\n</global_prompt>",
    },
  };
  trimPiSystemPrompt([head]);

  assert.deepEqual(Object.keys(head.sections), [
    "preamble",
    "tools",
    "rules",
    "skills",
    "global_prompt",
  ]);
  assert.equal(head.sections.preamble, AMICREW_PREAMBLE);
  assert.equal(head.sections.tools, "<tools>\n- read: …\n</tools>");
  assert.equal(head.sections.rules, "<rules>\n- Be concise\n</rules>");
  assert.equal(head.sections.skills, "<skills>\n…\n</skills>");
  // 头部消息本身不能丢 —— 工具声明（toolsAdded）挂在它身上
  assert.deepEqual(head.toolsAdded, [{ name: "read" }]);
});

test("补丁消息：pi 中途 diff 出来的 preamble / docs / cwd 也要摘掉", () => {
  const head = { role: "system", content: "", sections: { preamble: "pi", tools: "t" } };
  const patch = {
    role: "system",
    content: "",
    sections: { preamble: "pi", docs: null, cwd: "<cwd>\nC:/ws\n</cwd>" },
  };
  trimPiSystemPrompt([head, patch]);

  // 补丁里这三段整键删掉 —— 不留「Removed/Updated system prompt section」噪音
  assert.deepEqual(patch.sections, {});
  // 补丁不是头部消息：不注入我们的开场白（头部已经有了）
  assert.equal(head.sections.preamble, AMICREW_PREAMBLE);
});

test("非 system 消息、强制整段提示词（无 sections）都不动", () => {
  const user = { role: "user", content: "hi", sections: { preamble: "x" } };
  const forced = { role: "system", content: "整段提示词" };
  const messages = [forced, user];
  trimPiSystemPrompt(messages);

  assert.equal(forced.content, "整段提示词");
  assert.equal("sections" in forced, false);
  assert.deepEqual(user.sections, { preamble: "x" });
});
