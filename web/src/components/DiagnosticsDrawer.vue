<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { api, apiText, ApiError } from '../api'
import { app, notify, refreshLogging } from '../store'
import type { LogEvent, LogFileInfo, LoggingState } from '../types'
import { formatBytes, formatDateTime } from '../util'
import AppIcon from './AppIcon.vue'

const events = ref<LogEvent[]>([])
const allEvents = ref<LogEvent[]>([])
const files = ref<LogFileInfo[]>([])
const loading = ref(false)
const busyAction = ref('')
const identity = ref('all')
const level = ref('ALL')
const confirmClear = ref(false)
const selectedRawName = ref('')
const rawText = ref('')
const rawLoading = ref(false)
const lastBundle = ref<{ name: string; path: string; bytes: number; events: number; downloadUrl: string } | null>(null)

const jobOptions = computed(() => {
  const map = new Map<string, string>()
  for (const job of app.jobs) map.set(job.id, job.export.result?.fileName ?? job.outputSpec.name)
  for (const event of allEvents.value) if (event.jobId && !map.has(event.jobId)) map.set(event.jobId, '历史任务')
  return [...map.entries()]
})
const flowOptions = computed(() => [...new Set(allEvents.value.map((event) => event.flowId).filter((value): value is string => Boolean(value)))])
const activeFiles = computed(() => files.value.filter((file) => file.active).length)
const retentionLabel = computed(() => `${app.logging?.retentionDays ?? 14} 天`)
const rotationLabel = computed(() => formatBytes(app.logging?.rotationBytes ?? 10 * 1024 * 1024))

const levelClass: Record<string, string> = {
  ERROR: 'badge-danger',
  WARN: 'badge-warning',
  INFO: 'badge-brand',
  DEBUG: 'badge-neutral',
}

watch(
  () => app.diagnosticsOpen,
  (open) => {
    if (open) void initialize()
  },
)

watch([identity, level], () => {
  if (app.diagnosticsOpen) void loadEvents()
})

async function initialize(): Promise<void> {
  loading.value = true
  confirmClear.value = false
  lastBundle.value = null
  selectedRawName.value = ''
  try {
    await Promise.all([loadAllEvents(), loadEvents(), reloadLogging()])
  } finally {
    loading.value = false
  }
}

async function reloadLogging(): Promise<void> {
  try {
    const state = await api<LoggingState>('/api/v1/logging')
    app.logging = state
    files.value = state.files
  } catch (error) {
    notify(error instanceof Error ? error.message : '无法读取日志状态', 'error')
  }
}

async function loadAllEvents(): Promise<void> {
  try {
    const data = await api<{ events: LogEvent[] }>('/api/v1/logging/events?limit=2000')
    allEvents.value = data.events
  } catch {
    allEvents.value = []
  }
}

function filterParams(): URLSearchParams {
  const params = new URLSearchParams()
  if (identity.value.startsWith('job:')) params.set('jobId', identity.value.slice(4))
  if (identity.value.startsWith('flow:')) params.set('flowId', identity.value.slice(5))
  if (level.value !== 'ALL') params.set('level', level.value)
  return params
}

async function loadEvents(): Promise<void> {
  const params = filterParams()
  params.set('limit', '600')
  try {
    const data = await api<{ events: LogEvent[] }>(`/api/v1/logging/events?${params.toString()}`)
    events.value = data.events
  } catch (error) {
    notify(error instanceof Error ? error.message : '无法读取日志事件', 'error')
  }
}

async function refreshAll(): Promise<void> {
  if (loading.value) return
  loading.value = true
  try {
    await Promise.all([reloadLogging(), loadAllEvents(), loadEvents()])
  } finally {
    loading.value = false
  }
}

async function copyDiagnostics(): Promise<void> {
  if (busyAction.value) return
  busyAction.value = 'copy'
  try {
    const params = filterParams()
    const data = await api<{ text: string; events: LogEvent[] }>(`/api/v1/diagnostics/preview?${params.toString()}`)
    if (!data.text) {
      notify('当前筛选下没有可复制的诊断事件', 'info')
      return
    }
    await navigator.clipboard.writeText(data.text)
    notify(`已复制 ${data.events.length} 条脱敏诊断事件（家目录已替换）`, 'success')
  } catch (error) {
    notify(error instanceof Error ? error.message : '复制诊断信息失败', 'error')
  } finally {
    busyAction.value = ''
  }
}

