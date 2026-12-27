/**
 * 抓取编排：按 z9 root 逐个请求 WMS supertile → 矢量化 → 写工作文件。
 *
 * - 单任务串行，符合“单账号单会话”的合规约束；
 * - 每个 root 一个完整事务；有数据和无数据都会记录检查结果，续传不会重抓；
 * - 401/403 只刷新 token 再试一次；429/5xx/网络错误指数退避；
 * - 进度中的 actualHttpRequests 是真正发出的 WMS HTTP 次数（含各组重试）；
 * - 抓取期间按 lease TTL 的约 1/3 周期续租，取消只在 root 边界留完整事务。
 */
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { tileRangeForBBox, type LngLatBBox } from '../core/bbox.ts';
import {
  bitmapToRects,
  GRID_VERSION,
  GRID_VERSION_METADATA_KEY,
  paintRects,
  ROOT_ZOOM,
  vectorizeMaskToGridRoots,
  type GridRootPatch,
} from '../core/vectorize.ts';
import { decodeRootRects, encodeRootRects } from '../core/geo.ts';
import { AppError } from '../core/errors.ts';
import {
  LEASE_HEARTBEAT_MS,
  acquireLease,
  getGridRoot,
  getMetadata,
  initializeWorkspace,
  listGridRoots,
  listRootChecks,
  markCompleted,
  openWorkspace,
  putGridRoot,
  putRootCheck,
  releaseLease,
  renewLease,
  seedRootChecksFromLegacyGrid,
  setMetadata,
} from '../core/workspace.ts';
import type { DiagnosticLogger } from '../logging/logger.ts';
import type { UomClient } from './upstream.ts';
import { UpstreamError, isAbortError } from './upstream.ts';
import type { UomSession } from './auth.ts';
import { ensureMapToken } from './token.ts';
import { fetchSupertileMask, type WmsGroupResult } from './wms.ts';
import { RateLimiter, sleep } from './limiter.ts';

export interface CrawlProgress {
  done: number;
  total: number;
  rootsWithData: number;
  rootsEmpty: number;
  cells: number;
  phase: 'authorizing' | 'fetching' | 'done';
  actualHttpRequests: number;
  retries: number;
  rootAttempts: number;
  currentRoot?: { x: number; y: number };
  currentGroup?: number;
  updatedAt: number;
}

export interface CrawlOptions {
  client: UomClient;
  session: UomSession;
  authFile: string | null;
  bbox: LngLatBBox;
  output: string;
  /** supertile 像素尺寸：512/1024/2048（默认 1024） */
  size?: number;
  /** 每秒请求数，默认 30；可用 3 保守 */
  qps?: number;
  retries?: number;
  /** 续传：输出文件已存在时只重试未完成的 root；必须与原 bbox/参数一致 */
  resume?: boolean;
  /** 工作文件显示名 */
  name?: string;
  onProgress?: (progress: CrawlProgress) => void;
  signal?: AbortSignal;
  logger?: DiagnosticLogger;
  jobId?: string | null;
}

export interface CrawlResult {
  path: string;
  total: number;
  roots: number;
  rootsEmpty: number;
  cells: number;
  /** 实际 WMS HTTP 请求数（含每组重试与 token 刷新后的重发） */
  requests: number;
  /** root 级尝试次数；与 HTTP 请求数是不同量纲 */
  rootAttempts: number;
  retries: number;
  bbox: LngLatBBox;
  size: number;
  qps: number;
}

export class CrawlRootError extends Error {
  readonly code: string;
  readonly root: { x: number; y: number };
  readonly partialProgress: CrawlProgress;
  readonly retryable: boolean;
  constructor(
    code: string,
    message: string,
    root: { x: number; y: number },
    progress: CrawlProgress,
    retryable = true,
  ) {
    super(message);
    this.name = 'CrawlRootError';
    this.code = code;
    this.root = root;
    this.partialProgress = progress;
    this.retryable = retryable;
  }
}

