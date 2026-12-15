/**
 * 从会话 entry 组装 Turn —— 读侧重建。
 *
 * 分工：
 *   - pi 的 `message` entry 只负责「过程与内容」：thinking / 正文 / 工具调用 / 工具结果
 *     都是**逐条实时落盘**的（pi 的 SessionManager 每条 appendFileSync）。
 *   - amicrew 的 `amicrew.turn` entry 只负责「这轮是什么、成没成」：
 *     起点一条 `running`，终点一条终态（同 id，读时后者胜）。
 *
 * 因此这里要干三件事：
 *   ① 按 turnId 去重（running 壳 + 终态壳 → 取最后一条）；
 *   ② `process[]` / `answer` 缺省时从 message entry 重建；
 *   ③ 有 `running` 壳却没有终态 → 判定为 `interrupted`（进程被杀 / 重启 / 断电）。
 *
 * 为什么不把过程块也落盘：同一份工具调用会在 JSONL 里存两遍，还得跟 pi 的
 * fork / compaction 保持同步；而 pi 盘上的数据比摘要更全（连 durationMs 都有）。
 */
import type { ProcessBlock, ToolCall, Turn, Usage } from "../protocol/types.ts";
import { accumulateUsage, extractUsage } from "../runtime/usage.ts";
import { extractText, summarizeArgs, summarizeResult } from "../runtime/messageText.ts";
import { isMessageEntry, isTurnEntry } from "./index.ts";
import type { SessionEntry } from "./sessionFile.ts";

type MessageLike = {
  role?: string;
  content?: unknown;
  toolCallId?: string;
  isError?: boolean;
  durationMs?: number;
  timestamp?: number;
};

/** 一次 assistant 消息里的一条内容块。 */
type ContentBlock = {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
};

function contentOf(message: MessageLike): ContentBlock[] {
  return Array.isArray(message.content) ? (message.content as ContentBlock[]) : [];
}

function messageOf(entry: SessionEntry): MessageLike | undefined {
  const m = entry.message;
  return m && typeof m === "object" ? (m as MessageLike) : undefined;
}

/** 工具结果正文（`[{type:"text",text}]`）→ 摘要。 */
function resultSummaryOf(message: MessageLike): string | undefined {
  const parts: string[] = [];
  for (const block of contentOf(message)) {
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return summarizeResult(parts.join(""));
}

/** 从一段 message entry 重建过程块（与流式记录器同形同序）。 */
function buildProcess(messages: SessionEntry[]): ProcessBlock[] {
  const blocks: ProcessBlock[] = [];
  const byToolCallId = new Map<string, ToolCall>();
  let seq = 0;

  for (const entry of messages) {
    const message = messageOf(entry);
    if (!message) continue;

    if (message.role === "assistant") {
      for (const block of contentOf(message)) {
        if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking !== "") {
          seq += 1;
          blocks.push({ kind: "thinking", seq, text: block.thinking });
          continue;
        }
        if (block.type === "text" && typeof block.text === "string" && block.text !== "") {
          seq += 1;
          blocks.push({ kind: "text", seq, text: block.text });
          continue;
        }
        if (block.type === "toolCall" && typeof block.id === "string") {
          seq += 1;
          const toolCall: ToolCall = {
            id: block.id,
            name: typeof block.name === "string" ? block.name : "unknown",
            status: "running",
            ...(block.arguments !== undefined ? { argsSummary: summarizeArgs(block.arguments) } : {}),
          };
          byToolCallId.set(block.id, toolCall);
          blocks.push({ kind: "tool", seq, toolCall });
        }
      }
      continue;
    }

    if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      const toolCall = byToolCallId.get(message.toolCallId);
      if (!toolCall) continue;
      toolCall.status = message.isError === true ? "failed" : "completed";
      const summary = resultSummaryOf(message);
      if (summary !== undefined) toolCall.resultSummary = summary;
      if (typeof message.durationMs === "number") toolCall.durationMs = message.durationMs;
    }
  }

  return blocks;
}

/** 一个回合在会话文件里的全部材料。 */
type Bucket = {
  turnId: string;
  messages: SessionEntry[];
  /** 回合壳（同 id 出现多次时后者胜） */
  meta?: Turn;
};

/**
 * 组装出会话里的回合列表（按时间正序）。
 *
 * `entries` 必须是**当前分支**的 entry（`SessionIndex.branchEntries`），
 * 否则废弃分支的消息会串进别的回合。
 */
