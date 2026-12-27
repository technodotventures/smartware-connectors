import { type ConnectorEnv, snapshotEnv } from '../config.js';
import { containerName, docker, OWNER_LABEL, scope } from './docker.js';
import { ensureContainerRunning } from './docker-runtime.js';
import { imageRef, listMcpProviders } from './registry.js';

export interface McpBackendHealth {
  mcp_enabled: boolean;
  docker_reachable: boolean;
  docker_error: string | null;
  providers: Array<{
    id: string;
    image_ref: string;
    image_present: boolean;
    container_running: boolean;
  }>;
}

export interface PrewarmResult {
  warmed: Array<{ id: string; url: string }>;
  errors: Array<{ id: string; message: string }>;
  skipped: Array<{ id: string; reason: string }>;
}

export async function prewarmProviders(env: ConnectorEnv, providerIds?: string[]): Promise<PrewarmResult> {
  env = snapshotEnv(env);
  const result: PrewarmResult = { warmed: [], errors: [], skipped: [] };
  if (!env.mcpClientEnabled) return { ...result, skipped: [{ id: '*', reason: 'mcp_disabled' }] };
  const providers = listMcpProviders();
  for (const id of new Set(providerIds ?? providers.map(p => p.id))) {
    const index = providers.findIndex(p => p.id === id);
    const provider = providers[index];
    if (!provider) {
      result.skipped.push({ id, reason: 'unknown_provider' });
      continue;
    }
    try {
      const url = await ensureContainerRunning(env, provider, index);
      result.warmed.push({ id, url });
    } catch (error) {
      result.errors.push({ id, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

export async function getMcpHealth(env: ConnectorEnv): Promise<McpBackendHealth> {
  env = snapshotEnv(env);
  const health: McpBackendHealth = {
    mcp_enabled: env.mcpClientEnabled,
    docker_reachable: false,
    docker_error: null,
    providers: listMcpProviders().map(provider => ({
      id: provider.id, image_ref: imageRef(provider), image_present: false, container_running: false,
    })),
  };
  if (!env.mcpClientEnabled) return health;

  try {
    const [images, containers] = await Promise.all([
      docker(env, ['images', '--digests', '--format', '{{.Repository}}:{{.Tag}}\t{{.Repository}}@{{.Digest}}']),
      docker(env, ['ps', '--filter', `label=${OWNER_LABEL}=${scope(env)}`, '--format', '{{.Names}}']),
    ]);
    const refs = new Set(images.split(/\s+/));
    const running = new Set(containers.split(/\s+/));
    health.docker_reachable = true;
    for (const provider of health.providers) {
      provider.image_present = refs.has(provider.image_ref);
      provider.container_running = running.has(containerName(env, provider.id));
    }
  } catch (error) {
    health.docker_error = error instanceof Error ? error.message : String(error);
  }
  return health;
}
