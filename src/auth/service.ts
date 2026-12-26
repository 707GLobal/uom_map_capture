/**
 * UOM 登录状态机：每次图形码/短信/登录属于独立 flowId，服务端统一归一错误。
 * 本地存在 auth.json 不等于会话有效；地图授权 ready 前工作台不可进入。
 */
import { existsSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AppError, errorPayload, isAppError, safeErrorMessage, type ErrorPayload } from '../core/errors.ts';
import type { DiagnosticLogger } from '../logging/logger.ts';
import { UomClient, UpstreamError } from '../fetch/upstream.ts';
import {
  emptySession,
  loadSession,
  loginWithSms,
  requestCaptcha,
  saveSession,
  sendSms,
  type UomSession,
} from '../fetch/auth.ts';
import { ensureMapToken } from '../fetch/token.ts';

export type SessionStatus = 'missing' | 'unverified' | 'valid' | 'expired';
export type MapAuthorization = 'pending' | 'ready' | 'failed';

export interface AuthStateView {
  authenticated: boolean;
  username: string | null;
  sessionStatus: SessionStatus;
  mapAuthorization: MapAuthorization;
  mapAuthorizationError: ErrorPayload | null;
  mapTokenExpiresAt: number | null;
  notice: 'SESSION_EXPIRED' | null;
}

interface ServerFlow {
  flowId: string;
  phone: string | null;
  challenge: { id: string; image: string; expiresAt: number; answer?: string } | null;
  cooldownUntil: number;
  smsSent: boolean;
  createdAt: number;
}

export interface AuthServiceOptions {
  dataDir: string;
  logger: DiagnosticLogger;
  createClient?: () => UomClient;
  now?: () => number;
  captchaTtlMs?: number;
  smsCooldownMs?: number;
  validationTtlMs?: number;
}

export class AuthService {
  readonly authFile: string;
  private readonly logger: DiagnosticLogger;
  private readonly createClient: () => UomClient;
  private readonly now: () => number;
  private readonly captchaTtlMs: number;
  private readonly smsCooldownMs: number;
  private readonly validationTtlMs: number;
  private readonly flows = new Map<string, ServerFlow>();
  private session: UomSession | null;
  private sessionStatus: SessionStatus;
  private mapAuthorization: MapAuthorization;
  private mapAuthorizationError: ErrorPayload | null = null;
  private verifiedAt: number | null = null;
  private notice: 'SESSION_EXPIRED' | null = null;
  private validationPromise: Promise<void> | null = null;

  constructor(options: AuthServiceOptions) {
    this.authFile = join(options.dataDir, 'auth.json');
    this.logger = options.logger;
    this.createClient = options.createClient ?? (() => new UomClient());
    this.now = options.now ?? (() => Date.now());
    this.captchaTtlMs = options.captchaTtlMs ?? 5 * 60 * 1000;
    this.smsCooldownMs = options.smsCooldownMs ?? 60_000;
    this.validationTtlMs = options.validationTtlMs ?? 30_000;
    this.session = loadSession(this.authFile);
    this.sessionStatus = this.session?.sessionToken ? 'unverified' : 'missing';
    this.mapAuthorization = this.cachedMapToken() ? 'ready' : 'pending';
    if (this.sessionStatus === 'missing') this.mapAuthorization = 'pending';
    this.logger.debug('auth', 'auth.state.loaded', {
      result: this.sessionStatus,
      hasSessionFile: existsSync(this.authFile),
      hasSessionToken: Boolean(this.session?.sessionToken),
      cachedMapToken: this.cachedMapToken(),
    });
  }

  private cachedMapToken(): boolean {
    return Boolean(
      this.session?.mapToken &&
        this.session.mapTokenExpiresAt > this.now() + 60_000 &&
        this.session.username &&
        this.session.ticket,
    );
  }

  async getState(validate = true): Promise<AuthStateView> {
    if (validate) await this.validateIfNeeded();
    return this.snapshot();
  }

  snapshot(): AuthStateView {
    return {
      authenticated: this.sessionStatus === 'valid',
      username: this.session?.username ?? null,
      sessionStatus: this.sessionStatus,
      mapAuthorization: this.mapAuthorization,
      mapAuthorizationError: this.mapAuthorizationError ? { ...this.mapAuthorizationError } : null,
      mapTokenExpiresAt: this.session?.mapTokenExpiresAt || null,
      notice: this.notice,
    };
  }

  getSession(): UomSession | null {
    return this.session;
  }

