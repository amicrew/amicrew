/**
 * 重启会话恢复 —— 服务重启打断的回合，起来后自己接上。
 *
 * 三句话概括：
 *
 *   ① **不新建 running 记录**。回合起点已经落了 `status:"running"` 的壳
 *      （`botRuntime.ts` 的 `#appendTurnShell`），收尾再落同 id 的终态壳。
 *      「有 running 壳、没有终态壳」= 这一轮没走完 —— 就是要的那份清单。
 *   ② 主会话与 cron 独立会话**都续**，走各自的正常提交入口，不造「特殊回合」。
 *   ③ 文案**不说「继续」**，只说「发生了什么 + 别重放」：
 *      被打断时模型手上正握着一个 toolCall，说「继续」最可能触发的是重发那个调用。
 *
 * 为什么恢复要「懒」到进程起来之后再扫：重启时磁盘上什么都还在，
 * 但**谁在跑**只有磁盘知道 —— 所以不存在「优雅退出时先记一笔」的捷径。
 */

import fs from "node:fs";
import path from "node:path";
import { paths, readJsonFile, writeJsonFile } from "../paths.ts";
import { findLastTurnShell, type TurnShellHit } from "../storage/turns.ts";
import { cronSessionId, type CronTask } from "../cron/types.ts";
import type { CronService } from "../cron/service.ts";
import type { BotRegistry } from "../bots/registry.ts";
import type { MessageSource } from "../protocol/types.ts";

/** 恢复窗口：只有 24h 内被打断的回合才接（更老的重启已经没人等它的答案了）。 */
export const RECOVERY_WINDOW_MS = 24 * 3600_000;

/** 幂等表保留期：过了就能忘（那些文件早也出了窗口）。 */
export const RECOVERY_RETENTION_MS = 7 * 24 * 3600_000;

/**
 * 尾部扫描窗口。
 *
 * 先读 64KB —— 绝大多数会话的最后一条回合壳都在这一屏内。
 * 长回合（工具结果很大）可能超出，逐级放大到 512KB，最后兜底整文件：
 * 宁可多读一次，也不要因为「壳在窗口外」漏掉一个真的被打断的回合。
 */
const TAIL_CHUNKS = [64 * 1024, 512 * 1024] as const;

/**
 * 恢复说明（定稿文案）。
 *
 * 刻意不写「现在继续」：那条没被回答的用户消息本来就在上下文里，
 * 模型下一轮必然要答它 —— 这里只需要说清「刚才发生了什么 + 别重放」。
 */
export function recoveryNote(turnId: string): string {
  return (
    `[服务重启] 上一回合（${turnId}）在执行途中被服务重启打断。\n` +
    `若它正处于写文件 / 执行命令 / 对外发送的中途，先确认现场再继续，不要重复执行已经生效的操作。`
  );
}

// ── 单实例锁──────────────────────────────────────────────────

export type InstanceLock = {
  pid: number;
  startedAt: number;
  port?: number;
};

/** 写当前进程的实例锁（覆盖旧锁 —— 能走到这里说明本进程已经起来了）。 */
export function writeInstanceLock(port?: number): void {
  const lock: InstanceLock = {
    pid: process.pid,
    startedAt: Date.now(),
    ...(port !== undefined ? { port } : {}),
  };
  try {
    writeJsonFile(paths.instanceLockFile, lock);
  } catch {
    // 锁写不下去不该拦住启动 —— 退化成「可能重复恢复」，这是已接受的行为
  }
}

/**
 * 锁里那个 pid 是否**活着且不是自己**。
 *
 * 是 → 整个恢复流程跳过：对方正在跑的回合不能被我们塞 note、更不能被提前记账。
 */
export function otherInstanceAlive(): InstanceLock | undefined {
  let lock: InstanceLock | undefined;
  try {
    lock = readJsonFile<InstanceLock>(paths.instanceLockFile);
  } catch {
    return undefined;
  }
  if (!lock || typeof lock.pid !== "number") return undefined;
  if (lock.pid === process.pid) return undefined;
  try {
    process.kill(lock.pid, 0);
    return lock;
  } catch (err) {
    // ESRCH = 进程没了；EPERM = 存在但无权发信号（那就是活着）
    return (err as NodeJS.ErrnoException).code === "EPERM" ? lock : undefined;
  }
}

