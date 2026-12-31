import { expect, it } from 'vitest';
import type { SchemaColumn } from '@db-studio/engine';
import { Claude, describe as schemaText, errorWithoutValues } from '../src/main/claude.js';
import { connectProblem, csv, json } from '../src/shared/text.js';
import { arrange, busiest, findLinks, HIGH, nameOf } from '../src/renderer/map.js';
import { groupTables, literal, opsFor, pillColumns, prettyJson, quote, ruleSql, search, simpleFilter } from '../src/renderer/lib.js';

const col = (name: string, type: string, table = 'projects'): SchemaColumn => ({ schema: 'shop', table, name, type, primaryKey: name === 'id', toSchema: null, toTable: null, toColumn: null });
const columns = [col('id', 'bigint'), col('name', 'varchar(255)'), col('status', 'varchar(20)'), col('test_cases', 'int')];

it('understands simple filters and leaves the rest to Claude', () => {
  const f = (q: string) => simpleFilter(q, 'mysql', columns, { status: ['active', 'paused'] });
  expect(f('active with test cases over 100')).toBe("status = 'active'\n  AND test_cases > 100");
  expect(f("name contains o'neil\\")).toBe("name LIKE '%o''neil\\\\%'");
  expect(f('name is empty')).toBe('name IS NULL');
  expect(f('which projects had no runs')).toBeNull();
});
it('turns a picked column, condition and value into SQL', () => {
  const f = (type: 'mysql' | 'postgres' | 'mssql', columnType: string, op: Parameters<typeof ruleSql>[2], v = '') => Object.values(ruleSql(type, col('c', columnType), op, v))[0];
  expect(f('mysql', 'varchar(20)', 'is', "o'neil")).toBe("c = 'o''neil'");
  expect(f('mysql', 'varchar(20)', 'not', 'x')).toBe("(c <> 'x' OR c IS NULL)");
  expect(f('mysql', 'varchar(20)', 'contains', '50%_a')).toBe("c LIKE '%50!%!_a%' ESCAPE '!'");
  expect(f('postgres', 'jsonb', 'lacks', 'x')).toBe("(c::text NOT ILIKE '%x%' OR c IS NULL)");
  expect(f('mysql', 'bigint', 'in', '1, 2,')).toBe('c IN (1, 2)');
  expect([f('mysql', 'bigint', 'is', 'abc'), f('mysql', 'bigint', 'over', ' '), f('mysql', 'datetime', 'is', '2026-02-31')]).toEqual(['Enter a number', 'Enter a value', 'Enter a date, such as 2026-12-30']);
  expect(f('mysql', 'datetime', 'is', '2026-12-31')).toBe("c >= '2026-12-31'\n  AND c < '2027-01-01'");
  expect([f('mysql', 'datetime', 'over', '2026-12-31'), f('mysql', 'date', 'over', '2026-12-31'), f('mysql', 'datetime', 'most', '2026-12-31 10:00')]).toEqual(["c >= '2027-01-01'", "c > '2026-12-31'", "c <= '2026-12-31 10:00'"]);
  expect([f('mysql', 'int', 'null'), f('mysql', 'int', 'filled')]).toEqual(['c IS NULL', 'c IS NOT NULL']);
  expect(opsFor('blob').map(([o]) => o)).toEqual(['null', 'filled']);
});
it('writes names and values safely', () => {
  expect([quote('mysql', 'a`b'), quote('mssql', 'a]b'), quote('postgres', 'Order'), quote('mysql', 'order'), quote('mysql', 'ok_1')]).toEqual(['`a``b`', '[a]]b]', '"Order"', '`order`', 'ok_1']);
  expect([literal('mssql', 'ü'), literal('postgres', "\\'"), literal('mysql', "\\'"), literal('mysql', null)]).toEqual(["N'ü'", "'\\'''", "'\\\\'''", 'NULL']);
});
it('groups tables that share a first word', () => {
  const t = (name: string) => ({ schema: 'shop', name, kind: 'table' as const, estimatedRows: null });
  const groups = (names: string[]) => groupTables(names.map(t), ['shop.a_2'], 'shop').map((g) => [g.name, g.items.length]);
  const many = Array.from({ length: 30 }, (_, i) => `a_${i}`);
  expect(groups([...many, 'b_1'])).toEqual([['Pinned', 1], ['Other tables', 1], ['a', 30]]);
  expect(groups(['a_1', 'a_2', 'a_3', 'b_1'])).toEqual([['Pinned', 1], ['Tables', 4]]);
});
it('shows short repeated words as labels, but not sentences', () => {
  const result = { columns: ['status', 'note'], rows: Array.from({ length: 12 }, (_, i) => [i % 2 ? 'paid' : 'in progress', i % 2 ? 'Leave at the door' : null]) } as unknown as Parameters<typeof pillColumns>[0];
  expect(Object.keys(pillColumns(result, new Map([['status', 'varchar(20)'], ['note', 'varchar(200)']]), new Set()))).toEqual(['status']);
});
it('puts the exact name first when searching', () => {
  expect(search(['acme_dev_myshop', 'acme_myshop', 'shop_old', 'shop', 'x'], 'SHOP ', (x) => x)).toEqual(['shop', 'shop_old', 'acme_dev_myshop', 'acme_myshop']);
});
it('exports text that other programs can read', () => {
  expect(csv(['a', 'b'], [['x,"y"', null], ['1\n2', new Date(0)]])).toBe('a,b\n"x,""y""",\n"1\n2",1970-01-01 00:00:00\n');
  expect(JSON.parse(json(['id', 'id'], [[1, '2']]))).toEqual([{ id: 1, id_2: '2' }]);
});
it('hides values in errors but keeps names', () => {
  const known = new Set(['email', 'users', 'uk_email']);
  expect(errorWithoutValues("Duplicate entry 'bob@x.io' for key 'users.uk_email'", known)).toBe("Duplicate entry '…' for key 'users.uk_email'");
  expect(errorWithoutValues('Key (email)=(bob@x.io) already exists, 9876543210', known)).toBe('Key (email)=(…) already exists, 0');
});
it('sends Claude nothing when off, and no values at structure only', async () => {
  const sent: string[] = [];
  const at = (claudeAccess: string) => new Claude({ connections: { get: () => ({ name: 'x', type: 'mysql', claudeAccess }) }, columns: async () => columns, canWrite: () => false } as never, '', async (_h, _s, p) => { sent.push(p); return '```sql\nSELECT 1\n```'; });
  await expect(at('off').ask('x', 'hi', '')).rejects.toThrow('Claude is off');
  expect(sent).toEqual([]);
  expect(await at('structure').ask('x', 'hi', "SELECT 'secret-1'")).toBe('SELECT 1');
  await at('structure').fix('x', "SELECT * FROM projects WHERE nam = 'secret-1'", "bad 'secret-1'");
  await at('structure').explain('x', "SELECT 'secret-1'");
  expect(sent.join()).toContain('projects(id bigint PK');
  expect(sent.join()).not.toContain('secret-1');
});
it('keeps a very large schema short, with the matching tables first', () => {
  const many = Array.from({ length: 3000 }, (_, i) => [col('id', 'bigint', `t${i}`), col('some_longer_column', 'varchar(255)', `t${i}`)]).flat();
  const s = schemaText([...many, col('id', 'bigint', 'invoices')], 'show unpaid invoices');
  expect(s.startsWith('shop.invoices(')).toBe(true);
  expect(s.length).toBeLessThan(85_000);
});

