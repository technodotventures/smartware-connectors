import { expect, test } from 'bun:test';
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { join } from 'node:path';
import {
  callExternalMcpReadOnlyTool, deleteExternalMcpServer, getExternalMcpServer, listExternalMcpServers,
  listExternalMcpTools, searchExternalMcpContext, upsertExternalMcpServer,
} from '../src/index.js';
import { environment } from './environment.js';
import { localMcp } from './mcp-server.js';

const http = { id: 'local', name: 'Local', transport: 'http', enabled: true } as const;

test('concurrent store mutations, partial edits and destination changes keep credentials isolated', async () => {
  using env = environment();
  const url = 'http://localhost:3000/mcp?key=private';
  await Promise.all([
    upsertExternalMcpServer(env, { ...http, url, headers: { Authorization: 'private' }, allowed_tools: ['test'] }),
    upsertExternalMcpServer(env, { ...http, id: 'another', name: 'Another', url }),
  ]);
  const servers = await listExternalMcpServers(env);
  expect(servers.map(s => s.id)).toEqual(['another', 'local']);
  expect(JSON.stringify(servers)).not.toContain('private');
  const edited = await upsertExternalMcpServer(env, {
    id: 'local', name: 'Updated', enabled: undefined, allowed_tools: undefined, headers: undefined,
  });
  expect(edited.enabled).toBe(true);
  expect(edited.header_keys).toEqual(['Authorization']);
  expect(edited.allowed_tools).toEqual(['test']);
  const moved = await upsertExternalMcpServer(env, { id: 'local', url: 'https://example.org' });
  expect(moved.header_keys).toEqual([]);
  expect(moved.allowed_tools).toBeUndefined();
  expect(moved.enabled).toBe(false);
  expect(await deleteExternalMcpServer(env, 'local')).toBe(true);
  expect(await deleteExternalMcpServer(env, 'local')).toBe(false);
  expect(await getExternalMcpServer(env, 'local')).toBeNull();
});

test('reject invalid or damaged server data without overwriting it', async () => {
  using env = environment();
  for (const url of ['file:///tmp/test', 'http://user:secret@example.org', 'https://example.org/#', 'invalid']) {
    await expect(upsertExternalMcpServer(env, { ...http, url })).rejects.toThrow();
  }
  await expect(upsertExternalMcpServer(env, { ...http, url: 'https://example.com', timeout_ms: 0 })).rejects.toThrow();
  await expect(upsertExternalMcpServer(env, {
    ...http, url: 'https://example.com', headers: { ['__proto__']: 'private' },
  })).rejects.toThrow('Unsupported dictionary key');
  const invalidHeaders: Record<string, string>[] = [{ 'bad key': 'x' }, { 'x-key': 'bad\nvalue' }, { Auth: 'one', auth: 'two' }];
  for (const headers of invalidHeaders) {
    await expect(upsertExternalMcpServer(env, { ...http, url: 'https://example.com', headers }))
      .rejects.toThrow('Invalid or duplicate HTTP header');
  }
  for (const patch of [{ command: 'a\0b' }, { args: ['a\0b'] }, { env: { 'bad=key': 'value' } }]) {
    await expect(upsertExternalMcpServer(env, { ...http, transport: 'stdio', command: 'test', ...patch })).rejects.toThrow();
  }
  expect(await listExternalMcpServers(env)).toEqual([]);
  await expect(upsertExternalMcpServer(env, {
    ...http, url: 'https://example.org', context_tools: [{ name: 'lookup', arguments: { maximum: NaN } }],
  })).rejects.toThrow('stored as JSON');
  const store = join(env.dataDir, 'mcp-servers.json');
  expect(await Bun.file(store).exists()).toBe(false);
  await Bun.write(store, '{"servers":false}');
  await expect(upsertExternalMcpServer(env, { ...http, url: 'https://example.com' })).rejects.toThrow();
  expect(await Bun.file(store).text()).toBe('{"servers":false}');
});

test('unrelated transport settings never erase credentials or disable a working server', async () => {
  using env = environment();
  const url = 'https://example.org';
  const headers = { authorization: 'secret' };
  await upsertExternalMcpServer(env, { ...http, url, headers, allowed_tools: ['search'] });
  await upsertExternalMcpServer(env, { id: http.id, args: [], command: '' });
  const saved = await getExternalMcpServer(env, http.id);
  expect(saved).toMatchObject({ enabled: true, headers, allowed_tools: ['search'] });
  expect(saved).not.toHaveProperty('args');
  await upsertExternalMcpServer(env, { ...http, transport: 'stdio', command: 'test', env: { KEY: 'secret' } });
  await upsertExternalMcpServer(env, { id: http.id, url: '' });
  const stdio = await getExternalMcpServer(env, http.id);
  expect(stdio).toMatchObject({ enabled: true, env: { KEY: 'secret' } });
  expect(stdio).not.toHaveProperty('headers');
  expect(stdio).not.toHaveProperty('url');
});

