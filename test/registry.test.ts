import { expect, test } from 'bun:test';
import { getIntegration, integrationPublicStatus, listIntegrations, registerIntegration, registerTokenEndpoint } from '../src/index.js';

test('registration rejects invalid storage ids and token endpoints before replacing a working definition', () => {
  const github = getIntegration('github')!;
  expect(() => registerIntegration({ ...github, id: '../invalid' })).toThrow('integration id');
  expect(() => registerTokenEndpoint('', github.oauth!.tokenUrl)).toThrow('integration id');
  expect(() => registerIntegration({
    ...github, oauth: { ...github.oauth!, tokenUrl: 'file:///tmp/token' },
  })).toThrow('HTTP token endpoint');
  expect(() => registerIntegration({
    ...github, oauth: { ...github.oauth!, authorizeUrl: 'https://user:secret@example.com/login' },
  })).toThrow('authorization endpoint');
  expect(() => registerIntegration({ ...github, testUrl: 'http://example.com/me' })).toThrow('HTTPS');
  expect(getIntegration('github')).toEqual(github);
});

test('provider credentials require unambiguous HTTPS endpoints outside local development', () => {
  const id = crypto.randomUUID();
  for (const url of ['https:/one.example', 'https://one.example\\@two.example', 'https://one.\nexample',
    'http://localhost.example.com', 'http://127.0.0.1.example.com', 'http://example.org']) {
    expect(() => registerTokenEndpoint(id, url)).toThrow();
  }
  for (const url of ['http://localhost:5100', 'http://127.0.0.1', 'http://[::1]', 'https://example.org/token?tenant=1']) {
    registerTokenEndpoint(id, url);
  }
});

test('a refresh-only connection needs a usable endpoint before becoming active', () => {
  const def = { id: crypto.randomUUID(), name: 'Custom', authType: 'oauth', availability: 'ready' } as const;
  const config = { client_id: 'client', client_secret: 'secret', refresh_token: 'refresh', expires_at: 1 };
  for (const url of ['file:///tmp/token', 'https://test:secret@example.org', 'https://example.org/#']) {
    expect(() => registerTokenEndpoint(def.id, url)).toThrow('HTTP token endpoint');
  }
  expect(integrationPublicStatus(def, config).status).toBe('configured');
  registerTokenEndpoint(def.id, 'https://example.org/token');
  expect(integrationPublicStatus(def, config).status).toBe('active');
});

test('instance URLs cannot hide the provider path inside a query or fragment', () => {
  const salesforce = getIntegration('salesforce')!.testUrl;
  if (typeof salesforce !== 'function') throw new Error('Expected a Salesforce instance URL builder');
  for (const suffix of ['?', '#', '?query', '#fragment']) {
    const url = 'https://example.org/service/' + suffix;
    expect(() => getIntegration('gitlab', { gitlab_url: url })).toThrow('query or fragment');
    expect(() => salesforce({ instance_url: url })).toThrow('query or fragment');
  }
  expect(salesforce({ instance_url: 'https://example.org/' })).toBe('https://example.org/services/oauth2/userinfo');
});

test('connection tests require a credential and use the provider’s authorization scheme', () => {
  for (const integration of listIntegrations()) {
    if (integration.testUrl) expect(integration.testHeaders).toBeFunction();
    if (!integration.testHeaders) continue;
    const key = integration.authType === 'api_key' ? 'api_key' : 'access_token';
    const raw = ['clickup', 'monday'].includes(integration.id);
    expect(integration.testHeaders({ [key]: 'token' }).Authorization).toBe(raw ? 'token' : 'Bearer token');
    expect(() => integration.testHeaders?.({})).toThrow(key);
  }
  expect(getIntegration('notion')?.oauth?.extraParams?.owner).toBe('user');
  expect(getIntegration('notion')?.testHeaders?.({ access_token: 'token' })['Notion-Version']).toBeTruthy();
  for (const id of ['google-drive', 'google-calendar', 'gmail']) {
    expect(getIntegration(id)?.testUrl).toMatch(/^https:\/\/[a-z]+\.googleapis\.com\//);
  }
});

test('registry copies exclude shared mutable metadata and preserve callbacks and registration order', () => {
  const original = getIntegration('github')!;
  const copy = { ...original, id: 'repository' };
  registerIntegration(copy);
  copy.oauth!.scopes.length = 0;
  expect(getIntegration('repository')?.oauth?.scopes).toContain('repo');
  const defs = listIntegrations();
  const index = defs.findIndex(def => def.id === 'repository');
  registerIntegration({ ...copy, name: 'Repository' });
  expect(listIntegrations()[index]?.name).toBe('Repository');
  expect(getIntegration('github')?.testHeaders?.({ access_token: 'github' }).Authorization).toBe('Bearer github');
  expect(getIntegration('perplexity')?.testUrl).toBe('https://api.perplexity.ai/v1/models');
});

test('status requires usable credentials and compares granted scopes as a set', () => {
  const github = getIntegration('github')!;
  const valid = { access_token: 'secret', granted_scope: 'read:org, repo extra' };
  const status = integrationPublicStatus(github, valid);
  expect(status.status).toBe('active');
  expect(status.scope_mismatch).toBeUndefined();
  expect(JSON.stringify(status)).not.toContain('secret');
  expect(integrationPublicStatus(github, { ...valid, granted_scope: 'repo' }).scope_mismatch).toBe(true);
  expect(integrationPublicStatus(github, { ...valid, expires_at: 1 }).status).toBe('disconnected');
  const configured = { client_id: 'id', client_secret: 'secret' };
  expect(integrationPublicStatus(github, configured).status).toBe('configured');
  expect(integrationPublicStatus(github, { ...configured, refresh_token: 'refresh' }).status).toBe('active');
  const api = getIntegration('asana')!;
  api.fields!.push({ key: 'url', label: 'URL' });
  expect(integrationPublicStatus(api, { url: 'test' }).status).toBe('disconnected');
  expect(integrationPublicStatus(api, { api_key: 'valid' }).status).toBe('active');
});

test('a refresh token satisfies offline access without hiding missing API permissions', () => {
  const def = getIntegration('microsoft-365')!;
  const permissions = def.oauth!.scopes.filter(scope => scope !== 'offline_access');
  const config = { access_token: 'token', granted_scope: permissions.join(' ') };
  expect(integrationPublicStatus(def, config).scope_mismatch).toBe(true);
  expect(integrationPublicStatus(def, { ...config, refresh_token: 'refresh' }).scope_mismatch).toBeUndefined();
  expect(integrationPublicStatus(def, { ...config, refresh_token: 'refresh', granted_scope: 'User.Read' }).scope_mismatch).toBe(true);
});
