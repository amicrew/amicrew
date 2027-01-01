/**
 * Bot 编排服务 —— 派发的业务编排层。
 *
 * 边界：
 *   - 知道 Bot 配置（BotRegistry）、知道怎么提交回合（TurnScheduler）、
 *     知道派发记录怎么落盘（BotDispatchStore）；
 *   - **不知道** pi、不知道文件格式、不知道 UI。
 *
 * 一次派发的完整链路：
 *   dispatch() → TurnScheduler.submit("bot") → 目标 Bot 的回合
 *             → 回合结束回调 onTurnFinished() → 记结果 + 发事件 + 回投主 Bot
 *
 * 深度 1：派发进来的回合与结果回投的回合都不能再派发（见 server/bots/tool.ts 护栏）。
 */
import fs from "node:fs";
import { BotRegistry } from "../registry.ts";
import { EventBus } from "../../events/bus.ts";
import { ensureDir, paths } from "../../paths.ts";
import { ProtocolError } from "../../protocol/errors.ts";
import { shortId, now } from "../../protocol/ids.ts";
import type { Bot, BotDispatch, MessageSource, Turn } from "../../protocol/types.ts";
import { writePrompt } from "../../prompts/store.ts";
import { avatarChoicesText, isAvatarId } from "../avatars.ts";
import { BotDispatchStore } from "./store.ts";
import {
  MAX_ANSWER_LENGTH,
  MAX_BOTS,
  MAX_CONCURRENT_DISPATCHES,
  MAX_PROMPT_LENGTH,
  SUMMARY_MAX,
  type ChatResolver,
  type CreateBotInput,
  type DispatchNoteNotifier,
  type DispatchTurnSubmitter,
  type RuntimeStateView,
} from "./types.ts";

// 限额常量从 types.ts 转出 —— 调用方（含工具与测试）从 service.ts 一处取即可。
export {
  MAX_ANSWER_LENGTH,
  MAX_BOTS,
  MAX_CONCURRENT_DISPATCHES,
  MAX_PROMPT_LENGTH,
  SUMMARY_MAX,
} from "./types.ts";
export type {
  ChatResolver,
  CreateBotInput,
  DispatchNoteNotifier,
  DispatchTurnSubmitter,
  RuntimeStateView,
};

export type BotDispatchServiceOptions = {
  bots: BotRegistry;
  bus: EventBus;
  scheduler: DispatchTurnSubmitter;
  store: BotDispatchStore;
  /** 当前会话解析器（渠道层提供）；没有则不往渠道同步结果。 */
  resolveChat?: ChatResolver;
  /** 留言通道：把结果直接贴进发起方主会话（不触发回合）。 */
  notes?: DispatchNoteNotifier;
  /** 直接往渠道发一条消息（结果同步到飞书用）；不传则只在会话里可见。 */
  sendToChannel?: (botId: string, text: string) => Promise<unknown>;
  /** 打断目标 Bot 的当前回合（abort 动作）。 */
  abortTurn?: (botId: string) => Promise<boolean>;
  /** 运行时状态查询（status 动作）。 */
  runtimeState?: (botId: string) => RuntimeStateView;
  /** Bot 被删除时的善后（停运行时 / 停渠道 / 停定时任务）。 */
  onBotDeleted?: (botId: string) => void;
  log?: (level: "info" | "warn" | "error", message: string) => void;
};

/** 一次派发的上下文（内存态）。 */
type ActiveDispatch = {
  dispatchId: string;
  requesterBotId: string;
  targetBotId: string;
};

export class BotDispatchService {
  #bots: BotRegistry;
  #bus: EventBus;
  #scheduler: DispatchTurnSubmitter;
  #store: BotDispatchStore;
  #resolveChat: ChatResolver | undefined;
  #notes: DispatchNoteNotifier | undefined;
  #sendToChannel: ((botId: string, text: string) => Promise<unknown>) | undefined;
  #abortTurn: ((botId: string) => Promise<boolean>) | undefined;
  #runtimeState: ((botId: string) => RuntimeStateView) | undefined;
  #onBotDeleted: ((botId: string) => void) | undefined;
  #log: (level: "info" | "warn" | "error", message: string) => void;