// ── 幂等表────────────────────────────────────────────────────

type LedgerEntry = {
  botId: string;
  sessionId: string;
  turnId: string;
  at: number;
};

type Ledger = {
  version: 1;
  recovered: LedgerEntry[];
};

function ledgerKey(e: { botId: string; sessionId: string; turnId: string }): string {
  return `${e.botId}::${e.sessionId}::${e.turnId}`;
}

// ── 检测材料 ─────────────────────────────────────────────────────────

type Candidate = {
  kind: "main" | "cron";
  botId: string;
  sessionId: string;
  file: string;
  turnId: string;
  /** cron 才有（主会话缺省） */
  task?: CronTask;
};

/** 提交主会话回合所需的最小能力（`TurnScheduler` 已符合）。 */
export interface RestartSubmitter {
  submit(
    origin: "restart",
    input: { botId: string; text: string; source: MessageSource },
    opts?: { delivery?: { botId: string; chatId: string; channelId?: string } },
  ): Promise<{ turnId: string }>;
}

export type RestartRecoveryOptions = {
  bots: BotRegistry;
  cron: CronService;
  scheduler: RestartSubmitter;
  /** 主会话结果回哪：与「重启完成通知」同一条规则（原来在哪聊就回哪）。 */
  resolveChat?: (botId: string) => { channelId: string; chatId: string } | undefined;
  /** 本进程启动时刻（「接手即让位」的基准）。缺省取构造时刻。 */
  bootAt?: number;
  windowMs?: number;
  now?: () => number;
  log?: (level: "info" | "warn" | "error", message: string) => void;
};

export type RestartRecoveryOutcome = {
  recovered: { kind: "main" | "cron"; botId: string; sessionId: string; turnId: string }[];
  /** 整体跳过时的原因（other-instance 等）。 */
  reason?: string;
};

/**
 * 重启恢复服务。
 *
 * 调用时机：`server.listen` 之后、`onBoot` 前后。
 * 只跑一次 —— 它扫的是「上一辈子留下的壳」，不是常驻巡检。
 */
export class RestartRecovery {
  #bots: BotRegistry;
  #cron: CronService;
  #scheduler: RestartSubmitter;
  #resolveChat: ((botId: string) => { channelId: string; chatId: string } | undefined) | undefined;
  #bootAt: number;
  #windowMs: number;
  #now: () => number;
  #log: (level: "info" | "warn" | "error", message: string) => void;

  constructor(opts: RestartRecoveryOptions) {
    this.#bots = opts.bots;
    this.#cron = opts.cron;
    this.#scheduler = opts.scheduler;
    this.#resolveChat = opts.resolveChat;
    this.#bootAt = opts.bootAt ?? Date.now();
    this.#windowMs = opts.windowMs ?? RECOVERY_WINDOW_MS;
    this.#now = opts.now ?? (() => Date.now());
    this.#log = opts.log ?? (() => {});
  }

  /** 扫一遍磁盘并恢复；返回恢复了哪些（供日志 / 测试断言）。 */
  async run(): Promise<RestartRecoveryOutcome> {
    const other = otherInstanceAlive();
    if (other) {
      this.#log(
        "warn",
        `另一个实例（pid ${other.pid}）在跑 —— 跳过重启恢复，避免抢它正在跑的回合`,
      );
      return { recovered: [], reason: "other-instance" };
    }

    const ledger = this.#loadLedger();
    const candidates = this.#detect();
    if (candidates.length === 0) {
      this.#saveLedger(ledger);
      return { recovered: [] };
    }

    const recovered: RestartRecoveryOutcome["recovered"] = [];