  /** Web 进程启动时在后台做一次受控验证；不阻塞监听，但状态不会把本地文件当成已登录。 */
  startValidation(): void {
    if (!this.session) return;
    void this.validateIfNeeded(true).catch(() => undefined);
  }

  /** 页面入口（刷新/重新打开）调用：强制做一次地图 token 探测，而不是只看本地缓存时间。 */
  async verifyNow(): Promise<AuthStateView> {
    if (!this.session?.sessionToken) return this.snapshot();
    await this.validateIfNeeded(true);
    return this.snapshot();
  }

  private async validateIfNeeded(force = false): Promise<void> {
    if (!this.session?.sessionToken) return;
    // 近期已经做过一次受控验证（无论地图授权成功或失败）就不再让 GET state 反复触发上游请求。
    // 地图授权失败时由用户显式点击“重试地图授权”，或等待 TTL 过期后入口再检查。
    if (!force && this.verifiedAt !== null && this.now() - this.verifiedAt < this.validationTtlMs) {
      return;
    }
    if (this.validationPromise) return this.validationPromise;
    this.validationPromise = this.validateSession(force)
      .catch(() => undefined)
      .finally(() => {
        this.validationPromise = null;
      });
    return this.validationPromise;
  }

  private async validateSession(force: boolean): Promise<void> {
    const session = this.session;
    if (!session?.sessionToken) return;
    const startedAt = this.now();
    this.logger.info('auth', 'auth.session.restore.started', { result: 'started', force });
    try {
      await ensureMapToken(this.createClient(), session, this.authFile, force, { logger: this.logger });
      this.sessionStatus = 'valid';
      this.mapAuthorization = 'ready';
      this.mapAuthorizationError = null;
      this.verifiedAt = this.now();
      this.notice = null;
      this.logger.info('auth', 'auth.session.restore.completed', {
        result: 'ok',
        elapsedMs: this.now() - startedAt,
        mapAuthorization: 'ready',
        mapTokenExpiresAt: session.mapTokenExpiresAt,
      });
    } catch (error) {
      const normalized = this.normalizeMapError(error);
      this.logger.error('auth', 'auth.session.restore.failed', {
        result: 'failed',
        elapsedMs: this.now() - startedAt,
        errorCode: normalized.code,
        retryable: normalized.retryable ?? false,
      });
      if (error instanceof UpstreamError && error.kind === 'unauthorized') {
        this.expireSession('expired');
        return;
      }
      this.mapAuthorization = 'failed';
      this.mapAuthorizationError = normalized;
      if (this.sessionStatus !== 'valid') this.sessionStatus = 'unverified';
    }
  }

  private normalizeMapError(error: unknown): ErrorPayload {
    if (isAppError(error)) return errorPayload(error);
    if (error instanceof UpstreamError) {
      if (error.kind === 'unauthorized') {
        return {
          code: 'SESSION_EXPIRED',
          message: '登录已过期，请重新登录',
          retryable: false,
          stage: 'map-auth',
        };
      }
      if (error.kind === 'offline') {
        return {
          code: 'NETWORK_UNAVAILABLE',
          message: '地图授权准备失败：无法连接 UOM，请检查网络后重试',
          retryable: true,
          stage: 'map-auth',
        };
      }
      return {
        code: 'MAP_AUTH_FAILED',
        message: '账号已验证，但地图授权未就绪；请重试地图授权',
        retryable: true,
        stage: 'map-auth',
      };
    }
    return {
      code: 'MAP_AUTH_FAILED',
      message: '地图授权未就绪；请重试地图授权',
      retryable: true,
      stage: 'map-auth',
    };
  }

  private expireSession(reason: 'expired' | 'logout'): void {
    const hadSession = Boolean(this.session);
    this.session = null;
    this.sessionStatus = reason === 'expired' ? 'expired' : 'missing';
    this.mapAuthorization = 'pending';
    this.mapAuthorizationError = null;
    this.verifiedAt = null;
    this.notice = reason === 'expired' ? 'SESSION_EXPIRED' : null;
    this.flows.clear();
    try {
      if (existsSync(this.authFile)) unlinkSync(this.authFile);
    } catch {
      /* 凭据文件删除失败不改变内存会话已清除的事实 */
    }
    if (reason === 'expired' && hadSession) {
      this.logger.warn('auth', 'auth.session.expired', { result: 'expired', errorCode: 'SESSION_EXPIRED' });
    }
  }

  private cleanupFlows(): void {
    const cutoff = this.now() - 30 * 60 * 1000;
    for (const [id, flow] of this.flows) if (flow.createdAt < cutoff) this.flows.delete(id);
  }

