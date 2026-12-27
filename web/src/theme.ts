import { reactive } from 'vue'

export type ResolvedTheme = 'light' | 'dark'

const STORAGE_KEY = 'uomcap.theme'
const LIGHT_THEME_COLOR = '#f3f5f7'
const DARK_THEME_COLOR = '#0b1216'

export const themeState = reactive<{ resolved: ResolvedTheme }>({ resolved: 'light' })

let listening = false

function storedTheme(): ResolvedTheme | null {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY)
    return value === 'light' || value === 'dark' ? value : null
  } catch {
    return null
  }
}

function systemTheme(): ResolvedTheme {
  try {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

function applyTheme(resolved: ResolvedTheme): void {
  const root = document.documentElement
  root.dataset.theme = resolved
  root.classList.toggle('dark', resolved === 'dark')
  root.style.colorScheme = resolved
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', resolved === 'dark' ? DARK_THEME_COLOR : LIGHT_THEME_COLOR)
  themeState.resolved = resolved
}

/** 首次加载跟随系统；用户手动选择后以本机偏好为准。 */
export function initTheme(): void {
  applyTheme(storedTheme() ?? systemTheme())
  if (listening || typeof window.matchMedia !== 'function') return
  listening = true
  try {
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (): void => {
      if (!storedTheme()) applyTheme(systemTheme())
    }
    if (typeof query.addEventListener === 'function') query.addEventListener('change', onChange)
    else query.addListener?.(onChange)
  } catch {
    /* 不支持系统主题监听时仍可手动切换 */
  }
}

export function toggleTheme(): void {
  const next: ResolvedTheme = themeState.resolved === 'dark' ? 'light' : 'dark'
  try {
    window.localStorage.setItem(STORAGE_KEY, next)
  } catch {
    /* 隐私模式无法持久化时，本次会话仍切换 */
  }
  applyTheme(next)
}
