/**
 * 记忆工具 —— `amicrew_memory`。
 *
 * 模型**只能**通过它读写记忆：路径拼接、两区预算、7 天窗口、提取游标全是确定性逻辑，
 * 交给模型必然出错（它看不到 botId，也数不准字数）。默认工作目录不是记忆目录，
 * 所以模型永远不需要知道 `~/.amicrew` 的布局。
 *
 * 注册范围：**所有 Bot 都注册**（与 `amicrew_message` 同款）。
 *
 * 动作语义（不能混）：
 *   brief  看记忆现值 + 还有哪些日子的对话没被复盘（每日复盘由程序自动跑，平时用不上）
 *   summary 写当日主线摘要（落 `sessions/<date>.summary.txt` + 近期区一天一条）
 *   write  整份重写（必须带两区标题）或单区替换（传 zone）
 *   append 追加条目到某个区（没写日期就补今天）
 *   remove 删掉某个区的第 N 条
 *   read   读原文 + 各区字数（「你还记得什么」）
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { MemoryService } from "./service.ts";
import type { MemoryZone } from "./store.ts";

export type MemoryToolOptions = {
  botId: string;
  service: MemoryService;
};

const ACTION_LIST = ["brief", "summary", "write", "append", "remove", "read"] as const;
const ZONE_LIST: readonly MemoryZone[] = ["long", "recent"];

const MEMORY_TOOL_PARAMS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [...ACTION_LIST],
      description:
        "brief=读记忆现值 + 待整理的对话 txt（不改文件）；" +
        "summary=写当日主线摘要（date + text；落 sessions/<date>.summary.txt 并进近期区，一天一条）；" +
        "write=写记忆（省略 zone 为整份重写，必须含 `## 长期` / `## 近期` 两个标题）；" +
        "append=往某个区追加条目；remove=删某个区的第 N 条；read=读原文与各区字数",
    },
    zone: {
      type: "string",
      enum: [...ZONE_LIST],
      description:
        "区：long=长期（用户主动让记的决定/偏好吗，只由用户发起、只增不删，满了才淘汰）、" +
        "recent=近期（每天一条主线摘要，7 天自动滚出）。write 省略 = 整份重写；append / remove 必填。",
    },
    date: {
      type: "string",
      description: "summary 用：摘要所属日期 `YYYY-MM-DD`（取 brief 返回的 days[].date）。",
    },
    text: {
      type: "string",
      description:
        "正文。每条一行 `- [YYYY-MM-DD] 内容`（日期是这件事的发生日）。" +
        "write 省略 zone 时是整份 MEMORY.md；append 时可省略日期（自动补今天）。",
    },
    index: {
      type: "number",
      description: "remove 用：该区第几条（1-based，从 read 返回的 long / recent 列表数）。",
    },
    through: {
      type: "string",
      description:
        "write / append 用：本次整理到的日期（YYYY-MM-DD），必须是 brief 返回的 suggestThrough。" +
        "代码校验通过才推进提取游标；不传则不推进。",
    },
  },
  required: ["action"],
} as const;

export function createMemoryTool(opts: MemoryToolOptions): ToolDefinition {
  return {
    name: "amicrew_memory",
    label: "长期记忆",
    description:
      "读写本 Bot 的长期记忆（MEMORY.md，会注入每一轮系统提示词）。" +
      "每日复盘由程序自动跑（跨天第一条消息时），正常不需要你动手；" +
      "brief 返回记忆现值 + 未提取的对话 txt + suggestThrough；summary 写当日主线摘要（进近期区，一天一条）；" +
      "write 会校验两区预算（超了拒绝并回报各区字数）、清理近期区过期条目、写前备份。" +
      "用户说「记住这件事」时用 append（zone=long）。",
    promptSnippet: "amicrew_memory：读写长期记忆（brief / summary / write / append / remove / read）",
    parameters: MEMORY_TOOL_PARAMS as never,
    async execute(_toolCallId: string, params: unknown) {
      const args = (params ?? {}) as Record<string, unknown>;
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (!(ACTION_LIST as readonly string[]).includes(action)) {
        return errorResult(`action 必须是以下之一：${ACTION_LIST.join(" / ")}`);
      }
      const zone = readZone(args.zone);
      const text = typeof args.text === "string" ? args.text : undefined;
      const through = typeof args.through === "string" ? args.through.trim() : undefined;

      try {
        switch (action) {
          case "brief":
            return okResult({ ok: true, ...opts.service.brief(opts.botId) });
          case "read":
            return okResult({ ok: true, ...opts.service.read(opts.botId) });
          case "summary": {
            const date = typeof args.date === "string" ? args.date.trim() : "";
            if (!date) return errorResult("summary 需要 date（YYYY-MM-DD）");
            if (!text) return errorResult("summary 需要 text（一两句主线，≤200 字）");
            return okResult({
              ok: true,
              ...opts.service.summary(opts.botId, {
                date,
                text,
                ...(through ? { through } : {}),
              }),
            });
          }
          case "write": {
            if (!text) return errorResult("write 需要 text");
            return okResult({
              ok: true,
              ...opts.service.write(opts.botId, {
                text,
                ...(zone ? { zone } : {}),
                ...(through ? { through } : {}),
              }),
            });
          }
          case "append": {
            if (!text) return errorResult("append 需要 text");
            if (!zone) return errorResult("append 需要 zone（long / recent）");
            return okResult({
              ok: true,
              ...opts.service.append(opts.botId, {
                text,
                zone,
                ...(through ? { through } : {}),
              }),
            });
          }
          case "remove": {
            if (!zone) return errorResult("remove 需要 zone（long / recent）");
            const index = typeof args.index === "number" ? args.index : Number(args.index);
            if (!Number.isInteger(index)) return errorResult("remove 需要 index（1-based 序号）");
            return okResult({ ok: true, ...opts.service.remove(opts.botId, { zone, index }) });
          }
          default:
            return errorResult(`未知 action：${action}`);
        }
      } catch (err) {
        return errorResult(errText(err), errData(err));
      }
    },
  };
}

function readZone(value: unknown): MemoryZone | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim() as MemoryZone;
  return ZONE_LIST.includes(v) ? v : undefined;
}

function okResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

/**
 * 错误回给模型。
 *
 * 预算超限的 `data` 里带着各区字数与可读说明 —— **必须**把这些传回去，
 * 否则模型只看到一句「超预算」，它只能猜着删。
 */
function errorResult(message: string, data?: unknown) {
  const payload = data && typeof data === "object" ? (data as Record<string, unknown>) : undefined;
  const hint = typeof payload?.message === "string" ? payload.message : message;
  return {
    content: [{ type: "text" as const, text: `错误：${hint}` }],
    details: { ok: false, error: message, ...(payload ?? {}) },
    isError: true,
  };
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errData(err: unknown): unknown {
  const data = (err as { data?: unknown }).data;
  return data;
}
