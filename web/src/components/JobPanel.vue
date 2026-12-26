<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ApiError, api } from '../api'
import { app, markJobRunning, notify } from '../store'
import type { JobRecord } from '../types'
import { formatBytes, formatClock, formatElapsed, isRunningStatus, statusLabel } from '../util'
import AppIcon from './AppIcon.vue'

const nowTick = ref(Date.now())
const acting = ref(false)
let ticker: number | null = null

onMounted(() => {
  ticker = window.setInterval(() => (nowTick.value = Date.now()), 1000)
})
onBeforeUnmount(() => {
  if (ticker !== null) window.clearInterval(ticker)
})

const job = computed<JobRecord | null>(() =>
  app.currentJobId ? app.jobs.find((item) => item.id === app.currentJobId) ?? null : null,
)
const running = computed(() => isRunningStatus(job.value?.status))
const isPack = computed(() => job.value?.outputSpec.format === 'drone-pack')
const isWorkspaceOnly = computed(() => job.value?.outputSpec.format === 'workspace-only')
const fetchDone = computed(() => job.value?.fetch.done ?? 0)
const fetchTotal = computed(() => job.value?.fetch.total ?? 0)
const fetchPercent = computed(() => (fetchTotal.value > 0 ? Math.min(100, (fetchDone.value / fetchTotal.value) * 100) : 0))
const exportPercent = computed(() => {
  const exp = job.value?.export
  if (!exp) return 0
  if (exp.state === 'verifying') return exp.verifyTotal > 0 ? Math.min(100, (exp.verifyDone / exp.verifyTotal) * 100) : 0
  return exp.planned > 0 ? Math.min(100, (exp.scanned / exp.planned) * 100) : 0
})

const title = computed(() => {
  const status = job.value?.status
  if (!status) return '尚未开始任务'
  if (status === 'queued') return '任务排队中'
  if (status === 'authorizing') return '准备地图授权'
  if (status === 'fetching') return fetchTotal.value ? `正在抓取空域 ${Math.round(fetchPercent.value)}%` : '正在抓取空域'
  if (status === 'exporting') return '正在生成离线包'
  if (status === 'verifying') return '正在校验离线包'
  if (status === 'completed') return '任务完成'
  if (status === 'completed_empty') return '未发现可导出的空域数据'
  if (status === 'fetch_failed') return '抓取未完成'
  if (status === 'export_failed') return '生成离线包失败'
  if (status === 'failed') return '任务失败'
  if (status === 'cancelling') return '正在取消任务'
  if (status === 'cancelled') return '任务已取消'
  if (status === 'interrupted') return '服务中断'
  return statusLabel(status)
})

const tone = computed<'running' | 'success' | 'warning' | 'danger' | 'muted'>(() => {
  const status = job.value?.status
  if (!status || ['queued', 'cancelling', 'cancelled'].includes(status)) return 'muted'
  if (['authorizing', 'fetching', 'exporting', 'verifying'].includes(status)) return 'running'
  if (status === 'completed' || status === 'completed_empty') return 'success'
  if (status === 'fetch_failed' || status === 'interrupted' || status === 'export_failed') return 'warning'
  return 'danger'
})

const exportStateLabel = computed(() => {
  const state = job.value?.export.state
  if (state === 'complete') return '已校验'
  if (state === 'verifying') return '校验中'
  if (state === 'failed') return '失败'
  if (state === 'pending') return '等待抓取'
  if (state === 'running') return '生成中'
  if (state === 'cancelled') return '已取消'
  return ''
})

const elapsedMs = computed(() => {
  const record = job.value
  if (!record) return 0
  const start = record.startedAt ? new Date(record.startedAt).getTime() : new Date(record.createdAt).getTime()
  const end = record.finishedAt ? new Date(record.finishedAt).getTime() : nowTick.value
  return Math.max(0, end - start)
})