  createFlow(): { flowId: string } {
    this.cleanupFlows();
    const flowId = randomUUID();
    this.flows.set(flowId, {
      flowId,
      phone: null,
      challenge: null,
      cooldownUntil: 0,
      smsSent: false,
      createdAt: this.now(),
    });
    this.logger.debug('auth', 'auth.flow.created', { flowId });
    return { flowId };
  }

  private requireFlow(flowId: string): ServerFlow {
    const flow = this.flows.get(flowId);
    if (!flow) {
      throw new AppError('AUTH_FLOW_NOT_FOUND', '登录流程已失效，请刷新页面后重试', {
        status: 404,
        retryable: true,
      });
    }
    return flow;
  }

  async loadCaptcha(flowId: string): Promise<{ image: string; expiresAt: number }> {
    const flow = this.requireFlow(flowId);
    const startedAt = this.now();
    this.logger.info('auth', 'auth.captcha.started', { flowId, result: 'started' });
    try {
      const captcha = await requestCaptcha(this.createClient());
      const expiresAt = this.now() + this.captchaTtlMs;
      flow.challenge = { id: captcha.challengeId, image: captcha.image, expiresAt };
      flow.smsSent = false;
      this.logger.info('auth', 'auth.captcha.completed', {
        flowId,
        result: 'ok',
        elapsedMs: this.now() - startedAt,
        expiresAt,
      });
      return { image: captcha.image, expiresAt };
    } catch (error) {
      const code = error instanceof UpstreamError ? error.code : 'CAPTCHA_LOAD_FAILED';
      this.logger.error('auth', 'auth.captcha.failed', {
        flowId,
        result: 'failed',
        elapsedMs: this.now() - startedAt,
        errorCode: code,
        retryable: true,
      });
      throw new AppError('CAPTCHA_LOAD_FAILED', '验证码加载失败，点击重试', {
        status: 502,
        retryable: true,
        stage: 'captcha',
      });
    }
  }

  async requestSms(flowId: string, input: { phone?: unknown; captcha?: unknown }): Promise<{ message: string; retryAfter: number }> {
    const flow = this.requireFlow(flowId);
    const phone = typeof input.phone === 'string' ? input.phone.trim() : '';
    const captcha = typeof input.captcha === 'string' ? input.captcha.trim() : '';
    if (!/^1[3-9]\d{9}$/.test(phone)) {
      throw new AppError('INVALID_PHONE', '请输入有效的 11 位大陆手机号', { field: 'phone', status: 400 });
    }
    if (!/^[A-Za-z0-9]{3,8}$/.test(captcha)) {
      throw new AppError('CAPTCHA_FORMAT', '请输入 3–8 位字母或数字图形验证码', { field: 'captcha', status: 400 });
    }
    const challenge = flow.challenge;
    if (!challenge) {
      throw new AppError('CAPTCHA_REQUIRED', '请先获取图形验证码', { field: 'captcha', status: 400, retryable: true });
    }
    if (challenge.expiresAt <= this.now()) {
      flow.challenge = null;
      flow.smsSent = false;
      this.logger.warn('auth', 'auth.captcha.expired', { flowId, errorCode: 'CAPTCHA_EXPIRED' });
      throw new AppError('CAPTCHA_EXPIRED', '图形验证码已过期，请换一张', { field: 'captcha', status: 400, retryable: true });
    }
    const remaining = Math.ceil((flow.cooldownUntil - this.now()) / 1000);
    if (remaining > 0) {
      this.logger.warn('auth', 'auth.sms.cooldown', { flowId, retryAfter: remaining, errorCode: 'SMS_COOLDOWN' });
      throw new AppError('SMS_COOLDOWN', `${remaining} 秒后可重发短信`, {
        field: 'smsRequest',
        retryAfter: remaining,
        status: 429,
      });
    }
    const startedAt = this.now();
    this.logger.info('auth', 'auth.sms.started', { flowId, phone, result: 'started' });
    try {
      const message = await sendSms(this.createClient(), challenge.id, phone, captcha);
      flow.phone = phone;
      flow.smsSent = true;
      challenge.answer = captcha;
      flow.cooldownUntil = this.now() + this.smsCooldownMs;
      this.logger.info('auth', 'auth.sms.accepted', {
        flowId,
        phone,
        result: 'ok',
        elapsedMs: this.now() - startedAt,
        cooldownUntil: new Date(flow.cooldownUntil).toISOString(),
      });
      return { message, retryAfter: Math.ceil(this.smsCooldownMs / 1000) };
    } catch (error) {
      const normalized = this.normalizeAuthRejected(error, 'sms');
      if (normalized.code === 'CAPTCHA_INVALID' || normalized.code === 'CAPTCHA_EXPIRED') {
        flow.challenge = null;
        flow.smsSent = false;
      }
      if (normalized.code === 'SMS_COOLDOWN') flow.cooldownUntil = this.now() + this.smsCooldownMs;
      this.logger.error('auth', 'auth.sms.failed', {
        flowId,
        phone,
        result: 'failed',
        elapsedMs: this.now() - startedAt,
        errorCode: normalized.code,
        retryable: normalized.retryable ?? false,
      });
      throw new AppError(normalized.code, normalized.message, {
        field: normalized.field,
        retryAfter: normalized.retryAfter,
        retryable: normalized.retryable,
        status: normalized.retryable ? 502 : normalized.code === 'SMS_COOLDOWN' ? 429 : 400,
        stage: 'sms',
      });
    }
  }

