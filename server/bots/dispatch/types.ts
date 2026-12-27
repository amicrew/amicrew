/**
 * Bot 编排 —— 类型与限额。
 *
 * 协议侧（camelCase）的 `BotDispatch` / `BotDispatchStatus` 见
 * `server/protocol/types.ts`；这里放**服务内部**的类型与限额。
 */
import type { MessageSource } from "../../protocol/types.ts";

/** 提交回合所需的最小能力（TurnScheduler 已符合）。 */
export interface DispatchTurnSubmitter {
  submit(
    origin: "ui" | "channel" | "cron" | "bot",
    input: {
      botId: string;
      text: string;
      source: MessageSource;
      platformEventId?: string;
    },
    opts?: { delivery?: { botId: string; chatId: string; channelId?: string; replyTo?: string } },
  ): Promise<{ messageId: string; turnId: string; queued: boolean }>;
}

/** 解析某 Bot 当前的会话（回投主 Bot 时的投递目标）。 */
export type ChatResolver = (botId: string) => { channelId: string; chatId: string } | undefined;

/** 往某 Bot 主会话追加一条留言（不触发回合）。 */
export type DispatchNoteNotifier = (
  botId: string,
  input: { text: string; source: MessageSource },
) => Promise<{ botId: string; messageId: string }>;

/** 运行时状态（status 动作要展示「正在跑 / 排队的回合」）。 */
export type RuntimeStateView = {
  runningTurnId?: string;
  queueLength: number;
};

/** 创建 Bot 的入参（工具入口）。 */
export type CreateBotInput = {
  name: string;
  description?: string;
  /** Bot 提示词：写进 `bots/<id>/AGENT.md`（不是 bot.json 字段）。 */
  botPrompt?: string;
  /** 头像预设 id（内置小角色，见 bots/avatars.ts）；不给 = 名称首字头像 */
  avatar?: string;
  tag?: string;
  workspacePath?: string;
  modelId?: string;
  thinkingLevel?: string;
};

/** 护栏限额（决策 D6）。 */
/** Bot 总数上限。 */
export const MAX_BOTS = 16;
/** 同时在跑的派发数上限。 */
export const MAX_CONCURRENT_DISPATCHES = 4;
/** 派发指令长度上限（字符）。 */
export const MAX_PROMPT_LENGTH = 8000;
/** 结果正文截断长度。 */
export const MAX_ANSWER_LENGTH = 8000;
/** 摘要长度。 */
export const SUMMARY_MAX = 200;
