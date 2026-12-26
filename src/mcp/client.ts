import { Client, StreamableHTTPClientTransport, type Transport } from '@modelcontextprotocol/client';

import metadata from '../../package.json' with { type: 'json' };

export function httpTransport(url: string, headers?: Record<string, string>) {
  return new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers, redirect: 'error' } });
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
    await client.close();
  }
}
