/**
 * 令牌桶限速：默认 qps=30（与参考一致），可调低。
 * 只约束发往 UOM 的请求，不做"预算/余额"之类的假设。
 */
export class RateLimiter {
  private readonly intervalMs: number;
  private nextAt = 0;

  constructor(qps: number) {
    if (!Number.isFinite(qps) || qps <= 0) throw new Error('qps 必须 > 0');
    this.intervalMs = 1000 / qps;
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    const wait = Math.max(0, this.nextAt - now);
    this.nextAt = Math.max(now, this.nextAt) + this.intervalMs;
    if (wait > 0) await sleep(wait, signal);
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((done, fail) => {
    if (signal?.aborted) return fail(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      done();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      fail(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
