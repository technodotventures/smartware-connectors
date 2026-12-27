import { Database } from 'bun:sqlite';
import { expect, expectTypeOf, test } from 'bun:test';
import type BetterSqlite3 from 'better-sqlite3';
import {
  approveGrantRequest, checkConnectionGrant, createConnectionGrant, createGrantRequest,
  denyGrantRequest, ensureConnectorSchema, getGrantRequest, listConnectionGrants,
  listGrantRequests, listMcpCalls, recordMcpCall, revokeConnectionGrant,
  type ConnectorDatabase,
} from '../src/index.js';

function database() {
  const db = new Database(':memory:');
  ensureConnectorSchema(db);
  ensureConnectorSchema(db);
  return db;
}

const subject = { actor_id: 'alice', service_id: 'github' };
const direct = { ...subject, created_by: 'owner' };

test('native Bun and Node database types meet the SQLite contract', () => {
  expectTypeOf<BetterSqlite3.Database>().toExtend<ConnectorDatabase>();
  using db = new Database(':memory:', { strict: true });
  ensureConnectorSchema(db);
  const grant = createConnectionGrant(db, direct);
  expect(checkConnectionGrant(db, 'alice', 'github', 'any')).toEqual(grant);
});

test('grant decisions are terminal and approval preserves overrides', () => {
  using db = database();
  const request = createGrantRequest(db, { ...subject, requested_expires_at: 1, reason: 'sync' });
  const approved = approveGrantRequest(db, request.id, 'admin', { tool_pattern: 'read_*', expires_at: null });
  if (!approved) throw new Error("Approval failed");
  expect(approved.grant).toMatchObject({ ...subject, note: 'sync', expires_at: null, tool_pattern: 'read_*' });
  expect(getGrantRequest(db, request.id)).toEqual(approved.request);
  expect(approved.request.approved_grant_id).toBe(approved.grant.id);
  expect(approveGrantRequest(db, request.id, 'other')).toBeNull();
  expect(denyGrantRequest(db, request.id, 'other')).toBeNull();
  const second = createGrantRequest(db, subject);
  const denied = denyGrantRequest(db, second.id, 'admin');
  expect(denied?.status).toBe('denied');
  expect(approveGrantRequest(db, second.id, 'other')).toBeNull();
  expect(listGrantRequests(db, { status: 'denied', actor_id: 'alice' })).toEqual([denied!]);
  expect(listGrantRequests(db, { actor_id: '' })).toEqual([]);
  expect(listConnectionGrants(db)).toEqual([approved.grant]);
  expect(getGrantRequest(db, 'missing')).toBeNull();
});

test('a failed approval rolls back both the grant and the request change', () => {
  using db = database();
  const request = createGrantRequest(db, subject);
  db.prepare(`CREATE TRIGGER fail BEFORE UPDATE ON connection_grant_requests
    BEGIN SELECT RAISE(ABORT, 'approval failed'); END`).run();
  expect(() => approveGrantRequest(db, request.id, 'admin')).toThrow('approval failed');
  expect(listConnectionGrants(db)).toEqual([]);
  expect(getGrantRequest(db, request.id)).toEqual(request);
});

test('approval never treats a malformed stored expiry as a future timestamp', () => {
  using db = database();
  const request = createGrantRequest(db, subject);
  const expiry = Date.now() + 60_000;
  db.run('UPDATE connection_grant_requests SET requested_expires_at = ?', [`${expiry}ms`]);
  expect(() => approveGrantRequest(db, request.id, 'admin')).toThrow('expiry');
  expect(getGrantRequest(db, request.id)?.status).toBe('pending');
  expect(listConnectionGrants(db)).toEqual([]);
  expect(approveGrantRequest(db, request.id, 'admin', { expires_at: expiry })?.grant.expires_at).toBe(expiry);
});

test('actor, service, expiry, literal segments and revocation all constrain access', () => {
  using db = database();
  expect(() => createConnectionGrant(db, { ...direct, expires_at: NaN })).toThrow(RangeError);
  createConnectionGrant(db, { ...direct, expires_at: Date.now() });
  const grant = createConnectionGrant(db, { ...direct, tool_pattern: 'get.[*]**_a*b' });
  const check = (name: string) => checkConnectionGrant(db, 'alice', 'github', name);
  expect(check('get.[data]_ab')).toEqual(grant);
  expect(check('getA[data]_ab')).toBeNull();
  expect(check('get.[data]_abc')).toBeNull();
  expect(checkConnectionGrant(db, 'bob', 'github', 'get.[data]_ab')).toBeNull();
  expect(checkConnectionGrant(db, 'alice', 'slack', 'get.[data]_ab')).toBeNull();
  const revoked = revokeConnectionGrant(db, grant.id);
  expect(revoked?.revoked_at).toBeTruthy();
  expect(revokeConnectionGrant(db, grant.id)).toEqual(revoked);
  expect(revokeConnectionGrant(db, 'missing')).toBeNull();
  expect(check('get.[data]_ab')).toBeNull();
  createConnectionGrant(db, { ...direct, tool_pattern: 'foo*oo' });
  expect(check('foo')).toBeNull();
  expect(check('foooo')).toBeTruthy();
  expect(listConnectionGrants(db, { service_id: '' })).toEqual([]);
});

