/**
 * 提示词文件读写 —— RPC（prompt.get / prompt.set）与运行时注入共用。
 *
 * 三个作用域：
 *   - `global` → ~/.amicrew/GLOBAL.md          全局提示词（所有 Bot 共用）
 *   - `user`   → ~/.amicrew/USER.md            用户画像（所有 Bot 共用）
 *   - `bot`    → ~/.amicrew/bots/<id>/AGENT.md  Bot 级提示词（仅该 Bot）
 *
 * 文件名约定：避开 pi 原生机制。
 *   - `AGENTS.md`（复数）会被 pi 原生加载成 project_context —— 所以 Bot 级用单数 `AGENT.md`；
 *   - `SYSTEM.md` 会被 pi 原生当作 custom system prompt（顶掉 preamble/tools/rules/docs）—— 所以全局用 `GLOBAL.md`；
 *   - `USER.md` pi 不认 —— 安全。
 * 这三个文件都不会被 pi 原生加载，不会与 section 注入重复。
 *
 * 全局文件**有初值**：仓库 `prompts/GLOBAL.md` 是模板，`~/.amicrew/GLOBAL.md` 缺失时
 * 复制过去 —— 否则新装用户拿到一个空页面，而模型又少了那段「amicrew 说明书在哪」的索引。
 *
 * 模板里的路径是**占位符**（`{{DOCS_DIR}}`），注入时才换成运行时算出的
 * 真实路径（`resolvePromptPlaceholders`）。文件里因此不烤死绝对路径：安装目录搬了、
 * 换了机器、用了 `AMICREW_REPO_ROOT`，提示词自己跟着走。
 * `{{DATE}}` 同理：注入时换成**当天**日期（本地时区，YYYY-MM-DD），跨零点自动跟着走。
 * 编辑器（`readPrompt`）返回的也是**原文**—— 否则用户在页面上存一次就把路径写死了。
 *
 * 内容为**空**时：文件保留（空文件），运行时不产生对应 section。
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDir, paths, writeFileAtomic } from "../paths.ts";
import { repoRoot } from "../selfupdate/repo.ts";
import { ProtocolError } from "../protocol/errors.ts";

export type PromptScope = "global" | "user" | "bot";

export const PROMPT_SCOPES: readonly PromptScope[] = ["global", "user", "bot"];

/** 该作用域是否必须带 botId。 */
export function scopeNeedsBot(scope: PromptScope): boolean {
  return scope === "bot";
}

export type PromptFile = {
  scope: PromptScope;
  botId?: string;
  /** 实际落盘路径（UI 展示给用户，便于手工改文件）。 */
  path: string;
  text: string;
};

/** 文档目录占位符：注入时才换成真实路径，文件里不烤死。 */
export const DOCS_DIR_PLACEHOLDER = "{{DOCS_DIR}}";

/** 文档目录（运行时算出来的真实路径，统一正斜杠）。 */
export function docsDir(): string {
  return path.join(repoRoot(), "docs").replace(/\\/g, "/");
}

/** 当天日期占位符：注入时才换成今天，文件里不烤死日期。 */
export const DATE_PLACEHOLDER = "{{DATE}}";

