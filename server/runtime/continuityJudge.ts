/**
 * 连续对话判定器 —— 「这句话是当前任务的补充，还是一件要等下一轮的新事？」
 *
 * 一次**独立于会话**的小量 LLM 调用。
 *   - 不进会话历史 → 判定不会污染模型上下文；
 *   - 不建回合 → 界面不会多出一轮；
 *   - 不投递渠道 → 飞书不刷屏。
 *
 * 判定是「系统内部动作」，它本身不该出现在任何对话里。
 *
 * 安全底线（方案 D2）：**判定失败一律降级为 `next`**。
 * 误判成 steer 会污染正在跑的任务（模型可能半途改方向，产出不可预期）；
 * 误判成 next 只是稍晚一点，语义无损。所以这个函数**永不抛错**。
 */
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { log, logError } from "../log.ts";
import { getModelRuntime, resolveModel } from "./modelRuntime.ts";

/** 判定结论。 */
export type JudgeVerdict =
  /** 插进当前回合（steer）。 */
  | "steer"
  /** 等当前回合跑完，作为下一轮开始。 */
  | "next";

export type JudgeOptions = {
  /** 判定用的模型 `provider/modelId`；缺省用 `fallbackModelRef`。 */
  modelRef?: string;
  /**
   * 回退模型（一般是 Bot 自己的模型）。
   *
   * 首选模型解析不出来、或调用失败 / 输出为空时用它再判一次 ——
   * 「换了个没配置的模型就把分流关掉」是不可接受的降级。
   */
  fallbackModelRef?: string;
  /** 当前正在进行的任务摘要（原始指令 + 最近用到的工具）。 */
  taskSummary: string;
  /** 用户新发的那句话。 */
  newText: string;
  /** 单次判定超时（毫秒）—— 每次尝试各算各的，超时按 `next` 处理。 */
  timeoutMs?: number;
  /** 全部尝试的总预算（毫秒）；缺省 {@link DEFAULT_TOTAL_TIMEOUT_MS}。 */
  totalTimeoutMs?: number;
  /** 每次尝试的输出 token 上限。 */
  maxTokens?: number;
  /**
   * 思考等级（传给模型的 `reasoning`）。
   * 缺省不传 —— 由模型自己定（有的模型默认先思考，会把预算花在 thinking 上）。
   */
  reasoning?: ThinkingLevel;
  /** 日志里标识是哪个 Bot 在判定（只用于留痕）。 */
  botId?: string;
};

/**
 * 默认单次超时。
 *
 * 3 秒对**不带思考**的快模型够用，但对带 thinking 的模型卡在临界线（2026-12-10 实测
 * opendesign/claude-haiku-5.5 回一个字符耗时 2.4-4.1s）。判定卡掉就是降级成「下一轮」，
 * 而「下一轮」的语义完全错误 —— 宁可多等两秒，也不能把补充当新事。
 */
const DEFAULT_TIMEOUT_MS = 5000;
/**
 * 全部尝试的总预算。
 *
 * 首选超时后才轮到回退，所以最坏等待不是一个 timeoutMs 而是一串 ——
 * 没有总预算卡着，加了候选模型就等于把 submit 的阻塞时间无限拉长。
 */
const DEFAULT_TOTAL_TIMEOUT_MS = 8000;
/**
 * 默认输出上限。
 *
 * 早先给 16（「一个字符够了」）—— 对**不带思考**的模型成立，对带 thinking 的模型
 * 就是灾难：思考块先把 16 个 token 吃光，正文永远不出现，`stopReason` 还是 error，
 * 于是判定恒定降级成 `next`（2026-12-10 实测 opendesign/deepseek-v4.1-flash
 * 连续 8 次全部如此）。512 够思考块 + 一个字符，成本仍可忽略。
 */
const DEFAULT_MAX_TOKENS = 512;

/**
 * 判定提示词。
 *
 * 写法要点：
 *   - 只给「当前任务摘要」而不是整段历史 → 输入小、花钱少；
 *   - 明确列出两种情形各是什么 → 判定的分歧点在「相关性」，不在「礼貌程度」；
 *   - 要求**只输出一个字符** → 解析简单，maxTokens 也压得住。
 */
function buildPrompt(taskSummary: string, newText: string): string {
  return [
    "你在判断一条新消息与当前正在执行的任务的关系。",
    "",
    "【当前任务】",
    taskSummary,
    "",
    "【用户新发的话】",
    newText,
    "",
    "判定规则：",
    "- 若新发的话是对当前任务的补充、修改、细化、追问或纠错（可以在当前任务执行过程中被采纳），输出 S。",
    "- 若新发的话与当前任务无关，是一件要等当前任务做完之后才开始的新事情，输出 N。",
    "",
    "只输出一个字符 S 或 N，不要输出任何其它内容。",
  ].join("\n");
}

/**
 * 解析判定输出。
 *
 * 只看第一个非空白字符：模型偶尔会答 "S" / "S." / "STEER" / "S（相关）"，
 * 首个字符已经足够判别；无法判别时保守地当 `next`。
 */
export function parseVerdict(text: string): JudgeVerdict {
  const t = (text ?? "").trim();
  if (!t) return "next";
  const first = t[0]!.toUpperCase();
  if (first === "S") return "steer";
  return "next";
}

/** 从 AssistantMessage 的 content 块里拼出纯文本。 */
function extractText(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === "string" ? content : "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const t = (block as { text?: unknown }).text;
      if (typeof t === "string") parts.push(t);
    }
  }
  return parts.join("");
}

