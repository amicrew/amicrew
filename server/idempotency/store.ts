/**
 * 幂等层 —— `(method, clientToken)` 去重，24h 有效。
 *
 * 创建类命令接受 `clientToken`，同一 token 重复调用返回首次结果，
 * 不重复执行副作用（不重复建 Bot、不重复发消息）。
 *
 * 落盘：`~/.amicrew/idempotency.jsonl`（追加写）。
 * 这**不是**会话真相源 —— 它只是一个可重建的键值缓存，
 * 与「不自建 log.jsonl」的约束不冲突（会话数据仍只写 pi 原生 session JSONL）。
 */
import fs from "node:fs";
import path from "node:path";
import { paths, ensureDir } from "../paths.ts";

/** 幂等记录有效期：24 小时。 */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export type IdempotencyRecord = {
  /** `${method}#${clientToken}` */
  key: string;
  method: string;
  clientToken: string;
  /** 首次执行的结果（JSON 可序列化） */
  result: unknown;
  ts: number;
};

export class IdempotencyStore {
  #file: string;
  #map = new Map<string, IdempotencyRecord>();
  #loaded = false;

  constructor(file?: string) {
    this.#file = file ?? path.join(paths.root, "idempotency.jsonl");
  }

  /** 启动时加载（重建内存索引）。 */
  load(): void {
    if (this.#loaded) return;
    this.#loaded = true;
    let raw: string;
    try {
      raw = fs.readFileSync(this.#file, "utf8");
    } catch {
      return;
    }
    const now = Date.now();
    for (const line of raw.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const rec = JSON.parse(line) as IdempotencyRecord;
        if (typeof rec?.key !== "string" || typeof rec.ts !== "number") continue;
        if (now - rec.ts > IDEMPOTENCY_TTL_MS) continue; // 过期
        // 后写覆盖先写（同 key 刷新结果）
        this.#map.set(rec.key, rec);
      } catch {
        // 半截行（崩溃残留）跳过
      }
    }
  }

  /** 查已记录的 token；没有返回 undefined。 */
  get(method: string, clientToken: string): IdempotencyRecord | undefined {
    this.load();
    const key = `${method}#${clientToken}`;
    const rec = this.#map.get(key);
    if (!rec) return undefined;
    if (Date.now() - rec.ts > IDEMPOTENCY_TTL_MS) {
      this.#map.delete(key);
      return undefined;
    }
    return rec;
  }

  /** 记录一次执行结果。 */
  put(method: string, clientToken: string, result: unknown): void {
    this.load();
    const rec: IdempotencyRecord = {
      key: `${method}#${clientToken}`,
      method,
      clientToken,
      result,
      ts: Date.now(),
    };
    this.#map.set(rec.key, rec);
    this.#append(rec);
  }

  #append(rec: IdempotencyRecord): void {
    try {
      ensureDir(path.dirname(this.#file));
      fs.appendFileSync(this.#file, `${JSON.stringify(rec)}\n`, "utf8");
    } catch {
      // 落盘失败不影响主流程（内存里还有）
    }
  }

  /** 清理过期记录（启动时调用）。 */
  prune(): number {
    this.load();
    const now = Date.now();
    let removed = 0;
    for (const [key, rec] of this.#map) {
      if (now - rec.ts > IDEMPOTENCY_TTL_MS) {
        this.#map.delete(key);
        removed++;
      }
    }
    return removed;
  }

  /** 内存条目数（测试用）。 */
  get size(): number {
    this.load();
    return this.#map.size;
  }
}