  async login(flowId: string, input: { smsCode?: unknown }): Promise<AuthStateView> {
    const flow = this.requireFlow(flowId);
    const smsCode = typeof input.smsCode === 'string' ? input.smsCode.trim() : '';
    if (!/^\d{4,8}$/.test(smsCode)) {
      throw new AppError('SMS_CODE_FORMAT', '请输入 4–8 位数字短信验证码', { field: 'smsCode', status: 400 });
    }
    if (!flow.smsSent || !flow.phone || !flow.challenge) {
      throw new AppError('SMS_NOT_SENT', '请先填写手机号和图形验证码并发送短信', {
        field: 'smsCode',
        status: 409,
      });
    }
    if (flow.challenge.expiresAt <= this.now()) {
      flow.challenge = null;
      flow.smsSent = false;
      throw new AppError('CAPTCHA_EXPIRED', '图形验证码已过期，请重新获取并发送短信', {
        field: 'captcha',
        status: 400,
        retryable: true,
      });
    }
    const startedAt = this.now();
    this.logger.info('auth', 'auth.login.started', { flowId, phone: flow.phone, result: 'started' });
    try {
      const created = await loginWithSms(this.createClient(), {
        challengeId: flow.challenge.id,
        phone: flow.phone,
        captcha: flow.challenge.answer ?? '',
        smsCode,
      });
      const session = created.sessionToken ? created : emptySession();
      if (!session.sessionToken) throw new UpstreamError('UOM 未返回登录凭据', 'invalid-response');
      saveSession(this.authFile, session);
      this.session = session;
      this.sessionStatus = 'valid';
      this.mapAuthorization = 'pending';
      this.mapAuthorizationError = null;
      this.verifiedAt = this.now();
      this.notice = null;
      this.flows.delete(flowId);
      this.logger.info('auth', 'auth.login.completed', {
        flowId,
        phone: flow.phone,
        result: 'ok',
        elapsedMs: this.now() - startedAt,
        hasSessionToken: true,
        mapAuthorization: 'pending',
      });
      return this.snapshot();
    } catch (error) {
      const normalized = this.normalizeAuthRejected(error, 'login');
      if (normalized.code === 'CAPTCHA_INVALID' || normalized.code === 'CAPTCHA_EXPIRED') {
        flow.challenge = null;
        flow.smsSent = false;
      }
      this.logger.error('auth', 'auth.login.failed', {
        flowId,
        phone: flow.phone,
        result: 'failed',
        elapsedMs: this.now() - startedAt,
        errorCode: normalized.code,
        retryable: normalized.retryable ?? false,
      });
      throw new AppError(normalized.code, normalized.message, {
        field: normalized.field,
        retryable: normalized.retryable,
        status: normalized.retryable ? 502 : 400,
        stage: 'login',
      });
    }
  }

