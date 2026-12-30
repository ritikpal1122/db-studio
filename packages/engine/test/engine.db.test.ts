import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mssqlDriver } from '../src/drivers/mssql.js';
import { mysqlDriver } from '../src/drivers/mysql.js';
import { postgres } from '../src/drivers/postgres.js';
import { UnknownHostKeyError, type DbType } from '../src/index.js';
import { connection, PASSWORDS, testEngine } from './helpers.js';

const LIMITS = { rows: 10, timeoutMs: 5_000 };

describe.each<DbType>(['mysql', 'postgres', 'mssql'])('%s', (type) => {
  const t = testEngine();
  beforeAll(() => t.add(connection(type)));
  afterAll(() => t.done());

  it('lists tables', async () => {
    const tables = await t.engine.claudeTables(type);
    expect(tables.map((x) => x.name)).toEqual(['big', 'projects', 'users']);
    expect(tables.every((x) => x.kind === 'table')).toBe(true);
  });

  it('describes columns, keys and indexes', async () => {
    const d = await t.engine.claudeDescribe(type, 'projects');
    expect(d.columns.map((c) => c.name)).toEqual(['id', 'name', 'status', 'owner_id']);
    expect(d.columns[0]).toMatchObject({ primaryKey: true, nullable: false });
    expect(d.columns[1]).toMatchObject({ primaryKey: false, type: { mysql: 'varchar(255)', postgres: 'character varying(255)', mssql: 'nvarchar(255)' }[type] });
    expect(d.columns[3]!.nullable).toBe(true);
    expect(d.foreignKeys).toEqual([{ name: 'fk_owner', columns: ['owner_id'], toSchema: { mysql: 'shop', postgres: 'public', mssql: 'dbo' }[type], toTable: 'users', toColumns: ['id'] }]);
    expect(d.indexes).toContainEqual({ name: 'idx_status', columns: ['status'], unique: false });
    await expect(t.engine.claudeDescribe(type, 'nope')).rejects.toThrow('no table called');
  });

  it('runs a query', async () => {
    const r = await t.engine.claudeQuery(type, "SELECT p.name, u.name AS owner FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.status = 'active' ORDER BY p.id; -- done");
    expect(r).toMatchObject({ columns: ['name', 'owner'], rows: [['Checkout web', 'Asha'], ['Public API', 'Mira']], truncated: false });
  });

  it('keeps column names when nothing matches', async () => {
    expect(await t.engine.claudeQuery(type, 'SELECT id, name FROM projects WHERE id = -1')).toMatchObject({ columns: ['id', 'name'], rows: [] });
  });

  it('stops at the row limit and still works afterwards', async () => {
    const r = await t.engine.claudeQuery(type, 'SELECT id FROM big ORDER BY id');
    expect([r.rows.length, r.truncated, Number(r.rows[499]![0])]).toEqual([500, true, 500]);
    expect((await t.engine.claudeQuery(type, 'SELECT COUNT(*) FROM big')).rows.map((x) => Number(x[0]))).toEqual([2000]);
  });

  it('explains a query', async () => {
    expect((await t.engine.claudeExplain(type, "SELECT * FROM projects WHERE status = 'x'")).length).toBeGreaterThan(20);
  });

  it('shows the database error without the login', async () => {
    const e = await t.engine.claudeQuery(type, 'SELECT nope FROM projects').catch((x: Error) => x) as Error;
    expect(e.message).toMatch(/nope/);
    expect(e.message).not.toMatch(/reader|127\.0\.0\.1/);
  });

  it('refuses other databases and writes, and records both', async () => {
    await expect(t.engine.claudeQuery(type, type === 'mssql' ? 'SELECT * FROM secrets.dbo.salaries' : 'SELECT * FROM secrets.salaries')).rejects.toThrow();
    await expect(t.engine.claudeQuery(type, 'DELETE FROM projects')).rejects.toThrow('Only SELECT');
    expect(t.engine.history.recent(1)[0]).toMatchObject({ who: 'claude', sql: 'DELETE FROM projects', rows: null });
  });

  it('follows the access level at once', async () => {
    t.engine.connections.save(connection(type, { claudeAccess: 'structure' }));
    expect(await t.engine.claudeTables(type)).toHaveLength(3);
    await expect(t.engine.claudeQuery(type, 'SELECT 1')).rejects.toThrow('structure only');
    await expect(t.engine.claudeExplain(type, 'SELECT 1')).rejects.toThrow('structure only');
    t.engine.connections.save(connection(type, { claudeAccess: 'off' }));
    expect(t.engine.claudeConnections()).toEqual([]);
    await expect(t.engine.claudeTables(type)).rejects.toThrow(`There is no connection called "${type}".`);
    t.engine.connections.save(connection(type));
  });

  it('refuses a login that can write', async () => {
    await t.add(connection(type, { name: 'writer', user: 'writer' }), 'Writer-test-1');
    await expect(t.engine.test('writer')).rejects.toThrow('not read-only');
  });

  // The guard is skipped here: the layers under it have to hold alone, even with a login that can write.
  it('cannot write even without the guard', async () => {
    const c = connection(type);
    const target = { ...c, serverName: c.host, user: 'writer', password: 'Writer-test-1' };
    const d = type === 'mysql' ? mysqlDriver(target) : type === 'postgres' ? postgres(target) : await mssqlDriver(target);
    try {
      for (const sql of ["INSERT INTO users (name) VALUES ('Eve')", "UPDATE projects SET name = 'x'", 'DELETE FROM projects']) await d.read(sql, LIMITS).catch(() => {});
      const count = await d.read("SELECT (SELECT COUNT(*) FROM users), (SELECT COUNT(*) FROM projects WHERE name <> 'x')", LIMITS);
      expect(count.rows[0]!.map(Number)).toEqual([2, 3]);
    } finally { await d.close(); }
  });

  it('stops a slow query', async () => {
    const slow = testEngine({ limits: { rows: 10, timeoutMs: 700 } });
    await slow.add(connection(type));
    const start = Date.now();
    await expect(slow.engine.claudeQuery(type, 'SELECT COUNT(*) FROM big a, big b, big c, big d WHERE a.id + b.id + c.id + d.id = 7')).rejects.toThrow('stopped after');
    expect(Date.now() - start).toBeLessThan(6_000);
    expect((await slow.engine.claudeQuery(type, 'SELECT 1')).rows).toHaveLength(1);
    await slow.done();
  });

  it('works through SSH, after the server key is accepted', async () => {
    const c = connection(type, { name: 'tunnelled', host: type, port: { mysql: 3306, postgres: 5432, mssql: 1433 }[type], ssh: { host: '127.0.0.1', port: 42222, user: 'tunnel' } });
    await t.add(c, 'Reader-test-1', 'Tunnel-test-1');
    const unknown = await t.engine.test('tunnelled').catch((e: unknown) => e);
    expect(unknown).toBeInstanceOf(UnknownHostKeyError);
    t.engine.knownHosts.trust(unknown as UnknownHostKeyError);
    expect((await t.engine.claudeQuery('tunnelled', 'SELECT name FROM users ORDER BY id')).rows).toEqual([['Asha'], ['Mira']]);
  });

  it('never writes a password to disk', () => {
    const files = readdirSync(t.home).map((f) => readFileSync(join(t.home, f), 'latin1')).join();
    expect(files).toContain(type);
    for (const p of PASSWORDS) expect(files).not.toContain(p);
  });
});
