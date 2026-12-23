/**
 * 任务存储 —— 每 Bot 一个 `tasks.json`（任务列表 + 运行时状态）。
 *
 * 为什么与 `cron.json` 分文件：见 `paths.botTasksFile` 的注释。
 * 为什么不把状态单独一个文件：它跟任务强相关（静默锚点决定 runner 醒不醒），
 * 单独开文件只会多一个同步点、多一次读写。
 *
 * 落盘字段 snake_case（对齐项目约定 id / created_at / modified_at / is_del），
 * 对外协议字段 camelCase。
 */
import fs from "node:fs";
import { ensureDir, paths, readJsonFile, writeJsonFile } from "../paths.ts";
import { now } from "../protocol/ids.ts";
import type { BotTask, TaskSource, TasksState, TaskStatus } from "./types.ts";

/** 落盘：任务。 */
type TaskFile = {
  id: string;
  bot_id: string;
  description: string;
  /**
   * 旧版双字段（title + description）遗留，**只读不写**。
   *
   * 合并成单字段后，读旧数据时把两者拼回一段正文（见 `fromFile`），
   * 下次写盘就自然只剩 `description`。
   */
  title?: string;
  reason?: string;
  source:
    | { kind: "user"; by_bot?: boolean }
    | { kind: "bot" }
    | { kind: "task"; parent_id: string };
  status: TaskStatus;
  priority: string;
  proposed_at: number;
  decided_at?: number;
  started_at?: number;
  finished_at?: number;
  heartbeat_at?: number;
  attempts: number;
  last_error?: string;
  reject_reason?: string;
  note?: string;
  created_at: number;
  modified_at: number;
  is_del: boolean;
};

/** 落盘：运行时状态。 */
type StateFile = {
  last_turn_end_at?: number;
  runner_idle_ms?: number;
  runner_disabled_reason?: string;
  last_backoff_reason?: string;
};

/** 落盘：文件整体。 */
type TasksConfigFile = {
  version: 1;
  tasks: TaskFile[];
  state?: StateFile;
};

function sourceToFile(source: TaskSource): TaskFile["source"] {
  if (source.kind === "task") return { kind: "task", parent_id: source.parentId };
  if (source.kind === "user" && source.byBot) return { kind: "user", by_bot: true };
  return { kind: source.kind };
}

/**
 * 旧数据（title + description 双字段）→ 单字段正文。
 *
 * 当时界面把用户输入的整段拆成「首行 title + 其余 description」，
 * 拼回去就是原文；两者内容一致时（早期只有 title）只留一份。
 */
function mergeLegacyText(file: TaskFile): string {
  const desc = (file.description ?? "").trim();
  const legacyTitle = (file.title ?? "").trim();
  if (!legacyTitle) return desc;
  if (!desc || desc === legacyTitle) return legacyTitle;
  return `${legacyTitle}\n${desc}`;
}

function sourceFromFile(source: TaskFile["source"]): TaskSource {
  if (!source || typeof source !== "object") return { kind: "user" };
  if (source.kind === "task") {
    return { kind: "task", parentId: String((source as { parent_id?: string }).parent_id ?? "") };
  }
  if (source.kind === "user" && (source as { by_bot?: boolean }).by_bot === true) {
    return { kind: "user", byBot: true };
  }
  if (source.kind === "bot" || source.kind === "user") {
    return { kind: source.kind };
  }
  return { kind: "user" };
}

function toFile(task: BotTask): TaskFile {
  const file: TaskFile = {
    id: task.id,
    bot_id: task.botId,
    description: task.description,
    source: sourceToFile(task.source),
    status: task.status,
    priority: task.priority,
    proposed_at: task.proposedAt,
    attempts: task.attempts,
    created_at: task.createdAt,
    modified_at: task.modifiedAt,
    is_del: false,
  };
  if (task.reason) file.reason = task.reason;
  if (task.decidedAt !== undefined) file.decided_at = task.decidedAt;
  if (task.startedAt !== undefined) file.started_at = task.startedAt;
  if (task.finishedAt !== undefined) file.finished_at = task.finishedAt;
  if (task.heartbeatAt !== undefined) file.heartbeat_at = task.heartbeatAt;
  if (task.lastError !== undefined) file.last_error = task.lastError;
  if (task.rejectReason !== undefined) file.reject_reason = task.rejectReason;
  if (task.note !== undefined) file.note = task.note;
  return file;
}

function fromFile(file: TaskFile): BotTask {
  const task: BotTask = {
    id: file.id,
    botId: file.bot_id,
    description: mergeLegacyText(file),
    source: sourceFromFile(file.source),
    status: file.status,
    priority: (file.priority as BotTask["priority"]) ?? "normal",
    proposedAt: file.proposed_at,
    attempts: file.attempts ?? 0,
    createdAt: file.created_at,
    modifiedAt: file.modified_at,
  };
  if (file.reason) task.reason = file.reason;
  if (file.decided_at !== undefined) task.decidedAt = file.decided_at;
  if (file.started_at !== undefined) task.startedAt = file.started_at;
  if (file.finished_at !== undefined) task.finishedAt = file.finished_at;
  if (file.heartbeat_at !== undefined) task.heartbeatAt = file.heartbeat_at;
  if (file.last_error !== undefined) task.lastError = file.last_error;
  if (file.reject_reason !== undefined) task.rejectReason = file.reject_reason;
  if (file.note !== undefined) task.note = file.note;
  return task;
}

