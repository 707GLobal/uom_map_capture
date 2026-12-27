<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = defineProps<{ open: boolean }>()

const panel = ref<HTMLElement | null>(null)
let animation: Animation | null = null

function prefersReducedMotion(): boolean {
  try {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

function stopAnimation(): void {
  if (!animation) return
  animation.onfinish = null
  animation.oncancel = null
  try {
    const pending = animation.cancel() as unknown as Promise<void> | undefined
    if (pending && typeof pending.catch === 'function') void pending.catch(() => undefined)
  } catch {
    /* cancel 只是中断动画，不应影响折叠状态 */
  }
  animation = null
}

function settle(open: boolean): void {
  const el = panel.value
  if (!el) return
  stopAnimation()
  el.style.height = open ? 'auto' : '0px'
  el.style.opacity = open ? '1' : '0'
}

/**
 * 用显式像素高度驱动 Web Animations，而不是对 grid-template-rows 做插值：
 * 内容高度变化时先在 `auto` 状态量出目标值，再动画到目标，避免展开期间再次撑开导致跳动。
 */
async function animate(open: boolean): Promise<void> {
  const el = panel.value
  if (!el) return
  await nextTick()
  if (!el.isConnected) return

  const current = el.getBoundingClientRect().height
  const currentOpacity = Number(getComputedStyle(el).opacity) || 0
  stopAnimation()

  if (typeof el.animate !== 'function' || prefersReducedMotion()) {
    settle(open)
    return
  }

  el.style.height = 'auto'
  el.style.opacity = '1'
  const target = el.getBoundingClientRect().height
  el.style.height = `${open ? Math.min(current, target) : current}px`
  el.style.opacity = String(open ? Math.min(currentOpacity, 0.7) : currentOpacity)
  // 确保起始内联值已经提交，再开始过渡。
  void el.offsetHeight

  const duration = open ? 280 : 210
  animation = el.animate(
    [
      { height: `${open ? Math.min(current, target) : current}px`, opacity: open ? Math.min(currentOpacity, 0.7) : currentOpacity },
      { height: `${open ? target : 0}px`, opacity: open ? 1 : 0 },
    ],
    { duration, easing: open ? 'cubic-bezier(0.22, 1, 0.36, 1)' : 'cubic-bezier(0.4, 0, 0.2, 1)' },
  )
  // cancel() 会以 AbortError 拒绝 finished；显式消费，避免取消动画时出现未处理拒绝。
  void animation.finished?.catch(() => undefined)
  animation.onfinish = () => {
    animation = null
    settle(open)
  }
  animation.oncancel = () => {
    animation = null
  }
}

onMounted(() => settle(props.open))
onBeforeUnmount(stopAnimation)
watch(
  () => props.open,
  (open) => {
    void animate(open)
  },
)
</script>

<template>
  <div
    ref="panel"
    class="collapse-panel"
    :class="{ 'is-open': props.open }"
    :aria-hidden="!props.open"
    :inert="!props.open"
  >
    <div class="collapse-inner">
      <slot />
    </div>
  </div>
</template>

<style scoped>
.collapse-panel {
  height: 0;
  overflow: hidden;
  opacity: 0;
}

.collapse-inner {
  transform: translateY(-4px);
  transition: transform 280ms cubic-bezier(0.22, 1, 0.36, 1);
}

.collapse-panel.is-open .collapse-inner {
  transform: translateY(0);
}
</style>
