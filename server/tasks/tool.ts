/**
 * 任务工具 —— 以 pi 工具的形式暴露给模型（`amicrew_task`）。
 *
 * 单一工具 + `action` 枚举（与 `amicrew_cron` 一致）。
 *
 * 权限设计（护栏在代码里，不只在提示词里）：
 *
 *   list    任意回合读
 *   propose 任意回合提，初始状态按审批规则定（自治回合 → proposed）
 *   update  只能改**自己提的**、且状态 ∈ {proposed, approved}；status 只接受 done / failed
 *           用户建的任务只有一个例外：正在执行（running）时可回报结果（done / failed + note）
 *   reject  只能撤回自己提的 proposed
 *
 * 不给的能力：
 *   - `create`（= 自己给自己批活）—— 要进队列必须走 propose，让审批规则生效；
 *   - `delete` —— 只能撤回，记录要留痕；
 *   - 改别人的任务、把 running 改回 approved（会绕过心跳与 attempts 计数）。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { MessageSource } from "../protocol/types.ts";
import type { TaskService } from "./service.ts";
import { isPriority } from "./service.ts";
import type { BotTask, TaskPriority, TaskSource } from "./types.ts";

export type TaskToolOptions = {
  botId: string;
  service: TaskService;
  /** 当前回合来源（判自治回合 / 审计）。 */
  getCurrentSource: () => MessageSource | undefined;
};

const ACTION_LIST = ["list", "propose", "update", "reject"] as const;

const TASK_TOOL_PARAMS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [...ACTION_LIST],
      description:
        "list=看任务列表；propose=提一条新任务（可能待审批）；update=更新自己提的任务状态/内容；reject=撤回自己提的待审批任务",
    },
    taskId: {
      type: "string",
      description: "任务 id（update / reject 必填）。",
    },
    description: {
      type: "string",
      description:
        "任务描述：要做什么、范围、验收标准（propose 必填）。几句话写清即可，不要罗列无关背景。",
    },
    reason: {
      type: "string",
      description: "为什么提这条（用户据此判断该不该批）。",
    },
    priority: {
      type: "string",
      enum: ["blocker", "normal", "backlog"],
      description: "优先级，默认 normal。blocker=急事先干；backlog=以后再说。",
    },
    status: {
      type: "string",
      enum: ["done", "failed"],
      description: "update 用：done=做完了；failed=做不了（note 里写清卡点）。",
    },
    note: {
      type: "string",
      description: "update 用：一句话结果说明。",
    },
  },
  required: ["action"],
} as const;

export function createTaskTool(opts: TaskToolOptions): ToolDefinition {
  return {
    name: "amicrew_task",
    label: "任务列表",
    description:
      "管理本 Bot 的任务列表（提案 / 审批 / 执行 / 完成）。" +
      "propose 提一条任务：只有用户在对话里让你拆的（界面 / 飞书）才直接入队；其余情况（定时任务、派发、留言等）一律进入待审批，等用户在界面上同意。" +
      "执行任务时结束时**必须**调用 update 把状态标成 done 或 failed，否则任务会卡在执行中。" +
      "list 可以随时查看当前列表。",
    promptSnippet: "amicrew_task：提案 / 更新任务列表（有生命周期，需审批）",
    parameters: TASK_TOOL_PARAMS as never,
    async execute(_toolCallId: string, params: unknown) {
      const args = (params ?? {}) as Record<string, unknown>;
      const action = readString(args.action);
      if (!action || !(ACTION_LIST as readonly string[]).includes(action)) {
        return errorResult(`action 必须是以下之一：${ACTION_LIST.join(" / ")}`);
      }

      try {
        switch (action) {
          case "list":
            return okResult(handleList(opts));
          case "propose":
            return okResult(handlePropose(opts, args));
          case "update":
            return okResult(handleUpdate(opts, args));
          case "reject":
            return okResult(handleReject(opts, args));
          default:
            return errorResult(`未知 action：${action}`);
        }
      } catch (err) {
        return errorResult(errText(err));
      }
    },
  };
}

// ── 动作实现 ────────────────────────────────────────────────────────────

function handleList(opts: TaskToolOptions) {
  const items = opts.service.list(opts.botId);
  return {
    ok: true,
    counts: {
      proposed: items.filter((t) => t.status === "proposed").length,
      approved: items.filter((t) => t.status === "approved").length,
      running: items.filter((t) => t.status === "running").length,
      done: items.filter((t) => t.status === "done").length,
      failed: items.filter((t) => t.status === "failed").length,
    },
    tasks: items.map(view),
  };
}

