import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import * as connectors from '@technodotventures/smartware-connectors';
import * as connections from '@technodotventures/smartware-connectors/connections';
import * as clients from '@technodotventures/smartware-connectors/mcp-clients';
import * as external from '@technodotventures/smartware-connectors/mcp';

const root = new Map(Object.entries(connectors));
for (const entry of [connections, clients, external]) {
  for (const [name, value] of Object.entries(entry)) assert.equal(root.get(name), value);
}

const db = new Database(':memory:');
try {
  db.defaultSafeIntegers(true);
  connectors.ensureConnectorSchema(db);
  const expires = Date.now() + 60_000;
  const request = connections.createGrantRequest(db, { actor_id: 'user', service_id: 'github', requested_expires_at: expires });
  const approval = connections.approveGrantRequest(db, request.id, 'admin');
  assert.ok(approval);
  assert.equal(approval.grant.expires_at, expires);
  assert.deepEqual(connections.checkConnectionGrant(db, 'user', 'github', 'search'), approval.grant);
  assert.equal(connections.checkConnectionGrant(db, 'user', 'github', 'invalid\uD800'), null);
  connections.revokeConnectionGrant(db, approval.grant.id);
  assert.equal(connections.checkConnectionGrant(db, 'user', 'github', 'search'), null);
} finally {
  db.close();
}
