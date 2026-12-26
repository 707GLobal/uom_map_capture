<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ApiError, api } from '../api'
import { app, markJobRunning, pickDestination, refreshAuth } from '../store'
import { isBBoxWithinChina, rootCountForBBox } from '../geo'
import type { Destination, JobRecord, OutputFormat } from '../types'
import { isValidBBoxShape } from '../util'
import AppIcon from './AppIcon.vue'
import CollapsePanel from './CollapsePanel.vue'

const otherOpen = ref(app.draft.format !== 'drone-pack')
const advancedOpen = ref(false)
const previewName = ref('')
const previewPath = ref('')
const previewDirectory = ref('')
const previewLoading = ref(false)
const previewError = ref('')
const starting = ref(false)
const submitError = ref('')
const fieldErrors = ref<Record<string, string>>({})
let previewTimer: number | null = null
let previewSeq = 0

const selectedDestination = computed<Destination | null>(
  () => app.workbench?.destinations.find((item) => item.id === app.draft.destinationId) ?? null,
)
const extension = computed(() => (app.draft.format === 'drone-pack' ? '.zip' : app.draft.format === 'mbtiles' ? '.mbtiles' : ''))
const shownFileName = computed(() => previewName.value || (app.draft.format === 'workspace-only' ? null : `${app.draft.name}${extension.value}`))
const shownDirectory = computed(() => previewDirectory.value || selectedDestination.value?.path || '')

const validationError = computed(() => {
  if (!isValidBBoxShape(app.draft.bbox)) return '请先返回上一步框选范围'
  if (!isBBoxWithinChina(app.draft.bbox)) return '仅支持中国境内范围，请返回上一步重新框选'
  const limits = app.workbench?.limits
  if (limits) {
    const roots = rootCountForBBox(app.draft.bbox)
    if (roots > limits.maxRoots) return `范围覆盖 ${roots} 个 root，超过单任务 ${limits.maxRoots} 个上限，请返回上一步缩小范围`
    if (roots * 6 > limits.maxExpectedWmsRequests) return `预计 ${roots * 6} 次请求，超过单任务 ${limits.maxExpectedWmsRequests} 次上限，请返回上一步缩小范围`
  }
  if (!app.draft.name.trim()) return '请填写成品名称'
  if (app.draft.name.trim().length > 100) return '成品名称不能超过 100 个字符'
  if (!Number.isFinite(app.draft.qps) || app.draft.qps <= 0 || (limits && app.draft.qps > limits.maxQps)) {
    return `QPS 需在 1–${limits?.maxQps ?? 30} 之间`
  }
  if (![512, 1024, 2048].includes(app.draft.size)) return 'Supertile 只支持 512 / 1024 / 2048'
  if (!Number.isInteger(app.draft.retries) || app.draft.retries < 0 || app.draft.retries > 10) return '重试次数需在 0–10 之间'
  const [minZoom, maxZoom] = app.draft.zooms
  if (!Number.isInteger(minZoom) || !Number.isInteger(maxZoom) || minZoom < 0 || maxZoom > 22 || minZoom > maxZoom) {
    return 'Zoom 需在 0–22 之间，且最小值不大于最大值'
  }
  if (!selectedDestination.value?.available) return '保存目录不可用'
  if (previewError.value) return previewError.value
  return ''
})

onMounted(() => schedulePreview())
onBeforeUnmount(() => {
  if (previewTimer !== null) window.clearTimeout(previewTimer)
})

watch(
  () => [app.draft.name, app.draft.format, app.draft.destinationId],
  () => schedulePreview(),
)

function schedulePreview(): void {
  if (previewTimer !== null) window.clearTimeout(previewTimer)
  previewTimer = window.setTimeout(() => void loadPreview(), 220)
}

async function loadPreview(): Promise<void> {
  const seq = ++previewSeq
  previewLoading.value = true
  previewError.value = ''
  try {
    const data = await api<{ directory: string; fileName: string | null; path: string | null }>('/api/v1/output/preview', {
      method: 'POST',
      body: { name: app.draft.name, format: app.draft.format, destinationId: app.draft.destinationId },
    })
    if (seq !== previewSeq) return
    previewName.value = data.fileName ?? ''
    previewPath.value = data.path ?? ''
    previewDirectory.value = data.directory
  } catch (error) {
    if (seq !== previewSeq) return
    previewError.value = error instanceof Error ? error.message : '无法计算文件名'
  } finally {
    if (seq === previewSeq) previewLoading.value = false
  }
}

function selectFormat(format: OutputFormat): void {
  app.draft.format = format
  if (format === 'workspace-only') app.draft.keepWorkspace = true
  if (format !== 'drone-pack') otherOpen.value = true
}

function setKeep(value: boolean): void {
  app.draft.keepWorkspace = value
}

