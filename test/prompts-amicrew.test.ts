/**
 * 全局提示词模板（仓库 `prompts/GLOBAL.md`）—— 「索引进提示词、正文按需读」。
 *
 * 这段文字原来是 `server/runtime/prompts.ts` 里的常量，现在搬到仓库的模板文件里：
 * 用户能在「配置 › 系统提示词」页看到并维护它，而不是只能读代码。
 *
 * 校验点（这些是这套机制的**全部**保障，写少了机制就废）：
 *   1. 索引里的每个 `.md` 真实存在于 docs/（手写索引会漂移，改名/删除后必须测试报红）；
 *   2. 索引里的源码目录真实存在；
 *   3. 索引段足够小（它是每轮固定开销，膨胀了就该拆文档或改文案）；
 *      —— 注意量的是**索引段**，不是整份 GLOBAL.md：用户可以往里写完整的
 *      系统提示词（Bot 守则、输出规则……），那是他自己的地盘，不该被一个
 *      为「索引」设的上限卡住；整份文件另有一个宽松的兜底上限；
 *   4. 正文本身也别失控（单篇过大时按需读也贵）；
 *   5. 文档目录是**占位符**：文件里不烤死绝对路径，注入时才解析；
 *   6. 日期也是**占位符**：文件里不烤死某一天，注入时才是今天。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DATE_PLACEHOLDER,
  DOCS_DIR_PLACEHOLDER,
  docsDir,
  globalPromptTemplate,
  primaryBotPromptTemplate,
  resolvePromptPlaceholders,
  todayDate,
} from "../server/prompts/store.ts";
import { withTempHome } from "./helpers.ts";
import { missingBotPromptSections } from "../server/bots/promptSpec.ts";
import { buildPromptPlan, SECTION_BOT_PROMPT, SECTION_GLOBAL_PROMPT } from "../server/runtime/prompts.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOCS = path.join(REPO, "docs");
const BOT = { id: "b1", name: "Amy", workspacePath: "/tmp/ws" } as const;

/** 模板原文（占位符未替换，已 trim —— 落到 `~/.amicrew/GLOBAL.md` 的就是它）。 */
function template(): string {
  const text = globalPromptTemplate();
  assert.ok(text, "仓库 prompts/GLOBAL.md 必须存在");
  return text.trim();
}

/** 注入模型的那一份（占位符已换成运行时路径）。 */
function injected(): string {
  return resolvePromptPlaceholders(template());
}

/** 索引段里声明的文档目录（唯一带反斜杠/冒号的那行）。 */
function declaredDocsDir(section: string): string {
  const line = section.split("\n").find((l) => l.includes("文档目录："));
  assert.ok(line, "索引段必须给出文档目录");
  return line.slice(line.indexOf("文档目录：") + "文档目录：".length).trim();
}

/** 索引段里以 `xxx.md` 形式点名的文档。 */
function declaredDocs(section: string): string[] {
  return [...section.matchAll(/([A-Za-z0-9_-]+\.md)/g)].map((m) => m[1]!);
}

/** 「# 文档索引」这一段（到下一个一级标题为止）。 */
function indexSection(text: string): string {
  const start = text.indexOf("# 文档索引");
  assert.ok(start >= 0, "必须有「# 文档索引」段");
  const rest = text.slice(start);
  const next = rest.indexOf("\n# ", 1);
  return (next >= 0 ? rest.slice(0, next) : rest).trim();
}

test("新装：模板自动落到 ~/.amicrew/GLOBAL.md，并作为 global_prompt 注入", async () => {
  await withTempHome(async (home) => {
    const { sections } = buildPromptPlan(BOT);
    const file = path.join(home, "GLOBAL.md");
    assert.ok(fs.existsSync(file), "首次拼提示词时应生成 GLOBAL.md");
    assert.equal(sections[SECTION_GLOBAL_PROMPT], injected());
    // 文件里存的是原文（带占位符），不是解析后的绝对路径
    assert.equal(fs.readFileSync(file, "utf8").trim(), template());
  });
});

