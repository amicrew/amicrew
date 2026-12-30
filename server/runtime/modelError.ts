/**
 * 模型错误分类 —— 把 provider 错误文本归一成 amicrew 能处理的类别。
 *
 * 背景：
 *   pi 把 provider 异常（429 / 401 / 5xx …）包成一条 assistant message：
 *   `stopReason: "error"` + `errorMessage`（形如 `429: {"error":{...}}`）。
 *   amicrew 之前**不读**这两个字段 → 所有模型错误都被当成「回合正常结束但零输出」，
 *   429 在 UI 和飞书上完全静默。
 *
 * 分类用两道筛：
 *   ① 上游依赖的 `isRetryableAssistantError`（官方分类器）：
 *      「配额 / 订阅 / 账单耗尽」判为**不可重试**（几小时后重置），
 *      「瞬时限流 / 5xx / 网络抖动」判为可重试。
 *      —— 它是直接依赖，本文件只调用，不复刻其正则表。
 *   ② 本文件的关键字表：把「不可重试」再细分为
 *      配额耗尽 / 凭证失效 / 上下文超限 / 其它。
 *
 * 分类只做**归一**，不做重试：
 *   - 瞬时错误由 pi 自己退避重试（`retryAssistantCall`）；
 *   - 配额耗尽要等额度重置，交回用户手动重试或切模型（不自动续跑）。
 */
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ErrorCode } from "../protocol/errors.ts";

/** 模型错误类别。 */
export type ModelErrorKind =
  /** 配额 / 订阅 / 账单耗尽 —— 要等额度重置。 */
  | "quota_exhausted"
  /** 瞬时问题：限流 / 5xx / 网络抖动 —— 等一会儿就好。 */
  | "rate_limited"
  /** 凭证无效或过期。 */
  | "auth"
  /** 上下文超出模型长度上限。 */
  | "context_overflow"
  /** 其它错误。 */
  | "other";

/**
 * provider 原文的保留上限（分类用 + 展示用同一个口径）。
 *
 * 别调小：参数超限这类错误，提供商的真实上限（如 `max_tokens 上限为 8192`）
 * 往往写在原始文本的中后段，`400 {...}` 这类前缀已经占掉一大截，
 * 截到 200 字会把关键数字切掉，用户就不知道该改多少。
 */
const RAW_LIMIT = 500;

export type ModelErrorInfo = {
  kind: ModelErrorKind;
  /** provider HTTP 状态码（能解析出来时）。 */
  status?: number;
  /** provider 原始文本（截断到 500 字）。 */
  raw: string;
  /** 可直接展示的中文短句。 */
  summary: string;
  /** 瞬时可重试（等几秒就好，不需要等额度重置）。 */
  retryable: boolean;
};

/**
 * 配额耗尽特征（与上游分类器的「不可重试限额」口径对齐）。
 *
 * 关键：同一个 `rate_limit_error` 外层类型，厂商会同时用它装
 * 「瞬时限流」和「额度用完」—— 两者只能靠**正文语义**区分。
 * 例（MiniMax 真实返回，2026-11-22）：
 *   Error: 429 {"type":"error","error":{"type":"rate_limit_error",
 *   "message":"当前已达到 Token Plan 用量上限。为避免调用中断，请升级 Token Plan 套餐，或购买积分补充用量..."}}
 * → 命中「用量上限 / 套餐 / 积分」→ 配额耗尽（不是瞬时限流）。
 */
const QUOTA_RE = new RegExp(
  [
    // 英文
    "\\bquota\\b",
    "insufficient[_\\s]?quota",
    "usage[_\\s]?limit",
    "out of budget",
    "\\bbilling\\b",
    "available balance",
    "monthly usage",
    "freeusage",
    "gousage",
    'code"?\\s*:\\s*"?1308',
    // MiniMax 的额度用尽错误码（2026-11-22 实测样本：正文末尾带 (2067)）
    "\\(2067\\)",
    // 中文（MiniMax / 智谱等国内厂商）
    "用量上限",
    "已达上限",
    "用量已达",
    "额度",
    "配额",
    "限额",
    "积分",
    "套餐",
  ].join("|"),
  "i",
);

