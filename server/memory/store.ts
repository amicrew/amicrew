/**
 * MEMORY.md 读写。
 *
 * 两区 + 滑动窗口 + 预算，全部是**确定性逻辑**，所以放在代码里而不是交给模型
 * （模型看不到 botId，也数不准字数）：
 *
 *   - 格式：`## 长期` / `## 近期`，每条 `- [YYYY-MM-DD] 内容`；
 *     日期是「这条信息的发生日」，不是写入日；
 *   - 近期区 7 天窗口**由代码滚出**（按条目日期，不靠模型自觉）；
 *   - 预算超限 → **拒绝写入**并回报各区字数（工具不替模型挑内容）；
 *   - 落盘一律 `writeFileAtomic`：记忆写一半比不写更糟；
 *   - 写前把旧文件备份到 `memory-backup/YYYY-MM-DD_HHMMSS-<ai|ui>.md`，
 *     保留 7 天 + 最多 60 份（写坏了能手工回滚，不用问模型）。
 *
 * 字数口径（页面与工具必须一致）：**两区条目行的字符数之和**，
 * 不含 `## 长期` / `## 近期` 标题行与空行。条目行 = `- [日期] 正文`，
 * 含续行（缩进的多行条目按一条算）。
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDir, paths, writeFileAtomic, readJsonFile, writeJsonFile } from "../paths.ts";
import { ProtocolError } from "../protocol/errors.ts";
import { systemTimezone, zonedParts } from "../cron/schedule.ts";
import { dateKey } from "./export.ts";
import { readBudget, type MemoryBudget } from "./budget.ts";

/** 近期区的滑动窗口（天）。 */
export const RECENT_WINDOW_DAYS = 7;

/** 记忆备份保留天数。 */
export const BACKUP_KEEP_DAYS = 7;
/** 记忆备份份数上限（防某个自动流程刷盘写满磁盘）。 */
export const MAX_BACKUPS = 60;

/** 注入侧兜底截断的倍数（防用户手改文件绕过预算校验）。 */
export const PROMPT_TRUNCATE_FACTOR = 1.25;
const PROMPT_TRUNCATE_MARK = "…（记忆过长已截断）";

export type MemoryZone = "long" | "recent";

export const ZONES: readonly MemoryZone[] = ["long", "recent"];
export const ZONE_LABELS: Record<MemoryZone, string> = { long: "长期", recent: "近期" };

/** 一条记忆。 */
export type MemoryEntry = {
  /** 条目日期 `YYYY-MM-DD`；解析不出（用户手写）时 undefined */
  date?: string;
  /** 正文（不含 `- [日期] ` 前缀；可含换行 = 续行） */
  text: string;
};

export type MemoryZones = { long: MemoryEntry[]; recent: MemoryEntry[] };

export type MemoryUsage = { long: number; recent: number; total: number };

/** 键名 → 标题（渲染顺序固定：长期在前）。 */
const ZONE_HEADERS: Record<MemoryZone, string> = { long: "## 长期", recent: "## 近期" };
const HEADER_TO_ZONE: Record<string, MemoryZone> = {
  "## 长期": "long",
  "## 近期": "recent",
};

const ENTRY_WITH_DATE = /^-\s+\[(\d{4}-\d{2}-\d{2})\]\s*(.*)$/;
const ENTRY_NO_DATE = /^-\s+(.*)$/;
const FENCE = /^```[\w-]*$/;

/** 剥 markdown 围栏（模型偶尔会整段包在 ```markdown 里）。 */
export function stripFences(text: string): string {
  return text
    .split("\n")
    .filter((line) => !FENCE.test(line.trim()))
    .join("\n");
}

/**
 * 把一段文本解析成条目列表（不看区标题）。
 *
 * 规则极简，两边各写一份也难跑偏（验收第 10 条兜底）：
 *   - `- ` 开头的行开一条新条目；
 *   - 缩进（空格 / tab）的非空行是上一条的续行，用 `\n` 连起来；
 *   - 空行与标题行忽略。
 */
export function parseEntries(text: string): MemoryEntry[] {
  const out: MemoryEntry[] = [];
  for (const raw of stripFences(text).split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.trim() === "") continue;
    if (/^#{1,6}\s/.test(line)) continue;
    const withDate = ENTRY_WITH_DATE.exec(line);
    if (withDate) {
      out.push({ date: withDate[1]!, text: withDate[2]!.trim() });
      continue;
    }
    const bare = ENTRY_NO_DATE.exec(line);
    if (bare) {
      out.push({ text: bare[1]!.trim() });
      continue;
    }
    if (/^\s/.test(line) && out.length > 0) {
      const last = out[out.length - 1]!;
      last.text = `${last.text}\n${line.trim()}`;
    }
    // 其它自由行（说明文字等）丢弃：记忆文件只认条目
  }
  return out;
}

