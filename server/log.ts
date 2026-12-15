/**
 * 带时间戳的服务端日志。
 *
 * 为什么单独一个模块：原先各处的 `console.log` 直出，日志落到文件后分不清
 * 先后（尤其 cron 退避这类「隔了几分钟才发生一次」的场景）。
 *
 * 只给**服务运行期**的日志用。CLI 子命令（auth import / plugin list / --help）
 * 是人在终端里看的一次性输出，加时间戳只是噪音，仍走 console。
 */

/** 本地时间 `YYYY-MM-DD HH:mm:ss` —— 日志要能直接和用户看到的时刻对上。 */
function stamp(at: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return (
    `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())} ` +
    `${p(at.getHours())}:${p(at.getMinutes())}:${p(at.getSeconds())}`
  );
}

/** 同 console.log，前面加时间戳。 */
export function log(...args: unknown[]): void {
  console.log(`[${stamp(new Date())}]`, ...args);
}

/** 同 console.warn，前面加时间戳。 */
export function logWarn(...args: unknown[]): void {
  console.warn(`[${stamp(new Date())}]`, ...args);
}

/** 同 console.error，前面加时间戳。 */
export function logError(...args: unknown[]): void {
  console.error(`[${stamp(new Date())}]`, ...args);
}