test.each([
  { backend: false, server: true },
  { backend: true, server: false },
])('disabled MCP settings prevent discovery, calls and context search (%j)', async ({ backend, server }) => {
  using env = environment();
  await using mcp = localMcp();
  env.mcpClientEnabled = backend;
  await upsertExternalMcpServer(env, { ...http, url: mcp.url, enabled: server });
  await expect(listExternalMcpTools(env, 'local')).rejects.toThrow('disabled');
  await expect(callExternalMcpReadOnlyTool(env, 'local', 'search_files', {})).rejects.toThrow('disabled');
  expect(await searchExternalMcpContext(env, 'text')).toEqual([]);
  expect(mcp.requests).toHaveLength(0);
});

test('discovery and reads respect pending server disables and deletions', async () => {
  using env = environment();
  await using mcp = localMcp();
  await upsertExternalMcpServer(env, { ...http, url: mcp.url });
  await Promise.all([
    upsertExternalMcpServer(env, { id: http.id, enabled: false }),
    expect(listExternalMcpTools(env, http.id)).rejects.toThrow('disabled'),
  ]);
  expect(mcp.requests).toHaveLength(0);
  const [, server] = await Promise.all([
    deleteExternalMcpServer(env, http.id),
    getExternalMcpServer(env, http.id),
  ]);
  expect(server).toBeNull();
});

test('live HTTP discovery, annotated reads, write denial and inferred context', async () => {
  using env = environment();
  await using mcp = localMcp();
  await upsertExternalMcpServer(env, { ...http, url: mcp.url, headers: { 'x-key': 'private' } });
  const { tools } = await listExternalMcpTools(env, 'local');
  expect(tools.find(t => t.name === 'search_files')?.read_only_allowed).toBe(true);
  expect(tools.find(t => t.name === 'write')?.read_only_allowed).toBe(false);
  await expect(callExternalMcpReadOnlyTool(env, 'local', 'write', {})).rejects.toThrow('not allowed');
  await expect(callExternalMcpReadOnlyTool(env, 'local', 'absent', {})).rejects.toThrow('not found');
  const result = await callExternalMcpReadOnlyTool(env, 'local', 'search_files', { q: 'hit' });
  expect(result.content).toEqual([{ type: 'text', text: 'hit' }]);
  const context = await searchExternalMcpContext(env, 'term');
  expect(context[0]).toMatchObject({ title: 'Search files', text: 'term' });
  expect(mcp.requests.every(req => req.headers.get('x-key') === 'private')).toBe(true);
});

test('explicit read permissions, structured content and failure isolation in context search', async () => {
  using env = environment();
  await using mcp = localMcp();
  await upsertExternalMcpServer(env, {
    ...http, url: mcp.url, allowed_tools: ['fail', 'write', 'lookup'],
    context_tools: [{ name: 'fail' }, { name: 'write' }, { name: 'lookup', query_arg: 'value', arguments: { tag: 'tag' } }],
  });
  for (const name of ['search_files', 'write']) {
    await expect(callExternalMcpReadOnlyTool(env, 'local', name, {})).rejects.toThrow('not allowed');
  }
  expect(await searchExternalMcpContext(env, 'term', { limit: 0 })).toEqual([]);
  const context = await searchExternalMcpContext(env, 'term', { limit: 1 });
  expect(context).toHaveLength(1);
  expect(context[0]?.structured).toEqual({ value: 'term', tag: 'tag' });
});

test('live stdio discovery and execution use a single connected client', async () => {
  using env = environment();
  const config = await upsertExternalMcpServer(env, {
    ...http, transport: 'stdio', command: process.execPath, args: [join(import.meta.dir, 'mcp-server.ts')],
    env: { TEST_VALUE: 'private' },
  });
  expect(config.env_keys).toEqual(['TEST_VALUE']);
  expect(JSON.stringify(config)).not.toContain('private');
  const result = await callExternalMcpReadOnlyTool(env, config.id, 'search_files', { q: 'stdio' });
  expect(result.content).toEqual([{ type: 'text', text: 'stdio' }]);
});

