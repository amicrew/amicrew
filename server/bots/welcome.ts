/**
 * 首次安装的欢迎词 —— 主 Bot 建出来的那一刻，先替它说一句话。
 *
 * 为什么是「写一条回合壳」而不是「让模型说」：首次安装时**还没有模型凭证**，
 * 任何一次真实回合都会失败。所以这句话是静态落盘的：
 *
 *   - 落成 `amicrew.turn`（custom entry）→ 只给 UI 看，**不进 LLM 上下文**。
 *     也就不会让会话的第一条消息变成 assistant —— 有些 provider 要求
 *     首条必须是 user，那会让用户的第一轮直接报错。
 *   - 由 pi 的 `SessionManager` 生成 header / entry id / parentId，
 *     我们只负责把文件写出去（见下面「为什么得自己写」）。
 *
 * 为什么得自己写文件：pi 的 `SessionManager` 有个闸门 ——
 * 会话里没有 user / assistant 消息就不落盘（`_hasConversation()`），
 * 纯 custom entry 永远停在内存里。这里在追加完之后把 header + entries 一次性写出，
 * 之后 pi 打开这个文件时一切照常（`flushed = true`，后续正常追加）。
 */
import fs from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ensureDir, paths } from "../paths.ts";
import { shortId, now } from "../protocol/ids.ts";
import { AMICREW_TURN_CUSTOM_TYPE } from "../storage/amicrewTypes.ts";
import type { Turn } from "../protocol/types.ts";

/** 欢迎词正文（语气轻松热情；不提名字 —— 用户随时可以给主 Bot 改名）。 */
export const WELCOME_TEXT = "你好呀，我是你的智能伙伴～ 先完成模型配置，然后我们来认识一下吧！";

/**
 * 给主 Bot 的首条会话种一条「欢迎回合」。
 *
 * @returns 是否真的写了（会话文件已存在 = 不重复种，返回 false）。
 */
export function seedWelcomeTurn(bot: { id: string; workspacePath: string }, sessionId: string): boolean {
  const dir = paths.sessionsDir(bot.id);
  ensureDir(dir);
  // 已有会话文件 → 不碰（幂等；也避免把欢迎词塞进用户已经在聊的会话）
  if (paths.findSessionFileIn(dir, sessionId)) return false;

  const at = now();
  const turn: Turn = {
    id: shortId("turn"),
    botId: bot.id,
    sessionId,
    // 没有用户输入 —— 留空串（读侧按 id 找输入消息，找不到就不显示）
    inputMessageId: "",
    status: "completed",
    answer: WELCOME_TEXT,
    createdAt: at,
    startedAt: at,
    endedAt: at,
    durationMs: 0,
  };

  const sm = SessionManager.create(bot.workspacePath, dir, { id: sessionId });
  sm.appendCustomEntry(AMICREW_TURN_CUSTOM_TYPE, turn);

  // pi 的落盘闸门：没有 user / assistant 消息就不写文件 —— 这里替它写。
  const file = sm.getSessionFile();
  if (!file) return false;
  const header = sm.getHeader();
  const lines = [...(header ? [header] : []), ...sm.getEntries()].map(
    (entry) => `${JSON.stringify(entry)}\n`,
  );
  // wx = 已存在就报错而不是覆盖（上面刚查过不存在，这里只是最后一道保险）
  fs.writeFileSync(file, lines.join(""), { flag: "wx" });
  return true;
}
