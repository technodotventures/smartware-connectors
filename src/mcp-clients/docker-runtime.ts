import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { ConnectorEnv } from '../config.js';
import { containerName, docker, DockerRuntimeError, OWNER_LABEL, scope } from './docker.js';
import { imageRef, type McpProviderDef, validateProvider } from './registry.js';

const containerInfo = z.object({
  Id: z.string().min(1),
  Config: z.object({ Image: z.string(), Labels: z.record(z.string(), z.string()).nullish() }),
  State: z.object({ Running: z.boolean() }),
  NetworkSettings: z.object({
    Ports: z.record(z.string(), z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable()).nullish(),
  }),
});
type Container = z.infer<typeof containerInfo>;

async function inspect(env: ConnectorEnv, name: string): Promise<Container | undefined> {
  let output: string;
  try {
    output = await docker(env, ['container', 'inspect', '--format', '{{json .}}', name]);
  } catch (error) {
    if (error instanceof DockerRuntimeError && /no such (container|object)|no container with name/i.test(error.message)) {
      return undefined;
    }
    throw error;
  }
  let container: Container;
  try {
    container = containerInfo.parse(JSON.parse(output));
  } catch (cause) {
    throw new DockerRuntimeError(`Invalid Docker inspection result for ${name}`, cause);
  }
  if (container.Config.Labels?.[OWNER_LABEL] !== scope(env)) {
    throw new DockerRuntimeError(`Container ${name} is not managed by this environment`);
  }
  return container;
}

async function waitReady(url: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(1, Math.min(2_000, deadline - Date.now()))),
      });
      await response.body?.cancel();
      // Streamable HTTP may require authentication, POST or an event-stream Accept header.
      if (response.ok || [400, 401, 403, 405, 406, 415].includes(response.status)) return;
      if (response.status < 500) throw new DockerRuntimeError(`MCP endpoint ${url} returned HTTP ${response.status}`);
    } catch (error) {
      if (error instanceof DockerRuntimeError) throw error;
    }
    await sleep(250);
  }
  throw new DockerRuntimeError(`MCP endpoint ${url} did not become ready within 30 seconds`);
}

interface Managed {
  scope: string;
  provider: McpProviderDef;
  port?: number;
  starting?: Promise<string>;
  stopping?: Promise<void>;
}

const managed = new Map<string, Managed>();

async function start(env: ConnectorEnv, provider: McpProviderDef, port: number): Promise<string> {
  const name = containerName(env, provider.id);
  const ref = imageRef(provider);
  const url = `http://127.0.0.1:${port}${provider.mcpPath}`;
  function matches(container: Container): boolean {
    const bindings = container.NetworkSettings.Ports?.[`${provider.containerPort}/tcp`];
    return container.State.Running && container.Config.Image === ref && bindings?.length === 1 &&
      bindings[0]?.HostIp === '127.0.0.1' && bindings[0].HostPort === String(port);
  }

  const existing = await inspect(env, name);
  if (existing) {
    if (matches(existing)) {
      await waitReady(url);
      return url;
    }
    await docker(env, ['rm', '-f', existing.Id]);
  }

  const id = await docker(env, [
    'run', '-d', '--name', name, '--label', `${OWNER_LABEL}=${scope(env)}`,
    '--restart', 'unless-stopped', '-p', `127.0.0.1:${port}:${provider.containerPort}`,
    '-e', 'SKIP_OAUTH=true', ref,
  ], 120_000);
  try {
    const created = await inspect(env, id);
    if (!created || !matches(created)) throw new DockerRuntimeError(`Unexpected image or port binding for ${name}`);
    await waitReady(url);
    return url;
  } catch (error) {
    await docker(env, ['rm', '-f', id]);
    throw error;
  }
}

export async function ensureContainerRunning(
  env: ConnectorEnv, provider: McpProviderDef, providerIndex: number,
): Promise<string> {
  if (!env.mcpClientEnabled) throw new DockerRuntimeError('MCP client backend is disabled');
  validateProvider(provider);
  const port = env.mcpPortBase + providerIndex;
  if (!Number.isInteger(providerIndex) || providerIndex < 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DockerRuntimeError('Invalid MCP host port');
  }
  const name = containerName(env, provider.id);
  const previous = managed.get(name);
  if (previous?.stopping) {
    await previous.stopping;
    return ensureContainerRunning(env, provider, providerIndex);
  }
  if (previous?.starting) {
    if (previous.port !== port || imageRef(previous.provider) !== imageRef(provider) ||
        previous.provider.mcpPath !== provider.mcpPath || previous.provider.containerPort !== provider.containerPort) {
      throw new DockerRuntimeError(`Conflicting start for ${name}`);
    }
    return previous.starting;
  }
  const starting = start(env, provider, port);
  const entry: Managed = { provider, scope: scope(env), port, starting };
  managed.set(name, entry);
  try {
    return await starting;
  } catch (error) {
    if (previous && !entry.stopping) managed.set(name, previous);
    else if (!entry.stopping) managed.delete(name);
    throw error;
  } finally {
    delete entry.starting;
  }
}

export async function stopContainer(env: ConnectorEnv, provider: McpProviderDef): Promise<void> {
  const name = containerName(env, provider.id);
  const entry = managed.get(name) ?? { provider, scope: scope(env) };
  if (entry.stopping) return entry.stopping;
  managed.set(name, entry);
  entry.stopping = (async () => {
    await entry.starting?.catch(() => undefined);
    const container = await inspect(env, name);
    if (container) await docker(env, ['rm', '-f', container.Id]);
    managed.delete(name);
  })();
  try {
    await entry.stopping;
  } finally {
    delete entry.stopping;
  }
}

export async function shutdownMcpClients(env: ConnectorEnv): Promise<void> {
  const key = scope(env);
  const targets = [...managed.values()].filter(entry => entry.scope === key);
  const results = await Promise.allSettled(targets.map(entry => stopContainer(env, entry.provider)));
  const errors: unknown[] = [];
  for (const result of results) {
    if (result.status === 'rejected') errors.push(result.reason);
  }
  if (errors.length) throw new AggregateError(errors, 'Failed to stop MCP containers');
}
