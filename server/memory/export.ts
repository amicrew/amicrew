/**
 * 实时 txt 导出。
 *
 * 每个回合结束把「谁说了什么 / Bot 答了什么 / 这一轮成没成」追加进
 * `bots/<botId>/sessions/YYYY-MM-DD.chat.txt`，作为跨天复盘（每日主线摘要）的原料。
 *
 * 宗旨：**txt 是网页的投影**，用户在页面上看到什么，txt 里就该是什么。
 *
 * 几条硬约定（每一条都是踩过的坑）：
 *   - 时间戳**带完整日期**：复盘时模型只看到正文切片，缺日期就只能瞎猜；
 *   - prompt 不写死「用户」：按 `MessageSource` 标出真实来源（定时任务 / 派发 / 留言 / 重启通知），
 *     否则一天里定时任务的输出全被当成用户说的话；
 *   - **失败与中断也要写**：只留 prompt 会让复盘把「没做成」读成「做完了没说」，
 *     页面上那句「已中断 / 本轮失败」这里同样出现；
 *   - 只导 prompt 与最终答复的文本，**不导工具调用与工具结果** ——
 *     过程量可能是几百 KB，且不是记忆；
 *   - txt 与 jsonl 同目录但**不改 jsonl**：`SessionIndex` 只扫 `.jsonl`
 *     （`storage/index.ts:82,104`），txt 天然不会被当成会话；
 *   - 独立会话（cron）**不导出** —— 否则后台线的输出进了原料，明天再总结自己；
 *   - 崩溃只会丢当前这一轮（append 是 at-most-once）。只在“某天 txt 完全不存在
 *     但 jsonl 里有当日终态回合”时整份重建，**不做逐回合对账**。
 */
import fs from "node:fs";
import type { MessageSource } from "../protocol/types.ts";
import { ensureDir, paths } from "../paths.ts";
import { systemTimezone, zonedParts } from "../cron/schedule.ts";
import { assembleTurns } from "../storage/turns.ts";
import { isMessageEntry } from "../storage/index.ts";
import type { SessionEntry } from "../storage/sessionFile.ts";
import { formatStamp } from "../runtime/timestamp.ts";

/** 单条正文上限 —— 唯一的截断，用来防「粘贴整份日志」把复盘输入撑爆。 */
export const MAX_ENTRY_CHARS = 20_000;

/**
 * 一条主线摘要的目标字数（只用于提示词与预算估算，**不做裁剪**）。
 *
 * 摘要进 MEMORY.md 的近期区，7 条同时在场（≈1500 字），是每回合都要付的固定开销；
 * 超过 200 字就不再是「主线」而是细节，那些细节翻原料 txt 更划算。
 * 但长度以模型返回为准：事后截断只能切在句子中间，而最后一句往往最要紧。
 */
export const MAX_SUMMARY_CHARS = 200;
const TRUNCATE_MARK = "…（本条过长已截断，原文见 jsonl）";

/** 请求前注入的 `[YYYY-MM-DD HH:MM]` 前缀（与 `runtime/timestamp.ts` 同格式）。 */
const STAMP_PREFIX = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]\s*/;

/** 一条要写进 txt 的回合。 */
export type ExportItem = {
  /** 回合结束时刻（本地时区决定落到哪个文件、显示成几点） */
  at: number;
  /** 这一轮的 prompt 来源；缺省当用户说的话 */
  source?: MessageSource;
  userText: string;
  /** 答复；没有答复时不给 */
  answer?: string;
  /** 这一轮的结局：失败 / 中断也要写，否则复盘读不出来 */
  outcome?: ExportOutcome;
};

/** 非正常结局（completed 不写，什么都不加）。 */
export type ExportOutcome = {
  status: "failed" | "aborted" | "interrupted";
  /** 失败原因 / 中断说明；没有就只写状态 */
  note?: string;
};

/** 某日期 txt 的重建来源（一个会话一份 entry 列表，须是**当前分支**）。 */
export type DaySessionSource = {
  sessionId: string;
  entries: SessionEntry[];
};

