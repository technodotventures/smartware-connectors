import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConnectorEnv } from '../src/config.js';

export function environment(): ConnectorEnv & Disposable {
  const dataDir = mkdtempSync(join(tmpdir(), 'smartware-connectors-'));
  return {
    dataDir,
    mcpClientEnabled: true,
    mcpDockerCommand: join(dataDir, 'docker'),
    mcpPortBase: 5100,
    [Symbol.dispose]() { rmSync(dataDir, { recursive: true, force: true }); },
  };
}
