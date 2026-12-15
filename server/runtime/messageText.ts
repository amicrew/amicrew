/**
 * 从 pi 的 message 里提取文本 / 摘要。
 *
 * 单独成模块的原因：回合记录器（流式）和会话读侧（重建过程块）都要用同一套规则，
 * 两边各写一份必然漂移 —— 刷新前后看到的工具摘要就会不一样。
 */

/** 从 pi 的 assistant message 提取纯文本。 */
export function extractText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: string; text?: string };
    if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
  }
  return parts.join("");
}

/** 从 pi 的 assistant message 提取 thinking 文本。 */
export function extractThinking(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: string; thinking?: string };
    if (p.type === "thinking" && typeof p.thinking === "string") parts.push(p.thinking);
  }
  return parts.join("");
}

/** 参数摘要：只留结构，不留大正文。 */
export function summarizeArgs(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  try {
    const s = JSON.stringify(args);
    if (s === undefined) return undefined;
    return s.length > 500 ? `${s.slice(0, 500)}…（已截断）` : s;
  } catch {
    return undefined;
  }
}

/** 结果摘要。 */
export function summarizeResult(result: unknown): string | undefined {
  if (result === undefined || result === null) return undefined;
  if (typeof result === "string") {
    return result.length > 500 ? `${result.slice(0, 500)}…（已截断）` : result;
  }
  return summarizeArgs(result);
}