test('stateful HTTP sessions are explicitly released even when the tool is missing', async () => {
  using env = environment();
  const app = new McpServer({ name: 'session-test', version: '1' });
  app.registerTool('ping', { annotations: { readOnlyHint: true } }, () => ({ content: [] }));
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => 'session' });
  await app.connect(transport);
  const closed: (string | null)[] = [];
  using server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      if (req.method === 'DELETE') closed.push(req.headers.get('mcp-session-id'));
      return transport.handleRequest(req);
    },
  });
  try {
    await upsertExternalMcpServer(env, { ...http, url: server.url.href });
    await expect(callExternalMcpReadOnlyTool(env, 'local', 'absent', {})).rejects.toThrow('not found');
    expect(closed).toEqual(['session']);
  } finally {
    await app.close();
  }
});

test('command edits clear inherited arguments, environment and context credentials', async () => {
  using env = environment();
  const server = await upsertExternalMcpServer(env, {
    ...http, transport: 'stdio', command: 'one', cwd: '/private', args: ['secret'],
    env: { TOKEN: 'secret' }, context_tools: [{ name: 'lookup', arguments: { key: 'secret' } }],
  });
  expect(JSON.stringify(server)).not.toContain('secret');
  await upsertExternalMcpServer(env, { id: server.id, command: 'two' });
  const moved = await getExternalMcpServer(env, server.id);
  expect(JSON.stringify(moved)).not.toContain('secret');
  expect(moved?.cwd).toBeUndefined();
  expect(moved?.enabled).toBe(false);
});

test('server edits snapshot the submitted destination and reject conflicting stored identities', async () => {
  using env = environment();
  const config = { ...http, url: 'https://original.example', headers: { token: 'before' } };
  const pending = upsertExternalMcpServer(env, config);
  config.url = 'https://other.example';
  config.headers.token = 'after';
  expect((await pending).url).toBe('https://original.example');
  const stored = await getExternalMcpServer(env, 'local');
  expect(stored?.headers?.token).toBe('before');
  const file = join(env.dataDir, 'mcp-servers.json');
  const invalid = JSON.stringify({ servers: [stored, { ...stored, enabled: false }] });
  await Bun.write(file, invalid);
  await expect(listExternalMcpServers(env)).rejects.toThrow('Duplicate MCP server id');
  await expect(deleteExternalMcpServer(env, 'local')).rejects.toThrow('Duplicate MCP server id');
  expect(await Bun.file(file).text()).toBe(invalid);
});

test('disabling a server during discovery prevents sending tool arguments', async () => {
  using env = environment();
  await using mcp = localMcp(async request => {
    if (request.headers.get('mcp-method') === 'tools/list') {
      await upsertExternalMcpServer(env, { id: 'local', enabled: false });
    }
  });
  await upsertExternalMcpServer(env, { ...http, url: mcp.url });
  await expect(callExternalMcpReadOnlyTool(env, 'local', 'search_files', { q: 'private' })).rejects.toThrow('disabled');
  expect(mcp.requests.some(req => req.headers.get('mcp-method') === 'tools/call')).toBe(false);
});

test('a context search skips servers removed while waiting for an earlier response', async () => {
  using env = environment();
  await using first = localMcp(async request => {
    if (request.headers.get('mcp-method') === 'tools/call') await deleteExternalMcpServer(env, 'second');
  });
  await using second = localMcp();
  await upsertExternalMcpServer(env, { ...http, url: first.url });
  await upsertExternalMcpServer(env, { ...http, url: second.url, id: 'second', name: 'Second' });
  expect(await searchExternalMcpContext(env, 'private')).toHaveLength(1);
  expect(second.requests).toHaveLength(0);
});

test('HTTP redirects cannot forward configured headers or call arguments', async () => {
  using env = environment();
  await using target = localMcp();
  using redirect = Bun.serve({
    hostname: '127.0.0.1', port: 0, fetch: () => Response.redirect(target.url, 307),
  });
  await upsertExternalMcpServer(env, { ...http, url: redirect.url.href, headers: { 'x-key': 'private' } });
  await expect(callExternalMcpReadOnlyTool(env, 'local', 'search_files', { q: 'private' })).rejects.toThrow();
  expect(target.requests).toHaveLength(0);
});

test.each(['tools/list', 'tools/call'])('a stalled %s times out without suppressing the next context source', async method => {
  using env = environment();
  await using slow = localMcp(async request => {
    if (request.headers.get('mcp-method') === method) await Bun.sleep(600);
  });
  await using fast = localMcp();
  await upsertExternalMcpServer(env, { ...http, url: slow.url, timeout_ms: 150 });
  await upsertExternalMcpServer(env, { ...http, id: 'fast', name: 'Next', url: fast.url });
  const result = await searchExternalMcpContext(env, 'term', { limit: 1 });
  expect(slow.requests.some(req => req.headers.get('mcp-method') === method)).toBe(true);
  expect(result.map(r => r.server_id)).toEqual(['fast']);
});

