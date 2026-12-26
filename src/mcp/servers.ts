import { join } from 'node:path';
import { z } from 'zod';
import type { ConnectorEnv } from '../config.js';
import { readPrivateJson, withFileLock, writePrivateJson } from '../private-json.js';

const name = z.string().trim().min(1);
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
  command: name.optional(),
  args: z.array(z.string()).optional(),
  cwd: name.optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().trim().refine(value => {
    const url = URL.parse(value);
    return url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
  }, 'Use headers for credentials and omit URL fragments').optional(),
  headers: z.record(z.string(), z.string()).optional(),
  allowed_tools: z.array(name).optional(),
  context_tools: z.array(contextTool).optional(),
  timeout_ms: z.int().positive().max(2_147_483_647).optional(),
  created_at: name,
  updated_at: name,
}).refine(s => s.transport === 'http' ? s.url : s.command, 'MCP server requires an HTTP URL or stdio command');
const store = z.object({ servers: z.array(server) });

export type ExternalMcpServerConfig = z.infer<typeof server>;
export type ExternalMcpTransport = ExternalMcpServerConfig['transport'];
export type ExternalMcpContextTool = z.infer<typeof contextTool>;

export interface PublicExternalMcpServerConfig extends Omit<ExternalMcpServerConfig, 'env' | 'headers'> {
  env_keys: string[];
  header_keys: string[];
}

function storePath(env: ConnectorEnv): string {
  return join(env.dataDir, 'mcp-servers.json');
}

export async function readServers(env: ConnectorEnv): Promise<ExternalMcpServerConfig[]> {
  const parsed = await readPrivateJson(storePath(env));
  return parsed ? store.parse(parsed).servers : [];
}

export function publicServer(config: ExternalMcpServerConfig): PublicExternalMcpServerConfig {
  const { env, headers, ...rest } = config;
  if (rest.url) rest.url = rest.url.split('?')[0];
  return {
    ...rest,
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
  return withFileLock(file, async () => {
    const servers = await readServers(env);
    const existing = servers.find(s => s.id === input.id);
    const now = new Date().toISOString();
    const next = server.parse({
      enabled: false,
      timeout_ms: 10_000,
      ...existing,
      ...input,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    });
    // Credentials and tool permissions belong to a destination, not just its id.
    if (existing && (
      existing.transport !== next.transport || existing.url !== next.url ||
      existing.command !== next.command || existing.cwd !== next.cwd ||
      JSON.stringify(existing.args) !== JSON.stringify(next.args)
    )) {
      next.headers = input.headers;
      next.env = input.env;
      next.allowed_tools = input.allowed_tools;
      next.context_tools = input.context_tools;
      next.enabled = input.enabled ?? false;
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
    const servers = await readServers(env);
    const next = servers.filter(s => s.id !== id);
    if (servers.length === next.length) return false;
    await writePrivateJson(file, { servers: next });
    return true;
  });
}