export function assembleTurns(entries: SessionEntry[], opts?: { activeTurnId?: string }): Turn[] {
  const buckets: Bucket[] = [];
  const byId = new Map<string, Bucket>();
  let current: Bucket | undefined;

  const bucketFor = (turnId: string): Bucket => {
    const existing = byId.get(turnId);
    if (existing) return existing;
    const bucket: Bucket = { turnId, messages: [] };
    byId.set(turnId, bucket);
    buckets.push(bucket);
    return bucket;
  };

  for (const entry of entries) {
    // 用户消息 = 回合起点（details.turnId 指向它开启的那个回合）
    if (isMessageEntry(entry)) {
      const details = (entry.details ?? {}) as { turnId?: unknown };
      if (typeof details.turnId === "string") {
        current = bucketFor(details.turnId);
      }
      continue;
    }

    if (isTurnEntry(entry)) {
      const data = entry.data as Turn | undefined;
      if (!data || typeof data.id !== "string") continue;
      const bucket = bucketFor(data.id);
      bucket.meta = data;
      // 终态壳出现在回合末尾 —— 之后的 message 属于下一个回合
      current = data.status === "running" ? bucket : undefined;
      continue;
    }

    if (entry.type === "message" && current) {
      current.messages.push(entry);
    }
  }

  const out: Turn[] = [];
  for (const bucket of buckets) {
    const meta = bucket.meta;
    if (!meta) continue;

    const turn: Turn = { ...meta };

    // ① 过程块：有壳就重建成 vi 权威；壳里带 process（老数据）则原样用
    if (!turn.process || turn.process.length === 0) {
      const rebuilt = buildProcess(bucket.messages);
      if (rebuilt.length > 0) turn.process = rebuilt;
    }

    // ② 正文与用量兜底 —— 壳里没有就从 message 重建
    if (!turn.answer) {
      for (let i = bucket.messages.length - 1; i >= 0; i -= 1) {
        const message = messageOf(bucket.messages[i]!);
        if (message?.role !== "assistant") continue;
        const text = extractText(message);
        if (text !== "") {
          turn.answer = text;
          break;
        }
      }
    }
    if (!turn.usage || turn.requests === undefined) {
      let usage: Usage | undefined = turn.usage;
      let requests = 0;
      for (const entry of bucket.messages) {
        const message = messageOf(entry);
        if (message?.role !== "assistant") continue;
        requests += 1;
        const u = extractUsage(message);
        usage = u ? accumulateUsage(usage, u) : usage;
      }
      if (!turn.usage && usage) turn.usage = usage;
      if (turn.requests === undefined) turn.requests = requests;
    }

    // ③ 只有 running 壳、没有终态 → 进程没走到收尾（被杀 / 重启）
    if (turn.status === "running" && opts?.activeTurnId !== turn.id) {
      turn.status = "interrupted";
      turn.error ??= {
        code: "INTERRUPTED",
        message: "回合未正常结束（服务重启或进程退出）",
      };
    }

    out.push(turn);
  }

  return out;
}

/**
 * 尾部扫描命中的**最后一条**回合壳。
 *
 * `status === "running"` 就说明这一轮没走到收尾（进程被杀 / 重启 / 断电）——
 * 这是「重启后要接上哪一轮」的唯一依据。
 */
export type TurnShellHit = {
  turnId: string;
  status: string;
  /** 壳自身 entry 的时间戳（毫秒） */
  shellAt?: number;
  /**
   * 文件里**最后一条**可解析 entry 的时间戳（毫秒）。
   *
   * 用于「接手即让位」：它晚于本进程启动时刻 → 说明已经有人在续，别重复投。
   */
  lastEntryAt?: number;
};

/** entry 的 `timestamp` 归一为毫秒（pi 写 ISO 字符串，测试里可能是数字）。 */
function entryMillis(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const t = Date.parse(value);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

/**
 * 从**尾部文本**反向扫出最后一条回合壳（纯函数，不碰 IO）。
 *
 * 设计约束：
 *   - 只读尾部若干 KB，**不**全量解析几 MB 的会话文件；
 *   - 命中第一条 `amicrew.turn` 即停 —— 更早的悬空壳一律不管（不是「最近的」就没有意义）；
 *   - 半截行（尾部窗口把首行切断 / 崩溃残留）跳过，不影响更早的行。
 *
 * @param tailText 从文件尾部截取的文本（可含被切断的首行）
 */
export function findLastTurnShell(tailText: string): TurnShellHit | undefined {
  const lines = tailText.split("\n");
  let lastEntryAt: number | undefined;
  let hit: TurnShellHit | undefined;

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (line === "") continue;

    let entry: SessionEntry;
    try {
      entry = JSON.parse(line) as SessionEntry;
    } catch {
      continue;
    }

    const at = entryMillis(entry.timestamp);
    if (lastEntryAt === undefined && at !== undefined) lastEntryAt = at;

    if (hit === undefined && isTurnEntry(entry)) {
      const data = entry.data as { id?: unknown; status?: unknown } | undefined;
      if (data && typeof data.id === "string") {
        hit = {
          turnId: data.id,
          status: typeof data.status === "string" ? data.status : "unknown",
          ...(at !== undefined ? { shellAt: at } : {}),
        };
      }
    }

    if (hit !== undefined && lastEntryAt !== undefined) break;
  }

  if (!hit) return undefined;
  return lastEntryAt !== undefined ? { ...hit, lastEntryAt } : hit;
}