    for (const candidate of candidates) {
      const skip = this.#skipReason(candidate, ledger);
      if (skip !== undefined) {
        this.#log("info", `跳过恢复 ${candidate.botId}/${candidate.turnId}：${skip}`);
        continue;
      }

      // 「先记账再提交」：宁可这次不恢复，也绝不重复恢复
      const entry: LedgerEntry = {
        botId: candidate.botId,
        sessionId: candidate.sessionId,
        turnId: candidate.turnId,
        at: this.#now(),
      };
      ledger.recovered.push(entry);
      if (!this.#saveLedger(ledger)) {
        ledger.recovered.pop();
        this.#log("warn", `幂等表写不下去 —— 放弃恢复 ${candidate.turnId}（不冒重复恢复的险）`);
        continue;
      }

      try {
        await this.#recoverOne(candidate);
        recovered.push({
          kind: candidate.kind,
          botId: candidate.botId,
          sessionId: candidate.sessionId,
          turnId: candidate.turnId,
        });
        this.#log(
          "info",
          `已恢复${candidate.kind === "cron" ? "定时任务独立会话" : "主会话"} ${candidate.botId}/${candidate.turnId}`,
        );
      } catch (err) {
        // 提交失败 → 回滚记账，下轮（下次重启）重试
        const idx = ledger.recovered.findIndex((e) => ledgerKey(e) === ledgerKey(entry));
        if (idx >= 0) ledger.recovered.splice(idx, 1);
        this.#saveLedger(ledger);
        this.#log(
          "warn",
          `恢复提交失败 ${candidate.botId}/${candidate.turnId}：${errText(err)}`,
        );
      }
    }

    this.#saveLedger(ledger);
    if (recovered.length > 0) {
      this.#log("info", `重启恢复完成：${recovered.length} 条`);
    }
    return { recovered };
  }

  // ── 检测 ────────────────────────────────────────────────────────────

  #detect(): Candidate[] {
    const since = this.#now() - this.#windowMs;
    const out: Candidate[] = [];

    for (const bot of this.#bots.list()) {
      // ① 主会话：sessionId 存在 bot.json 里，按 id 找文件（pi 决定文件名）
      const sessionId = bot.sessionId;
      if (sessionId) {
        const file = paths.findSessionFile(bot.id, sessionId);
        if (file) {
          const hit = this.#inspect(file, since);
          if (hit) {
            out.push({
              kind: "main",
              botId: bot.id,
              sessionId,
              file,
              turnId: hit.turnId,
            });
          }
        }
      }

      // ② 定时任务独立会话：目录里 mtime 在窗口内的 jsonl（不在 SessionIndex 扫描范围）
      out.push(...this.#detectCron(bot.id, since));
    }

    return out;
  }

  #detectCron(botId: string, since: number): Candidate[] {
    const dir = paths.cronSessionsDir(botId);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }

    // 只看 target=session 的用户任务：任务已删 → 没有可续的对象
    const tasks = this.#cron.list(botId).filter((t) => t.target === "session");
    if (tasks.length === 0) return [];

    const out: Candidate[] = [];
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const file = path.join(dir, name);

      let mtime: number;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch {
        continue;
      }
      // mtime = 最后一次写入时刻 = 末条 entry 的时刻，与恢复窗口同一把尺子
      if (mtime < since) continue;

      const sessionId = paths.parseSessionId(name);
      if (!sessionId) continue;
      const task = tasks.find((t) => matchesCronSession(sessionId, t));
      if (!task) continue;

      const hit = this.#inspect(file, since);
      if (!hit) continue;
      out.push({ kind: "cron", botId, sessionId, file, turnId: hit.turnId, task });
    }
    return out;
  }

  /** 一条会话是否「待恢复」：末条回合壳 running + 窗口内 + 启动后无新 entry。 */
  #inspect(file: string, since: number): TurnShellHit | undefined {
    const hit = scanTail(file);
    if (!hit) return undefined;
    // 末条壳已是终态 → 这一轮走完了，不关我们的事
    if (hit.status !== "running") return undefined;
    if (hit.shellAt !== undefined && hit.shellAt < since) return undefined;
    // 接手即让位：本进程启动后已经有人（用户 / 调度）续上了 → 不重复投
    if (hit.lastEntryAt !== undefined && hit.lastEntryAt > this.#bootAt) return undefined;
    return hit;
  }

  // ── 恢复 ────────────────────────────────────────────────────────────

  #skipReason(candidate: Candidate, ledger: Ledger): string | undefined {
    if (ledger.recovered.some((e) => ledgerKey(e) === ledgerKey(candidate))) {
      return "已恢复过（幂等）";
    }
    if (candidate.kind === "cron") {
      const task = candidate.task!;
      // 任务已删的情况在 detect 阶段就过滤掉了（找不到 task 就没有候选）
      if (this.#cron.isInflight(task.id)) return "任务已在执行";
    }
    return undefined;
  }

  async #recoverOne(candidate: Candidate): Promise<void> {
    const text = recoveryNote(candidate.turnId);

    if (candidate.kind === "main") {
      const chat = this.#resolveChat?.(candidate.botId);
      await this.#scheduler.submit(
        "restart",
        {
          botId: candidate.botId,
          text,
          source: { kind: "restart", reason: "服务重启，恢复被中断的回合" },
        },
        chat
          ? {
              delivery: {
                botId: candidate.botId,
                chatId: chat.chatId,
                channelId: chat.channelId,
              },
            }
          : undefined,
      );
      return;
    }

    // cron 走 `fire()` 而不是裸 `submitDetached`：只有 fire 会把这一轮登记成
    // 一次执行（cron_runs.jsonl 的记账、回合结束回调都靠它）。
    // 裸提交的回合结束时 `onTurnFinished` 找不到归属，会按「最早一条 pending」
    // 兜底 —— 把结果记到别的任务头上。
    const res = await this.#cron.fire(candidate.task!, {
      recovery: { interruptedTurnId: candidate.turnId, text },
    });
    if (res.error) throw new Error(res.error);
  }

  // ── 幂等表读写 ──────────────────────────────────────────────────────

  #loadLedger(): Ledger {
    let raw: Ledger | undefined;
    try {
      raw = readJsonFile<Ledger>(paths.recoveryFile);
    } catch {
      this.#log("warn", "幂等表损坏 —— 按空表处理（可能多恢复一次，可接受）");
      return { version: 1, recovered: [] };
    }
    if (!raw || !Array.isArray(raw.recovered)) return { version: 1, recovered: [] };

    const cutoff = this.#now() - RECOVERY_RETENTION_MS;
    const recovered = raw.recovered.filter(
      (e) => e && typeof e.turnId === "string" && typeof e.at === "number" && e.at >= cutoff,
    );
    return { version: 1, recovered };
  }

  /** @returns 是否写成功（失败 → 调用方放弃这次恢复）。 */
  #saveLedger(ledger: Ledger): boolean {
    try {
      writeJsonFile(paths.recoveryFile, ledger);
      return true;
    } catch (err) {
      this.#log("error", `幂等表写失败：${errText(err)}`);
      return false;
    }
  }
}

