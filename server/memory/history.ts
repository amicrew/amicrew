/**
 * 会话原始记录检索 —— `amicrew_history`。
 *
 * MEMORY.md 只有提炼后的主线（两区 + 预算），细节被压缩掉了；这里给模型一条
 * **只读**的回溯通道：按天导出的 `sessions/YYYY-MM-DD.chat.txt`（每回合的 prompt 与答复）
 * 与 `sessions/YYYY-MM-DD.summary.txt`（当日主线摘要）。
 *
 * 硬约定（每一条都是为了「不撑爆上下文、不碰不该碰的文件」）：
 *   - **只读**：三个 action 没有任何写路径（单测断言 sessions 目录 mtime 与内容不变）；
 *   - **只认 `sessions/*.txt`**：正则只匹配 `YYYY-MM-DD.chat.txt` / `YYYY-MM-DD.summary.txt`，
 *     不读 `.jsonl`（会话真相，另有一套索引）、**不读 `cron/` 与 `avatar/` 独立会话目录**
 *     （它们本来就在 `sessions/` 之外，且不导出 txt）；
 *   - **不做索引 / 向量 / SQLite / 新依赖**：每日 txt 直接顺序扫，够用且没有一致性问题；
 *   - **单次输出硬上限 8KB**：命中再多也只给前 `limit` 条，并回报「共 N 处」。
 *
 * 动作语义：
 *   search 按日期倒序逐文件全文匹配（不区分大小写），返回「文件 + 行号 + 命中行 ±2 行」
 *   read   读某天 txt 的行窗口（默认 200 行），越界裁剪不报错
 *   list   列出最近有记录的日期、类型（chat / summary）、行数
 */
import fs from "node:fs";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { paths } from "../paths.ts";
import { ProtocolError } from "../protocol/errors.ts";
import { dateKey } from "./export.ts";
import { dayDiff } from "./store.ts";

/** query 长度上限：再长就不是「检索词」而是「贴一段话」了。 */
export const MAX_QUERY_CHARS = 100;
/** 单次输出硬上限（字符）。 */
export const MAX_OUTPUT_CHARS = 8 * 1024;
/** 抬头 / 收尾说明占的余量：正文累计不超过 `上限 - 余量`，保证整条输出不越线。 */
const OUTPUT_RESERVE = 240;
export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 200;
export const DEFAULT_READ_LINES = 200;
export const MAX_READ_LINES = 1000;
export const DEFAULT_LIST_DAYS = 30;
export const MAX_LIST_DAYS = 3650;
/** 命中行上下各带几行上下文。 */
export const CONTEXT_LINES = 2;

const FILE_RE = /^(\d{4}-\d{2}-\d{2})\.(chat|summary)\.txt$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type HistoryKind = "chat" | "summary";

export type HistoryFile = {
  date: string;
  kind: HistoryKind;
  /** 文件名（`2026-12-22.chat.txt`）—— 给模型看的标识 */
  name: string;
  /** 绝对路径（只用于本模块内部读取，不回给模型） */
  file: string;
};

/** 列出 `sessions/` 下的按天 txt（日期倒序；同一天 chat 在前）。 */
export function listHistoryFiles(botId: string): HistoryFile[] {
  let names: string[];
  try {
    names = fs.readdirSync(paths.sessionsDir(botId));
  } catch {
    return [];
  }
  const out: HistoryFile[] = [];
  for (const name of names) {
    const m = FILE_RE.exec(name);
    if (!m) continue; // .jsonl / 其它一律不碰
    const dir = path.resolve(paths.sessionsDir(botId));
    const file = path.resolve(dir, name);
    // 正则已经锁死文件名，这里再确认一次不越出 sessions 目录（防目录项是符号链接/怪名字）
    if (path.dirname(file) !== dir) continue;
    out.push({ date: m[1]!, kind: m[2] as HistoryKind, name, file });
  }
  out.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    if (a.kind === b.kind) return 0;
    return a.kind === "chat" ? -1 : 1;
  });
  return out;
}

