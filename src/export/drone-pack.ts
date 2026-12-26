/**
 * 生成 Drone Scanner 可直接导入的离线包（GCJ-02，schema 1）。
 *
 * 为什么逐像素反查而不是整体重投影：
 *  - 腾讯底图使用 GCJ-02 网格；把 WGS84 几何整体平移会随缩放出现偏移跳变；
 *  - 对输出瓦片的每个像素中心做 GCJ→WGS 反算，再用 2^18 网格判断覆盖，
 *    得到的就是“GCJ 网格上的真实形状”。
 *
 * 写出路径：预检 → .part 临时文件流式写 ZIP → 读回逐条目校验 → 原子重命名。
 * 普通导出在 worker 中运行；同步函数本身不累积整个压缩包到内存。
 */
import type { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { AppError, safeErrorMessage } from '../core/errors.ts';
import { encodePng } from '../core/png.ts';
import { gcj02ToWgs84, wgs84ToGcj02 } from '../core/geo.ts';
import { tileRangeForBBox, type LngLatBBox } from '../core/bbox.ts';
import { GridRenderer, TILE_SIZE } from '../render/grid-renderer.ts';
import { FileZipWriter } from '../core/zip.ts';
import { workspaceBounds } from './mbtiles.ts';
import { validateManifest, type PackManifest } from './manifest.ts';
import { PACK_LIMITS, verifyDronePack, type VerifyPackResult } from './verify.ts';

export { validateManifest } from './manifest.ts';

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
  /** 默认 false：目标已存在时拒绝，不覆盖旧成品；job 会先生成不冲突的新文件名。 */
  overwrite?: boolean;
  onProgress?: (progress: DronePackProgress) => void;
}

export interface DronePackProgress {
  phase: 'exporting' | 'verifying';
  scanned: number;
  planned: number;
  tilesDone: number;
  bytesWritten: number;
  verifyDone?: number;
  verifyTotal?: number;
}

export interface DronePackPlan {
  bbox: [number, number, number, number];
  zooms: [number, number];
  layerId: string;
  tilesByZoom: Record<number, number>;
  candidateTiles: number;
  estimatedEntries: number;
  name: string;
  version: string;
  style: DronePackStyle;
}

export interface DronePackResult {
  path: string;
  name: string;
  version: string;
  zooms: [number, number];
  bbox: [number, number, number, number];
  tiles: number;
  bytes: number;
  sha256: string;
  verification: Pick<VerifyPackResult, 'ok' | 'manifest' | 'tiles' | 'files' | 'totalUncompressedBytes' | 'warnings'>;
}

const DEFAULT_STYLE: DronePackStyle = {
  fill: '#7393F4F1',
  stroke: '#FF3FA3B0',
  strokeWidth: 2.5,
};

