import type { CallToolResult, Client, Tool } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { isDeepStrictEqual } from 'node:util';
import { type ConnectorEnv, snapshotEnv } from '../config.js';
import { httpTransport, type ToolCatalog, withMcpTools } from './client.js';
import {
  DEFAULT_TIMEOUT_MS,
  type ExternalMcpContextTool,
  type ExternalMcpServerConfig,
  type PublicExternalMcpServerConfig,
  getExternalMcpServer,
  publicServer,
  readServers,
} from './servers.js';

export {
  type ExternalMcpTransport, type ExternalMcpContextTool, type ExternalMcpServerConfig,
  type PublicExternalMcpServerConfig, listExternalMcpServers, getExternalMcpServer,
  upsertExternalMcpServer, deleteExternalMcpServer,
} from './servers.js';

export interface ExternalMcpContextResult {
  server_id: string;
  server_name: string;
  tool_name: string;
  title: string;
  text: string;
  structured?: unknown;
  is_error?: boolean;
}

function allowed(config: ExternalMcpServerConfig, tool: Tool): boolean {
  if (tool.annotations?.readOnlyHint === false || tool.annotations?.destructiveHint) return false;
  if (config.allowed_tools?.length) return config.allowed_tools.includes(tool.name);
  return tool.annotations?.readOnlyHint === true;
}

async function requireServer(env: ConnectorEnv, id: string, expected?: ExternalMcpServerConfig) {
  const config = await getExternalMcpServer(env, id);
  if (!config) throw new Error('MCP server not found');
  if (!config.enabled) throw new Error('MCP server is disabled');
  if (expected && !isDeepStrictEqual(config, expected)) throw new Error('MCP server configuration changed');
  return config;
}

async function withTools<T>(
  env: ConnectorEnv,
  id: string,
  run: (config: ExternalMcpServerConfig, tools: ToolCatalog, call: Client['callTool']) => Promise<T> | T,
  expected?: ExternalMcpServerConfig,
): Promise<T> {
  if (!env.mcpClientEnabled) throw new Error('MCP client backend is disabled');
  env = snapshotEnv(env);
  const config = await requireServer(env, id, expected);
  const timeout = config.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  const transport = config.transport === 'stdio'
    ? new StdioClientTransport({
        command: config.command, args: config.args, cwd: config.cwd, env: config.env, stderr: 'ignore',
      })
    : httpTransport(config.url, config.headers);
  return withMcpTools(transport, () => requireServer(env, id, config), (tools, call) => run(config, tools, call), timeout);
}

export async function listExternalMcpTools(env: ConnectorEnv, serverId: string): Promise<{
  server: PublicExternalMcpServerConfig;
  tools: Array<Tool & { read_only_allowed: boolean }>;
}> {
  return withTools(env, serverId, (config, tools) => ({
    server: publicServer(config),
    tools: Array.from(tools.values(), tool => ({ ...tool, read_only_allowed: allowed(config, tool) })),
  }));
}

export async function callExternalMcpReadOnlyTool(
  env: ConnectorEnv,
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  args = structuredClone(args);
  return withTools(env, serverId, (config, tools, call) => {
    const tool = tools.get(toolName);
    if (!tool) throw new Error('MCP tool not found');
    if (!allowed(config, tool)) throw new Error('MCP tool is not allowed for read-only access');
    return call({ name: toolName, arguments: args });
  });
}

function inferQueryArg({ inputSchema }: Tool, args: Record<string, unknown> = {}) {
  const { properties = {}, required = [] } = inputSchema;
  return ['query', 'q', 'search', 'term', 'text'].find(key => {
    if (!Object.hasOwn(properties, key) || required.some(name => name !== key && !Object.hasOwn(args, name))) return false;
    const schema = properties[key];
    if (schema === false) return false;
    if (!schema || typeof schema !== 'object' || !('type' in schema)) return true;
    return schema.type === 'string' || (Array.isArray(schema.type) && schema.type.includes('string'));
  });
}

function contextTools(config: ExternalMcpServerConfig, tools: ToolCatalog): ExternalMcpContextTool[] {
  if (config.context_tools?.length) return config.context_tools;
  const candidates: ExternalMcpContextTool[] = [];
  for (const tool of tools.values()) {
    if (!allowed(config, tool)) continue;
    const text = `${tool.name} ${tool.description ?? ''}`.replaceAll('_', ' ');
    if (!/\b(search|query|find|lookup|list|read|get)\b/i.test(text)) continue;
    const queryArg = inferQueryArg(tool);
    if (queryArg) candidates.push({ name: tool.name, query_arg: queryArg });
    if (candidates.length === 2) break;
  }
  return candidates;
}

function stringifyToolResult(result: CallToolResult): string {
  const blocks = result.content.map(block => {
    if (block.type === 'text') return block.text;
    if (block.type === 'resource' && 'text' in block.resource) return block.resource.text;
    if (block.type === 'resource_link') return `${block.name}: ${block.uri}`;
    return '';
  }).filter(text => text.trim());
  return blocks.join('\n\n') || JSON.stringify(result.structuredContent) || '';
}

export async function searchExternalMcpContext(
  env: ConnectorEnv,
  query: string,
  options: { limit?: number } = {},
): Promise<ExternalMcpContextResult[]> {
  const results: ExternalMcpContextResult[] = [];
  const limit = Math.trunc(options.limit ?? 4);
  if (!env.mcpClientEnabled || !Number.isFinite(limit) || limit < 1 || !query.trim()) return results;

  env = snapshotEnv(env);
  for (const server of await readServers(env)) {
    if (results.length >= limit) break;
    if (!server.enabled) continue;
    try {
      await withTools(env, server.id, async (config, tools, call) => {
        for (const selected of contextTools(config, tools)) {
          if (results.length >= limit) break;
          const tool = tools.get(selected.name);
          if (!tool || !allowed(config, tool)) continue;
          const arg = selected.query_arg ?? inferQueryArg(tool, selected.arguments) ?? 'query';
          const result = await call({ name: tool.name, arguments: { ...selected.arguments, [arg]: query } })
            .catch(() => undefined);
          if (!result || result.isError) continue;
          const text = stringifyToolResult(result).slice(0, 4000).toWellFormed();
          if (!text.trim()) continue;
          results.push({
            server_id: config.id,
            server_name: config.name,
            tool_name: tool.name,
            title: tool.title ?? tool.annotations?.title ?? tool.name,
            text,
            structured: result.structuredContent,
            is_error: result.isError,
          });
        }
      }, server);
    } catch {
      // A failed server must not prevent searching the remaining sources.
      continue;
    }
  }
  return results;
}