/** 读成行数组（去 `\r`、去掉末尾那个由结尾换行产生的空行）。读不到 = 空数组。 */
function readLines(file: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

// ── search ──────────────────────────────────────────────────────────────

export type SearchResult = {
  query: string;
  /** 全部命中数（扫完所有文件） */
  total: number;
  /** 实际给出的条数 */
  shown: number;
  /** 因 8KB 上限没给全 */
  truncated: boolean;
  /** 扫过的文件数 */
  files: number;
  text: string;
};

/**
 * 全文检索（不区分大小写的子串匹配）。
 *
 * 日期倒序逐文件扫；命中数**扫到底**（用于回报「共 N 处」），
 * 但只收集前 `limit` 条、且总输出不超过 8KB。
 */
export function searchHistory(
  botId: string,
  opts: { query: string; limit?: number },
): SearchResult {
  const query = typeof opts.query === "string" ? opts.query.trim() : "";
  if (query === "") {
    throw new ProtocolError("INVALID_ARGUMENT", "query 不能为空", {
      message: "query 不能为空（给一个关键词或短语，不区分大小写）。",
    });
  }
  if (query.length > MAX_QUERY_CHARS) {
    throw new ProtocolError("INVALID_ARGUMENT", `query 超过 ${MAX_QUERY_CHARS} 字符`, {
      message: `query 太长（${query.length} 字符，上限 ${MAX_QUERY_CHARS}）。请只给关键词或短语。`,
    });
  }
  const limit = clampInt(opts.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);
  const needle = query.toLowerCase();

  const files = listHistoryFiles(botId);
  const blocks: string[] = [];
  let used = 0;
  let total = 0;
  let shown = 0;
  let truncated = false;

  for (const f of files) {
    const lines = readLines(f.file);
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]!.toLowerCase().includes(needle)) continue;
      total++;
      if (shown >= limit || truncated) continue; // 只计数，不再收集
      const from = Math.max(0, i - CONTEXT_LINES);
      const to = Math.min(lines.length - 1, i + CONTEXT_LINES);
      const body: string[] = [];
      for (let n = from; n <= to; n++) {
        body.push(`${n === i ? ">" : " "} ${n + 1} | ${lines[n]}`);
      }
      const block = `[${f.name}] 第 ${i + 1} 行\n${body.join("\n")}`;
      if (used + block.length + 2 > MAX_OUTPUT_CHARS - OUTPUT_RESERVE) {
        truncated = true;
        continue;
      }
      blocks.push(block);
      used += block.length + 2;
      shown++;
    }
  }

  const head =
    total === 0
      ? `没有命中「${query}」的记录（扫了 ${files.length} 个文件）。`
      : `共 ${total} 处命中，显示前 ${shown} 条（按日期倒序，">" 标记命中行）。`;
  const tail = truncated
    ? "\n\n（输出已达 8KB 上限，其余命中未显示；用 read 按日期精读。）"
    : "";
  const text = blocks.length > 0 ? `${head}\n\n${blocks.join("\n\n")}${tail}` : `${head}${tail}`;

  return { query, total, shown, truncated, files: files.length, text };
}

// ── read ────────────────────────────────────────────────────────────────

export type ReadResult = {
  name: string;
  date: string;
  kind: HistoryKind;
  /** 实际起点（0-based，已裁剪） */
  from: number;
  /** 实际给出行数 */
  lines: number;
  /** 文件总行数 */
  total: number;
  truncated: boolean;
  text: string;
};

/**
 * 读某天 txt 的行窗口。
 *
 * `from` / `lines` 越界一律裁剪（`from` 超了给空、`lines` 超了给到文件末尾），**不报错** ——
 * 模型给个大概位置就该能读到东西，报错只会让它多绕一轮。
 * 文件不存在是另一回事：那说明日期给错了，报错并提示用 list 看有哪些日期。
 */
