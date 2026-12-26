/**
 * 本地 Web 工作台 HTTP 服务：只绑定 127.0.0.1，提供版本化 API 与 Vite 构建产物。
 * 安全边界：Host/Origin 校验 + HttpOnly SameSite=Strict 本地会话 Cookie + CSRF token；
 * 输出目录只接受服务端注册的 destinationId；凭据、token、验证码永不下发给浏览器。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError, errorPayload, errorStatus, isAppError, safeErrorMessage } from '../core/errors.ts';
import { inspectWorkspace } from '../core/workspace.ts';
import { createDemoWorkspace } from '../core/demo.ts';
import { importMbtiles } from '../import/mbtiles.ts';
import { UomClient } from '../fetch/upstream.ts';
import { DiagnosticLogger, readLogEvents } from '../logging/logger.ts';
import { exportDiagnosticBundle, previewDiagnostics } from '../logging/diagnostics.ts';
import { AuthService } from '../auth/service.ts';
import { BasemapService } from './basemaps.ts';
import { DestinationRegistry, type DirectoryPicker } from '../jobs/destinations.ts';
import { JobManager } from '../jobs/manager.ts';
import {
  MAX_EXPECTED_WMS_REQUESTS,
  MAX_QPS,
  MAX_Z9_ROOTS,
  MIN_BBOX_AREA_DEG2,
  extensionForFormat,
  normalizeJobInput,
  normalizeOutputSpec,
  uniqueOutputPath,
} from '../jobs/model.ts';

export interface WebOptions {
  port?: number;
  dataDir: string;
  /** 测试/嵌入式注入；只有成功 listen 后调用一次。 */
  openBrowser?: (url: string) => unknown;
  directoryPicker?: DirectoryPicker;
  createClient?: () => UomClient;
  now?: () => Date;
}

interface BrowserSession {
  sid: string;
  csrfToken: string;
  createdAt: number;
  lastSeen: number;
}

interface RequestContext {
  url: URL;
  session: BrowserSession;
  newCookie: boolean;
}

const MAX_JSON_BODY = 1024 * 1024;
const MAX_UPLOAD = 512 * 1024 * 1024;
const WEB_DIST = resolve(fileURLToPath(new URL('../../dist/web/', import.meta.url)));
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

