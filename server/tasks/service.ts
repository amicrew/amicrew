/**
 * 任务服务 —— 状态机 + 排序 + 审批规则。
 *
 * 全文唯一的「可用队列」口径（任何地方判"能不能执行"都必须走这里）：

 *   approved 集合，按 (priority 降序, proposedAt 升序)
 *
 * `proposed` / `running` / `done` / `failed` / `rejected` 都不算可用 ——
 * 这条口径直接决定 runner 该不该醒（队列空 → runner 停用，零 tick 零 token）。
 *
 * 审批规则 —— 白名单：
 *   用户建的 / 用户回合里让 Bot 拆的（source.kind === "user"） → approved
 *   其余一切来源（bot 派发、留言、cron、重启通知、子任务）     → proposed
 * 白名单而非黑名单：新增来源默认落在「要审批」那一侧。
 */
import { now, shortId } from "../protocol/ids.ts";
import type { EventBus } from "../events/bus.ts";
import type { TaskStore } from "./store.ts";
import {
  PRIORITY_WEIGHT,
  clampRunnerIdleMs,
  type BotTask,
  type TaskInput,
  type TaskPriority,
  type TaskSource,
  type TaskStatus,
  type TasksState,
} from "./types.ts";

/** 描述 / 原因长度上限（防模型灌长文把列表撑爆）。 */
export const DESCRIPTION_MAX = 4000;
export const REASON_MAX = 1000;

/** 日志 / 单行展示用的描述前缀（正文可能有换行，多行会把日志拆碎）。 */
export function taskLabel(task: Pick<BotTask, "description">, max = 40): string {
  const oneLine = task.description.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

/** 终态：这些状态下任务不再流转（除非用户重试）。 */
const TERMINAL: ReadonlySet<TaskStatus> = new Set<TaskStatus>(["done", "failed", "rejected"]);

/**
 * 可删除的状态。
 *
 * 只有 `running` 不能删：执行中的任务凭空消失会让「回合结束兜底」找不到它，
 * 心跳 reconcile 也无从判断。其余状态删掉都只是「把它从列表里拿掉」，
 * 包括 `approved` —— 用户建了又后悔、或 Bot 迟迟没轮到它时，总得有办法撤掉。
 */
const DELETABLE: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "proposed",
  "approved",
  "rejected",
  "done",
  "failed",
]);

export type TaskServiceOptions = {
  store: TaskStore;
  bus: EventBus;
  log?: (level: "info" | "warn" | "error", message: string) => void;
};

/** 排序口径（导出以便测试与界面复用）。 */
export function compareTasks(a: BotTask, b: BotTask): number {
  const w = PRIORITY_WEIGHT[b.priority] - PRIORITY_WEIGHT[a.priority];
  if (w !== 0) return w;
  return a.proposedAt - b.proposedAt;
}

export function isPriority(v: unknown): v is TaskPriority {
  return v === "blocker" || v === "normal" || v === "backlog";
}

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL.has(status);
}

export class TaskService {
  #store: TaskStore;
  #bus: EventBus;
  #log: (level: "info" | "warn" | "error", message: string) => void;
  /**
   * 任务表变化后的回调（runner 用它做「队列空 → 停用 / 有任务 → 启用」）。
   *
   * 用钩子而不是事件总线：runner 与 service 是同一进程内的强关联，
   * 走总线反而要处理订阅时序与解绑。
   */
  #onChange: ((botId: string) => void) | undefined;

  constructor(opts: TaskServiceOptions) {
    this.#store = opts.store;
    this.#bus = opts.bus;
    this.#log = opts.log ?? (() => {});
  }

  // ── 读 ──────────────────────────────────────────────────────────────

  /**
   * 列表（默认不显示已拒绝 —— 拒绝是历史，不是清单）。
   *
   * @param opts.statuses 只看这些状态
   */
  list(botId: string, opts: { statuses?: TaskStatus[]; includeRejected?: boolean } = {}): BotTask[] {
    let items = this.#store.list(botId);
    if (opts.statuses?.length) {
      const allow = new Set(opts.statuses);
      items = items.filter((t) => allow.has(t.status));
    } else if (!opts.includeRejected) {
      items = items.filter((t) => t.status !== "rejected");
    }
    return items.sort(compareTasks);
  }

