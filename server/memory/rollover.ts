/**
 * 按天划分会话 + 复盘昨天 —— 从「做梦定时任务」搬进程序。
 *
 * 为什么不再用定时任务：跨天这件事不需要「到点」，它需要的是一次**有人说话**的时机。
 * 定时任务在 00:05 深夜跑，跑给谁看？跑完还会把结果发到渠道里。现在改成：
 * 某天第一次给 Bot 发消息时，发现「今天还没有会话文件」→ 就是跨天了。
 *
 * 一次跨天做两件事，互不阻塞：
 *   1. **换会话**：判据只有一处 —— `needsRollover`（当前会话文件的创建日 != 今天），
 *      由 `RuntimePool` 在 `get()` / 建运行时前问一次，本层不写任何「待换」标记；
 *   2. **复盘昨天**（后台）：把昨天（以及漏掉的往日）的 txt 提炼成主线写进 MEMORY.md。
 *      模型调用与用户这条消息并行 —— 复盘慢不该让用户等，失败也不该让消息失败；
 *      失败时游标不动，下次开新一天时重试。
 *
 * 为什么判据是「今天的 jsonl 存不存在」而不是「存一个 last_day」：pi 的会话文件名
 * 自带创建时刻（`<ISO>_<sessionId>.jsonl`），文件就是事实，不需要第二份账本 ——
 * 也就不会出现「账本说今天换过了、文件却还是昨天的」这种对不上的中间态。
 */
import path from "node:path";
import { log } from "../log.ts";
import { paths } from "../paths.ts";
import type { BotRegistry } from "../bots/registry.ts";
import { dateKey } from "./export.ts";
import type { DaySummaryRecord, MemoryService } from "./service.ts";
import { summarizeDay } from "./daySummary.ts";

/** pi 会话文件名前缀：`2026-11-22T03-05-04-993Z_s_abc.jsonl`。 */
const NAME_TIME_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/;

export type RolloverDeps = {
  bots: BotRegistry;
  memory: MemoryService;
  log?: (level: "info" | "warn", message: string) => void;
  /** 时钟（测试注入；生产不传 = `Date.now`） */
  now?: () => number;
};

export class DailyRollover {
  #bots: BotRegistry;
  #memory: MemoryService;
  #log: (level: "info" | "warn", message: string) => void;
  #now: () => number;
  /** 每 Bot 是否有一次复盘在跑（防重复起；跨天判定本身是幂等的） */
  #running = new Set<string>();

  constructor(deps: RolloverDeps) {
    this.#bots = deps.bots;
    this.#memory = deps.memory;
    this.#log =
      deps.log ?? ((level, message) => log(`[amicrew:memory:${level}] ${message}`));
    this.#now = deps.now ?? (() => Date.now());
  }

  /**
   * 今天还没有会话文件 → 该划分了。
   *
   * 读 `bot.json` 拿 sessionId，再按 id 找文件（`paths.sessionFile` 不拼路径：
   * pi 决定文件名，amicrew 只认「哪个文件属于这个 sessionId」）。
   */
  needsRollover(botId: string, now = this.#now()): boolean {
    const sessionId = this.#bots.get(botId).sessionId;
    if (!sessionId) return true;
    const file = paths.sessionFile(botId, sessionId);
    if (!file) return true;
    const created = createdDateOf(file);
    return created === undefined || created !== dateKey(now);
  }

  /**
   * 每条要进主会话的消息都会过这里（**同步、便宜**）。
   *
   * 跨天 → 后台起一次复盘。换会话**不在这里**：`RuntimePool` 拿 `needsRollover`
   * 问一次就换（`get()` 时空闲才换，建运行时时直接换），不需要「待换」标记这种账本。
   * 任何异常只记日志：跨天划分是副产物，无权让用户这条消息失败。
   */
  beforeTurn(botId: string): void {
    const now = this.#now();
    try {
      if (!this.needsRollover(botId, now)) return;
    } catch (err) {
      this.#log("warn", `rollover check failed bot=${botId}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.#log("info", `rollover bot=${botId} date=${dateKey(now)}`);
    void this.summarize(botId, now);
  }

  /**
   * 复盘昨天（以及游标之后、今天之前的每一天）—— 后台跑，不阻塞消息。
   *
   * @returns 逐天结果（测试与排障用）
   */
  async summarize(botId: string, now = this.#now()): Promise<DaySummaryRecord[]> {
    if (this.#running.has(botId)) return [];
    this.#running.add(botId);
    try {
      const bot = this.#bots.get(botId);
      const records = await this.#memory.summarizeDays(botId, {
        now,
        summarize: ({ date, txt }) => summarizeDay({ date, txt, modelId: bot.modelId }),
      });
      for (const record of records) {
        if (record.status === "ok") {
          this.#log("info", `summary bot=${botId} date=${record.date} ok ${record.chars}ch`);
        } else if (record.status === "failed") {
          this.#log(
            "warn",
            `summary bot=${botId} date=${record.date} failed${record.error ? `: ${record.error}` : ""}`,
          );
        }
      }
      return records;
    } catch (err) {
      this.#log("warn", `summary bot=${botId} crashed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    } finally {
      this.#running.delete(botId);
    }
  }
}

/** 从 `2026-11-22T03-05-04-993Z_<id>.jsonl` 取本地时区日期键。 */
function createdDateOf(file: string): string | undefined {
  const m = NAME_TIME_RE.exec(path.basename(file));
  if (!m) return undefined;
  const at = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
  if (Number.isNaN(at)) return undefined;
  return dateKey(at);
}
