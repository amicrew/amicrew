/**
 * 分身服务 —— 同一 Bot 的另一条并发执行线。
 *
 * 复用 cron 的独立会话机制（`TurnScheduler.submitDetached` + `RuntimePool.openDetached`）：
 *   - 上下文独立（一份会话 `a_<id>`，用完即弃）—— 与主会话同时跑，不争串行锁；
 *   - 跑完把结果作为一条留言（`source.kind="avatar"` / `role="result"`）贴进本 Bot 主会话，
 *     **不触发回合** —— 分身跟主 Bot 是同一个我，不需要主 Bot 再开一轮复述。
 *
 * 边界：知道 Bot 配置、知道怎么提交回合、知道记录怎么落盘；不知道 pi、不知道 UI。
 */
import { BotRegistry } from "../bots/registry.ts";
import { EventBus } from "../events/bus.ts";
import { ProtocolError } from "../protocol/errors.ts";
import { now, shortId } from "../protocol/ids.ts";
import type { AvatarTask, MessageSource, Turn } from "../protocol/types.ts";
import { AvatarStore } from "./store.ts";
import {
  MAX_ANSWER_LENGTH,
  MAX_CONCURRENT_AVATARS,
  MAX_TASK_LENGTH,
  SUMMARY_MAX,
  avatarSessionId,
  defaultAvatarTitle,
  type AvatarChatResolver,
  type AvatarNoteNotifier,
  type AvatarPromptNotifier,
  type AvatarTurnSubmitter,
} from "./types.ts";

export {
  MAX_ANSWER_LENGTH,
  MAX_CONCURRENT_AVATARS,
  MAX_TASK_LENGTH,
  SUMMARY_MAX,
} from "./types.ts";
export type {
  AvatarChatResolver,
  AvatarNoteNotifier,
  AvatarPromptNotifier,
  AvatarTurnSubmitter,
};

export type AvatarServiceOptions = {
  bots: BotRegistry;
  bus: EventBus;
  scheduler: AvatarTurnSubmitter;
  store: AvatarStore;
  /** 当前会话解析器（渠道层提供）；没有则结果只在会话里可见。 */
  resolveChat?: AvatarChatResolver;
  /** 留言通道：把结果直接贴进本 Bot 主会话（不触发回合）。 */
  notes?: AvatarNoteNotifier;
  /**
   * 旁路 prompt 通道：把用户敲的那句话（`/avatar ...`）记进主会话。
   *
   * 不传则消息列表里只有结果、没有 prompt —— 看起来像凭空冒出来的回复。
   */
  prompts?: AvatarPromptNotifier;
  /** 直接往渠道发一条消息（结果同步到飞书用）；不传则只在会话里可见。 */
  sendToChannel?: (botId: string, text: string) => Promise<unknown>;
  /** 打断某个回合（abort 用）。 */
  abortTurn?: (turnId: string) => Promise<boolean>;
  /**
   * 主会话是不是还在跑回合。
   *
   * 在跑 → 结果投不进去（主会话正忙着写上下文），先挂起来（`pendingDelivery`），
   * 等主会话回合结束后由 `flushPendingDelivery` 补投。
   */
  isMainBusy?: (botId: string) => boolean;
  log?: (level: "info" | "warn" | "error", message: string) => void;
};

/** 一次分身的上下文（内存态）。 */
type ActiveAvatar = {
  avatarId: string;
  botId: string;
};

export class AvatarService {
  #bots: BotRegistry;
  #bus: EventBus;
  #scheduler: AvatarTurnSubmitter;
  #store: AvatarStore;
  #resolveChat: AvatarChatResolver | undefined;
  #notes: AvatarNoteNotifier | undefined;
  #prompts: AvatarPromptNotifier | undefined;
  #sendToChannel: ((botId: string, text: string) => Promise<unknown>) | undefined;
  #abortTurn: ((turnId: string) => Promise<boolean>) | undefined;
  #isMainBusy: ((botId: string) => boolean) | undefined;
  #log: (level: "info" | "warn" | "error", message: string) => void;

