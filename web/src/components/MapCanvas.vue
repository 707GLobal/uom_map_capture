<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { app, saveTiandituKey } from '../store'
import { CHINA_BOUNDS, MIN_MAP_ZOOM, clamp, fromDisplay, lngLatToWorld, tileScreenSizeAtZoom, toDisplay, worldToLngLat } from '../geo'
import type { BasemapProvider, BBox } from '../types'
import { themeState } from '../theme'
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

interface ZoomAnimation {
  from: number
  to: number
  anchor: LngLat
  px: number
  py: number
  startedAt: number
  duration: number
}

const MAX_TILE_RETRIES = 2
const shell = ref<HTMLDivElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const mode = ref<'select' | 'pan'>('pan')
const cursor = ref('grab')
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
let zoomRaf = 0
let zoomAnim: ZoomAnimation | null = null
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
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', onPointerUp)
  window.addEventListener('pointercancel', onPointerCancel)
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  window.removeEventListener('blur', onWindowBlur)
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerup', onPointerUp)
  window.removeEventListener('pointercancel', onPointerCancel)
  if (raf) cancelAnimationFrame(raf)
  if (zoomRaf) cancelAnimationFrame(zoomRaf)
  zoomAnim = null
  for (const entry of tiles.values()) if (entry.timer !== null) window.clearTimeout(entry.timer)
  tiles.clear()
})

watch(
  () => [app.draft.bbox, app.draft.view.center[0], app.draft.view.center[1], app.draft.view.zoom, app.draft.providerId, themeState.resolved],
  () => requestDraw(),
  { deep: true },
)

function crs(): string {
  return provider.value?.crs ?? 'WGS84'
}

function resize(): void {
  if (!shell.value || !canvas.value || !ctx) return
  cancelZoomAnimation()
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

function cancelZoomAnimation(): void {
  if (zoomRaf) cancelAnimationFrame(zoomRaf)
  zoomRaf = 0
  zoomAnim = null
}

function startZoomTo(target: number, px: number, py: number): void {
  const from = app.draft.view.zoom
  const to = clamp(target, MIN_MAP_ZOOM, 18)
  if (Math.abs(to - from) < 0.0001) {
    cancelZoomAnimation()
    return
  }
  zoomAnim = {
    from,
    to,
    anchor: screenToWgs(px, py),
    px,
    py,
    startedAt: performance.now(),
    duration: 150,
  }
  if (zoomRaf) cancelAnimationFrame(zoomRaf)
  zoomRaf = requestAnimationFrame(stepZoom)
}

function stepZoom(now: number): void {
  const anim = zoomAnim
  if (!anim) {
    zoomRaf = 0
    return
  }
  const progress = Math.min(1, Math.max(0, (now - anim.startedAt) / anim.duration))
  const eased = 1 - (1 - progress) ** 3
  const zoom = anim.from + (anim.to - anim.from) * eased
  const anchorDisplay = toDisplay(anim.anchor, crs())
  const anchorWorld = lngLatToWorld(anchorDisplay.lng, anchorDisplay.lat, zoom)
  const centerDisplay = worldToLngLat(
    anchorWorld.x - (anim.px - cssW / 2),
    anchorWorld.y - (anim.py - cssH / 2),
    zoom,
  )
  app.draft.view.zoom = zoom
  app.draft.view.center = clampViewCenter(fromDisplay(centerDisplay, crs()))
  requestDraw()
  if (progress < 1) {
    zoomRaf = requestAnimationFrame(stepZoom)
  } else {
    zoomRaf = 0
    zoomAnim = null
  }
}

function displayCenter(): LngLat {
  const [lng, lat] = app.draft.view.center
  return toDisplay({ lng, lat }, crs())
}

function clampChinaPoint(point: LngLat): LngLat {
  return {
    lng: clamp(point.lng, CHINA_BOUNDS.minLng, CHINA_BOUNDS.maxLng),
    lat: clamp(point.lat, CHINA_BOUNDS.minLat, CHINA_BOUNDS.maxLat),
  }
}

function clampViewCenter(point: LngLat): [number, number] {
  const fixed = clampChinaPoint(point)
  return [fixed.lng, fixed.lat]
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

/** 画布不能直接消费 Tailwind 类，读取 CSS 主题变量以跟随日间/夜间切换。 */
function mapToken(name: string, fallback: string): string {
  try {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
  } catch {
    return fallback
  }
}

function draw(): void {
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = mapToken('--map-bg', '#e8eef0')
  ctx.fillRect(0, 0, cssW, cssH)
  const current = provider.value
  let loaded = 0
  let fallbackVisible = false
  let pending = 0
  let failed = 0
  if (current?.available && current.layers.length > 0) {
    // 夜间只压暗栅格底图，经纬网与框选标记仍保持原有对比度。
    ctx.filter = themeState.resolved === 'dark' ? 'brightness(0.78) saturate(0.88)' : 'none'
    const zoom = app.draft.view.zoom
    const tileZ = clamp(Math.round(zoom), current.minZoom, current.maxZoom)
    const n = 2 ** tileZ
    const tileScreen = tileScreenSizeAtZoom(zoom, tileZ)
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
            if (drawParentFallback(current, layer.id, tx, ty, tileZ, tileScreen, centerWorld)) fallbackVisible = true
            failed += 1
          } else {
            if (drawParentFallback(current, layer.id, tx, ty, tileZ, tileScreen, centerWorld)) fallbackVisible = true
            pending += 1
          }
        }
      }
    }
    ctx.filter = 'none'
  }
  visibleStats.loaded = loaded
  visibleStats.pending = pending
  visibleStats.failed = failed
  if (!current?.available) mapStatus.value = 'unavailable'
  else if (pending > 0) mapStatus.value = 'loading'
  else if (failed > 0) mapStatus.value = loaded > 0 ? 'partial' : 'error'
  else if (loaded > 0) mapStatus.value = 'loaded'
  else mapStatus.value = 'idle'

  if (loaded === 0 && !fallbackVisible) drawGraticule()
  drawSelection()
}

