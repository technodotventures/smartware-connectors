import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import * as connectors from '@technodotventures/smartware-connectors';
import * as connections from '@technodotventures/smartware-connectors/connections';
import * as clients from '@technodotventures/smartware-connectors/mcp-clients';
import * as external from '@technodotventures/smartware-connectors/mcp';

for (const entry of [connections, clients, external]) {
  for (const [name, value] of Object.entries(entry)) assert.equal(connectors[name], value);
}

const db = new Database(':memory:');
try {
  connectors.ensureConnectorSchema(db);
  const request = connections.createGrantRequest(db, { actor_id: 'user', service_id: 'github' });
  const approval = connections.approveGrantRequest(db, request.id, 'admin');
  assert.ok(approval);
  assert.deepEqual(connections.checkConnectionGrant(db, 'user', 'github', 'search'), approval.grant);
} finally {
  db.close();
}