  get(botId: string, taskId: string): BotTask | undefined {
    return this.#store.get(botId, taskId);
  }

  /** 可用队列（全文唯一口径，见头注）。 */
  available(botId: string): BotTask[] {
    return this.list(botId, { statuses: ["approved"] });
  }

  /**
   * 待审批的提案（尚未批准的任务）。
   *
   * 与 `available` 互为对照：一个是「等我批的」，一个是「已批能干的」。
   * 界面上这两个数字决定「任务 / 提案」tag 要不要高亮 —— 都大于 0 才算有事。
   */
  proposed(botId: string): BotTask[] {
    return this.list(botId, { statuses: ["proposed"] });
  }

  /** 队列里最该先干的一条；空队列返回 undefined。 */
  next(botId: string): BotTask | undefined {
    return this.available(botId)[0];
  }

  state(botId: string): TasksState {
    return this.#store.getState(botId);
  }

  patchState(botId: string, patch: Partial<TasksState>): TasksState {
    return this.#store.patchState(botId, patch);
  }

  /**
   * 设置 runner 静默窗（毫秒）。`null` = 恢复缺省（{@link RUNNER_IDLE_DEFAULT_MS}）。
   *
   * 这是用户配置（不是运行时状态），所以夹取到合法范围再落盘。
   */
  setRunnerIdleMs(botId: string, ms: number | null): TasksState {
    const next =
      ms === null
        ? this.#store.patchState(botId, { runnerIdleMs: undefined })
        : (() => {
            if (typeof ms !== "number" || !Number.isFinite(ms)) {
              throw new Error(`静默窗必须是数字（收到 ${String(ms)}）`);
            }
            return this.#store.patchState(botId, { runnerIdleMs: clampRunnerIdleMs(ms) });
          })();
    // 界面靠 task.changed 刷新（同 task.list 的其他字段）
    this.#bus.emit("task.changed", { botId, reason: "runner-config" }, { botId });
    return next;
  }

  // ── 写：创建 / 提案 ──────────────────────────────────────────────────

  /**
   * 用户建任务（直接 approved —— 用户就是审批人）。
   */
  create(botId: string, input: TaskInput): BotTask {
    const task = this.#build(botId, { ...input, source: { kind: "user" } }, "approved");
    const saved = this.#store.insert(botId, task);
    this.#emit(botId, saved.id, "created");
    return saved;
  }