/** 解析整份 MEMORY.md（两区）。 */
export function parseMemory(text: string): MemoryZones {
  const zones: MemoryZones = { long: [], recent: [] };
  let current: MemoryZone | undefined;
  let buffer: string[] = [];
  const flush = (): void => {
    if (current && buffer.length > 0) zones[current].push(...parseEntries(buffer.join("\n")));
    buffer = [];
  };
  for (const raw of stripFences(text).split("\n")) {
    const line = raw.replace(/\r$/, "");
    const zone = HEADER_TO_ZONE[line.trim()];
    if (zone) {
      flush();
      current = zone;
      continue;
    }
    // 其它级别的标题（如 `# 记忆`）不影响分区，但也不要把它当条目
    if (/^#{1,6}\s/.test(line) && !zone) continue;
    if (!current) continue;
    buffer.push(line);
  }
  flush();
  return zones;
}

/**
 * 页面的「整份保存」解析：缺两区标题时**自动归到长期区**，不丢内容。
 *
 * 与工具的差别是刻意的：`amicrew_memory(write)` 缺标题直接报错 —— 那是给模型的护栏
 * （它有能力按格式重写）；页面是人在编辑，粘一堆条目进来报错太粗暴。
 * 但也**不能静默丢** —— `parseMemory` 会把第一个 `##` 之前的行全丢掉。
 * 归到长期而不是近期，是因为近期区有 7 天窗口：把用户粘进来的旧条目
 * 悄悄滚出窗口，是比「分错区」更糟的失败方式（看得见 vs 看不见）。
 */
export function parseMemoryLoose(text: string): MemoryZones {
  if (/^##\s*(长期|近期)\s*$/m.test(text)) return parseMemory(text);
  return { long: parseEntries(text), recent: [] };
}

/**
 * 一条记忆渲染成文本（含日期前缀）。
 *
 * 续行**必须重新缩进** —— 否则多行条目落盘后第二行变成无主自由行，
 * 下次解析就被丢掉（写入-读取往返会静默截断内容）。
 */
export function renderEntry(entry: MemoryEntry): string {
  const head = entry.date ? `- [${entry.date}] ${entry.text}` : `- ${entry.text}`;
  const [first, ...rest] = head.split("\n");
  return [first!, ...rest.map((line) => (line.trim() === "" ? "" : `  ${line}`))].join("\n");
}

/** 渲染整份 MEMORY.md（两区标题恒在，空区只留标题）。 */
export function renderMemory(zones: MemoryZones): string {
  const blocks = ZONES.map((zone) => {
    const lines = zones[zone].map(renderEntry);
    return lines.length > 0
      ? `${ZONE_HEADERS[zone]}\n${lines.join("\n")}`
      : ZONE_HEADERS[zone];
  });
  return `${blocks.join("\n\n")}\n`;
}

/** 各区字数（口径见文件头注）。 */
export function usageOf(zones: MemoryZones): MemoryUsage {
  const long = zones.long.reduce((sum, e) => sum + renderEntry(e).length, 0);
  const recent = zones.recent.reduce((sum, e) => sum + renderEntry(e).length, 0);
  return { long, recent, total: long + recent };
}

/** 条目是否已过期（近期区 7 天窗口）；日期解析不出的一律保留，不静默删用户内容。 */
function isExpired(entry: MemoryEntry, today: string, days: number): boolean {
  if (!entry.date) return false;
  const diff = dayDiff(entry.date, today);
  if (diff === undefined) return false;
  return diff > days;
}

/** 清掉近期区超窗口的条目，返回删掉几条。 */
export function expireRecent(zones: MemoryZones, now = Date.now()): number {
  const today = dateKey(now);
  const kept = zones.recent.filter((entry) => !isExpired(entry, today, RECENT_WINDOW_DAYS));
  const removed = zones.recent.length - kept.length;
  zones.recent = kept;
  return removed;
}

/** 预算校验：超了抛 INVALID_ARGUMENT，`data.usage` 带各区字数（让模型自己删）。 */
export function assertWithinBudget(usage: MemoryUsage, budget: MemoryBudget): void {
  if (usage.total <= budget.totalLimit) return;
  throw new ProtocolError("INVALID_ARGUMENT", "memory exceeds budget", {
    usage,
    budget,
    message:
      `记忆超预算（${usage.total}/${budget.totalLimit} 字符：` +
      `长期 ${usage.long}/${budget.longLimit}、近期 ${usage.recent}/${budget.recentLimit}）。` +
      "请删减后再写。",
  });
}

/** 读 MEMORY.md（不存在 = 空两区）。 */
export function loadMemory(botId: string): {
  path: string;
  text: string;
  zones: MemoryZones;
  usage: MemoryUsage;
  budget: MemoryBudget;
} {
  const file = paths.botMemoryFile(botId);
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    text = "";
  }
  const zones = parseMemory(text);
  return { path: file, text, zones, usage: usageOf(zones), budget: readBudget(botId) };
}

export type MemoryWriteResult = {
  text: string;
  zones: MemoryZones;
  usage: MemoryUsage;
  budget: MemoryBudget;
  /** 本次滚出的过期条数 */
  expired: number;
  /** 备份文件名（旧文件为空 / 不存在时没有） */
  backup?: string;
};

/**
 * 落盘（**唯一**写入路径 —— 工具与页面都走这里，口径不会漂）。
 *
 * 顺序不能变：清窗口 → 校验预算 → 备份 → 原子写。
 * 先备份再校验会把「被拒绝的写入」也记进历史，页面上的「变更历史」立刻变成噪音。
 */
export function writeMemory(
  botId: string,
  zones: MemoryZones,
  opts: { source: "ai" | "ui"; now?: number } = { source: "ai" },
): MemoryWriteResult {
  const now = opts.now ?? Date.now();
  const budget = readBudget(botId);
  const expired = expireRecent(zones, now);
  const usage = usageOf(zones);
  assertWithinBudget(usage, budget);

  const backup = backupMemory(botId, opts.source, now);
  // 轮转跟着**每一次写入**走：只靠「这次有没有生成备份」的话，
  // 一周没写过记忆就没人清旧快照了
  rotateBackups(botId, now);
  const text = renderMemory(zones);
  writeFileAtomic(paths.botMemoryFile(botId), text);
  return { text, zones, usage, budget, expired, ...(backup ? { backup } : {}) };
}

// ── 备份 ────────────────────────────────────────────────────────────────

const BACKUP_NAME = /^(\d{4}-\d{2}-\d{2})_(\d{6})-(ai|ui)\.md$/;

export type BackupItem = {
  name: string;
  at: string;
  source: "ai" | "ui";
  bytes: number;
};

/** 备份文件名：`YYYY-MM-DD_HHMMSS-<ai|ui>.md`（带时刻与来源，一天写多次不互相覆盖）。 */
function backupName(now: number, source: "ai" | "ui", tz: string): string {
  const p = zonedParts(now, tz);
  const withSeconds = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const pick = (type: string): string => withSeconds.find((x) => x.type === type)?.value ?? "00";
  return `${p.year}-${pad(p.month)}-${pad(p.day)}_${pick("hour")}${pick("minute")}${pick("second")}-${source}.md`;
}

/**
 * 备份当前 MEMORY.md 并轮转。
 *
 * @returns 备份文件名；没有旧内容时不备份（首次写入不该留空快照）
 */
export function backupMemory(
  botId: string,
  source: "ai" | "ui",
  now = Date.now(),
): string | undefined {
  const file = paths.botMemoryFile(botId);
  let old: string;
  try {
    old = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  if (old.trim() === "") return undefined;

  const dir = paths.botMemoryBackupDir(botId);
  ensureDir(dir);
  const name = backupName(now, source, systemTimezone());
  writeFileAtomic(path.join(dir, name), old);
  return name;
}

/** 列出备份（新的在前）。 */
export function listBackups(botId: string): BackupItem[] {
  const dir = paths.botMemoryBackupDir(botId);
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const items: BackupItem[] = [];
  for (const name of files) {
    const m = BACKUP_NAME.exec(name);
    if (!m) continue;
    let bytes = 0;
    try {
      bytes = fs.statSync(path.join(dir, name)).size;
    } catch {
      continue;
    }
    items.push({ name, at: `${m[1]} ${m[2]}`, source: m[3] as "ai" | "ui", bytes });
  }
  // 文件名以日期开头 → 字典序即时间序
  items.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  return items;
}

/**
 * 读一份备份的全文（页面「查看」用，只读）。
 *
 * `name` 必须匹配 `BACKUP_NAME`，且解析后仍在备份目录内 —— 防路径穿越
 * （RPC 参数是外部输入，`../../bot.json` 这种必须先挡住）。
 */
export function readBackup(botId: string, name: string): BackupItem & { text: string } {
  const m = BACKUP_NAME.exec(name);
  const dir = path.resolve(paths.botMemoryBackupDir(botId));
  if (!m || path.dirname(path.resolve(dir, name)) !== dir) {
    throw new ProtocolError("INVALID_ARGUMENT", `备份文件名非法：${name}`, { name });
  }
  let text: string;
  try {
    text = fs.readFileSync(path.resolve(dir, name), "utf8");
  } catch {
    throw new ProtocolError("NOT_FOUND", `备份不存在：${name}`, { name });
  }
  return {
    name,
    at: `${m[1]} ${m[2]}`,
    source: m[3] as "ai" | "ui",
    bytes: Buffer.byteLength(text, "utf8"),
    text,
  };
}

/**
 * 轮转：删 7 天前的，再按「最多 60 份」砍最旧的。
 *
 * 只动匹配 `BACKUP_NAME` 的文件 —— 用户手放进去的东西不碰。
 */
function rotateBackups(botId: string, now: number): void {
  const today = dateKey(now);
  const dir = paths.botMemoryBackupDir(botId);
  const items = listBackups(botId);
  const drop = new Set<string>();
  for (const item of items) {
    const date = item.name.slice(0, 10);
    const diff = dayDiff(date, today);
    if (diff !== undefined && diff > BACKUP_KEEP_DAYS) drop.add(item.name);
  }
  const remaining = items.filter((item) => !drop.has(item.name));
  // listBackups 新的在前 → 超出上限的是尾部
  for (const item of remaining.slice(MAX_BACKUPS)) drop.add(item.name);
  for (const name of drop) {
    try {
      fs.unlinkSync(path.join(dir, name));
    } catch {
      /* 删不掉不影响本次写入 */
    }
  }
}

// ── 状态 ────────────────────────────────────────────────────────────────

/** `memory-state.json` —— 提取游标与上次复盘结果。 */
export type MemoryState = {
  /** 已提取到的日期（`YYYY-MM-DD`）；缺省 = 从没提取过 */
  lastExtractDate?: string;
  lastDreamAt?: number;
  lastDreamStatus?: "ok" | "failed";
  lastDreamError?: string;
};

export function readMemoryState(botId: string): MemoryState {
  return readJsonFile<MemoryState>(paths.botMemoryStateFile(botId)) ?? {};
}

export function writeMemoryState(botId: string, patch: Partial<MemoryState>): MemoryState {
  const next: MemoryState = { ...readMemoryState(botId) };
  for (const [key, value] of Object.entries(patch) as [keyof MemoryState, unknown][]) {
    if (value === undefined) delete next[key];
    else (next as Record<string, unknown>)[key] = value;
  }
  writeJsonFile(paths.botMemoryStateFile(botId), next);
  return next;
}

// ── 注入侧 ──────────────────────────────────────────────────────────────

/**
 * 注入系统提示词的记忆正文（不含段首「仅供参考」前缀 —— 那行在 prompts.ts）。
 *
 * 两道保险：
 *   - 近期区过期条目在这里也清一遍（文件可能被手改过）；
 *   - 超过 `round(总量 × 1.25)` 按**行**截断并留标记 —— 防用户直接改文件绕过校验。
 *
 * @returns 两区都空时 undefined（不产生该 section，系统提示词与改动前一致）
 */
export function loadMemoryForPrompt(botId: string): string | undefined {
  const { zones, budget } = loadMemory(botId);
  if (zones.long.length === 0 && zones.recent.length === 0) return undefined;
  expireRecent(zones);

  const text = renderMemory(zones).trimEnd();
  const cap = Math.round(budget.totalLimit * PROMPT_TRUNCATE_FACTOR);
  if (text.length <= cap) return text;

  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > cap) break;
    kept.push(line);
    used += line.length + 1;
  }
  // 单条就超限（极端情况）→ 至少给出截断后的内容，别只留一个标记
  if (kept.length === 0) kept.push(lines[0]!.slice(0, Math.max(0, cap)));
  return `${kept.join("\n")}\n${PROMPT_TRUNCATE_MARK}`;
}

// ── 小工具 ──────────────────────────────────────────────────────────────

/** `to - from` 的天数（`from` 早于 `to` 时为正）；解析不出返回 undefined。 */
export function dayDiff(from: string, to: string): number | undefined {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return undefined;
  return Math.round((b - a) / 86_400_000);
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}
