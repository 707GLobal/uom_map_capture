/**
 * 导出标准 MBTiles（TMS 行号，z0–maxZoom），与参考实现一致：
 * 只保留标准 metadata / tiles 两张表；瓦片为白色不透明 alpha mask。
 */
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { AppError } from '../core/errors.ts';
import { encodePng } from '../core/png.ts';
import { decodeRootRects, GRID_STEP, LAT_STEP } from '../core/geo.ts';
import type { GridRect } from '../core/geo.ts';
import { getMetadata, listGridRoots } from '../core/workspace.ts';
import { GRID_VERSION, GRID_VERSION_METADATA_KEY } from '../core/vectorize.ts';
import { xyzToTmsY } from '../core/bbox.ts';
import { GridRenderer, TILE_SIZE } from '../render/grid-renderer.ts';

export interface LngLatBBox {
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
}

export function workspaceBounds(db: DatabaseSync): LngLatBBox | null {
  let minLng = Infinity;
  let minLat = Infinity;
  let maxLng = -Infinity;
  let maxLat = -Infinity;
  for (const root of listGridRoots(db)) {
    for (const rect of decodeRootRects(root.rectangles)) {
      const x0 = rect.x0 + root.rootX * 512;
      const y0 = rect.y0 + root.rootY * 512;
      const x1 = rect.x1 + root.rootX * 512;
      const y1 = rect.y1 + root.rootY * 512;
      minLng = Math.min(minLng, x0 * GRID_STEP - 180);
      maxLng = Math.max(maxLng, x1 * GRID_STEP - 180);
      maxLat = Math.max(maxLat, 90 - y0 * LAT_STEP);
      minLat = Math.min(minLat, 90 - y1 * LAT_STEP);
    }
  }
  return Number.isFinite(minLng) ? { minLng, minLat, maxLng, maxLat } : null;
}

export interface ExportMbtilesOptions {
  maxZoom?: number;
  name?: string;
  attribution?: string;
  overwrite?: boolean;
  onProgress?: (progress: { scanned: number; tiles: number; maxZoom: number }) => void;
}

export interface ExportResult {
  path: string;
  zoomCounts: Record<number, number>;
  totalTiles: number;
  bytes: number;
}

export function exportMbtiles(
  db: DatabaseSync,
  outputPath: string,
  options: ExportMbtilesOptions = {},
): ExportResult {
  const metadata = getMetadata(db);
  if (metadata['uomcap:source'] === 'uom-wms' && metadata[GRID_VERSION_METADATA_KEY] !== GRID_VERSION) {
    throw new AppError(
      'WORKSPACE_GEOMETRY_OUTDATED',
      '该工作文件由旧版抓取生成，空域位置存在偏差，不能再导出；请重新抓取',
      { status: 422, stage: 'exporting', retryable: false },
    );
  }
  const maxZoom = options.maxZoom ?? 14;
  const renderer = new GridRenderer(db);
  if (renderer.empty) throw new Error('workspace has no grid geometry');
  const bounds = workspaceBounds(db);
  if (!bounds) throw new Error('cannot determine bounds');
  if (!Number.isInteger(maxZoom) || maxZoom < 0 || maxZoom > 18) {
    throw new AppError('ZOOM_INVALID', 'MBTiles maxZoom 必须是 0–18 的整数', { field: 'zooms' });
  }
  if (existsSync(outputPath) && !options.overwrite) {
    throw new AppError('OUTPUT_EXISTS', `目标文件已存在：${outputPath}`, { status: 409, stage: 'exporting' });
  }
  mkdirSync(dirname(outputPath), { recursive: true });
  const partPath = `${outputPath}.${process.pid}.${randomUUID()}.part`;
  const out = new DatabaseSync(partPath);
  const zoomCounts: Record<number, number> = {};
  let total = 0;
  try {
    out.exec(`
      CREATE TABLE metadata(name TEXT, value TEXT);
      CREATE TABLE tiles(zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB,
        PRIMARY KEY(zoom_level, tile_column, tile_row));
    `);
    const meta = out.prepare('INSERT INTO metadata(name, value) VALUES(?,?)');
    meta.run('name', options.name ?? 'UOM suitable airspace');
    meta.run('format', 'png');
    meta.run(
      'bounds',
      `${bounds.minLng},${bounds.minLat},${bounds.maxLng},${bounds.maxLat}`,
    );
    meta.run('minzoom', '0');
    meta.run('maxzoom', String(maxZoom));
    meta.run('type', 'overlay');
    meta.run('version', '1');
    if (options.attribution) meta.run('attribution', options.attribution);

    const insert = out.prepare('INSERT INTO tiles(zoom_level,tile_column,tile_row,tile_data) VALUES(?,?,?,?)');
    out.exec('BEGIN');
    for (let z = 0; z <= maxZoom; z += 1) {
      const n = 2 ** z;
      const range = tileRange(bounds, z);
      for (let y = range.minY; y <= range.maxY; y += 1) {
        for (let x = range.minX; x <= range.maxX; x += 1) {
          if (!renderer.hasGeometry(z, x, y)) continue;
          const mask = renderer.renderMask(z, x, y);
          if (!mask) continue;
          const rgba = new Uint8Array(TILE_SIZE * TILE_SIZE * 4);
          for (let i = 0; i < mask.length; i += 1) {
            if (mask[i]) {
              rgba[i * 4] = 255;
              rgba[i * 4 + 1] = 255;
              rgba[i * 4 + 2] = 255;
              rgba[i * 4 + 3] = 255;
            }
          }
          const png = encodePng(TILE_SIZE, TILE_SIZE, rgba);
          insert.run(z, x, xyzToTmsY(z, y), png);
          zoomCounts[z] = (zoomCounts[z] ?? 0) + 1;
          total += 1;
          options.onProgress?.({ scanned: total, tiles: total, maxZoom });
        }
      }
    }
    out.exec('COMMIT');
    out.exec('VACUUM');
  } catch (error) {
    out.close();
    try {
      if (existsSync(partPath)) unlinkSync(partPath);
    } catch {
      /* ignore */
    }
    throw error;
  } finally {
    try {
      out.close();
    } catch {
      /* 已在上面的失败路径关闭 */
    }
  }
  if (existsSync(outputPath) && !options.overwrite) {
    try {
      unlinkSync(partPath);
    } catch {
      /* ignore */
    }
    throw new AppError('OUTPUT_EXISTS', `目标文件已存在：${outputPath}`, { status: 409, stage: 'exporting' });
  }
  if (options.overwrite && existsSync(outputPath)) unlinkSync(outputPath);
  renameSync(partPath, outputPath);
  return { path: outputPath, zoomCounts, totalTiles: total, bytes: statSync(outputPath).size };
}

function tileRange(bounds: LngLatBBox, z: number): { minX: number; maxX: number; minY: number; maxY: number } {
  const n = 2 ** z;
  const lngToX = (lng: number) => Math.floor(((lng + 180) / 360) * n);
  const latToY = (lat: number) => {
    const rad = (lat * Math.PI) / 180;
    return Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
  };
  const clamp = (v: number) => Math.max(0, Math.min(n - 1, v));
  return {
    minX: clamp(lngToX(bounds.minLng)),
    maxX: clamp(lngToX(bounds.maxLng)),
    minY: clamp(latToY(bounds.maxLat)),
    maxY: clamp(latToY(bounds.minLat)),
  };
}
