<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { app, bootstrap } from './store'
import LoginView from './views/LoginView.vue'
import WorkbenchView from './views/WorkbenchView.vue'
import ToastStack from './components/ToastStack.vue'
import HistoryDrawer from './components/HistoryDrawer.vue'
import DiagnosticsDrawer from './components/DiagnosticsDrawer.vue'
import AppIcon from './components/AppIcon.vue'
import { initTheme } from './theme'

initTheme()

const workspaceReady = computed(
  () => Boolean(app.auth?.authenticated && app.auth.mapAuthorization === 'ready'),
)

onMounted(() => {
  void bootstrap()
})
</script>

<template>
  <div v-if="app.bootStatus === 'loading'" class="flex min-h-screen items-center justify-center bg-canvas px-6">
    <div class="flex flex-col items-center text-center">
      <span class="flex h-12 w-12 items-center justify-center rounded-2xl bg-brand text-white shadow-sm"><AppIcon name="layers" :size="25" /></span>
      <h1 class="mt-4 text-lg font-semibold tracking-wide text-ink">UOM 空域工作台</h1>
      <p class="mt-2 flex items-center gap-2 text-sm text-muted"><span class="spinner text-brand" aria-hidden="true" />正在读取本机会话与任务记录…</p>
    </div>
  </div>
  <div v-else-if="app.bootStatus === 'fatal'" class="flex min-h-screen items-center justify-center bg-canvas px-6">
    <div class="card w-full max-w-lg p-7 text-center">
      <span class="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-danger-soft text-danger"><AppIcon name="alert" :size="24" /></span>
      <h1 class="mt-4 text-xl font-semibold text-ink">无法连接本地工作台</h1>
      <p class="mt-2 text-sm leading-6 text-muted">{{ app.bootError }}</p>
      <button type="button" class="btn-primary mt-5" @click="bootstrap"><AppIcon name="refresh" :size="17" />重试连接</button>
    </div>
  </div>
  <template v-else-if="workspaceReady">
    <WorkbenchView />
  </template>
  <template v-else>
    <LoginView />
  </template>
  <ToastStack />
  <HistoryDrawer />
  <DiagnosticsDrawer />
</template>
