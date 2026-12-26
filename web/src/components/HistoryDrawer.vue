<script setup lang="ts">
import { app, selectJob } from '../store'
import type { JobRecord, JobStatus } from '../types'
import { formatCoord, formatDateTime, statusLabel } from '../util'
import AppIcon from './AppIcon.vue'

const badgeClass: Record<JobStatus, string> = {
  queued: 'badge-neutral',
  authorizing: 'badge-brand',
  fetching: 'badge-brand',
  exporting: 'badge-brand',
  verifying: 'badge-brand',
  completed: 'badge-success',
  completed_empty: 'badge-warning',
  fetch_failed: 'badge-warning',
  export_failed: 'badge-warning',
  failed: 'badge-danger',
  cancelling: 'badge-neutral',
  cancelled: 'badge-neutral',
  interrupted: 'badge-warning',
}

function formatLabel(job: JobRecord): string {
  if (job.outputSpec.format === 'drone-pack') return 'App 离线包'
  if (job.outputSpec.format === 'mbtiles') return 'MBTiles'
  return '工作文件'
}

function pick(job: JobRecord): void {
  selectJob(job)
}
</script>

<template>
  <Teleport to="body">
    <div v-if="app.historyOpen" class="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-labelledby="history-title">
      <button type="button" class="absolute inset-0 bg-ink/25 backdrop-blur-[2px]" aria-label="关闭任务记录" @click="app.historyOpen = false" />
      <aside class="view-enter relative flex h-full w-full max-w-[480px] flex-col border-l border-line bg-surface shadow-2xl">
        <header class="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
          <div>
            <h2 id="history-title" class="text-base font-semibold text-ink">任务记录</h2>
            <p class="mt-0.5 text-xs text-muted">记录保存在本机；服务重启后中断任务会出现在这里。</p>
          </div>
          <button type="button" class="flex h-10 w-10 items-center justify-center rounded-lg text-muted hover:bg-surface-soft hover:text-ink" aria-label="关闭" @click="app.historyOpen = false">
            <AppIcon name="x" :size="19" />
          </button>
        </header>
        <div class="flex-1 overflow-y-auto p-4">
          <div v-if="!app.jobs.length" class="flex flex-col items-center py-16 text-center text-sm text-muted">
            <AppIcon name="history" :size="28" class="text-line-strong" />
            <p class="mt-3">还没有任务记录。</p>
          </div>
          <div v-else class="space-y-2.5">
            <button
              v-for="record in app.jobs"
              :key="record.id"
              type="button"
              class="w-full rounded-xl border p-3.5 text-left transition hover:border-brand/45 hover:bg-brand-soft/25"
              :class="record.id === app.currentJobId ? 'border-brand/50 bg-brand-soft/35' : 'border-line bg-surface'"
              @click="pick(record)"
            >
              <div class="flex items-start justify-between gap-3">
                <div class="flex min-w-0 items-center gap-2">
                  <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-surface-soft text-muted"><AppIcon :name="record.outputSpec.format === 'drone-pack' ? 'layers' : record.outputSpec.format === 'mbtiles' ? 'compass' : 'file'" :size="17" /></span>
                  <span class="truncate text-sm font-semibold text-ink">{{ record.export.result?.fileName ?? record.outputSpec.name }}</span>
                </div>
                <span :class="badgeClass[record.status]" class="!py-0.5">{{ statusLabel(record.status) }}</span>
              </div>
              <div class="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted">
                <span>{{ formatDateTime(record.createdAt) }}</span>
                <span aria-hidden="true">·</span>
                <span>{{ formatLabel(record) }}</span>
                <span aria-hidden="true">·</span>
                <span>{{ record.fetch.done }}/{{ record.fetch.total || '—' }} root</span>
                <template v-if="record.fetch.actualHttpRequests"><span aria-hidden="true">·</span><span>{{ record.fetch.actualHttpRequests }} HTTP</span></template>
              </div>
              <div class="mono mt-1.5 text-[10px] leading-4 text-muted">
                经度 {{ formatCoord(record.bbox.minLng) }}–{{ formatCoord(record.bbox.maxLng) }} · 纬度 {{ formatCoord(record.bbox.minLat) }}–{{ formatCoord(record.bbox.maxLat) }}
              </div>
              <div v-if="record.error && record.id !== app.currentJobId" class="mt-1.5 line-clamp-2 text-[11px] leading-5 text-warning">{{ record.error.message }}</div>
            </button>
          </div>
        </div>
      </aside>
    </div>
  </Teleport>
</template>
