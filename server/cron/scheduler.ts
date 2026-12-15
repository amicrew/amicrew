/**
 * 定时任务调度器 —— 到点判定与触发。
 *
 * 定位：**时钟归 amicrew 所有**。pi 只提供「跑一轮」的原语，不提供「到点跑」的时钟。
 *
 * 三条硬规则：
 *   1. 应用必须常驻 —— 服务不跑，定时任务就不跑；
 *   2. 迟到的这次**跳过不补跑**（超过 lateThresholdMs 才算迟到）；
 *   3. **重入压制** —— 同一个任务上一次还在跑就跳过本次，不堆积。
 *
 * 例外零：**只有重启恢复期才补跑**。
 * 停机期间到点却没跑的任务，迟到不超过 `startupCatchUpMs`（10 分钟）就照跑，
 * 超过就还是跳过（硬规则 2）。这**不是**放宽全局阈值 —— 放宽了会把「平时 tick
 * 卡住 5 分钟」也当成正常运行放过去，而卡住的 tick 恰恰说明进程状态可疑。
 * 窗口的语义是「进程当时**不在**」，只有 `start()` 之后 `startupGraceMs`（60s）内成立，
 * 过了这个点就退回 90s 常态阈值。补跑与正常到点完全同构：不标记、不提示、正文不动。
 * 未调用 `start()` 直接 `tick()` 时 `#bootTs` 为空 → 不进恢复期（测试与工具复用不受影响）。
 *
 * 例外一：**内部任务豁免「迟到跳过」**。
 * 内部任务（任务 runner 等）由系统托管、每 Bot 最多一条，
 * 补跑一次无害也不会堆积。
 *
 * 例外二：**忙时退避（`busy.mode === "defer"`）的重试点豁免「迟到跳过」**。
 * 退避把 `nextRunAt` 改写成 `now + retryMs`，那个 due 是我们自己排的；
 * 若它也走 90s 迟到判定，重试间隔一长就会被判成「服务当时没在跑」而跳过 —— 正好把退避废掉。
 * 豁免范围刻意收窄到「我们排出去的那个重试点」，而不是「所有 defer 任务」：
 * 服务停了一夜后醒来，昨天的 due 仍然该跳过（那是硬规则 2），
 * 不能因为开了退避就变成补跑一整天的旧任务。
 *
 * 关键顺序：**先推进 nextRunAt，再执行**。
 * 反过来（先执行后推进）的话，一次执行失败会让 nextRunAt 停在过去，
 * 每个 tick 都重试 → 任务风暴。
 */
import { CronService } from "./service.ts";
import { CronStore } from "./store.ts";
import { nextOccurrence } from "./schedule.ts";
import { DEFAULT_BUSY_IDLE_MS, DEFAULT_BUSY_RETRY_MS } from "./types.ts";
import type { CronTask } from "./types.ts";

/** tick 间隔（默认 10s；cron 本身是分钟粒度，10s 足够）。 */
export const DEFAULT_TICK_INTERVAL_MS = 10_000;

/**
 * 迟到阈值（默认 90s）。
 *
 * 正常 tick 间隔是 10s，所以 90s 内的延迟属于「正常抖动」，仍然执行；
 * 超过 90s 说明服务当时没在跑（关机 / 崩溃）→ 这次跳过，不补跑。
 */
export const DEFAULT_LATE_THRESHOLD_MS = 90_000;

/**
 * 重启恢复期的补跑窗口（默认 10 分钟）。
 *
 * 只在 `start()` 之后 `startupGraceMs` 内生效，且只用于「停机期间本该跑但没跑」的情形：
 * 服务重启时迟到 ≤10 分钟的任务照跑，超过则维持硬规则 2（跳过 + 推进）。
 */
export const DEFAULT_STARTUP_CATCHUP_MS = 10 * 60_000;

/**
 * 恢复期长度（默认 60s）—— 决定「哪几个 tick 有权用 10 分钟窗口」。
 *
 * 首轮 tick 在 `start()` 后 10s 发生，60s 给到 6 个 tick 的余量：
 * 首轮 tick 抛错被 catch 吞掉也不会永久丢掉这次补跑（用「仅首次生效」的标志位就会）。
 */
export const DEFAULT_STARTUP_GRACE_MS = 60_000;

export type CronSchedulerOptions = {
  service: CronService;
  store: CronStore;
  intervalMs?: number;
  lateThresholdMs?: number;
  /** 重启恢复期的补跑窗口（见 `DEFAULT_STARTUP_CATCHUP_MS`）。 */
  startupCatchUpMs?: number;
  /** 恢复期长度（见 `DEFAULT_STARTUP_GRACE_MS`）。 */
  startupGraceMs?: number;
  /** 启动时刻（测试注入用；`start()` 会重新记）。 */
  bootTs?: number;
  /**
   * 判「某 Bot 现在忙不忙」（忙 → `busy.mode === "defer"` 的任务推迟重试）。
   *
   * 调度器不解自身依赖，由 `index.ts` 注入：有回合在跑 / 有排队的机器输入 /
   * 距最近一次主会话回合结束不足 `idleMs`。缺省一律「不忙」（测试直接驱动 tick 时不必造这个）。
   */
  isBotBusy?: (botId: string, idleMs: number) => boolean;
  log?: (level: "info" | "warn" | "error", message: string) => void;
};