function readFile(botId: string): TasksConfigFile {
  const file = readJsonFile<TasksConfigFile>(paths.botTasksFile(botId));
  if (!file || !Array.isArray(file.tasks)) return { version: 1, tasks: [] };
  return file;
}

function writeFile(botId: string, file: TasksConfigFile): void {
  ensureDir(paths.botDir(botId));
  writeJsonFile(paths.botTasksFile(botId), file);
}

export class TaskStore {
  /** 列出某 Bot 的未删除任务（不做排序 —— 排序口径属于服务层）。 */
  list(botId: string): BotTask[] {
    return readFile(botId)
      .tasks.filter((t) => !t.is_del)
      .map(fromFile);
  }

  get(botId: string, taskId: string): BotTask | undefined {
    return this.list(botId).find((t) => t.id === taskId);
  }

  /** 列出所有 Bot 的任务（启动 reconcile 用）。 */
  listAll(): BotTask[] {
    const dir = paths.botsDir;
    if (!fs.existsSync(dir)) return [];
    const out: BotTask[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      out.push(...this.list(entry.name));
    }
    return out;
  }

  /**
   * 局部更新一个任务（基于**文件里的最新值**合并）。
   *
   * 与 cron 的 `patch` 同理：全量 upsert 会抹掉并发写入的字段
   * （比如闸门刚写 heartbeatAt，回合结束又写 status —— 后者拿的是旧副本）。
   *
   * @param patch 值为 undefined 的字段表示**删除**该字段
   */
  patch(botId: string, taskId: string, patch: Partial<BotTask>): BotTask | undefined {
    const file = readFile(botId);
    const idx = file.tasks.findIndex((t) => t.id === taskId && !t.is_del);
    if (idx < 0) return undefined;

    const next: BotTask = { ...fromFile(file.tasks[idx]!), modifiedAt: now() };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) {
        delete (next as Record<string, unknown>)[key];
      } else {
        (next as Record<string, unknown>)[key] = value;
      }
    }
    const to = toFile(next);
    to.created_at = file.tasks[idx]!.created_at;
    file.tasks[idx] = to;
    writeFile(botId, file);
    return fromFile(to);
  }

  /** 插入一个新任务（覆盖同 id 的旧记录）。 */
  insert(botId: string, task: BotTask): BotTask {
    const file = readFile(botId);
    const idx = file.tasks.findIndex((t) => t.id === task.id);
    const to = toFile({ ...task, modifiedAt: now() });
    if (idx >= 0) {
      to.created_at = file.tasks[idx]!.created_at;
      file.tasks[idx] = to;
    } else {
      file.tasks.push(to);
    }
    writeFile(botId, file);
    return fromFile(to);
  }

  /** 软删除（`is_del`）—— 记录留痕，与 cron 的删除口径一致。 */
  softDelete(botId: string, taskId: string): boolean {
    const file = readFile(botId);
    const hit = file.tasks.find((t) => t.id === taskId && !t.is_del);
    if (!hit) return false;
    hit.is_del = true;
    hit.modified_at = now();
    writeFile(botId, file);
    return true;
  }

  /** 读运行时状态。 */
  getState(botId: string): TasksState {
    const state = readFile(botId).state;
    if (!state) return {};
    const out: TasksState = {};
    if (state.last_turn_end_at !== undefined) out.lastTurnEndAt = state.last_turn_end_at;
    if (state.runner_idle_ms !== undefined) out.runnerIdleMs = state.runner_idle_ms;
    if (state.runner_disabled_reason !== undefined) {
      out.runnerDisabledReason = state.runner_disabled_reason;
    }
    if (state.last_backoff_reason !== undefined) out.lastBackoffReason = state.last_backoff_reason;
    return out;
  }

  /** 局部更新运行时状态。 */
  patchState(botId: string, patch: Partial<TasksState>): TasksState {
    const file = readFile(botId);
    const current = file.state ?? {};
    if (patch.lastTurnEndAt !== undefined) current.last_turn_end_at = patch.lastTurnEndAt;
    else if ("lastTurnEndAt" in patch) delete current.last_turn_end_at;
    if (patch.runnerIdleMs !== undefined) current.runner_idle_ms = patch.runnerIdleMs;
    else if ("runnerIdleMs" in patch) delete current.runner_idle_ms;
    if (patch.runnerDisabledReason !== undefined) {
      current.runner_disabled_reason = patch.runnerDisabledReason;
    } else if ("runnerDisabledReason" in patch) {
      delete current.runner_disabled_reason;
    }
    if (patch.lastBackoffReason !== undefined) current.last_backoff_reason = patch.lastBackoffReason;
    else if ("lastBackoffReason" in patch) delete current.last_backoff_reason;
    file.state = current;
    if (!file.version) file.version = 1;
    writeFile(botId, file);
    return this.getState(botId);
  }
}
