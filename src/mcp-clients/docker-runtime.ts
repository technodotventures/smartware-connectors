import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { type ConnectorEnv, snapshotEnv } from '../config.js';
import { containerName, docker, DockerRuntimeError, OWNER_LABEL, scope } from './docker.js';
import { imageRef, type McpProviderDef, validateProvider } from './registry.js';

const containerInfo = z.object({
  Id: z.string().min(1),
  Config: z.object({ Image: z.string(), Labels: z.record(z.string(), z.string()).nullish() }),
  State: z.object({ Running: z.boolean() }),
  HostConfig: z.object({ RestartPolicy: z.object({ Name: z.string() }) }).optional(),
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

async function waitReady(url: string, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      const response = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(2_000, deadline - Date.now())))]),
      });
      await response.body?.cancel();
      signal.throwIfAborted();
      // Streamable HTTP may require authentication, POST or an event-stream Accept header.
      if (response.ok || [400, 401, 403, 405, 406, 415].includes(response.status)) return;
      if (response.status < 500) throw new DockerRuntimeError(`MCP endpoint ${url} returned HTTP ${response.status}`);
    } catch (error) {
      signal.throwIfAborted();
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
  abort?: AbortController;
  creation?: string;
  needsCleanup?: boolean;
  starting?: Promise<string>;
  stopping?: Promise<void>;
}

const managed = new Map<string, Managed>();
const closing = new Map<string, Promise<void>>();
const pendingCalls = new Set<{ scope: string; name: string }>();
const platformLabel = `${OWNER_LABEL}.platform`;
const creationLabel = `${OWNER_LABEL}.creation`;

// A call can be waiting for credentials before the container exists or after it is stopped.
export function trackCall(env: ConnectorEnv, providerId: string) {
  const call = { scope: scope(env), name: containerName(env, providerId) };
  if (closing.has(call.scope) || managed.get(call.name)?.stopping) {
    throw new DockerRuntimeError('MCP backend is shutting down');
  }
  pendingCalls.add(call);
  return {
    check() {
      if (!pendingCalls.has(call)) throw new DockerRuntimeError(`Call cancelled for ${call.name}`);
    },
    [Symbol.dispose]() { pendingCalls.delete(call); },
  };
}

async function removeManaged(env: ConnectorEnv, name: string, creation?: string) {
  const container = await inspect(env, name);
  if (!container || (creation && container.Config.Labels?.[creationLabel] !== creation)) return;
  await docker(env, ['rm', '-f', container.Id]);
}

async function start(env: ConnectorEnv, entry: Managed, port: number, signal: AbortSignal): Promise<string> {
  const { provider } = entry;
  const name = containerName(env, provider.id);
  const ref = imageRef(provider);
  const url = `http://127.0.0.1:${port}${provider.mcpPath}`;
  function matches(container: Container): boolean {
    const bindings = container.NetworkSettings.Ports?.[`${provider.containerPort}/tcp`];
    return container.State.Running && container.Config.Image === ref &&
      container.HostConfig?.RestartPolicy.Name === 'no' &&
      Object.values(container.NetworkSettings.Ports ?? {}).filter(ports => ports?.length).length === 1 &&
      container.Config.Labels?.[platformLabel] === provider.platform && bindings?.length === 1 &&
      bindings[0]?.HostIp === '127.0.0.1' && bindings[0].HostPort === String(port);
  }

  const existing = await inspect(env, name);
  signal.throwIfAborted();
  const reuse = existing && matches(existing);
  if (existing && !reuse) {
    await docker(env, ['rm', '-f', existing.Id]);
    signal.throwIfAborted();
  }

  let id = reuse ? existing.Id : undefined;
  try {
    if (id) {
      entry.creation = existing?.Config.Labels?.[creationLabel];
    } else {
      // A failed CLI can leave a container behind. Distinguish it from a concurrent creator's.
      entry.creation = randomUUID();
      id = await docker(env, [
        'create', '--quiet', '--name', name, '--label', `${OWNER_LABEL}=${entry.scope}`,
        '--label', `${creationLabel}=${entry.creation}`,
        ...(provider.platform ? ['--platform', provider.platform, '--label', `${platformLabel}=${provider.platform}`] : []),
        '--restart', 'no', '-p', `127.0.0.1:${port}:${provider.containerPort}`,
        '-e', 'SKIP_OAUTH=true', ref,
      ], 120_000);
      if (!id) throw new DockerRuntimeError(`Docker did not return a container ID for ${name}`);
      signal.throwIfAborted();
      await docker(env, ['start', id], 30_000);
      const created = await inspect(env, id);
      if (!created || !matches(created)) throw new DockerRuntimeError(`Unexpected image or port binding for ${name}`);
    }
    await waitReady(url, signal);
    return url;
  } catch (error) {
    try {
      if (id) await docker(env, ['rm', '-f', id]);
      else await removeManaged(env, name, entry.creation);
    } catch (cleanup) {
      entry.needsCleanup = true;
      throw new DockerRuntimeError(`Startup and cleanup failed for ${name}`, new AggregateError([error, cleanup]));
    }
    throw error;
  }
}

