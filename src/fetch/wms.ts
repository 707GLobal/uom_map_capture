/**
 * 官方 WMS：6 组省级图层叠加，输出 png8 + transparent。
 * 与参考实现同一套参数（layers/styles/EPSG:3857/bbox）。
 */
import { tileToMercBBox } from '../core/bbox.ts';
import { alphaMaskFromPng } from '../core/png.ts';
import { UomClient, UpstreamError } from './upstream.ts';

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
  for (const codes of LAYER_GROUPS) {
    const path = buildWmsPath(z, x, y, size, token, codes);
    const response = await client.fetchBytes(
      path,
      {
        headers: { Accept: 'image/png,image/*;q=0.8,*/*;q=0.5', Referer: `${client.base}/web_pub/spaceIndex` },
        signal: options.signal,
      },
      options.timeoutMs ?? Math.max(15_000, (size / 256) * 5_000),
    );
    const contentType = response.contentType;
    if (response.status === 200 && contentType.startsWith('image/png')) {
      const { width, height, mask } = alphaMaskFromPng(response.bytes);
      if (width !== size || height !== size) {
        throw new UpstreamError(`WMS 返回瓦片尺寸不符：${width}x${height}，期望 ${size}x${size}`, 'invalid-response');
      }
      for (let i = 0; i < mask.length; i += 1) if (mask[i]) merged[i] = 1;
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
    throw rejected
      ? new UpstreamError('WMS token 已失效', 'unauthorized')
      : new UpstreamError(`WMS 请求失败 status=${response.status} type=${contentType || 'none'}`, 'offline');
  }
  return merged;
}