export async function startWebServer(options: WebOptions): Promise<{ url: string; close: () => Promise<void> }> {
  const dataDir = resolve(options.dataDir);
  const workspacesDir = join(dataDir, 'workspaces');
  const importsDir = join(dataDir, 'imports');
  mkdirSync(workspacesDir, { recursive: true });
  mkdirSync(importsDir, { recursive: true });
  mkdirSync(join(dataDir, 'exports'), { recursive: true });
  migrateLegacyWorkspaces(dataDir, workspacesDir);

  const now = options.now ?? (() => new Date());
  const logger = new DiagnosticLogger({
    dataDir,
    now: () => now().getTime(),
    onFailure: (message) => console.error(`[uomcap] ${message}`),
  });
  logger.init();
  logger.info('server', 'server.starting', { dataDir, port: options.port ?? 4173, pid: process.pid });
  const auth = new AuthService({
    dataDir,
    logger,
    createClient: options.createClient,
    now: () => now().getTime(),
  });
  const basemaps = new BasemapService({ dataDir, logger });
  const destinations = new DestinationRegistry({ dataDir, picker: options.directoryPicker });
  const jobs = new JobManager({
    dataDir,
    logger,
    auth,
    createClient: options.createClient,
    now,
  });
  const browserSessions = new Map<string, BrowserSession>();
  let actualPort = options.port ?? 4173;
  let allowedHosts = new Set<string>();
  let allowedOrigins = new Set<string>();
  let closing: Promise<void> | null = null;
  let browserOpened = false;

  const getBrowserSession = (req: IncomingMessage): { session: BrowserSession; newCookie: boolean } => {
    const cookies = parseCookies(req.headers.cookie ?? '');
    const sid = cookies.uomcap_sid;
    let session = sid ? browserSessions.get(sid) : undefined;
    let newCookie = false;
    if (!session) {
      const newSid = randomBytes(32).toString('hex');
      session = {
        sid: newSid,
        csrfToken: randomBytes(32).toString('hex'),
        createdAt: Date.now(),
        lastSeen: Date.now(),
      };
      browserSessions.set(newSid, session);
      newCookie = true;
      // 本地会话表只有单浏览器使用量，顺手清掉 24 小时前的条目。
      if (browserSessions.size > 64) {
        for (const [key, item] of browserSessions) {
          if (Date.now() - item.lastSeen > 24 * 60 * 60 * 1000) browserSessions.delete(key);
        }
      }
    }
    session.lastSeen = Date.now();
    return { session, newCookie };
  };

  const server = createServer(async (req, res) => {
    let ctx: RequestContext | null = null;
    try {
      const host = (req.headers.host ?? '').toLowerCase();
      if (!allowedHosts.has(host)) {
        throw new AppError('FORBIDDEN_HOST', '请求 Host 不在本机工作台白名单内', { status: 403 });
      }
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${actualPort}`);
      if (url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          const origin = String(req.headers.origin ?? '').toLowerCase();
          if (!origin || !allowedOrigins.has(origin)) {
            throw new AppError('CSRF_INVALID', '请求来源校验失败，请刷新工作台后重试', { status: 403 });
          }
          const fetchSite = req.headers['sec-fetch-site'];
          if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            throw new AppError('CSRF_INVALID', '仅允许同源请求', { status: 403 });
          }
        }
        const local = getBrowserSession(req);
        ctx = { url, session: local.session, newCookie: local.newCookie };
        if (ctx.newCookie) res.setHeader('set-cookie', cookieHeader(ctx.session.sid));
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          const supplied = String(req.headers['x-csrf-token'] ?? '');
          if (!safeEqual(supplied, ctx.session.csrfToken)) {
            throw new AppError('CSRF_INVALID', 'CSRF 校验失败，请刷新工作台后重试', { status: 403 });
          }
        }
      }
      await route(req, res, url, ctx, {
        dataDir,
        workspacesDir,
        importsDir,
        logger,
        auth,
        basemaps,
        destinations,
        jobs,
      });
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = errorStatus(error);
      if (!isAppError(error)) {
        logger.error('web', 'http.unhandled', {
          method: req.method ?? null,
          route: ctx?.url.pathname ?? safeRoute(req.url ?? ''),
          result: 'failed',
          errorCode: 'INTERNAL_ERROR',
          message: safeErrorMessage(error),
        });
      } else if (status >= 400 && status < 500) {
        logger.warn('web', 'http.rejected', {
          method: req.method ?? null,
          route: ctx?.url.pathname ?? null,
          result: 'rejected',
          errorCode: error.code,
          httpStatus: status,
        });
      }
      sendJson(res, { ok: false, error: errorPayload(error) }, status);
    }
  });

  return new Promise((resolvePromise, reject) => {
    server.once('error', (error) => {
      logger.error('server', 'server.listen_failed', {
        result: 'failed',
        errorCode: (error as NodeJS.ErrnoException).code ?? 'LISTEN_FAILED',
        message: safeErrorMessage(error),
      });
      reject(error);
    });
    server.listen(options.port ?? 4173, '127.0.0.1', () => {
      const address = server.address();
      actualPort = typeof address === 'object' && address ? address.port : options.port ?? 4173;
      allowedHosts = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);
      allowedOrigins = new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`]);
      const url = `http://127.0.0.1:${actualPort}`;
      logger.info('server', 'server.started', {
        result: 'ok',
        url,
        port: actualPort,
        dataDir,
        webBuild: existsSync(join(WEB_DIST, 'index.html')),
      });
      // 只有调用方显式注入时才打开浏览器（CLI 负责交互式/--no-open 判定）。
      if (options.openBrowser && !browserOpened) {
        browserOpened = true;
        try {
          Promise.resolve(options.openBrowser(url)).catch(() => undefined);
        } catch {
          /* 打开失败不影响服务 */
        }
      }
      auth.startValidation();
      resolvePromise({
        url,
        close: () => {
          if (closing) return closing;
          closing = (async () => {
            logger.info('server', 'server.stopping', { result: 'started' });
            await jobs.shutdown();
            await new Promise<void>((done) => {
              server.close(() => done());
              server.closeIdleConnections?.();
            });
            logger.info('server', 'server.stopped', { result: 'ok' });
            logger.shutdown();
          })();
          return closing;
        },
      });
    });
  });
}