test("已有 GLOBAL.md 时不被模板覆盖 —— 用户的修改必须以文件为准", async () => {
  await withTempHome(async (home) => {
    fs.writeFileSync(path.join(home, "GLOBAL.md"), "我自己写的规则");
    const { sections } = buildPromptPlan(BOT);
    assert.equal(sections[SECTION_GLOBAL_PROMPT], "我自己写的规则");
    assert.equal(fs.readFileSync(path.join(home, "GLOBAL.md"), "utf8"), "我自己写的规则");
  });
});

test("索引段指向真实的 docs 目录与真实存在的文档", () => {
  const section = indexSection(injected());
  const dir = declaredDocsDir(section);
  assert.equal(
    path.resolve(dir.replace(/\//g, path.sep)),
    path.resolve(DOCS),
    "索引里的文档目录必须是本仓库 docs/",
  );
  const files = declaredDocs(section);
  assert.ok(files.length >= 4, `索引应列出全部文档，实际 ${files.length}`);
  for (const f of files) {
    assert.ok(fs.existsSync(path.join(DOCS, f)), `索引提到 ${f} 但 docs/ 里没有`);
  }
  // docs/ 里每篇都要能被索引找到，否则就是「写了没人知道」
  for (const f of fs.readdirSync(DOCS).filter((x) => x.endsWith(".md"))) {
    assert.ok(files.includes(f), `docs/${f} 没有被索引点名`);
  }
});

test("索引里提到的源码位置真实存在（兜底读码时才用得到）", () => {
  const section = indexSection(injected());
  for (const rel of ["web/src/components", "server/protocol", "server"]) {
    assert.ok(section.includes(rel), `索引应给出源码位置 ${rel}`);
    assert.ok(fs.existsSync(path.join(REPO, rel)), `${rel} 不存在`);
  }
});

test("索引段足够小 —— 它是每轮固定开销", () => {
  const bytes = Buffer.byteLength(indexSection(injected()), "utf8");
  // 与 pi 自己的 docs 段（~900B）同量级；超了就说明塞了正文
  assert.ok(bytes < 1200, `索引段 ${bytes}B，超过 1200B 上限`);
});

test("整份全局提示词有个宽松兜底 —— 它每轮都要进上下文，别失控", () => {
  const bytes = Buffer.byteLength(injected(), "utf8");
  assert.ok(bytes < 8000, `GLOBAL.md ${bytes}B，超过 8000B 上限`);
});

test("正文单篇也有上限 —— 按需读一次别就吃满上下文", () => {
  for (const f of fs.readdirSync(DOCS).filter((x) => x.endsWith(".md"))) {
    // 按 LF 计量：Windows 检出会把换行变成 CRLF（core.autocrlf），
    // 多出来的 \r 是工作区差异，不是塞进上下文的内容。
    const text = fs.readFileSync(path.join(DOCS, f), "utf8").replace(/\r\n/g, "\n");
    const bytes = Buffer.byteLength(text, "utf8");
    assert.ok(bytes < 12_000, `docs/${f} 有 ${bytes}B，超过 12000B 上限`);
  }
});

test("索引写清触发规则与「先文档、后源码」的顺序", () => {
  const section = indexSection(injected());
  assert.match(section, /用户问 amicrew 自身/);
  assert.match(section, /再读源码/);
});

test("文档目录不写死：文件里是占位符，注入时才解析", async () => {
  const raw = template();
  assert.ok(raw.includes(DOCS_DIR_PLACEHOLDER), "模板必须用占位符而不是绝对路径");
  assert.ok(!raw.includes(REPO.replace(/\\/g, "/")), "模板里不能出现仓库绝对路径");
  assert.equal(declaredDocsDir(indexSection(injected())), docsDir());

  await withTempHome(async (home) => {
    const { sections } = buildPromptPlan(BOT);
    // 落到用户目录的文件保留占位符 —— 搬安装目录 / 换机器都不用改文件
    assert.match(fs.readFileSync(path.join(home, "GLOBAL.md"), "utf8"), /\{\{DOCS_DIR\}\}/);
    assert.ok(sections[SECTION_GLOBAL_PROMPT]!.includes(docsDir()));
  });
});

test("日期不写死：文件里是占位符，注入时才是今天（YYYY-MM-DD）", async () => {
  const raw = template();
  assert.ok(raw.includes(DATE_PLACEHOLDER), "模板必须用占位符而不是具体日期");
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(raw), "模板里不能烤死某一天");
  assert.match(injected(), /今天：\d{4}-\d{2}-\d{2}/);
  assert.ok(injected().includes(todayDate()), "注入的必须是当天日期");

  await withTempHome(async (home) => {
    const { sections } = buildPromptPlan(BOT);
    const text = fs.readFileSync(path.join(home, "GLOBAL.md"), "utf8");
    assert.ok(text.includes(DATE_PLACEHOLDER), "落到用户目录的文件也必须保留占位符");
    assert.ok(!/\d{4}-\d{2}-\d{2}/.test(text));
    assert.ok(sections[SECTION_GLOBAL_PROMPT]!.includes(todayDate()));
  });
});

test("todayDate：本地时区、补零、跨月跨年", () => {
  assert.equal(todayDate(new Date(2026, 0, 5)), "2026-01-05");
  assert.equal(todayDate(new Date(2026, 11, 31)), "2026-12-31");
  assert.match(todayDate(), /^\d{4}-\d{2}-\d{2}$/);
});

test("主 Bot 提示词模板 prompts/BOTCHIEF.md：不烤死绝对路径、指向自更新技能", () => {
  const raw = primaryBotPromptTemplate();
  assert.ok(raw, "仓库 prompts/BOTCHIEF.md 必须存在");
  assert.ok(!/[A-Za-z]:[\\/]/.test(raw), "模板里不能出现 Windows 绝对路径");
  assert.ok(!raw.includes("{{REPO_ROOT}}"), "仓库位置改走环境变量，不再用占位符");
  assert.ok(raw.includes("amicrew-selfupdate"), "必须引导去读自更新技能");
  assert.ok(Buffer.byteLength(raw.replace(/\r\n/g, "\n"), "utf8") < 8000, "BOTCHIEF.md 太大");
  assert.deepEqual(missingBotPromptSections(raw), [], "主 Bot 模板也要合四章节规范");
});

test("Bot 级提示词里的占位符注入时解析（文件里保留原文）", async () => {
  await withTempHome(async (home) => {
    fs.writeFileSync(path.join(home, "GLOBAL.md"), "全局规则");
    fs.mkdirSync(path.join(home, "bots", "b1"), { recursive: true });
    fs.writeFileSync(path.join(home, "bots", "b1", "AGENT.md"), "文档：{{DOCS_DIR}} / {{DATE}}");

    const { sections } = buildPromptPlan(BOT);
    assert.ok(sections[SECTION_BOT_PROMPT]!.includes(docsDir()));
    assert.ok(sections[SECTION_BOT_PROMPT]!.includes(todayDate()));
    assert.equal(
      fs.readFileSync(path.join(home, "bots", "b1", "AGENT.md"), "utf8"),
      "文档：{{DOCS_DIR}} / {{DATE}}",
    );
  });
});

test("老文件里烤死的文档目录会被迁移成占位符；指向别处的自定义路径不动", async () => {
  await withTempHome(async (home) => {
    const file = path.join(home, "GLOBAL.md");
    // 老版本写死的样子 + 一行用户自己指向别处的目录
    fs.writeFileSync(
      file,
      ["- 文档目录：D:/old/path/docs", "- 文档目录：/my/own/notes", "其它规则"].join("\n"),
    );
    const { sections } = buildPromptPlan(BOT);
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, new RegExp(`文档目录：\\{\\{DOCS_DIR\\}\\}`));
    assert.match(text, /文档目录：\/my\/own\/notes/, "自定义路径必须原样保留");
    assert.match(text, /其它规则/);
    // 注入时占位符已解析成真实目录
    assert.ok(sections[SECTION_GLOBAL_PROMPT]!.includes(docsDir()));
    assert.ok(!sections[SECTION_GLOBAL_PROMPT]!.includes("D:/old/path/docs"));
  });
});
