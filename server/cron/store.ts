/**
 * 定时任务存储 —— 每 Bot 一个 `cron.json`（配置）+ 一个 `cron_runs.jsonl`（执行流水）。
 *
 * 为什么分两个文件：
 *   - `cron.json` 是「配置」，频繁读改；
 *   - `cron_runs.jsonl` 是「流水」，只追加不修改。
 *   混在一个文件里，每改一次配置都要重写全部历史。
 *
 * 落盘字段 snake_case（对齐项目数据库约定 id / created_at / modified_at / is_del），
 * 对外协议字段 camelCase。
 */
import fs from "node:fs";
import path from "node:path";
import { paths, readJsonFile, writeJsonFile, ensureDir } from "../paths.ts";
import { now } from "../protocol/ids.ts";
import type { CronBusy, CronOperator, CronRun, CronRunStatus, CronTask, CronTarget } from "./types.ts";

/** 落盘：任务。 */
type CronTaskFile = {
  id: string;
  bot_id: string;
  name: string;
  schedule: { kind: "cron"; expr: string; tz: string } | { kind: "once"; at: number };
  prompt: string;
  enabled: boolean;
  /** 旧版字段：读时忽略（结果不再回投渠道，投递由 Bot 的 `amicrew_message` 决定）。 */
  delivery?: { channel_id: string; chat_id: string };
  created_by?: { kind: "user" | "channel"; name?: string };
  updated_by?: CronOperator;
  internal?: boolean;
  task_runner?: boolean;
  /** 只在 `target === "session"` 时落盘（缺字段 = 主会话）。 */
  target?: CronTarget;
  /** 独立会话「每天一份」；只在 `true` 时落盘（缺字段 = 跨天累积的老任务）。 */
  fresh?: boolean;
  /** 只在 `mode === "defer"` 且**主会话**时落盘（缺字段 = 到点直接跑）。 */
  busy?: CronBusy;
  last_run?: CronRunFile;
  next_run_at?: number;
  created_at: number;
  modified_at: number;
  is_del: boolean;
};

/** 落盘：任务文件整体。 */
type CronConfigFile = {
  tasks: CronTaskFile[];
};

/** 落盘：一次执行。 */
type CronRunFile = {
  id: string;
  task_id: string;
  bot_id: string;
  turn_id?: string;
  started_at: number;
  ended_at?: number;
  duration_ms?: number;
  status: CronRunStatus;
  summary?: string;
  error?: string;
  target?: CronTarget;
};

function taskToFile(task: CronTask): CronTaskFile {
  const file: CronTaskFile = {
    id: task.id,
    bot_id: task.botId,
    name: task.name,
    schedule: task.schedule,
    prompt: task.prompt,
    enabled: task.enabled,
    created_at: task.createdAt,
    modified_at: task.modifiedAt,
    is_del: false,
  };
  if (task.createdBy) {
    file.created_by = { kind: task.createdBy.kind, ...(task.createdBy.name ? { name: task.createdBy.name } : {}) };
  }
  if (task.updatedBy) {
    file.updated_by = { kind: task.updatedBy.kind, ...(task.updatedBy.name ? { name: task.updatedBy.name } : {}) };
  }
  if (task.internal) file.internal = true;
  if (task.taskRunner) file.task_runner = true;
  // `main` 不落盘 —— 缺字段即主会话，老 cron.json 零迁移
  if (task.target === "session") file.target = "session";
  // 只认 true；主会话没有会话可切，一次性任务没有「下一次」，都不落盘
  if (task.fresh === true && task.target === "session" && task.schedule.kind === "cron") {
    file.fresh = true;
  }
  // `run` 不落盘 —— 缺字段即「到点直接跑」，老 cron.json 零迁移；
  // 独立会话不落 busy（退避只对主会话生效，见 types.ts 的 CronBusy）
  if (task.busy?.mode === "defer" && task.target !== "session") file.busy = task.busy;
  if (task.lastRun) file.last_run = runToFile(task.lastRun);
  if (task.nextRunAt !== undefined) file.next_run_at = task.nextRunAt;
  return file;
}

