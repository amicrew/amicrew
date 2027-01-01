/**
 * Bot 工具 —— 以 pi 工具的形式暴露给模型。
 *
 * 工具名 `amicrew_bot`，**所有 Bot 都注册**，按身份分两档权限（`allowManage`）：
 *   - 主 Bot（`allowManage: true`，含其分身）：全量动作 —— 建 / 改 / 删 Bot + 派活；
 *   - 普通 Bot（`allowManage: false`）：能与其它 Bot 协作 —— list / get / status /
 *     prompt / result / abort / history，只是不能建 / 改 / 删 Bot；
 *     管 Bot 的动作连 schema 里都不出现（模型看不见就不会去试）。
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
import type { CronService } from "../cron/service.ts";
import { avatarChoicesText } from "./avatars.ts";
import { createGreetingTask } from "./greeting.ts";
import { BotDispatchService, dispatchStatusLabel } from "./dispatch/service.ts";
import { BOT_PROMPT_SECTIONS, botPromptSpecError, missingBotPromptSections } from "./promptSpec.ts";

export type BotToolOptions = {
  /** 工具所属的 Bot。 */
  botId: string;
  service: BotDispatchService;
  /** 当前回合的来源（判来源 / 审计 / 防递归）。 */
  getCurrentSource: () => MessageSource | undefined;
  /**
   * 是否有管理权（建 / 改 / 删 Bot）。
   * 只有主 Bot 为 true；缺省按 true 处理（旧调用点语义不变）。
   */
  allowManage?: boolean;
  /** 定时任务服务：create 时默认给新 Bot 附带每日寒暄任务（可选，测试可不给）。 */
  cron?: CronService;
};

/** 管理动作：只给主 Bot。 */
const MANAGE_ACTIONS = ["create", "update", "delete"] as const;

/** 普通 Bot 可用的动作：能查、能派活 / 中止，只是不能建 / 改 / 删 Bot。 */
const WORKER_ACTIONS = ["list", "get", "status", "prompt", "result", "abort", "history"] as const;

const ACTION_LIST = [
  "list",
  "get",
  "create",
  "update",
  "delete",
  "status",
  "prompt",
  "result",
  "abort",
  "history",
] as const;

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
      "派给目标 bot 的任务指令（prompt 必填）。只写要达成什么（目标、必要的事实与边界），" +
      "不要写步骤、工具名、文件名或交付方式 —— 对方会按自己的工作方式完成。" +
      "也不要附加「结果自动回投 / 不用调 amicrew_message」这类元指令",
  },
  continueOnResult: {
    type: "boolean",
    description:
      "prompt 可选，默认 false。false=子 Bot 干完后结果回到你的会话展示，不自动触发你处理；" +
      "true=子 Bot 干完后结果回到你的会话并自动触发你继续处理（需要依据它的结果接着干活、汇总或回复用户时用 true）。" +
      "执行失败也会触发；仅被主动中止时不触发。",
  },
  dispatchId: {
    type: "string",
    description: "派发 id（result / abort 必填，prompt 的返回里有）",
  },
  limit: { type: "number", description: "history 返回条数（默认 5，最大 20）" },
} as const;

