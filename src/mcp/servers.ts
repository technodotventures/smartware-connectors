import { validateHeaderName, validateHeaderValue } from 'node:http';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { ConnectorEnv } from '../config.js';
import { readPrivateJson, withFileLock, writePrivateJson } from '../private-json.js';

export const DEFAULT_TIMEOUT_MS = 10_000;

const name = z.string().trim().min(1);
const processString = z.string().refine(value => !value.includes('\0'), 'Unexpected null byte');
const headers = z.record(z.string(), z.string()).refine(values => {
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
  arguments: z.record(z.string(), z.unknown()).optional(),
});
const server = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_.:-]{1,80}$/),
  name,
  enabled: z.boolean(),
  transport: z.enum(['stdio', 'http']),
  command: name.pipe(processString).optional(),
  args: z.array(processString).optional(),
  cwd: name.pipe(processString).optional(),
  env: z.record(processString.min(1).refine(key => !key.includes('=')), processString).optional(),
  url: z.string().trim().refine(value => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.href.includes('#');
  }, 'Use headers for credentials and omit URL fragments').optional(),
  headers: headers.optional(),
  allowed_tools: z.array(name).optional(),
  context_tools: z.array(contextTool).optional(),
  timeout_ms: z.int().positive().max(2_147_483_647).optional(),
  created_at: name,
  updated_at: name,
}).refine(s => s.transport === 'http' ? s.url : s.command, 'MCP server requires an HTTP URL or stdio command');
const store = z.object({
  servers: z.array(server).refine(
    servers => new Set(servers.map(s => s.id)).size === servers.length,
    'Duplicate MCP server id',
  ),
});

export type ExternalMcpServerConfig = z.infer<typeof server>;
export type ExternalMcpTransport = ExternalMcpServerConfig['transport'];
export type ExternalMcpContextTool = z.infer<typeof contextTool>;

export interface PublicExternalMcpServerConfig extends Omit<ExternalMcpServerConfig, 'env' | 'headers' | 'args' | 'context_tools'> {
  context_tools?: Omit<ExternalMcpContextTool, 'arguments'>[];
  env_keys: string[];
  header_keys: string[];
}

function storePath(env: ConnectorEnv): string {
  return join(env.dataDir, 'mcp-servers.json');
}

async function loadServers(file: string): Promise<ExternalMcpServerConfig[]> {
  const parsed = await readPrivateJson(file);
  return parsed ? store.parse(parsed).servers : [];
}

export function readServers(env: ConnectorEnv): Promise<ExternalMcpServerConfig[]> {
  return loadServers(storePath(env));
}

export function publicServer(config: ExternalMcpServerConfig): PublicExternalMcpServerConfig {
  const { env, headers, args: _args, context_tools, ...rest } = config;
  if (rest.url) rest.url = rest.url.split('?')[0];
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
  const patch = structuredClone(input);
  for (const key of Object.keys(patch) as (keyof ExternalMcpServerConfig)[]) {
    if (patch[key] === undefined) delete patch[key];
  }
  return withFileLock(file, async () => {
    const servers = await loadServers(file);
    const existing = servers.find(s => s.id === patch.id);
    const now = new Date().toISOString();
    const next = server.parse({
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
    if (next.transport === 'http') {
      delete next.command;
      delete next.args;
      delete next.cwd;
      delete next.env;
    } else {
      delete next.url;
      delete next.headers;
    }
    const updated = [...servers.filter(s => s.id !== next.id), next].sort((a, b) => a.name.localeCompare(b.name));
    await writePrivateJson(file, { servers: updated });
    return publicServer(next);
  });
}

export async function deleteExternalMcpServer(env: ConnectorEnv, id: string): Promise<boolean> {
  const file = storePath(env);
  return withFileLock(file, async () => {
    const servers = await loadServers(file);
    const next = servers.filter(s => s.id !== id);
    if (servers.length === next.length) return false;
    await writePrivateJson(file, { servers: next });
    return true;
  });
}
