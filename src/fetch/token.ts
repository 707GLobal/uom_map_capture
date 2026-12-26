/**
 * 地图 token（WMS 用）：session token → location SSO → pub SSO → getTokenV2。
 * 有效期来自 getTokenV2 的 timeout（秒），到期前 60s 刷新。
 */
import { UomClient, UpstreamError } from './upstream.ts';
import type { UomSession } from './auth.ts';
import { saveSession } from './auth.ts';
import type { DiagnosticLogger } from '../logging/logger.ts';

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

export interface TokenLogContext {
  logger?: DiagnosticLogger;
  flowId?: string | null;
  jobId?: string | null;
}

export async function ensureMapToken(
  client: UomClient,
  session: UomSession,
  authFile: string | null = null,
  force = false,
  log?: TokenLogContext,
): Promise<MapTokenResult> {
  if (!session.sessionToken) throw new UpstreamError('请先登录 UOM', 'unauthorized');
  if (!force && session.mapToken && session.mapTokenExpiresAt > Date.now() + 60_000 && session.username && session.ticket) {
    log?.logger?.debug('map-auth', 'map_auth.reused', {
      flowId: log.flowId ?? null,
      jobId: log.jobId ?? null,
      result: 'ok',
      expiresAt: new Date(session.mapTokenExpiresAt).toISOString(),
    });
    return {
      token: session.mapToken,
      username: session.username,
      ticket: session.ticket,
      ttlSeconds: session.mapTokenTtlSeconds ?? 0,
    };
  }

  const baseFields = { flowId: log?.flowId ?? null, jobId: log?.jobId ?? null };
  const stage = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const startedAt = Date.now();
    log?.logger?.info('map-auth', `map_auth.${name}.started`, { ...baseFields, result: 'started' });
    try {
      const value = await run();
      log?.logger?.info('map-auth', `map_auth.${name}.completed`, {
        ...baseFields,
        result: 'ok',
        elapsedMs: Date.now() - startedAt,
      });
      return value;
    } catch (error) {
      log?.logger?.error('map-auth', `map_auth.${name}.failed`, {
        ...baseFields,
        result: 'failed',
        elapsedMs: Date.now() - startedAt,
        errorCode: error instanceof UpstreamError ? error.code : 'MAP_AUTH_FAILED',
        httpStatus: error instanceof UpstreamError ? error.status : undefined,
        retryable: error instanceof UpstreamError ? error.retryable : true,
      });
      throw error;
    }
  };

  const { ticket, username } = await stage('location_sso', async () => {
    const location = await client.fetchJson<{ success?: boolean; data?: string; message?: string }>(LOCATION_SSO_PATH, {
      method: 'POST',
      headers: {
        Authorization: session.sessionToken as string,
        language: 'en-US',
        timezone: 'Asia/Shanghai',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ appId: SPACE_APP_ID, location: '/spaceIndex', params: 'yxAppPath=space' }),
    });
    if (location.success !== true || typeof location.data !== 'string') {
      throw new UpstreamError(location.message ?? 'UOM 未返回地图入口', 'invalid-response', {
        code: 'MAP_AUTH_INVALID_RESPONSE',
      });
    }
    const locationUrl = new URL(location.data);
    const nextTicket = locationUrl.searchParams.get('ticket');
    const nextUsername = locationUrl.searchParams.get('userName');
    if (!nextTicket || !nextUsername) {
      throw new UpstreamError('UOM 未返回地图 ticket', 'invalid-response', { code: 'MAP_AUTH_INVALID_RESPONSE' });
    }
    return { ticket: nextTicket, username: nextUsername };
  });

  const pubToken = await stage('pub_sso', async () => {
    const pubSso = await client.fetchJson<{ code?: number; data?: { token?: string; code?: number }; msg?: string }>(
      PUB_SSO_PATH,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          deviceType: 'PC',
          pubUserName: username,
          ticket,
          uniId: 'null',
        },
        body: JSON.stringify({ ticket, userName: username }),
      },
    );
    const next = pubSso.data?.token;
    if (pubSso.code !== 200 || pubSso.data?.code !== 0 || typeof next !== 'string') {
      throw new UpstreamError(pubSso.msg ?? '公共地图 SSO 未返回 token', 'invalid-response', {
        code: 'MAP_AUTH_INVALID_RESPONSE',
      });
    }
    return next;
  });

  const { token, timeout } = await stage('get_token_v2', async () => {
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
    const nextToken = map.data?.clientToken;
    const nextTimeout = map.data?.timeout;
    if (map.code !== 200 || typeof nextToken !== 'string' || typeof nextTimeout !== 'string' || !/^\d+$/.test(nextTimeout)) {
      throw new UpstreamError(map.msg ?? 'getTokenV2 未返回有效 token', 'invalid-response', {
        code: 'MAP_AUTH_INVALID_RESPONSE',
      });
    }
    return { token: nextToken, timeout: nextTimeout };
  });
  const ttlSeconds = Number(timeout);
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new UpstreamError('getTokenV2 返回的 timeout 无效', 'invalid-response', { code: 'MAP_AUTH_INVALID_RESPONSE' });
  }

  session.username = username;
  session.ticket = ticket;
  session.pubToken = pubToken;
  session.mapToken = token;
  session.mapTokenTtlSeconds = ttlSeconds;
  session.mapTokenExpiresAt = Date.now() + ttlSeconds * 1000;
  if (authFile) saveSession(authFile, session);
  log?.logger?.info('map-auth', 'map_auth.ready', {
    ...baseFields,
    result: 'ok',
    ttlSeconds,
    expiresAt: new Date(session.mapTokenExpiresAt).toISOString(),
  });

  return { token, username, ticket, ttlSeconds };
}
