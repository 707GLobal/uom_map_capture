<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ApiError, api } from '../api'
import { app, markJobRunning, pickDestination, refreshAuth } from '../store'
import type { Destination, JobRecord, OutputFormat } from '../types'
import { formatCoord, isValidBBoxShape } from '../util'
import AppIcon from './AppIcon.vue'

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
const formatLabel = computed(() => {
  if (app.draft.format === 'drone-pack') return 'Drone Scanner 离线包（.zip）'
  if (app.draft.format === 'mbtiles') return 'MBTiles（GIS 通用，不可直接导入 App）'
  return '仅工作文件（.uomcap，不能直接导入 App）'
})
const extension = computed(() => (app.draft.format === 'drone-pack' ? '.zip' : app.draft.format === 'mbtiles' ? '.mbtiles' : ''))
const shownFileName = computed(() => previewName.value || (app.draft.format === 'workspace-only' ? null : `${app.draft.name}${extension.value}`))
const shownDirectory = computed(() => previewDirectory.value || selectedDestination.value?.path || '')

const validationError = computed(() => {
  if (!isValidBBoxShape(app.draft.bbox)) return '请先返回第 1 步框选有效范围'
  if (!app.draft.name.trim()) return '请填写成品名称'
  if (app.draft.name.trim().length > 100) return '成品名称不能超过 100 个字符'
  if (!app.draft.version.trim()) return '请填写版本号'
  const limits = app.workbench?.limits
  if (!Number.isFinite(app.draft.qps) || app.draft.qps <= 0 || (limits && app.draft.qps > limits.maxQps)) {
    return `QPS 需大于 0 且不超过 ${limits?.maxQps ?? 30}`
  }
  if (![512, 1024, 2048].includes(app.draft.size)) return 'supertile 尺寸只支持 512 / 1024 / 2048'
  if (!Number.isInteger(app.draft.retries) || app.draft.retries < 0 || app.draft.retries > 10) {
    return '重试次数必须是 0–10 的整数'
  }
  const [minZoom, maxZoom] = app.draft.zooms
  if (!Number.isInteger(minZoom) || !Number.isInteger(maxZoom) || minZoom < 0 || maxZoom > 22 || minZoom > maxZoom) {
    return '导出级别必须是 0–22 的整数，且最小值不大于最大值'
  }
  if (!selectedDestination.value?.available) return '保存目录不存在或不可写，请重新选择'
  if (previewError.value) return previewError.value
  return ''
})

