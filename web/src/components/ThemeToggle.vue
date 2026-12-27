<script setup lang="ts">
import { computed } from 'vue'
import { initTheme, themeState, toggleTheme } from '../theme'
import AppIcon from './AppIcon.vue'

initTheme()

const dark = computed(() => themeState.resolved === 'dark')
const actionLabel = computed(() => (dark.value ? '切换到日间模式' : '切换到夜间模式'))
</script>

<template>
  <button
    type="button"
    class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-muted transition hover:border-brand/40 hover:bg-brand-soft hover:text-brand-strong"
    :aria-label="actionLabel"
    :title="actionLabel"
    @click="toggleTheme"
  >
    <AppIcon :name="dark ? 'sun' : 'moon'" :size="18" />
  </button>
</template>
