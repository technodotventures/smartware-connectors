import assert from 'node:assert/strict';
import {
  callMcpTool, getMcpHealth, prewarmProviders, registerMcpProvider, shutdownMcpClients, writeIntegrationConfig,
} from '../src/index.js';
import { docker, OWNER_LABEL, scope } from '../src/mcp-clients/docker.js';
import { environment } from './environment.js';

using env = environment();
env.mcpDockerCommand = 'docker';
using other = environment();
other.mcpDockerCommand = 'docker';
const id = 'ci';
registerMcpProvider({
  id, image: 'smartware-mcp-test', platform: 'linux/amd64', containerPort: 5000, mcpPath: '/mcp/',
});
await writeIntegrationConfig(env, id, { access_token: 'test' });

try {
  const { errors, warmed } = await prewarmProviders(env, [id]);
  assert.deepEqual(errors, []);
  assert.equal(warmed.length, 1);
  const health = await getMcpHealth(env);
  const status = health.providers.find(provider => provider.id === id);
  assert.ok(status?.container_running && status.image_present, JSON.stringify(health));
  // Both environments request the same host port. The second must leave no stopped container behind.
  const conflict = await prewarmProviders(other, [id]);
  assert.equal(conflict.errors.length, 1);
  assert.equal(await docker(other, ['ps', '-aq', '--filter', `label=${OWNER_LABEL}=${scope(other)}`]), '');
  const result = await callMcpTool(env, id, 'search_files', { q: 'live' });
  assert.deepEqual(result.content, [{ type: 'text', text: 'live' }]);
} finally {
  await Promise.all([shutdownMcpClients(env), shutdownMcpClients(other)]);
}
assert.equal((await getMcpHealth(env)).providers.find(provider => provider.id === id)?.container_running, false);
