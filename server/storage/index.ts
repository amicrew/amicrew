/**
 * 内存 byte-offset 索引 —— v1 的查询层。
 *
 * 原则：
 *   - 索引**只存定长元数据**（entryId / offset / length / type / timestamp），**不缓存正文**。
 *   - 正文按需从 JSONL 用 (offset, length) 精确读取。
 *   - 索引**可从文件完全重建** —— 启动时扫一遍即可，不持久化。
 *   - v1 不建 SQLite；引入条件：跨 Bot 全文检索 / 单文件 > 50 MB / v3 记忆审阅 / 需要 SQL 聚合。
 */
import fs from "node:fs";
import path from "node:path";
import { paths } from "../paths.ts";
import type { Attachment, Usage } from "../protocol/types.ts";
import { SessionFile, type EntryLocator, type SessionEntry } from "./sessionFile.ts";

/** 一个会话的索引项。 */
export type SessionIndexEntry = {
  botId: string;
  sessionId: string;
  file: string;
  locators: EntryLocator[];
  /** 已扫描到的字节位置（增量刷新用） */
  scannedBytes: number;
  fileSize: number;
  /**
   * 是否为「文件尚未落盘」的占位项。
   *
   * 占位项**不入索引 map**（见 `ensure`），只作为本次调用的临时返回值 ——
   * 一旦入 map，它会占住这个 sessionId 的 key，让文件后来真的落盘时进不来。
   */
  placeholder?: boolean;
  /** 当前分支快照缓存（见 `branchEntries`） */
  branch?: { stamp: number; entries: SessionEntry[]; ids: Set<string> };
};

export type IndexQuery = {
  /** 只取该时间戳之前（毫秒） */
  before?: number;
  /** 只取该时间戳之后（毫秒），含 */
  after?: number;
  /** 限定 entry 类型 */
  types?: string[];
  limit?: number;
};

export type IndexQueryResult = {
  entries: SessionEntry[];
  locators: EntryLocator[];
  hasMore: boolean;
};

function sessionKey(botId: string, sessionId: string): string {
  return `${botId}/${sessionId}`;
}

/**
 * 时间戳归一为毫秒数。
 *
 * pi 的 session entry 用 ISO 字符串（`2026-11-22T03:25:11.500Z`），
 * 而协议要求毫秒数 —— 转换点在读侧，不能让协议层见到两种类型。
 */