  /** turnId → 正在跑的派发。 */
  #active = new Map<string, ActiveDispatch>();
  /** 已提交但还没拿到 turnId 的派发（防 submit 与回合结束的竞态）。 */
  #pending: ActiveDispatch[] = [];
  constructor(opts: BotDispatchServiceOptions) {
    this.#bots = opts.bots;
    this.#bus = opts.bus;
    this.#scheduler = opts.scheduler;
    this.#store = opts.store;
    this.#resolveChat = opts.resolveChat;
    this.#notes = opts.notes;
    this.#sendToChannel = opts.sendToChannel;
    this.#abortTurn = opts.abortTurn;
    this.#runtimeState = opts.runtimeState;
    this.#onBotDeleted = opts.onBotDeleted;
    this.#log = opts.log ?? (() => {});
  }

  // ── Bot CRUD（走同一个 BotRegistry，事件也复用）──────────────────

  listBots(): Bot[] {
    return this.#bots.list();
  }

  getBot(botId: string): Bot {
    return this.#bots.get(botId);
  }

  /** 创建 Bot（工具入口）。 */
  createBot(input: CreateBotInput): Bot {
    const name = input.name?.trim();
    if (!name) {
      throw new ProtocolError("INVALID_ARGUMENT", "Bot 名称不能为空", { field: "name" });
    }
    if (this.#bots.list().length >= MAX_BOTS) {
      throw new ProtocolError(
        "CONFLICT",
        `Bot 数量已达上限（${MAX_BOTS}）—— 先删掉不用的再创建`,
        { limit: MAX_BOTS },
      );
    }
    validateAvatar(input.avatar);
    // 工作目录缺省：放在自己的 bot 目录下 —— 别把用户的家目录当默认工作区。
    // 用户指定的工作目录必须**已存在** —— 模型不该在磁盘上乱建目录。
    const workspacePath = input.workspacePath?.trim() || "";
    const botId = shortId("bot");
    const target = workspacePath || defaultWorkspacePath(botId);
    if (workspacePath && !fs.existsSync(workspacePath)) {
      throw new ProtocolError(
        "INVALID_ARGUMENT",
        `工作目录不存在：${workspacePath}（先建好目录，或省略 workspacePath 用默认目录）`,
        { field: "workspacePath" },
      );
    }
    const bot = this.#bots.create({
      id: botId,
      name,
      workspacePath: target,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.avatar ? { avatar: input.avatar } : {}),
      ...(input.tag !== undefined ? { tag: input.tag } : {}),
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      ...(input.thinkingLevel !== undefined
        ? { thinkingLevel: input.thinkingLevel as Bot["thinkingLevel"] }
        : {}),
    });
    // 提示词落在 AGENT.md（不是 bot.json 字段）—— 建 Bot 时一并写入，
    // 免得调用方再补一次 prompt.set 才能定下这个 Bot 的角色。
    if (input.botPrompt !== undefined) writePrompt("bot", bot.id, input.botPrompt);
    // 立刻分配 sessionId：只是往 bot.json 写一个 id，不建会话文件（零成本），
    // 但让「Bot ↔ 会话」的映射从创建那一刻就是确定的。
    const sessionId = this.#bots.ensureSessionId(bot.id);
    // 默认工作目录建出来（子 bot 的会话要用它当 cwd）
    if (!workspacePath) ensureDir(target);
    this.#bus.emit("bot.created", { bot: { ...bot, sessionId } }, { botId: bot.id });
    return { ...bot, sessionId };
  }

  /** 修改 Bot（工具入口）。 */
  updateBot(
    botId: string,
    patch: {
      name?: string;
      description?: string;
      /** Bot 提示词：写进 `bots/<id>/AGENT.md`（不是 bot.json 字段）。 */
      botPrompt?: string;
      avatar?: string;
      tag?: string;
      workspacePath?: string;
      modelId?: string;
      thinkingLevel?: string;
    },
  ): Bot {
    const current = this.#bots.get(botId);
    const next: Parameters<BotRegistry["update"]>[1] = {};
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!name) throw new ProtocolError("INVALID_ARGUMENT", "Bot 名称不能为空", { botId });
      next.name = name;
    }
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.avatar !== undefined) {
      validateAvatar(patch.avatar);
      next.avatar = patch.avatar;
    }
    if (patch.tag !== undefined) next.tag = patch.tag;
    if (patch.workspacePath !== undefined) next.workspacePath = patch.workspacePath;
    if (patch.modelId !== undefined) next.modelId = patch.modelId;
    if (patch.thinkingLevel !== undefined) {
      next.thinkingLevel = patch.thinkingLevel as Bot["thinkingLevel"];
    }
    if (Object.keys(next).length === 0 && patch.botPrompt === undefined) {
      throw new ProtocolError("INVALID_ARGUMENT", "没有要更新的字段", { botId });
    }
    // 提示词不进 bot.json —— 直接写 AGENT.md；它与 registry 的 patch 无关
    if (patch.botPrompt !== undefined) writePrompt("bot", botId, patch.botPrompt);
    const bot = Object.keys(next).length > 0 ? this.#bots.update(botId, next) : current;
    this.#bus.emit("bot.updated", { bot }, { botId: bot.id });
    return bot;
  }

  /** 删除 Bot（软删）。 */
  deleteBot(botId: string): void {
    const bot = this.#bots.get(botId);
    if (bot.isPrimary) {
      throw new ProtocolError("PRIMARY_BOT_IMMUTABLE", "主 Bot 不可删除", { botId });
    }
    // 先停运行时与渠道 —— 否则飞书长连接还会往已删的 Bot 发消息。
    this.#onBotDeleted?.(botId);
    this.#bots.delete(botId);
    this.#bus.emit("bot.deleted", { botId }, { botId });
  }

  // ── 状态 ────────────────────────────────────────────────────────

  /** Bot 的工作状态（聚合 Bot 配置 + 运行时 + 最近派发）。 */
  statusOf(botId: string): Record<string, unknown> {
    const bot = this.#bots.get(botId);
    const rt = this.#runtimeState?.(botId);
    const recent = this.#recentDispatchTo(botId);
    return {
      id: bot.id,
      name: bot.name,
      description: bot.description,
      tag: bot.tag,
      isPrimary: bot.isPrimary,
      status: bot.status,
      workspacePath: bot.workspacePath,
      promptFile: paths.botPromptFile(bot.id),
      modelId: bot.modelId,
      thinkingLevel: bot.thinkingLevel,
      runningTurnId: rt?.runningTurnId,
      queueLength: rt?.queueLength ?? 0,
      lastInputAt: bot.lastInputAt,
      lastDurationMs: bot.lastDurationMs,
      lastPromptPreview: bot.lastPromptPreview,
      channelEnabled: (bot.channels ?? []).some((c) => c.enabled),
      cronTaskCount: bot.cronTaskIds.length,
      recentDispatch: recent
        ? {
            dispatchId: recent.id,
            status: recent.status,
            startedAt: recent.startedAt,
            durationMs: recent.durationMs,
          }
        : undefined,
    };
  }

  // ── 派发 ────────────────────────────────────────────────────────

  /**
   * 派一个任务给目标 Bot。
   *
   * 立即返回「启动回执」—— 回合在后台跑，结果完成后回投主 Bot 会话。
   */
  async dispatch(
    requesterBotId: string,
    targetBotId: string,
    prompt: string,
    opts?: { continueOnResult?: boolean },
  ): Promise<BotDispatch> {
    const text = prompt?.trim();
    if (!text) {
      throw new ProtocolError("INVALID_ARGUMENT", "派发指令不能为空", { field: "prompt" });
    }
    if (text.length > MAX_PROMPT_LENGTH) {
      throw new ProtocolError(
        "PAYLOAD_TOO_LARGE",
        `派发指令过长（${text.length} 字，上限 ${MAX_PROMPT_LENGTH}）`,
        { field: "prompt" },
      );
    }
    if (targetBotId === requesterBotId) {
      throw new ProtocolError("INVALID_ARGUMENT", "不能把任务派发给自己", { targetBotId });
    }
    const target = this.#bots.get(targetBotId);

    // 并发限额：同时在跑的派发不能超过上限（防一次 prompt 派 20 个）。
    const inflight = this.#store
      .list(requesterBotId, { limit: 100 })
      .filter((d) => d.status === "running" || d.status === "queued").length;
    if (inflight >= MAX_CONCURRENT_DISPATCHES) {
      throw new ProtocolError(
        "RATE_LIMITED",
        `同时在跑的派发已达上限（${MAX_CONCURRENT_DISPATCHES}）—— 等前面的跑完再派`,
        { limit: MAX_CONCURRENT_DISPATCHES },
      );
    }

    const record: BotDispatch = {
      id: shortId("dsp"),
      requesterBotId,
      targetBotId,
      targetName: target.name,
      prompt: text,
      status: "running",
      ...(opts?.continueOnResult === true ? { continueOnResult: true } : {}),
      startedAt: now(),
      createdAt: now(),
      modifiedAt: now(),
    };
    this.#store.append(requesterBotId, record);
    this.#bus.emit("bot.dispatch.started", { dispatch: record }, { botId: requesterBotId });

    const active: ActiveDispatch = {
      dispatchId: record.id,
      requesterBotId,
      targetBotId,
    };
    this.#pending.push(active);

    try {
      const source: MessageSource = {
        kind: "bot",
        role: "dispatch",
        fromBotId: requesterBotId,
        // 名字快照：txt 重建路径没有注册表，只能靠这里带上
        ...this.#nameOf(requesterBotId),
        dispatchId: record.id,
      };
      const res = await this.#scheduler.submit("bot", {
        botId: targetBotId,
        text,
        source,
      });
      const idx = this.#pending.indexOf(active);
      if (idx >= 0) this.#pending.splice(idx, 1);

      // 竞态：回合在 submit 返回前就结束了（模型立即报错等边界）——
      // 那时 onTurnFinished 已经从 pending 里把它收走了，这里不能再登记成活跃。
      const settled = this.#store.get(requesterBotId, record.id);
      if (!settled || !isTerminal(settled.status)) {
        this.#active.set(res.turnId, active);
      }

      const updated: BotDispatch = {
        ...record,
        turnId: res.turnId,
        sessionId: this.#bots.tryGet(targetBotId)?.sessionId,
        status: res.queued ? "queued" : "running",
        modifiedAt: now(),
      };
      this.#store.append(requesterBotId, updated);
      return updated;
    } catch (err) {
      const idx = this.#pending.indexOf(active);
      if (idx >= 0) this.#pending.splice(idx, 1);
      const message = errText(err);
      const failed: BotDispatch = {
        ...record,
        status: "failed",
        error: message,
        endedAt: now(),
        durationMs: 0,
        modifiedAt: now(),
      };
      this.#store.append(requesterBotId, failed);
      this.#bus.emit("bot.dispatch.completed", { dispatch: failed }, { botId: requesterBotId });
      this.#log("error", `派发给「${target.name}」失败：${message}`);
      throw err;
    }
  }

  /**
   * 回合结束回调 —— 收口派发结果 + 回投主 Bot。
   *
   * 由 RuntimePool 的回合结束回调驱动（见 server/index.ts 接线）。
   */
  onTurnFinished(turn: Turn): void {
    let active = this.#active.get(turn.id);
    if (!active) {
      // 竞态兜底：回合在 submit 返回前就结束了 —— 从 pending 里取该 Bot 最早的一条
      const idx = this.#pending.findIndex((p) => p.targetBotId === turn.botId);
      if (idx < 0) return;
      active = this.#pending.splice(idx, 1)[0]!;
    } else {
      this.#active.delete(turn.id);
    }

    const record = this.#store.get(active.requesterBotId, active.dispatchId);
    if (!record) return;

    const failed = turn.status === "failed";
    const aborted = turn.status === "aborted";
    const endedAt = now();
    const next: BotDispatch = {
      ...record,
      status: failed ? "failed" : aborted ? "aborted" : "completed",
      endedAt,
      durationMs: turn.durationMs ?? endedAt - record.startedAt,
      modifiedAt: endedAt,
    };
    if (turn.answer) {
      next.answer = turn.answer.slice(0, MAX_ANSWER_LENGTH);
      next.summary = turn.answer.slice(0, SUMMARY_MAX);
    }
    if (failed) next.error = turn.error?.message ?? "回合失败";
    else if (aborted) next.error = "已中止";

    this.#store.append(active.requesterBotId, next);
    this.#bus.emit(
      "bot.dispatch.completed",
      { dispatch: next },
      { botId: active.requesterBotId, turnId: turn.id },
    );
    this.#deliverResult(next);
  }

  /** 打断一次派发（目标 Bot 的当前回合）。 */
  async abort(requesterBotId: string, dispatchId: string): Promise<{ aborted: boolean }> {
    const record = this.#store.get(requesterBotId, dispatchId);
    if (!record) {
      throw new ProtocolError("NOT_FOUND", `派发记录不存在：${dispatchId}`, { dispatchId });
    }
    if (isTerminal(record.status)) return { aborted: false };
    if (!this.#abortTurn) return { aborted: false };
    const aborted = await this.#abortTurn(record.targetBotId);
    return { aborted };
  }

  // ── 记录查询 ────────────────────────────────────────────────────

  /** 列派发记录（发起方视角）。 */
  listDispatches(
    requesterBotId: string | undefined,
    opts?: { limit?: number; targetBotId?: string },
  ): BotDispatch[] {
    if (!requesterBotId) return this.#store.listAll({ limit: opts?.limit ?? 50 });
    return this.#store.list(requesterBotId, opts);
  }

  /** 取单条派发记录。 */
  getDispatch(requesterBotId: string, dispatchId: string): BotDispatch {
    const record = this.#store.get(requesterBotId, dispatchId);
    if (!record) {
      throw new ProtocolError("NOT_FOUND", `派发记录不存在：${dispatchId}`, { dispatchId });
    }
    return record;
  }

  // ── 内部 ────────────────────────────────────────────────────────

  /** 来源 bot 的名字快照（`fromBotName`）—— 快照不了就省略，读的时候退回 id。 */
  #nameOf(botId: string): { fromBotName?: string } {
    const name = this.#bots.tryGet(botId)?.name;
    return name ? { fromBotName: name } : {};
  }

  /**
   * 回投结果到发起方主会话。
   *
   * - 默认：留言贴回（不触发回合，以子 Bot 名义贴在左侧）+ 渠道直发；
   * - `continueOnResult === true`（且非主动中止）：作为回合输入提交给发起方主会话，
   *   忙时由 TurnScheduler 走 FIFO 排队；回合答复经 delivery 发渠道，不重复直发原文。
   *   触发失败时降级为留言 + 渠道直发，保证结果不丢。
   */
  #deliverResult(dispatch: BotDispatch): void {
    const text = formatDispatchResult(dispatch);
    const source: MessageSource = {
      kind: "bot",
      role: "result",
      fromBotId: dispatch.targetBotId,
      ...this.#nameOf(dispatch.targetBotId),
      dispatchId: dispatch.id,
      ...(dispatch.status === "completed" || dispatch.status === "failed" || dispatch.status === "aborted"
        ? { status: dispatch.status }
        : {}),
      ...(dispatch.durationMs !== undefined ? { durationMs: dispatch.durationMs } : {}),
    };
    if (dispatch.continueOnResult === true && dispatch.status !== "aborted") {
      void this.#submitContinuation(dispatch.requesterBotId, dispatch.id, text, source);
      return;
    }
    this.#deliverNote(dispatch.requesterBotId, dispatch.id, text, source);
  }

  /** 把结果作为一次回合输入提交到发起方主会话；失败降级为留言回投。 */
  async #submitContinuation(
    requesterBotId: string,
    dispatchId: string,
    text: string,
    source: Extract<MessageSource, { kind: "bot" }>,
  ): Promise<void> {
    const chat = this.#resolveChat?.(requesterBotId);
    try {
      await this.#scheduler.submit(
        "bot",
        {
          botId: requesterBotId,
          text,
          source: { ...source, triggerTurn: true },
        },
        chat
          ? { delivery: { botId: requesterBotId, chatId: chat.chatId, channelId: chat.channelId } }
          : undefined,
      );
    } catch (err) {
      this.#log("error", `派发结果触发继续回合失败，降级为留言回投：${errText(err)}`);
      this.#deliverNote(requesterBotId, dispatchId, text, source);
    }
  }

  /** 纯展示回投：留言 + 渠道直发原文。 */
  #deliverNote(requesterBotId: string, dispatchId: string, text: string, source: MessageSource): void {
    if (!this.#notes) {
      this.#log("warn", `派发结果没有留言通道，只留在记录里：${dispatchId}`);
      return;
    }
    void this.#notes(requesterBotId, { text, source }).catch((err: unknown) => {
      this.#log("error", `派发结果回投失败：${errText(err)}`);
    });
    // 渠道那边直接发一份（以前靠回投回合的投递带过去，现在没回合了）。
    if (this.#resolveChat?.(requesterBotId) && this.#sendToChannel) {
      void this.#sendToChannel(requesterBotId, text).catch((err: unknown) => {
        this.#log("warn", `派发结果发渠道失败：${errText(err)}`);
      });
    }
  }

  /** 最近一次「派给某个 Bot」的记录（跨发起方扫描）。 */
  #recentDispatchTo(targetBotId: string): BotDispatch | undefined {
    return this.#store.listAll({ limit: 100 }).find((d) => d.targetBotId === targetBotId);
  }
}

