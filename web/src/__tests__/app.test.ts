import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import App from '../App.vue'
import JobPanel from '../components/JobPanel.vue'
import CompletionPanel from '../components/CompletionPanel.vue'
import RangePanel from '../components/RangePanel.vue'
import OutputPanel from '../components/OutputPanel.vue'
import HistoryDrawer from '../components/HistoryDrawer.vue'
import DiagnosticsDrawer from '../components/DiagnosticsDrawer.vue'
import ThemeToggle from '../components/ThemeToggle.vue'
import { app, makeDefaultDraft } from '../store'
import { defaultPackName } from '../util'
import { TILE_SIZE, tileScreenSizeAtZoom } from '../geo'
import { initTheme, themeState } from '../theme'
import type { AuthState, JobRecord, LogEvent, LoggingState, WorkbenchMeta } from '../types'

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
  updatedAt: null,
  currentFile: null,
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
    maxRoots: 4096,
    maxExpectedWmsRequests: 24576,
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
  events: LogEvent[]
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
    events: [],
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
  localStorage.removeItem('uomcap.theme')
  initTheme()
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
    if (pathname === '/api/v1/logging/events') return json({ events: fake.events })
    if (pathname === '/api/v1/logging' && method === 'PUT') {
      fake.logging = {
        ...fake.logging,
        enabled: Boolean(body.enabled),
        updatedAt: body.enabled ? new Date().toISOString() : null,
        currentFile: body.enabled ? 'uom-test.jsonl' : null,
      }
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
  for (const vm of mountedApps) {
    try { vm.unmount() } catch { /* 已卸载 */ }
  }
  mountedApps.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  localStorage.clear()
  initTheme()
})

const mountedApps = new Set<ReturnType<typeof createApp>>()

function mount(component: unknown): ReturnType<typeof createApp> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const vm = createApp(component as never)
  mountedApps.add(vm)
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
    expect(document.querySelector('label[for="login-captcha"]')?.textContent).toContain('（不区分大小写）')
    const toggle = document.querySelector('[role="switch"]') as HTMLButtonElement
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(toggle.textContent).toContain('已关闭')
    toggle.click()
    await waitFor(() => document.querySelector('[role="switch"]')?.getAttribute('aria-checked') === 'true')
    expect(fake.logging.enabled).toBe(true)
    expect(document.body.textContent).toContain('已记录')
    vm.unmount()
  })

  it('登录前也能打开日志与诊断，入口和记录开关放在同一组', async () => {
    const vm = mount(App)
    await waitFor(() => document.querySelector('img[alt="图形验证码"]') !== null)
    const group = document.querySelector('[role="group"][aria-label="日志记录与诊断"]') as HTMLElement
    expect(group).not.toBeNull()
    expect(group.querySelector('[role="switch"]')).not.toBeNull()
    const button = group.querySelector('button[aria-label="日志与诊断"]') as HTMLButtonElement
    expect(button).not.toBeNull()
    button.click()
    await waitFor(() => document.querySelector('[role="dialog"][aria-labelledby="diagnostics-title"]') !== null)
    expect(document.body.textContent).toContain('日志与诊断')
    expect(document.body.textContent).toContain('诊断与分享')
    vm.unmount()
  })

  it('登录过期提示在重新发送短信后不再出现', async () => {
    fake.auth = { ...missingAuth(), sessionStatus: 'expired', notice: 'SESSION_EXPIRED' }
    const vm = mount(App)
    await waitFor(() => document.querySelector('img[alt="图形验证码"]') !== null)
    expect(document.body.textContent).toContain('登录已过期，请重新登录')
    setInput(document.querySelector('#login-phone') as HTMLInputElement, '13800138000')
    setInput(document.querySelector('#login-captcha') as HTMLInputElement, 'ABCD')
    buttonByText(document, '发送短信').click()
    await waitFor(() => document.body.textContent?.includes('短信已发送') === true)
    expect(document.body.textContent).not.toContain('登录已过期，请重新登录')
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
    await waitFor(() => document.querySelector('#range-title')?.textContent === '框选范围', 4000)
    expect(document.body.textContent).not.toContain('登录 UOM')
    expect(document.body.textContent).toContain('tester')
    expect(document.body.textContent).toContain('任务记录')
    expect(document.body.textContent).not.toContain('未处理')
    await waitFor(() => document.body.textContent?.includes('底图不可用') === true)
    expect(document.body.textContent).toContain('记录原始日志')
    const panButton = buttonByText(document, '平移')
    expect(panButton.getAttribute('aria-pressed')).toBe('true')
    const mapCanvas = document.querySelector('canvas') as HTMLCanvasElement
    const centerBefore = [...app.draft.view.center]
    const pointer = (type: string, x: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: 100, button: 0 })
      Object.defineProperty(event, 'pointerId', { value: 1 })
      mapCanvas.dispatchEvent(event)
    }
    pointer('pointerdown', 100)
    pointer('pointermove', 160)
    pointer('pointerup', 160)
    expect(app.draft.view.center[0]).not.toBe(centerBefore[0])
    expect(app.draft.view.center[1]).toBeCloseTo(centerBefore[1], 6)
    expect(app.draft.bbox).toBeNull()
    app.draft.view.center = [104.2, 35.9]
    app.draft.view.zoom = 4.2
    await nextTick()
    const wheel = new MouseEvent('wheel', { bubbles: true, cancelable: true, clientX: 0.5, clientY: 0.5 })
    Object.defineProperty(wheel, 'deltaY', { value: -200 })
    mapCanvas.dispatchEvent(wheel)
    expect(app.draft.view.zoom).toBe(4.2)
    await new Promise((resolve) => setTimeout(resolve, 260))
    await nextTick()
    expect(app.draft.view.zoom).toBeGreaterThan(5)
    expect(app.draft.view.center[0]).toBeCloseTo(104.2, 4)
    expect(app.draft.view.center[1]).toBeCloseTo(35.9, 4)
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
    expect(document.body.textContent).toContain('HTTP 请求')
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
    expect(document.body.textContent).toContain('生成离线包失败')
    expect(document.body.textContent).toContain('离线包 CRC 校验失败')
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
    expect(document.body.textContent).toContain('离线包已生成')
    expect(document.body.textContent).toContain('校验通过')
    expect(document.body.textContent).not.toContain('版本 v1')
    const link = document.querySelector('a[download]') as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe('/api/v1/jobs/job-done-1/download')
    expect(link.textContent).toContain('下载 App 包')
    expect(document.body.textContent).toContain('保持登录（挂起）')
    expect(document.body.textContent).toContain('退出登录')
    const guideButton = document.querySelector('button[aria-controls="import-guide"]') as HTMLButtonElement
    expect(guideButton.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('#import-guide')?.classList.contains('is-open')).toBe(false)
    guideButton.click()
    await nextTick()
    expect(guideButton.getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelector('#import-guide')?.classList.contains('is-open')).toBe(true)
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
    expect(document.body.textContent).toContain('未发现可导出的空域数据')
    expect(document.querySelector('a[download]')).toBeNull()
    expect(document.body.textContent).not.toContain('校验通过')
    expect(document.body.textContent).toContain('已检查 Root')
    expect(document.body.textContent).toContain('1 / 1')
    vm.unmount()
  })
})

