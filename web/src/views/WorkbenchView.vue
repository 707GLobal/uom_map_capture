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
import { isRunningStatus } from '../util'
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
      <div class="mx-auto flex max-w-[1480px] items-center gap-2 px-3 py-2.5 sm:gap-3 sm:px-6 lg:px-8">
        <div class="hidden shrink-0 items-center gap-2.5 sm:flex">
          <span class="flex h-9 w-9 items-center justify-center rounded-xl bg-brand text-white shadow-sm"><AppIcon name="layers" :size="20" /></span>
          <div class="hidden text-sm font-semibold tracking-wide text-ink md:block">UOM 空域工作台</div>
        </div>

        <button
          type="button"
          class="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg border border-brand/20 bg-brand-soft/65 px-2.5 text-sm font-semibold text-brand-strong transition hover:border-brand/45 hover:bg-brand-soft"
          title="查看与切换任务记录"
          @click="app.historyOpen = true"
        >
          <AppIcon name="history" :size="17" />
          <span class="hidden sm:inline">任务记录</span>
          <span class="sm:hidden">任务</span>
          <span v-if="app.jobs.length" class="hidden min-w-5 items-center justify-center rounded-full bg-surface px-1.5 py-0.5 text-[10px] font-bold text-brand-strong sm:inline-flex">{{ app.jobs.length }}</span>
        </button>

        <span class="min-w-0 flex-1" />

        <div class="flex shrink-0 items-center gap-1 sm:gap-1.5">
          <LoggingToggle />
          <button type="button" class="flex h-9 w-9 items-center justify-center rounded-lg border border-line bg-surface text-muted transition hover:border-brand/40 hover:bg-brand-soft hover:text-brand-strong" aria-label="日志与诊断" title="日志与诊断" @click="app.diagnosticsOpen = true">
            <AppIcon name="diagnostics" :size="18" />
          </button>
        </div>

        <div class="flex min-w-0 shrink-0 items-center gap-1 rounded-xl border border-line bg-surface-soft p-1">
          <span class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-brand-soft text-xs font-bold text-brand-strong" :title="accountLabel">{{ accountInitial }}</span>
          <span class="hidden max-w-[120px] truncate px-1 text-xs font-medium text-ink lg:block" :title="accountLabel">{{ accountLabel }}</span>
          <button
            type="button"
            class="flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted transition hover:bg-danger-soft hover:text-danger disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent disabled:hover:text-muted"
            :disabled="running || app.busyLogout"
            :title="running ? '请先等待任务结束或取消，再退出登录' : '退出登录并清空本轮流程状态'"
            @click="signOut"
          >
            <span v-if="app.busyLogout" class="spinner" aria-hidden="true" />
            <AppIcon v-else name="logout" :size="17" />
            <span class="hidden xl:inline">退出</span>
          </button>
        </div>
      </div>
    </header>

    <main class="mx-auto max-w-[1480px] px-3 pb-10 pt-4 sm:px-6 lg:px-8">
      <StepBar />

      <div v-if="interruptedBanner" class="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/25 bg-warning-soft px-4 py-3 text-xs leading-5 text-warning" role="status">
        <span class="flex items-start gap-2"><AppIcon name="alert" :size="16" class="mt-0.5" /><span>上次任务已中断，已完成 {{ job?.fetch.done ?? 0 }} / {{ job?.fetch.total || '—' }} root。</span></span>
        <button type="button" class="rounded-lg border border-current/30 px-2.5 py-1.5 font-semibold hover:bg-white/30" @click="app.step = 3">继续任务</button>
      </div>

      <div class="mt-4 grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(360px,400px)] xl:gap-5">
        <div class="min-w-0 lg:min-h-[560px]">
          <MapCanvas />
        </div>
        <div class="min-w-0 lg:sticky lg:top-[88px] lg:max-h-[calc(100vh-108px)] lg:overflow-y-auto lg:rounded-2xl lg:[scrollbar-width:thin]">
          <RangePanel v-if="app.step === 1" />
          <OutputPanel v-else-if="app.step === 2" />
          <JobPanel v-else-if="app.step === 3" />
          <CompletionPanel v-else />
        </div>
      </div>

    </main>
  </div>
</template>
