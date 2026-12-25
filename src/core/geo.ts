/**
 * 坐标转换与 2^18 等经纬网格。
 *
 * 重要：UOM 官方 WMS 是 WGS-84（EPSG:3857 底图），而 Drone Scanner（腾讯地图）使用 GCJ-02。
 * 抓取后的几何统一保存为 **WGS-84 的 2^18 经纬网格矩形**；只有生成 App 离线包时才在
 * 像素级做 GCJ→WGS 反查（见 export/drone-pack.ts），避免整体重投影带来的偏移。
 */

const PI = Math.PI;
const A = 6378245.0;
const EE = 0.00669342162296594323;

export interface LngLat {
  lng: number;
  lat: number;
}

export function outOfChina(lng: number, lat: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x: number, y: number): number {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformLng(x: number, y: number): number {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0;
  return ret;
}

/** WGS-84 → GCJ-02（境外原样返回） */
export function wgs84ToGcj02(lng: number, lat: number): LngLat {
  if (outOfChina(lng, lat)) return { lng, lat };
  let dLat = transformLat(lng - 105.0, lat - 35.0);
  let dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI);
  dLng = (dLng * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * PI);
  return { lng: lng + dLng, lat: lat + dLat };
}

/** GCJ-02 → WGS-84（迭代反解，精度 < 1e-9°） */
export function gcj02ToWgs84(lng: number, lat: number): LngLat {
  if (outOfChina(lng, lat)) return { lng, lat };
  let wgsLng = lng;
  let wgsLat = lat;
  for (let i = 0; i < 8; i += 1) {
    const gcj = wgs84ToGcj02(wgsLng, wgsLat);
    const dLng = gcj.lng - lng;
    const dLat = gcj.lat - lat;
    wgsLng -= dLng;
    wgsLat -= dLat;
    if (Math.abs(dLng) < 1e-10 && Math.abs(dLat) < 1e-10) break;
  }
  return { lng: wgsLng, lat: wgsLat };
}

// ---------------------------------------------------------------------------
// 2^18 等经纬网格（与参考实现同一几何模型）
// ---------------------------------------------------------------------------

export const GRID_LEVEL = 18;
export const GRID_SIZE = 2 ** GRID_LEVEL;
/** 经度步长：360° 均分 2^18 格 */
export const GRID_STEP = 360 / GRID_SIZE;
/** 纬度步长：180° 均分 2^18 格（比经度密一倍，约 75m） */
export const LAT_STEP = 180 / GRID_SIZE;

export interface GridRect {
  /** 西侧单元格下标（含） */
  x0: number;
  /** 北侧单元格下标（含） */
  y0: number;
  /** 东侧单元格下标（不含） */
  x1: number;
  /** 南侧单元格下标（不含） */
  y1: number;
}

export function lngToGridX(lng: number): number {
  return Math.floor((lng + 180) / GRID_STEP);
}

export function latToGridY(lat: number): number {
  return Math.floor((90 - lat) / LAT_STEP);
}

export function gridCellLng(x: number): number {
  return x * GRID_STEP - 180;
}

export function gridCellLat(y: number): number {
  return 90 - y * LAT_STEP;
}

/** 单元格中心的经纬度（用于栅格化采样） */
export function gridCellCenter(x: number, y: number): LngLat {
  return { lng: gridCellLng(x) + GRID_STEP / 2, lat: gridCellLat(y) - LAT_STEP / 2 };
}

export function rectContainsCell(rect: GridRect, x: number, y: number): boolean {
  return x >= rect.x0 && x < rect.x1 && y >= rect.y0 && y < rect.y1;
}

/** 点是否落在任一矩形内（矩形为半开区间） */
export function pointInRects(rects: readonly GridRect[], lng: number, lat: number): boolean {
  const x = lngToGridX(lng);
  const y = latToGridY(lat);
  for (const rect of rects) {
    if (x >= rect.x0 && x < rect.x1 && y >= rect.y0 && y < rect.y1) return true;
  }
  return false;
}

/** 某一 z9 root 覆盖的网格范围（root 边长 = 512 个 2^18 单元格） */
export function rootGridWindow(rootX: number, rootY: number): {
  x0: number;
  y0: number;
  size: number;
} {
  const size = GRID_SIZE / 2 ** 9;
  return { x0: rootX * size, y0: rootY * size, size };
}

/** 把 root 内的全局矩形裁剪并转换为 root 本地坐标 */
export function clipRectsToRoot(
  rects: readonly GridRect[],
  rootX: number,
  rootY: number,
): GridRect[] {
  const win = rootGridWindow(rootX, rootY);
  const out: GridRect[] = [];
  for (const rect of rects) {
    const x0 = Math.max(rect.x0, win.x0);
    const y0 = Math.max(rect.y0, win.y0);
    const x1 = Math.min(rect.x1, win.x0 + win.size);
    const y1 = Math.min(rect.y1, win.y0 + win.size);
    if (x0 < x1 && y0 < y1) {
      out.push({ x0: x0 - win.x0, y0: y0 - win.y0, x1: x1 - win.x0, y1: y1 - win.y0 });
    }
  }
  return out;
}

/** root 本地矩形 → 全局网格矩形 */
export function rootRectsToGlobal(
  rects: readonly GridRect[],
  rootX: number,
  rootY: number,
): GridRect[] {
  const win = rootGridWindow(rootX, rootY);
  return rects.map((rect) => ({
    x0: rect.x0 + win.x0,
    y0: rect.y0 + win.y0,
    x1: rect.x1 + win.x0,
    y1: rect.y1 + win.y0,
  }));
}

/**
 * root 本地矩形的二进制编码：每个矩形 4 个 uint16（x0,y0,x1,y1），小端。
 * root 边长 512，uint16 足够；按行排序后存储，便于解码后快速栅格化。
 */
export function encodeRootRects(rects: readonly GridRect[]): Buffer {
  const sorted = [...rects].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const buf = Buffer.alloc(sorted.length * 8);
  sorted.forEach((rect, i) => {
    buf.writeUInt16LE(rect.x0, i * 8);
    buf.writeUInt16LE(rect.y0, i * 8 + 2);
    buf.writeUInt16LE(rect.x1, i * 8 + 4);
    buf.writeUInt16LE(rect.y1, i * 8 + 6);
  });
  return buf;
}

export function decodeRootRects(buf: Uint8Array): GridRect[] {
  const view = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = Math.floor(view.length / 8);
  const rects: GridRect[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    rects[i] = {
      x0: view.readUInt16LE(i * 8),
      y0: view.readUInt16LE(i * 8 + 2),
      x1: view.readUInt16LE(i * 8 + 4),
      y1: view.readUInt16LE(i * 8 + 6),
    };
  }
  return rects;
}
