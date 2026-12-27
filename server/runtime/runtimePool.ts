/**
 * 运行时池 —— 每 Bot 一个 BotRuntime。
 *
 * v1：池化但**不回收**（有飞书渠道的 Bot 必须常驻，WS 长连接不可回收）。
 * v2 起加 LRU，且只回收无渠道的 Bot。
 *
 * 同一 Bot 的并发创建请求共享同一个 Promise，避免建出两个 AgentSession。
 */
import { BotRegistry } from "../bots/registry.ts";
import { EventBus } from "../events/bus.ts";
import { paths } from "../paths.ts";
import type { Bot, MessageSource, Turn, Usage } from "../protocol/types.ts";
import { BotRuntime } from "./botRuntime.ts";
import { markBotFinished, markBotRunning } from "./botStatus.ts";
import type { CronService } from "../cron/service.ts";
import type { SelfUpdateService } from "../selfupdate/service.ts";
import type { BotDispatchService } from "../bots/dispatch/service.ts";
import type { MessageSender } from "../channels/tool.ts";
import type { SkillService } from "../skills/service.ts";
import type { TaskService } from "../tasks/service.ts";
import type { McpService } from "../mcp/service.ts";
import type { MemoryService } from "../memory/service.ts";
import type { WebsearchService } from "../websearch/service.ts";
import type { AvatarService } from "../avatar/service.ts";
import type { PendingItem, QueueFeed } from "./queueFeed.ts";

export type RuntimePoolOptions = {
  bots: BotRegistry;
  bus: EventBus;
  /**
   * 来源标注格式化（渠道输入用）。
   * 返回 undefined 表示不加标注。
   */
  formatSourceLabel?: (botId: string, source: MessageSource) => string | undefined;
  /** 技能服务 —— 决定每个 Bot 能看到哪些技能。 */
  skills?: SkillService;
  /** MCP 服务 —— 决定每个 Bot 能连哪些 MCP 服务器。 */
  mcp?: McpService;
  /** 排队快照推送出口 —— 运行时侧的轮内补充变化时推事件。 */
  queueFeed?: QueueFeed;
};

export class RuntimePool {
  #bots: BotRegistry;
  #bus: EventBus;
  #formatSourceLabel: ((botId: string, source: MessageSource) => string | undefined) | undefined;
  /** 回合结束回调（可多个：渠道投递 / 定时任务记账）。 */
  #onTurnFinished: ((turn: Turn, source?: MessageSource) => void)[] = [];
  /**
   * **独立会话**的回合结束回调（只有 cron 记账在里面）。
   *
   * 与 `#onTurnFinished` 分开：后台线的回合不该被当成「主会话刚说完话」，
   * 否则任务 runner 的静默锚点会被 cron 回合污染。
   */
  #onCronTurnFinished: ((turn: Turn, source?: MessageSource) => void)[] = [];
  /** **分身独立会话**的回合结束回调（与 cron 那条同理，分开记）。 */
  #onAvatarTurnFinished: ((turn: Turn, source?: MessageSource) => void)[] = [];
  /** 定时任务服务（提供 `amicrew_cron` 工具）。 */
  #cron: CronService | undefined;
  /** 自更新服务（提供 `amicrew_selfupdate` 工具，仅主 bot 注册）。 */
  #selfUpdate: SelfUpdateService | undefined;
  /** Bot 编排服务（提供 `amicrew_bot` 工具，每个 bot 都注册，按主/普通分权限档）。 */
  #dispatch: BotDispatchService | undefined;
  /** 任务服务（提供 `amicrew_task` 工具，每个 bot 都注册）。 */
  #tasks: TaskService | undefined;
  /** 消息发送器（提供 `amicrew_message` 工具，每个 bot 都注册）。 */
  #message: MessageSender | undefined;
  /** 技能服务（决定每个 Bot 能看到哪些技能）。 */
  #skills: SkillService | undefined;
  /** MCP 服务（决定每个 Bot 能连哪些 MCP 服务器）。 */
  #mcp: McpService | undefined;
  /** 记忆服务（提供 `amicrew_memory` 工具，每个 bot 都注册）。 */
  #memory: MemoryService | undefined;
  /** 联网搜索服务（提供 `amicrew_websearch` 工具，每个 bot 都注册）。 */
  #websearch: WebsearchService | undefined;
  /** 分身服务（提供 `amicrew_avatar` 工具，每个 bot 都注册）。 */
  #avatar: AvatarService | undefined;
  /** 排队快照推送出口（转交给每个 BotRuntime）。 */
  #queueFeed: QueueFeed | undefined;
  /**
   * 「该换新会话了」的判据（跳天）—— 由 `DailyRollover.needsRollover` 注入。
   *
   * 池子不认识日期，也不留第二份账本：判据只有一处，就是会话文件的创建日。
   */
  #sessionRotationGate: ((botId: string) => boolean) | undefined;
  #runtimes = new Map<string, BotRuntime>();
  #creating = new Map<string, Promise<BotRuntime>>();
  /**
   * 独立会话（定时任务 / 分身）的临时运行时（用完即弃）。
   *
   * key = `${kind}::${botId}::${sessionId}`。不进 `#runtimes` 的原因：那张表的主键是 botId，
   * 上层（忙判定 / 队列 / 投递 / bot.status）全部按它推导 ——
   * 把后台线塞进去会让它变成「这个 Bot 在忙」。
   */
  #detachedRuntimes = new Map<string, BotRuntime>();

