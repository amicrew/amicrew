/**
 * 新 Bot 默认定时寒暄。
 *
 * 复用全局内置技能 `amicrew-greet`（每天随机 1~2 条，07:00–23:00 窗口内自排下一次）：
 *   - 跑在主会话（`target: "main"`）—— 技能的产出就是主会话里的一段话 + 渠道消息；
 *   - 忙时退避（`busy: "defer"`）—— 主会话正忙或刚聊完时推迟重试，不插队；
 *   - 初始时刻随机落在 08:00–13:00（避开整点）：今天还没过这个点今天就会来一条，
 *     之后完全由技能自己随机排程。
 */
import type { CronService } from "../cron/service.ts";
import type { CronTask } from "../cron/types.ts";

/** 任务名必须与 prompt 里写的一致 —— 技能靠它 `cron.list` 找到自己的任务。 */
export const GREETING_TASK_NAME = "定时寒暄";
export const GREETING_TASK_PROMPT =
  "按 amicrew-greet 技能打招呼（本任务名为「定时寒暄」，发回主会话，按技能要求排下一次触发时刻）。";

/** 生成首次触发计划 `daily HH:MM`：08:00–13:00 随机，避开整点。 */
export function initialGreetingSchedule(random: () => number = Math.random): string {
  // 08:00 = 480 分钟；13:00 = 780 分钟（含）
  let minutes = 480 + Math.floor(random() * 301);
  if (minutes % 60 === 0) minutes += 1;
  const hh = String(Math.floor(minutes / 60)).padStart(2, "0");
  const mm = String(minutes % 60).padStart(2, "0");
  return `daily ${hh}:${mm}`;
}

/**
 * 给指定 Bot 建默认寒暄任务。
 *
 * 失败只回调 `onError`、不抛出 —— 寒暄是附赠体验，不能因此让 Bot 创建失败。
 */
export function createGreetingTask(
  cron: Pick<CronService, "create"> | undefined,
  botId: string,
  onError?: (err: unknown) => void,
): CronTask | undefined {
  if (!cron) return undefined;
  try {
    return cron.create(botId, {
      name: GREETING_TASK_NAME,
      prompt: GREETING_TASK_PROMPT,
      schedule: initialGreetingSchedule(),
      target: "main",
      busy: "defer",
    });
  } catch (err) {
    onError?.(err);
    return undefined;
  }
}
