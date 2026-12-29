<p align="center">
  <a href="https://smartware.software"><img src="https://raw.githubusercontent.com/technodotventures/.github/main/profile/cards/smartware-connectors.png" width="560" alt="Smartware: MCP connectors"></a>
</p>

# Smartware connectors

**Connect AI agents to the tools people already use, with sign-in, permissions and a record of every call.**

[Smartware](https://github.com/technodotventures/smartware) · [Guide](docs/GUIDE.md) · [Releases](https://github.com/technodotventures/smartware-connectors/releases)

A TypeScript library for apps built on Smartware:

- **Sign-in:** saves OAuth credentials and refreshes them before they expire.
- **Permission:** people approve which agent can use which tools, and for how long.
- **Audit:** logs each attempt, without the argument values.
- **Providers:** runs Google Drive, Google Calendar, Gmail, GitHub, Slack, Notion and Linear in Docker, or connects to any MCP server.

## Install

```sh
bun add https://github.com/technodotventures/smartware-connectors/releases/download/v0.2.1/smartware-connectors-0.2.1.tgz
```

It works with Bun and with Node.js 22 or later. On Node, also install `better-sqlite3`.

> [!NOTE]
> npm still has 0.1.0, which can't encrypt [saved MCP servers](docs/GUIDE.md#external-mcp-servers). Use the release above until the next version is published.

## Grant access

An agent asks for access, a person approves it, and your app checks the grant before every call. This example runs on its own with Bun.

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

Your app signs people in and decides who can approve. Record each call with `recordMcpCall`. The guide covers [expiry, wildcards and denied requests](docs/GUIDE.md#grants).

## Connect a provider

Once someone finishes signing in, save their credentials and list the tools they can use. You need Docker for this one.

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

> [!IMPORTANT]
> Credentials are saved in `dataDir` as plain text that only your user account can read (file mode `0600`). Keep that folder private.

## Learn more

- [Grants](docs/GUIDE.md#grants)
- [Credentials and OAuth](docs/GUIDE.md#credentials-and-oauth)
- [Docker providers](docs/GUIDE.md#docker-providers), including how to add your own
- [External MCP servers](docs/GUIDE.md#external-mcp-servers)

To work on the library, see [development](docs/GUIDE.md#development) and our [contributing guide](https://github.com/technodotventures/.github/blob/main/CONTRIBUTING.md). Report vulnerabilities [privately](https://github.com/technodotventures/smartware-connectors/security).

[MIT](LICENSE). Built by [Techno Ventures](https://techno.ventures).