  constructor(opts: RuntimePoolOptions) {
    this.#bots = opts.bots;
    this.#bus = opts.bus;
    this.#formatSourceLabel = opts.formatSourceLabel;
    this.#skills = opts.skills;
    this.#mcp = opts.mcp;
    this.#queueFeed = opts.queueFeed;
  }

  /**
   * 设置来源标注格式化器（渠道层在启动后才知道 Bot 配置，故允许后置）。
   *
   * 已缓存的运行时也能生效 —— 传给 BotRuntime 的是闭包，每次发送时读取当前值。
   */
  setFormatSourceLabel(fn: (botId: string, source: MessageSource) => string | undefined): void {
    this.#formatSourceLabel = fn;
  }

  /**
   * 设置「该换新会话了」的判据（跳天）。
   *
   * 不缓存结果：每次 `get()` / `#create` 都问一次 —— 判据本身只读一个文件名里的日期。
   */
  setSessionRotationGate(fn: ((botId: string) => boolean) | undefined): void {
    this.#sessionRotationGate = fn;
  }

  /** 设置回合结束回调（渠道层据此投递回平台）。会**替换**已有回调。 */
  setOnTurnFinished(fn: (turn: Turn, source?: MessageSource) => void): void {
    this.#onTurnFinished = [fn];
  }

  /** 追加一个回合结束回调（不替换已有的）。 */
  addOnTurnFinished(fn: (turn: Turn, source?: MessageSource) => void): void {
    this.#onTurnFinished.push(fn);
  }

  /**
   * 追加一个**独立会话**的回合结束回调。
   *
   * cron 记账要同时注册到两个清单：一条任务跑在主会话上就归主清单管，
   * 跑在独立会话上归这里 —— 同一个回合只会走其中一条。
   */
  addOnCronTurnFinished(fn: (turn: Turn, source?: MessageSource) => void): void {
    this.#onCronTurnFinished.push(fn);
  }

  /** 追加一个**分身独立会话**的回合结束回调。 */
  addOnAvatarTurnFinished(fn: (turn: Turn, source?: MessageSource) => void): void {
    this.#onAvatarTurnFinished.push(fn);
  }

