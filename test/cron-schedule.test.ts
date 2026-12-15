/**
 * cron 调度解析与推算。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  expandShorthand,
  formatNextRun,
  isValidTimezone,
  nextOccurrence,
  nextOccurrences,
  normalizeSchedule,
  systemTimezone,
  zonedParts,
} from "../server/cron/schedule.ts";

test("cron 表达式原样保留", () => {
  const res = normalizeSchedule("0 9 * * *", "Asia/Shanghai");
  assert.ok(res.ok);
  assert.deepEqual(res.schedule, { kind: "cron", expr: "0 9 * * *", tz: "Asia/Shanghai" });
});

test("简写归一化：daily / weekday / weekly / every / hourly", () => {
  const cases: [string, string][] = [
    ["daily 09:00", "0 9 * * *"],
    ["every day 09:00", "0 9 * * *"],
    ["weekday 09:00", "0 9 * * 1-5"],
    ["weekly Mon 09:00", "0 9 * * 1"],
    ["weekly Fri 18:30", "30 18 * * 5"],
    ["every 30m", "*/30 * * * *"],
    ["every 2h", "0 */2 * * *"],
    ["every 1d", "0 0 */1 * *"],
    ["hourly", "0 * * * *"],
  ];
  for (const [input, expected] of cases) {
    const res = normalizeSchedule(input, "Asia/Shanghai");
    assert.ok(res.ok, `${input} 归一化失败`);
    assert.equal(res.schedule.kind, "cron");
    assert.equal(
      (res.schedule as { expr: string }).expr,
      expected,
      `${input} → ${expected}`,
    );
  }
});

test("一次性：at <ISO>", () => {
  const res = normalizeSchedule("at 2026-11-25T10:00", "Asia/Shanghai");
  assert.ok(res.ok);
  assert.equal(res.schedule.kind, "once");
  const at = (res.schedule as { at: number }).at;
  assert.equal(new Date(at).toISOString(), "2026-11-25T02:00:00.000Z"); // 10:00 +08
});

test("非法表达式报错（不抛异常，返回 error）", () => {
  const res = normalizeSchedule("not a cron", "Asia/Shanghai");
  assert.equal(res.ok, false);
  assert.match((res as { error: string }).error, /无法识别的简写|cron/);
});

test("非法时区报错", () => {
  const res = normalizeSchedule("0 9 * * *", "Bad/Zone");
  assert.equal(res.ok, false);
  assert.match((res as { error: string }).error, /时区/);
});

test("非法简写参数报错", () => {
  assert.equal(expandShorthand("every 90m").ok, false);
  assert.equal(expandShorthand("every 0h").ok, false);
  assert.equal(expandShorthand("daily 25:00").ok, false);
  assert.equal(expandShorthand("daily 09:99").ok, false);
});

test("下一次触发严格大于起点，且落在任务时区", () => {
  const schedule = { kind: "cron", expr: "0 9 * * *", tz: "Asia/Shanghai" } as const;
  const from = Date.parse("2026-11-25T02:00:00.000Z"); // 10:00 +08
  const next = nextOccurrence(schedule, from);
  assert.ok(next !== undefined);
  // 下一次是次日 09:00 +08 = 次日 01:00Z
  assert.equal(new Date(next!).toISOString(), "2026-11-26T01:00:00.000Z");
  assert.ok(next! > from);
});

test("一次性任务过了点就没有下一次", () => {
  const schedule = { kind: "once", at: 1000 } as const;
  assert.equal(nextOccurrence(schedule, 999), 1000);
  assert.equal(nextOccurrence(schedule, 1000), undefined);
  assert.equal(nextOccurrence(schedule, 1001), undefined);
});

test("nextOccurrences 返回递增的若干次", () => {
  const schedule = { kind: "cron", expr: "0 9 * * *", tz: "Asia/Shanghai" } as const;
  const runs = nextOccurrences(schedule, Date.parse("2026-11-25T02:00:00.000Z"), 3);
  assert.equal(runs.length, 3);
  for (let i = 1; i < runs.length; i++) {
    assert.ok(runs[i]! > runs[i - 1]!);
  }
});

test("下次触发描述：今天 / 明天 / 具体日期", () => {
  const tz = "Asia/Shanghai";
  const now = Date.parse("2026-11-25T02:00:00.000Z"); // 10:00 +08
  const today = Date.parse("2026-11-25T05:00:00.000Z"); // 13:00 +08
  const tomorrow = Date.parse("2026-11-26T01:00:00.000Z"); // 次日 09:00 +08
  const later = Date.parse("2026-12-01T01:00:00.000Z");
  assert.equal(formatNextRun(today, tz, now), "今天 13:00");
  assert.equal(formatNextRun(tomorrow, tz, now), "明天 09:00");
  assert.match(formatNextRun(later, tz, now), /^12-01 \d{2}:\d{2} 周[一二三四五六日]$/);
});

test("时区校验与系统时区", () => {
  assert.equal(isValidTimezone("Asia/Shanghai"), true);
  assert.equal(isValidTimezone("UTC"), true);
  assert.equal(isValidTimezone("Nope/Nope"), false);
  assert.ok(systemTimezone().length > 0);
});

test("zonedParts 按任务时区拆解", () => {
  const parts = zonedParts(Date.parse("2026-11-25T01:00:00.000Z"), "Asia/Shanghai");
  assert.equal(parts.hour, 9);
  assert.equal(parts.minute, 0);
  assert.equal(parts.year, 2026);
  assert.equal(parts.month, 11);
  assert.equal(parts.day, 25);
});
