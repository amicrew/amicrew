/**
 * 用量提取 —— pi 的 assistant message 里带 usage，字段名各 provider 不完全一致。
 *
 * 这里做**宽松**提取：拿不到就返回 undefined，绝不猜。
 *
 * 上游依赖归一后的 usage 形如：
 *   { input, output, cacheRead, cacheWrite, totalTokens, cost: { input, output, cacheRead, cacheWrite, total } }
 * 注意 cost 是**对象**（分项计价 + 合计），不是数字 —— 早期实现按 number 取，
 * 结果 costUsd 永远是 undefined，状态栏的金额从未显示过。
 */
import type { Usage } from "../protocol/types.ts";

/** 取一个有限数字（非数字 / NaN / Infinity 一律当 0）。 */
function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** cost：兼容「数字」与「分项对象」两种形态，取合计。 */
function extractCost(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (raw && typeof raw === "object") {
    const total = (raw as { total?: unknown }).total;
    if (typeof total === "number" && Number.isFinite(total)) return total;
  }
  return undefined;
}

export function extractUsage(message: unknown): Usage | undefined {
  if (!message || typeof message !== "object") return undefined;
  const raw = (message as { usage?: Record<string, unknown> }).usage;
  if (!raw || typeof raw !== "object") return undefined;

  const input = num(raw.input ?? raw.inputTokens ?? raw.promptTokens);
  const output = num(raw.output ?? raw.outputTokens ?? raw.completionTokens);
  const cacheRead = num(raw.cacheRead ?? raw.cacheReadTokens ?? raw.cache_read_input_tokens);
  const cacheWrite = num(raw.cacheWrite ?? raw.cacheWriteTokens ?? raw.cache_creation_input_tokens);
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return undefined;

  const cost = extractCost(raw.cost);
  const total = num(raw.totalTokens) || input + output + cacheRead + cacheWrite;
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: total,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(cost !== undefined ? { costUsd: cost } : {}),
  };
}

/**
 * 累加两次请求的用量 —— 一个回合里模型可能被调用多次（工具循环）。
 *
 * token 类字段**累加**；上下文类字段（contextTokens / contextWindow /
 * contextPercent）取**最新一次**的值 —— 它们描述的是「当前上下文占用」，
 * 不是消耗量，累加没有意义。
 */
export function accumulateUsage(prev: Usage | undefined, next: Usage): Usage {
  if (!prev) return { ...next };
  const out: Usage = {
    inputTokens: prev.inputTokens + next.inputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    totalTokens: prev.totalTokens + next.totalTokens,
  };
  const cacheRead = (prev.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0);
  if (cacheRead > 0) out.cacheReadTokens = cacheRead;
  const cacheWrite = (prev.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0);
  if (cacheWrite > 0) out.cacheWriteTokens = cacheWrite;
  const cost = (prev.costUsd ?? 0) + (next.costUsd ?? 0);
  if (cost > 0) out.costUsd = cost;
  if (next.contextTokens !== undefined) out.contextTokens = next.contextTokens;
  if (next.contextWindow !== undefined) out.contextWindow = next.contextWindow;
  if (next.contextPercent !== undefined) out.contextPercent = next.contextPercent;
  return out;
}