const eta = computed(() => {
  const record = job.value
  if (!record || !running.value) return ''
  if (elapsedMs.value < 3000) return '计算中'
  if (record.status === 'fetching' || record.status === 'authorizing') {
    if (record.fetch.state !== 'running' || record.fetch.done <= 0 || record.fetch.total <= record.fetch.done) return '计算中'
    const remaining = (elapsedMs.value / record.fetch.done) * (record.fetch.total - record.fetch.done)
    return `${formatElapsed(remaining * 0.8)}–${formatElapsed(remaining * 1.3)}`
  }
  if (record.status === 'exporting' && record.export.planned > 0 && record.export.scanned > 0) {
    if (record.export.scanned >= record.export.planned) return '正在收尾'
    const remaining = (elapsedMs.value / record.export.scanned) * (record.export.planned - record.export.scanned)
    return `${formatElapsed(remaining * 0.8)}–${formatElapsed(remaining * 1.3)}`
  }
  return '计算中'
})

const stages = ['授权', '抓取', '渲染', '打包', '校验', '完成']
const stageIndex = computed(() => {
  const status = job.value?.status
  if (status === 'queued' || status === 'authorizing') return 0
  if (status === 'fetching') return 1
  if (status === 'exporting') return 2
  if (status === 'verifying') return 4
  if (status === 'completed' || status === 'completed_empty') return 5
  if (job.value?.errorPhase === 'export') return 4
  if (status === 'fetch_failed' || status === 'failed' || status === 'cancelled' || status === 'interrupted') return 1
  return 0
})
const terminal = computed(() => Boolean(job.value && !running.value))
const successTerminal = computed(() => job.value?.status === 'completed' || job.value?.status === 'completed_empty')
const failed = computed(() => terminal.value && !successTerminal.value && job.value?.status !== 'cancelled')

const retryLabel = computed(() => {
  if (!job.value) return ''
  if (job.value.errorPhase === 'export' || job.value.status === 'export_failed') return '只重试生成'
  if (job.value.status === 'interrupted') return '继续上次任务'
  return '重试未完成部分'
})
const canRetry = computed(() => {
  const record = job.value
  if (!record || running.value) return false
  if (!['fetch_failed', 'export_failed', 'failed', 'cancelled', 'interrupted'].includes(record.status)) return false
  return record.error?.retryable !== false
})

async function retry(): Promise<void> {
  const record = job.value
  if (!record || acting.value) return
  acting.value = true
  try {
    const data = await api<{ job: JobRecord }>(`/api/v1/jobs/${encodeURIComponent(record.id)}/retry`, {
      method: 'POST',
      body: {},
    })
    markJobRunning(data.job)
    notify(data.job.errorPhase === 'export' ? '已重新开始生成' : '已继续任务', 'info')
  } catch (error) {
    notify(error instanceof Error ? error.message : '重试失败', 'error')
  } finally {
    acting.value = false
  }
}

async function cancel(): Promise<void> {
  const record = job.value
  if (!record || acting.value) return
  acting.value = true
  try {
    const data = await api<{ job: JobRecord }>(`/api/v1/jobs/${encodeURIComponent(record.id)}/cancel`, {
      method: 'POST',
      body: {},
    })
    markJobRunning(data.job)
  } catch (error) {
    notify(error instanceof Error ? error.message : '取消失败', 'error')
  } finally {
    acting.value = false
  }
}
</script>

