/**
 * 分身记录存储 —— 每 Bot 一个 `avatars.jsonl`（append-only 两行式）。
 *
 * 与 `bot_dispatches.jsonl` 同款：
 *   - 一个分身写两行：第一行「已提交」，第二行「已结束」；
 *   - 读时按 id 取**最后一行**（后写覆盖先写），不用为改一个状态重写整份文件。
 *
 * 落盘字段 snake_case（对齐项目约定），对外协议字段 camelCase。
 */
import fs from "node:fs";
import { paths, ensureDir } from "../paths.ts";
import { now } from "../protocol/ids.ts";
import type { AvatarTask } from "../protocol/types.ts";
import { AVATAR_KEEP } from "./types.ts";

/** 落盘：一条分身记录。 */
type AvatarFile = {
  id: string;
  bot_id: string;
  title?: string;
  task: string;
  status: AvatarTask["status"];
  turn_id?: string;
  session_id?: string;
  answer?: string;
  summary?: string;
  error?: string;
  usage?: AvatarTask["usage"];
  pending_delivery?: boolean;
  continue_on_result?: boolean;
  started_at: number;
  ended_at?: number;
  duration_ms?: number;
  created_at: number;
  modified_at: number;
  is_del: boolean;
};

function toFile(a: AvatarTask): AvatarFile {
  const file: AvatarFile = {
    id: a.id,
    bot_id: a.botId,
    task: a.task,
    status: a.status,
    started_at: a.startedAt,
    created_at: a.createdAt,
    modified_at: a.modifiedAt,
    is_del: false,
  };
  if (a.title !== undefined) file.title = a.title;
  if (a.turnId !== undefined) file.turn_id = a.turnId;
  if (a.sessionId !== undefined) file.session_id = a.sessionId;
  if (a.answer !== undefined) file.answer = a.answer;
  if (a.summary !== undefined) file.summary = a.summary;
  if (a.error !== undefined) file.error = a.error;
  if (a.endedAt !== undefined) file.ended_at = a.endedAt;
  if (a.durationMs !== undefined) file.duration_ms = a.durationMs;
  if (a.usage !== undefined) file.usage = a.usage;
  if (a.pendingDelivery !== undefined) file.pending_delivery = a.pendingDelivery;
  if (a.continueOnResult !== undefined) file.continue_on_result = a.continueOnResult;
  return file;
}

function fromFile(f: AvatarFile): AvatarTask {
  const a: AvatarTask = {
    id: f.id,
    botId: f.bot_id,
    task: f.task,
    status: f.status,
    startedAt: f.started_at,
    createdAt: f.created_at,
    modifiedAt: f.modified_at,
  };
  if (f.title !== undefined) a.title = f.title;
  if (f.turn_id !== undefined) a.turnId = f.turn_id;
  if (f.session_id !== undefined) a.sessionId = f.session_id;
  if (f.answer !== undefined) a.answer = f.answer;
  if (f.summary !== undefined) a.summary = f.summary;
  if (f.error !== undefined) a.error = f.error;
  if (f.ended_at !== undefined) a.endedAt = f.ended_at;
  if (f.duration_ms !== undefined) a.durationMs = f.duration_ms;
  if (f.usage !== undefined) a.usage = f.usage;
  if (f.pending_delivery !== undefined) a.pendingDelivery = f.pending_delivery;
  if (f.continue_on_result !== undefined) a.continueOnResult = f.continue_on_result;
  return a;
}

export class AvatarStore {
  /** 追加一条记录（同一 id 可以追加多次 —— 后写覆盖先写）。 */
  append(botId: string, avatar: AvatarTask): void {
    ensureDir(paths.botDir(botId));
    const line = `${JSON.stringify(toFile(avatar))}\n`;
    fs.appendFileSync(paths.avatarsFile(botId), line, "utf8");
    this.#trim(botId);
  }

  /** 列分身记录（**最新在前**）。 */
  list(botId: string, opts?: { limit?: number }): AvatarTask[] {
    const limit = opts?.limit ?? 20;
    const rows = this.#read(botId);
    rows.sort((a, b) => b.startedAt - a.startedAt);
    return rows.slice(0, limit);
  }

  /** 取单条（取该 id 的最后一行）。 */
  get(botId: string, avatarId: string): AvatarTask | undefined {
    return this.#read(botId).find((a) => a.id === avatarId);
  }

  /** 读文件 → 按 id 归并（最后一行胜出）→ 丢弃软删。 */
  #read(botId: string): AvatarTask[] {
    let raw: string;
    try {
      raw = fs.readFileSync(paths.avatarsFile(botId), "utf8");
    } catch {
      return [];
    }
    const latest = new Map<string, AvatarTask>();
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const file = JSON.parse(line) as AvatarFile;
        if (file.is_del) {
          latest.delete(file.id);
          continue;
        }
        latest.set(file.id, fromFile(file));
      } catch {
        // 末行截断（崩溃恢复）→ 跳过
      }
    }
    return [...latest.values()];
  }

  /** 裁剪：保留最近 AVATAR_KEEP 条（原子替换）。 */
  #trim(botId: string): void {
    const rows = this.#read(botId);
    if (rows.length <= AVATAR_KEEP) return;
    rows.sort((a, b) => b.startedAt - a.startedAt);
    const keep = rows.slice(0, AVATAR_KEEP);
    const body = keep.map((a) => JSON.stringify(toFile(a))).join("\n");
    const file = paths.avatarsFile(botId);
    try {
      const tmp = `${file}.tmp-${process.pid}-${now()}`;
      fs.writeFileSync(tmp, body ? `${body}\n` : "", "utf8");
      fs.renameSync(tmp, file);
    } catch {
      // 裁剪失败不影响分身本身
    }
  }
}
