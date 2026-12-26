<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { ApiError, api } from '../api'
import { app, logout, notify } from '../store'
import { isValidPhone } from '../util'
import type { AuthState } from '../types'
import AppIcon from '../components/AppIcon.vue'
import LoggingToggle from '../components/LoggingToggle.vue'

const flowId = ref<string | null>(null)
const phone = ref('')
const captcha = ref('')
const smsCode = ref('')
const touched = reactive({ phone: false, captcha: false, smsCode: false })
const errors = reactive({ phone: '', captcha: '', smsCode: '' })
const generalError = ref('')
const formMessage = ref('')
const captchaStatus = ref<'idle' | 'loading' | 'loaded' | 'error'>('idle')
const captchaImage = ref('')
const sending = ref(false)
const loggingIn = ref(false)
const loginStage = ref<'' | 'verifying' | 'map'>('')
const cooldown = ref(0)
const smsSent = ref(false)
const successFlash = ref(false)
const panelBusy = ref(false)
const submitting = ref(false)
let cooldownTimer: number | null = null
const smsInput = ref<HTMLInputElement | null>(null)

const showMapPanel = computed(() => {
  const state = app.auth
  if (!state || submitting.value || loggingIn.value || successFlash.value) return false
  return state.sessionStatus === 'unverified' || (state.authenticated && state.mapAuthorization !== 'ready')
})

const panelTitle = computed(() => {
  if (app.auth?.sessionStatus === 'unverified') return '无法确认本地登录状态'
  return '账号已验证，还差地图授权'
})

const panelCopy = computed(() => {
  if (app.auth?.sessionStatus === 'unverified') {
    return app.auth.mapAuthorizationError?.message ?? '请检查网络后重新验证本地会话。'
  }
  return app.auth?.mapAuthorizationError?.message ?? '地图授权尚未就绪；账号凭据仍保存在本机，可直接重试。'
})

const stageText = computed(() => {
  if (successFlash.value) return '登录成功，正在进入工作台…'
  if (loginStage.value === 'verifying') return '正在验证账号…'
  if (loginStage.value === 'map') return '正在准备地图授权…'
  return ''
})

onMounted(async () => {
  if (app.auth?.notice === 'SESSION_EXPIRED') {
    generalError.value = '登录已过期，请重新登录'
  }
  if (!showMapPanel.value) await startFlow()
})

onBeforeUnmount(() => {
  if (cooldownTimer !== null) window.clearInterval(cooldownTimer)
})

async function startFlow(): Promise<void> {
  try {
    const created = await api<{ flowId: string }>('/api/v1/auth/flows', { method: 'POST', body: {} })
    flowId.value = created.flowId
    await loadCaptcha()
  } catch (error) {
    generalError.value = error instanceof Error ? error.message : '无法开始登录，请刷新页面再试'
  }
}

async function loadCaptcha(preserveError = false): Promise<void> {
  if (!flowId.value || captchaStatus.value === 'loading') return
  captchaStatus.value = 'loading'
  captchaImage.value = ''
  if (!preserveError) errors.captcha = ''
  try {
    const data = await api<{ image: string; expiresAt: number }>(
      `/api/v1/auth/flows/${encodeURIComponent(flowId.value)}/captcha`,
      { method: 'POST', body: {} },
    )
    captchaImage.value = data.image
    captchaStatus.value = 'loaded'
  } catch {
    captchaStatus.value = 'error'
  }
}

function onPhoneBlur(): void {
  touched.phone = true
  errors.phone = isValidPhone(phone.value) ? '' : '请输入有效的 11 位大陆手机号'
}

function onPhoneInput(): void {
  if (errors.phone && isValidPhone(phone.value)) errors.phone = ''
}

function onCaptchaInput(): void {
  if (errors.captcha && /^[A-Za-z0-9]{3,8}$/.test(captcha.value.trim())) errors.captcha = ''
}

function onSmsInput(event: Event): void {
  const input = event.target as HTMLInputElement
  smsCode.value = input.value.replace(/\D/g, '').slice(0, 8)
  if (errors.smsCode && /^\d{4,8}$/.test(smsCode.value)) errors.smsCode = ''
}