interface Services {
  dataDir: string;
  workspacesDir: string;
  importsDir: string;
  logger: DiagnosticLogger;
  auth: AuthService;
  basemaps: BasemapService;
  destinations: DestinationRegistry;
  jobs: JobManager;
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: RequestContext | null,
  services: Services,
): Promise<void> {
  const method = req.method ?? 'GET';
  const pathname = url.pathname;
  const { logger, auth, basemaps, destinations, jobs, dataDir, workspacesDir, importsDir } = services;

  if (pathname === '/api/health' && method === 'GET') {
    sendJson(res, { ok: true, dataDirReady: existsSync(dataDir) });
    return;
  }
  if (!pathname.startsWith('/api/')) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'Method Not Allowed');
      return;
    }
    serveStatic(res, pathname, method === 'HEAD');
    return;
  }

  if (method === 'GET' && pathname === '/api/v1/session') {
    if (!ctx) throw new AppError('SESSION_REQUIRED', '缺少本地会话', { status: 401 });
    res.setHeader('set-cookie', cookieHeader(ctx.session.sid));
    sendJson(res, { csrfToken: ctx.session.csrfToken });
    return;
  }

  // ---- 鉴权 ----
  if (method === 'GET' && pathname === '/api/v1/auth/state') {
    sendJson(res, url.searchParams.get('verify') === '1' ? await auth.verifyNow() : await auth.getState(true));
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/auth/flows') {
    await readJson(req);
    sendJson(res, auth.createFlow(), 201);
    return;
  }
  const flowMatch = /^\/api\/v1\/auth\/flows\/([^/]+)\/(captcha|sms|login)$/.exec(pathname);
  if (method === 'POST' && flowMatch) {
    const flowId = decodeSegment(flowMatch[1]);
    const action = flowMatch[2];
    const body = await readJson(req);
    if (action === 'captcha') sendJson(res, await auth.loadCaptcha(flowId));
    else if (action === 'sms') sendJson(res, await auth.requestSms(flowId, body));
    else sendJson(res, await auth.login(flowId, body));
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/auth/map-token') {
    await readJson(req);
    sendJson(res, await auth.prepareMapAuthorization());
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/auth/logout') {
    await readJson(req);
    sendJson(res, await auth.logout(jobs.hasRunningJob()));
    return;
  }

  // ---- 诊断日志 ----
  if (method === 'GET' && pathname === '/api/v1/logging') {
    sendJson(res, { ...logger.getState(), files: logger.listFiles() });
    return;
  }
  if (method === 'PUT' && pathname === '/api/v1/logging') {
    const body = await readJson(req);
    if (typeof body.enabled !== 'boolean') {
      throw new AppError('BAD_REQUEST', 'enabled 必须是布尔值', { field: 'enabled' });
    }
    sendJson(res, { ...logger.setEnabled(body.enabled), files: logger.listFiles() });
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/logging/events') {
    const events = readLogEvents(logger.logDir, {
      jobId: url.searchParams.get('jobId') || undefined,
      flowId: url.searchParams.get('flowId') || undefined,
      level: url.searchParams.get('level') || undefined,
      limit: numberParam(url, 'limit', 500),
    });
    sendJson(res, { events });
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/logging/files') {
    sendJson(res, { files: logger.listFiles() });
    return;
  }
  const logFileMatch = /^\/api\/v1\/logging\/files\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && logFileMatch) {
    const name = decodeSegment(logFileMatch[1]);
    const text = logger.readFile(name);
    sendText(res, 200, text, 'text/plain; charset=utf-8');
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/logging/clear') {
    await readJson(req);
    sendJson(res, logger.clearLogs());
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/diagnostics/preview') {
    sendJson(
      res,
      previewDiagnostics(logger.logDir, dataDir, diagnosticFilter(url)),
    );
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/diagnostics') {
    const body = await readJson(req);
    const filter = {
      jobId: typeof body.jobId === 'string' ? body.jobId : undefined,
      flowId: typeof body.flowId === 'string' ? body.flowId : undefined,
      level: typeof body.level === 'string' ? body.level : undefined,
    };
    const bundle = exportDiagnosticBundle(dataDir, logger.logDir, filter);
    sendJson(
      res,
      { ...bundle, downloadUrl: `/api/v1/diagnostics/${encodeURIComponent(bundle.name)}/download` },
      201,
    );
    return;
  }
  const diagMatch = /^\/api\/v1\/diagnostics\/([^/]+)\/download$/.exec(pathname);
  if (method === 'GET' && diagMatch) {
    const name = decodeSegment(diagMatch[1]);
    if (!/^uom-diagnostics-[A-Za-z0-9._-]+\.zip$/.test(name)) {
      throw new AppError('BAD_REQUEST', '诊断文件名无效', { status: 400 });
    }
    const file = join(dataDir, 'diagnostics', name);
    if (!existsSync(file)) throw new AppError('NOT_FOUND', '诊断文件不存在', { status: 404 });
    await sendFile(res, file, name, 'application/zip');
    return;
  }

  // ---- 工作台元数据 / 底图 / 目录 ----
  if (method === 'GET' && pathname === '/api/v1/workbench') {
    sendJson(res, {
      dataDir,
      workspacesDir,
      exportsDir: join(dataDir, 'exports'),
      logDir: logger.logDir,
      destinations: destinations.list(),
      basemaps: basemaps.catalog(),
      limits: {
        minAreaDeg2: MIN_BBOX_AREA_DEG2,
        maxRoots: MAX_Z9_ROOTS,
        maxExpectedWmsRequests: MAX_EXPECTED_WMS_REQUESTS,
        maxQps: MAX_QPS,
        defaultQps: 3,
        defaultSize: 1024,
        defaultRetries: 5,
        defaultZooms: [3, 15],
      },
    });
    return;
  }
  if (method === 'GET' && pathname === '/api/v1/basemaps') {
    sendJson(res, basemaps.catalog());
    return;
  }
  if (method === 'PUT' && pathname === '/api/v1/basemaps/tianditu-key') {
    const body = await readJson(req);
    sendJson(res, basemaps.setTiandituKey(body.tk));
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/destinations/pick') {
    await readJson(req);
    sendJson(res, { destination: await destinations.pick() });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/output/preview') {
    const body = await readJson(req);
    const spec = normalizeOutputSpec(
      { format: body.format ?? 'drone-pack', name: typeof body.name === 'string' ? body.name : undefined },
      null,
    );
    const destination = destinations.get(typeof body.destinationId === 'string' ? body.destinationId : 'default');
    if (spec.format === 'workspace-only') {
      sendJson(res, { directory: destination.path, fileName: null, path: null });
    } else {
      const path = uniqueOutputPath(destination.path, spec.name, extensionForFormat(spec.format));
      sendJson(res, { directory: destination.path, fileName: basename(path), path });
    }
    return;
  }

  // ---- 任务 ----
  if (method === 'GET' && pathname === '/api/v1/jobs') {
    sendJson(res, { jobs: jobs.listJobs() });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/jobs') {
    const body = await readJson(req);
    const authState = await auth.getState(true);
    if (!authState.authenticated) {
      throw new AppError('SESSION_REQUIRED', '请先登录 UOM', { status: 401 });
    }
    if (authState.mapAuthorization !== 'ready') {
      throw new AppError('MAP_AUTH_NOT_READY', '地图授权尚未就绪，请先重试地图授权', { status: 409, retryable: true });
    }
    const input = normalizeJobInput(body, destinations, dataDir);
    const job = jobs.createJob(input);
    sendJson(res, { job }, 202);
    return;
  }
  const jobMatch = /^\/api\/v1\/jobs\/([^/]+)(?:\/(retry|cancel|download))?$/.exec(pathname);
  if (jobMatch) {
    const id = decodeSegment(jobMatch[1]);
    const action = jobMatch[2];
    if (method === 'GET' && !action) {
      sendJson(res, { job: jobs.getJob(id) });
      return;
    }
    if (method === 'POST' && action === 'retry') {
      await readJson(req);
      const authState = await auth.getState(false);
      if (authState.sessionStatus === 'expired' || authState.sessionStatus === 'missing') {
        throw new AppError('SESSION_REQUIRED', '请先登录 UOM 后再继续任务', { status: 401 });
      }
      sendJson(res, { job: jobs.retryJob(id) }, 202);
      return;
    }
    if (method === 'POST' && action === 'cancel') {
      await readJson(req);
      sendJson(res, { job: jobs.cancelJob(id) });
      return;
    }
    if (method === 'GET' && action === 'download') {
      const record = jobs.getJob(id);
      const output = record.export.result;
      if (!output || (output.kind !== 'drone-pack' && output.kind !== 'mbtiles')) {
        throw new AppError('NOT_FOUND', '该任务没有可下载的成品包', { status: 404 });
      }
      if (!existsSync(output.path)) throw new AppError('NOT_FOUND', '成品文件已不在原位置', { status: 404 });
      await sendFile(
        res,
        output.path,
        output.fileName,
        output.kind === 'drone-pack' ? 'application/zip' : 'application/vnd.sqlite3',
      );
      return;
    }
  }
  if (method === 'POST' && pathname === '/api/v1/reveal') {
    const body = await readJson(req);
    let target: string;
    const kind = String(body.target ?? 'data');
    if (kind === 'data') target = dataDir;
    else if (kind === 'exports') target = join(dataDir, 'exports');
    else if (kind === 'logs') {
      mkdirSync(logger.logDir, { recursive: true });
      target = logger.logDir;
    } else if ((kind === 'output' || kind === 'workspace') && typeof body.jobId === 'string') {
      const record = jobs.getJob(body.jobId);
      const candidate = kind === 'output' ? record.export.result?.path : record.workspacePath;
      if (!candidate || !existsSync(candidate)) {
        throw new AppError('NOT_FOUND', '目标文件不存在或已按保留策略清理', { status: 404 });
      }
      target = candidate;
    } else {
      throw new AppError('BAD_REQUEST', '打开位置参数无效', { field: 'target' });
    }
    openFolder(existsSync(target) && statSync(target).isFile() ? resolve(target, '..') : target);
    sendJson(res, { ok: true, path: target });
    return;
  }

  // ---- 兼容本地工作文件：查看 / 演示 / 离线导入 ----
  if (method === 'GET' && pathname === '/api/v1/workspaces') {
    sendJson(res, { workspaces: listWorkspaces(workspacesDir) });
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/demo') {
    const body = await readJson(req);
    const rawName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'demo';
    const safe = rawName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 80) || 'demo';
    const output = uniqueOutputPath(workspacesDir, safe, '.uomcap');
    const result = createDemoWorkspace(output, { name: safe });
    logger.info('workspace', 'workspace.demo_created', {
      source: 'demo',
      outputPath: output,
      result: 'ok',
      roots: result.roots,
      cells: result.cells,
    });
    sendJson(res, { workspace: workspaceView(output) }, 201);
    return;
  }
  if (method === 'POST' && pathname === '/api/v1/import') {
    const filename = sanitizeFilename(
      typeof url.searchParams.get('filename') === 'string'
        ? url.searchParams.get('filename') as string
        : String(req.headers['x-filename'] ?? 'upload.mbtiles'),
    );
    const ext = extname(filename).toLowerCase();
    if (ext !== '.mbtiles' && ext !== '.uomcap') {
      throw new AppError('IMPORT_UNSUPPORTED', '只支持 .mbtiles 或 .uomcap', { status: 400 });
    }
    const body = await readBody(req, MAX_UPLOAD);
    const archived = uniqueOutputPath(importsDir, basename(filename, ext), ext);
    writeFileSync(archived, body);
    let output: string;
    if (ext === '.uomcap') {
      const summary = inspectWorkspace(archived);
      if (summary.schemaVersion !== 1) {
        throw new AppError('IMPORT_UNSUPPORTED', '不兼容的 .uomcap schema 版本', { status: 400 });
      }
      output = uniqueOutputPath(workspacesDir, basename(filename, ext), '.uomcap');
      copyFileSync(archived, output);
    } else {
      output = uniqueOutputPath(workspacesDir, basename(filename, ext), '.uomcap');
      importMbtiles(archived, output, {});
    }
    logger.info('workspace', 'workspace.imported', {
      source: ext === '.uomcap' ? 'import:uomcap' : 'import:mbtiles',
      archived,
      outputPath: output,
      result: 'ok',
      bytes: body.length,
    });
    sendJson(res, { workspace: workspaceView(output) }, 201);
    return;
  }
  sendJson(res, { ok: false, error: { code: 'NOT_FOUND', message: '接口不存在', retryable: false } }, 404);
}

