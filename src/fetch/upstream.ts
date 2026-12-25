/**
 * 与 UOM 上游通信的最小客户端（可注入 base/fetch，便于本地 mock 测试）。
 */
export const DEFAULT_UOM_BASE = 'https://uom.caac.gov.cn';

export type UpstreamKind = 'offline' | 'unauthorized' | 'invalid-response' | 'rejected';

export class UpstreamError extends Error {
  readonly kind: UpstreamKind;
  constructor(message: string, kind: UpstreamKind) {
    super(message);
    this.kind = kind;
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
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.base}${path}`, {
        ...init,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new UpstreamError('无法连接 UOM', 'offline');
    }
    if (response.status === 401 || response.status === 403) {
      throw new UpstreamError('UOM 登录凭据已失效', 'unauthorized');
    }
    if (response.status >= 500) {
      throw new UpstreamError(`UOM 服务暂不可用 (${response.status})`, 'offline');
    }
    return response;
  }

  async fetchJson<T = unknown>(path: string, init: RequestInit = {}, timeoutMs?: number): Promise<T> {
    const response = await this.fetch(path, init, timeoutMs);
    try {
      return (await response.json()) as T;
    } catch {
      throw new UpstreamError('UOM 返回了非 JSON 响应', 'invalid-response');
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
