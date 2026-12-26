/**
 * 本机诊断日志：默认关闭，只有浏览器显式开启后才写 JSONL。
 *
 * 开关保存在 <dataDir>/logging.json；Web 与同数据目录的 CLI 进程都读取它。
 * 日志写入失败只标记“日志不可写”，不得影响登录、抓取或导出。
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { redactValue } from './redact.ts';

export const LOG_SCHEMA_VERSION = 1;
export const DEFAULT_ROTATION_BYTES = 10 * 1024 * 1024;
export const DEFAULT_RETENTION_DAYS = 14;

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

export interface LoggingState {
  enabled: boolean;
  updatedAt: string;
  rotationBytes: number;
  retentionDays: number;
}

export interface LogFields {
  level?: LogLevel;
  result?: string | null;
  errorCode?: string | null;
  elapsedMs?: number | null;
  flowId?: string | null;
  jobId?: string | null;
  [key: string]: unknown;
}

export interface LogEvent extends LogFields {
  ts: string;
  schemaVersion: number;
  level: LogLevel;
  runId: string;
  flowId: string | null;
  jobId: string | null;
  scope: string;
  event: string;
  result: string | null;
  errorCode: string | null;
  elapsedMs: number | null;
}

export interface LoggerOptions {
  dataDir: string;
  runId?: string;
  now?: () => number;
  onFailure?: (message: string) => void;
  rotationBytes?: number;
  retentionDays?: number;
}

const STATE_FILE = 'logging.json';

export class DiagnosticLogger {
  readonly dataDir: string;
  readonly runId: string;
  private readonly now: () => number;
  private readonly onFailure?: (message: string) => void;
  private enabled = false;
  private loaded = false;
  private enabledAt: string | null = null;
  private rotations = 0;
  private retentionDays = DEFAULT_RETENTION_DAYS;
  private rotationBytes = DEFAULT_ROTATION_BYTES;
  private fd: number | null = null;
  private currentFile: string | null = null;
  private currentBytes = 0;
  private failureReported = false;
  private lastStateCheck = 0;
  private staleNotice: Record<string, unknown> | null = null;
  private noticeWritten = false;
  private shuttingDown = false;

  constructor(options: LoggerOptions) {
    this.dataDir = options.dataDir;
    this.runId = options.runId ?? `run-${Date.now().toString(36)}-${process.pid}`;
    this.now = options.now ?? (() => Date.now());
    this.onFailure = options.onFailure;
    this.rotationBytes = options.rotationBytes ?? DEFAULT_ROTATION_BYTES;
    this.retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  }

  get logDir(): string {
    return join(this.dataDir, 'logs');
  }

  get stateFile(): string {
    return join(this.dataDir, STATE_FILE);
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  init(): void {
    this.loadState();
    this.loaded = true;
  }

  private loadState(): void {
    if (!existsSync(this.stateFile)) {
      this.enabled = false;
      return;
    }
    try {
      const state = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<LoggingState>;
      this.enabled = state.enabled === true;
      this.enabledAt = this.enabled && typeof state.updatedAt === 'string' ? state.updatedAt : null;
      if (Number.isFinite(state.rotationBytes) && Number(state.rotationBytes) > 256 * 1024) {
        this.rotationBytes = Number(state.rotationBytes);
      }
      if (Number.isFinite(state.retentionDays) && Number(state.retentionDays) >= 1) {
        this.retentionDays = Number(state.retentionDays);
      }
    } catch {
      this.enabled = false;
    }
  }

  /** CLI 进程与 Web 并行时，最多每 500ms 重新读取一次开关。 */
  private refreshStateIfNeeded(): void {
    if (!this.loaded) this.loadState();
    const now = this.now();
    if (now - this.lastStateCheck < 500) return;
    this.lastStateCheck = now;
    try {
      if (!existsSync(this.stateFile)) {
        this.enabled = false;
        return;
      }
      const state = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<LoggingState>;
      const next = state.enabled === true;
      if (next === this.enabled) return;
      if (!next) this.closeFile();
      this.enabled = next;
    } catch {
      // 开关文件暂时不可读时不扩大记录，避免越过用户意图。
      this.enabled = false;
      this.closeFile();
    }
  }

  getState(): {
    enabled: boolean;
    healthy: boolean;
    message: string | null;
    logDir: string;
    rotationBytes: number;
    retentionDays: number;
    recordCount: number;
    totalBytes: number;
    updatedAt: string | null;
    currentFile: string | null;
  } {
    this.refreshStateIfNeeded();
    const files = this.listFiles();
    return {
      enabled: this.enabled,
      healthy: this.enabled ? !this.failureReported : true,
      message: this.failureReported ? '日志不可写，抓取与导出不受影响' : null,
      logDir: this.logDir,
      rotationBytes: this.rotationBytes,
      retentionDays: this.retentionDays,
      recordCount: files.length,
      totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
      updatedAt: this.enabled ? this.enabledAt : null,
      currentFile: this.currentFile ? basename(this.currentFile) : null,
    };
  }

  /** 浏览器开关的唯一入口；每次状态变化都落盘，重启后仍生效。 */
  setEnabled(enabled: boolean): ReturnType<DiagnosticLogger['getState']> {
    this.loadState();
    if (enabled === this.enabled) {
      if (enabled) this.ensureOpen();
      return this.getState();
    }
    if (enabled) {
      this.writeState(true);
      this.enabledAt = new Date(this.now()).toISOString();
      this.enabled = true;
      this.failureReported = false;
      this.ensureOpen();
      this.log('INFO', 'logging', 'logging.enabled', { result: 'ok' });
    } else {
      this.log('INFO', 'logging', 'logging.disabled', { result: 'ok' });
      this.enabled = false;
      this.enabledAt = null;
      this.closeFile();
      this.writeState(false);
    }
    this.lastStateCheck = this.now();
    return this.getState();
  }

  private writeState(enabled: boolean): void {
    mkdirSync(this.dataDir, { recursive: true });
    const state: LoggingState = {
      enabled,
      updatedAt: new Date(this.now()).toISOString(),
      rotationBytes: this.rotationBytes,
      retentionDays: this.retentionDays,
    };
    const temporary = `${this.stateFile}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(state, null, 2), 'utf8');
    renameSync(temporary, this.stateFile);
  }

  log(level: LogLevel, scope: string, event: string, fields: LogFields = {}): void {
    this.refreshStateIfNeeded();
    if (!this.enabled) return;
    try {
      this.ensureOpen();
      const safe = redactValue(fields) as LogFields;
      const out: LogEvent = {
        ts: new Date(this.now()).toISOString(),
        schemaVersion: LOG_SCHEMA_VERSION,
        level: safe.level ?? level,
        runId: this.runId,
        flowId: typeof safe.flowId === 'string' ? safe.flowId : null,
        jobId: typeof safe.jobId === 'string' ? safe.jobId : null,
        scope,
        event,
        elapsedMs: typeof safe.elapsedMs === 'number' && Number.isFinite(safe.elapsedMs) ? safe.elapsedMs : null,
        result: typeof safe.result === 'string' ? safe.result : null,
        errorCode: typeof safe.errorCode === 'string' ? safe.errorCode : null,
        ...safe,
      };
      // 公共字段不允许被事件专属字段覆盖。
      out.level = level;
      out.ts = new Date(this.now()).toISOString();
      out.schemaVersion = LOG_SCHEMA_VERSION;
      out.runId = this.runId;
      out.scope = scope;
      out.event = event;
      const line = `${JSON.stringify(out)}\n`;
      const length = Buffer.byteLength(line, 'utf8');
      this.rotateIfNeeded(length);
      if (this.fd === null || this.currentFile === null) this.openFile();
      writeSync(this.fd as number, line, undefined, 'utf8');
      this.currentBytes += length;
      if (level === 'ERROR' || event.startsWith('logging.') || event.endsWith('.failed')) {
        try {
          fsyncSync(this.fd as number);
        } catch {
          /* 心跳式刷盘失败由下一次写或关闭暴露 */
        }
      }
    } catch (error) {
      this.markFailure(error);
    }
  }

  debug(scope: string, event: string, fields: LogFields = {}): void {
    this.log('DEBUG', scope, event, fields);
  }
  info(scope: string, event: string, fields: LogFields = {}): void {
    this.log('INFO', scope, event, fields);
  }
  warn(scope: string, event: string, fields: LogFields = {}): void {
    this.log('WARN', scope, event, fields);
  }
  error(scope: string, event: string, fields: LogFields = {}): void {
    this.log('ERROR', scope, event, fields);
  }

  private ensureOpen(): void {
    if (this.fd !== null) return;
    mkdirSync(this.logDir, { recursive: true });
    if (!this.staleNotice) this.collectStaleRuns();
    this.openFile();
    this.writeMarker();
    if (!this.noticeWritten) {
      this.noticeWritten = true;
      this.log('INFO', 'runtime', 'runtime.started', { pid: process.pid });
      if (this.staleNotice) {
        this.log('WARN', 'runtime', 'runtime.previous_unclean', this.staleNotice);
      }
    }
  }

  private collectStaleRuns(): void {
    try {
      const markers = readdirSync(this.logDir).filter((name) => name.startsWith('.active-') && name.endsWith('.json'));
      for (const name of markers) {
        const path = join(this.logDir, name);
        try {
          const marker = JSON.parse(readFileSync(path, 'utf8')) as { runId?: string; pid?: number };
          if (marker.runId === this.runId) continue;
          if (marker.pid && isPidAlive(marker.pid)) continue;
          unlinkSync(path);
          this.staleNotice = { previousRunId: marker.runId ?? null, previousPid: marker.pid ?? null };
          break;
        } catch {
          /* 忽略损坏的标记文件 */
        }
      }
    } catch {
      /* 日志目录尚未存在时首次打开会创建 */
    }
  }

  private writeMarker(): void {
    const marker = { runId: this.runId, pid: process.pid, startedAt: new Date(this.now()).toISOString() };
    writeFileSync(join(this.logDir, `.active-${this.runId}.json`), JSON.stringify(marker), 'utf8');
  }

  private openFile(): void {
    mkdirSync(this.logDir, { recursive: true });
    this.prune();
    let name = `uom-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}-${process.pid}-${this.rotations}.jsonl`;
    let path = join(this.logDir, name);
    while (existsSync(path)) {
      this.rotations += 1;
      name = `uom-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}-${process.pid}-${this.rotations}.jsonl`;
      path = join(this.logDir, name);
    }
    this.fd = openSync(path, 'a');
    this.currentFile = path;
    try {
      this.currentBytes = statSync(path).size;
    } catch {
      this.currentBytes = 0;
    }
  }

  private closeFile(): void {
    if (this.fd !== null) {
      try {
        fsyncSync(this.fd);
      } catch {
        /* ignore */
      }
      try {
        closeSync(this.fd);
      } catch {
        /* ignore */
      }
    }
    this.fd = null;
    this.currentFile = null;
    this.currentBytes = 0;
  }

  private rotateIfNeeded(incomingBytes: number): void {
    if (!this.currentFile || this.currentBytes === 0 || this.currentBytes + incomingBytes <= this.rotationBytes) return;
    this.closeFile();
    this.rotations += 1;
    this.openFile();
  }

  private prune(): void {
    const cutoff = this.now() - this.retentionDays * 24 * 60 * 60 * 1000;
    for (const file of this.listFiles()) {
      if (file.active) continue;
      if (file.mtimeMs < cutoff) {
        try {
          unlinkSync(join(this.logDir, file.name));
        } catch {
          /* 保留不可删除的旧文件，不影响后续写入 */
        }
      }
    }
  }

  private markFailure(error: unknown): void {
    const first = !this.failureReported;
    this.failureReported = true;
    try {
      this.closeFile();
    } catch {
      /* ignore */
    }
    if (first) {
      const message = `日志不可写：${error instanceof Error ? error.message : String(error)}`;
      try {
        this.onFailure?.(message);
      } catch {
        /* 诊断失败不能再抛出 */
      }
      // 写一条最小限度的 stdout 提示；不包含敏感上下文。
      try {
        process.stderr.write(`[uomcap] ${message}\n`);
      } catch {
        /* ignore */
      }
    }
  }

  listFiles(): { name: string; bytes: number; mtimeMs: number; active: boolean }[] {
    if (!existsSync(this.logDir)) return [];
    const out: { name: string; bytes: number; mtimeMs: number; active: boolean }[] = [];
    for (const name of readdirSync(this.logDir)) {
      if (!name.startsWith('uom-') || !name.endsWith('.jsonl')) continue;
      try {
        const stat = statSync(join(this.logDir, name));
        out.push({ name, bytes: stat.size, mtimeMs: stat.mtimeMs, active: this.currentFile === join(this.logDir, name) });
      } catch {
        /* 文件可能被并发清理 */
      }
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  readFile(name: string): string {
    if (!/^uom-[A-Za-z0-9._-]+\.jsonl$/.test(name)) throw new Error('invalid log file');
    return readFileSync(join(this.logDir, basename(name)), 'utf8');
  }

  clearLogs(): { removed: number; files: ReturnType<DiagnosticLogger['listFiles']> } {
    // 先把当前句柄轮转关闭，再删除旧文件；后续事件自动创建新文件，不会写入已 unlink 的 inode。
    this.closeFile();
    this.rotations += 1;
    let removed = 0;
    for (const file of this.listFiles()) {
      try {
        unlinkSync(join(this.logDir, file.name));
        removed += 1;
      } catch {
        /* ignore */
      }
    }
    if (this.enabled && !this.shuttingDown) {
      this.log('INFO', 'logging', 'logging.cleared', { removed });
    }
    return { removed, files: this.listFiles() };
  }

  shutdown(): void {
    this.shuttingDown = true;
    if (this.enabled) this.log('INFO', 'runtime', 'runtime.stopped', { pid: process.pid });
    this.closeFile();
    try {
      const marker = join(this.logDir, `.active-${this.runId}.json`);
      if (existsSync(marker)) unlinkSync(marker);
    } catch {
      /* ignore */
    }
    this.shuttingDown = false;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 流式读取 JSONL，解析坏行时跳过而不会让整个诊断页面失败。 */
export function readLogEvents(
  logDir: string,
  filter: { jobId?: string; flowId?: string; level?: string; limit?: number } = {},
): LogEvent[] {
  if (!existsSync(logDir)) return [];
  const limit = Math.max(1, Math.min(2000, filter.limit ?? 500));
  const files = readdirSync(logDir)
    .filter((name) => name.startsWith('uom-') && name.endsWith('.jsonl'))
    .map((name) => ({ name, mtimeMs: statSync(join(logDir, name)).mtimeMs }))
    .sort((a, b) => a.mtimeMs - b.mtimeMs);
  const events: LogEvent[] = [];
  for (const file of files) {
    let text = '';
    try {
      text = readFileSync(join(logDir, file.name), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line) as LogEvent;
        if (filter.jobId && event.jobId !== filter.jobId) continue;
        if (filter.flowId && event.flowId !== filter.flowId) continue;
        if (filter.level && event.level !== filter.level) continue;
        events.push(event);
      } catch {
        /* 单行损坏不掩盖其他事件 */
      }
    }
  }
  return events.slice(-limit);
}

export function appendPrivateFile(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  appendFileSync(path, content, { encoding: 'utf8', mode: 0o600 });
}
