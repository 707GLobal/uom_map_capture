<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from 'vue'
import {
  app,
  currentJobSync,
  loadJobs,
  logout,
  refreshAuth,
  refreshCurrentJob,
  saveDraft,
} from '../store'
import { isRunningStatus, statusLabel } from '../util'
import MapCanvas from '../components/MapCanvas.vue'
import StepBar from '../components/StepBar.vue'
import RangePanel from '../components/RangePanel.vue'
import OutputPanel from '../components/OutputPanel.vue'
import JobPanel from '../components/JobPanel.vue'
import CompletionPanel from '../components/CompletionPanel.vue'
import LoggingToggle from '../components/LoggingToggle.vue'
import AppIcon from '../components/AppIcon.vue'

let pollTimer: number | null = null
let authTimer: number | null = null
let saveTimer: number | null = null
let polling = false
let stopDraftWatch: (() => void) | null = null

const job = computed(() => currentJobSync())
const activeJob = computed(() => app.jobs.find((item) => isRunningStatus(item.status)) ?? null)
const running = computed(() => Boolean(activeJob.value))
const accountLabel = computed(() => app.auth?.username || 'UOM 用户')
const accountInitial = computed(() => accountLabel.value.slice(0, 1).toUpperCase())

const taskPill = computed<{ text: string; cls: string }>(() => {
  const active = activeJob.value
  if (active) {
    if (active.status === 'authorizing' || active.status === 'fetching' || active.status === 'queued') return { text: '抓取中', cls: 'badge-brand' }
    if (active.status === 'exporting' || active.status === 'verifying') return { text: '导出中', cls: 'badge-brand' }
    if (active.status === 'cancelling') return { text: '正在取消', cls: 'badge-neutral' }
  }
  const current = job.value
  if (!current) return { text: '空闲', cls: 'badge-neutral' }
  if (current.status === 'completed') return { text: '已完成', cls: 'badge-success' }
  if (current.status === 'completed_empty') return { text: '空结果', cls: 'badge-warning' }
  return { text: '需处理', cls: 'badge-warning' }
})

const interruptedBanner = computed(
  () => job.value?.status === 'interrupted' && app.step !== 3,
)

onMounted(() => {
  stopDraftWatch = watch(
    () => app.draft,
    () => {
      if (saveTimer !== null) window.clearTimeout(saveTimer)
      saveTimer = window.setTimeout(() => saveDraft(), 180)
    },
    { deep: true },
  )
  pollTimer = window.setInterval(() => void poll(), 700)
  authTimer = window.setInterval(() => void refreshAuth(), 30_000)
  void loadJobs()
  void poll()
})

onBeforeUnmount(() => {
  if (pollTimer !== null) window.clearInterval(pollTimer)
  if (authTimer !== null) window.clearInterval(authTimer)
  if (saveTimer !== null) window.clearTimeout(saveTimer)
  stopDraftWatch?.()
  saveDraft()
})

async function poll(): Promise<void> {
  if (polling || !app.currentJobId) return
  const current = currentJobSync()
  if (!current || !isRunningStatus(current.status)) return
  polling = true
  try {
    await refreshCurrentJob()
  } finally {
    polling = false
  }
}

async function signOut(): Promise<void> {
  if (running.value || app.busyLogout) return
  await logout()
}
</script>

