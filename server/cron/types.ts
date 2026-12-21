/**
 * 定时任务 —— 类型定义。
 *
 * 协议侧用 camelCase；落盘侧用 snake_case（见 store.ts）。
 *
 * 设计要点：
 *   - `schedule` 只有两态：`cron`（周期）与 `once`（一次性绝对时刻）。
 *     「每隔 N 分钟」用 cron 表达式表达（`*\/30 * * * *`），不单独设 `every` 态 ——
 *     多一种态就多一套推算 / 展示 / 校验分支，收益不抵成本。
 *   - 定时任务只管「什么时候触发、交给模型什么指令」，**不携带投递目标**。
 *     结果留在会话里；要通知用户，由 Bot 自己调 `amicrew_message`（发到它自己
 *     绑定的渠道会话）。绑死在任务上会让「换个群」「换条渠道」都得重建任务。
 *   - `createdBy` 是审计字段：谁通过什么渠道建的任务。
 */
import type { MessageSource } from "../protocol/types.ts";
import { dateKey } from "../memory/export.ts";

/** 调度定义。 */
export type CronSchedule =
  | { kind: "cron"; expr: string; tz: string }
  | { kind: "once"; at: number };

/** 一次执行的状态。 */
export type CronRunStatus = "running" | "completed" | "failed" | "skipped";

/**
 * 执行目标。
 *
 * - `main`（缺省）：投到 Bot 的唯一主会话，结果留在会话里；
 * - `session`：投到任务专属的独立会话（`bots/<botId>/cron/` 下的 jsonl），
 *   后台执行、与主会话并发，但**不写 bot.status、不进主对话视图**。
 *
 * 两者的结果都**不自动发渠道**：要通知用户由 Bot 调 `amicrew_message`。
 *
 * 独立会话的 sessionId 由任务 id 派生，不落盘：默认每天一份（`c_<taskId>_<YYYYMMDD>`），
 * 显式 `fresh: false` 才是固定的 `c_<taskId>`（上下文跨天累积）。
 */
export type CronTarget = "main" | "session";

/**
 * 到点但 Bot 正忙时的策略（缺省 = `run`：照旧插进去）。
 *
 * **只对 `target === "main"` 生效** —— 退避的意义是「别和用户抢主会话」；
 * 独立会话本来就在后台、不进主对话视图，退避没有收益，只会平白把这次触发推迟掉。
 * 所以：create/update 显式给独立会话传 `defer` 会报错（静默丢弃会让人以为开了退避），
 * 落盘与读取两侧也不给独立会话带 `busy`（老数据里残留的自动失效）。
 *
 * 只有 `mode === "defer"` 才落盘（见 `store.ts`）—— `run` 与字段缺失等价，老 `cron.json` 零迁移。
 */
export type CronBusy = {
  mode: "run" | "defer";
  /** 重试间隔（缺省 {@link DEFAULT_BUSY_RETRY_MS}）。 */
  retryMs?: number;
  /** 判「忙」的静默窗：距最近一次主会话回合结束不足这么久也算忙（缺省 {@link DEFAULT_BUSY_IDLE_MS}）。 */
  idleMs?: number;
};

/** 退避重试间隔缺省值：10 分钟。 */
export const DEFAULT_BUSY_RETRY_MS = 10 * 60_000;

/** 判「忙」的静默窗缺省值：20 分钟（刚聊完别插队）。 */
export const DEFAULT_BUSY_IDLE_MS = 20 * 60_000;

/** 重试间隔的取值范围（太短＝空转，太长＝错过整天）。 */
export const BUSY_RETRY_RANGE = { min: 60_000, max: 6 * 60 * 60_000 } as const;

/** 静默窗的取值范围（0 = 只看「有回合在跑」）。 */
export const BUSY_IDLE_RANGE = { min: 0, max: 6 * 60 * 60_000 } as const;

/**
 * 规整外部传入的 `busy`（工具 / RPC 入口）。
 *
 * `run` / `null` / `undefined` 一律返回 `undefined`（= 不落盘，行为与改动前一致）；
 * 其它非法输入抛错，别静默降级成 `run` —— 用户以为开了退避却被打断会很难查。
 */
