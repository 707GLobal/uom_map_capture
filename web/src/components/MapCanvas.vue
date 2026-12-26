<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { app, saveTiandituKey } from '../store'
import { clamp, fromDisplay, lngLatToWorld, toDisplay, worldToLngLat, TILE_SIZE } from '../geo'
import type { BasemapProvider, BBox } from '../types'
import AppIcon from './AppIcon.vue'

interface LngLat {
  lng: number
  lat: number
}

interface TileEntry {
  img: HTMLImageElement
  status: 'loading' | 'loaded' | 'error'
  attempts: number
  timer: number | null
}

type DragState =
  | { kind: 'pan'; pointerId: number; startX: number; startY: number; centerWorld: { x: number; y: number }; moved: boolean }
  | { kind: 'select'; pointerId: number; startX: number; startY: number; startLngLat: LngLat; moved: boolean }
  | { kind: 'resize'; pointerId: number; startX: number; startY: number; handle: string; startBbox: BBox; moved: boolean }

const MAX_TILE_RETRIES = 2
const shell = ref<HTMLDivElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const mode = ref<'select' | 'pan'>('select')
const cursor = ref('crosshair')
const spaceDown = ref(false)
const mapStatus = ref<'unavailable' | 'idle' | 'loading' | 'loaded' | 'partial' | 'error'>('idle')
const visibleStats = reactive({ loaded: 0, pending: 0, failed: 0 })
const showSettings = ref(false)
const keyInput = ref('')
const keyBusy = ref(false)
const tiles = new Map<string, TileEntry>()
let ctx: CanvasRenderingContext2D | null = null
let cssW = 0
let cssH = 0
let dpr = 1
let raf = 0
let drag: DragState | null = null
let resizeObserver: ResizeObserver | null = null

const provider = computed<BasemapProvider | null>(
  () => app.basemaps?.providers.find((item) => item.id === app.draft.providerId) ?? app.basemaps?.providers[0] ?? null,
)

const statusLabel = computed(() => {
  if (mapStatus.value === 'loading') return '底图加载中…'
  if (mapStatus.value === 'loaded') return '底图已加载'
  if (mapStatus.value === 'partial') return '底图部分瓦片加载失败'
  if (mapStatus.value === 'error') return '底图瓦片加载失败'
  if (mapStatus.value === 'idle') return '无底图瓦片'
  return '底图不可用'
})

const centerReadout = computed(() => {
  const [lng, lat] = app.draft.view.center
  return `${lat.toFixed(4)}°, ${lng.toFixed(4)}°`
})

onMounted(() => {
  const el = shell.value
  const cv = canvas.value
  if (!el || !cv) return
  ctx = cv.getContext('2d')
  resizeObserver = new ResizeObserver(() => resize())
  resizeObserver.observe(el)
  resize()
  window.addEventListener('blur', onWindowBlur)
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  window.removeEventListener('blur', onWindowBlur)
  if (raf) cancelAnimationFrame(raf)
  for (const entry of tiles.values()) if (entry.timer !== null) window.clearTimeout(entry.timer)
  tiles.clear()
})

watch(
  () => [app.draft.bbox, app.draft.view.center[0], app.draft.view.center[1], app.draft.view.zoom, app.draft.providerId],
  () => requestDraw(),
  { deep: true },
)

function crs(): string {
  return provider.value?.crs ?? 'WGS84'
}

function resize(): void {
  if (!shell.value || !canvas.value || !ctx) return
  const rect = shell.value.getBoundingClientRect()
  cssW = Math.max(1, Math.round(rect.width))
  cssH = Math.max(1, Math.round(rect.height))
  dpr = Math.min(2, window.devicePixelRatio || 1)
  canvas.value.width = Math.round(cssW * dpr)
  canvas.value.height = Math.round(cssH * dpr)
  ctx = canvas.value.getContext('2d')
  requestDraw()
}

function requestDraw(): void {
  if (raf) return
  raf = requestAnimationFrame(() => {
    raf = 0
    draw()
  })
}

function displayCenter(): LngLat {
  const [lng, lat] = app.draft.view.center
  return toDisplay({ lng, lat }, crs())
}

function screenToDisplay(px: number, py: number): LngLat {
  const zoom = app.draft.view.zoom
  const center = displayCenter()
  const world = lngLatToWorld(center.lng, center.lat, zoom)
  return worldToLngLat(world.x + px - cssW / 2, world.y + py - cssH / 2, zoom)
}

