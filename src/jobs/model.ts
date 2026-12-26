/**
 * Job 数据模型与 API 输入校验。所有上限都在服务端强制执行，前端估算只作提示。
 */
import { existsSync, statSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import type { LngLatBBox } from '../core/bbox.ts';
import { tileRangeForBBox } from '../core/bbox.ts';
import { AppError, type ErrorPayload } from '../core/errors.ts';
import { inspectWorkspace } from '../core/workspace.ts';
import type { DestinationRegistry } from './destinations.ts';

export const MIN_BBOX_AREA_DEG2 = 0.000001;
export const MAX_Z9_ROOTS = 4096;
export const WMS_GROUPS_PER_ROOT = 6;
export const MAX_EXPECTED_WMS_REQUESTS = MAX_Z9_ROOTS * WMS_GROUPS_PER_ROOT;
export const MAX_QPS = 30;
/** 与前端框选保持一致：只处理中国境内的 UOM 数据。 */
export const CHINA_BOUNDS = { minLng: 73, minLat: 18, maxLng: 135.5, maxLat: 54.5 } as const;

export type JobStatus =
  | 'queued'
  | 'authorizing'
  | 'fetching'
  | 'exporting'
  | 'verifying'
  | 'completed'
  | 'completed_empty'
  | 'fetch_failed'
  | 'export_failed'
  | 'failed'
  | 'cancelling'
  | 'cancelled'
  | 'interrupted';

export type OutputFormat = 'drone-pack' | 'mbtiles' | 'workspace-only';

export interface PackStyle {
  fill: string;
  stroke: string;
  strokeWidth: number;
}

export interface OutputSpec {
  format: OutputFormat;
  name: string;
  version: string;
  keepWorkspace: boolean;
  zooms: [number, number];
  style?: PackStyle;
}

export interface FetchState {
  state: 'pending' | 'running' | 'complete' | 'failed' | 'cancelled';
  done: number;
  total: number;
  rootsWithData: number;
  rootsEmpty: number;
  cells: number;
  actualHttpRequests: number;
  retries: number;
  rootAttempts: number;
  updatedAt: number | null;
}

export interface JobOutput {
  kind: 'drone-pack' | 'mbtiles' | 'workspace';
  path: string;
  fileName: string;
  bytes: number;
  tiles?: number;
  sha256?: string;
  version?: string;
  zooms?: [number, number];
  totalUncompressedBytes?: number;
  files?: number;
  warnings?: string[];
}

export interface ExportState {
  state: 'skipped' | 'pending' | 'running' | 'verifying' | 'complete' | 'failed' | 'empty' | 'cancelled';
  scanned: number;
  planned: number;
  tilesDone: number;
  bytesWritten: number;
  verifyDone: number;
  verifyTotal: number;
  updatedAt: number | null;
  result: JobOutput | null;
}

export interface JobRecord {
  version: 1;
  id: string;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  status: JobStatus;
  previousStatus: JobStatus | null;
  attempt: number;
  bbox: LngLatBBox;
  qps: number;
  size: number;
  retries: number;
  outputSpec: OutputSpec;
  destinationId: string;
  outputRoot: string;
  workspacePath: string;
  workspaceDeleted: boolean;
  resumedFrom: string | null;
  fetch: FetchState;
  export: ExportState;
  error: ErrorPayload | null;
  errorPhase: 'fetch' | 'export' | null;
}

export interface JobCreateInput {
  bbox: LngLatBBox;
  qps: number;
  size: number;
  retries: number;
  outputSpec: OutputSpec;
  destinationId: string;
  outputRoot: string;
  /** 该字段只由服务端校验后的 selector 解析而来，绝不由客户端直接指定绝对路径。 */
  resumeWorkspacePath: string | null;
  resumeName: string | null;
}

export function isTerminalStatus(status: JobStatus): boolean {
  return (
    status === 'completed' ||
    status === 'completed_empty' ||
    status === 'fetch_failed' ||
    status === 'export_failed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'interrupted'
  );
}

export function computeRootCount(bbox: LngLatBBox): number {
  const range = tileRangeForBBox(bbox, 9);
  return (range.maxX - range.minX + 1) * (range.maxY - range.minY + 1);
}

export function bboxApproxAreaKm2(bbox: LngLatBBox): number {
  const midLat = ((bbox.minLat + bbox.maxLat) / 2) * (Math.PI / 180);
  return (
    Math.abs(bbox.maxLng - bbox.minLng) *
    Math.abs(bbox.maxLat - bbox.minLat) *
    111.32 *
    111.32 *
    Math.max(0.01, Math.cos(midLat))
  );
}

export function validateBBox(input: LngLatBBox): LngLatBBox {
  const { minLng, minLat, maxLng, maxLat } = input;
  if (![minLng, minLat, maxLng, maxLat].every(Number.isFinite)) {
    throw new AppError('BBOX_INVALID', '范围四至必须是有限数字', { field: 'bbox' });
  }
  if (minLng < -180 || maxLng > 180 || minLat < -85.0511 || maxLat > 85.0511) {
    throw new AppError('BBOX_INVALID', '经度需在 -180..180、纬度需在 -85.05..85.05 内', { field: 'bbox' });
  }
  if (minLng >= maxLng || minLat >= maxLat) {
    throw new AppError('BBOX_INVALID', '范围的最小经/纬度必须小于最大值', { field: 'bbox' });
  }
  if (
    minLng < CHINA_BOUNDS.minLng ||
    maxLng > CHINA_BOUNDS.maxLng ||
    minLat < CHINA_BOUNDS.minLat ||
    maxLat > CHINA_BOUNDS.maxLat
  ) {
    throw new AppError('BBOX_OUTSIDE_CHINA', '仅支持中国境内范围', { field: 'bbox' });
  }
  const area = (maxLng - minLng) * (maxLat - minLat);
  if (area < MIN_BBOX_AREA_DEG2) {
    throw new AppError('BBOX_TOO_SMALL', '框选范围太小，请拖大一些或提高经纬度精度', { field: 'bbox' });
  }
  const roots = computeRootCount(input);
  if (roots > MAX_Z9_ROOTS) {
    throw new AppError(
      'BBOX_TOO_LARGE',
      `范围覆盖 ${roots} 个 z9 root，超过单任务 ${MAX_Z9_ROOTS} 个上限；请缩小范围或拆分为多个小任务`,
      { field: 'bbox' },
    );
  }
  return { minLng, minLat, maxLng, maxLat };
}

export function normalizeJobInput(
  body: Record<string, unknown>,
  destinations: DestinationRegistry,
  dataDir: string,
): JobCreateInput {
  const resumeSelector = typeof body.resumeFrom === 'string' && body.resumeFrom.trim() ? body.resumeFrom.trim() : null;
  let bbox = readOptionalBBox(body);
  let qps = body.qps === undefined ? 3 : Number(body.qps);
  let size = body.size === undefined ? 1024 : Number(body.size);
  let retries = body.retries === undefined ? 5 : Number(body.retries);
  let resumeWorkspacePath: string | null = null;
  let resumeName: string | null = null;

  if (resumeSelector) {
    const resolved = resolveResumeWorkspace(dataDir, resumeSelector);
    const summary = inspectWorkspace(resolved.path);
    if (summary.schemaVersion !== 1 || summary.metadata['uomcap:source'] !== 'uom-wms') {
      throw new AppError('RESUME_WORKSPACE_INVALID', '只能续传 schema 1 的 UOM WMS 工作文件', { field: 'resumeFrom' });
    }
    const meta = summary.metadata;
    const savedBboxRaw = (meta['uomcap:bbox'] ?? '').split(',').map(Number);
    if (savedBboxRaw.length !== 4 || savedBboxRaw.some((value) => !Number.isFinite(value))) {
      throw new AppError('RESUME_WORKSPACE_INVALID', '所选工作文件缺少可验证的 bbox，无法续传', { field: 'resumeFrom' });
    }
    const savedBbox = validateBBox({
      minLng: savedBboxRaw[0],
      minLat: savedBboxRaw[1],
      maxLng: savedBboxRaw[2],
      maxLat: savedBboxRaw[3],
    });
    if (bbox && !sameBBox(bbox, savedBbox)) {
      throw new AppError('RESUME_BBOX_MISMATCH', '续传必须沿用工作文件原来的 bbox', { field: 'bbox' });
    }
    bbox = savedBbox;
    const savedSize = Number(meta['uomcap:supertile_size']);
    if (body.size !== undefined && Number(body.size) !== savedSize) {
      throw new AppError('RESUME_PARAM_MISMATCH', '续传的 supertile 尺寸与原工作文件不一致', { field: 'size' });
    }
    size = savedSize;
    if (meta['uomcap:qps'] !== undefined) {
      if (body.qps !== undefined && Number(body.qps) !== Number(meta['uomcap:qps'])) {
        throw new AppError('RESUME_PARAM_MISMATCH', '续传的 QPS 与原工作文件不一致', { field: 'qps' });
      }
      qps = Number(meta['uomcap:qps']);
    }
    if (meta['uomcap:retries'] !== undefined) {
      if (body.retries !== undefined && Number(body.retries) !== Number(meta['uomcap:retries'])) {
        throw new AppError('RESUME_PARAM_MISMATCH', '续传的重试次数与原工作文件不一致', { field: 'retries' });
      }
      retries = Number(meta['uomcap:retries']);
    }
    resumeWorkspacePath = resolved.path;
    resumeName = meta['uomcap:name'] ?? basename(resolved.path, '.uomcap');
  }

  if (!bbox) throw new AppError('BBOX_INVALID', '请先框选抓取范围', { field: 'bbox' });
  bbox = validateBBox(bbox);
  if (!Number.isFinite(qps) || qps <= 0 || qps > MAX_QPS) {
    throw new AppError('QPS_INVALID', `QPS 必须大于 0 且不超过 ${MAX_QPS}`, { field: 'qps' });
  }
  if (![512, 1024, 2048].includes(size)) {
    throw new AppError('SIZE_INVALID', 'supertile 尺寸只支持 512 / 1024 / 2048', { field: 'size' });
  }
  if (!Number.isInteger(retries) || retries < 0 || retries > 10) {
    throw new AppError('RETRIES_INVALID', '重试次数必须是 0–10 的整数', { field: 'retries' });
  }
  const outputSpec = normalizeOutputSpec(body.output, resumeName);
  const destination = destinations.get(
    typeof body.destinationId === 'string'
      ? body.destinationId
      : typeof body.output === 'object' && body.output && 'destinationId' in body.output
        ? String((body.output as Record<string, unknown>).destinationId)
        : 'default',
  );
  return {
    bbox,
    qps,
    size,
    retries,
    outputSpec,
    destinationId: destination.id,
    outputRoot: destination.path,
    resumeWorkspacePath,
    resumeName,
  };
}

function readOptionalBBox(body: Record<string, unknown>): LngLatBBox | null {
  const raw = body.bbox;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const value = raw as Record<string, unknown>;
    return {
      minLng: Number(value.minLng),
      minLat: Number(value.minLat),
      maxLng: Number(value.maxLng),
      maxLat: Number(value.maxLat),
    };
  }
  if ([body.minLng, body.minLat, body.maxLng, body.maxLat].some((value) => value !== undefined)) {
    return {
      minLng: Number(body.minLng),
      minLat: Number(body.minLat),
      maxLng: Number(body.maxLng),
      maxLat: Number(body.maxLat),
    };
  }
  return null;
}

