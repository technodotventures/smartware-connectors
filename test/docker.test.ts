import { expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  callMcpTool, deleteIntegrationConfig, DockerRuntimeError, ensureContainerRunning, getMcpHealth, getMcpProvider, imageRef,
  listMcpProviders, listMcpTools, McpClientError, McpToolExecutionError, McpToolNotFoundError,
  prewarmProviders, registerMcpProvider, shutdownMcpClients, stopContainer, writeIntegrationConfig,
} from '../src/index.js';
import { validateProvider } from '../src/mcp-clients/registry.js';
import { installDockerCli } from './docker-cli.js';
import { environment } from './environment.js';
import { localMcp } from './mcp-server.js';

const provider = getMcpProvider('google-drive')!;

const images = [imageRef(provider), `${getMcpProvider('github')!.image}@sha256:wrong`];

test('provider validation and disabled and unavailable backends', async () => {
  using env = environment();
  expect(listMcpProviders().every(p => p.digest?.length === 71)).toBe(true);
  expect(getMcpProvider('gitlab')).toBeUndefined();
  for (const input of [{ id: '-d' }, { digest: 'sha256:abc' }, { mcpPath: '@remote' }, { mcpPath: '/mcp\0' }]) {
    expect(() => registerMcpProvider({ ...provider, ...input })).toThrow();
  }
  for (const image of ['--network', '-host:443/repo', 'registry//image', 'team/../other', 'repo:v1', 'repo/']) {
    expect(() => registerMcpProvider({ ...provider, image })).toThrow('repository');
  }
  expect(() => validateProvider({ ...provider, image: 'registry.local:5000/my__team/my--image' })).not.toThrow();
  expect((await getMcpHealth(env)).docker_error).toBeTruthy();
  expect((await prewarmProviders(env, [provider.id])).errors).toHaveLength(1);
  await expect(listMcpTools(env, 'unregistered')).rejects.toBeInstanceOf(McpClientError);
  await expect(ensureContainerRunning(env, provider, -1)).rejects.toThrow('port');
  env.mcpClientEnabled = false;
  expect((await getMcpHealth(env)).docker_error).toBeNull();
  expect((await prewarmProviders(env)).skipped[0]?.reason).toBe('mcp_disabled');
  await expect(listMcpTools(env, provider.id)).rejects.toThrow('disabled');
  await expect(ensureContainerRunning(env, provider, 0)).rejects.toBeInstanceOf(DockerRuntimeError);
});

test('prewarm coalesces concurrent starts, matches exact digests and shuts down only this environment', async () => {
  using env = environment();
  await using mcp = localMcp();
  env.mcpPortBase = mcp.port;
  const command = env.mcpDockerCommand;
  await installDockerCli(command, images);
  const [prewarmed, url] = await Promise.all([
    prewarmProviders(env, [provider.id, provider.id, 'unregistered']),
    ensureContainerRunning(env, provider, 0),
  ]);
  expect(prewarmed.warmed).toEqual([{ id: provider.id, url }]);
  expect(prewarmed.skipped).toEqual([{ id: 'unregistered', reason: 'unknown_provider' }]);
  const log = await Bun.file(`${command}.log`).text();
  expect(log.match(/^create /gm)).toHaveLength(1);
  expect(log).toContain(`-p 127.0.0.1:${mcp.port}:5000`);
  expect(log).toContain('--restart no');
  expect(log).toContain(imageRef(provider));
  expect(log).toContain('--platform linux/amd64');
  const health = await getMcpHealth(env);
  expect(health.providers[0]).toMatchObject({ image_present: true, container_running: true, image_ref: imageRef(provider) });
  expect(health.providers.find(p => p.id === 'github')?.image_present).toBe(false);
  await shutdownMcpClients({ ...env, dataDir: join(env.dataDir, 'other') });
  expect(await Bun.file(`${command}.json`).exists()).toBe(true);
  await shutdownMcpClients(env);
  expect(await Bun.file(`${command}.json`).exists()).toBe(false);
});

test('live managed calls check tools, carry per-call auth and recover from container loss', async () => {
  using env = environment();
  await using mcp = localMcp();
  env.mcpPortBase = mcp.port;
  const command = env.mcpDockerCommand;
  await installDockerCli(command, images);
  await writeIntegrationConfig(env, provider.id, { access_token: 'first' });
  expect((await listMcpTools(env, provider.id)).map(t => t.name)).toContain('search_files');
  await rm(`${command}.json`);
  await writeIntegrationConfig(env, provider.id, { access_token: 'second' });
  const result = await callMcpTool(env, provider.id, 'search_files', { q: 'Unknown tool: literal text' });
  expect(result.content).toEqual([{ type: 'text', text: 'Unknown tool: literal text' }]);
  await expect(callMcpTool(env, provider.id, 'missing', {})).rejects.toBeInstanceOf(McpToolNotFoundError);
  await expect(callMcpTool(env, provider.id, 'fail', {})).rejects.toBeInstanceOf(McpToolExecutionError);
  const tokens = mcp.requests.filter(req => req.method === 'POST').map(req =>
    Buffer.from(req.headers.get('x-auth-data')!, 'base64').toString());
  expect(tokens[0]).toBe(JSON.stringify({ access_token: 'first' }));
  expect(tokens.at(-1)).toBe(JSON.stringify({ access_token: 'second' }));
  expect((await Bun.file(`${command}.log`).text()).match(/^create /gm)).toHaveLength(2);
  await Bun.write(`${command}.fail`, '1');
  await expect(shutdownMcpClients(env)).rejects.toBeInstanceOf(AggregateError);
  await rm(`${command}.fail`);
  await shutdownMcpClients(env);
  expect(await Bun.file(`${command}.json`).exists()).toBe(false);
});