export async function crawlToWorkspace(options: CrawlOptions): Promise<CrawlResult> {
  const size = options.size ?? 1024;
  const qps = options.qps ?? 30;
  const retries = options.retries ?? 5;
  validateInputs(size, qps, retries);
  const limiter = new RateLimiter(qps);
  const range = tileRangeForBBox(options.bbox, 9);
  const roots: { x: number; y: number }[] = [];
  for (let y = range.minY; y <= range.maxY; y += 1) {
    for (let x = range.minX; x <= range.maxX; x += 1) roots.push({ x, y });
  }
  if (!roots.length) throw new AppError('BBOX_INVALID', 'bbox 不包含任何 z9 root', { field: 'bbox' });

  mkdirSync(dirname(options.output), { recursive: true });
  const resuming = Boolean(options.resume);
  if (resuming && !existsSync(options.output)) {
    throw new AppError('RESUME_WORKSPACE_INVALID', '要续传的工作文件不存在');
  }
  if (!resuming && existsSync(options.output)) unlinkSync(options.output);
  const db = openWorkspace(options.output, !resuming);
  const owner = `uomcap:${process.pid}:${globalThis.crypto.randomUUID()}`;
  const internalAbort = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, internalAbort.signal]) : internalAbort.signal;
  let leaseError: Error | null = null;
  let leaseTimer: ReturnType<typeof setInterval> | null = null;
  let leaseHeld = false;
  let handles: DatabaseSync | null = db;

  let done = 0;
  let rootsWithData = 0;
  let rootsEmpty = 0;
  let cells = 0;
  let actualHttpRequests = 0;
  let rootAttempts = 0;
  let retryCount = 0;
  let currentRoot: { x: number; y: number } | undefined;
  let currentGroup: number | undefined;
  let lastProgressAt = 0;

  const progress = (phase: CrawlProgress['phase']): CrawlProgress => ({
    done,
    total: roots.length,
    rootsWithData,
    rootsEmpty,
    cells,
    phase,
    actualHttpRequests,
    retries: retryCount,
    rootAttempts,
    ...(currentRoot ? { currentRoot: { ...currentRoot } } : {}),
    ...(currentGroup !== undefined ? { currentGroup } : {}),
    updatedAt: Date.now(),
  });
  const emit = (phase: CrawlProgress['phase'], force = false): void => {
    const now = Date.now();
    if (!force && now - lastProgressAt < 100 && phase === 'fetching') return;
    lastProgressAt = now;
    options.onProgress?.(progress(phase));
  };
  const jobId = options.jobId ?? null;

  try {
    // 续传前先验证来源与参数，绝不悄悄换 bbox 或混用不同抓取配置。
    if (resuming) {
      const meta = getMetadata(db);
      verifyResumeMetadata(meta, options.bbox, size, qps, retries);
    }
    initializeWorkspace(db);
    if (!resuming) {
      seedRootChecksFromLegacyGrid(db);
    } else {
      seedRootChecksFromLegacyGrid(db);
    }
    acquireLease(db, owner);
    leaseHeld = true;
    leaseTimer = setInterval(() => {
      if (!handles) return;
      try {
        renewLease(handles, owner);
      } catch (error) {
        leaseError = error instanceof Error ? error : new Error(String(error));
        internalAbort.abort(leaseError);
      }
    }, LEASE_HEARTBEAT_MS);
    leaseTimer.unref?.();

    if (!resuming) {
      setMetadata(db, {
        'uomcap:name': options.name ?? `uom-${new Date().toISOString().slice(0, 10)}`,
        'uomcap:source': 'uom-wms',
        'uomcap:created': new Date().toISOString(),
        'uomcap:source_zoom': '9',
        [GRID_VERSION_METADATA_KEY]: GRID_VERSION,
        'uomcap:supertile_size': String(size),
        'uomcap:qps': String(qps),
        'uomcap:retries': String(retries),
        'uomcap:bbox': [options.bbox.minLng, options.bbox.minLat, options.bbox.maxLng, options.bbox.maxLat].join(','),
        'uomcap:version': new Date().toISOString().slice(0, 10),
      });
    }

    const checks = new Map(listRootChecks(db).map((check) => [`${check.rootX}/${check.rootY}`, check]));
    done = roots.filter((root) => {
      const status = checks.get(`${root.x}/${root.y}`)?.status;
      return status === 'has_data' || status === 'empty';
    }).length;
    rootsWithData = roots.filter((root) => checks.get(`${root.x}/${root.y}`)?.status === 'has_data').length;
    rootsEmpty = roots.filter((root) => checks.get(`${root.x}/${root.y}`)?.status === 'empty').length;
    // grid_roots 的坐标是等经纬网格块（一块可接收多个相邻 WMS tile 的几何），
    // 与 root_checks 的 z9 XYZ tile 坐标不是同一套 y；因此续传时汇总全部已有几何。
    cells = listGridRoots(db).reduce((sum, root) => sum + root.cellCount, 0);

    emit('authorizing', true);
    options.logger?.info('crawl', 'crawl.authorizing', {
      jobId,
      result: 'started',
      total: roots.length,
      size,
      qps,
      retries,
      resumed: resuming,
      done,
    });
    let token = (
      await ensureMapToken(options.client, options.session, options.authFile, false, {
        logger: options.logger,
        jobId,
      })
    ).token;

    for (const root of roots) {
      const key = `${root.x}/${root.y}`;
      const known = checks.get(key);
      if (known?.status === 'has_data' || known?.status === 'empty') continue;
      if (signal.aborted) throw abortReason(signal, leaseError);
      currentRoot = root;
      currentGroup = undefined;
      emit('fetching', true);
      const rootStarted = Date.now();
      options.logger?.info('crawl', 'root.started', {
        jobId,
        done,
        total: roots.length,
        rootX: root.x,
        rootY: root.y,
        previousStatus: known?.status ?? null,
      });

      let attemptsThisRoot = 0;
      try {
        const mask = await fetchWithRetry({
          client: options.client,
          getToken: () => token,
          refreshToken: async () => {
            const refreshStarted = Date.now();
            options.logger?.warn('map-auth', 'map_auth.refresh.started', {
              jobId,
              rootX: root.x,
              rootY: root.y,
              result: 'started',
            });
            try {
              token = (
                await ensureMapToken(options.client, options.session, options.authFile, true, {
                  logger: options.logger,
                  jobId,
                })
              ).token;
              options.logger?.info('map-auth', 'map_auth.refresh.completed', {
                jobId,
                rootX: root.x,
                rootY: root.y,
                result: 'ok',
                elapsedMs: Date.now() - refreshStarted,
              });
            } catch (error) {
              options.logger?.error('map-auth', 'map_auth.refresh.failed', {
                jobId,
                rootX: root.x,
                rootY: root.y,
                result: 'failed',
                elapsedMs: Date.now() - refreshStarted,
                errorCode: error instanceof UpstreamError ? error.code : 'MAP_AUTH_FAILED',
              });
              throw error;
            }
          },
          root,
          size,
          limiter,
          retries,
          signal,
          onAttempt: () => {
            attemptsThisRoot += 1;
            rootAttempts += 1;
            options.logger?.info('crawl', 'root.attempt', {
              jobId,
              rootX: root.x,
              rootY: root.y,
              attempt: attemptsThisRoot,
              totalDone: done,
            });
          },
          onRetry: (info) => {
            retryCount += 1;
            options.logger?.warn('crawl', 'root.retry', {
              jobId,
              rootX: root.x,
              rootY: root.y,
              attempt: attemptsThisRoot,
              delayMs: info.delayMs,
              errorCode: info.errorCode,
              tokenRefreshed: info.tokenRefreshed,
              retryable: info.retryable,
            });
          },
          onRequest: (groupIndex) => {
            actualHttpRequests += 1;
            currentGroup = groupIndex;
            emit('fetching');
          },
          onGroup: (result) => {
            const event =
              result.outcome === 'ok'
                ? 'wms.group.completed'
                : result.outcome === 'unauthorized'
                  ? 'wms.group.unauthorized'
                  : 'wms.group.failed';
            const fields = {
              jobId,
              rootX: root.x,
              rootY: root.y,
              attempt: attemptsThisRoot,
              groupIndex: result.groupIndex + 1,
              groupTotal: 6,
              layerCount: result.layerCount,
              httpStatus: result.httpStatus ?? null,
              contentType: result.contentType ?? null,
              bytes: result.bytes ?? null,
              durationMs: result.durationMs,
              width: result.width,
              height: result.height,
              result: result.outcome,
              errorCode: result.errorCode ?? null,
              message: result.message ?? null,
            };
            if (result.outcome === 'ok') options.logger?.info('wms', event, fields);
            else options.logger?.error('wms', event, fields);
          },
        });
        if (signal.aborted) throw abortReason(signal, leaseError);
        const patches = vectorizeMaskToGridRoots({ size, mask, z: ROOT_ZOOM, x: root.x, y: root.y });
        let addedCells = 0;
        let writtenRects = 0;
        db.exec('BEGIN IMMEDIATE');
        try {
          if (patches.length) {
            for (const patch of patches) {
              const added = persistGridRootPatch(db, patch);
              addedCells += added;
              writtenRects += patch.rects.length;
            }
            putRootCheck(db, { rootX: root.x, rootY: root.y }, 'has_data', attemptsThisRoot);
          } else {
            putRootCheck(db, { rootX: root.x, rootY: root.y }, 'empty', attemptsThisRoot);
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          options.logger?.error('crawl', 'root.persist_failed', {
            jobId,
            rootX: root.x,
            rootY: root.y,
            result: 'failed',
            errorCode: 'WORKSPACE_WRITE_FAILED',
            message: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        if (patches.length) {
          rootsWithData += 1;
          cells += addedCells;
        } else {
          rootsEmpty += 1;
        }
        done += 1;
        options.logger?.info('crawl', 'root.completed', {
          jobId,
          rootX: root.x,
          rootY: root.y,
          outcome: patches.length ? 'has_data' : 'empty',
          rectangles: writtenRects,
          cells: addedCells,
          attempts: attemptsThisRoot,
          elapsedMs: Date.now() - rootStarted,
          done,
          total: roots.length,
        });
        emit('fetching', true);
      } catch (error) {
        if (isAbortError(error)) {
          try {
            putRootCheck(db, { rootX: root.x, rootY: root.y }, 'failed', attemptsThisRoot, 'CANCELLED');
          } catch {
            /* 取消路径不能掩盖原始中止 */
          }
          options.logger?.warn('crawl', leaseError ? 'root.lease_lost' : 'root.cancelled', {
            jobId,
            rootX: root.x,
            rootY: root.y,
            attempts: attemptsThisRoot,
            done,
            total: roots.length,
            errorCode: leaseError ? 'WORKSPACE_LEASE_LOST' : 'JOB_CANCELLED',
          });
          emit('fetching', true);
          throw abortReason(signal, leaseError);
        }
        const code = error instanceof UpstreamError ? error.code : 'FETCH_ROOT_FAILED';
        const retryable = error instanceof UpstreamError ? error.retryable : true;
        try {
          putRootCheck(db, { rootX: root.x, rootY: root.y }, 'failed', attemptsThisRoot, code);
        } catch {
          /* 记录失败状态失败时保留原始错误 */
        }
        options.logger?.error('crawl', 'root.failed', {
          jobId,
          rootX: root.x,
          rootY: root.y,
          attempts: attemptsThisRoot,
          elapsedMs: Date.now() - rootStarted,
          done,
          total: roots.length,
          result: 'failed',
          errorCode: code,
          retryable,
          message: error instanceof Error ? error.message : String(error),
        });
        const message = error instanceof Error ? error.message : String(error);
        emit('fetching', true);
        throw new CrawlRootError(code, message, root, progress('fetching'), retryable);
      }
    }

    if (signal.aborted) throw abortReason(signal, leaseError);
    markCompleted(db);
    currentRoot = undefined;
    currentGroup = undefined;
    emit('done', true);
    options.logger?.info('crawl', 'crawl.finished', {
      jobId,
      result: rootsWithData > 0 ? 'completed' : 'completed_empty',
      done,
      total: roots.length,
      rootsWithData,
      rootsEmpty,
      cells,
      actualHttpRequests,
      retries: retryCount,
      rootAttempts,
    });
    return {
      path: options.output,
      total: roots.length,
      roots: rootsWithData,
      rootsEmpty,
      cells,
      requests: actualHttpRequests,
      rootAttempts,
      retries: retryCount,
      bbox: options.bbox,
      size,
      qps,
    };
  } finally {
    if (leaseTimer) clearInterval(leaseTimer);
    if (handles) {
      if (leaseHeld) {
        try {
          releaseLease(db, owner);
        } catch {
          /* 连接失效时无法释放；租约过期后可恢复 */
        }
      }
      try {
        db.close();
      } catch {
        /* ignore */
      }
      handles = null;
    }
  }
}

function abortReason(signal: AbortSignal, leaseError: Error | null): Error {
  if (leaseError) return new AppError('WORKSPACE_LEASE_LOST', '工作文件写入租约已失效，任务已安全停止', { retryable: true });
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new DOMException('Aborted', 'AbortError');
}

function validateInputs(size: number, qps: number, retries: number): void {
  if (![512, 1024, 2048].includes(size)) throw new AppError('SIZE_INVALID', 'supertile 尺寸只支持 512 / 1024 / 2048');
  // Web/API 另有更严格的 1..30 产品上限；底层抓取器允许测试用更高速率访问本地 mock。
  if (!Number.isFinite(qps) || qps <= 0 || qps > 1000) throw new AppError('QPS_INVALID', 'QPS 必须大于 0 且不超过 1000');
  if (!Number.isInteger(retries) || retries < 0 || retries > 10) {
    throw new AppError('RETRIES_INVALID', '重试次数必须是 0–10 的整数');
  }
}

function verifyResumeMetadata(
  meta: Record<string, string>,
  bbox: LngLatBBox,
  size: number,
  qps: number,
  retries: number,
): void {
  if (meta['uomcap:source'] !== 'uom-wms') {
    throw new AppError('RESUME_WORKSPACE_INVALID', '所选工作文件不是 UOM WMS 抓取文件，不能用于续传');
  }
  if (meta[GRID_VERSION_METADATA_KEY] !== GRID_VERSION) {
    throw new AppError(
      'RESUME_WORKSPACE_OUTDATED',
      '该工作文件由旧版抓取生成，空域位置有偏移、不能续传或导出；请新建任务重新抓取',
    );
  }
  const savedBbox = (meta['uomcap:bbox'] ?? '').split(',').map(Number);
  if (savedBbox.length !== 4 || savedBbox.some((value) => !Number.isFinite(value))) {
    throw new AppError('RESUME_WORKSPACE_INVALID', '工作文件缺少可验证的 bbox，无法续传');
  }
  const expected = [bbox.minLng, bbox.minLat, bbox.maxLng, bbox.maxLat];
  if (savedBbox.some((value, index) => Math.abs(value - expected[index]) > 1e-9)) {
    throw new AppError('RESUME_BBOX_MISMATCH', '续传范围与原工作文件不一致；请沿用原 bbox');
  }
  if (Number(meta['uomcap:supertile_size']) !== size) {
    throw new AppError('RESUME_PARAM_MISMATCH', '续传的 supertile 尺寸与原任务不一致');
  }
  if (meta['uomcap:qps'] !== undefined && Number(meta['uomcap:qps']) !== qps) {
    throw new AppError('RESUME_PARAM_MISMATCH', '续传的 QPS 与原任务不一致');
  }
  if (meta['uomcap:retries'] !== undefined && Number(meta['uomcap:retries']) !== retries) {
    throw new AppError('RESUME_PARAM_MISMATCH', '续传的重试次数与原任务不一致');
  }
}

/**
 * 把一个 WMS tile 落在一个等经纬网格块上的几何与已有几何合并（相邻 tile 可能共享网格块），
 * 返回本次新增的网格格数。调用方负责事务。
 */
function persistGridRootPatch(db: DatabaseSync, patch: GridRootPatch): number {
  const existing = getGridRoot(db, patch.rootX, patch.rootY);
  if (!existing) {
    putGridRoot(db, {
      rootX: patch.rootX,
      rootY: patch.rootY,
      rectangles: encodeRootRects(patch.rects),
      cellCount: patch.cellCount,
    });
    return patch.cellCount;
  }
  const merged = paintRects(decodeRootRects(existing.rectangles));
  let added = 0;
  for (let i = 0; i < patch.bitmap.length; i += 1) {
    if (patch.bitmap[i] && !merged[i]) {
      merged[i] = 1;
      added += 1;
    }
  }
  if (added > 0) {
    putGridRoot(db, {
      rootX: patch.rootX,
      rootY: patch.rootY,
      rectangles: encodeRootRects(bitmapToRects(merged)),
      cellCount: existing.cellCount + added,
    });
  }
  return added;
}

async function fetchWithRetry(args: {
  client: UomClient;
  getToken: () => string;
  refreshToken: () => Promise<void>;
  root: { x: number; y: number };
  size: number;
  limiter: RateLimiter;
  retries: number;
  signal?: AbortSignal;
  onAttempt: () => void;
  onRetry: (info: { delayMs: number; errorCode: string; tokenRefreshed: boolean; retryable: boolean }) => void;
  onRequest: (groupIndex: number) => void;
  onGroup: (result: WmsGroupResult) => void;
}): Promise<Uint8Array> {
  let attempt = 0;
  let refreshed = false;
  for (;;) {
    if (args.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    args.onAttempt();
    try {
      return await fetchSupertileMask(args.client, args.getToken(), 9, args.root.x, args.root.y, {
        size: args.size,
        signal: args.signal,
        limiter: args.limiter,
        onHttpRequest: (info) => args.onRequest(info.groupIndex + 1),
        onGroup: args.onGroup,
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (error instanceof UpstreamError && error.kind === 'unauthorized' && !refreshed) {
        refreshed = true;
        args.onRetry({ delayMs: 0, errorCode: error.code, tokenRefreshed: true, retryable: true });
        await args.refreshToken();
        continue;
      }
      const code = error instanceof UpstreamError ? error.code : 'FETCH_ROOT_FAILED';
      const retryable = !(error instanceof UpstreamError) || error.retryable;
      if (!retryable) throw error;
      attempt += 1;
      if (attempt > args.retries) throw error;
      const delay = Math.min(30_000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
      args.onRetry({ delayMs: delay, errorCode: code, tokenRefreshed: false, retryable });
      await sleep(delay, args.signal);
    }
  }
}
