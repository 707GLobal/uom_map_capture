import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import App from '../App.vue'
import JobPanel from '../components/JobPanel.vue'
import CompletionPanel from '../components/CompletionPanel.vue'
import { app, makeDefaultDraft } from '../store'
import type { AuthState, JobRecord, LoggingState, WorkbenchMeta } from '../types'

const csrfToken = 'test-csrf-token'

const loggingState = (): LoggingState => ({
  enabled: false,
  healthy: true,
  message: null,
  logDir: 'C:\\uomcap-test\\logs',
  rotationBytes: 10 * 1024 * 1024,
  retentionDays: 14,
  recordCount: 0,
  totalBytes: 0,
  files: [],
})

const workbench: WorkbenchMeta = {
  dataDir: 'C:\\uomcap-test',
  workspacesDir: 'C:\\uomcap-test\\workspaces',
  exportsDir: 'C:\\uomcap-test\\exports',
  logDir: 'C:\\uomcap-test\\logs',
  destinations: [
    { id: 'default', name: '默认导出目录', path: 'C:\\uomcap-test\\exports', isDefault: true, addedAt: new Date().toISOString(), available: true },
  ],
  basemaps: {
    defaultProviderId: 'tianditu-vector',
    providers: [
      {
        id: 'tianditu-vector',
        name: '天地图 · 矢量',
        description: '国内官方矢量底图与注记',
        attribution: '© 国家地理信息公共服务平台（天地图）',
        crs: 'CGCS2000',
        minZoom: 1,
        maxZoom: 18,
        requiresKey: true,
        keyConfigured: false,
        available: false,
        unavailableReason: '尚未配置天地图 Key；仍可在无底图上框选',
        layers: [],
      },
      {
        id: 'osm',
        name: 'OpenStreetMap（其他底图）',
        description: '可选回退',
        attribution: '© OpenStreetMap contributors',
        crs: 'WGS84',
        minZoom: 2,
        maxZoom: 19,
        requiresKey: false,
        keyConfigured: true,
        available: true,
        unavailableReason: null,
        layers: [{ id: 'base', urlTemplate: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png' }],
      },
    ],
  },
  limits: {
    minAreaDeg2: 0.000001,
    maxRoots: 1024,
    maxExpectedWmsRequests: 6144,
    maxQps: 30,
    defaultQps: 3,
    defaultSize: 1024,
    defaultRetries: 5,
    defaultZooms: [3, 15],
  },
}

interface FakeState {
  auth: AuthState
  logging: LoggingState
  mapFail: boolean
  smsFailure: boolean
  smsCalls: number
  loginCalls: number
  jobs: JobRecord[]
}

let fake: FakeState

function missingAuth(): AuthState {
  return {
    authenticated: false,
    username: null,
    sessionStatus: 'missing',
    mapAuthorization: 'pending',
    mapAuthorizationError: null,
    mapTokenExpiresAt: null,
    notice: null,
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
}

function errorResponse(code: string, message: string, field?: string, status = 400): Response {
  return json({ ok: false, error: { code, message, ...(field ? { field } : {}), retryable: false } }, status)
}

async function waitFor(check: () => boolean, timeout = 2500): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (check()) return
    if (Date.now() - started > timeout) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 10))
    await nextTick()
  }
}

function installCanvasStubs(): void {
  class FakeResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0) as unknown as number)
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => clearTimeout(handle))
  const context = new Proxy(
    { measureText: () => ({ width: 32 }) } as Record<string, unknown>,
    {
      get(target, key) {
        if (typeof key !== 'string') return Reflect.get(target, key)
        if (key in target) return target[key]
        return () => undefined
      },
      set(target, key, value) {
        if (typeof key !== 'string') return Reflect.set(target, key, value)
        target[String(key)] = value
        return true
      },
    },
  )
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D)
}