  /**
   * 登录接口只确认账号；此接口负责地图授权。登录页据此明确显示
   * “正在验证账号”→“正在准备地图授权”两个阶段。
   */
  async prepareMapAuthorization(): Promise<AuthStateView> {
    const session = this.session;
    if (!session?.sessionToken || this.sessionStatus === 'expired' || this.sessionStatus === 'missing') {
      throw new AppError('SESSION_REQUIRED', '请先登录 UOM', { status: 401 });
    }
    this.mapAuthorization = 'pending';
    this.mapAuthorizationError = null;
    const startedAt = this.now();
    this.logger.info('auth', 'auth.map_authorization.started', { result: 'started' });
    try {
      await ensureMapToken(this.createClient(), session, this.authFile, true, { logger: this.logger });
      this.sessionStatus = 'valid';
      this.mapAuthorization = 'ready';
      this.mapAuthorizationError = null;
      this.verifiedAt = this.now();
      this.notice = null;
      this.logger.info('auth', 'auth.map_authorization.completed', {
        result: 'ok',
        elapsedMs: this.now() - startedAt,
        expiresAt: session.mapTokenExpiresAt,
      });
      return this.snapshot();
    } catch (error) {
      const normalized = this.normalizeMapError(error);
      this.mapAuthorization = 'failed';
      this.mapAuthorizationError = normalized;
      this.logger.error('auth', 'auth.map_authorization.failed', {
        result: 'failed',
        elapsedMs: this.now() - startedAt,
        errorCode: normalized.code,
        retryable: normalized.retryable ?? false,
      });
      if (error instanceof UpstreamError && error.kind === 'unauthorized') {
        this.expireSession('expired');
        throw new AppError('SESSION_EXPIRED', '登录已过期，请重新登录', { status: 401 });
      }
      throw new AppError(normalized.code, normalized.message, {
        status: 502,
        retryable: normalized.retryable ?? true,
        stage: 'map-auth',
      });
    }
  }

  async logout(jobRunning: boolean): Promise<AuthStateView> {
    if (jobRunning) {
      throw new AppError('JOB_RUNNING', '任务仍在运行，请先等待结束或取消后再退出登录', { status: 409 });
    }
    this.logger.info('auth', 'auth.logout', { result: 'ok', hadSession: Boolean(this.session) });
    this.expireSession('logout');
    return this.snapshot();
  }

  /** 抓取过程中 token 刷新发现 session 已失效时，由 JobManager 通知。 */
  markSessionExpired(): void {
    if (this.session) this.expireSession('expired');
  }

  private normalizeAuthRejected(error: unknown, stage: 'sms' | 'login'): ErrorPayload {
    if (isAppError(error)) return errorPayload(error);
    if (error instanceof UpstreamError) {
      const raw = safeErrorMessage(error);
      if (error.kind === 'offline') {
        return {
          code: 'NETWORK_UNAVAILABLE',
          message: '无法连接 UOM，请检查网络后重试',
          retryable: true,
        };
      }
      if (error.kind === 'invalid-response') {
        return {
          code: 'UPSTREAM_INVALID_RESPONSE',
          message: 'UOM 返回了无法识别的结果，请稍后重试',
          retryable: true,
        };
      }
      if (error.kind === 'unauthorized') {
        return stage === 'login'
          ? { code: 'UPSTREAM_REJECTED', message: 'UOM 拒绝了本次登录，请重新获取验证码后再试', retryable: false }
          : { code: 'NETWORK_UNAVAILABLE', message: 'UOM 暂时拒绝了请求，请稍后重试', retryable: true };
      }
      if (stage === 'sms') {
        if (/图形|icode|验证码.*(?:错误|不正确|失效)|(?:错误|失效).*验证码/.test(raw) && !/短信/.test(raw)) {
          return {
            code: /过期/.test(raw) ? 'CAPTCHA_EXPIRED' : 'CAPTCHA_INVALID',
            message: /过期/.test(raw) ? '图形验证码已过期，请换一张' : '图形验证码不正确，请换一张',
            field: 'captcha',
            retryable: false,
          };
        }
        if (/频繁|稍后|太快|次数/.test(raw)) {
          return {
            code: 'SMS_COOLDOWN',
            message: '短信发送过于频繁，请稍后再试',
            field: 'smsRequest',
            retryAfter: Math.ceil(this.smsCooldownMs / 1000),
            retryable: false,
          };
        }
      } else {
        if (/图形|uuid|icode/.test(raw)) {
          return {
            code: 'CAPTCHA_INVALID',
            message: '图形验证码已失效，请换一张并重新发送短信',
            field: 'captcha',
            retryable: false,
          };
        }
        if (/短信|验证码|错误|无效|过期/.test(raw)) {
          return {
            code: 'SMS_CODE_INVALID',
            message: '短信验证码不正确或已过期，请检查后重试',
            field: 'smsCode',
            retryable: false,
          };
        }
      }
      return {
        code: 'UPSTREAM_REJECTED',
        message: stage === 'login' ? 'UOM 暂时拒绝了登录，请稍后重试' : 'UOM 暂时拒绝了短信请求，请稍后重试',
        retryable: false,
      };
    }
    return {
      code: 'UPSTREAM_REJECTED',
      message: stage === 'login' ? '登录失败，请稍后重试' : '发送短信失败，请稍后重试',
      retryable: false,
    };
  }
}
