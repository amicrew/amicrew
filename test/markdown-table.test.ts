/**
 * Markdown 表格宽松化 —— 模型输出的「不标准表格」要能渲染成表格。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeTables } from "../web/src/lib/markdown.ts";

test("表头粘在标题后面 → 拆成标题 + 表格", () => {
  const out = normalizeTables(
    "## 现状| 环节 | 状态 |\n|---|---|\n| 扩展本体 | 在 D |\n| 运行中 | 已加载 |",
  );
  const lines = out.split("\n");
  assert.equal(lines[0], "## 现状");
  assert.equal(lines[1], "| 环节  |  状态 |");
  assert.equal(lines[2], "|---|---|");
  assert.equal(lines.length, 5, "标题 + 表头 + 分隔行 + 2 行数据");
});

test("标准表格原样不动", () => {
  const md = "| 工具 | 作用 |\n|---|---|\n| read | 读文件 |";
  assert.equal(normalizeTables(md), md);
});

test("缺分隔行 → 补一行（列数一致且以竖线开头时）", () => {
  const out = normalizeTables("| a | b |\n| 1 | 2 |\n| 3 | 4 |");
  assert.equal(out, "| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |");
});

test("普通段落里的竖线不当表格", () => {
  const md = "用 a | b 表示区间\n不要当成表格";
  assert.equal(normalizeTables(md), md);
});

test("代码块里的竖线不动", () => {
  const md = "```\n| a | b |\n|---|---|\n```";
  assert.equal(normalizeTables(md), md);
});

test("分隔行列数与表头不一致且数据行对不上 → 不动（不猜）", () => {
  const md = "| a | b |\n|---|\n| 1 | 2 |";
  assert.equal(normalizeTables(md), md);
});

test("数据行列数与分隔行一致 → 多出来的表头前缀拆出来单独成行", () => {
  const out = normalizeTables("现状| 环节 | 状态 |\n|---|---|\n| 甲 | 乙 |");
  const lines = out.split("\n");
  assert.equal(lines[0], "现状");
  assert.equal(lines[1], "| 环节  |  状态 |");
  assert.equal(lines[2], "|---|---|");
});