async function exportBundle(): Promise<void> {
  if (busyAction.value) return
  busyAction.value = 'export'
  try {
    const params = filterParams()
    const data = await api<{ name: string; path: string; bytes: number; events: number; downloadUrl: string }>(
      '/api/v1/diagnostics',
      {
        method: 'POST',
        body: {
          jobId: params.get('jobId') || undefined,
          flowId: params.get('flowId') || undefined,
          level: params.get('level') || undefined,
        },
      },
    )
    lastBundle.value = data
    const anchor = document.createElement('a')
    anchor.href = data.downloadUrl
    anchor.download = data.name
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    notify(`诊断包已生成：${data.events} 条事件，${formatBytes(data.bytes)}`, 'success')
  } catch (error) {
    notify(error instanceof Error ? error.message : '导出诊断包失败', 'error')
  } finally {
    busyAction.value = ''
  }
}

async function revealLogs(): Promise<void> {
  try {
    await api('/api/v1/reveal', { method: 'POST', body: { target: 'logs' } })
  } catch (error) {
    notify(error instanceof Error ? error.message : '无法打开日志目录', 'error')
  }
}

async function openRaw(file: LogFileInfo): Promise<void> {
  selectedRawName.value = file.name
  rawText.value = ''
  rawLoading.value = true
  try {
    rawText.value = await apiText(`/api/v1/logging/files/${encodeURIComponent(file.name)}`)
  } catch (error) {
    notify(error instanceof Error ? error.message : '无法读取原始日志', 'error')
  } finally {
    rawLoading.value = false
  }
}

async function clearLogs(): Promise<void> {
  if (busyAction.value) return
  busyAction.value = 'clear'
  try {
    const result = await api<{ removed: number; files: LogFileInfo[] }>('/api/v1/logging/clear', {
      method: 'POST',
      body: {},
    })
    confirmClear.value = false
    await reloadLogging()
    await loadAllEvents()
    await loadEvents()
    notify(`已清理 ${result.removed} 个日志文件${app.logging?.enabled ? '；后续事件会写入新的日志文件' : ''}`, 'success')
  } catch (error) {
    notify(error instanceof Error ? error.message : '清理日志失败', 'error')
  } finally {
    busyAction.value = ''
  }
}

function eventDetail(event: LogEvent): string {
  const { ts, schemaVersion, level, runId, flowId, jobId, scope, event: name, ...rest } = event
  return JSON.stringify(rest, null, 2)
}

function shortId(value: string | null): string {
  if (!value) return '—'
  return value.length > 12 ? `${value.slice(0, 8)}…` : value
}
</script>