export async function ensureContainerRunning(
  env: ConnectorEnv, provider: McpProviderDef, providerIndex: number,
): Promise<string> {
  env = snapshotEnv(env);
  provider = { ...provider };
  if (!env.mcpClientEnabled) throw new DockerRuntimeError('MCP client backend is disabled');
  validateProvider(provider);
  if (closing.has(scope(env))) throw new DockerRuntimeError('MCP backend is shutting down');
  const port = env.mcpPortBase + providerIndex;
  if (env.mcpPortBase < 1 || !Number.isInteger(providerIndex) || providerIndex < 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DockerRuntimeError('Invalid MCP host port');
  }
  const name = containerName(env, provider.id);
  const previous = managed.get(name);
  if (previous?.stopping) throw new DockerRuntimeError(`Container ${name} is stopping`);
  if (previous?.starting) {
    if (previous.port !== port || previous.provider.platform !== provider.platform || imageRef(previous.provider) !== imageRef(provider) ||
        previous.provider.mcpPath !== provider.mcpPath || previous.provider.containerPort !== provider.containerPort) {
      throw new DockerRuntimeError(`Conflicting start for ${name}`);
    }
    return previous.starting;
  }
  const abort = new AbortController();
  const entry: Managed = { provider, scope: scope(env), port, abort };
  const starting = start(env, entry, port, abort.signal);
  entry.starting = starting;
  managed.set(name, entry);
  try {
    return await starting;
  } catch (error) {
    if (!entry.stopping && !entry.needsCleanup) {
      if (previous) managed.set(name, previous);
      else managed.delete(name);
    }
    throw error;
  } finally {
    delete entry.starting;
    delete entry.abort;
  }
}

export async function stopContainer(env: ConnectorEnv, provider: McpProviderDef): Promise<void> {
  env = snapshotEnv(env);
  provider = { ...provider };
  const name = containerName(env, provider.id);
  const entry = managed.get(name) ?? { provider, scope: scope(env) };
  if (entry.stopping) return entry.stopping;
  for (const call of pendingCalls) if (call.name === name) pendingCalls.delete(call);
  managed.set(name, entry);
  entry.abort?.abort(new DockerRuntimeError(`Startup cancelled for ${name}`));
  entry.stopping = (async () => {
    await entry.starting?.catch(() => undefined);
    await removeManaged(env, name, entry.creation);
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
  const current = closing.get(key);
  if (current) return current;
  for (const call of pendingCalls) if (call.scope === key) pendingCalls.delete(call);
  const shutdown = stopAll(env, key);
  closing.set(key, shutdown);
  try {
    await shutdown;
  } finally {
    closing.delete(key);
  }
}

async function stopAll(env: ConnectorEnv, key: string): Promise<void> {
  const targets = [...managed.values()].filter(entry => entry.scope === key);
  const results = await Promise.allSettled(targets.map(entry => stopContainer(env, entry.provider)));
  const errors: unknown[] = [];
  for (const result of results) {
    if (result.status === 'rejected') errors.push(result.reason);
  }
  if (errors.length) throw new AggregateError(errors, 'Failed to stop MCP containers');
}
