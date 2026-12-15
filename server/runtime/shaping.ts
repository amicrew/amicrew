/**
 * 消息塑形。
 *
 * 塑形是**每次请求前的一次改写**：把已结束的轮压成它的「消息对」
 * （输入 prompt + 最终结果），丢掉的只有轮内的过程
 * （thinking / tool_use / tool_result / 中途叙述）。
 *
 * 三条边界，先记住再看代码：
 *   1. **过程折叠没有阈值**：每个请求都做；`budgetTokens` 只管「折叠完的已完成轮还要不要整批换掉」。
 *   2. **唯一的模型调用**是超预算时把切点之前那批轮整批摘成一段话（一次触发一次调用），
 *      摘要落盘成一条 `amicrew.shaping` entry，成为下一次累计的起点。
 *   3. **不接管 pi 的压缩**：在飞的轮归 pi，塑形只数「已结束的轮」这一把尺子。
 *
 * 为什么摘要要落盘、还要在内存里另记一份（`memo`）：
 * pi 的请求体来自 `agent.state.messages`，而扩展直接 `sessionManager.appendCustomMessageEntry`
 * 只写会话树、**不会刷新** `agent.state.messages`（`agent-session.js` 的 `_refreshFinalizedContext`
 * 只在压缩 / 重载 / 追加自定义消息时调）。所以：
 *   - 落盘：进程重启、pi 压缩之后，会话投影里就有这条摘要，塑形自然以它为起点；
 *   - 内存记忆（摘要文本 + 边界锚点）：同一进程内的后续请求仍能「以刚才那段摘要为起点」，
 *     否则每个请求都会重新触发一次摘要，白烧一次调用。
 */
import { log } from "../log.ts";
import { paths, readJsonFile, writeJsonFile } from "../paths.ts";
import {
  AMICREW_MESSAGE_CUSTOM_TYPE,
  AMICREW_SHAPING_CUSTOM_TYPE,
  LEGACY_MYPI_MESSAGE_CUSTOM_TYPE,
  LEGACY_MYPI_SHAPING_CUSTOM_TYPE,
} from "../storage/amicrewTypes.ts";
import { getModelRuntime, resolveModel } from "./modelRuntime.ts";

// ── 配置 ────────────────────────────────────────────────────────────────

export type ShapingConfig = {
  enabled: boolean;
  /** 起点之后、已结束轮折叠后的历史 token 上限（估算）；0 = 不设上限 */
  budgetTokens: number;
  /** 切点比例：从最新往回保留约这么多预算 */
  keepRatio: number;
  /** 摘要提示词（网页可改） */
  summaryPrompt: string;
  /** 一次摘要的目标长度（token，估算）：只写进提示词，生成上限给 2 倍，超了不截断 */
  summaryMaxTokens: number;
  /** 摘要用的模型 `provider/modelId`；空 = 跟随该次请求的模型 */
  summaryModel: string;
  /** 摘要调用的思考强度（默认 low） */
  summaryThinking: SummaryThinking;
  /** 摘要调用超时（只在文件里改） */
  summaryTimeoutMs: number;
};

/**
 * 摘要调用的思考强度：只给低/中/高三档。
 *
 * 不给 `off`：pi 的 `completeSimple` 选项里 `reasoning` 就不收 `off`（类型上是 low|minimal|medium|high|xhigh|max），
 * 而 MiniMax 这类端点是硬拒 disabled。给个能写却永远不生效的档位，不如不给。
 * 摘要只按提示词写正文，不需要推理，默认 low。
 */
export type SummaryThinking = "low" | "medium" | "high";
export const SUMMARY_THINKING_LEVELS: readonly SummaryThinking[] = ["low", "medium", "high"];
/**
 * 摘要提示词默认值。
 *
 * 三段：主线（在解决什么、走向哪）、结论（沉下来的决定与坑）、未完成（还没做/被否/被打断）。
 * 强调「提炼而非复述」：逐条复盘会把摘要写成事件清单，下一轮的模型读到的全是过程噪声。
 * `SUMMARY_GUIDE` 不进这里 —— 它是塑形与模型之间关于「这段不是原文」的约定，
 * 让用户改掉就等于允许模型把摘要当原文引用细节。
 */
export const DEFAULT_SUMMARY_PROMPT = [
  "你在提炼一段 Agent 对话的历史记录，目的是让它之后的模型知道「这段在解决什么、得到了什么结论、什么还没做完」。",
  "",
  "按三个小节输出，做提炼而不是复述：",
  "【主线】一两句：这段在解决什么问题，最后走向哪里。",
  "【结论】只写沉淀下来的结论与决策，说清「为什么这么定」；验证过的关键数字、踩到的坑挑要紧的写。",
  "【未完成】还没做的、被否掉的、被打断的，一条一行；没有就写「无」。",
  "",
  "要求：不按时间顺序讲过程，不复述每一轮说了什么，不罗列文件路径与命令 —— 那些要细节时翻原始记录更划算。",
  "不要写：工具输出原文、思考过程、日志与代码粘贴、礼貌话、对未来的建议。",
].join("\n");

/** 摘要正文前面的固定提示行（代码固定，不进配置）。 */
export const SUMMARY_GUIDE = "（以下是已压缩的历史对话：原始消息已移除，只保留要点。）";

