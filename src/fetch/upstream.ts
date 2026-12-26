/**
 * 与 UOM 上游通信的最小客户端（可注入 base/fetch，便于本地 mock 测试）。
 */
export const DEFAULT_UOM_BASE = 'https://uom.caac.gov.cn';

export type UpstreamKind = 'offline' | 'unauthorized' | 'invalid-response' | 'rejected';

export class UpstreamError extends Error {
  readonly kind: UpstreamKind;
  readonly status?: number;
  readonly code: string;
  readonly stage?: string;
  readonly retryable: boolean;
  constructor(
    message: string,
    kind: UpstreamKind,
    options: { status?: number; code?: string; stage?: string; retryable?: boolean } = {},
  ) {
    super(message);
    this.name = 'UpstreamError';
    this.kind = kind;
    this.status = options.status;
    this.code = options.code ?? kind.toUpperCase().replace('-', '_');
    this.stage = options.stage;
    this.retryable = options.retryable ?? (kind === 'offline' || kind === 'invalid-response');
  }
}

export interface UomClientOptions {
  base?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  userAgent?: string;
}

export class UomClient {
  readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly userAgent: string;

  constructor(options: UomClientOptions = {}) {
    this.base = (options.base ?? process.env.UOMCAP_UOM_BASE ?? DEFAULT_UOM_BASE).replace(/\/$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.userAgent = options.userAgent ?? 'uomcap/0.1.0 (personal offline map tool)';
  }

  async fetch(path: string, init: RequestInit = {}, timeoutMs = this.timeoutMs): Promise<Response> {
    const headers = new Headers(init.headers);
    if (!headers.has('Accept')) headers.set('Accept', 'application/json, text/plain, */*');
    headers.set('Referer', `${this.base}/`);
    headers.set('User-Agent', this.userAgent);
    const callerSignal = init.signal;
    if (callerSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.base}${path}`, {
        ...init,
        headers,
        signal,
      });
    } catch (error) {
      if (callerSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (timeoutSignal.aborted) {
        throw new UpstreamError('UOM 请求超时', 'offline', { code: 'NETWORK_TIMEOUT', retryable: true });
      }
      throw new UpstreamError('无法连接 UOM', 'offline', { code: 'NETWORK_UNAVAILABLE', retryable: true });
    }
    if (response.status === 401 || response.status === 403) {
      throw new UpstreamError('UOM 登录凭据已失效', 'unauthorized', { status: response.status, code: 'SESSION_EXPIRED' });
    }
    if (response.status === 429) {
      throw new UpstreamError('UOM 请求过于频繁 (429)', 'offline', {
        status: 429,
        code: 'RATE_LIMITED',
        retryable: true,
      });
    }
    if (response.status >= 500) {
      throw new UpstreamError(`UOM 服务暂不可用 (${response.status})`, 'offline', {
        status: response.status,
        code: 'UPSTREAM_UNAVAILABLE',
        retryable: true,
      });
    }
    if (response.status >= 400) {
      throw new UpstreamError(`UOM 拒绝了请求 (${response.status})`, 'rejected', {
        status: response.status,
        code: 'UPSTREAM_REJECTED',
      });
    }
    return response;
  }

  async fetchJson<T = unknown>(path: string, init: RequestInit = {}, timeoutMs?: number): Promise<T> {
    const response = await this.fetch(path, init, timeoutMs);
    try {
      return (await response.json()) as T;
    } catch {
      throw new UpstreamError('UOM 返回了非 JSON 响应', 'invalid-response', {
        code: 'UPSTREAM_INVALID_RESPONSE',
        retryable: true,
      });
    }
  }

  async fetchBytes(path: string, init: RequestInit = {}, timeoutMs?: number): Promise<{ bytes: Uint8Array; contentType: string; status: number }> {
    const response = await this.fetch(path, init, timeoutMs);
    const buffer = await response.arrayBuffer();
    return {
      bytes: new Uint8Array(buffer),
      contentType: response.headers.get('content-type') ?? '',
      status: response.status,
    };
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && (error.name === 'AbortError' || error.message === 'aborted'))
  );
}
