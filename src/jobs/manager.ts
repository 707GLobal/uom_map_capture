/**
 * 单任务 JobManager：抓取、导出、校验阶段共享 jobId 且互斥；
 * 元数据持久化到 jobs/，抓取可通过 root 检查点续传，导出在 worker 中执行。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, statSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { AppError, errorPayload, isAppError, safeErrorMessage, type ErrorPayload } from '../core/errors.ts';
import type { DiagnosticLogger } from '../logging/logger.ts';
import { AuthService } from '../auth/service.ts';
import { UomClient, UpstreamError, isAbortError } from '../fetch/upstream.ts';
import { CrawlRootError, crawlToWorkspace, type CrawlProgress, type CrawlResult } from '../fetch/crawl.ts';
import {
  type JobCreateInput,
  type JobOutput,
  type JobRecord,
  type JobStatus,
  extensionForFormat,
  isTerminalStatus,
  uniqueOutputPath,
} from './model.ts';
import { JobStore } from './store.ts';

type CancelReason = 'user' | 'shutdown' | null;

interface ActiveHandle {
  abort: AbortController;
  worker: Worker | null;
  cancelReason: CancelReason;
  promise: Promise<void>;
}

export interface JobManagerOptions {
  dataDir: string;
  logger: DiagnosticLogger;
  auth: AuthService;
  createClient?: () => UomClient;
  now?: () => Date;
}

export class JobManager {
  readonly dataDir: string;
  readonly store: JobStore;
  private readonly logger: DiagnosticLogger;
  private readonly auth: AuthService;
  private readonly createClient: () => UomClient;
  private readonly now: () => Date;
  private readonly records = new Map<string, JobRecord>();
  private readonly active = new Map<string, ActiveHandle>();
  private readonly lastSaved = new Map<string, number>();
  private shuttingDown = false;

  constructor(options: JobManagerOptions) {
    this.dataDir = options.dataDir;
    this.logger = options.logger;
    this.auth = options.auth;
    this.createClient = options.createClient ?? (() => new UomClient());
    this.now = options.now ?? (() => new Date());
    this.store = new JobStore(options.dataDir);
    const loaded = this.store.loadAll();
    for (const record of loaded.records) this.records.set(record.id, record);
    for (const id of loaded.interruptedIds) {
      const record = this.records.get(id);
      this.logger.warn('job', 'job.recovered_interrupted', {
        jobId: id,
        result: 'interrupted',
        errorCode: 'JOB_INTERRUPTED',
        previousStatus: record?.previousStatus ?? null,
        completedRoots: record?.fetch.done ?? null,
        totalRoots: record?.fetch.total ?? null,
      });
    }
  }

  listJobs(): JobRecord[] {
    return [...this.records.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((record) => structuredClone(record));
  }

  getJob(id: string): JobRecord {
    const record = this.records.get(id);
    if (!record) throw new AppError('JOB_NOT_FOUND', '任务不存在', { status: 404 });
    return structuredClone(record);
  }

  hasRunningJob(): boolean {
    return this.active.size > 0;
  }

  activeJobSummary(): { id: string; status: JobStatus } | null {
    const first = this.active.keys().next();
    if (first.done) return null;
    const record = this.records.get(first.value);
    return record ? { id: record.id, status: record.status } : null;
  }

  createJob(input: JobCreateInput): JobRecord {
    if (this.shuttingDown) throw new AppError('JOB_ALREADY_RUNNING', '服务正在关闭，不能开始新任务', { status: 409 });
    if (this.active.size > 0) {
      throw new AppError('JOB_ALREADY_RUNNING', '已有抓取或导出任务在运行，请等待完成或取消', { status: 409 });
    }
    const authState = this.auth.snapshot();
    if (!this.auth.getSession()?.sessionToken || !authState.authenticated) {
      throw new AppError('SESSION_REQUIRED', '请先登录 UOM', { status: 401 });
    }
    if (authState.mapAuthorization !== 'ready') {
      throw new AppError('MAP_AUTH_NOT_READY', '地图授权尚未就绪，请先重试地图授权', { status: 409, retryable: true });
    }
    const id = randomUUID();
    const createdAt = this.now().toISOString();
    const workspacePath =
      input.resumeWorkspacePath ??
      join(this.dataDir, 'workspaces', `uom-${createdAt.replace(/[:.]/g, '-')}-${id.slice(0, 8)}.uomcap`);
    const record: JobRecord = {
      version: 1,
      id,
      createdAt,
      updatedAt: createdAt,
      startedAt: null,
      finishedAt: null,
      status: 'queued',
      previousStatus: null,
      attempt: 0,
      bbox: input.bbox,
      qps: input.qps,
      size: input.size,
      retries: input.retries,
      outputSpec: input.outputSpec,
      destinationId: input.destinationId,
      outputRoot: input.outputRoot,
      workspacePath,
      workspaceDeleted: false,
      resumedFrom: input.resumeWorkspacePath ? input.resumeWorkspacePath : null,
      fetch: {
        state: 'pending',
        done: 0,
        total: 0,
        rootsWithData: 0,
        rootsEmpty: 0,
        cells: 0,
        actualHttpRequests: 0,
        retries: 0,
        rootAttempts: 0,
        updatedAt: null,
      },
      export: {
        state: input.outputSpec.format === 'workspace-only' ? 'skipped' : 'pending',
        scanned: 0,
        planned: 0,
        tilesDone: 0,
        bytesWritten: 0,
        verifyDone: 0,
        verifyTotal: 0,
        updatedAt: null,
        result: null,
      },
      error: null,
      errorPhase: null,
    };
    this.records.set(id, record);
    this.store.save(record);
    this.logger.info('job', 'job.created', {
      jobId: id,
      bbox: record.bbox,
      qps: record.qps,
      size: record.size,
      retries: record.retries,
      format: record.outputSpec.format,
      keepWorkspace: record.outputSpec.keepWorkspace,
      zooms: record.outputSpec.zooms,
      destinationId: record.destinationId,
      destination: record.outputRoot,
      resumedFrom: record.resumedFrom,
      workspacePath: record.workspacePath,
    });
    this.launch(record);
    return structuredClone(record);
  }

  cancelJob(id: string): JobRecord {
    const record = this.requireRecord(id);
    const handle = this.active.get(id);
    if (!handle) throw new AppError('JOB_NOT_CANCELLABLE', '任务已经结束，无法取消', { status: 409 });
    if (handle.cancelReason === 'user') return structuredClone(record);
    handle.cancelReason = 'user';
    record.status = 'cancelling';
    record.updatedAt = this.now().toISOString();
    this.store.save(record);
    this.logger.warn('job', 'job.cancel_requested', { jobId: id, result: 'cancelling' });
    handle.abort.abort(new AppError('JOB_CANCELLED', '任务已取消', { retryable: true }));
    void handle.worker?.terminate().catch(() => undefined);
    return structuredClone(record);
  }

  retryJob(id: string): JobRecord {
    const record = this.requireRecord(id);
    if (this.active.has(id)) throw new AppError('JOB_ALREADY_RUNNING', '该任务仍在运行', { status: 409 });
    if (isTerminalStatus(record.status) === false || record.status === 'completed' || record.status === 'completed_empty') {
      throw new AppError('JOB_NOT_RETRYABLE', '该任务当前状态不可重试', { status: 409 });
    }
    if (record.error?.retryable === false) {
      throw new AppError('JOB_NOT_RETRYABLE', record.error.message, { status: 409 });
    }
    if (record.workspaceDeleted) {
      throw new AppError('JOB_NOT_RETRYABLE', '工作文件已按“仅保存成品”策略清理，无法续传', { status: 409 });
    }
    const exportOnly =
      record.fetch.state === 'complete' &&
      record.fetch.rootsWithData > 0 &&
      record.outputSpec.format !== 'workspace-only';
    if (exportOnly) {
      record.export.state = 'pending';
      record.export.scanned = 0;
      record.export.planned = 0;
      record.export.tilesDone = 0;
      record.export.bytesWritten = 0;
      record.export.verifyDone = 0;
      record.export.verifyTotal = 0;
      record.export.result = null;
      record.export.updatedAt = null;
    } else {
      record.fetch.state = 'pending';
      record.export.state = record.outputSpec.format === 'workspace-only' ? 'skipped' : 'pending';
      record.export.result = null;
    }
    record.previousStatus = null;
    record.status = 'queued';
    record.error = null;
    record.errorPhase = null;
    record.finishedAt = null;
    record.updatedAt = this.now().toISOString();
    this.store.save(record);
    this.logger.info('job', 'job.retry_requested', {
      jobId: id,
      mode: exportOnly ? 'export' : 'fetch',
      done: record.fetch.done,
      total: record.fetch.total,
    });
    this.launch(record);
    return structuredClone(record);
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    const handles = [...this.active.values()];
    for (const [id, handle] of this.active) {
      const record = this.records.get(id);
      if (!record || !handle) continue;
      if (handle.cancelReason === 'shutdown') continue;
      handle.cancelReason = 'shutdown';
      record.previousStatus = record.status;
      record.status = 'interrupted';
      record.errorPhase =
        record.fetch.state === 'complete' && record.outputSpec.format !== 'workspace-only' ? 'export' : 'fetch';
      record.error = {
        code: 'JOB_INTERRUPTED',
        message: '服务已中断，未完成部分可以继续',
        retryable: true,
        stage: record.errorPhase,
      };
      record.updatedAt = this.now().toISOString();
      record.finishedAt = record.updatedAt;
      this.store.save(record);
      this.logger.warn('job', 'job.interrupted', {
        jobId: id,
        result: 'interrupted',
        errorCode: 'JOB_INTERRUPTED',
        previousStatus: record.previousStatus,
      });
      handle.abort.abort(new AppError('JOB_INTERRUPTED', '服务关闭', { retryable: true }));
      void handle.worker?.terminate().catch(() => undefined);
    }
    await Promise.allSettled(handles.map((handle) => handle.promise));
  }

  private requireRecord(id: string): JobRecord {
    if (!/^[A-Za-z0-9_-]{6,80}$/.test(id)) throw new AppError('JOB_NOT_FOUND', '任务不存在', { status: 404 });
    const record = this.records.get(id);
    if (!record) throw new AppError('JOB_NOT_FOUND', '任务不存在', { status: 404 });
    return record;
  }

  private launch(record: JobRecord): void {
    const handle: ActiveHandle = {
      abort: new AbortController(),
      worker: null,
      cancelReason: null,
      promise: Promise.resolve(),
    };
    this.active.set(record.id, handle);
    handle.promise = this.runJob(record, handle)
      .catch((error: unknown) => {
        // runJob 内部应已处理业务错误；这里是防止未预期异常让任务停在中间态。
        if (handle.cancelReason === 'shutdown') return;
        const phase =
          record.status === 'exporting' || record.status === 'verifying' || record.fetch.state === 'complete'
            ? 'export'
            : 'fetch';
        this.failJob(record, handle, error, phase);
      })
      .finally(() => {
        this.active.delete(record.id);
        this.lastSaved.delete(record.id);
      });
  }

  private async runJob(record: JobRecord, handle: ActiveHandle): Promise<void> {
    const startedAt = this.now();
    record.attempt += 1;
    record.startedAt ??= startedAt.toISOString();
    record.finishedAt = null;
    record.error = null;
    record.errorPhase = null;
    record.previousStatus = null;

    if (
      record.fetch.state === 'complete' &&
      record.fetch.rootsWithData > 0 &&
      record.outputSpec.format !== 'workspace-only'
    ) {
      await this.runExport(record, handle);
      return;
    }

    record.status = 'authorizing';
    record.fetch.state = 'running';
    this.touch(record, true);
    this.logger.info('job', 'job.started', {
      jobId: record.id,
      attempt: record.attempt,
      resume: Boolean(record.resumedFrom) || record.attempt > 1,
      bbox: record.bbox,
      done: record.fetch.done,
      total: record.fetch.total,
      format: record.outputSpec.format,
    });
    const session = this.auth.getSession();
    if (!session?.sessionToken) {
      this.failJob(
        record,
        handle,
        new AppError('SESSION_REQUIRED', '登录已失效，请重新登录后再继续任务', { status: 401, retryable: true }),
        'fetch',
      );
      return;
    }
    const resume = Boolean(record.resumedFrom) || record.attempt > 1;
    let result: CrawlResult;
    try {
      result = await crawlToWorkspace({
        client: this.createClient(),
        session,
        authFile: this.auth.authFile,
        bbox: record.bbox,
        output: record.workspacePath,
        qps: record.qps,
        size: record.size,
        retries: record.retries,
        resume,
        name: record.outputSpec.name,
        signal: handle.abort.signal,
        logger: this.logger,
        jobId: record.id,
        onProgress: (progress) => this.onFetchProgress(record, handle, progress),
      });
    } catch (error) {
      this.failJob(record, handle, error, 'fetch');
      return;
    }
    if (handle.cancelReason) return;
    const finishedAt = this.now();
    record.fetch = {
      ...record.fetch,
      state: 'complete',
      done: result.total,
      total: result.total,
      rootsWithData: result.roots,
      rootsEmpty: result.rootsEmpty,
      cells: result.cells,
      actualHttpRequests: result.requests,
      retries: result.retries,
      rootAttempts: result.rootAttempts,
      updatedAt: finishedAt.getTime(),
    };
    record.updatedAt = finishedAt.toISOString();
    record.workspacePath = result.path;
    this.logger.info('job', 'job.fetch_completed', {
      jobId: record.id,
      result: result.roots > 0 ? 'completed' : 'completed_empty',
      total: result.total,
      rootsWithData: result.roots,
      rootsEmpty: result.rootsEmpty,
      cells: result.cells,
      actualHttpRequests: result.requests,
      retries: result.retries,
      rootAttempts: result.rootAttempts,
      elapsedMs: finishedAt.getTime() - startedAt.getTime(),
    });
    if (result.roots === 0) {
      record.status = 'completed_empty';
      record.export.state = 'empty';
      record.export.updatedAt = finishedAt.getTime();
      record.finishedAt = finishedAt.toISOString();
      this.cleanupWorkspaceIfRequested(record);
      this.touch(record, true);
      this.logger.info('job', 'job.completed_empty', { jobId: record.id, result: 'completed_empty' });
      return;
    }
    if (record.outputSpec.format === 'workspace-only') {
      const workspace = record.workspacePath;
      record.export.state = 'skipped';
      record.export.result = {
        kind: 'workspace',
        path: workspace,
        fileName: basename(workspace),
        bytes: existsSync(workspace) ? statSync(workspace).size : 0,
        version: record.outputSpec.version,
      };
      record.status = 'completed';
      record.finishedAt = finishedAt.toISOString();
      this.touch(record, true);
      this.logger.info('job', 'job.completed', {
        jobId: record.id,
        result: 'completed',
        format: 'workspace-only',
        outputPath: workspace,
      });
      return;
    }
    await this.runExport(record, handle);
  }

  private onFetchProgress(record: JobRecord, handle: ActiveHandle, progress: CrawlProgress): void {
    if (handle.cancelReason) return;
    record.fetch.done = progress.done;
    record.fetch.total = progress.total;
    record.fetch.rootsWithData = progress.rootsWithData;
    record.fetch.rootsEmpty = progress.rootsEmpty;
    record.fetch.cells = progress.cells;
    record.fetch.actualHttpRequests = progress.actualHttpRequests;
    record.fetch.retries = progress.retries;
    record.fetch.rootAttempts = progress.rootAttempts;
    record.fetch.updatedAt = progress.updatedAt;
    if (progress.phase === 'authorizing') record.status = 'authorizing';
    else if (progress.phase === 'fetching') record.status = 'fetching';
    this.touch(record, false);
  }

  private async runExport(record: JobRecord, handle: ActiveHandle): Promise<void> {
    if (handle.cancelReason) return;
    const format = record.outputSpec.format;
    if (format === 'workspace-only') return;
    const extension = extensionForFormat(format);
    const outputPath = uniqueOutputPath(record.outputRoot, record.outputSpec.name, extension);
    record.status = 'exporting';
    record.export.state = 'running';
    record.export.scanned = 0;
    record.export.planned = 0;
    record.export.tilesDone = 0;
    record.export.bytesWritten = 0;
    record.export.verifyDone = 0;
    record.export.verifyTotal = 0;
    record.export.result = null;
    record.export.updatedAt = this.now().getTime();
    this.touch(record, true);
    const exportStarted = this.now().getTime();
    this.logger.info('job', 'job.export_started', {
      jobId: record.id,
      format,
      outputPath,
      zooms: record.outputSpec.zooms,
      keepWorkspace: record.outputSpec.keepWorkspace,
      name: record.outputSpec.name,
      version: record.outputSpec.version,
    });
    const options =
      format === 'drone-pack'
        ? {
            name: record.outputSpec.name,
            version: record.outputSpec.version,
            minZoom: record.outputSpec.zooms[0],
            maxZoom: record.outputSpec.zooms[1],
            layerId: 'suitable',
            ...(record.outputSpec.style ? { style: record.outputSpec.style } : {}),
          }
        : {
            maxZoom: record.outputSpec.zooms[1],
            name: record.outputSpec.name,
          };
    const worker = new Worker(new URL('../export/worker.ts', import.meta.url), {
      workerData: { op: format, workspacePath: record.workspacePath, outputPath, options },
    });
    handle.worker = worker;
    let lastProgressPersist = 0;
    let result: Record<string, unknown>;
    try {
      result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        let settled = false;
        let doneResult: Record<string, unknown> | null = null;
        worker.on('message', (message: Record<string, unknown>) => {
          if (settled || handle.cancelReason) return;
          if (message.type === 'progress') {
            record.export.state = message.phase === 'verifying' ? 'verifying' : 'running';
            record.status = message.phase === 'verifying' ? 'verifying' : 'exporting';
            record.export.scanned = Number(message.scanned ?? 0);
            record.export.planned = Number(message.planned ?? 0);
            record.export.tilesDone = Number(message.tilesDone ?? 0);
            record.export.bytesWritten = Number(message.bytesWritten ?? 0);
            record.export.verifyDone = Number(message.verifyDone ?? 0);
            record.export.verifyTotal = Number(message.verifyTotal ?? 0);
            record.export.updatedAt = this.now().getTime();
            const now = Date.now();
            if (now - lastProgressPersist >= 450) {
              lastProgressPersist = now;
              this.touch(record, false);
            }
          } else if (message.type === 'done') {
            // 等 worker 的 finally 释放 lease 并关闭 SQLite 后再让主线程清理工作文件；
            // Windows 上文件句柄尚未关闭时 unlink 会失败。
            doneResult = (message.result ?? {}) as Record<string, unknown>;
          } else if (message.type === 'error') {
            settled = true;
            const payload = (message.error ?? {}) as Partial<ErrorPayload>;
            reject(
              new AppError(payload.code ?? 'EXPORT_FAILED', payload.message ?? '生成离线包失败', {
                status: 500,
                retryable: payload.retryable ?? true,
                stage: 'export',
              }),
            );
          }
        });
        worker.once('error', (error) => {
          if (settled) return;
          settled = true;
          reject(error);
        });
        worker.once('exit', (code) => {
          if (settled) return;
          settled = true;
          if (doneResult && code === 0) resolve(doneResult);
          else reject(new Error(`导出 worker 提前退出（code ${code}）`));
        });
      });
    } catch (error) {
      handle.worker = null;
      this.failJob(record, handle, error, 'export');
      return;
    } finally {
      handle.worker = null;
    }
    if (handle.cancelReason) return;
    const finishedAt = this.now();
    const output = this.outputFromWorker(record, format, result);
    const totalBytes = output.bytes;
    record.export = {
      ...record.export,
      state: 'complete',
      tilesDone: output.tiles ?? record.export.tilesDone,
      bytesWritten: totalBytes,
      verifyDone: output.files ?? record.export.verifyTotal,
      verifyTotal: output.files ?? record.export.verifyTotal,
      result: output,
      updatedAt: finishedAt.getTime(),
    };
    record.status = 'completed';
    record.finishedAt = finishedAt.toISOString();
    record.error = null;
    record.errorPhase = null;
    this.cleanupWorkspaceIfRequested(record);
    this.touch(record, true);
    this.logger.info('job', 'job.export_verified', {
      jobId: record.id,
      result: 'ok',
      format,
      outputPath: output.path,
      bytes: output.bytes,
      tiles: output.tiles ?? null,
      sha256: output.sha256 ?? null,
      files: output.files ?? null,
      totalUncompressedBytes: output.totalUncompressedBytes ?? null,
      elapsedMs: finishedAt.getTime() - exportStarted,
    });
    this.logger.info('job', 'job.completed', {
      jobId: record.id,
      result: 'completed',
      format,
      outputPath: output.path,
      workspaceDeleted: record.workspaceDeleted,
    });
  }

  private outputFromWorker(record: JobRecord, format: 'drone-pack' | 'mbtiles', result: Record<string, unknown>): JobOutput {
    if (format === 'drone-pack') {
      const verification = (result.verification ?? {}) as Record<string, unknown>;
      return {
        kind: 'drone-pack',
        path: String(result.path),
        fileName: basename(String(result.path)),
        bytes: Number(result.bytes ?? 0),
        tiles: Number(result.tiles ?? 0),
        sha256: String(result.sha256 ?? ''),
        version: String(result.version ?? record.outputSpec.version),
        zooms: Array.isArray(result.zooms) ? (result.zooms as [number, number]) : record.outputSpec.zooms,
        totalUncompressedBytes: Number(verification.totalUncompressedBytes ?? 0),
        files: Number(verification.files ?? 0),
        warnings: Array.isArray(verification.warnings) ? (verification.warnings as string[]) : [],
      };
    }
    return {
      kind: 'mbtiles',
      path: String(result.path),
      fileName: basename(String(result.path)),
      bytes: Number(result.bytes ?? 0),
      tiles: Number(result.totalTiles ?? 0),
      version: record.outputSpec.version,
      zooms: record.outputSpec.zooms,
    };
  }

  private cleanupWorkspaceIfRequested(record: JobRecord): void {
    if (record.outputSpec.keepWorkspace || record.workspaceDeleted) return;
    try {
      if (existsSync(record.workspacePath)) unlinkSync(record.workspacePath);
      record.workspaceDeleted = true;
      this.logger.info('job', 'job.workspace_cleaned', {
        jobId: record.id,
        result: 'ok',
        workspacePath: record.workspacePath,
      });
    } catch (error) {
      this.logger.warn('job', 'job.workspace_cleanup_failed', {
        jobId: record.id,
        result: 'failed',
        errorCode: 'WORKSPACE_CLEANUP_FAILED',
        message: safeErrorMessage(error),
      });
    }
  }

  private failJob(record: JobRecord, handle: ActiveHandle, error: unknown, phase: 'fetch' | 'export'): void {
    if (handle.cancelReason === 'shutdown') return;
    if (handle.cancelReason === 'user' || isAbortError(error)) {
      record.previousStatus = null;
      record.status = 'cancelled';
      record.finishedAt = this.now().toISOString();
      record.errorPhase = phase;
      record.error = {
        code: 'JOB_CANCELLED',
        message: '任务已取消，已完成的数据已保留，可从此处继续',
        retryable: true,
        stage: phase,
      };
      if (phase === 'fetch') record.fetch.state = 'cancelled';
      else record.export.state = 'cancelled';
      this.touch(record, true);
      this.logger.warn('job', 'job.cancelled', {
        jobId: record.id,
        result: 'cancelled',
        done: record.fetch.done,
        total: record.fetch.total,
        completedFetch: record.fetch.state === 'complete',
      });
      return;
    }
    const normalized = this.normalizeJobError(error, phase);
    if (phase === 'fetch') {
      record.fetch.state = 'failed';
      record.status = 'fetch_failed';
    } else {
      record.export.state = 'failed';
      record.export.updatedAt = this.now().getTime();
      record.status = 'export_failed';
    }
    record.error = normalized;
    record.errorPhase = phase;
    record.updatedAt = this.now().toISOString();
    record.finishedAt = record.updatedAt;
    this.store.save(record);
    this.logger.error('job', phase === 'fetch' ? 'job.fetch_failed' : 'job.export_failed', {
      jobId: record.id,
      result: 'failed',
      phase,
      errorCode: normalized.code,
      retryable: normalized.retryable ?? false,
      done: record.fetch.done,
      total: record.fetch.total,
      completedFetch: record.fetch.state === 'complete',
      message: normalized.message,
    });
    if (normalized.code === 'SESSION_EXPIRED' || normalized.code === 'SESSION_REQUIRED') {
      this.auth.markSessionExpired();
    }
  }

  private normalizeJobError(error: unknown, phase: 'fetch' | 'export'): ErrorPayload {
    if (error instanceof CrawlRootError) {
      return {
        code: error.code,
        message: `抓取在 root ${error.root.x}/${error.root.y} 失败：${safeErrorMessage(error)}`,
        retryable: error.retryable,
        stage: 'fetch',
      };
    }
    if (isAppError(error)) {
      const payload = errorPayload(error);
      return { ...payload, stage: payload.stage ?? phase, retryable: payload.retryable ?? false };
    }
    if (error instanceof UpstreamError) {
      if (error.kind === 'unauthorized') {
        return {
          code: 'SESSION_EXPIRED',
          message: '登录已过期，请重新登录后继续未完成任务',
          retryable: true,
          stage: phase,
        };
      }
      return {
        code: error.code,
        message: safeErrorMessage(error),
        retryable: error.retryable,
        stage: phase,
      };
    }
    return {
      code: phase === 'fetch' ? 'FETCH_FAILED' : 'EXPORT_FAILED',
      message: safeErrorMessage(error, phase === 'fetch' ? '抓取失败' : '生成离线包失败'),
      retryable: true,
      stage: phase,
    };
  }

  private touch(record: JobRecord, immediate: boolean): void {
    record.updatedAt = this.now().toISOString();
    const now = Date.now();
    if (immediate || now - (this.lastSaved.get(record.id) ?? 0) >= 450) {
      this.lastSaved.set(record.id, now);
      this.store.save(record);
    }
  }
}
