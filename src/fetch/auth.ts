/**
 * UOM 手机号登录（短信验证码）与会话持久化。
 *
 * 流程（与参考实现一致）：
 *  1. GET /api/captcha/anon/captchaImage        → 图形验证码（uuid + jpeg base64）
 *  2. POST /api/home/anon/sendSmsCode           → 发送短信（mobileNum/icode/uuid/scene=1）
 *  3. POST /api/home/anon/login                 → 返回 session token（telephone 双 base64）
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { UomClient, UpstreamError } from './upstream.ts';

export interface UomSession {
  version: 1;
  sessionToken: string | null;
  username: string | null;
  ticket: string | null;
  pubToken: string | null;
  mapToken: string | null;
  mapTokenExpiresAt: number;
  mapTokenTtlSeconds: number | null;
  savedAt: string;
}

export interface Captcha {
  challengeId: string;
  /** data:image/jpeg;base64,... */
  image: string;
}

export function emptySession(): UomSession {
  return {
    version: 1,
    sessionToken: null,
    username: null,
    ticket: null,
    pubToken: null,
    mapToken: null,
    mapTokenExpiresAt: 0,
    mapTokenTtlSeconds: null,
    savedAt: new Date().toISOString(),
  };
}

export async function requestCaptcha(client: UomClient): Promise<Captcha> {
  const body = await client.fetchJson<{ code?: number; img?: string; uuid?: string }>(
    `/api/captcha/anon/captchaImage?rand=${Math.random()}`,
  );
  if (body.code !== 0 || typeof body.img !== 'string' || !body.img.startsWith('/9j/') || typeof body.uuid !== 'string') {
    throw new UpstreamError('UOM 未返回有效的图形验证码', 'invalid-response');
  }
  return { challengeId: body.uuid, image: `data:image/jpeg;base64,${body.img}` };
}

export async function sendSms(
  client: UomClient,
  challengeId: string,
  phone: string,
  captcha: string,
): Promise<string> {
  if (!/^1\d{10}$/.test(phone)) throw new Error('请输入有效的 11 位手机号');
  if (!challengeId || !/^[A-Za-z0-9]{3,8}$/.test(captcha)) throw new Error('请填写图形验证码');
  const body = await client.fetchJson<{ code?: number; msg?: string }>('/api/home/anon/sendSmsCode', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mobileNum: phone, icode: captcha, uuid: challengeId, scene: '1' }),
  });
  if (body.code !== 0 || typeof body.msg !== 'string') {
    throw new UpstreamError(body.msg ?? '发送短信失败', 'rejected');
  }
  return body.msg;
}

/** 参考实现使用两层 base64 编码手机号 */
export function doubleBase64(value: string): string {
  return Buffer.from(Buffer.from(value, 'utf8').toString('base64'), 'utf8').toString('base64');
}

export async function loginWithSms(
  client: UomClient,
  params: { challengeId: string; phone: string; captcha: string; smsCode: string },
): Promise<UomSession> {
  const { challengeId, phone, captcha, smsCode } = params;
  if (!challengeId || !/^\d{4,8}$/.test(smsCode)) throw new Error('请填写短信验证码');
  const body = await client.fetchJson<{ code?: number; msg?: string; token?: string }>('/api/home/anon/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', language: 'en-US' },
    body: JSON.stringify({
      username: '',
      telephone: doubleBase64(phone),
      dcode: smsCode,
      tcode: captcha,
      uuid: challengeId,
      tenant: '__default_tenant__',
      encrypted: true,
      encryptionMethod: 'd_base64',
      url: '/home/anon/login',
      encryptionKey: '',
      urlAuthKey: 'JTOKENID',
      extInfo: { loginPath: '' },
    }),
  });
  if (body.code !== 0 || typeof body.token !== 'string') {
    throw new UpstreamError(body.msg ?? '登录失败', 'rejected');
  }
  const session = emptySession();
  session.sessionToken = body.token;
  return session;
}

export function saveSession(path: string, session: UomSession): void {
  mkdirSync(dirname(path), { recursive: true });
  session.savedAt = new Date().toISOString();
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(session, null, 2), { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

export function loadSession(path: string): UomSession | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as UomSession;
    if (parsed.version !== 1) return null;
    return parsed;
  } catch {
    return null;
  }
}
