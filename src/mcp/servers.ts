import { validateHeaderName, validateHeaderValue } from 'node:http';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { type ConnectorEnv, httpEndpoint } from '../config.js';
import { isRecord, readPrivateJson, serializePrivateJson, withFileLock, writePrivateJson } from '../private-json.js';

export const DEFAULT_TIMEOUT_MS = 10_000;

const name = z.string().trim().min(1);
const processString = z.string().refine(value => !value.includes('\0'), 'Unexpected null byte');
// Zod silently drops __proto__ from records. Reject it before it can erase a saved setting.
const dictionary = z.unknown().refine(
  value => !isRecord(value) || !Object.hasOwn(value, '__proto__'), 'Unsupported dictionary key __proto__',
);
const headers = dictionary.pipe(z.record(z.string(), z.string())).refine(values => {
  const names = new Set<string>();
  try {
    for (const [key, value] of Object.entries(values)) {
      validateHeaderName(key);
      validateHeaderValue(key, value);
      names.add(key.toLowerCase());
    }
  } catch {
    return false;
  }
  return names.size === Object.keys(values).length;
}, 'Invalid or duplicate HTTP header');
const contextTool = z.object({
  name,
  query_arg: name.optional(),
  arguments: dictionary.pipe(z.record(z.string(), z.unknown())).optional(),
});
const common = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_.:-]{1,80}$/),
  name,
  enabled: z.boolean(),
  allowed_tools: z.array(name).optional(),
  context_tools: z.array(contextTool).optional(),
  timeout_ms: z.int().positive().max(2_147_483_647).optional(),
  created_at: name,
  updated_at: name,
});
const http = common.extend({
  transport: z.literal('http'),
  url: z.string().trim().refine(httpEndpoint, 'Expected an HTTP URL without credentials or a fragment'),
  headers: headers.optional(),
});
const stdio = common.extend({
  transport: z.literal('stdio'),
  command: name.pipe(processString),
  args: z.array(processString).optional(),
  cwd: name.pipe(processString).optional(),
  env: dictionary.pipe(z.record(processString.min(1).refine(key => !key.includes('=')), processString)).optional(),
});
const server = z.discriminatedUnion('transport', [http, stdio]);
const store = z.object({
  servers: z.array(server).refine(
    servers => new Set(servers.map(s => s.id)).size === servers.length,
    'Duplicate MCP server id',
  ),
});

export type ExternalMcpServerConfig =
  | (z.infer<typeof http> & { command?: never; cwd?: never; args?: never; env?: never })
  | (z.infer<typeof stdio> & { url?: never; headers?: never });
export type ExternalMcpTransport = ExternalMcpServerConfig['transport'];
export type ExternalMcpContextTool = z.infer<typeof contextTool>;

export interface PublicExternalMcpServerConfig extends Omit<ExternalMcpServerConfig, 'env' | 'headers' | 'args' | 'context_tools'> {
  context_tools?: Omit<ExternalMcpContextTool, 'arguments'>[];
  env_keys: string[];
  header_keys: string[];
}

function storePath(env: ConnectorEnv): string {
  return resolve(env.dataDir, 'mcp-servers.json');
}

type Storage = ConnectorEnv['externalMcpStorage'];

async function saveServers(file: string, document: object, storage: Storage): Promise<void> {
  if (!storage) return writePrivateJson(file, document);
  const sealed = await storage.seal(serializePrivateJson(document));
  if (typeof sealed !== 'string' || !sealed) throw new Error('Invalid protected MCP document');
  await writePrivateJson(file, { sealed_servers: sealed });
}

async function loadServers(file: string, storage: Storage): Promise<ExternalMcpServerConfig[]> {
  const parsed = await readPrivateJson(file);
  if (!parsed) return [];
  const { data } = parsed;
  if (Object.hasOwn(data, 'sealed_servers')) {
    const sealed = data.sealed_servers;
    if (!storage || typeof sealed !== 'string' || !sealed) throw new Error('Protected MCP store unavailable');
    const opened = await storage.open(sealed);
    try {
      return store.parse(JSON.parse(opened)).servers;
    } catch {
      // JSON and schema errors can include credential values.
      throw new Error('Invalid protected MCP document');
    }
  }
  const { servers } = store.parse(data);
  if (storage) await saveServers(file, data, storage);
  return servers;
}

export function readServers(env: ConnectorEnv): Promise<ExternalMcpServerConfig[]> {
  const file = storePath(env);
  const storage = env.externalMcpStorage;
  return withFileLock(file, () => loadServers(file, storage));
}

export function publicServer(config: ExternalMcpServerConfig): PublicExternalMcpServerConfig {
  const { env, headers, args: _args, context_tools, ...rest } = config;
  if (rest.transport === 'http') rest.url = rest.url.replace(/\?.*$/s, '');
  return {
    ...rest,
    context_tools: context_tools?.map(({ name, query_arg }) => ({ name, query_arg })),
    env_keys: Object.keys(env ?? {}),
    header_keys: Object.keys(headers ?? {}),
  };
}

export async function listExternalMcpServers(env: ConnectorEnv): Promise<PublicExternalMcpServerConfig[]> {
  return (await readServers(env)).map(publicServer);
}

export async function getExternalMcpServer(env: ConnectorEnv, id: string): Promise<ExternalMcpServerConfig | null> {
  return (await readServers(env)).find(s => s.id === id) ?? null;
}

export async function upsertExternalMcpServer(
  env: ConnectorEnv,
  input: Partial<ExternalMcpServerConfig>,
): Promise<PublicExternalMcpServerConfig> {
  const file = storePath(env);
  const storage = env.externalMcpStorage;
  const patch = structuredClone(input);
  for (const key of Object.keys(patch) as (keyof ExternalMcpServerConfig)[]) {
    if (patch[key] === undefined) delete patch[key];
  }
  return withFileLock(file, async () => {
    const servers = await loadServers(file, storage);
    const existing = servers.find(s => s.id === patch.id);
    const now = new Date().toISOString();
    const next: ExternalMcpServerConfig = server.parse({
      enabled: false,
      timeout_ms: DEFAULT_TIMEOUT_MS,
      ...existing,
      ...patch,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    });
    // Credentials and tool permissions belong to a destination, not just its id.
    if (existing && (
      existing.transport !== next.transport || existing.url !== next.url ||
      existing.command !== next.command || existing.cwd !== next.cwd ||
      !isDeepStrictEqual(existing.args, next.args)
    )) {
      if (patch.headers === undefined) delete next.headers;
      if (patch.env === undefined) delete next.env;
      if (patch.allowed_tools === undefined) delete next.allowed_tools;
      if (patch.context_tools === undefined) delete next.context_tools;
      if (existing.command !== next.command || existing.cwd !== next.cwd) {
        if (patch.args === undefined) delete next.args;
        if (patch.cwd === undefined) delete next.cwd;
      }
      next.enabled = patch.enabled === true;
    }
    const updated = [...servers.filter(s => s.id !== next.id), next].sort((a, b) => a.name.localeCompare(b.name));
    await saveServers(file, { servers: updated }, storage);
    return publicServer(next);
  });
}

export async function deleteExternalMcpServer(env: ConnectorEnv, id: string): Promise<boolean> {
  const file = storePath(env);
  const storage = env.externalMcpStorage;
  return withFileLock(file, async () => {
    const servers = await loadServers(file, storage);
    const next = servers.filter(s => s.id !== id);
    if (servers.length === next.length) return false;
    await saveServers(file, { servers: next }, storage);
    return true;
  });
}
