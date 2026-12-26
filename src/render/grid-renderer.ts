/**
 * 从 grid_roots（2^18 等经纬网格矩形）渲染任意 z0–18 瓦片。
 *
 * 坐标说明：几何是“线性经纬网格”（x 线性经度、y 线性纬度），而瓦片是 Web Mercator，
 * 所以逐像素行把像素 y 转成纬度，再查网格行；x 方向可直接线性换算。
 * z<9 用四子瓦片 OR 缩小，避免细碎区域在降采样时消失。
 */
import type { DatabaseSync } from 'node:sqlite';
import { listGridRoots } from '../core/workspace.ts';
import { decodeRootRects, GRID_SIZE, GRID_STEP, LAT_STEP, latToGridY } from '../core/geo.ts';
import type { GridRect } from '../core/geo.ts';
import { ROOT_ZOOM } from '../core/vectorize.ts';

export const TILE_SIZE = 256;
/** 每个 z9 root 在网格中的边长（512 个 2^18 单元格） */
export const ROOT_CELLS = 512;

interface RootData {
  rootX: number;
  rootY: number;
  rects: GridRect[];
  /** root 内 512×512 个网格单元的覆盖位图，点查询 O(1) */
  bits: Uint32Array;
}

const ROOT_KEY_STRIDE = 1024;
const ROOT_BITS_WORDS = (ROOT_CELLS * ROOT_CELLS) >>> 5;

export class GridRenderer {
  private readonly roots = new Map<number, RootData>();
  private readonly maskCache = new Map<string, Uint8Array | null>();

  constructor(db: DatabaseSync) {
    for (const row of listGridRoots(db)) {
      const rects = decodeRootRects(row.rectangles).map((rect) => ({
        x0: rect.x0 + row.rootX * ROOT_CELLS,
        y0: rect.y0 + row.rootY * ROOT_CELLS,
        x1: rect.x1 + row.rootX * ROOT_CELLS,
        y1: rect.y1 + row.rootY * ROOT_CELLS,
      }));
      const bits = new Uint32Array(ROOT_BITS_WORDS);
      const originX = row.rootX * ROOT_CELLS;
      const originY = row.rootY * ROOT_CELLS;
      for (const rect of rects) {
        const lx0 = rect.x0 - originX;
        const lx1 = rect.x1 - originX;
        for (let ly = rect.y0 - originY; ly < rect.y1 - originY; ly += 1) {
          const rowStart = ly * ROOT_CELLS;
          for (let lx = lx0; lx < lx1; lx += 1) {
            const index = rowStart + lx;
            bits[index >>> 5] |= 1 << (index & 31);
          }
        }
      }
      this.roots.set(row.rootX * ROOT_KEY_STRIDE + row.rootY, {
        rootX: row.rootX,
        rootY: row.rootY,
        rects,
        bits,
      });
    }
  }

  get empty(): boolean {
    return this.roots.size === 0;
  }

  get rootCount(): number {
    return this.roots.size;
  }

  /** 点是否被覆盖（WGS-84 线性经纬坐标） */
  covers(lng: number, lat: number): boolean {
    return this.coversCell(
      Math.floor((lng + 180) / GRID_STEP),
      Math.floor((90 - lat) / LAT_STEP),
    );
  }

  /** 点是否被覆盖（已换算成 2^18 等经纬网格坐标，越界返回 false） */
  coversCell(gx: number, gy: number): boolean {
    if (gx < 0 || gy < 0 || gx >= GRID_SIZE || gy >= GRID_SIZE) return false;
    const root = this.roots.get(((gx >>> 9) * ROOT_KEY_STRIDE) + (gy >>> 9));
    if (!root) return false;
    const index = ((gy & 511) * ROOT_CELLS) + (gx & 511);
    return ((root.bits[index >>> 5] >>> (index & 31)) & 1) === 1;
  }

  hasGeometry(z: number, x: number, y: number): boolean {
    const range = this.tileGridRange(z, x, y);
    const rx0 = Math.floor(range.x0 / ROOT_CELLS);
    const rx1 = Math.floor(range.x1 / ROOT_CELLS);
    const ry0 = Math.floor(range.y0 / ROOT_CELLS);
    const ry1 = Math.floor(range.y1 / ROOT_CELLS);
    for (let ry = ry0; ry <= ry1; ry += 1) {
      for (let rx = rx0; rx <= rx1; rx += 1) {
        if (this.roots.has(rx * ROOT_KEY_STRIDE + ry)) return true;
      }
    }
    return false;
  }

