/**
 * 本地 mock 上游（仅用于开发自测，不访问外网）。
 * 用法：node test/mock-uom.ts [port]
 */
import { createServer } from 'node:http';
import { encodePng } from '../src/core/png.ts';

const port = Number(process.argv[2] ?? 4199);
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const json = (value: unknown) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  if (url.pathname === '/api/captcha/anon/captchaImage') return json({ code: 0, uuid: 'a'.repeat(32), img: '/9j/mock' });
  if (url.pathname === '/api/home/anon/sendSmsCode') return json({ code: 0, msg: '已发送' });
  if (url.pathname === '/api/home/anon/login') return json({ code: 0, token: 'session-token' });
  if (url.pathname === '/api/nvwa-certification/v1/location/sso') {
    return json({ success: true, data: 'http://mock/spaceIndex?ticket=t1&userName=u1' });
  }
  if (url.pathname === '/oapi/pub/api/sso') return json({ code: 200, data: { code: 0, token: 'pub-token' } });
  if (url.pathname === '/oapi/pub/datang/getTokenV2') return json({ code: 200, data: { clientToken: 'map-token', timeout: '1800' } });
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
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(encodePng(size, size, rgba));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, '127.0.0.1', () => console.log(`mock UOM on http://127.0.0.1:${port}`));
