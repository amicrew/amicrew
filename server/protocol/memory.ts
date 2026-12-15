/**
 * 记忆的 RPC 入参 / 返回类型。
 *
 * 五个方法全部是 **Bot 级**（`botId` 必填）：记忆挂在 `bots/<id>/` 下，
 * 进谁的配置就改谁的记忆，没有「全局视角改 Bot 级文件」的作用域错位。
 *
 * 字数口径 `usage` = 两区条目正文字符数之和（口径唯一定义在
 * `memory/store.ts` 的 `usageOf`）；页面为了边打字边显示另有一份同名算法，
 * 两者必须一致，靠 `test/memory-p5.test.ts` 兜住。
 */
import type { MemoryBudget } from "../memory/budget.ts";
import type { MemoryUsage } from "../memory/store.ts";

export type MemoryUsageDto = MemoryUsage;
export type MemoryBudgetDto = MemoryBudget;

/** `memory-state.json` —— 提取游标与上次复盘结果。 */
export type MemoryStateDto = {
  lastExtractDate?: string;
  lastDreamAt?: number;
  lastDreamStatus?: "ok" | "failed";
  lastDreamError?: string;
};

// ── memory.get ──────────────────────────────────────────────────────────

export type MemoryGetParams = { botId: string };

export type MemoryGetResult = {
  /** MEMORY.md 绝对路径（页面在标题下方显示，方便手工定位） */
  path: string;
  /** 文件原文（不存在 = 空串） */
  text: string;
  usage: MemoryUsageDto;
  budget: MemoryBudgetDto;
  state: MemoryStateDto;
  /** 备份份数（历史面板的「保留 N 份」） */
  backupCount: number;
};

// ── memory.set ──────────────────────────────────────────────────────────

export type MemorySetParams = { botId: string; text: string };

export type MemorySetResult = {
  /** 落盘后的各区字数 */
  usage: MemoryUsageDto;
  /** 规范化后的正文（两区标题恒在；页面用返回值覆盖输入框） */
  text: string;
  /** 本次滚出窗口的近期区条数 */
  expired: number;
};

// ── memory.setBudget ────────────────────────────────────────────────────

export type MemorySetBudgetParams = {
  botId: string;
  /** 总上限（字符）；不传 = 保持原值 */
  totalLimit?: number;
  /** 长期区占比（%）；不传 = 保持原值 */
  longPercent?: number;
};

export type MemorySetBudgetResult = { budget: MemoryBudgetDto };

// ── memory.history / memory.backup ──────────────────────────────────────

export type MemoryHistoryItem = {
  /** `YYYY-MM-DD_HHMMSS-<ai|ui>.md` */
  name: string;
  at: string;
  source: "ai" | "ui";
  bytes: number;
};

export type MemoryHistoryParams = { botId: string; limit?: number };
export type MemoryHistoryResult = { items: MemoryHistoryItem[] };

export type MemoryBackupParams = { botId: string; name: string };
export type MemoryBackupResult = MemoryHistoryItem & { text: string };
