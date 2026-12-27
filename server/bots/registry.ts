/**
 * Bot CRUD —— `~/.amicrew/bots/{botId}/bot.json`。
 *
 * 落盘字段 snake_case（对齐项目数据库约定 id / created_at / modified_at / is_del），
 * 对外协议字段用 camelCase。
 *
 * 主 Bot（bot_chief）不可删除：协议 `PRIMARY_BOT_IMMUTABLE`。
 *
 * 老安装的主 Bot id 是 `amy` —— 启动时会迁到 `bot_chief`，见 `migratePrimaryId.ts`。
 */
import fs from "node:fs";
import path from "node:path";
import { paths, readJsonFile, writeJsonFile, ensureDir } from "../paths.ts";
import { ProtocolError } from "../protocol/errors.ts";
import { shortId, now } from "../protocol/ids.ts";
import type { Bot, BotStatus, ChannelState, ThinkingLevel } from "../protocol/types.ts";
import { DEFAULT_AVATAR_ID } from "./avatars.ts";
import { ensurePrimaryBotPrompt } from "../prompts/store.ts";
import { ensurePrimarySkills } from "../skills/templates.ts";
import type { MemoryBudgetFile } from "../memory/budget.ts";

/** 主 Bot 的固定 id。 */
export const PRIMARY_BOT_ID = "bot_chief";

/** 落盘结构。 */
type BotFile = {
  id: string;
  name: string;
  /** 头像预设 id（见 bots/avatars.ts）；缺省 = 用名称首字 */
  avatar?: string;
  tag?: string;
  /** 一句话职责描述（与 tag 一样不转 snake_case） */
  description?: string;
  is_primary: boolean;
  workspace_path: string;
  model_id?: string;
  thinking_level?: ThinkingLevel;
  skill_ids: string[];
  mcp_ids: string[];
  /** v1：每 Bot 一条会话 */
  session_id?: string;
  cron_task_ids: string[];
  /** 配过的渠道（每个平台一条；凭证在同目录的 `<platform>.json`） */
  channels?: { platform: string; enabled: boolean; state: ChannelState }[];
  /** 渠道消息来源标注前缀，默认 `[<平台名> · {sender}]`；置空则关闭标注 */
  channel_source_label?: string;
  /** 记忆预算（不在协议 Bot 里，见 memory/budget.ts） */
  memory?: MemoryBudgetFile;
  status: BotStatus;
  last_input_at?: number;
  last_duration_ms?: number;
  last_prompt_preview?: string;
  created_at: number;
  modified_at: number;
  /** 软删除 */
  is_del: boolean;
};

/**
 * 生成落盘结构。
 *
 * `opts.createdAt` 用于保留原始创建时间（patch 不应改）。
 * `opts.channelSourceLabel` 用于保留/更新来源标注格式（不在协议 Bot 字段里）。
 */
function toFile(
  bot: Bot,
  opts: {
    createdAt?: number;
    channelSourceLabel?: string;
    memory?: MemoryBudgetFile;
  } = {},
): BotFile {
  const base: BotFile = {
    id: bot.id,
    name: bot.name,
    is_primary: bot.isPrimary,
    workspace_path: bot.workspacePath,
    skill_ids: bot.skillIds,
    mcp_ids: bot.mcpIds,
    cron_task_ids: bot.cronTaskIds,
    status: bot.status,
    created_at: opts.createdAt ?? now(),
    modified_at: now(),
    is_del: false,
  };
  if (bot.sessionId !== undefined) base.session_id = bot.sessionId;
  if (bot.avatar !== undefined) base.avatar = bot.avatar;
  if (bot.tag !== undefined) base.tag = bot.tag;
  if (bot.description !== undefined) base.description = bot.description;
  if (bot.modelId !== undefined) base.model_id = bot.modelId;
  if (bot.thinkingLevel !== undefined) base.thinking_level = bot.thinkingLevel;
  if (bot.channels !== undefined) base.channels = bot.channels;
  if (bot.lastInputAt !== undefined) base.last_input_at = bot.lastInputAt;
  if (bot.lastDurationMs !== undefined) base.last_duration_ms = bot.lastDurationMs;
  if (bot.lastPromptPreview !== undefined) base.last_prompt_preview = bot.lastPromptPreview;
  if (opts.channelSourceLabel !== undefined) base.channel_source_label = opts.channelSourceLabel;
  else if (bot.channelSourceLabel !== undefined) base.channel_source_label = bot.channelSourceLabel;
  if (opts.memory !== undefined) base.memory = opts.memory;
  return base;
}

