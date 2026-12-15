/**
 * 全局配置（`~/.amicrew/settings.json`）的读取。
 *
 * 这里只读 amicrew 关心的少数字段 —— pi 的 SettingsManager 还要管项目级设置、
 * 主题、扩展包等，UI 用不上；直接读文件更省事，也不必为一个字段建 SettingsManager。
 *
 * 字段：
 *   - `defaultThinkingLevel`：Bot 的 `thinkingLevel = "follow"` 时，
 *     pi 会用它作为兜底（见 pi 的 model-resolver），所以 UI 要把它显示出来 ——
 *     否则用户看到「跟随系统」却不知道实际是哪个级别。
 *   - `continuity`：连续对话（轮内补充 / 下一轮分流）的配置。
 *   - `globalPromptMode`：全局提示词（GLOBAL.md）怎么进系统提示词 —— 追加还是替换。
 */
import { paths, readJsonFile, writeJsonFile } from "./paths.ts";

/**
 * 全局提示词（GLOBAL.md）的注入方式。
 *
 *   - `append`（默认）：保留 pi 自己的提示词，把 GLOBAL.md 作为一段追加在后面；
 *   - `replace`：GLOBAL.md 顶掉 pi 的整段提示词（preamble / tools / rules / docs 都不再有）。
 *
 * 选 `replace` 的人是在要「完全自己写系统提示词」，所以此时连段注入也一并取消，
 * 由 `server/runtime/prompts.ts` 拼出一整段文本交给 pi 的 `systemPrompt` 覆盖。
 */
export type GlobalPromptMode = "append" | "replace";

export const GLOBAL_PROMPT_MODES: readonly GlobalPromptMode[] = ["append", "replace"];

export type GlobalSettings = {
  /** settings.json 的 `defaultThinkingLevel`（未配置时为 undefined）。 */
  defaultThinkingLevel?: string;
  /** 全局提示词的注入方式（未配置时按 `append` 处理）。 */
  globalPromptMode?: GlobalPromptMode;
  /** 连续对话配置（未配置时为 undefined）。 */
  continuity?: ContinuitySettings;
};

/** settings.json 的原始结构（只列出 amicrew 读的字段，其余原样保留）。 */
type RawSettings = {
  defaultThinkingLevel?: unknown;
  globalPromptMode?: unknown;
  continuity?: unknown;
};

/**
 * 写全局提示词的注入方式。
 *
 * 只改这一个键：读-改-写整份 settings.json，别把 pi 自己的设置（主题、扩展包等）抹掉。
 * 文件坏了就重建成只有这一个键的文件 —— 比抛错让 UI 保存失败要好。
 */
export function writeGlobalPromptMode(mode: GlobalPromptMode): void {
  let raw: Record<string, unknown> = {};
  try {
    raw = readJsonFile<Record<string, unknown>>(paths.settingsFile) ?? {};
  } catch {
    raw = {};
  }
  raw.globalPromptMode = mode;
  writeJsonFile(paths.settingsFile, raw);
}

/** 连续对话配置。 */
export type ContinuitySettings = {
  /** 总开关：false → 退回旧行为（web 忙时报 BOT_BUSY，渠道忙时纯排队）。 */
  enabled: boolean;
  /** 判定用的模型 `provider/modelId`；缺省用 {@link DEFAULT_JUDGE_MODEL}。 */
  judgeModel?: string;
  /**
   * 判定模型的思考等级；缺省 {@link DEFAULT_JUDGE_THINKING}。
   * `off` = 不传思考参数（模型自己定），不是「强制关掉思考」。
   */
  judgeThinking?: JudgeThinking;
  /** 判定超时（毫秒）—— 超时按「下一轮」处理。 */
  judgeTimeoutMs?: number;
  /** 全部尝试的总预算（毫秒）。 */
  judgeTotalTimeoutMs?: number;
  /** 判定输出 token 上限。 */
  judgeMaxTokens?: number;
};

/**
 * 判定模型的思考等级。
 *
 * `off` 不是「强制关闭思考」，而是「不传 `reasoning` 参数」（由模型自己决定）。
 * pi 的 `ThinkingLevel` 里没有 off —— 那点细节在这层收掉，调用方只表达意图。
 */
