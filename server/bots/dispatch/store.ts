/**
 * 派发记录存储 —— 每 Bot 一个 `bot_dispatches.jsonl`（append-only）。
 *
 * 与 cron 的存储思路一致：**流水只追加，不改写**。
 *   - 一次派发会写两行：第一行「已提交」，第二行「已结束」（状态变了）。
 *   - 读的时候按 id 取**最后一行** —— 天然做到「后写覆盖先写」，
 *     又不用为了改一个状态去重写整个文件（崩了也不会写坏历史）。
 *
 * 落盘字段 snake_case（对齐项目数据库约定 id / created_at / modified_at / is_del），
 * 对外协议字段 camelCase（见 server/protocol/types.ts 的 BotDispatch）。
 */
import fs from "node:fs";
import { paths, ensureDir } from "../../paths.ts";
import { now } from "../../protocol/ids.ts";
import type { BotDispatch } from "../../protocol/types.ts";

/** 每个 Bot 保留的派发记录条数（超出后按最旧裁剪）。 */
export const DISPATCH_KEEP = 500;

/** 落盘：一条派发记录。 */
type DispatchFile = {
  id: string;
  requester_bot_id: string;
  target_bot_id: string;
  target_name?: string;
  prompt: string;
  status: BotDispatch["status"];
  turn_id?: string;
  session_id?: string;
  answer?: string;
  summary?: string;
  error?: string;
  continue_on_result?: boolean;
  started_at: number;
  ended_at?: number;
  duration_ms?: number;
  created_at: number;
  modified_at: number;
  is_del: boolean;
};

function toFile(d: BotDispatch): DispatchFile {
  const file: DispatchFile = {
    id: d.id,
    requester_bot_id: d.requesterBotId,
    target_bot_id: d.targetBotId,
    prompt: d.prompt,
    status: d.status,
    started_at: d.startedAt,
    created_at: d.createdAt,
    modified_at: d.modifiedAt,
    is_del: false,
  };
  if (d.targetName !== undefined) file.target_name = d.targetName;
  if (d.turnId !== undefined) file.turn_id = d.turnId;
  if (d.sessionId !== undefined) file.session_id = d.sessionId;
  if (d.answer !== undefined) file.answer = d.answer;
  if (d.summary !== undefined) file.summary = d.summary;
  if (d.error !== undefined) file.error = d.error;
  if (d.endedAt !== undefined) file.ended_at = d.endedAt;
  if (d.durationMs !== undefined) file.duration_ms = d.durationMs;
  if (d.continueOnResult !== undefined) file.continue_on_result = d.continueOnResult;
  return file;
}

function fromFile(f: DispatchFile): BotDispatch {
  const d: BotDispatch = {
    id: f.id,
    requesterBotId: f.requester_bot_id,
    targetBotId: f.target_bot_id,
    prompt: f.prompt,
    status: f.status,
    startedAt: f.started_at,
    createdAt: f.created_at,
    modifiedAt: f.modified_at,
  };
  if (f.target_name !== undefined) d.targetName = f.target_name;
  if (f.turn_id !== undefined) d.turnId = f.turn_id;
  if (f.session_id !== undefined) d.sessionId = f.session_id;
  if (f.answer !== undefined) d.answer = f.answer;
  if (f.summary !== undefined) d.summary = f.summary;
  if (f.error !== undefined) d.error = f.error;
  if (f.ended_at !== undefined) d.endedAt = f.ended_at;
  if (f.duration_ms !== undefined) d.durationMs = f.duration_ms;
  if (f.continue_on_result !== undefined) d.continueOnResult = f.continue_on_result;
  return d;
}

export class BotDispatchStore {
  /**
   * 追加一条记录（同一 id 可以追加多次 —— 后写的覆盖先写的）。
   */
  append(requesterBotId: string, dispatch: BotDispatch): void {
    ensureDir(paths.botDir(requesterBotId));
    const line = `${JSON.stringify(toFile(dispatch))}\n`;
    fs.appendFileSync(paths.botDispatchesFile(requesterBotId), line, "utf8");
    this.#trim(requesterBotId);
  }

  /**
   * 列派发记录（**最新在前**）。
   *
   * @param targetBotId 只看派给某个 bot 的
   * @param limit 最多返回条数（默认 20）
   */
  list(
    requesterBotId: string,
    opts?: { limit?: number; targetBotId?: string },
  ): BotDispatch[] {
    const limit = opts?.limit ?? 20;
    const rows = this.#read(requesterBotId);
    let out = rows;
    if (opts?.targetBotId) {
      out = out.filter((d) => d.targetBotId === opts.targetBotId);
    }
    out.sort((a, b) => b.startedAt - a.startedAt);
    return out.slice(0, limit);
  }

  /** 取单条派发（取该 id 的最后一行 —— 即最新状态）。 */
  get(requesterBotId: string, dispatchId: string): BotDispatch | undefined {
    return this.#read(requesterBotId).find((d) => d.id === dispatchId);
  }

  /** 全部 Bot 的派发记录（跨 Bot 汇总；UI 用）。 */
  listAll(opts?: { limit?: number }): BotDispatch[] {
    const limit = opts?.limit ?? 50;
    const dir = paths.botsDir;
    if (!fs.existsSync(dir)) return [];
    const out: BotDispatch[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      out.push(...this.#read(entry.name));
    }
    out.sort((a, b) => b.startedAt - a.startedAt);
    return out.slice(0, limit);
  }

  /** 读文件 → 按 id 归并（最后一行胜出）→ 丢弃软删。 */
  #read(requesterBotId: string): BotDispatch[] {
    let raw: string;
    try {
      raw = fs.readFileSync(paths.botDispatchesFile(requesterBotId), "utf8");
    } catch {
      return [];
    }
    const latest = new Map<string, BotDispatch>();
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const file = JSON.parse(line) as DispatchFile;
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

  /**
   * 裁剪：保留最近 DISPATCH_KEEP 条（按 id 归并后的最新状态重写文件）。
   *
   * 重写是「写临时文件 + rename」的原子替换（见 paths.writeFileAtomic）。
   */
  #trim(requesterBotId: string): void {
    const rows = this.#read(requesterBotId);
    if (rows.length <= DISPATCH_KEEP) return;
    rows.sort((a, b) => b.startedAt - a.startedAt);
    const keep = rows.slice(0, DISPATCH_KEEP);
    const body = keep.map((d) => JSON.stringify(toFile(d))).join("\n");
    const file = paths.botDispatchesFile(requesterBotId);
    try {
      const tmp = `${file}.tmp-${process.pid}-${now()}`;
      fs.writeFileSync(tmp, body ? `${body}\n` : "", "utf8");
      fs.renameSync(tmp, file);
    } catch {
      // 裁剪失败不影响派发本身
    }
  }
}
