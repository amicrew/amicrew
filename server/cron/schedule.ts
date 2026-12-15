/**
 * 调度解析与推算 —— 纯函数层，不碰 IO。
 *
 * 两种输入：
 *   1. 标准 cron 表达式（5 段：`分 时 日 月 周`；也接受 croner 的 6 段含秒写法）
 *   2. 简写（模型友好）：
 *        `daily 09:00`      → `0 9 * * *`
 *        `every day 09:00`  → `0 9 * * *`
 *        `weekday 09:00`    → `0 9 * * 1-5`
 *        `weekly Mon 09:00` → `0 9 * * 1`
 *        `every 30m`        → `*\/30 * * * *`
 *        `every 2h`         → `0 *\/2 * * *`
 *        `every 1d`         → `0 0 * * *`
 *        `at 2026-11-25T10:00` → 一次性（绝对时刻）
 *
 * 注：上面的 cron 示例里的星号都写成了 `*\/` —— 块注释里出现连续的星号加斜杠
 * 会提前闭合注释（项目硬约束 #11）。
 *
 * 简写只认英文关键字 —— 把「每天早上九点」翻译成 `daily 09:00` 是模型的活，
 * 自研中文关键字解析等于多一套语义要对齐，反而更容易出错。
 *
 * 底层用 croner（零依赖、自带 IANA 时区），不自研 cron 解析：
 * 日-of-月 与 日-of-周 的 OR 语义、DST、月份溢出都容易写错。
 */
import { Cron } from "croner";
import type { CronSchedule } from "./types.ts";

export type ScheduleResult =
  | { ok: true; schedule: CronSchedule }
  | { ok: false; error: string };

/** 系统时区（IANA）。取不到时退回 UTC。 */
export function systemTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** 校验 IANA 时区名。 */
export function isValidTimezone(tz: string): boolean {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * 归一化调度输入。
 *
 * @param input      用户/模型给的调度串
 * @param timezone   指定时区（缺省用系统时区）
 */
export function normalizeSchedule(input: string, timezone?: string): ScheduleResult {
  const raw = (input ?? "").trim();
  if (!raw) return { ok: false, error: "schedule 不能为空" };

  const tz = timezone?.trim() || systemTimezone();
  if (!isValidTimezone(tz)) {
    return { ok: false, error: `无效时区：${tz}（应为 IANA 名，如 Asia/Shanghai）` };
  }

  // 一次性：`at 2026-11-25T10:00`（无时区 → 按任务时区解释）
  const atMatch = /^at\s+(.+)$/i.exec(raw);
  if (atMatch) {
    const parsed = Date.parse(atMatch[1]!.trim());
    if (Number.isNaN(parsed)) {
      return { ok: false, error: `无法解析时刻：${atMatch[1]}` };
    }
    return { ok: true, schedule: { kind: "once", at: parsed } };
  }

  // 简写优先；不是简写时当 cron 表达式处理
  const shorthand = expandShorthand(raw);
  let expr: string;
  if (shorthand.ok) {
    expr = shorthand.expr;
  } else if (/^(daily|every|weekly|weekday|hourly)\b/i.test(raw)) {
    // 长得像简写但写错了 → 报简写的错（比「无效 cron 表达式」有用）
    return { ok: false, error: shorthand.error };
  } else {
    expr = raw;
  }

  // 交给 croner 校验（非法表达式在这里抛错）
  try {
    new Cron(expr, { timezone: tz });
  } catch (err) {
    return { ok: false, error: `无效 cron 表达式「${expr}」：${errText(err)}` };
  }

  return { ok: true, schedule: { kind: "cron", expr, tz } };
}

/**
 * 简写 → cron 表达式。
 *
 * 返回 `{ok:false}` 表示「这不是简写」或「简写本身不合法」——
 * 两种情况都由调用方决定是报错还是当 cron 表达式处理。
 */
export function expandShorthand(input: string): { ok: true; expr: string } | { ok: false; error: string } {
  const raw = input.trim();
  const lower = raw.toLowerCase();

  // `every <n><unit>`
  const every = /^every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hour|hours|d|day|days|w|week|weeks)$/.exec(
    lower,
  );
  if (every) {
    const n = Number.parseInt(every[1]!, 10);
    const unit = every[2]!;
    if (!Number.isFinite(n) || n < 1) {
      return { ok: false, error: `间隔必须为正整数：${raw}` };
    }
    if (unit.startsWith("m")) {
      if (n > 59) return { ok: false, error: `分钟间隔不能超过 59：${raw}` };
      return { ok: true, expr: `*/${n} * * * *` };
    }
    if (unit.startsWith("h")) {
      if (n > 23) return { ok: false, error: `小时间隔不能超过 23：${raw}` };
      return { ok: true, expr: `0 */${n} * * *` };
    }
    if (unit.startsWith("d")) {
      if (n > 31) return { ok: false, error: `天间隔不能超过 31：${raw}` };
      return { ok: true, expr: `0 0 */${n} * *` };
    }
    if (n > 1) return { ok: false, error: `周间隔只能是 1（用 weekly 指定星期几）：${raw}` };
    return { ok: true, expr: "0 0 * * 0" };
  }

  // `daily HH:MM` / `every day HH:MM`
  const daily = /^(?:daily|every\s+day)\s+(\d{1,2}):(\d{2})$/.exec(lower);
  if (daily) {
    const hm = clockParts(daily[1]!, daily[2]!);
    if (!hm) return { ok: false, error: `时间格式应为 HH:MM：${raw}` };
    return { ok: true, expr: `${hm.minute} ${hm.hour} * * *` };
  }

  // `weekday HH:MM`
  const weekday = /^weekday\s+(\d{1,2}):(\d{2})$/.exec(lower);
  if (weekday) {
    const hm = clockParts(weekday[1]!, weekday[2]!);
    if (!hm) return { ok: false, error: `时间格式应为 HH:MM：${raw}` };
    return { ok: true, expr: `${hm.minute} ${hm.hour} * * 1-5` };
  }

  // `weekly <mon|tue|...> HH:MM`
  const weekly = /^weekly\s+(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?\s+(\d{1,2}):(\d{2})$/.exec(lower);
  if (weekly) {
    const hm = clockParts(weekly[2]!, weekly[3]!);
    if (!hm) return { ok: false, error: `时间格式应为 HH:MM：${raw}` };
    const dow = WEEKDAY_INDEX[weekly[1]!]!;
    return { ok: true, expr: `${hm.minute} ${hm.hour} * * ${dow}` };
  }

  // `hourly` → 每小时整点
  if (lower === "hourly") return { ok: true, expr: "0 * * * *" };

  return { ok: false, error: `无法识别的简写：${raw}` };
}

const WEEKDAY_INDEX: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

/** 解析 `H:MM` / `HH:MM`，越界返回 undefined。 */
function clockParts(hourText: string, minuteText: string): { hour: number; minute: number } | undefined {
  const hour = Number.parseInt(hourText, 10);
  const minute = Number.parseInt(minuteText, 10);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return undefined;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined;
  return { hour, minute };
}

/**
 * 下一次触发时刻（epoch ms）。
 *
 * @param from 起点（毫秒）；结果**严格大于** from
 * @returns 没有下一次时返回 undefined（一次性任务已过点）
 */
export function nextOccurrence(schedule: CronSchedule, from: number): number | undefined {
  if (schedule.kind === "once") {
    return schedule.at > from ? schedule.at : undefined;
  }
  try {
    const cron = new Cron(schedule.expr, { timezone: schedule.tz });
    const next = cron.nextRun(new Date(from));
    return next ? next.getTime() : undefined;
  } catch {
    return undefined;
  }
}

/** 接下来 n 次触发时刻（给模型自证用）。 */
export function nextOccurrences(schedule: CronSchedule, from: number, n = 3): number[] {
  const out: number[] = [];
  let cursor = from;
  for (let i = 0; i < n; i++) {
    const next = nextOccurrence(schedule, cursor);
    if (next === undefined) break;
    out.push(next);
    cursor = next;
  }
  return out;
}

/** 任务时区下的日期与时间分量。 */
export type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0=周日 … 6=周六 */
  weekday: number;
};

