import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ConnectorEnv } from '../config.js';

export class DockerRuntimeError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'DockerRuntimeError';
  }
}

const execute = promisify(execFile);

export async function docker(env: ConnectorEnv, args: string[], timeout = 5_000): Promise<string> {
  try {
    const { stdout } = await execute(env.mcpDockerCommand, args, { timeout, killSignal: 'SIGKILL' });
    return stdout.trim();
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new DockerRuntimeError(`Docker ${args[0]} failed. ${message}`, cause);
  }
}

export function scope(env: ConnectorEnv): string {
  const key = [resolve(env.dataDir), env.mcpPortBase, env.mcpDockerCommand];
  return createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 16);
}

export function containerName(env: ConnectorEnv, id: string): string {
  return `smartware-mcp-${id}-${scope(env)}`;
}

export const OWNER_LABEL = 'io.smartware.connectors';
