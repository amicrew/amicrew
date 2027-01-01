/**
 * 系统提示词拼装。
 *
 * pi 原生 system prompt 之外，amicrew 拼五段：
 *   - `global_prompt` ← ~/.amicrew/GLOBAL.md（全局执行规则，所有 Bot 共用）
 *   - `bots`          ← 本机其他 Bot 清单（id / 名称 / 职责描述），让模型知道能派活给谁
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
 *     现在它作为默认内容躺在仓库的 `prompts/GLOBAL.md` 模板里，落到 `~/.amicrew/GLOBAL.md`，
 *     在「配置 › 系统提示词」页可见可改。
 *
 * 注入方式只有一种（历史上的「追加 / 替换」开关已删）：GLOBAL.md 作为 section 追加，
 * pi 的工具清单 / 规则 / 技能段保留；pi 的 `preamble` / `docs` / `cwd` 三段在**发请求前**
 * 摘掉，开场白换成 amicrew 自己的（见 {@link trimPiSystemPrompt}）。
 */
import type { Bot } from "../protocol/types.ts";
import { loadGlobalPrompt, readTextFile, resolvePromptPlaceholders } from "../prompts/store.ts";
import { paths } from "../paths.ts";
import { loadMemoryForPrompt } from "../memory/store.ts";

export const SECTION_GLOBAL_PROMPT = "global_prompt";
export const SECTION_BOTS = "bots";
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

/**
 * 记忆段末尾的固定提示：MEMORY.md 只有提炼后的主线，细节在按天导出的原始记录里。
 */
export const MEMORY_SECTION_HINT = "需要更早的细节时用 amicrew_history 查原始记录。";

/** 一次回合要注入的系统提示词。 */
export type PromptPlan = {
  /** 按顺序合并进 pi 的 sections（同名 key 覆盖）。 */
  sections: Record<string, string>;
};

/**
 * amicrew 自己的开场白 —— 顶掉 pi 那句「You are a coding assistant running inside pi…」。
 *
 * 英文是刻意的：开场白是给模型的身份锚点，英文在各家模型上最稳，也和 pi 保留的
 * tools / rules 段（英文）风格一致。
 */
export const AMICREW_PREAMBLE =
  "You are Super-Agent, a robot partner who grows up alongside the user.";

/**
 * 请求前要摘掉的 pi 原生段。
 *
 * `preamble` 换成 {@link AMICREW_PREAMBLE}；`docs`（pi 自己的文档索引）与 `cwd`
 * （工作目录，bot_prompt 段里已经写了）对 amicrew 没有价值，直接去掉。
 * `tools` / `rules` / `skills` / `project_context` 保留 —— 工具清单和技能索引是模型
 * 会用工具、会把技能调起来的前提。
 */
export const PI_SECTIONS_TO_DROP: readonly string[] = ["docs", "cwd"];

/** 只取 system 消息里我们关心的两个字段（结构化，不依赖 pi 的具体类型版本）。 */
type SystemMessageLike = {
  role?: string;
  sections?: Record<string, string | null>;
};

/**
 * 把请求里的 pi 原生提示词段换成 amicrew 的口径（就地改写，不返回新数组）。
 *
 * 在 `context_with_system` 里调用：pi 进这个事件前已经 `structuredClone`，
 * 所以**只影响这一次请求** —— 会话记录里 pi 的完整 sections 照旧落盘，
 * pi 自己的「模型当前有哪些段」状态也不会漂移。
 *
 * 头部（index 0）那条 system 消息是提示词的声明处，渲染时整段拼接；后面的 system
 * 消息是**补丁**（`Updated/Removed system prompt section "x"`）。两类都要处理，
 * 否则 pi 某一轮 diff 出 `docs` 的补丁时，那段会从半路冒回来。
 *
 * 只删 key、不删消息：头部消息带着 `toolsAdded`（工具声明），丢了模型就没工具可用。
 */