<template>
  <div class="view-enter min-h-screen bg-canvas">
    <header class="sticky top-0 z-30 border-b border-line/85 bg-surface/90 backdrop-blur-xl">
      <div class="mx-auto flex max-w-[1480px] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 sm:px-6 lg:px-8">
        <div class="flex shrink-0 items-center gap-2.5">
          <span class="flex h-9 w-9 items-center justify-center rounded-xl bg-brand text-white shadow-sm"><AppIcon name="layers" :size="20" /></span>
          <div class="leading-tight">
            <div class="text-sm font-semibold tracking-wide text-ink">UOM 空域工作台</div>
            <div class="mt-0.5 hidden text-[10px] text-muted sm:block">本机任务 · 阶段可追溯</div>
          </div>
        </div>

        <span class="mx-1 hidden h-6 w-px bg-line md:block" aria-hidden="true" />
        <button
          type="button"
          :class="taskPill.cls"
          class="!min-h-8 gap-1.5 !px-2.5 !py-1"
          title="查看任务记录"
          @click="app.historyOpen = true"
        >
          <span v-if="running" class="spinner !h-3 !w-3" aria-hidden="true" />
          <span v-else class="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
          {{ taskPill.text }}
        </button>

        <span class="flex-1" />

        <div class="flex min-w-0 items-center gap-2 rounded-full border border-line bg-surface-soft py-1 pl-1 pr-2.5">
          <span class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-brand-soft text-xs font-bold text-brand-strong">{{ accountInitial }}</span>
          <span class="max-w-[120px] truncate text-xs font-medium text-ink" :title="accountLabel">{{ accountLabel }}</span>
        </div>

        <LoggingToggle />

        <div class="flex items-center gap-1">
          <button type="button" class="relative flex h-10 w-10 items-center justify-center rounded-lg text-muted transition hover:bg-brand-soft hover:text-brand-strong" aria-label="日志与诊断" title="日志与诊断" @click="app.diagnosticsOpen = true">
            <AppIcon name="diagnostics" :size="19" />
            <span v-if="app.logging?.enabled" class="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-success" aria-hidden="true" />
          </button>
          <button type="button" class="flex h-10 w-10 items-center justify-center rounded-lg text-muted transition hover:bg-brand-soft hover:text-brand-strong" aria-label="任务记录" title="任务记录" @click="app.historyOpen = true">
            <AppIcon name="history" :size="19" />
          </button>
          <button
            type="button"
            class="flex h-10 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-muted transition hover:bg-danger-soft hover:text-danger disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent disabled:hover:text-muted"
            :disabled="running || app.busyLogout"
            :title="running ? '请先等待任务结束或取消，再退出登录' : '退出登录并清空本轮流程状态'"
            @click="signOut"
          >
            <span v-if="app.busyLogout" class="spinner" aria-hidden="true" />
            <AppIcon v-else name="logout" :size="17" />
            <span class="hidden sm:inline">退出</span>
          </button>
        </div>
      </div>
    </header>

    <main class="mx-auto max-w-[1480px] px-3 pb-10 pt-4 sm:px-6 lg:px-8">
      <StepBar />

      <div v-if="interruptedBanner" class="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/25 bg-warning-soft px-4 py-3 text-xs leading-5 text-warning" role="status">
        <span class="flex items-start gap-2"><AppIcon name="alert" :size="16" class="mt-0.5" /><span>检测到上次服务中断的任务（已完成 {{ job?.fetch.done ?? 0 }} / {{ job?.fetch.total || '—' }} 个 root），工作文件与进度已保留。</span></span>
        <button type="button" class="rounded-lg border border-current/30 px-2.5 py-1.5 font-semibold hover:bg-white/30" @click="app.step = 3">查看并继续</button>
      </div>

      <div class="mt-4 grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(380px,420px)]">
        <div class="min-w-0">
          <MapCanvas />
        </div>
        <div class="min-w-0">
          <RangePanel v-if="app.step === 1" />
          <OutputPanel v-else-if="app.step === 2" />
          <JobPanel v-else-if="app.step === 3" />
          <CompletionPanel v-else />
        </div>
      </div>

      <footer class="mt-6 flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-muted">
        <span>抓取数据与日志只保存在本机；当前账号：{{ accountLabel }}。</span>
        <span>{{ running ? '任务进行中：关闭页面不会停止任务。' : '服务与登录状态会保留到终端退出。' }}</span>
      </footer>
    </main>
  </div>
</template>