function screenToWgs(px: number, py: number): LngLat {
  return fromDisplay(screenToDisplay(px, py), crs())
}

function wgsToScreen(point: LngLat): [number, number] {
  const zoom = app.draft.view.zoom
  const center = displayCenter()
  const centerWorld = lngLatToWorld(center.lng, center.lat, zoom)
  const displayPoint = toDisplay(point, crs())
  const pointWorld = lngLatToWorld(displayPoint.lng, displayPoint.lat, zoom)
  return [pointWorld.x - centerWorld.x + cssW / 2, pointWorld.y - centerWorld.y + cssH / 2]
}

function draw(): void {
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#e8eef0'
  ctx.fillRect(0, 0, cssW, cssH)
  const current = provider.value
  let loaded = 0
  let pending = 0
  let failed = 0
  if (current?.available && current.layers.length > 0) {
    const zoom = app.draft.view.zoom
    const tileZ = clamp(Math.round(zoom), current.minZoom, current.maxZoom)
    const n = 2 ** tileZ
    const tileScreen = TILE_SIZE * 2 ** (tileZ - zoom)
    const center = displayCenter()
    const centerWorld = lngLatToWorld(center.lng, center.lat, zoom)
    const minTx = Math.floor((centerWorld.x - cssW / 2) / tileScreen)
    const maxTx = Math.floor((centerWorld.x + cssW / 2) / tileScreen)
    const minTy = Math.floor((centerWorld.y - cssH / 2) / tileScreen)
    const maxTy = Math.floor((centerWorld.y + cssH / 2) / tileScreen)
    for (const layer of current.layers) {
      for (let ty = minTy; ty <= maxTy; ty += 1) {
        for (let tx = minTx; tx <= maxTx; tx += 1) {
          if (tx < 0 || ty < 0 || tx >= n || ty >= n) continue
          const key = `${current.id}:${layer.id}:${tileZ}/${tx}/${ty}`
          let entry = tiles.get(key)
          if (!entry) {
            entry = { img: new Image(), status: 'loading', attempts: 0, timer: null }
            tiles.set(key, entry)
            loadTile(key, entry, tileUrl(layer.urlTemplate, tx, ty, tileZ))
          }
          const sx = tx * tileScreen - centerWorld.x + cssW / 2
          const sy = ty * tileScreen - centerWorld.y + cssH / 2
          if (entry.status === 'loaded' && entry.img.complete && entry.img.naturalWidth > 0) {
            ctx.drawImage(entry.img, sx, sy, tileScreen + 0.4, tileScreen + 0.4)
            loaded += 1
          } else if (entry.status === 'error') {
            failed += 1
          } else {
            pending += 1
          }
        }
      }
    }
  }
  visibleStats.loaded = loaded
  visibleStats.pending = pending
  visibleStats.failed = failed
  if (!current?.available) mapStatus.value = 'unavailable'
  else if (pending > 0) mapStatus.value = 'loading'
  else if (failed > 0) mapStatus.value = loaded > 0 ? 'partial' : 'error'
  else if (loaded > 0) mapStatus.value = 'loaded'
  else mapStatus.value = 'idle'

  if (loaded === 0) drawGraticule()
  drawSelection()
}

function tileUrl(template: string, x: number, y: number, z: number): string {
  return template
    .replaceAll('{s}', String((x + y) % 8))
    .replaceAll('{z}', String(z))
    .replaceAll('{x}', String(x))
    .replaceAll('{y}', String(y))
}

function loadTile(key: string, entry: TileEntry, url: string): void {
  const img = new Image()
  img.decoding = 'async'
  entry.img = img
  entry.status = 'loading'
  img.onload = () => {
    if (tiles.get(key) !== entry) return
    entry.status = 'loaded'
    requestDraw()
  }
  img.onerror = () => {
    if (tiles.get(key) !== entry) return
    if (entry.attempts < MAX_TILE_RETRIES) {
      entry.attempts += 1
      entry.timer = window.setTimeout(() => {
        if (tiles.get(key) !== entry) return
        loadTile(key, entry, url)
      }, 650 * entry.attempts)
      requestDraw()
    } else {
      entry.status = 'error'
      requestDraw()
    }
  }
  img.src = url
}

