import type { Client, CallToolResult } from '@modelcontextprotocol/client';

import type { ConnectorEnv } from '../config.js';
import { getFreshAccessToken } from '../connections/oauth-refresh.js';
import { httpTransport, withMcpClient } from '../mcp/client.js';
import { ensureContainerRunning } from './docker-runtime.js';
import { listMcpProviders } from './registry.js';

export interface McpToolSummary {
  name: string;
  description: string | undefined;
  inputSchema: Record<string, unknown>;
}

export interface McpCallResult {
  content: CallToolResult['content'];
  structuredContent?: unknown;
  isError: false;
}

export class McpClientError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'McpClientError';
  }
}

/** Caller asked for a tool the server doesn't expose. Maps to HTTP 404. */
export class McpToolNotFoundError extends Error {
  constructor(readonly providerId: string, readonly toolName: string) {
    super(`Tool "${toolName}" is not exposed by the ${providerId} MCP server.`);
    this.name = 'McpToolNotFoundError';
  }
}

/** Server reported isError=true (typically arg-validation or provider API failure). Maps to HTTP 422. */
export class McpToolExecutionError extends Error {
  constructor(readonly providerId: string, readonly toolName: string, message: string) {
    super(`Tool ${providerId}/${toolName} reported an error: ${message}`);
    this.name = 'McpToolExecutionError';
  }
}

async function withClient<T>(
  env: ConnectorEnv,
  providerId: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  if (!env.mcpClientEnabled) {
    throw new McpClientError('MCP client backend is disabled (set mcpClientEnabled=true)');
  }
  const providers = listMcpProviders();
  const index = providers.findIndex(provider => provider.id === providerId);
  const provider = providers[index];
  if (!provider) {
    throw new McpClientError(`No MCP provider registered for id: ${providerId}`);
  }

  const accessToken = await getFreshAccessToken(env, provider.id);
  const url = await ensureContainerRunning(env, provider, index);
  const authDataB64 = Buffer.from(JSON.stringify({ access_token: accessToken })).toString('base64');

  return withMcpClient(httpTransport(url, { 'x-auth-data': authDataB64 }), 30_000, fn);
}

export async function listMcpTools(env: ConnectorEnv, providerId: string): Promise<McpToolSummary[]> {
  return withClient(env, providerId, async client => {
    const resp = await client.listTools();
    return resp.tools.map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
  });
}

export async function callMcpTool(
  env: ConnectorEnv,
  providerId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<McpCallResult> {
  return withClient(env, providerId, async client => {
    const { tools } = await client.listTools();
    if (!tools.some(tool => tool.name === toolName)) throw new McpToolNotFoundError(providerId, toolName);
    const result = await client.callTool({ name: toolName, arguments: args });
    if (result.isError) {
      const text = result.content.find(block => block.type === 'text')?.text;
      throw new McpToolExecutionError(providerId, toolName, text ?? 'unknown error');
    }
    return { content: result.content, structuredContent: result.structuredContent, isError: false };
  });
}
