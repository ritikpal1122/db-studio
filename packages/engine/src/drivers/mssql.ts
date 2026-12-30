import sql from 'mssql';
import { isRead } from '../sql.js';
import { DbStudioError, type RunResult, type SchemaColumn, type TableDetail, type TableInfo } from '../types.js';
import { group, POOL, type Driver, type Limits, type Session, type Target } from './driver.js';

const HARMLESS = /^(CONNECT|SELECT|SHOWPLAN|VIEW .+)$/;

export async function mssqlDriver(t: Target): Promise<Driver> {
  const config = {
    server: t.host, port: t.port, database: t.database, user: t.user, password: t.password,
    connectionTimeout: POOL.connectMs, requestTimeout: 30_000, arrayRowMode: true,
    pool: { max: POOL.max, min: 0, idleTimeoutMillis: POOL.idleMs },
    options: { encrypt: t.tls !== 'off', trustServerCertificate: t.tls !== 'verify', serverName: isIp(t.serverName) ? undefined : t.serverName, appName: 'DB Studio', readOnlyIntent: false, useUTC: true } as never,
  } as sql.config;
  const pool = new sql.ConnectionPool(config);
  pool.on('error', () => {});
  await pool.connect();

  /** SQL Server has no read-only transaction, so everything is rolled back instead. */
  async function rolledBack<R>(timeoutMs: number, work: (batch: (text: string) => Promise<sql.IResult<unknown>>, query: (text: string) => Promise<sql.IResult<unknown>>) => Promise<R>): Promise<R> {
    const tx = new sql.Transaction(pool);
    tx.on('error', () => {});
    await tx.begin();
    try {
      const request = () => {
        const r = new sql.Request(tx);
        (r as unknown as { overrides: object }).overrides = { requestTimeout: timeoutMs };
        return r;
      };
      return await work((text) => request().batch(text), (text) => request().query(text));
    } catch (e) {
      if ((e as { code?: string }).code === 'ETIMEOUT') throw new DbStudioError(`The query was stopped after ${timeoutMs / 1000} seconds.`);
      throw e;
    } finally {
      await tx.rollback().catch(() => {});
    }
  }

  async function rows<R>(text: string, args: Record<string, string | null> = {}): Promise<R[]> {
    const r = pool.request();
    r.arrayRowMode = false;
    for (const [k, v] of Object.entries(args)) r.input(k, sql.NVarChar, v);
    return (await r.query(text)).recordset as unknown as R[];
  }

  /** batch() keeps temporary tables and transactions, but only gives column names while streaming. */
  function stream(request: sql.Request, text: string, maxRows: number) {
    return new Promise<{ columns: string[]; rows: unknown[][]; affected: number; hasRows: boolean }>((resolve, reject) => {
      const out = { columns: [] as string[], rows: [] as unknown[][], affected: 0, hasRows: false };
      let sets = 0;
      let failed: Error | undefined;
      request.stream = true;
      request.arrayRowMode = true;
      request.on('recordset', (c: unknown) => { if (++sets === 1) { out.hasRows = true; out.columns = (c as { name: string }[]).map((x) => x.name); } });
      request.on('row', (r: unknown) => { if (sets === 1 && out.rows.length <= maxRows) out.rows.push([...(r as unknown[])]); });
      request.on('rowsaffected', (n: number) => { out.affected += n; });
      request.on('error', (e: Error) => { failed ??= e; });
      request.on('done', () => (failed ? reject(failed) : resolve(out)));
      void request.batch(text);
    });
  }

  async function openSession(): Promise<Session> {
    // A pool of exactly one connection that never goes idle is a session.
    const own = new sql.ConnectionPool({ ...config, requestTimeout: 0, pool: { max: 1, min: 1, idleTimeoutMillis: 2 ** 31 - 1 } } as sql.config);
    own.on('error', () => {});
    await own.connect();
    let current: sql.Request | undefined;
    let inTransaction = false;
    return {
      get inTransaction() { return inTransaction; },
      async run(text, maxRows): Promise<RunResult> {
        const read = isRead(text, 'mssql');
        if (read) await own.request().batch(`SET ROWCOUNT ${maxRows + 1}`);
        const start = performance.now();
        try {
          current = own.request();
          const r = await stream(current, text, maxRows);
          return { columns: r.columns, rows: r.rows.slice(0, maxRows), truncated: r.rows.length > maxRows, durationMs: performance.now() - start, affected: r.hasRows ? null : r.affected };
        } finally {
          current = undefined;
          if (read) await own.request().batch('SET ROWCOUNT 0').catch(() => {});
          else {
            const count = own.request();
            count.arrayRowMode = false;
            inTransaction = await count.batch('SELECT @@TRANCOUNT AS n').then((r) => (r.recordset as unknown as { n: number }[])[0]!.n > 0, () => false);
          }
        }
      },
      cancel: async () => { current?.cancel(); },
      close: () => own.close(),
    };
  }

  const withArgs = (request: sql.Request, args: unknown[]) => {
    for (const [i, v] of args.entries()) request.input(`p${i + 1}`, Buffer.isBuffer(v) ? sql.VarBinary : sql.NVarChar, v === null || Buffer.isBuffer(v) ? v : v instanceof Date ? v.toISOString().slice(0, -1) : typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
    return request;
  };
  const shape = (r: sql.IResult<unknown>) => ({
    columns: ((r as unknown as { columns?: { name: string }[][] }).columns?.[0] ?? []).map((c) => c.name),
    rows: [...((r.recordset ?? []) as unknown as unknown[][])], affected: r.rowsAffected.reduce((a, b) => a + b, 0),
  });

  return {
    openSession,
    dialect: { name: (id) => `[${id.replaceAll(']', ']]')}]`, value: (n) => `@p${n}`, lockTable: ' WITH (UPDLOCK, ROWLOCK)', lockEnd: '' },
    async transaction(work) {
      const tx = new sql.Transaction(pool);
      tx.on('error', () => {});
      await tx.begin();
      try {
        const r = await work({
          async run(text, args) {
            const insert = /^INSERT /.test(text);
            const s = shape(await withArgs(new sql.Request(tx), args).query(insert ? `SET NOCOUNT ON; ${text}; SELECT CAST(SCOPE_IDENTITY() AS VARCHAR(40))` : text));
            return insert ? { columns: [], rows: [], affected: 1, insertId: (s.rows[0]?.[0] as string | null) ?? null } : { ...s, insertId: null };
          },
        });
        await tx.commit();
        return r;
      } catch (e) {
        await tx.rollback().catch(() => {});
        throw e;
      }
    },
    select: async (text, args) => shape(await withArgs(pool.request(), args).query(text)),
    generated: async () => [], // Only needed to put deleted rows back, which isn't offered here.
    async hasSideEffects(schema, table) {
      const [r] = await rows<{ yes: number }>(`SELECT IIF(EXISTS (SELECT 1 FROM sys.triggers WHERE parent_id = o.object_id) OR EXISTS (SELECT 1 FROM sys.foreign_keys WHERE referenced_object_id = o.object_id AND (delete_referential_action <> 0 OR update_referential_action <> 0)), 1, 0) AS yes
        FROM sys.objects o WHERE o.name = @table AND SCHEMA_NAME(o.schema_id) = @schema`, { schema, table });
      return r?.yes !== 0;
    },
    indexed: () => rows(`SELECT DISTINCT SCHEMA_NAME(o.schema_id) AS [schema], o.name AS [table], c.name AS [column] FROM sys.index_columns ic JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
      JOIN sys.objects o ON o.object_id = ic.object_id JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id WHERE ic.key_ordinal = 1 AND i.has_filter = 0 AND i.is_disabled = 0 AND o.type = 'U'`),
    allColumns: () => rows<SchemaColumn>(`
      SELECT SCHEMA_NAME(o.schema_id) AS [schema], o.name AS [table], c.name, ty.name AS type,
        CAST(IIF(EXISTS (SELECT 1 FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id WHERE i.is_primary_key = 1 AND i.object_id = c.object_id AND ic.column_id = c.column_id), 1, 0) AS BIT) AS primaryKey,
        SCHEMA_NAME(rt.schema_id) AS toSchema, rt.name AS toTable, rc.name AS toColumn
      FROM sys.objects o JOIN sys.columns c ON c.object_id = o.object_id JOIN sys.types ty ON ty.user_type_id = c.user_type_id
      OUTER APPLY (SELECT TOP 1 f.referenced_object_id, f.referenced_column_id FROM sys.foreign_key_columns f WHERE f.parent_object_id = c.object_id AND f.parent_column_id = c.column_id
        AND 1 = (SELECT COUNT(*) FROM sys.foreign_key_columns x WHERE x.constraint_object_id = f.constraint_object_id) ORDER BY f.constraint_object_id) k
      LEFT JOIN sys.objects rt ON rt.object_id = k.referenced_object_id LEFT JOIN sys.columns rc ON rc.object_id = k.referenced_object_id AND rc.column_id = k.referenced_column_id
      WHERE o.type IN ('U','V') AND o.is_ms_shipped = 0 ORDER BY 1, 2, c.column_id`),
    databases: async () => (await rows<{ name: string }>('SELECT name FROM sys.databases WHERE database_id > 4 AND HAS_DBACCESS(name) = 1 ORDER BY name')).map((r) => r.name),
    otherDatabases: async () => (await rows<{ name: string }>('SELECT name FROM sys.databases WHERE name <> DB_NAME()')).map((r) => r.name),

    async writePermission() {
      if ((await rows<{ a: number }>("SELECT IS_SRVROLEMEMBER('sysadmin') AS a"))[0]?.a) return 'it is an administrator';
      const extra = (await rows<{ p: string }>("SELECT permission_name AS p FROM sys.fn_my_permissions(NULL, 'DATABASE')")).find((r) => !HARMLESS.test(r.p));
      if (extra) return `it has the ${extra.p} permission on the database`;
      const [object] = await rows<{ name: string }>(`
        SELECT TOP 1 o.name FROM sys.objects o CROSS APPLY (SELECT QUOTENAME(SCHEMA_NAME(o.schema_id)) + '.' + QUOTENAME(o.name) AS q) x
        WHERE o.is_ms_shipped = 0 AND (o.type IN ('U','V') AND 1 IN (HAS_PERMS_BY_NAME(q, 'OBJECT', 'INSERT'), HAS_PERMS_BY_NAME(q, 'OBJECT', 'UPDATE'), HAS_PERMS_BY_NAME(q, 'OBJECT', 'DELETE'), HAS_PERMS_BY_NAME(q, 'OBJECT', 'ALTER'))
          OR o.type IN ('P','PC','X') AND HAS_PERMS_BY_NAME(q, 'OBJECT', 'EXECUTE') = 1)`);
      return object ? `it can change or run "${object.name}"` : null;
    },

    listTables: () => rows<TableInfo>(`
      SELECT SCHEMA_NAME(o.schema_id) AS [schema], o.name, CASE o.type WHEN 'V' THEN 'view' ELSE 'table' END AS kind,
        (SELECT CAST(SUM(p.rows) AS FLOAT) FROM sys.partitions p WHERE p.object_id = o.object_id AND p.index_id IN (0, 1)) AS estimatedRows
      FROM sys.objects o WHERE o.type IN ('U','V') AND o.is_ms_shipped = 0 ORDER BY 1, 2`),

    async describeTable(schema, table): Promise<TableDetail | null> {
      const [found] = await rows<{ id: number; schema: string; name: string }>(`
        SELECT TOP 1 o.object_id AS id, SCHEMA_NAME(o.schema_id) AS [schema], o.name FROM sys.objects o
        WHERE o.type IN ('U','V') AND o.name = @table AND (@schema IS NULL OR SCHEMA_NAME(o.schema_id) = @schema) ORDER BY CASE SCHEMA_NAME(o.schema_id) WHEN 'dbo' THEN 0 ELSE 1 END`, { table, schema });
      if (!found) return null;
      const id = { id: String(found.id) };
      const columns = await rows<TableDetail['columns'][number]>(`
        SELECT c.name, ty.name + CASE WHEN ty.name IN ('nvarchar','nchar') THEN '(' + IIF(c.max_length = -1, 'max', CAST(c.max_length / 2 AS VARCHAR)) + ')'
            WHEN ty.name IN ('varchar','char','varbinary','binary') THEN '(' + IIF(c.max_length = -1, 'max', CAST(c.max_length AS VARCHAR)) + ')'
            WHEN ty.name IN ('decimal','numeric') THEN '(' + CAST(c.precision AS VARCHAR) + ',' + CAST(c.scale AS VARCHAR) + ')' ELSE '' END AS type,
          c.is_nullable AS nullable, d.definition AS [default],
          CAST(IIF(EXISTS (SELECT 1 FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id WHERE i.is_primary_key = 1 AND i.object_id = c.object_id AND ic.column_id = c.column_id), 1, 0) AS BIT) AS primaryKey
        FROM sys.columns c JOIN sys.types ty ON ty.user_type_id = c.user_type_id LEFT JOIN sys.default_constraints d ON d.object_id = c.default_object_id
        WHERE c.object_id = CAST(@id AS INT) ORDER BY c.column_id`, id);
      const keys = await rows<{ name: string; column: string; toSchema: string; toTable: string; toColumn: string }>(`
        SELECT k.name, pc.name AS [column], SCHEMA_NAME(rt.schema_id) AS toSchema, rt.name AS toTable, rc.name AS toColumn
        FROM sys.foreign_keys k JOIN sys.foreign_key_columns f ON f.constraint_object_id = k.object_id JOIN sys.tables rt ON rt.object_id = f.referenced_object_id
        JOIN sys.columns pc ON pc.object_id = f.parent_object_id AND pc.column_id = f.parent_column_id JOIN sys.columns rc ON rc.object_id = f.referenced_object_id AND rc.column_id = f.referenced_column_id
        WHERE k.parent_object_id = CAST(@id AS INT) ORDER BY k.name, f.constraint_column_id`, id);
      const indexes = await rows<{ name: string; column: string; unique: boolean }>(`
        SELECT i.name, c.name AS [column], i.is_unique AS [unique] FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
        JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
        WHERE i.object_id = CAST(@id AS INT) AND i.name IS NOT NULL AND ic.is_included_column = 0 ORDER BY i.name, ic.key_ordinal`, id);
      return {
        schema: found.schema, name: found.name, columns,
        foreignKeys: group(keys).map((g) => ({ name: g[0]!.name, columns: g.map((k) => k.column), toSchema: g[0]!.toSchema, toTable: g[0]!.toTable, toColumns: g.map((k) => k.toColumn) })),
        indexes: group(indexes).map((g) => ({ name: g[0]!.name, columns: g.map((i) => i.column), unique: g[0]!.unique })),
      };
    },

    read: (text, limits: Limits) => rolledBack(limits.timeoutMs, async (batch, query) => {
      const start = performance.now();
      await batch(`SET ROWCOUNT ${limits.rows + 1}`);
      try {
        // batch() leaves out the column names; query() has them.
        const r = await query(text);
        const found = (r.recordset ?? []) as unknown as unknown[][];
        const columns = ((r as unknown as { columns?: { name: string }[][] }).columns?.[0] ?? []).map((c) => c.name);
        return { columns, rows: [...found].slice(0, limits.rows), truncated: found.length > limits.rows, durationMs: performance.now() - start };
      } finally {
        await batch('SET ROWCOUNT 0').catch(() => {});
      }
    }),

    explain: (text, timeoutMs) => rolledBack(timeoutMs, async (batch) => {
      await batch('SET SHOWPLAN_TEXT ON');
      try {
        const r = await batch(text);
        return (r.recordsets as unknown as unknown[][][]).slice(1).flat().map((row) => String(row[0])).join('\n');
      } catch (e) {
        if (/SHOWPLAN permission/i.test((e as Error).message)) throw new DbStudioError('This login may not see query plans. It needs the SHOWPLAN permission.');
        throw e;
      } finally {
        await batch('SET SHOWPLAN_TEXT OFF').catch(() => {});
      }
    }),

    close: () => pool.close(),
  };
}

function isIp(host: string): boolean {
  return /^[\d.]+$|:/.test(host);
}