test('readiness failures clean up new containers and unrelated containers are never removed', async () => {
  using env = environment();
  using http = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 404 }) });
  env.mcpPortBase = http.port!;
  const command = env.mcpDockerCommand;
  await installDockerCli(command, images);
  await expect(ensureContainerRunning(env, provider, 0)).rejects.toThrow('404');
  expect(await Bun.file(`${command}.json`).exists()).toBe(false);
  await Bun.write(`${command}.json`, JSON.stringify({ Id: 'other', Config: { Image: 'other', Labels: {} }, State: { Running: true }, NetworkSettings: {} }));
  await expect(ensureContainerRunning(env, provider, 0)).rejects.toThrow('not managed');
  await expect(stopContainer(env, provider)).rejects.toThrow('not managed');
  expect(await Bun.file(`${command}.json`).exists()).toBe(true);
  await rm(`${command}.json`);
  await stopContainer(env, provider);
});

test('failed creation cleans up only its own container, including on a later shutdown retry', async () => {
  using env = environment();
  const command = env.mcpDockerCommand;
  const state = Bun.file(`${command}.json`);
  await installDockerCli(command, images);
  await Bun.write(`${command}.create-failure`, 'lost response');
  await expect(ensureContainerRunning(env, provider, 0)).rejects.toThrow('Create failed');
  expect(await state.exists()).toBe(false);
  await Bun.write(`${command}.fail`, '1');
  await expect(ensureContainerRunning(env, provider, 0)).rejects.toThrow('Startup and cleanup failed');
  await rm(`${command}.fail`);
  await shutdownMcpClients(env);
  expect(await state.exists()).toBe(false);
  await Bun.write(`${command}.create-failure`, 'conflict');
  await expect(ensureContainerRunning(env, provider, 0)).rejects.toThrow('Create failed');
  await shutdownMcpClients(env);
  expect(await state.exists()).toBe(true);
});

test('failed port binding cleans up the created container, even after a removal error', async () => {
  using env = environment();
  const command = env.mcpDockerCommand;
  await installDockerCli(command, images);
  await Bun.write(`${command}.bind-failure`, '1');
  await expect(ensureContainerRunning(env, provider, 0)).rejects.toThrow('Port is occupied');
  expect(await Bun.file(`${command}.json`).exists()).toBe(false);
  await Bun.write(`${command}.fail`, '1');
  await expect(ensureContainerRunning(env, provider, 0)).rejects.toThrow('Startup and cleanup failed');
  await rm(`${command}.fail`);
  await shutdownMcpClients(env);
  expect(await Bun.file(`${command}.json`).exists()).toBe(false);
});

test('shutdown cancels readiness, prevents later prewarms and coalesces duplicate stops', async () => {
  using env = environment();
  const waiting = Promise.withResolvers<void>();
  using http = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch() {
      waiting.resolve();
      return new Response(null, { status: 503 });
    },
  });
  env.mcpPortBase = http.port!;
  const command = env.mcpDockerCommand;
  await installDockerCli(command, images);
  const warm = prewarmProviders(env, [provider.id, 'gmail']);
  await waiting.promise;
  await Promise.all([shutdownMcpClients(env), shutdownMcpClients(env)]);
  const result = await warm;
  expect(result.errors[0]?.message).toContain('cancelled');
  expect(result.errors[1]?.message).toContain('shutting down');
  const log = await Bun.file(`${command}.log`).text();
  expect(log.match(/^create /gm)).toHaveLength(1);
  expect(log.match(/^rm /gm)).toHaveLength(1);
  expect(await Bun.file(`${command}.json`).exists()).toBe(false);
});

test('disconnect while the container starts prevents sending a stale access token', async () => {
  using env = environment();
  let sent = false;
  using http = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      if (request.headers.has('x-auth-data')) sent = true;
      await deleteIntegrationConfig(env, provider.id);
      return new Response(null, { status: 405 });
    },
  });
  env.mcpPortBase = http.port!;
  await installDockerCli(env.mcpDockerCommand, images);
  await writeIntegrationConfig(env, provider.id, { access_token: 'stale' });
  try {
    await expect(listMcpTools(env, provider.id)).rejects.toThrow('No usable credentials');
    expect(sent).toBe(false);
  } finally {
    await shutdownMcpClients(env);
  }
});

