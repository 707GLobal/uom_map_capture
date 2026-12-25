/**
 * 生成 Drone Scanner 可直接导入的离线包（GCJ-02，schema 1）。
 *
 * 为什么逐像素反查而不是整体重投影：
 *  - 腾讯底图使用 GCJ-02 网格；把 WGS84 几何整体平移会随缩放出现偏移跳变；
 *  - 对输出瓦片的每个像素中心做 GCJ→WGS 反算，再用 2^18 网格判断覆盖，
 *    得到的就是“GCJ 网格上的真实形状”，零偏移。
 */
import type { DatabaseSync } from 'node:sqlite';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { encodePng } from '../core/png.ts';
import { gcj02ToWgs84, wgs84ToGcj02 } from '../core/geo.ts';
import { tileRangeForBBox, type LngLatBBox } from '../core/bbox.ts';
import { GridRenderer, TILE_SIZE } from '../render/grid-renderer.ts';
import { ZipWriter } from '../core/zip.ts';
import { workspaceBounds } from './mbtiles.ts';

export interface DronePackStyle {
  /** #AARRGGBB 或 #RRGGBB */
  fill: string;
  stroke: string;
  /** 当前 App 只用于图例展示，栅格按 2px 固定描边 */
  strokeWidth: number;
}

export interface DronePackOptions {
  name: string;
  version: string;
  bbox?: LngLatBBox;
  minZoom?: number;
  maxZoom?: number;
  layerId?: string;
  style?: DronePackStyle;
}

export interface DronePackResult {
  path: string;
  name: string;
  zooms: [number, number];
  bbox: [number, number, number, number];
  tiles: number;
  bytes: number;
}

const DEFAULT_STYLE: DronePackStyle = {
  fill: '#7393F4F1',
  stroke: '#FF3FA3B0',
  strokeWidth: 2.5,
};

export function exportDronePack(
  db: DatabaseSync,
  outputPath: string,
  options: DronePackOptions,
): DronePackResult {
  const renderer = new GridRenderer(db);
  if (renderer.empty) throw new Error('workspace has no grid geometry');
  const bbox = options.bbox ?? workspaceBounds(db);
  if (!bbox) throw new Error('cannot determine bbox');
  const minZoom = options.minZoom ?? 3;
  const maxZoom = options.maxZoom ?? 15;
  const layerId = options.layerId ?? 'suitable';
  const style = options.style ?? DEFAULT_STYLE;
  const fill = parseColor(style.fill);
  const stroke = parseColor(style.stroke);

  // 输出是 GCJ 网格：用 WGS bbox 的四角转 GCJ 得到瓦片范围
  const gcjBox = wgsBoxToGcj(bbox);
  const zip = new ZipWriter();
  let tiles = 0;

  for (let z = minZoom; z <= maxZoom; z += 1) {
    const range = tileRangeForBBox(gcjBox, z);
    for (let y = range.minY; y <= range.maxY; y += 1) {
      for (let x = range.minX; x <= range.maxX; x += 1) {
        const png = renderStyledTile(renderer, z, x, y, fill, stroke);
        if (!png) continue;
        zip.add(`${layerId}/${z}/${x}/${y}.png`, png);
        tiles += 1;
      }
    }
  }

  const manifest = {
    schema: 1,
    name: options.name,
    version: options.version,
    generatedAt: Date.now(),
    tileSize: 256,
    crs: 'GCJ02',
    zooms: [minZoom, maxZoom],
    bbox: [bbox.minLng, bbox.minLat, bbox.maxLng, bbox.maxLat],
    style: {
      fill: style.fill,
      stroke: style.stroke,
      strokeWidth: style.strokeWidth,
    },
    attribution: 'UOM 适飞空域（个人离线使用，请遵守数据来源条款）',
    layers: [{ id: layerId, dir: layerId, zooms: [minZoom, maxZoom] }],
  };
  validateManifest(manifest);
  zip.add('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));

  const buffer = zip.finish();
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, buffer);
  return {
    path: outputPath,
    name: options.name,
    zooms: [minZoom, maxZoom],
    bbox: [bbox.minLng, bbox.minLat, bbox.maxLng, bbox.maxLat],
    tiles,
    bytes: buffer.length,
  };
}

