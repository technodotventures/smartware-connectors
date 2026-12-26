import { expect, test } from 'bun:test';
import { getIntegration, integrationPublicStatus, listIntegrations, registerIntegration } from '../src/index.js';

const builtins = listIntegrations();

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
  for (const integration of builtins) {
    if (!integration.testHeaders) continue;
    const key = integration.authType === 'api_key' ? 'api_key' : 'access_token';
    const raw = ['clickup', 'monday'].includes(integration.id);
    expect(integration.testHeaders({ [key]: 'token' }).Authorization).toBe(raw ? 'token' : 'Bearer token');
    expect(() => integration.testHeaders?.({})).toThrow(key);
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
