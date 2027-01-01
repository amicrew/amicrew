/**
 * RPC 方法实现。
 *
 * P0 实现：bot.*、health、auth.status、state.snapshot、sync.since。
 * 其余 v1 方法（message.* / turn.* / file.* / skill.* / channel.* / model.* / usage.*）
 * 在 P1~P3 逐步注册；未注册时 registry 返回 UNSUPPORTED（协议登记但本阶段未实现）。
 */
import { BotRegistry, PRIMARY_BOT_ID } from "../bots/registry.ts";
import { createGreetingTask } from "../bots/greeting.ts";
import { isAvatarId } from "../bots/avatars.ts";
import fs from "node:fs";
import { EventBus } from "../events/bus.ts";
import {
  SessionIndex,
  isMessageEntry,
  isTurnEntry,
  toMessage,
  toMillis,
  toTurn,
  steerCancelledId,
} from "../storage/index.ts";
import { assembleTurns } from "../storage/turns.ts";
import { selectPairPage } from "../storage/history.ts";
import { ProtocolError } from "../protocol/errors.ts";
import { PROTOCOL_VERSION } from "../events/bus.ts";
import {
  RpcRegistry,
  optionalBoolean,
  optionalNumber,
  optionalAttachmentRefs,
  optionalRecord,
  optionalString,
  optionalStringArray,
  requireString,
} from "./registry.ts";
import { IdempotencyStore } from "../idempotency/store.ts";
import { setDefaultModel } from "../models/credentials.ts";
import { applyLocalSources, scanLocalSources } from "../models/importScan.ts";
import {
  CUSTOM_APIS,
  addCustomProvider,
  listModels,
  listProviders,
  loginWithApiKey,
  logoutProvider,
  probeModels,
  removeCustomProvider,
  setEnabledModels,
  setModelLimits,
  type CustomApi,
} from "../models/providers.ts";
import type { BotPatch } from "../bots/registry.ts";
import type { Message, MessageSource, ThinkingLevel, Turn } from "../protocol/types.ts";
import type { RuntimePool } from "../runtime/runtimePool.ts";
import type { TurnScheduler } from "../runtime/turnScheduler.ts";
import type { ChannelManager } from "../channels/manager.ts";
import { requirePlatform } from "../channels/config.ts";
import type { PlatformId } from "../channels/platforms.ts";
import type { CronService } from "../cron/service.ts";
import type { CronBusy } from "../cron/types.ts";
import type { TaskService } from "../tasks/service.ts";
import type { TaskRunner } from "../tasks/runner.ts";
import type { TaskPriority, TaskStatus } from "../tasks/types.ts";
import type { BotDispatchService } from "../bots/dispatch/service.ts";
import type { AvatarService } from "../avatar/service.ts";
import { uiBroker } from "../runtime/uiBridge.ts";
import {
  readGlobalSettings,
  writeDefaultThinkingLevel,
  effectiveDefaultThinkingLevel,
} from "../settings.ts";
import { SkillService } from "../skills/service.ts";
import { SkillMarket } from "../skills/market.ts";
import { McpService } from "../mcp/service.ts";
import { McpMarket } from "../mcp/market.ts";
import { listDirectory, WorkspaceError } from "../runtime/workspace.ts";
import { listDirs, DirPickerError } from "../runtime/dirPicker.ts";
import { assertDirectory, openInFileManager } from "../runtime/reveal.ts";
import {
  listBackups,
  loadMemory,
  parseMemoryLoose,
  readBackup,
  readMemoryState,
  writeMemory,
} from "../memory/store.ts";
import { normalizeBudget, readBudget, toBudgetFile } from "../memory/budget.ts";
import type {
  MemoryGetResult,
  MemoryHistoryResult,
  MemorySetBudgetResult,
  MemorySetResult,
} from "../protocol/memory.ts";
import {
  PROMPT_SCOPES,
  readPrompt,
  scopeNeedsBot,
  writePrompt,
  type PromptScope,
} from "../prompts/store.ts";
import {
  DEFAULT_CONFIG as DEFAULT_SHAPING_CONFIG,
  loadShapingConfig,
  saveShapingConfig,
} from "../runtime/shaping.ts";
import {
  WEBSEARCH_PROVIDERS,
  WebsearchConfigError,
  loadWebsearchConfig,
  saveWebsearchConfig,
  type WebsearchConfig,
  type WebsearchProviderId,
} from "../websearch/config.ts";
import { WebsearchService } from "../websearch/service.ts";
import { DEFAULT_BASE_URL } from "../websearch/providers.ts";
import { markRead, readWatermarks } from "../inbox/readWatermarks.ts";

export const PROTOCOL_API_VERSION = PROTOCOL_VERSION;

const THINKING_LEVELS: ReadonlySet<string> = new Set([
  "off",
  "low",
  "medium",
  "high",
  "xhigh",
  "follow",
]);