export function toMillis(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const t = Date.parse(value);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

export class SessionIndex {
  #sessions: Map<string, SessionIndexEntry> = new Map();

  /**
   * 全量重建索引：扫描 `~/.amicrew/bots/<botId>/sessions/` 下的所有 JSONL。
   * 与全量扫描结果一致是 P0 的验收项。
   *
   * 文件名由 pi 决定（`<时间戳>_<sessionId>.jsonl`），sessionId 从文件名解析。
   */
  rebuild(): void {
    this.#sessions.clear();
    const botsDir = paths.botsDir;
    if (!fs.existsSync(botsDir)) return;
    for (const botEntry of fs.readdirSync(botsDir, { withFileTypes: true })) {
      if (!botEntry.isDirectory()) continue;
      const sessionsDir = paths.sessionsDir(botEntry.name);
      if (!fs.existsSync(sessionsDir)) continue;
      for (const fileEntry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith(".jsonl")) continue;
        const sessionId = paths.parseSessionId(fileEntry.name);
        if (!sessionId) continue;
        this.#indexFile(botEntry.name, sessionId, path.join(sessionsDir, fileEntry.name));
      }
    }
  }

  /**
   * 增量发现新的会话文件。
   *
   * 运行时新建的会话（BotRuntime 首次 send 时创建）不在启动时的 rebuild 结果里，
   * 必须重新扫目录才能被 message.list / turn.get 看到。
   */
  rescan(): void {
    const botsDir = paths.botsDir;
    if (!fs.existsSync(botsDir)) return;
    for (const botEntry of fs.readdirSync(botsDir, { withFileTypes: true })) {
      if (!botEntry.isDirectory()) continue;
      const sessionsDir = paths.sessionsDir(botEntry.name);
      if (!fs.existsSync(sessionsDir)) continue;
      for (const fileEntry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith(".jsonl")) continue;
        const sessionId = paths.parseSessionId(fileEntry.name);
        if (!sessionId) continue;
        const file = path.join(sessionsDir, fileEntry.name);
        const existing = this.#sessions.get(sessionKey(botEntry.name, sessionId));
        // 已索引且路径一致 → 跳过。
        // **路径不一致必须重新索引** —— 旧实现只判 key 是否存在，
        // 于是「先占位、后落盘」的会话永远停在占位那条（0 条），直到重启。
        if (existing && path.resolve(existing.file) === path.resolve(file)) continue;
        this.#indexFile(botEntry.name, sessionId, file);
      }
    }
  }

  /** 索引单个会话文件。 */
  #indexFile(botId: string, sessionId: string, file: string): SessionIndexEntry {
    const sf = new SessionFile(file);
    const locators = sf.scan();
    const entry: SessionIndexEntry = {
      botId,
      sessionId,
      file,
      locators,
      scannedBytes: locators.reduce((sum, l) => sum + l.length, 0),
      fileSize: sf.size(),
    };
    this.#sessions.set(sessionKey(botId, sessionId), entry);
    return entry;
  }

  /**
   * 确保某会话已被索引（不存在则建）。
   *
   * **占位项不入索引 map** —— 这是本方法最关键的一条约束。
   *
   * pi 不建空会话文件：`SessionManager.create()` 只在内存里建，
   * `_persist()` 要等会话里出现第一条消息才落盘（见 pi 的 session-manager.js
   * 的 `_hasConversation`）。也就是说「会话已创建」与「文件存在」之间有几百毫秒的
   * 真空窗，而轮转（rotateSession）会在这之前就把新 sessionId 写进 bot.json。
   *
   * 旧实现在真空窗里 `ensure()` 到一个**不存在的路径**并把它写进索引 map，
   * 占住了这个 sessionId 的 key。等真文件落盘后，`rescan()` 见 key 已存在就跳过
   * → 该会话在索引里永远停在「0 条」→ message.list / turn.get / inbox.summary
   * 全部读不到 → 页面上看不到新消息，只能重启（rebuild）才恢复。
   *
   * 现在：文件不存在就返回一个**不入 map** 的临时占位项；
   * 文件真落盘后，refresh() / rescan() 会用真实路径重新索引。
   */
  ensure(botId: string, sessionId: string): SessionIndexEntry {
    const key = sessionKey(botId, sessionId);
    const existing = this.#sessions.get(key);
    if (existing) return existing;
    const file = paths.findSessionFile(botId, sessionId);
    if (!file) {
      // 文件尚未创建：返回一个临时占位项（**不入 map**）
      const placeholder = path.join(paths.sessionsDir(botId), `${sessionId}.jsonl`);
      return {
        botId,
        sessionId,
        file: placeholder,
        locators: [],
        scannedBytes: 0,
        fileSize: 0,
        placeholder: true,
      };
    }
    return this.#indexFile(botId, sessionId, file);
  }

  /** 增量刷新：文件追加后只扫新增部分。 */
  refresh(botId: string, sessionId: string): SessionIndexEntry {
    const key = sessionKey(botId, sessionId);
    const existing = this.#sessions.get(key);
    if (!existing) return this.ensure(botId, sessionId);
    const file = existing.file;
    if (!fs.existsSync(file)) {
      // 索引指向的文件没了 —— 轮转换了文件、或索引里是条占位路径。
      // 找回真实文件并重新索引（自愈）；找不到就保持原样。
      const real = paths.findSessionFile(botId, sessionId);
      if (real && path.resolve(real) !== path.resolve(file)) {
        return this.#indexFile(botId, sessionId, real);
      }
      return existing;
    }

    const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (size === existing.fileSize) {
      existing.fileSize = size;
      return existing;
    }
    if (size < existing.scannedBytes) {
      // 文件被截断/替换 → 全量重建该会话
      return this.#indexFile(botId, sessionId, file);
    }

    // 扫描尾部新增字节
    const fd = fs.openSync(file, "r");
    try {
      const len = size - existing.scannedBytes;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, existing.scannedBytes);
      const raw = buf.toString("utf8");
      let offset = existing.scannedBytes;
      let lineStart = 0;
      while (lineStart < raw.length) {
        const nl = raw.indexOf("\n", lineStart);
        const isLast = nl === -1;
        const lineEnd = isLast ? raw.length : nl;
        const line = raw.slice(lineStart, lineEnd);
        const length = Buffer.byteLength(line, "utf8") + (isLast ? 0 : 1);
        if (line.trim() !== "") {
          try {
            const parsed = JSON.parse(line) as SessionEntry;
            const locator: EntryLocator = {
              type: typeof parsed.type === "string" ? parsed.type : "unknown",
              offset,
              length,
            };
            if (typeof parsed.id === "string") locator.entryId = parsed.id;
            const ts = toMillis(parsed.timestamp);
            if (ts !== undefined) locator.timestamp = ts;
            existing.locators.push(locator);
          } catch {
            existing.locators.push({ type: "unknown", offset, length, truncated: true });
          }
        }
        offset += length;
        lineStart = lineEnd + 1;
        if (isLast) {
          // 末行不完整 → 不计入 scannedBytes，等下次补齐
          existing.scannedBytes = offset - length;
          break;
        }
        existing.scannedBytes = offset;
      }
      existing.fileSize = size;
      return existing;
    } finally {
      fs.closeSync(fd);
    }
  }

  /** 列出所有已索引的会话（先增量发现运行时新建的会话）。 */
  listSessions(): { botId: string; sessionId: string; file: string; entryCount: number }[] {
    this.rescan();
    /**
     * 按**文件路径**去重。
     *
     * 防御历史遗留的脏 key：旧版 `parseSessionId` 会把 `s_g9t7ciyn2oht` 误解析成
     * `g9t7ciyn2oht`，而 `ensure(botId, "s_g9t7ciyn2oht")` 又按完整 id 建立了一个 key
     * —— 同一个文件在 Map 里挂了两条。调用方（`message.list`）拿这个列表去遍历，
     * 就会把整份历史返回两遍。
     */
    const seenFiles = new Set<string>();
    const out: { botId: string; sessionId: string; file: string; entryCount: number }[] = [];
    for (const s of this.#sessions.values()) {
      if (seenFiles.has(s.file)) continue;
      seenFiles.add(s.file);
      out.push({
        botId: s.botId,
        sessionId: s.sessionId,
        file: s.file,
        entryCount: s.locators.length,
      });
    }
    return out;
  }

  /**
   * 会话内 entry 的时间戳（按时间升序，可限类型 / 只取尾部 N 条）。
   *
   * 侧栏的未读与排序只要时间线，不要正文 —— 走 `query()` 会把每行都读一遍，
   * 而这里的 locators 在索引阶段就存了 timestamp。会话不存在返回空数组
   * （用 `get` 而不是 `ensure`：别为一个查询凭空建出一条空索引）。
   */
  timestamps(
    botId: string,
    sessionId: string,
    opts: { types?: string[]; limit?: number } = {},
  ): number[] {
    this.refresh(botId, sessionId);
    const entry = this.#sessions.get(sessionKey(botId, sessionId));
    if (!entry) return [];
    const set = opts.types && opts.types.length > 0 ? new Set(opts.types) : undefined;
    const out: number[] = [];
    for (const loc of entry.locators) {
      if (set && !set.has(loc.type)) continue;
      if (loc.timestamp !== undefined) out.push(loc.timestamp);
    }
    if (opts.limit !== undefined && out.length > opts.limit) {
      return out.slice(out.length - opts.limit);
    }
    return out;
  }

  /**
   * 查询会话内的 entry。
   *
   * 分页语义（对应协议 `message.list` 的 `before`）：
   *   - 默认返回**最新**的 limit 条（内部按时间升序返回）；
   *   - `before` 表示「只看 timestamp 严格小于该值的记录」，用于往前翻页；
   *   - `after` 表示「只看 timestamp 大于等于该值的记录」。
   * 翻页时客户端传上一页**最早一条**的 timestamp，保证不重不漏。
   */
  query(botId: string, sessionId: string, q: IndexQuery = {}): IndexQueryResult {
    // 先增量刷新 —— 否则回合刚结束时新落盘的 entry 不在 locators 里，
    // turn.get / message.list 会读不到刚完成的那一轮。
    this.refresh(botId, sessionId);
    const entry = this.ensure(botId, sessionId);
    const sf = new SessionFile(entry.file);

    // 只保留当前分支上的 entry —— 废弃分支的消息不该出现在历史里
    const branchIds = this.#branchIds(botId, sessionId);

    let candidates = entry.locators;
    if (branchIds) candidates = candidates.filter((l) => !l.entryId || branchIds.has(l.entryId));
    if (q.types && q.types.length > 0) {
      const set = new Set(q.types);
      candidates = candidates.filter((l) => set.has(l.type));
    }
    const before = q.before;
    const after = q.after;
    if (before !== undefined) {
      candidates = candidates.filter((l) => l.timestamp !== undefined && l.timestamp < before);
    }
    if (after !== undefined) {
      candidates = candidates.filter((l) => l.timestamp !== undefined && l.timestamp >= after);
    }

    const limit = q.limit ?? candidates.length;
    // 取最新的 limit 条（candidates 已按文件顺序 = 时间升序）
    const page = candidates.slice(Math.max(0, candidates.length - limit));
    const hasMore = candidates.length > limit;

    const entries: SessionEntry[] = [];
    const locators: EntryLocator[] = [];
    for (const loc of page) {
      const e = sf.readAt(loc);
      if (e) {
        entries.push(e);
        locators.push(loc);
      }
    }
    return { entries, locators, hasMore };
  }

  /**
   * 当前分支的 entry（按时间正序）。
   *
   * **为什么不能直接用文件行序**：pi 的会话是一棵树 —— fork / navigateTree 会产生
   * 废弃分支，压缩会插 `compaction` entry。行序读会把废弃分支的消息也读进来。
   * pi 自己的做法是「最后一个 entry 即 leaf，沿 parentId 回溯到根」
   * （`buildSessionPath`，该函数未导出）。这里做同样的事，但**不做 compaction 裁剪** ——
   * 那是给模型拼上下文的，UI 要能看到压缩前的历史。
   *
   * 缓存失效：`scannedBytes` 变了（文件有追加）就重算。
   */
  branchEntries(botId: string, sessionId: string): SessionEntry[] {
    this.refresh(botId, sessionId);
    const entry = this.ensure(botId, sessionId);
    const stamp = entry.scannedBytes;
    if (entry.branch && entry.branch.stamp === stamp) return entry.branch.entries;

    const sf = new SessionFile(entry.file);
    const all: SessionEntry[] = [];
    for (const loc of entry.locators) {
      const e = sf.readAt(loc);
      if (e) all.push(e);
    }

    // 没有 parentId 的文件（极老数据 / 测试构造）不是树 —— 直接按行序
    const hasTree = all.some((e) => typeof e.parentId === "string");
    let entries = all;

    if (hasTree) {
      const byId = new Map<string, SessionEntry>();
      for (const e of all) if (typeof e.id === "string") byId.set(e.id, e);

      // leaf = 最后一个带 id 的 entry；沿 parentId 回溯，再反转成正序
      let cursor: SessionEntry | undefined;
      for (let i = all.length - 1; i >= 0; i -= 1) {
        if (typeof all[i]?.id === "string") {
          cursor = all[i];
          break;
        }
      }
      const chain: SessionEntry[] = [];
      const seen = new Set<string>();
      while (cursor && typeof cursor.id === "string" && !seen.has(cursor.id)) {
        seen.add(cursor.id);
        chain.push(cursor);
        const parentId = cursor.parentId;
        cursor = typeof parentId === "string" ? byId.get(parentId) : undefined;
      }
      chain.reverse();
      // 链断了（半截文件）就用能走通的那一段，实在空则退回行序
      if (chain.length > 0) entries = chain;
    }
    const ids = new Set<string>();
    for (const e of entries) if (typeof e.id === "string") ids.add(e.id);
    entry.branch = { stamp, entries, ids };
    return entries;
  }

  /** 当前分支的 entry id 集合（取不到时返回 undefined，表示不过滤）。 */
  #branchIds(botId: string, sessionId: string): Set<string> | undefined {
    try {
      // 必须走 branchEntries（它负责缓存与失效）；直接读缓存字段会拿到旧分支
      const entries = this.branchEntries(botId, sessionId);
      const set = new Set<string>();
      for (const e of entries) if (typeof e.id === "string") set.add(e.id);
      return set.size > 0 ? set : undefined;
    } catch {
      return undefined;
    }
  }

  /** 索引统计（测试用）。 */
  stats(): { sessions: number; locators: number } {
    let locators = 0;
    for (const s of this.#sessions.values()) locators += s.locators.length;
    return { sessions: this.#sessions.size, locators };
  }
}

/**
 * pi 原生 entry → amicrew 协议的映射。
 *
 * 约定：
 *   - `custom_message` → Message（进 LLM 上下文，content 带来源标注）
 *   - `custom` + customType "amicrew.turn" → Turn（回合元数据，不进 LLM）
 */
export {
  AMICREW_MESSAGE_CUSTOM_TYPE,
  AMICREW_PROMPT_CUSTOM_TYPE,
  AMICREW_STEER_CUSTOM_TYPE,
  AMICREW_STEER_CANCELLED_CUSTOM_TYPE,
  AMICREW_TURN_CUSTOM_TYPE,
} from "./amicrewTypes.ts";
import {
  AMICREW_MESSAGE_CUSTOM_TYPE,
  AMICREW_PROMPT_CUSTOM_TYPE,
  AMICREW_STEER_CUSTOM_TYPE,
  AMICREW_STEER_CANCELLED_CUSTOM_TYPE,
  AMICREW_TURN_CUSTOM_TYPE,
} from "./amicrewTypes.ts";

export function isMessageEntry(entry: SessionEntry): boolean {
  return entry.type === "custom_message" && entry.customType === AMICREW_MESSAGE_CUSTOM_TYPE;
}

/**
 * 轮内补充（steer）的条目。
 *
 * `type:"custom"` + `customType:"amicrew.steer"` —— **不进模型上下文**
 * （pi 已经把 steer 原文写进上下文了，这里只是 UI 用的旁路记录）。
 */
export function isSteerEntry(entry: SessionEntry): boolean {
  return entry.type === "custom" && entry.customType === AMICREW_STEER_CUSTOM_TYPE;
}

/**
 * 轮内补充的**撤回标记**。
 *
 * 只记「哪条被撤了」，不产生新消息 —— 同一 messageId 再写一条 `amicrew.steer`
 * 会让消息列表里出现两条一模一样的句子。
 */
export function isSteerCancelledEntry(entry: SessionEntry): boolean {
  return entry.type === "custom" && entry.customType === AMICREW_STEER_CANCELLED_CUSTOM_TYPE;
}

/** 撤回标记指向的 messageId（畸形条目返回 undefined，当作没标记）。 */
export function steerCancelledId(entry: SessionEntry): string | undefined {
  if (!isSteerCancelledEntry(entry)) return undefined;
  const data = (entry.data ?? {}) as Record<string, unknown>;
  return typeof data.messageId === "string" ? data.messageId : undefined;
}

export function isTurnEntry(entry: SessionEntry): boolean {
  return entry.type === "custom" && entry.customType === AMICREW_TURN_CUSTOM_TYPE;
}

/**
 * 旁路 prompt 回声（`/avatar <任务>` 这类不建回合的输入）。
 *
 * `type:"custom"` + `customType:"amicrew.prompt"` —— **不进**模型上下文，
 * 只是给 UI 看的：消息列表里能看到用户敲的那句话（右侧），与左侧结果成对。
 */
export function isPromptEntry(entry: SessionEntry): boolean {
  return entry.type === "custom" && entry.customType === AMICREW_PROMPT_CUSTOM_TYPE;
}

/** 从 `amicrew.prompt` 条目还原 Message。 */
export function toPromptMessage(entry: SessionEntry): unknown | undefined {
  if (!isPromptEntry(entry)) return undefined;
  const data = (entry.data ?? {}) as Record<string, unknown>;
  const source = data.source as unknown;
  if (!source || typeof source !== "object") return undefined;
  const createdAt = typeof data.createdAt === "number" ? data.createdAt : (toMillis(entry.timestamp) ?? 0);
  return {
    id: (data.messageId as string | undefined) ?? entry.id,
    botId: data.botId,
    sessionId: data.sessionId,
    role: "user",
    source: sanitizeSource(source),
    text: typeof data.text === "string" ? data.text : "",
    createdAt,
  };
}

/** 从 custom_message entry 还原 Message。 */
export function toMessage(entry: SessionEntry): unknown | undefined {
  if (isSteerEntry(entry)) return toSteerMessage(entry);
  if (isPromptEntry(entry)) return toPromptMessage(entry);
  if (!isMessageEntry(entry)) return undefined;
  const details = (entry.details ?? {}) as Record<string, unknown>;
  const source = details.source as unknown;
  if (!source || typeof source !== "object") return undefined;
  // 优先用 details.createdAt（消息创建时刻）；entry.timestamp 是 pi 落盘时刻（回合结束）
  const createdAt =
    typeof details.createdAt === "number"
      ? details.createdAt
      : (toMillis(entry.timestamp) ?? 0);
  return {
    // 用 amicrew 生成的 messageId；pi 的 entry.id 只是文件内唯一标识
    id: (details.messageId as string | undefined) ?? entry.id,
    botId: details.botId,
    sessionId: details.sessionId,
    role: "user",
    source: sanitizeSource(source),
    // 展示用**用户原话**：新条目存了 details.text；
    // 老条目没有（当时只有带标注的 content）→ 按渠道来源剥掉前缀。
    text:
      typeof details.text === "string"
        ? details.text
        : stripLegacyLabel(typeof entry.content === "string" ? entry.content : "", source),
    createdAt,
    ...(details.platformEventId ? { platformEventId: details.platformEventId } : {}),
    ...(details.turnId ? { turnId: details.turnId } : {}),
    ...(details.note === true ? { note: true } : {}),
    ...(restoreUsage(details.usage) ?? {}),
    ...(restoreAttachments(details.attachments) ?? {}),
  };
}

/**
 * 从落盘条目里还原 token 用量（结果类留言带的那一份）。
 *
 * 与附件同理：磁盘当不可信输入，字段不合法就丢掉（宁可少显示一行，
 * 不能让一条畸形条目把整页消息搞崩）。
 */
function restoreUsage(value: unknown): { usage: Usage } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const u = value as Record<string, unknown>;
  if (typeof u.inputTokens !== "number" || typeof u.outputTokens !== "number") return undefined;
  if (typeof u.totalTokens !== "number") return undefined;
  const usage: Usage = {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    totalTokens: u.totalTokens,
  };
  if (typeof u.cacheReadTokens === "number") usage.cacheReadTokens = u.cacheReadTokens;
  if (typeof u.cacheWriteTokens === "number") usage.cacheWriteTokens = u.cacheWriteTokens;
  if (typeof u.contextTokens === "number") usage.contextTokens = u.contextTokens;
  if (typeof u.contextWindow === "number") usage.contextWindow = u.contextWindow;
  if (typeof u.contextPercent === "number") usage.contextPercent = u.contextPercent;
  if (typeof u.costUsd === "number") usage.costUsd = u.costUsd;
  return { usage };
}