export const DEFAULT_CONFIG: ShapingConfig = {
  enabled: true,
  budgetTokens: 20000,
  keepRatio: 0.7,
  summaryPrompt: DEFAULT_SUMMARY_PROMPT,
  summaryMaxTokens: 2000,
  summaryModel: "",
  summaryThinking: "low",
  summaryTimeoutMs: 30000,
};

/** 预算下限：小于它就没有「留 70%」可言了。 */
export const MIN_BUDGET_TOKENS = 1000;
/** 摘要长度下限：低于 200 token 连三段都装不下。 */
export const MIN_SUMMARY_TOKENS = 200;

function readInt(value: unknown, fallback: number, min: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.round(n);
}

function readThinking(value: unknown, fallback: SummaryThinking): SummaryThinking {
  return typeof value === "string" && (SUMMARY_THINKING_LEVELS as readonly string[]).includes(value)
    ? (value as SummaryThinking)
    : fallback;
}

function readRatio(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0 || n >= 1) return fallback;
  return n;
}

function readPrompt(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_SUMMARY_PROMPT;
  return value.trim() === "" ? DEFAULT_SUMMARY_PROMPT : value;
}

/** 宽松归一化：文件坏值一律退回默认（这个文件每个请求都读，读崩等于整进程退化）。 */
export function normalizeShapingConfig(raw: Record<string, unknown> = {}): ShapingConfig {
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
    budgetTokens:
      raw.budgetTokens === 0
        ? 0
        : readInt(raw.budgetTokens, DEFAULT_CONFIG.budgetTokens, MIN_BUDGET_TOKENS),
    keepRatio: readRatio(raw.keepRatio, DEFAULT_CONFIG.keepRatio),
    summaryPrompt: readPrompt(raw.summaryPrompt),
    summaryMaxTokens: readInt(
      raw.summaryMaxTokens,
      DEFAULT_CONFIG.summaryMaxTokens,
      MIN_SUMMARY_TOKENS,
    ),
    summaryModel: typeof raw.summaryModel === "string" ? raw.summaryModel.trim() : "",
    summaryThinking: readThinking(raw.summaryThinking, DEFAULT_CONFIG.summaryThinking),
    summaryTimeoutMs: readInt(raw.summaryTimeoutMs, DEFAULT_CONFIG.summaryTimeoutMs, 500),
  };
}

/** settings.json 里塑形那一段的键名。 */
const SETTINGS_KEY = "shaping";

/**
 * 读 `~/.amicrew/settings.json` 的 `shaping` 段；缺省即默认值。
 *
 * 与 `continuity` / `globalPromptMode` 一样挂在 settings.json：amicrew 自己的全局配置只留一处，
 * 不给塑形单开一个文件。全局一份 —— 塑形是整个进程的请求改写，按 Bot 分叉只会让 `bot.json` 变复杂。
 * 每个请求读一次（文件几十 KB，够便宜）。
 */
export function loadShapingConfig(): ShapingConfig {
  let raw: Record<string, unknown> = {};
  try {
    const file = readJsonFile<Record<string, unknown>>(paths.settingsFile) ?? {};
    const section = file[SETTINGS_KEY];
    if (section && typeof section === "object" && !Array.isArray(section)) {
      raw = section as Record<string, unknown>;
    }
  } catch {
    raw = {};
  }
  return normalizeShapingConfig(raw);
}

/**
 * 写配置（只写 patch 里出现的键）。
 *
 * **严格校验**：非法值直接抛错、不落盘 —— 页面能改错的地方，写坏一次就会让每个请求都退化。
 * 抛的是普通 Error，由 RPC 层包成 `INVALID_ARGUMENT`。
 */
export function saveShapingConfig(patch: Record<string, unknown>): ShapingConfig {
  const next = loadShapingConfig();

  if ("enabled" in patch) {
    if (typeof patch.enabled !== "boolean") throw new Error("enabled 必须是布尔值");
    next.enabled = patch.enabled;
  }
  if ("budgetTokens" in patch) {
    const n = Number(patch.budgetTokens);
    if (!Number.isInteger(n) || n < 0) throw new Error("触发预算必须是非负整数");
    if (n > 0 && n < MIN_BUDGET_TOKENS) throw new Error(`触发预算不能小于 ${MIN_BUDGET_TOKENS}`);
    next.budgetTokens = n;
  }
  if ("keepRatio" in patch) {
    const n = Number(patch.keepRatio);
    if (!Number.isFinite(n) || n <= 0 || n >= 1) throw new Error("保留比例必须落在 (0, 1) 之间");
    next.keepRatio = n;
  }
  if ("summaryPrompt" in patch) {
    const text = patch.summaryPrompt;
    if (typeof text !== "string") throw new Error("摘要提示词必须是字符串");
    next.summaryPrompt = text.trim() === "" ? DEFAULT_SUMMARY_PROMPT : text;
  }
  if ("summaryMaxTokens" in patch) {
    const n = Number(patch.summaryMaxTokens);
    if (!Number.isInteger(n) || n < MIN_SUMMARY_TOKENS) {
      throw new Error(`摘要目标长度不能小于 ${MIN_SUMMARY_TOKENS}`);
    }
    next.summaryMaxTokens = n;
  }
  if ("summaryModel" in patch) {
    const text = patch.summaryModel;
    if (typeof text !== "string") throw new Error("摘要模型必须是字符串");
    next.summaryModel = text.trim();
  }
  if ("summaryThinking" in patch) {
    const level = patch.summaryThinking;
    if (typeof level !== "string" || !(SUMMARY_THINKING_LEVELS as readonly string[]).includes(level)) {
      throw new Error(`摘要思考强度只能是 ${SUMMARY_THINKING_LEVELS.join(" / ")}`);
    }
    next.summaryThinking = level as SummaryThinking;
  }
  if ("summaryTimeoutMs" in patch) {
    const n = Number(patch.summaryTimeoutMs);
    if (!Number.isInteger(n) || n < 500) throw new Error("摘要超时不能小于 500ms");
    next.summaryTimeoutMs = n;
  }

  // 只改 `shaping` 一段：读-改-写整份 settings.json，别把 pi 自己的设置（主题、扩展包、compaction 等）抹掉。
  // 文件坏了就重建成只有这一段 —— 比抛错让 UI 保存失败要好。
  let file: Record<string, unknown> = {};
  try {
    file = readJsonFile<Record<string, unknown>>(paths.settingsFile) ?? {};
  } catch {
    file = {};
  }
  file[SETTINGS_KEY] = next;
  writeJsonFile(paths.settingsFile, file);
  return next;
}

