/**
 * 已读水位（botId → 最后读到的消息时间戳）—— 存服务端。
 *
 * 原先存在浏览器 localStorage：localStorage 按 origin 隔离，
 * `localhost:5176` / `127.0.0.1:5175` 各一份 —— 换个访问地址角标就全亮一遍
 * （2026-12-28 用户实遇）。挪到服务端后换浏览器 / 换端口 / 换机器都共用一份。
 *
 * 落 `~/.amicrew/state/read-watermarks.json`（不是 bot.json 字段）：
 *   - 它是「这个人看到哪儿了」，不是 Bot 的属性；
 *   - 放 state/ 而不是仓库里：自更新 git reset 不会把它回滚掉。
 *
 * 口径：**只增不减**。水位是「已经看到的时间戳」，往回退只会让角标无端重新亮起
 * （多端并发时，后到的旧请求不该覆盖新值）。
 */
import { paths, readJsonFile, writeJsonFile } from "../paths.ts";

type FileShape = { version: 1; readAt: Record<string, number> };

function sanitize(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v)) out[key] = v;
  }
  return out;
}

/** 读整份已读水位；文件不存在 / 损坏都当空（最多多亮几个角标，不能因此崩掉侧栏）。 */
export function readWatermarks(): Record<string, number> {
  const file = readJsonFile<FileShape>(paths.readWatermarkFile);
  return sanitize(file?.readAt);
}

/**
 * 把某 Bot 的已读水位推进到 `at`（只增不减）。
 *
 * 返回写入后的整份水位，前端直接拿来覆盖本地缓存。
 * `at` 不比已有值大时不动文件 —— 免得每次轮询都重写一遍。
 */
export function markRead(botId: string, at: number): Record<string, number> {
  const current = readWatermarks();
  if ((current[botId] ?? 0) >= at) return current;
  const next = { ...current, [botId]: at };
  writeJsonFile(paths.readWatermarkFile, { version: 1, readAt: next } satisfies FileShape);
  return next;
}
