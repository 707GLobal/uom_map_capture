/**
 * 测试用本地 UOM mock：可控制 WMS 延迟、临时失败、空结果，并记录请求元数据。
 * 不访问外网；所有 token 都用带 secret 的固定样例以便扫描日志泄露。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { encodePng } from '../../src/core/png.ts'

export interface TestUomControl {
  failWmsNext: number
  wmsDelayMs: number
  emptyWms: boolean
  issuedCaptchas: string[]
  smsRequests: { uuid: string; icode: string }[]
}

export interface TestUom {
  base: string
  counters: Record<string, number>
  control: TestUomControl
  close: () => Promise<void>
}

export async function startTestUom(): Promise<TestUom> {
  const counters: Record<string, number> = {}
  const control: TestUomControl = {
    failWmsNext: 0,
    wmsDelayMs: 0,
    emptyWms: false,
    issuedCaptchas: [],
    smsRequests: [],
  }
  let captchaSeq = 0
  const validCaptcha = 'ABCD'
  const validSms = '864209'
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    counters[url.pathname] = (counters[url.pathname] ?? 0) + 1
    const json = (value: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    const raw = async (): Promise<Record<string, string>> => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, string>
      } catch {
        return {}
      }
    }
    if (url.pathname === '/api/captcha/anon/captchaImage') {
      captchaSeq += 1
      const uuid = `challenge-${captchaSeq}-secret`
      control.issuedCaptchas.push(uuid)
      return json({ code: 0, uuid, img: '/9j/mock-secret-image' })
    }
    if (url.pathname === '/api/home/anon/sendSmsCode') {
      const body = await raw()
      control.smsRequests.push({ uuid: String(body.uuid ?? ''), icode: String(body.icode ?? '') })
      if (body.icode !== validCaptcha) return json({ code: 1, msg: '图形验证码不正确' })
      return json({ code: 0, msg: '已发送' })
    }
    if (url.pathname === '/api/home/anon/login') {
      const body = await raw()
      if (body.dcode !== validSms) return json({ code: 1, msg: '短信验证码错误' })
      if (body.tcode !== validCaptcha) return json({ code: 1, msg: '图形验证码失效' })
      return json({ code: 0, token: 'session-token-secret' })
    }
    if (url.pathname === '/api/nvwa-certification/v1/location/sso') {
      await raw()
      return json({
        success: true,
        data: 'http://mock/spaceIndex?ticket=ticket-secret&userName=u1',
      })
    }
    if (url.pathname === '/oapi/pub/api/sso') {
      await raw()
      return json({ code: 200, data: { code: 0, token: 'pub-token-secret' } })
    }
    if (url.pathname === '/oapi/pub/datang/getTokenV2') {
      return json({ code: 200, data: { clientToken: 'map-token-secret', timeout: '1800' } })
    }
    if (url.pathname === '/map/airspace/wms') {
      if (control.wmsDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, control.wmsDelayMs))
      if (control.failWmsNext > 0) {
        control.failWmsNext -= 1
        res.writeHead(503, { 'content-type': 'text/plain' })
        res.end('temporary failure')
        return
      }
      const size = Number(url.searchParams.get('width') ?? 512)
      const rgba = new Uint8Array(size * size * 4)
      if (!control.emptyWms) {
        for (let y = size / 4; y < (size * 3) / 4; y += 1) {
          for (let x = size / 4; x < (size * 3) / 4; x += 1) {
            const i = (y * size + x) * 4
            rgba[i] = 255
            rgba[i + 1] = 255
            rgba[i + 2] = 255
            rgba[i + 3] = 255
          }
        }
      }
      const png = encodePng(size, size, rgba)
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(png)
      return
    }
    res.writeHead(404)
    res.end()
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      resolve({
        base: `http://127.0.0.1:${port}`,
        counters,
        control,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}
