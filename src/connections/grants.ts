import crypto from 'node:crypto';
import type { ConnectorDatabase } from '../schema.js';
import { where, validateExpiry } from './query.js';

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
  return db.prepare(`SELECT * FROM connection_grants ${sql} ORDER BY created_at DESC, rowid DESC`)
    .all(...values) as ConnectionGrantRow[];
}

export function createConnectionGrant(db: ConnectorDatabase, input: ConnectionGrantInput): ConnectionGrantRow {
  return db.prepare(`
    INSERT INTO connection_grants (id, actor_id, service_id, tool_pattern, expires_at, created_at, created_by, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
  `).get(
    `cgrant_${crypto.randomBytes(12).toString('base64url')}`,
    input.actor_id, input.service_id, input.tool_pattern ?? '*', validateExpiry(input.expires_at),
    new Date().toISOString(), input.created_by, input.note ?? null,
  ) as ConnectionGrantRow;
}

export function revokeConnectionGrant(db: ConnectorDatabase, id: string): ConnectionGrantRow | null {
  const row = db.prepare(`
    UPDATE connection_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? RETURNING *
  `).get(new Date().toISOString(), id);
  return (row as ConnectionGrantRow | undefined) ?? null;
}

export function checkConnectionGrant(
  db: ConnectorDatabase,
  actorId: string,
  serviceId: string,
  toolName: string,
): ConnectionGrantRow | null {
  const grants = db.prepare(`
    SELECT * FROM connection_grants
    WHERE actor_id = ? AND service_id = ? AND revoked_at IS NULL
      AND (expires_at IS NULL OR (typeof(expires_at) = 'integer' AND expires_at > ?))
    ORDER BY created_at DESC, rowid DESC
  `).all(actorId, serviceId, Date.now()) as ConnectionGrantRow[];
  return grants.find(grant => matches(grant.tool_pattern, toolName)) ?? null;
}
