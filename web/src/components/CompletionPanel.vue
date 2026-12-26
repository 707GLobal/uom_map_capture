<script setup lang="ts">
import { computed, ref } from 'vue'
import { api } from '../api'
import { app, continueAnotherArea, currentJobSync, logout, notify } from '../store'
import { formatBytes, formatCoord, formatDateTime } from '../util'
import AppIcon from './AppIcon.vue'

const acting = ref(false)
const guideOpen = ref(false)
const job = computed(() => {
  // app.jobs 更新时重新取值；任务完成后仍允许查看该任务。
  return currentJobSync()
})
const output = computed(() => job.value?.export.result ?? null)
const empty = computed(() => job.value?.status === 'completed_empty')
const kind = computed(() => output.value?.kind ?? (job.value?.outputSpec.format === 'workspace-only' ? 'workspace' : job.value?.outputSpec.format))
const isAppPack = computed(() => output.value?.kind === 'drone-pack')
const isMbtiles = computed(() => output.value?.kind === 'mbtiles')
const targetKind = computed(() => (isAppPack.value || isMbtiles.value ? 'output' : 'workspace'))
const title = computed(() => {
  if (empty.value) return '抓取完成，此范围没有发现可导出的空域数据'
  if (isAppPack.value) return 'Drone Scanner 离线包已生成并通过校验'
  if (isMbtiles.value) return 'MBTiles 已生成（不可直接导入 App）'
  return '工作文件已生成（不可直接导入 App）'
})

async function reveal(): Promise<void> {
  if (!job.value || acting.value) return
  acting.value = true
  try {
    const target = empty.value ? 'workspace' : targetKind.value
    await api('/api/v1/reveal', { method: 'POST', body: { jobId: job.value.id, target } })
  } catch (error) {
    notify(error instanceof Error ? error.message : '无法在文件夹中显示', 'error')
  } finally {
    acting.value = false
  }
}

async function copyPath(): Promise<void> {
  if (!output.value?.path) return
  try {
    await navigator.clipboard.writeText(output.value.path)
    notify('完整路径已复制', 'success')
  } catch {
    notify('浏览器不允许写入剪贴板，请手动选中路径复制', 'warning')
  }
}

