import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startWebServer } from '../src/web/server.ts'
import { UomClient } from '../src/fetch/upstream.ts'
import { tileRangeForBBox, tileToLngLatBBox } from '../src/core/bbox.ts'
import { startTestUom } from './helpers/test-uom.ts'

interface ApiResponse {
  status: number
  data: any
  headers: Headers
}

class TestClient {
  readonly base: string
  cookie = ''
  csrf = ''

  constructor(base: string) {
    this.base = base
  }

  async start(): Promise<void> {
    const response = await fetch(`${this.base}/api/v1/session`)
    assert.equal(response.status, 200)
    this.csrf = (await response.json()).csrfToken
    const setCookie = response.headers.get('set-cookie') ?? ''
    this.cookie = setCookie.split(';')[0]
    assert.match(this.cookie, /^uomcap_sid=/)
  }

  async call(path: string, options: { method?: string; body?: unknown; csrf?: boolean; origin?: string } = {}): Promise<ApiResponse> {
    const method = options.method ?? 'GET'
    const headers: Record<string, string> = { cookie: this.cookie }
    if (method !== 'GET') {
      if (options.csrf !== false) headers['x-csrf-token'] = this.csrf
      headers.origin = options.origin ?? this.base
      if (options.body !== undefined) headers['content-type'] = 'application/json'
    }
    const response = await fetch(`${this.base}${path}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    })
    const text = await response.text()
    let data: any = text
    try {
      data = JSON.parse(text)
    } catch {
      /* 文件下载返回二进制/文本 */
    }
    return { status: response.status, data, headers: response.headers }
  }

  async ok(path: string, options: { method?: string; body?: unknown } = {}): Promise<any> {
    const response = await this.call(path, options)
    assert.ok(response.status >= 200 && response.status < 300, `${options.method ?? 'GET'} ${path} -> ${response.status}: ${JSON.stringify(response.data).slice(0, 500)}`)
    return response.data
  }
}

async function waitJob(client: TestClient, id: string, statuses: string[], timeoutMs = 30_000): Promise<any> {
  const started = Date.now()
  for (;;) {
    const { job } = await client.ok(`/api/v1/jobs/${id}`)
    if (statuses.includes(job.status)) return job
    if (Date.now() - started > timeoutMs) throw new Error(`job ${id} stuck in ${job.status}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

function oneRootBBox() {
  const tile = tileToLngLatBBox(9, 402, 216)
  const bbox = {
    minLng: tile.minLng + 0.04,
    minLat: tile.minLat + 0.04,
    maxLng: tile.maxLng - 0.04,
    maxLat: tile.maxLat - 0.04,
  }
  const range = tileRangeForBBox(bbox, 9)
  assert.equal((range.maxX - range.minX + 1) * (range.maxY - range.minY + 1), 1)
  return bbox
}

test('本地 Web API：鉴权流程隔离、任务/worker、续存冲突、日志与安全', async () => {
  const mock = await startTestUom()
  const dataDir = mkdtempSync(join(tmpdir(), 'uomcap-server-'))
  const externalDir = mkdtempSync(join(tmpdir(), 'uomcap-output-'))
  const browserOpened: string[] = []
  let server: Awaited<ReturnType<typeof startWebServer>> | null = null
  try {
    server = await startWebServer({
      port: 0,
      dataDir,
      createClient: () => new UomClient({ base: mock.base, timeoutMs: 5000 }),
      openBrowser: (url) => browserOpened.push(url),
      directoryPicker: async () => externalDir,
    })
    assert.deepEqual(browserOpened, [server.url], 'listen 后只调用一次浏览器打开')
    const client = new TestClient(server.url)
    await client.start()

    // 默认关闭不创建日志文件。
    const initialLogging = await client.ok('/api/v1/logging')
    assert.equal(initialLogging.enabled, false)
    assert.equal(existsSync(join(dataDir, 'logs')), false)
    const missingAuth = await client.ok('/api/v1/auth/state')
    assert.equal(missingAuth.authenticated, false)
    assert.equal(missingAuth.sessionStatus, 'missing')
    assert.equal(JSON.stringify(missingAuth).includes('secret'), false)

    const enabled = await client.ok('/api/v1/logging', { method: 'PUT', body: { enabled: true } })
    assert.equal(enabled.enabled, true)
    const workbench = await client.ok('/api/v1/workbench')
    assert.equal(workbench.limits.maxRoots, 4096)
    assert.equal(workbench.limits.maxExpectedWmsRequests, 24576)

    // CSRF / Origin 安全边界。
    const noCsrf = await client.call('/api/v1/logging', { method: 'PUT', body: { enabled: false }, csrf: false })
    assert.equal(noCsrf.status, 403)
    assert.equal(noCsrf.data.error.code, 'CSRF_INVALID')
    const badOrigin = await client.call('/api/v1/logging', { method: 'PUT', body: { enabled: false }, origin: 'https://evil.example' })
    assert.equal(badOrigin.status, 403)
    assert.equal((await client.ok('/api/v1/logging')).enabled, true)

    const phone = '13800138000'
    const flowA = (await client.ok('/api/v1/auth/flows', { method: 'POST', body: {} })).flowId as string
    const capA = await client.ok(`/api/v1/auth/flows/${flowA}/captcha`, { method: 'POST', body: {} })
    assert.match(capA.image, /^data:image\/jpeg;base64,/)
    const uuidA = mock.control.issuedCaptchas.at(-1)
    const flowB = (await client.ok('/api/v1/auth/flows', { method: 'POST', body: {} })).flowId as string
    await client.ok(`/api/v1/auth/flows/${flowB}/captcha`, { method: 'POST', body: {} })
    const uuidB = mock.control.issuedCaptchas.at(-1)
    assert.notEqual(uuidA, uuidB)
    const smsA = await client.ok(`/api/v1/auth/flows/${flowA}/sms`, {
      method: 'POST',
      body: { phone, captcha: 'ABCD' },
    })
    assert.equal(smsA.retryAfter, 60)
    assert.equal(mock.control.smsRequests.at(-1)?.uuid, uuidA, '第二个标签页不能覆盖第一个 flow 的 challenge')
    const cooldown = await client.call(`/api/v1/auth/flows/${flowA}/sms`, {
      method: 'POST',
      body: { phone, captcha: 'ABCD' },
    })
    assert.equal(cooldown.status, 429)
    assert.equal(cooldown.data.error.code, 'SMS_COOLDOWN')
    assert.ok(cooldown.data.error.retryAfter > 0)
    // 换一张图形码不能绕过服务端短信冷却。
    await client.ok(`/api/v1/auth/flows/${flowA}/captcha`, { method: 'POST', body: {} })
    const cooldownAfterRefresh = await client.call(`/api/v1/auth/flows/${flowA}/sms`, {
      method: 'POST',
      body: { phone, captcha: 'ABCD' },
    })
    assert.equal(cooldownAfterRefresh.status, 429)
    assert.equal(cooldownAfterRefresh.data.error.code, 'SMS_COOLDOWN')

    const flowC = (await client.ok('/api/v1/auth/flows', { method: 'POST', body: {} })).flowId as string
    await client.ok(`/api/v1/auth/flows/${flowC}/captcha`, { method: 'POST', body: {} })
    const invalidPhone = await client.call(`/api/v1/auth/flows/${flowC}/sms`, {
      method: 'POST',
      body: { phone: '12345', captcha: 'ABCD' },
    })
    assert.equal(invalidPhone.status, 400)
    assert.equal(invalidPhone.data.error.field, 'phone')
    const wrongCaptcha = await client.call(`/api/v1/auth/flows/${flowC}/sms`, {
      method: 'POST',
      body: { phone, captcha: 'WXYZ' },
    })
    assert.equal(wrongCaptcha.status, 400)
    assert.equal(wrongCaptcha.data.error.code, 'CAPTCHA_INVALID')
    assert.equal(wrongCaptcha.data.error.field, 'captcha')
    const noChallenge = await client.call(`/api/v1/auth/flows/${flowC}/sms`, {
      method: 'POST',
      body: { phone, captcha: 'ABCD' },
    })
    assert.equal(noChallenge.status, 400)
    assert.equal(noChallenge.data.error.code, 'CAPTCHA_REQUIRED')
    await client.ok(`/api/v1/auth/flows/${flowC}/captcha`, { method: 'POST', body: {} })
    await client.ok(`/api/v1/auth/flows/${flowC}/sms`, { method: 'POST', body: { phone, captcha: 'ABCD' } })
    const wrongSms = await client.call(`/api/v1/auth/flows/${flowC}/login`, {
      method: 'POST',
      body: { smsCode: '000000' },
    })
    assert.equal(wrongSms.status, 400)
    assert.equal(wrongSms.data.error.code, 'SMS_CODE_INVALID')
    assert.equal(wrongSms.data.error.field, 'smsCode')

    const login = await client.ok(`/api/v1/auth/flows/${flowC}/login`, {
      method: 'POST',
      body: { smsCode: '864209' },
    })
    assert.equal(login.authenticated, true)
    assert.equal(login.mapAuthorization, 'pending')
    assert.equal(JSON.stringify(login).includes('secret'), false)
    const ready = await client.ok('/api/v1/auth/map-token', { method: 'POST', body: {} })
    assert.equal(ready.mapAuthorization, 'ready')
    assert.equal(ready.username, 'u1')
    assert.equal(JSON.stringify(ready).includes('map-token-secret'), false)
    const probesBefore = mock.counters['/oapi/pub/datang/getTokenV2']
    await client.ok('/api/v1/auth/state?verify=1')
    assert.equal(mock.counters['/oapi/pub/datang/getTokenV2'], probesBefore + 1, '页面入口必须做受控地图 token 探测')
    await client.ok('/api/v1/auth/state')
    assert.equal(mock.counters['/oapi/pub/datang/getTokenV2'], probesBefore + 1, '普通状态轮询不重复探测')
    const persistedAuth = readFileSync(join(dataDir, 'auth.json'), 'utf8')
    assert.match(persistedAuth, /session-token-secret/)
    assert.equal(JSON.stringify(await client.ok('/api/v1/auth/state')).includes('session-token-secret'), false)

    // 服务端范围上限。
    const tooLarge = await client.call('/api/v1/jobs', {
      method: 'POST',
      body: {
        bbox: { minLng: 73, minLat: 18, maxLng: 135, maxLat: 53 },
        output: { format: 'drone-pack', name: '太大', version: 'v1', keepWorkspace: true, zooms: [3, 15] },
      },
    })
    assert.equal(tooLarge.status, 400)
    assert.equal(tooLarge.data.error.code, 'BBOX_TOO_LARGE')
    assert.equal(tooLarge.data.error.field, 'bbox')
    const outsideChina = await client.call('/api/v1/jobs', {
      method: 'POST',
      body: {
        bbox: { minLng: 135.6, minLat: 34.5, maxLng: 136, maxLat: 35 },
        output: { format: 'drone-pack', name: '境外', keepWorkspace: true, zooms: [3, 15] },
      },
    })
    assert.equal(outsideChina.status, 400)
    assert.equal(outsideChina.data.error.code, 'BBOX_OUTSIDE_CHINA')
    assert.equal(outsideChina.data.error.field, 'bbox')

    const bbox = oneRootBBox()
    const baseOutput = { format: 'drone-pack', name: '测试包A', keepWorkspace: true, zooms: [5, 8] }
    mock.control.failWmsNext = 1
    const first = (await client.ok('/api/v1/jobs', {
      method: 'POST',
      body: { bbox, qps: 30, size: 512, retries: 1, output: baseOutput },
    })).job
    const firstDone = await waitJob(client, first.id, ['completed', 'fetch_failed', 'export_failed', 'failed'])
    assert.equal(firstDone.status, 'completed', JSON.stringify(firstDone.error))
    assert.equal(firstDone.fetch.total, 1)
    assert.equal(firstDone.fetch.done, 1)
    assert.equal(firstDone.fetch.rootsWithData, 1)
    assert.equal(firstDone.fetch.actualHttpRequests, 7)
    assert.equal(firstDone.fetch.retries, 1)
    assert.equal(firstDone.fetch.rootAttempts, 2)
    assert.equal(firstDone.outputSpec.format, 'drone-pack')
    assert.match(firstDone.outputSpec.version, /^\d{4}-\d{2}-\d{2}-\d{6}$/)
    assert.equal(firstDone.export.state, 'complete')
    assert.equal(firstDone.export.result.fileName, '测试包A.zip')
    assert.equal(firstDone.export.result.kind, 'drone-pack')
    assert.ok(firstDone.export.result.tiles > 0)
    assert.ok(firstDone.export.result.sha256.length === 64)
    assert.equal(firstDone.export.result.files, firstDone.export.result.tiles + 1)
    assert.ok(existsSync(firstDone.export.result.path))
    assert.equal(existsSync(join(dataDir, 'exports', '测试包A.zip')), true)
    assert.deepEqual(readdirSync(join(dataDir, 'exports')).filter((name) => name.endsWith('.part')), [])
    const download = await fetch(`${server.url}/api/v1/jobs/${first.id}/download`, { headers: { cookie: client.cookie } })
    assert.equal(download.status, 200)
    assert.equal(download.headers.get('content-type'), 'application/zip')
    assert.equal((await download.arrayBuffer()).byteLength, firstDone.export.result.bytes)

    // 自定义目录必须来自服务端选择器；浏览器提交任意路径/不存在的 destinationId 被拒绝。
    const picked = await client.ok('/api/v1/destinations/pick', { method: 'POST', body: {} })
    assert.equal(picked.destination.path, externalDir)
    const invalidDestination = await client.call('/api/v1/jobs', {
      method: 'POST',
      body: { bbox, qps: 30, size: 512, retries: 0, destinationId: externalDir, output: baseOutput },
    })
    assert.equal(invalidDestination.status, 400)
    assert.equal(invalidDestination.data.error.code, 'DESTINATION_NOT_FOUND')
    const second = (await client.ok('/api/v1/jobs', {
      method: 'POST',
      body: { bbox, qps: 30, size: 512, retries: 0, destinationId: picked.destination.id, output: baseOutput },
    })).job
    const secondDone = await waitJob(client, second.id, ['completed', 'export_failed', 'failed'])
    assert.equal(secondDone.status, 'completed', JSON.stringify(secondDone.error))
    assert.equal(secondDone.export.result.path, join(externalDir, '测试包A.zip'))
    assert.ok(existsSync(join(externalDir, '测试包A.zip')))

    // 同名不覆盖；仅保存成品时在校验成功后清理工作文件。
    const third = (await client.ok('/api/v1/jobs', {
      method: 'POST',
      body: {
        bbox,
        qps: 30,
        size: 512,
        retries: 0,
        output: { ...baseOutput, keepWorkspace: false },
      },
    })).job
    const thirdDone = await waitJob(client, third.id, ['completed', 'export_failed', 'failed'])
    assert.equal(thirdDone.status, 'completed', JSON.stringify(thirdDone.error))
    assert.equal(thirdDone.export.result.fileName, '测试包A-2.zip')
    assert.equal(thirdDone.workspaceDeleted, true)
    assert.equal(existsSync(thirdDone.workspacePath), false)
    assert.equal(existsSync(join(dataDir, 'exports', '测试包A.zip')), true, '旧成品不能被重名任务覆盖')
    assert.equal(existsSync(join(dataDir, 'exports', '测试包A-2.zip')), true)

    // 运行中禁止退出；取消后保留状态并可再次进入重试路径。
    const fourth = (await client.ok('/api/v1/jobs', {
      method: 'POST',
      body: {
        bbox,
        qps: 1,
        size: 512,
        retries: 0,
        output: { ...baseOutput, name: '取消测试' },
      },
    })).job
    const logoutConflict = await client.call('/api/v1/auth/logout', { method: 'POST', body: {} })
    assert.equal(logoutConflict.status, 409)
    assert.equal(logoutConflict.data.error.code, 'JOB_RUNNING')
    const cancelResponse = await client.ok(`/api/v1/jobs/${fourth.id}/cancel`, { method: 'POST', body: {} })
    assert.equal(cancelResponse.job.status, 'cancelling')
    const cancelled = await waitJob(client, fourth.id, ['cancelled'], 10_000)
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.error.code, 'JOB_CANCELLED')
    assert.equal(cancelled.error.retryable, true)
    const retryable = await client.ok(`/api/v1/jobs/${fourth.id}/retry`, { method: 'POST', body: {} })
    assert.ok(['queued', 'authorizing', 'fetching'].includes(retryable.job.status))
    const fifthCancelled = await client.ok(`/api/v1/jobs/${fourth.id}/cancel`, { method: 'POST', body: {} })
    assert.equal(fifthCancelled.job.status, 'cancelling')
    await waitJob(client, fourth.id, ['cancelled'], 10_000)

    // 日志包含可追溯的阶段、root 重试与 WMS 组结果，且不包含任何凭据/验证码。
    const logDir = join(dataDir, 'logs')
    const logNames = readdirSync(logDir).filter((name) => name.endsWith('.jsonl'))
    assert.ok(logNames.length >= 1)
    const rawLogs = logNames.map((name) => readFileSync(join(logDir, name), 'utf8')).join('\n')
    for (const secret of [
      phone,
      'ABCD',
      '864209',
      'session-token-secret',
      'map-token-secret',
      'pub-token-secret',
      'ticket-secret',
      'mock-secret-image',
    ]) {
      assert.equal(rawLogs.includes(secret), false, `日志泄露：${secret}`)
    }
    assert.match(rawLogs, /138\*\*\*\*8000/)
    assert.match(rawLogs, /logging\.enabled/)
    assert.match(rawLogs, /auth\.captcha\.failed|auth\.sms\.failed/)
    assert.match(rawLogs, /auth\.login\.failed/)
    assert.match(rawLogs, /map_auth\.get_token_v2\.completed/)
    assert.match(rawLogs, /root\.retry/)
    assert.match(rawLogs, /wms\.group\.failed/)
    assert.match(rawLogs, /wms\.group\.completed/)
    assert.match(rawLogs, /job\.export_verified/)
    assert.match(rawLogs, /job\.cancelled/)
    const jobEvents = await client.ok(`/api/v1/logging/events?jobId=${first.id}&limit=1000`)
    assert.ok(jobEvents.events.some((event: any) => event.scope === 'crawl' && event.event === 'root.completed'))
    assert.ok(jobEvents.events.some((event: any) => event.scope === 'wms' && event.groupIndex === 1))

    // 关闭后不再追加，既有日志仍可查看；对外诊断文本/zip 使用脱敏版本。
    const beforeOffCount = rawLogs.split('\n').filter(Boolean).length
    const disabled = await client.ok('/api/v1/logging', { method: 'PUT', body: { enabled: false } })
    assert.equal(disabled.enabled, false)
    const afterOff = readdirSync(logDir)
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => readFileSync(join(logDir, name), 'utf8'))
      .join('\n')
    assert.equal(afterOff.split('\n').filter(Boolean).length, beforeOffCount + 1)
    await client.ok('/api/v1/logging')
    await client.ok('/api/v1/auth/state')
    const afterReads = readdirSync(logDir)
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => readFileSync(join(logDir, name), 'utf8'))
      .join('\n')
    assert.equal(afterReads.split('\n').filter(Boolean).length, beforeOffCount + 1)
    assert.ok((await client.ok('/api/v1/logging/files')).files.length >= 1)
    const preview = await client.ok(`/api/v1/diagnostics/preview?jobId=${first.id}`)
    assert.ok(preview.events.length > 0)
    assert.equal(preview.text.includes(dataDir), false)
    assert.match(preview.text, /\[DATA_DIR\]|\[HOME\]/)
    const bundle = await client.ok('/api/v1/diagnostics', { method: 'POST', body: { jobId: first.id } })
    assert.ok(bundle.bytes > 0)
    assert.ok(existsSync(bundle.path))
    const bundleDownload = await fetch(`${server.url}${bundle.downloadUrl}`, { headers: { cookie: client.cookie } })
    assert.equal(bundleDownload.status, 200)
    assert.equal(bundleDownload.headers.get('content-type'), 'application/zip')
    const cleared = await client.ok('/api/v1/logging/clear', { method: 'POST', body: {} })
    assert.ok(cleared.removed >= 1)
    assert.equal((await client.ok('/api/v1/logging/files')).files.length, 0)

    const logout = await client.ok('/api/v1/auth/logout', { method: 'POST', body: {} })
    assert.equal(logout.authenticated, false)
    assert.equal(logout.sessionStatus, 'missing')
    assert.equal(existsSync(join(dataDir, 'auth.json')), false)
  } finally {
    if (server) await server.close()
    await mock.close()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(externalDir, { recursive: true, force: true })
  }
})