/** 本地时区日期键 `YYYY-MM-DD`（与 txt 文件名一致）。 */
export function dateKey(at: number, tz = systemTimezone()): string {
  const p = zonedParts(at, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** 剥掉正文前置的 `[YYYY-MM-DD HH:MM]`（防手工粘贴造成双时间）。 */
export function stripLeadingStamp(text: string): string {
  return text.replace(STAMP_PREFIX, "");
}

/**
 * 截断单条正文（> 20k 字符）。
 *
 * 保留原文前 20k，追加一行标记 —— 标记里指向 jsonl，别让人以为内容就这么多。
 */
export function truncateEntry(text: string): string {
  if (text.length <= MAX_ENTRY_CHARS) return text;
  return `${text.slice(0, MAX_ENTRY_CHARS)}\n${TRUNCATE_MARK}`;
}

/**
 * Bot 来源的写法：`Bot「名字」`。
 *
 * 带上「Bot」二字是给**提炼方**（模型 / 人）看的：光一个 `Wild` 说不清是人是 Bot，
 * 复盘时容易把 Bot 之间的派发当成用户说的话。名字缺失（旧条目没快照）退回 id。
 */
export function botLabel(fromBotId: string, fromBotName?: string): string {
  return `Bot「${fromBotName ?? fromBotId}」`;
}

/**
 * prompt 的来源标注（给 txt 读者看的那一行标签）。
 *
 * 与模型看到的 `[定时任务 · xx]` 前缀同源同义，只是排版更像一份对话记录。
 * 重建路径只有 `details.source`（无 bot 名字表），所以 Bot 名字取自 source 的快照
 * （`fromBotName`）—— 两路径必须长得一样，否则投影就对不上。
 */
export function describeSource(source?: MessageSource): string {
  if (source === undefined) return "用户";
  switch (source.kind) {
    case "user":
      return "用户";
    case "channel":
      return source.channelName ? `用户（${source.channelName}）` : "用户";
    case "cron":
      return `定时任务「${source.taskName}」`;
    case "note": {
      if (source.taskName) return `定时任务「${source.taskName}」 留言`;
      return `${botLabel(source.fromBotId, source.fromBotName)} 留言`;
    }
    case "restart":
      return "系统通知（重启）";
    case "avatar": {
      const title = source.title ?? source.avatarId;
      return source.role === "task" ? `分身「${title}」` : `分身结果「${title}」`;
    }
    case "bot": {
      const who = botLabel(source.fromBotId, source.fromBotName);
      return source.role === "dispatch" ? `派发 · ${who}` : `结果 · ${who}`;
    }
  }
}

/** 把非正常结局渲染成一行小注（与网页上的「已中断 / 本轮失败」对应）。 */
export function outcomeNote(outcome?: ExportOutcome): string | undefined {
  if (outcome === undefined) return undefined;
  const note = outcome.note?.trim();
  const detail = note ? `：${note}` : "";
  if (outcome.status === "failed") return `（本轮失败${detail}）`;
  if (outcome.status === "aborted") return "（已中断）";
  return `（回合未正常结束${detail}）`;
}

/** 渲染一个回合（prompt 行 + 可选的 Bot 行），以空行收尾。 */
export function renderItem(item: ExportItem, tz = systemTimezone()): string {
  const stamp = formatStamp(item.at, tz);
  const user = truncateEntry(stripLeadingStamp(item.userText).trim());
  const parts = [`${stamp} ${describeSource(item.source)}：\n${user}`];
  const answer = item.answer?.trim();
  const note = outcomeNote(item.outcome);
  // 有答复或有一句关于结局的话，就写 Bot 段：中断的轮往往没有答复，
  // 只写 prompt 会让人以为它没跑过。
  if (answer || note) {
    const body = [answer ? truncateEntry(stripLeadingStamp(answer)) : "", note ?? ""]
      .filter((line) => line !== "")
      .join("\n");
    parts.push(`${stamp} Bot：\n${body}`);
  }
  return `${parts.join("\n\n")}\n\n`;
}

/**
 * 追加一个回合到当日 txt。
 *
 * @returns 写入的文件路径；未写（独立会话 / 正文为空 / 写失败）时 undefined
 *
 * **不抛错**：导出是副产物，磁盘满或权限异常都不该让已经跑完的回合变成失败。
 */
export function appendTurn(
  botId: string,
  item: ExportItem,
  opts: { ephemeral?: boolean; tz?: string } = {},
): string | undefined {
  // 独立会话（`BotRuntimeOptions.ephemeral` = cron）不进原料
  if (opts.ephemeral === true) return undefined;
  if (stripLeadingStamp(item.userText).trim() === "") return undefined;

  const tz = opts.tz ?? systemTimezone();
  const file = paths.sessionTxtFile(botId, dateKey(item.at, tz));
  try {
    ensureDir(paths.sessionsDir(botId));
    fs.appendFileSync(file, renderItem(item, tz), "utf8");
    return file;
  } catch {
    return undefined;
  }
}

/**
 * 当日 txt **完全不存在**时，用 jsonl 里的终态回合整份重建。
 *
 * 只补「整日缺失」这一种缺口：进程被杀时那一轮 append 不会发生，
 * 但如果哪天文件被删 / 首次启用本功能，重建就能把历史原料补回来。
 * 逐回合对账（重算并覆盖已有 txt）不做 —— 收益远小于复杂度。
 *
 * @param sources 该 Bot 各会话的当前分支 entry（调用方给，通常是
 *                `index.branchEntries`）—— 本模块不持有索引，避免两个模块互依赖。
 */
export function ensureDayTxt(
  botId: string,
  date: string,
  sources: DaySessionSource[],
  opts: { tz?: string } = {},
): { written: boolean; entries: number } {
  const tz = opts.tz ?? systemTimezone();
  const file = paths.sessionTxtFile(botId, date);
  if (fs.existsSync(file)) return { written: false, entries: 0 };

  const items = collectDay(date, sources, tz).sort((a, b) => a.at - b.at);
  if (items.length === 0) return { written: false, entries: 0 };

  ensureDir(paths.sessionsDir(botId));
  fs.writeFileSync(file, items.map((item) => renderItem(item, tz)).join(""), "utf8");
  return { written: true, entries: items.length };
}

/** 从会话 entry 里挑出某日期的终态回合（按回合起点时间归日）。 */
function collectDay(date: string, sources: DaySessionSource[], tz: string): ExportItem[] {
  const out: ExportItem[] = [];
  for (const source of sources) {
    const inputs = new Map<string, { text: string; source: MessageSource }>();
    for (const entry of source.entries) {
      if (!isMessageEntry(entry)) continue;
      const details = (entry.details ?? {}) as {
        messageId?: unknown;
        text?: unknown;
        source?: unknown;
      };
      if (typeof details.messageId !== "string" || typeof details.text !== "string") continue;
      inputs.set(details.messageId, {
        text: details.text,
        source: parseSource(details.source) ?? { kind: "user" },
      });
    }

    for (const turn of assembleTurns(source.entries)) {
      // running 是进程被杀留下的半截壳，按「中断」写；queued 没跑过，不写。
      if (turn.status === "queued" || turn.status === "running") continue;
      const at = turn.endedAt ?? turn.createdAt;
      if (dateKey(at, tz) !== date) continue;
      const input = inputs.get(turn.inputMessageId);
      if (input === undefined) continue;
      out.push({
        at,
        source: input.source,
        userText: input.text,
        // 失败轮也可能有半截答复（网页上同样会显示），所以不看 status 直接收
        ...(turn.answer ? { answer: turn.answer } : {}),
        ...(outcomeOf(turn) ? { outcome: outcomeOf(turn) } : {}),
      });
    }
  }
  return out;
}

/** 读侧回合状态 → txt 结局标注（completed 没有标注）。 */
function outcomeOf(turn: { status: string; error?: { message?: string } }): ExportOutcome | undefined {
  if (turn.status === "failed") return { status: "failed", ...(turn.error?.message ? { note: turn.error.message } : {}) };
  if (turn.status === "aborted") return { status: "aborted" };
  if (turn.status === "interrupted") {
    return { status: "interrupted", ...(turn.error?.message ? { note: turn.error.message } : {}) };
  }
  return undefined;
}

/** `details.source` 是 unknown（旧文件里可能没有）：只认结构对得上的。 */
function parseSource(raw: unknown): MessageSource | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const kind = (raw as { kind?: unknown }).kind;
  if (typeof kind !== "string") return undefined;
  if (!SOURCE_KINDS.has(kind)) return undefined;
  return raw as MessageSource;
}

const SOURCE_KINDS = new Set(["user", "channel", "cron", "note", "restart", "bot", "avatar"]);

/** 写当日主线摘要到 `sessions/YYYY-MM-DD.summary.txt`（整份覆盖，幂等）。 */
export function writeDaySummary(botId: string, date: string, text: string): string {
  const file = paths.sessionSummaryFile(botId, date);
  ensureDir(paths.sessionsDir(botId));
  writeFileSyncAtomic(file, `${text.trim()}\n`);
  return file;
}

/** 读当日主线摘要（没有则 ""）。 */
export function readDaySummary(botId: string, date: string): string {
  try {
    return fs.readFileSync(paths.sessionSummaryFile(botId, date), "utf8").trim();
  } catch {
    return "";
  }
}

function writeFileSyncAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}