test('audit queries are deterministic, bounded and omit argument values', () => {
  using db = database();
  const input = {
    ...subject, tool_name: 'read', status: 'ok', duration_ms: 5, caller_kind: 'client',
    args: { password: 'secret', query: 'private' },
  } as const;
  const call = recordMcpCall(db, input);
  expect(call.args_summary).toBe('password, query');
  const second = recordMcpCall(db, { ...input, status: 'error', error_kind: 'unknown', args: 1n });
  expect(listMcpCalls(db, { limit: 1.8 })).toEqual([second]);
  expect(listMcpCalls(db, { ...subject, since: call.observed_at, status: 'ok' })).toEqual([call]);
  expect(listMcpCalls(db, { actor_id: '' })).toEqual([]);
  expect(listMcpCalls(db, { limit: NaN })).toHaveLength(2);
  expect(recordMcpCall(db, { ...input, args: Buffer.from('secret') }).args_summary).toBe('binary(6)');
  const prefix = 'a'.repeat(198);
  const long = recordMcpCall(db, { ...input, args: { [prefix + '🦉x']: 'secret' } });
  expect(long.args_summary).toBe(prefix + '…');
});

test('schema upgrades preserve audit rows and unrelated host indexes', () => {
  using db = database();
  const call = recordMcpCall(db, {
    ...subject, tool_name: 'read', args: null, caller_kind: 'client', status: 'ok', duration_ms: 1,
  });
  db.run('DROP INDEX idx_mcp_tool_calls_actor_time');
  db.run(`CREATE INDEX idx_mcp_tool_calls_actor
      ON mcp_tool_calls (actor_id, service_id)`);
  const index = (name: string) => db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = ?").get(name);
  ensureConnectorSchema(db);
  expect(index('idx_mcp_tool_calls_actor')).toBeNull();
  expect(index('idx_mcp_tool_calls_actor_time')).toBeTruthy();
  expect(listMcpCalls(db, subject)).toEqual([call]);

  db.run('CREATE INDEX idx_mcp_tool_calls_actor ON mcp_tool_calls (actor_id, status)');
  ensureConnectorSchema(db);
  expect(index('idx_mcp_tool_calls_actor')).toBeTruthy();
});

test('safe integer mode preserves numeric timestamps and omits host-only columns', () => {
  using db = new Database(':memory:', { safeIntegers: true, strict: true });
  ensureConnectorSchema(db);
  db.run("ALTER TABLE connection_grants ADD COLUMN internal TEXT DEFAULT 'private'");
  const expiry = Date.now() + 60_000;
  const request = createGrantRequest(db, { ...subject, requested_expires_at: expiry });
  expect(request.requested_expires_at).toBe(expiry);
  const result = approveGrantRequest(db, request.id, 'admin');
  expect(result?.grant.expires_at).toBe(expiry);
  expect(checkConnectionGrant(db, 'alice', 'github', 'read')).toEqual(result!.grant);
  expect(listConnectionGrants(db)[0]).not.toHaveProperty('internal');
  expect(revokeConnectionGrant(db, result!.grant.id)?.expires_at).toBe(expiry);
  const entry = recordMcpCall(db, {
    ...subject, caller_kind: 'client', status: 'ok', duration_ms: 7, tool_name: 'read', args: null,
  });
  expect(entry.duration_ms).toBe(7);
  expect(listMcpCalls(db)[0]?.duration_ms).toBe(7);
  // The same instant represented in another timezone must be included.
  const local = new Date(Date.parse(entry.observed_at) + 3_600_000).toISOString().replace('Z', '+01:00');
  expect(listMcpCalls(db, { since: local })).toEqual([entry]);
});

test('blank identities and ignored inserts cannot produce a usable grant', () => {
  using db = database();
  expect(() => createGrantRequest(db, { ...subject, actor_id: ' ' })).toThrow();
  expect(() => createConnectionGrant(db, { ...direct, service_id: '' })).toThrow();
  expect(() => createConnectionGrant(db, { ...direct, tool_pattern: ' ' })).toThrow();
  const request = createGrantRequest(db, subject);
  expect(() => approveGrantRequest(db, request.id, '')).toThrow();
  expect(() => denyGrantRequest(db, request.id, '')).toThrow();
  db.run('CREATE TRIGGER ignore_grant BEFORE INSERT ON connection_grants BEGIN SELECT RAISE(IGNORE); END');
  expect(() => createConnectionGrant(db, direct)).toThrow('did not insert');
  expect(() => approveGrantRequest(db, request.id, 'owner')).toThrow('did not insert');
  expect(getGrantRequest(db, request.id)?.status).toBe('pending');
  expect(listConnectionGrants(db)).toEqual([]);
});