function drawGraticule(): void {
  if (!ctx || cssW < 2 || cssH < 2) return
  const zoom = app.draft.view.zoom
  const southwest = screenToWgs(0, cssH)
  const northeast = screenToWgs(cssW, 0)
  const west = Math.min(southwest.lng, northeast.lng)
  const east = Math.max(southwest.lng, northeast.lng)
  const south = Math.min(southwest.lat, northeast.lat)
  const north = Math.max(southwest.lat, northeast.lat)
  const steps = [30, 20, 10, 5, 2, 1, 0.5, 0.25, 0.1]
  const step = steps.find((value) => (east - west) / value <= 8) ?? 0.05
  ctx.save()
  ctx.strokeStyle = 'rgba(83, 108, 121, 0.16)'
  ctx.lineWidth = 1
  ctx.fillStyle = 'rgba(72, 94, 106, 0.64)'
  ctx.font = '11px "Inter", "Microsoft YaHei", sans-serif'
  const firstLng = Math.ceil(west / step) * step
  for (let lng = firstLng; lng <= east; lng += step) {
    const a = wgsToScreen({ lng, lat: clamp(north, -85, 85) })
    const b = wgsToScreen({ lng, lat: clamp(south, -85, 85) })
    ctx.beginPath()
    ctx.moveTo(a[0], 0)
    ctx.lineTo(b[0], cssH)
    ctx.stroke()
    const label = `${lng.toFixed(step < 1 ? 1 : 0)}°`
    if (a[0] > 36 && a[0] < cssW - 36) ctx.fillText(label, a[0] + 4, cssH - 38)
  }
  const firstLat = Math.ceil(south / step) * step
  for (let lat = firstLat; lat <= north + step * 0.25; lat += step) {
    if (lat > 85.05 || lat < -85.05) continue
    const a = wgsToScreen({ lng: clamp(west, -179, 179), lat })
    if (a[1] > 0 && a[1] < cssH) {
      ctx.beginPath()
      ctx.moveTo(0, a[1])
      ctx.lineTo(cssW, a[1])
      ctx.stroke()
      if (a[1] > 56 && a[1] < cssH - 48) ctx.fillText(`${lat.toFixed(step < 1 ? 1 : 0)}°`, 16, a[1] - 4)
    }
  }
  ctx.restore()
}

function selectionCorners(bbox: BBox): { nw: LngLat; ne: LngLat; se: LngLat; sw: LngLat } {
  return {
    nw: { lng: bbox.minLng, lat: bbox.maxLat },
    ne: { lng: bbox.maxLng, lat: bbox.maxLat },
    se: { lng: bbox.maxLng, lat: bbox.minLat },
    sw: { lng: bbox.minLng, lat: bbox.minLat },
  }
}

function drawSelection(): void {
  if (!ctx || !app.draft.bbox) return
  const corners = selectionCorners(app.draft.bbox)
  const nw = wgsToScreen(corners.nw)
  const ne = wgsToScreen(corners.ne)
  const se = wgsToScreen(corners.se)
  const sw = wgsToScreen(corners.sw)
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(nw[0], nw[1])
  ctx.lineTo(ne[0], ne[1])
  ctx.lineTo(se[0], se[1])
  ctx.lineTo(sw[0], sw[1])
  ctx.closePath()
  ctx.fillStyle = 'rgba(27, 107, 115, 0.16)'
  ctx.fill()
  ctx.strokeStyle = '#16656e'
  ctx.lineWidth = 2
  ctx.stroke()
  const handles = handlePoints(app.draft.bbox)
  if (handles.length) {
    for (const handle of handles) {
      ctx.beginPath()
      ctx.arc(handle.point[0], handle.point[1], 5.5, 0, Math.PI * 2)
      ctx.fillStyle = '#ffffff'
      ctx.fill()
      ctx.strokeStyle = '#16656e'
      ctx.lineWidth = 2
      ctx.stroke()
    }
  }
  const tag = 'WGS-84 框选'
  ctx.font = '600 11px "Inter", "Microsoft YaHei", sans-serif'
  const textWidth = ctx.measureText(tag).width
  const tagX = clamp(Math.min(nw[0], sw[0]), 8, Math.max(8, cssW - textWidth - 24))
  const tagY = Math.max(12, Math.min(nw[1], ne[1]) - 28)
  ctx.fillStyle = '#11545c'
  ctx.beginPath()
  ctx.roundRect(tagX, tagY, textWidth + 16, 22, 7)
  ctx.fill()
  ctx.fillStyle = '#ffffff'
  ctx.fillText(tag, tagX + 8, tagY + 15)
  ctx.restore()
}

