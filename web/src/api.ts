import type { ErrorPayload } from './types'

export class ApiError extends Error {
  readonly code: string
  readonly field?: string
  readonly retryAfter?: number
  readonly retryable: boolean
  readonly status: number
  readonly payload: ErrorPayload

  constructor(payload: ErrorPayload, status = 0) {
    super(payload.message)
    this.name = 'ApiError'
    this.code = payload.code
    this.field = payload.field
    this.retryAfter = payload.retryAfter
    this.retryable = payload.retryable ?? false
    this.status = status
    this.payload = payload
  }
}

let csrfToken = ''
let sessionPromise: Promise<string> | null = null

export async function ensureSession(force = false): Promise<string> {
  if (csrfToken && !force) return csrfToken
  if (sessionPromise && !force) return sessionPromise
  sessionPromise = fetch('/api/v1/session', { credentials: 'same-origin', cache: 'no-store' })
    .then(async (response) => {
      const data = await response.json().catch(() => ({}))
      if (!response.ok || typeof data.csrfToken !== 'string') {
        throw new Error('无法建立本地会话，请刷新页面')
      }
      csrfToken = data.csrfToken
      return csrfToken
    })
    .finally(() => {
      sessionPromise = null
    })
  return sessionPromise
}

export async function api<T>(path: string, options: {
  method?: string
  body?: unknown
  rawBody?: BodyInit
  contentType?: string
  retryCsrf?: boolean
} = {}): Promise<T> {
  const method = options.method ?? 'GET'
  const token = await ensureSession()
  const headers: Record<string, string> = {}
  if (method !== 'GET' && method !== 'HEAD') headers['x-csrf-token'] = token
  let body: BodyInit | undefined
  if (options.rawBody !== undefined) {
    body = options.rawBody
    headers['content-type'] = options.contentType ?? 'application/octet-stream'
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body)
    headers['content-type'] = 'application/json'
  }
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
    body,
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok || data?.ok === false) {
    const payload: ErrorPayload = data?.error ?? {
      code: `HTTP_${response.status}`,
      message: `请求失败（${response.status}）`,
      retryable: response.status >= 500,
    }
    if (payload.code === 'CSRF_INVALID' && options.retryCsrf !== false) {
      await ensureSession(true)
      return api<T>(path, { ...options, retryCsrf: false })
    }
    throw new ApiError(payload, response.status)
  }
  return data as T
}

export async function apiText(path: string): Promise<string> {
  await ensureSession()
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store' })
  const text = await response.text()
  if (!response.ok) {
    let payload: ErrorPayload = { code: `HTTP_${response.status}`, message: `请求失败（${response.status}）` }
    try {
      const data = JSON.parse(text)
      if (data?.error) payload = data.error
    } catch { /* 保留状态码文案 */ }
    throw new ApiError(payload, response.status)
  }
  return text
}
