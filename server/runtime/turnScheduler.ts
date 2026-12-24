/**
 * 回合调度器 —— 单 Bot 串行、跨 Bot 并行。
 *
 * 忙时分流：
 *   - UI 发送时该 Bot 正忙 → 交给**连续对话**分流（插进当前回合 / 排下一轮）；
 *   - 渠道发送时该 Bot 正忙 → 同上；
 *   - cron / Bot 派发时该 Bot 正忙 → 进 per-Bot FIFO 队列（机器生成的提示词
 *     不参与判定，插队没有意义，只会污染正在跑的任务）。
 *
 * 为什么不让 pi 自己排队：pi 的 steer / followUp 语义是"插进当前回合"，
 * 与"排队等下一个回合"不是一回事，UI 侧需要能明确区分「已排队」与「已插入」。
 */
import { logError } from "../log.ts";
import { ProtocolError } from "../protocol/errors.ts";
import { shortId } from "../protocol/ids.ts";
import type { MessageSource } from "../protocol/types.ts";
import type { ContinuityService } from "./continuity.ts";
import type { JudgeVerdict } from "./continuityJudge.ts";
import type { PendingItem, QueueFeed } from "./queueFeed.ts";
import type { PendingQueueStore, StoredQueueItem } from "./pendingQueueStore.ts";

/** 调度器只需要运行时的这几个能力（便于测试替身）。 */
export interface BotRuntimeLike {
  readonly isBusy: boolean;
  send(
    input: {
      text: string;
      source: MessageSource;
      platformEventId?: string;
      /** 附件句柄（上传 id）—— 运行时按句柄查真实文件。 */
      attachmentRefs?: string[];
    },
    ids?: { messageId: string; turnId: string },
  ): Promise<{ messageId: string; turnId: string }>;
  steer(
    text: string,
    opts?: { source?: MessageSource; messageId?: string; attachmentRefs?: string[] },
  ): Promise<boolean>;
  abort(): Promise<boolean>;
  waitIdle(): Promise<void>;
  /** 当前活跃回合的 id（没有进行中的回合时为 undefined）。 */
  readonly activeTurnId?: string | undefined;
  /** 当前模型引用（`provider/modelId`）—— 判定器默认用它。 */
  readonly modelRef?: string | undefined;
  /** 当前正在进行的任务摘要（判定器用）；没有进行中的回合时为 undefined。 */
  currentTaskSummary?(): string | undefined;
  /**
   * 尝试把输入当扩展命令执行（命中已注册命令则不建回合）。
   * 可选：测试替身可以不实现。
   */
  tryRunCommand?(text: string): Promise<boolean>;
}

/** 运行时来源。 */
export interface RuntimeProvider {
  get(botId: string): Promise<BotRuntimeLike>;
  peek(botId: string): BotRuntimeLike | undefined;
  isBusy(botId: string): boolean;
  /**
   * 取一条**独立会话**的临时运行时（定时任务的 `target=session` 用）。
   *
   * 可选 —— 测试替身可以不给；缺失时 `submitDetached` 报 `UNSUPPORTED`。
   */
  openCron?(botId: string, sessionId: string): Promise<BotRuntimeLike>;
  /**
   * 取一条**独立会话**的临时运行时，带类型（cron / avatar 分开的会话目录）。
   *
   * 可选 —— 没有时退回 `openCron`（老测试替身）。
   */
  openDetached?(
    botId: string,
    sessionId: string,
    kind: "cron" | "avatar",
  ): Promise<BotRuntimeLike>;
}

export type SubmitOrigin = "ui" | "channel" | "cron" | "restart" | "bot";

export type SubmitInput = {
  botId: string;
  text: string;
  source: MessageSource;
  platformEventId?: string;
  /** 本回合临时指定模型（`provider/modelId`）；缺省用 Bot 配置的模型。 */
  modelId?: string;
  /** 本回合临时指定思考级别；缺省用 Bot 配置的。 */
  thinkingLevel?: string;
  /**
   * 附件句柄（上传 id）。
   *
   * 传的是**句柄**而不是路径 —— 路径由服务端按句柄查自己的索引解析，
   * 客户端无法指定服务端要读哪个文件。
   */
  attachmentRefs?: string[];
};

/**
 * 出站投递目标。
 *
 * 在回合**启动前**登记 —— 回合有可能在 submit 返回前就结束（模型立即报错等边界），
 * 晚一步登记就会丢投递。
 */