  /** turnId → 正在跑的分身。 */
  #active = new Map<string, ActiveAvatar>();
  /** 已提交但还没拿到 turnId（防 submit 与回合结束的竞态）。 */
  #pending: ActiveAvatar[] = [];
  /** botId → 跑完了但主会话还在忙、结果暂时投不进去的分身（按完成顺序）。 */
  #pendingDelivery = new Map<string, AvatarTask[]>();

  constructor(opts: AvatarServiceOptions) {
    this.#bots = opts.bots;
    this.#bus = opts.bus;
    this.#scheduler = opts.scheduler;
    this.#store = opts.store;
    this.#resolveChat = opts.resolveChat;
    this.#notes = opts.notes;
    this.#prompts = opts.prompts;
    this.#sendToChannel = opts.sendToChannel;
    this.#abortTurn = opts.abortTurn;
    this.#isMainBusy = opts.isMainBusy;
    this.#log = opts.log ?? (() => {});
  }

  // ── 分身 ────────────────────────────────────────────────────────

  /**
   * 开一个分身任务。
   *
   * 立即返回启动回执 —— 回合在独立会话里后台跑，结果完成后回投主会话。
   */
  async spawn(
    botId: string,
    input: { task: string; title?: string; promptText?: string; continueOnResult?: boolean },
  ): Promise<AvatarTask> {
    const text = input.task?.trim();
    if (!text) {
      throw new ProtocolError("INVALID_ARGUMENT", "分身任务描述不能为空", { field: "task" });
    }
    if (text.length > MAX_TASK_LENGTH) {
      throw new ProtocolError(
        "PAYLOAD_TOO_LARGE",
        `分身任务过长（${text.length} 字，上限 ${MAX_TASK_LENGTH}）`,
        { field: "task" },
      );
    }
    // 这个 Bot 必须存在（开分身的入口是用户命令 / 工具，botId 可信，但守卫一下）
    this.#bots.get(botId);

    const inflight = this.#store
      .list(botId, { limit: 200 })
      .filter((a) => a.status === "running" || a.status === "queued").length;
    if (inflight >= MAX_CONCURRENT_AVATARS) {
      throw new ProtocolError(
        "RATE_LIMITED",
        `同时在跑的分身已达上限（${MAX_CONCURRENT_AVATARS}）—— 等前面的跑完再开`,
        { limit: MAX_CONCURRENT_AVATARS },
      );
    }

    if (!this.#scheduler.submitDetached) {
      throw new ProtocolError("UNSUPPORTED", `调度器不支持分身独立会话：${botId}`, { botId });
    }

    const id = shortId("av");
    const sessionId = avatarSessionId(id);
    const title = input.title?.trim() || defaultAvatarTitle(text);
    const at = now();
    const record: AvatarTask = {
      id,
      botId,
      title,
      task: text,
      status: "queued",
      sessionId,
      ...(input.continueOnResult === true ? { continueOnResult: true } : {}),
      startedAt: at,
      createdAt: at,
      modifiedAt: at,
    };
    this.#store.append(botId, record);
    this.#bus.emit("avatar.started", { avatar: record }, { botId });

    const active: ActiveAvatar = { avatarId: id, botId };
    this.#pending.push(active);

    const source: MessageSource = { kind: "avatar", role: "task", avatarId: id, title };
    try {
      const res = await this.#scheduler.submitDetached(
        { botId, text, source },
        sessionId,
        "avatar",
      );
      const idx = this.#pending.indexOf(active);
      if (idx >= 0) this.#pending.splice(idx, 1);

      // 竞态：回合可能在 submitDetached 返回前就结束（已被 onTurnFinished 收走）
      const settled = this.#store.get(botId, id);
      if (!settled || !isTerminal(settled.status)) {
        this.#active.set(res.turnId, active);
      }

      const updated: AvatarTask = {
        ...record,
        turnId: res.turnId,
        status: "running",
        modifiedAt: now(),
      };
      this.#store.append(botId, updated);
      // 用户输入 `/avatar ...` 这类「不进回合」的触发方式：把 prompt 本身记进主会话
      // （来源 = 分身 task），消息列表里才有「右侧 prompt + 左侧结果」的成对。
      if (input.promptText) {
        const promptSource: MessageSource = { kind: "avatar", role: "task", avatarId: id, title };
        try {
          await this.#prompts?.(botId, { text: input.promptText, source: promptSource });
        } catch (err) {
          this.#log("warn", `分身 prompt 记入主会话失败：${errText(err)}`);
        }
      }
      return updated;
    } catch (err) {
      const idx = this.#pending.indexOf(active);
      if (idx >= 0) this.#pending.splice(idx, 1);
      const message = errText(err);
      const failed: AvatarTask = {
        ...record,
        status: "failed",
        error: message,
        endedAt: now(),
        durationMs: 0,
        modifiedAt: now(),
      };
      this.#store.append(botId, failed);
      this.#bus.emit("avatar.completed", { avatar: failed }, { botId });
      this.#log("error", `分身「${title}」启动失败：${message}`);
      throw err;
    }
  }

  /**
   * 回合结束回调 —— 收口分身结果 + 回投主会话。
   *
   * 由 RuntimePool 的独立会话结束回调（avatar 清单）驱动。
   */
  onTurnFinished(turn: Turn): void {
    let active = this.#active.get(turn.id);
    if (!active) {
      // 竞态兜底：回合在 submit 返回前就结束了 —— 取该 Bot 最早一条 pending
      const idx = this.#pending.findIndex((p) => p.botId === turn.botId);
      if (idx < 0) return;
      active = this.#pending.splice(idx, 1)[0]!;
    } else {
      this.#active.delete(turn.id);
    }

    const record = this.#store.get(active.botId, active.avatarId);
    if (!record) return;

    const failed = turn.status === "failed";
    const aborted = turn.status === "aborted";
    const endedAt = now();
    const next: AvatarTask = {
      ...record,
      status: failed ? "failed" : aborted ? "aborted" : "completed",
      endedAt,
      durationMs: turn.durationMs ?? endedAt - record.startedAt,
      modifiedAt: endedAt,
      ...(turn.usage ? { usage: turn.usage } : {}),
    };
    if (turn.answer) {
      next.answer = turn.answer.slice(0, MAX_ANSWER_LENGTH);
      next.summary = turn.answer.slice(0, SUMMARY_MAX);
    }
    if (failed) next.error = turn.error?.message ?? "回合失败";
    else if (aborted) next.error = "已中止";

    // 主会话还在跑回合 → 结果暂时投不进去：标上 pendingDelivery 挂起，
    // 等主会话回合结束（`flushPendingDelivery`）再补投。
    const busy = this.#isMainBusy?.(active.botId) ?? false;
    if (busy) next.pendingDelivery = true;
    this.#store.append(active.botId, next);
    this.#bus.emit("avatar.completed", { avatar: next }, { botId: active.botId, turnId: turn.id });
    if (busy) {
      const list = this.#pendingDelivery.get(active.botId) ?? [];
      list.push(next);
      this.#pendingDelivery.set(active.botId, list);
      return;
    }
    void this.#deliverResult(next);
  }

  /**
   * 主会话空闲了 —— 把挂着的结果投进去。
   *
   * 由主会话回合结束回调驱动（让出一拍再调，等 busy 标记释放）。
   */
  flushPendingDelivery(botId: string): void {
    const list = this.#pendingDelivery.get(botId);
    if (!list || list.length === 0) return;
    this.#pendingDelivery.delete(botId);
    for (const avatar of list) {
      const next: AvatarTask = { ...avatar, pendingDelivery: false, modifiedAt: now() };
      this.#store.append(botId, next);
      void this.#deliverResult(next);
    }
  }

  /** 打断一个分身（当前回合）。 */
  async abort(botId: string, avatarId: string): Promise<{ aborted: boolean }> {
    const record = this.#store.get(botId, avatarId);
    if (!record) {
      throw new ProtocolError("NOT_FOUND", `分身记录不存在：${avatarId}`, { avatarId });
    }
    if (isTerminal(record.status)) return { aborted: false };
    if (!record.turnId || !this.#abortTurn) return { aborted: false };
    const aborted = await this.#abortTurn(record.turnId);
    return { aborted };
  }

  /**
   * 启动兜底：把上次进程遗留的 running / queued 记录标成 failed 并回投一条提示。
   *
   * 不自动续跑 —— 分身上下文独立，续跑成本与不确定性都高于重开一个。
   */
  sweepOnBoot(): void {
    for (const bot of this.#bots.list()) {
      let stale: AvatarTask[];
      try {
        stale = this.#store
          .list(bot.id, { limit: 200 })
          .filter((a) => a.status === "queued" || a.status === "running");
      } catch {
        continue;
      }
      if (stale.length === 0) continue;
      for (const record of stale) {
        const endedAt = now();
        const next: AvatarTask = {
          ...record,
          status: "failed",
          error: "服务重启打断",
          endedAt,
          durationMs: endedAt - record.startedAt,
          modifiedAt: endedAt,
        };
        this.#store.append(bot.id, next);
        this.#bus.emit("avatar.completed", { avatar: next }, { botId: bot.id });
        this.#deliverInterrupted(next);
      }
      this.#log("info", `分身启动兜底：${bot.id} 有 ${stale.length} 条被打断`);
    }
    // 上次进程留下「跑完了、但结果还没投进主会话」的分身 → 此刻主会话是空闲的，直接补投。
    for (const bot of this.#bots.list()) {
      let pending: AvatarTask[];
      try {
        pending = this.#store.list(bot.id, { limit: 200 }).filter((a) => a.pendingDelivery === true);
      } catch {
        continue;
      }
      for (const avatar of pending) {
        const next: AvatarTask = { ...avatar, pendingDelivery: false, modifiedAt: now() };
        this.#store.append(bot.id, next);
        // 重启启动阶段补投的旧结果只展示、不自动触发回合（避免开机即集中唤醒）
        void this.#deliverResult(next, { autoContinue: false });
      }
    }
  }

  /** 删 Bot 的善后：丢内存引用（文件随目录一起消失）。 */
  removeBot(botId: string): void {
    for (const [turnId, active] of this.#active) {
      if (active.botId === botId) this.#active.delete(turnId);
    }
    this.#pending = this.#pending.filter((p) => p.botId !== botId);
    this.#pendingDelivery.delete(botId);
  }

  /** 列分身记录（最新在前）。 */
  list(botId: string, opts?: { limit?: number }): AvatarTask[] {
    return this.#store.list(botId, opts);
  }

  // ── 内部 ────────────────────────────────────────────────────────

  /**
   * 回投结果到本 Bot 主会话。投完发 `avatar.delivered`。
   *
   * - 默认（`continueOnResult !== true`）：走留言通道（不触发回合）+ 渠道直发；
   * - `continueOnResult === true`（且非主动中止、非启动兜底）：作为一次回合输入提交到主会话，
   *   自动唤醒继续处理（忙时由 TurnScheduler 排队）；触发的回合答复由 delivery 投递到渠道，
   *   不再直发原始结果，避免渠道收到两份。触发失败降级回留言通道。
   */
  async #deliverResult(
    avatar: AvatarTask,
    opts?: { autoContinue?: boolean },
  ): Promise<void> {
    const text = formatAvatarResult(avatar);
    const source: MessageSource = {
      kind: "avatar",
      role: "result",
      avatarId: avatar.id,
      ...(avatar.title ? { title: avatar.title } : {}),
      status: avatar.status,
      ...(avatar.durationMs !== undefined ? { durationMs: avatar.durationMs } : {}),
    };
    const shouldContinue =
      (opts?.autoContinue ?? true) &&
      avatar.continueOnResult === true &&
      avatar.status !== "aborted";
    if (shouldContinue && this.#scheduler.submit) {
      const chat = this.#resolveChat?.(avatar.botId);
      try {
        await this.#scheduler.submit(
          "bot",
          {
            botId: avatar.botId,
            text,
            source: { ...source, triggerTurn: true },
          },
          chat
            ? { delivery: { botId: avatar.botId, chatId: chat.chatId, channelId: chat.channelId } }
            : undefined,
        );
        this.#bus.emit("avatar.delivered", { avatar }, { botId: avatar.botId });
        return;
      } catch (err) {
        this.#log("error", `分身结果触发继续回合失败，降级为留言回投：${errText(err)}`);
      }
    }
    if (!this.#notes) {
      this.#log("warn", `分身「${avatar.title ?? avatar.id}」结果没有留言通道，只留在记录里`);
      // 没有留言通道 → 永远不会投递，把侧栏标签撤了（别留个绿勾挂着）
      this.#bus.emit("avatar.delivered", { avatar }, { botId: avatar.botId });
      return;
    }
    await this.#notes(avatar.botId, {
      text,
      source,
      ...(avatar.usage ? { usage: avatar.usage } : {}),
    })
      .then(() => {
        // 结果已经进了主会话 → 侧栏那条「绿勾」可以撤了
        this.#bus.emit("avatar.delivered", { avatar }, { botId: avatar.botId });
      })
      .catch((err: unknown) => {
        this.#log("error", `分身结果回投失败：${errText(err)}`);
      });
    // 渠道那边：以前靠「主会话跑一轮 + 回合结束投递」带过去，现在没回合了，直接发。
    if (this.#resolveChat?.(avatar.botId) && this.#sendToChannel) {
      void this.#sendToChannel(avatar.botId, text).catch((err: unknown) => {
        this.#log("warn", `分身结果发渠道失败：${errText(err)}`);
      });
    }
  }

  /** 重启打断的提示（一条，不冒充执行结果）。 */
  #deliverInterrupted(avatar: AvatarTask): void {
    const title = avatar.title ?? avatar.id;
    const text = `分身任务被打断 - ${title}\n服务重启，这个分身任务没有跑完（已标记失败）。` +
      `需要的话请在对话里说一声，重新开一个。`;
    const source: MessageSource = {
      kind: "avatar",
      role: "result",
      avatarId: avatar.id,
      ...(avatar.title ? { title: avatar.title } : {}),
      status: avatar.status,
      ...(avatar.durationMs !== undefined ? { durationMs: avatar.durationMs } : {}),
    };
    if (!this.#notes) return;
    void this.#notes(avatar.botId, { text, source }).catch((err: unknown) => {
      this.#log("error", `分身打断提示回投失败：${errText(err)}`);
    });
    if (this.#resolveChat?.(avatar.botId) && this.#sendToChannel) {
      void this.#sendToChannel(avatar.botId, text).catch((err: unknown) => {
        this.#log("warn", `分身打断提示发渠道失败：${errText(err)}`);
      });
    }
  }
}

/** 终态判定。 */
export function isTerminal(status: AvatarTask["status"]): boolean {
  return status === "completed" || status === "failed" || status === "aborted";
}

/** 状态中文标签。 */
export function avatarStatusLabel(status: AvatarTask["status"]): string {
  switch (status) {
    case "queued":
      return "排队中";
    case "running":
      return "运行中";
    case "completed":
      return "完成";
    case "failed":
      return "失败";
    case "aborted":
      return "已中止";
  }
}

/**
 * 分身结果正文（贴进主会话 / 发渠道的那一段）。
 *
 * 不再加「🟣 分身任务完成」抬头与「请核实后再向用户汇报」尾巴：
 * 它直接作为 Bot 的一条消息展示，不是给模型下的指令。
 */
export function formatAvatarResult(avatar: AvatarTask): string {
  if (avatar.status === "completed") return avatar.answer ?? "（无输出）";
  const why = avatar.error ?? (avatar.status === "aborted" ? "已中止" : "未知原因");
  return `分身任务${avatarStatusLabel(avatar.status)}：${why}`;
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
