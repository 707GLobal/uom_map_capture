/**
 * 测试用本地 UOM mock：可控制 WMS 延迟、临时失败、空结果，并记录请求元数据。
 * 不访问外网；所有 token 都用带 secret 的固定样例以便扫描日志泄露。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { encodePng } from '../../src/core/png.ts'
import { LAYER_GROUPS } from '../../src/fetch/wms.ts'
import { encodePackedPng } from './png-fixtures.ts'

export interface TestUomControl {
  failWmsNext: number
  wmsDelayMs: number
  emptyWms: boolean
  /** 这些组号（从 0 开始）返回 UOM 真实的 1-bit 调色板空白 PNG；其余组正常返回 RGBA8 数据。 */
  blankWmsGroups: number[]
  /** 所有 WMS 响应返回不是 PNG 的字节，用于验证本地解码失败的不可重试分类。 */
  invalidPng: boolean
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
    blankWmsGroups: [],
    invalidPng: false,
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
      if (control.invalidPng) {
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(Buffer.from('this is not a png'))
        return
      }
      const size = Number(url.searchParams.get('width') ?? 512)
      const firstLayerCode = (url.searchParams.get('layers') ?? '').split(',')[0].replace('QGSFKYFW:sf', '')
      const groupIndex = LAYER_GROUPS.findIndex((codes) => codes.includes(firstLayerCode))
      if (control.emptyWms || control.blankWmsGroups.includes(groupIndex)) {
        // 真实 UOM 对空白图层组返回 1-bit 调色板 PNG（PLTE 2 项 + tRNS 全 0），不是 RGBA8。
        const png = encodePackedPng({
          width: size,
          height: size,
          bitDepth: 1,
          colorType: 3,
          palette: [
            [0, 0, 0],
            [255, 255, 255],
          ],
          alpha: [0, 0],
          pixels: new Uint8Array(size * size),
        })
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(png)
        return
      }
      const rgba = new Uint8Array(size * size * 4)
      for (let y = size / 4; y < (size * 3) / 4; y += 1) {
        for (let x = size / 4; x < (size * 3) / 4; x += 1) {
          const i = (y * size + x) * 4
          rgba[i] = 255
          rgba[i + 1] = 255
          rgba[i + 2] = 255
          rgba[i + 3] = 255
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
