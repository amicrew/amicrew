/**
 * Bot 工具 —— 以 pi 工具的形式暴露给模型。
 *
 * 工具名 `amicrew_bot`，**所有 Bot 都注册**，按身份分两档权限（`allowManage`）：
 *   - 主 Bot（`allowManage: true`）：全量动作 —— 建 / 改 / 删 Bot + 派活；
 *   - 普通 Bot（`allowManage: false`）：只能看状态、派活、取结果，
 *     `create / update / delete` 连 schema 里都不出现（模型看不见就不会去试）。
 *
 * 单一工具 + `action` 枚举（与 amicrew_cron / amicrew_selfupdate 同款）：
 * 为每个动作各注册一个工具会白占模型的工具槽位。
 *
 * 护栏（决策 D5 / D6）：
 *   - 定时任务触发的回合里**只读**（防「定时 → 派发 → 结果 → 派发」无限派生）；
 *   - 派发进来的回合里**禁止再派发**（深度 1：用户 → A → B 到此为止）；
 *   - 结果回投回合里**禁止再派发**（深度 1）；
 *   - 派发数 / Bot 数 / 指令长度都有上限（见 service.ts 的常量）。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { BotDispatch, MessageSource } from "../protocol/types.ts";
import { paths } from "../paths.ts";
import {
  BotDispatchService,
  DEFAULT_WAIT_TIMEOUT_MS,
  dispatchStatusLabel,
  MAX_WAIT_TIMEOUT_MS,
} from "./dispatch/service.ts";

export type BotToolOptions = {
  /** 工具所属的 Bot。 */
  botId: string;
  service: BotDispatchService;
  /** 当前回合的来源（判来源 / 审计 / 防递归）。 */
  getCurrentSource: () => MessageSource | undefined;
  /**
   * 是否有管理权（创建 / 修改 / 删除 Bot）。
   * 只有主 Bot 为 true；缺省按 true 处理（旧调用点语义不变）。
   */
  allowManage?: boolean;
};

/** 普通 Bot 可用的动作：看状态 + 派活 + 取结果，没有建 / 改 / 删。 */
const WORKER_ACTIONS = ["list", "get", "status", "prompt", "result", "abort", "history"] as const;

/** 管理动作：只给主 Bot。 */
const MANAGE_ACTIONS = ["create", "update", "delete"] as const;

const ACTION_LIST = [...WORKER_ACTIONS, ...MANAGE_ACTIONS] as const;

/** 只读动作（定时任务触发的回合里只允许这些）。 */
const READ_ACTIONS = new Set(["list", "get", "status", "result", "history"]);

/**
 * 参数 schema（纯 JSON Schema）。
 *
 * 不引 typebox：pi 用 JSON Schema 校验参数，写原生对象就够，
 * 而模型侧的参数校验本来就要自己做一遍（枚举、数量）。
 */
const SHARED_PARAMS = {
  prompt: {
    type: "string",
    description:
      "派给目标 bot 的任务指令（prompt 必填）。写清：做什么、在哪做、检查什么、交付什么结论",
  },
  dispatchId: {
    type: "string",
    description: "派发 id（result / abort 必填，prompt 的返回里有）",
  },
  wait: {
    type: "boolean",
    description:
      "prompt 时是否同步等结果（默认 false = 立即返回启动回执，结果完成后自动注入本会话）",
  },
  timeoutMs: {
    type: "number",
    description: `wait 时的最长等待毫秒（默认 ${DEFAULT_WAIT_TIMEOUT_MS}，上限 ${MAX_WAIT_TIMEOUT_MS}）`,
  },
  limit: { type: "number", description: "history 返回条数（默认 5，最大 20）" },
} as const;

/**
 * 参数 schema：管理权不同，暴露的参数也不同。
 * 普通 Bot 不需要 name / botPrompt 这类只管建 Bot 的参数 —— 不暴露就不占上下文。
 */
