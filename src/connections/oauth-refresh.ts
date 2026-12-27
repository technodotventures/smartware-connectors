import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type ConnectorEnv, credential, oauthCredentials, tokenExpiry } from '../config.js';
import { integrationConfigPath } from '../integration-config.js';
import { getIntegration } from '../integration-registry.js';
import { isRecord, readPrivateJson, withFileLock, writePrivateJson } from '../private-json.js';

const REFRESH_SKEW_MS = 60_000;
type TokenSource = NonNullable<Awaited<ReturnType<typeof tokenSource>>>;
const refreshing = new Map<string, { source: TokenSource; request: Promise<string> }>();

export class TokenRefreshError extends Error {
  constructor(message: string, readonly status?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TokenRefreshError';
  }
}

async function tokenSource(file: string, serviceId: string) {
  const snapshot = await readPrivateJson(file);
  if (!snapshot) return;
  const oauth = getIntegration(serviceId, snapshot.data)?.oauth;
  return {
    snapshot,
    credentials: oauthCredentials(serviceId, snapshot.data, oauth?.tokenUrl),
    json: oauth?.tokenRequestFormat === 'json',
    basic: oauth?.tokenClientAuth === 'basic',
  };
}

export async function getFreshAccessToken(env: ConnectorEnv, serviceId: string): Promise<string> {
  return accessToken(resolve(integrationConfigPath(env, serviceId)), serviceId);
}

// Bind a pending Docker operation to its starting account without refreshing a
// short-lived token until the container is ready.
export async function prepareAccessToken(env: ConnectorEnv, serviceId: string) {
  const file = resolve(integrationConfigPath(env, serviceId));
  const expected = await withFileLock(file, () => tokenSource(file, serviceId));
  if (!expected) throw missingCredentials(serviceId);
  return () => accessToken(file, serviceId, expected);
}

async function accessToken(file: string, serviceId: string, expected?: TokenSource): Promise<string> {
  // Share only requests for the same file revision and endpoint. Never lock across a network call.
  const entry = await withFileLock(file, async () => {
    const source = await tokenSource(file, serviceId);
    if (!source) throw missingCredentials(serviceId);
    if (expected && !isDeepStrictEqual(source, expected)) {
      throw new TokenRefreshError(`Stored credentials or endpoint changed during startup for ${serviceId}`);
    }
    const config = source.snapshot.data;
    const token = credential(config.access_token);
    const lifetime = tokenExpiry(config.expires_in);
    // Limit the early refresh window to 10% of a short-lived token's lifetime.
    const skew = lifetime > 0 ? Math.min(REFRESH_SKEW_MS, lifetime * 100) : REFRESH_SKEW_MS;
    if (token && tokenExpiry(config.expires_at) > Date.now() + (source.credentials.refreshable ? skew : 0)) {
      return { request: token };
    }
    const active = refreshing.get(file);
    if (active && isDeepStrictEqual(active.source, source)) return active;

    const request = refreshAndStore(file, serviceId, source).finally(() => {
      if (refreshing.get(file)?.request === request) refreshing.delete(file);
    });
    const next = { source, request };
    refreshing.set(file, next);
    return next;
  });
  return entry.request;
}

async function refreshAndStore(file: string, serviceId: string, source: TokenSource) {
  const updates = await refresh(serviceId, source);
  return withFileLock(file, async () => {
    if (refreshing.get(file)?.source !== source || !isDeepStrictEqual(source, await tokenSource(file, serviceId))) {
      throw new TokenRefreshError(`Stored credentials or endpoint changed while refreshing ${serviceId}`);
    }
    await writePrivateJson(file, { ...source.snapshot.data, ...updates }, true);
    return updates.access_token;
  });
}

function missingCredentials(serviceId: string) {
  return new TokenRefreshError(`No usable credentials for ${serviceId}. Reconnect the integration.`);
}

async function refresh(serviceId: string, { credentials, json, basic }: TokenSource) {
  const { clientId, clientSecret, refreshToken, url, redirect } = credentials;
  if (!refreshToken) throw missingCredentials(serviceId);
  if (!clientId || !clientSecret) throw new TokenRefreshError(`Missing client credentials for ${serviceId}`);
  if (!url) throw new TokenRefreshError(`No token refresh endpoint known for ${serviceId}`);
  if (serviceId === 'gitlab' && !redirect) throw new TokenRefreshError('GitLab refresh requires the original redirect_uri');

  const body: Record<string, string> = { grant_type: 'refresh_token', refresh_token: refreshToken };
  if (redirect) body.redirect_uri = redirect;
  const headers: Record<string, string> = {
    'Content-Type': json ? 'application/json' : 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };
  if (basic) {
    // RFC 6749 §2.3.1 form-encodes both halves before joining them with a colon.
    const pair = new URLSearchParams([[clientId, clientSecret]]).toString().replace('=', ':');
    headers.Authorization = `Basic ${Buffer.from(pair).toString('base64')}`;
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