/** 凭证问题特征。 */
const AUTH_RE =
  /invalid[_\s]?api[_\s]?key|unauthorized|authentication failed|invalid[_\s]?token|expired[_\s]?token|permission[_\s]?denied|\b401\b|\b403\b/i;

/** 上下文超限特征。 */
const CONTEXT_RE =
  /context[_\s]?length|maximum context|context[_\s]?window|too many tokens|context_length_exceeded|prompt is too long/i;

/**
 * 从 provider 文本里解析 HTTP 状态码。
 *
 * 兼容几种形态（真实样本）：
 *   `Error: 429 {"type":"error",…}`   ← MiniMax
 *   `429: {"error":{…}}`              ← 上游 formatProviderError
 *   `429 Too Many Requests`           ← OpenAI SDK
 *   `status: 429`                     ← 少见
 *
 * 只取**第一个**匹配 —— body 里可能还有别的 3 位数字（如错误码 2067）。
 */
export function parseProviderStatus(raw: string): number | undefined {
  const m = /(?:^|\bError:\s*|\bHTTP\s+|\bstatus(?:\s*code)?\s*:?\s*)(\d{3})\b/i.exec(raw);
  if (!m) return undefined;
  const code = Number.parseInt(m[1]!, 10);
  if (code >= 400 && code <= 599) return code;
  return undefined;
}

function detectKind(raw: string, status: number | undefined, message: AssistantMessage): ModelErrorKind {
  // 顺序要紧：配额文本可能同时带 429，必须先判配额。
  if (QUOTA_RE.test(raw)) return "quota_exhausted";
  if (AUTH_RE.test(raw)) return "auth";
  if (CONTEXT_RE.test(raw)) return "context_overflow";
  if (status === 429) return "rate_limited";
  if (isRetryableAssistantError(message)) return "rate_limited";
  return "other";
}

function summaryFor(kind: ModelErrorKind, status: number | undefined): string {
  switch (kind) {
    case "quota_exhausted":
      return "模型配额已耗尽";
    case "rate_limited":
      return status === 429 ? "模型请求过于频繁（限流）" : "模型服务暂时不可用";
    case "auth":
      return "模型凭证无效或已过期";
    case "context_overflow":
      return "上下文超出模型长度上限";
    default:
      return "模型调用失败";
  }
}

/**
 * 归一化一条 assistant message 里的模型错误。
 *
 * 不是错误（`stopReason !== "error"`）返回 undefined —— 调用方据此知道
 * 「这轮没有模型错误」，不必改状态。
 */
export function classifyModelError(message: unknown): ModelErrorInfo | undefined {
  if (!message || typeof message !== "object") return undefined;
  const raw0 = (message as { stopReason?: unknown }).stopReason;
  if (raw0 !== "error") return undefined;

  const raw = truncate(
    typeof (message as { errorMessage?: unknown }).errorMessage === "string"
      ? ((message as { errorMessage: string }).errorMessage)
      : "",
    RAW_LIMIT,
  );
  const status = parseProviderStatus(raw);
  const kind = detectKind(raw, status, message as AssistantMessage);

  return {
    kind,
    ...(status !== undefined ? { status } : {}),
    raw,
    summary: summaryFor(kind, status),
    // 配额耗尽 / 凭证 / 上下文超限都不是「等几秒就好」。
    retryable: kind === "rate_limited",
  };
}

/** 错误类别 → amicrew 协议错误码。 */
export function modelErrorCode(info: ModelErrorInfo): ErrorCode {
  switch (info.kind) {
    case "quota_exhausted":
    case "rate_limited":
      return "RATE_LIMITED";
    case "auth":
      return "UNAUTHORIZED";
    case "context_overflow":
      return "PAYLOAD_TOO_LARGE";
    default:
      return "INTERNAL";
  }
}

/** 展示文案：一句中文 + provider 原文（截断）。 */
export function formatModelErrorMessage(info: ModelErrorInfo): string {
  const raw = info.raw.trim();
  if (!raw) return info.summary;
  return `${info.summary}：${truncate(raw, RAW_LIMIT)}`;
}

/**
 * 是否属于「配额耗尽」——
 * 这类错误等不到自动恢复，只能等额度重置后由用户手动重试。
 */
export function isQuotaExhausted(info: ModelErrorInfo): boolean {
  return info.kind === "quota_exhausted";
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}
