import { reactive } from 'vue'
import { api, ApiError } from './api'
import { CHINA_BOUNDS, MIN_MAP_ZOOM, clamp, isBBoxWithinChina } from './geo'
import type {
  AuthState,
  BasemapCatalog,
  BBox,
  DraftState,
  JobRecord,
  LoggingState,
  WorkbenchMeta,
} from './types'
import { defaultPackName, isRunningStatus } from './util'

const DRAFT_KEY = 'uomcap.draft.v2'

export interface Toast {
  id: number
  message: string
  kind: 'info' | 'success' | 'error' | 'warning'
}

export function makeDefaultDraft(): DraftState {
  return {
    bbox: null,
    view: { center: [104.2, 35.9], zoom: 4.2 },
    providerId: 'tianditu-vector',
    format: 'drone-pack',
    name: defaultPackName(),
    keepWorkspace: true,
    destinationId: 'default',
    zooms: [3, 15],
    qps: 3,
    size: 1024,
    retries: 5,
  }
}

function loadDraft(): DraftState {
  const base = makeDefaultDraft()
  try {
    const raw = localStorage.getItem(DRAFT_KEY)
    if (!raw) return base
    const parsed = JSON.parse(raw) as Partial<DraftState>
    const draft: DraftState = { ...base, ...parsed }
    if (!draft.name || /^UOM适飞空域-\d{4}-\d{2}-\d{2}$/.test(draft.name)) draft.name = base.name
    if (draft.view && Array.isArray(draft.view.center) && draft.view.center.length === 2) {
      const [lng, lat] = draft.view.center.map(Number)
      if (Number.isFinite(lng) && Number.isFinite(lat)) {
        draft.view.center = [
          clamp(lng, CHINA_BOUNDS.minLng, CHINA_BOUNDS.maxLng),
          clamp(lat, CHINA_BOUNDS.minLat, CHINA_BOUNDS.maxLat),
        ]
      } else {
        draft.view.center = [...base.view.center]
      }
    } else {
      draft.view = { ...base.view }
    }
    draft.view.zoom = Math.min(18, Math.max(MIN_MAP_ZOOM, Number(draft.view.zoom) || base.view.zoom))
    if (draft.bbox) {
      const values = [draft.bbox.minLng, draft.bbox.minLat, draft.bbox.maxLng, draft.bbox.maxLat].map(Number)
      if (values.every(Number.isFinite) && values[0] < values[2] && values[1] < values[3] && isBBoxWithinChina({ minLng: values[0], minLat: values[1], maxLng: values[2], maxLat: values[3] })) {
        draft.bbox = { minLng: values[0], minLat: values[1], maxLng: values[2], maxLat: values[3] }
      } else {
        draft.bbox = null
      }
    }
    if (!['drone-pack', 'mbtiles', 'workspace-only'].includes(draft.format)) draft.format = base.format
    if (!Array.isArray(draft.zooms) || draft.zooms.length !== 2) draft.zooms = base.zooms
    draft.zooms = [Number(draft.zooms[0]), Number(draft.zooms[1])] as [number, number]
    draft.qps = Number(draft.qps) || base.qps
    draft.size = [512, 1024, 2048].includes(Number(draft.size)) ? Number(draft.size) : base.size
    draft.retries = Number.isInteger(Number(draft.retries)) ? Number(draft.retries) : base.retries
    draft.keepWorkspace = draft.format === 'workspace-only' ? true : draft.keepWorkspace !== false
    return draft
  } catch {
    return base
  }
}

export const app = reactive({
  bootStatus: 'loading' as 'loading' | 'ready' | 'fatal',
  bootError: '',
  auth: null as AuthState | null,
  logging: null as LoggingState | null,
  workbench: null as WorkbenchMeta | null,
  basemaps: null as BasemapCatalog | null,
  jobs: [] as JobRecord[],
  currentJobId: null as string | null,
  step: 1 as 1 | 2 | 3 | 4,
  draft: loadDraft(),
  historyOpen: false,
  diagnosticsOpen: false,
  toasts: [] as Toast[],
  busyLogout: false,
  loggingBusy: false,
})