// ── 消息形态 ────────────────────────────────────────────────────────────

/**
 * 塑形只看这几个字段 —— 用结构类型，免得把 pi 的整棵消息类型树拖进来。
 * 其余字段原样透传（assistant 的 api / provider / model / usage 等换形态时都要留着）。
 */
export type ShapeMessage = {
  role?: string;
  customType?: string;
  content?: unknown;
  timestamp?: number;
  stopReason?: string;
  errorMessage?: string;
  details?: unknown;
  /** `custom_message` 用：假 / 真只影响 TUI 是否单独渲染 */
  display?: boolean;
  /** 只有 `compactionSummary` / `branchSummary` 有 */
  summary?: string;
};

type Block = { type?: string; text?: unknown; thinking?: unknown; arguments?: unknown };

function blocksOf(m: ShapeMessage): Block[] {
  return Array.isArray(m.content) ? (m.content as Block[]) : [];
}

/** 消息里的纯文字（assistant 的 text 块拼接 / user 的字符串正文）。 */
export function textOf(m: ShapeMessage): string {
  if (typeof m.content === "string") return m.content;
  const parts: string[] = [];
  for (const b of blocksOf(m)) {
    if (b && b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}

function hasToolCall(m: ShapeMessage): boolean {
  return blocksOf(m).some((b) => b && b.type === "toolCall");
}

function isCustomUserMessage(m: ShapeMessage): boolean {
  return (
    m.role === "custom" &&
    (m.customType === AMICREW_MESSAGE_CUSTOM_TYPE ||
      m.customType === LEGACY_MYPI_MESSAGE_CUSTOM_TYPE)
  );
}

function isNote(m: ShapeMessage): boolean {
  const details = m.details;
  return !!details && typeof details === "object" && (details as { note?: unknown }).note === true;
}

/**
 * 轮起点：`role:"user"`（steer、pi 原生用户消息）+ `customType:"amicrew.message"`
 * （web / 飞书 / 定时任务 / Bot 派发）。
 *
 * 留言（`details.note`）**不是**起点：它只是往对话里贴一句话，
 * 当成起点会把紧随其后的真实 prompt 吞进上一轮。
 */
export function isRoundStart(m: ShapeMessage): boolean {
  if (m.role === "user") return true;
  if (!isCustomUserMessage(m)) return false;
  return !isNote(m);
}

/** 「用户说的话」全部保留（留言也算）：折叠一轮时只有它们 + 最后一条回复留下。 */
function isAuthored(m: ShapeMessage): boolean {
  return m.role === "user" || isCustomUserMessage(m);
}

/** 不属于任何轮、必须原样保留的消息（pi 的压缩摘要 / 分支摘要）。 */
function isPreambleSummary(m: ShapeMessage): boolean {
  return m.role === "compactionSummary" || m.role === "branchSummary";
}

function isShapingMarker(m: ShapeMessage): boolean {
  return (
    m.role === "custom" &&
    (m.customType === AMICREW_SHAPING_CUSTOM_TYPE ||
      m.customType === LEGACY_MYPI_SHAPING_CUSTOM_TYPE)
  );
}

function summaryTextOf(m: ShapeMessage): string {
  return typeof m.summary === "string" ? m.summary : "";
}

// ── 估算 ────────────────────────────────────────────────────────────────

/** CJK 每字多少 token（对真实请求的 usage 校准过）。 */
const CJK_TOKENS_PER_CHAR = 0.75;
/** 其余字符每 token 多少字符。 */
const ASCII_CHARS_PER_TOKEN = 4;

const CJK_RANGE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;

/**
 * token 估算 —— **不能用 pi 的 `estimateTokens`**：它按 chars/4 算，
 * 中文会被低估约 3 倍，用它定 20k 预算等于实际给了 60k。
 *
 * 这是估算，不是 provider 的 usage：钩子只拿到 `event.messages`，没有 usage；
 * 而 usage 是整份请求的计数，塑形要的是「其中一批轮有多重」，本来也只能自己量。
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    if (CJK_RANGE.test(char)) cjk++;
    else other++;
  }
  return cjk * CJK_TOKENS_PER_CHAR + other / ASCII_CHARS_PER_TOKEN;
}

/** 一条消息发出去要花多少 token（工具参数、思考、正文都算）。 */
export function estimateMessageTokens(m: ShapeMessage): number {
  if (isPreambleSummary(m)) return estimateTextTokens(summaryTextOf(m)) + 4;
  if (m.role === "custom" && typeof m.content === "string") {
    return estimateTextTokens(m.content) + 4;
  }
  if (typeof m.content === "string") return estimateTextTokens(m.content) + 4;
  let tokens = 4;
  for (const b of blocksOf(m)) {
    if (!b) continue;
    if (b.type === "text") tokens += estimateTextTokens(typeof b.text === "string" ? b.text : "");
    else if (b.type === "thinking") {
      tokens += estimateTextTokens(typeof b.thinking === "string" ? b.thinking : "");
    } else if (b.type === "toolCall") {
      tokens += estimateTextTokens(JSON.stringify(b.arguments ?? {}));
    } else if (b.type === "image") tokens += 800;
  }
  return tokens;
}

export function estimateTokens(messages: readonly ShapeMessage[]): number {
  let total = 0;
  for (const m of messages) total += estimateMessageTokens(m);
  return total;
}

// ── 轮 ──────────────────────────────────────────────────────────────────

type Round = {
  /** 该轮在 messages 里的区间 [start, end) */
  start: number;
  end: number;
  /** 该轮最后一条 assistant（没有则是 undefined） */
  lastAssistant?: ShapeMessage;
  /** 是否「没正常结束」：没有回复 / 还在要工具 / 中断 / 报错 */
  unfinished: boolean;
};

function collectRounds(
  messages: readonly ShapeMessage[],
  from: number,
): { head: ShapeMessage[]; rounds: Round[] } {
  const head: ShapeMessage[] = [];
  const rounds: Round[] = [];
  let current: Round | undefined;
  let started = false;

  for (let i = from; i < messages.length; i++) {
    const m = messages[i]!;
    if (isPreambleSummary(m)) {
      // pi 的摘要不属于任何轮：原位保留，也不切轮
      if (current) current.end = i + 1;
      else head.push(m);
      continue;
    }
    if (isRoundStart(m)) {
      if (current) rounds.push(current);
      current = { start: i, end: i + 1, unfinished: true };
      started = true;
      continue;
    }
    if (!started) {
      head.push(m);
      continue;
    }
    if (current) current.end = i + 1;
  }
  if (current) rounds.push(current);

  for (const round of rounds) {
    let last: ShapeMessage | undefined;
    for (let i = round.end - 1; i >= round.start; i--) {
      if (messages[i]!.role === "assistant") {
        last = messages[i]!;
        break;
      }
    }
    round.lastAssistant = last;
    round.unfinished =
      !last || hasToolCall(last) || last.stopReason === "aborted" || last.stopReason === "error";
  }
  return { head, rounds };
}

/** 折叠一个正常结束的轮：prompt 全留，最后一条 assistant 只留文字。 */
function foldCompleted(messages: readonly ShapeMessage[], round: Round): ShapeMessage[] {
  const out: ShapeMessage[] = [];
  for (let i = round.start; i < round.end; i++) {
    const m = messages[i]!;
    if (isPreambleSummary(m)) {
      out.push(m);
      continue;
    }
    if (m === round.lastAssistant) {
      const text = textOf(m).trim();
      // 最后一条回复一个字都没说（只有工具调用 / 空回复）→ 这一轮没有可留的结论
      if (!text) continue;
      // 已经是「单块纯文字 + stop」就原样复用：否则每个请求都重建对象，
      // 无谓地把塑形结果变得“每次都不一样”（前缀缓存与 changed 判定都靠它）。
      const only = blocksOf(m);
      if (
        only.length === 1 &&
        only[0]?.type === "text" &&
        only[0].text === text &&
        m.stopReason === "stop"
      ) {
        out.push(m);
        continue;
      }
      out.push({ ...m, content: [{ type: "text", text }], stopReason: "stop" } as ShapeMessage);
      continue;
    }
    if (isAuthored(m)) out.push(m);
  }
  return out;
}

/** 中断轮宽限过去之后的形态：prompt + 一条普通回复（正文 = 中断前说的话 + 错误文本）。 */
function foldFailed(messages: readonly ShapeMessage[], round: Round): ShapeMessage[] {
  const last = round.lastAssistant;
  // 「中断前说的话」取**最后一句非空文字**：最后一轮往往死在纯工具调用的空回复上，
  // 拿它当正文等于把中断前说了什么全丢了。
  let saidAssistant: ShapeMessage | undefined;
  for (let i = round.end - 1; i >= round.start; i--) {
    const m = messages[i]!;
    if (m.role === "assistant" && textOf(m).trim()) {
      saidAssistant = m;
      break;
    }
  }
  const base = last ?? saidAssistant;
  const said = saidAssistant ? textOf(saidAssistant).trim() : "";
  const note = failureText(messages, round);
  const out: ShapeMessage[] = [];

  for (let i = round.start; i < round.end; i++) {
    const m = messages[i]!;
    if (isPreambleSummary(m)) {
      out.push(m);
      continue;
    }
    if (m === saidAssistant) {
      const reply = {
        ...m,
        content: [{ type: "text", text: `${said}\n\n${note}` }],
        // 轮已经结束，历史里不该继续扮演一个失败中的轮
        stopReason: "stop",
      } as ShapeMessage;
      delete reply.errorMessage;
      out.push(reply);
      continue;
    }
    if (isAuthored(m)) out.push(m);
  }
  if (!base) {
    // 连一条 assistant 都没有（极少见）：至少留一句话，别让这轮凭空消失
    out.push({ role: "assistant", content: [{ type: "text", text: note }], stopReason: "stop" });
  } else if (out.every((m) => m.role !== "assistant")) {
    // 全场没有文字：把这轮的收尾消息改写成纯错误文本
    out.push({
      ...base,
      content: [{ type: "text", text: note }],
      stopReason: "stop",
    } as ShapeMessage);
  }
  return out;
}

/** 中断轮的「为什么停」：provider 的原话 → 最后一个报错的工具结果 → 兜底一句话。 */
function failureText(messages: readonly ShapeMessage[], round: Round): string {
  const last = round.lastAssistant;
  if (last && typeof last.errorMessage === "string" && last.errorMessage.trim()) {
    return last.errorMessage.trim();
  }
  for (let i = round.end - 1; i > round.start; i--) {
    const m = messages[i]!;
    if (m.role !== "toolResult") continue;
    if ((m as { isError?: unknown }).isError !== true) continue;
    const text = textOf(m).trim();
    if (text) return text;
  }
  return "（已中断）";
}

// ── 内存记忆（同一进程里「上次摘要」的起点）────────────────────────────

type Memo = {
  summary: string;
  /** 摘要应插在**这条消息之前**（指纹）；没有保留轮时改用 `after` */
  before?: string;
  /** 摘要应插在**这条消息之后**（指纹） */
  after?: string;
};

const memo = new Map<string, Memo>();

/** 清掉某个会话的记忆（测试用）。 */
export function clearShapingMemo(sessionKey?: string): void {
  if (sessionKey === undefined) memo.clear();
  else memo.delete(sessionKey);
}

/**
 * 摘要失败后的冷却期。
 *
 * 一个回合里有几十次工具调用 → 几十次请求。摘要要是每次都失败（模型不通 / 超时），
 * 每个请求都重试一次就是几十次白烧；所以失败一次先冷一会儿，冷却期里退化成
 * 「只做过程折叠、轮一个不丢」（预算暂时超一点，比每轮多打一次模型便宜得多）。
 */
export const SUMMARY_FAILURE_COOLDOWN_MS = 60_000;

const failureAt = new Map<string, number>();

/** 这个会话刚刚摘失败过吗（还在冷却期里）。 */
export function shapingFailureActive(sessionKey: string | undefined, now = Date.now()): boolean {
  if (!sessionKey) return false;
  const at = failureAt.get(sessionKey);
  if (at === undefined) return false;
  if (now - at >= SUMMARY_FAILURE_COOLDOWN_MS) {
    failureAt.delete(sessionKey);
    return false;
  }
  return true;
}

/** 记一次摘要失败。 */
export function markShapingFailure(sessionKey: string | undefined, now = Date.now()): void {
  if (!sessionKey) return;
  failureAt.set(sessionKey, now);
}

/** 摘要成功 → 清掉失败记录。 */
export function clearShapingFailure(sessionKey: string | undefined): void {
  if (!sessionKey) return;
  failureAt.delete(sessionKey);
}

/**
 * 消息指纹 —— 用来在下一个请求里认出「摘要该插在哪」。
 *
 * emitContext 会 `structuredClone` 一份消息，对象身份不可用；角色 + 时间戳 + 开头文字
 * 在本进程内足够唯一，且这三样都不会被塑形改掉。
 */
function fingerprint(m: ShapeMessage): string {
  const role = typeof m.role === "string" ? m.role : "";
  const ts = typeof m.timestamp === "number" ? m.timestamp : 0;
  return `${role}\u0000${ts}\u0000${textOf(m).slice(0, 64)}`;
}

type StartPoint = {
  /** 摘要该插在哪（正文第一条消息的下标） */
  index: number;
  /** 正文（轮）从哪开始读：落盘 marker 排在保留轮**后面**，所以它不等于 `index` */
  bodyFrom: number;
  /** 上一段摘要文本 */
  summary?: string;
  /** 起点消息本身（已在 messages 里时直接复用，保住 timestamp / details） */
  marker?: ShapeMessage;
  /** 合成起点消息要用的时刻 */
  timestamp: number;
};

/** marker 里记的锚点（`ShapingPlan.anchor`）：下次请求据此把「保留轮」接回来。 */
function anchorOf(m: ShapeMessage): { before?: string; after?: string } | undefined {
  const d = m.details;
  if (!d || typeof d !== "object") return undefined;
  const { before, after } = d as { before?: unknown; after?: unknown };
  if (typeof before !== "string" && typeof after !== "string") return undefined;
  return {
    ...(typeof before === "string" ? { before } : {}),
    ...(typeof after === "string" ? { after } : {}),
  };
}

/** 锚点 → 消息下标；解析不到（那条消息已被 pi 压缩吃掉）返回 -1。 */
function resolveAnchor(
  messages: readonly ShapeMessage[],
  anchor: { before?: string; after?: string },
): number {
  if (anchor.before !== undefined) {
    return messages.findIndex((m) => fingerprint(m) === anchor.before);
  }
  if (anchor.after === undefined) return -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (fingerprint(messages[i]!) === anchor.after) return i + 1;
  }
  return -1;
}

/** 找起点：最后一条 `amicrew.shaping` → 内存记忆的锚点 → 没有起点。 */
function findStart(messages: readonly ShapeMessage[], sessionKey: string | undefined): StartPoint {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (!isShapingMarker(m)) continue;
    const timestamp = typeof m.timestamp === "number" ? m.timestamp : 0;
    // 摘要写盘只能 append，所以它落在保留轮**后面**：正文起点用 marker 记的锚点，
    // 不能取 marker 自己的位置（取它 = 把保留轮也当「已被代表」，一写摘要就清空）。
    // 锚点没了（被 pi 压缩吃掉）就退回老语义：marker 之前一律不看。
    const anchor = anchorOf(m);
    const at = anchor ? resolveAnchor(messages, anchor) : -1;
    if (at >= 0) return { index: at, bodyFrom: at, summary: textOf(m), marker: m, timestamp };
    return { index: i, bodyFrom: i + 1, summary: textOf(m), marker: m, timestamp };
  }

  const record = sessionKey ? memo.get(sessionKey) : undefined;
  if (record) {
    let index = -1;
    if (record.before !== undefined) {
      index = messages.findIndex((m) => fingerprint(m) === record.before);
    } else if (record.after !== undefined) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (fingerprint(messages[i]!) === record.after) {
          index = i + 1;
          break;
        }
      }
    }
    if (index >= 0) {
      const at = messages[index];
      return {
        index,
        bodyFrom: index,
        summary: record.summary,
        timestamp: typeof at?.timestamp === "number" ? at.timestamp : 0,
      };
    }
    // 锚点没了（pi 压缩把那段吃掉）→ 记忆作废
    memo.delete(sessionKey!);
  }
  return { index: 0, bodyFrom: 0, timestamp: 0 };
}

