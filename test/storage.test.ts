import { expect, test } from 'bun:test';
import { chmod, mkdir, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { deleteIntegrationConfig, integrationConfigPath, readIntegrationConfig, writeIntegrationConfig } from '../src/index.js';
import { environment } from './environment.js';

test('private files are replaced atomically, permissions repaired and deletion is idempotent', async () => {
  using env = environment();
  const path = integrationConfigPath(env, 'test');
  expect(await readIntegrationConfig(env, 'test')).toEqual({});
  await writeIntegrationConfig(env, 'test', { old: true });
  await chmod(path, 0o644);
  await chmod(dirname(path), 0o755);
  await Promise.all(Array.from({ length: 10 }, (_, i) => writeIntegrationConfig(env, 'test', { i })));
  expect(await readIntegrationConfig(env, 'test')).toEqual({ i: 9 });
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
  await expect(writeIntegrationConfig(env, 'test', { invalid: 1n })).rejects.toThrow();
  for (const invalid of [NaN, Infinity, new Date(NaN), new Date(), new Set(['entry']), new Map([['key', 1]]), [undefined]]) {
    await expect(writeIntegrationConfig(env, 'test', { nested: { invalid } })).rejects.toThrow('stored as JSON');
  }
  for (const expires_at of [Infinity, NaN, 'Infinity', true, [Date.now()]]) {
    await expect(writeIntegrationConfig(env, 'test', { expires_at })).rejects.toThrow('expires_at');
  }
  expect(await readIntegrationConfig(env, 'test')).toEqual({ i: 9 });
  expect(await readdir(dirname(path))).toEqual(['test.json']);
  await deleteIntegrationConfig(env, 'test');
  await deleteIntegrationConfig(env, 'test');
  expect(await readIntegrationConfig(env, 'test')).toEqual({});
});

test('reads observe queued writes and deletions in submission order', async () => {
  using env = environment();
  const config = { access_token: 'current' };
  const [, saved, , deleted] = await Promise.all([
    writeIntegrationConfig(env, 'ordered', config),
    readIntegrationConfig(env, 'ordered'),
    deleteIntegrationConfig(env, 'ordered'),
    readIntegrationConfig(env, 'ordered'),
  ]);
  expect(saved).toEqual(config);
  expect(deleted).toEqual({});
});

test('config rejects invalid documents, traversal and symlinks', async () => {
  using env = environment();
  for (const id of ['../app', 'a/b', '..\\app', '']) {
    expect(() => integrationConfigPath(env, id)).toThrow('Invalid integration id');
  }
  const path = integrationConfigPath(env, 'test');
  await mkdir(dirname(path));
  await writeFile(path, '[]');
  await expect(readIntegrationConfig(env, 'test')).rejects.toThrow('JSON object');
  await deleteIntegrationConfig(env, 'test');
  const target = join(env.dataDir, 'private');
  await writeFile(target, '{"secret":1}');
  await symlink(target, path);
  await expect(readIntegrationConfig(env, 'test')).rejects.toThrow();
  await writeIntegrationConfig(env, 'test', { new: true });
  expect(await Bun.file(target).json()).toEqual({ secret: 1 });
  using another = environment();
  await symlink(dirname(path), join(another.dataDir, 'integrations'));
  await expect(deleteIntegrationConfig(another, 'test')).rejects.toThrow();
  await expect(writeIntegrationConfig(another, 'test', {})).rejects.toThrow();
  expect(await readIntegrationConfig(env, 'test')).toEqual({ new: true });
});

test('writes snapshot nested credentials at the time of submission', async () => {
  using env = environment();
  const config = { expires_at: 1, extra: { owner: 'original' } };
  const saved = writeIntegrationConfig(env, 'snapshot', config);
  config.expires_at = NaN;
  config.extra.owner = 'mutated';
  await saved;
  expect(await readIntegrationConfig(env, 'snapshot')).toEqual({ expires_at: 1, extra: { owner: 'original' } });
  await expect(writeIntegrationConfig(env, 'snapshot', { toJSON: () => null })).rejects.toThrow();
  await writeFile(integrationConfigPath(env, 'snapshot'), 'private-token');
  await expect(readIntegrationConfig(env, 'snapshot')).rejects.toThrow('Invalid JSON in');
  const damaged = Buffer.from('{"access_token":"x"}');
  damaged[damaged.indexOf('x')] = 0xff;
  await writeFile(integrationConfigPath(env, 'snapshot'), damaged);
  await expect(readIntegrationConfig(env, 'snapshot')).rejects.toThrow('Invalid JSON in');
});

test('case aliases cannot read, replace or remove another service on insensitive filesystems', async () => {
  using env = environment();
  await writeIntegrationConfig(env, 'Camel', { access_token: 'token' });
  if (await Bun.file(integrationConfigPath(env, 'camel')).exists()) {
    await expect(readIntegrationConfig(env, 'camel')).rejects.toThrow('filename case');
    await expect(deleteIntegrationConfig(env, 'camel')).rejects.toThrow('filename case');
    await expect(writeIntegrationConfig(env, 'camel', {})).rejects.toThrow('filename case');
  } else {
    await writeIntegrationConfig(env, 'camel', { access_token: 'other' });
    expect((await readIntegrationConfig(env, 'camel')).access_token).toBe('other');
  }
  expect((await readIntegrationConfig(env, 'Camel')).access_token).toBe('token');
});
