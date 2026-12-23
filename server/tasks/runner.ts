/**
 * 任务 runner —— 把「任务列表」接到「定时任务」上的那根轴。
 *
 * 结构：
 *
 *   一条 internal 单例定时任务（每 2 分钟）
 *     ↓ 闸门（纯代码，零 token）
 *     ① 队列空      → 停用 runner，静默返回
 *     ② Bot 忙      → 退避（任务不丢）
 *     ③ 静默不足 10 分钟 → 退避（上一回合本身是任务 prompt 时例外，连着跑）
 *     ④ 取队首 → 标 running → 把正文换成任务内容
 *     ↓ allow
 *   真正的回合
 *
 * 三条不可动摇的规矩：
 *
 * 1. **队列空 → runner 停用**，不是「照跑但空转」。空队列是最常见的状态，
 *    照跑就是每 2 分钟一次无意义 tick（还会写 cron.json）。
 * 2. **固定 id + 只 patch enabled**，绝不 create/delete —— 否则每轮状态变化都留一个孤儿。
 * 3. **先 reconcile 再判队列** —— 否则一条卡在 running 的任务会让队列看起来是空的，
 *    runner 被停用，这条任务永远不再被挑中（硬杀 / 429 崩溃是这个状态唯一入口）。
 */
import { now } from "../protocol/ids.ts";
import type { CronService } from "../cron/service.ts";
import type { CronGateVerdict } from "../cron/service.ts";
import type { CronTask } from "../cron/types.ts";
import type { Turn } from "../protocol/types.ts";
import { taskLabel, type TaskService } from "./service.ts";
import {
  RUNNER_IDLE_DEFAULT_MS,
  RUNNER_IDLE_RANGE,
  clampRunnerIdleMs,
  type BotTask,
} from "./types.ts";

/** runner 的固定 id 前缀（每 Bot 一条，永不重建）。 */
const RUNNER_ID_PREFIX = "cron_taskrunner_";

/** runner 的触发间隔（2 分钟：够快不至于让任务等太久，够慢不至于频繁读写）。 */
export const RUNNER_INTERVAL_MS = 2 * 60_000;

/** 静默期缺省值：距上次回合结束不足这个时长就不自主启动（D4）。 */
export const SILENCE_MS = RUNNER_IDLE_DEFAULT_MS;

/** 静默窗（毫秒）：用户配置优先，缺省 {@link SILENCE_MS}。 */
export function runnerIdleMs(tasks: TaskService, botId: string): number {
  const v = tasks.state(botId).runnerIdleMs;
  if (typeof v !== "number" || !Number.isFinite(v)) return SILENCE_MS;
  return clampRunnerIdleMs(v);
}

/** 心跳超时：超过这个时长没刷新，认为那一轮已经死了（D5）。 */
export const HEARTBEAT_TIMEOUT_MS = 30 * 60_000;

/** 最多尝试次数：超过就转 failed，等人工，不再自动挑。 */
export const MAX_ATTEMPTS = 3;

/** runner 任务的名字（这个名字会作为消息来源徽标显示给用户）。 */
const RUNNER_NAME = "任务";

/** 占位正文 —— 真正文由闸门替换（闸门没放行就永远用不到它）。 */
const RUNNER_PROMPT = "【任务 runner】本轮的正文由任务列表决定；看到这段说明闸门没生效，请直接结束本轮。";

export type TaskRunnerOptions = {
  tasks: TaskService;
  cron: CronService;
  /** 该 Bot 是否正在跑回合（闸门判「退避」用）。 */
  isBusy: (botId: string) => boolean;
  log?: (level: "info" | "warn" | "error", message: string) => void;
};

