/**
 * 定时任务服务 —— 业务编排层。
 *
 * 边界：
 *   - 知道 pi（通过 TurnScheduler 提交回合）；
 *   - **不知道**定时器（`scheduler.ts` 负责到点判定）、不知道文件格式（`store.ts` 负责）、
 *     **也不知道渠道** —— 定时任务只负责「到点把指令交给模型」，
 *     结果留在会话里，要不要告知用户由 Bot 自己调 `amicrew_message`。
 *
 * 一次执行的完整链路：
 *   fire() → TurnScheduler.submit("cron") → BotRuntime.send（同一会话）
 *          → 回合结束回调 onTurnFinished() → 记 run + 更新 lastRun + 发事件
 */
import { BotRegistry } from "../bots/registry.ts";
import { EventBus } from "../events/bus.ts";
import { ProtocolError } from "../protocol/errors.ts";
import { shortId, now } from "../protocol/ids.ts";
import type { MessageSource, Turn } from "../protocol/types.ts";
import { CronStore } from "./store.ts";
import { nextOccurrence, normalizeSchedule } from "./schedule.ts";
import { buildTriggerHeader } from "./triggerHeader.ts";
import {
  cronSessionId,
  normalizeBusy,
  type CronBusy,
  type CronCreator,
  type CronOperator,
  type CronRun,
  type CronSchedule,
  type CronTarget,
  type CronTask,
} from "./types.ts";

/** 提交回合所需的最小能力（TurnScheduler 已符合）。
 *
 * 不带 `delivery`：定时任务不登记出站投递，结果只留在会话里。
 */
export interface CronTurnSubmitter {
  submit(
    origin: "ui" | "channel" | "cron",
    input: {
      botId: string;
      text: string;
      source: MessageSource;
      platformEventId?: string;
    },
  ): Promise<{ messageId: string; turnId: string; queued: boolean }>;
  /**
   * 提交到一个**独立会话**（`target=session` 用）。
   *
   * 可选 —— 测试替身可以不给（那就只能跑主会话）。
   */
  submitDetached?(
    input: {
      botId: string;
      text: string;
      source: MessageSource;
    },
    sessionId: string,
  ): Promise<{ messageId: string; turnId: string; queued: boolean }>;
}

export type CronServiceOptions = {
  store: CronStore;
  bus: EventBus;
  bots: BotRegistry;
  /** 提交回合（TurnScheduler）。 */
  scheduler: CronTurnSubmitter;
  /**
   * 触发前的闸门（可选）。
   *
   * 返回 `{ allow: false }` 则这次不执行（记一条 skipped）。
   * 任务 runner 用它判断「队列里有没有活、Bot 忙不忙、静默够不够」。
   */
  gate?: CronFireGate;
  log?: (level: "info" | "warn" | "error", message: string) => void;
};

/**
 * 触发前的闸门判定。
 *
 * - `note`：本轮正文前加一段说明（补充上下文用）。
 * - `prompt`：**整体替换**正文（任务 runner 用 —— 正文是「这一轮做什么」，不是任务配置）。
 * - `silent`：拦下时不落盘、不发事件（队列空这类「什么都没发生」不该留痕）。
 */
export type CronGateVerdict = {
  allow: boolean;
  reason?: string;
  note?: string;
  prompt?: string;
  silent?: boolean;
};

export type CronFireGate = (task: CronTask) => CronGateVerdict | Promise<CronGateVerdict>;