function taskFromFile(file: CronTaskFile): CronTask {
  const task: CronTask = {
    id: file.id,
    botId: file.bot_id,
    name: file.name,
    schedule: file.schedule,
    prompt: file.prompt,
    enabled: file.enabled,
    createdAt: file.created_at,
    modifiedAt: file.modified_at,
  };
  if (file.created_by) {
    task.createdBy = {
      kind: file.created_by.kind,
      ...(file.created_by.name ? { name: file.created_by.name } : {}),
    };
  }
  if (file.updated_by) {
    task.updatedBy = {
      kind: file.updated_by.kind,
      ...(file.updated_by.name ? { name: file.updated_by.name } : {}),
    };
  }
  if (file.internal) task.internal = true;
  if (file.task_runner) task.taskRunner = true;
  if (file.target === "session") task.target = "session";
  // 一次性任务没有「下一次」，`fresh` 没有意义 —— 老数据里残留的也按未设处理
  if (file.fresh === true && file.schedule.kind === "cron") task.fresh = true;
  // 独立会话的 busy 一律不认（老数据里残留的也按未设处理）—— 退避只对主会话生效
  if (file.busy?.mode === "defer" && task.target !== "session") task.busy = file.busy;
  if (file.last_run) task.lastRun = runFromFile(file.last_run);
  if (file.next_run_at !== undefined) task.nextRunAt = file.next_run_at;
  return task;
}

function runToFile(run: CronRun): CronRunFile {
  const file: CronRunFile = {
    id: run.id,
    task_id: run.taskId,
    bot_id: run.botId,
    started_at: run.startedAt,
    status: run.status,
  };
  if (run.turnId !== undefined) file.turn_id = run.turnId;
  if (run.endedAt !== undefined) file.ended_at = run.endedAt;
  if (run.durationMs !== undefined) file.duration_ms = run.durationMs;
  if (run.summary !== undefined) file.summary = run.summary;
  if (run.error !== undefined) file.error = run.error;
  if (run.target === "session") file.target = "session";
  return file;
}

function runFromFile(file: CronRunFile): CronRun {
  const run: CronRun = {
    id: file.id,
    taskId: file.task_id,
    botId: file.bot_id,
    startedAt: file.started_at,
    status: file.status,
  };
  if (file.turn_id !== undefined) run.turnId = file.turn_id;
  if (file.ended_at !== undefined) run.endedAt = file.ended_at;
  if (file.duration_ms !== undefined) run.durationMs = file.duration_ms;
  if (file.summary !== undefined) run.summary = file.summary;
  if (file.error !== undefined) run.error = file.error;
  if (file.target === "session") run.target = "session";
  return run;
}

/** 执行记录分页默认条数（每页 5 条）。 */
export const RUNS_PAGE_SIZE = 5;

