export interface ConnectorEnv {
  /** Root directory for data files (integrations/, mcp-servers.json, etc.) */
  dataDir: string;
  /** Whether the MCP client backend is enabled. */
  mcpClientEnabled: boolean;
  /** Docker-compatible CLI command ('docker', 'podman', etc.) */
  mcpDockerCommand: string;
  /** Base port number for MCP container host-port bindings. */
  mcpPortBase: number;
}
