/**
 * 会话文件读写器 —— pi 原生 JSONL（每行一条 entry）。
 *
 * pi 原生 session JSONL 是**唯一真相**，
 * amicrew 的产品元数据以 `custom` / `custom_message` entry 形式写入同一文件，
 * 不自建 log.jsonl。
 *
 * 关键性质：
 *   - 追加写：每条 entry 一行 JSON。
 *   - 崩溃容错：最后一行不完整时丢弃该行，不报错（与 pi 自身容错一致）。
 *   - 精确读取：按 (offset, length) 定位单条 entry，无需全量解析。
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDir } from "../paths.ts";

/** 时间戳归一为毫秒（pi 存 ISO 字符串，协议用毫秒数）。 */
function toMillis(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const t = Date.parse(value);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

/** 一条 entry 在文件中的位置信息（定长元数据，正文不缓存）。 */
export type EntryLocator = {
  /** entry 自身的 id（若 entry 内有 id 字段） */
  entryId?: string;
  /** entry 类型：message / custom / custom_message / compaction / usage 等 */
  type: string;
  /** 该行在文件中的起始字节偏移 */
  offset: number;
  /** 该行的字节长度（含换行符） */
  length: number;
  /** entry 内的时间戳（毫秒），取不到则为 undefined */
  timestamp?: number;
  /** 该行是否解析失败（半截行） */
  truncated?: boolean;
};

export type SessionEntry = {
  id?: string;
  type: string;
  /**
   * 落盘时间戳。
   *
   * pi 写的是 **ISO 字符串**（`new Date().toISOString()`，见 pi 的
   * `session-manager.js` 的 `SessionEntryBase.timestamp`）—— 不是毫秒数。
   * 早先这里声明成 `number`，与 pi 的实际格式对不上，导致按 pi 真实格式构造
   * entry 的测试过不了 `tsc`。取毫秒统一走 `toMillis()`（storage/index.ts），
   * 它两种形态都认。
   */
  timestamp?: number | string;
  [key: string]: unknown;
};

export class SessionFile {
  readonly file: string;
  #fd: number | undefined;

  constructor(file: string) {
    this.file = file;
  }

  /** 打开（创建）文件，返回 fd。 */
  open(): number {
    if (this.#fd === undefined) {
      ensureDir(path.dirname(this.file));
      this.#fd = fs.openSync(this.file, "a+");
    }
    return this.#fd;
  }

  close(): void {
    if (this.#fd !== undefined) {
      fs.closeSync(this.#fd);
      this.#fd = undefined;
    }
  }

  /** 追加一条 entry（原子的一行写）。 */
  append(entry: SessionEntry): void {
    const fd = this.open();
    const line = `${JSON.stringify(entry)}\n`;
    fs.writeSync(fd, line, null, "utf8");
  }

  /** 追加一条原始 JSON 行（调用方保证是完整 JSON）。 */
  appendRaw(line: string): void {
    const fd = this.open();
    fs.writeSync(fd, line.endsWith("\n") ? line : `${line}\n`, null, "utf8");
  }

  /** 文件大小（字节）。 */
  size(): number {
    try {
      return fs.statSync(this.file).size;
    } catch {
      return 0;
    }
  }

  exists(): boolean {
    return fs.existsSync(this.file);
  }

  /**
   * 扫描全文件，建立 entry 定位表。
   *
   * 逐行读取并记录每行的 (offset, length)；尝试解析以提取 id / type / timestamp。
   * **最后一行不完整时丢弃**（崩溃残留），并标记 truncated。
   */
  scan(): EntryLocator[] {
    if (!fs.existsSync(this.file)) return [];
    const raw = fs.readFileSync(this.file, "utf8");
    const locators: EntryLocator[] = [];

    let offset = 0;
    let lineStart = 0;
    let lineNo = 0;

    while (lineStart < raw.length) {
      const nl = raw.indexOf("\n", lineStart);
      const isLastWithoutNewline = nl === -1;
      const lineEnd = isLastWithoutNewline ? raw.length : nl;
      const line = raw.slice(lineStart, lineEnd);
      const length = Buffer.byteLength(line, "utf8") + (isLastWithoutNewline ? 0 : 1);

      lineNo++;
      if (line.trim() === "") {
        // 空行：跳过但计入偏移
        offset += length;
        lineStart = lineEnd + 1;
        continue;
      }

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
        locators.push(locator);
      } catch {
        // 半截行（崩溃残留）：丢弃该行，不让整次扫描失败
        const locator: EntryLocator = {
          type: "unknown",
          offset,
          length,
          truncated: true,
        };
        locators.push(locator);
      }

      offset += length;
      lineStart = lineEnd + 1;
    }

    return locators;
  }

  /**
   * 精确读取一条 entry。
   * 用 fd + position 读，不受文件后续追加影响。
   */
  readAt(locator: EntryLocator): SessionEntry | undefined {
    if (locator.truncated) return undefined;
    let fd: number;
    try {
      fd = fs.openSync(this.file, "r");
    } catch {
      return undefined;
    }
    try {
      const buf = Buffer.alloc(locator.length);
      const read = fs.readSync(fd, buf, 0, locator.length, locator.offset);
      if (read <= 0) return undefined;
      const line = buf.toString("utf8").replace(/\r?\n$/, "");
      if (line.trim() === "") return undefined;
      return JSON.parse(line) as SessionEntry;
    } catch {
      return undefined;
    } finally {
      fs.closeSync(fd);
    }
  }

  /** 全量读取所有可解析的 entry（顺序）。 */
  readAll(): SessionEntry[] {
    const out: SessionEntry[] = [];
    for (const loc of this.scan()) {
      const entry = this.readAt(loc);
      if (entry) out.push(entry);
    }
    return out;
  }

  /** 删除文件（测试用）。 */
  unlink(): void {
    this.close();
    try {
      fs.unlinkSync(this.file);
    } catch {
      /* ignore */
    }
  }
}