/** 一次退避的进度（内存态，重启即丢 —— 丢了的重试点只是一个普通 due，无副作用）。 */
type DeferState = {
  /** 本轮退避最初那个 due（用来保证「同一个 due 只记一条 skipped」）。 */
  originDue: number;
  /** 已经记过一条 skipped 了（之后的重试静默）。 */
  recorded: boolean;
  /** 排出去的重试点（豁免 90s 迟到判定的依据）。 */
  retryAt: number;
};

export class CronScheduler {
  #service: CronService;
  #store: CronStore;
  #intervalMs: number;
  #lateThresholdMs: number;
  #startupCatchUpMs: number;
  #startupGraceMs: number;
  /** 本次启动的时刻；`undefined` = 没走 `start()`，不进恢复期。 */
  #bootTs: number | undefined;
  #isBotBusy: ((botId: string, idleMs: number) => boolean) | undefined;
  #log: (level: "info" | "warn" | "error", message: string) => void;
  #timer: NodeJS.Timeout | undefined;
  #ticking = false;
  /** 正在退避的任务（key = botId:taskId）。 */
  #deferring = new Map<string, DeferState>();

  constructor(opts: CronSchedulerOptions) {
    this.#service = opts.service;
    this.#store = opts.store;
    this.#intervalMs = opts.intervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.#lateThresholdMs = opts.lateThresholdMs ?? DEFAULT_LATE_THRESHOLD_MS;
    this.#startupCatchUpMs = opts.startupCatchUpMs ?? DEFAULT_STARTUP_CATCHUP_MS;
    this.#startupGraceMs = opts.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS;
    this.#bootTs = opts.bootTs;
    this.#isBotBusy = opts.isBotBusy;
    this.#log = opts.log ?? (() => {});
  }

  /** 启动调度循环。 */
  start(): void {
    if (this.#timer) return;
    // 恢复期从「启动这一刻」开始算（stop → start 也重置，行为与重启一致）
    this.#bootTs = Date.now();
    this.#timer = setInterval(() => {
      void this.tick();
    }, this.#intervalMs);
    // 不要因为调度器而阻止进程退出
    this.#timer.unref?.();
    this.#log("info", `定时任务调度器已启动（tick ${this.#intervalMs / 1000}s）`);
  }

  /** 停止调度循环。 */
  stop(): void {
    if (!this.#timer) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** 已加载的任务数（启动日志用；不含内部任务）。 */
  taskCount(): number {
    return this.#store.listAll().filter((t) => t.enabled && !t.internal).length;
  }

  /**
   * 跑一次判定。
   *
   * 公开是为了测试能直接驱动（不依赖定时器）。
   */
  async tick(nowTs = Date.now()): Promise<void> {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      for (const task of this.#store.listAll()) {
        try {
          await this.#tickTask(task, nowTs);
        } catch (err) {
          // 一个坏任务不能拖垮其他任务
          this.#log("error", `定时任务「${task.name}」调度出错：${errText(err)}`);
        }
      }
    } finally {
      this.#ticking = false;
    }
  }

  async #tickTask(task: CronTask, nowTs: number): Promise<void> {
    if (!task.enabled) return;
    const key = `${task.botId}:${task.id}`;

    // ① 确定「本次应该触发的时间点」
    let due: number | undefined = task.nextRunAt;
    if (due === undefined) {
      due = nextOccurrence(task.schedule, nowTs);
      if (due === undefined) {
        // 一次性任务且已过期 → 记一次跳过并停用
        this.#service.recordSkipped(task, "一次性任务的时刻已过");
        this.#store.patch(task.botId, task.id, { enabled: false, nextRunAt: undefined });
        return;
      }
      // 首次加载：把下次触发持久化（重启后才知道下次该什么时候跑）
      this.#store.patch(task.botId, task.id, { nextRunAt: due });
      return;
    }

    if (due > nowTs) return; // 还没到点

    const defer = this.#deferring.get(key);
    const isRetry = defer !== undefined && defer.retryAt === due;

    // ② 迟到判定：服务当时没在跑 → 跳过不补跑
    //    内部任务豁免（见文件头）：任务 runner 的一轮不能因为迟到就丢。
    //    退避排出去的重试点也豁免（见文件头「例外二」）。
    //    重启恢复期内用 10 分钟窗口（见文件头「例外零」）：即报补跑，超窗口照旧跳过。
    const late = nowTs - due;
    const inStartup = this.#bootTs !== undefined && nowTs - this.#bootTs <= this.#startupGraceMs;
    const threshold = inStartup ? this.#startupCatchUpMs : this.#lateThresholdMs;
    if (late > threshold && !task.internal && !isRetry) {
      this.#deferring.delete(key);
      this.#service.recordSkipped(task, `错过（迟 ${Math.round(late / 1000)}s，服务未运行）`);
      // 一次性任务就此结束 —— 不结束的话它会**每个 tick 重记一次跳过**：
      // once 没有「下一次」，#advance 推不动它，due 永远停在过去 → 记录风暴。
      if (task.schedule.kind === "once") {
        this.#store.patch(task.botId, task.id, { enabled: false, nextRunAt: undefined });
        return;
      }
      this.#advance(task, due);
      return;
    }

    // ③ 重入压制：上一次还在跑就跳过本次
    if (this.#service.isInflight(task.id)) {
      this.#deferring.delete(key);
      this.#service.recordSkipped(task, "上一次执行尚未结束，本次跳过");
      this.#advance(task, due);
      return;
    }

    // ④ 忙时退避：到点了但 Bot 正忙 → 推迟重试，不硬插队也不丢这一次
    if (
      task.busy?.mode === "defer" &&
      this.#isBotBusy?.(task.botId, task.busy.idleMs ?? DEFAULT_BUSY_IDLE_MS)
    ) {
      this.#defer(task, due, defer, nowTs);
      return;
    }

    // ⑤ 先推进 nextRunAt，再执行
    const advanced = this.#advance(task, due);
    if (!advanced) return;
    this.#deferring.delete(key); // 真的跑起来了 → 本轮退避结束
    if (inStartup && late > this.#lateThresholdMs) {
      // 只有这条日志能让人事后分清「这次是补的还是准点的」（不发给用户、不进正文）
      this.#log("info", `定时任务「${task.name}」补跑（服务重启，迟 ${formatDuration(late)}）`);
    }
    await this.#service.fire(advanced);
    // 一次性任务：执行完就停用（并清掉下次触发，否则下一个 tick 会重复触发）
    if (advanced.schedule.kind === "once") {
      this.#store.patch(advanced.botId, advanced.id, { enabled: false, nextRunAt: undefined });
    }
  }

