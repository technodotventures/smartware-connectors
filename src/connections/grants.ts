import crypto from 'node:crypto';
import type { ConnectorDatabase } from '../schema.js';
import { inserted, validateExpiry, validateGrantTarget, validGrantField, where } from './query.js';

const columns = `id, actor_id, service_id, tool_pattern,
  CAST(expires_at AS REAL) AS expires_at, revoked_at, created_at, created_by, note`;

export interface ConnectionGrantRow {
  id: string;
  actor_id: string;
  service_id: string;
  tool_pattern: string;
  expires_at: number | null;
  revoked_at: string | null;
  created_at: string;
  created_by: string;
  note: string | null;
}

export interface ConnectionGrantInput {
  actor_id: string;
  service_id: string;
  /** Only * is a wildcard. All other characters match literally. */
  tool_pattern?: string;
  expires_at?: number | null;
  created_by: string;
  note?: string;
}

// Match literal segments in order without backtracking through wildcard combinations.
function matches(pattern: string, tool: string): boolean {
  if (!pattern.includes('*')) return pattern === tool;
  const parts = pattern.split('*');
  const prefix = parts.shift()!;
  const suffix = parts.pop()!;
  if (!tool.startsWith(prefix) || !tool.endsWith(suffix)) return false;
  let offset = prefix.length;
  for (const part of parts) {
    const index = tool.indexOf(part, offset);
    if (index < 0) return false;
    offset = index + part.length;
  }
  return offset <= tool.length - suffix.length;
}

export function listConnectionGrants(
  db: ConnectorDatabase,
  filter: { actor_id?: string; service_id?: string } = {},
): ConnectionGrantRow[] {
  const { sql, values } = where({ 'actor_id = ?': filter.actor_id, 'service_id = ?': filter.service_id });
  return db.prepare(`SELECT ${columns} FROM connection_grants ${sql} ORDER BY created_at DESC, rowid DESC`)
    .all(...values) as ConnectionGrantRow[];
}

export function createConnectionGrant(db: ConnectorDatabase, input: ConnectionGrantInput): ConnectionGrantRow {
  validateGrantTarget(input.actor_id, input.service_id, input.tool_pattern);
  if (!validGrantField(input.created_by)) throw new TypeError('Invalid grant creator');
  const row = db.prepare(`
    INSERT INTO connection_grants (id, actor_id, service_id, tool_pattern, expires_at, created_at, created_by, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${columns}
  `).get(
    `cgrant_${crypto.randomBytes(12).toString('base64url')}`,
    input.actor_id, input.service_id, input.tool_pattern ?? '*', validateExpiry(input.expires_at),
    new Date().toISOString(), input.created_by, input.note ?? null,
  );
  return inserted<ConnectionGrantRow>(row);
}

export function revokeConnectionGrant(db: ConnectorDatabase, id: string): ConnectionGrantRow | null {
  if (!validGrantField(id)) return null;
  const changed = db.prepare(`
    UPDATE connection_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING ${columns}
  `).get(new Date().toISOString(), id);
  const row = (changed ?? db.prepare(`SELECT ${columns} FROM connection_grants WHERE id = ?`).get(id)) as ConnectionGrantRow | undefined;
  if (row?.revoked_at === null) throw new Error('SQLite did not revoke the grant');
  return row ?? null;
}

export function checkConnectionGrant(
  db: ConnectorDatabase,
  actorId: string,
  serviceId: string,
  toolName: string,
): ConnectionGrantRow | null {
  if (![actorId, serviceId, toolName].every(validGrantField)) return null;
  const grants = db.prepare(`
    SELECT ${columns} FROM connection_grants
    WHERE actor_id = ? AND service_id = ? AND revoked_at IS NULL
      AND (expires_at IS NULL OR (typeof(expires_at) = 'integer' AND expires_at > ? AND expires_at <= ?))
      AND typeof(tool_pattern) = 'text'
      AND (tool_pattern = ? OR instr(tool_pattern, '*') > 0)
    ORDER BY created_at DESC, rowid DESC
  `).iterate(actorId, serviceId, Date.now(), Number.MAX_SAFE_INTEGER, toolName) as Iterable<ConnectionGrantRow>;
  for (const grant of grants) {
    if (validGrantField(grant.id) && matches(grant.tool_pattern, toolName)) return grant;
  }
  return null;
}
