/**
 * 记忆预算。
 *
 * 预算落**Bot 级** `bot.json › memory`（与页面同一作用域）：
 *   - 不搞「全局默认 + Bot 覆盖」两层：改一个 Bot 的预算不许悄悄改别人的；
 *   - 不进协议 `Bot` 类型：前端不靠 `bots` 广播带它，单独 `memory.get` 取。
 *
 * 落盘 snake（`total_limit` / `long_percent`），对外 camel（`totalLimit` / `longPercent`）。
 * 派生值只在内存里算：`longLimit = round(total × p / 100)`、`recentLimit = total - longLimit`
 * —— 两个区永远加起来正好等于总量（round 的误差归给近期区）。
 */
import { paths, readJsonFile } from "../paths.ts";

/** 缺省总上限（字符）。
 *
 * 近期区现在装的是「每天一条主线摘要」：7 天 × （200 字正文 + `- [YYYY-MM-DD] ` 前缀）
 * ≈ 1505 字。原来的 2000 / 70%（近期只剩 600）装不下两天的量，
 * 所以总上限抬到 3200、两区对半（1600 / 1600）。
 */
export const DEFAULT_TOTAL_LIMIT = 3200;
/** 缺省长期区占比（%）。 */
export const DEFAULT_LONG_PERCENT = 50;

/**
 * 夹取范围。
 *
 * 上限封顶 8000：这段每回合都进提示词，8000 字符约 2–3k token，再大就是纯烧钱。
 * 下限 500：低于这个数，两区连「一条决定 + 一条未完成」都放不下。
 */
export const MIN_TOTAL_LIMIT = 500;
export const MAX_TOTAL_LIMIT = 8000;
export const MIN_LONG_PERCENT = 30;
export const MAX_LONG_PERCENT = 90;

/** 生效中的预算（派生值已算好）。 */
export type MemoryBudget = {
  totalLimit: number;
  longPercent: number;
  longLimit: number;
  recentLimit: number;
};

/** 可写的预算入参（新值缺省 = 保持原值）。 */
export type MemoryBudgetInput = {
  totalLimit?: number;
  longPercent?: number;
};

/** `bot.json` 里的落盘形态。 */
export type MemoryBudgetFile = {
  total_limit?: number;
  long_percent?: number;
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 归一化 + 派生（任何来源的输入都过这里，页面 / 工具不会各算各的）。 */
export function normalizeBudget(input?: MemoryBudgetInput): MemoryBudget {
  const totalLimit = clampInt(
    input?.totalLimit,
    MIN_TOTAL_LIMIT,
    MAX_TOTAL_LIMIT,
    DEFAULT_TOTAL_LIMIT,
  );
  const longPercent = clampInt(
    input?.longPercent,
    MIN_LONG_PERCENT,
    MAX_LONG_PERCENT,
    DEFAULT_LONG_PERCENT,
  );
  const longLimit = Math.round((totalLimit * longPercent) / 100);
  return { totalLimit, longPercent, longLimit, recentLimit: totalLimit - longLimit };
}

/** 解析 `bot.json › memory`（snake → camel），空 / 非法一律退回缺省。 */
export function readBudget(botId: string): MemoryBudget {
  const file = readJsonFile<{ memory?: MemoryBudgetFile }>(paths.botConfigFile(botId));
  const raw = file?.memory;
  const input: MemoryBudgetInput = {};
  if (raw?.total_limit !== undefined) input.totalLimit = raw.total_limit;
  if (raw?.long_percent !== undefined) input.longPercent = raw.long_percent;
  return normalizeBudget(input);
}

/** 落盘形态（只包含归一化后的两个旋钮，派生值不存）。 */
export function toBudgetFile(budget: MemoryBudget): Required<MemoryBudgetFile> {
  return { total_limit: budget.totalLimit, long_percent: budget.longPercent };
}
