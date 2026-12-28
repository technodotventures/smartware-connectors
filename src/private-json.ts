import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';

const pending = new Map<string, Promise<unknown>>();

// Preserve submission order, including reads queued immediately after a write or deletion.
export async function withFileLock<T>(file: string, update: () => Promise<T>): Promise<T> {
  const key = resolve(dirname(file), basename(file).toLowerCase());
  const previous = pending.get(key);
  const result = (previous ?? Promise.resolve()).then(update, update);
  pending.set(key, result);
  try {
    return await result;
  } finally {
    if (pending.get(key) === result) pending.delete(key);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function checkDirectory(file: string): Promise<void> {
  const directory = dirname(file);
  try {
    if (!(await lstat(directory)).isDirectory()) throw new Error(`Expected a directory at ${directory}`);
    // A case-insensitive volume must not let one service open a different service's credentials.
    const name = basename(file);
    const entries = await readdir(directory);
    if (!entries.includes(name) && entries.some(entry => entry.toLowerCase() === name.toLowerCase())) {
      await lstat(file);
      throw new Error(`Conflicting filename case for ${name}`);
    }
  } catch (error) {
    if (!isRecord(error) || error.code !== 'ENOENT') throw error;
  }
}

function parseDocument(bytes: Uint8Array, file: string) {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    // Native JSON errors can include part of the secret being parsed.
    throw new SyntaxError(`Invalid JSON in ${file}`);
  }
  if (!isRecord(data)) throw new Error(`Expected a JSON object at ${file}`);
  return data;
}

export async function readPrivateJson(file: string) {
  await checkDirectory(file);
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile()) throw new Error(`Expected a regular file at ${file}`);
      const data = parseDocument(await handle.readFile(), file);
      // Atomic replacement starts a new revision even when the JSON is identical.
      return { data, device: stat.dev, inode: stat.ino, changed: stat.ctimeNs };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

// Inspect the original property too. JSON invokes Date.toJSON before the replacer.
function jsonValue(this: Record<string, unknown>, key: string, value: unknown): unknown {
  if (!Object.is(this[key], value) ||
      (typeof value === 'number' && !Number.isFinite(value)) ||
      (value === undefined && Array.isArray(this)) ||
      (isRecord(value) && Object.getPrototypeOf(value) !== Object.prototype)) {
    throw new TypeError('Configuration contains a value that cannot be stored as JSON');
  }
  return value;
}

export function serializePrivateJson(data: object): string {
  return JSON.stringify(data, jsonValue, 2);
}

export async function writePrivateJson(file: string, data: object, privateDirectory = false): Promise<void> {
  const json = serializePrivateJson(data);
  const directory = dirname(file);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await checkDirectory(file);
  if (privateDirectory) await chmod(directory, 0o700);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${json}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}
