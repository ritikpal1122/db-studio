import pg from 'pg';
import Cursor from 'pg-cursor';
import { isRead } from '../sql.js';
import { DbStudioError, type RunResult, type SchemaColumn, type TableDetail, type TableInfo } from '../types.js';
import { group, POOL, type Driver, type Limits, type Session, type Target } from './driver.js';

export function postgres(t: Target): Driver {
  const options: pg.PoolConfig = {
    host: t.host, port: t.port, database: t.database, user: t.user, password: t.password,
    max: POOL.max, idleTimeoutMillis: POOL.idleMs, connectionTimeoutMillis: POOL.connectMs, application_name: 'DB Studio',
    ssl: t.tls === 'off' ? false : { rejectUnauthorized: t.tls === 'verify', servername: t.serverName },
    // Keep big numbers, exact dates and JSON as the database wrote them.
    types: { getTypeParser: (oid: number, format?: 'text' | 'binary') => ([114, 1082, 1083, 1114, 1184, 1266, 3802].includes(oid) ? (v: string) => v : pg.types.getTypeParser(oid, format as 'text')) } as never,
  };
  const pool = new pg.Pool(options);
  const sessions = new Set<pg.Client>();
  // An idle connection that drops must not end the process.
  pool.on('error', () => {});

  async function readOnly<R>(timeoutMs: number, work: (c: pg.PoolClient) => Promise<R>): Promise<R> {
    const c = await pool.connect();
    let broken = false;
    try {
      // One trip instead of three.
      await c.query(`BEGIN READ ONLY; SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}; SET LOCAL standard_conforming_strings = on`);
      return await work(c);
    } catch (e) {
      if ((e as { code?: string }).code === '57014') throw new DbStudioError(`The query was stopped after ${timeoutMs / 1000} seconds.`);
      throw e;
    } finally {
      await c.query('ROLLBACK').catch(() => { broken = true; });
      c.release(broken);
    }
  }
  const rows = <R>(sql: string, args: unknown[] = []) => readOnly(30_000, async (c) => (await c.query(sql, args)).rows as R[]);

  async function openSession(ro: boolean): Promise<Session> {
    // Not from the pool: a tab keeps its connection, and a few tabs would leave none for anything else.
    const c = new pg.Client(options);
    let status = 'I';
    let gone = false;
    (c as unknown as { connection: { on(e: string, f: (m: { status: string }) => void): void } }).connection.on('readyForQuery', (m) => { status = m.status; });
    c.on('error', () => { gone = true; });
    await c.connect();
    sessions.add(c);
    const pid = (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    if (ro) await c.query('SET default_transaction_read_only = on');
    return {
      get inTransaction() { return status !== 'I'; },
      async run(sql, maxRows): Promise<RunResult> {
        const start = performance.now();
        const time = () => performance.now() - start;
        if (isRead(sql, 'postgres')) {
          const cursor = c.query(new Cursor(sql, [], { rowMode: 'array' } as never));
          try {
            const { rows: found, fields } = await new Promise<{ rows: unknown[][]; fields: { name: string }[] }>((resolve, reject) =>
              cursor.read(maxRows + 1, (e: Error | undefined, r: unknown, result: unknown) => (e ? reject(e) : resolve({ rows: r as unknown[][], fields: (result as { fields: { name: string }[] }).fields }))));
            return { columns: fields.map((f) => f.name), rows: found.slice(0, maxRows), truncated: found.length > maxRows, durationMs: time(), affected: null };
          } finally { await cursor.close().catch(() => {}); }
        }
        const all = await c.query({ text: sql, rowMode: 'array' }) as unknown as pg.QueryArrayResult | pg.QueryArrayResult[];
        const r = Array.isArray(all) ? all.at(-1)! : all;
        return { columns: r.fields.map((f) => f.name), rows: (r.rows as unknown[][]).slice(0, maxRows), truncated: r.rows.length > maxRows, durationMs: time(), affected: r.fields.length ? null : r.rowCount };
      },
      cancel: async () => { await pool.query('SELECT pg_cancel_backend($1)', [pid]); },
      async close() { if (!gone) { gone = true; sessions.delete(c); void c.end().catch(() => {}); } },
    };
  }

  return {
    openSession,
    dialect: { name: (id) => `"${id.replaceAll('"', '""')}"`, value: (n) => `$${n}`, lockTable: '', lockEnd: ' FOR UPDATE' },
    async transaction(work, timeoutMs) {
      const c = await pool.connect();
      let broken = false;
      try {
        await c.query(timeoutMs ? `BEGIN; SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}` : 'BEGIN');
        const r = await work({
          async run(text, values) {
            const q = await c.query({ text, values, rowMode: 'array' });
            return { columns: q.fields.map((f) => f.name), rows: q.rows as unknown[][], affected: q.rowCount ?? 0, insertId: null };
          },
        });
        await c.query('COMMIT');
        return r;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => { broken = true; });
        throw e;
      } finally { c.release(broken); }
    },
    select: (text, values) => readOnly(30_000, async (c) => { const q = await c.query({ text, values, rowMode: 'array' }); return { columns: q.fields.map((f) => f.name), rows: q.rows as unknown[][] }; }),
    generated: async (schema, table) => (await rows<{ name: string }>("SELECT a.attname AS name FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND a.attgenerated <> ''", [schema, table])).map((r) => r.name),
    async hasSideEffects(schema, table) {
      const [r] = await rows<{ yes: boolean }>(`SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = c.oid AND NOT tgisinternal) OR EXISTS (SELECT 1 FROM pg_constraint WHERE confrelid = c.oid AND contype = 'f' AND (confdeltype IN ('c','n','d') OR confupdtype IN ('c','n','d'))) AS yes
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`, [schema, table]);
      return r?.yes ?? true;
    },
    indexed: () => rows(`SELECT DISTINCT n.nspname AS schema, c.relname AS table, a.attname AS column FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0] WHERE i.indisvalid AND i.indpred IS NULL AND n.nspname NOT LIKE 'pg\\_%'`),
    allColumns: () => rows<SchemaColumn>(`
      SELECT n.nspname AS schema, c.relname AS table, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
        EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY (i.indkey)) AS "primaryKey",
        tn.nspname AS "toSchema", tc.relname AS "toTable", ta.attname AS "toColumn"
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN LATERAL (SELECT confrelid, confkey[1] AS dst FROM pg_constraint WHERE contype = 'f' AND conrelid = c.oid AND conkey = ARRAY[a.attnum] ORDER BY conname LIMIT 1) k ON true
      LEFT JOIN pg_class tc ON tc.oid = k.confrelid LEFT JOIN pg_namespace tn ON tn.oid = tc.relnamespace LEFT JOIN pg_attribute ta ON ta.attrelid = k.confrelid AND ta.attnum = k.dst
      WHERE c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition AND a.attnum > 0 AND NOT a.attisdropped AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
      ORDER BY 1, 2, a.attnum`),
    databases: async () => (await rows<{ name: string }>("SELECT datname AS name FROM pg_database WHERE datallowconn AND NOT datistemplate AND has_database_privilege(datname, 'CONNECT') ORDER BY 1")).map((r) => r.name),
    otherDatabases: async () => [], // One Postgres connection can only ever reach its own database.

    async writePermission() {
      const [r] = await rows<{ admin: boolean; server: boolean; tables: string | null; schemas: string | null; routines: string | null }>(`
        WITH mine AS (SELECT oid, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolname FROM pg_roles WHERE pg_has_role(current_user, oid, 'MEMBER')),
        ns AS (SELECT oid, nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema')
        SELECT (SELECT bool_or(rolsuper OR rolcreaterole OR rolcreatedb) FROM mine) AS admin,
          (SELECT bool_or(rolname IN ('pg_write_server_files', 'pg_execute_server_program', 'pg_signal_backend')) FROM mine) AS server,
          (SELECT min(c.relname) FROM pg_class c JOIN ns ON ns.oid = c.relnamespace, mine WHERE c.relkind IN ('r','p','v','m','f')
             AND (has_any_column_privilege(mine.oid, c.oid, 'INSERT, UPDATE') OR has_table_privilege(mine.oid, c.oid, 'DELETE, TRUNCATE'))) AS tables,
          (SELECT min(ns.nspname) FROM ns, mine WHERE has_schema_privilege(mine.oid, ns.oid, 'CREATE')) AS schemas,
          (SELECT min(p.proname) FROM pg_proc p JOIN ns ON ns.oid = p.pronamespace, mine WHERE p.prosecdef AND has_function_privilege(mine.oid, p.oid, 'EXECUTE')) AS routines`);
      if (r?.admin) return 'it is an administrator';
      if (r?.server) return 'it can act on the server itself';
      if (r?.tables) return `it can change the table "${r.tables}"`;
      if (r?.schemas) return `it can create tables in the schema "${r.schemas}"`;
      if (r?.routines) return `it can run "${r.routines}", which works with its owner's permissions`;
      return null;
    },

    listTables: () => rows<TableInfo>(`
      SELECT n.nspname AS schema, c.relname AS name, CASE WHEN c.relkind IN ('v','m') THEN 'view' ELSE 'table' END AS kind,
        CASE WHEN c.relkind IN ('r','p','m') AND c.reltuples >= 0 THEN c.reltuples::float8 END AS "estimatedRows"
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
        AND has_schema_privilege(n.oid, 'USAGE') ORDER BY 1, 2`),

    async describeTable(schema, table): Promise<TableDetail | null> {
      const [found] = await rows<{ oid: number; schema: string; name: string }>(`
        SELECT c.oid::int8::text AS oid, n.nspname AS schema, c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r','p','v','m','f') AND c.relname = $1 AND ($2::text IS NULL AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' OR n.nspname = $2)
        ORDER BY n.nspname = 'public' DESC, 2 LIMIT 1`, [table, schema]);
      if (!found) return null;
      const id = [found.oid];
      const columns = await rows<TableDetail['columns'][number]>(`
        SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS default,
          EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY (i.indkey)) AS "primaryKey"
        FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, id);
      const keys = await rows<{ name: string; column: string; toSchema: string; toTable: string; toColumn: string }>(`
        SELECT k.conname AS name, a.attname AS column, tn.nspname AS "toSchema", tc.relname AS "toTable", ta.attname AS "toColumn"
        FROM pg_constraint k CROSS JOIN LATERAL unnest(k.conkey, k.confkey) WITH ORDINALITY u(src, dst, pos)
        JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.src JOIN pg_attribute ta ON ta.attrelid = k.confrelid AND ta.attnum = u.dst
        JOIN pg_class tc ON tc.oid = k.confrelid JOIN pg_namespace tn ON tn.oid = tc.relnamespace
        WHERE k.contype = 'f' AND k.conrelid = $1::oid ORDER BY k.conname, u.pos`, id);
      const indexes = await rows<{ name: string; columns: string[]; unique: boolean }>(`
        SELECT ic.relname AS name, i.indisunique AS unique, ARRAY(SELECT pg_get_indexdef(i.indexrelid, g, true) FROM generate_series(1, i.indnkeyatts) g ORDER BY g) AS columns
        FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid WHERE i.indrelid = $1::oid ORDER BY 1`, id);
      return {
        schema: found.schema, name: found.name, columns, indexes,
        foreignKeys: group(keys).map((g) => ({ name: g[0]!.name, columns: g.map((k) => k.column), toSchema: g[0]!.toSchema, toTable: g[0]!.toTable, toColumns: g.map((k) => k.toColumn) })),
      };
    },

    read: (sql, limits: Limits) => readOnly(limits.timeoutMs, async (c) => {
      const start = performance.now();
      // A cursor accepts nothing but a query, and only the rows that are needed leave the server.
      await c.query(`DECLARE db_studio NO SCROLL CURSOR FOR ${sql.replace(/[;\s]+$/, '')}\n`);
      const r = await c.query({ text: `FETCH ${limits.rows + 1} FROM db_studio`, rowMode: 'array' });
      return { columns: r.fields.map((f) => f.name), rows: r.rows.slice(0, limits.rows), truncated: r.rows.length > limits.rows, durationMs: performance.now() - start };
    }),

    explain: (sql, timeoutMs) => readOnly(timeoutMs, async (c) => (await c.query({ text: `EXPLAIN ${sql.replace(/[;\s]+$/, '')}\n`, rowMode: 'array' })).rows.map((r) => (r as unknown as string[])[0]).join('\n')),

    close: async () => { for (const c of sessions) void c.end().catch(() => {}); sessions.clear(); await pool.end(); },
  };
}