function migrateLegacyWorkspaces(dataDir: string, workspacesDir: string): void {
  for (const name of readdirSync(dataDir)) {
    if (!name.endsWith('.uomcap')) continue;
    const target = join(workspacesDir, name);
    if (!existsSync(target)) renameSync(join(dataDir, name), target);
  }
}

function listWorkspaces(workspacesDir: string): ReturnType<typeof workspaceView>[] {
  const files = readdirSync(workspacesDir)
    .filter((name) => name.endsWith('.uomcap'))
    .map((name) => join(workspacesDir, name));
  const output: ReturnType<typeof workspaceView>[] = [];
  for (const file of files) {
    try {
      output.push(workspaceView(file));
    } catch {
      /* 损坏的工作文件不阻塞列表 */
    }
  }
  return output;
}

function workspaceView(file: string): {
  file: string;
  path: string;
  name: string;
  state: string;
  source: string;
  roots: number;
  cells: number;
  rootChecks: { hasData: number; empty: number; failed: number; total: number };
  createdAt: string;
} {
  const summary = inspectWorkspace(file);
  return {
    file: basename(file),
    path: resolve(file),
    name: summary.metadata['uomcap:name'] ?? basename(file, '.uomcap'),
    state: summary.state,
    source: summary.metadata['uomcap:source'] ?? 'unknown',
    roots: summary.gridRoots,
    cells: summary.gridCells,
    rootChecks: summary.rootChecks,
    createdAt: summary.createdAt,
  };
}

