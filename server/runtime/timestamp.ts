/**
 * 用户消息时间戳 —— **请求前注入，不落盘**。
 *
 * 为什么需要：pi 的 `UserMessage.timestamp` 只是元数据，provider 转换层只取 `content`
 * —— 模型看不到任何时间。长会话里它会把几天前说的话当成刚说的，把历史任务
 * 当成这一轮要做的事。网页端的时刻来自 `formatTime(createdAt)`，模型拿不到。
 *
 * 为什么在 `context` 钩子里加，而不是落进正文：
 *   - pi 每次请求前 `structuredClone` 一份 messages 再交给钩子（`emitContext`），
 *     改的是副本 —— UI、session JSONL、会话恢复全都不受影响，模型每次都能拿到时间；
 *   - 落盘的话时间戳会永久固化进历史，会话文件从此多一份派生数据，且改格式要迁移。
 *
 * 时间取自消息**自己的** `timestamp`（不是「现在」）：同一份历史每轮渲染出的字节
 * 完全一致，不会把 prompt cache 的前缀每轮打散。
 *
 * 覆盖范围：`role:"user"`（steer、pi 原生用户消息）+ `customType:"amicrew.message"`
 * （web / 飞书 / 定时任务 / Bot 派发 / 留言 —— amicrew 的用户输入全走 custom_message，
 * 在会话里 `role` 是 `"custom"` 而不是 `"user"`，见 storage/amicrewTypes.ts）。
 */
import { systemTimezone, zonedParts } from "../cron/schedule.ts";
import {
  LEGACY_MESSAGE_CUSTOM_TYPE,
  LEGACY_MYPI_MESSAGE_CUSTOM_TYPE,
  AMICREW_MESSAGE_CUSTOM_TYPE,
} from "../storage/amicrewTypes.ts";

/** 注入只关心这几个字段 —— 用结构类型，免得把 pi 的整棵消息类型树拖进来。 */
export type StampMessage = {
  role?: string;
  customType?: string;
  content?: unknown;
  timestamp?: number;
};

/** `[2026-11-27 14:01]` —— 本机时区、分钟精度、带年份（跨年历史才不会歧义）。 */
export function formatStamp(at: number, tz = systemTimezone()): string {
  const p = zonedParts(at, tz);
  return `[${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}]`;
}

/** 这条消息是不是「用户说的话」—— 只有它加时间戳，Bot 回复与工具结果不加。 */
export function isUserAuthored(m: StampMessage): boolean {
  if (m.role === "user") return true;
  if (m.role !== "custom") return false;
  return (
    m.customType === AMICREW_MESSAGE_CUSTOM_TYPE ||
    m.customType === LEGACY_MYPI_MESSAGE_CUSTOM_TYPE ||
    m.customType === LEGACY_MESSAGE_CUSTOM_TYPE
  );
}

/**
 * 就地给用户消息加时间戳前缀。
 *
 * **必须就地改、不要返回新数组**：`emitContext` 见返回的列表与原列表不是逐项同一引用，
 * 就会走 `restoreSystemMessages` 把中途的 system patch 折叠重组，请求前缀被重排。
 * 就地改则 `sameMessages` 命中，pi 直接用我们改过的副本。
 *
 * 没有 `timestamp` 的消息（极老的会话 / 非标准消息）原样放过：宁可不加，也别编一个时刻。
 */
export function stampUserMessages(messages: readonly StampMessage[], tz = systemTimezone()): void {
  for (const m of messages) {
    if (!isUserAuthored(m)) continue;
    if (typeof m.timestamp !== "number" || !Number.isFinite(m.timestamp)) continue;
    const stamp = `${formatStamp(m.timestamp, tz)} `;

    if (typeof m.content === "string") {
      m.content = stamp + m.content;
      continue;
    }
    if (!Array.isArray(m.content)) continue;

    // 多模态正文：并进已有的首个文本块，避免为一个纯前缀凭空多出一个块。
    const first = m.content[0] as { type?: string; text?: string } | undefined;
    if (first && first.type === "text" && typeof first.text === "string") {
      first.text = stamp + first.text;
    } else {
      m.content.unshift({ type: "text", text: stamp.trimEnd() });
    }
  }
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}
