<script setup lang="ts">
import { computed } from 'vue'
import { app, toggleLogging } from '../store'

const enabled = computed(() => app.logging?.enabled === true)
const disabled = computed(() => !app.logging || app.loggingBusy)
</script>

<template>
  <button
    type="button"
    role="switch"
    :aria-checked="enabled"
    :aria-label="`记录原始日志，当前${enabled ? '已记录' : '已关闭'}`"
    :title="`记录原始日志：${enabled ? '已记录' : '已关闭'}`"
    :disabled="disabled"
    class="inline-flex min-h-10 items-center gap-2 rounded-full border border-line bg-surface px-2.5 py-1.5 text-left text-xs font-medium text-ink transition hover:border-brand/40 disabled:opacity-60"
    @click="toggleLogging(!enabled)"
  >
    <span
      class="relative inline-flex h-5 w-9 shrink-0 rounded-full bg-line-strong transition-colors duration-200"
      :class="{ '!bg-brand': enabled }"
      aria-hidden="true"
    >
      <span
        class="absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform duration-200"
        :class="{ 'translate-x-4': enabled }"
      />
    </span>
    <span class="hidden lg:inline">记录原始日志</span>
    <span class="hidden sm:inline lg:hidden">原始日志</span>
    <span :class="enabled ? 'badge-success' : 'badge-neutral'" class="hidden !px-2 !py-0.5 sm:inline-flex">
      <span v-if="enabled" class="h-1.5 w-1.5 rounded-full bg-success" aria-hidden="true" />
      {{ enabled ? '已记录' : '已关闭' }}
    </span>
  </button>
</template>
