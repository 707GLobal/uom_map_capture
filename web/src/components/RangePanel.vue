<script setup lang="ts">
import { computed, ref } from 'vue'
import { app } from '../store'
import { approximateAreaKm2, isBBoxWithinChina, rootCountForBBox } from '../geo'
import type { BBox } from '../types'
import { formatCoord, isValidBBoxShape } from '../util'
import AppIcon from './AppIcon.vue'
import CollapsePanel from './CollapsePanel.vue'

type BBoxKey = keyof BBox
const preciseOpen = ref(false)

const bounds = computed<BBox>(() => {
  if (app.draft.bbox) return app.draft.bbox
  const [lng, lat] = app.draft.view.center
  return { minLng: lng - 0.04, minLat: lat - 0.04, maxLng: lng + 0.04, maxLat: lat + 0.04 }
})

const center = computed<[number, number] | null>(() => {
  if (!app.draft.bbox) return null
  return [(app.draft.bbox.minLng + app.draft.bbox.maxLng) / 2, (app.draft.bbox.minLat + app.draft.bbox.maxLat) / 2]
})

const roots = computed(() => (isValidBBoxShape(app.draft.bbox) ? rootCountForBBox(app.draft.bbox) : 0))
const requests = computed(() => roots.value * 6)
const areaKm2 = computed(() => (isValidBBoxShape(app.draft.bbox) ? approximateAreaKm2(app.draft.bbox) : 0))

const validationError = computed(() => {
  const b = app.draft.bbox
  if (!b) return ''
  if (![b.minLng, b.minLat, b.maxLng, b.maxLat].every(Number.isFinite)) return '四至必须是有效数字'
  if (b.minLng < -180 || b.maxLng > 180 || b.minLat < -85.0511 || b.maxLat > 85.0511) return '经纬度超出有效范围'
  if (b.minLng >= b.maxLng || b.minLat >= b.maxLat) return '最小值必须小于最大值'
  if (!isBBoxWithinChina(b)) return '仅支持中国境内范围'
  const limits = app.workbench?.limits
  if (limits && (b.maxLng - b.minLng) * (b.maxLat - b.minLat) < limits.minAreaDeg2) return '范围太小'
  return ''
})

const rangeWarning = computed(() => {
  if (!isValidBBoxShape(app.draft.bbox) || validationError.value) return ''
  const limits = app.workbench?.limits
  if (!limits) return ''
  if (roots.value > limits.maxRoots) return `当前 ${roots.value} 个 root，超过单任务上限 ${limits.maxRoots} 个；开始任务前需缩小范围`
  if (requests.value > limits.maxExpectedWmsRequests) return `当前约 ${requests.value} 次请求，超过单任务上限 ${limits.maxExpectedWmsRequests} 次；开始任务前需缩小范围`
  return ''
})

const estimate = computed(() => {
  if (!isValidBBoxShape(app.draft.bbox) || validationError.value) return '—'
  const qps = Number(app.draft.qps) || 3
  const low = Math.max(1, Math.ceil(requests.value / qps))
  const high = Math.max(low + 2, Math.ceil((requests.value * 1.6) / qps) + 15)
  return `${low}–${high} 秒`
})

function updateCoord(key: BBoxKey, event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  const next = { ...bounds.value, [key]: value }
  app.draft.bbox = next
  if (isValidBBoxShape(next)) {
    app.draft.view.center = [(next.minLng + next.maxLng) / 2, (next.minLat + next.maxLat) / 2]
  }
}

function next(): void {
  if (validationError.value || !app.draft.bbox) return
  app.step = 2
  window.scrollTo({ top: 0, behavior: 'smooth' })
}
</script>