function fromFile(f: BotFile): Bot {
  const bot: Bot = {
    id: f.id,
    name: f.name,
    isPrimary: f.is_primary,
    workspacePath: f.workspace_path,
    skillIds: f.skill_ids ?? [],
    mcpIds: f.mcp_ids ?? [],
    cronTaskIds: f.cron_task_ids ?? [],
    status: f.status ?? "idle",
  };
  if (f.session_id !== undefined) bot.sessionId = f.session_id;
  if (f.avatar !== undefined) bot.avatar = f.avatar;
  if (f.tag !== undefined) bot.tag = f.tag;
  if (f.description !== undefined) bot.description = f.description;
  if (f.model_id !== undefined) bot.modelId = f.model_id;
  if (f.thinking_level !== undefined) bot.thinkingLevel = f.thinking_level;
  if (f.channels !== undefined) bot.channels = f.channels;
  if (f.last_input_at !== undefined) bot.lastInputAt = f.last_input_at;
  if (f.last_duration_ms !== undefined) bot.lastDurationMs = f.last_duration_ms;
  if (f.last_prompt_preview !== undefined) bot.lastPromptPreview = f.last_prompt_preview;
  if (f.channel_source_label !== undefined) bot.channelSourceLabel = f.channel_source_label;
  return bot;
}

export type BotPatch = Partial<
  Pick<
    Bot,
    | "name"
    | "avatar"
    | "tag"
    | "description"
    | "workspacePath"
    | "modelId"
    | "thinkingLevel"
    | "status"
    | "lastInputAt"
    | "lastDurationMs"
    | "lastPromptPreview"
    | "sessionId"
    | "channels"
    | "channelSourceLabel"
    | "cronTaskIds"
    | "skillIds"
    | "mcpIds"
  >
>;

/** 额外落盘但不在协议 Bot 里的字段（如来源标注格式）。 */
export type BotExtra = {
  channelSourceLabel?: string;
  /** 记忆预算（每次现读；不缓存 —— 改完下一回合生效，见 memory/budget.ts） */
  memory?: MemoryBudgetFile;
};

