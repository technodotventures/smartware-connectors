import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

function server() {
  const mcp = new McpServer({ name: 'local-test', version: '1' });
  mcp.registerTool('search_files', {
    inputSchema: z.object({ q: z.string() }),
    annotations: { readOnlyHint: true },
    title: 'Search files',
  }, ({ q }) => ({ content: [{ type: 'text', text: q }] }));
  mcp.registerTool('lookup', {
    inputSchema: z.object({ value: z.string(), tag: z.string() }),
  }, ({ value, tag }) => ({ content: [], structuredContent: { value, tag } }));
  mcp.registerTool('write', {
    annotations: { readOnlyHint: false }, inputSchema: z.object({}),
  }, () => ({ content: [{ type: 'text', text: 'wrote' }] }));
  mcp.registerTool('fail', {
    annotations: { readOnlyHint: true }, inputSchema: z.object({}),
  }, () => ({ content: [{ type: 'text', text: 'tool failed' }], isError: true }));
  return mcp;
}

export function localMcp(beforeRequest?: (request: Request) => Promise<Response | void>) {
  const handler = createMcpHandler(server);
  const requests: Request[] = [];
  const http = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      requests.push(request);
      return await beforeRequest?.(request) ?? handler.fetch(request);
    },
  });
  return {
    url: http.url.href,
    port: http.port!,
    requests,
    async [Symbol.asyncDispose]() {
      await http.stop(true);
      await handler.close();
    },
  };
}

if (import.meta.main) {
  if (process.argv[2] === 'http') {
    const handler = createMcpHandler(server);
    Bun.serve({ hostname: '0.0.0.0', port: 5000, fetch: req => handler.fetch(req) });
  } else {
    serveStdio(server);
  }
}