// ── 计划 ────────────────────────────────────────────────────────────────

export type ShapingPlan = {
  /** 与输入不同才需要返回给 pi */
  changed: boolean;
  /** 过程折叠后的消息（**不**换轮；摘要失败时直接用它） */
  messages: ShapeMessage[];
  /** 要一次性摘要掉的那批轮（已按模具压过，按时间顺序扁平排列） */
  dropped: ShapeMessage[];
  /** 上一段摘要文本（要和新摘要一起喂给模型） */
  prevSummary?: string;
  /** 切点锚点：落盘 marker 时一起写进 `details`，下次请求/重启后据此把保留轮接回来 */
  anchor: { before?: string; after?: string };
  /** 摘要落盘成功后调用：让同一进程里的下个请求以它为起点 */
  commit(summary: string): void;
  /** 用摘要替换掉那批轮，得到本次请求的消息 */
  withSummary(summary: string): ShapeMessage[];
  stats: {
    level: number;
    keepRatio: number;
    tokensBefore: number;
    tokensAfter: number;
    folded: number;
    dropped: number;
    kept: number;
  };
};

export type PlanOptions = {
  budgetTokens: number;
  keepRatio: number;
  /** 会话 id：只用于内存记忆 */
  sessionKey?: string;
};

/**
 * 生成塑形计划。
 *
 * 顺序：定起点 → 切轮 → 标宽限 → 折叠 → 判预算 → 找切点。
 * 不读时钟；同样输入两次调用结果一致（摘要文本是参数，不在函数里生成）。
 */