export type JudgeThinking = "off" | "minimal" | "low" | "medium" | "high";

/**
 * 默认判定模型。
 *
 * 选它的理由：**快**。2026-12-10 同一句判定实测 deepseek-v4.1-flash 1.6-2.1s，
 * haiku 3.9-5.1s（有一次顶到 5s 超时线上）—— 判定在 send 的那条路径上同步阻塞，
 * 用户每多发一条消息就多等这么久，越短越好。
 * 不可用时自动回退到 Bot 自己的模型（见 continuityJudge.ts）。
 */
export const DEFAULT_JUDGE_MODEL = "opendesign/deepseek-v4.1-flash";

/** 默认思考等级：low（够用又不至于把 512 token 的预算花光）。 */
export const DEFAULT_JUDGE_THINKING: JudgeThinking = "low";

/** 连续对话的默认配置（开启；判定用 deepseek-flash 低思考，不可用回退 Bot 自己的模型）。 */
export const DEFAULT_CONTINUITY: ContinuitySettings = {
  enabled: true,
  judgeModel: DEFAULT_JUDGE_MODEL,
  judgeThinking: DEFAULT_JUDGE_THINKING,
  // 5s：实测 deepseek-flash 1.6-2.1s、haiku 3.9-5.1s；5s 对两者都不至于硬卡
  judgeTimeoutMs: 5000,
  // 8s：单次 5s + 回退还有一点余量；再长用户就觉得「点发送卡住了」
  judgeTotalTimeoutMs: 8000,
  judgeMaxTokens: 512,
};

/** 读全局配置；文件不存在或格式错误时返回空对象（不报错 —— 显示层不该因此挂掉）。 */
export function readGlobalSettings(): GlobalSettings {
  let raw: RawSettings | undefined;
  try {
    raw = readJsonFile<RawSettings>(paths.settingsFile);
  } catch {
    return {};
  }
  const level = raw?.defaultThinkingLevel;
  const settings: GlobalSettings = {};
  if (typeof level === "string" && level !== "") settings.defaultThinkingLevel = level;
  const mode = raw?.globalPromptMode;
  if (mode === "append" || mode === "replace") settings.globalPromptMode = mode;
  const continuity = normalizeContinuity(raw?.continuity);
  if (continuity) settings.continuity = continuity;
  return settings;
}

/**
 * 规整 `continuity` 配置。
 *
 * 字段缺失或类型不对时用默认值；`enabled` 显式为 false 才关闭。
 */
export function normalizeContinuity(raw: unknown): ContinuitySettings | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const c = raw as Record<string, unknown>;
  const out: ContinuitySettings = { ...DEFAULT_CONTINUITY };
  if (typeof c.enabled === "boolean") out.enabled = c.enabled;
  if (typeof c.judgeModel === "string" && c.judgeModel !== "") out.judgeModel = c.judgeModel;
  if (isJudgeThinking(c.judgeThinking)) out.judgeThinking = c.judgeThinking;
  if (typeof c.judgeTimeoutMs === "number" && Number.isFinite(c.judgeTimeoutMs)) {
    out.judgeTimeoutMs = Math.max(200, Math.floor(c.judgeTimeoutMs));
  }
  if (typeof c.judgeTotalTimeoutMs === "number" && Number.isFinite(c.judgeTotalTimeoutMs)) {
    out.judgeTotalTimeoutMs = Math.max(200, Math.floor(c.judgeTotalTimeoutMs));
  }
  if (typeof c.judgeMaxTokens === "number" && Number.isFinite(c.judgeMaxTokens)) {
    out.judgeMaxTokens = Math.max(1, Math.floor(c.judgeMaxTokens));
  }
  return out;
}

const JUDGE_THINKING_LEVELS: readonly JudgeThinking[] = ["off", "minimal", "low", "medium", "high"];

function isJudgeThinking(v: unknown): v is JudgeThinking {
  return typeof v === "string" && (JUDGE_THINKING_LEVELS as readonly string[]).includes(v);
}