  /**
   * 设置定时任务服务 —— 为各 Bot 的会话注册 `amicrew_cron` 工具。
   *
   * 工具是在 `createAgentSession` 时注册进去的，所以**晚于 runtime 创建**才设置的话，
   * 已存在的 runtime 拿不到工具 → 这里把它们丢掉（下次 get 时重建）。
   * 会话文件不丢（SessionManager 按 sessionId 恢复）。
   *
   * 正常装配顺序下不会触发：runtime 是懒创建的，setCronService 在启动期完成。
   */
  setCronService(service: CronService | undefined): void {
    this.#cron = service;
    if (this.#runtimes.size === 0) return;
    for (const rt of this.#runtimes.values()) rt.dispose();
    this.#runtimes.clear();
    this.#creating.clear();
  }

  /**
   * 设置自更新服务 —— 为**主 bot** 的会话注册 `amicrew_selfupdate` 工具。
   *
   * 与 `setCronService` 同理：工具是在 `createAgentSession` 时注册进去的，
   * 晚于 runtime 创建才设置的话，已存在的 runtime 拿不到工具 → 丢掉重建。
   */
  setSelfUpdateService(service: SelfUpdateService | undefined): void {
    this.#selfUpdate = service;
    if (this.#runtimes.size === 0) return;
    for (const rt of this.#runtimes.values()) rt.dispose();
    this.#runtimes.clear();
    this.#creating.clear();
  }

  /**
   * 设置 Bot 编排服务 —— 为**所有 bot** 的会话注册 `amicrew_bot` 工具
   * （主 bot 含分身：建 / 改 / 删 Bot + 派活；普通 bot 能查能派活，不能建 / 改 / 删 Bot）。
   *
   * 与 `setCronService` / `setSelfUpdateService` 同理（工具在会话创建时注册）。
   */
  setDispatchService(service: BotDispatchService | undefined): void {
    this.#dispatch = service;
    if (this.#runtimes.size === 0) return;
    for (const rt of this.#runtimes.values()) rt.dispose();
    this.#runtimes.clear();
    this.#creating.clear();
  }

  /**
   * 设置任务服务 —— 为**所有 bot** 的会话注册 `amicrew_task` 工具。
   *
   * 与 `setCronService` 同理（工具在会话创建时注册）。
   */
  setTaskService(service: TaskService | undefined): void {
    this.#tasks = service;
    if (this.#runtimes.size === 0) return;
    for (const rt of this.#runtimes.values()) rt.dispose();
    this.#runtimes.clear();
    this.#creating.clear();
  }

  /**
   * 设置消息发送器 —— 为**所有 bot** 的会话注册 `amicrew_message` 工具。
   *
   * 与 `setCronService` 同理（工具在会话创建时注册）。
   */
  setMessageService(service: MessageSender | undefined): void {
    this.#message = service;
    if (this.#runtimes.size === 0) return;
    for (const rt of this.#runtimes.values()) rt.dispose();
    this.#runtimes.clear();
    this.#creating.clear();
  }

  /**
   * 设置记忆服务 —— 为**所有 bot** 的会话注册 `amicrew_memory` 工具。
   *
   * 与 `setCronService` 同理（工具在会话创建时注册）。
   */
  setMemoryService(service: MemoryService | undefined): void {
    this.#memory = service;
    if (this.#runtimes.size === 0) return;
    for (const rt of this.#runtimes.values()) rt.dispose();
    this.#runtimes.clear();
    this.#creating.clear();
  }

  /**
   * 设置联网搜索服务 —— 为**所有 bot** 的会话注册 `amicrew_websearch` 工具。
   *
   * 与 `setCronService` 同理（工具在会话创建时注册）。
   */
  setWebsearchService(service: WebsearchService | undefined): void {
    this.#websearch = service;
    if (this.#runtimes.size === 0) return;
    for (const rt of this.#runtimes.values()) rt.dispose();
    this.#runtimes.clear();
    this.#creating.clear();
  }

  /**
   * 设置分身服务 —— 为各 Bot 的会话注册 `amicrew_avatar` 工具。
   *
   * 与 `setCronService` 同理（工具在会话创建时注册）。
   */
  setAvatarService(service: AvatarService | undefined): void {
    this.#avatar = service;
    if (this.#runtimes.size === 0) return;
    for (const rt of this.#runtimes.values()) rt.dispose();
    this.#runtimes.clear();
    this.#creating.clear();
  }

  /** 取得（必要时创建）某 Bot 的运行时。 */
  async get(botId: string): Promise<BotRuntime> {
    const existing = this.#runtimes.get(botId);
    if (existing) {
      if (this.#shouldRotate(botId, existing)) {
        // 先换会话再拆运行时：`rotateSession` 写盘失败时宁可留着旧运行时，
        // 也不能变成「运行时没了、会话也没换」—— 那种中间态会丢掉待消费的补充输入。
        this.#bots.rotateSession(botId);
        this.#runtimes.delete(botId);
        existing.dispose();
      } else {
        // 配置可能已变（名称 / workspacePath / 模型等）—— 同步引用
        const bot = this.#bots.get(botId);
        existing.updateBot(bot);
        return existing;
      }
    }

    const pending = this.#creating.get(botId);
    if (pending) return pending;

    const promise = this.#create(botId).finally(() => {
      this.#creating.delete(botId);
    });
    this.#creating.set(botId, promise);
    return promise;
  }

  /**
   * 现在能不能把这条会话封箱。
   *
   * 三个条件缺一不可（判据抽成纯函数见 `canRotateSession`）：
   * 跳天、空闲、没有待并入的补充输入。
   * 不满足时什么也不做：下一条消息的 `get()` 再判一次，忙完自然就换了。
   */
  #shouldRotate(botId: string, runtime: BotRuntime): boolean {
    return canRotateSession({
      needsRotate: this.#needsSessionRotation(botId),
      isBusy: runtime.isBusy,
      pendingSteer: runtime.pendingSteer.length,
    });
  }

  /**
   * 跳天了没有？判据由外部注入（`DailyRollover.needsRollover`：会话文件的创建日）。
   *
   * 判据抛错一律当「不换」—— 换会话是副产物，无权让用户这条消息失败。
   */
  #needsSessionRotation(botId: string): boolean {
    try {
      return this.#sessionRotationGate?.(botId) ?? false;
    } catch {
      return false;
    }
  }

  async #create(botId: string): Promise<BotRuntime> {
    // 跳天：这里必然没有在飞轮（运行时都还没建），不用等「空闲」——
    // 直接换。否则跳天第一条消息赶上冷启动时会落进昨天的 jsonl。
    if (this.#needsSessionRotation(botId)) this.#bots.rotateSession(botId);
    const sessionId = this.#bots.ensureSessionId(botId);
    const runtime = await this.#createRuntime(botId, {
      sessionId,
      sessionDir: paths.sessionsDir(botId),
      onTurnStarted: (info) => {
        this.#markBotRunning(botId, sessionId, info);
      },
      onTurnFinished: (turn, source) => {
        this.#syncBotStatus(botId, turn);
        this.#fanOut(this.#onTurnFinished, turn, source);
      },
    });
    this.#runtimes.set(botId, runtime);
    return runtime;
  }

  /**
   * 建一个运行时（主会话与独立会话的**唯一**工厂）。
   *
   * 工具注入 / 技能过滤 / MCP / 扩展绑定全部只在这里写一次 ——
   * 两条线共用同一套，才不会漂移（这是「独立会话的系统提示词与工具与主对话一致」的落地保证）。
   */
  async #createRuntime(
    botId: string,
    opts: {
      sessionId: string;
      sessionDir: string;
      ephemeral?: boolean;
      /** 分身会话：不注册 amicrew_selfupdate（amicrew_bot 与主 bot 同源照常给）。 */
      isAvatar?: boolean;
      onTurnStarted?: (info: { turnId: string; startedAt: number }) => void;
      onTurnFinished: (turn: Turn, source?: MessageSource) => void;
    },
  ): Promise<BotRuntime> {
    const bot: Bot = this.#bots.get(botId);
    return BotRuntime.create({
      bot,
      sessionId: opts.sessionId,
      sessionDir: opts.sessionDir,
      ...(opts.ephemeral ? { ephemeral: true } : {}),
      ...(opts.isAvatar ? { isAvatar: true } : {}),
      bus: this.#bus,
      // 系统提示词的 bots 段：实时读全部 Bot（新建 / 改名 / 改描述下一回合生效）
      listBots: () => this.#bots.list(),
      // 无条件传闭包 —— 后置设置的格式化器才能对已缓存的运行时生效。
      formatSourceLabel: (botId: string, source: MessageSource) =>
        this.#formatSourceLabel?.(botId, source),
      ...(this.#cron ? { cron: this.#cron } : {}),
      ...(this.#selfUpdate ? { selfUpdate: this.#selfUpdate } : {}),
      ...(this.#dispatch ? { dispatch: this.#dispatch } : {}),
      ...(this.#tasks ? { tasks: this.#tasks } : {}),
      ...(this.#message ? { message: this.#message } : {}),
      // 留言通道（`amicrew_message to:"main"` / `to:"<botId>"`）：无条件接上。
      // 它不依赖渠道配置（留言根本不走飞书），缺了它工具那半边能力就是死的。
      notes: { notify: (targetBotId, input) => this.notifyMain(targetBotId, input) },
      ...(this.#skills ? { skills: this.#skills } : {}),
      ...(this.#mcp ? { mcp: this.#mcp } : {}),
      ...(this.#memory ? { memory: this.#memory } : {}),
      ...(this.#websearch ? { websearch: this.#websearch } : {}),
      ...(this.#avatar ? { avatar: this.#avatar } : {}),
      ...(this.#queueFeed ? { queueFeed: this.#queueFeed } : {}),
      ...(opts.onTurnStarted ? { onTurnStarted: opts.onTurnStarted } : {}),
      onTurnFinished: opts.onTurnFinished,
    });
  }

  /**
   * 取（必要时创建）一条**独立会话**的运行时（定时任务用）。
   *
   * 生命周期：第一次触发时创建 → 回合结束后 `setTimeout(0)` 摘掉并 dispose。
   * 用完即弃（方案约束 1）：不常驻，也不参与主会话的忙判定与队列。
   *
   * 不传 `onTurnStarted` → `bot.status` 不会被它写成 running。
   */
  async openCron(botId: string, sessionId: string): Promise<BotRuntime> {
    return this.openDetached(botId, sessionId, "cron");
  }

  /**
   * 取（必要时创建）一条**独立会话**的运行时（定时任务 / 分身）。
   *
   * 生命周期：第一次触发时创建 → 回合结束后 `setTimeout(0)` 摘掉并 dispose。
   * 用完即弃：不常驻，也不参与主会话的忙判定与队列。
   */
  async openDetached(
    botId: string,
    sessionId: string,
    kind: "cron" | "avatar",
  ): Promise<BotRuntime> {
    const key = `${kind}::${botId}::${sessionId}`;
    const hit = this.#detachedRuntimes.get(key);
    if (hit) return hit;
    const sessionDir =
      kind === "cron" ? paths.cronSessionsDir(botId) : paths.avatarSessionsDir(botId);

    let runtime!: BotRuntime;
    runtime = await this.#createRuntime(botId, {
      sessionId,
      sessionDir,
      ephemeral: true,
      ...(kind === "avatar" ? { isAvatar: true } : {}),
      onTurnFinished: (turn, source) => {
        this.#fanOut(
          kind === "cron" ? this.#onCronTurnFinished : this.#onAvatarTurnFinished,
          turn,
          source,
        );
        // 在自己的派发栈里 dispose 会话不安全（pi 还在收尾）→ 让出一拍。
        // 二次校验防重：回合结束后可能又起了新的一轮（同一个 key 换了新 runtime）。
        setTimeout(() => {
          if (this.#detachedRuntimes.get(key) !== runtime) return;
          this.#detachedRuntimes.delete(key);
          runtime.dispose();
        }, 0);
      },
    });
    this.#detachedRuntimes.set(key, runtime);
    return runtime;
  }

  /**
   * 往某个 Bot 的**主会话**追加一条留言（不触发回合）。
   *
   * 目标被钉在「主会话」而不是任意 sessionId：独立会话是后台线、用完即弃，
   * 往里留言没人看得到；主会话是用户的对话窗口，留言才有意义。
   *
   * 目标运行时不存在时会**创建**它（历史与配置都要就位）——
   * 这是「给一个刚重启过、还没人说话的 Bot 留言」的正常路径。
   */
  async notifyMain(
    botId: string,
    input: { text: string; source: MessageSource; usage?: Usage },
  ): Promise<{ botId: string; messageId: string }> {
    const runtime = await this.get(botId);
    const { messageId } = await runtime.appendNote(input);
    return { botId, messageId };
  }

  /**
   * 往某个 Bot 的**主会话**追加一条旁路 prompt 回声（不进模型上下文）。
   *
   * `/avatar <任务>` 这类不建回合的输入走它：消息列表里看得到用户敲的那句话，
   * 与左侧的分身结果成对。
   */
  async notifyMainPrompt(
    botId: string,
    input: { text: string; source: MessageSource },
  ): Promise<{ botId: string; messageId: string }> {
    const runtime = await this.get(botId);
    const { messageId } = await runtime.appendPrompt(input);
    return { botId, messageId };
  }

  /** 逐个调回调；单个回调抛错不影响其他（回调是别人的代码，不能拖垮回合收尾）。 */
  #fanOut(fns: ((turn: Turn, source?: MessageSource) => void)[], turn: Turn, source?: MessageSource): void {
    for (const fn of fns) {
      try {
        fn(turn, source);
      } catch {
        // ignore
      }
    }
  }

  /** 主会话 + 独立会话的全部运行时（按 turnId 反查用）。 */
  *#all(): Generator<{ botId: string; runtime: BotRuntime }> {
    for (const [botId, runtime] of this.#runtimes) yield { botId, runtime };
    for (const [key, runtime] of this.#detachedRuntimes) {
      // key = `${kind}::${botId}::${sessionId}`
      const parts = key.split("::");
      yield { botId: parts[1] ?? key, runtime };
    }
  }

  /**
   * 回合开始：把 Bot 状态写成 running。
   *
   * 不写的话，回合进行中 bot.json 里还是上一轮的 completed ——
   * 而界面读的是**持久化**状态（bot.list / bot.updated / state.snapshot），
   * 于是正在干活的 bot 被显示成「完成」。
   */
  #markBotRunning(
    botId: string,
    sessionId: string,
    info: { turnId: string; startedAt: number },
  ): void {
    markBotRunning({
      bots: this.#bots,
      bus: this.#bus,
      botId,
      sessionId,
      turnId: info.turnId,
      startedAt: info.startedAt,
    });
  }

  /** 回合结束后回写 Bot 状态与统计。 */
  #syncBotStatus(botId: string, turn: Turn): void {
    markBotFinished({
      bots: this.#bots,
      bus: this.#bus,
      botId,
      turnId: turn.id,
      turnStatus: turn.status,
      createdAt: turn.createdAt,
      ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
    });
  }

  /** 已缓存的运行时（不创建）。 */
  peek(botId: string): BotRuntime | undefined {
    return this.#runtimes.get(botId);
  }

  /** 已缓存的运行时 id 列表。 */
  runtimeIds(): string[] {
    return [...this.#runtimes.keys()];
  }

  /**
   * 重载资源（让技能清单生效 / MCP 重连）。
   *
   * 传 `botId` → 只重载该 Bot；不传 → 重载全部已缓存的运行时
   * （全局技能或 MCP 配置变了，每个 Bot 都要跟上）。
   *
   * 忙的运行时不能立即重载（pi 不允许在流式输出中 reload），
   * 这时转成「下个回合开始前重载」的延迟标记。
   */
  async reloadResources(botId?: string): Promise<void> {
    const ids = botId ? [botId] : this.runtimeIds();
    for (const id of ids) {
      const rt = this.#runtimes.get(id);
      if (!rt) continue;
      const ok = await rt.reloadResources();
      if (!ok) rt.markResourcesDirty();
    }
  }

  /** 某 Bot 是否正忙。 */
  isBusy(botId: string): boolean {
    return this.#runtimes.get(botId)?.isBusy ?? false;
  }

  /**
   * 该 Bot 已插进当前回合、还没被模型消费的输入。
   *
   * 运行时是懒创建的 —— 没有运行时就意味着没有进行中的回合，
   * 也不可能有待消费的轮内补充，返回空即正确。
   */
  pendingSteer(botId: string): PendingItem[] {
    return [...(this.#runtimes.get(botId)?.pendingSteer ?? [])];
  }

  /**
   * 撤回一条还没被模型消费的轮内补充（排队面板上点 X）。
   *
   * 运行时没缓存 = 没有进行中的回合 = 不可能有待消费的轮内补充。
   */
  async cancelSteer(botId: string, messageId: string): Promise<boolean> {
    const runtime = this.#runtimes.get(botId);
    if (!runtime) return false;
    return runtime.cancelSteer(messageId);
  }

  /**
   * 找活跃回合所属的 Bot（回合**未落盘**时用）。
   *
   * 回合快照只在结束时写进 session 文件 —— 运行中的回合在索引里查不到，
   * turn.abort / turn.steer 只能靠这里。
   */
  findTurnBotId(turnId: string): string | undefined {
    for (const { botId, runtime } of this.#all()) {
      if (runtime.activeTurnId === turnId) return botId;
    }
    return undefined;
  }

  /**
   * 按 turnId 直接取运行时（含独立会话）—— `turn.abort` 用。
   *
   * 比「先推导 botId 再 peek」稳：同时有主会话与独立会话在跑时，
   * 用 botId 只能拿到主会话那一个。
   */
  findRuntime(turnId: string): BotRuntime | undefined {
    for (const { runtime } of this.#all()) {
      if (runtime.activeTurnId === turnId) return runtime;
    }
    return undefined;
  }

  /** 某 Bot 当前活跃回合的实时快照（未落盘）。 */
  activeTurn(botId: string): Turn | undefined {
    return this.#runtimes.get(botId)?.activeTurn();
  }

  /** 按 turnId 找活跃回合的实时快照（未落盘）。 */
  activeTurnById(turnId: string): Turn | undefined {
    for (const { runtime } of this.#all()) {
      if (runtime.activeTurnId === turnId) return runtime.activeTurn();
    }
    return undefined;
  }

  /** 释放某 Bot 的运行时（测试与显式关闭用）。 */
  dispose(botId: string): void {
    const rt = this.#runtimes.get(botId);
    if (!rt) return;
    rt.dispose();
    this.#runtimes.delete(botId);
  }

  /** 释放全部。 */
  disposeAll(): void {
    for (const rt of this.#runtimes.values()) rt.dispose();
    this.#runtimes.clear();
    for (const rt of this.#detachedRuntimes.values()) rt.dispose();
    this.#detachedRuntimes.clear();
  }

  /** 已加载的 Bot 数量（测试用）。 */
  get size(): number {
    return this.#runtimes.size;
  }

  /** 已缓存的独立会话运行时数量（测试用 —— 验证「用完即弃」）。 */
  get cronRuntimeCount(): number {
    let n = 0;
    for (const key of this.#detachedRuntimes.keys()) {
      if (key.startsWith("cron::")) n++;
    }
    return n;
  }

  /** 已缓存的分身独立会话运行时数量（测试用）。 */
  get avatarRuntimeCount(): number {
    let n = 0;
    for (const key of this.#detachedRuntimes.keys()) {
      if (key.startsWith("avatar::")) n++;
    }
    return n;
  }

}

/**
 * 「现在能不能换会话」—— 纯判据，方便单测钉住（忙 / 有排队输入都必须等）。
 *
 * 三个条件：
 *   - 没挂标记 → 没人要求换；
 *   - 有回合在跑 → 切了会把这个回合劈到两个 jsonl（前半段的 tool 结果新会话里查不到）；
 *   - 有排队中的补充输入 → 那些话是冲着这条会话的上下文说的，搬过去就断片。
 */
export function canRotateSession(opts: {
  needsRotate: boolean;
  isBusy: boolean;
  pendingSteer: number;
}): boolean {
  if (!opts.needsRotate) return false;
  if (opts.isBusy) return false;
  if (opts.pendingSteer > 0) return false;
  return true;
}