export type CreateCronInput = {
  name: string;
  /** cron 表达式或简写（`daily 09:00` 等）。 */
  schedule: string;
  /** 到点时交给模型执行的指令。 */
  prompt: string;
  timezone?: string;
  enabled?: boolean;
  /** 创建者（审计）。 */
  createdBy?: CronCreator;
  /**
   * 内部任务（用户看不见、也管不了）。
   *
   * 目前只有任务 runner 用这个标记（见 `tasks/runner.ts`）。
   * 用户侧的 RPC / 工具入口一律看不到 internal 任务。
   */
  internal?: boolean;
  /** 任务 runner（内部单例，由 `TaskRunner` 保证每 Bot 一条）。 */
  taskRunner?: boolean;
  /**
   * 执行目标（缺省 `main`）。
   *
   * `session` = 跑到任务专属的独立会话（不写 bot.status、不进主对话视图、不投渠道）。
   * 与 `internal` / `taskRunner` 互斥 —— 那两类的语义就是唤醒主会话。
   */
  target?: CronTarget;
  /**
   * 独立会话「每天一份」（`fresh`）。
   *
   * **缺省 = true**：独立会话默认每次触发用全新会话（每天一份）；
   * 显式 `false` 才是上下文跨天累积的老行为。
   * `target === "main"` 时**静默丢弃**：主会话没有可切的会话，为它报错只会
   * 让页面上的「切回主会话 + 保留勾选」这个自然操作变成一次失败。
   */
  fresh?: boolean;
  /**
   * 忙时退避（`defer` 才会落盘；`run` / 不传 = 到点直接跑）。
   *
   * **只对主会话生效** —— 独立会话后台执行、不抢主对话，传 `defer` 直接报错
   * （见 `types.ts` 的 `CronBusy`）。
   */
  busy?: CronBusy | "run" | "defer" | null;
  /**
   * 指定 id（仅内部单例用）。
   *
   * 固定 id 是「绝不 create/delete」的实现前提：id 稳定 → 只 patch `enabled`，
   * 不会因为一次队列空/非空就留下一个孤儿任务。
   */
  id?: string;
};

export type UpdateCronPatch = {
  name?: string;
  prompt?: string;
  /** 新的调度（cron 表达式或简写）；会重算下次触发。 */
  schedule?: string;
  timezone?: string;
  enabled?: boolean;
  /** 改执行目标；`"main"` = 清掉该字段（缺字段即主会话）。 */
  target?: CronTarget;
  /** 改「每天一份」（缺省 true）；`target` 不是 `session` 时清掉。 */
  fresh?: boolean;
  /** 改忙时退避（**仅主会话**）；`"run"` / `null` = 清掉该字段（= 到点直接跑）。 */
  busy?: CronBusy | "run" | "defer" | null;
};

/** 一次 fire 的上下文。 */
type ActiveRun = {
  runId: string;
  taskId: string;
  botId: string;
  startedAt: number;
  /** 跑在独立会话上（缺省 = 主会话）。 */
  target?: "session";
  /** 这次是「重启后恢复被中断的回合」（不是到点触发）。 */
  recovery?: true;
};

/** 输出摘要最大长度。 */
const SUMMARY_MAX = 200;

export class CronService {
  #store: CronStore;
  #bus: EventBus;
  #bots: BotRegistry;
  #scheduler: CronTurnSubmitter;
  #gate: CronFireGate | undefined;
  #log: (level: "info" | "warn" | "error", message: string) => void;

  /** turnId → 正在执行的 run。 */
  #active = new Map<string, ActiveRun>();
  /** 已提交但还没拿到 turnId 的 run（防 submit 与回合结束的竞态）。 */
  #pending: ActiveRun[] = [];
  /** 正在执行中的 taskId（重入压制）。 */
  #inflight = new Set<string>();

  constructor(opts: CronServiceOptions) {
    this.#store = opts.store;
    this.#bus = opts.bus;
    this.#bots = opts.bots;
    this.#scheduler = opts.scheduler;
    this.#gate = opts.gate;
    this.#log = opts.log ?? (() => {});
  }

  // ── 查询 ────────────────────────────────────────────────────────────

  /**
   * 列出某 Bot 的任务（**用户视角** —— 不含内部任务）。
   *
   * 调度器不走这里（它用 `store.listAll()` 扫全量），
   * 所以内部任务照样会被触发，只是不给用户看。
   */
  list(botId: string): CronTask[] {
    return this.#store
      .list(botId)
      .filter((t) => !t.internal)
      // 带上「正在跑」—— 界面刷新后转圈靠它恢复初值（事件是增量的，一重载就没了）
      .map((t) => {
        const running = this.runningOf(t.id);
        return running ? { ...t, running } : t;
      });
  }

  /**
   * 某任务正在执行的回合（没有则 undefined）。
   *
   * 从提交成功到拿到 turnId 之间那一小段查不到（那时还在 `#pending`）——
   * 返回 undefined 即可，`#inflight` 已经保证不会重入。
   */
  runningOf(taskId: string): { turnId: string; startedAt: number } | undefined {
    for (const [turnId, active] of this.#active) {
      if (active.taskId === taskId) return { turnId, startedAt: active.startedAt };
    }
    return undefined;
  }

