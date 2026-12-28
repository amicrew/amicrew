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
 */
import { paths, readJsonFile, writeJsonFile } from "./paths.ts";

export type GlobalSettings = {
  /** settings.json 的 `defaultThinkingLevel`（未配置时为 undefined）。 */
  defaultThinkingLevel?: string;
  /** 默认模型是系统自动选的、用户还没确认（页面据此显示「自动选择」标记）。 */
  defaultModelAuto?: boolean;
  /** 连续对话配置（未配置时为 undefined）。 */
  continuity?: ContinuitySettings;
};

/** settings.json 的原始结构（只列出 amicrew 读的字段，其余原样保留）。 */
type RawSettings = {
  defaultThinkingLevel?: unknown;
  defaultModelAuto?: unknown;
  continuity?: unknown;
};

/**
 * `defaultThinkingLevel` 允许的值 —— pi 的 `ModelThinkingLevel`（off + 五档）。
 *
 * 界面只给 关闭 / 低 / 中 / 高 / 极高，但写入层按 pi 的全集校验：
 * 用户手改过的 `minimal` / `max` 不该因为我们在网页上存一次就被拒之门外。
 */
export const DEFAULT_THINKING_LEVELS: readonly string[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/**
 * 写全局默认思考强度（settings.json 的 `defaultThinkingLevel`）。
 *
 * `null` / 空串 = 删掉这个键，回到 pi 自己的默认档位。
 * 同样只改这一个键：读-改-写整份 settings.json。
 */
export function writeDefaultThinkingLevel(level: string | null): void {
  let raw: Record<string, unknown> = {};
  try {
    raw = readJsonFile<Record<string, unknown>>(paths.settingsFile) ?? {};
  } catch {
    raw = {};
  }
  if (level === null || level.trim() === "") {
    delete raw["defaultThinkingLevel"];
  } else {
    if (!DEFAULT_THINKING_LEVELS.includes(level)) {
      throw new Error(`默认思考强度只能是 ${DEFAULT_THINKING_LEVELS.join(" / ")}`);
    }
    raw["defaultThinkingLevel"] = level;
  }
  writeJsonFile(paths.settingsFile, raw);
}

/**
 * 全局默认思考强度的缺省值：settings.json 里没写过 `defaultThinkingLevel` 时按「高」。
 *
 * 早先缺省是「不传，交给 pi 自己定」—— 界面上显示成「未设置」，实际档位随模型而变，
 * 没人说得清。现在缺省就是「高」：Bot 没有单独指定（`follow` / 没写）时实际生效的就是它。
 */
export const DEFAULT_THINKING_LEVEL = "high";

/**
 * 实际生效的全局默认思考强度（settings.json 没写 = {@link DEFAULT_THINKING_LEVEL}）。
 *
 * `readGlobalSettings()` 照实读文件（没写就是 undefined），要「实际生效值」的一律走这里，
 * 免得 UI 显示一套、运行时跑另一套。
 */
export function effectiveDefaultThinkingLevel(): string {
  return readGlobalSettings().defaultThinkingLevel ?? DEFAULT_THINKING_LEVEL;
}

/** 连续对话配置。 */
export type ContinuitySettings = {
  /** 总开关：false → 退回旧行为（web 忙时报 BOT_BUSY，渠道忙时纯排队）。 */
  enabled: boolean;
  /** 判定用的模型 `provider/modelId`；缺省 = Bot 自己的模型。 */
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
 * 判定模型：**默认不指定**，直接用被判定 Bot 自己的模型。
 *
 * 早先有个写死的默认（某个中转站的快模型），理由是「判定要快」——
 * 但那等于把一个私有端点烤进公开代码，而且新装用户每发一条消息都要先试一次
 * 不存在的 provider、白等一个超时才回退。现在缺省 = Bot 自己的模型：
 * 少一次失败尝试、少一个私有依赖，代价是判定可能比专用快模型慢一点
 * （实测快模型 1.6-2.1s，通用模型 3.9-5.1s，所以 `judgeTimeoutMs` 留 5s）。
 *
 * 想要专用判定模型，在 `settings.json` 的 `continuity.judgeModel` 里写 `provider/modelId`。
 */
export const DEFAULT_JUDGE_THINKING: JudgeThinking = "low";

/** 连续对话的默认配置（开启；判定用 Bot 自己的模型、低思考）。 */
export const DEFAULT_CONTINUITY: ContinuitySettings = {
  enabled: true,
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
  if (raw?.defaultModelAuto === true) settings.defaultModelAuto = true;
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
