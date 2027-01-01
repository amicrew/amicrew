#!/usr/bin/env node
/**
 * amicrew 入口。
 *
 *   node server/index.ts serve [--port 5175] [--host 127.0.0.1]
 *   node server/index.ts plugin list|install|remove|enable|disable
 *
 * 单进程常驻，node:http，零 Web 框架。
 */
// 必须第一个 import：把 PI_CODING_AGENT_DIR 指向 amicrew 的 agentDir，
// 否则 pi 生态的扩展会把配置写到 ~/.pi/agent（见 agentEnv.ts 头注）。
import "./agentEnv.ts";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "./http.ts";
import { EventBus } from "./events/bus.ts";
import { BotRegistry, PRIMARY_BOT_ID } from "./bots/registry.ts";
import { migratePrimaryBotId } from "./bots/migratePrimaryId.ts";
import { seedWelcomeTurn } from "./bots/welcome.ts";
import { createGreetingTask } from "./bots/greeting.ts";
import { MemoryService } from "./memory/service.ts";
import { botLabel } from "./memory/export.ts";
import { DailyRollover } from "./memory/rollover.ts";
import { SessionIndex } from "./storage/index.ts";
import { createRegistry } from "./rpc/methods.ts";
import { agentDir, paths } from "./paths.ts";
import { log, logError, logWarn } from "./log.ts";
import { PluginManager } from "./plugins/manager.ts";
import { SkillService } from "./skills/service.ts";
import { ensureBuiltinSkills } from "./skills/templates.ts";
import { SkillMarket } from "./skills/market.ts";
import { McpMarket } from "./mcp/market.ts";
import { McpService } from "./mcp/service.ts";
import { WebsearchService } from "./websearch/service.ts";
import { RuntimePool } from "./runtime/runtimePool.ts";
import { TurnScheduler } from "./runtime/turnScheduler.ts";
import { PendingQueueStore } from "./runtime/pendingQueueStore.ts";
import { RestartRecovery, writeInstanceLock } from "./runtime/restartRecovery.ts";
import { RuntimeContinuity } from "./runtime/continuity.ts";
import {
  DEFAULT_CONTINUITY,
  normalizeContinuity,
  readGlobalSettings,
} from "./settings.ts";
import { IdempotencyStore } from "./idempotency/store.ts";
import { ChannelManager } from "./channels/manager.ts";
import { CronService } from "./cron/service.ts";
import { CronStore } from "./cron/store.ts";
import { CronScheduler } from "./cron/scheduler.ts";
import { BotDispatchService } from "./bots/dispatch/service.ts";
import { BotDispatchStore } from "./bots/dispatch/store.ts";
import { AvatarService } from "./avatar/service.ts";
import { AvatarStore } from "./avatar/store.ts";
import { QueueFeed } from "./runtime/queueFeed.ts";
import { TaskService } from "./tasks/service.ts";
import { TaskStore } from "./tasks/store.ts";
import { TaskRunner } from "./tasks/runner.ts";
import { runBuiltinCommand, type CommandDeps } from "./runtime/commands.ts";
import { assembleTurns } from "./storage/turns.ts";
import type { Turn } from "./protocol/types.ts";
import { resolveModel } from "./runtime/modelRuntime.ts";
import { SelfUpdateService, RESTART_EXIT_CODE } from "./selfupdate/service.ts";
import {
  credentialsStatus,
  defaultSourceDir,
  importCredentials,
  readDefaultModel,
} from "./models/credentials.ts";
import { backfillCustomModels, ensureDefaultModel, listModels } from "./models/providers.ts";
import { probePort } from "./portCheck.ts";

import { fileURLToPath } from "node:url";

/** 版本号只认 package.json（发布时改一处，避免两处不一致）。 */
const VERSION = (() => {
  try {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version !== "") return pkg.version;
  } catch {
    /* 读不到就退回占位 */
  }
  return "0.0.0-dev";
})();

type ServeArgs = {
  host: string;
  port: number;
};

function parseArgs(argv: string[]): ServeArgs {
  const args: ServeArgs = {
    host: "127.0.0.1",
    port: Number.parseInt(process.env.AMICREW_PORT ?? "5175", 10),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" || arg === "-p") {
      const v = Number.parseInt(argv[i + 1] ?? "", 10);
      if (Number.isFinite(v)) args.port = v;
      i++;
    } else if (arg === "--host" || arg === "-h") {
      const v = argv[i + 1];
      if (v) args.host = v;
      i++;
    }
  }
  return args;
}

