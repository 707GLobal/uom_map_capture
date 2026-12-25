/**
 * 地图 token（WMS 用）：session token → location SSO → pub SSO → getTokenV2。
 * 有效期来自 getTokenV2 的 timeout（秒），到期前 60s 刷新。
 */
import { UomClient, UpstreamError } from './upstream.ts';
import type { UomSession } from './auth.ts';
import { saveSession } from './auth.ts';

export const SPACE_APP_ID = '54b78ded-14b7-67ed-6030-f899fe4f999c';
const LOCATION_SSO_PATH = '/api/nvwa-certification/v1/location/sso';
const PUB_SSO_PATH = '/oapi/pub/api/sso';
const GET_TOKEN_V2_PATH = '/oapi/pub/datang/getTokenV2';

export interface MapTokenResult {
  token: string;
  username: string;
  ticket: string;
  ttlSeconds: number;
}

export async function ensureMapToken(
  client: UomClient,
  session: UomSession,
  authFile: string | null = null,
  force = false,
): Promise<MapTokenResult> {
  if (!session.sessionToken) throw new UpstreamError('请先登录 UOM', 'unauthorized');
  if (!force && session.mapToken && session.mapTokenExpiresAt > Date.now() + 60_000 && session.username && session.ticket) {
    return {
      token: session.mapToken,
      username: session.username,
      ticket: session.ticket,
      ttlSeconds: session.mapTokenTtlSeconds ?? 0,
    };
  }

  const location = await client.fetchJson<{ success?: boolean; data?: string; message?: string }>(LOCATION_SSO_PATH, {
    method: 'POST',
    headers: {
      Authorization: session.sessionToken,
      language: 'en-US',
      timezone: 'Asia/Shanghai',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ appId: SPACE_APP_ID, location: '/spaceIndex', params: 'yxAppPath=space' }),
  });
  if (location.success !== true || typeof location.data !== 'string') {
    throw new UpstreamError(location.message ?? 'UOM 未返回地图入口', 'invalid-response');
  }
  const locationUrl = new URL(location.data);
  const ticket = locationUrl.searchParams.get('ticket');
  const username = locationUrl.searchParams.get('userName');
  if (!ticket || !username) throw new UpstreamError('UOM 未返回地图 ticket', 'invalid-response');

  const pubSso = await client.fetchJson<{ code?: number; data?: { token?: string; code?: number }; msg?: string }>(PUB_SSO_PATH, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      deviceType: 'PC',
      pubUserName: username,
      ticket,
      uniId: 'null',
    },
    body: JSON.stringify({ ticket, userName: username }),
  });
  const pubToken = pubSso.data?.token;
  if (pubSso.code !== 200 || pubSso.data?.code !== 0 || typeof pubToken !== 'string') {
    throw new UpstreamError(pubSso.msg ?? '公共地图 SSO 未返回 token', 'invalid-response');
  }

  const map = await client.fetchJson<{ code?: number; data?: { clientToken?: string; timeout?: string }; msg?: string }>(
    GET_TOKEN_V2_PATH,
    {
      headers: {
        Authorization: `Bearer ${pubToken}`,
        deviceType: 'PC',
        pubUserName: username,
        ticket,
        uniId: 'null',
      },
    },
  );
  const token = map.data?.clientToken;
  const timeout = map.data?.timeout;
  if (map.code !== 200 || typeof token !== 'string' || typeof timeout !== 'string' || !/^\d+$/.test(timeout)) {
    throw new UpstreamError(map.msg ?? 'getTokenV2 未返回有效 token', 'invalid-response');
  }
  const ttlSeconds = Number(timeout);
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new UpstreamError('getTokenV2 返回的 timeout 无效', 'invalid-response');
  }

  session.username = username;
  session.ticket = ticket;
  session.pubToken = pubToken;
  session.mapToken = token;
  session.mapTokenTtlSeconds = ttlSeconds;
  session.mapTokenExpiresAt = Date.now() + ttlSeconds * 1000;
  if (authFile) saveSession(authFile, session);

  return { token, username, ticket, ttlSeconds };
}
