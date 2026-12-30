import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, KnownHosts, MemoryStore, type Connection, type DbType, type EngineOptions } from '../src/index.js';

export const PASSWORDS = ['Reader-test-1', 'Writer-test-1', 'Tunnel-test-1'];
const PORTS: Record<DbType, number> = { mysql: 43306, postgres: 45432, mssql: 41433 };

export function connection(type: DbType, extra: Partial<Connection> = {}): Connection {
  return { name: type, environment: 'dev', type, host: '127.0.0.1', port: PORTS[type], database: 'shop', user: 'reader', tls: type === 'postgres' ? 'off' : 'on', claudeAccess: 'results', ...extra };
}

export function testEngine(options: EngineOptions = {}) {
  const home = mkdtempSync(join(tmpdir(), 'db-studio-'));
  const secrets = new MemoryStore();
  const engine = new Engine({ home, secrets, knownHosts: new KnownHosts(join(home, 'known_hosts'), []), ...options });
  return {
    engine, home, secrets,
    async add(c: Connection, password = 'Reader-test-1', ssh?: string) {
      engine.connections.save(c);
      await secrets.set(c.name, 'db', password);
      if (ssh) await secrets.set(c.name, 'ssh', ssh);
    },
    async done() { await engine.closeAll(); rmSync(home, { recursive: true, force: true }); },
  };
}
