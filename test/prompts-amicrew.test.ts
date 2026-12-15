/**
 * 全局提示词模板（仓库根 `GLOBAL.md`）—— 「索引进提示词、正文按需读」。
 *
 * 这段文字原来是 `server/runtime/prompts.ts` 里的常量，现在搬到仓库根的文件里：
 * 用户能在「配置 › 系统提示词」页看到并维护它，而不是只能读代码。
 *
 * 校验点（这些是这套机制的**全部**保障，写少了机制就废）：
 *   1. 索引里的每个 `.md` 真实存在于 docs/（手写索引会漂移，改名/删除后必须测试报红）；
 *   2. 索引里的源码目录真实存在；
 *   3. 索引段足够小（它是每轮固定开销，膨胀了就该拆文档或改文案）；
 *   4. 正文本身也别失控（单篇过大时按需读也贵）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { globalPromptTemplate } from "../server/prompts/store.ts";
import { withTempHome } from "./helpers.ts";
import { buildPromptPlan, SECTION_GLOBAL_PROMPT } from "../server/runtime/prompts.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOCS = path.join(REPO, "docs");
const BOT = { id: "b1", name: "Amy", workspacePath: "/tmp/ws" } as const;

/** 模板本体（`{{REPO_ROOT}}` 已替换成仓库绝对路径，已 trim —— 注入的就是它）。 */
function template(): string {
  const text = globalPromptTemplate();
  assert.ok(text, "仓库根必须有 GLOBAL.md 模板");
  return text.trim();
}

/** 索引段里声明的文档目录（唯一带反斜杠/冒号的那行）。 */
function declaredDocsDir(section: string): string {
  const line = section.split("\n").find((l) => l.includes("文档目录："));
  assert.ok(line, "索引段必须给出文档目录");
  return line.slice(line.indexOf("文档目录：") + "文档目录：".length).trim();
}

/** 索引段里以 `→ xxx.md` 形式点名的文档。 */
function declaredDocs(section: string): string[] {
  return [...section.matchAll(/→\s*([A-Za-z0-9_-]+\.md)/g)].map((m) => m[1]!);
}

test("新装：模板自动落到 ~/.amicrew/GLOBAL.md，并作为 global_prompt 注入", async () => {
  await withTempHome(async (home) => {
    const { sections } = buildPromptPlan(BOT);
    const file = path.join(home, "GLOBAL.md");
    assert.ok(fs.existsSync(file), "首次拼提示词时应生成 GLOBAL.md");
    assert.equal(sections[SECTION_GLOBAL_PROMPT], template());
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
  const section = template();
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
  const section = template();
  for (const rel of ["web/src/components", "server/protocol", "server"]) {
    assert.ok(section.includes(rel), `索引应给出源码位置 ${rel}`);
    assert.ok(fs.existsSync(path.join(REPO, rel)), `${rel} 不存在`);
  }
});

test("注入的内容足够小 —— 它是每轮固定开销", () => {
  const bytes = Buffer.byteLength(template(), "utf8");
  // 与 pi 自己的 docs 段（~900B）同量级；超了就说明塞了正文
  assert.ok(bytes < 1600, `索引段 ${bytes}B，超过 1600B 上限`);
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
  const section = template();
  assert.match(section, /用户问 amicrew 自身/);
  assert.match(section, /再读源码/);
});
