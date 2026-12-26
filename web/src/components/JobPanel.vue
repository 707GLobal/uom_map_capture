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
  if (status === 'queued') return '任务已排队，准备开始'
  if (status === 'authorizing') return '正在获取地图授权'
  if (status === 'fetching') return `正在拉取空域 ${fetchTotal.value ? Math.round(fetchPercent.value) : 0}%`
  if (status === 'exporting') return job.value?.outputSpec.format === 'drone-pack' ? '正在渲染并写入离线包' : '正在生成成品'
  if (status === 'verifying') return '正在读回校验离线包'
  if (status === 'completed') return '任务完成'
  if (status === 'completed_empty') return '抓取完成，此范围没有发现可导出的空域数据'
  if (status === 'fetch_failed') return '抓取未完成，已完成部分已保留'
  if (status === 'export_failed') return '空域已抓到，但生成离线包失败'
  if (status === 'failed') return '任务失败'
  if (status === 'cancelling') return '正在安全取消任务…'
  if (status === 'cancelled') return '任务已取消，可从已完成处继续'
  if (status === 'interrupted') return '服务中断，任务记录已保留'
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

const description = computed(() => {
  const record = job.value
  if (!record) return ''
  if (record.status === 'export_failed') return `${record.error?.message ?? '生成离线包失败'}。抓取结果仍保留，不需要重新请求空域。`
  if (record.status === 'fetch_failed' || record.status === 'failed' || record.status === 'interrupted' || record.status === 'cancelled') {
    return record.error?.message ?? '任务未完成；已完成的数据会保留。'
  }
  if (record.status === 'completed_empty') {
    return '这不等于系统失败；没有生成误导性的成功 zip，也不会把空结果记作抓取错误。'
  }
  if (record.status === 'authorizing') return '先用当前登录会话换取或刷新 WMS 地图 token；失败会保留为独立阶段。'
  if (record.status === 'fetching') return '按 z9 root 逐个请求 6 组省级 WMS；每个 root 一个完整事务。'
  if (record.status === 'exporting') return isPack.value ? '在后台 worker 中渲染 GCJ-02 瓦片并流式写入临时 .part 文件。' : '在后台 worker 中生成成品，避免阻塞工作台。'
  if (record.status === 'verifying') return '逐条目解压、CRC 校验 manifest 与 PNG；通过后才原子重命名。'
  if (record.status === 'cancelling') return '只会在当前 root 或导出 worker 边界停下，保留已完成工作。'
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
    const avg = elapsedMs.value / record.fetch.done
    const remaining = avg * (record.fetch.total - record.fetch.done)
    return `${formatElapsed(remaining * 0.8)}–${formatElapsed(remaining * 1.3)}（含导出前）`
  }
  if (record.status === 'exporting' && record.export.planned > 0 && record.export.scanned > 0) {
    if (record.export.scanned >= record.export.planned) return '正在收尾'
    const remaining = (elapsedMs.value / record.export.scanned) * (record.export.planned - record.export.scanned)
    return `${formatElapsed(remaining * 0.8)}–${formatElapsed(remaining * 1.3)}`
  }
  if (record.status === 'verifying' && record.export.verifyDone > 0 && record.export.verifyTotal > record.export.verifyDone) {
    return '计算中'
  }
  return '计算中'
})

const stages = ['授权', '拉取空域', '渲染瓦片', '打包', '校验', '完成']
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
    notify(data.job.errorPhase === 'export' ? '已重新开始生成离线包' : '已从已完成处继续任务', 'info')
  } catch (error) {
    notify(error instanceof ApiError || error instanceof Error ? error.message : '重试任务失败', 'error')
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
    notify(error instanceof Error ? error.message : '取消任务失败', 'error')
  } finally {
    acting.value = false
  }
}
</script>