function handlePoints(bbox: BBox): { key: string; point: [number, number] }[] {
  const corners = selectionCorners(bbox)
  return [
    { key: 'nw', point: wgsToScreen(corners.nw) },
    { key: 'ne', point: wgsToScreen(corners.ne) },
    { key: 'se', point: wgsToScreen(corners.se) },
    { key: 'sw', point: wgsToScreen(corners.sw) },
  ]
}

function hitHandle(px: number, py: number): string | null {
  if (!app.draft.bbox) return null
  for (const handle of handlePoints(app.draft.bbox)) {
    if (Math.hypot(handle.point[0] - px, handle.point[1] - py) <= 12) return handle.key
  }
  return null
}

function localPoint(event: PointerEvent | WheelEvent): [number, number] {
  const rect = canvas.value!.getBoundingClientRect()
  return [event.clientX - rect.left, event.clientY - rect.top]
}

function handleCursor(handle: string | null): string {
  if (mode.value === 'pan' || spaceDown.value) return 'grab'
  if (handle === 'nw' || handle === 'se') return 'nwse-resize'
  if (handle === 'ne' || handle === 'sw') return 'nesw-resize'
  return 'crosshair'
}

function onPointerDown(event: PointerEvent): void {
  if (event.button === 2 || !canvas.value) return
  event.preventDefault()
  canvas.value.focus({ preventScroll: true })
  const [px, py] = localPoint(event)
  const panning = mode.value === 'pan' || spaceDown.value || event.button === 1
  if (panning) {
    const center = displayCenter()
    drag = {
      kind: 'pan',
      pointerId: event.pointerId,
      startX: px,
      startY: py,
      centerWorld: lngLatToWorld(center.lng, center.lat, app.draft.view.zoom),
      moved: false,
    }
    cursor.value = 'grabbing'
  } else {
    const handle = hitHandle(px, py)
    if (handle && app.draft.bbox) {
      drag = {
        kind: 'resize',
        pointerId: event.pointerId,
        startX: px,
        startY: py,
        handle,
        startBbox: { ...app.draft.bbox },
        moved: false,
      }
      cursor.value = handleCursor(handle)
    } else {
      drag = {
        kind: 'select',
        pointerId: event.pointerId,
        startX: px,
        startY: py,
        startLngLat: screenToWgs(px, py),
        moved: false,
      }
      cursor.value = 'crosshair'
    }
  }
  canvas.value.setPointerCapture?.(event.pointerId)
}

function onPointerMove(event: PointerEvent): void {
  const [px, py] = localPoint(event)
  if (!drag) {
    cursor.value = handleCursor(mode.value === 'select' ? hitHandle(px, py) : null)
    return
  }
  if (drag.pointerId !== event.pointerId) return
  const dx = px - drag.startX
  const dy = py - drag.startY
  if (Math.abs(dx) > 2 || Math.abs(dy) > 2) drag.moved = true
  if (drag.kind === 'pan') {
    const next = worldToLngLat(drag.centerWorld.x - dx, drag.centerWorld.y - dy, app.draft.view.zoom)
    const wgs = fromDisplay(next, crs())
    app.draft.view.center = [clamp(wgs.lng, -179.999, 179.999), clamp(wgs.lat, -85, 85)]
  } else if (drag.kind === 'select') {
    const current = screenToWgs(px, py)
    app.draft.bbox = {
      minLng: clamp(Math.min(drag.startLngLat.lng, current.lng), -180, 180),
      maxLng: clamp(Math.max(drag.startLngLat.lng, current.lng), -180, 180),
      minLat: clamp(Math.min(drag.startLngLat.lat, current.lat), -85.0511, 85.0511),
      maxLat: clamp(Math.max(drag.startLngLat.lat, current.lat), -85.0511, 85.0511),
    }
  } else {
    const current = screenToWgs(px, py)
    const next = { ...drag.startBbox }
    const handle = drag.handle
    if (handle.includes('w')) next.minLng = clamp(current.lng, -180, next.maxLng - 0.000001)
    else next.maxLng = clamp(current.lng, next.minLng + 0.000001, 180)
    if (handle.includes('n')) next.maxLat = clamp(current.lat, next.minLat + 0.000001, 85.0511)
    else next.minLat = clamp(current.lat, -85.0511, next.maxLat - 0.000001)
    app.draft.bbox = next
  }
  requestDraw()
}

