import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UomClient } from '../src/fetch/upstream.ts';
import { loginWithSms, requestCaptcha, saveSession, loadSession, sendSms } from '../src/fetch/auth.ts';
import { ensureMapToken } from '../src/fetch/token.ts';
import { crawlToWorkspace } from '../src/fetch/crawl.ts';
import { openWorkspace, inspectWorkspace } from '../src/core/workspace.ts';
import { exportDronePack } from '../src/export/drone-pack.ts';
import { encodePng } from '../src/core/png.ts';

/** 本地 mock 上游：模拟 SSO + WMS，不访问外网 */
function startMock(): Promise<{ base: string; counters: Record<string, number>; close: () => Promise<void> }> {
  const counters: Record<string, number> = {};
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    counters[url.pathname] = (counters[url.pathname] ?? 0) + 1;
    const json = (value: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === '/api/captcha/anon/captchaImage') {
      return json({ code: 0, uuid: 'a'.repeat(32), img: '/9j/mock' });
    }
    if (url.pathname === '/api/home/anon/sendSmsCode') return json({ code: 0, msg: '已发送' });
    if (url.pathname === '/api/home/anon/login') return json({ code: 0, token: 'session-token' });
    if (url.pathname === '/api/nvwa-certification/v1/location/sso') {
      return json({ success: true, data: 'http://mock/spaceIndex?ticket=t1&userName=u1' });
    }
    if (url.pathname === '/oapi/pub/api/sso') return json({ code: 200, data: { code: 0, token: 'pub-token' } });
    if (url.pathname === '/oapi/pub/datang/getTokenV2') {
      return json({ code: 200, data: { clientToken: 'map-token', timeout: '1800' } });
    }
    if (url.pathname === '/map/airspace/wms') {
      const size = Number(url.searchParams.get('width') ?? 512);
      const rgba = new Uint8Array(size * size * 4);
      for (let y = size / 4; y < (size * 3) / 4; y += 1) {
        for (let x = size / 4; x < (size * 3) / 4; x += 1) {
          const i = (y * size + x) * 4;
          rgba[i] = 255;
          rgba[i + 1] = 255;
          rgba[i + 2] = 255;
          rgba[i + 3] = 255;
        }
      }
      const png = encodePng(size, size, rgba);
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(png);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      done({
        base: `http://127.0.0.1:${port}`,
        counters,
        close: () => new Promise((ok) => server.close(() => ok())),
      });
    });
  });
}

test('登录 → 地图 token → WMS 抓取 → App 包（本地 mock，不联网）', async () => {
  const mock = await startMock();
  const dir = mkdtempSync(join(tmpdir(), 'uomcap-fetch-'));
  try {
    const client = new UomClient({ base: mock.base, timeoutMs: 5000 });
    const captcha = await requestCaptcha(client);
    assert.equal(captcha.challengeId, 'a'.repeat(32));
    assert.ok(captcha.image.startsWith('data:image/jpeg;base64,'));
    const msg = await sendSms(client, captcha.challengeId, '13800138000', 'ABCD');
    assert.equal(msg, '已发送');

    const session = await loginWithSms(client, {
      challengeId: captcha.challengeId,
      phone: '13800138000',
      captcha: 'ABCD',
      smsCode: '123456',
    });
    assert.equal(session.sessionToken, 'session-token');

    const authFile = join(dir, 'auth.json');
    saveSession(authFile, session);
    assert.equal(loadSession(authFile)?.sessionToken, 'session-token');

    const token1 = await ensureMapToken(client, session, authFile);
    assert.equal(token1.token, 'map-token');
    assert.equal(token1.ttlSeconds, 1800);
    const token2 = await ensureMapToken(client, session, authFile);
    assert.equal(token2.token, 'map-token');
    assert.equal(mock.counters['/oapi/pub/datang/getTokenV2'], 1, 'token 应复用');

    const output = join(dir, 'crawl.uomcap');
    const result = await crawlToWorkspace({
      client,
      session,
      authFile,
      bbox: { minLng: 112.93, minLat: 28.21, maxLng: 112.95, maxLat: 28.23 },
      output,
      qps: 200,
      size: 512,
    });
    assert.equal(result.total, 1);
    assert.equal(result.roots, 1);
    assert.ok(result.cells > 0);
    assert.equal(mock.counters['/map/airspace/wms'], 6, '6 组省图层');

    const summary = inspectWorkspace(output);
    assert.equal(summary.state, 'completed');
    assert.equal(summary.metadata['uomcap:source'], 'uom-wms');
    assert.ok(statSync(output).size > 0);

    const db = openWorkspace(output);
    try {
      const pack = join(dir, 'pack.zip');
      const exported = exportDronePack(db, pack, { name: 'mock', version: 't', minZoom: 5, maxZoom: 8 });
      assert.ok(exported.tiles > 0);
    } finally {
      db.close();
    }
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
