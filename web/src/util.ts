import type { BBox, JobStatus } from './types'

export function formatBytes(value: number | null | undefined): string {
  const bytes = Number(value) || 0
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

export function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分 ${sec % 60} 秒`
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`
}

export function formatClock(value: string | number | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export function formatDateTime(value: string | number | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', { hour12: false })
}

export function localDateStamp(date = new Date()): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function localTimestamp(date = new Date()): string {
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((value) => String(value).padStart(2, '0'))
    .join('')
  return `${localDateStamp(date)}-${time}`
}

export function defaultPackName(date = new Date()): string {
  return `UOM适飞空域-${localTimestamp(date)}`
}

export function isValidPhone(value: string): boolean {
  return /^1[3-9]\d{9}$/.test(value.trim())
}

export function isValidBBoxShape(bbox: BBox | null): bbox is BBox {
  return Boolean(
    bbox &&
      [bbox.minLng, bbox.minLat, bbox.maxLng, bbox.maxLat].every(Number.isFinite) &&
      bbox.minLng >= -180 &&
      bbox.maxLng <= 180 &&
      bbox.minLat >= -85.0511 &&
      bbox.maxLat <= 85.0511 &&
      bbox.minLng < bbox.maxLng &&
      bbox.minLat < bbox.maxLat,
  )
}

export function bboxCenter(bbox: BBox): [number, number] {
  return [(bbox.minLng + bbox.maxLng) / 2, (bbox.minLat + bbox.maxLat) / 2]
}

export function formatCoord(value: number): string {
  return Number.isFinite(value) ? value.toFixed(5) : '—'
}

export function isRunningStatus(status: JobStatus | null | undefined): boolean {
  return Boolean(
    status &&
      ['queued', 'authorizing', 'fetching', 'exporting', 'verifying', 'cancelling'].includes(status),
  )
}

export function isRetryableStatus(status: JobStatus): boolean {
  return ['fetch_failed', 'export_failed', 'failed', 'cancelled', 'interrupted'].includes(status)
}

export function statusLabel(status: JobStatus): string {
  const labels: Record<JobStatus, string> = {
    queued: '排队中',
    authorizing: '授权中',
    fetching: '拉取空域',
    exporting: '渲染瓦片',
    verifying: '校验离线包',
    completed: '已完成',
    completed_empty: '空结果',
    fetch_failed: '抓取未完成',
    export_failed: '生成失败',
    failed: '失败',
    cancelling: '正在取消',
    cancelled: '已取消',
    interrupted: '服务中断',
  }
  return labels[status] ?? status
}
