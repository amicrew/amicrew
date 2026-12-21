/**
 * 定时任务工具 —— 以 pi 工具的形式暴露给模型。
 *
 * 单一工具 + `action` 枚举：
 * 为每个动作各注册一个工具会白占模型的工具槽位，描述也会重复。
 *
 * 工具名 `amicrew_cron`。模型在飞书里说「每天早上 9 点帮我巡检构建」时，
 * 会调用本工具建任务；工具返回**接下来几次的触发时刻**，
 * 让模型能自证「我把用户的话解析成了什么」，解析错了能在同一轮里改。
 *
 * 护栏：**定时任务触发的回合里禁止写操作** —— 否则「定时 → 模型 → 再建定时」会指数放大。
 * 唯一例外：**delete / disable 本任务自己** —— 止于自毁，不会自增殖，
 * 否则空跑的任务只能等用户来关。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { MessageSource } from "../protocol/types.ts";
import { CronService } from "./service.ts";
import { formatNextRun, nextOccurrences, systemTimezone, zonedParts } from "./schedule.ts";
import type { CronBusy, CronOperator, CronTarget, CronTask } from "./types.ts";

export type CronToolOptions = {
  /** 工具所属的 Bot（工具是每 Bot 注册一份的）。 */
  botId: string;
  service: CronService;
  /** 当前回合的来源（判来源 / 审计 / 禁递归）。 */
  getCurrentSource: () => MessageSource | undefined;
};

/** 写操作的动作（定时任务触发的回合里禁止）。 */
const WRITE_ACTIONS = new Set(["create", "update", "delete", "enable", "disable", "run_now"]);

/**
 * 定时任务回合里允许的写操作 —— 只能作用于**本任务自己**。
 *
 * 为什么放开这几条：任务跑飞 / 无事可做时，它连停下来都做不到，只能等用户在对话里说一句。
 * 而「改自己 / 关自己 / 唤醒自己」都不会增殖，没有套娃风险，所以给这个口子。
 *
 * `update` 的意义：任务触发时 Bot 可以按实际情况调整下次触发时刻
 * （比如推进类任务已完成阶段性目标 → 把频率调低）。
 * 爆炸半径就是「这一个任务」——任务数不变，不会创建新任务。
 *
 * `enable` 是为了自愈：`once` 任务如果被误停用，Bot 要能自己救回来。
 */
const SELF_SCOPED_ACTIONS = new Set(["update", "delete", "disable", "enable"]);

const ACTION_LIST = [
  "create",
  "list",
  "update",
  "delete",
  "enable",
  "disable",
  "run_now",
  "history",
] as const;

/**
 * 参数 schema（纯 JSON Schema）。
 *
 * 不引 typebox：pi 用 JSON Schema 校验参数，写原生对象就够，
 * 而模型侧的参数校验本来就要自己做一遍（枚举、时间、数量）。
 */
const CRON_TOOL_PARAMS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [...ACTION_LIST],
      description:
        "create=创建任务；list=列出任务；update=修改任务；delete=删除任务；enable/disable=启停；run_now=立即执行一次；history=看执行记录",
    },
    name: {
      type: "string",
      description: "任务名（create 必填），如「每日构建巡检」",
    },
    schedule: {
      type: "string",
      description:
        "调度（create 必填）。cron 表达式如 '0 9 * * *'（分 时 日 月 周）；也接受简写：" +
        "'daily 09:00'（每天）、'weekday 09:00'（工作日）、'weekly Mon 09:00'（每周一）、" +
        "'every 30m'（每 30 分钟）、'hourly'、'at 2026-11-25T10:00'（一次性）",
    },
    prompt: {
      type: "string",
      description:
        "到点时交给模型执行的指令（create 必填）。写清楚要做什么、在哪做、检查什么、失败时给什么结论",
    },
    taskId: {
      type: "string",
      description: "目标任务 id（update/delete/enable/disable/run_now/history 必填，先用 list 查）",
    },
    timezone: {
      type: "string",
      description: "IANA 时区，如 'Asia/Shanghai'；缺省用系统时区",
    },
    enabled: { type: "boolean", description: "update 时可选：是否启用" },
    target: {
      type: "string",
      enum: ["main", "session"],
      description:
        "执行位置（create/update 可选，缺省 main）。main=主会话（沿用当前对话）；" +
        "session=独立会话（后台执行，不影响主对话，摘要进执行记录）。" +
        "两种位置都不自动发渠道 —— 要让用户收到消息，在 prompt 里让 Bot 调 amicrew_message",
    },
    fresh: {
      type: "boolean",
      description:
        "独立会话是否「每次触发用全新会话」（仅 target=session 有意义，**缺省 true**）。" +
        "true=按日期派生会话 id（每天一份）：同一天多次触发仍同一条，跨天自动换新；" +
        "false=一直用同一个会话、上下文跨天累积（一般不需要）。",
    },
    limit: {
      type: "number",
      description: "history 返回条数（默认 5，最大 20）",
    },
    busy: {
      type: "string",
      enum: ["run", "defer"],
      description:
        "忙时策略（create/update 可选，缺省 run）。**只对 target=main 生效**：" +
        "defer=到点但该 Bot 正在跑回合 / 刚聊完就推迟重试，不插队也不丢这一次" +
        "（适合「读当天记录」这类必须凑齐上下文的任务）。" +
        "target=session 时传 defer 会报错 —— 独立会话后台执行，不抢主对话",
    },
    busyIdleMinutes: {
      type: "number",
      description: "busy=defer（仅主会话）时判断「刚聊完」的静默窗（分钟，缺省 20）",
    },
    busyRetryMinutes: {
      type: "number",
      description: "busy=defer（仅主会话）的重试间隔（分钟，缺省 10）",
    },
  },
  required: ["action"],
} as const;