/** 今天（本地时区，YYYY-MM-DD）。参数仅供测试固定时刻。 */
export function todayDate(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** 把提示词里的占位符换成运行时路径 / 当天日期；没有占位符时原样返回。 */
export function resolvePromptPlaceholders(text: string): string {
  return text
    .replace(/\{\{DOCS_DIR\}\}/g, docsDir())
    .replace(/\{\{DATE\}\}/g, todayDate());
}

/**
 * 仓库的默认全局提示词（模板，**原文**，占位符不替换）。
 *
 * 把这段内容放文件而不是常量：用户要能在「系统提示词」页看到并维护它。
 */
export function globalPromptTemplate(): string | undefined {
  try {
    return fs.readFileSync(path.join(repoRoot(), "prompts", "GLOBAL.md"), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * 主 Bot 提示词模板（`prompts/BOTCHIEF.md`，**原文**，占位符不替换）。
 *
 * 与 GLOBAL.md 同级处理：模板在仓库的 prompts/ 目录，新装时复制到
 * `~/.amicrew/bots/<主Bot>/AGENT.md`；**已存在一律不动**（用户改过的优先）。
 */
export function primaryBotPromptTemplate(): string | undefined {
  try {
    return fs.readFileSync(path.join(repoRoot(), "prompts", "BOTCHIEF.md"), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * 老版本把文档目录的绝对路径烤进了 `~/.amicrew/GLOBAL.md`；这里改回占位符，
 * 路径交给运行时解析（安装目录搬了也不用改文件）。
 *
 * 只动「文档目录：…/docs」这一行 —— 指向别处的自定义路径原样保留。
 */
export function migrateBakedDocsDir(): void {
  let raw: string;
  try {
    raw = fs.readFileSync(paths.globalPromptFile, "utf8");
  } catch {
    return;
  }
  const next = raw.replace(
    /(文档目录[：:])[ \t]*(\S+)[ \t]*(?=\r?$)/gm,
    (line, head: string, value: string) =>
      /[\\/]docs[\\/]?$/.test(value) ? `${head}${DOCS_DIR_PLACEHOLDER}` : line,
  );
  if (next !== raw) writeFileAtomic(paths.globalPromptFile, next);
}

/** `~/.amicrew/GLOBAL.md` 不存在时用模板生成一份（已存在一律不动，只做占位符迁移）。 */
export function ensureGlobalPromptFile(): void {
  if (!fs.existsSync(paths.globalPromptFile)) {
    const template = globalPromptTemplate();
    if (template === undefined) return;
    writeFileAtomic(paths.globalPromptFile, template);
    return;
  }
  migrateBakedDocsDir();
}

/** 读文本文件；不存在或为空返回 undefined。 */
export function readTextFile(file: string): string | undefined {
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    return raw === "" ? undefined : raw;
  } catch {
    return undefined;
  }
}

/** 全局提示词（~/.amicrew/GLOBAL.md；缺失时先按模板生成；占位符已换成真实路径）。 */
export function loadGlobalPrompt(): string | undefined {
  ensureGlobalPromptFile();
  const raw = readTextFile(paths.globalPromptFile);
  return raw === undefined ? undefined : resolvePromptPlaceholders(raw);
}

/** 解析作用域对应的文件路径。scope=bot 时必须给 botId。 */
export function resolvePromptPath(scope: PromptScope, botId?: string): string {
  switch (scope) {
    case "global":
      return paths.globalPromptFile;
    case "user":
      return paths.userProfileFile;
    case "bot": {
      if (!botId) throw new ProtocolError("INVALID_ARGUMENT", "scope=bot 需要 botId");
      return paths.botPromptFile(botId);
    }
  }
}

/** 读提示词文件；不存在返回空串（不是错误）。返回**原文**（占位符不替换），存回去才不会把路径写死。 */
export function readPrompt(scope: PromptScope, botId?: string): PromptFile {
  if (scope === "global") ensureGlobalPromptFile();
  const file = resolvePromptPath(scope, botId);
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    text = "";
  }
  return {
    scope,
    ...(botId ? { botId } : {}),
    path: file,
    text,
  };
}

/**
 * 主 Bot（bot_chief）的初始提示词 —— `bots/bot_chief/AGENT.md` 缺失时按
 * `prompts/BOTCHIEF.md` 模板写入（「模板 + 缺失才复制」，与 GLOBAL.md 同级处理）。
 *
 * 放文件而不是 bot.json 字段：用户在「Bot 配置 › 提示词」页能直接看到并维护它。
 * 模板缺失时退回一句身份定位（删掉模板不该让启动失败）。
 */
export const PRIMARY_BOT_PROMPT_FALLBACK = "你是主Bot，拥有调度其他Bot的能力";

/**
 * 主 Bot 提示词文件缺失时写入初值；**已存在一律不动**（用户在页面上改过的不覆盖）。
 *
 * 幂等：每次启动 `ensurePrimary` 都会调，老安装（升级前没有 AGENT.md）也能补上。
 */
export function ensurePrimaryBotPrompt(botId: string): void {
  if (fs.existsSync(paths.botPromptFile(botId))) return;
  const template = primaryBotPromptTemplate();
  writePrompt("bot", botId, template ?? PRIMARY_BOT_PROMPT_FALLBACK);
}

/**
 * 写提示词文件（原子写）。空串 = 清空内容（保留空文件）。
 */
export function writePrompt(
  scope: PromptScope,
  botId: string | undefined,
  text: string,
): PromptFile {
  const file = resolvePromptPath(scope, botId);
  ensureDir(path.dirname(file));
  // 统一补尾换行，避免手写文件时行尾参差
  const body = text === "" ? "" : text.endsWith("\n") ? text : `${text}\n`;
  writeFileAtomic(file, body);
  return {
    scope,
    ...(botId ? { botId } : {}),
    path: file,
    text: body,
  };
}