const BOT_TOOL_PARAMS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [...ACTION_LIST],
      description:
        "list=列出所有 bot；get=看某个 bot 的配置；create=创建 bot；update=改 bot 配置；" +
        "delete=删除 bot；status=查 bot 工作状态；prompt=给 bot 派一个任务；" +
        "result=取某次派发的执行结果；abort=打断正在跑的派发；history=看派发记录",
    },
    botId: {
      type: "string",
      description: "目标 bot id（get/update/delete/status/prompt/result/abort 必填；先用 list 查）",
    },
    name: {
      type: "string",
      description:
        "bot 名称（create 必填）：可爱顺口、符合身份的小名或外号（2–3 字为佳），" +
        "如「摇杆」（游戏制作）、「狗仔」（八卦）、「小喇叭」（宣发），比「游戏助手」这类岗位名更有亲近感；" +
        "用户指定了正式名字时用用户的",
    },
    description: {
      type: "string",
      description:
        "bot 的一句话职责描述（create 建议给）：摘自用户目标的一句话，用于拼进其他 Bot 的系统提示词清单",
    },
    avatar: {
      type: "string",
      description:
        "头像预设 id（create 时挑一个合适的内置小角色，尽量与名字气质相配）：" +
        `可选：${avatarChoicesText()}。都不合适就不传（用名称首字头像）。`,
    },
    botPrompt: {
      type: "string",
      description:
        "bot 提示词（create/update 可选）：写成该 bot 的 AGENT.md（它的系统提示词），" +
        `必须含 ${BOT_PROMPT_SECTIONS.map((s) => `## ${s}`).join(" / ")} 四个二级章节（缺一节会被拒绝），` +
        "内容按这个 bot 的职责写实。create 时建议给，否则这个 bot 没有角色设定",
    },
    tag: { type: "string", description: "bot 标签（create 可选），如「构建」" },
    workspacePath: {
      type: "string",
      description: "工作目录（create 可选，缺省用 ~/.amicrew/bots/{botId}/workspace）",
    },
    modelId: {
      type: "string",
      description:
        "模型（create/update 可选）：如 'anthropic/claude-sonnet-4'。不传 = 跟随系统默认",
    },
    thinkingLevel: {
      type: "string",
      enum: ["off", "low", "medium", "high", "xhigh", "follow"],
      description: "思考级别（create/update 可选）。不传 = 跟随系统默认",
    },
    greetingSchedule: {
      type: "boolean",
      description:
        "定时寒暄（create 可选，默认 true）：自动给新 Bot 建一条每日定时任务，" +
        "按 amicrew-greet 技能一天随机 1~2 次主动找用户打招呼（结果发回主会话，Bot 忙或刚聊完时自动退避）。" +
        "纯后台跑批处理、不需要主动找用户聊天的 Bot 传 false",
    },
    ...SHARED_PARAMS,
  },
  required: ["action"],
} as const;

/** 普通 Bot 的参数 schema：管 Bot 的参数不暴露（省上下文）。 */
const WORKER_TOOL_PARAMS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [...WORKER_ACTIONS],
      description:
        "list=列出所有 bot；get=看某个 bot 的配置；status=查 bot 工作状态；" +
        "prompt=给 bot 派一个任务；result=取某次派发的执行结果；" +
        "abort=打断正在跑的派发；history=看派发记录",
    },
    botId: {
      type: "string",
      description: "目标 bot id（get/status/prompt/result/abort 必填；先用 list 查）",
    },
    ...SHARED_PARAMS,
  },
  required: ["action"],
} as const;

