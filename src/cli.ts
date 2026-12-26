#!/usr/bin/env node
/**
 * uomcap —— UOM 适飞空域抓取 / 归档 / Drone Scanner 离线包工具。
 *
 * 当前阶段（P0）实现：demo / inspect / export（mbtiles、drone-pack）/ selftest。
 * 抓取（P1）与 Web 工作台（P2）见 docs/ROADMAP.md，涉及远程请求的代码暂不执行。
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inspectWorkspace, openWorkspace, acquireLease, releaseLease } from './core/workspace.ts';
import { createDemoWorkspace } from './core/demo.ts';
import { exportMbtiles } from './export/mbtiles.ts';
import { importMbtiles } from './import/mbtiles.ts';
import { startWebServer } from './web/server.ts';
import { UomClient } from './fetch/upstream.ts';
import { loadSession, loginWithSms, requestCaptcha, saveSession, sendSms } from './fetch/auth.ts';
import { ensureMapToken } from './fetch/token.ts';
import { crawlToWorkspace } from './fetch/crawl.ts';
import { exportDronePack, type DronePackStyle } from './export/drone-pack.ts';
import { readFileSync } from 'node:fs';
import { DiagnosticLogger } from './logging/logger.ts';
import { openBrowser } from './web/open-browser.ts';

const HELP = `uomcap —— UOM 适飞空域工具

用法：
  uomcap demo <out.uomcap> [--center lng,lat] [--name 名称]
  uomcap inspect <file.uomcap>
  uomcap export <in.uomcap> <out.mbtiles> [--max-zoom N] [--name 名称]
  uomcap export <in.uomcap> <out.zip> --format drone-pack [选项]
  uomcap import <in.mbtiles> <out.uomcap> [--zoom N] [--name 名称]
  uomcap web [--port 4173] [--data ./data]      # 本地工作台（导入/导出/下载）
  uomcap selftest
  uomcap captcha                  # 获取图形验证码（保存 data/captcha.jpg，打印 challengeId）
  uomcap sms --phone 138... --captcha ABCD --challenge <id>   # 发送短信
  uomcap login --phone 138... --captcha ABCD --challenge <id> --sms 123456
  uomcap whoami                   # 校验登录/刷新地图 token
  uomcap fetch --bbox minLng,minLat,maxLng,maxLat [--qps 30|--safe] [--size 1024] [--out file]
  uomcap --help

drone-pack 选项：
  --bbox minLng,minLat,maxLng,maxLat   输出范围（WGS-84，默认取工作文件范围）
  --zooms min-max                      级别，默认 3-15（原生 3-13 + 烘焙 2 级）
  --name <名称>                        包显示名（App 图层菜单副标题）
  --version <版本>                    默认 yyyy-MM-dd
  --overwrite                         覆盖已存在导出文件（默认拒绝覆盖）
  --layer suitable                     图层 id（当前只有 suitable）
  --fill #AARRGGBB                     填充色，默认 #7393F4F1
  --stroke #AARRGGBB                   描边色，默认 #FF3FA3B0
`;

interface Args {
  command: string;
  positional: string[];
  flags: Map<string, string | true>;
}

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags.set(token.slice(2, eq), token.slice(eq + 1));
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags.set(token.slice(2), next);
          i += 1;
        } else {
          flags.set(token.slice(2), true);
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { command: positional.shift() ?? 'help', positional, flags };
}

function flag(args: Args, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

function hasFlag(args: Args, name: string): boolean {
  return args.flags.has(name);
}

function resolveDataDir(): string {
  return resolve(flag(parseArgs(process.argv.slice(2)), 'data') ?? process.env.UOMCAP_DATA_DIR ?? 'data');
}

function requirePositional(args: Args, index: number, label: string): string {
  const value = args.positional[index];
  if (!value) throw new Error(`缺少参数：${label}`);
  return value;
}

function parseBBox(value: string): { minLng: number; minLat: number; maxLng: number; maxLat: number } {
  const parts = value.split(',').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error('--bbox 需要 minLng,minLat,maxLng,maxLat');
  }
  return { minLng: parts[0], minLat: parts[1], maxLng: parts[2], maxLat: parts[3] };
}

function parseZooms(value: string | undefined): [number, number] {
  if (!value) return [3, 15];
  const [a, b] = value.split('-').map(Number);
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b > 18 || a > b) {
    throw new Error('--zooms 需要 min-max（0..18）');
  }
  return [a, b];
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  switch (args.command) {
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return 0;

    case 'demo': {
      const out = resolve(requirePositional(args, 0, 'out.uomcap'));
      const center = flag(args, 'center')?.split(',').map(Number) as [number, number] | undefined;
      const result = createDemoWorkspace(out, {
        center,
        name: flag(args, 'name') ?? 'demo-ring',
      });
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }

    case 'inspect': {
      const file = resolve(requirePositional(args, 0, 'file.uomcap'));
      console.log(JSON.stringify(inspectWorkspace(file), null, 2));
      return 0;
    }

    case 'export': {
      const input = resolve(requirePositional(args, 0, 'in.uomcap'));
      const output = resolve(requirePositional(args, 1, 'out'));
      const format = flag(args, 'format') ?? (output.endsWith('.zip') ? 'drone-pack' : 'mbtiles');
      const db = openWorkspace(input);
      try {
        acquireLease(db);
        if (format === 'mbtiles') {
          const result = exportMbtiles(db, output, {
            maxZoom: Number(flag(args, 'max-zoom') ?? 14),
            name: flag(args, 'name'),
            overwrite: hasFlag(args, 'overwrite'),
          });
          result.bytes = statSync(output).size;
          console.log(JSON.stringify(result, null, 2));
          return 0;
        }
        if (format === 'drone-pack') {
          const bbox = flag(args, 'bbox') ? parseBBox(flag(args, 'bbox') as string) : undefined;
          const [minZoom, maxZoom] = parseZooms(flag(args, 'zooms'));
          const style: DronePackStyle = {
            fill: flag(args, 'fill') ?? '#7393F4F1',
            stroke: flag(args, 'stroke') ?? '#FF3FA3B0',
            strokeWidth: 2.5,
          };
          const name = flag(args, 'name') ?? `UOM适飞空域-${new Date().toISOString().slice(0, 10)}`;
          const result = exportDronePack(db, output, {
            name,
            version: flag(args, 'version') ?? new Date().toISOString().slice(0, 10),
            bbox,
            minZoom,
            maxZoom,
            layerId: flag(args, 'layer') ?? 'suitable',
            style,
            overwrite: hasFlag(args, 'overwrite'),
          });
          console.log(JSON.stringify(result, null, 2));
          return 0;
        }
        throw new Error(`未知导出格式：${format}（可选 drone-pack / mbtiles）`);
      } finally {
        try {
          releaseLease(db);
        } catch {
          /* ignore */
        }
        db.close();
      }
    }

    case 'import': {
      const input = resolve(requirePositional(args, 0, 'in.mbtiles'));
      const output = resolve(requirePositional(args, 1, 'out.uomcap'));
      const zoomRaw = flag(args, 'zoom');
      const result = importMbtiles(input, output, {
        zoom: zoomRaw ? Number(zoomRaw) : undefined,
        name: flag(args, 'name'),
        version: flag(args, 'version'),
      });
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }

    case 'web': {
      const dataDir = resolve(flag(args, 'data') ?? process.env.UOMCAP_DATA_DIR ?? 'data');
      const port = Number(flag(args, 'port') ?? process.env.UOMCAP_PORT ?? 4173);
      const shouldOpen =
        !hasFlag(args, 'no-open') &&
        process.env.UOMCAP_NO_OPEN !== '1' &&
        !process.env.UOMCAP_NO_OPEN &&
        Boolean(process.stdout.isTTY);
      let server: Awaited<ReturnType<typeof startWebServer>>;
      try {
        server = await startWebServer({
          port,
          dataDir,
          ...(shouldOpen ? { openBrowser: (url: string) => openBrowser(url) } : {}),
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
          console.error(`端口 ${port} 已被占用，请改用：node src/cli.ts web --port <其他端口>`);
          return 1;
        }
        throw error;
      }
      console.log(`UOM 工作台已启动：${server.url}`);
      console.log(`数据目录：${dataDir}`);
      console.log(shouldOpen ? '已请求系统默认浏览器打开；若未弹出，请手动复制上面的地址。' : '未自动打开浏览器（非交互环境或使用了 --no-open）。');
      console.log('按 Ctrl+C 退出');
      await new Promise<void>((done) => {
        process.once('SIGINT', () => done());
        process.once('SIGTERM', () => done());
      });
      await server.close();
      return 0;
    }

    case 'captcha': {
      const dataDir = resolveDataDir();
      const client = new UomClient();
      const captcha = await requestCaptcha(client);
      mkdirSync(join(dataDir), { recursive: true });
      const file = join(dataDir, 'captcha.jpg');
      const base64 = captcha.image.split(',')[1] ?? '';
      writeFileSync(file, Buffer.from(base64, 'base64'));
      console.log(JSON.stringify({ challengeId: captcha.challengeId, image: file }, null, 2));
      return 0;
    }

    case 'sms': {
      const client = new UomClient();
      const msg = await sendSms(
        client,
        String(flag(args, 'challenge') ?? ''),
        String(flag(args, 'phone') ?? ''),
        String(flag(args, 'captcha') ?? ''),
      );
      console.log(JSON.stringify({ sent: true, message: msg }, null, 2));
      return 0;
    }

    case 'login': {
      const dataDir = resolveDataDir();
      const client = new UomClient();
      const session = await loginWithSms(client, {
        challengeId: String(flag(args, 'challenge') ?? ''),
        phone: String(flag(args, 'phone') ?? ''),
        captcha: String(flag(args, 'captcha') ?? ''),
        smsCode: String(flag(args, 'sms') ?? ''),
      });
      saveSession(join(dataDir, 'auth.json'), session);
      console.log(JSON.stringify({ authenticated: true, authFile: join(dataDir, 'auth.json') }, null, 2));
      return 0;
    }

    case 'whoami': {
      const dataDir = resolveDataDir();
      const authFile = join(dataDir, 'auth.json');
      const session = loadSession(authFile);
      if (!session?.sessionToken) {
        console.log(JSON.stringify({ authenticated: false }, null, 2));
        return 1;
      }
      const client = new UomClient();
      const token = await ensureMapToken(client, session, authFile);
      console.log(
        JSON.stringify(
          { authenticated: true, username: token.username, mapTokenTtlSeconds: token.ttlSeconds, authFile },
          null,
          2,
        ),
      );
      return 0;
    }

    case 'fetch': {
      const dataDir = resolveDataDir();
      const authFile = join(dataDir, 'auth.json');
      const session = loadSession(authFile);
      if (!session?.sessionToken) {
        console.error('未登录：先执行 uomcap captcha / sms / login（见 docs/FETCH.md）');
        return 1;
      }
      const bboxRaw = flag(args, 'bbox');
      if (!bboxRaw) throw new Error('fetch 需要 --bbox minLng,minLat,maxLng,maxLat');
      const bbox = parseBBox(bboxRaw);
      const out = resolve(flag(args, 'out') ?? join(dataDir, 'workspaces', `uom-${new Date().toISOString().slice(0, 10)}.uomcap`));
      const qps = Number(flag(args, 'qps') ?? (hasFlag(args, 'safe') ? 3 : 30));
      const size = Number(flag(args, 'size') ?? 1024);
      const client = new UomClient();
      const logger = new DiagnosticLogger({ dataDir });
      logger.init();
      const jobId = `cli-fetch-${Date.now()}`;
      let lastPrint = 0;
      try {
        logger.info('cli', 'cli.fetch_started', {
          jobId,
          bbox,
          qps,
          size,
          resume: hasFlag(args, 'resume'),
          output: out,
        });
        const result = await crawlToWorkspace({
          client,
          session,
          authFile,
          bbox,
          output: out,
          qps,
          size,
          retries: Number(flag(args, 'retries') ?? 5),
          resume: hasFlag(args, 'resume'),
          name: flag(args, 'name'),
          logger,
          jobId,
          onProgress: (progress) => {
            if (progress.done - lastPrint >= 10 || progress.phase === 'done') {
              lastPrint = progress.done;
              console.error(
                `[fetch] ${progress.done}/${progress.total} roots, ${progress.rootsWithData} 有数据, ${progress.cells} cells, ${progress.actualHttpRequests} HTTP, ${progress.retries} retries`,
              );
            }
          },
        });
        logger.info('cli', 'cli.fetch_completed', {
          jobId,
          result: result.roots > 0 ? 'completed' : 'completed_empty',
          roots: result.roots,
          cells: result.cells,
          requests: result.requests,
          retries: result.retries,
        });
        console.log(JSON.stringify(result, null, 2));
        return 0;
      } finally {
        logger.shutdown();
      }
    }

    case 'selftest': {
      const dir = mkdtempSync(join(tmpdir(), 'uomcap-'));
      try {
        const workspace = join(dir, 'demo.uomcap');
        const pack = join(dir, 'demo.zip');
        const mbtiles = join(dir, 'demo.mbtiles');
        const created = createDemoWorkspace(workspace);
        const parsed = inspectWorkspace(workspace);
        const db = openWorkspace(workspace);
        let exported;
        try {
          exported = exportDronePack(db, pack, {
            name: '自测包',
            version: 'test',
            minZoom: 5,
            maxZoom: 11,
          });
          exportMbtiles(db, mbtiles, { maxZoom: 11 });
        } finally {
          db.close();
        }
        verifyZip(pack);
        const summary = {
          roots: created.roots,
          cells: created.cells,
          tiles: exported.tiles,
          zipBytes: statSync(pack).size,
          mbtilesBytes: statSync(mbtiles).size,
          inspect: { state: parsed.state, gridRoots: parsed.gridRoots },
        };
        if (!exported.tiles || exported.tiles < 1) throw new Error('selftest: no tiles exported');
        console.log(JSON.stringify(summary, null, 2));
        console.log('SELFTEST OK');
        return 0;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    default:
      console.error(`未知命令：${args.command}\n`);
      console.log(HELP);
      return 2;
  }
}

/** 极简 zip 校验：检查 manifest.json 与至少一张瓦片 */
function verifyZip(path: string): void {
  const buf = readFileSync(path);
  const text = buf.toString('latin1');
  if (!text.includes('manifest.json')) throw new Error('selftest: zip missing manifest.json');
  const entries = text.match(/suitable\/\d+\/\d+\/\d+\.png/g) ?? [];
  if (!entries.length) throw new Error('selftest: zip has no tiles');
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
