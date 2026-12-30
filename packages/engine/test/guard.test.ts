import { describe, expect, it } from 'vitest';
import { checkClaudeQuery } from '../src/guard.js';
import type { DbType } from '../src/types.js';

const all: DbType[] = ['mysql', 'postgres', 'mssql'];
const verdict = (type: DbType, sql: string) => checkClaudeQuery(sql, { type, database: 'shop', otherDatabases: ['secrets', 'master', 'mysql', 'information_schema'] });

describe('allows reads', () => {
  const ok: [DbType[], string][] = [
    [all, 'SELECT * FROM projects'],
    [all, "select p.name, count(*) c from projects p join users u on u.id = p.owner_id where p.status in ('active','paused') group by p.name order by c desc;"],
    [all, "SELECT 'DROP TABLE x; DELETE FROM y' AS note -- update later\n"],
    [all, 'WITH a AS (SELECT id FROM projects) SELECT max(id) FROM a'],
    [all, "SELECT 'it''s' AS s /* delete */"],
    [['mysql'], "SELECT `delete`, 'a\\'; DROP TABLE x' FROM projects LIMIT 5 # drop"],
    [['mysql'], 'SELECT * FROM shop.projects'],
    [['postgres'], `SELECT "update", $$ delete from x; $$ FROM public.projects WHERE created::date > now() - interval '1 day'`],
    [['postgres'], "SELECT E'a\\'; drop' , 1"],
    [['mssql'], 'SELECT TOP (10) [drop], [a]]b] FROM shop.dbo.projects WITH (NOLOCK)'],
    [['mssql'], 'SELECT * FROM projects ORDER BY id OFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY'],
  ];
  for (const [types, sql] of ok) for (const t of types) it(`${t}: ${sql}`, () => expect(verdict(t, sql)).toEqual({ ok: true }));
});

describe('refuses everything else', () => {
  const bad: [DbType[], string][] = [
    [all, ''], [all, '-- nothing'],
    [all, 'DELETE FROM projects'], [all, "UPDATE projects SET name = 'x'"], [all, 'INSERT INTO projects VALUES (1)'],
    [all, 'DROP TABLE projects'], [all, 'TRUNCATE TABLE projects'], [all, 'SET x = 1'], [all, 'BEGIN'], [all, 'COMMIT'],
    [all, 'SELECT 1; DROP TABLE projects'], [all, 'SELECT 1; SELECT 2'],
    [all, "SELECT 'open"], [all, 'SELECT 1 /* open'],
    [all, 'SELECT * INTO copy FROM projects'],
    [all, 'SELECT * FROM projects FOR UPDATE'],
    [all, 'WITH a AS (SELECT 1) DELETE FROM projects'],
    [all, 'SELECT my_function(1)'], [all, 'SELECT * FROM secrets.salaries'], [all, 'SELECT * FROM SECRETS . salaries'],
    [['mysql'], '/*!50000 DROP TABLE projects */'], [['mysql'], 'SELECT 1 /*!50000 INTO OUTFILE "/tmp/x" */'],
    [['mysql'], "SELECT 1 INTO OUTFILE '/tmp/x'"], [['mysql'], "SELECT load_file('/etc/passwd')"], [['mysql'], 'SELECT sleep(100)'],
    [['mysql'], 'SELECT * FROM projects LOCK IN SHARE MODE'], [['mysql'], 'SELECT * FROM `secrets`.`salaries`'],
    [['mysql'], 'SELECT @a := 1'], [['mysql'], 'SELECT 1 --1; DROP TABLE x'], [['mysql'], 'SELECT * FROM mysql.user'],
    [['mysql'], 'SELECT * FROM information_schema.tables'],
    [['postgres'], 'WITH d AS (DELETE FROM projects RETURNING *) SELECT * FROM d'], [['postgres'], 'SELECT * FROM projects FOR NO KEY UPDATE'],
    [['postgres'], 'SELECT * FROM projects FOR KEY SHARE'], [['postgres'], 'SELECT pg_terminate_backend(1)'], [['postgres'], 'SELECT "pg_sleep"(9)'],
    [['postgres'], "SELECT * FROM dblink('x','y')"], [['postgres'], "SELECT pg_catalog.pg_read_file('/etc/passwd')"], [['postgres'], "SELECT nextval('s')"],
    [['postgres'], 'SELECT * FROM pg_authid'], [['postgres'], 'COPY projects TO PROGRAM $$x$$'], [['postgres'], "SELECT 'a\\'; DROP TABLE x; --'"],
    [['postgres'], 'SELECT $a$ open $b$'], [['postgres'], "SELECT U&'\\0061'"],
    [['mssql'], 'SELECT 1 DROP TABLE projects'], [['mssql'], "SELECT 1 EXEC xp_cmdshell 'x'"], [['mssql'], 'SELECT 1 ROLLBACK'], [['mssql'], "SELECT 1 WAITFOR DELAY '1:00'"],
    [['mssql'], 'SELECT NEXT VALUE FOR s'], [['mssql'], "SELECT * FROM OPENQUERY(x, 'y')"], [['mssql'], 'SELECT * FROM secrets.dbo.salaries'], [['mssql'], 'SELECT * FROM secrets..salaries'],
    [['mssql'], 'SELECT * FROM server.shop.dbo.projects'], [['mssql'], 'SELECT * FROM projects WITH (UPDLOCK)'], [['mssql'], 'SELECT * FROM [secrets].dbo.salaries'],
    [['mssql'], 'SELECT dbo.f(1)'], [['mssql'], 'SELECT * FROM sys.objects'],
  ];
  for (const [types, sql] of bad) for (const t of types) it(`${t}: ${sql || '(empty)'}`, () => {
    const v = verdict(t, sql);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason.length).toBeGreaterThan(10);
  });
});