async function serve(args: ServeArgs): Promise<void> {
  // 端口探测必须是**第一件事**，在迁移 / 索引 / 渠道 / 定时任务 / 分身清扫 / 写锁之前：
  // 否则端口被占时这些都已经动过状态（正在跑的分身被扫成 failed、instance.lock 被写成
  // 这个马上要退出的进程的 pid），退出码 1 还会让 supervisor 记账重试甚至触发自愈回滚。
  // 退出码用 0 —— supervisor 视为「人主动停」一并退出，不记账、不重试。
  const portErr = await probePort(args.host, args.port);
  if (portErr) {
    if (portErr.code === "EADDRINUSE") {
      logError(
        `[amicrew] 端口 ${args.port} 已被占用（可能已有一个 amicrew 在跑）；本次未做任何初始化就退出了。`,
      );
      logError(
        `[amicrew] 换端口：--port 5275 或 AMICREW_PORT=5275；隔离数据目录：AMICREW_HOME=~/.amicrew-dev`,
      );
    } else {
      logError(`[amicrew] 无法监听 ${args.host}:${args.port}（${portErr.code ?? portErr.message}），退出。`);
    }
    process.exit(0);
  }

  // 主 Bot id 迁移（amy → bot_chief）必须**最先**跑：后面一堆服务都按目录名找 Bot，
  // 晚一步就会读到旧目录、把旧路径记进内存索引。
  const migration = migratePrimaryBotId();
  if (migration.skipped) {
    logWarn(`[amicrew] 主 Bot id 迁移跳过：${migration.skipped}`);
  } else if (migration.renamed || migration.rewritten.length > 0) {
    log(
      `[amicrew] 主 Bot id 迁移完成 → ${PRIMARY_BOT_ID}` +
        `（目录${migration.renamed ? "已改名" : "未改名"}，改写 ${migration.rewritten.length} 个文件` +
        `${migration.rewritten.length > 0 ? `：${migration.rewritten.join("、")}` : ""}）`,
    );
  }

  const bots = new BotRegistry();
  const bus = new EventBus();
  const index = new SessionIndex();

  // 插件（pi 扩展）：清单 → settings.json.packages 同步。
  // 必须在任何 runtime 创建前完成 —— runtime 的 loader 会读 settings.json 的 packages。
  const plugins = new PluginManager({
    cwd: agentDir(),
    agentDir: agentDir(),
    log: (level, message) => log(`[amicrew:plugin:${level}] ${message}`),
  });
  plugins.syncEnabledToSettings();
  const pluginList = plugins.list();
  if (pluginList.length > 0) {
    log(
      `[amicrew] 插件：${pluginList.filter((p) => p.enabled).length}/${pluginList.length} 个启用`,
    );
  }

  // 首次启动：确保主 Bot 存在（工作目录缺省 = bots/<主Bot>/workspace）
  // 先记下「主 Bot 是不是这次才建出来的」—— 只有全新安装才种欢迎词，老安装不补。
  const freshInstall = !fs.existsSync(paths.botConfigFile(PRIMARY_BOT_ID));
  const primary = bots.ensurePrimary();
  log(`[amicrew] primary bot: ${primary.id} (${primary.name}) @ ${primary.workspacePath}`);
  if (freshInstall) {
    // 欢迎词：主 Bot 先说一句话（静态落盘，不调模型 —— 此时还没有凭证）。
    // 失败不影响启动：没有欢迎词只是少一句话，不能让服务起不来。
    try {
      const sessionId = bots.ensureSessionId(primary.id);
      if (seedWelcomeTurn(primary, sessionId)) log("[amicrew] 已种下主 Bot 的欢迎词");
    } catch (err) {
      logWarn(`[amicrew] 欢迎词写入失败（忽略）：${err instanceof Error ? err.message : String(err)}`);
    }
  }


  // 启动对账：上次进程若在回合中途被杀，bot.json 里会残留 running ——
  // 复位成 idle，否则左栏会永远显示「运行中」，而实际没有任何回合在跑。
  const staleRunning = bots.resetStaleRunning();
  if (staleRunning.length > 0) {
    log(`[amicrew] 复位残留 running 状态：${staleRunning.join(", ")}`);
  }

  // 模型规格回填：自定义端点的模型若没写窗口 / 最大输出 / 价格，按 pi 内置目录补上
  // （缺省时 pi 兜底成 128k / 16k / 零价，页脚上下文占用会算错）。必须在任何
  // ModelRuntime 创建之前 —— 运行时读的是启动时的 models.json 快照。
  const backfilled = backfillCustomModels();
  if (backfilled.changed) {
    log(`[amicrew] 模型规格已回填：${backfilled.filled.join("；")}`);
  }

  // 凭证检查：没有模型凭证时对话不可用，明确提示而不是等到发消息才报错
  const creds = credentialsStatus();
  if (!creds.ready) {
    // 首次启动最常见的情况：还没配模型凭证。提示要显眼 —— 否则用户开了界面、
    // 发了消息才看到报错，不知道下一步该干嘛。
    const bar = "=".repeat(58);
    log(`[amicrew] ${bar}`);
    log("[amicrew] ！还没有模型凭证 —— 现在还不能对话，先做这一步：");
    log("[amicrew]   从 pi 导入（复制这一行命令执行）：");
    log("[amicrew]       amicrew auth import --from ~/.pi/agent");
    log(`[amicrew]   或者打开界面 http://${args.host}:${args.port} 在「配置 › 模型」页填 API key`);
    log(`[amicrew] ${bar}`);
  } else {
    log(`[amicrew] 模型凭证就绪（${creds.providers.join(", ")}）`);
    // 默认模型为空（或指向的模型已不可用）→ 自动选一个，免得回对话页一发言就报错。
    try {
      const auto = await ensureDefaultModel();
      if (auto) log(`[amicrew] 默认模型未设，已自动选：${auto.provider}/${auto.modelId}（可在 配置 › 模型 改）`);
    } catch (err) {
      logWarn(`[amicrew] 自动选默认模型失败（忽略）：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 内置技能模板：`~/.amicrew/skills/<name>/` 缺失才复制（已存在一律不动）。
  // 放在索引 / 运行时之前 —— 技能在会话创建时由 pi 扫描，晚了这一轮就看不到。
  const seededSkills = ensureBuiltinSkills();
  if (seededSkills.length > 0) {
    log(`[amicrew] 内置技能已就位：${seededSkills.join(", ")}`);
  }

  // 建立内存 byte-offset 索引（可从文件完全重建）
  index.rebuild();
  const stats = index.stats();
  log(
    `[amicrew] index rebuilt: ${stats.sessions} session(s), ${stats.locators} entr(ies)`,
  );

  // P1：运行时池 + 回合调度器 + 幂等表
  // 技能服务（P12）：全局 `~/.amicrew/skills` + 每个 Bot 的专属目录；
  // 启停状态在 `~/.amicrew/skills.json`。
  const skills = new SkillService();
  // 技能市场（ModelScope）：搜索 / 详情 / 安装到本地技能目录。
  const skillsMarket = new SkillMarket();
  // MCP 服务（P13）：管理 `~/.amicrew/mcp.json`（pi 原生读同一个文件），
  // 并按 Bot 的 `mcpIds` 白名单过滤（通过 pi 的 loadConfig 钩子）。
  const mcp = new McpService();
  // MCP 市场（ModelScope MCP 广场）：搜索 / 取启动配置 / 写进 mcp.json。
  const mcpMarket = new McpMarket({ mcp });
  // 排队快照（连续对话的「已加入任务 / 下一轮排队」面板）：
  // 真相分散在两处（pi 的 steering 队列 / 调度器自己的队列），
  // 这里把二者合成一个出口，前端只需要听 `queue.updated` 一个事件。
  const queueFeed = new QueueFeed({ bus });
  const runtimePool = new RuntimePool({ bots, bus, skills, mcp, queueFeed });
  // 连续对话：Bot 忙时把用户的新消息分流到「插进当前回合 / 排下一轮」。
  // 判定用一次独立的小量 LLM 调用（见 continuityJudge.ts），失败一律降级为「下一轮」。
  const continuityOptions = normalizeContinuity(readGlobalSettings().continuity) ?? {
    ...DEFAULT_CONTINUITY,
  };
  const continuity = new RuntimeContinuity(runtimePool, continuityOptions);
  // 「下一轮」队列的落盘快照（重启不丢）：调度器写入，启动时读回来重新入队。
  const pendingQueueStore = new PendingQueueStore();
  // 主会话里最近一轮（`/status` 空闲时报告它）；读不到就当没跑过。
  const lastTurnOfBot = (botId: string): Turn | undefined => {
    const sessionId = bots.tryGet(botId)?.sessionId;
    if (!sessionId) return undefined;
    try {
      const turns = assembleTurns(index.branchEntries(botId, sessionId));
      return turns[turns.length - 1];
    } catch {
      return undefined;
    }
  };
  // 内置斜杠命令（`/model` `/status` `/stop`）。
  // 为什么放在调度器里、且不取运行时：429 配额耗尽时「会话还在、模型不能用」，
  // 切模型是配置写入 —— 不需要模型参与，所以必须是唯一能自救的路径；
  // `/status` `/stop` 同理，只读快照 / 只调 abort，不发模型请求。
  const commandDeps: CommandDeps = {
    getModelRef: (botId) => {
      try {
        return bots.get(botId).modelId;
      } catch {
        return undefined;
      }
    },
    setModelRef: (botId, modelId) => {
      const bot = bots.update(botId, { modelId });
      bus.emit("bot.updated", { bot }, { botId: bot.id });
    },
    listModels: async () => (await listModels()).models,
    resolveModel: async (ref) => resolveModel(ref),
  };
  const scheduler = new TurnScheduler(runtimePool, {
    continuity,
    queueFeed,
    // 「下一轮」队列落盘：重启（自更新 / 崩溃）后把排队中的消息接回来
    queueStore: pendingQueueStore,
    builtins: (text, botId) => runBuiltinCommand(text, botId, commandDeps),
  });
  // `/status` `/stop` 要读调度器与运行时池，而两者都晚于 commandDeps 建好 ——
  // 这里补上（命令只会在用户发消息时执行，那时引用一定已初始化）。
  commandDeps.status = (botId) => {
    const running = scheduler.isBusy(botId);
    const active = runtimePool.activeTurn(botId);
    const queued = scheduler.queueLength(botId);
    return {
      running,
      ...(active ? { active } : {}),
      // 空闲时才读盘拿「上一轮」—— 忙碌时实时快照就是更新的那一份，
      // 而且定时任务的独立会话不该混进主会话的「上一轮」。
      ...(running ? {} : { last: lastTurnOfBot(botId) }),
      ...(queued > 0 ? { queued } : {}),
    };
  };
  commandDeps.stop = async (botId) => {
    // peek：没有运行时 = 没有回合在跑，别为了停一个不存在的东西去建运行时
    const runtime = runtimePool.peek(botId);
    return runtime ? runtime.abort() : false;
  };
  // 两处队列都已存在 —— 给出口接上数据源（构造时互相依赖，只能后置）。
  queueFeed.setSources({
    steer: (botId) => runtimePool.pendingSteer(botId),
    next: (botId) => scheduler.pendingQueue(botId),
  });
  const idempotency = new IdempotencyStore();
  const pruned = idempotency.prune();
  if (pruned > 0) log(`[amicrew] idempotency: pruned ${pruned} expired record(s)`);

  // P3：渠道管理器（飞书单聊）
  const channels = new ChannelManager({
    bots,
    scheduler,
    index,
    bus,
    log: (level, message) => log(`[amicrew:channel:${level}] ${message}`),
  });
  // 渠道消息的来源标注由 ChannelManager 生成（按 Bot 取前缀）
  runtimePool.setFormatSourceLabel((botId, source) => {
    // 定时任务触发的输入：模型据此知道这是自动执行，不是用户在说话
    if (source.kind === "cron") return `[定时任务 · ${source.taskName}]`;
    // 留言：另一个会话（定时任务的独立会话 / 别的 bot）甩过来的一句话。
    // 带「留言」二字，模型才不会把后台结论当成用户刚说的话。
    if (source.kind === "note") {
      if (source.taskName) return `[定时任务「${source.taskName}」留言]`;
      // 名字优先用 source 里的快照（与 txt 同源），旧条目没快照才现场查注册表
      const name = source.fromBotName ?? bots.tryGet(source.fromBotId)?.name ?? source.fromBotId;
      return `[${botLabel(source.fromBotId, name)} 留言]`;
    }
    // 重启后的系统通知：模型据此知道「我刚重启过」
    if (source.kind === "restart") return "[重启]";
    // 分身：自己那条并发执行线 / 结果贴回
    if (source.kind === "avatar") {
      const title = source.title ?? source.avatarId;
      if (source.role === "task") return `[分身 · ${title}]`;
      // triggerTurn：本条结果以回合输入形式回来（continueOnResult=true），需要模型接着干活
      return source.triggerTurn
        ? `[分身结果 · ${title}（结果已回到主会话，请基于它继续推进此前承诺的后续工作，需要时向用户汇报结论）]`
        : `[分身结果 · ${title}]`;
    }
    // Bot 编排：派发（子 bot 侧）/ 结果回投（主 bot 侧）
    if (source.kind === "bot") {
      const name = source.fromBotName ?? bots.tryGet(source.fromBotId)?.name ?? source.fromBotId;
      const who = botLabel(source.fromBotId, name);
      if (source.role === "dispatch") return `[派发 · ${who}]`;
      return source.triggerTurn
        ? `[结果 · ${who}（结果已回到主会话，请基于它继续推进此前承诺的后续工作，需要时向用户汇报结论）]`
        : `[结果 · ${who}]`;
    }
    return channels.formatSourceLabel(botId, source);
  });
  // 回合结束 → 投递回渠道（带 source：web 回合要同步一份给已接入的渠道）
  runtimePool.setOnTurnFinished((turn, source) => channels.handleTurnFinished(turn, source));
  // 回合启动前登记出站投递目标（定时任务的结果要回到创建它的会话）
  scheduler.setDeliveryRegistry({
    register: (turnId, target) => channels.registerDelivery(turnId, target),
  });
  // 重启前排队的消息接回来（必须晚于渠道就绪：恢复时要重新登记投递目标）
  {
    const restored = pendingQueueStore.load();
    if (restored.length > 0) {
      const count = scheduler.restorePending(restored);
      if (count > 0) log(`[amicrew] 恢复了 ${count} 条重启前排队的消息`);
      else log(`[amicrew] 丢弃了 ${restored.length} 条过期排队消息（超过恢复窗口）`);
    }
  }
  // 为所有 bot 注册 `amicrew_message` 工具（主动发消息；没配渠道的 bot 调用时如实报错）
  runtimePool.setMessageService(channels);
  // 为所有 bot 注册 `amicrew_memory` 工具（长期记忆 MEMORY.md）。
  // 注入 `index` 是为了「某天 txt 缺失但 jsonl 有回合」时整份重建原料。
  const memory = new MemoryService({ index });
  runtimePool.setMemoryService(memory);

  // 为所有 bot 注册 `amicrew_websearch` 工具（联网搜索 / 读网页）。
  // 服务商与 key 存在 `~/.amicrew/websearch.json`，工具每次调用现读。
  const websearch = new WebsearchService();
  runtimePool.setWebsearchService(websearch);

  // 跨天划分会话 + 复盘昨天（原「做梦」定时任务，现在挂在「当天第一条消息」上）
  const rollover = new DailyRollover({ bots, memory });
  scheduler.setBeforeTurn((botId) => rollover.beforeTurn(botId));
  // 换会话的判据只有这一处：池子在 `get()` / 建运行时前问一次就换
  runtimePool.setSessionRotationGate((botId) => rollover.needsRollover(botId));

  // P5：定时任务（调度器 + 任务表 + LLM 工具）
  const cronStore = new CronStore();
  const cronService = new CronService({
    store: cronStore,
    bus,
    bots,
    scheduler,
    // 定时任务不绑投递目标：结果留在会话里，发消息由 Bot 调 amicrew_message 决定
    log: (level, message) => log(`[amicrew:cron:${level}] ${message}`),
  });

  // 任务列表（提案 / 审批 / 执行 / 完成）—— 与定时任务分工见 `tasks/types.ts` 头注。
  const taskStore = new TaskStore();
  const taskService = new TaskService({
    store: taskStore,
    bus,
    log: (level, message) => log(`[amicrew:task:${level}] ${message}`),
  });
  // 任务 runner：把任务列表接到定时任务上（队列空即停用，见 tasks/runner.ts 头注）
  const taskRunner = new TaskRunner({
    tasks: taskService,
    cron: cronService,
    isBusy: (botId) => scheduler.isBusy(botId),
    log: (level, message) => log(`[amicrew:task:${level}] ${message}`),
  });
  // 任务表一变（新建 / 审批 / 完成 / 失败）→ runner 跟着启停
  taskService.setChangeHook((botId) => taskRunner.sync(botId));

  // 定时任务触发前先过闸门：任务 runner 判定队列里有没有活、Bot 忙不忙、静默够不够。
  cronService.setGate((task) => taskRunner.gate(task));
  // 给各 Bot 的会话注册 `amicrew_cron` 工具（runtime 是懒创建的，此刻还没有）
  runtimePool.setCronService(cronService);
  // 给各 Bot 的会话注册 `amicrew_task` 工具（任务列表）
  runtimePool.setTaskService(taskService);
  // 回合结束 → 记定时任务的执行结果
  runtimePool.addOnTurnFinished((turn) => cronService.onTurnFinished(turn));
  // 独立会话的回合只走这一条（不串主会话的投递 / runner 回调），
  // 但记账是同一份 —— 一条任务跑在哪边就归哪边那个清单管。
  runtimePool.addOnCronTurnFinished((turn) => cronService.onTurnFinished(turn));
  // 回合结束 → 记静默锚点 + 兜底推进任务状态（+ runner 收敛）
  runtimePool.addOnTurnFinished((turn, source) => taskRunner.onTurnFinished(turn, source));
  // ── 定时任务：忙时退避的「忙」从哪来 ─────────────────────────────
  //
  // 只用主会话回合结束时刻（`addOnTurnFinished` 的清单）：用户活动 = 主会话；
  // 独立会话的回合由 cron 自己跑，算进来会自己堵自己。
  // 且只认 user / channel 来源 —— 任务 runner 跑的那一轮、重启通知都不算用户活动，
  // 否则定时任务会被刚跑过的任务挡住。
  // 启动后为空 = 视为早已空闲（`?? 0`）。
  const lastTurnEndAt = new Map<string, number>();
  runtimePool.addOnTurnFinished((turn, source) => {
    if (source?.kind === "user" || source?.kind === "channel") {
      lastTurnEndAt.set(turn.botId, Date.now());
    }
  });
  const cronScheduler = new CronScheduler({
    service: cronService,
    store: cronStore,
    isBotBusy: (botId, idleMs) =>
      scheduler.isBusy(botId) ||
      scheduler.pendingQueue(botId).length > 0 ||
      Date.now() - (lastTurnEndAt.get(botId) ?? 0) < idleMs,
    log: (level, message) => log(`[amicrew:cron:${level}] ${message}`),
  });

  // ── 分身（同一 Bot 的另一条并发执行线）──────────────────────────────
  //
  // 复用 cron 的独立会话机制：独立上下文、用完即弃；跑完把结果作为一条留言贴回本 Bot 主会话
  //（不触发回合 —— 分身与主 Bot 是同一个我，没必要再让主 Bot 开一轮复述）。
  // 与派发的区别是执行者**就是本 Bot 自己**（同一份提示词 / 技能 / 工作目录）。
  const avatarService = new AvatarService({
    bots,
    bus,
    scheduler,
    store: new AvatarStore(),
    resolveChat: (botId) => channels.resolveChat(botId),
    notes: (botId, input) => runtimePool.notifyMain(botId, input),
    // `/avatar <任务>` 不建回合 → 把 prompt 记进主会话（右侧气泡），与结果成对
    prompts: (botId, input) => runtimePool.notifyMainPrompt(botId, input),
    sendToChannel: (botId, text) => channels.sendMessage(botId, { text }),
    abortTurn: (turnId) => runtimePool.findRuntime(turnId)?.abort() ?? Promise.resolve(false),
    // 主会话正忙（有回合在跑）→ 分身结果先挂起（pendingDelivery），等主会话空闲再补投
    isMainBusy: (botId) => runtimePool.isBusy(botId),
    log: (level, message) => log(`[amicrew:avatar:${level}] ${message}`),
  });
  runtimePool.setAvatarService(avatarService);
  runtimePool.addOnAvatarTurnFinished((turn) => avatarService.onTurnFinished(turn));
  // 主会话回合结束 → 让出一拍（等 busy 标记释放）后把挂着的分身结果补投进去
  runtimePool.addOnTurnFinished((turn) => {
    setTimeout(() => avatarService.flushPendingDelivery(turn.botId), 0);
  });
  commandDeps.spawnAvatar = async (botId, task) => {
    // `/avatar <任务>` 不建回合 —— 把用户输入的 prompt 记进主会话（右侧气泡），
    // 跑完后结果回到左侧，消息列表里才是成对的「prompt + 结果」。
    const avatar = await avatarService.spawn(botId, { task, promptText: `/avatar ${task}` });
    return { avatarId: avatar.id };
  };

  // ── Bot 编排（派发）────────────────────────────────────────────────
  //
  // 所有 bot 都拿到 `amicrew_bot`：主 bot（含分身）可建 / 改 / 删 bot + 派活，普通 bot 能查能派活（不能建 / 改 / 删 Bot）。
  // 派发 = 给目标 bot 提交一次回合（复用 TurnScheduler）；
  // 子 bot 跑完后，结果作为一条留言（`source.kind="bot"` / role=result）贴回发起方主会话，
  // 不触发回合（与分身结果同一条留言通道）。
  //
  // 装配顺序：需要 channels（回投时的投递目标）与 cronService（删 bot 时停它的任务）。
  const dispatchStore = new BotDispatchStore();
  const dispatchService = new BotDispatchService({
    bots,
    bus,
    scheduler,
    store: dispatchStore,
    // 结果贴回发起方主会话（留言，不触发回合）
    notes: (botId, input) => runtimePool.notifyMain(botId, input),
    // 有渠道时顺带把结果发一份过去
    resolveChat: (botId) => channels.resolveChat(botId),
    sendToChannel: (botId, text) => channels.sendMessage(botId, { text }),
    // 打断目标 bot 的当前回合
    abortTurn: async (botId) => {
      const rt = runtimePool.peek(botId) ?? (await runtimePool.get(botId));
      return rt.abort();
    },
    // 状态聚合用：当前回合 id / 排队长度
    runtimeState: (botId) => ({
      runningTurnId: runtimePool.activeTurn(botId)?.id,
      queueLength: scheduler.queueLength(botId),
    }),
    // 删 bot 时的善后：停运行时 / 停渠道 / 停它的定时任务
    onBotDeleted: (botId) => {
      runtimePool.dispose(botId);
      void channels.remove(botId);
      cronService.removeBot(botId);
      avatarService.removeBot(botId);
    },
    log: (level, message) => log(`[amicrew:dispatch:${level}] ${message}`),
  });
  // 为所有 bot 注册 `amicrew_bot` 工具（runtime 是懒创建的，此刻还没有）
  runtimePool.setDispatchService(dispatchService);
  // 回合结束 → 收口派发结果并回投发起方主会话（留言）
  runtimePool.addOnTurnFinished((turn) => dispatchService.onTurnFinished(turn));

  const registry = createRegistry({
    bots,
    bus,
    index,
    startedAt: Date.now(),
    version: VERSION,
    runtimePool,
    scheduler,
    idempotency,
    channels,
    cron: cronService,
    tasks: taskService,
    taskRunner,
    dispatch: dispatchService,
    avatar: avatarService,
    skills,
    skillsMarket,
    mcp,
    mcpMarket,
    websearch,
  });

  const server = createServer({ bus, registry });

  // 启动渠道（飞书长连接）—— 不阻塞服务监听
  void channels.startAll().catch((err) => {
    log(`[amicrew:channel:error] 启动失败：${err instanceof Error ? err.message : String(err)}`);
  });

  // 自更新需要 supervisor 托管（退出码 75 后有人拉起）—— 不然要说清楚
  if (process.env.AMICREW_SUPERVISED !== "1") {
    logWarn(
      "[amicrew] 警告：当前不是由 supervisor 托管 —— 自更新会被拒绝（重启后没人拉起本进程）。" +
        "生产请用 `npm run supervisor` 启动。",
    );
    // watch 模式（`npm run dev`）另说一句：改代码会自动重启并打断进行中的回合，
    // 误把它当日常入口的人会以为服务一直在崩。
    if (process.env.WATCH_REPORT_DEPENDENCIES !== undefined || process.env.npm_lifecycle_event === "dev") {
      logWarn(
        "[amicrew] dev 模式（node --watch）：改 server 代码会自动重启并打断进行中的回合；" +
          "日常使用请用 `npm run supervisor`。",
      );
    }
  }

  // 首次安装：给主 Bot 也附带每日寒暄定时任务（仅新装一次，老安装升级不补、重启不重复）
  if (freshInstall) {
    createGreetingTask(cronService, primary.id, (err) => {
      logWarn(`[amicrew] 主 Bot 定时寒暄创建失败（忽略）：${err instanceof Error ? err.message : String(err)}`);
    });
  }

  // 启动定时任务调度器（到点触发）
  cronScheduler.start();
  // 任务 runner 启动对账：先把卡死的 running 救回来，再按队列决定启停。
  // 顺序不能反 —— 卡死的 running 会让队列看起来是空的，runner 被停用后那条任务永不重挑。
  taskRunner.syncAll(bots.list().map((b) => b.id));
  const cronTasks = cronStore.listAll().filter((t) => t.enabled && !t.internal).length;
  log(
    `[amicrew] 定时任务调度器已启动（${cronTasks} 个启用中的任务；任务依赖服务常驻）`,
  );

  // ── 自更新（自我改进）─────────────────────────────────────────────
  //
  // Amy 改完代码 → `amicrew_selfupdate` 工具 → 验证 → 合并 → 优雅退出（退出码 75）
  // → supervisor 拉起新进程 → 新进程读重启请求 → 投一条通知回会话。
  //
  // **退出码 75 是与 supervisor 的约定**：75 = 有意重启（清零失败计数），
  // 其他非零 = 崩了（计数 +1，连续 2 次就回滚到上一个可用版本）。
  //
  // 退出动作要等当前回合跑完（回合结果要投递到飞书），所以 shutdown 在下面才赋值。
  let requestShutdown: (code: number) => void = () => {};
  const selfUpdate = new SelfUpdateService({
    bots,
    // 等当前回合结束 —— 重启不能打断正在说的话
    waitIdle: async (botId) => {
      const rt = runtimePool.peek(botId) ?? (await runtimePool.get(botId));
      await rt.waitIdle();
    },
    requestShutdown: (code) => requestShutdown(code),
    // 重启通知投回原来的飞书会话
    deliverNotice: async (botId, text) => {
      const chat = channels.resolveChat(botId);
      await scheduler.submit(
        "restart",
        { botId, text, source: { kind: "restart", reason: "服务重启完成" } },
        chat
          ? { delivery: { botId, chatId: chat.chatId, channelId: chat.channelId } }
          : undefined,
      );
    },
    log: (level, message) => log(`[amicrew:selfupdate:${level}] ${message}`),
  });
  // 为**主 bot** 注册 `amicrew_selfupdate` 工具
  runtimePool.setSelfUpdateService(selfUpdate);

  // 启动兜底：上次进程遗留的 running / queued 分身标 failed 并贴一条提示（不续跑）。
  //
  // **必须放在所有 set*Service 之后**：它会给主会话写留言 → 触发 runtime 创建。
  // 放在前面的话，那次创建会拿着「还没装 selfupdate / dispatch」的旧装配建运行时并
  // 塞回池子（set*Service 当时只清 `#runtimes`，看不见正在创建中的那个）。
  avatarService.sweepOnBoot();

  // ── 重启会话恢复（前置：实例锁）───────────────────────────────────
  //
  // 锁要在 listen 之前写：本进程一起来就宣告「我在跑」，后来者看到活着的 pid 就
  // 不去「恢复」别人的回合（多实例并存过）。
  writeInstanceLock(args.port);

  // 兜底：探测与实际 listen 之间有竞态（别的进程刚好占了），别抛未捕获异常
  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      logError(`[amicrew] 端口 ${args.port} 已被占用（启动瞬间被占），退出。`);
    } else {
      logError(`[amicrew] 监听失败：${err.message}`);
    }
    process.exit(0);
  });
  server.listen(args.port, args.host, () => {
    log(`[amicrew] agentDir: ${agentDir()}`);
    log(`[amicrew] listening on http://${args.host}:${args.port}`);
    log(`[amicrew] rpc: POST /rpc   events: GET /events`);
  });

  // 启动后处理：自愈回滚判定 + 重启通知 + 记录可用版本
  void selfUpdate
    .onBoot()
    .then((outcome) => {
      if (outcome.action === "rollback") {
        log(`[amicrew] 自愈回滚：${outcome.detail ?? ""}（即将重启）`);
      } else if (outcome.action === "stuck") {
        logError(`[amicrew] 自愈回滚失败：${outcome.detail ?? "未知原因"} —— 需要人工介入`);
      }
    })
    .catch((err) => {
      logError(`[amicrew] 启动后处理失败：${err instanceof Error ? err.message : String(err)}`);
    });

  // ── 重启会话恢复 ────────────────────────────────────────────────────
  //
  // 只读磁盘上已有的回合壳（running 壳 + 无终态 = 被杀 / 重启打断），不新开记录。
  // 与上面的「重启完成通知」各自独立投递 —— 同一个 bot 可能连着两个回合，
  // 顺序天然安全（调度器按 Bot 串行）。
  const restartRecovery = new RestartRecovery({
    bots,
    cron: cronService,
    scheduler,
    // 用户原来在哪聊，就回哪（与重启通知同一条规则）
    resolveChat: (botId) => channels.resolveChat(botId),
    log: (level, message) => log(`[amicrew:recovery:${level}] ${message}`),
  });
  void restartRecovery
    .run()
    .catch((err) =>
      logError(`[amicrew] 重启会话恢复失败：${err instanceof Error ? err.message : String(err)}`),
    );

  const shutdown = (code = 0) => {
    log(`\n[amicrew] shutting down (code=${code})...`);
    cronScheduler.stop();
    void channels.disposeAll();
    runtimePool.disposeAll();
    server.close(() => process.exit(code));
    setTimeout(() => process.exit(code), 2000).unref();
  };
  requestShutdown = shutdown;
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
}