  /**
   * Bot 提任务。
   *
   * 只有**用户明确交代的回合**（`source.kind === "user"`，含界面手建与飞书上说）
   * 提的直接入队；其余来源一律 `proposed`，等用户点「同意」。
   *
   * 这里刻意不看「是哪个回合触发的」（cron / restart / bot / note），而是看来源：
   * 回合类型是会越加越多的，漏判一个就等于 Bot 自己给自己批活 —— 12-03 的教训。
   */
  propose(botId: string, input: TaskInput): BotTask {
    const source: TaskSource = input.source ?? { kind: "bot" };
    const status: TaskStatus = source.kind === "user" ? "approved" : "proposed";
    const task = this.#build(botId, { ...input, source }, status);
    const saved = this.#store.insert(botId, task);
    this.#emit(botId, saved.id, "proposed");
    this.#log(
      "info",
      saved.status === "proposed"
        ? `任务提案待审批：${taskLabel(saved)}`
        : `任务已入队：${taskLabel(saved)}`,
    );
    return saved;
  }

  // ── 写：审批 ────────────────────────────────────────────────────────

  /** 同意 / 拒绝。只有 `proposed` 能审批（幂等：重复审批返回当前值）。 */
  decide(
    botId: string,
    taskId: string,
    approve: boolean,
    reason?: string,
  ): BotTask {
    const task = this.#mustGet(botId, taskId);
    if (task.status !== "proposed") {
      throw new Error(`任务当前状态是 ${task.status}，只有 proposed 可以审批`);
    }
    const patch: Partial<BotTask> = {
      status: approve ? "approved" : "rejected",
      decidedAt: now(),
    };
    if (!approve) {
      patch.finishedAt = now();
      if (reason?.trim()) patch.rejectReason = reason.trim().slice(0, REASON_MAX);
    }
    const saved = this.#store.patch(botId, taskId, patch)!;
    this.#emit(botId, taskId, approve ? "approved" : "rejected");
    return saved;
  }

  // ── 写：编辑 / 删除 / 重试 ───────────────────────────────────────────

  /** 用户编辑（不改 status —— 状态流转只能走状态机）。 */
  updateFields(
    botId: string,
    taskId: string,
    patch: { description?: string; reason?: string; priority?: TaskPriority },
  ): BotTask {
    const task = this.#mustGet(botId, taskId);
    if (isTerminal(task.status)) {
      throw new Error(`任务已结束（${task.status}），不能再编辑`);
    }
    const next: Partial<BotTask> = {};
    if (patch.description !== undefined) {
      next.description = this.#cleanDescription(patch.description);
    }
    if (patch.reason !== undefined) next.reason = this.#cleanText(patch.reason, REASON_MAX);
    if (patch.priority !== undefined) {
      if (!isPriority(patch.priority)) throw new Error(`未知优先级：${patch.priority}`);
      next.priority = patch.priority;
    }
    const saved = this.#store.patch(botId, taskId, next)!;
    this.#emit(botId, taskId, "updated");
    return saved;
  }

  /** 删除（软删）。`running` / `approved` 不允许 —— 见 DELETABLE 头注。 */
  remove(botId: string, taskId: string): void {
    const task = this.#mustGet(botId, taskId);
    if (!DELETABLE.has(task.status)) {
      throw new Error(`任务处于 ${task.status}，不能删除（先让它结束）`);
    }
    this.#store.softDelete(botId, taskId);
    this.#emit(botId, taskId, "deleted");
  }

  /** 用户重试失败任务：退回 approved，attempts 清零。 */
  retry(botId: string, taskId: string): BotTask {
    const task = this.#mustGet(botId, taskId);
    if (task.status !== "failed") {
      throw new Error(`只有 failed 任务可以重试（当前 ${task.status}）`);
    }
    const saved = this.#store.patch(botId, taskId, {
      status: "approved",
      attempts: 0,
      lastError: undefined,
      finishedAt: undefined,
      startedAt: undefined,
      heartbeatAt: undefined,
    })!;
    this.#emit(botId, taskId, "retried");
    return saved;
  }

  /**
   * Bot 自报状态（`amicrew_task(action="update")` 的唯一落点）。
   *
   * 只接受 `done` / `failed`：`running → approved` 会绕过心跳与 attempts 计数，
   * 那是队列完整性的根，不给 Bot 碰。
   */
  reportStatus(
    botId: string,
    taskId: string,
    status: "done" | "failed",
    note?: string,
  ): BotTask {
    const task = this.#mustGet(botId, taskId);
    if (task.status !== "running" && task.status !== "approved") {
      throw new Error(`任务处于 ${task.status}，不能标记为 ${status}`);
    }
    const patch: Partial<BotTask> = {
      status,
      finishedAt: now(),
      heartbeatAt: undefined,
    };
    if (note?.trim()) patch.note = note.trim().slice(0, REASON_MAX);
    if (status === "failed" && note?.trim()) patch.lastError = note.trim().slice(0, REASON_MAX);
    const saved = this.#store.patch(botId, taskId, patch)!;
    this.#emit(botId, taskId, status);
    return saved;
  }

  /**
   * 通知界面「任务相关状态变了」。
   *
   * runner 的退避原因不在任务表里，但界面的状态条 / tab 圆环靠它决定亮不亮 ——
   * 不发这条事件，界面只能等到下一次 task.list 才看到（没有轮询）。
   */
  notifyState(botId: string, reason: string): void {
    this.#bus.emit("task.changed", { botId, reason }, { botId });
  }

  /** 注册「任务表变化后」回调（runner 用来对齐自己的启停）。 */
  setChangeHook(fn: ((botId: string) => void) | undefined): void {
    this.#onChange = fn;
  }

  // ── 写：执行期（runner 专用） ───────────────────────────────────────

  /**
   * 标成执行中（attempts + 1、打心跳）。
   *
   * attempts 在**开始时**加而不是失败时加：这样「提交就崩」也算一次尝试，
   * 否则一个每次都崩的任务会无限重试。
   */
  markRunning(botId: string, taskId: string): BotTask {
    const task = this.#mustGet(botId, taskId);
    if (task.status !== "approved") {
      throw new Error(`只有 approved 任务能开跑（当前 ${task.status}）`);
    }
    const ts = now();
    const saved = this.#store.patch(botId, taskId, {
      status: "running",
      startedAt: ts,
      heartbeatAt: ts,
      attempts: task.attempts + 1,
    })!;
    this.#emit(botId, taskId, "running");
    return saved;
  }

  /** 回合正常结束但 Bot 没显式标记 → 兜底标 done。 */
  markDoneFallback(botId: string, taskId: string): BotTask | undefined {
    const task = this.#store.get(botId, taskId);
    if (!task || task.status !== "running") return undefined;
    const saved = this.#store.patch(botId, taskId, {
      status: "done",
      finishedAt: now(),
      heartbeatAt: undefined,
      note: task.note ?? "（自动标记：回合正常结束）",
    })!;
    this.#emit(botId, taskId, "done");
    return saved;
  }

  /** 超时/中断 → 退回队列（attempts 已在开跑时计数，这里不再加）。 */
  requeue(botId: string, taskId: string, reason: string): BotTask {
    const task = this.#mustGet(botId, taskId);
    if (task.status !== "running") {
      throw new Error(`只有 running 任务能退回队列（当前 ${task.status}）`);
    }
    const saved = this.#store.patch(botId, taskId, {
      status: "approved",
      startedAt: undefined,
      heartbeatAt: undefined,
      lastError: reason,
    })!;
    this.#emit(botId, taskId, "requeued");
    return saved;
  }

  // ── 内部 ────────────────────────────────────────────────────────────

  #build(botId: string, input: TaskInput, status: TaskStatus): BotTask {
    const ts = now();
    const priority = input.priority ?? "normal";
    if (!isPriority(priority)) throw new Error(`未知优先级：${String(priority)}`);
    const task: BotTask = {
      id: shortId("task"),
      botId,
      description: this.#cleanDescription(input.description),
      source: input.source ?? { kind: "user" },
      status,
      priority,
      proposedAt: ts,
      attempts: 0,
      createdAt: ts,
      modifiedAt: ts,
    };
    const reason = this.#cleanText(input.reason ?? "", REASON_MAX);
    if (reason) task.reason = reason;
    if (status === "approved") task.decidedAt = ts;
    return task;
  }

  #cleanDescription(text: string): string {
    const trimmed = (text ?? "").trim();
    if (!trimmed) throw new Error("任务描述不能为空");
    return trimmed.slice(0, DESCRIPTION_MAX);
  }

  #cleanText(text: string, max: number): string {
    return (text ?? "").trim().slice(0, max);
  }

  #mustGet(botId: string, taskId: string): BotTask {
    const task = this.#store.get(botId, taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    return task;
  }

  #emit(botId: string, taskId: string | undefined, reason: string): void {
    // 先让 runner 对齐（启停 / 下次检查时刻），再通知界面 ——
    // 反过来的话界面会先拉到「runner 还没启用」的旧快照，圆环就不亮了。
    try {
      this.#onChange?.(botId);
    } catch {
      // runner 同步失败不能影响任务写入本身
    }
    this.#bus.emit("task.changed", { botId, taskId, reason }, { botId });
  }
}
