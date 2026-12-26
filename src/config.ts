/// <reference types="node" preserve="true" />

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

export function credential(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** Only absent or explicitly null expiries represent tokens without a deadline. */
export function tokenExpiry(value: unknown): number {
  if (value == null) return Infinity;
  const ms = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof ms === 'number' && Number.isSafeInteger(ms) ? ms : NaN;
}
