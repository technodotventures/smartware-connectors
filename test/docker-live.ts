import assert from 'node:assert/strict';
import {
  callMcpTool, getMcpHealth, prewarmProviders, registerMcpProvider, shutdownMcpClients, writeIntegrationConfig,
} from '../src/index.js';
import { environment } from './environment.js';

using env = environment();
env.mcpDockerCommand = 'docker';
const id = 'ci';
registerMcpProvider({ id, image: 'smartware-mcp-test', containerPort: 5000, mcpPath: '/mcp/' });
await writeIntegrationConfig(env, id, { access_token: 'test' });

try {
  const { errors, warmed } = await prewarmProviders(env, [id]);
  assert.deepEqual(errors, []);
  assert.equal(warmed.length, 1);
  const health = await getMcpHealth(env);
  const status = health.providers.find(provider => provider.id === id);
  assert.ok(status?.container_running && status.image_present, JSON.stringify(health));
  const result = await callMcpTool(env, id, 'search_files', { q: 'live' });
  assert.deepEqual(result.content, [{ type: 'text', text: 'live' }]);
} finally {
  await shutdownMcpClients(env);
}
assert.equal((await getMcpHealth(env)).providers.find(provider => provider.id === id)?.container_running, false);
