<script setup lang="ts">
import { app } from '../store'
import AppIcon from './AppIcon.vue'
import LoggingToggle from './LoggingToggle.vue'
</script>

<template>
  <div class="flex shrink-0 items-center gap-1 sm:gap-1.5" role="group" aria-label="日志记录与诊断">
    <LoggingToggle />
    <button
      type="button"
      class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-muted transition hover:border-brand/40 hover:bg-brand-soft hover:text-brand-strong"
      aria-label="日志与诊断"
      title="日志与诊断"
      @click="app.diagnosticsOpen = true"
    >
      <AppIcon name="diagnostics" :size="18" />
    </button>
  </div>
</template>