function onPointerUp(event: PointerEvent): void {
  if (!drag || drag.pointerId !== event.pointerId) return
  drag = null
  try {
    canvas.value?.releasePointerCapture(event.pointerId)
  } catch { /* ignore */ }
  if (mode.value === 'pan' || spaceDown.value) cursor.value = mode.value === 'pan' ? 'grab' : 'crosshair'
  else cursor.value = handleCursor(hitHandle(localPoint(event)[0], localPoint(event)[1]))
}

function onPointerCancel(event: PointerEvent): void {
  if (drag?.pointerId === event.pointerId) drag = null
  cursor.value = handleCursor(null)
}

function onWheel(event: WheelEvent): void {
  event.preventDefault()
  const [px, py] = localPoint(event)
  const before = screenToWgs(px, py)
  const nextZoom = clamp(app.draft.view.zoom * Math.exp(-event.deltaY * 0.0015), 2, 18)
  const displayBefore = toDisplay(before, crs())
  const beforeWorld = lngLatToWorld(displayBefore.lng, displayBefore.lat, nextZoom)
  const centerDisplay = worldToLngLat(beforeWorld.x - (px - cssW / 2), beforeWorld.y - (py - cssH / 2), nextZoom)
  const centerWgs = fromDisplay(centerDisplay, crs())
  app.draft.view.zoom = nextZoom
  app.draft.view.center = [clamp(centerWgs.lng, -179.999, 179.999), clamp(centerWgs.lat, -85, 85)]
  requestDraw()
}

function zoomBy(delta: number): void {
  app.draft.view.zoom = clamp(app.draft.view.zoom + delta, 2, 18)
  requestDraw()
}

function panBy(dx: number, dy: number): void {
  const zoom = app.draft.view.zoom
  const center = displayCenter()
  const world = lngLatToWorld(center.lng, center.lat, zoom)
  const next = worldToLngLat(world.x - dx, world.y - dy, zoom)
  const wgs = fromDisplay(next, crs())
  app.draft.view.center = [clamp(wgs.lng, -179.999, 179.999), clamp(wgs.lat, -85, 85)]
  requestDraw()
}

function clearSelection(): void {
  app.draft.bbox = null
  requestDraw()
}

function retryTiles(): void {
  for (const entry of tiles.values()) {
    if (entry.timer !== null) window.clearTimeout(entry.timer)
  }
  tiles.clear()
  requestDraw()
}

function setMode(next: 'select' | 'pan'): void {
  mode.value = next
  cursor.value = next === 'pan' ? 'grab' : 'crosshair'
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.key === ' ' || event.code === 'Space') {
    event.preventDefault()
    spaceDown.value = true
    cursor.value = drag?.kind === 'pan' ? 'grabbing' : 'grab'
    return
  }
  if (event.key === 'Escape') {
    clearSelection()
    return
  }
  if (event.key === '+' || event.key === '=' || event.key === 'Add') {
    event.preventDefault()
    zoomBy(1)
    return
  }
  if (event.key === '-' || event.key === '_' || event.key === 'Subtract') {
    event.preventDefault()
    zoomBy(-1)
    return
  }
  const step = event.shiftKey ? 160 : 60
  if (event.key === 'ArrowLeft') panBy(step, 0)
  else if (event.key === 'ArrowRight') panBy(-step, 0)
  else if (event.key === 'ArrowUp') panBy(0, step)
  else if (event.key === 'ArrowDown') panBy(0, -step)
  else return
  event.preventDefault()
}

function onKeyUp(event: KeyboardEvent): void {
  if (event.key === ' ' || event.code === 'Space') {
    spaceDown.value = false
    cursor.value = mode.value === 'pan' ? 'grab' : 'crosshair'
  }
}

function onWindowBlur(): void {
  spaceDown.value = false
  drag = null
  cursor.value = mode.value === 'pan' ? 'grab' : 'crosshair'
}

