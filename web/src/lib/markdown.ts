/**
 * Markdown 渲染管线。
 *
 *   marked 解析 → 自定义 renderer（链接协议白名单）→ DOMPurify 净化 → innerHTML。
 *
 * 为什么必须净化：正文来自模型输出，也可能来自被读取的项目文件，
 * `<script>` / `<img onerror>` 之类载荷直接进 innerHTML 会执行。
 *
 * 注意：DOMPurify 依赖浏览器的 HTML 解析器实现，精简 DOM 环境
 * （happy-dom 等）下净化会失效 —— 本管线只在真实浏览器里跑。
 *
 * 为什么不用 react-markdown 之类的 React 渲染器：在本项目属于额外一层
 * 抽象与体积，而 marked 的 token→HTML 已足够。
 *
 * 解析前多一道 **表格宽松化**（normalizeTables）——
 * 模型输出的表格语法经常差一口气，marked 认不出来就整块当纯文本展示
 * （详见 normalizeTables 的注释）。
 */
import DOMPurify from "dompurify";
import { marked } from "marked";

const mdRenderer = new marked.Renderer();

/** HTML 属性值转义（& " < >）——href/title 拼进标签前必须转义，防属性逃逸注入。 */
function escapeHtmlAttr(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * href 协议白名单：http/https/mailto。
 * 其余（javascript: / data: / vbscript: / 未知协议）→ null，调用方降级为纯文本。
 * 控制字符与空白也要拒：`java\nscript:` 能绕过协议正则。
 */
function safeHref(href: string): string | null {
  const trimmed = href.trim();
  if (/[\u0000-\u0020]/.test(trimmed)) return null;
  return /^(https?:|mailto:)/i.test(trimmed) ? trimmed : null;
}

mdRenderer.link = ({ href, title, tokens }) => {
  const text = tokens.map((t) => t.raw).join("");
  const safe = safeHref(href);
  if (!safe) return text;
  const titleAttr = title ? ` title="${escapeHtmlAttr(title)}"` : "";
  return `<a href="${escapeHtmlAttr(safe)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${text}</a>`;
};

// ── 表格宽松化 ─────────────────────────────────────────────────
//
// marked 解析表格很挑：表头行必须独占一行、列数必须与分隔行一致，
// 否则整块当普通段落处理 —— 界面上就是「竖线原样展示」。
// 模型输出最常见的两种「差一口气」：
//
//   1. 表头粘在上一行文字后面：   ## 现状| 环节 | 状态 |
//   2. 缺分隔行：                 | a | b |  ← 后面直接跟数据行
//
// 这里在解析前把文本修回标准表格语法。判据保守：只改**确定是坏表格**的行，
// 宁可留着原样，也不把正常段落改成表格。

/** 代码块围栏（围栏内的竖线不是表格）。 */
const FENCE_RE = /^\s*(```|~~~)/;

/** 拆出单元格（去掉首尾竖线）。 */
function cells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

/** 是否是分隔行（|---|---| / :---: / ---:）。 */
function isDelimiterRow(line: string): boolean {
  const cs = cells(line);
  return cs.length > 0 && cs.every((c) => /^:?-{1,}:?$/.test(c));
}

/** 是否像一行表格（含竖线且非空）。 */
function isRowLine(line: string): boolean {
  return line.includes("|") && line.trim().length > 0;
}

/** 前缀是否像一个独立块（标题 / 引用 / 列表）—— 是的话可以放心拆出来单独成行。 */
function isBlockPrefix(prefix: string): boolean {
  return /^(#{1,6}\s|>|[-*+]\s|\d+\.\s)/.test(prefix.trim());
}

/**
 * 修一段连续的「表格行」。
 *
 * @returns 修好的行（没坏就原样返回）。
 */
function fixTableRun(run: string[]): string[] {
  if (run.length < 2) return run;
  const header = run[0] ?? "";
  const rest = run.slice(1);

  // 情况 1：分隔行在位 —— 但表头比它多出内容（表头粘了前面的文字）
  const delim = rest[0] ?? "";
  if (isDelimiterRow(delim)) {
    const cols = cells(delim).length;
    const headCells = cells(header);
    if (headCells.length <= cols) return run;

    const extra = headCells.length - cols;
    // 数据行的列数与分隔行一致 → 多出来的确实是前缀
    const dataWidths = new Set(run.slice(2).map((l) => cells(l).length));
    const dataMatches =
      dataWidths.size === 0 || (dataWidths.size === 1 && dataWidths.has(cols));
    const prefix = headCells.slice(0, extra).join(" ");
    if (!dataMatches && !isBlockPrefix(prefix)) return run;

    // 用原文切分，保住前缀里的原样文字
    const raw = header.split("|");
    const lead = header.trim().startsWith("|") ? raw.slice(1) : raw;
    const body = header.trim().endsWith("|") ? lead.slice(0, -1) : lead;
    const prefixText = body.slice(0, extra).join("|").trim();
    const headerText = `| ${body.slice(extra).join(" | ").trim()} |`;
    return [prefixText, headerText, ...rest];
  }

  // 情况 2：缺分隔行 —— 列数一致且以竖线开头时补一行
  const widths = run.map((l) => cells(l).length);
  const width = widths[0] ?? 0;
  const uniform = widths.every((w) => w === width);
  if (width >= 2 && uniform && header.trim().startsWith("|")) {
    return [header, `| ${Array(width).fill("---").join(" | ")} |`, ...rest];
  }

  return run;
}

/**
 * 表格宽松化 —— 把不标准的表格语法修回标准语法。
 *
 * 只处理块级的连续竖线行；代码块围栏内的内容不动。
 */
export function normalizeTables(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; ) {
    const line = lines[i] ?? "";
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      out.push(line);
      i++;
      continue;
    }
    if (inFence || !isRowLine(line)) {
      out.push(line);
      i++;
      continue;
    }

    // 收集连续的表格行
    const run: string[] = [];
    let j = i;
    while (j < lines.length) {
      const l = lines[j];
      if (l === undefined || !isRowLine(l) || FENCE_RE.test(l)) break;
      run.push(l);
      j++;
    }
    out.push(...fixTableRun(run));
    i = j;
  }
  return out.join("\n");
}

/**
 * markdown → 净化后的 HTML。
 *
 * breaks: true —— 单个换行即换行（模型输出里单换行的换行意图很常见）。
 */
export function renderMarkdown(text: string): string {
  const src = normalizeTables(text);
  return DOMPurify.sanitize(marked.parse(src, { breaks: true, renderer: mdRenderer }) as string);
}
