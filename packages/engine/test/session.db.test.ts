import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DbType } from '../src/index.js';
import { connection, testEngine } from './helpers.js';

describe.each<DbType>(['mysql', 'postgres', 'mssql'])('%s session', (type) => {
  const t = testEngine();
  const schema = { mysql: 'shop', postgres: 'public', mssql: 'dbo' }[type];
  let s: Awaited<ReturnType<typeof t.engine.openSession>>;
  beforeAll(async () => {
    await t.add(connection(type, { writeUser: 'writer' }));
    await t.secrets.set(type, 'write', 'Writer-test-1');
    await t.add(connection(type, { name: 'prod', environment: 'prod' }));
    s = await t.engine.openSession(type);
  });
  afterAll(async () => { await s.run('ROLLBACK', 1).catch(() => {}); await s.run("DELETE FROM users WHERE name LIKE 'tmp%'", 1); await s.close(); await t.done(); });

  it('reads with a limit, and shows both columns of the same name', async () => {
    const r = await s.run('SELECT a.id, b.id FROM big a JOIN big b ON a.id = b.id ORDER BY a.id', 50);
    expect([r.columns, r.rows.length, r.truncated, r.affected]).toEqual([['id', 'id'], 50, true, null]);
    expect((await s.run('SELECT id FROM users WHERE id < 0', 5))).toMatchObject({ columns: ['id'], rows: [] });
  });

  it('keeps a transaction open between runs', async () => {
    await s.run({ mysql: 'START TRANSACTION', postgres: 'BEGIN', mssql: 'BEGIN TRANSACTION' }[type], 5);
    expect(s.inTransaction).toBe(true);
    expect((await s.run("INSERT INTO users (name) VALUES ('tmp a'), ('tmp b')", 5)).affected).toBe(2);
    expect((await s.run("SELECT * FROM users WHERE name LIKE 'tmp%'", 5)).rows).toHaveLength(2);
    await s.run('ROLLBACK', 5);
    expect(s.inTransaction).toBe(false);
    expect((await s.run("SELECT * FROM users WHERE name LIKE 'tmp%'", 5)).rows).toHaveLength(0);
  });

  it('stops a running query and still works', async () => {
    const slow = s.run('SELECT COUNT(*) FROM big a, big b, big c, big d WHERE a.id + b.id + c.id + d.id = 7', 5).then(() => 'finished', () => 'stopped');
    await new Promise((r) => setTimeout(r, 400));
    await s.cancel();
    expect(await slow).toBe('stopped');
    expect((await s.run('SELECT id FROM users', 5)).rows.length).toBeGreaterThan(1);
  });

  it('stops a query even if you stop it at once, and leaves the next one alone', async () => {
    const slow = s.run('SELECT COUNT(*) FROM big a, big b, big c, big d WHERE a.id + b.id + c.id + d.id = 7', 5).then(() => 'finished', () => 'stopped');
    await s.cancel();
    expect(await Promise.race([slow, new Promise((r) => setTimeout(() => r('still running'), 4000))])).toBe('stopped');
    for (let i = 0; i < 5; i++) expect((await s.run('SELECT id FROM users', 5)).rows.length).toBeGreaterThan(1);
  });

  it('refuses writes on prod', async () => {
    const p = await t.engine.openSession('prod');
    for (const sql of ['DELETE FROM users', "INSERT INTO users (name) VALUES ('tmp')", 'SELECT * INTO x FROM users']) await expect(p.run(sql, 5)).rejects.toThrow('read-only');
    expect((await p.run('SELECT id FROM users', 5)).rows).toHaveLength(2);
    await p.close();
    await expect(t.engine.save('prod', schema, 'users', [{ kind: 'insert', after: { name: 'tmp' } }])).rejects.toThrow('Prod is read-only');
    expect(() => t.engine.connections.save(connection(type, { name: 'prod', environment: 'prod', writeUser: 'x' }))).toThrow('always read-only');
  });

  it('saves grid changes together and undoes them', async () => {
    const read = async () => (await s.run('SELECT id, name, status, owner_id FROM projects ORDER BY id', 50)).rows.map((r) => r.map(String));
    const before = await read();
    const id = (await s.run('SELECT id FROM projects ORDER BY id', 1)).rows[0]![0];
    const saved = await t.engine.save(type, schema, 'projects', [
      { kind: 'update', key: { id }, before: { name: 'Checkout web' }, after: { name: "It's ünï", owner_id: null } },
      { kind: 'insert', after: { name: 'Added' } },
    ]);
    const after = await read();
    expect(after).toHaveLength(4);
    expect(after[0]!.slice(1)).toEqual(["It's ünï", 'active', 'null']);
    expect(after[3]!.slice(1)).toEqual(['Added', 'active', 'null']);
    expect(saved.undo).toHaveLength(2);
    await t.engine.save(type, schema, 'projects', saved.undo!);
    expect(await read()).toEqual(before);
  });

  it('previews a change without keeping it', async () => {
    expect(await t.engine.preview(type, "UPDATE projects SET status = 'gone' WHERE id > 0")).toBe(3);
    expect((await s.run("SELECT id FROM projects WHERE status = 'gone'", 5)).rows).toHaveLength(0);
    for (const sql of ['DROP TABLE projects', 'DELETE FROM projects; COMMIT', 'DELETE FROM projects COMMIT', 'SELECT 1']) await expect(t.engine.preview(type, sql)).rejects.toThrow('Only a single');
    await expect(t.engine.preview('prod', 'DELETE FROM projects')).rejects.toThrow('Prod is read-only');
  });

  it('lets Claude see only the structure through a login that can write', async () => {
    const c = connection(type, { name: 'shared', user: 'writer', sharedLogin: true, claudeAccess: 'structure' });
    await t.add(c, 'Writer-test-1');
    expect((await t.engine.databases('shared'))).toContain('shop');
    expect(await t.engine.claudeTables('shared')).toHaveLength(3);
    await expect(t.engine.claudeQuery('shared', 'SELECT 1')).rejects.toThrow('only its structure');
    expect(() => t.engine.connections.save({ ...c, claudeAccess: 'results' })).toThrow('login that can only read');
    expect(() => t.engine.connections.save({ ...c, environment: 'prod' })).toThrow('Prod needs');
    expect(t.engine.canWrite(c)).toBe(true);
  });

  it('shows a typed change first, runs it on those rows only, and undoes it', async () => {
    const e = t.engine;
    const read = async () => (await s.run('SELECT id, name, status, owner_id FROM projects ORDER BY id', 50)).rows.map((r) => r.map(String));
    const before = await read();
    const plan = await e.planChange(type, "UPDATE projects SET status = 'x', name = CONCAT(name, '''s'), owner_id = NULL WHERE status = 'active' -- mine");
    expect(plan).toMatchObject({ kind: 'update', total: 2, everyRow: false, why: '', changed: ['status', 'name', 'owner_id'] });
    expect(plan.rows.map((r) => r.after)).toEqual([['x', "Checkout web's", null], ['x', "Public API's", null]]);
    expect(await read()).toEqual(before);
    const done = await e.applyChange(plan.id!);
    expect(done.changed).toBe(2);
    expect((await read()).map((r) => r[2])).toEqual(['x', 'paused', 'x']);
    await expect(e.applyChange(plan.id!)).rejects.toThrow('Run it again');
    // Someone else changes one of them, so an undo would overwrite that.
    await s.run("UPDATE projects SET status = 'y' WHERE name = 'Public API''s'", 1);
    await expect(e.undoChange(done.undo)).rejects.toThrow('status is now "y"');
    await s.run("UPDATE projects SET status = 'x' WHERE status = 'y'", 1);
    expect(await e.undoChange(done.undo)).toBe(2);
    expect(await read()).toEqual(before);
    await expect(e.undoChange(done.undo)).rejects.toThrow("can't be undone any more");
  });

  it('refuses a planned change when the rows are no longer the ones shown', async () => {
    const plan = await t.engine.planChange(type, "UPDATE projects SET name = 'z' WHERE status = 'paused'");
    await s.run("UPDATE projects SET status = 'paused' WHERE name = 'Public API'", 1);
    await expect(t.engine.applyChange(plan.id!)).rejects.toThrow('changed after you looked');
    await s.run("UPDATE projects SET status = 'active' WHERE name = 'Public API'", 1);
    expect((await s.run("SELECT * FROM projects WHERE name = 'z'", 5)).rows).toHaveLength(0);
  });

  it('puts deleted rows back, or says first that it cannot', async () => {
    const all = async () => (await s.run('SELECT * FROM projects ORDER BY id', 50)).rows.map((r) => r.map(String));
    const before = await all();
    const plan = await t.engine.planChange(type, 'DELETE FROM projects;');
    expect(plan).toMatchObject({ kind: 'delete', total: 3, everyRow: true });
    if (type === 'mssql') return void expect([plan.id, plan.why]).toEqual([null, "Deleted rows can't be put back on SQL Server."]);
    const done = await t.engine.applyChange(plan.id!);
    expect(await all()).toEqual([]);
    await t.engine.undoChange(done.undo);
    expect(await all()).toEqual(before);
  });

  it('says so when a typed change cannot be listed or undone', async () => {
    const plan = (sql: string) => t.engine.planChange(type, sql);
    expect(await plan('UPDATE big SET id = id + 5000 WHERE id > 1990')).toMatchObject({ id: null, total: 10, why: expect.stringContaining(type === 'postgres' ? 'no primary key' : 'changes the key') });
    expect(await plan('DELETE FROM big')).toMatchObject({ id: null, total: 2000, everyRow: true, why: expect.stringContaining('more than 500') });
    expect(await plan('DELETE FROM projects WHERE id < 0')).toMatchObject({ id: null, total: 0, why: '' });
    expect(await plan("WITH a AS (SELECT 1 AS n) DELETE FROM projects WHERE id IN (SELECT n FROM a)")).toMatchObject({ id: null, total: null, why: expect.stringContaining('too complex') });
    await expect(plan('UPDATE projects SET nope = 1')).rejects.toThrow('no column called "nope"');
    await expect(t.engine.planChange('prod', 'DELETE FROM projects')).rejects.toThrow('Prod is read-only');
  });

  it('finds an ID in every table it is used in', async () => {
    const r = await t.engine.trace(type, " '2' ");
    expect(r.value).toBe('2');
    expect(r.homes.map((h) => [h.table, h.label])).toEqual(expect.arrayContaining([['projects', 'Mobile app'], ['users', 'Mira']]));
    expect(r.homes.find((h) => h.table === 'projects')!.next).toEqual([{ column: 'owner_id', value: '2' }]);
    // Whether a table counts as small depends on the server's own estimate, so both ways must find the same.
    const rest = await t.engine.traceIn(type, '2', r.slow);
    const all = [...r.hits, ...rest.hits].map((h) => `${h.table}.${h.column} ${h.count}`).sort();
    expect(all).toEqual(['big.id 1', 'projects.id 1', 'projects.owner_id 2', 'users.id 1']);
    const text = await t.engine.trace(type, 'active');
    expect(text.hits.map((h) => `${h.table}.${h.column} ${h.count}`)).toEqual(['projects.status 2']);
    expect((await t.engine.trace(type, "x' OR '1'='1")).hits).toEqual([]);
    expect(await t.engine.traceIn(type, '2', [{ schema, table: 'gone', column: 'id', type: 'int', key: false }, { schema, table: 'users', column: 'id', type: 'bigint', key: true }])).toMatchObject({ hits: [{ table: 'users' }], missed: [{ table: 'gone' }] });
    await expect(t.engine.trace(type, '  ')).rejects.toThrow('Type an ID');
  });

  it('gives every tab a connection, however many there are', async () => {
    const c = connection(type, { name: 'many', user: 'writer', sharedLogin: true, claudeAccess: 'structure' });
    await t.add(c, 'Writer-test-1');
    const tabs = await Promise.all(Array.from({ length: 6 }, () => t.engine.openSession('many')));
    for (const x of tabs) expect((await x.run('SELECT id FROM users', 10)).rows).toHaveLength((await tabs[0]!.run('SELECT id FROM users', 10)).rows.length);
    expect(await t.engine.tables('many')).toHaveLength(3);
    await Promise.all(tabs.map((x) => x.close()));
  });

  it('saves nothing when a row changed in the meantime', async () => {
    const ids = (await s.run('SELECT id FROM projects ORDER BY id', 5)).rows.map((r) => r[0]);
    await expect(t.engine.save(type, schema, 'projects', [
      { kind: 'update', key: { id: ids[0] }, before: { name: 'Checkout web' }, after: { name: 'lost' } },
      { kind: 'update', key: { id: ids[1] }, before: { name: 'Old name' }, after: { name: 'lost' } },
    ])).rejects.toThrow('changed by someone else');
    expect((await s.run("SELECT id FROM projects WHERE name = 'lost'", 5)).rows).toHaveLength(0);
    await expect(t.engine.save(type, schema, 'projects', [{ kind: 'update', key: { id: ids[0] }, before: {}, after: { 'x"; --': 1 } }])).rejects.toThrow('no column');
  });

  it('knows every column, its links and their labels', async () => {
    const owner = (await t.engine.columns(type)).find((c) => c.table === 'projects' && c.name === 'owner_id');
    expect(owner).toMatchObject({ primaryKey: false, toTable: 'users', toColumn: 'id', toSchema: schema });
    const l = await t.engine.labels(type, schema, 'users', 'id', [1, 2]);
    expect(l).toEqual({ column: 'name', labels: expect.arrayContaining([['1', 'Asha'], ['2', 'Mira']]) });
  });
});