/** 把任意对象转成「字符串 → 字符串」字典（非字符串值直接丢弃）。 */
function toStringRecord(
  value: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  if (!value) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export type RpcDeps = {
  bots: BotRegistry;
  bus: EventBus;
  index: SessionIndex;
  /** 服务启动时间 */
  startedAt: number;
  /** 协议版本（字符串，用于 health） */
  version: string;
  /** P1：运行时池（可为 undefined —— 未接运行时时的测试用） */
  runtimePool?: RuntimePool;
  /** P1：回合调度器 */
  scheduler?: TurnScheduler;
  /** P1：幂等表 */
  idempotency?: IdempotencyStore;
  /** P3：渠道管理器 */
  channels?: ChannelManager;
  /** P5：定时任务服务 */
  cron?: CronService;
  /** 任务列表服务（提案 / 审批 / 执行 / 完成）。 */
  tasks?: TaskService;
  /** 任务 runner（状态展示 + 手动立即执行）。 */
  taskRunner?: TaskRunner;
  /** P11：Bot 编排服务（派发记录） */
  dispatch?: BotDispatchService;
  /** 分身服务（记录查询） */
  avatar?: AvatarService;
  /** P12：技能服务 */
  skills?: SkillService;
  /** 技能市场（ModelScope）—— 搜索 / 详情 / 安装 / 卸载。 */
  skillsMarket?: SkillMarket;
  /** P13：MCP 服务 */
  mcp?: McpService;
  /** MCP 市场（ModelScope）—— 搜索 / 取启动配置 / 安装 / 卸载。 */
  mcpMarket?: McpMarket;
  /** 联网搜索服务（缺省时 RPC 自己建一个，读同一份文件）。 */
  websearch?: WebsearchService;
};

export function createRegistry(deps: RpcDeps): RpcRegistry {
  const registry = new RpcRegistry();
  const { bots, bus, index } = deps;

  // ── 6.1 Bot ──────────────────────────────────────────────────────────────

  registry.register("bot.list", () => ({ bots: bots.list() }));

  registry.register("bot.get", (params) => {
    const botId = requireString(params, "botId");
    return { bot: bots.get(botId) };
  });

  registry.register("bot.create", (params) => {
    const name = requireString(params, "name");
    // 工作目录缺省 = 该 Bot 自己的 `bots/<id>/workspace`（服务端自动创建）；
    // 显式指定的目录必须已存在 —— 不替用户猜路径、也不悄悄建出拼错的目录。
    const workspacePath = optionalString(params, "workspacePath")?.trim();
    if (workspacePath && !fs.existsSync(workspacePath)) {
      throw new ProtocolError(
        "INVALID_ARGUMENT",
        `工作目录不存在：${workspacePath}（先建好目录，或留空用默认目录）`,
        { field: "workspacePath" },
      );
    }
    const avatar = optionalString(params, "avatar");
    if (avatar !== undefined && avatar !== "" && !isAvatarId(avatar)) {
      throw new ProtocolError("INVALID_ARGUMENT", `Unknown avatar preset: ${avatar}`, {
        field: "avatar",
      });
    }
    const prompt = optionalString(params, "prompt");
    const tag = optionalString(params, "tag");
    const description = optionalString(params, "description");
    const modelId = optionalString(params, "modelId");
    const thinkingLevel = optionalString(params, "thinkingLevel") as ThinkingLevel | undefined;
    if (thinkingLevel !== undefined && !THINKING_LEVELS.has(thinkingLevel)) {
      throw new ProtocolError("INVALID_ARGUMENT", "Invalid thinkingLevel", {
        field: "thinkingLevel",
      });
    }
    const bot = bots.create({
      name,
      ...(workspacePath ? { workspacePath } : {}),
      ...(avatar ? { avatar } : {}),
      ...(tag !== undefined ? { tag } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(modelId !== undefined ? { modelId } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    });
    // 提示词不是 bot.json 的字段 —— 它落 `bots/<id>/AGENT.md`（见 prompts/store.ts）。
    // 建 Bot 时一并写入：否则调用方还得再发一次 prompt.set 才能定下这个 Bot 的角色。
    if (prompt !== undefined) writePrompt("bot", bot.id, prompt);
    // 默认附带每日寒暄任务（可用 greetingSchedule:false 关闭）；失败不影响建 Bot
    if (optionalBoolean(params, "greetingSchedule") !== false) {
      createGreetingTask(deps.cron, bot.id);
    }
    // 立刻分配 sessionId：它只是往 bot.json 写一个 id，不建会话文件（零成本），
    // 但让「Bot ↔ 会话」的映射从创建那一刻就是确定的。
    const sessionId = bots.ensureSessionId(bot.id);
    bus.emit("bot.created", { bot: { ...bot, sessionId } }, { botId: bot.id });
    return { bot: { ...bot, sessionId } };
  });

  registry.register("bot.update", (params) => {
    const botId = requireString(params, "botId");
    const rawPatch = optionalRecord(params, "patch");
    if (!rawPatch) {
      throw new ProtocolError("INVALID_ARGUMENT", "Missing parameter: patch", { field: "patch" });
    }
    const patch: BotPatch = {};
    if (typeof rawPatch.name === "string") patch.name = rawPatch.name;
    if (typeof rawPatch.avatar === "string") {
      // 空串 = 清掉头像（回到名称首字）；其余必须是白名单里的预设 id
      if (rawPatch.avatar !== "" && !isAvatarId(rawPatch.avatar)) {
        throw new ProtocolError("INVALID_ARGUMENT", `Unknown avatar preset: ${rawPatch.avatar}`, {
          field: "avatar",
        });
      }
      patch.avatar = rawPatch.avatar;
    }
    if (typeof rawPatch.tag === "string") patch.tag = rawPatch.tag;
    if (typeof rawPatch.description === "string") patch.description = rawPatch.description;
    if (typeof rawPatch.prompt === "string") writePrompt("bot", botId, rawPatch.prompt);
    if (typeof rawPatch.workspacePath === "string") {
      // 空串 = 恢复默认目录（registry 处理）；非空则必须已存在
      const ws = rawPatch.workspacePath.trim();
      if (ws && !fs.existsSync(ws)) {
        throw new ProtocolError(
          "INVALID_ARGUMENT",
          `工作目录不存在：${ws}（先建好目录，或清空输入框用默认目录）`,
          { field: "workspacePath" },
        );
      }
      patch.workspacePath = ws;
    }
    if (typeof rawPatch.modelId === "string") patch.modelId = rawPatch.modelId;
    if (typeof rawPatch.status === "string") patch.status = rawPatch.status as BotPatch["status"];
    if (typeof rawPatch.thinkingLevel === "string") {
      patch.thinkingLevel = rawPatch.thinkingLevel as ThinkingLevel;
    }
    if (typeof rawPatch.lastPromptPreview === "string") {
      patch.lastPromptPreview = rawPatch.lastPromptPreview;
    }
    const channelSourceLabel = optionalString(params, "channelSourceLabel");
    const bot = bots.update(
      botId,
      patch,
      channelSourceLabel !== undefined ? { channelSourceLabel } : {},
    );
    bus.emit("bot.updated", { bot }, { botId: bot.id });
    return { bot };
  });

  registry.register("bot.delete", (params) => {
    const botId = requireString(params, "botId");
    // 先停掉运行时（释放 pi session / 模型连接），再软删除配置
    deps.runtimePool?.dispose(botId);
    // 停掉渠道并删除凭证（否则飞书长连接会继续往已删的 Bot 发消息）
    void deps.channels?.remove(botId);
    // 停掉该 Bot 的定时任务（否则调度器会继续给已删的 Bot 触发回合）
    deps.cron?.removeBot(botId);
    bots.delete(botId);
    bus.emit("bot.deleted", { botId }, { botId });
    return { ok: true };
  });

  registry.register("bot.status", (params) => {
    const botId = requireString(params, "botId");
    const bot = bots.get(botId);
    return {
      status: bot.status,
      ...(bot.lastDurationMs !== undefined ? { elapsedMs: bot.lastDurationMs } : {}),
    };
  });

  /**
   * 侧栏聚合：每个 Bot 的「最后一条消息时间 / 每轮终答复时间 / 任务与提案数」。
   *
   * 三件事一次拉完，侧栏不必再逐 Bot 调 message.list + task.list：
   *   - `lastMessageAt` → 列表排序（仿 IM，谁刚有新消息谁靠上）。只算**对外可见的答复**
   *     （终答复 endedAt + 结果类留言 createdAt）：回合进行中 pi 会把每条 assistant
   *     中间产物写进会话，拿原始 entry 时间排序会让「正在跑」的 Bot 一路窜到最上面。
   *   - `replyAts`     → 未读数（拿已读水位一减即得）
   *   - `tasks` / `proposals` → 头像角标
   *
   * 只读**主会话**（`bot.sessionId`）：定时任务的独立会话不在主对话页显示，
   * 算进未读会让角标永远清不掉。
   */
  registry.register("inbox.summary", () => {
    const out: {
      botId: string;
      lastMessageAt?: number;
      replyAts: number[];
      tasks: number;
      proposals: number;
    }[] = [];

    for (const bot of bots.list()) {
      const replyAts: number[] = [];
      let lastMessageAt: number | undefined;

      if (bot.sessionId) {
        // 消息条目扫一遍：
        //   1. 结果类留言以 Bot 的名义贴进主会话 —— 用户没看也算未读：
        //      - 分身结果（source.kind=avatar, role=result）
        //      - 派发结果回投（source.kind=bot, role=result）
        //      - 留言（source.kind=note：amicrew_message to:"main"/"<botId>"）
        //      它们是 custom_message，不是回合壳；时间取 details.createdAt（entry.timestamp 是落盘时刻）。
        //   2. 派发指令（source.kind=bot, role=dispatch）是别的 Bot 派来的活：
        //      它开的那个回合**不算未读、不抬排序**（只在消息列表里看得见）。
        const { entries: messages } = index.query(bot.id, bot.sessionId, {
          types: ["custom_message"],
          limit: 120,
        });
        const dispatchTurnIds = new Set<string>();
        const dispatchInputIds = new Set<string>();
        for (const entry of messages) {
          if (!isMessageEntry(entry)) continue;
          const msg = toMessage(entry) as
            | {
                id?: string;
                source?: { kind?: string; role?: string };
                createdAt?: number;
                turnId?: string;
              }
            | undefined;
          const src = msg?.source;
          if (!src) continue;
          if (src.kind === "bot" && src.role === "dispatch") {
            if (typeof msg?.turnId === "string") dispatchTurnIds.add(msg.turnId);
            if (typeof msg?.id === "string") dispatchInputIds.add(msg.id);
            continue;
          }
          const isResult =
            src.kind === "note" ||
            ((src.kind === "avatar" || src.kind === "bot") && src.role === "result");
          if (!isResult) continue;
          // 自动继续（continueOnResult=true）的结果输入本身是一个回合的起点（带 turnId），
          // 其未读与排序由下方该回合的终答复（endedAt）计入，避免一轮算成两条。
          if (typeof msg?.turnId === "string") continue;
          if (typeof msg?.createdAt === "number") replyAts.push(msg.createdAt);
        }

        // 终答复 = 回合终态壳里带正文的那些。限定 custom 避免读整份历史。
        const { entries } = index.query(bot.id, bot.sessionId, {
          types: ["custom"],
          limit: 120,
        });
        const seen = new Set<string>();
        for (const entry of entries) {
          if (!isTurnEntry(entry)) continue;
          const data = entry.data as Record<string, unknown> | undefined;
          if (!data) continue;
          if (data.status === "running") continue;
          if (typeof data.answer !== "string" || data.answer.trim() === "") continue;
          const turnId = typeof data.id === "string" ? data.id : undefined;
          const inputMessageId =
            typeof data.inputMessageId === "string" ? data.inputMessageId : undefined;
          // 派发触发的回合：不算未读（被派发的 Bot 那边只展示在消息列表里）
          if (
            (turnId !== undefined && dispatchTurnIds.has(turnId)) ||
            (inputMessageId !== undefined && dispatchInputIds.has(inputMessageId))
          ) {
            continue;
          }
          if (turnId) {
            if (seen.has(turnId)) continue;
            seen.add(turnId);
          }
          const at =
            typeof data.endedAt === "number"
              ? data.endedAt
              : typeof data.createdAt === "number"
                ? data.createdAt
                : toMillis(entry.timestamp);
          if (at !== undefined) replyAts.push(at);
        }
        replyAts.sort((a, b) => a - b);
        // 排序时间 = 最后一条对外可见的答复（终答复 / 结果类留言）
        if (replyAts.length > 0) lastMessageAt = replyAts[replyAts.length - 1];
      }

      let tasks = 0;
      let proposals = 0;
      if (deps.tasks) {
        for (const task of deps.tasks.list(bot.id)) {
          if (task.status === "approved" || task.status === "running") tasks += 1;
          else if (task.status === "proposed") proposals += 1;
        }
      }

      out.push({
        botId: bot.id,
        ...(lastMessageAt !== undefined ? { lastMessageAt } : {}),
        replyAts,
        tasks,
        proposals,
      });
    }

    // 已读水位一并带回：前端不用再单独请求一次，刷新页面时一份数据就够。
    return { bots: out, now: Date.now(), readAt: readWatermarks() };
  });

  /**
   * 标记某 Bot 已读到 `at`（水位只增不减）。
   *
   * 原先水位存浏览器 localStorage —— 换 origin（localhost:5176 / 127.0.0.1:5175）
   * 就各存一份，角标会无端全部重新亮起。挪到服务端后所有入口共用一份。
   */
  registry.register("inbox.markRead", (params) => {
    const botId = requireString(params, "botId");
    const at = optionalNumber(params, "at");
    if (at === undefined) {
      throw new ProtocolError("INVALID_ARGUMENT", "Missing or invalid parameter: at", {
        field: "at",
      });
    }
    // 不校验 bot 是否存在：水位是「看到哪儿了」的客户端事实，
    // 删掉的 Bot 残留一条水位无害，不该让调用报错。
    return { readAt: markRead(botId, at) };
  });

  // ── 6.10 Bot 编排（派发）─────────────────────────────────────────
  //
  // 派发记录只读：派发本身由 `amicrew_bot` 工具发起（只有主 bot 有该工具），
  // 界面只负责看「派给谁了、结果如何」。

  registry.register("bot.dispatch.list", (params) => {
    const botId = optionalString(params, "botId");
    const rawLimit = optionalNumber(params, "limit");
    const limit = Math.min(Math.max(rawLimit ?? 50, 1), 200);
    const dispatches = deps.dispatch
      ? deps.dispatch.listDispatches(botId, { limit })
      : [];
    return { dispatches };
  });

  // ── 分身记录 ────────────────────────────────────────────────────
  //
  // 只读：分身由 `/avatar` 命令或 `amicrew_avatar` 工具发起。

  registry.register("avatar.list", (params) => {
    const botId = requireString(params, "botId");
    const rawLimit = optionalNumber(params, "limit");
    const limit = Math.min(Math.max(rawLimit ?? 20, 1), 200);
    const avatars = deps.avatar ? deps.avatar.list(botId, { limit }) : [];
    return { avatars };
  });

  // ── 6.8 提示词（全局 / 用户 / Bot 级）────────────────────────
  //
  // 各作用域各自一个文件，运行时每回合重读 → 改完下一轮即生效，
  // 且只让对应 section 失效 prompt cache。

  const promptScopeOf = (params: Record<string, unknown>): PromptScope => {
    const scope = requireString(params, "scope");
    if (!PROMPT_SCOPES.includes(scope as PromptScope)) {
      throw new ProtocolError("INVALID_ARGUMENT", `未知 scope: ${scope}`, { scope });
    }
    return scope as PromptScope;
  };

  /** bot 作用域必须带 botId，且 Bot 必须存在。 */
  const botIdForScope = (
    scope: PromptScope,
    params: Record<string, unknown>,
  ): string | undefined => {
    if (!scopeNeedsBot(scope)) return optionalString(params, "botId");
    const botId = requireString(params, "botId");
    bots.get(botId); // 不存在 → NOT_FOUND
    return botId;
  };

  registry.register("prompt.get", (params) => {
    const scope = promptScopeOf(params);
    return readPrompt(scope, botIdForScope(scope, params));
  });

  registry.register("prompt.set", (params) => {
    const scope = promptScopeOf(params);
    // text 允许为空串（= 清空内容），所以不能用 requireString
    const text = params.text;
    if (typeof text !== "string") {
      throw new ProtocolError("INVALID_ARGUMENT", "Missing or invalid parameter: text", {
        field: "text",
      });
    }
    const botId = botIdForScope(scope, params);
    return writePrompt(scope, botId, text);
  });

  // ── 6.10 记忆（MEMORY.md）───────────────────────────────────────
  //
  // 全部 Bot 级：`botId` 必填且必须存在 —— 记忆落在 `bots/<id>/` 下，
  // 「进谁的配置就改谁的记忆」，没有全局视角改 Bot 级文件的作用域错位。
  //
  // 页面保存走**与 `amicrew_memory` 工具完全相同的** store 路径
  // （`writeMemory`：清窗口 → 校验预算 → 备份 → 原子写）——
  // 不允许「页面能写、工具不能写」两套口径，那种不一致排查起来极贵。

  const memoryBotId = (params: Record<string, unknown>): string => {
    const botId = requireString(params, "botId");
    bots.get(botId); // 不存在 → NOT_FOUND
    return botId;
  };

  registry.register("memory.get", (params) => {
    const botId = memoryBotId(params);
    const view = loadMemory(botId);
    const result: MemoryGetResult = {
      path: view.path,
      text: view.text,
      usage: view.usage,
      budget: view.budget,
      // 直读 memory-state.json：页面才能回答「为什么昨晚记忆没更新」
      state: readMemoryState(botId),
      backupCount: listBackups(botId).length,
    };
    return result;
  });

  registry.register("memory.set", (params) => {
    const botId = memoryBotId(params);
    // text 允许为空串（= 清空记忆），所以不能用 requireString
    const text = params.text;
    if (typeof text !== "string") {
      throw new ProtocolError("INVALID_ARGUMENT", "Missing or invalid parameter: text", {
        field: "text",
      });
    }
    // 超预算 → INVALID_ARGUMENT，data.usage / data.budget 带各区字数（前端标红用）
    const written = writeMemory(botId, parseMemoryLoose(text), { source: "ui" });
    const result: MemorySetResult = {
      usage: written.usage,
      text: written.text,
      expired: written.expired,
    };
    return result;
  });

  registry.register("memory.setBudget", (params) => {
    const botId = memoryBotId(params);
    const totalLimit = optionalNumber(params, "totalLimit");
    const longPercent = optionalNumber(params, "longPercent");
    if (totalLimit === undefined && longPercent === undefined) {
      throw new ProtocolError("INVALID_ARGUMENT", "没有要更新的预算字段", { botId });
    }
    // 缺省的一半取现值 —— 夹取与派生只在 budget.ts 里算，页面 / 工具不会各算各的
    const current = readBudget(botId);
    const budget = normalizeBudget({
      totalLimit: totalLimit ?? current.totalLimit,
      longPercent: longPercent ?? current.longPercent,
    });
    // 读散（budget.ts 直读 bot.json）、写专一（只经 registry.update）：预算不进协议
    // `Bot` 类型，所以要显式广播一次，页面与其它客户端才看得到「同一个 Bot 被改过」
    const bot = deps.bots.update(botId, {}, { memory: toBudgetFile(budget) });
    bus.emit("bot.updated", { bot }, { botId });
    const result: MemorySetBudgetResult = { budget };
    return result;
  });

  registry.register("memory.history", (params) => {
    const botId = memoryBotId(params);
    const rawLimit = optionalNumber(params, "limit");
    const limit = Math.min(Math.max(Math.trunc(rawLimit ?? 20), 1), 200);
    const result: MemoryHistoryResult = { items: listBackups(botId).slice(0, limit) };
    return result;
  });

  registry.register("memory.backup", (params) => {
    const botId = memoryBotId(params);
    // 只读：name 白名单校验 + 目录内校验都在 store.readBackup 里（防路径穿越）
    return readBackup(botId, requireString(params, "name"));
  });

  // ── 6.2 消息与回合（P1 实现）──────────────────────────────────────────

  registry.register("message.send", async (params) => {
    const botId = requireString(params, "botId");
    const text = requireString(params, "text");
    const clientToken = optionalString(params, "clientToken");
    const origin = optionalString(params, "origin") === "channel" ? "channel" : "ui";
    const modelId = optionalString(params, "modelId");
    const thinkingLevel = optionalString(params, "thinkingLevel");
    // 附件只取句柄（ref）—— 元信息由服务端按句柄查自己的索引。
    const attachmentRefs = optionalAttachmentRefs(params, "attachments");

    // 幂等：同一 (method, clientToken) 24h 内返回首次结果，不重复执行
    if (clientToken && deps.idempotency) {
      const cached = deps.idempotency.get("message.send", clientToken);
      if (cached) return cached.result;
    }

    if (!deps.scheduler) {
      throw new ProtocolError("UNSUPPORTED", "Runtime not wired", { method: "message.send" });
    }

    const source: MessageSource = { kind: "user" };
    const result = await deps.scheduler.submit(origin, {
      botId,
      text,
      source,
      ...(modelId ? { modelId } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(attachmentRefs && attachmentRefs.length > 0 ? { attachmentRefs } : {}),
    });

    const payload = {
      messageId: result.messageId,
      turnId: result.turnId,
      ...(result.queued ? { queued: true } : {}),
      ...(result.command ? { command: true } : {}),
      // 内置命令的回复文本（多行，首行是摘要）。扩展命令没有这个字段。
      ...(result.reply ? { reply: result.reply } : {}),
      // 新增：这次输入的去向（started / steer / queued）—— 旧客户端忽略即可。
      ...(result.disposition ? { disposition: result.disposition } : {}),
    };
    if (clientToken && deps.idempotency) {
      deps.idempotency.put("message.send", clientToken, payload);
    }
    return payload;
  });

  registry.register("message.list", (params) => {
    const botId = requireString(params, "botId");
    const sessionId = optionalString(params, "sessionId");
    const before = optionalNumber(params, "before");
    const limit = optionalNumber(params, "limit");
    /**
     * 成对分页：取最近 N 对「用户消息 + 它开启的那一轮」。
     * 给了 pairs 就走成对模式（窗口由 selectPairPage 算），
     * 此时 before 是**页游标**（取比它更早的 N 对），limit 不参与。
     */
    const pairs = optionalNumber(params, "pairs");

    const sessions = deps.index
      .listSessions()
      .filter((s) => s.botId === botId)
      .filter((s) => (sessionId ? s.sessionId === sessionId : true));

    const messages: Message[] = [];
    const turns: Turn[] = [];
    let hasMore = false;
    /** 被撤回的轮内补充（可能属于本条查询窗口外的 session）。 */
    const cancelledIds = new Set<string>();

    const active = deps.runtimePool?.activeTurn(botId);
    const activeTurnId = active?.id;

    for (const s of sessions) {
      const q = deps.index.query(botId, s.sessionId, {
        // 成对模式：只读消息条目（回合另走整条分支组装），窗口在内存里算。
        // "custom" 也要读 —— 轮内补充（amicrew.steer）是 custom 条目，
        // 不读它用户就看不到自己插进当前回合的那句话。
        ...(pairs !== undefined
          ? { types: ["custom_message", "custom"] }
          : {
              ...(before !== undefined ? { before } : {}),
              ...(limit !== undefined ? { limit } : {}),
            }),
      });
      hasMore = hasMore || q.hasMore;
      for (const entry of q.entries) {
        const cancelledId = steerCancelledId(entry);
        if (cancelledId) cancelledIds.add(cancelledId);
        const m = toMessage(entry);
        if (m) messages.push(m as Message);
      }

      // 回合必须从**整条分支**组装：
      //  - 一个回合落两条壳（running + 终态），要去重；
      //  - 过程块 / 正文 / 用量在壳里缺失时从 message entry 重建；
      //  - 只有 running 壳 → interrupted。
      let assembled = assembleTurns(deps.index.branchEntries(botId, s.sessionId), {
        ...(activeTurnId ? { activeTurnId } : {}),
      });
      if (pairs === undefined) {
        if (before !== undefined) assembled = assembled.filter((t) => t.createdAt < before);
        if (limit !== undefined) assembled = assembled.slice(Math.max(0, assembled.length - limit));
      }
      turns.push(...assembled);
    }

    messages.sort((a, b) => a.createdAt - b.createdAt);
    // 撤回标记就地应用：标记条目紧跟着原消息落盘，同窗口查询一定拿得到；
    // 翻页到很早的窗口时可能漏 —— 最坏只是显示成「未撤回」，不影响实际数据。
    if (cancelledIds.size > 0) {
      for (const m of messages) if (cancelledIds.has(m.id)) m.cancelled = true;
    }
    turns.sort((a, b) => a.createdAt - b.createdAt);

    // 运行中的回合：用实时快照覆盖（比盘上的 running 壳新）
    if (active) {
      const idx = turns.findIndex((t) => t.id === active.id);
      if (idx >= 0) turns[idx] = active;
      else turns.push(active);
    }

    if (pairs !== undefined) {
      const page = selectPairPage(messages, turns, {
        pairs,
        ...(before !== undefined ? { before } : {}),
      });
      return {
        messages: page.messages,
        turns: page.turns,
        hasMore: page.hasMore,
        before: page.before,
      };
    }

    return { messages, turns, hasMore };
  });

  registry.register("turn.get", (params) => {
    const turnId = requireString(params, "turnId");
    // 运行中的回合未落盘 → 先看实时快照
    const active = deps.runtimePool?.activeTurnById(turnId);
    if (active) return { turn: active };
    const turn = findTurn(deps.index, turnId);
    if (!turn) {
      throw new ProtocolError("NOT_FOUND", `Turn not found: ${turnId}`, { turnId });
    }
    return { turn };
  });

  registry.register("turn.abort", async (params) => {
    const turnId = requireString(params, "turnId");
    if (!deps.runtimePool) {
      throw new ProtocolError("UNSUPPORTED", "Runtime not wired", { method: "turn.abort" });
    }
    // 按 turnId 直接取运行时（含定时任务的独立会话）——
    // 比「先推导 botId 再 peek」准：同时有主会话与独立会话在跑时，
    // 用 botId 只能拿到主会话那一个，可能停错回合。
    const runtime = deps.runtimePool.findRuntime(turnId);
    if (runtime) return { aborted: await runtime.abort() };
    // 没在跑：确认这个回合至少存在（存在但已结束 → 返回 false，而不是报错）
    const botId =
      deps.runtimePool.findTurnBotId(turnId) ?? findTurnBotId(deps.index, turnId);
    if (!botId) {
      throw new ProtocolError("NOT_FOUND", `Turn not found: ${turnId}`, { turnId });
    }
    return { aborted: false };
  });

  registry.register("turn.steer", async (params) => {
    const turnId = requireString(params, "turnId");
    const text = requireString(params, "text");
    if (!deps.runtimePool) {
      throw new ProtocolError("UNSUPPORTED", "Runtime not wired", { method: "turn.steer" });
    }
    const botId =
      deps.runtimePool.findTurnBotId(turnId) ?? findTurnBotId(deps.index, turnId);
    if (!botId) {
      throw new ProtocolError("NOT_FOUND", `Turn not found: ${turnId}`, { turnId });
    }
    const runtime = deps.runtimePool.peek(botId);
    if (!runtime) {
      throw new ProtocolError("NOT_FOUND", `Turn not found: ${turnId}`, { turnId });
    }
    const accepted = await runtime.steer(text);
    if (!accepted) {
      throw new ProtocolError("NOT_FOUND", `Turn is not active: ${turnId}`, { turnId });
    }
    return { accepted: true };
  });

  // ── 6.7 模型与用量（P1 实现）──────────────────────────────────────────

  // ── 消息塑形──────────────────

  registry.register("shaping.get", () => ({
    config: loadShapingConfig(),
    defaults: DEFAULT_SHAPING_CONFIG,
  }));

  registry.register("shaping.update", async (params) => {
    const patch = optionalRecord(params, "patch");
    if (!patch) {
      throw new ProtocolError("INVALID_ARGUMENT", "Missing parameter: patch", { field: "patch" });
    }
    // 摘要模型必须真实存在：写进一个解析不出来的 ref，摘要在每个请求里静默失败
    const summaryModel = patch.summaryModel;
    if (typeof summaryModel === "string" && summaryModel.trim() !== "") {
      const { models } = await listModels();
      if (!models.some((m) => `${m.provider}/${m.id}` === summaryModel.trim())) {
        throw new ProtocolError("INVALID_ARGUMENT", "摘要模型不在模型列表里", {
          field: "summaryModel",
        });
      }
    }
    try {
      return { config: saveShapingConfig(patch) };
    } catch (err) {
      throw new ProtocolError(
        "INVALID_ARGUMENT",
        err instanceof Error ? err.message : String(err),
        { field: "patch" },
      );
    }
  });

  // ── 联网搜索（全局一份，`~/.amicrew/websearch.json`）─────────────

  /** RPC 视图：**永不带 apiKey**（只给 hasKey）。 */
  const websearchView = (cfg: WebsearchConfig) => ({
    defaultProvider: cfg.defaultProvider,
    providers: WEBSEARCH_PROVIDERS.map((id) => {
      const p = cfg.providers[id];
      return {
        id,
        enabled: p.enabled,
        hasKey: p.apiKey.trim() !== "",
        baseUrl: p.baseUrl,
        defaultBaseUrl: DEFAULT_BASE_URL[id],
        maxResults: p.maxResults,
      };
    }),
  });

  const websearchSvc = () => deps.websearch ?? new WebsearchService();

  registry.register("websearch.get", () => ({ config: websearchView(loadWebsearchConfig()) }));

  registry.register("websearch.update", (params) => {
    const patch = optionalRecord(params, "patch");
    if (!patch) {
      throw new ProtocolError("INVALID_ARGUMENT", "Missing parameter: patch", { field: "patch" });
    }
    try {
      return { config: websearchView(saveWebsearchConfig(patch)) };
    } catch (err) {
      throw new ProtocolError(
        "INVALID_ARGUMENT",
        err instanceof WebsearchConfigError || err instanceof Error ? err.message : String(err),
        { field: "patch" },
      );
    }
  });

  registry.register("websearch.test", async (params) => {
    const query = optionalString(params, "query")?.trim() || "amicrew";
    const provider = optionalString(params, "provider");
    try {
      const out = await websearchSvc().search(query, {
        count: 3,
        ...(provider ? { provider } : {}),
      });
      return {
        ok: true,
        provider: out.provider as WebsearchProviderId,
        resultCount: out.results.length,
        sample: out.results[0]
          ? { title: out.results[0].title, url: out.results[0].url }
          : undefined,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  registry.register("model.list", async () => {    const { models } = await listModels();
    return {
      models: models.map((m) => ({
        id: m.id,
        provider: m.provider,
        name: m.name,
        enabled: m.enabled,
        isDefault: m.isDefault,
      })),
    };
  });

  registry.register("model.default", (params) => {
    const provider = requireString(params, "provider");
    const modelId = requireString(params, "modelId");
    setDefaultModel(provider, modelId);
    return { ok: true, provider, modelId };
  });

  /**
   * 提供商目录 —— pi 支持的全部提供商 + 自定义端点，带「是否已配置」。
   *
   * 页面靠它渲染「选一个提供商填 key」，所以必须包含**未配置**的那些。
   */
  registry.register("model.providers", async () => listProviders());

  /** 校验类错误统一报 INVALID_ARGUMENT（前端直接把 message 显示给用户）。 */
  const invalid = (err: unknown): never => {
    throw new ProtocolError("INVALID_ARGUMENT", err instanceof Error ? err.message : String(err));
  };

  const requireCustomApi = (params: Record<string, unknown>): CustomApi => {
    const api = requireString(params, "api");
    if (!CUSTOM_APIS.includes(api as CustomApi)) {
      throw new ProtocolError("INVALID_ARGUMENT", `协议只能是 ${CUSTOM_APIS.join(" 或 ")}`, {
        field: "api",
      });
    }
    return api as CustomApi;
  };

  /**
   * 存 API key —— 走 pi 自己的登录流程。
   *
   * `answers` 按 pi 提问顺序给；给不全就返回 `needs_input` + 缺的那个问题
   * （什么都不写盘），前端补齐后重调。
   */
  registry.register("auth.login", async (params) => {
    const provider = requireString(params, "provider");
    const answers = optionalStringArray(params, "answers") ?? [];
    try {
      return await loginWithApiKey(provider, answers);
    } catch (err) {
      return invalid(err);
    }
  });

  registry.register("auth.logout", async (params) => {
    const provider = requireString(params, "provider");
    try {
      const res = await logoutProvider(provider);
      return { ok: true, provider, ...(res.defaultChangedTo ? { defaultChangedTo: res.defaultChangedTo } : {}) };
    } catch (err) {
      return invalid(err);
    }
  });

  /**
   * 加自定义端点（OpenAI 兼容 / Anthropic 兼容）。
   *
   * `apiKey` 可选：给了就顺手把凭证存上（先写 models.json，pi 的登录流程
   * 才知道凭证该归哪个 id）。
   */
  registry.register("model.provider.add", async (params) => {
    const id = requireString(params, "id");
    const baseUrl = requireString(params, "baseUrl");
    const api = requireCustomApi(params);
    const models = optionalStringArray(params, "models") ?? [];
    const name = optionalString(params, "name");
    const apiKey = optionalString(params, "apiKey");
    try {
      const provider = await addCustomProvider({ id, name, baseUrl, api, models });
      if (!apiKey || apiKey.trim() === "") return { provider };
      const outcome = await loginWithApiKey(id, [apiKey]);
      if (outcome.status === "ok") return { provider: outcome.info };
      return { provider, needsInput: outcome.prompts };
    } catch (err) {
      return invalid(err);
    }
  });

  /**
   * 本机模型配置一键导入（首次安装「模型」页顶部提示卡）。
   *
   * `scan` 纯只读：不联网、不写盘、不回传密钥，只返回来源名 / 路径 / 可导入项摘要 / 说明。
   * `apply` 按勾选来源复制 API key 与自定义端点（OAuth / 订阅登录一律不导），
   * 完成后刷新运行时快照并自动选定默认模型。返回里只有名称，不含 key。
   */
  registry.register("model.import.scan", async () => ({ sources: await scanLocalSources() }));

  registry.register("model.import.apply", async (params) => {
    const raw = params["sourceIds"];
    if (!Array.isArray(raw) || !raw.every((s) => typeof s === "string")) {
      throw new ProtocolError("INVALID_ARGUMENT", "sourceIds 必须是字符串数组", {
        field: "sourceIds",
      });
    }
    try {
      return await applyLocalSources({ sourceIds: raw as string[] });
    } catch (err) {
      return invalid(err);
    }
  });

  registry.register("model.provider.remove", async (params) => {
    const provider = requireString(params, "provider");
    try {
      const res = await removeCustomProvider(provider);
      return { ok: true, provider, ...(res.defaultChangedTo ? { defaultChangedTo: res.defaultChangedTo } : {}) };
    } catch (err) {
      return invalid(err);
    }
  });

  /**
   * 探测自定义端点的模型列表 —— 兼作「URL + key 能不能用」的连通性测试。
   *
   * 两种传参：表单未提交时传 `{ baseUrl, api, apiKey }`；已连接的端点重新打开
   * 模型选择弹窗时只传 `{ provider }`（走已存凭证，密钥不回显）。
   */
  registry.register("model.probe", async (params) => {
    const provider = optionalString(params, "provider");
    try {
      if (provider !== undefined && provider !== "") {
        return await probeModels({ provider });
      }
      const baseUrl = requireString(params, "baseUrl");
      const api = requireCustomApi(params);
      const apiKey = requireString(params, "apiKey");
      return await probeModels({ baseUrl, api, apiKey });
    } catch (err) {
      return invalid(err);
    }
  });

  /**
   * 重选某个提供商「已选的模型」。
   *
   * 内置提供商记在 settings.json（pi 的目录删不掉模型）；自定义端点直接改写
   * models.json 的 models 数组。取消勾选的恰好是当前默认模型时自动重选，
   * 返回值里的 `defaultChangedTo` 告诉前端新默认是哪个。
   */
  registry.register("model.enable.set", async (params) => {
    const provider = requireString(params, "provider");
    const modelIds = optionalStringArray(params, "modelIds") ?? [];
    try {
      const res = await setEnabledModels(provider, modelIds);
      return {
        provider: res.provider,
        ...(res.defaultChangedTo ? { defaultChangedTo: res.defaultChangedTo } : {}),
      };
    } catch (err) {
      return invalid(err);
    }
  });

  /**
   * 改某个模型的上下文规格（最大输入 / 最大输出），写进 `models.json` 的 `modelOverrides`。
   *
   * 字段语义（`optionalNumber` 分不清「没传」和「null」，所以这里直接读原始参数）：
   *   - 不传 = 这一项不动；
   *   - `null` = 删掉这一项，回到缺省；
   *   - 正整数 = 写入。
   * 返回刷新后的提供商信息（模型列表里带新的生效值）。
   */
  registry.register("model.limits.set", async (params) => {
    const provider = requireString(params, "provider");
    const modelId = requireString(params, "modelId");
    const readLimit = (key: "contextWindow" | "maxTokens"): number | null | undefined => {
      if (!(key in params)) return undefined;
      const raw = params[key];
      if (raw === null) return null;
      if (typeof raw !== "number" || !Number.isFinite(raw)) {
        throw new ProtocolError("INVALID_ARGUMENT", `${key} 必须是正整数或 null`, { field: key });
      }
      return raw;
    };
    const readVision = (): boolean | null | undefined => {
      if (!("vision" in params)) return undefined;
      const raw = params["vision"];
      if (raw === null) return null;
      if (typeof raw !== "boolean") {
        throw new ProtocolError("INVALID_ARGUMENT", "vision 必须是布尔值或 null", { field: "vision" });
      }
      return raw;
    };
    try {
      const contextWindow = readLimit("contextWindow");
      const maxTokens = readLimit("maxTokens");
      const vision = readVision();
      const info = await setModelLimits({
        providerId: provider,
        modelId,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(vision !== undefined ? { vision } : {}),
      });
      return { provider: info };
    } catch (err) {
      return invalid(err);
    }
  });

  registry.register("usage.query", (params) => {
    const botId = optionalString(params, "botId");
    const rows: {
      botId: string;
      date: string;
      modelId?: string;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
    }[] = [];

    for (const s of deps.index.listSessions()) {
      if (botId && s.botId !== botId) continue;
      // 走 assembleTurns：一个回合落了两条壳，直接遍历 entry 会重复计数
      for (const turn of assembleTurns(deps.index.branchEntries(s.botId, s.sessionId))) {
        if (!turn.usage) continue;
        rows.push({
          botId: turn.botId ?? s.botId,
          date: new Date(turn.createdAt ?? 0).toISOString().slice(0, 10),
          ...(turn.modelId ? { modelId: turn.modelId } : {}),
          inputTokens: turn.usage.inputTokens ?? 0,
          outputTokens: turn.usage.outputTokens ?? 0,
          costUsd: turn.usage.costUsd ?? 0,
        });
      }
    }
    return { rows };
  });

  // ── 6.7 渠道（多平台：飞书 / Telegram / Discord / Slack / Mattermost / 钉钉）──

  const requireChannels = (method: string): ChannelManager => {
    if (!deps.channels) {
      throw new ProtocolError("UNSUPPORTED", "Channel not wired", { method });
    }
    return deps.channels;
  };

  /**
   * 读 `credentials` 补丁：值只允许字符串（写入）或 null（清空）。
   * 前端对密钥留空 = 不修改（不传该键）。
   */
  const credentialsOf = (
    params: Record<string, unknown>,
  ): Record<string, string | null> | undefined => {
    const raw = optionalRecord(params, "credentials");
    if (!raw) return undefined;
    const out: Record<string, string | null> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (value === null) out[key] = null;
      else if (typeof value === "string") out[key] = value;
      else {
        throw new ProtocolError("INVALID_ARGUMENT", `credentials.${key} 必须是字符串`, {
          field: `credentials.${key}`,
        });
      }
    }
    return out;
  };

  /** 平台 id（缺省 = 飞书，保持老调用方可用）。 */
  const platformOf = (params: Record<string, unknown>): PlatformId => {
    const raw = optionalString(params, "platform");
    return raw === undefined ? "feishu" : requirePlatform(raw);
  };

  registry.register("channel.list", (params) => {
    const botId = requireString(params, "botId");
    const channels = requireChannels("channel.list");
    return { channels: channels.views(botId) };
  });

  registry.register("channel.configure", async (params) => {
    const botId = requireString(params, "botId");
    const channels = requireChannels("channel.configure");
    const platform = platformOf(params);
    const allowedUsers = optionalStringArray(params, "allowedUsers");
    const sourceLabel = optionalString(params, "sourceLabel");
    const enabled = optionalBoolean(params, "enabled");
    const credentials = credentialsOf(params);
    if (!credentials && !allowedUsers && sourceLabel === undefined && enabled === undefined) {
      throw new ProtocolError("INVALID_ARGUMENT", "没有要更新的字段", { botId, platform });
    }
    // 来源标注是 Bot 级配置（不是渠道凭证），单独写 bot.json
    if (sourceLabel !== undefined) {
      bots.update(botId, {}, { channelSourceLabel: sourceLabel });
    }
    const view = await channels.configure(botId, platform, {
      ...(credentials ? { credentials } : {}),
      ...(allowedUsers ? { allowedUsers } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    });
    const bot = bots.get(botId);
    bus.emit("bot.updated", { bot }, { botId });
    return { channel: view };
  });

  registry.register("channel.setEnabled", async (params) => {
    const botId = requireString(params, "botId");
    const enabled = optionalBoolean(params, "enabled");
    if (enabled === undefined) {
      throw new ProtocolError("INVALID_ARGUMENT", "缺少 enabled", { botId });
    }
    const channels = requireChannels("channel.setEnabled");
    const view = await channels.setEnabled(botId, platformOf(params), enabled);
    return { ok: true, channel: view };
  });

  registry.register("channel.test", async (params) => {
    const botId = requireString(params, "botId");
    const channels = requireChannels("channel.test");
    const res = await channels.test(botId, platformOf(params));
    return {
      state: res.state,
      ...(res.detail ? { detail: res.detail } : {}),
      ...(res.verified !== undefined ? { verified: res.verified } : {}),
    };
  });

  // ── 6.6 定时任务（P5）─────────────────────────────────────────────────

  const requireCron = (method: string): CronService => {
    if (!deps.cron) {
      throw new ProtocolError("UNSUPPORTED", "Cron not wired", { method });
    }
    return deps.cron;
  };

  registry.register("cron.list", (params) => {
    const cron = requireCron("cron.list");
    const botId = optionalString(params, "botId");
    if (!botId) {
      // 不给 botId → 列出所有 Bot 的任务
      const tasks = deps.bots.list().flatMap((b) => cron.list(b.id));
      return { tasks };
    }
    return { tasks: cron.list(botId) };
  });

  registry.register("cron.create", (params) => {
    const cron = requireCron("cron.create");
    const botId = requireString(params, "botId");
    const name = requireString(params, "name");
    const schedule = requireString(params, "schedule");
    const prompt = requireString(params, "prompt");
    const timezone = optionalString(params, "timezone");
    const enabled = optionalBoolean(params, "enabled");
    const target = readCronTarget(params.target);
    const busy = optionalRecord(params, "busy");
    const fresh = optionalBoolean(params, "fresh");

    const clientToken = optionalString(params, "clientToken");
    if (clientToken && deps.idempotency) {
      const cached = deps.idempotency.get("cron.create", clientToken);
      if (cached) return cached;
    }

    const task = cron.create(botId, {
      name,
      schedule,
      prompt,
      ...(timezone ? { timezone } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(target ? { target } : {}),
      // 独立会话缺省每天一份；显式 false 必须透传（否则会被新缺省顶回 true）
      ...(fresh !== undefined ? { fresh } : {}),
      ...(busy ? { busy: busy as CronBusy } : {}),
      createdBy: { kind: "user" },
    });
    const payload = { task };
    if (clientToken && deps.idempotency) {
      deps.idempotency.put("cron.create", clientToken, payload);
    }
    return payload;
  });

  registry.register("cron.update", (params) => {
    const cron = requireCron("cron.update");
    const botId = requireString(params, "botId");
    const taskId = requireString(params, "taskId");
    const rawPatch = optionalRecord(params, "patch");
    if (!rawPatch) {
      throw new ProtocolError("INVALID_ARGUMENT", "缺少参数：patch", { field: "patch" });
    }
    const patch: {
      name?: string;
      prompt?: string;
      schedule?: string;
      timezone?: string;
      enabled?: boolean;
      target?: "main" | "session";
      fresh?: boolean;
      busy?: CronBusy | "run" | "defer" | null;
    } = {};
    if (typeof rawPatch.name === "string") patch.name = rawPatch.name;
    if (typeof rawPatch.prompt === "string") patch.prompt = rawPatch.prompt;
    if (typeof rawPatch.schedule === "string") patch.schedule = rawPatch.schedule;
    if (typeof rawPatch.timezone === "string") patch.timezone = rawPatch.timezone;
    if (typeof rawPatch.enabled === "boolean") patch.enabled = rawPatch.enabled;
    const target = readCronTarget(rawPatch.target);
    if (target) patch.target = target;
    if (typeof rawPatch.fresh === "boolean") patch.fresh = rawPatch.fresh;
    // `busy: { mode }` 或 `busy: "run" | "defer"` 都接受；null = 关掉退避。
    //
    // 这里**不能用 `??` 兜 `busyMode`**：`??` 把显式 `null` 也当成「没传」，
    // 而「取消勾选退避」发的正是 `busy: null` —— 会被静默丢掉，退避摘不掉
    // （界面提示已保存、列表还挂着「退避」）。只能按「字段在不在」判断。
    if ("busy" in rawPatch || "busyMode" in rawPatch) {
      const rawBusy = "busy" in rawPatch ? rawPatch.busy : rawPatch.busyMode;
      if (rawBusy === null || typeof rawBusy === "string" || typeof rawBusy === "object") {
        patch.busy = rawBusy as CronBusy | "run" | "defer" | null;
      } else {
        throw new ProtocolError("INVALID_ARGUMENT", "busy 只能是对象或 run / defer", {
          field: "busy",
        });
      }
    }
    if (Object.keys(patch).length === 0) {
      throw new ProtocolError("INVALID_ARGUMENT", "没有要更新的字段", { botId, taskId });
    }
    return { task: cron.update(botId, taskId, patch, { kind: "user" }) };
  });

  registry.register("cron.toggle", (params) => {
    const cron = requireCron("cron.toggle");
    const botId = requireString(params, "botId");
    const taskId = requireString(params, "taskId");
    const enabled = optionalBoolean(params, "enabled");
    if (enabled === undefined) {
      throw new ProtocolError("INVALID_ARGUMENT", "缺少参数：enabled", { field: "enabled" });
    }
    return { task: cron.setEnabled(botId, taskId, enabled, { kind: "user" }) };
  });

  registry.register("cron.delete", (params) => {
    const cron = requireCron("cron.delete");
    const botId = requireString(params, "botId");
    const taskId = requireString(params, "taskId");
    cron.remove(botId, taskId);
    return { ok: true, taskId };
  });

  registry.register("cron.runs", (params) => {
    const cron = requireCron("cron.runs");
    const botId = requireString(params, "botId");
    const taskId = requireString(params, "taskId");
    const limit = optionalNumber(params, "limit");
    const before = optionalNumber(params, "before");
    const runs = cron.listRuns(botId, taskId, {
      ...(limit !== undefined ? { limit } : {}),
      ...(before !== undefined ? { before } : {}),
    });
    return { runs };
  });

  // ── 任务列表 ────────────────────────────────────────────────────────────

  const requireTasks = (method: string): TaskService => {
    if (!deps.tasks) {
      throw new ProtocolError("UNSUPPORTED", "Tasks not wired", { method });
    }
    return deps.tasks;
  };

  registry.register("task.list", (params) => {
    const tasks = requireTasks("task.list");
    const botId = requireString(params, "botId");
    const includeRejected = optionalBoolean(params, "includeRejected") ?? false;
    const statuses = optionalStringArray(params, "statuses");
    const list = tasks.list(botId, {
      ...(statuses ? { statuses: statuses as TaskStatus[] } : {}),
      includeRejected,
    });
    return {
      tasks: list,
      state: tasks.state(botId),
      available: tasks.available(botId).length,
      // 待审批的提案数：界面「提案 N」tag 用它，和 available 分开算
      proposed: tasks.proposed(botId).length,
      // 执行中的条数：runner 已把任务领走、回合还没结束（tab 转圈用它）
      running: tasks.list(botId, { statuses: ["running"] }).length,
      // runner 是否启用：界面区分「在等下一次检查」和「停用了」
      runnerEnabled: deps.taskRunner?.findRunner(botId)?.enabled === true,
      // runner 下次检查时刻（界面倒计时圈用它）
      runnerNextRunAt: deps.taskRunner?.findRunner(botId)?.nextRunAt,
    };
  });

  // runner 设置：静默窗（毫秒）。null = 恢复缺省。
  registry.register("task.runnerConfig", (params) => {
    const tasks = requireTasks("task.runnerConfig");
    const botId = requireString(params, "botId");
    const raw = params.idleMs;
    if (raw === null || raw === undefined) {
      return { state: tasks.setRunnerIdleMs(botId, null) };
    }
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      throw new ProtocolError("INVALID_ARGUMENT", "idleMs 必须是数字或 null", { field: "idleMs" });
    }
    return { state: tasks.setRunnerIdleMs(botId, raw) };
  });

  // 手动立即执行：跳过静默期与 2 分钟 tick，直接跑队首任务。
  registry.register("task.runNow", async (params) => {
    const botId = requireString(params, "botId");
    if (!deps.taskRunner) {
      throw new ProtocolError("UNSUPPORTED", "TaskRunner not wired", { method: "task.runNow" });
    }
    const res = await deps.taskRunner.runNow(botId);
    if (!res.ok) {
      throw new ProtocolError("CONFLICT", res.reason ?? "现在不能执行", { botId });
    }
    return { ok: true };
  });

  registry.register("task.create", (params) => {
    const tasks = requireTasks("task.create");
    const botId = requireString(params, "botId");
    const description = requireString(params, "description");
    const reason = optionalString(params, "reason");
    const priority = optionalString(params, "priority");
    const task = tasks.create(botId, {
      description,
      ...(reason !== undefined ? { reason } : {}),
      ...(priority !== undefined ? { priority: priority as TaskPriority } : {}),
    });
    return { task };
  });

  registry.register("task.decide", (params) => {
    const tasks = requireTasks("task.decide");
    const botId = requireString(params, "botId");
    const taskId = requireString(params, "taskId");
    const approve = params.approve !== false;
    const reason = optionalString(params, "reason");
    return { task: tasks.decide(botId, taskId, approve, reason) };
  });

  registry.register("task.update", (params) => {
    const tasks = requireTasks("task.update");
    const botId = requireString(params, "botId");
    const taskId = requireString(params, "taskId");
    const description = optionalString(params, "description");
    const reason = optionalString(params, "reason");
    const priority = optionalString(params, "priority");
    return {
      task: tasks.updateFields(botId, taskId, {
        ...(description !== undefined ? { description } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(priority !== undefined ? { priority: priority as TaskPriority } : {}),
      }),
    };
  });

  registry.register("task.retry", (params) => {
    const tasks = requireTasks("task.retry");
    const botId = requireString(params, "botId");
    const taskId = requireString(params, "taskId");
    return { task: tasks.retry(botId, taskId) };
  });

  registry.register("task.delete", (params) => {
    const tasks = requireTasks("task.delete");
    const botId = requireString(params, "botId");
    const taskId = requireString(params, "taskId");
    tasks.remove(botId, taskId);
    return { ok: true, taskId };
  });

  // ── 6.8 系统 ─────────────────────────────────────────────────────────────

  // 全局配置（settings.json）—— 目前只有默认思考强度：
  // Bot 的 thinkingLevel = "follow" 时实际生效的就是它，UI 必须显示出来。
  //
  // 返回的是**实际生效**的值：没配置过就是「高」，所以界面上不该再出现「未设置」。
  const settingsForUi = () => ({
    ...readGlobalSettings(),
    defaultThinkingLevel: effectiveDefaultThinkingLevel(),
  });

  registry.register("settings.get", () => settingsForUi());

  /**
   * 写全局配置（目前只支持默认思考强度）。
   *
   * `patch.defaultThinkingLevel`：`null` / 空串 = 删掉这个键（回到缺省「高」）；
   * 其余必须是 pi 认的档位。返回写完之后的全局配置（实际生效值）。
   */
  registry.register("settings.update", (params) => {
    const patch = optionalRecord(params, "patch");
    if (!patch) {
      throw new ProtocolError("INVALID_ARGUMENT", "Missing parameter: patch", { field: "patch" });
    }
    if ("defaultThinkingLevel" in patch) {
      const raw = patch["defaultThinkingLevel"];
      if (raw !== null && raw !== undefined && typeof raw !== "string") {
        throw new ProtocolError("INVALID_ARGUMENT", "defaultThinkingLevel 必须是字符串或 null", {
          field: "defaultThinkingLevel",
        });
      }
      try {
        writeDefaultThinkingLevel(raw === undefined ? null : raw);
      } catch (err) {
        throw new ProtocolError(
          "INVALID_ARGUMENT",
          err instanceof Error ? err.message : String(err),
          { field: "defaultThinkingLevel" },
        );
      }
    }
    return settingsForUi();
  });

  registry.register("health", () => ({
    ok: true,
    version: deps.version,
    piVersion: null,
    uptimeMs: Date.now() - deps.startedAt,
  }));

  registry.register("auth.status", () => ({
    authenticated: true,
    required: false,
  }));

  registry.register("queue.list", (params) => {
    const botId = optionalString(params, "botId");
    const ids = botId ? [botId] : bots.list().map((b) => b.id);
    // 两处排队的来源不同：轮内补充在 pi 的 steering 队列（runtime），
    // 下一轮在调度器自己的队列里 —— 前端只需要看到合并后的结果。
    return {
      queues: ids.map((id) => ({
        botId: id,
        steer: deps.runtimePool?.pendingSteer(id) ?? [],
        next: deps.scheduler?.pendingQueue(id) ?? [],
      })),
    };
  });

  /**
   * 撤回一条还挂着、模型还没看到的输入（排队面板上点 X）。
   *
   * `bucket` 必填：两处排队的删除语义完全不同（一个出队，一个 clearQueue 重插），
   * 按 messageId 猜归属容易误删。
   */
  registry.register("queue.cancel", async (params) => {
    const botId = requireString(params, "botId");
    const messageId = requireString(params, "messageId");
    const bucket = requireString(params, "bucket");
    if (bucket === "next") {
      return { cancelled: deps.scheduler?.cancelPending(botId, messageId) ?? false };
    }
    if (bucket === "steer") {
      return { cancelled: (await deps.runtimePool?.cancelSteer(botId, messageId)) ?? false };
    }
    throw new ProtocolError("INVALID_ARGUMENT", `Unknown bucket: ${bucket}`, { field: "bucket" });
  });

  registry.register("state.snapshot", (params) => {
    const botId = optionalString(params, "botId");
    const allBots = bots.list();
    const selected = botId ? allBots.filter((b) => b.id === botId) : allBots;

    const messages: unknown[] = [];
    const turns: unknown[] = [];
    const sessions: unknown[] = [];

    for (const bot of selected) {
      for (const s of index.listSessions().filter((x) => x.botId === bot.id)) {
        const q = index.query(bot.id, s.sessionId);
        const cancelledIds = new Set(
          q.entries.map(steerCancelledId).filter((id): id is string => !!id),
        );
        const msgs = q.entries
          .map(toMessage)
          .filter((m) => m !== undefined)
          .map((m) =>
            cancelledIds.has((m as Message).id) ? { ...(m as Message), cancelled: true } : m,
          );
        const trns = assembleTurns(index.branchEntries(bot.id, s.sessionId));
        messages.push(...msgs);
        turns.push(...trns);
        sessions.push({
          id: s.sessionId,
          botId: bot.id,
          createdAt: 0,
          updatedAt: 0,
          messageCount: msgs.length,
        });
      }
    }

    return {
      v: PROTOCOL_VERSION,
      bots: allBots,
      sessions,
      messages,
      turns,
      reviews: [],
      memory: [],
      files: [],
      usage: [],
      serverTime: Date.now(),
    };
  });

  registry.register("sync.since", (params) => {
    const fromSeq = optionalNumber(params, "fromSeq") ?? 0;
    const { events, gap } = bus.replay(fromSeq);
    if (gap) {
      bus.emitSyncRequired(fromSeq);
      return { events: [], gap: true, fromSeq, toSeq: bus.seq };
    }
    return { events, gap: false, fromSeq, toSeq: bus.seq };
  });

  // ── 6.9 扩展交互 ────────────────────────────────────────────────────────

  // 扩展的 ctx.ui.select/confirm/input → ui.request 事件 → 客户端回包。
  // 回包统一进 uiBroker（进程级待回包表）。
  registry.register("ui.respond", (params) => {
    const requestId = requireString(params, "requestId");
    const value = params.value;
    const ok = uiBroker.respond(requestId, value);
    if (!ok) {
      throw new ProtocolError("NOT_FOUND", `UI request not found or expired: ${requestId}`, {
        requestId,
      });
    }
    return { ok: true };
  });

  // ── 6.6 技能 ───────────────────────────────────────────────────────────

  // 技能（pi 的 Agent Skills）：全局 `~/.amicrew/skills/` + Bot 专属目录。
  // 启停状态在 `~/.amicrew/skills.json`，技能文件本身是用户手写的内容，工具不改写。

  registry.register("skill.list", (params) => {
    const skills = deps.skills;
    if (!skills) {
      throw new ProtocolError("UNSUPPORTED", "技能服务未启用", {});
    }
    const botId = optionalString(params, "botId");
    return { skills: skills.list(botId ? { botId } : {}) };
  });

  registry.register("skill.get", (params) => {
    const skills = deps.skills;
    if (!skills) {
      throw new ProtocolError("UNSUPPORTED", "技能服务未启用", {});
    }
    const id = requireString(params, "id");
    const botId = optionalString(params, "botId");
    const detail = skills.read(id, botId ? { botId } : {});
    if (!detail) {
      throw new ProtocolError("NOT_FOUND", `Skill not found: ${id}`, { id });
    }
    return { skill: detail };
  });

  registry.register("skill.save", (params) => {
    const skills = deps.skills;
    if (!skills) {
      throw new ProtocolError("UNSUPPORTED", "技能服务未启用", {});
    }
    const id = requireString(params, "id");
    const botId = optionalString(params, "botId");
    const description = requireString(params, "description");
    const content = optionalString(params, "content") ?? "";
    const name = optionalString(params, "name");
    const disableModelInvocation = optionalBoolean(params, "disableModelInvocation") ?? false;
    try {
      const skill = skills.save({
        id,
        ...(botId ? { botId } : {}),
        ...(name ? { name } : {}),
        description,
        content,
        disableModelInvocation,
      });
      // 技能变了 → 让运行时重载（系统提示里的技能清单）
      void deps.runtimePool?.reloadResources(botId);
      return { skill };
    } catch (err) {
      throw new ProtocolError(
        "INVALID_ARGUMENT",
        err instanceof Error ? err.message : String(err),
        { id },
      );
    }
  });

  registry.register("skill.delete", (params) => {
    const skills = deps.skills;
    if (!skills) {
      throw new ProtocolError("UNSUPPORTED", "技能服务未启用", {});
    }
    const id = requireString(params, "id");
    const botId = optionalString(params, "botId");
    let ok: boolean;
    try {
      ok = skills.remove(id, botId ? { botId } : {});
    } catch (err) {
      throw new ProtocolError(
        "INVALID_ARGUMENT",
        err instanceof Error ? err.message : String(err),
        { id, ...(botId ? { botId } : {}) },
      );
    }
    if (!ok) {
      throw new ProtocolError("NOT_FOUND", `Skill not found: ${id}`, { id });
    }
    void deps.runtimePool?.reloadResources(botId);
    return { ok: true };
  });

  registry.register("skill.setEnabled", (params) => {
    const skills = deps.skills;
    if (!skills) {
      throw new ProtocolError("UNSUPPORTED", "技能服务未启用", {});
    }
    const id = requireString(params, "id");
    const enabled = optionalBoolean(params, "enabled");
    if (enabled === undefined) {
      throw new ProtocolError("INVALID_ARGUMENT", "Missing parameter: enabled", {
        field: "enabled",
      });
    }
    const botId = optionalString(params, "botId");
    const skill = skills.setEnabled(id, enabled, botId ? { botId } : {});
    if (!skill) {
      throw new ProtocolError("NOT_FOUND", `Skill not found: ${id}`, { id });
    }
    // 启停变了 → 该 Bot（不传 botId 时是全部）重载
    void deps.runtimePool?.reloadResources(botId);
    return { skill };
  });

  // ── 6.7 技能市场 ────────────────────────────────────────────────────────

  // 市场来源：ModelScope 技能市场（modelscope.cn/skills）。
  // 装到 `~/.amicrew/skills/<id>/`（全局）或某个 Bot 的专属目录。

  registry.register("skill.market.search", async (params) => {
    const market = deps.skillsMarket;
    if (!market) {
      throw new ProtocolError("UNSUPPORTED", "技能市场未启用", {});
    }
    try {
      return await market.search({
        query: optionalString(params, "query") ?? "",
        page: optionalNumber(params, "page") ?? 1,
        size: optionalNumber(params, "size") ?? 24,
        category: optionalString(params, "category") ?? "",
      });
    } catch (err) {
      throw new ProtocolError(
        "INTERNAL",
        err instanceof Error ? err.message : String(err),
        {},
      );
    }
  });

  registry.register("skill.market.categories", async () => {
    const market = deps.skillsMarket;
    if (!market) {
      throw new ProtocolError("UNSUPPORTED", "技能市场未启用", {});
    }
    try {
      return { categories: await market.categories() };
    } catch (err) {
      throw new ProtocolError(
        "INTERNAL",
        err instanceof Error ? err.message : String(err),
        {},
      );
    }
  });

  registry.register("skill.market.detail", async (params) => {
    const market = deps.skillsMarket;
    if (!market) {
      throw new ProtocolError("UNSUPPORTED", "技能市场未启用", {});
    }
    const owner = requireString(params, "owner");
    const name = requireString(params, "name");
    try {
      return { skill: await market.detail(owner, name) };
    } catch (err) {
      throw new ProtocolError(
        "NOT_FOUND",
        err instanceof Error ? err.message : String(err),
        { owner, name },
      );
    }
  });

  registry.register("skill.market.install", async (params) => {
    const market = deps.skillsMarket;
    if (!market) {
      throw new ProtocolError("UNSUPPORTED", "技能市场未启用", {});
    }
    const owner = requireString(params, "owner");
    const name = requireString(params, "name");
    const botId = optionalString(params, "botId");
    try {
      const res = await market.install(owner, name, botId ? { scope: "bot", botId } : {});
      // 装了新技能 → 运行时重载（系统提示里的技能清单）
      void deps.runtimePool?.reloadResources(botId);
      return res;
    } catch (err) {
      throw new ProtocolError(
        "INTERNAL",
        err instanceof Error ? err.message : String(err),
        { owner, name },
      );
    }
  });

  registry.register("skill.market.uninstall", (params) => {
    const market = deps.skillsMarket;
    if (!market) {
      throw new ProtocolError("UNSUPPORTED", "技能市场未启用", {});
    }
    const id = requireString(params, "id");
    const botId = optionalString(params, "botId");
    const res = market.uninstall(id, botId ? { scope: "bot", botId } : {});
    if (res.ok) {
      void deps.runtimePool?.reloadResources(botId);
    }
    return res;
  });

  // ── 6.8 MCP ─────────────────────────────────────────────────────────────

  // MCP 服务器配置在 `~/.amicrew/mcp.json`（pi 原生读同一个文件）。
  // 这里提供增删改查 + 启停 + 按 Bot 选择。

  /**
   * 列 MCP 服务器。
   *
   * 传 `botId` → 返回该 Bot **实际会连**的列表：本 Bot 专属（`scope: "bot"`）
   * + 全局中按白名单继承到的（`scope: "global"`）。
   * 不传 → 全局文件里的全部条目（全局页）。
   */
  registry.register("mcp.list", (params) => {
    const mcp = deps.mcp;
    if (!mcp) {
      throw new ProtocolError("UNSUPPORTED", "MCP 服务未启用", {});
    }
    const botId = optionalString(params, "botId");
    if (botId) {
      const bot = deps.bots.get(botId);
      const { servers, error } = mcp.effective(botId, bot.mcpIds);
      return error ? { servers, error } : { servers };
    }
    const { servers, error } = mcp.list();
    return error ? { servers, error } : { servers };
  });

  registry.register("mcp.get", (params) => {
    const mcp = deps.mcp;
    if (!mcp) {
      throw new ProtocolError("UNSUPPORTED", "MCP 服务未启用", {});
    }
    const name = requireString(params, "name");
    const server = mcp.get(name);
    if (!server) {
      throw new ProtocolError("NOT_FOUND", `MCP server not found: ${name}`, { name });
    }
    return { server };
  });

  registry.register("mcp.save", (params) => {
    const mcp = deps.mcp;
    if (!mcp) {
      throw new ProtocolError("UNSUPPORTED", "MCP 服务未启用", {});
    }
    const name = requireString(params, "name");
    // 传了 botId = 写该 Bot 的专属文件（只对它生效），否则写全局。
    const botId = optionalString(params, "botId");
    if (botId) deps.bots.get(botId); // 不存在 → NOT_FOUND
    const transport = optionalString(params, "transport");
    if (transport !== "stdio" && transport !== "http") {
      throw new ProtocolError("INVALID_ARGUMENT", "transport 必须是 stdio 或 http", {
        field: "transport",
      });
    }
    const args = optionalStringArray(params, "args");
    const env = toStringRecord(optionalRecord(params, "env"));
    const headers = toStringRecord(optionalRecord(params, "headers"));
    const timeout = optionalNumber(params, "timeout");
    try {
      const server = mcp.save({
        name,
        transport,
        ...(optionalString(params, "command") !== undefined
          ? { command: optionalString(params, "command") as string }
          : {}),
        ...(args ? { args } : {}),
        ...(optionalString(params, "url") !== undefined
          ? { url: optionalString(params, "url") as string }
          : {}),
        ...(env ? { env } : {}),
        ...(headers ? { headers } : {}),
        ...(optionalString(params, "cwd") !== undefined
          ? { cwd: optionalString(params, "cwd") as string }
          : {}),
        ...(optionalBoolean(params, "enabled") !== undefined
          ? { enabled: optionalBoolean(params, "enabled") as boolean }
          : {}),
        ...(optionalString(params, "exposure") !== undefined
          ? { exposure: optionalString(params, "exposure") as never }
          : {}),
        ...(optionalString(params, "description") !== undefined
          ? { description: optionalString(params, "description") as string }
          : {}),
        ...(timeout !== undefined ? { timeout } : {}),
      }, botId);
      // 配置变了 → 重连（全量重连比判断「哪些会话受影响」简单且不会漏）。
      void deps.runtimePool?.reloadResources();
      return { server };
    } catch (err) {
      throw new ProtocolError(
        "INVALID_ARGUMENT",
        err instanceof Error ? err.message : String(err),
        { name },
      );
    }
  });

  registry.register("mcp.setEnabled", (params) => {
    const mcp = deps.mcp;
    if (!mcp) {
      throw new ProtocolError("UNSUPPORTED", "MCP 服务未启用", {});
    }
    const name = requireString(params, "name");
    const enabled = optionalBoolean(params, "enabled");
    if (enabled === undefined) {
      throw new ProtocolError("INVALID_ARGUMENT", "Missing parameter: enabled", {
        field: "enabled",
      });
    }
    try {
      const server = mcp.setEnabled(name, enabled, optionalString(params, "botId"));
      void deps.runtimePool?.reloadResources();
      return { server };
    } catch (err) {
      throw new ProtocolError(
        "INVALID_ARGUMENT",
        err instanceof Error ? err.message : String(err),
        { name },
      );
    }
  });

  registry.register("mcp.remove", (params) => {
    const mcp = deps.mcp;
    if (!mcp) {
      throw new ProtocolError("UNSUPPORTED", "MCP 服务未启用", {});
    }
    const name = requireString(params, "name");
    const botId = optionalString(params, "botId");
    const ok = mcp.remove(name, botId);
    if (!ok) {
      // Bot 页上看到的条目可能来自全局（继承）—— 在那里删会影响所有 Bot，
      // 所以给一句能指路的报错，而不是笼统的 not found。
      const fromGlobal = botId ? mcp.get(name) : undefined;
      if (fromGlobal) {
        throw new ProtocolError(
          "INVALID_ARGUMENT",
          `「${name}」继承自全局配置，请在「配置 › MCP」里删除，不要在这个 Bot 上删`,
          { name, botId },
        );
      }
      throw new ProtocolError("NOT_FOUND", `MCP server not found: ${name}`, { name });
    }
    void deps.runtimePool?.reloadResources();
    return { ok: true };
  });

  /**
   * 设置某个 Bot 允许使用的 MCP 服务器。
   *
   * `mcpIds` 语义：
   *   - `[]` → 继承全局全部
   *   - `["*"]` → 一个都不用
   *   - 其它 → 白名单
   */
  registry.register("mcp.setBotServers", (params) => {
    const mcp = deps.mcp;
    if (!mcp) {
      throw new ProtocolError("UNSUPPORTED", "MCP 服务未启用", {});
    }
    const botId = requireString(params, "botId");
    const raw = params.mcpIds;
    if (!Array.isArray(raw)) {
      throw new ProtocolError("INVALID_ARGUMENT", "Missing parameter: mcpIds", {
        field: "mcpIds",
      });
    }
    const mcpIds = raw.filter((v): v is string => typeof v === "string");
    const bot = deps.bots.update(botId, { mcpIds });
    deps.bus.emit("bot.updated", { bot }, { botId });
    // 该 Bot 的 MCP 连接要重建（白名单变了）。
    void deps.runtimePool?.reloadResources(botId);
    return { bot };
  });

  // ── 6.9 MCP 市场（ModelScope MCP 广场）─────────────────────────

  // 安装在写 `~/.amicrew/mcp.json`（pi 原生读同一个文件），
  // 因此「装了」= 「pi 真的会连」——不存在界面与生效不一致的中间态。

  registry.register("mcp.market.search", async (params) => {
    const market = deps.mcpMarket;
    if (!market) {
      throw new ProtocolError("UNSUPPORTED", "MCP 市场未启用", {});
    }
    try {
      return await market.search({
        query: optionalString(params, "query") ?? "",
        page: optionalNumber(params, "page") ?? 1,
        size: optionalNumber(params, "size") ?? 20,
        category: optionalString(params, "category") ?? "",
        // 传了 botId = 按该 Bot 的专属作用域标「已安装」。
        ...(optionalString(params, "botId") ? { botId: optionalString(params, "botId") } : {}),
      });
    } catch (err) {
      throw new ProtocolError("INTERNAL", err instanceof Error ? err.message : String(err), {});
    }
  });

  registry.register("mcp.market.categories", async () => {
    const market = deps.mcpMarket;
    if (!market) {
      throw new ProtocolError("UNSUPPORTED", "MCP 市场未启用", {});
    }
    try {
      return { categories: await market.categories() };
    } catch (err) {
      throw new ProtocolError("INTERNAL", err instanceof Error ? err.message : String(err), {});
    }
  });

  registry.register("mcp.market.variants", async (params) => {
    const market = deps.mcpMarket;
    if (!market) {
      throw new ProtocolError("UNSUPPORTED", "MCP 市场未启用", {});
    }
    const owner = requireString(params, "owner");
    const name = requireString(params, "name");
    try {
      return { variants: await market.variants(owner, name) };
    } catch (err) {
      throw new ProtocolError("NOT_FOUND", err instanceof Error ? err.message : String(err), {
        owner,
        name,
      });
    }
  });

  registry.register("mcp.market.install", async (params) => {
    const market = deps.mcpMarket;
    if (!market) {
      throw new ProtocolError("UNSUPPORTED", "MCP 市场未启用", {});
    }
    const owner = requireString(params, "owner");
    const name = requireString(params, "name");
    const variantIndex = optionalNumber(params, "variantIndex");
    const serverName = optionalString(params, "serverName");
    // 传了 botId = 装到该 Bot 专属文件（只对它生效），否则装全局。
    const botId = optionalString(params, "botId");
    if (botId) deps.bots.get(botId);
    const argsRaw = params.args;
    const args = Array.isArray(argsRaw)
      ? argsRaw.filter((v): v is string => typeof v === "string")
      : undefined;
    const envRaw = params.env;
    const env: Record<string, string> = {};
    if (envRaw && typeof envRaw === "object" && !Array.isArray(envRaw)) {
      for (const [k, v] of Object.entries(envRaw as Record<string, unknown>)) {
        if (typeof v === "string") env[k] = v;
      }
    }
    try {
      const res = await market.install(owner, name, {
        ...(variantIndex !== undefined ? { variantIndex } : {}),
        ...(serverName ? { serverName } : {}),
        ...(args ? { args } : {}),
        env,
        ...(botId ? { botId } : {}),
      });
      // 新 MCP 要进运行时（该连的 server 变了）
      void deps.runtimePool?.reloadResources();
      return res;
    } catch (err) {
      throw new ProtocolError("INTERNAL", err instanceof Error ? err.message : String(err), {
        owner,
        name,
      });
    }
  });

  registry.register("mcp.market.uninstall", (params) => {
    const market = deps.mcpMarket;
    if (!market) {
      throw new ProtocolError("UNSUPPORTED", "MCP 市场未启用", {});
    }
    const serverName = requireString(params, "serverName");
    const res = market.uninstall(serverName, optionalString(params, "botId"));
    if (res.ok) void deps.runtimePool?.reloadResources();
    return res;
  });

  // ── 6.5 文件（工作目录浏览）──────────────────────────────────────────

  // 只列一层：前端按需展开，点开哪个目录才请求哪一层。
  // 递归一次 `node_modules` 就能卡死页面，而用户可能永远不看它。
  registry.register("file.tree", async (params) => {
    const botId = optionalString(params, "botId") || PRIMARY_BOT_ID;
    const bot = deps.bots.get(botId);
    const path = optionalString(params, "path") ?? "";
    try {
      return await listDirectory(bot.workspacePath, path);
    } catch (err) {
      if (err instanceof WorkspaceError) {
        throw new ProtocolError(
          err.code === "OUT_OF_SCOPE" ? "INVALID_ARGUMENT" : "NOT_FOUND",
          err.message,
          { botId, path },
        );
      }
      throw new ProtocolError("INTERNAL", err instanceof Error ? err.message : String(err), {
        botId,
        path,
      });
    }
  });

  // 在系统文件管理器里打开 Bot 的工作目录。
  //
  // 收 botId 而不是路径 —— 浏览器没法调起资源管理器，只能服务端 spawn；
  // 一旦允许传任意路径，这个接口就等于「在服务端打开任意位置」，不划算。
  registry.register("file.reveal", async (params) => {
    const botId = optionalString(params, "botId") || PRIMARY_BOT_ID;
    const bot = deps.bots.get(botId);
    try {
      await assertDirectory(bot.workspacePath);
    } catch (err) {
      if (err instanceof WorkspaceError) {
        throw new ProtocolError(
          err.code === "OUT_OF_SCOPE" ? "INVALID_ARGUMENT" : "NOT_FOUND",
          err.message,
          { botId, path: bot.workspacePath },
        );
      }
      throw new ProtocolError("INTERNAL", err instanceof Error ? err.message : String(err), {
        botId,
        path: bot.workspacePath,
      });
    }
    openInFileManager(bot.workspacePath);
    return { ok: true, path: bot.workspacePath };
  });

  // 目录选择器（新建 Bot / Bot 配置里的「浏览…」）。
  //
  // 与 file.tree 的区别：那个被钉在 Bot 工作目录里，这个要能走遍整台机器 ——
  // 选工作目录本来就该能选到任何地方。它只读目录名，不读内容、不写任何东西。
  registry.register("fs.listDirs", async (params) => {
    const raw = optionalString(params, "path")?.trim();
    try {
      return await listDirs(raw);
    } catch (err) {
      if (err instanceof DirPickerError) {
        throw new ProtocolError(
          err.code === "DENIED"
            ? "FORBIDDEN"
            : err.code === "NOT_A_DIR"
              ? "INVALID_ARGUMENT"
              : "NOT_FOUND",
          err.message,
          { path: raw ?? "" },
        );
      }
      throw new ProtocolError("INTERNAL", err instanceof Error ? err.message : String(err), {
        path: raw ?? "",
      });
    }
  });

  // ── 已占位、待后续阶段实现的方法 ─────────────────────────────────────────
  // 这些方法先注册为「明确不支持」，避免与 registry 的「未知方法」错误码混淆。
  const placeholders = [
    "turn.tool.result",
    "turn.stop",
    "file.tree",
    "file.stat",
    "file.read",
    // skill.* 已实现（P12）—— 不要放回占位列表（会覆盖真实现）
    // channel.* 在 P3 已实现 —— 不要放回占位列表（会覆盖真实现）
    // auth.login / auth.logout 已实现（模型凭证）—— 不要放回占位列表
  ];
  for (const name of placeholders) {
    // 已被真实现的方法**不能**被占位覆盖 ——
    // placeholders 在 createRegistry 末尾注册，直接 register 会把真实现静默盖掉，
    // 表现为「RPC 明明写了却报 Method not implemented in this phase」。
    if (registry.has(name)) continue;
    registry.register(name, () => {
      throw new ProtocolError("UNSUPPORTED", `Method not implemented in this phase: ${name}`, {
        method: name,
      });
    });
  }

  return registry;
}

export { PRIMARY_BOT_ID };

/**
 * 读定时任务的执行目标。
 *
 * 只认两个合法值：其它值当没传（向前兼容：老前端不会传），
 * 避免一个写错的字符串把任务默默投到想不到的地方。
 */
function readCronTarget(v: unknown): "main" | "session" | undefined {
  return v === "main" || v === "session" ? v : undefined;
}

/** 在索引里按 turnId 找回合。 */
function findTurn(index: SessionIndex, turnId: string): Record<string, unknown> | undefined {
  for (const s of index.listSessions()) {
    const turn = assembleTurns(index.branchEntries(s.botId, s.sessionId)).find(
      (t) => t.id === turnId,
    );
    if (turn) return turn as unknown as Record<string, unknown>;
  }
  return undefined;
}

/** 找到回合所属的 Bot（turn.abort / turn.steer 需要定位到运行时）。 */
function findTurnBotId(index: SessionIndex, turnId: string): string | undefined {
  for (const s of index.listSessions()) {
    const turn = assembleTurns(index.branchEntries(s.botId, s.sessionId)).find(
      (t) => t.id === turnId,
    );
    if (turn) return s.botId;
  }
  return undefined;
}