export type DeliveryTarget = {
  botId: string;
  chatId: string;
  /** 哪个平台的会话（缺省由渠道层按会话 id 推断）。 */
  channelId?: string;
  /** 回复到哪条消息；定时任务的结果一般留空（作为新消息发到会话）。 */
  replyTo?: string;
};

/** 投递登记器（由渠道层实现）。 */
export type DeliveryRegistry = {
  register(turnId: string, target: DeliveryTarget): void;
};

export type SchedulerOptions = {
  /** 投递登记器（可选）：回合启动前登记出站目标。 */
  delivery?: DeliveryRegistry;
  /** 连续对话服务（可选）：忙时把新消息分流到「轮内补充 / 下一轮」。 */
  continuity?: ContinuityService;
  /** 排队快照推送出口（排队面板用）：入队 / 出队时推一次全量快照。 */
  queueFeed?: QueueFeed;
  /** 下一轮队列的落盘快照（可选）：传了则重启后能恢复排队中的消息。 */
  queueStore?: PendingQueueStore;
  /**
   * amicrew 内置斜杠命令（`/model` 等）。
   *
   * 返回 undefined = 不是内置命令，继续走 pi 扩展命令 / 正常回合。
   * 放在这里（而不是 pi 扩展里）是因为它**不依赖 session** ——
   * 429 配额耗尽时正是「会话还在、模型不能用」，此时唯一能自救的就是切模型。
   */
  builtins?: BuiltinRunner;
  /**
   * 每条要进主会话的消息开回合前的钩子（同步、必须便宜）。
   *
   * 唯一使用者是按天划分会话 + 复盘昨天（`DailyRollover.beforeTurn`）：它只确认
   * 「今天还没有会话文件」就打换会话标记，再把复盘丢到后台。异常必须自己吞掉 ——
   * 所以这里不接返回值、不 await，绝不能因为跨天划分让用户的消息失败。
   */
  beforeTurn?: (botId: string) => void;
};

/** 内置命令执行器签名。 */
export type BuiltinRunner = (
  text: string,
  botId: string,
) => Promise<{ reply: string } | undefined>;

export type SubmitResult = {
  messageId: string;
  turnId: string;
  /** true 表示进了队列（渠道路径）。 */
  queued: boolean;
  /** true 表示这次输入被当作命令（内置 / 扩展）执行了，**没有回合**。 */
  command?: boolean;
  /**
   * 命令的回复文本（多行，第一行是摘要）。
   *
   * 内置命令不建回合 → 没有 assistant 消息可回传，渠道侧必须靠它作答；
   * web 侧取第一行弹 toast。扩展命令没有这个字段（回复由扩展自己发）。
   */
  reply?: string;
  /**
   * 这次输入的去向（新增字段，旧客户端忽略即可）：
   *   - `started` —— 正常开了一轮；
   *   - `steer`   —— 插进了正在跑的那一回合；
   *   - `queued`  —— 排进了下一轮。
   */
  disposition?: "started" | "steer" | "queued";
};

type QueueItem = {
  input: SubmitInput;
  ids: { messageId: string; turnId: string };
  /** 入队时刻（排队面板上显示「挂多久了」）。 */
  createdAt: number;
  /**
   * 出站投递目标（渠道消息才有）。
   *
   * 存在队列表里而不是只靠 `#delivery` 登记：重启恢复时要重新登记一次，
   * 否则恢复出来的回合结果回不到原会话。
   */
  delivery?: DeliveryTarget;
};

/**
 * 排队项的最大恢复年龄。
 *
 * 超过这个时间还没跑的消息，重启后不再补跑 —— 几天前挂着的补充突然开跑，
 * 用户只会觉得服务中邪了。与重启会话恢复的 24h 窗口同一条口径。
 */
const DEFAULT_QUEUE_RESTORE_MAX_AGE_MS = 24 * 3600_000;

export class TurnScheduler {
  #pool: RuntimeProvider;
  /** 每 Bot 一条队列 */
  #queues = new Map<string, QueueItem[]>();
  /** 每 Bot 是否正在跑一个回合 */
  #running = new Set<string>();
  #delivery: DeliveryRegistry | undefined;
  #continuity: ContinuityService | undefined;
  /** 每 Bot 的判定/落地串行链 —— 保证「到达顺序 = 落地顺序」。 */
  #chains = new Map<string, Promise<void>>();
  /** 每 Bot 是否已有 drain 在跑 —— 避免两个 drain 同时取队列（会并发跑两轮）。 */
  #draining = new Set<string>();
  #queueFeed: QueueFeed | undefined;
  #builtins: BuiltinRunner | undefined;
  #beforeTurn: ((botId: string) => void) | undefined;
  /** 排队面板下那份「下一轮」的落盘快照（重启不丢）；不传则不落盘。 */
  #queueStore: PendingQueueStore | undefined;

