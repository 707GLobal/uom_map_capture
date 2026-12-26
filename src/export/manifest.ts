/**
 * Drone Scanner 离线包 manifest 的严格校验。
 * 与 App 的 AirspaceManifest.parse 对齐，并额外要求本工具生成的包使用 GCJ-02。
 */
import { AppError } from '../core/errors.ts';

export interface ManifestLayer {
  id: string;
  dir: string;
  zooms?: [number, number];
}

export interface PackManifest {
  schema: number;
  name: string;
  version: string;
  generatedAt?: number;
  tileSize: number;
  crs: 'GCJ02' | 'WGS84';
  zooms: [number, number];
  bbox?: [number, number, number, number];
  style?: { fill: string; stroke: string; strokeWidth: number };
  attribution?: string;
  layers: ManifestLayer[];
}

const LAYER_ID = /^[a-z0-9_]{1,32}$/;
const COLOR = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function isSafeRelativePath(path: string): boolean {
  if (!path || path.startsWith('/') || path.startsWith('\\') || path.includes(':') || path.includes('\\')) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function fail(message: string): never {
  throw new AppError('PACK_MANIFEST_INVALID', message, { status: 422, stage: 'verifying', retryable: false });
}

export function validateZoomRange(value: unknown, label: string): [number, number] {
  if (!Array.isArray(value) || value.length !== 2) fail(`${label} 必须是 [min, max] 两个整数`);
  const [min, max] = value as unknown[];
  if (typeof min !== 'number' || typeof max !== 'number' || !Number.isInteger(min) || !Number.isInteger(max)) {
    fail(`${label} 必须是两个整数`);
  }
  if (min < 0 || min > 22 || max < 0 || max > 22) fail(`${label} 超出 0..22`);
  if (min > max) fail(`${label} 最小值大于最大值`);
  return [min, max];
}

export function validateManifest(input: unknown, options: { allowWgs84?: boolean } = {}): asserts input is PackManifest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('manifest 顶层必须是对象');
  const manifest = input as Record<string, unknown>;
  if (manifest.schema !== 1) fail('manifest.schema 必须为 1');
  if (typeof manifest.name !== 'string' || !manifest.name.trim()) fail('manifest.name 不能为空');
  if (typeof manifest.version !== 'string' || !manifest.version.trim()) fail('manifest.version 不能为空');
  if (manifest.tileSize !== 256) fail('manifest.tileSize 必须为 256');
  const crs = manifest.crs;
  if (crs !== 'GCJ02' && !(options.allowWgs84 && crs === 'WGS84')) {
    fail(options.allowWgs84 ? 'manifest.crs 只能是 GCJ02 或 WGS84' : 'manifest.crs 必须为 GCJ02');
  }
  const packZooms = validateZoomRange(manifest.zooms, 'manifest.zooms');
  if (manifest.generatedAt !== undefined) {
    if (typeof manifest.generatedAt !== 'number' || !Number.isFinite(manifest.generatedAt)) {
      fail('manifest.generatedAt 必须是数字');
    }
  }
  if (manifest.bbox !== undefined) {
    const bbox = manifest.bbox;
    if (
      !Array.isArray(bbox) ||
      bbox.length !== 4 ||
      bbox.some((value) => typeof value !== 'number' || !Number.isFinite(value))
    ) {
      fail('manifest.bbox 必须是四个有限数字');
    }
    const [minLng, minLat, maxLng, maxLat] = bbox as number[];
    if (minLng < -180 || maxLng > 180 || minLat < -85.0511 || maxLat > 85.0511 || minLng >= maxLng || minLat >= maxLat) {
      fail('manifest.bbox 不是合法的 WGS-84 矩形');
    }
  }
  if (manifest.style !== undefined) {
    const style = manifest.style;
    if (!style || typeof style !== 'object' || Array.isArray(style)) fail('manifest.style 必须是对象');
    const value = style as Record<string, unknown>;
    if (typeof value.fill !== 'string' || !COLOR.test(value.fill)) fail('manifest.style.fill 颜色格式非法');
    if (typeof value.stroke !== 'string' || !COLOR.test(value.stroke)) fail('manifest.style.stroke 颜色格式非法');
    if (
      typeof value.strokeWidth !== 'number' ||
      !Number.isFinite(value.strokeWidth) ||
      value.strokeWidth <= 0 ||
      value.strokeWidth > 20
    ) {
      fail('manifest.style.strokeWidth 超出 0..20');
    }
  }
  if (!Array.isArray(manifest.layers) || manifest.layers.length === 0) fail('manifest.layers 不能为空');
  const ids = new Set<string>();
  const dirs = new Set<string>();
  for (const [index, raw] of manifest.layers.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(`manifest.layers[${index}] 必须是对象`);
    const layer = raw as Record<string, unknown>;
    const id = typeof layer.id === 'string' ? layer.id.trim() : '';
    if (!LAYER_ID.test(id)) fail(`manifest.layers[${index}].id 非法（只允许小写字母、数字、下划线）`);
    if (ids.has(id)) fail(`manifest.layers 中 id 重复：${id}`);
    ids.add(id);
    const dir = typeof layer.dir === 'string' && layer.dir.trim() ? layer.dir.trim() : id;
    if (!isSafeRelativePath(dir)) fail(`manifest.layers[${index}].dir 非法或不安全`);
    if (dirs.has(dir)) fail(`manifest.layers 中目录重复：${dir}`);
    dirs.add(dir);
    if (layer.zooms !== undefined) {
      const zooms = validateZoomRange(layer.zooms, `manifest.layers[${index}].zooms`);
      if (zooms[0] < packZooms[0] || zooms[1] > packZooms[1]) {
        fail(`manifest.layers[${index}].zooms 超出包级 zoom 范围`);
      }
    }
  }
  if (manifest.attribution !== undefined && typeof manifest.attribution !== 'string') {
    fail('manifest.attribution 必须是字符串');
  }
}

export function layerZooms(manifest: PackManifest, layer: ManifestLayer): [number, number] {
  return layer.zooms ?? manifest.zooms;
}
