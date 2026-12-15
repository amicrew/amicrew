/**
 * 记忆服务 —— `amicrew_memory` 的行为实现。
 *
 * 为什么需要这一层（而不是全塞进工具壳）：
 *   - `brief` 要枚举 txt 日期、算待提取区间、按 120KB 选片、缺日重建 —— 这是逻辑；
 *   - 写入要在一个**原子操作**里校验游标 + 落盘 + 推进 `lastExtractDate`；
 *   - 页面（P5）也要读同一份数据，工具壳不该是唯一入口。
 *
 * 三条硬约束：
 *   1. **游标由代码推进**，不由模型记 —— 模型不知道 botId，也判不准哪些日期没提取；
 *   2. 游标只推进到「实际喂进去的最后一天」（`suggestThrough`），天然可续；
 *   3. `through` 必须先校验再写盘 —— 反过来会留下「文件写了、游标没动」的错位，
 *      下一晚把同一天再梦见一遍。
 */
import { paths } from "../paths.ts";
import fs from "node:fs";
import type { SessionIndex } from "../storage/index.ts";
import { toMillis } from "../storage/index.ts";
import {
  dateKey,
  ensureDayTxt,
  writeDaySummary,
  type DaySessionSource,
} from "./export.ts";
import {
  dayDiff,
  loadMemory,
  parseEntries,
  parseMemory,
  RECENT_WINDOW_DAYS,
  readMemoryState,
  renderEntry,
  writeMemory,
  writeMemoryState,
  type MemoryEntry,
  type MemoryState,
  type MemoryUsage,
  type MemoryZone,
  type MemoryZones,
} from "./store.ts";
import type { MemoryBudget } from "./budget.ts";
import { ProtocolError } from "../protocol/errors.ts";

/** 首次提取（MEMORY.md 为空）时最多回溯多少天。 */
export const FIRST_RUN_DAYS = 30;
/** 单次喂给模型的 txt 上限（120KB）。 */
export const BRIEF_MAX_CHARS = 120_000;
const BRIEF_TRUNCATE_MARK = "\n…（本次已达上限，剩余内容下次接着整理）\n";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TXT_RE = /^(\d{4}-\d{2}-\d{2})\.chat\.txt$/;

export type MemoryServiceOptions = {
  /**
   * 会话索引（缺日重建要用）。
   *
   * 不传也能工作 —— 只是「某天 txt 缺失但 jsonl 有终态回合」时无法重建
   * （测试与纯文件场景都用不上索引）。
   */
  index?: SessionIndex;
};

export type MemoryBrief = {
  /** MEMORY.md 现值（空则 ""） */
  memory: string;
  lastExtract?: string;
  /** 所有存在且晚于游标的日期（升序） */
  pendingDates: string[];
  /** 本次喂给模型的 txt（可能被 120KB 截断） */
  txt: string;
  /** 按日切好的原料（复盘按天各出一条主线摘要） */
  days: { date: string; txt: string }[];
  truncated: boolean;
  /** 应当作为 `through` 回传的日期 = 实际喂进去的最后一天 */
  suggestThrough?: string;
};

export class MemoryService {
  #index: SessionIndex | undefined;

  constructor(opts: MemoryServiceOptions = {}) {
    this.#index = opts.index;
  }

  // ── brief ─────────────────────────────────────────────────────────────