export class CronStore {
  /** 列出某 Bot 的未删除任务。 */
  list(botId: string): CronTask[] {
    const file = readJsonFile<CronConfigFile>(paths.cronConfigFile(botId));
    if (!file || !Array.isArray(file.tasks)) return [];
    return file.tasks
      .filter((t) => !t.is_del)
      .map(taskFromFile)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** 取单个任务；不存在或已软删返回 undefined。 */
  get(botId: string, taskId: string): CronTask | undefined {
    return this.list(botId).find((t) => t.id === taskId);
  }

  /**
   * 列出所有 Bot 的未删除任务（调度器扫描用）。
   * Bot 目录不存在时返回空数组。
   */
  listAll(): CronTask[] {
    const dir = paths.botsDir;
    if (!fs.existsSync(dir)) return [];
    const out: CronTask[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      out.push(...this.list(entry.name));
    }
    return out;
  }

  /** 新建或覆盖一个任务（写盘）。 */
  upsert(botId: string, task: CronTask): CronTask {
    const file = readJsonFile<CronConfigFile>(paths.cronConfigFile(botId));
    const tasks: CronTaskFile[] = file?.tasks ?? [];
    const idx = tasks.findIndex((t) => t.id === task.id);
    const next: CronTask = { ...task, modifiedAt: now() };
    const toFile = taskToFile(next);
    if (idx >= 0) {
      // 覆盖时保留原始创建时间
      toFile.created_at = tasks[idx]!.created_at;
      tasks[idx] = toFile;
    } else {
      tasks.push(toFile);
    }
    ensureDir(paths.botDir(botId));
    writeJsonFile(paths.cronConfigFile(botId), { tasks });
    return taskFromFile(toFile);
  }

  /**
   * 局部更新一个任务（基于**文件里的最新值**合并）。
   *
   * 为什么不用 upsert：upsert 是全量覆盖 ——
   * 调度器先写 lastRun（跳过记录）、再写 nextRunAt（推进）时，
   * 第二次写入会把 lastRun 抹掉（它拿的是内存里的旧副本）。
   *
   * @param patch 值为 undefined 的字段表示**删除**该字段
   */
  patch(botId: string, taskId: string, patch: Partial<CronTask>): CronTask | undefined {
    const file = readJsonFile<CronConfigFile>(paths.cronConfigFile(botId));
    if (!file || !Array.isArray(file.tasks)) return undefined;
    const idx = file.tasks.findIndex((t) => t.id === taskId);
    if (idx < 0) return undefined;

    const current = taskFromFile(file.tasks[idx]!);
    const next: CronTask = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) {
        delete (next as Record<string, unknown>)[key];
      } else {
        (next as Record<string, unknown>)[key] = value;
      }
    }
    const toFile = taskToFile(next);
    toFile.created_at = file.tasks[idx]!.created_at;
    file.tasks[idx] = toFile;
    writeJsonFile(paths.cronConfigFile(botId), file);
    return taskFromFile(toFile);
  }

  /**
   * 删除任务 —— 从 `cron.json` 里**真的移除**这一条。
   *
   * 不做软删除：任务配置没有留痕价值，留着只会在文件里堆死条目，
   * 且 `id` 是随机短 id，不需要靠占位防止复用。
   */
  remove(botId: string, taskId: string): boolean {
    const file = readJsonFile<CronConfigFile>(paths.cronConfigFile(botId));
    if (!file || !Array.isArray(file.tasks)) return false;
    const idx = file.tasks.findIndex((t) => t.id === taskId && !t.is_del);
    if (idx < 0) return false;
    file.tasks.splice(idx, 1);
    writeJsonFile(paths.cronConfigFile(botId), file);
    return true;
  }

  /** 追加一条执行记录。 */
  appendRun(botId: string, run: CronRun): void {
    ensureDir(paths.botDir(botId));
    const line = `${JSON.stringify(runToFile(run))}\n`;
    fs.appendFileSync(paths.cronRunsFile(botId), line, "utf8");
  }

  /**
   * 读执行记录（**最新在前**）。
   *
   * @param limit 最多返回条数（默认 5）
   * @param before 只返回 startedAt 严格小于该值的记录（翻页用）
   */
  listRuns(botId: string, taskId: string, opts?: { limit?: number; before?: number }): CronRun[] {
    const limit = opts?.limit ?? RUNS_PAGE_SIZE;
    let raw: string;
    try {
      raw = fs.readFileSync(paths.cronRunsFile(botId), "utf8");
    } catch {
      return [];
    }
    const before = opts?.before;
    const out: CronRun[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const file = JSON.parse(line) as CronRunFile;
        if (file.task_id !== taskId) continue;
        if (before !== undefined && file.started_at >= before) continue;
        out.push(runFromFile(file));
      } catch {
        // 末行截断（崩溃恢复）→ 跳过
      }
    }
    out.sort((a, b) => b.startedAt - a.startedAt);
    return out.slice(0, limit);
  }
}
