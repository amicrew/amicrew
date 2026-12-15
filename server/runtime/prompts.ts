/**
 * 系统提示词拼装。
 *
 * pi 原生 system prompt 之外，amicrew 拼四段：
 *   - `global_prompt` ← ~/.amicrew/GLOBAL.md（全局执行规则，所有 Bot 共用）
 *   - `bot_prompt`    ← 「你是「名字」…工作目录」+ ~/.amicrew/bots/<botId>/AGENT.md（Bot 级规则）
 *   - `user_profile`  ← ~/.amicrew/USER.md（用户画像，所有 Bot 共用）
 *   - `memory`        ← ~/.amicrew/bots/<botId>/MEMORY.md（长期记忆，两区 + 预算）
 *
 * 用 section 注入而不是拼进一个字符串，是为了让**只有变化的 section 失效 prompt cache**。
 *
 * 两点约定：
 *   1. 文件名避开 pi 原生机制：pi 原生只认复数 `AGENTS.md`（当 project_context 加载），
 *      且把 `<agentDir>/SYSTEM.md` 当 **custom system prompt**（会顶掉默认的
 *      preamble / tools / rules / docs 四段）。所以全局用 `GLOBAL.md`，
 *      Bot 级用单数 `AGENT.md`，都不会被 pi 原生加载、不会与下面的 section 重复。
 *   2. 段的插入顺序 = 缓存前缀顺序：越靠后越"易变"，改动时越不影响前面的段。
 *
 * 关于两条历史选择（都已改掉，写在这里免得又加回来）：
 *   - **`bot_identity` 段没有了**：身份不是一个独立概念，它就是 Bot 提示词的一部分。
 *     名字与工作目录仍然由代码补在 `bot_prompt` 段前面（模型得知道自己叫什么、在哪干活），
 *     其余身份内容写在 AGENT.md 里 —— 用户在一个地方维护，不在两个地方。
 *   - **`amicrew` 文档索引段没有了**：它原来硬编码在本文件，用户看不到也改不了。
 *     现在它作为默认内容躺在仓库根的 `GLOBAL.md` 模板里，落到 `~/.amicrew/GLOBAL.md`，
 *     在「配置 › 系统提示词」页可见可改。
 *
 * 全局提示词的注入方式有两种（settings.json 的 `globalPromptMode`，见 `PromptPlan`）：
 *   - `append`（默认）：GLOBAL.md 作为 section 追加，pi 自己的提示词保留；
 *   - `replace`：GLOBAL.md 顶掉 pi 的整段提示词 —— 此时**整段文本**交给 pi 的
 *     `systemPrompt` 覆盖，section 机制整个让位（`forceSystemPrompt` 是不透明的，
 *     pi 不会再往里拼 sections）。
 */
import type { Bot } from "../protocol/types.ts";
import {
  globalPromptMode,
  loadGlobalPrompt,
  readTextFile,
} from "../prompts/store.ts";
import { paths } from "../paths.ts";
import { loadMemoryForPrompt } from "../memory/store.ts";

export const SECTION_GLOBAL_PROMPT = "global_prompt";
export const SECTION_BOT_PROMPT = "bot_prompt";
export const SECTION_USER_PROFILE = "user_profile";
export const SECTION_MEMORY = "memory";

/**
 * 记忆段固定前缀。
 *
 * 一句话把「记忆 ≠ 指令」钉死：记忆是过去的提炼，用户此刻说的话永远优先。
 */
export const MEMORY_SECTION_PREFIX =
  "以下是历史记忆，仅供参考；与当前指令冲突时以当前指令为准。";

/** 一次回合要注入的系统提示词。 */
export type PromptPlan = {
  /** 追加模式：按顺序合并进 pi 的 sections（同名 key 覆盖）。 */
  sections: Record<string, string>;
  /** 替换模式：整段顶掉 pi 的提示词；追加模式为 undefined。 */
  systemPrompt?: string;
};

/** Bot 级提示词（~/.amicrew/bots/<botId>/AGENT.md）。 */
export function loadBotPrompt(botId: string): string | undefined {
  return readTextFile(paths.botPromptFile(botId));
}

/** 用户画像（~/.amicrew/USER.md）。 */
export function loadUserProfile(): string | undefined {
  return readTextFile(paths.userProfileFile);
}

/**
 * `bot_prompt` 段 = 名字/工作目录一行 + AGENT.md 正文。
 *
 * 这一行不能省：AGENT.md 可以是空的，模型至少得知道自己叫什么、在哪个目录干活。
 * 顺序固定成「先是谁、后规则」，与用户写 AGENT.md 的习惯一致。
 */
export function buildBotPrompt(
  bot: Pick<Bot, "id" | "name" | "workspacePath">,
): string {
  const head = `你是「${bot.name}」，一个独立工作的助手。当前工作目录：${bot.workspacePath}`;
  const agent = loadBotPrompt(bot.id);
  return agent ? `${head}\n\n${agent}` : head;
}

/** 把各段按 pi 的渲染方式拼成一整段文本（替换模式用；`preamble` 位置不加标签）。 */
function renderAsText(parts: Array<[string, string]>): string {
  return parts
    .map(([name, content], idx) => (idx === 0 ? content : `<${name}>\n${content}\n</${name}>`))
    .join("\n\n");
}

/**
 * 构建本次回合要注入的系统提示词。
 *
 * 只包含有内容的 section —— 空 section 不会浪费 token，也会污染 prompt cache。
 *
 * 顺序固定：global_prompt → bot_prompt → user_profile → memory。
 * 全局在前、Bot 级在中间、用户画像次之、记忆在末位：越稳定越靠前，缓存命中越好
 * （MEMORY.md 一天变一次，最长前缀缓存只破在末尾）。
 */
export function buildPromptPlan(
  bot: Pick<Bot, "id" | "name" | "workspacePath">,
): PromptPlan {
  const global = loadGlobalPrompt();
  const botPrompt = buildBotPrompt(bot);
  const profile = loadUserProfile();
  const memory = buildMemorySection(bot.id);

  const sections: Record<string, string> = {};
  if (global) sections[SECTION_GLOBAL_PROMPT] = global;
  sections[SECTION_BOT_PROMPT] = botPrompt;
  if (profile) sections[SECTION_USER_PROFILE] = profile;
  if (memory) sections[SECTION_MEMORY] = memory;

  if (globalPromptMode() !== "replace") return { sections };

  // 替换模式：pi 的 preamble / tools / rules / docs 全部让位。
  // 全局提示词站 preamble 的位置（不套标签），amicrew 自己的几段仍带标签 ——
  // 模型据此能分清「全局规则」和「这个 Bot 自己的规则」。
  const parts: Array<[string, string]> = [];
  if (global) parts.push([SECTION_GLOBAL_PROMPT, global]);
  parts.push([SECTION_BOT_PROMPT, botPrompt]);
  if (profile) parts.push([SECTION_USER_PROFILE, profile]);
  if (memory) parts.push([SECTION_MEMORY, memory]);
  return { sections: {}, systemPrompt: renderAsText(parts) };
}

/**
 * 记忆段 = 固定前缀 + MEMORY.md 正文（空则不产生该段）。
 *
 * 截断兜底在 `loadMemoryForPrompt`：`round(总上限 × 1.25)` 处按行截断 ——
 * 防用户手改文件绕过预算校验。
 */
function buildMemorySection(botId: string): string | undefined {
  const body = loadMemoryForPrompt(botId);
  return body ? `${MEMORY_SECTION_PREFIX}\n\n${body}` : undefined;
}
