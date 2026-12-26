<script setup lang="ts">
import { computed } from 'vue'
import { app, currentJobSync } from '../store'
import { formatCoord, isRunningStatus, isValidBBoxShape, statusLabel } from '../util'
import AppIcon from './AppIcon.vue'

const steps = [
  { n: 1 as const, title: '框选范围', short: '范围' },
  { n: 2 as const, title: '选择输出', short: '输出' },
  { n: 3 as const, title: '抓取与生成', short: '生成' },
  { n: 4 as const, title: '完成', short: '完成' },
]

const job = computed(() => {
  // 让摘要随 app.jobs/currentJobId 的变更重新计算。
  return currentJobSync()
})
const running = computed(() => isRunningStatus(job.value?.status))
const formatName = computed(() => {
  if (app.draft.format === 'mbtiles') return 'MBTiles'
  if (app.draft.format === 'workspace-only') return '工作文件'
  return `${app.draft.name || '未命名'}.zip`
})

function summary(n: 1 | 2 | 3 | 4): string {
  if (n === 1) {
    const b = app.draft.bbox
    if (!isValidBBoxShape(b)) return '尚未框选'
    return `${((b.minLng + b.maxLng) / 2).toFixed(3)}, ${((b.minLat + b.maxLat) / 2).toFixed(3)} · ${formatCoord(b.maxLng - b.minLng)}°`
  }
  if (n === 2) return formatName.value
  if (n === 3) return job.value ? statusLabel(job.value.status) : '尚未开始'
  if (!job.value) return '等待任务完成'
  if (job.value.status === 'completed') return job.value.export.result?.fileName ?? '已生成'
  if (job.value.status === 'completed_empty') return '无空域数据'
  return '等待任务完成'
}

function canGo(n: 1 | 2 | 3 | 4): boolean {
  if (running.value) return n === app.step
  if (n === 1) return true
  if (n === 2) return isValidBBoxShape(app.draft.bbox)
  if (n === 3) return Boolean(job.value)
  return job.value?.status === 'completed' || job.value?.status === 'completed_empty'
}

function go(n: 1 | 2 | 3 | 4): void {
  if (!canGo(n)) return
  app.step = n
}

function state(n: 1 | 2 | 3 | 4): 'current' | 'done' | 'todo' {
  if (app.step === n) return 'current'
  if (n < app.step) return 'done'
  return 'todo'
}
</script>

<template>
  <nav aria-label="抓取与导出阶段" class="rounded-2xl border border-line bg-surface p-1.5 shadow-sm">
    <ol class="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
      <li v-for="step in steps" :key="step.n" class="min-w-0">
        <button
          type="button"
          class="group flex min-h-[56px] w-full items-center gap-2 rounded-xl px-2 py-2 text-left transition sm:min-h-[60px] sm:gap-3 sm:px-3.5"
          :class="{
            'bg-brand text-white shadow-sm': state(step.n) === 'current',
            'hover:bg-brand-soft': state(step.n) === 'done',
            'cursor-default': state(step.n) === 'todo',
            'opacity-55': state(step.n) === 'todo',
          }"
          :disabled="!canGo(step.n)"
          :aria-current="state(step.n) === 'current' ? 'step' : undefined"
          @click="go(step.n)"
        >
          <span
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border text-xs font-bold"
            :class="{
              'border-white/60 bg-white/10 text-white': state(step.n) === 'current',
              'border-success/25 bg-success-soft text-success': state(step.n) === 'done',
              'border-line bg-surface-soft text-muted': state(step.n) === 'todo',
            }"
          >
            <AppIcon v-if="state(step.n) === 'done'" name="check" :size="15" />
            <template v-else>{{ step.n }}</template>
          </span>
          <span class="min-w-0 flex-1">
            <span class="block truncate text-sm font-semibold">
              <span class="sm:hidden">{{ step.short }}</span>
              <span class="hidden sm:inline">{{ step.title }}</span>
            </span>
            <span
              v-if="state(step.n) !== 'current'"
              class="mt-0.5 hidden truncate text-[11px] sm:block"
            >{{ summary(step.n) }}</span>
          </span>
        </button>
      </li>
    </ol>
  </nav>
</template>