export function readHistory(
  botId: string,
  opts: { date: string; kind?: HistoryKind; from?: number; lines?: number },
): ReadResult {
  const date = typeof opts.date === "string" ? opts.date.trim() : "";
  if (!DATE_RE.test(date)) {
    throw new ProtocolError("INVALID_ARGUMENT", `date 必须是 YYYY-MM-DD：${date}`, {
      message: `date 必须是 YYYY-MM-DD 格式（收到「${date}」）。用 list 看有哪些日期。`,
    });
  }
  const kind: HistoryKind = opts.kind === "summary" ? "summary" : "chat";
  const name = `${date}.${kind}.txt`;
  const dir = path.resolve(paths.sessionsDir(botId));
  const file = path.resolve(dir, name);
  if (path.dirname(file) !== dir || !fs.existsSync(file)) {
    throw new ProtocolError("NOT_FOUND", `没有这一天的记录：${name}`, {
      message: `没有 ${name} 这份记录。用 list 看有哪些日期与类型（chat / summary）。`,
    });
  }

  const all = readLines(file);
  const total = all.length;
  const from = clampInt(opts.from, 0, 0, Math.max(0, total));
  const want = clampInt(opts.lines, DEFAULT_READ_LINES, 1, MAX_READ_LINES);
  const window = all.slice(from, from + want);

  const rows: string[] = [];
  let used = 0;
  let truncated = false;
  for (let i = 0; i < window.length; i++) {
    const row = `  ${from + i + 1} | ${window[i]}`;
    if (used + row.length + 1 > MAX_OUTPUT_CHARS - OUTPUT_RESERVE) {
      truncated = true;
      break;
    }
    rows.push(row);
    used += row.length + 1;
  }

  const head =
    rows.length === 0
      ? `[${name}] 共 ${total} 行，from=${from} 超出范围，没有内容。`
      : `[${name}] 第 ${from + 1}-${from + rows.length} 行 / 共 ${total} 行`;
  const tail = truncated ? "\n（输出已达 8KB 上限，其余行未显示；用 from 继续读。）" : "";
  return {
    name,
    date,
    kind,
    from,
    lines: rows.length,
    total,
    truncated,
    text: `${head}\n${rows.join("\n")}${tail}`,
  };
}

// ── list ────────────────────────────────────────────────────────────────

export type ListItem = { date: string; kind: HistoryKind; name: string; lines: number };

export type ListResult = {
  days: number;
  items: ListItem[];
  text: string;
};

/** 列出最近 `days` 天内有记录的 txt（日期倒序），带类型与行数。 */
export function listHistory(botId: string, opts: { days?: number } = {}): ListResult {
  const days = clampInt(opts.days, DEFAULT_LIST_DAYS, 1, MAX_LIST_DAYS);
  const today = dateKey(Date.now());
  const items: ListItem[] = [];
  for (const f of listHistoryFiles(botId)) {
    const diff = dayDiff(f.date, today);
    // 解析不出日期的（不该发生，文件名正则已锁）一律保留；未来的日期也留着
    if (diff !== undefined && diff > days) continue;
    items.push({ date: f.date, kind: f.kind, name: f.name, lines: readLines(f.file).length });
  }
  const head =
    items.length === 0
      ? `最近 ${days} 天没有会话记录。`
      : `最近 ${days} 天有记录的会话文件（${items.length} 个，日期倒序）：`;
  const rows = items.map((item) => `  ${item.date}  ${item.kind.padEnd(7)}  ${item.lines} 行`);
  return { days, items, text: rows.length > 0 ? `${head}\n${rows.join("\n")}` : head };
}

// ── 工具 ────────────────────────────────────────────────────────────────

const ACTIONS = ["search", "read", "list"] as const;

