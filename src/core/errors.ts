/**
 * 统一的业务错误：HTTP 边界只返回稳定 code / 字段 / 文案，
 * 不把上游原始异常或可能带凭据的字符串直接透传给浏览器。
 */
export interface ErrorPayload {
  code: string;
  message: string;
  field?: string;
  retryAfter?: number;
  retryable?: boolean;
  stage?: string;
}

export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly field?: string;
  readonly retryAfter?: number;
  readonly retryable: boolean;
  readonly stage?: string;

  constructor(
    code: string,
    message: string,
    options: {
      status?: number;
      field?: string;
      retryAfter?: number;
      retryable?: boolean;
      stage?: string;
    } = {},
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = options.status ?? 400;
    this.field = options.field;
    this.retryAfter = options.retryAfter;
    this.retryable = options.retryable ?? false;
    this.stage = options.stage;
  }
}

const SENSITIVE_ASSIGNMENT =
  /((?:token|ticket|cookie|authorization|password|secret|passwd)\s*[=:]\s*)(Bearer\s+)?[^\s&,;，；"'<>]+/gi;

/** 上游错误文案只作为受控说明；先去掉常见凭据样式再截断。 */
export function safeErrorMessage(error: unknown, fallback = '操作失败，请稍后重试'): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : fallback;
  const cleaned = raw
    .replace(SENSITIVE_ASSIGNMENT, '$1[已隐藏]')
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [已隐藏]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, (phone) => `${phone.slice(0, 3)}****${phone.slice(-4)}`)
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  return (cleaned || fallback).slice(0, 240);
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

export function errorPayload(error: unknown, fallbackCode = 'INTERNAL_ERROR'): ErrorPayload {
  if (error instanceof AppError) {
    return {
      code: error.code,
      message: safeErrorMessage(error),
      ...(error.field ? { field: error.field } : {}),
      ...(error.retryAfter !== undefined ? { retryAfter: error.retryAfter } : {}),
      retryable: error.retryable,
      ...(error.stage ? { stage: error.stage } : {}),
    };
  }
  return {
    code: fallbackCode,
    message: safeErrorMessage(error),
    retryable: false,
  };
}

export function errorStatus(error: unknown, fallback = 500): number {
  return error instanceof AppError ? error.status : fallback;
}