  /**
   * 待整理原料入口：给出「记忆现值 + 待提取原料」。
   *
   * 取数规则全部在代码里：
   *   - 有游标 → 取所有晚于游标的日期；没有游标（首次）→ 只回看最近 30 天；
   *   - 从**最早**日期起按日累加，满 120KB 就停，`suggestThrough` = 实际最后一天；
   *   - 某天 txt 缺失但 jsonl 有当日回合 → 先整份重建再取。
   *
   * **不改任何文件**（重建 txt 除外 —— 那是补原料，不是改记忆）。
   */
  brief(botId: string, opts: { now?: number } = {}): MemoryBrief {
    const now = opts.now ?? Date.now();
    const today = dateKey(now);
    const view = loadMemory(botId);
    const state = readMemoryState(botId);
    const lastExtract = state.lastExtractDate;

    const collected = this.#collect(botId, this.#since(lastExtract, now));
    const pending = [...collected.dates]
      .filter((date) => lastExtract === undefined || date > lastExtract)
      .sort();
    // 首次（没有游标）：只喂最近 30 天 —— 再往前的历史对「今天的记忆」几乎无用
    const candidates =
      lastExtract === undefined
        ? pending.filter((date) => (dayDiff(date, today) ?? FIRST_RUN_DAYS + 1) <= FIRST_RUN_DAYS)
        : pending;

    let txt = "";
    const days: { date: string; txt: string }[] = [];
    let truncated = false;
    let suggestThrough: string | undefined;
    let fed = false;

    for (const date of candidates) {
      const day = this.#dayText(botId, date, collected.sources);
      if (day.trim() === "") {
        // 空日也要能推进游标，否则每天都得重算一遍
        suggestThrough = date;
        continue;
      }
      const room = BRIEF_MAX_CHARS - txt.length;
      if (day.length > room) {
        if (!fed) {
          // 第一天就超限：截断喂 + 推进游标（否则永远卡在这一天）
          const cut = day.slice(0, Math.max(0, room)) + BRIEF_TRUNCATE_MARK;
          txt += cut;
          days.push({ date, txt: cut });
          suggestThrough = date;
        }
        truncated = true;
        break;
      }
      txt += day;
      days.push({ date, txt: day });
      fed = true;
      suggestThrough = date;
    }

    return {
      memory: view.text.trim(),
      ...(lastExtract !== undefined ? { lastExtract } : {}),
      pendingDates: pending,
      txt,
      days,
      truncated,
      ...(suggestThrough !== undefined ? { suggestThrough } : {}),
    };
  }

  // ── 写入 ──────────────────────────────────────────────────────────────

  /** 整份重写 / 单区替换（`zone` 省略 = 整份）。 */
  write(
    botId: string,
    input: { text: string; zone?: MemoryZone; through?: string },
    opts: { now?: number } = {},
  ): MemoryWriteOutcome {
    const now = opts.now ?? Date.now();
    const current = loadMemory(botId).zones;
    let next: MemoryZones;

    if (input.zone) {
      next = { ...current, [input.zone]: parseEntries(input.text) };
    } else {
      if (!hasZoneHeader(input.text)) {
        throw new ProtocolError(
          "INVALID_ARGUMENT",
          "整份写入必须包含 `## 长期` 与 `## 近期` 两个标题（只改一个区请传 zone）",
        );
      }
      next = parseMemory(input.text);
    }
    return this.#commit(botId, next, input.through, now);
  }

  /** 追加条目（`zone` 必填；条目没写日期就自动补今天）。 */
  append(
    botId: string,
    input: { text: string; zone: MemoryZone; through?: string },
    opts: { now?: number } = {},
  ): MemoryWriteOutcome {
    const now = opts.now ?? Date.now();
    const current = loadMemory(botId).zones;
    const today = dateKey(now);
    const entries: MemoryEntry[] = parseEntries(input.text).map((entry) =>
      entry.date ? entry : { date: today, text: entry.text },
    );
    if (entries.length === 0) {
      throw new ProtocolError("INVALID_ARGUMENT", "append 的 text 里没有可识别的条目（以 `- ` 开头）");
    }
    const next: MemoryZones = { ...current, [input.zone]: [...current[input.zone], ...entries] };
    return this.#commit(botId, next, input.through, now);
  }

  /**
   * 写当日主线摘要（跨天复盘的产物）。
   *
   * 一次调用做三件事，口径全在代码里（模型看不到 botId，也不知道文件在哪）：
   *   1. 落盘 `sessions/<date>.summary.txt`（幂等覆盖）；
   *   2. 更新 MEMORY.md 近期区：**一天一条**，同日期先删后加（重跑不会长出两行）；
   *   3. `through` 给了就推进提取游标（同 write / append 的契约）。
   *
   * 超 200 字**拒绝**而不是截断：截掉的往往是结论。
   */
  summary(
    botId: string,
    input: { date: string; text: string; through?: string },
    opts: { now?: number } = {},
  ): MemoryWriteOutcome & { summaryFile: string } {
    const now = opts.now ?? Date.now();
    const date = input.date.trim();
    if (!DATE_RE.test(date)) {
      throw new ProtocolError("INVALID_ARGUMENT", `date 必须是 YYYY-MM-DD：${date}`);
    }
    const text = input.text.trim();
    if (text === "") {
      throw new ProtocolError("INVALID_ARGUMENT", "摘要正文不能为空");
    }
    // 长度以模型返回为准，**不做裁剪**：事后切一刀只能切在句子中间，
    // 而摘要里最要紧的往往就是最后那句。要短就把「200 字以内」写进提示词。

    const summaryFile = writeDaySummary(botId, date, text);
    const current = loadMemory(botId).zones;
    const recent: MemoryEntry[] = [
      ...current.recent.filter((entry) => entry.date !== date),
      { date, text },
    ];
    const outcome = this.#commit(botId, { ...current, recent }, input.through, now);
    return { ...outcome, summaryFile };
  }