  /**
   * 排一次重试。
   *
   * 三件事必须一起做，缺一件退避就不成立：
   *   1. **不能走 `#advance`** —— 那会把 nextRunAt 直接推到「明天这个点」，丢掉整天的执行；
   *      改为 patch 成 `now + retryMs`，下个 tick 自然重试。
   *   2. **同一个 due 只记一条 skipped** —— 一次退避等 20 分钟会写 2-3 条，跨一晚就是十几条噪音。
   *   3. **必须有放弃条件** —— 重试点越过下一次正式触发点就归位，否则退避会和明天的触发互相插队、重复执行。
   *
   * 无论排好重试还是放弃，本次触发都到此为止（放弃 = 这次不跑，等下一个正式触发点）。
   */
  #defer(task: CronTask, due: number, state: DeferState | undefined, nowTs: number): void {
    const key = `${task.botId}:${task.id}`;
    const retryMs = task.busy?.retryMs ?? DEFAULT_BUSY_RETRY_MS;
    const retryAt = nowTs + retryMs;
    const originDue = state?.originDue ?? due;
    const next = nextOccurrence(task.schedule, originDue);

    // 放弃：重试点已经排到下一次正式触发之后（或一次性任务根本没有下一次）
    if (next === undefined || retryAt >= next) {
      this.#deferring.delete(key);
      this.#service.recordSkipped(
        task,
        task.schedule.kind === "once"
          ? "Bot 正忙，一次性任务不重试（等空闲超时）"
          : "全天未等到空闲，本次跳过（等空闲超时）",
      );
      if (task.schedule.kind === "once") {
        this.#store.patch(task.botId, task.id, { enabled: false, nextRunAt: undefined });
        return;
      }
      this.#advance(task, originDue);
      return;
    }

    // 首个 due 记一条可见的跳过，后续重试静默（否则界面被退避噪音刷屏）
    const recorded = state?.recorded ?? false;
    this.#service.recordSkipped(
      task,
      `Bot 正忙，等空闲后重试（${Math.round(retryMs / 60_000)} 分钟后，本次触发推迟）`,
      recorded ? { silent: true } : {},
    );

    this.#deferring.set(key, { originDue, recorded: true, retryAt });
    this.#store.patch(task.botId, task.id, { nextRunAt: retryAt });
    this.#log(
      "info",
      `定时任务「${task.name}」到点但 Bot 正忙，${Math.round(retryMs / 60_000)} 分钟后重试`,
    );
  }

  /**
   * 推进到下一次触发。
   *
   * 用 store.patch（而不是 upsert）—— upsert 是全量覆盖，
   * 会把「跳过记录」等刚写入的字段抹掉。
   *
   * @returns 推进后的任务；调用方拿到后 fire 它
   */
  #advance(task: CronTask, due: number): CronTask | undefined {
    if (task.schedule.kind === "once") {
      // 一次性任务没有「下一次」—— 但**现在不能停用**：
      // 停用发生在 fire 之后（见调用方），这里只是不推进。
      return task;
    }
    const next = nextOccurrence(task.schedule, due);
    return this.#store.patch(task.botId, task.id, { nextRunAt: next });
  }
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** 粗细够用的时长文案（日志用）：3m12s / 45s。 */
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}m${s}s` : `${s}s`;
}