<template>
  <section class="card view-enter overflow-hidden" aria-labelledby="job-title">
    <div
      class="border-b px-5 py-4"
      :class="{
        'border-brand/15 bg-brand-soft/55': tone === 'running' || tone === 'success',
        'border-warning/20 bg-warning-soft/60': tone === 'warning',
        'border-danger/20 bg-danger-soft/60': tone === 'danger',
        'border-line bg-surface-soft': tone === 'muted',
      }"
    >
      <div class="flex items-center gap-3">
        <span
          class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
          :class="{
            'bg-brand text-white': tone === 'running',
            'bg-success-soft text-success': tone === 'success',
            'bg-warning-soft text-warning': tone === 'warning',
            'bg-danger-soft text-danger': tone === 'danger',
            'bg-surface text-muted': tone === 'muted',
          }"
        >
          <span v-if="tone === 'running'" class="spinner !h-4 !w-4" aria-hidden="true" />
          <AppIcon v-else-if="tone === 'success'" name="check" :size="19" />
          <AppIcon v-else-if="tone === 'danger'" name="x" :size="19" />
          <AppIcon v-else-if="tone === 'warning'" name="alert" :size="19" />
          <AppIcon v-else name="timer" :size="19" />
        </span>
        <div class="min-w-0 flex-1">
          <h2 id="job-title" class="text-lg font-semibold leading-7 text-ink" role="status" aria-live="polite">{{ title }}</h2>
          <div v-if="job" class="mt-0.5 flex items-center gap-2 text-[11px] text-muted">
            <span>{{ job.outputSpec.format === 'drone-pack' ? 'App 离线包' : job.outputSpec.format === 'mbtiles' ? 'MBTiles' : '工作文件' }}</span>
            <span aria-hidden="true">·</span>
            <span>{{ job.outputSpec.name }}</span>
          </div>
        </div>
      </div>
      <div class="mt-4 grid grid-cols-6 gap-1" aria-label="任务阶段">
        <div v-for="(name, index) in stages" :key="name" class="min-w-0">
          <div
            class="h-1.5 rounded-full transition-colors duration-300"
            :class="{
              'bg-success': successTerminal || index < stageIndex || (index === stageIndex && !terminal && !failed),
              'bg-brand': index === stageIndex && !terminal && !failed && tone === 'running',
              'bg-warning': index === stageIndex && failed,
              'bg-line': index > stageIndex,
            }"
          />
          <div class="mt-1.5 hidden truncate text-center text-[10px] font-medium text-muted sm:block">{{ name }}</div>
        </div>
      </div>
    </div>

    <div v-if="job" class="space-y-4 p-5">
      <div class="rounded-xl bg-surface-soft p-3.5">
        <div class="flex items-center justify-between gap-3 text-xs">
          <span class="font-semibold text-ink">空域抓取</span>
          <span class="mono text-[11px] text-muted">{{ fetchDone }} / {{ fetchTotal || '—' }} root</span>
        </div>
        <div
          v-if="job.fetch.total > 0"
          class="mt-2.5 h-2 overflow-hidden rounded-full bg-line"
          role="progressbar"
          aria-label="已检查 root 进度"
          :aria-valuemin="0"
          :aria-valuemax="fetchTotal"
          :aria-valuenow="fetchDone"
          :aria-valuetext="`已检查 ${fetchDone} / ${fetchTotal} 个 root`"
        >
          <div
            class="h-full rounded-full transition-[width] duration-500"
            :class="job.fetch.state === 'failed' || job.fetch.state === 'cancelled' ? 'bg-warning' : job.fetch.state === 'complete' ? 'bg-success' : 'bg-brand'"
            :style="{ width: `${fetchPercent}%` }"
          />
        </div>
        <div v-else class="loading-bars mt-2.5 h-2 overflow-hidden rounded-full" aria-hidden="true" />
        <dl class="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-xs sm:grid-cols-4">
          <div><dt class="text-[11px] text-muted">有数据</dt><dd class="mt-0.5 font-semibold text-ink">{{ job.fetch.rootsWithData }}</dd></div>
          <div><dt class="text-[11px] text-muted">无数据</dt><dd class="mt-0.5 font-semibold text-ink">{{ job.fetch.rootsEmpty }}</dd></div>
          <div><dt class="text-[11px] text-muted">HTTP 请求</dt><dd class="mt-0.5 font-semibold text-ink">{{ job.fetch.actualHttpRequests }}</dd></div>
          <div><dt class="text-[11px] text-muted">重试</dt><dd class="mt-0.5 font-semibold text-ink">{{ job.fetch.retries }}</dd></div>
        </dl>
      </div>

      <div v-if="!isWorkspaceOnly" class="rounded-xl bg-surface-soft p-3.5">
        <div class="flex items-center justify-between gap-3 text-xs">
          <span class="font-semibold text-ink">{{ isPack ? '生成与校验' : '生成 MBTiles' }}</span>
          <span v-if="isPack && exportStateLabel" class="badge-neutral !py-0.5">{{ exportStateLabel }}</span>
        </div>
        <template v-if="job.export.state === 'running' || job.export.state === 'verifying' || job.export.state === 'complete' || job.export.state === 'failed'">
          <div
            v-if="isPack && (job.export.planned > 0 || job.export.state === 'verifying' || job.export.state === 'complete')"
            class="mt-2.5 h-2 overflow-hidden rounded-full bg-line"
            role="progressbar"
            aria-label="渲染与校验进度"
            :aria-valuemin="0"
            :aria-valuemax="100"
            :aria-valuenow="Math.round(exportPercent)"
            :aria-valuetext="job.export.state === 'verifying' ? `已校验 ${job.export.verifyDone} / ${job.export.verifyTotal} 个条目` : `已检查 ${job.export.scanned} / ${job.export.planned} 个候选瓦片`"
          >
            <div
              class="h-full rounded-full transition-[width] duration-500"
              :class="job.export.state === 'failed' ? 'bg-warning' : job.export.state === 'complete' ? 'bg-success' : 'bg-brand'"
              :style="{ width: `${exportPercent}%` }"
            />
          </div>
          <div v-else-if="job.export.state === 'running' || job.export.state === 'verifying'" class="loading-bars mt-2.5 h-2 overflow-hidden rounded-full" aria-hidden="true" />
          <div class="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span v-if="isPack && job.export.state === 'verifying'">已校验 {{ job.export.verifyDone }} / {{ job.export.verifyTotal || '—' }} 条目</span>
            <span v-else-if="isPack">已生成 {{ job.export.tilesDone }} 瓦片</span>
            <span v-else>已生成 {{ job.export.tilesDone }} 瓦片</span>
            <span class="text-muted">已写入 {{ formatBytes(job.export.bytesWritten) }}</span>
          </div>
        </template>
        <p v-else-if="job.export.state === 'pending'" class="mt-2 text-xs text-muted">抓取完成后开始</p>
      </div>

      <div class="grid grid-cols-3 gap-2.5 rounded-xl border border-line px-3.5 py-3 text-xs">
        <div><div class="text-[11px] text-muted">已用时间</div><div class="mt-1 font-semibold text-ink">{{ formatElapsed(elapsedMs) }}</div></div>
        <div><div class="text-[11px] text-muted">最近更新</div><div class="mt-1 font-semibold text-ink">{{ formatClock(job.updatedAt) }}</div></div>
        <div><div class="text-[11px] text-muted">剩余估算</div><div class="mt-1 font-semibold leading-5 text-ink">{{ running ? eta : '—' }}</div></div>
      </div>

      <div v-if="job.error && failed" class="rounded-xl border px-3.5 py-3 text-xs leading-5" :class="job.status === 'export_failed' || job.status === 'fetch_failed' || job.status === 'interrupted' ? 'border-warning/25 bg-warning-soft text-warning' : 'border-danger/20 bg-danger-soft text-danger'" role="alert">
        <div class="flex items-start justify-between gap-3">
          <span class="font-medium">{{ job.error.message }}</span>
          <span class="mono shrink-0 text-[10px] opacity-65">{{ job.error.code }}</span>
        </div>
      </div>

      <div v-if="canRetry || running" class="flex gap-2.5">
        <button v-if="canRetry" type="button" class="btn-primary min-w-0 flex-1" :disabled="acting" @click="retry">
          <span v-if="acting" class="spinner" aria-hidden="true" />
          <AppIcon v-else name="refresh" :size="17" />
          {{ retryLabel }}
        </button>
        <button v-if="running" type="button" class="btn-danger min-w-0 flex-1" :disabled="acting || job.status === 'cancelling'" @click="cancel">
          <span v-if="acting || job.status === 'cancelling'" class="spinner" aria-hidden="true" />
          {{ job.status === 'cancelling' ? '正在取消…' : '取消任务' }}
        </button>
      </div>

      <p v-if="running" class="text-center text-[11px] leading-5 text-muted">关闭页面不会停止任务；关闭终端会中断。</p>
    </div>
  </section>
</template>
