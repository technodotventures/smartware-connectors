type Binding = string | number | null;

/** Synchronous SQLite operations used by the connectors on Bun and Node. */
export interface ConnectorDatabase {
  prepare(sql: string): {
    run(...values: Binding[]): unknown;
    get(...values: Binding[]): unknown;
    all(...values: Binding[]): unknown[];
    iterate(...values: Binding[]): Iterable<unknown>;
  };
  transaction<T>(fn: () => T): { immediate(): T };
}

const schema = [
  `CREATE TABLE IF NOT EXISTS connection_grants (
      id              TEXT PRIMARY KEY,
      actor_id        TEXT NOT NULL,
      service_id      TEXT NOT NULL,
      tool_pattern    TEXT NOT NULL DEFAULT '*',
      expires_at      INTEGER,
      revoked_at      TEXT,
      created_at      TEXT NOT NULL,
      created_by      TEXT NOT NULL,
      note            TEXT
    )`,
  `CREATE INDEX IF NOT EXISTS idx_connection_grants_actor
      ON connection_grants (actor_id, service_id)`,
  `CREATE INDEX IF NOT EXISTS idx_connection_grants_active
      ON connection_grants (actor_id, service_id, created_at) WHERE revoked_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS connection_grant_requests (
      id                    TEXT PRIMARY KEY,
      actor_id              TEXT NOT NULL,
      service_id            TEXT NOT NULL,
      tool_pattern          TEXT NOT NULL DEFAULT '*',
      reason                TEXT,
      requested_expires_at  INTEGER,
      status                TEXT NOT NULL DEFAULT 'pending',
      resolved_at           TEXT,
      resolved_by           TEXT,
      approved_grant_id     TEXT,
      created_at            TEXT NOT NULL
    )`,
  `CREATE TABLE IF NOT EXISTS mcp_tool_calls (
      id            TEXT PRIMARY KEY,
      actor_id      TEXT NOT NULL,
      service_id    TEXT NOT NULL,
      tool_name     TEXT NOT NULL,
      args_summary  TEXT,
      status        TEXT NOT NULL,
      error_kind    TEXT,
      duration_ms   INTEGER NOT NULL,
      grant_id      TEXT,
      caller_kind   TEXT NOT NULL,
      observed_at   TEXT NOT NULL
    )`,
  // A reverse index scan also orders ties by descending rowid.
  `CREATE INDEX IF NOT EXISTS idx_mcp_tool_calls_actor_time
      ON mcp_tool_calls (actor_id, service_id, observed_at)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_tool_calls_observed
      ON mcp_tool_calls (observed_at DESC)`,
];

export function ensureConnectorSchema(db: ConnectorDatabase): void {
  db.transaction(() => {
    for (const statement of schema) db.prepare(statement).run();
    // Replace only our original index, leaving any host-defined variant alone.
    const oldIndex = `CREATE INDEX idx_mcp_tool_calls_actor
      ON mcp_tool_calls (actor_id, service_id)`;
    if (db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'index' AND sql = ?").get(oldIndex)) {
      db.prepare('DROP INDEX main.idx_mcp_tool_calls_actor').run();
    }
  }).immediate();
}
