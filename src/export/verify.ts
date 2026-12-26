/**
 * 离线包读回校验：不信任刚写出的 manifest，逐条目解压并检查 CRC、PNG 尺寸与路径。
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { AppError } from '../core/errors.ts';
import { crc32, decodePng } from '../core/png.ts';
import {
  type PackManifest,
  isSafeRelativePath,
  layerZooms,
  validateManifest,
} from './manifest.ts';

export const PACK_LIMITS = {
  /** Drone Scanner 1.1.6 导入上限 */
  maxEntries: 80_000,
  maxUncompressedBytes: 300 * 1024 * 1024,
  maxEntryBytes: 8 * 1024 * 1024,
  /** 当前 ZIP writer 的 classic central directory 条目数上限；实际写入时执行更严格限制 */
  maxWriterEntries: 65_535,
} as const;

interface ZipEntry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

export interface VerifyPackResult {
  ok: true;
  manifest: PackManifest;
  tiles: number;
  files: number;
  totalUncompressedBytes: number;
  zipBytes: number;
  warnings: string[];
}

function fail(code: string, message: string): never {
  throw new AppError(code, message, { status: 422, stage: 'verifying', retryable: false });
}

function readExact(fd: number, length: number, position: number): Buffer {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const read = readSync(fd, buffer, offset, length - offset, position + offset);
    if (read <= 0) fail('PACK_VERIFY_FAILED', '离线包文件不完整');
    offset += read;
  }
  return buffer;
}