export function createCronTool(opts: CronToolOptions): ToolDefinition {
  return {
    name: "amicrew_cron",
    label: "定时任务",
    description:
      "管理本 Bot 的定时任务：到点自动把一段指令交给模型执行，结果留在会话里（不自动发渠道）。" +
      "要让用户收到消息，在任务正文里让 Bot 自己调 amicrew_message。" +
      "schedule 用 cron 表达式（'0 9 * * *' = 每天 09:00）或简写（'daily 09:00' / 'weekday 09:00' / " +
      "'weekly Mon 09:00' / 'every 30m' / 'at 2026-11-25T10:00'）。" +
      "target 缺省 main（主会话）；session = 独立会话（后台执行，不影响主对话，默认每次触发用全新会话）。" +
      "忙时退避（busy=defer）只对主会话有效。" +
      "创建后务必把返回的 nextRuns 念给用户确认（如「已创建，每天 09:00 执行」），" +
      "若与用户要求不符，先 update 修正再回复。",
    promptSnippet: "amicrew_cron：创建与管理定时任务（到点自动执行指令）",
    parameters: CRON_TOOL_PARAMS as never,
    async execute(_toolCallId: string, params: unknown) {
      const args = (params ?? {}) as Record<string, unknown>;
      const action = readString(args.action);
      if (!action || !(ACTION_LIST as readonly string[]).includes(action)) {
        return errorResult(`action 必须是以下之一：${ACTION_LIST.join(" / ")}`);
      }

      // 护栏：定时任务触发的回合里只能读，不能写。
      // 例外：delete / disable 本任务自己（自毁可以，自增殖不行）。
      const source = opts.getCurrentSource();
      if (source?.kind === "cron" && WRITE_ACTIONS.has(action)) {
        const target = readString(args.taskId);
        const selfScoped =
          SELF_SCOPED_ACTIONS.has(action) && target !== undefined && target === source.taskId;
        if (!selfScoped) {
          return errorResult(
            "定时任务触发的回合里不允许创建定时任务或修改其它任务（避免任务互相套娃）。" +
              `只允许 update / delete / enable / disable 本任务自己（taskId=${source.taskId}）。` +
              "如需其它调整请在对话里直接说。",
          );
        }
      }

      try {
        switch (action) {
          case "create":
            return okResult(await handleCreate(opts, args, source));
          case "list":
            return okResult(handleList(opts));
          case "update":
            return okResult(handleUpdate(opts, args));
          case "delete":
            return okResult(handleDelete(opts, args));
          case "enable":
            return okResult(handleEnable(opts, args, true));
          case "disable":
            return okResult(handleEnable(opts, args, false));
          case "run_now":
            return okResult(await handleRunNow(opts, args));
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

async function handleCreate(
  opts: CronToolOptions,
  args: Record<string, unknown>,
  source: MessageSource | undefined,
): Promise<unknown> {
  const name = readString(args.name);
  const schedule = readString(args.schedule);
  const prompt = readString(args.prompt);
  if (!name) throw new Error("缺少参数 name");
  if (!schedule) throw new Error("缺少参数 schedule");
  if (!prompt) throw new Error("缺少参数 prompt");

  const creator = creatorOf(source);
  const task = opts.service.create(opts.botId, {
    name,
    schedule,
    prompt,
    ...(readString(args.timezone) ? { timezone: readString(args.timezone)! } : {}),
    ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
    ...(creator ? { createdBy: creator } : {}),
    ...(readTarget(args.target) ? { target: readTarget(args.target)! } : {}),
    ...(typeof args.fresh === "boolean" ? { fresh: args.fresh } : {}),
    ...(readBusy(args) ? { busy: readBusy(args)! } : {}),
  });

  return {
    ok: true,
    task: taskView(task),
    nextRuns: nextOccurrences(task.schedule, Date.now(), 3),
    nextRunText: task.nextRunAt !== undefined ? formatNextRun(task.nextRunAt, tzOf(task)) : undefined,
    note: "结果留在会话里；要让用户收到消息，在 prompt 里让 Bot 调 amicrew_message",
  };
}

function handleList(opts: CronToolOptions): unknown {
  const tasks = opts.service.list(opts.botId);
  return {
    ok: true,
    count: tasks.length,
    tasks: tasks.map((t) => ({
      ...taskView(t),
      nextRunText: t.nextRunAt !== undefined ? formatNextRun(t.nextRunAt, tzOf(t)) : undefined,
    })),
  };
}

function handleUpdate(opts: CronToolOptions, args: Record<string, unknown>): unknown {
  const taskId = readString(args.taskId);
  if (!taskId) throw new Error("缺少参数 taskId");
  const patch: {
    name?: string;
    prompt?: string;
    schedule?: string;
    timezone?: string;
    enabled?: boolean;
    target?: CronTarget;
    fresh?: boolean;
    busy?: CronBusy | "run" | "defer";
  } = {};
  const name = readString(args.name);
  const prompt = readString(args.prompt);
  const schedule = readString(args.schedule);
  const timezone = readString(args.timezone);
  if (name) patch.name = name;
  if (prompt) patch.prompt = prompt;
  if (schedule) patch.schedule = schedule;
  if (timezone) patch.timezone = timezone;
  if (typeof args.enabled === "boolean") patch.enabled = args.enabled;
  const target = readTarget(args.target);
  if (target) patch.target = target;
  if (typeof args.fresh === "boolean") patch.fresh = args.fresh;
  const busy = readBusy(args);
  if (busy) patch.busy = busy;
  if (Object.keys(patch).length === 0) throw new Error("没有要更新的字段");

  const task = opts.service.update(opts.botId, taskId, patch, operatorOf(opts.getCurrentSource()));
  return {
    ok: true,
    task: taskView(task),
    nextRuns: nextOccurrences(task.schedule, Date.now(), 3),
    nextRunText: task.nextRunAt !== undefined ? formatNextRun(task.nextRunAt, tzOf(task)) : undefined,
  };
}

function handleDelete(opts: CronToolOptions, args: Record<string, unknown>): unknown {
  const taskId = readString(args.taskId);
  if (!taskId) throw new Error("缺少参数 taskId");
  opts.service.remove(opts.botId, taskId);
  return { ok: true, deleted: taskId };
}

function handleEnable(
  opts: CronToolOptions,
  args: Record<string, unknown>,
  enabled: boolean,
): unknown {
  const taskId = readString(args.taskId);
  if (!taskId) throw new Error("缺少参数 taskId");
  const task = opts.service.setEnabled(
    opts.botId,
    taskId,
    enabled,
    operatorOf(opts.getCurrentSource()),
  );
  return {
    ok: true,
    task: taskView(task),
    nextRunText: task.nextRunAt !== undefined ? formatNextRun(task.nextRunAt, tzOf(task)) : undefined,
  };
}

async function handleRunNow(opts: CronToolOptions, args: Record<string, unknown>): Promise<unknown> {
  const taskId = readString(args.taskId);
  if (!taskId) throw new Error("缺少参数 taskId");
  const task = opts.service.get(opts.botId, taskId);
  const res = await opts.service.fire(task);
  if (res.error) return { ok: false, error: res.error };
  return { ok: true, taskId, turnId: res.turnId, queued: res.queued };
}

function handleHistory(opts: CronToolOptions, args: Record<string, unknown>): unknown {
  const taskId = readString(args.taskId);
  if (!taskId) throw new Error("缺少参数 taskId");
  const rawLimit = typeof args.limit === "number" ? Math.floor(args.limit) : undefined;
  const limit = Math.min(Math.max(rawLimit ?? 5, 1), 20);
  const runs = opts.service.listRuns(opts.botId, taskId, { limit });
  return { ok: true, taskId, count: runs.length, runs };
}

// ── 辅助 ─────────────────────────────────────────────────────────────────

/** 任务视图（给模型看；不含落盘细节）。 */
function taskView(task: CronTask): Record<string, unknown> {
  return {
    id: task.id,
    name: task.name,
    schedule: task.schedule,
    prompt: task.prompt,
    enabled: task.enabled,
    // 独立会话把 fresh 显式写出来（true=每天一份 / false=跨天累积），模型不用猜缺省
    ...(task.target === "session" ? { target: "session", fresh: task.fresh === true } : {}),
    ...(task.busy?.mode === "defer" ? { busy: busyView(task.busy) } : {}),
    // 审计：谁建的、谁最后改的，什么时刻（本机时区，人读友好）
    // `updatedBy` 只在**创建之后又被主动改过**时才有 —— 调度器推进 nextRunAt /
    // 回合结束写 lastRun 走 `store.patch`，不会动它，所以模型能确信这是人的调整。
    createdBy: operatorView(task.createdBy),
    createdAt: task.createdAt,
    createdAtText: formatAt(task.createdAt),
    ...(task.updatedBy
      ? {
          updatedBy: operatorView(task.updatedBy),
          updatedAt: task.modifiedAt,
          updatedAtText: formatAt(task.modifiedAt),
        }
      : {}),
    nextRunAt: task.nextRunAt,
    lastRun: task.lastRun
      ? {
          startedAt: task.lastRun.startedAt,
          status: task.lastRun.status,
          durationMs: task.lastRun.durationMs,
          summary: task.lastRun.summary,
          error: task.lastRun.error,
        }
      : undefined,
  };
}

/** epoch ms → 「YYYY-MM-DD HH:MM」（本机时区）；非法值返回 undefined。 */
function formatAt(ts: number | undefined): string | undefined {
  if (ts === undefined || !Number.isFinite(ts)) return undefined;
  const p = zonedParts(ts, systemTimezone());
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** 审计字段的人读形态。 */
function operatorView(op?: { kind: "user" | "channel" | "bot"; name?: string }): string | undefined {
  if (!op) return undefined;
  if (op.kind === "user") return "用户";
  if (op.kind === "bot") return "Bot";
  return op.name ? `渠道用户（${op.name}）` : "渠道用户";
}

/** 从回合来源推导「谁在改」：cron / note 回合里动的是 Bot 自己。 */
function operatorOf(source: MessageSource | undefined): CronOperator {
  if (!source) return { kind: "bot" };
  if (source.kind === "user") return { kind: "user" };
  if (source.kind === "channel") {
    return source.senderName
      ? { kind: "channel", name: source.senderName }
      : { kind: "channel" };
  }
  return { kind: "bot" };
}

/** 任务的时区（一次性任务没有时区 → 用系统时区展示）。 */
function tzOf(task: CronTask): string {
  return task.schedule.kind === "cron" ? task.schedule.tz : systemTimezone();
}

/** 从回合来源推导创建者。 */
function creatorOf(source: MessageSource | undefined): { kind: "user" | "channel"; name?: string } | undefined {
  if (!source) return undefined;
  if (source.kind === "user") return { kind: "user" };
  if (source.kind === "channel") {
    return source.senderName ? { kind: "channel", name: source.senderName } : { kind: "channel" };
  }
  return undefined;
}

function readString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed ? trimmed : undefined;
}

/** 读执行目标（只接受两个合法值，其它当没传）。 */
function readTarget(v: unknown): CronTarget | undefined {
  return v === "main" || v === "session" ? v : undefined;
}

/**
 * 读忙时退避（`busy` + 两个分钟级旋钮）。
 *
 * 只给了分钟数没给 `busy` 时也算开了退避 —— 模型很容易漏一个字段，
 * 漏了就默默变成「到点硬插队」，反而难查。
 */
function readBusy(args: Record<string, unknown>): CronBusy | "defer" | "run" | undefined {
  const idle = readMinutes(args.busyIdleMinutes);
  const retry = readMinutes(args.busyRetryMinutes);
  const mode = readString(args.busy);
  if (mode === "run") return "run";
  if (mode !== "defer" && idle === undefined && retry === undefined) return undefined;
  const busy: CronBusy = { mode: "defer" };
  if (retry !== undefined) busy.retryMs = retry;
  if (idle !== undefined) busy.idleMs = idle;
  return busy;
}

/** 分钟数 → ms（非正数 / 非数字当没传）。 */
function readMinutes(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return undefined;
  return Math.round(v * 60_000);
}

/** 退避参数的展示形态（分钟级，模型和用户都好读）。 */
function busyView(busy: CronBusy): Record<string, unknown> {
  const out: Record<string, unknown> = { mode: "defer" };
  if (busy.idleMs !== undefined) out.idleMinutes = Math.round(busy.idleMs / 60_000);
  if (busy.retryMs !== undefined) out.retryMinutes = Math.round(busy.retryMs / 60_000);
  return out;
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
