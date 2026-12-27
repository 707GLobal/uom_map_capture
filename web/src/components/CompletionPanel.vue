<script setup lang="ts">
import { computed, ref } from 'vue'
import { api } from '../api'
import { app, continueAnotherArea, currentJobSync, logout, notify } from '../store'
import { formatBytes, formatDateTime } from '../util'
import AppIcon from './AppIcon.vue'
import CollapsePanel from './CollapsePanel.vue'

const acting = ref(false)
const guideOpen = ref(false)
const techOpen = ref(false)
const job = computed(() => currentJobSync())
const output = computed(() => job.value?.export.result ?? null)
const empty = computed(() => job.value?.status === 'completed_empty')
const isAppPack = computed(() => output.value?.kind === 'drone-pack')
const isMbtiles = computed(() => output.value?.kind === 'mbtiles')
const targetKind = computed(() => (isAppPack.value || isMbtiles.value ? 'output' : 'workspace'))
const title = computed(() => {
  if (empty.value) return '未发现可导出的空域数据'
  if (isAppPack.value) return '离线包已生成'
  if (isMbtiles.value) return 'MBTiles 已生成'
  return '工作文件已生成'
})

async function reveal(): Promise<void> {
  if (!job.value || acting.value) return
  acting.value = true
  try {
    await api('/api/v1/reveal', { method: 'POST', body: { jobId: job.value.id, target: empty.value ? 'workspace' : targetKind.value } })
  } catch (error) {
    notify(error instanceof Error ? error.message : '打开文件夹失败', 'error')
  } finally {
    acting.value = false
  }
}

async function copyPath(): Promise<void> {
  if (!output.value?.path) return
  try {
    await navigator.clipboard.writeText(output.value.path)
    notify('路径已复制', 'success')
  } catch {
    notify('请手动复制路径', 'warning')
  }
}

function hang(): void {
  app.step = 1
  notify('已保持登录', 'info')
}

async function signOut(): Promise<void> {
  if (acting.value) return
  acting.value = true
  await logout()
  acting.value = false
}
</script>