function handlePropose(opts: TaskToolOptions, args: Record<string, unknown>) {
  const description = readString(args.description);
  if (!description) return { ok: false, error: "propose 需要 description（任务描述）" };

  const priorityRaw = readString(args.priority);
  if (priorityRaw !== undefined && !isPriority(priorityRaw)) {
    return { ok: false, error: `未知优先级：${priorityRaw}` };
  }
  const currentSource = opts.getCurrentSource();
  // 来源看「谁要的」：用户（含飞书发过来）在对话里让 Bot 拆解 → user；
  // 其余（定时任务 / 派发 / 留言 / 子任务）→ bot。审批与否只由这个来源决定，
  // 不看回合类型（见 service.propose）。
  const source: TaskSource = isUserTurn(currentSource)
    ? { kind: "user", byBot: true }
    : { kind: "bot" };

  const task = opts.service.propose(opts.botId, {
    description,
    reason: readString(args.reason),
    priority: priorityRaw as TaskPriority | undefined,
    source,
  });

  return {
    ok: true,
    task: view(task),
    hint:
      task.status === "proposed"
        ? "已提交为待审批提案，用户同意后才会执行。不要声称已经开始做。"
        : "已入队，会在任务 runner 下一次触发时执行。",
  };
}

function handleUpdate(opts: TaskToolOptions, args: Record<string, unknown>) {
  const taskId = readString(args.taskId);
  if (!taskId) return { ok: false, error: "update 需要 taskId" };
  const task = opts.service.get(opts.botId, taskId);
  if (!task) return { ok: false, error: `任务不存在：${taskId}` };

  const status = readString(args.status);
  const note = readString(args.note);
  const description =
    typeof args.description === "string" ? args.description : undefined;
  const reason = typeof args.reason === "string" ? args.reason : undefined;
  const priority = readString(args.priority);

  // 护栏①：只能改自己提的（用户亲手建的任务不能改内容）。
  // `source.kind === "user"` 但 `byBot` = 用户在对话里让 Bot 拆的 —— 正文是 Bot 写的，放行。
  // 唯一例外：任务 runner 执行用户建的任务时，提示词要求 Bot 自己回报结果 ——
  // 此时（running）允许写 done / failed + note，但仍不允许改内容。
  if (task.source.kind === "user" && task.source.byBot !== true) {
    const reportingResult =
      task.status === "running" &&
      (status === "done" || status === "failed") &&
      description === undefined &&
      reason === undefined &&
      priority === undefined;
    if (!reportingResult) {
      return {
        ok: false,
        error:
          "这条任务是用户建的，Bot 只能回报执行结果（执行中 → done / failed），不能改内容；要调整请让用户改。",
      };
    }
  }
  // 护栏②：只能改未终结的任务。
  if (task.status !== "proposed" && task.status !== "approved" && task.status !== "running") {
    return { ok: false, error: `任务处于 ${task.status}，不能再更新。` };
  }

  // 护栏③：status 只接受 done / failed —— 不允许把 running 改回 approved。
  if (status !== undefined && status !== "done" && status !== "failed") {
    return { ok: false, error: "status 只接受 done / failed。" };
  }

  let saved: BotTask = task;
  if (description !== undefined || reason !== undefined || priority !== undefined) {
    if (priority !== undefined && !isPriority(priority)) {
      return { ok: false, error: `未知优先级：${priority}` };
    }
    saved = opts.service.updateFields(opts.botId, taskId, {
      ...(description !== undefined ? { description } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(priority !== undefined ? { priority: priority as TaskPriority } : {}),
    });
  }
  if (status !== undefined) {
    saved = opts.service.reportStatus(opts.botId, taskId, status, note);
  }
  return { ok: true, task: view(saved) };
}

function handleReject(opts: TaskToolOptions, args: Record<string, unknown>) {
  const taskId = readString(args.taskId);
  if (!taskId) return { ok: false, error: "reject 需要 taskId" };
  const task = opts.service.get(opts.botId, taskId);
  if (!task) return { ok: false, error: `任务不存在：${taskId}` };
  // 护栏：只能撤回自己提的、且还在待审批的（不能撤回用户建的任务）。
  if (task.source.kind === "user") {
    return { ok: false, error: "这条任务是用户建的，Bot 不能撤回。" };
  }
  if (task.status !== "proposed") {
    return { ok: false, error: `任务处于 ${task.status}，只有待审批的提案可以撤回。` };
  }
  const saved = opts.service.decide(
    opts.botId,
    taskId,
    false,
    readString(args.reason) ?? "撤回",
  );
  return { ok: true, task: view(saved) };
}

// ── 辅助 ────────────────────────────────────────────────────────────────

/** 这个回合是不是用户回合（用户在界面上说 / 在飞书上说）。 */
function isUserTurn(source: MessageSource | undefined): boolean {
  return source?.kind === "user" || source?.kind === "channel";
}

function view(task: BotTask) {
  return {
    id: task.id,
    description: task.description,
    reason: task.reason,
    status: task.status,
    priority: task.priority,
    source: task.source,
    attempts: task.attempts,
    lastError: task.lastError,
    note: task.note,
    proposedAt: task.proposedAt,
    finishedAt: task.finishedAt,
  };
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