export function planShaping(messages: ShapeMessage[], opts: PlanOptions): ShapingPlan {
  const start = findStart(messages, opts.sessionKey);
  // 起点之前的消息**不留**：它们已经被起点那条摘要代表（摘要链一路覆盖到会话开头），
  // 再发一遍就白花 token —— 落盘摘要的意义就是「原文可以真的走开」。
  // 只留 pi 自己的压缩摘要 / 分支摘要：它们不归塑形管，也不在摘要链里。
  const preamble = messages.slice(0, start.index).filter(isPreambleSummary);
  // marker 自己在正文里时（锚点生效的情形，它排在最尾）要剔掉：它是起点声明，不是消息。
  const body = messages.slice(start.bodyFrom).filter((m) => m !== start.marker);
  const { head: leading, rounds } = collectRounds(body, 0);
  const head = [...preamble, ...leading];

  const slots: { messages: ShapeMessage[]; finished: boolean }[] = [];
  let folded = 0;
  for (let i = 0; i < rounds.length; i++) {
    const round = rounds[i]!;
    const last = i === rounds.length - 1;
    const grace = i === rounds.length - 2;
    if (round.unfinished) {
      // 在飞 / 刚被切 / 中断轮宽限：**整轮原样**，工具结果与 thinking 都在
      if (last || grace) {
        slots.push({ messages: body.slice(round.start, round.end), finished: false });
        continue;
      }
      folded++;
      slots.push({ messages: foldFailed(body, round), finished: true });
      continue;
    }
    folded++;
    slots.push({ messages: foldCompleted(body, round), finished: true });
  }

  // 预算只数「已结束的轮」：未结束的轮是中断的唯一记录，永不进预算
  const sizes = slots.map((s) => (s.finished ? estimateTokens(s.messages) : 0));
  const total = sizes.reduce((a, b) => a + b, 0);
  const budget = Math.max(0, Math.round(opts.budgetTokens));
  const target = Math.floor(budget * opts.keepRatio);

  const droppedIdx = new Set<number>();
  if (budget > 0 && total > budget) {
    // 从最老的已结束轮开始丢，丢到「留下来的不超过预算 × keepRatio」为止。
    // 不丢到正好卡在预算上：那样每加一轮就再次触发，缓存前缀每轮都移动，比省下的 token 更贵。
    let rest = total;
    for (let i = 0; i < slots.length && rest > target; i++) {
      if (!slots[i]!.finished) continue;
      rest -= sizes[i]!;
      droppedIdx.add(i);
    }
  }

  const startMessage = (summary: string): ShapeMessage => {
    if (start.marker) return { ...start.marker, content: summary };
    return {
      role: "custom",
      customType: AMICREW_SHAPING_CUSTOM_TYPE,
      content: summary,
      display: false,
      timestamp: start.timestamp,
    };
  };

  // 不换轮时：旧摘要（在 messages 里的那条 / 内存里记的那段）要原样留着
  const keepMarker: ShapeMessage[] =
    start.summary !== undefined ? [startMessage(start.summary)] : [];

  const foldedOnly: ShapeMessage[] = [
    ...head,
    ...keepMarker,
    ...slots.flatMap((s) => s.messages),
  ];

  const keptSlots = slots.filter((_, i) => !droppedIdx.has(i));
  const droppedRounds = [...droppedIdx].sort((a, b) => a - b).map((i) => slots[i]!.messages);
  const dropped = droppedRounds.flat();

  const withSummary = (summary: string): ShapeMessage[] => [
    ...head,
    startMessage(summary),
    ...keptSlots.flatMap((s) => s.messages),
  ];

  // 锚点：下次请求里摘要该插在哪（第一条保留消息之前；全都丢了就记在最后一条之后）
  const firstKept = keptSlots[0]?.messages[0];
  const lastMessage = messages[messages.length - 1];
  const anchor: { before?: string; after?: string } = firstKept
    ? { before: fingerprint(firstKept) }
    : lastMessage
      ? { after: fingerprint(lastMessage) }
      : {};

  // 记账用：这条摘要属于第几层（不是起点时说明会话里还没有摘要消息）
  const level =
    messages.filter(isShapingMarker).length +
    (start.summary !== undefined || droppedIdx.size > 0 ? 1 : 0);

  return {
    // 换轮也算「变了」：纯文字的历史没有过程可丢，但超预算时仍然要换摘要
    changed: droppedIdx.size > 0 || !sameMessages(foldedOnly, messages),
    messages: foldedOnly,
    dropped,
    anchor,
    ...(start.summary !== undefined ? { prevSummary: start.summary } : {}),
    commit(summary: string): void {
      if (!opts.sessionKey) return;
      memo.set(opts.sessionKey, { summary, ...anchor });
    },
    withSummary,
    stats: {
      level,
      keepRatio: opts.keepRatio,
      tokensBefore: estimateTokens(messages),
      tokensAfter: estimateTokens(withSummary(start.summary ?? "")),
      folded,
      dropped: droppedIdx.size,
      kept: keptSlots.length,
    },
  };
}