test('managed calls require credentials up front and never follow an account switch during startup', async () => {
  using env = environment();
  await using mcp = localMcp(async request => {
    if (request.method === 'GET') {
      await writeIntegrationConfig(env, provider.id, { access_token: 'replacement' });
      return new Response(null, { status: 405 });
    }
  });
  env.mcpPortBase = mcp.port;
  await installDockerCli(env.mcpDockerCommand, images);
  try {
    await expect(listMcpTools(env, provider.id)).rejects.toThrow('No usable credentials');
    expect(await Bun.file(`${env.mcpDockerCommand}.log`).exists()).toBe(false);
    await writeIntegrationConfig(env, provider.id, { access_token: 'original' });
    await expect(callMcpTool(env, provider.id, 'search_files', { q: 'private' })).rejects.toThrow('changed');
    expect(mcp.requests.map(request => request.method)).toEqual(['GET']);
    expect(mcp.requests[0]?.headers.has('x-auth-data')).toBe(false);
  } finally {
    await shutdownMcpClients(env);
  }
});

test('shutdown during credential loading or discovery prevents starts and tool calls', async () => {
  using env = environment();
  await using mcp = localMcp(async request => {
    if (request.headers.get('mcp-method') === 'tools/list') await shutdownMcpClients(env);
  });
  env.mcpPortBase = mcp.port;
  const command = env.mcpDockerCommand;
  await installDockerCli(command, images);
  await writeIntegrationConfig(env, provider.id, { access_token: 'original' });
  const listing = listMcpTools(env, provider.id);
  await shutdownMcpClients(env);
  await expect(listing).rejects.toThrow('cancelled');
  expect(await Bun.file(`${command}.log`).exists()).toBe(false);
  await expect(callMcpTool(env, provider.id, 'search_files', { q: 'private' })).rejects.toThrow('cancelled');
  expect(mcp.requests.some(req => req.headers.get('mcp-method') === 'tools/call')).toBe(false);
  expect(await Bun.file(`${command}.json`).exists()).toBe(false);
});

test('replacing a managed account during discovery cancels the call before it sends arguments', async () => {
  using env = environment();
  await using mcp = localMcp(async request => {
    if (request.headers.get('mcp-method') === 'tools/list') {
      await writeIntegrationConfig(env, provider.id, { access_token: 'replacement' });
    }
  });
  env.mcpPortBase = mcp.port;
  await installDockerCli(env.mcpDockerCommand, images);
  await writeIntegrationConfig(env, provider.id, { access_token: 'original' });
  try {
    await expect(callMcpTool(env, provider.id, 'search_files', { q: 'private' })).rejects.toThrow('changed');
    expect(mcp.requests.some(req => req.headers.get('mcp-method') === 'tools/call')).toBe(false);
  } finally {
    await shutdownMcpClients(env);
  }
});

test('recreate a container on platform change and retire it when readiness fails on reuse', async () => {
  using env = environment();
  let status = 405;
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: () => new Response(null, { status }),
  });
  env.mcpPortBase = server.port!;
  const command = env.mcpDockerCommand;
  await installDockerCli(command, images);
  const arm = { ...provider, platform: 'linux/arm64' };
  try {
    await ensureContainerRunning(env, provider, 0);
    await ensureContainerRunning(env, arm, 0);
    const log = await Bun.file(`${command}.log`).text();
    expect(log.match(/^create /gm)).toHaveLength(2);
    expect(log).toContain('--platform linux/arm64');
    status = 404;
    await expect(ensureContainerRunning(env, arm, 0)).rejects.toThrow('404');
    expect(await Bun.file(`${command}.json`).exists()).toBe(false);
    status = 405;
    await ensureContainerRunning(env, arm, 0);
    expect((await Bun.file(`${command}.log`).text()).match(/^create /gm)).toHaveLength(3);
  } finally {
    await shutdownMcpClients(env);
  }
});

test('retire a managed container with an old restart policy or a public interface before reuse', async () => {
  using env = environment();
  await using mcp = localMcp();
  env.mcpPortBase = mcp.port;
  const command = env.mcpDockerCommand;
  await installDockerCli(command, images);
  await ensureContainerRunning(env, provider, 0);
  const file = Bun.file(`${command}.json`);
  for (const unsafe of ['unless-stopped', '0.0.0.0', '8000/tcp']) {
    const previous = JSON.parse(await file.text()) as {
      HostConfig: { RestartPolicy: { Name: string } };
      NetworkSettings: { Ports: { '5000/tcp': [{ HostIp: string }] } };
    };
    if (unsafe === 'unless-stopped') previous.HostConfig.RestartPolicy.Name = unsafe;
    else if (unsafe === '0.0.0.0') previous.NetworkSettings.Ports['5000/tcp'][0].HostIp = unsafe;
    else Object.assign(previous.NetworkSettings.Ports, { [unsafe]: [{ HostIp: '::', HostPort: '8000' }] });
    await Bun.write(file, JSON.stringify(previous));
    await ensureContainerRunning(env, provider, 0);
    expect(await file.text()).not.toContain(unsafe);
  }
  expect((await Bun.file(`${command}.log`).text()).match(/^create /gm)).toHaveLength(4);
  await shutdownMcpClients(env);
  expect(await file.exists()).toBe(false);
});