describe('范围提示、展开控件与命名', () => {
  it('默认成品名包含本地日期与时分秒', () => {
    expect(defaultPackName(new Date(2026, 11, 26, 9, 8, 7))).toBe('UOM适飞空域-2026-12-26-090807')
    const draft = makeDefaultDraft()
    expect(draft.view.center).toEqual([104.2, 35.9])
    expect(draft.view.zoom).toBe(4.2)
  })

  it('瓦片屏幕尺寸在整数级别切换前后保持连续', () => {
    for (const zoom of [4.2, 4.49, 4.51, 5.2, 5.49, 5.51, 8.3]) {
      const tileZ = Math.round(zoom)
      const tileScreen = tileScreenSizeAtZoom(zoom, tileZ)
      // 2^tileZ 个瓦片在当前 zoom 下的总宽度，必须等于整个世界宽度 256 * 2^zoom。
      expect(tileScreen * 2 ** tileZ).toBeCloseTo(TILE_SIZE * 2 ** zoom, 6)
    }
    const beforeSwitch = tileScreenSizeAtZoom(4.499, 4) * 2 ** 4
    const afterSwitch = tileScreenSizeAtZoom(4.501, 5) * 2 ** 5
    expect(afterSwitch / beforeSwitch).toBeCloseTo(2 ** 0.002, 8)
  })

  it('第一步超大范围只提示，不阻止下一步；开始任务时才硬性限制', async () => {
    app.workbench = workbench
    app.draft.bbox = { minLng: 73, minLat: 18, maxLng: 135.5, maxLat: 54.5 }
    const vm = mount(RangePanel)
    await nextTick()
    expect(document.body.textContent).toContain('超过单任务上限 4096 个')
    const next = buttonByText(document, '下一步 · 选择输出')
    expect(next.disabled).toBe(false)
    next.click()
    await nextTick()
    expect(app.step).toBe(2)
    vm.unmount()

    const outputVm = mount(OutputPanel)
    await nextTick()
    expect(document.body.textContent).toContain('超过单任务 4096 个上限')
    expect(buttonByText(document, '开始任务').disabled).toBe(true)
    expect(document.body.textContent).not.toContain('将抓取所选范围')
    outputVm.unmount()
  })

  it('框选范围限制在中国境内', async () => {
    app.workbench = workbench
    app.draft.bbox = { minLng: 135.6, minLat: 34.5, maxLng: 136, maxLat: 35 }
    const vm = mount(RangePanel)
    await nextTick()
    expect(document.body.textContent).toContain('仅支持中国境内范围')
    expect(buttonByText(document, '下一步 · 选择输出').disabled).toBe(true)
    vm.unmount()
  })

  it('折叠面板使用常见下拉箭头、平滑高度过渡，并提供高级参数说明', async () => {
    app.workbench = workbench
    app.draft.bbox = { minLng: 112.90, minLat: 28.19, maxLng: 112.98, maxLat: 28.27 }
    const vm = mount(OutputPanel)
    await nextTick()
    const trigger = document.querySelector('button[aria-controls="advanced-settings"]') as HTMLButtonElement
    const panel = document.querySelector('#advanced-settings') as HTMLElement
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect([...trigger.querySelectorAll('path')].map((path) => path.getAttribute('d'))).toContain('m5 9 7 7 7-7')
    expect(panel.classList.contains('is-open')).toBe(false)
    expect(panel.style.height).toBe('0px')
    trigger.click()
    await waitFor(() => panel.style.height === 'auto')
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(panel.classList.contains('is-open')).toBe(true)
    expect(document.body.textContent).toContain('每秒请求数')
    expect(document.body.textContent).toContain('失败后重试轮数')
    expect(document.body.textContent).toContain('单张瓦片边长')
    expect(document.body.textContent).toContain('Zoom 为导出瓦片级别范围')
    expect(document.body.textContent).not.toContain('版本号')
    trigger.click()
    await waitFor(() => panel.style.height === '0px')
    expect(panel.classList.contains('is-open')).toBe(false)
    vm.unmount()
  })

  it('任务记录与日志诊断从左侧滑出', async () => {
    app.historyOpen = true
    let vm = mount(HistoryDrawer)
    await nextTick()
    let dialog = document.querySelector('[role="dialog"]') as HTMLElement
    expect(dialog.className).toContain('justify-start')
    expect(dialog.querySelector('aside')?.classList.contains('drawer-panel')).toBe(true)
    expect(dialog.querySelector('aside')?.className).toContain('border-r')
    vm.unmount()
    document.body.innerHTML = ''

    const enabledState = {
      ...loggingState(),
      enabled: true,
      updatedAt: new Date().toISOString(),
      currentFile: 'uom-test.jsonl',
      files: [{ name: 'uom-test.jsonl', bytes: 2048, mtimeMs: Date.now(), active: true }],
    }
    fake.logging = enabledState
    app.logging = enabledState
    app.diagnosticsOpen = false
    vm = mount(DiagnosticsDrawer)
    await nextTick()
    app.diagnosticsOpen = true
    await waitFor(() => document.body.textContent?.includes('uom-test.jsonl') === true)
    dialog = document.querySelector('[role="dialog"]') as HTMLElement
    expect(dialog.className).toContain('justify-start')
    expect(dialog.querySelector('aside')?.classList.contains('drawer-panel')).toBe(true)
    expect(dialog.querySelector('aside')?.className).toContain('border-r')
    expect(document.body.textContent).not.toContain('仅保存在本机供复盘分析')
    expect(document.body.textContent).toContain('记录中')
    expect(document.body.textContent).toContain('uom-test.jsonl')
    expect(document.body.textContent).toContain('脱敏副本，用于反馈问题')
    expect(document.body.textContent).toContain('直接读取原始日志')
    const eventsTrigger = document.querySelector('button[aria-controls="diagnostics-events"]') as HTMLButtonElement
    const eventsPanel = document.querySelector('#diagnostics-events') as HTMLElement
    expect(eventsTrigger.getAttribute('aria-expanded')).toBe('false')
    expect(eventsPanel.classList.contains('is-open')).toBe(false)
    eventsTrigger.click()
    await nextTick()
    expect(eventsTrigger.getAttribute('aria-expanded')).toBe('true')
    expect(eventsPanel.classList.contains('is-open')).toBe(true)
    const filesTrigger = document.querySelector('button[aria-controls="diagnostics-files"]') as HTMLButtonElement
    const filesPanel = document.querySelector('#diagnostics-files') as HTMLElement
    expect(filesTrigger.getAttribute('aria-expanded')).toBe('false')
    expect(filesPanel.classList.contains('is-open')).toBe(false)
    expect(filesTrigger.querySelector('path')?.getAttribute('d')).toBe('m5 9 7 7 7-7')
    expect(document.body.textContent).toContain('1 个')
    filesTrigger.click()
    await waitFor(() => filesPanel.style.height === 'auto')
    expect(filesTrigger.getAttribute('aria-expanded')).toBe('true')
    expect(filesPanel.classList.contains('is-open')).toBe(true)
    expect(filesPanel.textContent).toContain('uom-test.jsonl')
    vm.unmount()
  })

  it('主题默认跟随系统，手动切换后持久化', async () => {
    const original = window.matchMedia
    const stub = (query: string): MediaQueryList => ({
      matches: query.includes('prefers-color-scheme: dark'),
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => true,
    })
    try {
      window.matchMedia = vi.fn(stub) as unknown as typeof window.matchMedia
      localStorage.removeItem('uomcap.theme')
      initTheme()
      expect(themeState.resolved).toBe('dark')
      expect(document.documentElement.dataset.theme).toBe('dark')
      const vm = mount(ThemeToggle)
      await nextTick()
      const button = document.querySelector('button[aria-label="切换到日间模式"]') as HTMLButtonElement
      expect(button).not.toBeNull()
      button.click()
      await nextTick()
      expect(themeState.resolved).toBe('light')
      expect(document.documentElement.dataset.theme).toBe('light')
      expect(localStorage.getItem('uomcap.theme')).toBe('light')
      expect(document.querySelector('button[aria-label="切换到夜间模式"]')).not.toBeNull()
      vm.unmount()
      initTheme()
      expect(themeState.resolved).toBe('light')
    } finally {
      window.matchMedia = original
      localStorage.removeItem('uomcap.theme')
      initTheme()
    }
  })

  it('日志刷新保留已展开事件的节点，清理入口会自动展开原始日志列表', async () => {
    const baseEvent: LogEvent = {
      ts: '2026-12-27T04:00:00.000Z',
      schemaVersion: 1,
      level: 'INFO',
      runId: 'run-test',
      flowId: null,
      jobId: 'job-a',
      scope: 'crawl',
      event: 'root.started',
      result: 'started',
      errorCode: null,
      elapsedMs: 12,
    }
    const first = { ...baseEvent }
    fake.events = [first]
    const enabledState = {
      ...loggingState(),
      enabled: true,
      updatedAt: new Date().toISOString(),
      currentFile: 'uom-test.jsonl',
      files: [{ name: 'uom-test.jsonl', bytes: 2048, mtimeMs: Date.now(), active: true }],
    }
    fake.logging = enabledState
    app.logging = enabledState
    app.diagnosticsOpen = false
    const vm = mount(DiagnosticsDrawer)
    await nextTick()
    app.diagnosticsOpen = true
    await waitFor(() => document.body.textContent?.includes('root.started') === true)

    const eventsTrigger = document.querySelector('button[aria-controls="diagnostics-events"]') as HTMLButtonElement
    eventsTrigger.click()
    await waitFor(() => document.querySelector('#diagnostics-events')?.classList.contains('is-open') === true)
    const article = document.querySelector('article') as HTMLElement
    expect(article.textContent).toContain('root.started')
    const details = buttonByText(article, '详情')
    details.click()
    await waitFor(() => details.getAttribute('aria-expanded') === 'true')

    fake.events = [first, { ...baseEvent, ts: '2026-12-27T04:00:01.000Z', scope: 'job', event: 'job.created', result: 'created', elapsedMs: null }]
    buttonByText(document, '刷新').click()
    await waitFor(() => document.querySelectorAll('article').length === 2)
    const articles = [...document.querySelectorAll('article')]
    expect(articles[1]).toBe(article)
    expect(buttonByText(article, '详情').getAttribute('aria-expanded')).toBe('true')

    const filesTrigger = document.querySelector('button[aria-controls="diagnostics-files"]') as HTMLButtonElement
    expect(filesTrigger.getAttribute('aria-expanded')).toBe('false')
    buttonByText(document, '清理日志').click()
    await waitFor(() => filesTrigger.getAttribute('aria-expanded') === 'true')
    expect(document.querySelector('#diagnostics-files')?.classList.contains('is-open')).toBe(true)
    expect(document.body.textContent).toContain('确认清理全部 1 个日志文件')
    vm.unmount()
  })
})