  renderMask(z: number, x: number, y: number): Uint8Array | null {
    const key = `${z}/${x}/${y}`;
    if (this.maskCache.has(key)) return this.maskCache.get(key) ?? null;
    let mask: Uint8Array | null = null;
    if (!this.hasGeometry(z, x, y)) {
      mask = null;
    } else if (z < ROOT_ZOOM) {
      mask = this.renderDownsampled(z, x, y);
    } else {
      mask = this.renderDirect(z, x, y);
    }
    this.maskCache.set(key, mask);
    return mask;
  }

  /** 瓦片覆盖的网格行/列范围（半开） */
  private tileGridRange(z: number, x: number, y: number): { x0: number; x1: number; y0: number; y1: number } {
    const n = 2 ** z;
    const minLng = (x / n) * 360 - 180;
    const maxLng = ((x + 1) / n) * 360 - 180;
    const latTop = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
    const latBottom = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n))) * 180) / Math.PI;
    return {
      x0: Math.floor((minLng + 180) / GRID_STEP),
      x1: Math.ceil((maxLng + 180) / GRID_STEP),
      y0: Math.floor((90 - latTop) / LAT_STEP),
      y1: Math.ceil((90 - latBottom) / LAT_STEP),
    };
  }

  private renderDownsampled(z: number, x: number, y: number): Uint8Array | null {
    const out = new Uint8Array(TILE_SIZE * TILE_SIZE);
    const half = TILE_SIZE / 2;
    let any = false;
    for (let dy = 0; dy < 2; dy += 1) {
      for (let dx = 0; dx < 2; dx += 1) {
        const child = this.renderMask(z + 1, x * 2 + dx, y * 2 + dy);
        if (!child) continue;
        any = true;
        for (let py = 0; py < half; py += 1) {
          for (let px = 0; px < half; px += 1) {
            if (child[py * 2 * TILE_SIZE + px * 2]) {
              out[(dy * half + py) * TILE_SIZE + (dx * half + px)] = 1;
            }
          }
        }
      }
    }
    return any ? out : null;
  }

  private renderDirect(z: number, x: number, y: number): Uint8Array {
    const out = new Uint8Array(TILE_SIZE * TILE_SIZE);
    const n = 2 ** z;
    const tileMinLng = (x / n) * 360 - 180;
    const lngPerPixel = 360 / (n * TILE_SIZE);
    const totalPx = n * TILE_SIZE;
    const basePxY = y * TILE_SIZE;
    const range = this.tileGridRange(z, x, y);

    // 只挑选与瓦片相交的 root
    const candidates: GridRect[] = [];
    const rx0 = Math.floor(range.x0 / ROOT_CELLS);
    const rx1 = Math.floor(range.x1 / ROOT_CELLS);
    const ry0 = Math.floor(range.y0 / ROOT_CELLS);
    const ry1 = Math.floor(range.y1 / ROOT_CELLS);
    for (let ry = ry0; ry <= ry1; ry += 1) {
      for (let rx = rx0; rx <= rx1; rx += 1) {
        const root = this.roots.get(rx * ROOT_KEY_STRIDE + ry);
        if (root) candidates.push(...root.rects);
      }
    }
    if (!candidates.length) return out;

    for (let py = 0; py < TILE_SIZE; py += 1) {
      const gpy = basePxY + py + 0.5;
      const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * gpy) / totalPx))) * 180) / Math.PI;
      const cellY = latToGridY(lat);
      const rowOffset = py * TILE_SIZE;
      for (const rect of candidates) {
        if (cellY < rect.y0 || cellY >= rect.y1) continue;
        const lng0 = rect.x0 * GRID_STEP - 180;
        const lng1 = rect.x1 * GRID_STEP - 180;
        let px0 = Math.floor((lng0 - tileMinLng) / lngPerPixel);
        let px1 = Math.ceil((lng1 - tileMinLng) / lngPerPixel);
        px0 = Math.max(0, px0);
        px1 = Math.min(TILE_SIZE, px1);
        if (px0 < px1) out.fill(1, rowOffset + px0, rowOffset + px1);
      }
    }
    return out;
  }
}
