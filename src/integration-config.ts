import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { type ConnectorEnv, tokenExpiry } from './config.js';
import { checkDirectory, isRecord, readPrivateJson, withFileLock, writePrivateJson } from './private-json.js';

export function integrationConfigPath(env: ConnectorEnv, serviceId: string): string {
  if (typeof serviceId !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}$/.test(serviceId)) throw new Error('Invalid integration id');
  return join(env.dataDir, 'integrations', `${serviceId}.json`);
}

export async function readIntegrationConfig(env: ConnectorEnv, serviceId: string): Promise<Record<string, unknown>> {
  const file = integrationConfigPath(env, serviceId);
  return (await readPrivateJson(file))?.data ?? {};
}

export async function writeIntegrationConfig(env: ConnectorEnv, serviceId: string, config: Record<string, unknown>): Promise<void> {
  const snapshot = structuredClone(config);
  if (!isRecord(snapshot) || Object.getPrototypeOf(snapshot) !== Object.prototype) {
    throw new TypeError('Expected an integration config object');
  }
  if (Number.isNaN(tokenExpiry(snapshot.expires_at))) throw new RangeError('Expected expires_at in epoch milliseconds');
  const file = integrationConfigPath(env, serviceId);
  await withFileLock(file, () => writePrivateJson(file, snapshot, true));
}

export async function deleteIntegrationConfig(env: ConnectorEnv, serviceId: string): Promise<void> {
  const file = integrationConfigPath(env, serviceId);
  await withFileLock(file, async () => {
    await checkDirectory(file);
    await rm(file, { force: true });
  });
}
