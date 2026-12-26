import { expect, test } from 'bun:test';
import { listIntegrations } from '../src/index.js';

test('connection tests require a credential and use the provider’s authorization scheme', () => {
  for (const integration of listIntegrations()) {
    if (!integration.testHeaders) continue;
    const key = integration.authType === 'api_key' ? 'api_key' : 'access_token';
    const raw = ['clickup', 'monday'].includes(integration.id);
    expect(integration.testHeaders({ [key]: 'token' }).Authorization).toBe(raw ? 'token' : 'Bearer token');
    expect(() => integration.testHeaders?.({})).toThrow(key);
  }
});