function startCooldown(seconds: number): void {
  if (cooldownTimer !== null) window.clearInterval(cooldownTimer)
  cooldown.value = Math.max(0, Math.ceil(seconds))
  const until = Date.now() + cooldown.value * 1000
  cooldownTimer = window.setInterval(() => {
    const next = Math.max(0, Math.ceil((until - Date.now()) / 1000))
    cooldown.value = next
    if (next <= 0 && cooldownTimer !== null) {
      window.clearInterval(cooldownTimer)
      cooldownTimer = null
    }
  }, 250)
}

function validateForSms(): boolean {
  touched.phone = true
  touched.captcha = true
  errors.phone = isValidPhone(phone.value) ? '' : '请输入有效的 11 位大陆手机号'
  errors.captcha = /^[A-Za-z0-9]{3,8}$/.test(captcha.value.trim())
    ? ''
    : '请输入 3–8 位字母或数字图形验证码'
  return !errors.phone && !errors.captcha
}

async function sendSmsCode(): Promise<void> {
  if (sending.value || cooldown.value > 0 || !flowId.value) return
  generalError.value = ''
  formMessage.value = ''
  if (!validateForSms()) return
  sending.value = true
  try {
    const data = await api<{ message: string; retryAfter: number }>(
      `/api/v1/auth/flows/${encodeURIComponent(flowId.value)}/sms`,
      { method: 'POST', body: { phone: phone.value.trim(), captcha: captcha.value.trim() } },
    )
    smsSent.value = true
    formMessage.value = data.message || '短信已发送，请填写验证码'
    startCooldown(data.retryAfter ?? 60)
    await nextTick()
    smsInput.value?.focus()
  } catch (error) {
    const apiError = error instanceof ApiError ? error : null
    const code = apiError?.code ?? ''
    if (apiError?.field === 'phone') errors.phone = apiError.message
    else if (apiError?.field === 'captcha') errors.captcha = apiError.message
    else generalError.value = error instanceof Error ? error.message : '发送短信失败'
    if (apiError?.retryAfter) startCooldown(apiError.retryAfter)
    if (['CAPTCHA_INVALID', 'CAPTCHA_EXPIRED', 'CAPTCHA_REQUIRED'].includes(code)) {
      if (!errors.captcha) errors.captcha = apiError?.message ?? '请换一张图形验证码'
      await loadCaptcha(true)
    }
  } finally {
    sending.value = false
  }
}

function validateForLogin(): boolean {
  touched.smsCode = true
  errors.smsCode = /^\d{4,8}$/.test(smsCode.value) ? '' : '请输入 4–8 位数字短信验证码'
  return !errors.smsCode
}

async function submitLogin(): Promise<void> {
  if (loggingIn.value || successFlash.value || !flowId.value) return
  generalError.value = ''
  formMessage.value = ''
  if (!validateForLogin()) return
  if (!smsSent.value) {
    generalError.value = '请先填写手机号和图形验证码并发送短信'
    return
  }
  loggingIn.value = true
  submitting.value = true
  loginStage.value = 'verifying'
  try {
    await api<AuthState>(`/api/v1/auth/flows/${encodeURIComponent(flowId.value)}/login`, {
      method: 'POST',
      body: { smsCode: smsCode.value },
    })
    loginStage.value = 'map'
    try {
      const state = await api<AuthState>('/api/v1/auth/map-token', { method: 'POST', body: {} })
      successFlash.value = true
      await new Promise((resolve) => window.setTimeout(resolve, 420))
      app.auth = state
    } catch (mapError) {
      loggingIn.value = false
      submitting.value = false
      loginStage.value = ''
      try {
        app.auth = await api<AuthState>('/api/v1/auth/state')
      } catch { /* 保留当前状态，面板仍会按已有 auth 显示 */ }
      if (errorCode(mapError) === 'SESSION_EXPIRED') {
        notify('登录已过期，请重新登录', 'warning')
      }
    }
  } catch (error) {
    loggingIn.value = false
    submitting.value = false
    loginStage.value = ''
    const apiError = error instanceof ApiError ? error : null
    if (apiError?.field === 'smsCode') errors.smsCode = apiError.message
    else if (apiError?.field === 'captcha') errors.captcha = apiError.message
    else generalError.value = error instanceof Error ? error.message : '登录失败，请稍后重试'
    if (['CAPTCHA_INVALID', 'CAPTCHA_EXPIRED'].includes(apiError?.code ?? '')) {
      smsSent.value = false
      await loadCaptcha(true)
    }
  }
}