/** 2×2 超采样渲染：先算覆盖率，再填色/描边 */
function renderStyledTile(
  renderer: GridRenderer,
  z: number,
  x: number,
  y: number,
  fill: RGBA,
  stroke: RGBA,
): Buffer | null {
  const SS = 2;
  const coverage = new Float32Array(TILE_SIZE * TILE_SIZE);
  let any = false;
  for (let py = 0; py < TILE_SIZE; py += 1) {
    for (let px = 0; px < TILE_SIZE; px += 1) {
      let hits = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const gx = x * TILE_SIZE + px + (sx + 0.5) / SS;
          const gy = y * TILE_SIZE + py + (sy + 0.5) / SS;
          // GCJ 瓦片像素 → GCJ 经纬度 → WGS 经纬度 → 网格判断
          const n = 2 ** z;
          const lng = (gx / (n * TILE_SIZE)) * 360 - 180;
          const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * gy) / (n * TILE_SIZE))));
          const lat = (latRad * 180) / Math.PI;
          const wgs = gcj02ToWgs84(lng, lat);
          if (renderer.covers(wgs.lng, wgs.lat)) hits += 1;
        }
      }
      if (hits) {
        any = true;
        coverage[py * TILE_SIZE + px] = hits / (SS * SS);
      }
    }
  }
  if (!any) return null;

  const rgba = new Uint8Array(TILE_SIZE * TILE_SIZE * 4);
  for (let py = 0; py < TILE_SIZE; py += 1) {
    for (let px = 0; px < TILE_SIZE; px += 1) {
      const cov = coverage[py * TILE_SIZE + px];
      if (!cov) continue;
      const edge =
        px === 0 ||
        py === 0 ||
        px === TILE_SIZE - 1 ||
        py === TILE_SIZE - 1 ||
        coverage[py * TILE_SIZE + px - 1] === 0 ||
        coverage[py * TILE_SIZE + px + 1] === 0 ||
        coverage[(py - 1) * TILE_SIZE + px] === 0 ||
        coverage[(py + 1) * TILE_SIZE + px] === 0;
      const color = edge || cov < 0.999 ? stroke : fill;
      const i = (py * TILE_SIZE + px) * 4;
      rgba[i] = color.r;
      rgba[i + 1] = color.g;
      rgba[i + 2] = color.b;
      // 描边保持不透明，填充按覆盖率与自身 alpha 混合
      rgba[i + 3] = edge || cov < 0.999 ? color.a : Math.round(color.a * cov);
    }
  }
  return encodePng(TILE_SIZE, TILE_SIZE, rgba);
}

interface RGBA {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColor(value: string): RGBA {
  const hex = value.replace('#', '').trim();
  if (!/^([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(hex)) throw new Error(`invalid color: ${value}`);
  if (hex.length === 6) {
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
      a: 255,
    };
  }
  return {
    a: parseInt(hex.slice(0, 2), 16),
    r: parseInt(hex.slice(2, 4), 16),
    g: parseInt(hex.slice(4, 6), 16),
    b: parseInt(hex.slice(6, 8), 16),
  };
}

/** WGS bbox → 覆盖它的 GCJ bbox（四角转换） */
function wgsBoxToGcj(box: LngLatBBox): LngLatBBox {
  const corners = [
    wgs84ToGcj02(box.minLng, box.minLat),
    wgs84ToGcj02(box.minLng, box.maxLat),
    wgs84ToGcj02(box.maxLng, box.minLat),
    wgs84ToGcj02(box.maxLng, box.maxLat),
  ];
  return {
    minLng: Math.min(...corners.map((c) => c.lng)),
    minLat: Math.min(...corners.map((c) => c.lat)),
    maxLng: Math.max(...corners.map((c) => c.lng)),
    maxLat: Math.max(...corners.map((c) => c.lat)),
  };
}

export function validateManifest(manifest: {
  schema: number;
  name: string;
  version: string;
  tileSize: number;
  crs: string;
  zooms: number[];
  layers: { id: string; dir: string }[];
}): void {
  if (manifest.schema !== 1) throw new Error('manifest.schema must be 1');
  if (!manifest.name) throw new Error('manifest.name is required');
  if (!manifest.version) throw new Error('manifest.version is required');
  if (manifest.tileSize !== 256) throw new Error('manifest.tileSize must be 256');
  if (manifest.crs !== 'GCJ02') throw new Error('manifest.crs must be GCJ02');
  if (!Array.isArray(manifest.zooms) || manifest.zooms.length !== 2) throw new Error('invalid zooms');
  for (const layer of manifest.layers) {
    if (layer.dir.startsWith('/') || layer.dir.includes('..')) throw new Error('unsafe layer dir');
  }
}