  /**
   * 取单个任务；不存在或已软删抛 NOT_FOUND。
   *
   * 内部任务对用户**不存在**（抛 NOT_FOUND）—— 用户既看不到也改不了。
   */
  get(botId: string, taskId: string): CronTask {
    const task = this.#store.get(botId, taskId);
    if (!task || task.internal) {
      throw new ProtocolError("NOT_FOUND", `Cron task not found: ${taskId}`, { botId, taskId });
    }
    return task;
  }

  /** 执行记录（最新在前）。 */
  listRuns(botId: string, taskId: string, opts?: { limit?: number; before?: number }): CronRun[] {
    this.get(botId, taskId);
    return this.#store.listRuns(botId, taskId, opts);
  }

  // ── 写操作 ──────────────────────────────────────────────────────────

  /** 创建任务。 */
  create(botId: string, input: CreateCronInput): CronTask {
    const name = input.name?.trim();
    if (!name) {
      throw new ProtocolError("INVALID_ARGUMENT", "任务名不能为空", { botId });
    }
    const prompt = input.prompt?.trim();
    if (!prompt) {
      throw new ProtocolError("INVALID_ARGUMENT", "任务提示词不能为空", { botId });
    }

    const normalized = normalizeSchedule(input.schedule ?? "", input.timezone);
    if (!normalized.ok) {
      throw new ProtocolError("INVALID_ARGUMENT", normalized.error, {
        botId,
        field: "schedule",
      });
    }
    const schedule = normalized.schedule;

    const task: CronTask = {
      id: input.id ?? shortId("cron"),
      botId,
      name,
      schedule,
      prompt,
      enabled: input.enabled ?? true,
      createdAt: now(),
      modifiedAt: now(),
    };
    if (input.createdBy) task.createdBy = input.createdBy;
    if (input.internal) task.internal = true;
    if (input.taskRunner) task.taskRunner = true;
    assertTargetAllowed(input.target, task, botId);
    if (input.target === "session") task.target = "session";
    // 独立会话默认「每次触发用全新会话」（每天一份）；只有显式 fresh:false 才跨天累积
    if (task.target === "session" && schedule.kind === "cron" && input.fresh !== false) {
      task.fresh = true;
    }
    const busy = busyOf(input.busy, botId);
    if (busy) {
      assertBusyAllowed(task, botId);
      task.busy = busy;
    }

    const next = nextOccurrence(schedule, now());
    if (next !== undefined) task.nextRunAt = next;

    const saved = this.#store.upsert(botId, task);
    this.#syncBotTaskIds(botId);
    // 内部任务不发事件 —— 用户侧没有它的任务卡，事件只会变成“幽灵更新”
    if (!saved.internal) this.#bus.emit("cron.task.created", { task: saved }, { botId });
    return saved;
  }

  /** 更新任务（`operator` = 谁改的，落盘后模型能从列表里看到）。 */
  update(
    botId: string,
    taskId: string,
    patch: UpdateCronPatch,
    operator?: CronOperator,
  ): CronTask {
    const current = this.get(botId, taskId);
    return this.#updateTask(botId, current, patch, operator);
  }

  /**
   * 内部任务专用：取任务（不做用户可见性过滤）。
   *
   * 用户侧（RPC / 工具）看不到 internal 任务 —— 它们只属于系统。
   */
  getInternal(botId: string, taskId: string): CronTask | undefined {
    return this.#store.get(botId, taskId);
  }

  /** 内部任务专用：更新（不做用户可见性过滤）。 */
  updateInternal(botId: string, taskId: string, patch: UpdateCronPatch): CronTask | undefined {
    const current = this.#store.get(botId, taskId);
    if (!current) return undefined;
    return this.#updateTask(botId, current, patch);
  }

  /** 内部任务专用：列出某 Bot 的内部任务（用户任务不在内）。 */
  listInternal(botId: string): CronTask[] {
    return this.#store.list(botId).filter((t) => t.internal === true);
  }

  /** 内部任务专用：删除（不做用户可见性过滤）。 */
  removeInternal(botId: string, taskId: string): boolean {
    const current = this.#store.get(botId, taskId);
    if (!current) return false;
    this.#store.remove(botId, taskId);
    return true;
  }