test('revocation only updates an active row once', () => {
  using db = database();
  const grant = createConnectionGrant(db, direct);
  expect(checkConnectionGrant(db, 'alice', 'github', '')).toBeNull();
  const revoked = revokeConnectionGrant(db, grant.id);
  db.run("CREATE TRIGGER readonly BEFORE UPDATE ON connection_grants BEGIN SELECT RAISE(ABORT, 'duplicate update'); END");
  expect(revokeConnectionGrant(db, grant.id)).toEqual(revoked);
});

test('malformed Unicode cannot alias an actor or tool when SQLite encodes text', () => {
  using db = database();
  const malformed = 'account\uD800';
  const actor = 'account\uFFFD';
  const grant = createConnectionGrant(db, { ...direct, actor_id: actor });
  expect(checkConnectionGrant(db, actor, 'github', 'read')).toEqual(grant);
  expect(checkConnectionGrant(db, malformed, 'github', 'read')).toBeNull();
  expect(checkConnectionGrant(db, actor, 'github', malformed)).toBeNull();
  expect(() => createConnectionGrant(db, { ...direct, actor_id: malformed })).toThrow();
  expect(() => createGrantRequest(db, { ...subject, tool_pattern: malformed })).toThrow();
  expect(() => listConnectionGrants(db, { actor_id: malformed })).toThrow('Unicode');
  expect(() => recordMcpCall(db, {
    ...subject, actor_id: malformed, tool_name: 'read', args: null, caller_kind: 'client', status: 'ok', duration_ms: 0,
  })).toThrow('Unicode');

  createGrantRequest(db, subject);
  db.run('UPDATE connection_grant_requests SET id = ?', [actor]);
  db.run('UPDATE connection_grants SET id = ?', [actor]);
  expect(getGrantRequest(db, malformed)).toBeNull();
  expect(approveGrantRequest(db, malformed, 'owner')).toBeNull();
  expect(denyGrantRequest(db, malformed, 'owner')).toBeNull();
  expect(revokeConnectionGrant(db, malformed)).toBeNull();
  expect(getGrantRequest(db, actor)?.status).toBe('pending');
  expect(checkConnectionGrant(db, actor, 'github', 'read')?.id).toBe(actor);
});

test('authorization skips unusable stored grants and falls back to a valid grant', () => {
  using db = database();
  const valid = createConnectionGrant(db, direct);
  const newer = createConnectionGrant(db, direct);
  db.run('UPDATE connection_grants SET expires_at = 9007199254740992 WHERE id = ?', [newer.id]);
  expect(checkConnectionGrant(db, 'alice', 'github', 'read')).toEqual(valid);
  db.run('UPDATE connection_grants SET id = NULL, expires_at = NULL WHERE id = ?', [newer.id]);
  expect(checkConnectionGrant(db, 'alice', 'github', 'read')).toEqual(valid);
});

test('authorization stops at the newest matching grant without leaving a read lock', () => {
  using db = database();
  const exact = createConnectionGrant(db, { ...direct, tool_pattern: 'read_🗂' });
  const wildcard = createConnectionGrant(db, { ...direct, tool_pattern: 'read_*' });
  createConnectionGrant(db, { ...direct, tool_pattern: 'write_*' });
  db.run('UPDATE connection_grants SET created_at = ?', [new Date().toISOString()]);
  expect(checkConnectionGrant(db, 'alice', 'github', 'read_🗂')?.id).toBe(wildcard.id);
  revokeConnectionGrant(db, wildcard.id);
  expect(checkConnectionGrant(db, 'alice', 'github', 'read_🗂')?.id).toBe(exact.id);
  db.run('DROP TABLE connection_grants');
});

test('ignored updates cannot report a resolved request or a revoked grant', () => {
  using db = database();
  const request = createGrantRequest(db, subject);
  const grant = createConnectionGrant(db, direct);
  db.run('CREATE TRIGGER keep_active BEFORE UPDATE ON connection_grants BEGIN SELECT RAISE(IGNORE); END');
  db.run('CREATE TRIGGER keep_pending BEFORE UPDATE ON connection_grant_requests BEGIN SELECT RAISE(IGNORE); END');
  expect(() => revokeConnectionGrant(db, grant.id)).toThrow('did not revoke');
  expect(() => denyGrantRequest(db, request.id, 'owner')).toThrow('did not deny');
  expect(() => approveGrantRequest(db, request.id, 'owner')).toThrow('changed during approval');
  expect(getGrantRequest(db, request.id)).toEqual(request);
  expect(listConnectionGrants(db)).toEqual([grant]);
});
