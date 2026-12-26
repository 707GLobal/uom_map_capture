<script setup lang="ts">
import { computed, ref } from 'vue'
import { app } from '../store'
import { approximateAreaKm2, rootCountForBBox } from '../geo'
import type { BBox } from '../types'
import { formatCoord, isValidBBoxShape } from '../util'
import AppIcon from './AppIcon.vue'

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
  const values = [b.minLng, b.minLat, b.maxLng, b.maxLat]
  if (!values.every(Number.isFinite)) return '四至必须是有限数字'
  if (b.minLng < -180 || b.maxLng > 180 || b.minLat < -85.0511 || b.maxLat > 85.0511) {
    return '经度需在 -180..180、纬度需在 -85.05..85.05 内'
  }
  if (b.minLng >= b.maxLng || b.minLat >= b.maxLat) return '最小经/纬度必须小于最大值'
  const limits = app.workbench?.limits
  if (limits && (b.maxLng - b.minLng) * (b.maxLat - b.minLat) < limits.minAreaDeg2) {
    return '框选范围太小，请拖大一些或提高经纬度精度'
  }
  if (limits && roots.value > limits.maxRoots) {
    return `范围覆盖 ${roots.value} 个 z9 root，超过单任务 ${limits.maxRoots} 个上限；请缩小范围或拆分任务`
  }
  if (limits && requests.value > limits.maxExpectedWmsRequests) {
    return `预计 ${requests.value} 次 WMS 请求，超过单任务 ${limits.maxExpectedWmsRequests} 次上限；请缩小范围`
  }
  return ''
})

const estimate = computed(() => {
  if (!isValidBBoxShape(app.draft.bbox) || validationError.value) return ''
  const qps = Number(app.draft.qps) || 3
  const low = Math.max(1, Math.ceil(requests.value / qps))
  const high = Math.max(low + 2, Math.ceil((requests.value * 1.6) / qps) + 15)
  return `预计 ${roots.value} 个 z9 root · 约 ${requests.value} 次 WMS 请求（不含重试）· 理想网络约 ${low}–${high} 秒，实际受重试、token 刷新与导出影响`
})

function updateCoord(key: BBoxKey, event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  const next = { ...bounds.value, [key]: value }
  app.draft.bbox = next
  // 精确输入后让地图跟随范围；只更新当前草稿视图，不写凭据、不刷新整页。
  if (isValidBBoxShape(next)) {
    app.draft.view.center = [(next.minLng + next.maxLng) / 2, (next.minLat + next.maxLat) / 2]
  }
}

function clearRange(): void {
  app.draft.bbox = null
}

function next(): void {
  if (validationError.value) return
  if (!app.draft.bbox) return
  app.step = 2
  window.scrollTo({ top: 0, behavior: 'smooth' })
}
</script>

<template>
  <section class="card view-enter p-5 sm:p-6" aria-labelledby="range-title">
    <div class="flex items-start justify-between gap-4">
      <div>
        <div class="text-xs font-semibold uppercase tracking-[0.14em] text-brand">Step 01</div>
        <h2 id="range-title" class="mt-1.5 text-xl font-semibold tracking-[-0.02em] text-ink">在地图上框选范围</h2>
        <p class="section-copy">拖拽画出矩形，拖动四角调整；需要精确定位时展开下方四至输入。</p>
      </div>
      <span class="badge-brand mt-1">WGS-84</span>
    </div>

    <div class="mt-6 rounded-xl border border-line bg-surface-soft p-4">
      <template v-if="center">
        <div class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-2 text-sm font-semibold text-ink">
            <span class="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-soft text-brand-strong"><AppIcon name="pin" :size="17" /></span>
            已选范围
          </div>
          <button type="button" class="text-xs font-medium text-muted hover:text-danger" @click="clearRange">清除</button>
        </div>
        <dl class="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
          <div class="col-span-2 sm:col-span-1">
            <dt class="text-[11px] text-muted">中心点（经度, 纬度）</dt>
            <dd class="mono mt-1 text-[13px] font-medium text-ink">{{ center[0].toFixed(5) }}, {{ center[1].toFixed(5) }}</dd>
          </div>
          <div class="col-span-2 sm:col-span-1">
            <dt class="text-[11px] text-muted">近似面积</dt>
            <dd class="mt-1 text-[13px] font-medium text-ink">{{ areaKm2 < 1 ? areaKm2.toFixed(3) : areaKm2.toFixed(1) }} km²</dd>
          </div>
          <div>
            <dt class="text-[11px] text-muted">西 · 南</dt>
            <dd class="mono mt-1 text-xs text-ink">{{ formatCoord(bounds.minLng) }}, {{ formatCoord(bounds.minLat) }}</dd>
          </div>
          <div>
            <dt class="text-[11px] text-muted">东 · 北</dt>
            <dd class="mono mt-1 text-xs text-ink">{{ formatCoord(bounds.maxLng) }}, {{ formatCoord(bounds.maxLat) }}</dd>
          </div>
        </dl>
      </template>
      <div v-else class="flex flex-col items-center py-4 text-center">
        <span class="flex h-11 w-11 items-center justify-center rounded-full border border-dashed border-line-strong bg-surface text-muted"><AppIcon name="map" :size="21" /></span>
        <div class="mt-3 text-sm font-medium text-ink">还没有选择范围</div>
        <p class="mt-1 max-w-xs text-xs leading-5 text-muted">在地图卡片上拖拽，或在下方“精确输入”填写四至。即使底图不可用也可以完成。</p>
      </div>
    </div>

    <div v-if="validationError" class="mt-3 rounded-lg border border-danger/20 bg-danger-soft px-3 py-2.5 text-xs leading-5 text-danger" role="alert">
      {{ validationError }}
    </div>

    <div v-if="estimate" class="mt-4 rounded-xl border border-brand/15 bg-brand-soft/65 px-4 py-3 text-xs leading-5 text-brand-strong">
      {{ estimate }}
    </div>

    <details class="group mt-4 rounded-xl border border-line" :open="preciseOpen" @toggle="preciseOpen = ($event.target as HTMLDetailsElement).open">
      <summary class="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-sm font-medium text-ink [&::-webkit-details-marker]:hidden">
        <span class="flex items-center gap-2"><AppIcon name="key" :size="16" class="text-muted" />精确输入四至</span>
        <AppIcon name="chevronDown" :size="16" class="text-muted transition-transform group-open:rotate-180" />
      </summary>
      <div class="border-t border-line px-4 pb-4 pt-3">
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
        <p class="field-hint">输入会在失焦或回车后更新地图选择；不会改变底图坐标系。未框选时以当前地图中心生成初始四至。</p>
      </div>
    </details>

    <div class="mt-5 flex items-start gap-2 rounded-lg bg-surface-soft px-3 py-2.5 text-[11px] leading-5 text-muted">
      <AppIcon name="info" :size="15" class="mt-0.5" />
      <span>键盘：聚焦地图后方向键平移，+ / − 缩放，空格 + 拖拽平移，Esc 清除。底图只用于定位，不等同于 UOM 抓取数据。</span>
    </div>

    <button type="button" class="btn-primary mt-5 w-full" :disabled="!app.draft.bbox || Boolean(validationError)" @click="next">
      下一步：选择输出 <AppIcon name="arrowRight" :size="17" />
    </button>
  </section>
</template>