async function authImport(argv: string[]): Promise<void> {
  let source = defaultSourceDir();
  let overwrite = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--from") {
      const v = argv[i + 1];
      if (v) source = v;
      i++;
    } else if (arg === "--overwrite") {
      overwrite = true;
    }
  }
  const res = importCredentials(source, { overwrite });
  console.log(`[amicrew] 源目录: ${source}`);
  console.log(`[amicrew] 目标目录: ${agentDir()}`);
  for (const f of res.imported) console.log(`  已导入 ${f}`);
  for (const f of res.skipped) console.log(`  已存在，跳过 ${f}（加 --overwrite 可覆盖）`);
  for (const f of res.missing) console.log(`  源目录缺少 ${f}`);
  const status = credentialsStatus();
  console.log(status.ready ? "[amicrew] 凭证就绪" : "[amicrew] 凭证不完整 —— 对话功能不可用");
  // 导入后确认默认模型：源 settings.json 里没写 / 指向的模型不可用时，自动选第一个可用模型
  // （与网页里接上第一个提供商时的行为一致）。
  if (status.ready) {
    try {
      await ensureDefaultModel();
    } catch {
      /* 读不到就不选，不把导入流程搞失败 */
    }
  }
  const def = readDefaultModel();
  if (def) {
    console.log(`[amicrew] 当前默认模型：${def.provider}/${def.modelId}`);
  }
  console.log("[amicrew] 打开界面「配置 › 模型」页修改默认模型");
}