export function normalizeBusy(input: unknown): CronBusy | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input === "string") {
    if (input === "run") return undefined;
    if (input === "defer") return { mode: "defer" };
    throw new Error(`busy 只能是 run / defer（收到 ${input}）`);
  }
  if (typeof input !== "object") throw new Error("busy 必须是对象或 run / defer");
  const raw = input as Record<string, unknown>;
  const mode = raw.mode ?? (raw.defer === true ? "defer" : undefined);
  if (mode === undefined || mode === "run") return undefined;
  if (mode !== "defer") throw new Error(`busy.mode 只能是 run / defer（收到 ${String(mode)}）`);
  const out: CronBusy = { mode: "defer" };
  const retryMs = clampMs(raw.retryMs ?? raw.retry_ms, BUSY_RETRY_RANGE);
  const idleMs = clampMs(raw.idleMs ?? raw.idle_ms, BUSY_IDLE_RANGE);
  if (retryMs !== undefined) out.retryMs = retryMs;
  if (idleMs !== undefined) out.idleMs = idleMs;
  return out;
}

function clampMs(value: unknown, range: { min: number; max: number }): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) throw new Error(`busy 的时长必须是数字（收到 ${String(value)}）`);
  return Math.min(Math.max(Math.round(n), range.min), range.max);
}

/**
 * 独立会话的 sessionId —— 由任务 id 派生，**不落盘**。
 *
 * 稳定且可预测：用户能在 `~/.amicrew/bots/<botId>/cron/` 里一眼找到对应文件。
 *
 * `fresh` 任务按天派生（`c_<taskId>_<YYYYMMDD>`）：
 *   - 同一天多次触发仍走同一个文件（不丢同一天的上下文）；
 *   - 跨天自然换文件（不会带着前几晚的梦境进新一轮）。
 * 日期用**本地时区**，与 txt 文件名共用 `dateKey` —— 两套日期口径不一致时，
 * 「今天的会话」和「今天的原料」会错开一天。
 */
export function cronSessionId(taskId: string, opts: { fresh?: boolean; at?: number } = {}): string {
  if (opts.fresh !== true) return `c_${taskId}`;
  return `c_${taskId}_${dateKey(opts.at ?? Date.now()).replace(/-/g, "")}`;
}

/** 一次执行的记录。 */
export type CronRun = {
  id: string;
  taskId: string;
  botId: string;
  /** 触发的回合 id（skipped 时没有）。 */
  turnId?: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  status: CronRunStatus;
  /** 输出摘要（截断到 200 字）。 */
  summary?: string;
  error?: string;
  /** 这次执行跑在独立会话上（缺省 = 主会话，便于老的 runs 不动）。 */
  target?: "session";
  /**
   * 这次是**重启后恢复被中断的回合**（不是到点触发）。
   *
   * 恢复不提醒用户 —— 需要时靠这个标记
   * 在执行记录里把恢复跑出来的结果与正常触发区分开。
   */
  recovery?: boolean;
};

/** 创建者（审计）。 */
export type CronCreator = {
  kind: "user" | "channel";
  /** 渠道用户名（飞书拿不到真名时留空）。 */
  name?: string;
};

/**
 * 操作者（审计）—— 最后一次「主动修改」是谁做的。
 *
 * 比 `CronCreator` 多一个 `bot`：定时任务触发的回合里，Bot 可以调整**自己**
 * （见 `tool.ts` 的 `SELF_SCOPED_ACTIONS`），这类改动要能和人 / 渠道的改动区分开。
 *
 * 调度器推进 `nextRunAt`、写 `lastRun` **不算**修改（走 `store.patch`，不碰这个字段），
 * 所以模型看到 `updatedBy: user` 时，可以确信是用户（或用户在对话里让它做的事）改过。
 */
export type CronOperator = {
  kind: "user" | "channel" | "bot";
  name?: string;
};

