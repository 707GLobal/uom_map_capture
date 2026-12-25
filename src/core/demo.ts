/**
 * 生成一个用于离线自测/演示的“回”字环工作文件（长沙附近或自定义中心）。
 * 不联网、不代表真实空域，仅用于验证渲染与导出链路。
 */
import { mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  GRID_STEP,
  LAT_STEP,
  clipRectsToRoot,
  encodeRootRects,
  latToGridY,
  lngToGridX,
  type GridRect,
} from './geo.ts';
import {
  acquireLease,
  initializeWorkspace,
  markCompleted,
  openWorkspace,
  putGridRoot,
  releaseLease,
  setMetadata,
} from './workspace.ts';
import { ROOT_CELLS, countCells } from './vectorize.ts';

export interface DemoOptions {
  center?: [number, number];
  /** 外环半宽（度） */
  outer?: [number, number];
  /** 内环半宽（度） */
  inner?: [number, number];
  name?: string;
}

export interface DemoResult {
  path: string;
  roots: number;
  cells: number;
  bbox: [number, number, number, number];
}

export function createDemoWorkspace(path: string, options: DemoOptions = {}): DemoResult {
  const [lng, lat] = options.center ?? [112.9388, 28.2282]; // 长沙
  const [outerLng, outerLat] = options.outer ?? [0.03, 0.022];
  const [innerLng, innerLat] = options.inner ?? [0.015, 0.011];

  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) unlinkSync(path);

  const db = openWorkspace(path, true);
  let roots = 0;
  let cells = 0;
  try {
    initializeWorkspace(db);
    acquireLease(db);
    setMetadata(db, {
      'uomcap:name': options.name ?? 'demo-ring',
      'uomcap:source': 'demo',
      'uomcap:created': new Date().toISOString(),
      'uomcap:grid_level': '18',
      'uomcap:source_zoom': '9',
    });

    const bands = ringRects(lng, lat, outerLng, outerLat, innerLng, innerLat);
    const byRoot = new Map<string, GridRect[]>();
    for (const rect of bands) {
      const x0 = Math.floor(rect.x0 / ROOT_CELLS);
      const x1 = Math.floor((rect.x1 - 1) / ROOT_CELLS);
      const y0 = Math.floor(rect.y0 / ROOT_CELLS);
      const y1 = Math.floor((rect.y1 - 1) / ROOT_CELLS);
      for (let ry = y0; ry <= y1; ry += 1) {
        for (let rx = x0; rx <= x1; rx += 1) {
          const clipped = clipRectsToRoot([rect], rx, ry);
          if (!clipped.length) continue;
          const key = `${rx}/${ry}`;
          const list = byRoot.get(key) ?? [];
          list.push(...clipped);
          byRoot.set(key, list);
        }
      }
    }

    for (const [key, rects] of byRoot) {
      const [rx, ry] = key.split('/').map(Number);
      // 合并同一 root 内的矩形（简单去重排序），控制存储体积
      const merged = mergeRects(rects);
      putGridRoot(db, {
        rootX: rx,
        rootY: ry,
        rectangles: encodeRootRects(merged),
        cellCount: countCells(merged),
      });
      roots += 1;
      cells += countCells(merged);
    }

    const full = bands;
    const minX = Math.min(...full.map((r) => r.x0));
    const maxX = Math.max(...full.map((r) => r.x1));
    const minY = Math.min(...full.map((r) => r.y0));
    const maxY = Math.max(...full.map((r) => r.y1));
    const bbox: [number, number, number, number] = [
      minX * GRID_STEP - 180,
      90 - maxY * LAT_STEP,
      maxX * GRID_STEP - 180,
      90 - minY * LAT_STEP,
    ];
    markCompleted(db);
    releaseLease(db);
    return { path, roots, cells, bbox };
  } finally {
    db.close();
  }
}

/** 生成“回”字环：上/下/左/右四条矩形（WGS-84 经纬度 → 2^18 网格） */
export function ringRects(
  lng: number,
  lat: number,
  outerLng: number,
  outerLat: number,
  innerLng: number,
  innerLat: number,
): GridRect[] {
  const toRect = (lng0: number, lat0: number, lng1: number, lat1: number): GridRect => ({
    x0: lngToGridX(lng0),
    y0: latToGridY(lat1),
    x1: lngToGridX(lng1) + 1,
    y1: latToGridY(lat0) + 1,
  });
  return [
    toRect(lng - outerLng, lat + innerLat, lng + outerLng, lat + outerLat),
    toRect(lng - outerLng, lat - outerLat, lng + outerLng, lat - innerLat),
    toRect(lng - outerLng, lat - innerLat, lng - innerLng, lat + innerLat),
    toRect(lng + innerLng, lat - innerLat, lng + outerLng, lat + innerLat),
  ];
}

function mergeRects(rects: GridRect[]): GridRect[] {
  // 按 y 排序后合并相邻且 x 范围相同的矩形，减少条数
  const sorted = [...rects].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0 || a.x1 - b.x1);
  const out: GridRect[] = [];
  for (const rect of sorted) {
    const last = out[out.length - 1];
    if (last && last.x0 === rect.x0 && last.x1 === rect.x1 && last.y1 === rect.y0) {
      last.y1 = rect.y1;
    } else {
      out.push({ ...rect });
    }
  }
  return out;
}