/**
 * 插件（pi 扩展）管理。
 *
 *   amicrew plugin list
 *   amicrew plugin install npm:pi-mcp-adapter
 *   amicrew plugin remove pi-mcp-adapter
 *   amicrew plugin enable  pi-mcp-adapter
 *   amicrew plugin disable pi-mcp-adapter
 *
 * 插件全局生效（所有 Bot 共享）；启停只改清单与 settings.json.packages，
 * **不动已装文件** —— 重新启用立即生效，无需重装。
 */
async function pluginCommand(argv: string[]): Promise<void> {
  const manager = new PluginManager({
    cwd: agentDir(),
    agentDir: agentDir(),
    log: (level, message) => console.log(`[amicrew:plugin:${level}] ${message}`),
  });
  const [sub, ...rest] = argv;

  switch (sub) {
    case undefined:
    case "list": {
      const list = manager.list();
      if (list.length === 0) {
        console.log("[amicrew] 未登记任何插件（安装：amicrew plugin install npm:<包名>）");
      } else {
        for (const p of list) {
          const flags = [p.enabled ? "启用" : "停用", p.installed ? "已安装" : "未安装"];
          if (p.error) flags.push(`加载失败：${p.error}`);
          console.log(`  ${p.id}  [${flags.join(" / ")}]  ${p.source}`);
        }
      }
      const foreign = manager.listForeign();
      if (foreign.length > 0) {
        console.log(`[amicrew] 另有 ${foreign.length} 个非 amicrew 登记的包（pi CLI 装的）：`);
        for (const s of foreign) console.log(`  ${s}`);
      }
      return;
    }

    case "install": {
      const source = rest[0];
      if (!source) {
        console.error("用法：amicrew plugin install npm:<包名> | <git url> | <本地路径>");
        process.exitCode = 1;
        return;
      }
      const entry = await manager.install(source);
      console.log(`[amicrew] 已安装 ${entry.id}（${entry.source}）—— 重启 amicrew 后生效`);
      return;
    }

    case "remove": {
      const id = rest[0];
      if (!id) {
        console.error("用法：amicrew plugin remove <插件 id>");
        process.exitCode = 1;
        return;
      }
      await manager.remove(id);
      console.log(`[amicrew] 已卸载 ${id} —— 重启 amicrew 后生效`);
      return;
    }

    case "enable":
    case "disable": {
      const id = rest[0];
      if (!id) {
        console.error(`用法：amicrew plugin ${sub} <插件 id>`);
        process.exitCode = 1;
        return;
      }
      const entry = manager.setEnabled(id, sub === "enable");
      console.log(`[amicrew] ${entry.id} 已${sub === "enable" ? "启用" : "停用"} —— 重启 amicrew 后生效`);
      return;
    }

    default:
      console.error(`未知的插件子命令：${sub}`);
      process.exitCode = 1;
  }
}

const [command = "serve", ...rest] = process.argv.slice(2);

if (command === "serve") {
  await serve(parseArgs(rest));
} else if (command === "auth" && rest[0] === "import") {
  await authImport(rest.slice(1));
} else if (command === "plugin") {
  await pluginCommand(rest);
} else if (command === "--help" || command === "-h" || command === "help") {
  console.log(`amicrew ${VERSION}

用法：
  amicrew serve [--port 5175] [--host 127.0.0.1]
  amicrew auth import [--from ~/.pi/agent] [--overwrite]
  amicrew plugin list|install <source>|remove <id>|enable <id>|disable <id>

环境变量：
  AMICREW_HOME   agentDir 根目录（默认 ~/.amicrew）
  AMICREW_PORT   默认监听端口（默认 5175）
`);
} else {
  console.error(`未知命令：${command}（试试 --help）`);
  process.exit(1);
}