function buildParams(allowManage: boolean) {
  const action = {
    type: "string",
    enum: allowManage ? [...ACTION_LIST] : [...WORKER_ACTIONS],
    description: allowManage
      ? "list=列出所有 bot；get=看某个 bot 的配置；create=创建 bot；update=改 bot 配置；" +
        "delete=删除 bot；status=查 bot 工作状态；prompt=给 bot 派一个任务；" +
        "result=取某次派发的执行结果；abort=打断正在跑的派发；history=看派发记录"
      : "list=列出所有 bot；get=看某个 bot 的配置；status=查 bot 工作状态；" +
        "prompt=给 bot 派一个任务；result=取某次派发的执行结果；abort=打断正在跑的派发；" +
        "history=看派发记录",
  };

  const botId = {
    type: "string",
    description: allowManage
      ? "目标 bot id（get/update/delete/status/prompt/result/abort 必填；先用 list 查）"
      : "目标 bot id（get/status/prompt/result/abort 必填；先用 list 查）",
  };

  if (!allowManage) {
    return {
      type: "object",
      properties: { action, botId, ...SHARED_PARAMS },
      required: ["action"],
    } as const;
  }

  return {
    type: "object",
    properties: {
      action,
      botId,
      name: { type: "string", description: "bot 名称（create 必填），如「小明 · 构建巡检」" },
      icon: { type: "string", description: "bot 图标（create 可选），如「🔧」" },
      botPrompt: {
        type: "string",
        description:
          "bot 提示词（create/update 可选）：写成该 bot 的 AGENT.md（它的系统提示词），" +
          "如「你只负责构建巡检，检查项是……」。create 时建议给，否则这个 bot 没有角色设定",
      },
      tag: { type: "string", description: "bot 标签（create 可选），如「构建」" },
      workspacePath: {
        type: "string",
        description: "工作目录（create 可选，缺省用 ~/.amicrew/bots/{botId}/workspace）",
      },
      modelId: {
        type: "string",
        description: "模型（create/update 可选），如 'anthropic/claude-sonnet-4'；缺省用全局默认",
      },
      thinkingLevel: {
        type: "string",
        enum: ["off", "low", "medium", "high", "xhigh", "follow"],
        description: "思考级别（create/update 可选）",
      },
      ...SHARED_PARAMS,
    },
    required: ["action"],
  } as const;
}

export function createBotTool(opts: BotToolOptions): ToolDefinition {
  const allowManage = opts.allowManage !== false;
  const actions = allowManage ? ACTION_LIST : WORKER_ACTIONS;

  return {
    name: "amicrew_bot",
    label: "Bot 编排",
    description: allowManage
      ? "管理本 Bot 之外的其它 Bot，并给它们派活：创建 / 修改 / 删除 Bot、查 Bot 工作状态、" +
        "给指定 Bot 发送一段任务指令（prompt）、取回派发的执行结果。" +
        "派发是**异步**的：prompt 立刻返回启动回执，子 Bot 跑完后结果会自动注入本会话，" +
        "届时再据结果向用户汇报（不要把启动回执当成完成）。" +
        "可用 wait=true 同步等结果（适合短任务）。" +
        "只能派给别的 Bot，不能派给自己。"
      : "查看其它 Bot 的状态，并给它们派活：列出 / 查看 Bot、查工作状态、" +
        "给指定 Bot 发送一段任务指令（prompt）、取回派发的执行结果。" +
        "派发是**异步**的：prompt 立刻返回启动回执，对方跑完后结果会自动注入本会话，" +
        "届时再据结果向用户汇报（不要把启动回执当成完成）。" +
        "可用 wait=true 同步等结果（适合短任务）。" +
        "只能派给别的 Bot，不能派给自己；没有创建 / 修改 / 删除 Bot 的权限。",
    promptSnippet: allowManage
      ? "amicrew_bot：创建与管理 Bot、给 Bot 派活并取回结果"
      : "amicrew_bot：查看 Bot 状态、给 Bot 派活并取回结果",
    parameters: buildParams(allowManage) as never,
    async execute(_toolCallId: string, params: unknown) {
      const args = (params ?? {}) as Record<string, unknown>;
      const action = readString(args.action);

      // 护栏⓪：普通 Bot 不得建 / 改 / 删 Bot（schema 已经不给这几个动作，这里双保险）。
      if (action && !allowManage && (MANAGE_ACTIONS as readonly string[]).includes(action)) {
        return errorResult(
          "当前 Bot 没有管理权限，不能创建 / 修改 / 删除 Bot。需要调整请让主 Bot 处理。",
        );
      }

      if (!action || !(actions as readonly string[]).includes(action)) {
        return errorResult(`action 必须是以下之一：${actions.join(" / ")}`);
      }

      const source = opts.getCurrentSource();

      // 护栏①：定时任务触发的回合里只读 —— 防「定时 → 派发 → 结果 → 派发」无限派生。
      if (source?.kind === "cron" && !READ_ACTIONS.has(action)) {
        return errorResult(
          "定时任务触发的回合里不允许创建 / 修改 / 删除 Bot 或派发任务（避免任务互相套娃）。" +
            "如需调整请在对话里直接说。",
        );
      }

      // 护栏②：派发进来的回合里禁止再派发 —— 否则 A→B→A 能无限套娃（深度 1）。
      if (source?.kind === "bot" && source.role === "dispatch" && action === "prompt") {
        return errorResult(
          "这是别的 Bot 派给本 Bot 的任务，不能再往外派发（深度 1）。" +
            "直接把结果做完返回即可。",
        );
      }

      // 护栏③：结果回投的回合里禁止再派发 —— 深度 1。
      if (source?.kind === "bot" && source.role === "result" && action === "prompt") {
        return errorResult(
          "子 Bot 的结果回投回合里不允许再次派发任务（深度 1）。" +
            "需要继续的话，请直接在对话里说明要做什么。",
        );
      }

      try {
        switch (action) {
          case "list":
            return okResult(handleList(opts));
          case "get":
            return okResult(handleGet(opts, args));
          case "create":
            return okResult(handleCreate(opts, args));
          case "update":
            return okResult(handleUpdate(opts, args));
          case "delete":
            return okResult(handleDelete(opts, args));
          case "status":
            return okResult(handleStatus(opts, args));
          case "prompt":
            return okResult(await handlePrompt(opts, args));
          case "result":
            return okResult(handleResult(opts, args));
          case "abort":
            return okResult(await handleAbort(opts, args));
          case "history":
            return okResult(handleHistory(opts, args));
          default:
            return errorResult(`未知 action：${action}`);
        }
      } catch (err) {
        return errorResult(errText(err));
      }
    },
  } as ToolDefinition;
}

