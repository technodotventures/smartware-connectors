import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type ConnectorEnv, credential, tokenExpiry } from '../config.js';
import { integrationConfigPath } from '../integration-config.js';
import { getIntegration } from '../integration-registry.js';
import { isRecord, readPrivateJson, withFileLock, writePrivateJson } from '../private-json.js';

const REFRESH_SKEW_MS = 60_000;
const endpointOverrides = new Map<string, string>();
const refreshing = new Map<string, { config: Record<string, unknown>; request: Promise<string> }>();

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

export async function getFreshAccessToken(env: ConnectorEnv, serviceId: string): Promise<string> {
  const file = resolve(integrationConfigPath(env, serviceId));
  // Compare credentials under the writer lock, but never hold it across a network request.
  const entry = await withFileLock(file, async () => {
    const config = await readPrivateJson(file) ?? {};
    const active = refreshing.get(file);
    if (active && isDeepStrictEqual(active.config, config)) return active;

    const request = loadToken(file, serviceId, config).finally(() => {
      if (refreshing.get(file)?.request === request) refreshing.delete(file);
    });
    const next = { config, request };
    refreshing.set(file, next);
    return next;
  });
  return entry.request;
}

async function loadToken(file: string, serviceId: string, config: Record<string, unknown>): Promise<string> {
  const accessToken = credential(config.access_token);
  const refreshToken = credential(config.refresh_token);
  const clientId = credential(config.client_id);
  const clientSecret = credential(config.client_secret);
  const expiresAt = tokenExpiry(config.expires_at);
  // Avoid immediately refreshing a newly issued token with a lifetime under a minute.
  const lifetime = tokenExpiry(config.expires_in);
  const skew = lifetime > 0 ? Math.min(REFRESH_SKEW_MS, lifetime * 100) : REFRESH_SKEW_MS;
  const canRefresh = refreshToken && clientId && clientSecret &&
    (serviceId !== 'gitlab' || credential(config.redirect_uri)) &&
    (endpointOverrides.has(serviceId) || getIntegration(serviceId)?.oauth?.tokenUrl);
  if (accessToken && expiresAt > Date.now() + (canRefresh ? skew : 0)) return accessToken;

  if (!refreshToken) throw new TokenRefreshError(`No usable credentials for ${serviceId}. Reconnect the integration.`);
  if (!clientId || !clientSecret) throw new TokenRefreshError(`Missing client credentials for ${serviceId}`);

  const updates = await refresh(serviceId, config, clientId, clientSecret, refreshToken);
  await withFileLock(file, async () => {
    if (refreshing.get(file)?.config !== config || !isDeepStrictEqual(config, await readPrivateJson(file))) {
      throw new TokenRefreshError(`Stored credentials changed while refreshing ${serviceId}`);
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
    const redirect = credential(config.redirect_uri);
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

  const accessToken = isRecord(payload) && credential(payload.access_token);
  if (!response.ok || !isRecord(payload) || payload.error || payload.ok === false || !accessToken) {
    throw new TokenRefreshError(`Failed to refresh ${serviceId} token (HTTP ${response.status})`, response.status);
  }
  const seconds = payload.expires_in == null ? undefined : tokenExpiry(payload.expires_in);
  let expiresAt: number | undefined;
  if (seconds !== undefined) {
    expiresAt = Date.now() + seconds * 1000;
    if (seconds <= 0 || !Number.isSafeInteger(expiresAt)) {
      throw new TokenRefreshError(`Invalid token lifetime for ${serviceId}`, response.status);
    }
  }
  return {
    access_token: accessToken,
    refresh_token: credential(payload.refresh_token) ?? refreshToken,
    expires_in: seconds,
    expires_at: expiresAt,
    ...(typeof payload.scope === 'string' && { granted_scope: payload.scope }),
  };
}
