/**
 * 自更新工具 —— `amicrew_selfupdate`。
 *
 * 给 Amy 用的「发布」入口：改完代码、验证通过之后调它，
 * 它负责合并分支、写重启请求、优雅退出，让新代码生效。
 *
 * 三条护栏：
 *   ① **只有主 bot 注册这个工具**（在 `botRuntime.ts` 里按 `bot.isPrimary` 判断）
 *      —— 重启会中断所有会话，这是主 bot 的专属能力。
 *   ② **定时任务触发的回合里禁止**（与 `amicrew_cron` 同款护栏）
 *      —— 免得「定时 → 模型 → 改代码 → 重启」意外发生。
 *   ③ **验证不过就不重启**（闸门在 `SelfUpdateService` 里）
 *      —— 自我改进 + 没有验证 = 自我破坏。
 *
 * 工具**不返回「已重启」** —— 它返回的是「已受理，重启排在当前回合之后」：
 * 重启会打断回合，所以要让模型先把话说完。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { MessageSource } from "../protocol/types.ts";
import type { SelfUpdateService } from "./service.ts";

export type SelfUpdateToolOptions = {
  /** 工具所属的 Bot（工具是每 Bot 注册一份的） */
  botId: string;
  service: SelfUpdateService;
  /** 当前回合的来源（判 cron 护栏） */
  getCurrentSource?: () => MessageSource | undefined;
};

const ACTION_LIST = ["restart", "status"] as const;

const SELF_UPDATE_TOOL_PARAMS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [...ACTION_LIST],
      description:
        "restart=验证并重启使改动生效（默认）；status=只查当前分支/脏工作区/待生效请求，不改任何东西",
    },
    reason: {
      type: "string",
      description:
        "restart 必填：这次改了什么（一句话）。重启后你自己会收到这条说明，用来向用户汇报",
    },
    branch: {
      type: "string",
      description: "改动所在分支（默认取当前分支）。改动必须在独立分支上，不能直接在发布分支改",
    },
    merge: {
      type: "boolean",
      description: "是否把改动快进合并到发布分支（默认 true）。false = 只按当前分支重启",
    },
    note: {
      type: "string",
      description: "重启后要接着对用户说的话（可选），重启完成后你会收到它",
    },
  },
  required: ["action"],
} as const;

export function createSelfUpdateTool(opts: SelfUpdateToolOptions): ToolDefinition {
  return {
    name: "amicrew_selfupdate",
    label: "自更新",
    description:
      "发布自己的改动：验证（单元测试 + 服务端类型检查 + 前端类型检查 + 前端构建，约 20 秒）" +
      "通过后合并到发布分支并重启服务，让新代码生效。只有主 bot 有这个工具。" +
      "前置条件：① 改动在独立分支上；② 改动已提交（工作区不能有未提交内容）；" +
      `③ 代码仓库在 ${opts.service.cwd}。` +
      (opts.service.npmMode
        ? "⚠ 当前是 npm 安装形态（没有 git 仓库）：restart 会把 amicrew@latest 装到安装目录然后重启，不跑验证、不看分支。"
        : "") +
      "调用后服务会在本回合结束时重启 —— 你会收到一条重启通知，再向用户汇报结果。" +
      "验证不通过时不会重启，返回值里是失败步骤的输出。",
    promptSnippet: "amicrew_selfupdate：验证并重启，让自己的代码改动生效",
    parameters: SELF_UPDATE_TOOL_PARAMS as never,
    async execute(_toolCallId: string, params: unknown) {
      const args = (params ?? {}) as Record<string, unknown>;
      const action = readString(args.action) ?? "restart";
      if (!(ACTION_LIST as readonly string[]).includes(action)) {
        return errorResult(`action 必须是以下之一：${ACTION_LIST.join(" / ")}`);
      }

      // 护栏：定时任务触发的回合里不许自我更新
      const source = opts.getCurrentSource?.();
      if (source?.kind === "cron") {
        return errorResult(
          "定时任务触发的回合里不允许自更新（重启会打断所有会话）。请在对话里直接提出。",
        );
      }

      try {
        if (action === "status") {
          return okResult(opts.service.status());
        }
        const reason = readString(args.reason);
        if (!reason) {
          return errorResult("restart 必须给出 reason（这次改了什么）");
        }
        const result = await opts.service.requestRestart({
          botId: opts.botId,
          reason,
          ...(readString(args.branch) ? { branch: readString(args.branch)! } : {}),
          ...(typeof args.merge === "boolean" ? { merge: args.merge } : {}),
          ...(readString(args.note) ? { note: readString(args.note)! } : {}),
        });
        if (!result.ok) {
          return errorResult(result.error ?? "自更新失败");
        }
        return okResult({
          ok: true,
          scheduled: true,
          message:
            "验证已通过，改动已提交，重启已排在本次回合结束之后。" +
            "请现在告诉用户「改动已完成，服务即将重启」，然后结束本回合；" +
            "重启完成后你会收到一条系统通知，那时再向用户汇报验证结果与改动内容。",
          branch: result.branch,
          commit: result.commit,
          changedFiles: result.changedFiles,
          gate: result.gate
            ? {
                ok: result.gate.ok,
                durationMs: result.gate.duration_ms,
                steps: result.gate.steps.map((s) => ({
                  name: s.name,
                  ok: s.ok,
                  durationMs: s.duration_ms,
                })),
              }
            : undefined,
        });
      } catch (err) {
        return errorResult(errText(err));
      }
    },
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
  return err instanceof Error ? err.message : String(err);
}