function errorCode(error: unknown): string {
  return error instanceof ApiError ? error.code : ''
}

async function retryMapAuthorization(): Promise<void> {
  if (panelBusy.value || successFlash.value) return
  panelBusy.value = true
  generalError.value = ''
  try {
    const state = await api<AuthState>('/api/v1/auth/map-token', { method: 'POST', body: {} })
    successFlash.value = true
    submitting.value = true
    await new Promise((resolve) => window.setTimeout(resolve, 420))
    app.auth = state
  } catch (error) {
    try {
      app.auth = await api<AuthState>('/api/v1/auth/state')
    } catch { /* ignore */ }
    if (errorCode(error) === 'SESSION_EXPIRED') {
      notify('登录已过期，请重新登录', 'warning')
      panelBusy.value = false
      await startFlow()
    } else {
      generalError.value = error instanceof Error ? error.message : '地图授权失败，请稍后重试'
    }
  } finally {
    panelBusy.value = false
    submitting.value = false
  }
}

async function logoutFromPanel(): Promise<void> {
  if (panelBusy.value) return
  panelBusy.value = true
  const ok = await logout()
  panelBusy.value = false
  if (ok) {
    generalError.value = ''
    await startFlow()
  }
}
</script>

<template>
  <div class="view-enter relative flex min-h-screen flex-col overflow-hidden bg-canvas">
    <div class="pointer-events-none absolute -left-32 -top-40 h-[440px] w-[440px] rounded-full bg-brand/8 blur-3xl" aria-hidden="true" />
    <div class="pointer-events-none absolute -bottom-52 right-[-120px] h-[480px] w-[480px] rounded-full bg-warning/8 blur-3xl" aria-hidden="true" />

    <header class="relative z-10 flex items-center justify-between px-5 py-5 sm:px-8 lg:px-12">
      <div class="flex items-center gap-2.5">
        <span class="flex h-9 w-9 items-center justify-center rounded-xl bg-brand text-white shadow-sm">
          <AppIcon name="layers" :size="20" />
        </span>
        <span class="text-sm font-semibold tracking-wide text-ink">UOM 空域工作台</span>
      </div>
      <LoggingToggle />
    </header>

    <main class="relative z-10 flex flex-1 items-center px-5 pb-12 pt-4 sm:px-8 lg:px-12">
      <div class="mx-auto grid w-full max-w-6xl items-center gap-10 lg:grid-cols-[minmax(0,1.05fr)_minmax(420px,0.86fr)] lg:gap-20">
        <section class="hidden lg:block">
          <div class="mb-6 inline-flex items-center gap-2 rounded-full border border-brand/20 bg-brand-soft px-3 py-1.5 text-xs font-semibold text-brand-strong">
            <AppIcon name="shield" :size="15" />
            本机工作台 · 不上传凭据
          </div>
          <h1 class="max-w-xl text-[44px] font-semibold leading-[1.13] tracking-[-0.04em] text-ink">
            把空域请求，<br />变成一份可以核对的离线包。
          </h1>
          <p class="mt-6 max-w-lg text-base leading-8 text-muted">
            先登录 UOM，再框选范围、选择输出、实时查看抓取与校验。工作数据只留在当前电脑。
          </p>
          <div class="mt-9 grid max-w-lg grid-cols-3 gap-3">
            <div class="rounded-xl border border-line bg-surface/70 px-4 py-3.5">
              <div class="text-xl font-semibold text-ink">01</div>
              <div class="mt-1 text-xs leading-5 text-muted">登录并验证会话</div>
            </div>
            <div class="rounded-xl border border-line bg-surface/70 px-4 py-3.5">
              <div class="text-xl font-semibold text-ink">02</div>
              <div class="mt-1 text-xs leading-5 text-muted">框选范围与输出</div>
            </div>
            <div class="rounded-xl border border-line bg-surface/70 px-4 py-3.5">
              <div class="text-xl font-semibold text-ink">03</div>
              <div class="mt-1 text-xs leading-5 text-muted">抓取、生成、校验</div>
            </div>
          </div>
        </section>

        <section class="mx-auto w-full max-w-[500px]">
          <div class="card p-6 sm:p-8">
            <div v-if="successFlash" class="flex flex-col items-center py-10 text-center">
              <span class="flex h-14 w-14 items-center justify-center rounded-full bg-success-soft text-success">
                <AppIcon name="check" :size="28" />
              </span>
              <h2 class="mt-5 text-xl font-semibold text-ink">登录成功</h2>
              <p class="mt-2 text-sm text-muted">{{ stageText }}</p>
              <span class="spinner mt-5 text-brand" aria-hidden="true" />
            </div>

            <div v-else-if="showMapPanel" class="view-enter">
              <span class="flex h-12 w-12 items-center justify-center rounded-xl bg-warning-soft text-warning">
                <AppIcon name="shield" :size="24" />
              </span>
              <h2 class="mt-5 text-2xl font-semibold tracking-[-0.02em] text-ink">{{ panelTitle }}</h2>
              <p class="mt-2 text-sm leading-6 text-muted">{{ panelCopy }}</p>
              <div v-if="app.auth?.username" class="mt-4 rounded-lg bg-surface-soft px-3 py-2 text-sm text-ink">
                当前账号：{{ app.auth.username }}
              </div>
              <div v-if="generalError" class="mt-4 rounded-lg border border-danger/20 bg-danger-soft px-3 py-2.5 text-sm text-danger" role="alert">
                {{ generalError }}
              </div>
              <button
                type="button"
                class="btn-primary mt-6 w-full"
                :disabled="panelBusy || successFlash"
                @click="retryMapAuthorization"
              >
                <span v-if="panelBusy" class="spinner" aria-hidden="true" />
                {{ panelBusy ? '正在重试地图授权…' : app.auth?.sessionStatus === 'unverified' ? '重新验证本地登录' : '重试地图授权' }}
              </button>
              <button type="button" class="btn-ghost mt-2 w-full" :disabled="panelBusy" @click="logoutFromPanel">
                退出登录并重新输入
              </button>
            </div>

            <form v-else class="view-enter" novalidate @submit.prevent="submitLogin">
              <div class="mb-6">
                <span class="flex h-11 w-11 items-center justify-center rounded-xl bg-brand-soft text-brand-strong">
                  <AppIcon name="shield" :size="22" />
                </span>
                <h2 class="mt-4 text-2xl font-semibold tracking-[-0.02em] text-ink">登录 UOM</h2>
                <p class="mt-1.5 text-sm leading-6 text-muted">使用手机号与短信验证码登录。凭据只保存在本机。</p>
              </div>

              <div v-if="app.auth?.notice === 'SESSION_EXPIRED' && !generalError" class="mb-5 rounded-lg border border-warning/25 bg-warning-soft px-3 py-2.5 text-sm text-warning" role="status">
                登录已过期，请重新登录
              </div>

              <div class="space-y-5">
                <div>
                  <label for="login-phone" class="field-label">手机号</label>
                  <input
                    id="login-phone"
                    v-model="phone"
                    type="tel"
                    inputmode="numeric"
                    autocomplete="tel-national"
                    maxlength="11"
                    placeholder="11 位大陆手机号"
                    class="field-input"
                    :class="{ 'field-input-error': errors.phone }"
                    :aria-invalid="Boolean(errors.phone)"
                    :aria-describedby="errors.phone ? 'login-phone-error' : undefined"
                    :disabled="loggingIn"
                    @blur="onPhoneBlur"
                    @input="onPhoneInput"
                  />
                  <p v-if="errors.phone" id="login-phone-error" class="field-error" role="alert">
                    <AppIcon name="alert" :size="14" class="mt-0.5" />{{ errors.phone }}
                  </p>
                </div>

                <div>
                  <label for="login-captcha" class="field-label">图形验证码</label>
                  <div class="flex items-stretch gap-2.5">
                    <input
                      id="login-captcha"
                      v-model="captcha"
                      type="text"
                      inputmode="text"
                      autocomplete="off"
                      autocapitalize="characters"
                      maxlength="8"
                      placeholder="字母或数字"
                      class="field-input min-w-0 flex-1 uppercase"
                      :class="{ 'field-input-error': errors.captcha }"
                      :aria-invalid="Boolean(errors.captcha)"
                      :aria-describedby="errors.captcha ? 'login-captcha-error' : undefined"
                      :disabled="loggingIn"
                      @input="onCaptchaInput"
                    />
                    <button
                      type="button"
                      class="relative h-12 w-[132px] shrink-0 overflow-hidden rounded-[10px] border border-line-strong bg-surface-soft transition hover:border-brand/50 disabled:opacity-70"
                      :disabled="captchaStatus === 'loading' || loggingIn"
                      aria-label="刷新图形验证码"
                      title="点击换一张"
                      @click="loadCaptcha()"
                    >
                      <img v-if="captchaStatus === 'loaded'" :src="captchaImage" alt="图形验证码" class="h-full w-full object-cover" />
                      <span v-else-if="captchaStatus === 'loading'" class="loading-bars absolute inset-0 flex items-center justify-center text-xs text-muted">加载中…</span>
                      <span v-else class="flex h-full items-center justify-center gap-1 px-1 text-xs font-medium text-danger" role="alert">
                        <AppIcon name="refresh" :size="14" />加载失败，点击重试
                      </span>
                    </button>
                  </div>
                  <div class="mt-1.5 flex items-center justify-between">
                    <p v-if="errors.captcha" id="login-captcha-error" class="field-error !mt-0" role="alert">
                      <AppIcon name="alert" :size="14" class="mt-0.5" />{{ errors.captcha }}
                    </p>
                    <span v-else class="field-hint !mt-0">不区分大小写，点击图片换一张</span>
                    <button
                      type="button"
                      class="ml-auto text-xs font-medium text-brand-strong hover:underline disabled:opacity-50"
                      :disabled="captchaStatus === 'loading' || loggingIn"
                      @click="loadCaptcha()"
                    >换一张</button>
                  </div>
                </div>

                <div>
                  <label for="login-sms" class="field-label">短信验证码</label>
                  <div class="flex gap-2.5">
                    <input
                      id="login-sms"
                      ref="smsInput"
                      :value="smsCode"
                      type="text"
                      inputmode="numeric"
                      autocomplete="one-time-code"
                      maxlength="8"
                      placeholder="4–8 位数字"
                      class="field-input min-w-0 flex-1 tracking-[0.08em]"
                      :class="{ 'field-input-error': errors.smsCode }"
                      :aria-invalid="Boolean(errors.smsCode)"
                      :aria-describedby="errors.smsCode ? 'login-sms-error' : undefined"
                      :disabled="loggingIn"
                      @input="onSmsInput"
                    />
                    <button
                      type="button"
                      class="btn-secondary h-12 w-[132px] shrink-0 !px-2 text-xs"
                      :disabled="sending || cooldown > 0 || loggingIn || captchaStatus !== 'loaded'"
                      @click="sendSmsCode"
                    >
                      <span v-if="sending" class="spinner" aria-hidden="true" />
                      {{ sending ? '发送中…' : cooldown > 0 ? `${cooldown} 秒后可重发` : '发送短信' }}
                    </button>
                  </div>
                  <p v-if="errors.smsCode" id="login-sms-error" class="field-error" role="alert">
                    <AppIcon name="alert" :size="14" class="mt-0.5" />{{ errors.smsCode }}
                  </p>
                </div>
              </div>

              <div v-if="generalError" class="mt-4 rounded-lg border border-danger/20 bg-danger-soft px-3 py-2.5 text-sm leading-5 text-danger" role="alert">
                {{ generalError }}
              </div>
              <div v-if="formMessage && !generalError" class="mt-4 rounded-lg border border-success/20 bg-success-soft px-3 py-2.5 text-sm leading-5 text-success" role="status">
                {{ formMessage }}
              </div>

              <button
                type="submit"
                class="btn-primary mt-6 w-full"
                :disabled="loggingIn || !smsSent || captchaStatus !== 'loaded' || sending"
                :aria-busy="loggingIn"
              >
                <span v-if="loggingIn" class="spinner" aria-hidden="true" />
                {{ loggingIn ? (loginStage === 'map' ? '正在准备地图授权…' : '正在验证账号…') : '登录' }}
              </button>
              <p v-if="stageText" class="mt-3 text-center text-xs text-muted" role="status" aria-live="polite">{{ stageText }}</p>
            </form>
          </div>
          <p class="mt-4 text-center text-xs leading-5 text-muted">
            会话和地图 token 仅保存在本机数据目录，不下发到浏览器。
          </p>
        </section>
      </div>
    </main>
  </div>
</template>
