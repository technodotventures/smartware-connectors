import crypto from 'node:crypto';
import type { ConnectorDatabase } from '../schema.js';
import { inserted, validateExpiry, validateGrantTarget, validGrantField, where } from './query.js';

import { createConnectionGrant, type ConnectionGrantRow } from './grants.js';

const columns = `id, actor_id, service_id, tool_pattern, reason,
  CAST(requested_expires_at AS REAL) AS requested_expires_at, status, resolved_at, resolved_by, approved_grant_id, created_at`;

export type GrantRequestStatus = 'pending' | 'approved' | 'denied';

export interface ConnectionGrantRequestRow {
  id: string;
  actor_id: string;
  service_id: string;
  tool_pattern: string;
  reason: string | null;
  requested_expires_at: number | null;
  status: GrantRequestStatus;
  resolved_at: string | null;
  resolved_by: string | null;
  approved_grant_id: string | null;
  created_at: string;
}

export interface ConnectionGrantRequestInput {
  actor_id: string;
  service_id: string;
  tool_pattern?: string;
  reason?: string;
  requested_expires_at?: number | null;
}

export function createGrantRequest(db: ConnectorDatabase, input: ConnectionGrantRequestInput): ConnectionGrantRequestRow {
  validateGrantTarget(input.actor_id, input.service_id, input.tool_pattern);
  const row = db.prepare(`
    INSERT INTO connection_grant_requests
      (id, actor_id, service_id, tool_pattern, reason, requested_expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${columns}
  `).get(
    `cgreq_${crypto.randomBytes(10).toString('base64url')}`, input.actor_id, input.service_id,
    input.tool_pattern ?? '*', input.reason ?? null, validateExpiry(input.requested_expires_at), new Date().toISOString(),
  );
  return inserted<ConnectionGrantRequestRow>(row);
}

export function listGrantRequests(
  db: ConnectorDatabase,
  filter: { status?: GrantRequestStatus; actor_id?: string } = {},
): ConnectionGrantRequestRow[] {
  const { sql, values } = where({ 'status = ?': filter.status, 'actor_id = ?': filter.actor_id });
  return db.prepare(`SELECT ${columns} FROM connection_grant_requests ${sql} ORDER BY created_at DESC, rowid DESC`)
    .all(...values) as ConnectionGrantRequestRow[];
}

export function getGrantRequest(db: ConnectorDatabase, id: string): ConnectionGrantRequestRow | null {
  if (!validGrantField(id)) return null;
  const row = db.prepare(`SELECT ${columns} FROM connection_grant_requests WHERE id = ?`).get(id);
  return (row as ConnectionGrantRequestRow | undefined) ?? null;
}

export interface ApproveResult {
  request: ConnectionGrantRequestRow;
  grant: ConnectionGrantRow;
}

export function approveGrantRequest(
  db: ConnectorDatabase,
  id: string,
  approver: string,
  overrides: { tool_pattern?: string; expires_at?: number | null; note?: string } = {},
): ApproveResult | null {
  if (!validGrantField(id)) return null;
  return db.transaction(() => {
    // SQLite's CAST AS REAL accepts numeric prefixes in malformed stored text.
    const existing = db.prepare(`
      SELECT ${columns}, typeof(requested_expires_at) AS expiry_type
      FROM connection_grant_requests WHERE id = ? AND status = 'pending'
    `).get(id) as (ConnectionGrantRequestRow & { expiry_type: string }) | undefined;
    if (!existing) return null;
    if (overrides.expires_at === undefined && existing.expiry_type !== 'null' && existing.expiry_type !== 'integer') {
      throw new RangeError('Invalid stored grant request expiry');
    }
    const grant = createConnectionGrant(db, {
      actor_id: existing.actor_id,
      service_id: existing.service_id,
      tool_pattern: overrides.tool_pattern ?? existing.tool_pattern,
      expires_at: overrides.expires_at !== undefined ? overrides.expires_at : existing.requested_expires_at,
      created_by: approver,
      note: overrides.note ?? existing.reason ?? undefined,
    });
    const request = db.prepare(`
      UPDATE connection_grant_requests
      SET status = 'approved', resolved_at = ?, resolved_by = ?, approved_grant_id = ?
      WHERE id = ? AND status = 'pending' RETURNING ${columns}
    `).get(new Date().toISOString(), approver, grant.id, id) as ConnectionGrantRequestRow | undefined;
    if (!request) throw new Error('Grant request changed during approval');
    return { request, grant };
  }).immediate();
}

export function denyGrantRequest(db: ConnectorDatabase, id: string, denier: string): ConnectionGrantRequestRow | null {
  if (!validGrantField(denier)) throw new TypeError('Invalid grant request denier');
  if (!validGrantField(id)) return null;
  const row = db.prepare(`
    UPDATE connection_grant_requests SET status = 'denied', resolved_at = ?, resolved_by = ?
    WHERE id = ? AND status = 'pending' RETURNING ${columns}
  `).get(new Date().toISOString(), denier, id);
  if (!row && getGrantRequest(db, id)?.status === 'pending') throw new Error('SQLite did not deny the grant request');
  return (row as ConnectionGrantRequestRow | undefined) ?? null;
}