  constructor(pool: RuntimeProvider, opts?: SchedulerOptions) {
    this.#pool = pool;
    this.#delivery = opts?.delivery;
    this.#continuity = opts?.continuity;
    this.#queueFeed = opts?.queueFeed;
    this.#builtins = opts?.builtins;
    this.#beforeTurn = opts?.beforeTurn;
    this.#queueStore = opts?.queueStore;
  }

  /**
   * 把落盘的排队项重新入队（进程启动后调一次）。
   *
   * 只重建「还没开跑」的项 —— 它们从没进过会话，重启后本就应该照样挂着。
   * 不重放判定 / 不重放 steer：那一刻的上下文早就不在了，只能当「下一轮」。
   *
   * 过期的项直接丢：几天前挂着的消息已经没人等它了，突然跑起来反而像闹鬼
   * （与重启会话恢复的 24h 窗口同一条口径）。
   */
  restorePending(
    items: readonly StoredQueueItem[],
    opts?: { maxAgeMs?: number; now?: () => number },
  ): number {
    if (items.length === 0) return 0;
    const now = opts?.now?.() ?? Date.now();
    const maxAge = opts?.maxAgeMs ?? DEFAULT_QUEUE_RESTORE_MAX_AGE_MS;
    const touched = new Set<string>();
    let restored = 0;
    for (const item of items) {
      if (maxAge > 0 && now - item.createdAt > maxAge) continue;
      const queue = this.#queues.get(item.input.botId) ?? [];
      queue.push(item);
      this.#queues.set(item.input.botId, queue);
      touched.add(item.input.botId);
      restored++;
      // 投递目标重新登记：恢复的回合出队后仍要回原来的会话
      if (item.delivery) this.#registerDelivery(item.ids.turnId, item.delivery);
    }
    this.#persist();
    for (const botId of touched) {
      this.#queueFeed?.publish(botId);
      void this.#drain(botId);
    }
    return restored;
  }

  /** 设置回合前钩子（跨天划分为主：调度器先建、记忆服务后建，只能后置）。 */
  setBeforeTurn(hook: ((botId: string) => void) | undefined): void {
    this.#beforeTurn = hook;
  }

  /**
   * 设置投递登记器（渠道层实现）。
   *
   * 装配顺序：TurnScheduler 先建（它需要 RuntimePool），渠道层后建（它需要 TurnScheduler），
   * 所以登记器只能后置。
   */
  setDeliveryRegistry(registry: DeliveryRegistry): void {
    this.#delivery = registry;
  }