async function saveKey(): Promise<void> {
  if (keyBusy.value) return
  keyBusy.value = true
  const ok = await saveTiandituKey(keyInput.value)
  if (ok) {
    keyInput.value = ''
    showSettings.value = false
  }
  keyBusy.value = false
}
</script>

<template>
  <div ref="shell" class="map-shell relative w-full overflow-hidden rounded-2xl border border-line bg-[#e8eef0]">
    <canvas
      ref="canvas"
      class="absolute inset-0 h-full w-full outline-none"
      :style="{ cursor, touchAction: 'none' }"
      tabindex="0"
      role="application"
      aria-label="空域范围地图。拖拽框选 WGS-84 矩形，拖动四角调整；方向键平移，加减号缩放，Esc 清除。无底图时仍可通过右侧精确输入经纬度。"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @pointerleave="!drag && (cursor = handleCursor(null))"
      @wheel="onWheel"
      @keydown="onKeyDown"
      @keyup="onKeyUp"
      @contextmenu.prevent
    />

    <div class="pointer-events-none absolute inset-x-3 top-3 flex items-start justify-between gap-3">
      <div class="pointer-events-auto flex flex-wrap items-center gap-1 rounded-xl border border-line/80 bg-surface/92 p-1 shadow-sm backdrop-blur">
        <button
          type="button"
          class="flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition"
          :class="mode === 'select' ? 'bg-brand text-white' : 'text-muted hover:bg-brand-soft hover:text-brand-strong'"
          :aria-pressed="mode === 'select'"
          @click="setMode('select')"
        >
          <AppIcon name="map" :size="16" />框选
        </button>
        <button
          type="button"
          class="flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition"
          :class="mode === 'pan' ? 'bg-brand text-white' : 'text-muted hover:bg-brand-soft hover:text-brand-strong'"
          :aria-pressed="mode === 'pan'"
          title="也可以按住空格拖拽平移"
          @click="setMode('pan')"
        >
          <AppIcon name="compass" :size="16" />平移
        </button>
        <span class="mx-1 h-5 w-px bg-line" aria-hidden="true" />
        <button type="button" class="flex h-9 w-9 items-center justify-center rounded-lg text-muted transition hover:bg-brand-soft hover:text-brand-strong" aria-label="放大" @click="zoomBy(1)">
          <AppIcon name="plus" :size="17" />
        </button>
        <button type="button" class="flex h-9 w-9 items-center justify-center rounded-lg text-muted transition hover:bg-brand-soft hover:text-brand-strong" aria-label="缩小" @click="zoomBy(-1)">
          <AppIcon name="minus" :size="17" />
        </button>
        <span class="mx-1 h-5 w-px bg-line" aria-hidden="true" />
        <button
          type="button"
          class="flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-muted transition hover:bg-danger-soft hover:text-danger disabled:opacity-40"
          :disabled="!app.draft.bbox"
          @click="clearSelection"
        >
          <AppIcon name="x" :size="15" />清除
        </button>
      </div>

      <div class="pointer-events-auto relative flex max-w-[62%] flex-col items-end gap-2">
        <div class="flex items-center gap-1 rounded-xl border border-line/80 bg-surface/92 p-1 shadow-sm backdrop-blur">
          <select
            :value="app.draft.providerId"
            class="h-9 max-w-[190px] rounded-lg border-0 bg-transparent px-2 text-xs font-semibold text-ink outline-none"
            aria-label="底图来源"
            @change="app.draft.providerId = ($event.target as HTMLSelectElement).value"
          >
            <option v-for="item in app.basemaps?.providers ?? []" :key="item.id" :value="item.id">
              {{ item.name }}{{ item.available ? '' : '（未配置）' }}
            </option>
          </select>
          <button
            type="button"
            class="flex h-9 w-9 items-center justify-center rounded-lg text-muted transition hover:bg-brand-soft hover:text-brand-strong"
            :aria-expanded="showSettings"
            aria-label="底图设置与天地图 Key"
            title="底图设置"
            @click="showSettings = !showSettings"
          >
            <AppIcon name="key" :size="17" />
          </button>
        </div>
        <div v-if="showSettings" class="w-[min(330px,calc(100vw-48px))] rounded-xl border border-line bg-surface p-4 text-left shadow-lg" @pointerdown.stop>
          <div class="flex items-start justify-between gap-3">
            <div>
              <div class="text-sm font-semibold text-ink">{{ provider?.name }}</div>
              <div class="mt-1 text-xs leading-5 text-muted">{{ provider?.description }}</div>
            </div>
            <button type="button" class="rounded-md p-1 text-muted hover:bg-surface-soft" aria-label="关闭底图设置" @click="showSettings = false">
              <AppIcon name="x" :size="16" />
            </button>
          </div>
          <div class="mt-3 rounded-lg bg-surface-soft px-2.5 py-2 text-[11px] leading-5 text-muted">
            坐标系：{{ provider?.crs }} · 内部框选与抓取统一为 WGS-84
          </div>
          <form v-if="provider?.requiresKey" class="mt-3" @submit.prevent="saveKey">
            <label for="tdt-key" class="field-label !text-xs">天地图 Key（tk）</label>
            <input
              id="tdt-key"
              v-model="keyInput"
              type="password"
              autocomplete="new-password"
              spellcheck="false"
              class="field-input !min-h-10 !text-xs"
              placeholder="留空并保存可清除本机配置"
              :disabled="keyBusy"
            />
            <div class="mt-1.5 flex items-center justify-between gap-2">
              <span class="text-[11px]" :class="provider.keyConfigured ? 'text-success' : 'text-warning'">
                {{ provider.keyConfigured ? '本机已配置 Key' : '尚未配置 Key，底图不可用' }}
              </span>
              <button type="submit" class="btn-secondary !min-h-9 !px-3 !py-1.5 !text-xs" :disabled="keyBusy">
                {{ keyBusy ? '保存中…' : '保存 Key' }}
              </button>
            </div>
            <p class="mt-2 text-[11px] leading-4 text-muted">Key 只保存在服务端本机配置，不写入浏览器草稿或日志。没有 Key 也可以无底图框选。</p>
          </form>
          <p v-else class="mt-3 text-[11px] leading-5 text-muted">公共 OSM 瓦片无 SLA 且国内可能较慢；仅作为你显式选择的可选底图，不要批量预取。</p>
        </div>
      </div>
    </div>

    <div class="pointer-events-none absolute inset-x-3 bottom-3 flex flex-wrap items-end justify-between gap-2">
      <div class="pointer-events-auto flex max-w-[calc(100%-8px)] flex-wrap items-center gap-2">
        <div
          class="flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium shadow-sm backdrop-blur"
          :class="{
            'border-warning/25 bg-warning-soft/95 text-warning': mapStatus === 'unavailable' || mapStatus === 'error' || mapStatus === 'partial',
            'border-success/20 bg-success-soft/95 text-success': mapStatus === 'loaded',
            'border-line bg-surface/92 text-muted': mapStatus === 'loading' || mapStatus === 'idle',
          }"
          role="status"
          aria-live="polite"
        >
          <span v-if="mapStatus === 'loading'" class="spinner" aria-hidden="true" />
          <AppIcon v-else-if="mapStatus === 'unavailable' || mapStatus === 'error' || mapStatus === 'partial'" name="wifiOff" :size="14" />
          <AppIcon v-else-if="mapStatus === 'loaded'" name="check" :size="14" />
          <AppIcon v-else name="layers" :size="14" />
          <span>
            {{ statusLabel }}<template v-if="mapStatus === 'unavailable'">：{{ provider?.unavailableReason }}</template>
          </span>
          <button
            v-if="mapStatus === 'partial' || mapStatus === 'error'"
            type="button"
            class="ml-1 rounded border border-current/30 px-1.5 py-0.5 font-semibold hover:bg-white/40"
            @click="retryTiles"
          >重试</button>
        </div>
        <div class="rounded-lg bg-surface/86 px-2.5 py-1.5 text-[11px] text-muted shadow-sm backdrop-blur">
          中心 {{ centerReadout }} · z{{ app.draft.view.zoom.toFixed(1) }}
        </div>
      </div>
      <div class="rounded-lg bg-surface/88 px-2.5 py-1.5 text-[11px] text-muted shadow-sm backdrop-blur">
        {{ provider?.attribution ?? '底图署名' }}
      </div>
    </div>
  </div>
</template>

<style scoped>
.map-shell {
  height: clamp(560px, calc(100vh - 250px), 780px);
  min-height: 560px;
}

@media (max-width: 900px) {
  .map-shell {
    height: 480px;
    min-height: 420px;
  }
}
</style>
