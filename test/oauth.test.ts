import { expect, test } from 'bun:test';
import {
  deleteIntegrationConfig, getFreshAccessToken, getIntegration, readIntegrationConfig, registerIntegration,
  registerTokenEndpoint, TokenRefreshError, writeIntegrationConfig,
} from '../src/index.js';
import { environment } from './environment.js';

const credentials = { client_id: 'id', client_secret: 'secret', refresh_token: 'original', expires_at: 1 };

test('concurrent refreshes share one form submission and persist rotated credentials', async () => {
  using env = environment();
  const requests: string[] = [];
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      requests.push(await request.text());
      await Bun.sleep(20);
      return Response.json({ access_token: 'fresh', expires_in: '3600', refresh_token: 'rotated', scope: 'read' });
    },
  });
  registerIntegration({
    id: 'custom', name: 'Custom', authType: 'oauth', availability: 'ready',
    oauth: { authorizeUrl: 'https://example.com/authorize', tokenUrl: server.url.href, scopes: ['read'] },
  });
  await writeIntegrationConfig(env, 'custom', credentials);
  const tokens = await Promise.all(Array.from({ length: 10 }, () => getFreshAccessToken(env, 'custom')));
  expect(new Set(tokens)).toEqual(new Set(['fresh']));
  expect(await getFreshAccessToken(env, 'custom')).toBe('fresh');
  expect(requests).toHaveLength(1);
  expect(Object.fromEntries(new URLSearchParams(requests[0]))).toEqual({
    grant_type: 'refresh_token', refresh_token: 'original', client_id: 'id', client_secret: 'secret',
  });
  const stored = await readIntegrationConfig(env, 'custom');
  expect(stored).toMatchObject({ access_token: 'fresh', refresh_token: 'rotated', granted_scope: 'read' });
  expect(stored.expires_at).toBeGreaterThan(Date.now());
});

test('JSON with Basic auth omits client credentials, keeps unrotated token and clears stale expiry', async () => {
  using env = environment();
  const auth: (string | null)[] = [];
  let body: unknown;
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      auth.push(request.headers.get('authorization'));
      body = await request.json();
      return Response.json({ access_token: 'fresh' });
    },
  });
  registerTokenEndpoint('notion', server.url.href);
  await writeIntegrationConfig(env, 'notion', credentials);
  expect(await getFreshAccessToken(env, 'notion')).toBe('fresh');
  expect(auth[0]).toEqual('Basic aWQ6c2VjcmV0');
  expect(body).toEqual({ refresh_token: 'original', grant_type: 'refresh_token' });
  const stored = await readIntegrationConfig(env, 'notion');
  expect(stored.refresh_token).toBe('original');
  expect(stored.expires_at).toBeUndefined();
});

test('OAuth Basic authentication escapes both credentials before joining them', async () => {
  using env = environment();
  let auth = '';
  let body = '';
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      auth = request.headers.get('authorization') ?? '';
      body = await request.text();
      return Response.json({ access_token: 'fresh', expires_in: 3600 });
    },
  });
  registerTokenEndpoint('slack', server.url.href);
  await writeIntegrationConfig(env, 'slack', { ...credentials, client_id: 'app:1', client_secret: 'a b+=&/' });
  expect(await getFreshAccessToken(env, 'slack')).toBe('fresh');
  expect(auth).toBe('Basic ' + Buffer.from('app%3A1:a+b%2B%3D%26%2F').toString('base64'));
  expect(Object.fromEntries(new URLSearchParams(body))).toEqual({ grant_type: 'refresh_token', refresh_token: 'original' });
});

test('failed refreshes preserve credentials, reject redirects and allow a later retry', async () => {
  using env = environment();
  const responses = [
    new Response('bad', { status: 503 }), Response.json(null), Response.json({ access_token: '' }),
    Response.json({ ok: false, access_token: 'bad' }), Response.json({ access_token: 'bad', expires_in: -1 }),
    new Response(null, { status: 307, headers: { Location: '/other' } }),
  ];
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: () => responses.shift() ?? Response.json({ access_token: 'good' }),
  });
  registerTokenEndpoint('error', server.url.href);
  await writeIntegrationConfig(env, 'error', credentials);
  const count = responses.length;
  for (let i = 0; i < count; i++) {
    await expect(getFreshAccessToken(env, 'error')).rejects.toBeInstanceOf(TokenRefreshError);
    expect(await readIntegrationConfig(env, 'error')).toEqual(credentials);
  }
  expect(await getFreshAccessToken(env, 'error')).toBe('good');
});

test('a disconnect during refresh cannot recreate credentials', async () => {
  using env = environment();
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch() {
      await deleteIntegrationConfig(env, 'disconnect');
      return Response.json({ access_token: 'stale' });
    },
  });
  registerTokenEndpoint('disconnect', server.url.href);
  await writeIntegrationConfig(env, 'disconnect', credentials);
  await expect(getFreshAccessToken(env, 'disconnect')).rejects.toThrow('changed');
  expect(await readIntegrationConfig(env, 'disconnect')).toEqual({});
});