export function trimPiSystemPrompt(messages: readonly unknown[]): void {
  for (const [index, raw] of messages.entries()) {
    const message = raw as SystemMessageLike | null | undefined;
    if (!message || message.role !== "system") continue;
    const sections = message.sections;
    if (!sections || typeof sections !== "object") continue;

    const next: Record<string, string | null> = {};
    // 头部消息：开场白排最前（重建对象而不是删了再加 —— 那样会掉到末尾）
    if (index === 0) next.preamble = AMICREW_PREAMBLE;
    for (const [name, value] of Object.entries(sections)) {
      if (name === "preamble" || PI_SECTIONS_TO_DROP.includes(name)) continue;
      next[name] = value;
    }
    message.sections = next;
  }
}

/**
 * Bot 级提示词（~/.amicrew/bots/<botId>/AGENT.md）。
 *
 * 占位符（`{{DOCS_DIR}}` 等）注入时才解析 —— 文件里不烤死绝对路径（同 GLOBAL.md）。
 */
export function loadBotPrompt(botId: string): string | undefined {
  const raw = readTextFile(paths.botPromptFile(botId));
  return raw === undefined ? undefined : resolvePromptPlaceholders(raw);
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

/**
 * 构建本次回合要注入的系统提示词。
 *
 * 只包含有内容的 section —— 空 section 不会浪费 token，也会污染 prompt cache。
 *
 * 顺序固定：global_prompt → bots → bot_prompt → user_profile → memory。
 * 全局在前、Bot 级在中间、用户画像次之、记忆在末位：越稳定越靠前，缓存命中越好
 * （MEMORY.md 一天变一次，最长前缀缓存只破在末尾）。
 */
export function buildPromptPlan(
  bot: Pick<Bot, "id" | "name" | "workspacePath">,
  opts?: { bots?: Bot[] },
): PromptPlan {
  const global = loadGlobalPrompt();
  const bots = buildBotsSection(bot.id, opts?.bots);
  const botPrompt = buildBotPrompt(bot);
  const profile = loadUserProfile();
  const memory = buildMemorySection(bot.id);

  const sections: Record<string, string> = {};
  if (global) sections[SECTION_GLOBAL_PROMPT] = global;
  if (bots) sections[SECTION_BOTS] = bots;
  sections[SECTION_BOT_PROMPT] = botPrompt;
  if (profile) sections[SECTION_USER_PROFILE] = profile;
  if (memory) sections[SECTION_MEMORY] = memory;

  return { sections };
}

/**
 * bots 段 = 本机其他 Bot 的清单（排除自己）。
 *
 * 没有别的 Bot 就不产生该段 —— 只有主 Bot 的单机安装不白占 token。
 * 每行 `- id 名称（标签）：职责`，职责优先用 description，为空回退 tag。
 */
function buildBotsSection(selfId: string, bots?: Bot[]): string | undefined {
  const others = (bots ?? []).filter((b) => b.id !== selfId);
  if (others.length === 0) return undefined;
  const lines = others.map((b) => {
    const tag = b.tag?.trim();
    const desc = b.description?.trim() || tag;
    return `- ${b.id} ${b.name}${tag ? `（${tag}）` : ""}${desc ? `：${desc}` : ""}`;
  });
  return [
    "以下是本机其他 Bot，需要时可用 amicrew_bot（action=prompt）把任务派给它们：",
    ...lines,
    "",
    "派活原则（优先想到派发，但别逢事就派）：",
    "- 请求明显属于上面某个 Bot 的职责（对照其职责描述），或需要它的专业能力、要成段执行 → 优先派给它，你负责补齐背景、跟进结果与汇总交付。",
    "- 派发时把用户目标、必要背景与边界写全（对方看不到当前聊天上下文），只写要达成什么，不写具体步骤。",
    "- 以下情况自己做、不派：闲聊问答、几句话能答的判断题、跟谁都沾不上边的杂事、用户点名要你本人做的。",
  ].join("\n");
}

/**
 * 记忆段 = 固定前缀 + MEMORY.md 正文 + 固定提示（空则不产生该段）。
 *
 * 截断兜底在 `loadMemoryForPrompt`：`round(总上限 × 1.25)` 处按行截断 ——
 * 防用户手改文件绕过预算校验。
 */
function buildMemorySection(botId: string): string | undefined {
  const body = loadMemoryForPrompt(botId);
  return body ? `${MEMORY_SECTION_PREFIX}\n\n${body}\n\n${MEMORY_SECTION_HINT}` : undefined;
}