/**
 * 从 `amicrew.steer` 条目还原 Message。
 *
 * 数据在 `entry.data`（appendCustomEntry 的第二个参数），不在 `details`。
 * 归属回合 = 当时正在跑的那一轮（turnId）→ 成对分页时它属于那一对，
 * 但**不能当锚点**（否则会把一对劈成两半）。
 */
export function toSteerMessage(entry: SessionEntry): unknown | undefined {
  if (!isSteerEntry(entry)) return undefined;
  const data = (entry.data ?? {}) as Record<string, unknown>;
  const source = data.source as unknown;
  if (!source || typeof source !== "object") return undefined;
  const createdAt = typeof data.createdAt === "number" ? data.createdAt : (toMillis(entry.timestamp) ?? 0);
  return {
    id: (data.messageId as string | undefined) ?? entry.id,
    botId: data.botId,
    sessionId: data.sessionId,
    role: "user",
    source: sanitizeSource(source),
    text: typeof data.text === "string" ? data.text : "",
    createdAt,
    ...(data.turnId ? { turnId: data.turnId } : {}),
    steered: true,
    ...(restoreAttachments(data.attachments) ?? {}),
  };
}

/**
 * 从落盘条目里还原附件列表。
 *
 * 磁盘内容当作**不可信输入**校验：字段类型不对就丢掉那条，
 * 不让一个畸形条目把整页消息搞崩。
 */
