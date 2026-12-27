import crypto from 'node:crypto';
import { isAnyArrayBuffer } from 'node:util/types';
import type { ConnectorDatabase } from '../schema.js';
import { inserted, where } from './query.js';

const columns = `id, actor_id, service_id, tool_name, args_summary, status, error_kind,
  CAST(duration_ms AS REAL) AS duration_ms, grant_id, caller_kind, observed_at`;

export type CallerKind = 'owner' | 'client' | 'unauthenticated';
export type CallStatus = 'ok' | 'error';
export type ErrorKind =
  | 'token_refresh'
  | 'docker_runtime'
  | 'mcp'
  | 'tool_not_found'
  | 'tool_execution'
  | 'grant_denied'
  | 'unsupported'
  | 'unknown';

export interface McpCallAuditEntry {
  id: string;
  actor_id: string;
  service_id: string;
  tool_name: string;
  args_summary: string | null;
  status: CallStatus;
  error_kind: ErrorKind | null;
  duration_ms: number;
  grant_id: string | null;
  caller_kind: CallerKind;
  observed_at: string;
}

export interface RecordMcpCallInput {
  actor_id: string;
  service_id: string;
  tool_name: string;
  args: unknown;
  status: CallStatus;
  error_kind?: ErrorKind | null;
  duration_ms: number;
  grant_id?: string | null;
  caller_kind: CallerKind;
}

export interface AuditQueryFilter {
  actor_id?: string;
  service_id?: string;
  status?: CallStatus;
  limit?: number;
  since?: string;
}

// Keep argument names for diagnostics without persisting tokens or document contents.
function summarizeArgs(args: unknown): string | null {
  if (args == null) return null;
  if (Array.isArray(args)) return `array(${args.length})`;
  if (typeof args !== 'object') return typeof args;
  if (ArrayBuffer.isView(args) || isAnyArrayBuffer(args)) return `binary(${args.byteLength})`;
  const summary = Object.keys(args).join(', ');
  if (summary.length <= 200) return summary;
  return summary.slice(0, 199).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export function recordMcpCall(db: ConnectorDatabase, input: RecordMcpCallInput): McpCallAuditEntry {
  if (![input.actor_id, input.service_id, input.tool_name, input.grant_id ?? ''].every(value => value.isWellFormed())) {
    throw new TypeError('Invalid Unicode in audit identity');
  }
  if (!Number.isFinite(input.duration_ms) || input.duration_ms < 0) {
    throw new RangeError('Expected a finite nonnegative duration');
  }
  const row = db.prepare(`
    INSERT INTO mcp_tool_calls
      (id, actor_id, service_id, tool_name, args_summary, status, error_kind, duration_ms, grant_id, caller_kind, observed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${columns}
  `).get(
    `mcall_${crypto.randomBytes(10).toString('base64url')}`, input.actor_id, input.service_id,
    input.tool_name, summarizeArgs(input.args), input.status, input.error_kind ?? null, input.duration_ms,
    input.grant_id ?? null, input.caller_kind, new Date().toISOString(),
  );
  return inserted<McpCallAuditEntry>(row);
}

export function listMcpCalls(db: ConnectorDatabase, filter: AuditQueryFilter = {}): McpCallAuditEntry[] {
  const since = filter.since === undefined ? undefined : new Date(filter.since).toISOString();
  const { sql, values } = where({
    'actor_id = ?': filter.actor_id,
    'service_id = ?': filter.service_id,
    'status = ?': filter.status,
    'observed_at >= ?': since,
  });
  const requested = filter.limit ?? 100;
  const limit = Number.isFinite(requested) ? Math.max(1, Math.min(500, Math.trunc(requested))) : 100;
  return db.prepare(`SELECT ${columns} FROM mcp_tool_calls ${sql} ORDER BY observed_at DESC, rowid DESC LIMIT ?`)
    .all(...values, limit) as McpCallAuditEntry[];
}