let toastSeq = 0
export function notify(message: string, kind: Toast['kind'] = 'info', timeout = 4500): void {
  const id = ++toastSeq
  app.toasts.push({ id, message, kind })
  window.setTimeout(() => {
    const index = app.toasts.findIndex((item) => item.id === id)
    if (index >= 0) app.toasts.splice(index, 1)
  }, timeout)
}

export function dismissToast(id: number): void {
  const index = app.toasts.findIndex((item) => item.id === id)
  if (index >= 0) app.toasts.splice(index, 1)
}

export function saveDraft(): void {
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(app.draft))
  } catch {
    /* 浏览器禁用本地存储时不影响当前操作 */
  }
}

export function resetDraft(): void {
  app.draft = makeDefaultDraft()
  app.currentJobId = null
  app.step = 1
  try {
    localStorage.removeItem(DRAFT_KEY)
  } catch { /* ignore */ }
}

export async function currentJob(): Promise<JobRecord | null> {
  if (!app.currentJobId) return null
  return app.jobs.find((job) => job.id === app.currentJobId) ?? null
}

export function currentJobSync(): JobRecord | null {
  return app.currentJobId ? app.jobs.find((job) => job.id === app.currentJobId) ?? null : null
}

function upsertJob(job: JobRecord): void {
  const index = app.jobs.findIndex((item) => item.id === job.id)
  if (index >= 0) app.jobs.splice(index, 1, job)
  else app.jobs.unshift(job)
  app.jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export async function bootstrap(): Promise<void> {
  app.bootStatus = 'loading'
  app.bootError = ''
  try {
    const [auth, logging, workbench, jobs] = await Promise.all([
      api<AuthState>('/api/v1/auth/state?verify=1'),
      api<LoggingState>('/api/v1/logging'),
      api<WorkbenchMeta>('/api/v1/workbench'),
      api<{ jobs: JobRecord[] }>('/api/v1/jobs'),
    ])
    app.auth = auth
    app.logging = logging
    app.workbench = workbench
    app.basemaps = workbench.basemaps
    app.jobs = jobs.jobs
    const savedDestination = app.draft.destinationId
    if (!workbench.destinations.some((item) => item.id === savedDestination && item.available)) {
      app.draft.destinationId = workbench.destinations.find((item) => item.isDefault)?.id ?? 'default'
    }
    if (!app.basemaps?.providers.some((item) => item.id === app.draft.providerId)) {
      app.draft.providerId = app.basemaps?.defaultProviderId ?? 'tianditu-vector'
    }
    if (auth.authenticated && auth.mapAuthorization === 'ready' && !app.currentJobId) {
      const recoverable = jobs.jobs.find((job) =>
        ['queued', 'authorizing', 'fetching', 'exporting', 'verifying', 'cancelling', 'interrupted', 'fetch_failed', 'export_failed', 'failed', 'cancelled'].includes(
          job.status,
        ),
      )
      if (recoverable) {
        app.currentJobId = recoverable.id
        app.step = 3
      }
    }
    app.bootStatus = 'ready'
  } catch (error) {
    app.bootStatus = 'fatal'
    app.bootError = error instanceof Error ? error.message : '无法连接本地工作台服务'
  }
}

export async function refreshAuth(showNotice = true): Promise<AuthState | null> {
  try {
    const wasReady = Boolean(app.auth?.authenticated && app.auth.mapAuthorization === 'ready')
    const state = await api<AuthState>('/api/v1/auth/state')
    app.auth = state
    if (showNotice && wasReady && (!state.authenticated || state.mapAuthorization !== 'ready')) {
      notify(state.notice === 'SESSION_EXPIRED' ? '登录已过期，请重新登录' : '登录状态发生变化，请重新验证', 'warning')
    }
    return state
  } catch {
    return null
  }
}

export async function refreshLogging(): Promise<void> {
  try {
    app.logging = await api<LoggingState>('/api/v1/logging')
  } catch {
    /* 顶部状态保持上一次已知值；具体操作会反馈错误 */
  }
}

export async function toggleLogging(enabled: boolean): Promise<void> {
  if (app.loggingBusy) return
  app.loggingBusy = true
  try {
    app.logging = await api<LoggingState>('/api/v1/logging', { method: 'PUT', body: { enabled } })
    if (!app.logging.healthy) notify(app.logging.message ?? '日志不可写，抓取与导出不受影响', 'warning')
  } catch (error) {
    notify(error instanceof Error ? error.message : '无法修改日志开关', 'error')
  } finally {
    app.loggingBusy = false
  }
}

export async function logout(): Promise<boolean> {
  if (app.busyLogout) return false
  app.busyLogout = true
  try {
    await api('/api/v1/auth/logout', { method: 'POST', body: {} })
    app.auth = await api<AuthState>('/api/v1/auth/state')
    resetDraft()
    app.historyOpen = false
    app.diagnosticsOpen = false
    return true
  } catch (error) {
    if (error instanceof ApiError && error.code === 'JOB_RUNNING') {
      notify('任务仍在运行，请等待结束或取消后再退出登录', 'warning')
    } else {
      notify(error instanceof Error ? error.message : '退出登录失败', 'error')
    }
    return false
  } finally {
    app.busyLogout = false
  }
}

export async function loadJobs(): Promise<void> {
  try {
    const data = await api<{ jobs: JobRecord[] }>('/api/v1/jobs')
    app.jobs = data.jobs
  } catch {
    /* 轮询失败不抹掉当前任务状态 */
  }
}

export async function refreshCurrentJob(): Promise<JobRecord | null> {
  if (!app.currentJobId) return null
  try {
    const data = await api<{ job: JobRecord }>(`/api/v1/jobs/${encodeURIComponent(app.currentJobId)}`)
    const previous = currentJobSync()
    upsertJob(data.job)
    if (
      (data.job.status === 'completed' || data.job.status === 'completed_empty') &&
      app.step === 3 &&
      (!previous || previous.status !== data.job.status)
    ) {
      app.step = 4
    }
    return data.job
  } catch {
    return currentJobSync()
  }
}

export function selectJob(job: JobRecord): void {
  const active = app.jobs.find((item) => isRunningStatus(item.status))
  if (active && active.id !== job.id) {
    notify('有任务正在运行，请先等待完成或取消后再查看其他任务', 'warning')
    app.historyOpen = false
    return
  }
  app.currentJobId = job.id
  app.step = job.status === 'completed' || job.status === 'completed_empty' ? 4 : 3
  app.historyOpen = false
}

export function continueAnotherArea(): void {
  app.currentJobId = null
  app.draft.bbox = null
  app.draft.name = defaultPackName()
  app.step = 1
}

export async function pickDestination(): Promise<void> {
  try {
    const data = await api<{ destination: WorkbenchMeta['destinations'][number] }>('/api/v1/destinations/pick', {
      method: 'POST',
      body: {},
    })
    const destination = data.destination
    if (!app.workbench) return
    const index = app.workbench.destinations.findIndex((item) => item.id === destination.id)
    if (index >= 0) app.workbench.destinations.splice(index, 1, { ...destination, available: true })
    else app.workbench.destinations.push({ ...destination, available: true })
    app.draft.destinationId = destination.id
  } catch (error) {
    if (error instanceof ApiError && error.code === 'DIRECTORY_PICKER_CANCELLED') return
    notify(error instanceof Error ? error.message : '选择目录失败', 'error')
  }
}

export async function saveTiandituKey(tk: string): Promise<boolean> {
  try {
    const catalog = await api<BasemapCatalog>('/api/v1/basemaps/tianditu-key', {
      method: 'PUT',
      body: { tk },
    })
    app.basemaps = catalog
    if (app.workbench) app.workbench.basemaps = catalog
    notify(tk.trim() ? '天地图 Key 已保存到本机，仅在本机配置中使用' : '已清除天地图 Key', 'success')
    return true
  } catch (error) {
    notify(error instanceof Error ? error.message : '保存天地图 Key 失败', 'error')
    return false
  }
}

export function markJobRunning(job: JobRecord): void {
  upsertJob(job)
  app.currentJobId = job.id
  app.step = 3
}

export { ApiError, isRunningStatus }
