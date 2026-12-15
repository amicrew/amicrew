/**
 * 前端字数口径 —— 与 `server/memory/store.ts` 的 `parseEntries` + `renderEntry` + `usageOf`
 * **逐条对齐**（页面要边打字边显示，不能每敲一个字调一次服务端）。
 *
 * 规则（两边必须一致，`test/memory-p5.test.ts` 里有两边对比的用例）：
 *   - 条目 = `- ` 开头的行 + 其后的缩进续行；
 *   - 字数 = 条目正文字符数之和，**不含** `## 长期` / `## 近期` 标题行与空行；
 *   - 续行落盘时缩进两格、条目之间换行 —— 长度口径照此计入；
 *   - 第一个区标题之前的行、以及非条目自由行一律不计（服务端解析时也会丢弃）。
 *
 * 服务端仍是唯一权威：保存时由它校验预算，这里只是「打字时的仪表盘」。
 */
export type MemoryUsageView = { long: number; recent: number; total: number };

export const ZONE_HEADERS: Record<"long" | "recent", string> = {
  long: "## 长期",
  recent: "## 近期",
};

const FENCE = /^```[\w-]*$/;
const ENTRY_WITH_DATE = /^-\s+\[(\d{4}-\d{2}-\d{2})\]\s*(.*)$/;
const ENTRY_NO_DATE = /^-\s+(.*)$/;

export function usageFromText(text: string): MemoryUsageView {
  const out = { long: 0, recent: 0, total: 0 };
  let zone: "long" | "recent" | null = null;
  let current: { zone: "long" | "recent"; lines: string[] } | null = null;

  const flush = (): void => {
    if (!current) return;
    const [first, ...rest] = current.lines;
    let len = first!.length;
    for (const line of rest) len += 1 + (line === "" ? 0 : 2 + line.length);
    out[current.zone] += len;
    current = null;
  };

  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (FENCE.test(line.trim())) continue;
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (/^#{1,6}\s/.test(trimmed)) {
      const key = (Object.keys(ZONE_HEADERS) as ("long" | "recent")[]).find(
        (k) => ZONE_HEADERS[k] === trimmed,
      );
      if (key) {
        flush();
        zone = key;
      }
      continue;
    }
    if (!zone) continue;
    const withDate = ENTRY_WITH_DATE.exec(line);
    const bare = withDate ? null : ENTRY_NO_DATE.exec(line);
    if (withDate || bare) {
      flush();
      current = {
        zone,
        lines: [withDate ? `- [${withDate[1]}] ${withDate[2]!.trim()}` : `- ${bare![1]!.trim()}`],
      };
      continue;
    }
    if (/^\s/.test(line) && current) current.lines.push(line.trim());
  }
  flush();
  out.total = out.long + out.recent;
  return out;
}