export function createBotTool(opts: BotToolOptions): ToolDefinition {
  const allowManage = opts.allowManage !== false;
  const actions = allowManage ? ACTION_LIST : WORKER_ACTIONS;

  return {
    name: "amicrew_bot",
    label: "Bot 编排",
    description: allowManage
      ? "管理本 Bot 之外的其它 Bot，并给它们派活：创建 / 修改 / 删除 Bot、查 Bot 工作状态、" +
          "给指定 Bot 发送一段任务指令（prompt）、取回派发的执行结果。" +
          "创建 Bot 时给：名称、头像（从内置预设里挑一个合适的，都不合适就不传=用名称首字）、" +
          "一句话描述、标签、工作目录、botPrompt（必须含 身份 / 使命 / 沟通风格 / 边界 四节）；" +
          "模型与思考等级不传就跟随系统默认。" +
          "prompt 派出去就立即返回，不等待执行：设 continueOnResult=false（默认）则子 Bot 做完后结果回到本会话展示；" +
          "设 continueOnResult=true 则结果回到本会话后自动触发你继续处理。" +
          "派完按工具返回提示简短告诉用户一句，然后结束本回合。" +
          "只能派给别的 Bot，不能派给自己。"
      : "与其它 Bot 协作：列出 / 查看 Bot、查工作状态、给指定 Bot 发送一段任务指令" +
          "（prompt）、取回派发结果、打断正在跑的派发。" +
          "prompt 派出去就立即返回，不等待执行：设 continueOnResult=false（默认）则子 Bot 做完后结果回到本会话展示；" +
          "设 continueOnResult=true 则结果回到本会话后自动触发你继续处理。" +
          "派完按工具返回提示简短告诉用户一句，然后结束本回合。" +
          "只能派给别的 Bot，不能派给自己。不能创建 / 修改 / 删除 Bot（那是主 Bot 的事）。",
    promptSnippet: allowManage
      ? "amicrew_bot：创建与管理 Bot、给 Bot 派活并取回结果"
      : "amicrew_bot：查看 Bot、给 Bot 派活并取回结果",
    parameters: (allowManage ? BOT_TOOL_PARAMS : WORKER_TOOL_PARAMS) as never,
    async execute(_toolCallId: string, params: unknown) {
      const args = (params ?? {}) as Record<string, unknown>;
      const action = readString(args.action);

      // 护栏⓪：普通 Bot 不能建 / 改 / 删 Bot（schema 已经不给这些动作，这里双保险）。
      if (action && !allowManage && !(WORKER_ACTIONS as readonly string[]).includes(action)) {
        return errorResult(
          "当前 Bot 可以查看其它 Bot 并给它们派活，但不能创建 / 修改 / 删除 Bot。需要调整 Bot 配置请让主 Bot 处理。",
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
      description: b.description,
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
      description: bot.description,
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
  const botPrompt = readString(args.botPrompt);
  if (botPrompt) assertBotPromptSpec(botPrompt);
  const bot = opts.service.createBot({
    name,
    ...(readString(args.description) ? { description: readString(args.description)! } : {}),
    ...(readString(args.avatar) ? { avatar: readString(args.avatar)! } : {}),
    ...(botPrompt ? { botPrompt } : {}),
    ...(readString(args.tag) ? { tag: readString(args.tag)! } : {}),
    ...(readString(args.workspacePath) ? { workspacePath: readString(args.workspacePath)! } : {}),
    ...(readString(args.modelId) ? { modelId: readString(args.modelId)! } : {}),
    ...(readString(args.thinkingLevel) ? { thinkingLevel: readString(args.thinkingLevel)! } : {}),
  });
  const greeting =
    args.greetingSchedule === false
      ? undefined
      : createGreetingTask(opts.cron, bot.id);
  return {
    ok: true,
    bot: {
      id: bot.id,
      name: bot.name,
      avatar: bot.avatar,
      description: bot.description,
      tag: bot.tag,
      workspacePath: bot.workspacePath,
      modelId: bot.modelId,
      thinkingLevel: bot.thinkingLevel,
      isPrimary: bot.isPrimary,
    },
    ...(greeting ? { greetingTask: { id: greeting.id, schedule: greeting.schedule } } : {}),
    note:
      `已创建 bot「${bot.name}」（${bot.id}），工作目录 ${bot.workspacePath}。用 prompt 动作给它派活。` +
      (greeting
        ? `已附带每日寒暄定时任务（按 amicrew-greet 技能主动打招呼，首次计划 ${greeting.schedule}，之后随机，忙时自动退避）。`
        : ""),
  };
}

function handleUpdate(opts: BotToolOptions, args: Record<string, unknown>): unknown {
  const botId = requireBotId(args);
  const patch: Record<string, string> = {};
  for (const key of [
    "name",
    "description",
    "avatar",
    "botPrompt",
    "tag",
    "workspacePath",
    "modelId",
    "thinkingLevel",
  ] as const) {
    const value = readString(args[key]);
    if (value) patch[key] = value;
  }
  if (patch.botPrompt) assertBotPromptSpec(patch.botPrompt);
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

  const continueOnResult = args.continueOnResult === true;
  const dispatch = await opts.service.dispatch(
    opts.botId,
    botId,
    prompt,
    continueOnResult ? { continueOnResult: true } : undefined,
  );
  const targetLabel = dispatch.targetName ?? botId;

  // 不等待执行：派发出去就返回，让主 Bot 立刻回用户一句；结果跑完后回到本会话。
  return {
    ok: true,
    dispatchId: dispatch.id,
    targetBotId: dispatch.targetBotId,
    targetName: dispatch.targetName,
    status: dispatch.status,
    continueOnResult,
    note: continueOnResult
      ? `已派发给「${targetLabel}」（完成后自动继续）。请简短回复用户：「已派发给 ${targetLabel}，它干完后结果回到这个会话，我再接着往下处理。」` +
        "说完结束本回合，不要原地等待；结果回到会话时会自动唤醒你继续处理。" +
        "注意：结果触发的这一轮不能再向外派发任务（深度 1 护栏），若还需派活请直接向用户说明。"
      : `已派发给「${targetLabel}」。请简短回复用户：「已派发给 ${targetLabel}，它干完后结果会回到这个会话。」` +
        "说完就结束本回合（不要编结果；结果回来后只展示，不会自动触发你处理）。",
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

/** 主 Bot 建 / 改其他 Bot 的提示词时按四个基础章节校验（缺节直接报错，不落盘）。 */
function assertBotPromptSpec(text: string): void {
  const missing = missingBotPromptSections(text);
  if (missing.length > 0) throw new Error(botPromptSpecError(missing));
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