// ── 工具 ─────────────────────────────────────────────────────────────

/** 独立会话的 sessionId 是否属于这个任务（`c_<taskId>` / `c_<taskId>_<YYYYMMDD>`）。 */
function matchesCronSession(sessionId: string, task: CronTask): boolean {
  const base = cronSessionId(task.id, { fresh: false });
  return sessionId === base || sessionId.startsWith(`${base}_`);
}

/**
 * 从文件尾部扫出最后一条回合壳。
 *
 * 按 {@link TAIL_CHUNKS} 逐级放大窗口，最后兜底整文件 —— 保证「找得到」优先于「读得少」。
 */
function scanTail(file: string): TurnShellHit | undefined {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return undefined;
  }
  if (size === 0) return undefined;

  for (const chunk of [...TAIL_CHUNKS, size]) {
    const start = Math.max(0, size - chunk);
    const text = readRange(file, start, size);
    if (text === undefined) return undefined;
    const hit = findLastTurnShell(text);
    if (hit) return hit;
    if (start === 0) return undefined;
  }
  return undefined;
}

function readRange(file: string, start: number, end: number): string | undefined {
  const len = end - start;
  if (len <= 0) return "";
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return undefined;
  }
  try {
    const buf = Buffer.alloc(len);
    const read = fs.readSync(fd, buf, 0, len, start);
    return buf.subarray(0, read).toString("utf8");
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