it('says what to do when a server cannot be reached', () => {
  expect(connectProblem('connect ETIMEDOUT')).toBe("The server didn't answer. Check that your internet or VPN is on, then try again.");
  expect(connectProblem('connection timeout')).toMatch(/^The server didn't answer/);
  expect(connectProblem('connect ECONNREFUSED 127.0.0.1:1')).toMatch(/^Nothing is listening/);
  expect(connectProblem("Can't connect to the SSH server. getaddrinfo ENOTFOUND db.test")).toMatch(/^Can't connect to the SSH server\. The host name wasn't found/);
  expect(connectProblem("Unknown column 'connect' in 'field list'")).toBe("Unknown column 'connect' in 'field list'");
});

const table = (name: string) => ({ schema: 'shop', name, kind: 'table' as const, estimatedRows: null });
const points = (from: string, name: string, to: string): SchemaColumn => ({ ...col(name, 'bigint', from), toSchema: 'shop', toTable: to, toColumn: 'id' });

it('finds declared and likely links between tables', () => {
  const names = ['orders', 'customers', 'categories', 'notes', 'boxes'];
  const links = findLinks([...names.map(table), { ...table('report'), kind: 'view' }], [
    ...names.map((n) => col('id', 'bigint', n)), points('orders', 'customer_id', 'customers'),
    col('order_id', 'bigint(20) unsigned', 'notes'), col('category_id', 'bigint', 'notes'), col('boxId', 'bigint', 'notes'),
    // No such table, another type, the table itself, and a view.
    col('owner_id', 'bigint', 'notes'), col('customer_id', 'varchar(36)', 'notes'), col('order_id', 'bigint', 'orders'), col('order_id', 'bigint', 'report'),
  ]);
  expect(links.map((l) => [nameOf(l.from), l.columns[0]!.from, nameOf(l.to), l.likely])).toEqual([
    ['orders', 'customer_id', 'customers', false], ['notes', 'order_id', 'orders', true], ['notes', 'category_id', 'categories', true], ['notes', 'boxId', 'boxes', true],
  ]);
  expect(nameOf(busiest(links)!)).toBe('notes');
});

it('arranges a big database without two boxes on top of each other', () => {
  const names = Array.from({ length: 160 }, (_, i) => `some_table_${i}`);
  const links = findLinks(names.map(table), names.slice(1).flatMap((n, i) => (i % 9 === 8 ? [] : [points(n, 'a_id', names[Math.floor(i / 7)]!), points(n, 'b_id', names[(i * 13) % 40]!)])));
  const start = performance.now();
  const { spots, width, height } = arrange(links);
  expect(performance.now() - start).toBeLessThan(1500);
  expect(new Set(spots.map((s) => s.id))).toEqual(new Set(links.filter((l) => l.from !== l.to).flatMap((l) => [l.from, l.to])));
  const clash = spots.flatMap((a, i) => spots.slice(i + 1).filter((b) => Math.abs(a.x - b.x) < (a.w + b.w) / 2 && Math.abs(a.y - b.y) < HIGH));
  expect(clash).toEqual([]);
  expect(spots.every((s) => s.x >= 0 && s.y >= 0 && s.x <= width && s.y <= height)).toBe(true);
});

it('lays out JSON without changing a value', () => {
  const show = (t: string) => prettyJson(t)?.map((p) => p.text).join('') ?? null;
  expect(show('{"a":1,"b":[true,null],"c":{},"d":[]}')).toBe('{\n  "a": 1,\n  "b": [\n    true,\n    null\n  ],\n  "c": {},\n  "d": []\n}');
  expect(show('{"id":12345678901234567890,"s":"a, \\"{b}\\": c"}')).toBe('{\n  "id": 12345678901234567890,\n  "s": "a, \\"{b}\\": c"\n}');
  expect(prettyJson('{"a":"b"}')!.filter((p) => p.kind).map((p) => p.kind)).toEqual(['key', 'str']);
  expect([show('12'), show('[draft] notes'), show('{"a":'), show('')]).toEqual([null, null, null, null]);
});