const HISTORY_TOOL_PARAMS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [...ACTIONS],
      description:
        "search=按日期倒序全文匹配，返回文件 + 行号 + 命中行上下文；" +
        "read=读某天 txt 的行窗口；list=列出最近有记录的日期、类型与行数。",
    },
    query: {
      type: "string",
      description: `search 必填：关键词或短语（不区分大小写，≤${MAX_QUERY_CHARS} 字符）。`,
    },
    limit: {
      type: "number",
      description: `search 用：最多显示几条命中（缺省 ${DEFAULT_SEARCH_LIMIT}，上限 ${MAX_SEARCH_LIMIT}）。命中总数始终会回报。`,
    },
    date: {
      type: "string",
      description: "read 必填：日期 `YYYY-MM-DD`（取 list 返回的日期）。",
    },
    kind: {
      type: "string",
      enum: ["chat", "summary"],
      description: "read 用：chat=当日对话原文（缺省）；summary=当日主线摘要。",
    },
    from: {
      type: "number",
      description: "read 用：起始行（0-based，缺省 0）；越界自动裁剪。",
    },
    lines: {
      type: "number",
      description: `read 用：读多少行（缺省 ${DEFAULT_READ_LINES}，上限 ${MAX_READ_LINES}）。`,
    },
    days: {
      type: "number",
      description: `list 用：往前看多少天（缺省 ${DEFAULT_LIST_DAYS}）。`,
    },
  },
  required: ["action"],
} as const;

export function createHistoryTool(opts: { botId: string }): ToolDefinition {
  return {
    name: "amicrew_history",
    label: "会话原始记录",
    description:
      "检索本 Bot 过去所有会话的原始记录（只读）。MEMORY.md 只有提炼后的主线，" +
      "需要更早的细节（某天具体说了什么、原话、报错原文）时用它：" +
      "search 按日期倒序全文匹配，返回文件 + 行号 + 命中行上下文；" +
      "read 按行窗口读某天原文（默认 200 行）；list 列出最近有记录的日期、类型与行数。" +
      "单次输出上限 8KB，命中过多时只显示前 limit 条并回报总数。",
    promptSnippet: "amicrew_history：查会话原始记录（search / read / list，只读）",
    parameters: HISTORY_TOOL_PARAMS as never,
    async execute(_toolCallId: string, params: unknown) {
      const args = (params ?? {}) as Record<string, unknown>;
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (!(ACTIONS as readonly string[]).includes(action)) {
        return errorResult(`action 必须是以下之一：${ACTIONS.join(" / ")}`);
      }
      try {
        switch (action) {
          case "search": {
            const result = searchHistory(opts.botId, {
              query: typeof args.query === "string" ? args.query : "",
              ...(args.limit !== undefined ? { limit: args.limit as number } : {}),
            });
            return okResult(result.text, { ok: true, ...result });
          }
          case "read": {
            const result = readHistory(opts.botId, {
              date: typeof args.date === "string" ? args.date : "",
              ...(args.kind === "summary" ? { kind: "summary" as const } : {}),
              ...(args.from !== undefined ? { from: args.from as number } : {}),
              ...(args.lines !== undefined ? { lines: args.lines as number } : {}),
            });
            return okResult(result.text, { ok: true, ...result });
          }
          case "list": {
            const result = listHistory(opts.botId, {
              ...(args.days !== undefined ? { days: args.days as number } : {}),
            });
            return okResult(result.text, { ok: true, ...result });
          }
          default:
            return errorResult(`未知 action：${action}`);
        }
      } catch (err) {
        return errorResult(errText(err), errData(err));
      }
    },
  };
}

/**
 * 结果回给模型：**正文用纯文本**（命中行带行号、换行不转义，模型直接读），
 * 结构化字段放 `details`（页面 / 调试用）。
 */
function okResult(text: string, payload: unknown) {
  return {
    content: [{ type: "text" as const, text }],
    details: payload,
  };
}

/** 错误回给模型：能带可读说明就带（`ProtocolError` 的 `data.message`）。 */
function errorResult(message: string, data?: unknown) {
  const payload = data && typeof data === "object" ? (data as Record<string, unknown>) : undefined;
  const hint = typeof payload?.message === "string" ? payload.message : message;
  return {
    content: [{ type: "text" as const, text: `错误：${hint}` }],
    details: { ok: false, error: message, ...(payload ?? {}) },
    isError: true,
  };
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errData(err: unknown): unknown {
  return (err as { data?: unknown }).data;
}