const actionSummary = computed(() => {
  if (!isValidBBoxShape(app.draft.bbox)) return '请先返回上一步框选范围。'
  const range = `经度 ${formatCoord(app.draft.bbox.minLng)}–${formatCoord(app.draft.bbox.maxLng)}、纬度 ${formatCoord(app.draft.bbox.minLat)}–${formatCoord(app.draft.bbox.maxLat)}`
  if (app.draft.format === 'workspace-only') {
    return `将抓取 ${range}，并把工作文件保存到 ${shownDirectory.value}`
  }
  return `将抓取 ${range}，并生成 ${shownFileName.value ?? '成品'} 到 ${shownDirectory.value}`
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
    previewError.value = error instanceof Error ? error.message : '无法计算最终文件名'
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
          version: app.draft.version,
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
  <section class="card view-enter p-5 sm:p-6" aria-labelledby="output-title">
    <div>
      <div class="text-xs font-semibold uppercase tracking-[0.14em] text-brand">Step 02</div>
      <h2 id="output-title" class="mt-1.5 text-xl font-semibold tracking-[-0.02em] text-ink">选择成品与保存方式</h2>
      <p class="section-copy">默认生成 Drone Scanner 可直接选择的离线包；其他格式不会与主推荐等权展示。</p>
    </div>

    <div class="mt-6">
      <div class="field-label">成品类型</div>
      <button
        type="button"
        class="flex w-full items-start gap-3 rounded-xl border-2 p-3.5 text-left transition"
        :class="app.draft.format === 'drone-pack' ? 'border-brand bg-brand-soft/55' : 'border-line bg-surface hover:border-brand/40'"
        :aria-pressed="app.draft.format === 'drone-pack'"
        @click="selectFormat('drone-pack')"
      >
        <span class="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand text-white"><AppIcon name="layers" :size="21" /></span>
        <span class="min-w-0 flex-1">
          <span class="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink">
            Drone Scanner 离线包
            <span class="badge-success !py-0.5">推荐 · 可导入 App</span>
          </span>
          <span class="mt-1 block text-xs leading-5 text-muted">生成 GCJ-02 的 .zip；在 App「图层设置 → 适飞空域 → 导入」中选择，再回到地图打开图层。</span>
        </span>
        <span class="mt-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border" :class="app.draft.format === 'drone-pack' ? 'border-brand bg-brand text-white' : 'border-line-strong'">
          <AppIcon v-if="app.draft.format === 'drone-pack'" name="check" :size="13" />
        </span>
      </button>

      <details class="group mt-2.5 rounded-xl border border-line" :open="otherOpen" @toggle="otherOpen = ($event.target as HTMLDetailsElement).open">
        <summary class="flex cursor-pointer list-none items-center justify-between px-3.5 py-2.5 text-xs font-medium text-muted [&::-webkit-details-marker]:hidden">
          <span>其他格式{{ app.draft.format !== 'drone-pack' ? ` · 当前：${formatLabel}` : '' }}</span>
          <AppIcon name="chevronDown" :size="15" class="transition-transform group-open:rotate-180" />
        </summary>
        <div class="space-y-2 border-t border-line p-2.5">
          <button
            type="button"
            class="flex w-full items-start gap-2.5 rounded-lg border p-2.5 text-left transition"
            :class="app.draft.format === 'mbtiles' ? 'border-brand bg-brand-soft/55' : 'border-line hover:border-brand/35'"
            :aria-pressed="app.draft.format === 'mbtiles'"
            @click="selectFormat('mbtiles')"
          >
            <AppIcon name="compass" :size="18" class="mt-0.5 text-muted" />
            <span>
              <span class="block text-xs font-semibold text-ink">MBTiles（GIS 通用）</span>
              <span class="mt-0.5 block text-[11px] leading-5 text-muted">给其他 GIS 软件使用，不能导入当前 Drone Scanner。</span>
            </span>
          </button>
          <button
            type="button"
            class="flex w-full items-start gap-2.5 rounded-lg border p-2.5 text-left transition"
            :class="app.draft.format === 'workspace-only' ? 'border-brand bg-brand-soft/55' : 'border-line hover:border-brand/35'"
            :aria-pressed="app.draft.format === 'workspace-only'"
            @click="selectFormat('workspace-only')"
          >
            <AppIcon name="file" :size="18" class="mt-0.5 text-muted" />
            <span>
              <span class="block text-xs font-semibold text-ink">仅保存工作文件</span>
              <span class="mt-0.5 block text-[11px] leading-5 text-muted">稍后可重新导出，但 .uomcap 不能直接给手机 App。</span>
            </span>
          </button>
        </div>
      </details>
    </div>

    <div class="mt-5">
      <div class="field-label">保留策略</div>
      <div v-if="app.draft.format !== 'workspace-only'" class="space-y-2">
        <label class="flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition" :class="app.draft.keepWorkspace ? 'border-brand/50 bg-brand-soft/35' : 'border-line hover:border-brand/30'">
          <input type="radio" name="retention" class="mt-1 accent-[#1b6b73]" :checked="app.draft.keepWorkspace" @change="setKeep(true)" />
          <span>
            <span class="block text-xs font-semibold text-ink">工作文件 + 成品包 <span class="ml-1 font-normal text-brand-strong">推荐</span></span>
            <span class="mt-0.5 block text-[11px] leading-5 text-muted">保留 .uomcap，可续传、可换配色或级别重新导出。</span>
          </span>
        </label>
        <label class="flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition" :class="!app.draft.keepWorkspace ? 'border-brand/50 bg-brand-soft/35' : 'border-line hover:border-brand/30'">
          <input type="radio" name="retention" class="mt-1 accent-[#1b6b73]" :checked="!app.draft.keepWorkspace" @change="setKeep(false)" />
          <span>
            <span class="block text-xs font-semibold text-ink">仅保存成品包</span>
            <span class="mt-0.5 block text-[11px] leading-5 text-muted">在校验成功后删除中间工作文件，省空间但放弃续传与重新导出。</span>
          </span>
        </label>
      </div>
      <div v-else class="rounded-xl border border-line bg-surface-soft px-3 py-2.5 text-xs leading-5 text-muted">
        仅保存工作文件时，.uomcap 会保留以支持以后重新导出。
      </div>
    </div>

    <div class="mt-5">
      <div class="mb-1.5 flex items-center justify-between gap-3">
        <label class="field-label !mb-0">保存位置</label>
        <button type="button" class="text-xs font-medium text-brand-strong hover:underline" @click="pickDestination">更改位置…</button>
      </div>
      <div class="rounded-xl border border-line bg-surface-soft p-3">
        <div class="flex items-start gap-2.5">
          <span class="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-surface text-muted shadow-sm"><AppIcon name="folder" :size="16" /></span>
          <div class="min-w-0 flex-1">
            <div class="text-xs font-semibold text-ink">{{ selectedDestination?.name ?? '保存目录' }}</div>
            <div class="mono mt-1 break-all text-[11px] leading-5 text-muted">{{ shownDirectory || '正在读取…' }}</div>
          </div>
        </div>
        <div class="mt-3 flex items-center gap-2 border-t border-line pt-3">
          <span class="text-[11px] text-muted">最终文件</span>
          <span v-if="previewLoading" class="loading-bars h-4 min-w-28 flex-1 rounded" aria-label="正在计算文件名" />
          <span v-else-if="app.draft.format === 'workspace-only'" class="text-xs font-medium text-ink">工作文件由任务自动命名</span>
          <span v-else class="mono min-w-0 truncate text-xs font-semibold text-ink" :title="previewPath">{{ shownFileName }}</span>
        </div>
      </div>
      <div class="mt-1.5 flex items-center justify-between gap-2">
        <div v-if="fieldErrors.destinationId" class="field-error">{{ fieldErrors.destinationId }}</div>
        <p v-else class="field-hint">重名时自动追加 -2、-3 等后缀，不会静默覆盖旧成品；浏览器下载不替代此保存位置。</p>
      </div>
      <div class="mt-2.5 grid grid-cols-2 gap-2.5">
        <label class="block">
          <span class="field-label !text-xs">成品名称</span>
          <input v-model="app.draft.name" class="field-input !min-h-10 !text-xs" maxlength="100" :disabled="starting" :aria-invalid="Boolean(fieldErrors.name)" />
        </label>
        <label class="block">
          <span class="field-label !text-xs">版本号</span>
          <input v-model="app.draft.version" class="field-input !min-h-10 !text-xs" maxlength="64" :disabled="starting" :aria-invalid="Boolean(fieldErrors.version)" />
        </label>
      </div>
      <p v-if="fieldErrors.name || fieldErrors.version" class="field-error">{{ fieldErrors.name || fieldErrors.version }}</p>
    </div>

    <details class="group mt-4 rounded-xl border border-line" :open="advancedOpen" @toggle="advancedOpen = ($event.target as HTMLDetailsElement).open">
      <summary class="flex cursor-pointer list-none items-center justify-between px-4 py-3 text-sm font-medium text-ink [&::-webkit-details-marker]:hidden">
        <span class="flex items-center gap-2"><AppIcon name="timer" :size="16" class="text-muted" />高级设置</span>
        <span class="flex items-center gap-2 text-[11px] font-normal text-muted">QPS {{ app.draft.qps }} · {{ app.draft.zooms[0] }}–{{ app.draft.zooms[1] }} 级<AppIcon name="chevronDown" :size="15" class="transition-transform group-open:rotate-180" /></span>
      </summary>
      <div class="space-y-3 border-t border-line px-4 pb-4 pt-3">
        <div class="grid grid-cols-3 gap-2.5">
          <label class="block">
            <span class="field-label !text-xs">QPS</span>
            <input v-model.number="app.draft.qps" type="number" min="1" :max="app.workbench?.limits.maxQps ?? 30" step="1" class="field-input !min-h-10 !text-xs" />
          </label>
          <label class="block">
            <span class="field-label !text-xs">重试次数</span>
            <input v-model.number="app.draft.retries" type="number" min="0" max="10" step="1" class="field-input !min-h-10 !text-xs" />
          </label>
          <label class="block">
            <span class="field-label !text-xs">Supertile</span>
            <select v-model.number="app.draft.size" class="field-input !min-h-10 !px-2 !text-xs">
              <option :value="512">512</option>
              <option :value="1024">1024</option>
              <option :value="2048">2048</option>
            </select>
          </label>
        </div>
        <div class="grid grid-cols-2 gap-2.5">
          <label class="block">
            <span class="field-label !text-xs">最小导出级别（zoom）</span>
            <input v-model.number="app.draft.zooms[0]" type="number" min="0" max="22" step="1" class="field-input !min-h-10 !text-xs" />
          </label>
          <label class="block">
            <span class="field-label !text-xs">最大导出级别（zoom）</span>
            <input v-model.number="app.draft.zooms[1]" type="number" min="0" max="22" step="1" class="field-input !min-h-10 !text-xs" />
          </label>
        </div>
        <p class="text-[11px] leading-5 text-muted">首次真实账号试抓建议先用 QPS 1–3 与小范围。QPS 是每秒 WMS 请求节奏；重试与 token 刷新会额外增加请求。实际 zip 还要经过 App 条目数 / 解压总量预检。</p>
      </div>
    </details>

    <div v-if="validationError && app.draft.bbox" class="mt-4 rounded-lg border border-warning/25 bg-warning-soft px-3 py-2.5 text-xs leading-5 text-warning" role="alert">
      {{ validationError }}
    </div>
    <div class="mt-4 rounded-xl border border-brand/15 bg-brand-soft/60 px-3.5 py-3 text-xs leading-5 text-brand-strong">
      <div class="font-semibold">开始前确认</div>
      <div class="mt-1">{{ actionSummary }}</div>
    </div>
    <div v-if="submitError" class="mt-3 rounded-lg border border-danger/20 bg-danger-soft px-3 py-2.5 text-xs leading-5 text-danger" role="alert">
      {{ submitError }}
    </div>

    <div class="mt-5 flex gap-2.5">
      <button type="button" class="btn-secondary shrink-0 !px-3" :disabled="starting" aria-label="返回框选范围" @click="app.step = 1">
        <AppIcon name="arrowLeft" :size="17" />
      </button>
      <button type="button" class="btn-primary min-w-0 flex-1" :disabled="Boolean(validationError) || starting || previewLoading" @click="start">
        <span v-if="starting" class="spinner" aria-hidden="true" />
        {{ starting ? '正在创建任务…' : app.draft.format === 'drone-pack' ? '开始抓取并生成离线包' : '开始抓取' }}
        <AppIcon v-if="!starting" name="arrowRight" :size="17" />
      </button>
    </div>
    <p class="mt-3 text-center text-[11px] leading-5 text-muted">关闭此页面不会停止已开始的任务；关闭终端或服务会中断任务，重启后可继续未完成部分。</p>
  </section>
</template>