beforeEach(() => {
  fake = {
    auth: missingAuth(),
    logging: loggingState(),
    mapFail: false,
    smsFailure: false,
    smsCalls: 0,
    loginCalls: 0,
    jobs: [],
  }
  localStorage.clear()
  Object.assign(app, {
    bootStatus: 'loading',
    bootError: '',
    auth: null,
    logging: null,
    workbench: null,
    basemaps: null,
    jobs: [],
    currentJobId: null,
    step: 1,
    draft: makeDefaultDraft(),
    historyOpen: false,
    diagnosticsOpen: false,
    toasts: [],
    busyLogout: false,
    loggingBusy: false,
  })
  installCanvasStubs()
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const pathname = new URL(raw, 'http://localhost').pathname
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : {}
    if (pathname === '/api/v1/session') {
      return new Response(JSON.stringify({ csrfToken }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': 'uomcap_sid=test-session; Path=/; HttpOnly' },
      })
    }
    if (pathname === '/api/v1/auth/state') return json(fake.auth)
    if (pathname === '/api/v1/logging' && method === 'GET') return json(fake.logging)
    if (pathname === '/api/v1/logging' && method === 'PUT') {
      fake.logging = { ...fake.logging, enabled: Boolean(body.enabled) }
      return json(fake.logging)
    }
    if (pathname === '/api/v1/workbench') return json(workbench)
    if (pathname === '/api/v1/jobs' && method === 'GET') return json({ jobs: fake.jobs })
    if (pathname === '/api/v1/auth/flows' && method === 'POST') return json({ flowId: 'flow-test' }, 201)
    if (pathname === '/api/v1/auth/flows/flow-test/captcha' && method === 'POST') {
      return json({ image: 'data:image/jpeg;base64,/9j/mock', expiresAt: Date.now() + 300_000 })
    }
    if (pathname === '/api/v1/auth/flows/flow-test/sms' && method === 'POST') {
      fake.smsCalls += 1
      if (fake.smsFailure || body.captcha !== 'ABCD') {
        return errorResponse('CAPTCHA_INVALID', '图形验证码不正确，请换一张', 'captcha')
      }
      return json({ message: '短信已发送', retryAfter: 60 })
    }
    if (pathname === '/api/v1/auth/flows/flow-test/login' && method === 'POST') {
      fake.loginCalls += 1
      if (body.smsCode !== '864209') return errorResponse('SMS_CODE_INVALID', '短信验证码不正确或已过期，请检查后重试', 'smsCode')
      fake.auth = {
        authenticated: true,
        username: null,
        sessionStatus: 'valid',
        mapAuthorization: 'pending',
        mapAuthorizationError: null,
        mapTokenExpiresAt: null,
        notice: null,
      }
      return json(fake.auth)
    }
    if (pathname === '/api/v1/auth/map-token' && method === 'POST') {
      if (fake.mapFail) {
        fake.auth = {
          ...fake.auth,
          authenticated: true,
          sessionStatus: 'valid',
          mapAuthorization: 'failed',
          mapAuthorizationError: {
            code: 'MAP_AUTH_FAILED',
            message: '账号已验证，但地图授权未就绪；请重试地图授权',
            retryable: true,
            stage: 'map-auth',
          },
        }
        return errorResponse('MAP_AUTH_FAILED', '账号已验证，但地图授权未就绪；请重试地图授权', undefined, 502)
      }
      fake.auth = {
        authenticated: true,
        username: 'tester',
        sessionStatus: 'valid',
        mapAuthorization: 'ready',
        mapAuthorizationError: null,
        mapTokenExpiresAt: Date.now() + 1_800_000,
        notice: null,
      }
      return json(fake.auth)
    }
    if (pathname === '/api/v1/auth/logout' && method === 'POST') {
      fake.auth = missingAuth()
      return json(fake.auth)
    }
    return json({ ok: true })
  }))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

function mount(component: unknown): ReturnType<typeof createApp> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const vm = createApp(component as never)
  vm.mount(host)
  return vm
}

function setInput(input: HTMLInputElement, value: string, event = 'input'): void {
  input.value = value
  input.dispatchEvent(new Event(event, { bubbles: true }))
}

function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const buttons = [...root.querySelectorAll('button')]
  const button = buttons.find((item) => item.textContent?.replace(/\s+/g, '').includes(text.replace(/\s+/g, '')))
  if (!button) throw new Error(`button not found: ${text}; available: ${buttons.map((item) => item.textContent?.trim()).join(' | ')}`)
  return button
}