function sameMessages(a: readonly ShapeMessage[], b: readonly ShapeMessage[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ── 摘要（唯一的模型调用）──────────────────────────────────────────────

/** 把要换掉的那批轮渲染成摘要请求的正文。 */
export function renderTranscript(rounds: readonly ShapeMessage[]): string {
  const lines: string[] = [];
  for (const m of rounds) {
    if (isPreambleSummary(m)) {
      lines.push(`【早先的压缩摘要】${summaryTextOf(m)}`);
      continue;
    }
    if (m.role === "assistant") {
      const text = textOf(m).trim();
      if (text) lines.push(`【模型】${text}`);
      continue;
    }
    if (isAuthored(m)) {
      const text = textOf(m).trim();
      if (text) lines.push(`【用户】${text}`);
    }
  }
  return lines.join("\n\n");
}

/**
 * 长度交代：把目标长度告诉模型，**我们不做任何事后截断**。
 *
 * 截断只能按句或按字硬切，切出来是半句话，而摘要里最要紧的往往就是最后一句。
 */
export function lengthGuidance(targetTokens: number): string {
  const chars = Math.round(targetTokens / CJK_TOKENS_PER_CHAR);
  return `长度：控制在 ${targetTokens} token（≈${chars} 汉字）以内。`;
}

/**
 * 摘要调用的生成上限下限：thinking 也算进 maxTokens，而有的端点**强制开 thinking**
 * （MiniMax anthropic 兼容端点：`thinking.type="disabled"` 直接 400 invalid params），
 * 所以不能靠关 thinking 省额度，只能把上限给宽。多给的额度不产生费用。
 */
const SUMMARY_MIN_OUTPUT_CAP = 16000;

export type SummarizeOptions = {
  config: ShapingConfig;
  /** 本次请求的模型（`summaryModel` 没配时用它） */
  model?: unknown;
};

/**
 * 把切点之前那批轮整批摘成一段话。
 *
 * 形态照 `continuityJudge.ts`：一次独立于会话的小调用 —— 不建回合、不进历史、不投递渠道，
 * 也不会重入 context 钩子。**永不抛错**：任何异常都返回 undefined（调用方据此「这批轮不丢、下轮再试」）。
 */
export async function summarizeRounds(
  input: { prevSummary?: string; rounds: readonly ShapeMessage[] },
  opts: SummarizeOptions,
): Promise<string | undefined> {
  const parts: string[] = [];
  if (input.prevSummary) parts.push(`【更早的摘要】\n${input.prevSummary}`);
  const transcript = renderTranscript(input.rounds);
  if (transcript) parts.push(transcript);
  if (parts.length === 0) return undefined;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.config.summaryTimeoutMs);
  try {
    const runtime = await getModelRuntime();
    const resolved = opts.config.summaryModel
      ? await resolveModel(opts.config.summaryModel)
      : undefined;
    const model = (resolved?.model ?? opts.model) as
      | Parameters<typeof runtime.completeSimple>[0]
      | undefined;
    if (!model) return undefined;

    // 目标只进提示词；上限给宽（见 SUMMARY_MIN_OUTPUT_CAP），真撞上也不截
    const outputCap = Math.max(
      Math.round(opts.config.summaryMaxTokens * 2),
      SUMMARY_MIN_OUTPUT_CAP,
    );

    const message = await runtime.completeSimple(
      model,
      {
        systemPrompt: `${opts.config.summaryPrompt}\n\n${lengthGuidance(opts.config.summaryMaxTokens)}`,
        messages: [
          {
            role: "user",
            content: parts.join("\n\n"),
            // 不读时钟：用被摘要内容里最早的时刻，同一份输入每次都是同一份请求
            timestamp: earliestTimestamp(input.rounds) ?? 0,
          },
        ],
      },
      {
        // 思考强度按配置：默认 low。给 off 也可能被端点拒（MiniMax 强制 adaptive），
        // 那种情况摘要会失败并进冷却 —— 页面上提示过，不在这里暗中改档。
        reasoning: opts.config.summaryThinking,
        // 生成上限给宽：模型按提示词的目标长度写，写超了也让它把句子说完
        maxTokens: outputCap,
        maxRetries: 0,
        temperature: 0,
        signal: controller.signal,
      },
    );
    if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
    if (message.stopReason === "length") {
      // 连宽上限都写满：留着（半句也好过没有），但记账，便于判断目标是不是定小了
      log(`[shaping] summary hit length cap (${outputCap})`);
    }
    let text = "";
    for (const block of message.content) {
      if (block.type === "text") text += block.text;
    }
    text = text.trim();
    if (!text) return undefined;
    return `${SUMMARY_GUIDE}\n${text}`;
  } catch (err) {
    log(`[shaping] summary failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function earliestTimestamp(messages: readonly ShapeMessage[]): number | undefined {
  let min: number | undefined;
  for (const m of messages) {
    const ts = m.timestamp;
    if (typeof ts !== "number" || !Number.isFinite(ts)) continue;
    if (min === undefined || ts < min) min = ts;
  }
  return min;
}

// ── 记账 ────────────────────────────────────────────────────────────────

function k(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(Math.round(tokens));
}

/**
 * 上次打过的折叠形态（按会话）。
 *
 * 一个回合有几十次工具调用 → 几十次请求，其中绝大多数请求的形态完全一样
 * （在飞的那轮还在飞、已结束的轮凑数不变），逐次打印就是几十行重复日志。
 * 所以只按「形态」记账：形态变了才打一行，没变就静默。
 *
 * 形态取 `mode + level + folded + dropped + kept`，**不含 token 数** —— token 每次
 * 请求都在变（工具结果进来），带上就等于每行都「变了」。
 */
const lastPlanShape = new Map<string, string>();

/** 清掉记账去重记忆（测试用）。 */
export function clearPlanLog(sessionKey?: string): void {
  if (sessionKey === undefined) lastPlanShape.clear();
  else lastPlanShape.delete(sessionKey);
}

/** 一行记账（只用于排障，不影响行为）。同一会话的同一形态只打一次。 */
export function logPlan(
  botId: string,
  plan: ShapingPlan,
  mode: "fold" | "summary",
  sessionKey?: string,
): void {
  const s = plan.stats;
  const key = sessionKey ?? botId;
  const shape = `${mode}|${s.level}|${s.folded}|${s.dropped}|${s.kept}`;
  const same = lastPlanShape.get(key) === shape;
  lastPlanShape.set(key, shape);
  if (same) return;
  log(
    `[shaping] bot=${botId} ${mode === "summary" ? "start=summary" : "fold=only"} level=${s.level} ` +
      `${k(s.tokensBefore)}→${k(s.tokensAfter)} folded=${s.folded} dropped=${s.dropped} kept=${s.kept} ` +
      `(budget ×${Math.round(s.keepRatio * 100)}%)`,
  );
}

export function logSummary(botId: string, rounds: number, text: string, ms: number, entryId?: string): void {
  log(
    `[shaping] summary bot=${botId} rounds=${rounds} ms=${ms} → ok, +${text.length}ch` +
      (entryId ? `, entry=${entryId}` : ""),
  );
}

export function logSummaryFailed(botId: string, rounds: number, ms: number, reason: string): void {
  log(`[shaping] summary bot=${botId} rounds=${rounds} ms=${ms} → ${reason}, keep ${rounds} rounds`);
}
