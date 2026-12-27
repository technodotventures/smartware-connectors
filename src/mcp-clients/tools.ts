import type { CallToolResult } from '@modelcontextprotocol/client';
import { type ConnectorEnv, snapshotEnv } from '../config.js';
import { getFreshAccessToken, prepareAccessToken } from '../connections/oauth-refresh.js';
import { httpTransport, type ToolOperation, withMcpTools } from '../mcp/client.js';
import { ensureContainerRunning, trackCall } from './docker-runtime.js';
import { getMcpProvider, listMcpProviders } from './registry.js';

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

export class McpToolNotFoundError extends Error {
  constructor(readonly providerId: string, readonly toolName: string) {
    super(`Tool "${toolName}" is not exposed by the ${providerId} MCP server.`);
    this.name = 'McpToolNotFoundError';
  }
}

export class McpToolExecutionError extends Error {
  constructor(readonly providerId: string, readonly toolName: string, message: string) {
    super(`Tool ${providerId}/${toolName} reported an error: ${message}`);
    this.name = 'McpToolExecutionError';
  }
}

async function withTools<T>(
  env: ConnectorEnv,
  providerId: string,
  fn: ToolOperation<T>,
): Promise<T> {
  env = snapshotEnv(env);
  if (!env.mcpClientEnabled) {
    throw new McpClientError('MCP client backend is disabled (set mcpClientEnabled=true)');
  }
  const providers = listMcpProviders();
  const index = providers.findIndex(provider => provider.id === providerId);
  const provider = providers[index];
  if (!provider) {
    throw new McpClientError(`No MCP provider registered for id: ${providerId}`);
  }

  // Image pulls can take minutes. Never carry an in-flight call over to a new account.
  using pending = trackCall(env, providerId);
  function checkProvider() {
    pending.check();
    if (getMcpProvider(providerId) !== provider) throw new McpClientError('MCP provider changed');
  }
  const requestToken = await prepareAccessToken(env, providerId);
  checkProvider();
  const url = await ensureContainerRunning(env, provider, index);
  const accessToken = await requestToken();
  checkProvider();
  const authDataB64 = Buffer.from(JSON.stringify({ access_token: accessToken })).toString('base64');

  return await withMcpTools(httpTransport(url, { 'x-auth-data': authDataB64 }), async () => {
    if (await getFreshAccessToken(env, providerId) !== accessToken) {
      throw new McpClientError('MCP credentials changed during discovery');
    }
    checkProvider();
  }, fn);
}

export async function listMcpTools(env: ConnectorEnv, providerId: string): Promise<McpToolSummary[]> {
  return withTools(env, providerId, tools => Array.from(tools.values(), ({ name, description, inputSchema }) => ({
    name, description, inputSchema,
  })));
}

export async function callMcpTool(
  env: ConnectorEnv,
  providerId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<McpCallResult> {
  args = structuredClone(args);
  return withTools(env, providerId, async (tools, call) => {
    if (!tools.has(toolName)) throw new McpToolNotFoundError(providerId, toolName);
    const result = await call({ name: toolName, arguments: args });
    if (result.isError) {
      const text = result.content.find(block => block.type === 'text')?.text;
      throw new McpToolExecutionError(providerId, toolName, text ?? 'unknown error');
    }
    return { content: result.content, structuredContent: result.structuredContent, isError: false };
  });
}
