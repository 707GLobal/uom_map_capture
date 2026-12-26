/**
 * 官方 WMS：6 组省级图层叠加，输出 png8 + transparent。
 * 与参考实现同一套参数（layers/styles/EPSG:3857/bbox）。
 */
import { tileToMercBBox } from '../core/bbox.ts';
import { alphaMaskFromPng } from '../core/png.ts';
import { UomClient, UpstreamError } from './upstream.ts';
import type { RateLimiter } from './limiter.ts';

export const WMS_PATH = '/map/airspace/wms';
export const STYLE_NAME = 'QGSFKYFW:shifeikongyu';
export const LAYER_GROUPS: string[][] = [
  ['120000', '130000', '140000', '150000'],
  ['210000', '220000', '230000'],
  ['310000', '320000', '330000', '340000', '350000', '360000', '370000'],
  ['410000', '420000', '430000', '440000', '450000', '460000'],
  ['500000', '510000', '520000', '530000', '540000'],
  ['610000', '620000', '630000', '640000', '650000'],
];

export function buildWmsPath(z: number, x: number, y: number, size: number, token: string, codes: string[]): string {
  const bbox = tileToMercBBox(z, x, y);
  const layers = codes.map((code) => `QGSFKYFW:sf${code}`);
  const query = new URLSearchParams({
    token,
    service: 'WMS',
    request: 'GetMap',
    layers: layers.join(','),
    styles: layers.map(() => STYLE_NAME).join(','),
    format: 'image/png8',
    transparent: 'true',
    version: '1.1.0',
    srs: 'EPSG:3857',
    width: String(size),
    height: String(size),
    bbox: `${bbox.minx},${bbox.miny},${bbox.maxx},${bbox.maxy}`,
  });
  return `${WMS_PATH}?${query}`;
}

export interface FetchMaskOptions {
  size: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 真正按 HTTP 请求节流的令牌桶；每发一组 WMS 前 acquire。 */
  limiter?: RateLimiter;
  /** 每次真正发出 WMS HTTP 请求前回调（重试也会再次回调）。 */
  onHttpRequest?: (info: { groupIndex: number; layerCount: number }) => void;
  /** 每组请求的脱敏结果，用于诊断日志，不包含带 token 的 URL。 */
  onGroup?: (result: WmsGroupResult) => void;
}

export interface WmsGroupResult {
  groupIndex: number;
  layerCount: number;
  outcome: 'ok' | 'failed' | 'unauthorized';
  httpStatus?: number;
  contentType?: string;
  bytes?: number;
  durationMs: number;
  width?: number;
  height?: number;
  errorCode?: string;
  /** 失败时的真实原因（不含凭据），便于直接定位问题。 */
  message?: string;
}

/** 请求一个 root 的 6 组图层并合并为二值 mask */
export async function fetchSupertileMask(
  client: UomClient,
  token: string,
  z: number,
  x: number,
  y: number,
  options: FetchMaskOptions,
): Promise<Uint8Array> {
  const size = options.size;
  const merged = new Uint8Array(size * size);
  for (const [groupIndex, codes] of LAYER_GROUPS.entries()) {
    const startedAt = Date.now();
    if (options.limiter) await options.limiter.acquire(options.signal);
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const path = buildWmsPath(z, x, y, size, token, codes);
    options.onHttpRequest?.({ groupIndex, layerCount: codes.length });
    let response: Awaited<ReturnType<UomClient['fetchBytes']>> | null = null;
    let reported = false;
    const report = (result: WmsGroupResult): void => {
      reported = true;
      options.onGroup?.(result);
    };
    try {
      response = await client.fetchBytes(
        path,
        {
          headers: { Accept: 'image/png,image/*;q=0.8,*/*;q=0.5', Referer: `${client.base}/web_pub/spaceIndex` },
          signal: options.signal,
        },
        options.timeoutMs ?? Math.max(15_000, (size / 256) * 5_000),
      );
      const contentType = response.contentType;
      if (response.status === 200 && contentType.startsWith('image/png')) {
        let decoded: ReturnType<typeof alphaMaskFromPng>;
        try {
          decoded = alphaMaskFromPng(response.bytes);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new UpstreamError(`WMS 返回的 PNG 无法解码：${reason}`, 'invalid-response', {
            code: 'WMS_PNG_DECODE_FAILED',
            status: response.status,
            retryable: false,
          });
        }
        const { width, height, mask } = decoded;
        if (width !== size || height !== size) {
          throw new UpstreamError(`WMS 返回瓦片尺寸不符：${width}x${height}，期望 ${size}x${size}`, 'invalid-response', {
            code: 'WMS_TILE_SIZE_MISMATCH',
            status: response.status,
          });
        }
        for (let i = 0; i < mask.length; i += 1) if (mask[i]) merged[i] = 1;
        report({
          groupIndex,
          layerCount: codes.length,
          outcome: 'ok',
          httpStatus: response.status,
          contentType,
          bytes: response.bytes.byteLength,
          durationMs: Date.now() - startedAt,
          width,
          height,
        });
        continue;
      }
      // 200 + JSON code=401 也视为 token 失效
      let rejected = false;
      if (response.status === 200 && contentType.includes('json')) {
        try {
          const parsed = JSON.parse(new TextDecoder().decode(response.bytes)) as { code?: number };
          rejected = parsed.code === 401;
        } catch {
          /* ignore */
        }
      }
      const failure = rejected
        ? new UpstreamError('WMS token 已失效', 'unauthorized', {
            code: 'WMS_TOKEN_EXPIRED',
            status: response.status,
          })
        : new UpstreamError(`WMS 请求失败 status=${response.status} type=${contentType || 'none'}`, 'offline', {
            code: 'WMS_HTTP_ERROR',
            status: response.status,
            retryable: true,
          });
      report({
        groupIndex,
        layerCount: codes.length,
        outcome: rejected ? 'unauthorized' : 'failed',
        httpStatus: response.status,
        contentType,
        bytes: response.bytes.byteLength,
        durationMs: Date.now() - startedAt,
        errorCode: failure.code,
        message: failure.message,
      });
      throw failure;
    } catch (error) {
      if (!reported) {
        if (error instanceof UpstreamError) {
          report({
            groupIndex,
            layerCount: codes.length,
            outcome: error.kind === 'unauthorized' ? 'unauthorized' : 'failed',
            httpStatus: error.status ?? response?.status,
            contentType: response?.contentType,
            bytes: response?.bytes.byteLength ?? 0,
            durationMs: Date.now() - startedAt,
            errorCode: error.code,
            message: error.message,
          });
        } else {
          if (options.signal?.aborted) throw error;
          report({
            groupIndex,
            layerCount: codes.length,
            outcome: 'failed',
            httpStatus: response?.status,
            contentType: response?.contentType,
            bytes: response?.bytes.byteLength ?? 0,
            durationMs: Date.now() - startedAt,
            errorCode: error instanceof DOMException ? error.name : 'WMS_REQUEST_FAILED',
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      throw error;
    }
  }
  return merged;
}
