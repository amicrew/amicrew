/**
 * 消息工具 —— `amicrew_message`：让 Bot **主动**往自己的渠道发一条消息。
 *
 * 与「回合结果投递」的区别：
 *   - 结果投递是**被动**的（用户说话 → 回合跑完 → 把答案回过去）；
 *   - 本工具是**主动**的（没有入站消息，Bot 自己决定说一句话）。
 *     Livia 那种「到点催学习进度」、派活后「先同步一句我开工了」都靠它。
 *
 * 权限：**所有 Bot 都注册**，没有主 / 普通之分 —— 发消息是保底交互能力，
 * 不涉及编排。能不能发出去只取决于「这个 Bot 配没配渠道」。
 *
 * 安全边界（关键）：
 *   出站目标被钉死在「本 Bot 的白名单用户」与「本 Bot 自己的会话」上。
 *   渠道本来就是单聊 + allowlist，出站若允许任意 chat_id，
 *   一次提示词注入就能把上下文发到陌生会话里 —— 这条不能放开。
 *
 * 两类目标（语义完全不同，不能混）：
 *   1. **渠道出站**（`ou_*` / `oc_*` / 缺省）—— 发到飞书，受上面的边界约束。
 *   2. **留言**（`to:"main"` / `to:"<botId>"`）—— 进某个 Bot 的**主会话**，
 *     不经过渠道、不触发回合，只是「往对话里贴一句话」。
 *     定时任务的独立会话想把结论甩回主对话靠它（`to:"main"`）。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { MessageSource, Usage } from "../protocol/types.ts";

/** 单条消息的长度上限（飞书单条文本上限 8000 字符）。 */
export const MAX_MESSAGE_TEXT_LENGTH = 8000;

/** 主动发送的输入。 */
export type SendMessageInput = {
  text: string;
  /** 目标：`ou_*`（本 Bot 白名单用户）或 `oc_*`（本 Bot 的会话）；缺省 = 最近会话。 */
  to?: string;
};

/** 主动发送的结果。 */
export type SendMessageResult = {
  channelId: string;
  /** 实际发到的目标（原样回显，便于排查）。 */
  target: string;
  targetKind: "chat" | "open_id";
  /** 是否用了「最近会话」兜底（即调用方没指定 to）。 */
  usedDefaultTarget: boolean;
  textLength: number;
};

/** 工具只依赖这一个方法 —— 测试注入假实现，不必连真实飞书。 */
export interface MessageSender {
  sendMessage(botId: string, input: SendMessageInput): Promise<SendMessageResult>;
}

/** 留言通道：往某个 Bot 的**主会话**追加一条消息（不触发回合）。 */
export interface NoteNotifier {
  notify(
    targetBotId: string,
    input: { text: string; source: MessageSource; usage?: Usage },
  ): Promise<{ botId: string; messageId: string }>;
}

export type MessageToolOptions = {
  /** 工具所属的 Bot。 */
  botId: string;
  /**
   * 工具所属 Bot 的名字。留言时快照进 `source.fromBotName` ——
   * 收件方重建 txt 原料时只有 source、没有名字表，不带名字就只能写 id。
   */
  botName?: string;
  sender: MessageSender;
  /** 留言通道。不传 = 不支持 `to:"main"` / `to:"<botId>"`。 */
  notes?: NoteNotifier;
  /**
   * 当前回合的来源。留言要把「这句话是哪个定时任务说的」带进主会话 ——
   * 否则主会话的模型看到一条无主语的话，只会当成用户插话。
   */
  getCurrentSource?: () => MessageSource | undefined;
};

/** `to` 里表示「本 Bot 主会话」的保留字。 */
const MAIN_TARGET = "main";

