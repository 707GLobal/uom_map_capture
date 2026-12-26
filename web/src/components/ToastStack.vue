<script setup lang="ts">
import { app, dismissToast } from '../store'
import AppIcon from './AppIcon.vue'

function icon(name: string): string {
  if (name === 'success') return 'check'
  if (name === 'error') return 'alert'
  if (name === 'warning') return 'alert'
  return 'info'
}
</script>

<template>
  <Teleport to="body">
    <div class="pointer-events-none fixed inset-x-0 top-4 z-[100] flex flex-col items-center gap-2 px-4" aria-live="polite" aria-atomic="false">
      <TransitionGroup name="toast">
        <div
          v-for="toast in app.toasts"
          :key="toast.id"
          class="pointer-events-auto flex max-w-[min(560px,calc(100vw-32px))] items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm shadow-lg backdrop-blur"
          :class="{
            'border-success/25 bg-success-soft/97 text-success': toast.kind === 'success',
            'border-danger/25 bg-danger-soft/97 text-danger': toast.kind === 'error',
            'border-warning/25 bg-warning-soft/97 text-warning': toast.kind === 'warning',
            'border-line bg-surface/97 text-ink': toast.kind === 'info',
          }"
          role="status"
        >
          <AppIcon :name="icon(toast.kind)" :size="18" class="mt-0.5" />
          <span class="min-w-0 flex-1 leading-6">{{ toast.message }}</span>
          <button type="button" class="mt-0.5 rounded p-0.5 opacity-65 hover:opacity-100" aria-label="关闭提示" @click="dismissToast(toast.id)">
            <AppIcon name="x" :size="15" />
          </button>
        </div>
      </TransitionGroup>
    </div>
  </Teleport>
</template>

<style scoped>
.toast-enter-active,
.toast-leave-active {
  transition: opacity 180ms ease, transform 180ms ease;
}
.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translateY(-8px);
}
</style>