/**
 * 判定一条新消息的归属。
 *
 * **永不抛错**：任何异常（拿不到模型 / 429 / 超时 / 解析不出）都返回 `next`。
 */
/** 一次尝试的结果：拿到 verdict 算成功，否则带原因（交给下一个候选模型）。 */
type AttemptResult =
  | { ok: true; verdict: JudgeVerdict; stop: string; outTokens: number; text: string }
  | { ok: false; reason: string; /** 模型返回的错误（若有）；排查 429 / 鉴权 / 模型名写错全靠它。 */ error?: string };

/** 拿一个模型判一次；任何失败都只返回原因，不抛。 */
async function attempt(
  modelRef: string,
  opts: {
    taskSummary: string;
    newText: string;
    maxTokens: number;
    timeoutMs: number;
    reasoning?: ThinkingLevel;
  },
): Promise<AttemptResult> {
  if (opts.timeoutMs <= 0) return { ok: false, reason: "超时" };

  let model: unknown;
  try {
    const resolved = await resolveModel(modelRef);
    if (!resolved) return { ok: false, reason: "模型不可用" };
    model = resolved.model;
  } catch (err) {
    return { ok: false, reason: `解析失败：${errText(err)}` };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    const runtime = await getModelRuntime();
    const message = await runtime.completeSimple(
      model as Parameters<typeof runtime.completeSimple>[0],
      {
        messages: [
          {
            role: "user",
            content: buildPrompt(opts.taskSummary, opts.newText),
            timestamp: Date.now(),
          },
        ],
      },
      {
        maxTokens: opts.maxTokens,
        maxRetries: 0,
        temperature: 0,
        signal: controller.signal,
        ...(opts.reasoning ? { reasoning: opts.reasoning } : {}),
      },
    );
    const text = extractText(message.content);
    const outTokens = Number(
      (message.usage as { output?: unknown } | undefined)?.output ?? 0,
    );
    const stop = String(message.stopReason ?? "?");
    const modelError = (message as { errorMessage?: unknown }).errorMessage;
    // 空输出 = 这次没答上来（典型的「预算被思考块吃光」或模型直接报错），换下一个候选再试
    if (message.stopReason === "error" || text.trim() === "") {
      return {
        ok: false,
        reason: `空输出 stop=${stop} out=${outTokens}`,
        ...(typeof modelError === "string" && modelError !== "" ? { error: modelError } : {}),
      };
    }
    return { ok: true, verdict: parseVerdict(text), stop, outTokens, text };
  } catch (err) {
    return { ok: false, reason: controller.signal.aborted ? "超时" : errText(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 判定一条新消息的归属。
 *
 * **永不抛错**：任何异常（拿不到模型 / 429 / 超时 / 解析不出）都返回 `next`。
 *
 * 依次尝试 `modelRef`、`fallbackModelRef`（去重），**每次尝试各给一份 `timeoutMs`**：
 * 首选超时就该轮到回退，而不是把预算一块儿耗光。
 * 因此 submit 最坏等待 = 候选数 × timeoutMs（默认 2 × 3s，只在首选超时才会走到）。
 * 每次都留一条日志 —— 判定是「用户看不见的分流决策」，不留痕就只能靠逆推。
 */
export async function judgeContinuity(opts: JudgeOptions): Promise<JudgeVerdict> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = started + (opts.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS);
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  const bot = opts.botId ?? "?";

  const candidates = [opts.modelRef, opts.fallbackModelRef].filter(
    (ref, i, arr): ref is string => !!ref && arr.indexOf(ref) === i,
  );
  const thinking = opts.reasoning ? ` thinking=${opts.reasoning}` : "";
  if (candidates.length === 0) {
    log(`[continuity] judge bot=${bot} verdict=next ms=0 原因=没有可用模型`);
    return "next";
  }

  const notes: string[] = [];
  for (const modelRef of candidates) {
    const budget = Math.min(timeoutMs, deadline - Date.now());
    if (budget <= 0) {
      notes.push(`${modelRef}: 总预算已耗尽`);
      continue;
    }
    const res = await attempt(modelRef, {
      taskSummary: opts.taskSummary,
      newText: opts.newText,
      maxTokens,
      timeoutMs: budget,
      ...(opts.reasoning ? { reasoning: opts.reasoning } : {}),
    });
    if (res.ok) {
      log(
        `[continuity] judge bot=${bot} model=${modelRef}${thinking} verdict=${res.verdict} ` +
          `ms=${Date.now() - started} stop=${res.stop} out=${res.outTokens} ` +
          `text=${JSON.stringify(res.text.slice(0, 40))}`,
      );
      return res.verdict;
    }
    // 失败也要留痕：模型报错（429 / 鉴权 / 模型名写错）和超时长得一样，
    // 不打原因就只能看到「判定总是 next」而不知道卡在哪
    notes.push(`${modelRef}${thinking}: ${res.reason}${res.error ? ` 错误=${res.error}` : ""}`);
    logError(
      `[continuity] judge bot=${bot} model=${modelRef}${thinking} 判定失败 ` +
        `ms=${Date.now() - started} 原因=${res.reason}${res.error ? ` 错误=${res.error}` : ""}`,
    );
  }

  log(
    `[continuity] judge bot=${bot} verdict=next（降级）ms=${Date.now() - started} ` +
      `原因=${notes.join(" | ")}`,
  );
  return "next";
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