<template>
  <Teleport to="body">
    <div v-if="app.diagnosticsOpen" class="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-labelledby="diagnostics-title">
      <button type="button" class="absolute inset-0 bg-ink/25 backdrop-blur-[2px]" aria-label="关闭日志与诊断" @click="app.diagnosticsOpen = false" />
      <aside class="view-enter relative flex h-full w-full max-w-[720px] flex-col border-l border-line bg-surface shadow-2xl">
        <header class="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div>
            <h2 id="diagnostics-title" class="text-base font-semibold text-ink">日志与诊断</h2>
            <p class="mt-0.5 text-xs leading-5 text-muted">默认关闭；只有在本机显式开启后才记录。日志绝不上传、不进入 App 离线包。</p>
          </div>
          <button type="button" class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-surface-soft hover:text-ink" aria-label="关闭" @click="app.diagnosticsOpen = false">
            <AppIcon name="x" :size="19" />
          </button>
        </header>

        <div class="border-b border-line bg-surface-soft px-5 py-3.5">
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <span :class="app.logging?.enabled ? 'badge-success' : 'badge-neutral'">{{ app.logging?.enabled ? '已记录' : '已关闭' }}</span>
            <span class="text-muted">当前占用 <strong class="font-semibold text-ink">{{ formatBytes(app.logging?.totalBytes) }}</strong></span>
            <span aria-hidden="true" class="text-line-strong">·</span>
            <span class="text-muted">单文件上限 {{ rotationLabel }}</span>
            <span aria-hidden="true" class="text-line-strong">·</span>
            <span class="text-muted">保留 {{ retentionLabel }}</span>
            <span v-if="activeFiles" class="badge-brand !py-0.5">{{ activeFiles }} 个写入中</span>
          </div>
          <div v-if="app.logging?.message" class="mt-2 rounded-lg border border-danger/20 bg-danger-soft px-2.5 py-2 text-xs text-danger" role="alert">{{ app.logging.message }}</div>
          <div class="mt-2 flex flex-wrap items-center gap-2.5">
            <p class="min-w-[220px] flex-1 text-[11px] leading-5 text-muted">仅保存在本机，可能含范围与路径信息。导出/复制前会脱敏家目录；手机号、验证码、token、Cookie 永不记录。</p>
            <span class="flex items-center gap-1.5 text-[11px] text-muted"><AppIcon name="folder" :size="14" /><span class="mono max-w-[260px] break-all">{{ app.logging?.logDir }}</span></span>
          </div>
        </div>

        <div class="flex-1 overflow-y-auto">
          <section class="border-b border-line px-5 py-4">
            <div class="flex flex-wrap items-end gap-2.5">
              <label class="min-w-[190px] flex-1">
                <span class="field-label !text-xs">时间线筛选</span>
                <select v-model="identity" class="field-input !min-h-10 !text-xs">
                  <option value="all">全部登录尝试与抓取任务</option>
                  <option v-for="[id, name] in jobOptions" :key="id" :value="`job:${id}`">任务 · {{ name }} · {{ shortId(id) }}</option>
                  <option v-for="id in flowOptions" :key="id" :value="`flow:${id}`">登录尝试 · {{ shortId(id) }}</option>
                </select>
              </label>
              <label class="w-[138px]">
                <span class="field-label !text-xs">错误级别</span>
                <select v-model="level" class="field-input !min-h-10 !text-xs">
                  <option value="ALL">全部级别</option>
                  <option value="ERROR">仅 ERROR</option>
                  <option value="WARN">仅 WARN</option>
                  <option value="INFO">仅 INFO</option>
                  <option value="DEBUG">仅 DEBUG</option>
                </select>
              </label>
              <button type="button" class="btn-secondary !min-h-10 !px-3 !py-2 !text-xs" :disabled="loading" @click="refreshAll">
                <span v-if="loading" class="spinner" aria-hidden="true" /><AppIcon v-else name="refresh" :size="15" />刷新
              </button>
            </div>
            <div class="mt-3 flex flex-wrap gap-2">
              <button type="button" class="btn-secondary !min-h-9 !px-3 !py-1.5 !text-xs" :disabled="busyAction === 'copy'" @click="copyDiagnostics">
                <span v-if="busyAction === 'copy'" class="spinner" aria-hidden="true" /><AppIcon v-else name="copy" :size="14" />复制脱敏诊断信息
              </button>
              <button type="button" class="btn-secondary !min-h-9 !px-3 !py-1.5 !text-xs" :disabled="busyAction === 'export'" @click="exportBundle">
                <span v-if="busyAction === 'export'" class="spinner" aria-hidden="true" /><AppIcon v-else name="download" :size="14" />导出诊断包
              </button>
              <button type="button" class="btn-secondary !min-h-9 !px-3 !py-1.5 !text-xs" @click="revealLogs">
                <AppIcon name="folder" :size="14" />打开日志目录
              </button>
            </div>
            <div v-if="lastBundle" class="mt-2.5 rounded-lg border border-success/20 bg-success-soft px-2.5 py-2 text-[11px] leading-5 text-success">
              最近诊断包：<span class="font-semibold">{{ lastBundle.name }}</span>（{{ lastBundle.events }} 条事件，{{ formatBytes(lastBundle.bytes) }}）<span class="mono ml-1 break-all opacity-80">{{ lastBundle.path }}</span>
            </div>
          </section>

          <section class="px-5 py-4">
            <div class="mb-3 flex items-center justify-between gap-2">
              <h3 class="section-title">事件时间线</h3>
              <span class="text-[11px] text-muted">{{ events.length }} 条 · 每次阶段切换、失败与 root/WMS 重试都有结构化事件</span>
            </div>
            <div v-if="!events.length" class="rounded-xl border border-dashed border-line bg-surface-soft px-4 py-8 text-center text-xs leading-6 text-muted">
              {{ app.logging?.enabled ? '当前筛选下还没有事件。' : '日志开关已关闭，没有新增事件。此前已保存的日志仍可查看；需要记录完整流程时，请先打开“记录诊断日志”。' }}
            </div>
            <div v-else class="space-y-2">
              <article v-for="(event, index) in [...events].reverse()" :key="`${event.ts}-${index}`" class="rounded-xl border border-line bg-surface">
                <div class="flex items-start gap-2.5 px-3 py-2.5">
                  <span :class="levelClass[event.level] ?? 'badge-neutral'" class="mt-0.5 !min-w-[48px] justify-center !px-1.5 !py-0.5 !text-[10px]">{{ event.level }}</span>
                  <div class="min-w-0 flex-1">
                    <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <div class="mono text-[11px] font-semibold leading-5 text-ink">{{ event.scope }}.<span class="text-brand-strong">{{ event.event }}</span></div>
                      <div class="mono shrink-0 text-[10px] text-muted">{{ formatDateTime(event.ts) }}<template v-if="event.elapsedMs !== null"> · {{ event.elapsedMs }} ms</template></div>
                    </div>
                    <div class="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-muted">
                      <span v-if="event.result">结果：{{ event.result }}</span>
                      <span v-if="event.errorCode" class="font-semibold text-danger">错误码：{{ event.errorCode }}</span>
                      <span v-if="event.jobId">jobId {{ shortId(event.jobId) }}</span>
                      <span v-if="event.flowId">flowId {{ shortId(event.flowId) }}</span>
                      <span>runId {{ shortId(event.runId) }}</span>
                    </div>
                    <details class="mt-1.5">
                      <summary class="cursor-pointer text-[11px] font-medium text-brand-strong hover:underline">查看脱敏上下文</summary>
                      <pre class="mono mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-surface-soft p-2.5 text-[10px] leading-4 text-muted">{{ eventDetail(event) }}</pre>
                    </details>
                  </div>
                </div>
              </article>
            </div>
          </section>

          <section class="border-t border-line px-5 py-4">
            <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 class="section-title">本机原始日志文件</h3>
                <p class="mt-0.5 text-[11px] text-muted">仅本机查看；对外复制/导出请用上面的脱敏诊断信息。</p>
              </div>
              <button v-if="!confirmClear" type="button" class="btn-ghost !min-h-9 !px-2.5 !py-1.5 !text-xs !text-danger" :disabled="!files.length || busyAction === 'clear'" @click="confirmClear = true">
                <AppIcon name="trash" :size="14" />清理日志…
              </button>
            </div>
            <div v-if="confirmClear" class="mb-3 rounded-xl border border-danger/25 bg-danger-soft px-3.5 py-3 text-xs leading-5 text-danger" role="alertdialog" aria-label="确认清理日志">
              <div class="font-semibold">确认清理全部 {{ files.length }} 个日志文件？</div>
              <p class="mt-1 opacity-85">现有日志不可恢复。关闭开关不会删除日志；清理是单独操作。若正在记录，会先轮转并关闭旧文件，再创建新的日志文件，不会继续写入已删除的 inode。</p>
              <div class="mt-2.5 flex gap-2">
                <button type="button" class="btn-danger !min-h-9 !px-3 !py-1.5 !text-xs" :disabled="busyAction === 'clear'" @click="clearLogs">
                  <span v-if="busyAction === 'clear'" class="spinner" aria-hidden="true" />确认清理
                </button>
                <button type="button" class="btn-secondary !min-h-9 !px-3 !py-1.5 !text-xs" @click="confirmClear = false">取消</button>
              </div>
            </div>
            <div v-if="!files.length" class="rounded-xl border border-dashed border-line px-4 py-5 text-center text-xs text-muted">还没有日志文件。</div>
            <div v-else class="divide-y divide-line overflow-hidden rounded-xl border border-line">
              <button
                v-for="file in files"
                :key="file.name"
                type="button"
                class="flex w-full items-center gap-3 px-3 py-2.5 text-left transition hover:bg-brand-soft/35"
                @click="openRaw(file)"
              >
                <AppIcon name="file" :size="16" class="text-muted" />
                <span class="mono min-w-0 flex-1 truncate text-[11px] text-ink">{{ file.name }}</span>
                <span v-if="file.active" class="badge-success !py-0.5">写入中</span>
                <span class="shrink-0 text-[10px] text-muted">{{ formatBytes(file.bytes) }} · {{ formatDateTime(file.mtimeMs) }}</span>
              </button>
            </div>
          </section>
        </div>

        <div v-if="selectedRawName" class="absolute inset-0 z-10 flex flex-col bg-ink/30 backdrop-blur-[2px]">
          <section class="view-enter m-3 flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl" role="dialog" aria-modal="true" aria-label="原始日志查看器">
            <header class="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
              <div class="min-w-0">
                <div class="text-sm font-semibold text-ink">本机原始日志</div>
                <div class="mono mt-0.5 truncate text-[10px] text-muted">{{ selectedRawName }}</div>
              </div>
              <button type="button" class="flex h-9 w-9 items-center justify-center rounded-lg text-muted hover:bg-surface-soft" aria-label="关闭原始日志" @click="selectedRawName = ''">
                <AppIcon name="x" :size="18" />
              </button>
            </header>
            <div class="min-h-0 flex-1 overflow-auto bg-[#101820] p-4">
              <div v-if="rawLoading" class="flex items-center gap-2 text-xs text-white/70"><span class="spinner" aria-hidden="true" />读取中…</div>
              <pre v-else class="mono whitespace-pre-wrap break-all text-[11px] leading-5 text-[#d9e4e8]">{{ rawText || '（空文件）' }}</pre>
            </div>
          </section>
        </div>
      </aside>
    </div>
  </Teleport>
</template>