function parseEntries(fd: number, fileSize: number): ZipEntry[] {
  if (fileSize < 22) fail('PACK_VERIFY_FAILED', '离线包不是有效的 ZIP 文件');
  const tailLength = Math.min(fileSize, 65_557);
  const tail = readExact(fd, tailLength, fileSize - tailLength);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail('PACK_VERIFY_FAILED', '离线包缺少 ZIP 中央目录结束记录');
  const disk = tail.readUInt16LE(eocd + 4);
  const centralDisk = tail.readUInt16LE(eocd + 6);
  const countDisk = tail.readUInt16LE(eocd + 8);
  const count = tail.readUInt16LE(eocd + 10);
  const centralSize = tail.readUInt32LE(eocd + 12);
  const centralOffset = tail.readUInt32LE(eocd + 16);
  if (disk !== 0 || centralDisk !== 0 || countDisk !== count) fail('PACK_VERIFY_FAILED', '不支持分卷 ZIP');
  if (count === 0 || count === 0xffff || centralOffset === 0xffffffff) fail('PACK_VERIFY_FAILED', '离线包为空或 ZIP64 条目数不被当前校验器支持');
  if (count > PACK_LIMITS.maxEntries) fail('PACK_TOO_LARGE', `离线包条目数 ${count} 超过 App 上限 ${PACK_LIMITS.maxEntries}`);
  if (centralOffset + centralSize > fileSize) fail('PACK_VERIFY_FAILED', '离线包中央目录越界');
  const central = readExact(fd, centralSize, centralOffset);
  const entries: ZipEntry[] = [];
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > central.length || central.readUInt32LE(offset) !== 0x02014b50) {
      fail('PACK_VERIFY_FAILED', `离线包中央目录第 ${index + 1} 项损坏`);
    }
    const flags = central.readUInt16LE(offset + 8);
    const method = central.readUInt16LE(offset + 10);
    const crc = central.readUInt32LE(offset + 16);
    const compressedSize = central.readUInt32LE(offset + 20);
    const uncompressedSize = central.readUInt32LE(offset + 24);
    const nameLength = central.readUInt16LE(offset + 28);
    const extraLength = central.readUInt16LE(offset + 30);
    const commentLength = central.readUInt16LE(offset + 32);
    const localOffset = central.readUInt32LE(offset + 42);
    if (offset + 46 + nameLength + extraLength + commentLength > central.length) {
      fail('PACK_VERIFY_FAILED', `离线包中央目录第 ${index + 1} 项长度越界`);
    }
    if (flags & 0x0001) fail('PACK_VERIFY_FAILED', '离线包包含加密条目');
    if (method !== 0 && method !== 8) fail('PACK_VERIFY_FAILED', `离线包条目使用了不支持的压缩方法 ${method}`);
    const name = central.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (!isSafeRelativePath(name)) fail('PACK_VERIFY_FAILED', `离线包含有不安全路径：${name}`);
    if (uncompressedSize > PACK_LIMITS.maxEntryBytes) {
      fail('PACK_TOO_LARGE', `离线包条目 ${name} 超过单文件 8 MB 上限`);
    }
    entries.push({ name, method, crc, compressedSize, uncompressedSize, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function readEntry(fd: number, fileSize: number, entry: ZipEntry): Buffer {
  if (entry.localOffset + 30 > fileSize) fail('PACK_VERIFY_FAILED', `离线包条目 ${entry.name} 本地头越界`);
  const header = readExact(fd, 30, entry.localOffset);
  if (header.readUInt32LE(0) !== 0x04034b50) fail('PACK_VERIFY_FAILED', `离线包条目 ${entry.name} 本地头损坏`);
  const nameLength = header.readUInt16LE(26);
  const extraLength = header.readUInt16LE(28);
  const dataOffset = entry.localOffset + 30 + nameLength + extraLength;
  if (dataOffset + entry.compressedSize > fileSize) fail('PACK_VERIFY_FAILED', `离线包条目 ${entry.name} 数据越界`);
  const compressed = readExact(fd, entry.compressedSize, dataOffset);
  let data: Buffer;
  try {
    data = entry.method === 8 ? inflateRawSync(compressed) : compressed;
  } catch {
    fail('PACK_VERIFY_FAILED', `离线包条目 ${entry.name} 无法解压`);
  }
  if (data.length !== entry.uncompressedSize) fail('PACK_VERIFY_FAILED', `离线包条目 ${entry.name} 解压大小不符`);
  if (crc32(data) !== entry.crc) fail('PACK_VERIFY_FAILED', `离线包条目 ${entry.name} CRC 校验失败`);
  return data;
}

export function verifyDronePack(
  path: string,
  expected: { tiles?: number; layerId?: string; name?: string; version?: string } = {},
  onProgress?: (done: number, total: number) => void,
): VerifyPackResult {
  const fd = openSync(path, 'r');
  try {
    const fileSize = fstatSync(fd).size;
    const entries = parseEntries(fd, fileSize);
    const names = new Set<string>();
    for (const entry of entries) {
      if (names.has(entry.name)) fail('PACK_VERIFY_FAILED', `离线包含重复条目：${entry.name}`);
      names.add(entry.name);
    }
    const manifestEntry = entries.find((entry) => entry.name === 'manifest.json');
    if (!manifestEntry) fail('PACK_VERIFY_FAILED', '离线包缺少 manifest.json');
    let manifest: unknown;
    try {
      manifest = JSON.parse(readEntry(fd, fileSize, manifestEntry).toString('utf8'));
    } catch (error) {
      if (error instanceof AppError) throw error;
      fail('PACK_MANIFEST_INVALID', 'manifest.json 不是合法 JSON');
    }
    validateManifest(manifest);
    if (expected.name !== undefined && manifest.name !== expected.name) fail('PACK_VERIFY_FAILED', 'manifest.name 与导出参数不一致');
    if (expected.version !== undefined && manifest.version !== expected.version) {
      fail('PACK_VERIFY_FAILED', 'manifest.version 与导出参数不一致');
    }
    if (expected.layerId !== undefined && !manifest.layers.some((layer) => layer.id === expected.layerId)) {
      fail('PACK_VERIFY_FAILED', 'manifest.layers 缺少预期图层');
    }
    let totalUncompressed = 0;
    let tiles = 0;
    const warnings: string[] = [];
    const layerObserved = new Map<string, { min: number; max: number; count: number }>();
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      totalUncompressed += entry.uncompressedSize;
      if (totalUncompressed > PACK_LIMITS.maxUncompressedBytes) {
        fail('PACK_TOO_LARGE', '离线包解压总量超过 App 的 300 MB 上限');
      }
      const data = readEntry(fd, fileSize, entry);
      if (entry.name === 'manifest.json') {
        /* 已解析 */
      } else {
        const layer = manifest.layers.find((item) => entry.name.startsWith(`${item.dir}/`));
        if (!layer) {
          warnings.push(`忽略图层目录之外的条目：${entry.name}`);
        } else {
          const rest = entry.name.slice(layer.dir.length + 1);
          const match = /^(\d+)\/(\d+)\/(\d+)\.png$/.exec(rest);
          if (!match) fail('PACK_VERIFY_FAILED', `瓦片路径格式非法：${entry.name}`);
          const z = Number(match[1]);
          const x = Number(match[2]);
          const y = Number(match[3]);
          const [minZoom, maxZoom] = layerZooms(manifest, layer);
          if (z < minZoom || z > maxZoom) fail('PACK_VERIFY_FAILED', `瓦片级别 ${z} 不在声明范围 ${minZoom}-${maxZoom}：${entry.name}`);
          const limit = 2 ** z;
          if (x < 0 || x >= limit || y < 0 || y >= limit) fail('PACK_VERIFY_FAILED', `瓦片编号越界：${entry.name}`);
          const observed = layerObserved.get(layer.id) ?? { min: Infinity, max: -Infinity, count: 0 };
          observed.min = Math.min(observed.min, z);
          observed.max = Math.max(observed.max, z);
          observed.count += 1;
          layerObserved.set(layer.id, observed);
          try {
            const png = decodePng(data);
            if (png.width !== 256 || png.height !== 256) fail('PACK_VERIFY_FAILED', `瓦片尺寸不是 256x256：${entry.name}`);
          } catch (error) {
            if (error instanceof AppError) throw error;
            fail('PACK_VERIFY_FAILED', `瓦片不是有效 PNG：${entry.name}`);
          }
          tiles += 1;
        }
      }
      onProgress?.(index + 1, entries.length);
    }
    for (const layer of manifest.layers) {
      const observed = layerObserved.get(layer.id);
      if (!observed || observed.count === 0) fail('PACK_VERIFY_FAILED', `图层 ${layer.id} 没有任何瓦片`);
      const [minZoom, maxZoom] = layerZooms(manifest, layer);
      if (observed.min !== minZoom || observed.max !== maxZoom) {
        fail('PACK_VERIFY_FAILED', `图层 ${layer.id} 的 tiles 级别 ${observed.min}-${observed.max} 与声明 ${minZoom}-${maxZoom} 不一致`);
      }
    }
    if (expected.tiles !== undefined && tiles !== expected.tiles) {
      fail('PACK_VERIFY_FAILED', `离线包瓦片数 ${tiles} 与导出结果 ${expected.tiles} 不一致`);
    }
    return { ok: true, manifest, tiles, files: entries.length, totalUncompressedBytes: totalUncompressed, zipBytes: fileSize, warnings };
  } finally {
    closeSync(fd);
  }
}