/** 定时任务（协议视图）。 */
export type CronTask = {
  id: string;
  botId: string;
  name: string;
  schedule: CronSchedule;
  /** 到点时交给模型执行的指令。 */
  prompt: string;
  enabled: boolean;
  createdBy?: CronCreator;
  /**
   * 最后一次主动修改的操作者；时刻看 `modifiedAt`。
   *
   * 与 `createdBy` 分开：用户建完后又在界面上改过，模型要能从任务列表里看出来。
   * 系统行为（调度器推进下次触发、回合结束写 lastRun）不会改它。
   */
  updatedBy?: CronOperator;
  /**
   * 内部任务（用户看不见、也管不了）。
   *
   * 当前只有一种：任务 runner（见 `tasks/runner.ts`）——
   * 它与用户任务的区别：
   *   - 不进 `cron.list` / `amicrew_cron` 工具的可见列表；
   *   - 由系统托管生命周期（固定 id，只 patch enabled）。
   */
  internal?: boolean;
  /**
   * 执行目标（缺省 `main`）。
   *
   * 字段缺失即主会话 —— 老 `cron.json` 零迁移。`session` 才落盘（见 `store.ts`）。
   * 与 `internal` / `taskRunner` 互斥（它们的语义就是唤醒主会话，create/update
   * 处硬校验，见 `service.ts`）。
   */
  target?: CronTarget;
  /**
   * 独立会话「每天一份」（仅 `target === "session"` + 周期任务有意义）。
   *
   * **缺省 = true**：独立会话默认每次触发用全新会话（`c_<taskId>_<YYYYMMDD>`）——
   * 同一天多次触发仍同一条，跨天自动换新，不带着前几天的上下文跑。
   * 显式 `fresh: false` 才是老行为（一直是 `c_<taskId>`，上下文跨天累积）。
   *
   * 只在 `true` 时落盘；`target === "main"`（没有会话可切）与一次性任务（没有「下一次」）
   * 一律静默丢弃。
   */
  fresh?: boolean;
  /**
   * 忙时退避（缺省 = 到点直接跑，与改动前一致）。只有 `mode === "defer"` 才落盘（见 `store.ts`）。
   */
  busy?: CronBusy;
  /**
   * 任务 runner（内部任务，系统托管）。
   *
   * 与 `internal` 的区别：`internal` 是「用户看不见」，`taskRunner` 是「闸门要特别处理它」——
   * 每次触发都要判队列空 / Bot 忙 / 静默期，命中就把正文换成队首任务。
   *
   * 生命周期完全由 `TaskRunner` 管理（固定 id、只 patch enabled、绝不 create/delete）：
   * 队列空 → 停用；有可用任务 → 启用。所以用户侧改它的调度没有意义（下次同步会被覆盖）。
   */
  taskRunner?: true;
  /** 最近一次执行（任务卡要显示「上次执行」）。 */
  lastRun?: CronRun;
  /**
   * 正在执行的回合（只有 `cron.list` 带，见 `CronService.runningOf`）。
   *
   * `lastRun` 里**永远**没有 `status: "running"`（`#recordRun` 只在回合结束时写），
   * 所以「正在跑」只能从这里拿。两个用途：刷新页面后转圈不丢、停止按钮拿 turnId。
   */
  running?: { turnId: string; startedAt: number };
  /** 下次触发时刻（epoch ms）；停用时为 undefined。 */
  nextRunAt?: number;
  createdAt: number;
  modifiedAt: number;
};

/**
 * 出站投递目标 —— 交给 TurnScheduler 在回合启动前登记。
 *
 * 定时任务**不使用**它（结果只留在会话里）；用它的只有渠道入站的回合
 * 和重启通知，`replyTo` 指「回复到哪条消息」。
 */
export type CronDeliveryTarget = {
  botId: string;
  chatId: string;
  replyTo?: string;
};

/**
 * 工具侧需要的「当前回合来源」。
 *
 * 用来做两件事：
 *   1. 判定这个回合是不是定时任务触发的（是 → 禁止写操作，防递归）；
 *   2. 记录创建者（`createdBy`）。
 */
export type CronTurnContext = {
  source?: MessageSource;
};
