import { Client, StreamableHTTPClientTransport, type Tool, type Transport } from '@modelcontextprotocol/client';

import metadata from '../../package.json' with { type: 'json' };

export function httpTransport(url: string, headers?: Record<string, string>) {
  return new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers, redirect: 'error' },
    fetch(input, init) {
      if (init?.method !== 'DELETE') return fetch(input, init);
      const timeout = AbortSignal.timeout(2_000);
      const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      return fetch(input, { ...init, signal });
    },
  });
}

export type ToolCatalog = ReadonlyMap<string, Tool>;
export type ToolOperation<T> = (tools: ToolCatalog, call: Client['callTool']) => Promise<T> | T;

export async function withMcpTools<T>(
  transport: Transport,
  beforeCall: () => Promise<unknown>,
  run: ToolOperation<T>,
  timeout?: number,
): Promise<T> {
  const connectTimeout = timeout ?? 30_000;
  const client = new Client(
    { name: 'smartware-connectors', version: metadata.version },
    { versionNegotiation: { mode: 'auto', probe: { timeoutMs: connectTimeout } } },
  );
  try {
    await client.connect(transport, { timeout: connectTimeout });
    const { tools } = await client.listTools(undefined, { timeout });
    const catalog = new Map(tools.map(tool => [tool.name, tool]));
    if (catalog.size !== tools.length) throw new Error('Duplicate MCP tool names in discovery');
    return await run(catalog, async params => {
      await beforeCall();
      return client.callTool(params, { timeout });
    });
  } finally {
    if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
      // Failure to end the remote session must not turn a completed tool call into a retry.
      await transport.terminateSession().catch(() => undefined);
    }
    await client.close();
  }
}