function withCatalog(first: unknown[], second: unknown[]) {
  return localMcp(async request => {
    if (request.headers.get('mcp-method') !== 'tools/list') return;
    const body: unknown = await request.json();
    if (!body || typeof body !== 'object' || !('id' in body)) throw new Error('Expected an MCP request ID');
    const params = 'params' in body ? body.params : undefined;
    const hasCursor = params && typeof params === 'object' && 'cursor' in params && params.cursor === 'next';
    const tools = hasCursor ? second : first;
    const nextCursor = hasCursor ? undefined : 'next';
    return Response.json({
      jsonrpc: '2.0', id: body.id, result: { tools, nextCursor, resultType: 'complete', ttlMs: 0, cacheScope: 'private' },
    });
  });
}

const searchTool = {
  name: 'search_files', annotations: { readOnlyHint: true },
  inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
};

test('conflicting tool metadata across discovery pages blocks invocation and context retrieval', async () => {
  using env = environment();
  await using mcp = withCatalog([searchTool], [{ ...searchTool, annotations: { readOnlyHint: false } }]);
  await upsertExternalMcpServer(env, { ...http, url: mcp.url });
  await expect(listExternalMcpTools(env, http.id)).rejects.toThrow('Duplicate MCP tool');
  await expect(callExternalMcpReadOnlyTool(env, http.id, 'search_files', { q: 'private' })).rejects.toThrow('Duplicate MCP tool');
  expect(await searchExternalMcpContext(env, 'private')).toEqual([]);
  expect(mcp.requests.some(req => req.headers.get('mcp-method') === 'tools/call')).toBe(false);
});

test('automatic context selection skips incompatible inputs without using up the candidate limit', async () => {
  using env = environment();
  await using mcp = withCatalog([
    { ...searchTool, name: 'search_team', inputSchema: { ...searchTool.inputSchema, required: ['q', 'team'] } },
    { ...searchTool, name: 'get_number', inputSchema: { type: 'object', properties: { q: { type: 'integer' } } } },
  ], [searchTool]);
  await upsertExternalMcpServer(env, { ...http, url: mcp.url });
  const context = await searchExternalMcpContext(env, 'test');
  expect(context.map(item => item.text)).toEqual(['test']);
  expect(mcp.requests.filter(req => req.headers.get('mcp-method') === 'tools/call')).toHaveLength(1);
});

test('the host can protect the entire MCP document with safe migration and no plaintext fallback', async () => {
  using env = environment();
  await using mcp = localMcp();
  const store = Bun.file(join(env.dataDir, 'mcp-servers.json'));
  await upsertExternalMcpServer(env, { ...http, url: mcp.url, headers: { Authorization: 'private' } });
  expect(await store.text()).toContain('private');

  // A stand-in for a host vault, deliberately outside the connector's data directory.
  const vault = new Map<string, string>();
  const protectedEnv = {
    ...env,
    externalMcpStorage: {
      seal: async (json: string) => {
        const id = crypto.randomUUID();
        vault.set(id, json);
        return id;
      },
      open: async (id: string) => {
        const json = vault.get(id);
        if (!json) throw new Error('Vault unavailable');
        return json;
      },
    },
  };
  expect(await listExternalMcpServers(protectedEnv)).toHaveLength(1);
  expect(await store.text()).not.toContain('private');
  expect((await getExternalMcpServer(protectedEnv, http.id))?.headers?.Authorization).toBe('private');
  await upsertExternalMcpServer(protectedEnv, { ...http, id: 'process', transport: 'stdio', command: 'test', env: { KEY: 'private' } });
  expect(await store.text()).not.toContain('private');
  expect((await getExternalMcpServer(protectedEnv, 'process'))?.env?.KEY).toBe('private');
  expect((await listExternalMcpTools(protectedEnv, http.id)).tools.length).toBeGreaterThan(0);
  await deleteExternalMcpServer(protectedEnv, 'process');
  expect(await store.text()).not.toContain('private');

  const saved = await store.text();
  await expect(upsertExternalMcpServer(env, { ...http, url: mcp.url })).rejects.toThrow();
  await expect(deleteExternalMcpServer({
    ...protectedEnv, externalMcpStorage: { ...protectedEnv.externalMcpStorage, seal: async () => { throw new Error('Locked'); } },
  }, http.id)).rejects.toThrow();
  vault.clear();
  await expect(upsertExternalMcpServer(protectedEnv, { ...http, url: mcp.url })).rejects.toThrow();
  expect(await store.text()).toBe(saved);
});