  /**
   * 内部任务专用：把下次触发**钉在指定时刻**并启用。
   *
   * 为什么不用 `update({ schedule })`：那会按 cron 表达式重算，
   * `*\/20 * * * *` 是**墙钟对齐**（:00 / :20 / :40），
   * 于是「从现在起 20 分钟」会变成「下一个整 20 分」——
   * 探测间隔实际在 1~20 分钟之间漂。
   * 直接钉 `nextRunAt` 才是严格的「每次探测后 20 分钟」。
   */
  rearm(botId: string, taskId: string, nextRunAt: number): CronTask | undefined {
    const current = this.#store.get(botId, taskId);
    if (!current) return undefined;
    return this.#store.patch(botId, taskId, { enabled: true, nextRunAt });
  }

  #updateTask(
    botId: string,
    current: CronTask,
    patch: UpdateCronPatch,
    operator?: CronOperator,
  ): CronTask {
    const next: CronTask = { ...current };
    const taskId = current.id;

    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!name) throw new ProtocolError("INVALID_ARGUMENT", "任务名不能为空", { botId, taskId });
      next.name = name;
    }
    if (patch.prompt !== undefined) {
      const prompt = patch.prompt.trim();
      if (!prompt) throw new ProtocolError("INVALID_ARGUMENT", "任务提示词不能为空", { botId, taskId });
      next.prompt = prompt;
    }
    if (patch.schedule !== undefined) {
      const normalized = normalizeSchedule(patch.schedule, patch.timezone ?? tzOf(current.schedule));
      if (!normalized.ok) {
        throw new ProtocolError("INVALID_ARGUMENT", normalized.error, {
          botId,
          taskId,
          field: "schedule",
        });
      }
      next.schedule = normalized.schedule;
    } else if (patch.timezone !== undefined) {
      // 只改时区：保持表达式，重推算
      const normalized = normalizeSchedule(exprOf(current.schedule), patch.timezone);
      if (!normalized.ok) {
        throw new ProtocolError("INVALID_ARGUMENT", normalized.error, {
          botId,
          taskId,
          field: "timezone",
        });
      }
      next.schedule = normalized.schedule;
    }
    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    const wasSession = next.target === "session";
    if (patch.target !== undefined) {
      assertTargetAllowed(patch.target, next, botId);
      // `main` 不落盘 —— 直接摘掉字段，与「从未设过」等价
      if (patch.target === "main") {
        delete next.target;
        // 切回主会话：`fresh` 失去意义，留着会让页面勾选态与真实行为不一致
        delete next.fresh;
      } else {
        next.target = "session";
        // 刚切到独立会话：默认每天一份（除非本次显式传了 fresh）
        if (!wasSession && patch.fresh === undefined && next.schedule.kind === "cron") {
          next.fresh = true;
        }
      }
    }
    if (patch.fresh !== undefined) {
      if (patch.fresh && next.target === "session") next.fresh = true;
      else delete next.fresh;
    }
    // 一次性任务只跑一次，没有「下一次」—— `fresh` 不该残留
    if (next.schedule.kind === "once") delete next.fresh;
    if (patch.busy !== undefined) {
      const busy = busyOf(patch.busy, botId);
      // `run` 不落盘 —— 直接摘掉字段，与「从未设过」等价
      if (busy) {
        assertBusyAllowed(next, botId);
        next.busy = busy;
      } else delete next.busy;
    }

    // 调度变了 → 重算下次触发；停用 → 清掉
    if (patch.schedule !== undefined || patch.timezone !== undefined) {
      const occurrence = next.enabled ? nextOccurrence(next.schedule, now()) : undefined;
      if (occurrence !== undefined) next.nextRunAt = occurrence;
      else delete next.nextRunAt;
    } else if (patch.enabled === false) {
      delete next.nextRunAt;
    } else if (patch.enabled === true && next.nextRunAt === undefined) {
      const occurrence = nextOccurrence(next.schedule, now());
      if (occurrence !== undefined) next.nextRunAt = occurrence;
    }

    if (operator) next.updatedBy = operator;

    const saved = this.#store.upsert(botId, next);
    if (!saved.internal) this.#bus.emit("cron.task.updated", { task: saved }, { botId });
    return saved;
  }

  /** 启停任务。 */
  setEnabled(
    botId: string,
    taskId: string,
    enabled: boolean,
    operator?: CronOperator,
  ): CronTask {
    return this.update(botId, taskId, { enabled }, operator);
  }

  /** 删除任务。 */
  remove(botId: string, taskId: string): void {
    this.get(botId, taskId);
    this.#store.remove(botId, taskId);
    this.#syncBotTaskIds(botId);
    this.#bus.emit("cron.task.deleted", { botId, taskId }, { botId });
  }

  /**
   * 停掉某 Bot 的全部任务（Bot 被删除时调用）。
   *
   * 不做的话，调度器会继续给已删的 Bot 触发回合 ——
   * 提交会失败（Bot 不存在），每次都留下一条 failed 记录。
   */
  removeBot(botId: string): void {
    const tasks = this.#store.list(botId);
    for (const task of tasks) {
      this.#store.remove(botId, task.id);
      this.#bus.emit("cron.task.deleted", { botId, taskId: task.id }, { botId });
    }
  }

  // ── 触发 ────────────────────────────────────────────────────────────

  /**
   * 触发一次任务。
   *
   * 调用方（调度器）负责推进 `nextRunAt` —— 这里只管「跑一次」。
   *
   * @param opts.recovery 重启恢复：正文换成「上一回合被打断」说明，
   *   并且**不走闸门、不加触发头**。
   * @returns 提交结果；submit 抛错时返回 error（不向上抛，调度器要继续跑别的任务）
   */
  async fire(
    task: CronTask,
    opts: { recovery?: { interruptedTurnId: string; text: string } } = {},
  ): Promise<{ turnId?: string; queued: boolean; error?: string }> {
    const recovery = opts.recovery;
    let text = recovery ? recovery.text : task.prompt;
    // 触发前闸门：任务 runner 用它判断「这一轮该不该跑」
    // （队列空、Bot 正忙、静默不够 —— 都不该叫醒主会话）。
    // 恢复不判闸门：闸门回答的是「这一刻要不要跑」，而这一轮**已经跑过一半了**。
    if (this.#gate && !recovery) {
      const verdict = await this.#gate(task);
      if (!verdict.allow) {
        const reason = verdict.reason ?? "跳过";
        this.recordSkipped(task, reason);
        return { queued: false, error: reason };
      }
      // 闸门给正文的两种方式，互斥：
      //   prompt —— 整体替换（任务 runner：正文是「这一轮做什么」，不是任务配置）
      //   note   —— 在前面加一段说明（你已经连续跳过 N 次…）
      // prompt 优先：它已经是从任务列表拼出来的完整指令，再叠 note 只会污染。
      if (verdict.prompt !== undefined) text = verdict.prompt;
      else if (verdict.note) text = `${verdict.note}\n\n${task.prompt}`;
    }

    const source: MessageSource = { kind: "cron", taskId: task.id, taskName: task.name };
    const detached = task.target === "session";

    const active: ActiveRun = {
      runId: shortId("cronrun"),
      taskId: task.id,
      botId: task.botId,
      startedAt: now(),
      ...(detached ? { target: "session" as const } : {}),
      ...(recovery ? { recovery: true as const } : {}),
    };
    this.#pending.push(active);
    this.#inflight.add(task.id);

    // 定时触发头：拼在闸门**之后** —— 闸门会整体替换正文（`verdict.prompt`），
    // 顺序反了前缀就被吃掉了。两种 target 加同一个头，internal 任务不加。
    // 恢复也不加：正文已经是「上一回合被打断」的说明，再叠一个任务头只会让人误以为
    // 这是新一次定时触发。
    // 头里不带时间：时刻由 runtime 的 context 钩子统一注入（timestamp.ts）。
    if (!task.internal && !recovery) {
      text = `${buildTriggerHeader(task)}\n\n${text}`;
    }

    try {
      const res = detached
        ? await this.#submitDetached(task, text, source)
        : await this.#scheduler.submit(
            "cron",
            {
              botId: task.botId,
              text,
              source,
            },
          );
      // 提交成功：把 pending 条目迁到 active（按顺序匹配）
      const idx = this.#pending.indexOf(active);
      if (idx >= 0) this.#pending.splice(idx, 1);
      this.#active.set(res.turnId, active);
      // 内部任务不发 cron.run.* 事件 —— 界面没有它的任务卡，
      // 发出来只会变成「无任务卡的运行提示」。
      if (!task.internal) {
        this.#bus.emit(
          "cron.run.started",
          {
            run: {
              id: active.runId,
              taskId: task.id,
              botId: task.botId,
              turnId: res.turnId,
              startedAt: active.startedAt,
              status: "running",
              // 前端靠它判断「这条运行该不该在侧栏转圈」
              ...(active.target ? { target: active.target } : {}),
              ...(active.recovery ? { recovery: true } : {}),
            },
            taskName: task.name,
          },
          { botId: task.botId, turnId: res.turnId },
        );
      }
      return { turnId: res.turnId, queued: res.queued };
    } catch (err) {
      const idx = this.#pending.indexOf(active);
      if (idx >= 0) this.#pending.splice(idx, 1);
      this.#inflight.delete(task.id);
      const message = errText(err);
      const failedRun: CronRun = {
        id: active.runId,
        taskId: task.id,
        botId: task.botId,
        startedAt: active.startedAt,
        endedAt: now(),
        durationMs: now() - active.startedAt,
        status: "failed",
        error: message,
        ...(active.target ? { target: active.target } : {}),
        ...(active.recovery ? { recovery: true } : {}),
      };
      this.#recordRun(task.botId, task.id, failedRun);
      // 提交失败也发事件 —— 否则前端永远看不到失败原因
      // （回合压根没起来，不会有 onTurnFinished 回调）。
      if (!task.internal) {
        this.#bus.emit(
          "cron.run.completed",
          { run: failedRun, taskName: task.name },
          { botId: task.botId },
        );
      }
      this.#log("error", `定时任务「${task.name}」提交失败：${message}`);
      return { queued: false, error: message };
    }
  }

  /**
   * 回合结束回调 —— 记执行结果。
   *
   * 由 RuntimePool 的回合结束回调驱动（见 server/index.ts 接线）。
   */
  onTurnFinished(turn: Turn): void {
    let active = this.#active.get(turn.id);
    if (!active) {
      // 竞态兜底：回合在 submit 返回前就结束了 —— 从 pending 里取该 Bot 最早的一条
      const idx = this.#pending.findIndex((p) => p.botId === turn.botId);
      if (idx < 0) return;
      active = this.#pending.splice(idx, 1)[0]!;
    } else {
      this.#active.delete(turn.id);
    }
    this.#inflight.delete(active.taskId);

    const failed = turn.status === "failed" || turn.status === "aborted";
    const endedAt = now();
    const run: CronRun = {
      id: active.runId,
      taskId: active.taskId,
      botId: active.botId,
      turnId: turn.id,
      startedAt: active.startedAt,
      endedAt,
      durationMs: turn.durationMs ?? endedAt - active.startedAt,
      status: failed ? "failed" : "completed",
      ...(active.target ? { target: active.target } : {}),
      ...(active.recovery ? { recovery: true } : {}),
    };
    if (failed) {
      run.error = turn.error?.message ?? "回合失败";
    } else if (turn.answer) {
      run.summary = turn.answer.slice(0, SUMMARY_MAX);
    }

    this.#recordRun(active.botId, active.taskId, run);
    const task = this.#store.get(active.botId, active.taskId);
    if (!task?.internal) {
      this.#bus.emit(
        "cron.run.completed",
        { run, taskName: task?.name },
        { botId: active.botId, turnId: turn.id },
      );
    }
  }

  /**
   * 记一条「跳过」的执行（错过不补跑 / 重入压制）。
   *
   * 跳过的执行**不写** runs 流水（那是真实发生的执行），
   * 只更新任务的 lastRun，让用户知道「这次没跑」。
   */
  /**
   * 记一次「跳过」。
   *
   * `silent: true` 时**不落盘、不发事件**，只打日志 —— 用于「本来就不该发生」的跳过
   * （典型是任务 runner 发现队列空：runner 本该已被停用，这里是兜底）。
   * 否则每 2 分钟写一次 cron.json，一天 720 次无意义写入 + 720 条界面噪音。
   */
  recordSkipped(task: CronTask, reason: string, opts: { silent?: boolean } = {}): void {
    const run: CronRun = {
      id: shortId("cronrun"),
      taskId: task.id,
      botId: task.botId,
      startedAt: now(),
      endedAt: now(),
      durationMs: 0,
      status: "skipped",
      error: reason,
    };
    if (opts.silent) {
      this.#log("info", `定时任务「${task.name}」跳过（静默）：${reason}`);
      return;
    }
    this.#store.patch(task.botId, task.id, { lastRun: run });
    if (!task.internal) {
      this.#bus.emit(
        "cron.run.completed",
        { run, taskName: task.name },
        { botId: task.botId },
      );
    }
  }

  /** 某任务是否正在执行（重入压制用）。 */
  isInflight(taskId: string): boolean {
    return this.#inflight.has(taskId);
  }

  // ── 内部 ────────────────────────────────────────────────────────────

  /**
   * 提交到独立会话（`target=session`）。
   *
   * 调度器不提供 `submitDetached` 时（测试替身）如实报错 ——
   * 静默降级到主会话反而让用户以为「独立会话不生效」。
   */
  async #submitDetached(
    task: CronTask,
    text: string,
    source: MessageSource,
  ): Promise<{ messageId: string; turnId: string; queued: boolean }> {
    const submitDetached = this.#scheduler.submitDetached;
    if (!submitDetached) {
      throw new ProtocolError(
        "UNSUPPORTED",
        `调度器不支持独立会话，无法执行定时任务「${task.name}」`,
        { botId: task.botId, taskId: task.id },
      );
    }
    return submitDetached.call(
      this.#scheduler,
      {
        botId: task.botId,
        text,
        source,
      },
      cronSessionId(task.id, task.fresh === true ? { fresh: true } : {}),
    );
  }

  /**
   * 设置触发前闸门。
   *
   * 用 setter 而不只靠构造参数：任务 runner 依赖 CronService，
   * 反过来再把闸门传回 CronService，会形成构造期的循环依赖。
   */
  setGate(gate: CronFireGate | undefined): void {
    this.#gate = gate;
  }

  /** 写执行记录 + 更新任务 lastRun。 */
  #recordRun(botId: string, taskId: string, run: CronRun): void {
    this.#store.appendRun(botId, run);
    this.#store.patch(botId, taskId, { lastRun: run });
  }

  /** 同步 bot.json 的 cron_task_ids（协议 Bot 字段）。 */
  #syncBotTaskIds(botId: string): void {
    try {
      // 不含内部任务 —— 协议字段是给用户看的
      const ids = this.list(botId).map((t) => t.id);
      const bot = this.#bots.update(botId, { cronTaskIds: ids });
      // 必须抛事件 —— 界面的「定时 N 个」读的是 bot.cronTaskIds，
      // 只改文件不发事件，那一格要到刷新页面才变。
      this.#bus.emit("bot.updated", { bot }, { botId });
    } catch {
      // Bot 可能已被删除 —— 忽略
    }
  }
}