async function start(): Promise<void> {
  if (starting.value || validationError.value) return
  starting.value = true
  submitError.value = ''
  fieldErrors.value = {}
  try {
    const data = await api<{ job: JobRecord }>('/api/v1/jobs', {
      method: 'POST',
      body: {
        bbox: app.draft.bbox,
        qps: app.draft.qps,
        size: app.draft.size,
        retries: app.draft.retries,
        destinationId: app.draft.destinationId,
        output: {
          format: app.draft.format,
          name: app.draft.name,
          keepWorkspace: app.draft.keepWorkspace,
          zooms: app.draft.zooms,
        },
      },
    })
    markJobRunning(data.job)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.field) fieldErrors.value = { [error.field]: error.message }
      submitError.value = error.message
      if (['SESSION_REQUIRED', 'SESSION_EXPIRED', 'MAP_AUTH_NOT_READY'].includes(error.code)) {
        await refreshAuth()
      }
    } else {
      submitError.value = error instanceof Error ? error.message : '无法开始任务'
    }
  } finally {
    starting.value = false
  }
}
</script>

<template>
  <section class="card view-enter p-5" aria-labelledby="output-title">
    <h2 id="output-title" class="text-lg font-semibold text-ink">选择输出</h2>

    <div class="mt-4">
      <div class="field-label">成品类型</div>
      <button
        type="button"
        class="flex w-full items-center gap-3 rounded-xl border-2 p-3 text-left transition"
        :class="app.draft.format === 'drone-pack' ? 'border-brand bg-brand-soft/55' : 'border-line bg-surface hover:border-brand/40'"
        :aria-pressed="app.draft.format === 'drone-pack'"
        @click="selectFormat('drone-pack')"
      >
        <span class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand text-white"><AppIcon name="layers" :size="19" /></span>
        <span class="min-w-0 flex-1">
          <span class="block text-sm font-semibold text-ink">Drone Scanner 离线包</span>
          <span class="mt-0.5 block text-[11px] text-muted">可导入 App · GCJ-02 ZIP</span>
        </span>
        <span class="badge-success !py-0.5">推荐</span>
      </button>

      <div class="mt-2">
        <button type="button" class="flex w-full items-center justify-between px-1 py-2 text-xs font-medium text-muted" :aria-expanded="otherOpen" aria-controls="other-formats" @click="otherOpen = !otherOpen">
          <span>其他格式</span>
          <AppIcon name="chevronDown" :size="15" class="transition-transform duration-200" :class="{ 'rotate-180': otherOpen }" />
        </button>
        <CollapsePanel id="other-formats" :open="otherOpen">
          <div class="grid grid-cols-2 gap-2 pb-1">
            <button
              type="button"
              class="rounded-lg border p-2.5 text-left transition"
              :class="app.draft.format === 'mbtiles' ? 'border-brand bg-brand-soft/55' : 'border-line hover:border-brand/35'"
              :aria-pressed="app.draft.format === 'mbtiles'"
              @click="selectFormat('mbtiles')"
            >
              <span class="block text-xs font-semibold text-ink">MBTiles</span>
              <span class="mt-1 block text-[11px] text-muted">GIS 通用 · 不可导入 App</span>
            </button>
            <button
              type="button"
              class="rounded-lg border p-2.5 text-left transition"
              :class="app.draft.format === 'workspace-only' ? 'border-brand bg-brand-soft/55' : 'border-line hover:border-brand/35'"
              :aria-pressed="app.draft.format === 'workspace-only'"
              @click="selectFormat('workspace-only')"
            >
              <span class="block text-xs font-semibold text-ink">仅工作文件</span>
              <span class="mt-1 block text-[11px] text-muted">内部使用 · .uomcap</span>
            </button>
          </div>
        </CollapsePanel>
      </div>
    </div>

    <div v-if="app.draft.format !== 'workspace-only'" class="mt-4">
      <div class="field-label">保留策略</div>
      <div class="grid grid-cols-2 gap-2">
        <label class="flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 transition" :class="app.draft.keepWorkspace ? 'border-brand/50 bg-brand-soft/35' : 'border-line hover:border-brand/30'">
          <input type="radio" name="retention" class="mt-0.5 accent-[#1b6b73]" :checked="app.draft.keepWorkspace" @change="setKeep(true)" />
          <span>
            <span class="block text-xs font-semibold text-ink">工作文件 + 成品</span>
            <span class="mt-0.5 block text-[11px] text-muted">可续传、可重导</span>
          </span>
        </label>
        <label class="flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 transition" :class="!app.draft.keepWorkspace ? 'border-brand/50 bg-brand-soft/35' : 'border-line hover:border-brand/30'">
          <input type="radio" name="retention" class="mt-0.5 accent-[#1b6b73]" :checked="!app.draft.keepWorkspace" @change="setKeep(false)" />
          <span>
            <span class="block text-xs font-semibold text-ink">仅保存成品</span>
            <span class="mt-0.5 block text-[11px] text-muted">成功后清理工作文件</span>
          </span>
        </label>
      </div>
    </div>

    <label class="mt-4 block">
      <span class="field-label !text-xs">成品名称</span>
      <input v-model="app.draft.name" class="field-input !min-h-10 !text-xs" maxlength="100" :disabled="starting" :aria-invalid="Boolean(fieldErrors.name)" />
    </label>
    <p v-if="fieldErrors.name" class="field-error">{{ fieldErrors.name }}</p>

    <div class="mt-4">
      <div class="mb-1.5 flex items-center justify-between gap-3">
        <span class="field-label !mb-0">保存位置</span>
        <button type="button" class="text-xs font-medium text-brand-strong hover:underline" @click="pickDestination">更改位置…</button>
      </div>
      <div class="rounded-xl bg-surface-soft p-3">
        <div class="flex items-start gap-2.5">
          <AppIcon name="folder" :size="17" class="mt-0.5 shrink-0 text-muted" />
          <div class="min-w-0 flex-1">
            <div class="break-all text-[11px] leading-5 text-muted">{{ shownDirectory || '正在读取…' }}</div>
            <div class="mt-2 flex items-center gap-2 border-t border-line pt-2">
              <span v-if="previewLoading" class="loading-bars h-4 flex-1 rounded" aria-label="正在计算文件名" />
              <span v-else-if="app.draft.format === 'workspace-only'" class="text-xs text-muted">工作文件由任务自动命名</span>
              <span v-else class="mono min-w-0 truncate text-xs font-semibold text-ink" :title="previewPath">{{ shownFileName }}</span>
            </div>
          </div>
        </div>
      </div>
      <div v-if="fieldErrors.destinationId" class="field-error">{{ fieldErrors.destinationId }}</div>
    </div>

    <div class="mt-4">
      <button type="button" class="flex w-full items-center justify-between py-2 text-sm font-medium text-ink" :aria-expanded="advancedOpen" aria-controls="advanced-settings" @click="advancedOpen = !advancedOpen">
        <span class="flex items-center gap-2"><AppIcon name="timer" :size="16" class="text-muted" />高级设置</span>
        <span class="flex items-center gap-2 text-[11px] font-normal text-muted">QPS {{ app.draft.qps }} · {{ app.draft.zooms[0] }}–{{ app.draft.zooms[1] }} 级<AppIcon name="chevronDown" :size="15" class="transition-transform duration-200" :class="{ 'rotate-180': advancedOpen }" /></span>
      </button>
      <CollapsePanel id="advanced-settings" :open="advancedOpen">
        <div class="mt-1 space-y-3 rounded-xl border border-line p-3.5">
          <div class="grid grid-cols-3 gap-2.5">
            <label class="block">
              <span class="field-label !text-xs">QPS</span>
              <input v-model.number="app.draft.qps" type="number" min="1" :max="app.workbench?.limits.maxQps ?? 30" step="1" class="field-input !min-h-10 !text-xs" />
              <span class="mt-1 block text-[10px] leading-4 text-muted">每秒请求数</span>
            </label>
            <label class="block">
              <span class="field-label !text-xs">重试次数</span>
              <input v-model.number="app.draft.retries" type="number" min="0" max="10" step="1" class="field-input !min-h-10 !text-xs" />
              <span class="mt-1 block text-[10px] leading-4 text-muted">失败后重试轮数</span>
            </label>
            <label class="block">
              <span class="field-label !text-xs">Supertile</span>
              <select v-model.number="app.draft.size" class="field-input !min-h-10 !px-2 !text-xs">
                <option :value="512">512</option>
                <option :value="1024">1024</option>
                <option :value="2048">2048</option>
              </select>
              <span class="mt-1 block text-[10px] leading-4 text-muted">单张瓦片边长</span>
            </label>
          </div>
          <div class="grid grid-cols-2 gap-2.5">
            <label class="block">
              <span class="field-label !text-xs">最小 Zoom</span>
              <input v-model.number="app.draft.zooms[0]" type="number" min="0" max="22" step="1" class="field-input !min-h-10 !text-xs" />
            </label>
            <label class="block">
              <span class="field-label !text-xs">最大 Zoom</span>
              <input v-model.number="app.draft.zooms[1]" type="number" min="0" max="22" step="1" class="field-input !min-h-10 !text-xs" />
            </label>
          </div>
          <p class="text-[10px] leading-4 text-muted">Zoom 为导出瓦片级别范围，级别越高文件越大。</p>
        </div>
      </CollapsePanel>
    </div>

    <div v-if="validationError" class="mt-3 text-xs leading-5 text-warning" role="alert">{{ validationError }}</div>
    <div v-if="submitError" class="mt-3 text-xs leading-5 text-danger" role="alert">{{ submitError }}</div>
    <div class="mt-4 flex gap-2.5">
      <button type="button" class="btn-secondary shrink-0 !px-3" :disabled="starting" aria-label="返回框选范围" @click="app.step = 1">
        <AppIcon name="arrowLeft" :size="17" />
      </button>
      <button type="button" class="btn-primary min-w-0 flex-1" :disabled="Boolean(validationError) || starting || previewLoading" @click="start">
        <span v-if="starting" class="spinner" aria-hidden="true" />
        {{ starting ? '正在创建任务…' : '开始任务' }}
        <AppIcon v-if="!starting" name="arrowRight" :size="17" />
      </button>
    </div>
  </section>
</template>