describe('独占登录与错误反馈', () => {
  it('未登录只显示登录页，不露出工作台/地图；日志开关在登录前可用', async () => {
    const vm = mount(App)
    await waitFor(() => document.body.textContent?.includes('登录 UOM') === true)
    await waitFor(() => document.querySelector('img[alt="图形验证码"]') !== null)
    expect(document.querySelector('canvas')).toBeNull()
    expect(document.body.textContent).not.toContain('在地图上框选范围')
    expect(document.body.textContent).not.toContain('下一步：选择输出')
    expect(document.body.textContent).not.toContain('开始抓取并生成离线包')
    const toggle = document.querySelector('[role="switch"]') as HTMLButtonElement
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(toggle.textContent).toContain('已关闭')
    toggle.click()
    await waitFor(() => document.querySelector('[role="switch"]')?.getAttribute('aria-checked') === 'true')
    expect(fake.logging.enabled).toBe(true)
    expect(document.body.textContent).toContain('已记录')
    vm.unmount()
  })

  it('图形码失败保留输入；登录后地图授权失败可单独重试，成功才进入工作台', async () => {
    installCanvasStubs()
    fake.smsFailure = true
    fake.mapFail = true
    const vm = mount(App)
    await waitFor(() => document.querySelector('img[alt="图形验证码"]') !== null)
    const phone = document.querySelector('#login-phone') as HTMLInputElement
    const captcha = document.querySelector('#login-captcha') as HTMLInputElement
    setInput(phone, '13800138000')
    phone.dispatchEvent(new FocusEvent('blur'))
    expect(document.body.textContent).not.toContain('请输入有效的 11 位大陆手机号')
    setInput(captcha, 'WXYZ')
    buttonByText(document, '发送短信').click()
    await waitFor(() => document.body.textContent?.includes('图形验证码不正确') === true)
    expect(phone.value).toBe('13800138000')
    expect(captcha.value).toBe('WXYZ')
    expect(document.activeElement).not.toBeNull()

    fake.smsFailure = false
    setInput(captcha, 'ABCD')
    buttonByText(document, '发送短信').click()
    await waitFor(() => [...document.querySelectorAll('button')].some((item) => item.textContent?.includes('秒后可重发')) && document.querySelector('#login-sms') !== null)
    const sms = document.querySelector('#login-sms') as HTMLInputElement
    setInput(sms, '864209')
    buttonByText(document, '登录').click()
    await waitFor(() => document.body.textContent?.includes('账号已验证，还差地图授权') === true)
    expect(fake.loginCalls).toBe(1)
    expect(document.querySelector('#login-phone')).toBeNull()
    expect(document.querySelector('[role="switch"]')).not.toBeNull()
    expect(document.body.textContent).toContain('地图授权')

    fake.mapFail = false
    buttonByText(document, '重试地图授权').click()
    await waitFor(() => document.body.textContent?.includes('在地图上框选范围') === true, 4000)
    expect(document.body.textContent).not.toContain('登录 UOM')
    expect(document.body.textContent).toContain('tester')
    expect(document.body.textContent).toContain('底图不可用')
    expect(document.body.textContent).toContain('记录诊断日志')
    vm.unmount()
  })
})

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    version: 1,
    id: 'job-test-1',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: 'fetching',
    previousStatus: null,
    attempt: 1,
    bbox: { minLng: 112.9, minLat: 28.2, maxLng: 113.0, maxLat: 28.3 },
    qps: 3,
    size: 1024,
    retries: 2,
    outputSpec: { format: 'drone-pack', name: '测试包', version: 'v1', keepWorkspace: true, zooms: [5, 8] },
    destinationId: 'default',
    outputRoot: 'C:\\uomcap-test\\exports',
    workspacePath: 'C:\\uomcap-test\\workspaces\\job-test-1.uomcap',
    workspaceDeleted: false,
    resumedFrom: null,
    fetch: {
      state: 'running',
      done: 1,
      total: 4,
      rootsWithData: 1,
      rootsEmpty: 0,
      cells: 20,
      actualHttpRequests: 9,
      retries: 2,
      rootAttempts: 3,
      updatedAt: Date.now(),
    },
    export: {
      state: 'pending',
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
    ...overrides,
  }
}

