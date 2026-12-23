/**
 * 任务（Task）—— 类型定义。
 *
 * 与「定时任务」（cron）的区别：
 *   - 定时任务回答「几点干什么」，是调度配置；
 *   - 任务回答「要干什么」，是有生命周期的实体（提案 → 审批 → 执行 → 完成）。
 *
 * 两者靠一条 internal 单例定时任务（`taskRunner`）连接：任务 runner 每 2 分钟醒一次，
 * 闸门发现队列里有 approved 任务就取队首喂给 Bot。
 *
 * 协议侧 camelCase，落盘侧 snake_case（见 `store.ts`）。
 */

/**
 * 任务状态。
 *
 * `proposed` 与 `approved` 的区别是**审批**：只有用户明确交代的回合（`source.kind === "user"`）
 * 提的任务直接入队，其余一律 `proposed`，必须等用户点「同意」—— 否则「先提案待审批」
 * 的设计会被 Bot 自己绕过（D6）。
 */
export type TaskStatus =
  | "proposed"
  | "approved"
  | "running"
  | "done"
  | "failed"
  | "rejected";

/** 任务来源（界面徽标 + 审批规则都靠它）。 */
export type TaskSource =
  /**
   * 用户发起（界面手建，或在对话里让 Bot 拆解）。
   *
   * 徽标一律显示「用户」—— 事是用户要的；`byBot` 只回答「正文谁写的」，
   * 用来决定 `amicrew_task(update)` 的「不能改用户建的任务」护栏放不放行（见 tool.ts 护栏①）。
   */
  | { kind: "user"; byBot?: true }
  /** Bot 自己提的（自治回合 / 派发回合里的拆解）。 */
  | { kind: "bot" }
  /** 执行某任务时又拆出的子任务。 */
  | { kind: "task"; parentId: string };

/**
 * 优先级。
 *
 * 现在只有三个值：够表达「急 / 一般 / 以后再说」，再多就是猜。
 * 排序口径全文唯一：`(priority 降序, proposedAt 升序)` —— 同级按提出时间先来先干。
 */
export type TaskPriority = "blocker" | "normal" | "backlog";

/** 静默窗缺省值：10 分钟（距上次回合结束不足这么久不自动开工）。 */
export const RUNNER_IDLE_DEFAULT_MS = 10 * 60_000;

/** 静默窗取值范围（0 = 只看「Bot 正在跑回合」）。 */
export const RUNNER_IDLE_RANGE = { min: 0, max: 6 * 60 * 60_000 } as const;

/** 把外部传入的静默窗夹到合法范围（毫秒）。 */
export function clampRunnerIdleMs(value: number): number {
  return Math.min(Math.max(Math.round(value), RUNNER_IDLE_RANGE.min), RUNNER_IDLE_RANGE.max);
}

/** 优先级权重（排序用，越大越先）。 */
export const PRIORITY_WEIGHT: Record<TaskPriority, number> = {
  blocker: 2,
  normal: 1,
  backlog: 0,
};

export type BotTask = {
  id: string;
  botId: string;

  /**
   * 任务描述 —— 唯一的正文（列表首列 + 喂给模型的正文都取它）。
   *
   * 刻意不拆 title / description：任务描述几句话就能说清，拆两个字段只会让
   * 「该写哪个」变成每次都要判断的选择题。列表按 100 字截断显示（界面层的事）。
   */
  description: string;
  /** 为什么提这条（Bot 提案时用得上，用户能据此判断该不该批）。 */
  reason?: string;

  source: TaskSource;
  status: TaskStatus;
  priority: TaskPriority;

  proposedAt: number;
  /** 审批（同意 / 拒绝）时刻。 */
  decidedAt?: number;
  startedAt?: number;
  finishedAt?: number;
  /**
   * running 心跳。
   *
   * 存在的唯一理由：进程被硬杀（429 崩溃 / kill）时那一轮没有结束时间戳，
   * 任务会永久卡在 running 堵死队列。心跳超时 → 退回 approved 重试（D5）。
   */
  heartbeatAt?: number;

  /** 已尝试次数（超限 → failed，不再自动挑）。 */
  attempts: number;
  lastError?: string;
  rejectReason?: string;

  /** Bot / 用户完成时留的一句话说明。 */
  note?: string;

  createdAt: number;
  modifiedAt: number;
};

/** 运行时状态（与任务同文件，见 store.ts）。 */
export type TasksState = {
  /** 上一次回合结束时刻 —— 静默期的锚点（D4）。 */
  lastTurnEndAt?: number;
  /**
   * 静默窗（毫秒）：距上次回合结束不足这么久就不自动开工。
   *
   * 缺省用 `SILENCE_MS`（10 分钟）。`0` = 只在 Bot 真正在跑回合时退避。
   * 存在这里而不是 runner 内存里：这是用户配置，重启后要还在。
   */
  runnerIdleMs?: number;
  /** runner 最近一次被停用的原因（界面据此解释「为什么没在跑」）。 */
  runnerDisabledReason?: string;
  /** runner 最近一次退避原因（界面状态条用）。 */
  lastBackoffReason?: string;
};

/** 新建任务的入参（用户建 / Bot 提共用）。 */
export type TaskInput = {
  description: string;
  reason?: string;
  priority?: TaskPriority;
  source?: TaskSource;
};