// ── 各 action ────────────────────────────────────────────────────────────

function handleList(opts: BotToolOptions): unknown {
  const bots = opts.service.listBots();
  return {
    ok: true,
    count: bots.length,
    bots: bots.map((b) => ({
      id: b.id,
      name: b.name,
      icon: b.icon,
      tag: b.tag,
      isPrimary: b.isPrimary,
      status: b.status,
      modelId: b.modelId,
      lastInputAt: b.lastInputAt,
      lastDurationMs: b.lastDurationMs,
      lastPromptPreview: b.lastPromptPreview,
    })),
  };
}

function handleGet(opts: BotToolOptions, args: Record<string, unknown>): unknown {
  const botId = requireBotId(args);
  const bot = opts.service.getBot(botId);
  return {
    ok: true,
    bot: {
      id: bot.id,
      name: bot.name,
      icon: bot.icon,
      tag: bot.tag,
      isPrimary: bot.isPrimary,
      workspacePath: bot.workspacePath,
      promptFile: paths.botPromptFile(bot.id),
      modelId: bot.modelId,
      thinkingLevel: bot.thinkingLevel,
      status: bot.status,
      lastInputAt: bot.lastInputAt,
      lastDurationMs: bot.lastDurationMs,
      lastPromptPreview: bot.lastPromptPreview,
    },
  };
}

function handleCreate(opts: BotToolOptions, args: Record<string, unknown>): unknown {
  const name = readString(args.name);
  if (!name) throw new Error("缺少参数 name");
  const bot = opts.service.createBot({
    name,
    ...(readString(args.icon) ? { icon: readString(args.icon)! } : {}),
    ...(readString(args.botPrompt) ? { botPrompt: readString(args.botPrompt)! } : {}),
    ...(readString(args.tag) ? { tag: readString(args.tag)! } : {}),
    ...(readString(args.workspacePath) ? { workspacePath: readString(args.workspacePath)! } : {}),
    ...(readString(args.modelId) ? { modelId: readString(args.modelId)! } : {}),
    ...(readString(args.thinkingLevel) ? { thinkingLevel: readString(args.thinkingLevel)! } : {}),
  });
  return {
    ok: true,
    bot: {
      id: bot.id,
      name: bot.name,
      icon: bot.icon,
      workspacePath: bot.workspacePath,
      modelId: bot.modelId,
      thinkingLevel: bot.thinkingLevel,
      isPrimary: bot.isPrimary,
    },
    note: `已创建 bot「${bot.name}」（${bot.id}），工作目录 ${bot.workspacePath}。用 prompt 动作给它派活。`,
  };
}

function handleUpdate(opts: BotToolOptions, args: Record<string, unknown>): unknown {
  const botId = requireBotId(args);
  const patch: Record<string, string> = {};
  for (const key of [
    "name",
    "icon",
    "botPrompt",
    "tag",
    "workspacePath",
    "modelId",
    "thinkingLevel",
  ] as const) {
    const value = readString(args[key]);
    if (value) patch[key] = value;
  }
  const bot = opts.service.updateBot(botId, patch);
  return { ok: true, bot: { id: bot.id, name: bot.name, workspacePath: bot.workspacePath } };
}

function handleDelete(opts: BotToolOptions, args: Record<string, unknown>): unknown {
  const botId = requireBotId(args);
  opts.service.deleteBot(botId);
  return { ok: true, deleted: botId, note: "已删除（软删）。它的历史会话仍留在磁盘上。" };
}

