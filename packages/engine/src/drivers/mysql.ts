import mysql, { type Connection, type Pool, type PoolConnection, type PoolOptions } from 'mysql2';
import { isRead } from '../sql.js';
import { DbStudioError, type QueryResult, type RunResult, type SchemaColumn, type TableDetail, type TableInfo } from '../types.js';
import { group, POOL, type Driver, type Limits, type Session, type Target } from './driver.js';

const HARMLESS = new Set(['USAGE', 'SELECT', 'SHOW VIEW', 'SHOW DATABASES', 'PROCESS', 'REPLICATION CLIENT']);

export function mysqlDriver(t: Target): Driver {
  const options: PoolOptions = {
    host: t.host, port: t.port, database: t.database, user: t.user, password: t.password,
    connectionLimit: POOL.max, maxIdle: POOL.max, idleTimeout: POOL.idleMs, connectTimeout: POOL.connectMs, multipleStatements: false,
    dateStrings: true, jsonStrings: true, supportBigNumbers: true, bigNumberStrings: false,
    // Without TLS, refuse to hand the password to a server that asks for it in the clear.
    ...(t.tls === 'off' ? {} : { ssl: { rejectUnauthorized: t.tls === 'verify', verifyIdentity: t.tls === 'verify', servername: t.serverName } as object }),
    // A server must never be able to read files from this Mac.
    flags: ['-LOCAL_FILES'],
  };
  const pool: Pool = mysql.createPool(options);
  /** The time limit each pooled connection was last set up with. Every round trip counts on a distant server. */
  const ready = new WeakMap<object, number>();

  const run = <R>(c: Connection, sql: string, args: unknown[] = []) => new Promise<R[]>((resolve, reject) =>
    c.query(sql, args as never, (e: unknown, r: unknown) => (e ? reject(e as Error) : resolve(r as R[]))));

  async function readOnly<R>(timeoutMs: number, work: (c: PoolConnection) => Promise<R>): Promise<R> {
    const c = await new Promise<PoolConnection>((resolve, reject) => pool.getConnection((e, conn) => (e ? reject(e) : resolve(conn))));
    let destroyed = false;
    // The server stops SELECTs by itself. This is for a server or tunnel that no longer answers.
    // Destroying the connection doesn't end a waiting query, so this has to.
    let timer!: NodeJS.Timeout;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => { destroyed = true; c.destroy(); reject(new Error('late')); }, timeoutMs + 5_000); });
    late.catch(() => {});
    try {
      const raw = (c as unknown as { connection: object }).connection ?? c;
      // Each statement is then a read-only transaction of its own, so nothing has to be started or ended.
      if (ready.get(raw) !== timeoutMs) {
        await Promise.race([late, run(c, `SET SESSION transaction_read_only = 1, max_execution_time = ${Math.floor(timeoutMs)}, sql_mode = REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', '')`)]);
        ready.set(raw, timeoutMs);
      }
      return await Promise.race([late, work(c)]);
    } catch (e) {
      if (destroyed || (e as { errno?: number }).errno === 3024) throw new DbStudioError(`The query was stopped after ${timeoutMs / 1000} seconds.`);
      throw e;
    } finally {
      clearTimeout(timer);
      if (!destroyed) c.release();
    }
  }
  const rows = <R>(sql: string, args: unknown[] = []) => readOnly(30_000, (c) => run<R>(c, sql, args));

  const connect = () => new Promise<PoolConnection>((resolve, reject) => pool.getConnection((e, conn) => (e ? reject(e) : resolve(conn))));
  /** Rows come as arrays, so two columns with the same name both survive. */
  const arrays = (c: Connection, sql: string, args: unknown[] = []) => new Promise<{ columns: string[]; rows: unknown[][]; affected: number; insertId: string | null; status: number | null; hasRows: boolean }>((resolve, reject) =>
    c.query({ sql, rowsAsArray: true, values: args as never }, (e: unknown, r: unknown, f: unknown) => {
      if (e) return reject(e as Error);
      const fields = (f as { name: string }[] | undefined) ?? [];
      const hasRows = Array.isArray(r);
      const h = hasRows ? null : (r as { affectedRows: number; insertId: number | string; serverStatus: number });
      resolve({ columns: hasRows ? fields.map((x) => x?.name ?? '') : [], rows: hasRows ? (r as unknown[][]) : [], affected: h?.affectedRows ?? 0, insertId: h?.insertId ? String(h.insertId) : null, status: h?.serverStatus ?? null, hasRows });
    }));

  const sessions = new Set<Connection>();
  async function openSession(ro: boolean): Promise<Session> {
    // Not from the pool: a tab keeps its connection, and a few tabs would leave none for anything else.
    const { connectionLimit: _1, maxIdle: _2, idleTimeout: _3, ...own } = options;
    const c = mysql.createConnection(own);
    c.on('error', () => {});
    await new Promise<void>((resolve, reject) => c.connect((e) => (e ? reject(e) : resolve())));
    sessions.add(c);
    let limit: number | 'DEFAULT' = 'DEFAULT';
    let inTransaction = false;
    let stopping: Promise<unknown> | undefined;
    if (ro) await run(c, 'SET SESSION TRANSACTION READ ONLY');
    const id = c.threadId;
    const stop = async () => { const k = await connect(); try { await run(k, `KILL QUERY ${Number(id)}`); } finally { k.release(); } };
    return {
      get inTransaction() { return inTransaction; },
      async run(sql, maxRows): Promise<RunResult> {
        // A stop that arrives late must not hit this statement.
        await stopping?.catch(() => {});
        const read = isRead(sql, 'mysql');
        const want = read ? maxRows + 1 : 'DEFAULT';
        if (want !== limit) { await run(c, `SET SESSION sql_select_limit = ${want}`); limit = want; }
        const start = performance.now();
        if (read) {
          const r = await new Promise<{ columns: string[]; rows: unknown[][] }>((resolve, reject) => {
            const out = { columns: [] as string[], rows: [] as unknown[][] };
            let full = false;
            const q = c.query({ sql, rowsAsArray: true });
            q.on('fields', (f: { name: string }[] | undefined) => { out.columns = (f ?? []).map((x) => x.name); });
            q.on('result', (row: unknown) => { if (out.rows.length <= maxRows) out.rows.push(row as unknown[]); else if (!full) { full = true; stopping = stop(); } });
            q.on('error', (e: Error) => (full ? resolve(out) : reject(e)));
            q.on('end', () => resolve(out));
          });
          return { columns: r.columns, rows: r.rows.slice(0, maxRows), truncated: r.rows.length > maxRows, durationMs: performance.now() - start, affected: null };
        }
        // What you type can set this too, so set it again after anything that isn't a read.
        limit = NaN;
        const r = await arrays(c, sql);
        if (r.status !== null) inTransaction = (r.status & 1) === 1;
        return { columns: r.columns, rows: r.rows.slice(0, maxRows), truncated: r.rows.length > maxRows, durationMs: performance.now() - start, affected: r.hasRows ? null : r.affected };
      },
      cancel: async () => { stopping = stop(); await stopping; },
      close: async () => { sessions.delete(c); c.destroy(); },
    };
  }

  return {
    openSession,
    dialect: { name: (id) => `\`${id.replaceAll('`', '``')}\``, value: () => '?', lockTable: '', lockEnd: ' FOR UPDATE' },
    async transaction(work, timeoutMs) {
      const c = await connect();
      let timer: NodeJS.Timeout | undefined;
      let gone = false;
      const late = new Promise<never>((_, reject) => { if (timeoutMs) timer = setTimeout(() => { gone = true; c.destroy(); reject(new DbStudioError(`Stopped after ${timeoutMs / 1000} seconds, and nothing was saved. Another query may be holding these rows.`)); }, timeoutMs); });
      late.catch(() => {});
      try {
        const r = await Promise.race([late, run(c, 'START TRANSACTION READ WRITE').then(() => work({ run: (sql, args) => arrays(c, sql, args) }))]);
        clearTimeout(timer);
        await run(c, 'COMMIT');
        c.release();
        return r;
      } catch (e) {
        clearTimeout(timer);
        if (!gone) await run(c, 'ROLLBACK').then(() => c.release(), () => c.destroy());
        throw e;
      }
    },
    select: (sql, args) => readOnly(30_000, (c) => arrays(c, sql, args)),
    async cannotRollBack(table) {
      const [r] = await rows<{ name: string }>(`SELECT CONCAT(table_schema, '.', table_name) AS name FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND engine <> 'InnoDB'
        AND ${table ? 'table_schema = DATABASE() AND table_name = ?' : "table_schema NOT IN ('mysql','sys','information_schema','performance_schema')"} LIMIT 1`, table ? [table] : []);
      return r?.name ?? null;
    },
    generated: async (schema, table) => (await rows<{ name: string }>("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND generation_expression <> ''", [schema, table])).map((r) => r.name),
    async hasSideEffects(_schema, table) {
      const [r] = await rows<{ yes: number }>(`SELECT EXISTS (SELECT 1 FROM information_schema.triggers WHERE event_object_schema = DATABASE() AND event_object_table = ?)
        OR EXISTS (SELECT 1 FROM information_schema.referential_constraints WHERE unique_constraint_schema = DATABASE() AND referenced_table_name = ? AND (delete_rule IN ('CASCADE','SET NULL') OR update_rule IN ('CASCADE','SET NULL'))) AS yes`, [table, table]);
      return !!r?.yes;
    },
    indexed: () => rows('SELECT DISTINCT table_schema AS `schema`, table_name AS `table`, column_name AS `column` FROM information_schema.statistics WHERE table_schema = DATABASE() AND seq_in_index = 1 AND column_name IS NOT NULL'),
    allColumns: async () => (await rows<SchemaColumn & { primaryKey: unknown }>(`
      SELECT c.table_schema AS \`schema\`, c.table_name AS \`table\`, c.column_name AS name, c.column_type AS type, c.column_key = 'PRI' AS primaryKey,
        k.referenced_table_schema AS toSchema, k.referenced_table_name AS toTable, k.referenced_column_name AS toColumn
      FROM information_schema.columns c LEFT JOIN (SELECT table_name, column_name, MIN(referenced_table_schema) AS referenced_table_schema, MIN(referenced_table_name) AS referenced_table_name, MIN(referenced_column_name) AS referenced_column_name
        FROM information_schema.key_column_usage u WHERE table_schema = DATABASE() AND referenced_table_name IS NOT NULL
        AND 1 = (SELECT COUNT(*) FROM information_schema.key_column_usage o WHERE o.table_schema = u.table_schema AND o.table_name = u.table_name AND o.constraint_name = u.constraint_name)
        GROUP BY table_name, column_name) k ON k.table_name = c.table_name AND k.column_name = c.column_name
      WHERE c.table_schema = DATABASE() ORDER BY c.table_name, c.ordinal_position`)).map((r) => ({ ...r, primaryKey: !!r.primaryKey })),
    databases: async () => (await rows<{ name: string }>("SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name NOT IN ('information_schema','mysql','performance_schema','sys') ORDER BY 1")).map((r) => r.name),
    otherDatabases: async () => (await rows<{ name: string }>('SELECT schema_name AS name FROM information_schema.schemata')).map((r) => r.name).filter((n) => n !== t.database).concat('information_schema', 'mysql', 'performance_schema', 'sys'),

    writePermission: () => readOnly(30_000, async (c) => {
      const lines = async (sql: string) => (await run<Record<string, string>>(c, sql)).map((r) => Object.values(r)[0]!);
      let grants = await lines('SHOW GRANTS');
      // Roles that are granted but not switched on count too.
      const roles = grants.filter((g) => !/ ON /.test(g)).flatMap((g) => /^GRANT (.+) TO /.exec(g)?.[1] ?? []);
      if (roles.length) grants = await lines(`SHOW GRANTS FOR CURRENT_USER() USING ${roles.join(', ')}`);
      for (const g of grants) {
        const m = /^GRANT (.+?) ON (.+?) TO /.exec(g);
        if (!m) continue;
        const extra = m[1]!.replace(/\([^)]*\)/g, '').split(',').map((p) => p.trim().toUpperCase()).find((p) => !HARMLESS.has(p));
        if (extra) return `it has the ${extra} permission on ${m[2]!.replaceAll('`', '')}`;
        if (/WITH GRANT OPTION/.test(g)) return 'it can give permissions to others';
      }
      return null;
    }),

    listTables: () => rows<TableInfo>(`
      SELECT table_schema AS \`schema\`, table_name AS name, IF(table_type = 'VIEW', 'view', 'table') AS kind, CAST(table_rows AS DOUBLE) AS estimatedRows
      FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY table_name`),

    async describeTable(schema, table): Promise<TableDetail | null> {
      if (schema && schema.toLowerCase() !== t.database.toLowerCase()) return null;
      const [columns, keys, indexes] = await Promise.all([rows<{ name: string; type: string; nullable: number; default: string | null; primaryKey: number }>(`
        SELECT column_name AS name, column_type AS type, is_nullable = 'YES' AS nullable, column_default AS \`default\`, column_key = 'PRI' AS primaryKey
        FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position`, [table]),
      rows<{ name: string; column: string; toSchema: string; toTable: string; toColumn: string }>(`
        SELECT constraint_name AS name, column_name AS \`column\`, referenced_table_schema AS toSchema, referenced_table_name AS toTable, referenced_column_name AS toColumn
        FROM information_schema.key_column_usage WHERE table_schema = DATABASE() AND table_name = ? AND referenced_table_name IS NOT NULL ORDER BY constraint_name, ordinal_position`, [table]),
      rows<{ name: string; column: string; nonUnique: number }>(`
        SELECT index_name AS name, COALESCE(column_name, CONCAT('(', expression, ')')) AS \`column\`, non_unique AS nonUnique
        FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? ORDER BY index_name, seq_in_index`, [table])]);
      if (!columns.length) return null;
      return {
        schema: t.database, name: table, columns: columns.map((c) => ({ ...c, nullable: !!c.nullable, primaryKey: !!c.primaryKey })),
        foreignKeys: group(keys).map((g) => ({ name: g[0]!.name, columns: g.map((k) => k.column), toSchema: g[0]!.toSchema, toTable: g[0]!.toTable, toColumns: g.map((k) => k.toColumn) })),
        indexes: group(indexes).map((g) => ({ name: g[0]!.name, columns: g.map((i) => i.column), unique: !g[0]!.nonUnique })),
      };
    },

    read: (sql, limits: Limits) => readOnly(limits.timeoutMs, (c) => new Promise<QueryResult>((resolve, reject) => {
      const start = performance.now();
      const result: QueryResult = { columns: [], rows: [], truncated: false, durationMs: 0 };
      let done = false;
      const finish = () => { if (!done) { done = true; result.durationMs = performance.now() - start; resolve(result); } };
      const q = c.query({ sql, rowsAsArray: true });
      q.on('fields', (f: { name: string }[] | undefined) => { result.columns = (f ?? []).map((x) => x.name); });
      q.on('result', (row: unknown) => {
        if (done) return;
        if (result.rows.length < limits.rows) return void result.rows.push(row as unknown[]);
        // Enough. Dropping the connection is the only way to stop MySQL from sending the rest.
        result.truncated = true;
        finish();
        c.destroy();
      });
      q.on('error', (e: Error) => { if (!done) { done = true; reject(e); } });
      q.on('end', finish);
    })),

    explain: (sql, timeoutMs) => readOnly(timeoutMs, async (c) => Object.values((await run<Record<string, string>>(c, `EXPLAIN FORMAT=TREE ${sql}`))[0] ?? {})[0] ?? ''),

    close: () => { for (const c of sessions) c.destroy(); sessions.clear(); return new Promise((resolve) => pool.end(() => resolve())); },
  };
}
