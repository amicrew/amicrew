/**
 * 定时触发头 —— 只有「本次任务由定时任务「X」触发」。
 *
 * 时刻**不在这里**：由 `server/runtime/timestamp.ts` 在请求前统一注入
 * （见 `test/user-timestamp.test.ts`）。这里守住「头里没有时间、时间只有一处来源」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTriggerHeader } from "../server/cron/triggerHeader.ts";
import type { CronTask } from "../server/cron/types.ts";

/** 构造一个只有触发头关心的字段的任务。 */
function task(over: Partial<CronTask> = {}): CronTask {
  return {
    id: "cron_1",
    botId: "bot_1",
    name: "每日构建巡检",
    schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Shanghai" },
    prompt: "巡检",
    enabled: true,
    createdAt: 0,
    modifiedAt: 0,
    ...over,
  };
}

test("格式：只有一句触发说明，以任务名结尾", () => {
  assert.equal(buildTriggerHeader(task()), "本次任务由定时任务「每日构建巡检」触发。");
});

test("不带时间戳（时刻统一由 runtime 注入，避免两个时间源）", () => {
  assert.doesNotMatch(buildTriggerHeader(task()), /\d{2}:\d{2}|\d{4}-\d{2}-\d{2}|GMT|UTC/);
});

test("任务名原样带出，不做转义", () => {
  assert.equal(
    buildTriggerHeader(task({ name: "周报 / 汇总" })),
    "本次任务由定时任务「周报 / 汇总」触发。",
  );
});