  /**
   * 提交一次输入。
   *
   * 渠道路径忙时**立即**返回 `queued: true` ——
   * 不能等回合跑完才返回，否则渠道侧会一直挂着。
   * messageId / turnId 在入队时就分配好，轮到执行时沿用同一个 id。
   *
   * cron 路径与渠道同语义（忙时排队），但**不允许丢**：
   * 定时任务是用户明确要求发生的事，不能因为 Bot 正忙就丢掉这次执行。
   *
   * @param opts.delivery 出站投递目标；在回合启动前登记。
   */
  async submit(
    origin: SubmitOrigin,
    input: SubmitInput,
    opts?: { delivery?: DeliveryTarget },
  ): Promise<SubmitResult> {
    const busy = this.#pool.isBusy(input.botId) || this.#running.has(input.botId);

    // 命令旁路：不建回合、不进模型上下文。
    // cron 与 bot 不走这条路 —— 定时任务提示词与派发指令都是机器生成的，
    // 不该被当成命令（派发的正文可能以 / 开头）。
    if (origin !== "cron" && origin !== "bot" && input.text.startsWith("/")) {
      // ① amicrew 内置命令优先：它不取运行时，所以 429 导致会话不可用 / 模型不可用
      //    时仍然能执行（切模型是配置写入，不需要模型参与）。
      const builtin = await this.#builtins?.(input.text, input.botId);
      if (builtin) {
        return {
          messageId: shortId("msg"),
          turnId: shortId("turn"),
          queued: false,
          command: true,
          reply: builtin.reply,
        };
      }
      // ② 没命中内置命令 → 交给 pi 扩展命令（原逻辑）。
      const runtime = await this.#pool.get(input.botId);
      const handled = await runtime.tryRunCommand?.(input.text);
      if (handled) {
        return { messageId: shortId("msg"), turnId: shortId("turn"), queued: false, command: true };
      }
    }

    if (busy && origin === "ui" && !this.#continuityApplies(origin)) {
      throw new ProtocolError("BOT_BUSY", `Bot is busy: ${input.botId}`, { botId: input.botId });
    }

    // 跨天划分：命令不进这里（命令不建回合、也不落 jsonl）
    try {
      this.#beforeTurn?.(input.botId);
    } catch {
      /* 钩子自己该处理异常；再包一层，绝不让它拦住用户的会话 */
    }

    const ids = { messageId: shortId("msg"), turnId: shortId("turn") };

    // 忙 → 连续对话分流（插进当前回合 / 排下一轮）
    if (busy && this.#continuityApplies(origin)) {
      const outcome = await this.#resolveContinuity(input, ids);
      if (outcome.kind === "steer") {
        // steer 不开新回合 → **不登记投递目标**（回复随当前回合一起回去）
        const activeTurnId = this.#activeTurnIdOf(input.botId);
        return {
          messageId: ids.messageId,
          turnId: activeTurnId ?? ids.turnId,
          queued: false,
          disposition: "steer",
        };
      }
      if (outcome.kind === "next") {
        this.#registerDelivery(ids.turnId, opts?.delivery);
        this.#enqueue(input, ids, opts?.delivery);
        return { ...ids, queued: true, disposition: "queued" };
      }
      // outcome.kind === "idle" —— 判定期间当前回合结束了 → 当成一条新输入开一轮
      this.#registerDelivery(ids.turnId, opts?.delivery);
      const stillBusy = this.#pool.isBusy(input.botId) || this.#running.has(input.botId);
      if (stillBusy || this.#draining.has(input.botId)) {
        // 还有回合在跑 / 有 drain 在跑 → 交给队列（语义上就是「下一轮」）。
        // 直接开一轮会与队列里的项并发跑，破坏「单 Bot 串行」。
        this.#enqueue(input, ids, opts?.delivery);
        return { ...ids, queued: true, disposition: "queued" };
      }
      const res = await this.#run(input, ids);
      return { ...res, disposition: "started" };
    }

    // 投递目标在**分配 id 之后、启动回合之前**登记 —— 排队路径也在这里登记，
    // 出队时沿用同一个 turnId，投递目标不会丢。
    this.#registerDelivery(ids.turnId, opts?.delivery);

    if (busy) {
      // 渠道路径：入队，立即返回
      this.#enqueue(input, ids, opts?.delivery);
      return { ...ids, queued: true, disposition: "queued" };
    }

    const res = await this.#run(input, ids);
    return { ...res, disposition: "started" };
  }

  /**
   * 提交到一个**独立会话**（定时任务 `target=session`）。
   *
   * 与 `submit` 的区别：不争主会话的串行锁（`#running`）、不排队、不做连续对话判定、
   * 不登记投递。独立会话的「单飞」由调用方保证 —— cron 的 `isInflight` 重入压制。
   *
   * 为什么不复用 `#run`：那是单 Bot 串行语义的载体（忙判定 + drain），
   * 后台线跑在另一条线上，两者语义不一致。
   */
  async submitDetached(
    input: SubmitInput,
    sessionId: string,
    kind: "cron" | "avatar" = "cron",
  ): Promise<SubmitResult> {
    let runtime: BotRuntimeLike;
    if (this.#pool.openDetached) {
      runtime = await this.#pool.openDetached(input.botId, sessionId, kind);
    } else if (this.#pool.openCron) {
      runtime = await this.#pool.openCron(input.botId, sessionId);
    } else {
      throw new ProtocolError(
        "UNSUPPORTED",
        `Runtime provider cannot open detached sessions: ${input.botId}`,
        { botId: input.botId },
      );
    }
    const ids = { messageId: shortId("msg"), turnId: shortId("turn") };
    const res = await runtime.send(
      {
        text: input.text,
        source: input.source,
        ...(input.platformEventId ? { platformEventId: input.platformEventId } : {}),
        ...(input.modelId ? { modelId: input.modelId } : {}),
        ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
        ...(input.attachmentRefs ? { attachmentRefs: input.attachmentRefs } : {}),
      },
      ids,
    );
    return { ...res, queued: false, disposition: "started" };
  }