function handleStatus(opts: BotToolOptions, args: Record<string, unknown>): unknown {
  const botId = requireBotId(args);
  return { ok: true, bot: opts.service.statusOf(botId) };
}

async function handlePrompt(
  opts: BotToolOptions,
  args: Record<string, unknown>,
): Promise<unknown> {
  const botId = requireBotId(args);
  const prompt = readString(args.prompt);
  if (!prompt) throw new Error("缺少参数 prompt");

  const dispatch = await opts.service.dispatch(opts.botId, botId, prompt);

  if (args.wait === true) {
    const raw = typeof args.timeoutMs === "number" ? args.timeoutMs : DEFAULT_WAIT_TIMEOUT_MS;
    const { dispatch: done, timedOut } = await opts.service.waitFor(
      opts.botId,
      dispatch.id,
      raw,
    );
    if (timedOut) {
      return {
        ok: true,
        dispatchId: dispatch.id,
        targetBotId: dispatch.targetBotId,
        status: "timeout",
        note:
          "等待超时，子 Bot 可能还在跑。用 result 动作按 dispatchId 取结果，" +
          "结果完成后也会自动注入本会话。",
      };
    }
    return {
      ok: true,
      dispatchId: done.id,
      targetBotId: done.targetBotId,
      targetName: done.targetName,
      status: done.status,
      durationMs: done.durationMs,
      ...(done.answer !== undefined ? { answer: done.answer } : {}),
      ...(done.error !== undefined ? { error: done.error } : {}),
    };
  }

  return {
    ok: true,
    dispatchId: dispatch.id,
    targetBotId: dispatch.targetBotId,
    targetName: dispatch.targetName,
    status: dispatch.status,
    note:
      "已派发。这只是启动回执，不是完成证据；子 Bot 跑完后结果会自动注入本会话，" +
      "届时再据结果向用户汇报。",
  };
}

function handleResult(opts: BotToolOptions, args: Record<string, unknown>): unknown {
  const dispatchId = readString(args.dispatchId);
  if (!dispatchId) throw new Error("缺少参数 dispatchId");
  const dispatch = opts.service.getDispatch(opts.botId, dispatchId);
  return { ok: true, dispatch: dispatchView(dispatch) };
}

async function handleAbort(
  opts: BotToolOptions,
  args: Record<string, unknown>,
): Promise<unknown> {
  const dispatchId = readString(args.dispatchId);
  if (!dispatchId) throw new Error("缺少参数 dispatchId");
  const res = await opts.service.abort(opts.botId, dispatchId);
  return {
    ok: true,
    dispatchId,
    aborted: res.aborted,
    note: res.aborted
      ? "已打断目标 Bot 的当前回合。"
      : "没能打断（可能已经结束，或还在排队）。",
  };
}

function handleHistory(opts: BotToolOptions, args: Record<string, unknown>): unknown {
  const rawLimit = typeof args.limit === "number" ? Math.floor(args.limit) : undefined;
  const limit = Math.min(Math.max(rawLimit ?? 5, 1), 20);
  const dispatches = opts.service.listDispatches(opts.botId, { limit });
  return {
    ok: true,
    count: dispatches.length,
    dispatches: dispatches.map((d) => ({
      id: d.id,
      targetBotId: d.targetBotId,
      targetName: d.targetName,
      status: d.status,
      statusText: dispatchStatusLabel(d.status),
      promptPreview: d.prompt.slice(0, 120),
      summary: d.summary,
      error: d.error,
      durationMs: d.durationMs,
      startedAt: d.startedAt,
    })),
  };
}

// ── 辅助 ─────────────────────────────────────────────────────────────────

/** 派发记录视图（给模型看）。 */
function dispatchView(d: BotDispatch): Record<string, unknown> {
  return {
    id: d.id,
    requesterBotId: d.requesterBotId,
    targetBotId: d.targetBotId,
    targetName: d.targetName,
    status: d.status,
    statusText: dispatchStatusLabel(d.status),
    prompt: d.prompt,
    answer: d.answer,
    summary: d.summary,
    error: d.error,
    durationMs: d.durationMs,
    startedAt: d.startedAt,
    endedAt: d.endedAt,
  };
}

function requireBotId(args: Record<string, unknown>): string {
  const botId = readString(args.botId);
  if (!botId) throw new Error("缺少参数 botId（先用 action=list 查 bot id）");
  return botId;
}

function readString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed ? trimmed : undefined;
}

function okResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: `错误：${message}` }],
    details: { ok: false, error: message },
    isError: true,
  };
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
