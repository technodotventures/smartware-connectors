import { Client, StreamableHTTPClientTransport, type Transport } from '@modelcontextprotocol/client';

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

export async function withMcpClient<T>(
  transport: Transport,
  timeout: number,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client(
    { name: 'smartware-connectors', version: metadata.version },
    { versionNegotiation: { mode: 'auto', probe: { timeoutMs: timeout } } },
  );
  try {
    await client.connect(transport, { timeout });
    return await run(client);
  } finally {
    if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
      // Failure to end the remote session must not turn a completed tool call into a retry.
      await transport.terminateSession().catch(() => undefined);
    }
    await client.close();
  }
}
