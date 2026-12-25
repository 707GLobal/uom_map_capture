/**
 * 抓取编排：按 z9 root 逐个请求 WMS supertile → 矢量化 → 写工作文件。
 *
 * - 单任务串行，符合"单账号单会话"的合规约束；
 * - 401/403 只刷新 token 重试一次；429/503 指数退避（最多 retries 次）；
 * - 每个 root 一个事务，完成即落盘，可中断续传（已存在的 root 跳过）。
 */
import { existsSync, unlinkSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { tileRangeForBBox, type LngLatBBox } from '../core/bbox.ts';
import { vectorizeMaskToRootRects, countCells } from '../core/vectorize.ts';
import { encodeRootRects } from '../core/geo.ts';
import {
  acquireLease,
  initializeWorkspace,
  listGridRoots,
  markCompleted,
  openWorkspace,
  putGridRoot,
  releaseLease,
  setMetadata,
} from '../core/workspace.ts';
import type { UomClient } from './upstream.ts';
import { UpstreamError } from './upstream.ts';
import type { UomSession } from './auth.ts';
import { ensureMapToken } from './token.ts';
import { fetchSupertileMask } from './wms.ts';
import { RateLimiter, sleep } from './limiter.ts';

export interface CrawlProgress {
  done: number;
  total: number;
  rootsWithData: number;
  cells: number;
  phase: 'fetching' | 'writing' | 'done';
}

export interface CrawlOptions {
  client: UomClient;
  session: UomSession;
  authFile: string | null;
  bbox: LngLatBBox;
  output: string;
  /** supertile 像素尺寸：512/1024/2048（默认 1024） */
  size?: number;
  /** 每秒请求数，默认 30（参考默认）；可用 3 保守 */
  qps?: number;
  retries?: number;
  /** 续传：输出文件已存在时继续抓取（跳过已有 root），默认 false（覆盖） */
  resume?: boolean;
  /** 工作文件显示名 */
  name?: string;
  onProgress?: (progress: CrawlProgress) => void;
  signal?: AbortSignal;
}

export interface CrawlResult {
  path: string;
  total: number;
  roots: number;
  cells: number;
  requests: number;
  bbox: LngLatBBox;
  size: number;
  qps: number;
}

export async function crawlToWorkspace(options: CrawlOptions): Promise<CrawlResult> {
  const size = options.size ?? 1024;
  const qps = options.qps ?? 30;
  const retries = options.retries ?? 5;
  const limiter = new RateLimiter(qps);
  const range = tileRangeForBBox(options.bbox, 9);
  const roots: { x: number; y: number }[] = [];
  for (let y = range.minY; y <= range.maxY; y += 1) {
    for (let x = range.minX; x <= range.maxX; x += 1) roots.push({ x, y });
  }
  if (!roots.length) throw new Error('bbox 不包含任何 z9 root');

  mkdirSync(dirname(options.output), { recursive: true });
  const resuming = Boolean(options.resume) && existsSync(options.output);
  if (!resuming && existsSync(options.output)) unlinkSync(options.output);
  const db = openWorkspace(options.output, !resuming);
  let token = (await ensureMapToken(options.client, options.session, options.authFile)).token;
  let done = 0;
  let rootsWithData = 0;
  let cells = 0;
  let requests = 0;
  let handles: DatabaseSync | null = db;

  try {
    initializeWorkspace(db);
    acquireLease(db);
    setMetadata(db, {
      'uomcap:name': options.name ?? `uom-${new Date().toISOString().slice(0, 10)}`,
      'uomcap:source': 'uom-wms',
      'uomcap:created': new Date().toISOString(),
      'uomcap:source_zoom': '9',
      'uomcap:supertile_size': String(size),
      'uomcap:bbox': [
        options.bbox.minLng,
        options.bbox.minLat,
        options.bbox.maxLng,
        options.bbox.maxLat,
      ].join(','),
    });
    setMetadata(db, { 'uomcap:version': new Date().toISOString().slice(0, 10) });

    const existing = new Set(listGridRoots(db).map((root) => `${root.rootX}/${root.rootY}`));

    for (const root of roots) {
      if (existing.has(`${root.x}/${root.y}`)) {
        done += 1;
        continue;
      }
      options.onProgress?.({ done, total: roots.length, rootsWithData, cells, phase: 'fetching' });
      const mask = await fetchWithRetry({
        client: options.client,
        getToken: () => token,
        refreshToken: async () => {
          token = (await ensureMapToken(options.client, options.session, options.authFile, true)).token;
        },
        root,
        size,
        limiter,
        retries,
        signal: options.signal,
        onRequest: () => {
          requests += 1;
        },
      });
      const rects = vectorizeMaskToRootRects({ size, mask });
      if (rects.length) {
        db.exec('BEGIN IMMEDIATE');
        try {
          putGridRoot(db, {
            rootX: root.x,
            rootY: root.y,
            rectangles: encodeRootRects(rects),
            cellCount: countCells(rects),
          });
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        rootsWithData += 1;
        cells += countCells(rects);
      }
      done += 1;
    }

    markCompleted(db);
    options.onProgress?.({ done, total: roots.length, rootsWithData, cells, phase: 'done' });
    return {
      path: options.output,
      total: roots.length,
      roots: rootsWithData,
      cells,
      requests,
      bbox: options.bbox,
      size,
      qps,
    };
  } finally {
    if (handles) {
      try {
        releaseLease(db);
      } catch {
        /* ignore */
      }
      db.close();
      handles = null;
    }
  }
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
  onRequest: () => void;
}): Promise<Uint8Array> {
  let attempt = 0;
  let refreshed = false;
  for (;;) {
    await args.limiter.acquire(args.signal);
    args.onRequest();
    try {
      return await fetchSupertileMask(args.client, args.getToken(), 9, args.root.x, args.root.y, {
        size: args.size,
        signal: args.signal,
      });
    } catch (error) {
      if (error instanceof UpstreamError && error.kind === 'unauthorized' && !refreshed) {
        refreshed = true;
        await args.refreshToken();
        continue;
      }
      attempt += 1;
      if (attempt > args.retries) throw error;
      const delay = Math.min(30_000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
      await sleep(delay, args.signal);
    }
  }
}