function drawParentFallback(
  current: BasemapProvider,
  layerId: string,
  tx: number,
  ty: number,
  tileZ: number,
  tileScreen: number,
  centerWorld: { x: number; y: number },
): boolean {
  if (!ctx) return false
  const lowestZ = Math.max(MIN_MAP_ZOOM, current.minZoom)
  for (let depth = 1; depth <= Math.min(5, tileZ - lowestZ); depth += 1) {
    const parentZ = tileZ - depth
    const factor = 2 ** depth
    const parentX = Math.floor(tx / factor)
    const parentY = Math.floor(ty / factor)
    const parent = tiles.get(`${current.id}:${layerId}:${parentZ}/${parentX}/${parentY}`)
    if (!parent || parent.status !== 'loaded' || !parent.img.complete || parent.img.naturalWidth <= 0) continue
    const parentTileScreen = tileScreen * factor
    const parentXScreen = parentX * parentTileScreen - centerWorld.x + cssW / 2
    const parentYScreen = parentY * parentTileScreen - centerWorld.y + cssH / 2
    const subX = tx - parentX * factor
    const subY = ty - parentY * factor
    const sourceW = parent.img.naturalWidth / factor
    const sourceH = parent.img.naturalHeight / factor
    const targetX = parentXScreen + subX * tileScreen
    const targetY = parentYScreen + subY * tileScreen
    ctx.drawImage(
      parent.img,
      subX * sourceW,
      subY * sourceH,
      sourceW,
      sourceH,
      targetX,
      targetY,
      tileScreen + 0.4,
      tileScreen + 0.4,
    )
    return true
  }
  return false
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
  ctx.strokeStyle = mapToken('--map-grid', 'rgba(83, 108, 121, 0.16)')
  ctx.lineWidth = 1
  ctx.fillStyle = mapToken('--map-grid-label', 'rgba(72, 94, 106, 0.64)')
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
  ctx.fillStyle = mapToken('--map-selection-fill', 'rgba(27, 107, 115, 0.16)')
  ctx.fill()
  ctx.strokeStyle = mapToken('--map-selection-stroke', '#16656e')
  ctx.lineWidth = 2
  ctx.stroke()
  const handles = handlePoints(app.draft.bbox)
  if (handles.length) {
    for (const handle of handles) {
      ctx.beginPath()
      ctx.arc(handle.point[0], handle.point[1], 5.5, 0, Math.PI * 2)
      ctx.fillStyle = mapToken('--map-handle-fill', '#ffffff')
      ctx.fill()
      ctx.strokeStyle = mapToken('--map-selection-stroke', '#16656e')
      ctx.lineWidth = 2
      ctx.stroke()
    }
  }
  const tag = 'WGS-84 框选'
  ctx.font = '600 11px "Inter", "Microsoft YaHei", sans-serif'
  const textWidth = ctx.measureText(tag).width
  const tagX = clamp(Math.min(nw[0], sw[0]), 8, Math.max(8, cssW - textWidth - 24))
  const tagY = Math.max(12, Math.min(nw[1], ne[1]) - 28)
  ctx.fillStyle = mapToken('--map-tag-bg', '#11545c')
  ctx.beginPath()
  ctx.roundRect(tagX, tagY, textWidth + 16, 22, 7)
  ctx.fill()
  ctx.fillStyle = mapToken('--map-tag-text', '#ffffff')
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
  const clientX = Number.isFinite(event.clientX) ? event.clientX : rect.left + rect.width / 2
  const clientY = Number.isFinite(event.clientY) ? event.clientY : rect.top + rect.height / 2
  return [clientX - rect.left, clientY - rect.top]
}

function handleCursor(handle: string | null): string {
  if (mode.value === 'pan' || spaceDown.value) return 'grab'
  if (handle === 'nw' || handle === 'se') return 'nwse-resize'
  if (handle === 'ne' || handle === 'sw') return 'nesw-resize'
  return 'crosshair'
}