function hang(): void {
  app.step = 1
  notify('已保持登录并返回工作台；关闭页面不会退出账号。', 'info')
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
    <div
      class="border-b px-5 py-5 sm:px-6"
      :class="empty ? 'border-warning/20 bg-warning-soft/60' : 'border-success/20 bg-success-soft/70'"
    >
      <div class="flex items-start gap-3">
        <span
          class="mt-0.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-xl"
          :class="empty ? 'bg-warning text-white' : 'bg-success text-white'"
        >
          <AppIcon :name="empty ? 'info' : 'check'" :size="23" />
        </span>
        <div class="min-w-0">
          <div class="text-[11px] font-semibold uppercase tracking-[0.14em]" :class="empty ? 'text-warning' : 'text-success'">Step 04 · 完成</div>
          <h2 id="completion-title" class="mt-1.5 text-lg font-semibold leading-7 tracking-[-0.015em] text-ink">{{ title }}</h2>
          <p v-if="empty" class="mt-1 text-xs leading-5 text-muted">这不是系统失败。没有生成误导性的成功 zip；抓取任务和数据检查已经完成。</p>
          <p v-else-if="isAppPack" class="mt-1 text-xs leading-5 text-muted">已读回验证 zip 可解压、manifest 合法、GCJ-02 图层与 PNG 尺寸/条目数一致。</p>
          <p v-else class="mt-1 text-xs leading-5 text-muted">{{ isMbtiles ? '供其他 GIS 软件使用；当前 Drone Scanner 不能导入 MBTiles。' : '可保留以便以后重新导出；当前 Drone Scanner 不能直接导入 .uomcap。' }}</p>
        </div>
      </div>
    </div>

    <div v-if="job" class="space-y-4 p-5 sm:p-6">
      <template v-if="!empty && output">
        <div class="rounded-xl border border-line bg-surface-soft p-4">
          <div class="flex items-start gap-3">
            <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-surface text-brand-strong shadow-sm">
              <AppIcon :name="isAppPack ? 'layers' : isMbtiles ? 'compass' : 'file'" :size="20" />
            </span>
            <div class="min-w-0 flex-1">
              <div class="break-words text-sm font-semibold text-ink">{{ output.fileName }}</div>
              <div class="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted">
                <span>{{ formatBytes(output.bytes) }}</span>
                <span aria-hidden="true">·</span>
                <span>版本 {{ output.version || job.outputSpec.version }}</span>
                <span class="badge-success !py-0.5">{{ isAppPack ? '包校验通过' : '已生成' }}</span>
              </div>
            </div>
          </div>
          <div class="mt-3 rounded-lg bg-surface px-3 py-2.5">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] text-muted">实际保存路径</span>
              <button type="button" class="flex items-center gap-1 text-[11px] font-medium text-brand-strong hover:underline" @click="copyPath">
                <AppIcon name="copy" :size="13" />复制路径
              </button>
            </div>
            <div class="mono mt-1 break-all text-[11px] leading-5 text-ink">{{ output.path }}</div>
          </div>
          <dl class="mt-3 grid grid-cols-2 gap-x-4 gap-y-2.5 text-xs sm:grid-cols-4">
            <div><dt class="text-[11px] text-muted">Root 数（有数据）</dt><dd class="mt-0.5 font-semibold text-ink">{{ job.fetch.rootsWithData }}</dd></div>
            <div><dt class="text-[11px] text-muted">空数据 Root</dt><dd class="mt-0.5 font-semibold text-ink">{{ job.fetch.rootsEmpty }}</dd></div>
            <div><dt class="text-[11px] text-muted">最大/最小级别</dt><dd class="mt-0.5 font-semibold text-ink">{{ output.zooms?.[0] ?? job.outputSpec.zooms[0] }}–{{ output.zooms?.[1] ?? job.outputSpec.zooms[1] }}</dd></div>
            <div><dt class="text-[11px] text-muted">包内瓦片数</dt><dd class="mt-0.5 font-semibold text-ink">{{ output.tiles ?? '—' }}</dd></div>
            <div><dt class="text-[11px] text-muted">实际 WMS HTTP</dt><dd class="mt-0.5 font-semibold text-ink">{{ job.fetch.actualHttpRequests }}</dd></div>
            <div><dt class="text-[11px] text-muted">重试</dt><dd class="mt-0.5 font-semibold text-ink">{{ job.fetch.retries }}</dd></div>
            <div class="col-span-2"><dt class="text-[11px] text-muted">完成时间</dt><dd class="mt-0.5 font-medium text-ink">{{ formatDateTime(job.finishedAt) }}</dd></div>
          </dl>
          <div v-if="output.sha256" class="mono mt-3 break-all rounded-lg bg-surface px-3 py-2 text-[10px] leading-4 text-muted" title="SHA-256">SHA-256 {{ output.sha256 }}</div>
        </div>

        <div v-if="isAppPack" class="rounded-xl border border-brand/15 bg-brand-soft/50">
          <button type="button" class="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left" :aria-expanded="guideOpen" @click="guideOpen = !guideOpen">
            <span class="flex items-center gap-2 text-xs font-semibold text-brand-strong"><AppIcon name="info" :size="16" />怎么在 Drone Scanner 中使用</span>
            <AppIcon name="chevronDown" :size="16" class="text-brand-strong transition-transform" :class="{ 'rotate-180': guideOpen }" />
          </button>
          <div v-if="guideOpen" class="border-t border-brand/15 px-3.5 py-3 text-xs leading-6 text-brand-strong">
            <p class="font-medium">这个 .zip 是 Drone Scanner 离线图层包，不是 APK，也不会自动安装到手机。</p>
            <p class="mt-1">传到手机 → 打开 App → <span class="font-semibold">设置 → 图层设置 → 适飞空域 → 导入</span> → 选择该 zip → 回到地图打开「适飞空域」图层开关。</p>
            <p class="mt-1.5 text-[11px] opacity-80">真实 UOM 小范围抓取与指定版本真机导入仍需人工验收；本页只证明工具侧导出与读回校验通过。</p>
          </div>
        </div>

        <div v-if="!isAppPack" class="rounded-xl border border-warning/25 bg-warning-soft px-3.5 py-3 text-xs leading-5 text-warning">
          {{ isMbtiles ? 'MBTiles 是 GIS 通用瓦片，当前 App 不能直接导入。需要 App 包时请重新选择 Drone Scanner 离线包并导出。' : '这是内部工作文件，可用于续传和重新导出，但不能直接放到手机导入。' }}
        </div>

        <div class="flex flex-wrap gap-2.5">
          <a
            v-if="isAppPack || isMbtiles"
            :href="`/api/v1/jobs/${encodeURIComponent(job.id)}/download`"
            class="btn-primary min-w-0 flex-1"
            download
          >
            <AppIcon name="download" :size="18" />{{ isAppPack ? '下载 App 包' : '下载 MBTiles' }}
          </a>
          <button type="button" class="btn-secondary min-w-0 flex-1" :disabled="acting" @click="reveal">
            <AppIcon name="folder" :size="17" />在文件夹中显示
          </button>
        </div>
        <p v-if="isAppPack" class="text-center text-[11px] leading-5 text-muted">下载是额外副本；主保存位置仍是上面显示的本机路径。</p>
      </template>

      <template v-if="empty">
        <div class="rounded-xl border border-line bg-surface-soft p-4 text-xs leading-6 text-muted">
          <div class="flex items-start gap-2.5">
            <AppIcon name="map" :size="18" class="mt-0.5 text-muted" />
            <div>
              <div class="font-semibold text-ink">已完成范围检查</div>
              <div class="mt-1">已检查 {{ job.fetch.done }} / {{ job.fetch.total }} 个 root，实际发出 {{ job.fetch.actualHttpRequests }} 次 WMS HTTP 请求，{{ job.fetch.retries }} 次重试。</div>
              <div class="mt-1">框选范围：经度 {{ formatCoord(job.bbox.minLng) }}–{{ formatCoord(job.bbox.maxLng) }}，纬度 {{ formatCoord(job.bbox.minLat) }}–{{ formatCoord(job.bbox.maxLat) }}。</div>
              <div v-if="job.workspaceDeleted" class="mt-1">按“仅保存成品”策略，空工作文件已清理。</div>
            </div>
          </div>
        </div>
        <button v-if="!job.workspaceDeleted" type="button" class="btn-secondary w-full" :disabled="acting" @click="reveal">
          <AppIcon name="folder" :size="17" />在文件夹中显示工作文件
        </button>
      </template>

      <div class="border-t border-line pt-4">
        <div class="flex flex-col gap-2.5 sm:flex-row">
          <button type="button" class="btn-secondary min-w-0 flex-1" :disabled="acting" @click="continueAnotherArea">
            <AppIcon name="map" :size="17" />继续抓取另一区域
          </button>
          <button type="button" class="btn-primary min-w-0 flex-1" @click="hang">
            <AppIcon name="shield" :size="17" />保持登录（挂起）
          </button>
        </div>
        <div class="mt-3 flex flex-col items-start justify-between gap-2 rounded-lg bg-surface-soft px-3 py-2.5 sm:flex-row sm:items-center">
          <p class="text-[11px] leading-5 text-muted">“挂起”表示保持登录并回到工作台，不是暂停网络请求；任务已经结束或可继续。关闭页面不会退出账号，关闭终端/服务才会停止服务。</p>
          <button type="button" class="btn-ghost !min-h-9 shrink-0 !px-2.5 !text-xs" :disabled="acting" @click="signOut">
            <AppIcon name="logout" :size="15" />退出登录
          </button>
        </div>
      </div>
    </div>
    <div v-else class="p-6 text-sm text-muted">还没有可查看的完成任务。</div>
  </section>
</template>
