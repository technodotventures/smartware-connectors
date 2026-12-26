import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ConnectorEnv } from '../config.js';
import { integrationConfigPath, readIntegrationConfig } from '../integration-config.js';
import { getIntegration } from '../integration-registry.js';
import { isRecord, withFileLock, writePrivateJson } from '../private-json.js';

const REFRESH_SKEW_MS = 60_000;
const endpointOverrides = new Map<string, string>();
const refreshing = new Map<string, Promise<string>>();

export class TokenRefreshError extends Error {
  constructor(message: string, readonly status?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TokenRefreshError';
  }
}

/** Override the registry endpoint or supply one for a service without a definition. */
export function registerTokenEndpoint(serviceId: string, tokenUrl: string): void {
  endpointOverrides.set(serviceId, tokenUrl);
}

function token(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export async function getFreshAccessToken(env: ConnectorEnv, serviceId: string): Promise<string> {
  const file = resolve(integrationConfigPath(env, serviceId));
  const active = refreshing.get(file);
  if (active) return active;
  const request = loadToken(env, serviceId, file);
  refreshing.set(file, request);
  try {
    return await request;
  } finally {
    refreshing.delete(file);
  }
}

async function loadToken(env: ConnectorEnv, serviceId: string, file: string): Promise<string> {
  const config = await readIntegrationConfig(env, serviceId);
  const accessToken = token(config.access_token);
  const refreshToken = token(config.refresh_token);
  const clientId = token(config.client_id);
  const clientSecret = token(config.client_secret);
  const expiresAt = config.expires_at == null ? Infinity : Number(config.expires_at);
  const canRefresh = refreshToken && clientId && clientSecret;
  if (accessToken && expiresAt > Date.now() + (canRefresh ? REFRESH_SKEW_MS : 0)) return accessToken;

  if (!refreshToken) throw new TokenRefreshError(`No usable credentials for ${serviceId}. Reconnect the integration.`);
  if (!clientId || !clientSecret) throw new TokenRefreshError(`Missing client credentials for ${serviceId}`);

  const updates = await refresh(serviceId, config, clientId, clientSecret, refreshToken);
  await withFileLock(file, async () => {
    if (!isDeepStrictEqual(config, await readIntegrationConfig(env, serviceId))) {
      throw new TokenRefreshError(`Credentials for ${serviceId} changed during refresh`);
    }
    await writePrivateJson(file, { ...config, ...updates }, true);
  });
  return updates.access_token;
}

async function refresh(
  serviceId: string, config: Record<string, unknown>, clientId: string, clientSecret: string, refreshToken: string,
) {
  const oauth = getIntegration(serviceId, config)?.oauth;
  const url = endpointOverrides.get(serviceId) ?? oauth?.tokenUrl;
  if (!url) throw new TokenRefreshError(`No token refresh endpoint known for ${serviceId}`);

  const body: Record<string, string> = { grant_type: 'refresh_token', refresh_token: refreshToken };
  if (serviceId === 'gitlab') {
    const redirect = token(config.redirect_uri);
    if (!redirect) throw new TokenRefreshError('GitLab refresh requires the original redirect_uri');
    body.redirect_uri = redirect;
  }
  const json = oauth?.tokenRequestFormat === 'json';
  const headers: Record<string, string> = {
    'Content-Type': json ? 'application/json' : 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };
  if (oauth?.tokenClientAuth === 'basic') {
    headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
  } else {
    body.client_id = clientId;
    body.client_secret = clientSecret;
  }

  let response: Response;
  let payload: unknown;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: json ? JSON.stringify(body) : new URLSearchParams(body),
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });
    payload = await response.json().catch(() => null);
  } catch (cause) {
    throw new TokenRefreshError(`Could not reach token endpoint for ${serviceId}`, undefined, { cause });
  }

  const accessToken = isRecord(payload) && token(payload.access_token);
  if (!response.ok || !isRecord(payload) || payload.error || payload.ok === false || !accessToken) {
    throw new TokenRefreshError(`Failed to refresh ${serviceId} token (HTTP ${response.status})`, response.status);
  }
  const lifetime = payload.expires_in;
  let expiresAt: number | undefined;
  if (lifetime != null) {
    const seconds = typeof lifetime === 'string' && /^\d+$/.test(lifetime) ? Number(lifetime) : lifetime;
    if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds <= 0 ||
        !Number.isSafeInteger(Date.now() + seconds * 1000)) {
      throw new TokenRefreshError(`Invalid token lifetime for ${serviceId}`, response.status);
    }
    expiresAt = Date.now() + seconds * 1000;
  }
  return {
    access_token: accessToken,
    refresh_token: token(payload.refresh_token) ?? refreshToken,
    expires_at: expiresAt,
    ...(typeof payload.scope === 'string' && { granted_scope: payload.scope }),
  };
}