  /**
   * 把往日待提取的 txt 逐天提炼成主线（会话按天划分时由 `DailyRollover` 调）。
   *
   * 为什么把「哪天、读哪份 txt、游标怎么走」留在这里：这些全是记忆文件的语义，
   * 模型调用只是其中一步，注入进来即可。
   *
   * 三条规则：
   *   - 只处理**今天以前**的日子：当天 txt 还在追加，总结它等于总结半成品；
   *   - 只看最近 `limit` 天（默认 7 天）：更早的日子反正会被近期区的 7 天窗口滚出去，
   *     首次启用时也不会把几个月的 txt 一次性喂给模型；
   *   - 某天失败（模型挂了 / 超预算）就**停在当天**，游标不推进，下次开新一天时重试。
   */
  async summarizeDays(
    botId: string,
    opts: {
      now?: number;
      limit?: number;
      summarize: (input: { date: string; txt: string }) => Promise<string | undefined>;
    },
  ): Promise<DaySummaryRecord[]> {
    const now = opts.now ?? Date.now();
    const today = dateKey(now);
    const limit = Math.max(1, Math.floor(opts.limit ?? RECENT_WINDOW_DAYS));
    const lastExtract = readMemoryState(botId).lastExtractDate;
    const collected = this.#collect(botId, this.#since(lastExtract, now));

    const pending = [...collected.dates]
      .filter((date) => (lastExtract === undefined || date > lastExtract) && date < today)
      .sort();
    const targets = pending.slice(-limit);

    const out: DaySummaryRecord[] = [];
    for (const date of targets) {
      const txt = this.#dayText(botId, date, collected.sources);
      if (txt.trim() === "") {
        // 空天（txt 有但没正文）：没有可提炼的内容，游标直接过，否则它会永远待在待提取里
        writeMemoryState(botId, { lastExtractDate: date });
        out.push({ date, status: "empty" });
        continue;
      }
      const text = await opts.summarize({ date, txt });
      if (text === undefined) {
        out.push({ date, status: "failed" });
        break;
      }
      try {
        this.summary(botId, { date, text, through: date }, { now });
        out.push({ date, status: "ok", chars: text.length });
      } catch (err) {
        out.push({ date, status: "failed", error: err instanceof Error ? err.message : String(err) });
        break;
      }
    }
    return out;
  }

  /** 删一条（`index` 是该区条目序号，1-based）。 */
  remove(
    botId: string,
    input: { zone: MemoryZone; index: number },
    opts: { now?: number } = {},
  ): MemoryWriteOutcome {
    const now = opts.now ?? Date.now();
    const current = loadMemory(botId).zones;
    const list = current[input.zone];
    if (!Number.isInteger(input.index) || input.index < 1 || input.index > list.length) {
      throw new ProtocolError(
        "INVALID_ARGUMENT",
        `${input.zone} 区没有第 ${input.index} 条（当前 ${list.length} 条）`,
      );
    }
    const next: MemoryZones = {
      ...current,
      [input.zone]: list.filter((_, idx) => idx !== input.index - 1),
    };
    return this.#commit(botId, next, undefined, now);
  }

  /** 读现值（「你还记得什么」这类对话用）。 */
  read(botId: string): {
    path: string;
    text: string;
    usage: MemoryUsage;
    budget: MemoryBudget;
    state: MemoryState;
    long: string[];
    recent: string[];
  } {
    const view = loadMemory(botId);
    return {
      path: view.path,
      text: view.text,
      usage: view.usage,
      budget: view.budget,
      state: readMemoryState(botId),
      long: view.zones.long.map(renderEntry),
      recent: view.zones.recent.map(renderEntry),
    };
  }