  /**
   * 这次来源是否参与连续对话判定。
   *
   * 只有「人说的话」（web / 渠道）参与。cron 与 Bot 派发是**机器生成的**提示词，
   * 插队没有意义，还会污染正在跑的任务 —— 它们保持「忙就排队」。
   */
  #continuityApplies(origin: SubmitOrigin): boolean {
    if (this.#continuity?.enabled !== true) return false;
    return origin === "ui" || origin === "channel";
  }

  /**
   * 忙时的分流：判定 + 落地。
   *
   * 同一个 Bot 的判定与落地**串行化**（`#serialize`）—— 判定是异步的，
   * 两条消息同时到达时并行判定会让落地顺序与到达顺序相反。
   */
  async #resolveContinuity(
    input: SubmitInput,
    ids: { messageId: string; turnId: string },
  ): Promise<{ kind: "steer" | "next" | "idle" }> {
    const continuity = this.#continuity;
    if (!continuity) return { kind: "next" };
    return this.#serialize(input.botId, async () => {
      // 判定期间当前回合可能刚好结束 → 没有「当前任务」可插
      if (!this.#pool.isBusy(input.botId) && !this.#running.has(input.botId)) {
        return { kind: "idle" as const };
      }
      const verdict: JudgeVerdict = await this.#judge(continuity, input);
      // 判定失败/不可用 → 保守当「下一轮」（判定器本身也会降级成 next）
      if (verdict !== "steer") return { kind: "next" as const };
      let ok = false;
      try {
        ok = await continuity.steer({
          botId: input.botId,
          text: input.text,
          source: input.source,
          messageId: ids.messageId,
          ...(input.attachmentRefs ? { attachmentRefs: input.attachmentRefs } : {}),
        });
      } catch {
        // steer 抛错 → 当作没插进去（退化成新开一轮），不把错误抛给用户
        ok = false;
      }
      // steer 失败 = 回合刚结束 → 退化成新开一轮
      return { kind: ok ? ("steer" as const) : ("idle" as const) };
    });
  }

  /** 判定（永不抛错：出错一律降级成「下一轮」）。 */
  async #judge(
    continuity: ContinuityService,
    input: SubmitInput,
  ): Promise<JudgeVerdict> {
    try {
      return await continuity.judge({
        botId: input.botId,
        text: input.text,
        source: input.source,
      });
    } catch {
      return "next";
    }
  }

  /** 同一 Bot 的串行链：前一个失败也要继续跑下一个。 */
  #serialize<T>(botId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#chains.get(botId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    // 链上只保留最近一个 promise —— 否则每个 Bot 一条无限长的链
    this.#chains.set(
      botId,
      next.then(
        () => {},
        () => {},
      ),
    );
    return next;
  }

  /** 登记出站投递目标（失败不阻断回合）。 */
  #registerDelivery(turnId: string, target: DeliveryTarget | undefined): void {
    if (!target) return;
    try {
      this.#delivery?.register(turnId, target);
    } catch {
      // 投递登记失败不应阻断回合
    }
  }

  /** 入队（per-Bot FIFO）。 */
  #enqueue(
    input: SubmitInput,
    ids: { messageId: string; turnId: string },
    delivery?: DeliveryTarget,
  ): void {
    const queue = this.#queues.get(input.botId) ?? [];
    queue.push({ input, ids, createdAt: Date.now(), ...(delivery ? { delivery } : {}) });
    this.#queues.set(input.botId, queue);
    this.#persist();
    // 排队面板：入队即变（用户刚发完就该看到它挂在那里）
    this.#queueFeed?.publish(input.botId);
    // 踢一下 drain：入队与 drain 取队列之间没有原子性，
    // 刚好错过的那一次会靠这个补上（否则队列项会卡住不跑）。
    void this.#drain(input.botId);
  }

  /** 把当前全部队列写成一份快照（项数是个位数，写全量比做增量可靠）。 */
  #persist(): void {
    if (!this.#queueStore) return;
    const items = [];
    for (const [botId, queue] of this.#queues) {
      for (const item of queue) items.push({ botId, ...item });
    }
    this.#queueStore.save(items);
  }

  /** 当前活跃回合的 id（用于 steer 的归属回合）。 */
  #activeTurnIdOf(botId: string): string | undefined {
    return this.#pool.peek(botId)?.activeTurnId;
  }

  /** 立即执行一个回合。 */
  async #run(
    input: SubmitInput,
    ids: { messageId: string; turnId: string },
  ): Promise<SubmitResult> {
    this.#running.add(input.botId);
    try {
      const runtime = await this.#pool.get(input.botId);
      const res = await runtime.send(
        {
          text: input.text,
          source: input.source,
          ...(input.platformEventId ? { platformEventId: input.platformEventId } : {}),
          ...(input.modelId ? { modelId: input.modelId } : {}),
          ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
          ...(input.attachmentRefs ? { attachmentRefs: input.attachmentRefs } : {}),
        },
        ids,
      );
      // 等回合真正结束，再取队列里的下一个
      void this.#drain(input.botId);
      return { ...res, queued: false };
    } catch (err) {
      this.#running.delete(input.botId);
      this.#rejectHead(input.botId, err);
      throw err;
    }
  }

  /**
   * 回合结束后启动队列中的下一个。
   *
   * 循环执行：把队列里的项一个一个跑完（每个跑完等它真的结束再取下一个）。
   * **同一 Bot 只能有一个 drain 在跑**（`#draining` 护栏）——
   * 两个 drain 同时取队列会并发跑两轮，破坏「单 Bot 串行」。
   */
  async #drain(botId: string): Promise<void> {
    if (this.#draining.has(botId)) return;
    this.#draining.add(botId);
    try {
      for (;;) {
        const runtime = this.#pool.peek(botId);
        if (runtime) {
          try {
            await runtime.waitIdle();
          } catch {
            /* ignore */
          }
        }
        this.#running.delete(botId);

        const queue = this.#queues.get(botId);
        const next = queue?.shift();
        if (!queue || queue.length === 0) this.#queues.delete(botId);
        // 出队即从面板消失（此刻它已经真的开跑了）
        if (next) {
          this.#persist();
          this.#queueFeed?.publish(botId);
        }
        if (!next) {
          // 再看一眼：可能刚好有人入队（入队与取队列之间没有原子性）。
          // 让出一次微任务再试 —— 错过这一次就会卡在队列里不跑。
          await Promise.resolve();
          const again = this.#queues.get(botId);
          if (again && again.length > 0) continue;
          return;
        }

        try {
          await this.#run(next.input, next.ids);
        } catch {
          // 队列项失败不影响后续项
        }
      }
    } finally {
      this.#draining.delete(botId);
    }
  }

  /**
   * 一个回合「起不来」（运行时 dispose / 模型不可用 / 429 等启动期异常）。
   *
   * **只影响这一条，不连坐后面排队的人**：出错的项此刻早已出队（`#drain` 里 shift 过），
   * 队列里剩的全是别人的消息 —— 清掉它们等于把用户的话吃了。
   * 以前这里 `#queues.delete(botId)`，一条启动失败会带走整条队列；
   * 队列落盘之后更糟：把「清空」也写进了盘，重启也救不回来。
   */
  #rejectHead(botId: string, err: unknown): void {
    logError(
      `[amicrew] 回合启动失败 ${botId}（排队项保持不动）:`,
      err instanceof Error ? err.message : String(err),
    );
  }

  /**
   * 下一轮排队的消息（排队面板用）。
   *
   * 只算**还没出队**的项 —— 出队那一刻它已经开跑了，不再属于「排队」。
   */
  pendingQueue(botId: string): PendingItem[] {
    const queue = this.#queues.get(botId) ?? [];
    return queue.map((item) => ({
      messageId: item.ids.messageId,
      text: item.input.text,
      createdAt: item.createdAt,
    }));
  }

  queueLength(botId: string): number {
    return this.#queues.get(botId)?.length ?? 0;
  }

  /**
   * 撤回一条还排在下一轮的输入（排队面板上点 X）。
   *
   * 已经出队的项撤不回来 —— 那一刻它已经开始跑了，返回 false。
   * 前端不需要额外处理：新的 `queue.updated` 快照里它本来就不在了。
   */
  cancelPending(botId: string, messageId: string): boolean {
    const queue = this.#queues.get(botId);
    if (!queue) return false;
    const idx = queue.findIndex((item) => item.ids.messageId === messageId);
    if (idx < 0) return false;
    queue.splice(idx, 1);
    if (queue.length === 0) this.#queues.delete(botId);
    this.#persist();
    this.#queueFeed?.publish(botId);
    return true;
  }

  /** 某 Bot 是否正在跑或排队。 */
  isBusy(botId: string): boolean {
    return this.#running.has(botId) || this.#pool.isBusy(botId);
  }
}