<template>
  <section class="card view-enter overflow-hidden" aria-labelledby="job-title">
    <div
      class="border-b px-5 py-5 sm:px-6"
      :class="{
        'border-brand/15 bg-brand-soft/65': tone === 'running' || tone === 'success',
        'border-warning/20 bg-warning-soft/65': tone === 'warning',
        'border-danger/20 bg-danger-soft/65': tone === 'danger',
        'border-line bg-surface-soft': tone === 'muted',
      }"
    >
      <div class="flex items-start gap-3">
        <span
          class="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
          :class="{
            'bg-brand text-white': tone === 'running',
            'bg-success-soft text-success': tone === 'success',
            'bg-warning-soft text-warning': tone === 'warning',
            'bg-danger-soft text-danger': tone === 'danger',
            'bg-surface text-muted': tone === 'muted',
          }"
        >
          <span v-if="tone === 'running'" class="spinner !h-5 !w-5" aria-hidden="true" />
          <AppIcon v-else-if="tone === 'success'" name="check" :size="21" />
          <AppIcon v-else-if="tone === 'danger'" name="x" :size="21" />
          <AppIcon v-else-if="tone === 'warning'" name="alert" :size="21" />
          <AppIcon v-else name="timer" :size="21" />
        </span>
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-[11px] font-semibold uppercase tracking-[0.14em]" :class="tone === 'running' || tone === 'success' ? 'text-brand' : tone === 'warning' ? 'text-warning' : tone === 'danger' ? 'text-danger' : 'text-muted'">Step 03 · {{ statusLabel(job?.status ?? 'queued') }}</span>
            <span v-if="job" class="badge-neutral !py-0.5">{{ job.outputSpec.format === 'drone-pack' ? 'App 离线包' : job.outputSpec.format === 'mbtiles' ? 'MBTiles' : '工作文件' }}</span>
          </div>
          <h2 id="job-title" class="mt-1.5 text-lg font-semibold leading-7 tracking-[-0.015em] text-ink" role="status" aria-live="polite">{{ title }}</h2>
          <p v-if="description" class="mt-1 text-xs leading-5 text-muted">{{ description }}</p>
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
              'bg-line': index > stageIndex && (tone !== 'danger' || index <= stageIndex),
            }"
          />
          <div class="mt-1.5 hidden truncate text-center text-[10px] font-medium text-muted sm:block">{{ name }}</div>
        </div>
      </div>
    </div>

    <div class="space-y-4 p-5 sm:p-6">
      <div v-if="job" class="rounded-xl border border-line bg-surface-soft p-3.5">
        <div class="flex items-center justify-between gap-3">
          <div class="text-xs font-semibold text-ink">空域抓取</div>
          <span class="mono text-[11px] text-muted">{{ fetchDone }} / {{ fetchTotal }} root</span>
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
          <div><dt class="text-[11px] text-muted">已检查</dt><dd class="mt-0.5 font-semibold text-ink">{{ fetchDone }} / {{ fetchTotal || '—' }}</dd></div>
          <div><dt class="text-[11px] text-muted">有数据</dt><dd class="mt-0.5 font-semibold text-ink">{{ job.fetch.rootsWithData }}</dd></div>
          <div><dt class="text-[11px] text-muted">实际 HTTP</dt><dd class="mt-0.5 font-semibold text-ink">{{ job.fetch.actualHttpRequests }}</dd></div>
          <div><dt class="text-[11px] text-muted">重试</dt><dd class="mt-0.5 font-semibold text-ink">{{ job.fetch.retries }}</dd></div>
          <div><dt class="text-[11px] text-muted">无数据 root</dt><dd class="mt-0.5 font-semibold text-ink">{{ job.fetch.rootsEmpty }}</dd></div>
          <div><dt class="text-[11px] text-muted">Cells</dt><dd class="mt-0.5 font-semibold text-ink">{{ job.fetch.cells }}</dd></div>
          <div class="col-span-2"><dt class="text-[11px] text-muted">请求说明</dt><dd class="mt-0.5 text-[11px] leading-5 text-muted">HTTP 数含每组重试与 token 刷新后重发，不等同于 root 尝试次数</dd></div>
        </dl>
      </div>

      <div v-if="job && !isWorkspaceOnly" class="rounded-xl border border-line bg-surface-soft p-3.5">
        <div class="flex items-center justify-between gap-3">
          <div class="text-xs font-semibold text-ink">{{ isPack ? '渲染、打包与校验' : '生成 MBTiles' }}</div>
          <span v-if="isPack" class="badge-neutral !py-0.5">{{ job.export.state === 'complete' ? '已校验' : job.export.state === 'verifying' ? '校验中' : job.export.state === 'failed' ? '生成失败' : job.export.state === 'pending' ? '等待抓取' : '进行中' }}</span>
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
              :class="job.export.state === 'failed' ? 'bg-warning' : job.export.state === 'complete' ? 'bg-success' : job.export.state === 'verifying' ? 'bg-brand' : 'bg-brand'"
              :style="{ width: `${exportPercent}%` }"
            />
          </div>
          <div v-else-if="job.export.state === 'running' || job.export.state === 'verifying'" class="loading-bars mt-2.5 h-2 overflow-hidden rounded-full" aria-hidden="true" />
          <dl class="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
            <template v-if="isPack && job.export.state !== 'verifying'">
              <div class="col-span-2"><dt class="text-[11px] text-muted">候选瓦片扫描</dt><dd class="mt-0.5 font-medium text-ink">已检查 {{ job.export.scanned }} / {{ job.export.planned || '—' }} 个候选 · 已生成 {{ job.export.tilesDone }} 个瓦片</dd></div>
            </template>
            <template v-else-if="isPack">
              <div class="col-span-2"><dt class="text-[11px] text-muted">回读校验</dt><dd class="mt-0.5 font-medium text-ink">已校验 {{ job.export.verifyDone }} / {{ job.export.verifyTotal || '—' }} 个条目（含 manifest）</dd></div>
            </template>
            <template v-else>
              <div class="col-span-2"><dt class="text-[11px] text-muted">MBTiles 生成</dt><dd class="mt-0.5 font-medium text-ink">已生成 {{ job.export.tilesDone }} 个瓦片</dd></div>
            </template>
            <div><dt class="text-[11px] text-muted">已写字节</dt><dd class="mt-0.5 font-semibold text-ink">{{ formatBytes(job.export.bytesWritten) }}</dd></div>
            <div v-if="isPack && job.export.state === 'complete'"><dt class="text-[11px] text-muted">校验结果</dt><dd class="mt-0.5 font-semibold text-success">通过</dd></div>
          </dl>
          <p v-if="isPack && job.export.state === 'running'" class="mt-2 text-[11px] leading-5 text-muted">候选瓦片是预检上限，空白瓦片不会写入；实际条目以“已生成”与最终校验为准，因此扫描阶段可能先到 100%。</p>
        </template>
        <p v-else-if="job.export.state === 'pending'" class="mt-2 text-xs text-muted">抓取阶段完成后才开始写临时包；不会在内存中保留所有瓦片。</p>
        <p v-else-if="job.export.state === 'skipped'" class="mt-2 text-xs text-muted">此任务仅保存工作文件，不生成 zip。</p>
      </div>

      <div v-if="job" class="grid grid-cols-3 gap-2.5 rounded-xl border border-line px-3.5 py-3 text-xs">
        <div><div class="text-[11px] text-muted">已用时间</div><div class="mt-1 font-semibold text-ink">{{ formatElapsed(elapsedMs) }}</div></div>
        <div><div class="text-[11px] text-muted">最近更新</div><div class="mt-1 font-semibold text-ink">{{ formatClock(job.updatedAt) }}</div></div>
        <div><div class="text-[11px] text-muted">剩余估算</div><div class="mt-1 font-semibold leading-5 text-ink">{{ running ? eta : '—' }}</div></div>
      </div>

      <div v-if="job?.error && (failed || job.status === 'cancelled')" class="rounded-xl border px-3.5 py-3 text-xs leading-5" :class="job.status === 'export_failed' ? 'border-warning/25 bg-warning-soft text-warning' : 'border-danger/20 bg-danger-soft text-danger'" role="alert">
        <div class="font-semibold">{{ job.error.code }}</div>
        <div class="mt-1">{{ job.error.message }}</div>
        <div v-if="job.status !== 'cancelled'" class="mt-1.5 opacity-80">已完成 {{ fetchDone }} / {{ fetchTotal || '—' }} 个 root{{ job.status === 'export_failed' ? '；抓取结果与工作文件仍保留' : '，可从此处续传' }}。</div>
      </div>

      <div v-if="job?.status === 'cancelled'" class="rounded-lg bg-surface-soft px-3 py-2.5 text-xs leading-5 text-muted">
        已完成的 root 不会重抓；重试会从当前未完成部分继续。取消不会删除已有工作文件。
      </div>

      <div class="flex flex-wrap items-center gap-2.5">
        <button
          v-if="canRetry"
          type="button"
          class="btn-primary min-w-0 flex-1"
          :disabled="acting"
          @click="retry"
        >
          <span v-if="acting" class="spinner" aria-hidden="true" />
          <AppIcon v-else name="refresh" :size="17" />
          {{ retryLabel }}
        </button>
        <button
          v-if="running"
          type="button"
          class="btn-danger min-w-0 flex-1"
          :disabled="acting || job?.status === 'cancelling'"
          @click="cancel"
        >
          <span v-if="acting || job?.status === 'cancelling'" class="spinner" aria-hidden="true" />
          {{ job?.status === 'cancelling' ? '正在取消…' : '取消任务' }}
        </button>
        <button type="button" class="btn-secondary whitespace-nowrap" @click="app.diagnosticsOpen = true">
          <AppIcon name="diagnostics" :size="16" />查看诊断
        </button>
      </div>

      <p class="flex items-start gap-2 rounded-lg bg-surface-soft px-3 py-2.5 text-[11px] leading-5 text-muted">
        <AppIcon name="info" :size="15" class="mt-0.5" />
        <span>关闭此页面不会取消任务，服务会继续运行并保持登录；关闭终端或服务会中断任务，重启后记录为“服务中断”，可继续未完成部分。本版本没有“暂停网络请求”的承诺。</span>
      </p>
    </div>
  </section>
</template>