describe('阶段面板的诚实状态', () => {
  it('抓取失败显示实际完成比例、HTTP/重试计数和续传按钮，不把进度拉满', async () => {
    const job = makeJob({
      status: 'fetch_failed',
      fetch: { ...makeJob().fetch, state: 'failed', done: 1, total: 4 },
      error: { code: 'UPSTREAM_UNAVAILABLE', message: 'UOM 服务暂不可用 (503)', retryable: true, stage: 'fetch' },
      errorPhase: 'fetch',
    })
    app.currentJobId = job.id
    app.jobs = [job]
    const vm = mount(JobPanel)
    await nextTick()
    const progress = document.querySelector('[role="progressbar"][aria-label="已检查 root 进度"]') as HTMLElement
    expect(progress.getAttribute('aria-valuenow')).toBe('1')
    expect(progress.getAttribute('aria-valuemax')).toBe('4')
    expect(progress.firstElementChild?.getAttribute('style') ?? '').toMatch(/width:\s*25%/)
    expect(document.body.textContent).toContain('抓取未完成')
    expect(document.body.textContent).toContain('实际 HTTP')
    expect(document.body.textContent).toContain('重试')
    expect(document.body.textContent).toContain('重试未完成部分')
    expect(document.body.textContent).not.toContain('100%')
    vm.unmount()
  })

  it('导出失败与抓取失败分离，只提供重新生成', async () => {
    const base = makeJob()
    const job = makeJob({
      status: 'export_failed',
      fetch: { ...base.fetch, state: 'complete', done: 1, total: 1 },
      export: { ...base.export, state: 'failed' },
      error: { code: 'PACK_VERIFY_FAILED', message: '离线包 CRC 校验失败', retryable: true, stage: 'export' },
      errorPhase: 'export',
    })
    app.currentJobId = job.id
    app.jobs = [job]
    const vm = mount(JobPanel)
    await nextTick()
    expect(document.body.textContent).toContain('空域已抓到，但生成离线包失败')
    expect(document.body.textContent).toContain('抓取结果仍保留')
    expect(document.body.textContent).toContain('只重试生成')
    expect(document.body.textContent).not.toContain('重试未完成部分')
    vm.unmount()
  })

  it('完成页有下载、文件夹和“保持登录/退出”两个去向；空结果不显示成功包', async () => {
    const base = makeJob()
    const doneJob = makeJob({
      id: 'job-done-1',
      status: 'completed',
      fetch: { ...base.fetch, state: 'complete', done: 1, total: 1 },
      export: {
        ...base.export,
        state: 'complete',
        result: {
          kind: 'drone-pack',
          path: 'C:\\uomcap-test\\exports\\pack.zip',
          fileName: 'pack.zip',
          bytes: 2048,
          tiles: 12,
          version: 'v1',
          sha256: 'a'.repeat(64),
          files: 13,
        },
      },
    })
    app.currentJobId = doneJob.id
    app.jobs = [doneJob]
    let vm = mount(CompletionPanel)
    await nextTick()
    expect(document.body.textContent).toContain('并通过校验')
    const link = document.querySelector('a[download]') as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe('/api/v1/jobs/job-done-1/download')
    expect(link.textContent).toContain('下载 App 包')
    expect(document.body.textContent).toContain('保持登录（挂起）')
    expect(document.body.textContent).toContain('退出登录')
    buttonByText(document, '怎么在 Drone Scanner 中使用').click()
    await nextTick()
    expect(document.body.textContent).toContain('设置 → 图层设置 → 适飞空域 → 导入')
    buttonByText(document, '保持登录（挂起）').click()
    expect(app.step).toBe(1)
    vm.unmount()

    const emptyJob = makeJob({
      id: 'job-empty-1',
      status: 'completed_empty',
      fetch: { ...base.fetch, state: 'complete', done: 1, total: 1, rootsWithData: 0, rootsEmpty: 1, cells: 0 },
      export: { ...base.export, state: 'empty', result: null },
    })
    app.currentJobId = emptyJob.id
    app.jobs = [emptyJob]
    vm = mount(CompletionPanel)
    await nextTick()
    expect(document.body.textContent).toContain('抓取完成，此范围没有发现可导出的空域数据')
    expect(document.querySelector('a[download]')).toBeNull()
    expect(document.body.textContent).not.toContain('并通过校验')
    expect(document.body.textContent).toContain('已检查 1 / 1 个 root')
    vm.unmount()
  })
})
