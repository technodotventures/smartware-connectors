# @technodotventures/smartware-connectors

ESM connector library for [Smartware](https://github.com/technodotventures/Smartware) apps. It manages OAuth credentials, SQLite grants and audit records, Docker-backed MCP providers, and external MCP servers over stdio or Streamable HTTP.

## Install

```sh
bun add @technodotventures/smartware-connectors
```

The package includes its MCP v2 client. Pass an open SQLite database to the grant and audit functions. Bun apps can use `bun:sqlite`. Node.js 22+ apps can install `better-sqlite3`. Custom database adapters must support synchronous transactions and prepared statements with `get`, `all`, `iterate` and `run`.

## Grant access

This example runs locally with Bun. The host app authenticates each actor and decides who can approve requests.

```ts
import { Database } from 'bun:sqlite';
import {
  approveGrantRequest, checkConnectionGrant, createGrantRequest,
  ensureConnectorSchema, revokeConnectionGrant,
} from '@technodotventures/smartware-connectors';

using db = new Database(':memory:');
ensureConnectorSchema(db);
const request = createGrantRequest(db, {
  actor_id: 'reader',
  service_id: 'github',
  tool_pattern: 'search_*',
  requested_expires_at: Date.now() + 3_600_000,
});

const approval = approveGrantRequest(db, request.id, 'owner');
if (approval) {
  const grant = checkConnectionGrant(db, 'reader', 'github', 'search_issues');
  console.log(grant?.id);
  revokeConnectionGrant(db, approval.grant.id);
}
```

Use epoch milliseconds for expiry. Only `*` is a wildcard. The newest active matching grant wins. A missing or already resolved request returns `null` on approval or denial. The host must check the grant **before** calling a tool and use `recordMcpCall` to audit each attempt. Audit summaries store argument names or the payload type, omitting argument values.

Run `ensureConnectorSchema(db)` at startup, including for existing databases. It updates the audit index for recent calls by actor and service. Approval rejects a malformed stored expiry unless the reviewer supplies an explicit override.

## Connect a provider

```ts
import {
  type ConnectorEnv, getIntegration, listMcpTools, shutdownMcpClients, writeIntegrationConfig,
} from '@technodotventures/smartware-connectors';

const env: ConnectorEnv = {
  dataDir: './data',
  mcpClientEnabled: true,
  mcpDockerCommand: 'docker',
  mcpPortBase: 5100,
};

// Call after your app completes the OAuth flow.
export async function connectDrive(credentials: {
  client_id: string;
  client_secret: string;
  access_token: string;
  refresh_token: string;
  expires_at: number;
}) {
  await writeIntegrationConfig(env, 'google-drive', credentials);
  return listMcpTools(env, 'google-drive');
}

export const drive = getIntegration('google-drive');
export const shutdown = () => shutdownMcpClients(env);
```

- Use `listIntegrations()` for service metadata and `integrationPublicStatus()` for connection status. `registerIntegration()` adds or replaces a definition. Refresh uses its OAuth token URL unless the host supplies an explicit `registerTokenEndpoint()` override.
- Use HTTPS for authorization, token and connection test URLs. Registration accepts HTTP only for `localhost`, `127.0.0.1` and `[::1]`. The host is responsible for validating URLs returned by its own callbacks.
- For GitLab, persist the original `redirect_uri`. For self-managed instances, set `gitlab_url` to the trusted HTTPS base URL and pass the config to `getIntegration('gitlab', config)` when building the authorization and validation requests.
- `getFreshAccessToken()` refreshes within one minute of expiry when refresh credentials are available. For short-lived tokens the window is capped at 10% of their lifetime. Concurrent refreshes share one request per saved credential revision and endpoint. Replacing the file or changing the endpoint invalidates a pending refresh.
- Store only JSON values in the configuration. Convert dates to epoch milliseconds or ISO strings before saving. Writes replace files atomically, and reads wait for earlier updates to the same file in this process. Give each data directory a single writer process and restrict access to it. Credentials are stored in plaintext with file mode `0600`.
- Setting `mcpClientEnabled` to `false` disables discovery and calls for both Docker and external servers. Context searches return an empty array. You can still manage server configurations.
- Use the names and input schemas from `listMcpTools()` when calling `callMcpTool(env, providerId, toolName, args)`. Missing tools and execution failures raise distinct errors.

### Docker providers

Google Drive, Google Calendar, Gmail, GitHub, Slack, Notion and Linear use digest-pinned Linux AMD64 images. On ARM hosts, the Docker engine needs AMD64 emulation. [Klavis has retired its integration project](https://github.com/Klavis-AI/klavis). Hosts can replace any image or add a GitLab adapter with `registerMcpProvider()`. The adapter must accept a base64-encoded JSON object containing `access_token` in the `x-auth-data` header.

```ts
import { registerMcpProvider } from '@technodotventures/smartware-connectors/mcp-clients';

registerMcpProvider({
  id: 'gitlab',
  image: 'registry.example.org/connectors/gitlab',
  containerPort: 5000,
  mcpPath: '/mcp/',
});
```

An optional `digest` takes the form `sha256:` followed by 64 lowercase hexadecimal digits. Unpinned custom images use the latest tag. Containers bind to loopback on `mcpPortBase` plus the provider's registration index. Use separate port ranges for concurrent environments. Stop any older unlabelled containers occupying those ports before upgrading. The runtime only manages containers labelled for its environment.

Call `prewarmProviders(env, ids)` to start selected servers early, `getMcpHealth(env)` to check image and container state, and `shutdownMcpClients(env)` after outstanding calls finish. Containers publish one port on `127.0.0.1`, with automatic restarts disabled. The runtime replaces managed containers with outdated port bindings, restart policies, images or platforms, and removes containers that fail readiness checks. A credential change during startup cancels the pending operation. Shutdown prevents pending tool arguments from being sent and reports removal failures in an `AggregateError`.

### External MCP servers

A host may provide `env.externalMcpStorage` with asynchronous `seal(json)` and `open(sealed)` methods. Use authenticated encryption and a key held by the operating system's credential store. Both methods must return a string and throw if protection is unavailable. These callbacks apply to the whole MCP server document, including arguments, URLs, headers and environment variables. The first successful read migrates an existing plain document with an atomic write. A protected document cannot be read or replaced without the matching callbacks and key. Keep the key available when restoring backups.

Use the `/mcp` entry point for `upsertExternalMcpServer`, `listExternalMcpTools`, `callExternalMcpReadOnlyTool` and `searchExternalMcpContext`. Configure only trusted URLs and commands. A stdio command runs with the app's operating system permissions.

Servers start disabled. Partial updates ignore `undefined`. Pass an empty object to clear headers or environment variables and an empty array to clear a tool list. Changes to a destination clear inherited credentials and tool permissions and require explicit enablement. Public listings omit header and environment values, URL queries, command arguments and context arguments. Treat `getExternalMcpServer()` as private.

A nonempty `allowed_tools` restricts access to those names and can authorize an unannotated tool. Otherwise a tool needs `readOnlyHint: true`. Explicitly writable or destructive tools are denied in both cases. Annotations come from the server. Use trusted servers and provider credentials with limited privileges.

Discovery rejects duplicate tool names. Automatic context search selects up to two readable tools per server that accept a text query without other required arguments. Use `context_tools` to specify a query parameter or provide additional arguments.

## Development

Use the Bun version in `package.json` and Node.js for the native SQLite consumer check. Type checking and linting work directly on source files. Build the package before running the Node consumer.

```sh
bun install --frozen-lockfile
bun audit --audit-level=low
bun run typecheck
bun run lint
bun test --isolate=modules
bun run build
node test/consumer.mjs
bun pm pack --dry-run
```

The root exports the full API. The `/connections`, `/mcp-clients` and `/mcp` entry points expose the connection, Docker and external server APIs respectively. CI checks the build on Node.js 22, 24 and 26 and exercises a Docker-hosted test server.

## License

MIT
