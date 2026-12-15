/**
 * id 生成与时间工具。
 */
import crypto from "node:crypto";

const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";

/** 短随机 id，前缀便于日志辨认。 */
export function shortId(prefix: string, len = 8): string {
  const bytes = crypto.randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += BASE36[bytes[i]! % BASE36.length];
  }
  return prefix ? `${prefix}_${out}` : out;
}

/** UUID v4（clientToken 等场景）。 */
export function uuid(): string {
  return crypto.randomUUID();
}

/** 当前 Unix 毫秒。 */
export function now(): number {
  return Date.now();
}