test('服务在任务运行时关闭：重启后识别 interrupted，保持登录并可继续未完成 root', async () => {
  const mock = await startTestUom()
  const dataDir = mkdtempSync(join(tmpdir(), 'uomcap-restart-'))
  let server: Awaited<ReturnType<typeof startWebServer>> | null = null
  try {
    const createOptions = () => ({
      port: 0,
      dataDir,
      createClient: () => new UomClient({ base: mock.base, timeoutMs: 5000 }),
    })
    server = await startWebServer(createOptions())
    let client = new TestClient(server.url)
    await client.start()
    assert.equal((await client.ok('/api/v1/logging', { method: 'PUT', body: { enabled: true } })).enabled, true)
    const flowId = (await client.ok('/api/v1/auth/flows', { method: 'POST', body: {} })).flowId
    await client.ok(`/api/v1/auth/flows/${flowId}/captcha`, { method: 'POST', body: {} })
    await client.ok(`/api/v1/auth/flows/${flowId}/sms`, {
      method: 'POST',
      body: { phone: '13800138000', captcha: 'ABCD' },
    })
    await client.ok(`/api/v1/auth/flows/${flowId}/login`, { method: 'POST', body: { smsCode: '864209' } })
    await client.ok('/api/v1/auth/map-token', { method: 'POST', body: {} })
    const bbox = oneRootBBox()
    const created = (await client.ok('/api/v1/jobs', {
      method: 'POST',
      body: {
        bbox,
        qps: 1,
        size: 512,
        retries: 0,
        output: { format: 'drone-pack', name: '中断续传测试', version: 'v1', keepWorkspace: true, zooms: [5, 7] },
      },
    })).job
    const started = await waitJob(client, created.id, ['fetching', 'completed'], 5000)
    assert.equal(started.status, 'fetching')
    const workspace = started.workspacePath
    assert.ok(existsSync(workspace))

    await server.close()
    server = null
    const interruptedOnDisk = JSON.parse(readFileSync(join(dataDir, 'jobs', `${created.id}.json`), 'utf8'))
    assert.equal(interruptedOnDisk.status, 'interrupted')
    assert.equal(interruptedOnDisk.error.code, 'JOB_INTERRUPTED')
    assert.equal(interruptedOnDisk.error.retryable, true)

    server = await startWebServer(createOptions())
    client = new TestClient(server.url)
    await client.start()
    const jobs = await client.ok('/api/v1/jobs')
    assert.equal(jobs.jobs[0].id, created.id)
    assert.equal(jobs.jobs[0].status, 'interrupted')
    assert.equal(jobs.jobs[0].error.code, 'JOB_INTERRUPTED')
    assert.equal(jobs.jobs[0].workspaceDeleted, false)

    // 同一 dataDir 的本地凭据在重启后仍需通过受控验证才会进入 ready。
    const auth = await client.ok('/api/v1/auth/state')
    assert.equal(auth.authenticated, true)
    assert.equal(auth.mapAuthorization, 'ready')
    assert.equal(JSON.stringify(auth).includes('map-token-secret'), false)

    const retry = await client.ok(`/api/v1/jobs/${created.id}/retry`, { method: 'POST', body: {} })
    assert.ok(['queued', 'authorizing', 'fetching'].includes(retry.job.status))
    const completed = await waitJob(client, created.id, ['completed', 'fetch_failed', 'export_failed', 'failed'], 20_000)
    assert.equal(completed.status, 'completed', JSON.stringify(completed.error))
    assert.equal(completed.fetch.total, 1)
    assert.equal(completed.fetch.done, 1)
    assert.equal(completed.fetch.rootsWithData, 1)
    assert.equal(completed.export.result.kind, 'drone-pack')
    assert.ok(existsSync(completed.export.result.path))
    assert.equal(completed.attempt, 2)
    const logNames = readdirSync(join(dataDir, 'logs')).filter((name) => name.endsWith('.jsonl'))
    const logText = logNames.map((name) => readFileSync(join(dataDir, 'logs', name), 'utf8')).join('\n')
    assert.match(logText, /job\.interrupted/)
  } finally {
    if (server) await server.close()
    await mock.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
