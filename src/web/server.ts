/**
 * 本地 Web 工作台（零依赖，Node 内置 http）。
 *
 * 只绑定 127.0.0.1；文件操作限制在数据目录内。
 * 功能：UOM 登录（图形码+短信）、按地图框选抓取、导入 MBTiles、导出 App 包/MBTiles、下载。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join, resolve, sep } from 'node:path';
import { inspectWorkspace } from '../core/workspace.ts';
import { createDemoWorkspace } from '../core/demo.ts';
import { importMbtiles } from '../import/mbtiles.ts';
import { exportDronePack } from '../export/drone-pack.ts';
import { exportMbtiles } from '../export/mbtiles.ts';
import { openWorkspace } from '../core/workspace.ts';
import { UomClient } from '../fetch/upstream.ts';
import {
  loadSession,
  loginWithSms,
  requestCaptcha,
  saveSession,
  sendSms,
  type UomSession,
} from '../fetch/auth.ts';
import { ensureMapToken } from '../fetch/token.ts';
import { crawlToWorkspace } from '../fetch/crawl.ts';
import { PAGE } from './page.ts';

export interface WebOptions {
  port?: number;
  dataDir: string;
}

const MAX_UPLOAD = 512 * 1024 * 1024;

interface FetchState {
  running: boolean;
  done: number;
  total: number;
  roots: number;
  cells: number;
  requests: number;
  error: string | null;
  output: string | null;
  outputAbs: string | null;
  pack: string | null;
  packAbs: string | null;
  phase: string;
  startedAt: number | null;
}

export function startWebServer(options: WebOptions): Promise<{ url: string; close: () => Promise<void> }> {
  const dataDir = resolve(options.dataDir);
  const workspacesDir = join(dataDir, 'workspaces');
  mkdirSync(workspacesDir, { recursive: true });
  mkdirSync(join(dataDir, 'imports'), { recursive: true });
  mkdirSync(join(dataDir, 'exports'), { recursive: true });
  // 兼容旧布局：把根目录下的 .uomcap 移入 workspaces/
  for (const name of readdirSync(dataDir)) {
    if (!name.endsWith('.uomcap')) continue;
    const target = join(workspacesDir, name);
    if (!existsSync(target)) renameSync(join(dataDir, name), target);
  }
  const port = options.port ?? 4173;
  const authFile = join(dataDir, 'auth.json');

  const runtime: {
    session: UomSession | null;
    challenge: { id: string; phone: string; captcha: string } | null;
    fetch: FetchState;
  } = {
    session: loadSession(authFile),
    challenge: null,
    fetch: {
      running: false,
      done: 0,
      total: 0,
      roots: 0,
      cells: 0,
      requests: 0,
      error: null,
      output: null,
      outputAbs: null,
      pack: null,
      packAbs: null,
      phase: 'idle',
      startedAt: null,
    },
  };

  const session = (): UomSession | null => {
    if (!runtime.session) runtime.session = loadSession(authFile);
    return runtime.session;
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') return sendHtml(res, PAGE);
      if (req.method === 'GET' && url.pathname === '/api/state') return sendJson(res, state(dataDir));

      // ---- 登录 ----
      if (req.method === 'GET' && url.pathname === '/api/auth/state') {
        const current = session();
        let mapTokenReady = false;
        if (current?.mapToken && current.mapTokenExpiresAt > Date.now()) mapTokenReady = true;
        return sendJson(res, {
          authenticated: Boolean(current?.sessionToken),
          username: current?.username ?? null,
          mapTokenReady,
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/auth/captcha') {
        runtime.challenge = null;
        const captcha = await requestCaptcha(new UomClient());
        return sendJson(res, { ok: true, challengeId: captcha.challengeId, image: captcha.image });
      }
      if (req.method === 'POST' && url.pathname === '/api/auth/sms') {
        const body = await readJson(req);
        const phone = String(body.phone ?? '');
        const captcha = String(body.captcha ?? '');
        const challengeId = String(body.challengeId ?? '');
        const message = await sendSms(new UomClient(), challengeId, phone, captcha);
        runtime.challenge = { id: challengeId, phone, captcha };
        return sendJson(res, { ok: true, message });
      }
      if (req.method === 'POST' && url.pathname === '/api/auth/login') {
        const body = await readJson(req);
        if (!runtime.challenge) return sendJson(res, { ok: false, error: '请先获取图形验证码并发送短信' }, 400);
        const created = await loginWithSms(new UomClient(), {
          challengeId: runtime.challenge.id,
          phone: runtime.challenge.phone,
          captcha: runtime.challenge.captcha,
          smsCode: String(body.smsCode ?? ''),
        });
        saveSession(authFile, created);
        runtime.session = created;
        runtime.challenge = null;
        // 登录后顺便取一次地图 token，这样状态栏能显示用户名/token 就绪
        try {
          await ensureMapToken(new UomClient(), created, authFile);
        } catch {
          /* 失败不阻塞登录，抓取时还会再试 */
        }
        return sendJson(res, { ok: true, authenticated: true, username: created.username });
      }
      if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
        runtime.session = null;
        runtime.challenge = null;
        if (existsSync(authFile)) unlinkSync(authFile);
        return sendJson(res, { ok: true });
      }

      // ---- 抓取 ----
      if (req.method === 'GET' && url.pathname === '/api/fetch/state') return sendJson(res, runtime.fetch);
      if (req.method === 'POST' && url.pathname === '/api/fetch') {
        const current = session();
        if (!current?.sessionToken) return sendJson(res, { ok: false, error: '请先登录 UOM' }, 401);
        if (runtime.fetch.running) return sendJson(res, { ok: false, error: '已有抓取任务在运行' }, 409);
        const body = await readJson(req);
        const bbox = {
          minLng: Number(body.minLng),
          minLat: Number(body.minLat),
          maxLng: Number(body.maxLng),
          maxLat: Number(body.maxLat),
        };
        if (
          ![bbox.minLng, bbox.minLat, bbox.maxLng, bbox.maxLat].every(Number.isFinite) ||
          bbox.minLng >= bbox.maxLng ||
          bbox.minLat >= bbox.maxLat
        ) {
          return sendJson(res, { ok: false, error: 'bbox 无效' }, 400);
        }
        const resumeFrom = String(body.resumeFrom ?? '');
        const output = resumeFrom
          ? safeInside(dataDir, join(dataDir, basename(resumeFrom)))
          : join(workspacesDir, `uom-${new Date().toISOString().replace(/[:.]/g, '-')}.uomcap`);
        if (!output) return sendJson(res, { ok: false, error: '续传文件无效' }, 400);
        const qps = Number(body.qps ?? 30);
        const size = Number(body.size ?? 1024);
        const retries = Number(body.retries ?? 5);
        const autoExport = Boolean(body.autoExport);
        const minZoom = Number(body.minZoom ?? 3);
        const maxZoom = Number(body.maxZoom ?? 15);
        runtime.fetch = {
          running: true,
          done: 0,
          total: 0,
          roots: 0,
          cells: 0,
          requests: 0,
          error: null,
          output: null,
          outputAbs: output,
          pack: null,
          packAbs: null,
          phase: 'fetching',
          startedAt: Date.now(),
        };
        void crawlToWorkspace({
          client: new UomClient(),
          session: current,
          authFile,
          bbox,
          output,
          qps,
          size,
          retries,
          resume: Boolean(resumeFrom),
          name: body.name ? String(body.name) : undefined,
          onProgress: (progress) => {
            runtime.fetch.done = progress.done;
            runtime.fetch.total = progress.total;
            runtime.fetch.roots = progress.rootsWithData;
            runtime.fetch.cells = progress.cells;
            runtime.fetch.phase = progress.phase;
          },
        })
          .then(async (result) => {
            runtime.fetch.running = false;
            runtime.fetch.output = basename(result.path);
            runtime.fetch.outputAbs = resolve(result.path);
            runtime.fetch.requests = result.requests;
            if (autoExport) {
              const db = openWorkspace(result.path);
              try {
                const out = join(dataDir, 'exports', `${basename(result.path, '.uomcap')}.zip`);
                exportDronePack(db, out, {
                  name: body.name ? String(body.name) : basename(result.path, '.uomcap'),
                  version: new Date().toISOString().slice(0, 10),
                  minZoom,
                  maxZoom,
                });
                runtime.fetch.pack = rel(dataDir, out);
                runtime.fetch.packAbs = resolve(out);
              } finally {
                db.close();
              }
            }
          })
          .catch((error: unknown) => {
            runtime.fetch.running = false;
            runtime.fetch.error = error instanceof Error ? error.message : String(error);
          });
        return sendJson(res, { ok: true, started: true });
      }

      // ---- 演示 / 导入 / 导出 ----
      if (req.method === 'POST' && url.pathname === '/api/demo') {
        const body = await readJson(req);
        const name = sanitize(String(body.name ?? 'demo'));
        const path = join(workspacesDir, `${name}.uomcap`);
        const result = createDemoWorkspace(path, { name });
        return sendJson(res, { ok: true, result });
      }
      if (req.method === 'POST' && url.pathname === '/api/import') {
        const filename = sanitize(String(req.headers['x-filename'] ?? 'upload.mbtiles'));
        const target = join(dataDir, 'imports', filename);
        const data = await readBody(req);
        writeFileSync(target, data);
        if (extname(filename).toLowerCase() === '.uomcap') {
          const out = join(workspacesDir, `${basename(filename, '.uomcap')}.uomcap`);
          copyFileSync(target, out);
          return sendJson(res, { ok: true, result: { path: out } });
        }
        if (extname(filename).toLowerCase() !== '.mbtiles') {
          return sendJson(res, { ok: false, error: '只支持 .mbtiles 或 .uomcap' }, 400);
        }
        const out = join(workspacesDir, `${basename(filename, extname(filename))}.uomcap`);
        const result = importMbtiles(target, out, {});
        return sendJson(res, { ok: true, result });
      }
      if (req.method === 'POST' && url.pathname === '/api/export') {
        const body = await readJson(req);
        const file = workspaceFile(dataDir, String(body.file ?? ''));
        const format = String(body.format ?? 'drone-pack');
        const db = openWorkspace(file);
        try {
          if (format === 'mbtiles') {
            const out = join(dataDir, 'exports', `${basename(file, '.uomcap')}-${Date.now()}.mbtiles`);
            exportMbtiles(db, out, { name: body.name ? String(body.name) : undefined });
            return sendJson(res, { ok: true, result: { file: rel(dataDir, out) } });
          }
          const out = join(dataDir, 'exports', `${basename(file, '.uomcap')}-${Date.now()}.zip`);
          const result = exportDronePack(db, out, {
            name: body.name ? String(body.name) : basename(file, '.uomcap'),
            version: new Date().toISOString().slice(0, 10),
            minZoom: Number(body.minZoom ?? 3),
            maxZoom: Number(body.maxZoom ?? 15),
          });
          return sendJson(res, { ok: true, result: { file: rel(dataDir, out), tiles: result.tiles, bytes: result.bytes } });
        } finally {
          db.close();
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/reveal') {
        const body = await readJson(req);
        const target = String(body.target ?? 'data');
        const dir = target === 'exports' ? join(dataDir, 'exports') : dataDir;
        openFolder(dir);
        return sendJson(res, { ok: true, path: dir });
      }
      if (req.method === 'GET' && url.pathname === '/api/download') {
        const file = safeInside(dataDir, join(dataDir, String(url.searchParams.get('file') ?? '')));
        if (!file || !existsSync(file) || !statSync(file).isFile()) {
          return sendJson(res, { ok: false, error: 'not found' }, 404);
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': `attachment; filename="${basename(file)}"`,
        });
        createReadStream(file).pipe(res);
        return;
      }
      sendJson(res, { ok: false, error: 'not found' }, 404);
    } catch (error) {
      sendJson(res, { ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      resolvePromise({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function openFolder(path: string): void {
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  try {
    spawn(command, [path], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* 忽略：仅便利功能 */
  }
}

function state(dataDir: string) {
  const workspacesDir = join(dataDir, 'workspaces');
  const files = readdirSync(workspacesDir)
    .filter((name) => name.endsWith('.uomcap'))
    .map((name) => {
      try {
        const summary = inspectWorkspace(join(workspacesDir, name));
        return {
          file: `workspaces/${name}`,
          state: summary.state,
          roots: summary.gridRoots,
          cells: summary.gridCells,
          name: summary.metadata['uomcap:name'] ?? name,
          source: summary.metadata['uomcap:source'] ?? 'unknown',
        };
      } catch (error) {
        return { file: name, error: error instanceof Error ? error.message : String(error) };
      }
    });
  const exports = readdirSync(join(dataDir, 'exports')).map((name) => ({
    file: `exports/${name}`,
    size: statSync(join(dataDir, 'exports', name)).size,
  }));
  return {
    dataDir,
    workspacesDir,
    importsDir: join(dataDir, 'imports'),
    exportsDir: join(dataDir, 'exports'),
    authFile: join(dataDir, 'auth.json'),
    files,
    exports,
  };
}

function workspaceFile(dataDir: string, name: string): string {
  const clean = name.replace(/^workspaces\//, '');
  const candidates = [join(dataDir, 'workspaces', basename(clean)), join(dataDir, basename(clean))];
  for (const candidate of candidates) {
    const file = safeInside(dataDir, candidate);
    if (file && existsSync(file)) return file;
  }
  throw new Error(`workspace not found: ${name}`);
}

function safeInside(root: string, target: string): string | null {
  const resolved = resolve(target);
  return resolved === root || resolved.startsWith(root + sep) ? resolved : null;
}

function rel(root: string, file: string): string {
  return resolve(file).slice(root.length + 1).split(sep).join('/');
}

function sanitize(name: string): string {
  const base = basename(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
  return base.slice(0, 120) || 'file';
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_UPLOAD) {
        fail(new Error('upload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => done(Buffer.concat(chunks)));
    req.on('error', fail);
  });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readBody(req);
  if (!body.length) return {};
  return JSON.parse(body.toString('utf8')) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, value: unknown, status = 200): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
}