export function createMessageTool(opts: MessageToolOptions): ToolDefinition {
  return {
    name: "amicrew_message",
    label: "发送消息",
    description:
      "主动发一条消息。两类目标：" +
      "① 缺省 / ou_ 开头的用户 open_id / oc_ 开头的会话 id = 发到本 Bot 的飞书渠道；" +
      "② to:\"main\" = 追加到本 Bot 的主会话，to:\"<botId>\" = 追加到指定 Bot 的主会话" +
      "（留言只进对话、不触发回合，适合把后台任务的结论甩回主对话）。" +
      "飞书出站只允许本 Bot 白名单用户或本 Bot 会话；没配渠道时出站会失败。",
    promptSnippet: "amicrew_message：主动发条消息（发飞书 / 往来主会话留言）",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: `消息正文（支持 markdown；上限 ${MAX_MESSAGE_TEXT_LENGTH} 字符）`,
        },
        to: {
          type: "string",
          description:
            "发送目标（可选）：" +
            "\"main\" = 本 Bot 的主会话（留言，不触发回合）；" +
            "\"bot_xxx\" = 指定 Bot 的主会话（留言）；" +
            "ou_ 开头 = 白名单用户的 open_id；oc_ 开头 = 本 Bot 的会话 id；" +
            "缺省 = 本 Bot 最近一次入站所在的飞书会话。",
        },
      },
      required: ["text"],
    } as never,
    async execute(_toolCallId: string, params: unknown) {
      const args = (params ?? {}) as Record<string, unknown>;

      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!text) return errorResult("缺少参数 text（消息正文不能为空）");
      if (text.length > MAX_MESSAGE_TEXT_LENGTH) {
        return errorResult(
          `消息太长（${text.length} 字符，上限 ${MAX_MESSAGE_TEXT_LENGTH}）。请精简后重发。`,
        );
      }

      const to = typeof args.to === "string" ? args.to.trim() : "";

      // 留言目标：`main` = 本 Bot 主会话；`bot_xxx` = 指定 Bot 主会话。
      // 先于渠道分支判断 —— 否则 botId 会被渠道当成「无法识别的目标」拒掉。
      if (to === MAIN_TARGET || to.startsWith("bot_")) {
        return await deliverNote(to, text);
      }

      try {
        const result = await opts.sender.sendMessage(opts.botId, {
          text,
          ...(to ? { to } : {}),
        });
        return okResult({
          ok: true,
          channelId: result.channelId,
          target: result.target,
          targetKind: result.targetKind,
          usedDefaultTarget: result.usedDefaultTarget,
          textLength: result.textLength,
          note: "已发出（平台已受理，不代表对方已读）。",
        });
      } catch (err) {
        return errorResult(errText(err));
      }

      /** 留言：追加到某个 Bot 的主会话，不触发回合。 */
      async function deliverNote(target: string, noteText: string) {
        if (!opts.notes) {
          return errorResult(
            "当前运行时未接入留言通道（不支持 to:\"main\" / to:\"<botId>\"）",
          );
        }
        const current = opts.getCurrentSource?.();
        // 派发来的回合：结果由系统自动回投给派发方，再留言就是同一句话出现两遍
        // （而且 to:"main" 会落进自己的主会话 —— 看起来像 Bot 自己重复回复）。
        if (current?.kind === "bot" && current.role === "dispatch") {
          return errorResult(
            "这是别的 Bot 派来的任务：把结果作为最终答复写出来即可，系统会自动回投给派发方；不需要再调 amicrew_message 留言。",
          );
        }
        const targetBotId = target === MAIN_TARGET ? opts.botId : target;
        const source = noteSource(opts.botId, opts.botName, current);
        try {
          const result = await opts.notes.notify(targetBotId, { text: noteText, source });
          return okResult({
            ok: true,
            kind: "note",
            targetBotId: result.botId,
            messageId: result.messageId,
            textLength: noteText.length,
            note: "已留言（进对方对话上下文，不触发回合）。",
          });
        } catch (err) {
          return errorResult(errText(err));
        }
      }
    },
  } as ToolDefinition;
}

/**
 * 拼留言的来源标注。
 *
 * 定时任务的独立会话留言时带上任务身份 —— 主会话里能直接看出
 * 「这句话是「每日构建巡检」说的」，而不是一条来历不明的话。
 */
function noteSource(
  fromBotId: string,
  fromBotName: string | undefined,
  current: MessageSource | undefined,
): MessageSource {
  const named = fromBotName ? { fromBotName } : {};
  if (current?.kind === "cron") {
    return { kind: "note", fromBotId, ...named, taskId: current.taskId, taskName: current.taskName };
  }
  return { kind: "note", fromBotId, ...named };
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