test('access-only tokens work until expiry and missing credentials fail predictably', async () => {
  using env = environment();
  await expect(getFreshAccessToken(env, 'test')).rejects.toBeInstanceOf(TokenRefreshError);
  await writeIntegrationConfig(env, 'test', { access_token: 'usable', expires_at: Date.now() + 30_000 });
  expect(await getFreshAccessToken(env, 'test')).toBe('usable');
  await writeIntegrationConfig(env, 'test', { access_token: 'expired', expires_at: 1 });
  await expect(getFreshAccessToken(env, 'test')).rejects.toBeInstanceOf(TokenRefreshError);
});

test('GitLab uses the configured instance consistently and includes the original redirect URI', async () => {
  using env = environment();
  const config = { ...credentials, gitlab_url: 'https://git.example.org/team/' };
  const def = getIntegration('gitlab', config);
  expect(def?.oauth?.authorizeUrl).toBe('https://git.example.org/team/oauth/authorize');
  expect(def?.oauth?.tokenUrl).toBe('https://git.example.org/team/oauth/token');
  expect(def?.testUrl).toBe('https://git.example.org/team/api/v4/user');
  expect(getIntegration('gitlab')?.oauth?.tokenUrl).toBe('https://gitlab.com/oauth/token');
  expect(() => getIntegration('gitlab', { gitlab_url: 'http://insecure.example.org' })).toThrow('HTTPS');
  const redirects: (string | null)[] = [];
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      redirects.push(new URLSearchParams(await request.text()).get('redirect_uri'));
      return Response.json({ access_token: 'fresh' });
    },
  });
  registerTokenEndpoint('gitlab', server.url.href);
  await writeIntegrationConfig(env, 'gitlab', config);
  await expect(getFreshAccessToken(env, 'gitlab')).rejects.toThrow('redirect_uri');
  const redirect = 'https://app.example.org/callback';
  await writeIntegrationConfig(env, 'gitlab', { ...config, redirect_uri: redirect });
  expect(await getFreshAccessToken(env, 'gitlab')).toBe('fresh');
  expect(redirects).toEqual([redirect]);
});

test('a reconnected account does not wait for or inherit an older refresh', async () => {
  using env = environment();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch() {
      started.resolve();
      await finish.promise;
      return Response.json({ access_token: 'stale' });
    },
  });
  registerTokenEndpoint('reconnect', server.url.href);
  await writeIntegrationConfig(env, 'reconnect', credentials);
  const stale = getFreshAccessToken(env, 'reconnect');
  try {
    await started.promise;
    await writeIntegrationConfig(env, 'reconnect', { access_token: 'replacement' });
    expect(await getFreshAccessToken(env, 'reconnect')).toBe('replacement');
  } finally {
    finish.resolve();
    await expect(stale).rejects.toThrow('changed');
  }
  expect(await readIntegrationConfig(env, 'reconnect')).toEqual({ access_token: 'replacement' });
});

test('the refresh window does not invalidate usable credentials without a refresh endpoint or callback', async () => {
  using env = environment();
  const stored = { ...credentials, expires_at: Date.now() + 30_000, access_token: 'usable' };
  for (const id of ['unregistered', 'gitlab']) {
    await writeIntegrationConfig(env, id, stored);
    expect(await getFreshAccessToken(env, id)).toBe('usable');
  }
});

test('short-lived tokens can be reused instead of rotating on every call', async () => {
  using env = environment();
  let refreshes = 0;
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch() {
      refreshes++;
      return Response.json({ access_token: 'brief', expires_in: 30 });
    },
  });
  registerTokenEndpoint('brief', server.url.href);
  await writeIntegrationConfig(env, 'brief', credentials);
  expect(await getFreshAccessToken(env, 'brief')).toBe('brief');
  expect(await getFreshAccessToken(env, 'brief')).toBe('brief');
  expect(refreshes).toBe(1);
});

test('reconnecting with identical credentials invalidates the earlier refresh', async () => {
  using env = environment();
  const id = 'same-account';
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch() {
      await deleteIntegrationConfig(env, id);
      await writeIntegrationConfig(env, id, credentials);
      return Response.json({ access_token: 'stale' });
    },
  });
  registerTokenEndpoint(id, server.url.href);
  await writeIntegrationConfig(env, id, credentials);
  await expect(getFreshAccessToken(env, id)).rejects.toThrow('changed');
  expect(await readIntegrationConfig(env, id)).toEqual(credentials);
});

test('endpoint replacement invalidates responses still in flight', async () => {
  using env = environment();
  const id = 'moved';
  using next = Bun.serve({
    hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ access_token: 'current' }),
  });
  using original = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch() {
      registerTokenEndpoint(id, next.url.href);
      return Response.json({ access_token: 'stale' });
    },
  });
  registerTokenEndpoint(id, original.url.href);
  await writeIntegrationConfig(env, id, credentials);
  await expect(getFreshAccessToken(env, id)).rejects.toThrow('changed');
  expect(await getFreshAccessToken(env, id)).toBe('current');
});
