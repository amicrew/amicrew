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
 * 全局文件**有初值**：仓库根的 `GLOBAL.md` 是模板，`~/.amicrew/GLOBAL.md` 缺失时
 * 复制过去（`{{REPO_ROOT}}` → 仓库路径）—— 否则新装用户拿到一个空页面，
 * 而模型又少了那段「amicrew 说明书在哪」的索引。
 *
 * 内容为**空**时：文件保留（空文件），运行时不产生对应 section。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDir, paths, writeFileAtomic } from "../paths.ts";
import { ProtocolError } from "../protocol/errors.ts";
import {
  readGlobalSettings,
  writeGlobalPromptMode,
  type GlobalPromptMode,
} from "../settings.ts";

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
  /** 仅 `global`：注入方式（文件在 GLOBAL.md，模式在 settings.json）。 */
  mode?: GlobalPromptMode;
};

/** 仓库根：本文件位于 `<repo>/server/prompts/store.ts`。 */
function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

/**
 * 仓库根的默认全局提示词（模板）。
 *
 * 把这段内容放文件而不是常量：用户要能在「系统提示词」页看到并维护它。
 * `{{REPO_ROOT}}` 是唯一占位符 —— 模板里写不出运行时才知道的绝对路径。
 */
export function globalPromptTemplate(): string | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(repoRoot(), "GLOBAL.md"), "utf8");
  } catch {
    return undefined;
  }
  return raw.replace(/\{\{REPO_ROOT\}\}/g, repoRoot().replace(/\\/g, "/"));
}

/** `~/.amicrew/GLOBAL.md` 不存在时用模板生成一份（已存在一律不动）。 */
export function ensureGlobalPromptFile(): void {
  if (fs.existsSync(paths.globalPromptFile)) return;
  const template = globalPromptTemplate();
  if (template === undefined) return;
  writeFileAtomic(paths.globalPromptFile, template);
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

/** 全局提示词（~/.amicrew/GLOBAL.md；缺失时先按模板生成）。 */
export function loadGlobalPrompt(): string | undefined {
  ensureGlobalPromptFile();
  return readTextFile(paths.globalPromptFile);
}

/** 全局提示词的注入方式（settings.json；缺省 `append`）。 */
export function globalPromptMode(): GlobalPromptMode {
  return readGlobalSettings().globalPromptMode ?? "append";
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

/** 读提示词文件；不存在返回空串（不是错误）。 */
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
    ...(scope === "global" ? { mode: globalPromptMode() } : {}),
  };
}

/**
 * 写提示词文件（原子写）。空串 = 清空内容（保留空文件）。
 *
 * 全局作用域可以顺带改注入方式（`mode`）—— 模式和正文同一次保存，
 * 免得 UI 上出现「文案存了、开关没存」的中间态。
 */
export function writePrompt(
  scope: PromptScope,
  botId: string | undefined,
  text: string,
  mode?: GlobalPromptMode,
): PromptFile {
  if (scope === "global" && mode !== undefined) writeGlobalPromptMode(mode);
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
    ...(scope === "global" ? { mode: globalPromptMode() } : {}),
  };
}