/** 喂给模型的正文。 */
export function buildTaskPrompt(task: BotTask): string {
  return [
    "【任务执行】本轮由「任务 runner」触发。",
    "",
    `任务 ID：${task.id}`,
    "任务描述：",
    task.description,
    `原因：${task.reason || "（无）"}`,
    "",
    "要求：",
    "1. 按任务描述执行，做完就停；不要顺手扩范围。",
    `2. 结束时**必须**调用 amicrew_task(action="update", taskId="${task.id}", status="done", note="<一句话结果>")。`,
    '3. 做不了 / 被阻塞 → status="failed"，note 写清卡点（不要默默放弃）。',
    "4. 如果执行过程中发现还有后续工作，可以用 amicrew_task(action=\"propose\") 提新任务，",
    "   它们会进入待审批列表，不会自动执行。",
  ].join("\n");
}

export class TaskRunner {
  #tasks: TaskService;
  #cron: CronService;
  #isBusy: (botId: string) => boolean;
  #log: (level: "info" | "warn" | "error", message: string) => void;
  /**
   * 「上一个回合是不是任务 prompt」—— 让任务连着跑、不自罚 10 分钟（闸门③）。
   *
   * 为什么只放内存：它描述的是「刚刚这个回合」，重启后保守地当它不是任务回合
   * （多等 10 分钟），比落盘一个可能过期的真值更安全。
   *
   * 为什么不能从 running 任务反推：Bot 通常在回合**内**就把任务标了 done，
   * 回合结束时队列已经空了 —— 反推会系统性漏判。
   */
  #lastTurnWasTask = new Set<string>();
  /** 已放行但回合还没结束的 bot（回合结束时就地转成 `#lastTurnWasTask`）。 */
  #launchedTaskTurn = new Set<string>();
  /**
   * 用户手动「立即执行」的 bot：下一次闸门跳过静默期。
   *
   * 只跳过静默期 —— Bot 真在跑回合时不跳过（硬插队会打断用户正在聊的回合）。
   */
  #forceSilence = new Set<string>();

  constructor(opts: TaskRunnerOptions) {
    this.#tasks = opts.tasks;
    this.#cron = opts.cron;
    this.#isBusy = opts.isBusy;
    this.#log = opts.log ?? (() => {});
  }

  // ── 生命周期 ────────────────────────────────────────────────────────

  /**
   * 让 runner 与该 Bot 的任务队列对齐（幂等，启动时 + 每次任务变更后调）。
   *
   * 顺序：先 reconcile（救回卡死的 running），再判队列 —— 见头注第 3 条。
   */
  sync(botId: string): void {
    try {
      this.#reconcileRunning(botId);
      const available = this.#tasks.available(botId);
      if (available.length > 0) this.#enableRunner(botId);
      else this.#disableRunner(botId, "queue-empty");
    } catch (err) {
      this.#log("error", `[${botId}] runner 同步失败：${errText(err)}`);
    }
  }

  /** 所有 Bot 的启动自愈（服务启动时调一次）。 */
  syncAll(botIds: string[]): void {
    for (const botId of botIds) this.sync(botId);
  }

  /** 当前 runner 任务（测试 / 状态展示用）。 */
  findRunner(botId: string): CronTask | undefined {
    return this.#cron.listInternal(botId).find((t) => t.taskRunner === true);
  }