export function preflightDronePack(db: DatabaseSync, options: DronePackOptions): DronePackPlan {
  const renderer = new GridRenderer(db);
  if (renderer.empty) {
    throw new AppError('WORKSPACE_EMPTY', '抓取已完成，但工作文件没有可导出的空域几何', {
      status: 422,
      stage: 'exporting',
      retryable: false,
    });
  }
  const bbox = options.bbox ?? workspaceBounds(db);
  if (!bbox || !validBBox(bbox)) throw new AppError('EXPORT_BBOX_INVALID', '无法确定合法的导出范围');
  const minZoom = options.minZoom ?? 3;
  const maxZoom = options.maxZoom ?? 15;
  if (!Number.isInteger(minZoom) || !Number.isInteger(maxZoom) || minZoom < 0 || maxZoom > 22 || minZoom > maxZoom) {
    throw new AppError('ZOOM_INVALID', '导出级别必须是 0–22 的整数，且最小值不大于最大值', {
      field: 'zooms',
      stage: 'exporting',
    });
  }
  const name = options.name.trim();
  const version = options.version.trim();
  if (!name || name.length > 120 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new AppError('NAME_INVALID', '离线包名称不能为空、不能含控制字符，且不超过 120 字符', {
      field: 'name',
      stage: 'exporting',
    });
  }
  if (!version || version.length > 64 || /[\u0000-\u001f\u007f]/.test(version)) {
    throw new AppError('VERSION_INVALID', '版本号不能为空、不能含控制字符，且不超过 64 字符', {
      field: 'version',
      stage: 'exporting',
    });
  }
  const layerId = options.layerId ?? 'suitable';
  if (!/^[a-z0-9_]{1,32}$/.test(layerId)) {
    throw new AppError('LAYER_INVALID', '图层 id 只允许小写字母、数字、下划线');
  }
  const style = options.style ?? DEFAULT_STYLE;
  parseColor(style.fill);
  parseColor(style.stroke);
  if (!Number.isFinite(style.strokeWidth) || style.strokeWidth <= 0 || style.strokeWidth > 20) {
    throw new AppError('STYLE_INVALID', '描边宽度必须在 0–20 之间');
  }

  const gcjBox = wgsBoxToGcj(bbox);
  const tilesByZoom: Record<number, number> = {};
  let candidateTiles = 0;
  for (let z = minZoom; z <= maxZoom; z += 1) {
    const range = tileRangeForBBox(gcjBox, z);
    const count = (range.maxX - range.minX + 1) * (range.maxY - range.minY + 1);
    tilesByZoom[z] = count;
    candidateTiles += count;
  }
  if (candidateTiles + 1 > PACK_LIMITS.maxEntries) {
    throw new AppError(
      'PACK_TOO_LARGE',
      `预计最多 ${candidateTiles + 1} 个条目，超过 Drone Scanner 的 ${PACK_LIMITS.maxEntries} 条上限；请缩小范围或降低最大 zoom`,
      { status: 422, stage: 'exporting', retryable: false },
    );
  }
  if (candidateTiles + 1 > PACK_LIMITS.maxWriterEntries) {
    throw new AppError(
      'PACK_TOO_LARGE',
      `预计最多 ${candidateTiles + 1} 个条目，超过当前 ZIP 写入器可安全生成的 ${PACK_LIMITS.maxWriterEntries} 条上限；请降低最大 zoom`,
      { status: 422, stage: 'exporting', retryable: false },
    );
  }
  return {
    bbox: [bbox.minLng, bbox.minLat, bbox.maxLng, bbox.maxLat],
    zooms: [minZoom, maxZoom],
    layerId,
    tilesByZoom,
    candidateTiles,
    estimatedEntries: candidateTiles + 1,
    name,
    version,
    style: { ...style },
  };
}

