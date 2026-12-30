import { expect, it } from 'vitest';
import { needsLook, singleChange, changesEveryRow, singleTable, statementAt, statements, withoutValues } from '../src/index.js';
import { fits, isIdName, places } from '../src/trace.js';

it('splits statements outside strings and comments', () => {
  const sql = "SELECT ';' ; -- a;b\nSELECT 2;\n\nUPDATE x SET a = 1";
  expect(statements(sql, 'mysql').map((s) => s.text)).toEqual(["SELECT ';' ;", '-- a;b\nSELECT 2;', 'UPDATE x SET a = 1']);
  expect(statementAt(sql, sql.length, 'mysql')?.text).toBe('UPDATE x SET a = 1');
  expect(statementAt(sql, 3, 'mysql')?.text).toBe("SELECT ';' ;");
  expect(statements("SELECT 'open; x", 'mysql')).toHaveLength(1);
});
it.each([
  ['DELETE FROM a', true], ['UPDATE a SET b = (SELECT 1 FROM c WHERE d = 1)', true], ['DELETE FROM a WHERE id = 1', false], ['SELECT 1', false],
  ['SELECT 1; delete from a;', true], ['WITH x AS (SELECT 1 WHERE 1=1) DELETE FROM a', true],
])('%s changes every row: %s', (sql, yes) => expect(changesEveryRow(sql, 'postgres')).toBe(yes));
it('finds the table that can be edited', () => {
  expect(singleTable('SELECT * FROM `a b` WHERE x = 1 ORDER BY id LIMIT 5;', 'mysql')).toEqual({ schema: null, table: 'a b' });
  expect(singleTable('select top 100 * from [dbo].[t]', 'mssql')).toEqual({ schema: 'dbo', table: 't' });
  for (const s of ['SELECT id FROM a', 'SELECT * FROM a, b', 'SELECT * FROM a JOIN b ON 1=1', 'SELECT * FROM a x', 'SELECT * FROM (SELECT 1) t', 'SELECT * FROM a WHERE 1=1 UNION SELECT * FROM b']) expect(singleTable(s, 'postgres')).toBeNull();
});
it('removes values and comments', () => {
  expect(withoutValues("SELECT a FROM t WHERE email = 'x@y.z' AND n = 42 -- Bob", 'postgres')).toBe("SELECT a FROM t WHERE email = '…' AND n = 0");
});

it('takes apart only changes whose rows can be found with certainty', () => {
  expect(singleChange("UPDATE Projects SET Name = 'a, b', status = IF(1, 2, 3) WHERE id = 1 OR (id = 2) -- x", 'mysql')).toEqual({ kind: 'update', schema: null, table: 'Projects', ref: 'Projects', set: ['Name', 'status'], where: 'id = 1 OR (id = 2)' });
  expect(singleChange('delete from "Sales"."Order";', 'postgres')).toEqual({ kind: 'delete', schema: 'Sales', table: 'Order', ref: '"Sales"."Order"', set: [], where: '' });
  expect(singleChange('UPDATE Users SET Name = 1', 'postgres')).toMatchObject({ table: 'users', set: ['name'] });
  for (const sql of [
    'UPDATE a JOIN b ON a.x = b.x SET a.y = 1', 'UPDATE a, b SET y = 1', 'UPDATE a x SET y = 1', 'UPDATE a SET y = 1 LIMIT 3', 'UPDATE a SET y = 1 ORDER BY z LIMIT 1', 'UPDATE IGNORE a SET y = 1',
    'DELETE a FROM a JOIN b', 'DELETE FROM a USING b', 'DELETE FROM a WHERE x = 1 LIMIT 1', 'DELETE FROM a WHERE RAND() < 0.5', 'DELETE FROM a WHERE id = @id', 'DELETE FROM a; DELETE FROM b', 'UPDATE a SET a.y = 1', 'UPDATE a SET y = 1 WHERE', 'INSERT INTO a VALUES (1)',
  ]) expect(singleChange(sql, 'mysql'), sql).toBeNull();
  for (const sql of ['UPDATE a SET y = 1 WHERE x = 1 DELETE FROM b', 'UPDATE a SET y = 1 FROM b', 'DELETE TOP (5) FROM a', 'DELETE FROM #tmp', 'UPDATE a SET y = 1 OUTPUT deleted.y WHERE x = 1', 'DELETE FROM a WHERE x = 1 SELECT 1']) expect(singleChange(sql, 'mssql'), sql).toBeNull();
  for (const sql of ['UPDATE a SET y = 1 RETURNING *', 'UPDATE ONLY a SET y = 1', 'UPDATE a SET (x, y) = (1, 2)', 'DELETE FROM a WHERE CURRENT OF c']) expect(singleChange(sql, 'postgres'), sql).toBeNull();
});

it('asks before SQL that changes or removes what is there', () => {
  for (const sql of ['update a set b = 1', 'DROP TABLE a', 'TRUNCATE a', 'ALTER TABLE a DROP COLUMN b', 'WITH x AS (SELECT 1) DELETE FROM a']) expect(needsLook(sql, 'postgres'), sql).toBe(true);
  for (const sql of ['SELECT * FROM a FOR UPDATE', "INSERT INTO a VALUES ('delete')", 'CREATE TABLE a (b INT REFERENCES c ON DELETE CASCADE)', 'ALTER TABLE a ADD b INT', 'BEGIN', 'WITH x AS (SELECT 1) SELECT * FROM x']) expect(needsLook(sql, 'postgres'), sql).toBe(false);
  expect(needsLook('SELECT 1 DELETE FROM a', 'mssql')).toBe(true);
});

it('searches only columns that can hold the ID, and big tables without an index last', () => {
  expect(['bigint', 'int unsigned', 'varchar(26)', 'text'].map((x) => fits(x, '3000000000'))).toEqual([true, true, true, true]);
  expect(['int', 'smallint', 'varchar(5)', 'uuid', 'json', 'tinyint(1)', 'decimal(10,2)'].map((x) => fits(x, '3000000000'))).toEqual(Array(7).fill(false));
  expect(['bigint', 'char(26)', 'uuid'].map((x) => fits(x, '01ARZ3NDEKTSV4RRFFQ69G5FAV'))).toEqual([false, true, false]);
  expect(['id', 'project_id', 'createdBy', 'uuid', 'valid', 'paid', 'monkey', 'name'].map(isIdName)).toEqual([true, true, true, true, false, false, false, false]);
  const col = (table: string, name: string, type = 'char(26)', primaryKey = false) => ({ schema: 's', table, name, type, primaryKey, toSchema: null, toTable: null, toColumn: null });
  const table = (name: string, estimatedRows: number | null, kind: 'table' | 'view' = 'table') => ({ schema: 's', name, kind, estimatedRows });
  const r = places('mysql', 'abc', [table('a', 9e6), table('b', 10), table('v', null, 'view')], [col('a', 'id', undefined, true), col('a', 'b_id'), col('a', 'note'), col('b', 'a_id'), col('b', 'note'), col('v', 'a_id')], [{ schema: 's', table: 'a', column: 'id' }]);
  expect(r.quick.map((p) => `${p.table}.${p.column} ${p.key}`)).toEqual(['a.id true', 'b.a_id false']);
  expect(r.slow.map((p) => `${p.table}.${p.column}`)).toEqual(['a.b_id']);
});