/** 任务调度里的时区（once 型没有时区）。 */
function tzOf(schedule: CronSchedule): string | undefined {
  return schedule.kind === "cron" ? schedule.tz : undefined;
}

/** 任务调度里的 cron 表达式（once 型返回空串）。 */
function exprOf(schedule: CronSchedule): string {
  return schedule.kind === "cron" ? schedule.expr : "";
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * 规整忙时退避参数（工具 / RPC 的原始值 → `CronBusy`）。
 *
 * 非法值包成 `ProtocolError`，让 RPC / 工具都得到可读的错误（`normalizeBusy` 只管语义）。
 */
function busyOf(input: CronBusy | "run" | "defer" | null | undefined, botId: string): CronBusy | undefined {
  try {
    return normalizeBusy(input);
  } catch (err) {
    throw new ProtocolError("INVALID_ARGUMENT", err instanceof Error ? err.message : String(err), {
      botId,
      field: "busy",
    });
  }
}

/**
 * 校验执行目标与任务类型是否兼容。
 *
 * 内部任务（目前只有任务 runner）的语义是「唤醒主会话」，
 * 给它开独立会话的口子只会让模型误判自己在哪、在干什么 —— 直接拒。
 */
function assertTargetAllowed(
  target: CronTarget | undefined,
  task: { internal?: boolean; taskRunner?: boolean },
  botId: string,
): void {
  if (target !== "session") return;
  if (task.internal || task.taskRunner) {
    throw new ProtocolError("INVALID_ARGUMENT", "内部任务不支持独立会话", {
      botId,
      field: "target",
    });
  }
}

/**
 * 校验忙时退避与执行目标是否兼容 —— **退避只对主会话生效**。
 *
 * 独立会话后台执行、不进主对话视图，退避没有收益；显式传 `defer` 直接报错，
 * 而不是静默丢弃 —— 静默丢弃会让人以为开了退避，到点却硬插队。
 */
function assertBusyAllowed(task: { target?: CronTarget }, botId: string): void {
  if (task.target !== "session") return;
  throw new ProtocolError(
    "INVALID_ARGUMENT",
    "忙时退避只对主会话生效；独立会话后台执行、不抢主对话，不要传 busy",
    { botId, field: "busy" },
  );
}