function sameBBox(a: LngLatBBox, b: LngLatBBox): boolean {
  return (
    Math.abs(a.minLng - b.minLng) < 1e-9 &&
    Math.abs(a.minLat - b.minLat) < 1e-9 &&
    Math.abs(a.maxLng - b.maxLng) < 1e-9 &&
    Math.abs(a.maxLat - b.maxLat) < 1e-9
  );
}

export function normalizeOutputSpec(raw: unknown, fallbackName: string | null): OutputSpec {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const format = String(value.format ?? 'drone-pack');
  if (format !== 'drone-pack' && format !== 'mbtiles' && format !== 'workspace-only') {
    throw new AppError('FORMAT_INVALID', '成品类型只支持 drone-pack / mbtiles / workspace-only', { field: 'format' });
  }
  const name = normalizePackName(typeof value.name === 'string' ? value.name : fallbackName ?? defaultPackName());
  const versionRaw = typeof value.version === 'string' ? value.version.trim() : defaultPackVersion();
  if (!versionRaw || versionRaw.length > 64 || /[\u0000-\u001f\u007f]/.test(versionRaw)) {
    throw new AppError('VERSION_INVALID', '版本号不能为空、不能含控制字符，且不超过 64 字符', { field: 'version' });
  }
  const zoomsRaw = value.zooms;
  let zooms: [number, number] = [3, 15];
  if (zoomsRaw !== undefined) {
    if (!Array.isArray(zoomsRaw) || zoomsRaw.length !== 2) {
      throw new AppError('ZOOM_INVALID', '导出级别必须是 [min, max]', { field: 'zooms' });
    }
    const min = Number(zoomsRaw[0]);
    const max = Number(zoomsRaw[1]);
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max > 22 || min > max) {
      throw new AppError('ZOOM_INVALID', '导出级别必须是 0–22 的整数，且最小值不大于最大值', { field: 'zooms' });
    }
    zooms = [min, max];
  }
  const keepWorkspace = format === 'workspace-only' ? true : value.keepWorkspace !== false;
  let style: PackStyle | undefined;
  if (value.style !== undefined) {
    const styleRaw = value.style as Record<string, unknown> | null;
    if (!styleRaw || typeof styleRaw !== 'object') {
      throw new AppError('STYLE_INVALID', '样式配置无效', { field: 'style' });
    }
    const fill = styleRaw.fill === undefined ? '#7393F4F1' : String(styleRaw.fill);
    const stroke = styleRaw.stroke === undefined ? '#FF3FA3B0' : String(styleRaw.stroke);
    const strokeWidth = styleRaw.strokeWidth === undefined ? 2.5 : Number(styleRaw.strokeWidth);
    if (!/^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(fill) || !/^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(stroke)) {
      throw new AppError('STYLE_INVALID', '颜色必须使用 #RRGGBB 或 #AARRGGBB', { field: 'style' });
    }
    if (!Number.isFinite(strokeWidth) || strokeWidth <= 0 || strokeWidth > 20) {
      throw new AppError('STYLE_INVALID', '描边宽度必须在 0–20 之间', { field: 'style' });
    }
    style = { fill, stroke, strokeWidth };
  }
  return { format, name, version: versionRaw, keepWorkspace, zooms, ...(style ? { style } : {}) };
}

