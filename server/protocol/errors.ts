/**
 * 错误码注册表 —— 单一来源，双向校验。
 *
 * 约束：每个码必须在此登记；协议文档改了要同步这里，并跑 protocol-registry 测试。
 */

export const ERROR_CODES = [
  "INVALID_ARGUMENT",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "PAYLOAD_TOO_LARGE",
  "RATE_LIMITED",
  "NOT_FOUND",
  "CONFLICT",
  "BOT_BUSY",
  "TURN_NOT_FOUND",
  "PRIMARY_BOT_IMMUTABLE",
  "SCOPE_VIOLATION",
  "DUPLICATE_TOKEN",
  "TIMEOUT",
  "UNSUPPORTED",
  "MODEL_UNAVAILABLE",
  "INTERNAL",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** 可重试的错误码。 */
const RETRYABLE = new Set<ErrorCode>(["RATE_LIMITED", "BOT_BUSY", "TIMEOUT", "INTERNAL"]);

export function isRetryable(code: ErrorCode): boolean {
  return RETRYABLE.has(code);
}

/** 错误码 → HTTP 状态码。 */
const HTTP_STATUS: Record<ErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  NOT_FOUND: 404,
  CONFLICT: 409,
  BOT_BUSY: 409,
  TURN_NOT_FOUND: 409,
  PRIMARY_BOT_IMMUTABLE: 409,
  SCOPE_VIOLATION: 403,
  DUPLICATE_TOKEN: 409,
  TIMEOUT: 504,
  UNSUPPORTED: 501,
  MODEL_UNAVAILABLE: 409,
  INTERNAL: 500,
};

export function httpStatusFor(code: ErrorCode): number {
  return HTTP_STATUS[code];
}

export type ProtocolErrorShape = {
  code: ErrorCode;
  message: string;
  data?: unknown;
};

/**
 * 协议错误。`message` 为英文可读文本（i18n 由客户端按 code 映射）。
 */
export class ProtocolError extends Error {
  readonly code: ErrorCode;
  readonly data?: unknown;

  constructor(code: ErrorCode, message: string, data?: unknown) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }

  toJSON(): ProtocolErrorShape {
    return this.data !== undefined
      ? { code: this.code, message: this.message, data: this.data }
      : { code: this.code, message: this.message };
  }
}

export function isProtocolError(err: unknown): err is ProtocolError {
  return err instanceof ProtocolError;
}