export function exportDronePack(db: DatabaseSync, outputPath: string, options: DronePackOptions): DronePackResult {
  const plan = preflightDronePack(db, options);
  if (existsSync(outputPath) && !options.overwrite) {
    throw new AppError('OUTPUT_EXISTS', `目标文件已存在：${outputPath}`, { status: 409, stage: 'exporting' });
  }
  mkdirSync(dirname(outputPath), { recursive: true });
  const partPath = `${outputPath}.${process.pid}.${randomUUID()}.part`;
  let writer: FileZipWriter | null = null;
  let lastReport = 0;
  try {
    const renderer = new GridRenderer(db);
    const [minZoom, maxZoom] = plan.zooms;
    const [minLng, minLat, maxLng, maxLat] = plan.bbox;
    const bbox: LngLatBBox = { minLng, minLat, maxLng, maxLat };
    const fill = parseColor(plan.style.fill);
    const stroke = parseColor(plan.style.stroke);
    const gcjBox = wgsBoxToGcj(bbox);
    writer = new FileZipWriter(partPath);
    let scanned = 0;
    let tiles = 0;
    let uncompressedBytes = 0;
    const report = (force = false): void => {
      const now = Date.now();
      if (!force && now - lastReport < 120) return;
      lastReport = now;
      options.onProgress?.({
        phase: 'exporting',
        scanned,
        planned: plan.candidateTiles,
        tilesDone: tiles,
        bytesWritten: writer?.bytesWritten ?? 0,
      });
    };
    report(true);

    for (let z = minZoom; z <= maxZoom; z += 1) {
      const range = tileRangeForBBox(gcjBox, z);
      for (let y = range.minY; y <= range.maxY; y += 1) {
        for (let x = range.minX; x <= range.maxX; x += 1) {
          scanned += 1;
          const png = renderStyledTile(renderer, z, x, y, fill, stroke);
          if (png) {
            if (tiles + 2 > PACK_LIMITS.maxWriterEntries) {
              throw new AppError('PACK_TOO_LARGE', '实际瓦片数超过当前 ZIP 写入器上限，请降低最大 zoom', {
                status: 422,
                stage: 'exporting',
              });
            }
            if (png.length > PACK_LIMITS.maxEntryBytes) {
              throw new AppError('PACK_TOO_LARGE', `瓦片 ${z}/${x}/${y} 超过单文件 8 MB 上限`, {
                status: 422,
                stage: 'exporting',
              });
            }
            uncompressedBytes += png.length;
            if (uncompressedBytes + 4096 > PACK_LIMITS.maxUncompressedBytes) {
              throw new AppError('PACK_TOO_LARGE', '离线包解压总量将超过 App 的 300 MB 上限，请缩小范围或降低最大 zoom', {
                status: 422,
                stage: 'exporting',
              });
            }
            writer.add(`${plan.layerId}/${z}/${x}/${y}.png`, png);
            tiles += 1;
          }
          report();
        }
      }
    }
    if (tiles === 0) {
      throw new AppError('WORKSPACE_EMPTY', '所选范围和级别内没有可导出的空域瓦片', {
        status: 422,
        stage: 'exporting',
      });
    }
    const manifest: PackManifest = {
      schema: 1,
      name: plan.name,
      version: plan.version,
      generatedAt: Date.now(),
      tileSize: 256,
      crs: 'GCJ02',
      zooms: plan.zooms,
      bbox: plan.bbox,
      style: {
        fill: plan.style.fill,
        stroke: plan.style.stroke,
        strokeWidth: plan.style.strokeWidth,
      },
      attribution: 'UOM 适飞空域（个人离线使用，请遵守数据来源条款）',
      layers: [{ id: plan.layerId, dir: plan.layerId, zooms: plan.zooms }],
    };
    validateManifest(manifest);
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
    if (uncompressedBytes + manifestBytes.length > PACK_LIMITS.maxUncompressedBytes) {
      throw new AppError('PACK_TOO_LARGE', '离线包解压总量将超过 App 的 300 MB 上限', {
        status: 422,
        stage: 'exporting',
      });
    }
    writer.add('manifest.json', manifestBytes);
    const finished = writer.finish();
    writer = null;

    options.onProgress?.({
      phase: 'verifying',
      scanned,
      planned: plan.candidateTiles,
      tilesDone: tiles,
      bytesWritten: finished.bytes,
      verifyDone: 0,
      verifyTotal: tiles + 1,
    });
    const verified = verifyDronePack(
      partPath,
      { tiles, layerId: plan.layerId, name: plan.name, version: plan.version },
      (verifyDone, verifyTotal) => {
        options.onProgress?.({
          phase: 'verifying',
          scanned,
          planned: plan.candidateTiles,
          tilesDone: tiles,
          bytesWritten: finished.bytes,
          verifyDone,
          verifyTotal,
        });
      },
    );
    if (existsSync(outputPath) && !options.overwrite) {
      throw new AppError('OUTPUT_EXISTS', `目标文件已存在：${outputPath}`, { status: 409, stage: 'exporting' });
    }
    renameSync(partPath, outputPath);
    const result: DronePackResult = {
      path: outputPath,
      name: plan.name,
      version: plan.version,
      zooms: plan.zooms,
      bbox: plan.bbox,
      tiles,
      bytes: statSync(outputPath).size,
      sha256: sha256File(outputPath),
      verification: {
        ok: true,
        manifest: verified.manifest,
        tiles: verified.tiles,
        files: verified.files,
        totalUncompressedBytes: verified.totalUncompressedBytes,
        warnings: verified.warnings,
      },
    };
    options.onProgress?.({
      phase: 'verifying',
      scanned,
      planned: plan.candidateTiles,
      tilesDone: tiles,
      bytesWritten: result.bytes,
      verifyDone: verified.files,
      verifyTotal: verified.files,
    });
    return result;
  } catch (error) {
    try {
      writer?.abort();
    } catch {
      /* ignore */
    }
    try {
      if (existsSync(partPath)) unlinkSync(partPath);
    } catch {
      /* 清理失败不掩盖导出错误 */
    }
    if (error instanceof AppError) throw error;
    throw new AppError('EXPORT_FAILED', `生成离线包失败：${safeErrorMessage(error)}`, {
      status: 500,
      stage: 'exporting',
      retryable: true,
    });
  }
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
  if (typeof value !== 'string') throw new AppError('STYLE_INVALID', '颜色必须是十六进制字符串');
  const hex = value.replace('#', '').trim();
  if (!/^([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(hex)) {
    throw new AppError('STYLE_INVALID', `颜色格式无效：${value}`);
  }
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

function validBBox(box: LngLatBBox): boolean {
  return (
    [box.minLng, box.minLat, box.maxLng, box.maxLat].every(Number.isFinite) &&
    box.minLng >= -180 &&
    box.maxLng <= 180 &&
    box.minLat >= -85.0511 &&
    box.maxLat <= 85.0511 &&
    box.minLng < box.maxLng &&
    box.minLat < box.maxLat
  );
}

function sha256File(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let position = 0;
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, position);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
      position += read;
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}
