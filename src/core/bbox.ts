/**
 * Web Mercator / XYZ 瓦片数学（与腾讯地图、UOM WMS 的 EPSG:3857 一致）。
 *
 * 约定：
 *  - 瓦片编号 x 从左到右、y 从上到下（XYZ，Google/Tencent 标准）；
 *  - MBTiles 使用 TMS：y_tms = 2^z - 1 - y_xyz；
 *  - 纬度夹取到 Web Mercator 的有效范围（±85.0511°）。
 */

export const MERCATOR_MAX_LAT = 85.0511287798066;
/** EPSG:3857 世界范围在 x/y 轴上的半幅（米），即 π × 6378137。 */
export const MERCATOR_EXTENT = Math.PI * 6378137;

export interface MercBBox {
  minx: number;
  miny: number;
  maxx: number;
  maxy: number;
}

export interface LngLatBBox {
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
}

export function clampLatitude(lat: number): number {
  return Math.max(-MERCATOR_MAX_LAT, Math.min(MERCATOR_MAX_LAT, lat));
}

export function worldSize(z: number): number {
  return 256 * 2 ** z;
}

/**
 * 瓦片在 EPSG:3857 米制坐标中的包围盒。
 * 注意不是像素坐标，也不是经纬度；x 向东递增，y 向北递增。
 */
export function tileToMercBBox(z: number, x: number, y: number): MercBBox {
  const n = 2 ** z;
  const toX = (value: number): number => (value / n) * 2 * MERCATOR_EXTENT - MERCATOR_EXTENT;
  const toY = (value: number): number => MERCATOR_EXTENT - (value / n) * 2 * MERCATOR_EXTENT;
  return {
    minx: toX(x),
    miny: toY(y + 1),
    maxx: toX(x + 1),
    maxy: toY(y),
  };
}

/** 瓦片在经纬度（WGS-84）中的包围盒 */
export function tileToLngLatBBox(z: number, x: number, y: number): LngLatBBox {
  const n = 2 ** z;
  const lng = (i: number) => (i / n) * 360 - 180;
  const lat = (j: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * j) / n))) * 180) / Math.PI;
  return {
    minLng: lng(x),
    minLat: lat(y + 1),
    maxLng: lng(x + 1),
    maxLat: lat(y),
  };
}

/** 经纬度 → 瓦片（浮点，含小数部分） */
export function lngLatToTile(lng: number, lat: number, z: number): { x: number; y: number } {
  const n = 2 ** z;
  const clamped = clampLatitude(lat);
  const x = ((lng + 180) / 360) * n;
  const sin = Math.sin((clamped * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * n;
  return { x, y };
}

export function xyzToTmsY(z: number, y: number): number {
  return 2 ** z - 1 - y;
}

export function tmsYToXyz(z: number, tmsY: number): number {
  return 2 ** z - 1 - tmsY;
}

/** 覆盖给定经纬度 bbox 的瓦片范围（含端点） */
export function tileRangeForBBox(
  bbox: LngLatBBox,
  z: number,
): { minX: number; maxX: number; minY: number; maxY: number } {
  const n = 2 ** z;
  const west = lngLatToTile(bbox.minLng, bbox.maxLat, z);
  const east = lngLatToTile(bbox.maxLng, bbox.minLat, z);
  const clamp = (v: number) => Math.max(0, Math.min(n - 1, Math.floor(v)));
  return {
    minX: clamp(west.x),
    maxX: clamp(east.x),
    minY: clamp(west.y),
    maxY: clamp(east.y),
  };
}

export function bboxUnion(a: LngLatBBox, b: LngLatBBox): LngLatBBox {
  return {
    minLng: Math.min(a.minLng, b.minLng),
    minLat: Math.min(a.minLat, b.minLat),
    maxLng: Math.max(a.maxLng, b.maxLng),
    maxLat: Math.max(a.maxLat, b.maxLat),
  };
}

export function bboxIntersects(a: LngLatBBox, b: LngLatBBox): boolean {
  return a.minLng < b.maxLng && b.minLng < a.maxLng && a.minLat < b.maxLat && b.minLat < a.maxLat;
}
