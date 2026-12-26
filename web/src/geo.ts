// 浏览器端范围估算与地图坐标适配；内部 bbox 始终是 WGS-84。
export interface LngLat { lng: number; lat: number }

export const TILE_SIZE = 256
export const MAX_LAT = 85.0511287798066
export const MIN_MAP_ZOOM = 4
/** 本工具只处理 UOM 中国适飞空域；框选和开始任务都限制在该矩形内。 */
export const CHINA_BOUNDS = { minLng: 73, minLat: 18, maxLng: 135.5, maxLat: 54.5 } as const

export function isWithinChina(lng: number, lat: number): boolean {
  return lng >= CHINA_BOUNDS.minLng && lng <= CHINA_BOUNDS.maxLng && lat >= CHINA_BOUNDS.minLat && lat <= CHINA_BOUNDS.maxLat
}

export function isBBoxWithinChina(bbox: { minLng: number; minLat: number; maxLng: number; maxLat: number }): boolean {
  return (
    bbox.minLng >= CHINA_BOUNDS.minLng &&
    bbox.maxLng <= CHINA_BOUNDS.maxLng &&
    bbox.minLat >= CHINA_BOUNDS.minLat &&
    bbox.maxLat <= CHINA_BOUNDS.maxLat
  )
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

export function lngLatToWorld(lng: number, lat: number, zoom: number): { x: number; y: number } {
  const size = TILE_SIZE * 2 ** zoom
  const clamped = clamp(lat, -MAX_LAT, MAX_LAT)
  const sin = Math.sin((clamped * Math.PI) / 180)
  return {
    x: ((lng + 180) / 360) * size,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size,
  }
}

export function worldToLngLat(x: number, y: number, zoom: number): LngLat {
  const size = TILE_SIZE * 2 ** zoom
  const lng = (x / size) * 360 - 180
  const n = Math.PI - (2 * Math.PI * y) / size
  const lat = (180 / Math.PI) * Math.atan(Math.sinh(n))
  return { lng, lat }
}

/** 某个瓦片在其所在整数级别 tileZ 下，显示到当前（可带小数的）zoom 时的屏幕边长。 */
export function tileScreenSizeAtZoom(zoom: number, tileZ: number): number {
  return TILE_SIZE * 2 ** (zoom - tileZ)
}

export function tileRangeForBBox(bbox: { minLng: number; minLat: number; maxLng: number; maxLat: number }, z: number): {
  minX: number
  maxX: number
  minY: number
  maxY: number
  count: number
} {
  const n = 2 ** z
  const x = (lng: number) => clamp(Math.floor(((lng + 180) / 360) * n), 0, n - 1)
  const y = (lat: number) => {
    const clamped = clamp(lat, -MAX_LAT, MAX_LAT)
    const sin = Math.sin((clamped * Math.PI) / 180)
    return clamp(Math.floor((0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * n), 0, n - 1)
  }
  const minX = x(bbox.minLng)
  const maxX = x(bbox.maxLng)
  const minY = y(bbox.maxLat)
  const maxY = y(bbox.minLat)
  return { minX, maxX, minY, maxY, count: (maxX - minX + 1) * (maxY - minY + 1) }
}

export function rootCountForBBox(bbox: { minLng: number; minLat: number; maxLng: number; maxLat: number }): number {
  return tileRangeForBBox(bbox, 9).count
}

export function approximateAreaKm2(bbox: { minLng: number; minLat: number; maxLng: number; maxLat: number }): number {
  const midLat = ((bbox.minLat + bbox.maxLat) / 2) * (Math.PI / 180)
  return (
    Math.abs(bbox.maxLng - bbox.minLng) *
    Math.abs(bbox.maxLat - bbox.minLat) *
    111.32 *
    111.32 *
    Math.max(0.01, Math.cos(midLat))
  )
}

const PI = Math.PI
const A = 6378245.0
const EE = 0.00669342162296594323

function outsideChina(lng: number, lat: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271
}

function transformLat(x: number, y: number): number {
  let ret = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x))
  ret += ((20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2) / 3
  ret += ((20 * Math.sin(y * PI) + 40 * Math.sin((y / 3) * PI)) * 2) / 3
  ret += ((160 * Math.sin((y / 12) * PI) + 320 * Math.sin((y * PI) / 30)) * 2) / 3
  return ret
}

function transformLng(x: number, y: number): number {
  let ret = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x))
  ret += ((20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2) / 3
  ret += ((20 * Math.sin(x * PI) + 40 * Math.sin((x / 3) * PI)) * 2) / 3
  ret += ((150 * Math.sin((x / 12) * PI) + 300 * Math.sin((x / 30) * PI)) * 2) / 3
  return ret
}

export function wgs84ToGcj02(lng: number, lat: number): LngLat {
  if (outsideChina(lng, lat)) return { lng, lat }
  let dLat = transformLat(lng - 105, lat - 35)
  let dLng = transformLng(lng - 105, lat - 35)
  const radLat = (lat / 180) * PI
  let magic = Math.sin(radLat)
  magic = 1 - EE * magic * magic
  const sqrtMagic = Math.sqrt(magic)
  dLat = (dLat * 180) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI)
  dLng = (dLng * 180) / ((A / sqrtMagic) * Math.cos(radLat) * PI)
  return { lng: lng + dLng, lat: lat + dLat }
}

export function gcj02ToWgs84(lng: number, lat: number): LngLat {
  if (outsideChina(lng, lat)) return { lng, lat }
  let w = { lng, lat }
  for (let i = 0; i < 8; i += 1) {
    const g = wgs84ToGcj02(w.lng, w.lat)
    w = { lng: w.lng + (lng - g.lng), lat: w.lat + (lat - g.lat) }
  }
  return w
}

/** 内部 WGS-84 → 底图显示坐标；GCJ-02 provider 在边界显式转换。 */
export function toDisplay(point: LngLat, crs: string): LngLat {
  return crs === 'GCJ02' ? wgs84ToGcj02(point.lng, point.lat) : point
}

export function fromDisplay(point: LngLat, crs: string): LngLat {
  return crs === 'GCJ02' ? gcj02ToWgs84(point.lng, point.lat) : point
}