export class BotRegistry {
  /** 列出所有未删除的 Bot。 */
  list(): Bot[] {
    const dir = paths.botsDir;
    if (!fs.existsSync(dir)) return [];
    const out: Bot[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = readJsonFile<BotFile>(paths.botConfigFile(entry.name));
      if (!file || file.is_del) continue;
      out.push(fromFile(file));
    }
    out.sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.id.localeCompare(b.id);
    });
    return out;
  }

  /** 取单个 Bot；不存在或已软删抛 NOT_FOUND。 */
  get(botId: string): Bot {
    const file = readJsonFile<BotFile>(paths.botConfigFile(botId));
    if (!file || file.is_del) {
      throw new ProtocolError("NOT_FOUND", `Bot not found: ${botId}`, { botId });
    }
    return fromFile(file);
  }

  /** 存在则返回，不存在抛 NOT_FOUND。 */
  tryGet(botId: string): Bot | undefined {
    const file = readJsonFile<BotFile>(paths.botConfigFile(botId));
    if (!file || file.is_del) return undefined;
    return fromFile(file);
  }

  /** 创建 Bot。 */
  create(input: {
    name: string;
    /**
     * 工作目录；缺省 = 该 Bot 自己的 `bots/<id>/workspace`（自动创建）。
     *
     * 显式给的目录**不**在这里创建 —— 由调用方决定是校验存在（UI / 工具）还是照用。
     */
    workspacePath?: string;
    avatar?: string;
    tag?: string;
    description?: string;
    modelId?: string;
    thinkingLevel?: ThinkingLevel;
    id?: string;
  }): Bot {
    const botId = input.id ?? shortId("bot");
    if (fs.existsSync(paths.botConfigFile(botId))) {
      throw new ProtocolError("CONFLICT", `Bot already exists: ${botId}`, { botId });
    }
    const workspacePath = input.workspacePath?.trim() || paths.botWorkspaceDir(botId);
    const bot: Bot = {
      id: botId,
      name: input.name,
      isPrimary: false,
      workspacePath,
      skillIds: [],
      mcpIds: [],
      cronTaskIds: [],
      status: "idle",
    };
    if (input.avatar !== undefined && input.avatar !== "") bot.avatar = input.avatar;
    if (input.tag !== undefined && input.tag !== "") bot.tag = input.tag;
    if (input.description !== undefined && input.description !== "") {
      bot.description = input.description;
    }
    if (input.modelId !== undefined) bot.modelId = input.modelId;
    if (input.thinkingLevel !== undefined) bot.thinkingLevel = input.thinkingLevel;

    ensureDir(paths.botDir(botId));
    ensureDir(paths.sessionsDir(botId));
    ensureDir(paths.botSkillsDir(botId));
    // 默认工作目录建出来（会话与工具的 cwd）；显式指定的目录由调用方负责
    if (!input.workspacePath?.trim()) ensureDir(workspacePath);
    writeJsonFile(paths.botConfigFile(botId), toFile(bot));
    return bot;
  }

  /** 更新 Bot（patch 语义）。 */
  update(botId: string, patch: BotPatch, extra: BotExtra = {}): Bot {
    const file = readJsonFile<BotFile>(paths.botConfigFile(botId));
    if (!file || file.is_del) {
      throw new ProtocolError("NOT_FOUND", `Bot not found: ${botId}`, { botId });
    }
    const current = fromFile(file);
    const next: Bot = { ...current };
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.sessionId !== undefined) next.sessionId = patch.sessionId;
    // 空串 = 清掉头像，回到「名称首字」兜底（toFile 只写有值的字段，故此处删掉即可）
    if (patch.avatar !== undefined) {
      if (patch.avatar === "") delete next.avatar;
      else next.avatar = patch.avatar;
    }
    // 空串 = 清掉标签 / 描述（toFile 只写有值的字段，故此处删掉即可）
    if (patch.tag !== undefined) {
      if (patch.tag === "") delete next.tag;
      else next.tag = patch.tag;
    }
    if (patch.description !== undefined) {
      if (patch.description === "") delete next.description;
      else next.description = patch.description;
    }
    if (patch.workspacePath !== undefined) next.workspacePath = patch.workspacePath;
    // 空串 = 回到默认工作目录（界面上清空输入框即恢复默认）
    if (next.workspacePath === "") {
      next.workspacePath = paths.botWorkspaceDir(botId);
      ensureDir(next.workspacePath);
    }
    if (patch.modelId !== undefined) next.modelId = patch.modelId;
    if (patch.thinkingLevel !== undefined) next.thinkingLevel = patch.thinkingLevel;
    if (patch.status !== undefined) next.status = patch.status;
    if (patch.lastInputAt !== undefined) next.lastInputAt = patch.lastInputAt;
    if (patch.lastDurationMs !== undefined) next.lastDurationMs = patch.lastDurationMs;
    if (patch.lastPromptPreview !== undefined) next.lastPromptPreview = patch.lastPromptPreview;
    if (patch.channels !== undefined) next.channels = patch.channels;
    if (patch.channelSourceLabel !== undefined) next.channelSourceLabel = patch.channelSourceLabel;
    if (patch.cronTaskIds !== undefined) next.cronTaskIds = patch.cronTaskIds;
    if (patch.skillIds !== undefined) next.skillIds = patch.skillIds;
    if (patch.mcpIds !== undefined) next.mcpIds = patch.mcpIds;

    const nextFile = toFile(next, {
      createdAt: file.created_at,
      // patch 优先于 extra，再优先于原值
      channelSourceLabel:
        patch.channelSourceLabel ?? extra.channelSourceLabel ?? file.channel_source_label,
      // 预算不走 patch（不在协议 Bot 里）—— 只认 extra，再退回原值
      memory: extra.memory ?? file.memory,
    });
    writeJsonFile(paths.botConfigFile(botId), nextFile);
    return fromFile(nextFile);
  }

  /**
   * 启动对账：把残留的 `running` 复位为 `idle`，返回被复位的 bot id。
   *
   * `running` 只在回合进行中写入（runtimePool.markBotRunning）。
   * 进程被杀 / 重启会中断回合，但文件里的 `running` 留了下来 ——
   * 不复位的话，界面会永远显示「运行中」，而实际没有任何回合在跑。
   *
   * 复位成 `idle` 而不是 `completed`：那一轮既没完成也没失败
   * （回合记录里会标成「已中断」），bot 层面就是「当前没在干活」。
   */
  resetStaleRunning(): string[] {
    const reset: string[] = [];
    for (const bot of this.list()) {
      if (bot.status !== "running") continue;
      this.update(bot.id, { status: "idle" });
      reset.push(bot.id);
    }
    return reset;
  }

  /** 软删除 Bot；主 Bot 不可删。 */
  delete(botId: string): void {
    const file = readJsonFile<BotFile>(paths.botConfigFile(botId));
    if (!file || file.is_del) {
      throw new ProtocolError("NOT_FOUND", `Bot not found: ${botId}`, { botId });
    }
    if (file.is_primary) {
      throw new ProtocolError("PRIMARY_BOT_IMMUTABLE", "Primary bot cannot be deleted", { botId });
    }
    file.is_del = true;
    file.modified_at = now();
    writeJsonFile(paths.botConfigFile(botId), file);
  }

  /** 读取额外落盘字段（来源标注格式）。 */
  getExtra(botId: string): BotExtra {
    const file = readJsonFile<BotFile>(paths.botConfigFile(botId));
    const extra: BotExtra = {};
    if (file?.channel_source_label !== undefined) {
      extra.channelSourceLabel = file.channel_source_label;
    }
    if (file?.memory !== undefined) extra.memory = file.memory;
    return extra;
  }

  /**
   * 换一条新会话：生成新 sessionId 并落盘，返回新 id。
   *
   * 「该不该换」不在注册表判断 —— 判据是会话文件的创建日期，见
   * `DailyRollover.needsRollover`；这里只负责换。
   */
  rotateSession(botId: string): string {
    const sessionId = shortId("s", 12);
    this.update(botId, { sessionId });
    return sessionId;
  }

  /**
   * 确保主 Bot 存在（首次启动时创建默认 Amy）。
   * 主 Bot 不可删除，其 id 固定为 `bot_chief`。
   */
  ensurePrimary(workspacePath?: string): Bot {
    const existing = readJsonFile<BotFile>(paths.botConfigFile(PRIMARY_BOT_ID));
    if (existing && !existing.is_del) {
      // 老安装升级上来时 AGENT.md 可能还没有 —— 缺失才补，已存在不动。
      ensurePrimaryBotPrompt(PRIMARY_BOT_ID);
      ensurePrimarySkills(PRIMARY_BOT_ID);
      return fromFile(existing);
    }
    const bot = this.create({
      id: PRIMARY_BOT_ID,
      name: "Amy",
      avatar: DEFAULT_AVATAR_ID,
      description: "AmiCrew的主Bot，拥有管理其他Bot的能力，也拥有改进AmiCrew的能力。",
      workspacePath,
    });
    const file = readJsonFile<BotFile>(paths.botConfigFile(PRIMARY_BOT_ID))!;
    file.is_primary = true;
    writeJsonFile(paths.botConfigFile(PRIMARY_BOT_ID), file);
    ensurePrimaryBotPrompt(PRIMARY_BOT_ID);
    ensurePrimarySkills(PRIMARY_BOT_ID);
    return fromFile(file);
  }

  /**
   * 确保 Bot 有一条会话，返回 sessionId。
   *
   * v1 每 Bot 一条会话（UI 与渠道共用），sessionId 存在 bot.json 里。
   * 已删 Bot 抛 NOT_FOUND。
   */
  ensureSessionId(botId: string): string {
    const bot = this.get(botId);
    if (bot.sessionId) return bot.sessionId;
    const sessionId = shortId("s", 12);
    this.update(botId, { sessionId });
    return sessionId;
  }
}