<template>
  <section class="card view-enter p-5" aria-labelledby="range-title">
    <div class="flex items-center justify-between gap-3">
      <h2 id="range-title" class="text-lg font-semibold text-ink">框选范围</h2>
      <span class="badge-neutral !py-0.5">WGS-84</span>
    </div>

    <template v-if="center">
      <div class="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted">
        <span class="mono">中心 {{ center[1].toFixed(5) }}, {{ center[0].toFixed(5) }}</span>
        <span>面积 {{ areaKm2 < 1 ? areaKm2.toFixed(3) : areaKm2.toFixed(1) }} km²</span>
      </div>
      <dl class="mt-3 grid grid-cols-2 gap-2">
        <div class="rounded-lg bg-surface-soft px-3 py-2.5">
          <dt class="text-[11px] text-muted">西南角</dt>
          <dd class="mono mt-1 text-xs text-ink">{{ formatCoord(bounds.minLng) }}, {{ formatCoord(bounds.minLat) }}</dd>
        </div>
        <div class="rounded-lg bg-surface-soft px-3 py-2.5">
          <dt class="text-[11px] text-muted">东北角</dt>
          <dd class="mono mt-1 text-xs text-ink">{{ formatCoord(bounds.maxLng) }}, {{ formatCoord(bounds.maxLat) }}</dd>
        </div>
      </dl>
      <dl class="mt-4 grid grid-cols-3 divide-x divide-line rounded-lg border border-line py-3 text-center">
        <div><dt class="text-[11px] text-muted">Z9 Root</dt><dd class="mt-1 text-base font-semibold text-ink">{{ roots }}</dd></div>
        <div><dt class="text-[11px] text-muted">WMS 请求</dt><dd class="mt-1 text-base font-semibold text-ink">{{ requests }}</dd></div>
        <div><dt class="text-[11px] text-muted">预计耗时</dt><dd class="mt-1 text-base font-semibold text-ink">{{ estimate }}</dd></div>
      </dl>
    </template>
    <div v-else class="mt-4 flex items-center gap-3 rounded-xl border border-dashed border-line-strong bg-surface-soft px-4 py-6 text-sm text-muted">
      <AppIcon name="map" :size="20" />
      点击「框选」后在地图上拖拽
    </div>

    <div v-if="validationError" class="mt-3 text-xs text-danger" role="alert">{{ validationError }}</div>
    <div v-if="rangeWarning" class="mt-3 text-xs leading-5 text-warning" role="status">{{ rangeWarning }}</div>

    <div class="mt-4">
      <button type="button" class="flex w-full items-center justify-between py-2 text-sm font-medium text-ink" :aria-expanded="preciseOpen" aria-controls="precise-panel" @click="preciseOpen = !preciseOpen">
        <span class="flex items-center gap-2"><AppIcon name="key" :size="16" class="text-muted" />精确输入</span>
        <AppIcon name="chevronDown" :size="16" class="text-muted transition-transform duration-200" :class="{ 'rotate-180': preciseOpen }" />
      </button>
      <CollapsePanel id="precise-panel" :open="preciseOpen">
        <div class="mt-1 rounded-xl border border-line p-3.5">
          <div class="grid grid-cols-2 gap-3">
            <label class="block">
              <span class="field-label !text-xs">最小经度</span>
              <input class="field-input !min-h-10 !text-xs" type="number" step="any" inputmode="decimal" :value="bounds.minLng" @change="updateCoord('minLng', $event)" />
            </label>
            <label class="block">
              <span class="field-label !text-xs">最小纬度</span>
              <input class="field-input !min-h-10 !text-xs" type="number" step="any" inputmode="decimal" :value="bounds.minLat" @change="updateCoord('minLat', $event)" />
            </label>
            <label class="block">
              <span class="field-label !text-xs">最大经度</span>
              <input class="field-input !min-h-10 !text-xs" type="number" step="any" inputmode="decimal" :value="bounds.maxLng" @change="updateCoord('maxLng', $event)" />
            </label>
            <label class="block">
              <span class="field-label !text-xs">最大纬度</span>
              <input class="field-input !min-h-10 !text-xs" type="number" step="any" inputmode="decimal" :value="bounds.maxLat" @change="updateCoord('maxLat', $event)" />
            </label>
          </div>
        </div>
      </CollapsePanel>
    </div>

    <button type="button" class="btn-primary mt-5 w-full" :disabled="!app.draft.bbox || Boolean(validationError)" @click="next">
      下一步 · 选择输出 <AppIcon name="arrowRight" :size="17" />
    </button>
  </section>
</template>
