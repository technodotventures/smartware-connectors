/// <reference types="node" preserve="true" />
import { resolve } from 'node:path';

export interface ConnectorEnv {
  /** Root directory for data files (integrations/, mcp-servers.json, etc.) */
  dataDir: string;
  /** Enable managed and external MCP discovery and tool calls. */
  mcpClientEnabled: boolean;
  /** Docker-compatible CLI command ('docker', 'podman', etc.) */
  mcpDockerCommand: string;
  /** Base port number for MCP container host-port bindings. */
  mcpPortBase: number;
  /** Host-provided protection for the entire external server document.
   * A valid legacy document is protected on first read. Throw if the host
   * vault is locked or the document fails authentication. */
  externalMcpStorage?: {
    seal(json: string): Promise<string>;
    open(sealed: string): Promise<string>;
  };
}

// Keep the same account and Docker scope across awaits, even if the host changes cwd.
export function snapshotEnv(env: ConnectorEnv): ConnectorEnv {
  return { ...env, dataDir: resolve(env.dataDir) };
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

export function httpEndpoint(value: string): URL | undefined {
  // The URL constructor repairs missing slashes, backslashes and embedded controls.
  if (typeof value !== 'string' || !/^https?:\/\/[^/]/i.test(value) || /[\\#\s\p{Cc}]/u.test(value) || !URL.canParse(value)) {
    return undefined;
  }
  const url = new URL(value);
  return url.username || url.password ? undefined : url;
}

export function validateProviderEndpoint(value: string, kind: 'authorization' | 'token' | 'test'): void {
  const url = httpEndpoint(value);
  if (!url) {
    throw new TypeError(`Expected an HTTP ${kind} endpoint without credentials or a fragment`);
  }
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new TypeError(`Provider ${kind} endpoints require HTTPS outside localhost`);
  }
}

/** Override the registry endpoint or supply one for a service without a definition. */
export function registerTokenEndpoint(serviceId: string, tokenUrl: string): void {
  validateIntegrationId(serviceId);
  validateProviderEndpoint(tokenUrl, 'token');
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