function restoreAttachments(value: unknown): { attachments: Attachment[] } | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Attachment[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const a = item as Record<string, unknown>;
    if (typeof a.id !== "string" || typeof a.name !== "string") continue;
    if (typeof a.ref !== "string" || !a.ref) continue;
    if (a.kind !== "image" && a.kind !== "file") continue;
    out.push({
      id: a.id,
      kind: a.kind,
      name: a.name,
      ref: a.ref,
      ...(typeof a.mimeType === "string" ? { mimeType: a.mimeType } : {}),
      ...(typeof a.size === "number" ? { size: a.size } : {}),
    });
  }
  return out.length > 0 ? { attachments: out } : undefined;
}

/**
 * 洗掉遗留的 open_id 短码「名字」。
 *
 * 老实现拿不到真名时会把 `ou_xxxx` 当显示名存进 source.senderName，
 * 徽标会渲染成「飞书 · ou_xxxx」—— 现在没有真名就当没有名字。
 */
function sanitizeSource(source: unknown): unknown {
  if (!source || typeof source !== "object") return source;
  const s = source as { kind?: string; senderName?: string };
  if (s.kind !== "channel") return source;
  if (typeof s.senderName !== "string") return source;
  if (!/^ou_[0-9a-z]{6,}$/.test(s.senderName)) return source;
  const { senderName: _drop, ...rest } = s;
  return rest;
}

/**
 * 剥掉遗留条目里的来源标注前缀（`[飞书] `）。
 *
 * 老条目（写入 details.text 之前）只有带标注的 content。
 * **只对渠道来源剥** —— UI 输入的历史条目原样保留。
 */
function stripLegacyLabel(content: string, source: unknown): string {
  if (!source || typeof source !== "object") return content;
  if ((source as { kind?: string }).kind !== "channel") return content;
  const m = /^\[[^\]\n]{1,32}\]\s+/.exec(content);
  return m ? content.slice(m[0].length) : content;
}

/** 从 custom entry 还原 Turn。 */
export function toTurn(entry: SessionEntry): unknown | undefined {
  if (!isTurnEntry(entry)) return undefined;
  const data = entry.data as Record<string, unknown> | undefined;
  if (!data) return undefined;
  return data;
}

/** 会话文件路径（供外部复用）。 */
export function sessionFilePath(botId: string, sessionId: string): string | undefined {
  return paths.findSessionFile(botId, sessionId);
}