/** 终态判定。 */
export function isTerminal(status: BotDispatch["status"]): boolean {
  return status === "completed" || status === "failed" || status === "aborted";
}

/** 状态中文标签。 */
export function dispatchStatusLabel(status: BotDispatch["status"]): string {
  switch (status) {
    case "running":
      return "运行中";
    case "queued":
      return "排队中";
    case "completed":
      return "完成";
    case "failed":
      return "失败";
    case "aborted":
      return "已中止";
    case "timeout":
      return "超时";
  }
}

/**
 * 派发结果的回投正文。
 *
 * 直接作为子 Bot 的一条结果消息展示（左侧），不是给模型下的指令：
 * 成功时就是答复原文，失败 / 中止给一行原因。
 */
export function formatDispatchResult(dispatch: BotDispatch): string {
  if (dispatch.status === "completed") return dispatch.answer ?? "（无输出）";
  const label = dispatchStatusLabel(dispatch.status);
  const why = dispatch.status === "aborted" ? "已中止" : (dispatch.error ?? "未知原因");
  return `派发任务${label}：${why}`;
}

/** 新建 Bot 的默认工作目录（放在该 Bot 自己的目录下）。 */
function defaultWorkspacePath(botId: string): string {
  return paths.botWorkspaceDir(botId);
}

/** 头像必须是内置预设 id（空 / 不传 = 名称首字头像，不校验）。 */
function validateAvatar(avatar: string | undefined): void {
  if (avatar === undefined || avatar === "") return;
  if (!isAvatarId(avatar)) {
    throw new ProtocolError(
      "INVALID_ARGUMENT",
      `未知头像预设：${avatar}（可选：${avatarChoicesText()}；不想用预设就不传，用名称首字头像）`,
      { field: "avatar" },
    );
  }
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
