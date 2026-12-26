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

export function validateIntegrationId(id: string): void {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}$/.test(id)) {
    throw new TypeError('Invalid integration id');
  }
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

const tokenEndpoints = new Map<string, string>();

export function isHttpEndpoint(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.href.includes('#');
}

export function validateTokenEndpoint(tokenUrl: string): void {
  if (!isHttpEndpoint(tokenUrl)) {
    throw new TypeError('Expected an HTTP token endpoint without credentials or a fragment');
  }
}

/** Override the registry endpoint or supply one for a service without a definition. */
export function registerTokenEndpoint(serviceId: string, tokenUrl: string): void {
  validateIntegrationId(serviceId);
  validateTokenEndpoint(tokenUrl);
  tokenEndpoints.set(serviceId, tokenUrl);
}

export function oauthCredentials(serviceId: string, config: Record<string, unknown>, tokenUrl?: string) {
  const clientId = credential(config.client_id);
  const clientSecret = credential(config.client_secret);
  const refreshToken = credential(config.refresh_token);
  const redirect = serviceId === 'gitlab' ? credential(config.redirect_uri) : undefined;
  const url = tokenEndpoints.get(serviceId) ?? tokenUrl;
  const configured = Boolean(clientId && clientSecret);
  const refreshable = Boolean(configured && refreshToken && url && (serviceId !== 'gitlab' || redirect));
  return { clientId, clientSecret, refreshToken, redirect, url, configured, refreshable };
}