export function defaultPackVersion(now = new Date()): string {
  const date = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('-');
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((value) => String(value).padStart(2, '0'))
    .join('');
  return `${date}-${time}`;
}

export function defaultPackName(now = new Date()): string {
  return `UOM适飞空域-${defaultPackVersion(now)}`;
}

export function normalizePackName(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim().slice(0, 100);
  const value = cleaned || defaultPackName();
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value) ? `_${value}` : value;
}

/** 只允许工作目录内的直接 .uomcap 文件；支持旧页面的 workspaces/<文件名> 选择器。 */
export function resolveResumeWorkspace(dataDir: string, selector: string): { path: string } {
  const normalized = selector.replace(/\\/g, '/');
  const match = /^(?:workspaces\/)?([^/]+\.uomcap)$/i.exec(normalized);
  if (!match || match[1] === '.' || match[1] === '..' || match[1].includes('..')) {
    throw new AppError('RESUME_WORKSPACE_INVALID', '续传工作文件选择器无效', { field: 'resumeFrom' });
  }
  const workspacesDir = join(resolve(dataDir), 'workspaces');
  const candidate = resolve(workspacesDir, match[1]);
  if (!candidate.startsWith(workspacesDir + sep)) {
    throw new AppError('RESUME_WORKSPACE_INVALID', '续传工作文件不在工作目录内', { field: 'resumeFrom' });
  }
  if (!existsSync(candidate) || !statSync(candidate).isFile()) {
    throw new AppError('RESUME_WORKSPACE_INVALID', '要续传的工作文件不存在', { field: 'resumeFrom' });
  }
  return { path: candidate };
}

export function uniqueOutputPath(directory: string, name: string, extension: string): string {
  const safe = normalizePackName(name).slice(0, 80) || 'uom-airspace';
  const root = resolve(directory);
  for (let n = 1; n < 10000; n += 1) {
    const suffix = n === 1 ? '' : `-${n}`;
    const candidate = resolve(root, `${safe}${suffix}${extension}`);
    if (!candidate.startsWith(root + sep)) throw new AppError('DESTINATION_NOT_WRITABLE', '输出路径越界');
    if (!existsSync(candidate)) return candidate;
  }
  throw new AppError('OUTPUT_EXISTS', '同名输出文件过多，请换一个名称');
}

export function extensionForFormat(format: OutputFormat): string {
  return format === 'drone-pack' ? '.zip' : format === 'mbtiles' ? '.mbtiles' : '';
}