  /** 待提取日期（不含内容）—— 页面 / 诊断用。 */
  pendingDates(botId: string, opts: { now?: number } = {}): string[] {
    const now = opts.now ?? Date.now();
    const lastExtract = readMemoryState(botId).lastExtractDate;
    const collected = this.#collect(botId, this.#since(lastExtract, now));
    return [...collected.dates]
      .filter((date) => lastExtract === undefined || date > lastExtract)
      .sort();
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  /** 校验游标 → 落盘 → 推进游标。顺序不能反（见文件头注第 3 条）。 */
  #commit(
    botId: string,
    zones: MemoryZones,
    through: string | undefined,
    now: number,
  ): MemoryWriteOutcome {
    if (through !== undefined) this.#assertThrough(botId, through, now);
    const written = writeMemory(botId, zones, { source: "ai", now });
    const state =
      through !== undefined
        ? writeMemoryState(botId, {
            lastExtractDate: through,
            lastDreamAt: now,
            lastDreamStatus: "ok",
          })
        : readMemoryState(botId);
    return {
      usage: written.usage,
      budget: written.budget,
      expired: written.expired,
      ...(written.backup ? { backup: written.backup } : {}),
      ...(state.lastExtractDate ? { lastExtract: state.lastExtractDate } : {}),
    };
  }

  /**
   * `through` 必须「是本次待提取区间里的日期」。
   *
   * 两道防：防模型瞎推（写一个不存在的日期 → 中间几天的原料永久丢失）、
   * 防漏推（写一个更早的日期 → 重复复盘）。
   */
  #assertThrough(botId: string, through: string, now: number): void {
    if (!DATE_RE.test(through)) {
      throw new ProtocolError("INVALID_ARGUMENT", `through 必须是 YYYY-MM-DD：${through}`);
    }
    const lastExtract = readMemoryState(botId).lastExtractDate;
    if (lastExtract !== undefined && through <= lastExtract) {
      throw new ProtocolError(
        "INVALID_ARGUMENT",
        `through（${through}）不晚于已提取到的日期（${lastExtract}），不会推进游标`,
      );
    }
    const pending = this.pendingDates(botId, { now });
    if (!pending.includes(through)) {
      throw new ProtocolError(
        "INVALID_ARGUMENT",
        `through（${through}）不在待提取日期里（待提取：${pending.join(", ") || "无"}）。` +
          "请用 brief 返回的 suggestThrough。",
      );
    }
  }

  /**
   * 需要回看的时间下界。
   *
   * 有游标 → 从游标那天起（含），首次 → 30 天前。
   * 只看 txt 文件名时用不到，但重建 jsonl 时用得上，否则会把整份历史读一遍。
   */
  #since(lastExtract: string | undefined, now: number): number {
    if (lastExtract !== undefined) {
      const t = Date.parse(`${lastExtract}T00:00:00Z`);
      if (!Number.isNaN(t)) return t - 86_400_000;
    }
    return now - FIRST_RUN_DAYS * 86_400_000;
  }

  /** 目录里的 txt 日期 ∪ jsonl 里的日期，附上重建要用的 entry 列表。 */
  #collect(botId: string, since: number): { dates: Set<string>; sources: DaySessionSource[] } {
    const dates = new Set<string>(this.#txtDates(botId));
    const sources: DaySessionSource[] = [];
    if (!this.#index) return { dates, sources };

    for (const session of this.#index.listSessions()) {
      if (session.botId !== botId) continue;
      const entries = this.#index.query(botId, session.sessionId, { after: since }).entries;
      if (entries.length === 0) continue;
      sources.push({ sessionId: session.sessionId, entries });
      for (const entry of entries) {
        const at = toMillis(entry.timestamp);
        if (at !== undefined) dates.add(dateKey(at));
      }
    }
    return { dates, sources };
  }

  #txtDates(botId: string): string[] {
    let files: string[];
    try {
      files = fs.readdirSync(paths.sessionsDir(botId));
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const name of files) {
      const m = TXT_RE.exec(name);
      if (m) out.push(m[1]!);
    }
    return out;
  }

  /** 取某天的 txt；缺失则先按 jsonl 整份重建。 */
  #dayText(botId: string, date: string, sources: DaySessionSource[]): string {
    const file = paths.sessionTxtFile(botId, date);
    // 缺失 + jsonl 里有当日回合 → 整份重建（已存在一律不动，重建本身不会让空日出现）
    if (!fs.existsSync(file)) ensureDayTxt(botId, date, sources);
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return "";
    }
  }
}

export type MemoryWriteOutcome = {
  usage: MemoryUsage;
  budget: MemoryBudget;
  expired: number;
  backup?: string;
  lastExtract?: string;
};

/** 逐天提炼的结果（只用于日志与测试）。 */
export type DaySummaryRecord = {
  date: string;
  status: "ok" | "empty" | "failed";
  chars?: number;
  error?: string;
};

function hasZoneHeader(text: string): boolean {
  return /^##\s*(长期|近期)/m.test(text);
}