const WEEKDAY_CODES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** 展示用的中文星期（「MM-DD HH:MM 周X」）。 */
const WEEKDAY_CN = ["日", "一", "二", "三", "四", "五", "六"];

/** 把 epoch ms 拆成指定时区下的年月日时分与星期。 */
export function zonedParts(ts: number, tz: string): ZonedParts {
  const safeTz = isValidTimezone(tz) ? tz : "UTC";
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(ts)).map((p) => [p.type, p.value]));
  const wd = new Intl.DateTimeFormat("en-US", { timeZone: safeTz, weekday: "short" });
  const weekdayText = wd.format(new Date(ts));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    // Intl 在午夜会给出 "24"，归一到 0
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: Math.max(0, WEEKDAY_CODES.indexOf(weekdayText)),
  };
}

/**
 * 下次触发的人类可读描述。
 * 「今天 HH:MM / 明天 HH:MM / MM-DD HH:MM 周X」
 */
export function formatNextRun(ts: number, tz: string, now = Date.now()): string {
  const target = zonedParts(ts, tz);
  const current = zonedParts(now, tz);
  const time = `${pad(target.hour)}:${pad(target.minute)}`;

  // 用「日期序号」求天数差 —— 比 now+24h 稳（跨 DST 时 24h 不一定等于次日）
  const diff = dayNumber(target) - dayNumber(current);
  if (diff === 0) return `今天 ${time}`;
  if (diff === 1) return `明天 ${time}`;
  return `${pad(target.month)}-${pad(target.day)} ${time} 周${WEEKDAY_CN[target.weekday]}`;
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** 日期序号（按 UTC 计算日历日差，避开时区与 DST 干扰）。 */
function dayNumber(p: ZonedParts): number {
  return Date.UTC(p.year, p.month - 1, p.day) / 86_400_000;
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