function diagnosticFilter(url: URL): { jobId?: string; flowId?: string; level?: string; limit: number } {
  return {
    jobId: url.searchParams.get('jobId') || undefined,
    flowId: url.searchParams.get('flowId') || undefined,
    level: url.searchParams.get('level') || undefined,
    limit: numberParam(url, 'limit', 1000),
  };
}

function numberParam(url: URL, name: string, fallback: number): number {
  const value = Number(url.searchParams.get(name));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new AppError('BAD_REQUEST', 'URL 编码无效', { status: 400 });
  }
}

function sanitizeFilename(name: string): string {
  const base = basename(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  if (!base || base.length > 160) throw new AppError('BAD_REQUEST', '文件名无效', { status: 400 });
  return base;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function cookieHeader(sid: string): string {
  return `uomcap_sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`;
}

function parseCookies(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    out[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return out;
}

function safeRoute(url: string): string {
  const index = url.indexOf('?');
  const value = index >= 0 ? url.slice(0, index) : url;
  return value.slice(0, 160);
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on('data', (chunk: Buffer) => {
      if (rejected) return;
      size += chunk.length;
      if (size > limit) {
        rejected = true;
        fail(new AppError('PAYLOAD_TOO_LARGE', '请求体超过大小上限', { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!rejected) done(Buffer.concat(chunks));
    });
    req.on('error', (error) => {
      if (!rejected) fail(error);
    });
  });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readBody(req, MAX_JSON_BODY);
  if (!body.length) return {};
  try {
    const parsed = JSON.parse(body.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new AppError('INVALID_JSON', '请求体必须是合法 JSON 对象', { status: 400 });
  }
}

function baseHeaders(res: ServerResponse): void {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('cache-control', 'no-store');
}

function sendJson(res: ServerResponse, value: unknown, status = 200): void {
  baseHeaders(res);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function sendText(res: ServerResponse, status: number, text: string, contentType = 'text/plain; charset=utf-8'): void {
  baseHeaders(res);
  res.writeHead(status, { 'content-type': contentType });
  res.end(text);
}

async function sendFile(
  res: ServerResponse,
  file: string,
  fileName: string,
  contentType: string,
): Promise<void> {
  const stat = statSync(file);
  baseHeaders(res);
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': stat.size,
    'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
  });
  await new Promise<void>((done, fail) => {
    const stream = createReadStream(file);
    stream.on('error', fail);
    res.on('finish', done);
    res.on('error', fail);
    stream.pipe(res);
  });
}

function serveStatic(res: ServerResponse, pathname: string, headOnly: boolean): void {
  if (!existsSync(join(WEB_DIST, 'index.html'))) {
    sendText(
      res,
      503,
      '工作台前端尚未构建。请在 tools/uom_map_capture 运行：npm install && npm run build:web；cli 的 inspect/export/demo 等命令不受影响。',
    );
    return;
  }
  let relativePath: string;
  try {
    relativePath = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  } catch {
    sendText(res, 400, 'Bad Request');
    return;
  }
  const candidate = resolve(WEB_DIST, relativePath);
  const file =
    candidate.startsWith(WEB_DIST + sep) && existsSync(candidate) && statSync(candidate).isFile()
      ? candidate
      : join(WEB_DIST, 'index.html');
  const ext = extname(file).toLowerCase();
  const isIndex = basename(file) === 'index.html';
  baseHeaders(res);
  if (isIndex) {
    res.setHeader(
      'content-security-policy',
      "default-src 'self'; img-src 'self' data: blob: https://*.tianditu.gov.cn https://tile.openstreetmap.org; connect-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
  } else {
    res.setHeader('cache-control', 'public, max-age=31536000, immutable');
  }
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream', 'content-length': statSync(file).size });
  if (headOnly) {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
}

function openFolder(path: string): void {
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  try {
    const child = spawn(command, [path], { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    /* 仅便利功能，失败不影响 API 结果 */
  }
}
