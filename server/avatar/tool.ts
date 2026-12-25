/**
 * 分身工具 —— `amicrew_avatar`。
 *
 * 单一工具 + `action` 枚举（与 amicrew_bot / amicrew_cron 同款）：
 *   spawn：开一个分身任务（独立上下文，跑完结果直接贴回本会话）
 *   list ：看最近的分身记录
 *   stop ：打断正在跑的分身
 *
 * 护栏：分身自己的回合里不能再开分身（深度 1）；并发上限 4；task ≤ 8000 字。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { MessageSource } from "../protocol/types.ts";
import { AvatarService } from "./service.ts";

export type AvatarToolOptions = {
  botId: string;
  service: AvatarService;
  /** 当前回合的来源（判递归用）。 */
  getCurrentSource: () => MessageSource | undefined;
};

const ACTIONS = ["spawn", "list", "stop"] as const;

const AVATAR_TOOL_PARAMS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [...ACTIONS],
      description: "spawn=开一个分身任务；list=看最近的分身记录；stop=打断正在跑的分身",
    },
    task: {
      type: "string",
      description:
        "spawn 必填：做什么、在哪做、检查什么、交付什么结论。" +
        "分身的上下文是全新的（看不到本对话的历史），背景要写全。",
    },
    title: {
      type: "string",
      description: "spawn 可选：一行标题（列表展示用）",
    },
    avatarId: {
      type: "string",
      description: "stop 必填：分身 id（spawn 的返回里有）",
    },
  },
  required: ["action"],
} as const;

export function createAvatarTool(opts: AvatarToolOptions): ToolDefinition {
  return {
    name: "amicrew_avatar",
    label: "分身",
    description:
      "开一个分身任务：同一个我（同一份提示词 / 技能 / 工作目录）在**独立的上下文**里并发跑，" +
      "不占主对话、不用等它。跑完结果会**直接贴回本会话**（以你的名义，不触发回合）。\n" +
      "什么时候用：\n" +
      "1) 耗时任务（预计 1 分钟以上 —— 大量搜索 / 读写 / 构建 / 调研）：开个分身去做，主会话不必干等；\n" +
      "2) 复杂任务：拆成几个互不依赖的子任务，分别开分身**并行**做，最后你来汇总。\n" +
      "开了之后先简短告诉用户「已开启分身任务，完成后会直接贴在这里」，然后结束本回合 —— " +
      "结果会自己出现在对话里，不需要你再开一轮复述。\n" +
      "注意：分身的上下文是全新的 —— task 里要把背景写全（做什么、在哪做、交付什么）。",
    promptSnippet: "amicrew_avatar：开分身任务（独立上下文的并发执行线，跑完结果直接贴回；耗时任务或可并行的子任务用它）",
    parameters: AVATAR_TOOL_PARAMS as never,
    async execute(_toolCallId: string, params: unknown) {
      const args = (params ?? {}) as Record<string, unknown>;
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (!(ACTIONS as readonly string[]).includes(action)) {
        return errorResult(`action 必须是以下之一：${ACTIONS.join(" / ")}`);
      }

      // 护栏：分身自己的回合里不能再开分身（深度 1）。
      const source = opts.getCurrentSource();
      if (source?.kind === "avatar" && source.role === "task" && action === "spawn") {
        return errorResult(
          "这是分身任务自己的回合，不能再开分身（深度 1）。直接把任务做完返回结果即可。",
        );
      }

      try {
        if (action === "spawn") {
          const task = typeof args.task === "string" ? args.task : "";
          if (!task.trim()) return errorResult("spawn 需要 task");
          const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
          const avatar = await opts.service.spawn(opts.botId, {
            task,
            ...(title ? { title } : {}),
          });
          return okResult({
            ok: true,
            avatarId: avatar.id,
            status: avatar.status,
            title: avatar.title,
            note:
              "已开启分身任务。请先简短回复用户「已开启分身任务，完成后会直接贴在这里」，然后结束本回合；" +
              "结果会自己贴回本会话，不需要你再汇报。",
          });
        }
        if (action === "list") {
          const avatars = opts.service.list(opts.botId, { limit: 10 });
          return okResult({
            ok: true,
            count: avatars.length,
            avatars: avatars.map((a) => ({
              avatarId: a.id,
              title: a.title,
              status: a.status,
              startedAt: a.startedAt,
              durationMs: a.durationMs,
              summary: a.summary,
            })),
          });
        }
        const avatarId = typeof args.avatarId === "string" ? args.avatarId.trim() : "";
        if (!avatarId) return errorResult("stop 需要 avatarId");
        const out = await opts.service.abort(opts.botId, avatarId);
        return okResult({ ok: true, avatarId, aborted: out.aborted });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  } as ToolDefinition;
}

function okResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
    details: { ok: false, error: message },
  };
}