function onPointerDown(event: PointerEvent): void {
  if (event.button === 2 || !canvas.value || drag) return
  event.preventDefault()
  cancelZoomAnimation()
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
        startLngLat: clampChinaPoint(screenToWgs(px, py)),
        moved: false,
      }
      cursor.value = 'crosshair'
    }
  }
  try {
    canvas.value.setPointerCapture?.(event.pointerId)
  } catch { /* ignore */ }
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
    app.draft.view.center = clampViewCenter(wgs)
  } else if (drag.kind === 'select') {
    const current = clampChinaPoint(screenToWgs(px, py))
    app.draft.bbox = {
      minLng: Math.min(drag.startLngLat.lng, current.lng),
      maxLng: Math.max(drag.startLngLat.lng, current.lng),
      minLat: Math.min(drag.startLngLat.lat, current.lat),
      maxLat: Math.max(drag.startLngLat.lat, current.lat),
    }
  } else {
    const current = clampChinaPoint(screenToWgs(px, py))
    const next = { ...drag.startBbox }
    const handle = drag.handle
    if (handle.includes('w')) next.minLng = clamp(current.lng, CHINA_BOUNDS.minLng, next.maxLng - 0.000001)
    else next.maxLng = clamp(current.lng, next.minLng + 0.000001, CHINA_BOUNDS.maxLng)
    if (handle.includes('n')) next.maxLat = clamp(current.lat, next.minLat + 0.000001, CHINA_BOUNDS.maxLat)
    else next.minLat = clamp(current.lat, CHINA_BOUNDS.minLat, next.maxLat - 0.000001)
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
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 360 : 1
  const delta = clamp(event.deltaY * unit, -240, 240)
  const base = zoomAnim ? zoomAnim.to : app.draft.view.zoom
  const target = clamp(base * Math.exp(-delta * 0.0015), MIN_MAP_ZOOM, 18)
  startZoomTo(target, px, py)
}

function zoomBy(delta: number): void {
  const base = zoomAnim ? zoomAnim.to : app.draft.view.zoom
  startZoomTo(base + delta, cssW / 2, cssH / 2)
}

function panBy(dx: number, dy: number): void {
  cancelZoomAnimation()
  const zoom = app.draft.view.zoom
  const center = displayCenter()
  const world = lngLatToWorld(center.lng, center.lat, zoom)
  const next = worldToLngLat(world.x - dx, world.y - dy, zoom)
  const wgs = fromDisplay(next, crs())
  app.draft.view.center = clampViewCenter(wgs)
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
  cancelZoomAnimation()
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
  <div ref="shell" class="map-shell relative w-full overflow-hidden rounded-2xl border border-line">
    <canvas
      ref="canvas"
      class="absolute inset-0 h-full w-full outline-none"
      :style="{ cursor, touchAction: 'none' }"
      tabindex="0"
      role="application"
      aria-label="空域范围地图。默认拖拽平移；选择框选工具后拖拽绘制矩形并拖动四角调整；方向键平移，加减号缩放，Esc 清除。"
      @pointerdown="onPointerDown"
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
          :class="mode === 'pan' ? 'bg-brand text-white' : 'text-muted hover:bg-brand-soft hover:text-brand-strong'"
          :aria-pressed="mode === 'pan'"
          title="也可以按住空格拖拽平移"
          @click="setMode('pan')"
        >
          <AppIcon name="move" :size="16" />平移
        </button>
        <button
          type="button"
          class="flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition"
          :class="mode === 'select' ? 'bg-brand text-white' : 'text-muted hover:bg-brand-soft hover:text-brand-strong'"
          :aria-pressed="mode === 'select'"
          @click="setMode('select')"
        >
          <AppIcon name="map" :size="16" />框选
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
          <div class="flex items-center justify-between gap-3">
            <div>
              <div class="text-sm font-semibold text-ink">{{ provider?.name }}</div>
              <div class="mt-0.5 text-[11px] text-muted">{{ provider?.crs }}</div>
            </div>
            <button type="button" class="rounded-md p-1 text-muted hover:bg-surface-soft" aria-label="关闭底图设置" @click="showSettings = false">
              <AppIcon name="x" :size="16" />
            </button>
          </div>
          <form v-if="provider?.requiresKey" class="mt-3" @submit.prevent="saveKey">
            <label for="tdt-key" class="field-label !text-xs">天地图 Key</label>
            <input
              id="tdt-key"
              v-model="keyInput"
              type="password"
              autocomplete="new-password"
              spellcheck="false"
              class="field-input !min-h-10 !text-xs"
              placeholder="留空可清除"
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
          </form>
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
          <span>{{ statusLabel }}</span>
          <button
            v-if="mapStatus === 'partial' || mapStatus === 'error'"
            type="button"
            class="ml-1 rounded border border-current/30 px-1.5 py-0.5 font-semibold hover:opacity-80"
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
  background: var(--map-bg);
}

@media (max-width: 900px) {
  .map-shell {
    height: 440px;
    min-height: 380px;
  }
}

@media (min-width: 901px) and (max-width: 1279px) {
  .map-shell {
    height: 560px;
    min-height: 560px;
  }
}
</style>