<template>
  <section class="card view-enter overflow-hidden" aria-labelledby="completion-title">
    <div class="border-b px-5 py-4" :class="empty ? 'border-warning/20 bg-warning-soft/60' : 'border-success/20 bg-success-soft/65'">
      <div class="flex items-center gap-3">
        <span class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg" :class="empty ? 'bg-warning text-on-status' : 'bg-success text-on-status'">
          <AppIcon :name="empty ? 'info' : 'check'" :size="19" />
        </span>
        <div class="min-w-0 flex-1">
          <h2 id="completion-title" class="text-lg font-semibold text-ink">{{ title }}</h2>
          <div v-if="!empty" class="mt-0.5 flex items-center gap-2 text-[11px] text-muted">
            <span>{{ isAppPack ? 'Drone Scanner 离线包' : isMbtiles ? 'GIS 通用格式' : '内部工作文件' }}</span>
            <span v-if="isAppPack" class="text-success">校验通过</span>
          </div>
        </div>
      </div>
    </div>

    <div v-if="job" class="space-y-4 p-5">
      <template v-if="!empty && output">
        <div class="rounded-xl bg-surface-soft p-4">
          <div class="flex items-start gap-3">
            <span class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface text-brand-strong">
              <AppIcon :name="isAppPack ? 'layers' : isMbtiles ? 'compass' : 'file'" :size="19" />
            </span>
            <div class="min-w-0 flex-1">
              <div class="break-all text-sm font-semibold text-ink">{{ output.fileName }}</div>
              <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
                <span>{{ formatBytes(output.bytes) }}</span>
              </div>
            </div>
          </div>

          <div class="mt-3 flex items-start gap-2 border-t border-line pt-3">
            <div class="mono min-w-0 flex-1 break-all text-[11px] leading-5 text-muted">{{ output.path }}</div>
            <button type="button" class="flex shrink-0 items-center gap-1 text-[11px] font-medium text-brand-strong hover:underline" @click="copyPath">
              <AppIcon name="copy" :size="13" />复制
            </button>
          </div>

          <dl class="mt-3 grid grid-cols-3 gap-2 border-t border-line pt-3 text-center">
            <div><dt class="text-[11px] text-muted">有效 Root</dt><dd class="mt-1 text-sm font-semibold text-ink">{{ job.fetch.rootsWithData }}</dd></div>
            <div><dt class="text-[11px] text-muted">瓦片</dt><dd class="mt-1 text-sm font-semibold text-ink">{{ output.tiles ?? '—' }}</dd></div>
            <div><dt class="text-[11px] text-muted">Zoom</dt><dd class="mt-1 text-sm font-semibold text-ink">{{ output.zooms?.[0] ?? job.outputSpec.zooms[0] }}–{{ output.zooms?.[1] ?? job.outputSpec.zooms[1] }}</dd></div>
          </dl>

          <div class="mt-3 border-t border-line pt-3 text-[11px] text-muted">
            <button type="button" class="flex w-full items-center justify-between font-medium text-muted" :aria-expanded="techOpen" aria-controls="pack-tech-info" @click="techOpen = !techOpen">
              <span>技术信息</span>
              <AppIcon name="chevronDown" :size="14" class="transition-transform duration-200" :class="{ 'rotate-180': techOpen }" />
            </button>
            <CollapsePanel id="pack-tech-info" :open="techOpen">
              <div class="mt-2 space-y-1.5 break-all leading-5">
                <div v-if="output.sha256" class="mono">SHA-256 {{ output.sha256 }}</div>
                <div>HTTP {{ job.fetch.actualHttpRequests }} · 重试 {{ job.fetch.retries }} · 无数据 Root {{ job.fetch.rootsEmpty }}</div>
                <div>完成于 {{ formatDateTime(job.finishedAt) }}</div>
              </div>
            </CollapsePanel>
          </div>
        </div>

        <div v-if="isAppPack" class="rounded-xl border border-brand/15 bg-brand-soft/45">
          <button type="button" class="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left" :aria-expanded="guideOpen" aria-controls="import-guide" @click="guideOpen = !guideOpen">
            <span class="flex items-center gap-2 text-xs font-semibold text-brand-strong"><AppIcon name="info" :size="15" />如何导入 Drone Scanner</span>
            <AppIcon name="chevronDown" :size="15" class="text-brand-strong transition-transform duration-200" :class="{ 'rotate-180': guideOpen }" />
          </button>
          <CollapsePanel id="import-guide" :open="guideOpen">
            <p class="border-t border-brand/15 px-3.5 py-3 text-xs leading-6 text-brand-strong">
              传到手机 → App「设置 → 图层设置 → 适飞空域 → 导入」→ 回到地图开启图层。
            </p>
          </CollapsePanel>
        </div>

        <p v-if="!isAppPack" class="rounded-lg bg-warning-soft px-3 py-2.5 text-xs leading-5 text-warning">
          {{ isMbtiles ? 'MBTiles 不可直接导入 App。' : '.uomcap 不可直接导入 App。' }}
        </p>

        <div class="flex gap-2.5">
          <a v-if="isAppPack || isMbtiles" :href="`/api/v1/jobs/${encodeURIComponent(job.id)}/download`" class="btn-primary min-w-0 flex-1" download>
            <AppIcon name="download" :size="17" />{{ isAppPack ? '下载 App 包' : '下载 MBTiles' }}
          </a>
          <button type="button" class="btn-secondary min-w-0 flex-1" :disabled="acting" @click="reveal">
            <AppIcon name="folder" :size="17" />在文件夹中显示
          </button>
        </div>
      </template>

      <template v-if="empty">
        <dl class="grid grid-cols-3 divide-x divide-line rounded-xl bg-surface-soft py-4 text-center">
          <div><dt class="text-[11px] text-muted">已检查 Root</dt><dd class="mt-1 text-sm font-semibold text-ink">{{ job.fetch.done }} / {{ job.fetch.total }}</dd></div>
          <div><dt class="text-[11px] text-muted">HTTP 请求</dt><dd class="mt-1 text-sm font-semibold text-ink">{{ job.fetch.actualHttpRequests }}</dd></div>
          <div><dt class="text-[11px] text-muted">重试</dt><dd class="mt-1 text-sm font-semibold text-ink">{{ job.fetch.retries }}</dd></div>
        </dl>
        <button v-if="!job.workspaceDeleted" type="button" class="btn-secondary w-full" :disabled="acting" @click="reveal">
          <AppIcon name="folder" :size="17" />在文件夹中显示工作文件
        </button>
      </template>

      <div class="space-y-2.5 border-t border-line pt-4">
        <div class="flex flex-col gap-2.5 sm:flex-row">
          <button type="button" class="btn-secondary min-w-0 flex-1" :disabled="acting" @click="continueAnotherArea">
            <AppIcon name="map" :size="17" />继续抓取另一区域
          </button>
          <button type="button" class="btn-primary min-w-0 flex-1" @click="hang">
            <AppIcon name="shield" :size="17" />保持登录（挂起）
          </button>
        </div>
        <button type="button" class="mx-auto flex items-center gap-1.5 px-2 py-1 text-xs text-muted transition hover:text-danger disabled:opacity-50" :disabled="acting" @click="signOut">
          <AppIcon name="logout" :size="14" />退出登录
        </button>
      </div>
    </div>
    <div v-else class="p-5 text-sm text-muted">暂无已完成任务</div>
  </section>
</template>