  /**
   * 用户手动触发一次（界面「立即执行」）：不等静默期，也不等下一个 2 分钟 tick。
   *
   * 不跳过的：队列空、Bot 正在跑回合、上一轮任务还没结束。
   */
  async runNow(botId: string): Promise<{ ok: boolean; reason?: string }> {
    const runner = this.findRunner(botId);
    if (!runner || !runner.enabled) return { ok: false, reason: "队列为空" };
    if (this.#isBusy(botId)) return { ok: false, reason: "bot 执行中，等这一轮结束" };
    if (this.#cron.isInflight(runner.id)) return { ok: false, reason: "上一轮任务还在跑" };
    this.#forceSilence.add(botId);
    try {
      const res = await this.#cron.fire(runner);
      if (res.error) return { ok: false, reason: res.error };
      return { ok: true };
    } finally {
      this.#forceSilence.delete(botId);
    }
  }

  // ── 闸门 ────────────────────────────────────────────────────────────

  /**
   * 触发前判定。只认自己那条 runner，其它任务一律放行。
   *
   * 全部是纯代码判定 —— 不跑 LLM。判定规则都是确定性的（队列 / 忙 / 静默），
   * 让模型来判的话，空转成本就从 0 变成一次完整调用。
   */
  async gate(task: CronTask): Promise<CronGateVerdict> {
    if (task.taskRunner !== true) return { allow: true };

    const botId = task.botId;

    // 兜底：runner 本该在队列空时已停用，走到这里说明状态漂移了 —— 纠正它。
    const queue = this.#tasks.available(botId);
    if (queue.length === 0) {
      this.#disableRunner(botId, "queue-empty");
      return { allow: false, reason: "队列为空", silent: true };
    }

    // Bot 正忙：这一轮不插队，退避到下一个 tick（任务不丢，状态不变）。
    if (this.#isBusy(botId)) {
      return this.#backoff(botId, "bot 执行中，退避");
    }

    // 静默期：刚聊完不要立刻自己开工（D4）。
    // 例外：上一个回合本身就是任务 prompt（队列里还有活）→ 连着跑，按 2 分钟节奏走，
    // 不自罚静默窗 —— 否则一个 N 条任务的队列会被拉长到 N×静默窗。
    // 另一例外：用户手动点了「立即执行」—— 只跳静默期，Bot 真在跑回合仍不插队。
    const forced = this.#forceSilence.delete(botId);
    const lastEnd = this.#tasks.state(botId).lastTurnEndAt ?? 0;
    const idleMs = runnerIdleMs(this.#tasks, botId);
    if (!forced && idleMs > 0 && lastEnd > 0 && !this.#lastTurnWasTask.has(botId)) {
      const silence = now() - lastEnd;
      if (silence < idleMs) {
        const minutes = Math.max(1, Math.round(silence / 60_000));
        return this.#backoff(
          botId,
          `距上次会话结束 ${minutes} 分钟，未满 ${Math.round(idleMs / 60_000)} 分钟`,
        );
      }
    }

    // 取队首并标 running（attempts + 1，心跳打点）。
    const next = queue[0]!;
    if (next.attempts >= MAX_ATTEMPTS) {
      this.#tasks.reportStatus(botId, next.id, "failed", "尝试次数超限");
      return { allow: false, reason: `任务 ${next.id} 已超尝试上限` };
    }
    this.#tasks.markRunning(botId, next.id);
    this.#tasks.patchState(botId, { lastBackoffReason: undefined });
    this.#launchedTaskTurn.add(botId);
    this.#log("info", `[${botId}] 执行任务：${taskLabel(next)}`);
    return { allow: true, prompt: buildTaskPrompt(next) };
  }

  /**
   * 退避记录（去抖）。
   *
   * 退避是设计生效的证据，出问题时得能查 —— 但连续 15 条一模一样的就是噪音。
   * 所以只在原因**变化时**落盘，其余走 silent（不写盘、不发事件）。
   */
  #backoff(botId: string, reason: string): CronGateVerdict {
    const prev = this.#tasks.state(botId).lastBackoffReason;
    if (prev === reason) return { allow: false, reason, silent: true };
    this.#tasks.patchState(botId, { lastBackoffReason: reason });
    // 界面状态条 / tab 圆环靠它亮起来（退避原因变了才发，不刷屏）
    this.#tasks.notifyState(botId, "backoff");
    return { allow: false, reason };
  }

  // ── 回合结束 ────────────────────────────────────────────────────────

  /**
   * 回合结束：记静默锚点 + 兜底推进任务状态。
   *
   * 兜底存在的理由：提示词要求 Bot 自己调 `amicrew_task(update)`，但它可能忘、可能崩。
   * 忘了的话任务会永久卡在 running —— 靠这里推它一把，比等心跳超时快得多。
   */
  onTurnFinished(turn: Turn): void {
    const botId = turn.botId;
    try {
      this.#tasks.patchState(botId, { lastTurnEndAt: turn.endedAt ?? now() });
      // 这个回合是任务 prompt 吗？本进程放行过且还没结算 → 是。
      // 用户自己发的消息跑出来的回合会把它覆成「不是」（下个 tick 恢复 10 分钟静默）。
      if (this.#launchedTaskTurn.delete(botId)) this.#lastTurnWasTask.add(botId);
      else this.#lastTurnWasTask.delete(botId);

      const running = this.#tasks.list(botId, { statuses: ["running"] });
      if (running.length === 0) return;

      // 单 Bot 同时只有一个回合，所以「running 的任务」最多一条；
      // 真有两条也一并处理 —— 卡住比误判更糟。
      for (const task of running) {
        if (turn.status === "failed") {
          const message = turn.error?.message ?? "回合失败";
          this.#tasks.reportStatus(botId, task.id, "failed", message);
          this.#log("warn", `[${botId}] 任务失败：${taskLabel(task)} —— ${message}`);
        } else {
          this.#tasks.markDoneFallback(botId, task.id);
        }
      }
    } catch (err) {
      this.#log("error", `[${botId}] 回合结束处理失败：${errText(err)}`);
    }
    // 状态变化后队列可能空了 → 让 runner 跟着收敛
    this.sync(botId);
  }

  // ── 内部：runner 任务 ───────────────────────────────────────────────

  #enableRunner(botId: string): void {
    const existing = this.findRunner(botId);
    if (existing) {
      if (existing.enabled) return;
      this.#cron.rearm(botId, existing.id, now() + RUNNER_INTERVAL_MS);
      this.#tasks.patchState(botId, { runnerDisabledReason: undefined });
      return;
    }

    // 没有才建（首次启用 / 从旧版本升级）—— 之后一律走上面的 patch 分支
    try {
      const created = this.#cron.create(botId, {
        id: RUNNER_ID_PREFIX + botId,
        name: RUNNER_NAME,
        schedule: "every 2m",
        prompt: RUNNER_PROMPT,
        internal: true,
        taskRunner: true,
      });
      this.#cron.rearm(botId, created.id, now() + RUNNER_INTERVAL_MS);
      this.#tasks.patchState(botId, { runnerDisabledReason: undefined });
      this.#log("info", `[${botId}] 任务 runner 已创建并启用`);
    } catch (err) {
      this.#log("error", `[${botId}] 任务 runner 创建失败：${errText(err)}`);
    }
  }

  #disableRunner(botId: string, reason: string): void {
    const existing = this.findRunner(botId);
    if (!existing) return;
    const state = this.#tasks.state(botId);
    if (!existing.enabled && state.runnerDisabledReason === reason) return;
    this.#cron.updateInternal(botId, existing.id, { enabled: false });
    this.#tasks.patchState(botId, { runnerDisabledReason: reason });
  }

  // ── 内部：心跳 reconcile ────────────────────────────────────────────

  /**
   * 把「心跳停了」的 running 任务救回队列。
   *
   * 只会发生在进程被硬杀（429 崩溃 / kill）—— 那一轮没有结束时间戳，
   * 任务就永久停在 running。超过 `attempts` 上限则转 failed，等人工。
   */
  #reconcileRunning(botId: string): void {
    const running = this.#tasks.list(botId, { statuses: ["running"] });
    if (running.length === 0) return;
    if (this.#isBusy(botId)) return; // 真在跑（长任务），不要动它

    const ts = now();
    for (const task of running) {
      const beat = task.heartbeatAt ?? task.startedAt ?? task.proposedAt;
      if (ts - beat < HEARTBEAT_TIMEOUT_MS) continue;

      if (task.attempts >= MAX_ATTEMPTS) {
        this.#tasks.reportStatus(botId, task.id, "failed", "执行超时（进程中断），已超尝试上限");
        this.#log("warn", `[${botId}] 任务超时转失败：${taskLabel(task)}`);
      } else {
        this.#tasks.requeue(botId, task.id, "执行超时（进程中断），已退回队列");
        this.#log("warn", `[${botId}] 任务超时退回队列：${taskLabel(task)}`);
      }
    }
  }
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
