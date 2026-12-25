/**
 * 从 MBTiles 导入到 .uomcap 工作文件（离线，不联网）。
 *
 * 支持任意 z≥9 的源瓦片；默认优先 z12（与 UOM 官方源一致），否则取可用的最大级别。
 * 每个源瓦片只属于一个 z9 root（z≥9），因此按 root 聚合、逐块矢量化，内存可控。
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, unlinkSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { alphaMaskFromPng } from '../core/png.ts';
import { LAT_STEP, GRID_STEP } from '../core/geo.ts';
import { encodeRootRects, type GridRect } from '../core/geo.ts';
import {
  acquireLease,
  initializeWorkspace,
  markCompleted,
  openWorkspace,
  putGridRoot,
  releaseLease,
  setMetadata,
} from '../core/workspace.ts';
import { countCells } from '../core/vectorize.ts';
import { tmsYToXyz } from '../core/bbox.ts';

export interface ImportOptions {
  /** 源级别；默认自动（优先 12） */
  zoom?: number;
  name?: string;
  version?: string;
}

export interface ImportResult {
  path: string;
  zoom: number;
  roots: number;
  cells: number;
  tiles: number;
}

const ROOT_CELLS = 512;

export function importMbtiles(inputPath: string, workspacePath: string, options: ImportOptions = {}): ImportResult {
  if (!existsSync(inputPath)) throw new Error(`mbtiles not found: ${inputPath}`);
  const src = new DatabaseSync(inputPath, { readOnly: true } as never);
  let zoom = options.zoom;
  let tiles: { x: number; y: number; data: Uint8Array }[] = [];
  try {
    if (!zoom) {
      const rows = src.prepare('SELECT DISTINCT zoom_level z FROM tiles ORDER BY z').all() as { z: number }[];
      const zooms = rows.map((row) => row.z).filter((z) => z >= 9);
      if (!zooms.length) throw new Error('mbtiles has no tiles at zoom ≥ 9');
      zoom = zooms.includes(12) ? 12 : Math.max(...zooms);
    }
    const rows = src
      .prepare('SELECT tile_column x, tile_row tms_y, tile_data data FROM tiles WHERE zoom_level = ?')
      .all(zoom) as { x: number; tms_y: number; data: Uint8Array }[];
    tiles = rows.map((row) => ({ x: row.x, y: tmsYToXyz(zoom as number, row.tms_y), data: row.data }));
  } finally {
    src.close();
  }
  if (!tiles.length) throw new Error(`mbtiles has no tiles at z${zoom}`);

  mkdirSync(dirname(workspacePath), { recursive: true });
  if (existsSync(workspacePath)) unlinkSync(workspacePath);
  const db = openWorkspace(workspacePath, true);
  let roots = 0;
  let cells = 0;
  try {
    initializeWorkspace(db);
    acquireLease(db);
    setMetadata(db, {
      'uomcap:name': options.name ?? `import-${zoom}-${new Date().toISOString().slice(0, 10)}`,
      'uomcap:source': 'import:mbtiles',
      'uomcap:created': new Date().toISOString(),
      'uomcap:source_zoom': String(zoom),
      'uomcap:grid_level': '18',
      'uomcap:version': options.version ?? new Date().toISOString().slice(0, 10),
    });

    // 按网格 root（512×512 单元格）聚合；一个源瓦片可能跨多个 root
    const byRoot = new Map<string, { rootX: number; rootY: number; bitmap: Uint8Array }>();
    for (const tile of tiles) {
      rasterTileIntoRoots(tile, zoom as number, byRoot);
    }

    for (const entry of byRoot.values()) {
      const rects = bitmapToRects(entry.bitmap);
      if (!rects.length) continue;
      putGridRoot(db, {
        rootX: entry.rootX,
        rootY: entry.rootY,
        rectangles: encodeRootRects(rects),
        cellCount: countCells(rects),
      });
      roots += 1;
      cells += countCells(rects);
    }
    if (!roots) throw new Error('import produced no geometry');
    markCompleted(db);
    releaseLease(db);
    return { path: workspacePath, zoom: zoom as number, roots, cells, tiles: tiles.length };
  } finally {
    db.close();
  }
}

/** 把一个源瓦片的 alpha mask 按 2^18 网格放进对应 root 的 512×512 位图 */
function rasterTileIntoRoots(
  tile: { x: number; y: number; data: Uint8Array },
  zoom: number,
  byRoot: Map<string, { rootX: number; rootY: number; bitmap: Uint8Array }>,
): void {
  const { width, height, mask } = alphaMaskFromPng(tile.data);
  if (width !== 256 || height !== 256) throw new Error(`unexpected tile size ${width}x${height}`);
  const n = 2 ** zoom;
  const tileLng0 = (tile.x / n) * 360 - 180;
  const lngPerPixel = 360 / (n * 256);
  const totalPx = n * 256;
  const basePxY = tile.y * 256;

  for (let py = 0; py < 256; py += 1) {
    const gpy = basePxY + py + 0.5;
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * gpy) / totalPx))) * 180) / Math.PI;
    const cellY = Math.floor((90 - lat) / LAT_STEP);
    const rootY = Math.floor(cellY / ROOT_CELLS);
    const localY = cellY - rootY * ROOT_CELLS;
    for (let px = 0; px < 256; px += 1) {
      if (!mask[py * 256 + px]) continue;
      const lng = tileLng0 + (px + 0.5) * lngPerPixel;
      const cellX = Math.floor((lng + 180) / GRID_STEP);
      const rootX = Math.floor(cellX / ROOT_CELLS);
      const localX = cellX - rootX * ROOT_CELLS;
      const key = `${rootX}/${rootY}`;
      let entry = byRoot.get(key);
      if (!entry) {
        entry = { rootX, rootY, bitmap: new Uint8Array(ROOT_CELLS * ROOT_CELLS) };
        byRoot.set(key, entry);
      }
      entry.bitmap[localY * ROOT_CELLS + localX] = 1;
    }
  }
}

/** 512×512 位图 → 合并后的矩形（行内连续 + 跨行同区间） */
export function bitmapToRects(bitmap: Uint8Array): GridRect[] {
  const rects: GridRect[] = [];
  let active = new Map<string, { x0: number; x1: number; startY: number }>();
  for (let y = 0; y < ROOT_CELLS; y += 1) {
    const next = new Map<string, { x0: number; x1: number; startY: number }>();
    let x = 0;
    while (x < ROOT_CELLS) {
      if (!bitmap[y * ROOT_CELLS + x]) {
        x += 1;
        continue;
      }
      const x0 = x;
      while (x + 1 < ROOT_CELLS && bitmap[y * ROOT_CELLS + x + 1]) x += 1;
      const x1 = x + 1;
      const key = `${x0}:${x1}`;
      const carried = active.get(key);
      next.set(key, { x0, x1, startY: carried ? carried.startY : y });
      x += 1;
    }
    for (const [key, run] of active) {
      if (!next.has(key)) rects.push({ x0: run.x0, y0: run.startY, x1: run.x1, y1: y });
    }
    active = next;
  }
  for (const run of active.values()) {
    rects.push({ x0: run.x0, y0: run.startY, x1: run.x1, y1: ROOT_CELLS });
  }
  return rects;
}
