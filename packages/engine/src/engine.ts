import { join } from 'node:path';
import { saveChanges } from './changes.js';
import type { Driver, Session, Target } from './drivers/driver.js';
import { mssqlDriver } from './drivers/mssql.js';
import { mysqlDriver } from './drivers/mysql.js';
import { postgres } from './drivers/postgres.js';
import { canPreview } from './sql.js';
import { clean as cleanId, look, trace } from './trace.js';
import { applyChange, planChange, undoChange, type Planned, type Undo } from './typed.js';
import { checkClaudeQuery, checkRead } from './guard.js';
import { History } from './history.js';
import { KnownHosts, openTunnel, type Tunnel } from './ssh.js';
import { ConnectionStore, defaultHome, KeychainStore, type SecretStore } from './store.js';
import { CanWriteError, DbStudioError, type ClaudeAccess, type Connection, type Change, type ChangePlan, type Place, type Trace, type TraceHit, type QueryResult, type RunResult, type SaveResult, type SchemaColumn, type TableDetail, type TableInfo } from './types.js';

export const CLAUDE_LIMITS = { rows: 500, timeoutMs: 30_000 };

interface Open { key: string; driver: Driver; tunnel?: Tunnel; others: string[]; checkedAt: number }

export interface EngineOptions { home?: string; secrets?: SecretStore; knownHosts?: KnownHosts; limits?: typeof CLAUDE_LIMITS }

/** The only way to a database. Claude's limits are enforced here, not in what calls it. */
export class Engine {
  readonly connections: ConnectionStore;
  readonly secrets: SecretStore;
  readonly knownHosts: KnownHosts;
  readonly history: History;
  private readonly limits: typeof CLAUDE_LIMITS;
  private readonly open = new Map<string, Promise<Open>>();

  constructor(options: EngineOptions = {}) {
    const home = options.home ?? defaultHome();
    this.connections = new ConnectionStore(home);
    this.secrets = options.secrets ?? new KeychainStore();
    this.knownHosts = options.knownHosts ?? new KnownHosts(join(home, 'known_hosts'));
    this.history = new History(home);
    this.limits = options.limits ?? CLAUDE_LIMITS;
  }

  /** Connects and checks that the login is read-only. Throws with the reason if not. */
  async test(name: string): Promise<void> {
    const c = this.connections.get(name);
    if (!c) throw new DbStudioError(`There is no connection called "${name}".`);
    await this.close(name);
    await this.use(c, (o) => o.driver.listTables());
  }

  // What Claude can do.

  claudeConnections(): Pick<Connection, 'name' | 'environment' | 'type' | 'database' | 'claudeAccess'>[] {
    return this.connections.list().filter((c) => c.claudeAccess !== 'off')
      .map(({ name, environment, type, database, claudeAccess }) => ({ name, environment, type, database, claudeAccess }));
  }

  async claudeTables(name: string): Promise<TableInfo[]> {
    return this.use(this.allowed(name, 'structure'), (o) => o.driver.listTables());
  }

  async claudeDescribe(name: string, table: string, schema: string | null = null): Promise<TableDetail> {
    const found = await this.use(this.allowed(name, 'structure'), (o) => o.driver.describeTable(schema, table));
    if (!found) throw new DbStudioError(`There is no table called "${table}" here.`);
    return found;
  }

  claudeQuery(name: string, sql: string): Promise<QueryResult> {
    return this.claudeRun(name, sql, (o) => o.driver.read(sql, this.limits), (r) => r.rows.length);
  }

  claudeExplain(name: string, sql: string): Promise<string> {
    return this.claudeRun(name, sql, (o) => o.driver.explain(sql, this.limits.timeoutMs), () => null);
  }

  private async claudeRun<R>(name: string, sql: string, run: (o: Open) => Promise<R>, count: (r: R) => number | null): Promise<R> {
    const c = this.allowed(name, 'results');
    const start = performance.now();
    const log = (rows: number | null, error: string | null) =>
      this.history.add({ connection: c.name, who: 'claude', sql, durationMs: performance.now() - start, rows, error });
    try {
      const result = await this.use(c, (o) => {
        const verdict = checkClaudeQuery(sql, { type: c.type, database: c.database, otherDatabases: o.others });
        if (!verdict.ok) throw new DbStudioError(verdict.reason);
        return run(o);
      });
      log(count(result), null);
      return result;
    } catch (e) {
      log(null, (e as Error).message);
      throw e;
    }
  }

  /** A connection that is off looks the same as one that doesn't exist. */
  private allowed(name: string, need: Exclude<ClaudeAccess, 'off'>): Connection {
    const c = this.connections.get(name);
    if (!c || c.claudeAccess === 'off') throw new DbStudioError(`There is no connection called "${name}".`);
    // Checked here too, in case the file was edited by hand.
    if (need === 'results' && c.sharedLogin) throw new DbStudioError(`"${c.name}" uses a login that can change data, so only its structure is available.`);
    if (need === 'results' && c.claudeAccess !== 'results') {
      throw new DbStudioError(`"${c.name}" is set to structure only, so queries can't run on it. The user can change this in DB Studio.`);
    }
    return c;
  }

  // What you can do, from the app.

  tables(name: string): Promise<TableInfo[]> { return this.use(this.saved(name), (o) => o.driver.listTables()); }
  /** Finds an ID in every table where that is quick, and lists the rest. */
  trace(name: string, value: string): Promise<Trace> { const c = this.saved(name); return this.use(c, (o) => trace(o.driver, c.type, value)); }
  traceIn(name: string, value: string, list: Place[]): Promise<{ hits: TraceHit[]; missed: Place[] }> { const c = this.saved(name); return this.use(c, (o) => look(o.driver, c.type, cleanId(value), list)); }
  databases(name: string): Promise<string[]> { return this.use(this.saved(name), (o) => o.driver.databases()); }
  columns(name: string): Promise<SchemaColumn[]> { return this.use(this.saved(name), (o) => o.driver.allColumns()); }

  async describe(name: string, table: string, schema: string | null = null): Promise<TableDetail> {
    const found = await this.use(this.saved(name), (o) => o.driver.describeTable(schema, table));
    if (!found) throw new DbStudioError(`There is no table called "${table}" here.`);
    return found;
  }

  canWrite(c: Connection): boolean { return c.environment !== 'prod' && !!(c.writeUser || c.sharedLogin); }

  /** A query tab. Read-only unless the connection has a login that writes. */
  async openSession(name: string): Promise<{ run(sql: string, maxRows: number): Promise<RunResult>; cancel(): Promise<void>; close(): Promise<void>; readonly inTransaction: boolean; readonly lost: boolean }> {
    const c = this.saved(name);
    const writes = this.canWrite(c);
    let session: Session;
    try { session = await (await this.connect(c, writes)).driver.openSession(!writes); } catch (e) { throw clean(e, c, false); }
    let lost = false;
    let running: symbol | undefined;
    let stopping: Promise<void> | undefined;
    const stop = () => (stopping = session.cancel());
    return {
      get inTransaction() { return !lost && session.inTransaction; },
      /** The connection dropped, along with any open transaction. */
      get lost() { return lost; },
      cancel: async () => {
        const mine = running;
        await stop();
        // A stop that reaches the server before the query does nothing, so it is sent again while the query still runs.
        void (async () => {
          for (let i = 0; mine && i < 20; i++) {
            await new Promise((r) => setTimeout(r, 300));
            if (running !== mine) return;
            await stop().catch(() => {});
          }
        })();
      },
      close: () => session.close(),
      run: async (sql, maxRows) => {
        const mine = running = Symbol();
        // A stop meant for the last query must not hit this one.
        await stopping?.catch(() => {});
        const start = performance.now();
        const log = (rows: number | null, error: string | null) => this.history.add({ connection: c.name, who: 'you', sql, durationMs: performance.now() - start, rows, error });
        try {
          if (!writes) {
            const v = checkRead(sql, c.type);
            if (!v.ok) throw new DbStudioError(c.environment === 'prod' ? v.reason : `${v.reason} To make changes, add a login that can write to this connection.`);
          }
          const r = await session.run(sql, maxRows);
          log(r.affected ?? r.rows.length, null);
          return r;
        } catch (e) {
          lost ||= isDropped(e);
          const shown = clean(e, c, false);
          log(null, shown.message);
          throw shown;
        } finally { if (running === mine) running = undefined; }
      },
    };
  }

  /** Runs one change in a transaction, counts the rows, and rolls it back. */
  async preview(name: string, sql: string): Promise<number> {
    const c = this.saved(name);
    if (!this.canWrite(c)) throw new DbStudioError(c.environment === 'prod' ? 'Prod is read-only.' : 'This connection has no login that can write.');
    if (!canPreview(sql, c.type)) throw new DbStudioError('Only a single INSERT, UPDATE, DELETE or MERGE can be previewed.');
    try {
      const { driver } = await this.connect(c, true);
      const fixed = await driver.cannotRollBack?.();
      if (fixed) throw new DbStudioError(`"${fixed}" doesn't support transactions, so a preview on this server might not be undone.`);
      const session = await driver.openSession(false);
      const timer = setTimeout(() => void session.cancel().catch(() => {}), 30_000);
      try {
        await session.run({ mysql: 'START TRANSACTION', postgres: 'BEGIN', mssql: 'BEGIN TRANSACTION' }[c.type], 1);
        const r = await session.run(sql, 1000);
        return r.affected ?? r.rows.length;
      } finally {
        clearTimeout(timer);
        await session.run('ROLLBACK', 1).catch(() => {});
        // Closing also rolls back, if the line above couldn't.
        await session.close();
      }
    } catch (e) { throw clean(e, c, false); }
  }

  private readonly plans = new Map<string, { name: string; key: string; known: NonNullable<Planned['known']> }>();
  private readonly undos = new Map<string, { name: string; key: string; undo: Undo }>();

  /** Shows what a typed UPDATE or DELETE would do. Saves nothing. */
  async planChange(name: string, sql: string): Promise<ChangePlan> {
    const c = this.writable(name);
    try {
      const { plan, known } = await planChange((await this.connect(c, true)).driver, c, sql);
      if (plan.id && known) keep(this.plans, plan.id, { name, key: place(c), known }, 5);
      return plan;
    } catch (e) { throw clean(e, c, false); }
  }

  /** Runs what was shown, and returns what is needed to undo it. */
  async applyChange(id: string): Promise<{ changed: number; undo: string }> {
    const planned = this.plans.get(id);
    this.plans.delete(id);
    if (!planned) throw new DbStudioError('Run it again to see the rows as they are now.');
    const c = this.writable(planned.name, planned.key);
    const start = performance.now();
    const changed = planned.known.before.size;
    const log = (error: string | null) => this.history.add({ connection: c.name, who: 'you', sql: planned.known.sql, durationMs: performance.now() - start, rows: error ? null : changed, error });
    try {
      const undo = await applyChange((await this.connect(c, true)).driver, c, planned.known);
      log(null);
      keep(this.undos, id, { name: c.name, key: planned.key, undo }, 20);
      return { changed, undo: id };
    } catch (e) {
      const shown = unsure(e, clean(e, c, false));
      log(shown.message);
      throw shown;
    }
  }

  async undoChange(id: string): Promise<number> {
    const found = this.undos.get(id);
    if (!found) throw new DbStudioError("This can't be undone any more.");
    const c = this.writable(found.name, found.key);
    try {
      const n = await undoChange((await this.connect(c, true)).driver, c, found.undo);
      this.undos.delete(id);
      this.history.add({ connection: c.name, who: 'you', sql: `/* Undone: */ ${found.undo.known.sql}`, durationMs: 0, rows: n, error: null });
      return n;
    } catch (e) { throw unsure(e, clean(e, c, false)); }
  }

  private writable(name: string, key?: string): Connection {
    const c = this.saved(name);
    if (!this.canWrite(c)) throw new DbStudioError(c.environment === 'prod' ? 'Prod is read-only.' : 'This connection has no login that can write.');
    if (key && key !== place(c)) throw new DbStudioError('This connection now points to another database. Nothing was changed.');
    return c;
  }

  async save(name: string, schema: string, table: string, changes: Change[]): Promise<SaveResult> {
    const c = this.saved(name);
    if (!this.canWrite(c)) throw new DbStudioError(c.environment === 'prod' ? 'Prod is read-only.' : 'This connection has no login that can write.');
    const detail = await this.describe(name, table, schema);
    // Never tried twice: after a dropped connection nobody knows whether it was saved.
    try {
      const result = await saveChanges((await this.connect(c, true)).driver, detail, changes, (sql) => this.history.add({ connection: c.name, who: 'you', sql, durationMs: 0, rows: 1, error: null }));
      return result;
    } catch (e) {
      if (isDropped(e)) { await this.close(`${c.name}#write`); throw new DbStudioError("The connection dropped while saving, so it isn't known whether the changes were saved. Reload the table to check."); }
      throw clean(e, c, false);
    }
  }

  /** A readable name for rows that a column links to, such as a user's name for owner_id. */
  async labels(name: string, schema: string, table: string, column: string, ids: unknown[]): Promise<{ column: string; labels: [string, string][] } | null> {
    const c = this.saved(name);
    const detail = await this.describe(name, table, schema);
    const label = ['name', 'title', 'full_name', 'display_name', 'username', 'email'].find((n) => detail.columns.some((x) => x.name.toLowerCase() === n));
    const found = label && detail.columns.find((x) => x.name.toLowerCase() === label)!.name;
    if (!found || !ids.length) return null;
    const { rows } = await this.use(c, ({ driver: { dialect: d, select } }) => select(
      `SELECT ${d.name(column)}, ${d.name(found)} FROM ${d.name(schema)}.${d.name(table)} WHERE ${d.name(column)} IN (${ids.map((_, i) => d.value(i + 1)).join(', ')})`, ids));
    return { column: found, labels: rows.filter((r) => r[1] !== null).map((r) => [String(r[0]), String(r[1])]) };
  }

  async remove(name: string): Promise<void> {
    const c = this.saved(name);
    await this.close(c.name);
    await this.close(`${c.name}#write`);
    for (const kind of ['db', 'write', 'ssh'] as const) await this.secrets.remove(c.name, kind);
    this.connections.remove(c.name);
  }

  private saved(name: string): Connection {
    const c = this.connections.get(name);
    if (!c) throw new DbStudioError(`There is no connection called "${name}".`);
    return c;
  }

  // Connections.

  private async use<R>(c: Connection, work: (o: Open) => Promise<R>): Promise<R> {
    try {
      return await work(await this.connect(c));
    } catch (e) {
      if (!isDropped(e)) throw clean(e, c);
      // Everything here only reads, so trying again is safe. First without closing, because open tabs share this connection.
      try { return await work(await this.connect(c)); } catch (again) { if (!isDropped(again)) throw clean(again, c); }
      await this.close(c.name);
      try {
        return await work(await this.connect(c));
      } catch (again) {
        throw clean(again, c);
      }
    }
  }

  private async connect(c: Connection, write = false): Promise<Open> {
    // One login for both needs only one connection to the SSH server.
    write &&= !!c.writeUser;
    const id = c.name.toLowerCase() + (write ? '#write' : '');
    const key = JSON.stringify({ ...c, claudeAccess: null });
    const current = await this.open.get(id)?.catch(() => undefined);
    if (current && current.key === key && !current.tunnel?.closed) {
      // Permissions can change while a connection is open.
      if (!write && Date.now() - current.checkedAt > 10 * 60_000) await this.checkReadOnly(current, c);
      return current;
    }
    if (current) await this.close(id);
    const opening = this.open.get(id) ?? this.start(c, key, write);
    this.open.set(id, opening);
    opening.catch(() => { if (this.open.get(id) === opening) this.open.delete(id); });
    return opening;
  }

  private async start(c: Connection, key: string, write: boolean): Promise<Open> {
    const password = await this.secrets.get(c.name, write && c.writeUser ? 'write' : 'db');
    if (password === null) throw new DbStudioError(`The password for "${c.name}" is missing from the Keychain. Add the connection again.`);
    const tunnel = c.ssh ? await openTunnel(c.ssh, await this.secrets.get(c.name, 'ssh'), { host: c.host, port: c.port }, this.knownHosts) : undefined;
    let driver: Driver | undefined;
    try {
      const target: Target = {
        host: tunnel ? '127.0.0.1' : c.host, port: tunnel?.port ?? c.port, serverName: c.host,
        database: c.database, user: write ? (c.writeUser ?? c.user) : c.user, password, tls: c.tls,
      };
      driver = c.type === 'postgres' ? postgres(target) : c.type === 'mysql' ? mysqlDriver(target) : await mssqlDriver(target);
      const open: Open = { key, driver, others: [], checkedAt: 0, ...(tunnel ? { tunnel } : {}) };
      if (!write) await this.checkReadOnly(open, c);
      return open;
    } catch (e) {
      await driver?.close().catch(() => {});
      tunnel?.close();
      throw e;
    }
  }

  private async checkReadOnly(o: Open, c: Connection): Promise<void> {
    const why = c.sharedLogin && c.environment !== 'prod' ? null : await o.driver.writePermission();
    if (why) throw new CanWriteError(`The login "${c.user}" is not read-only: ${why}. Use a login that can only read.`);
    o.others = await o.driver.otherDatabases();
    o.checkedAt = Date.now();
  }

  async close(name: string): Promise<void> {
    const id = name.toLowerCase();
    const opening = this.open.get(id);
    this.open.delete(id);
    const o = await opening?.catch(() => undefined);
    await o?.driver.close().catch(() => {});
    o?.tunnel?.close();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.open.keys()].map((n) => this.close(n)));
    this.history.close();
  }
}

/** Where a connection leads, so a change never lands in another database. */
const place = (c: Connection) => JSON.stringify([c.type, c.host, c.port, c.database, c.ssh?.host ?? null]);
function keep<T>(map: Map<string, T>, id: string, value: T, most: number): void {
  map.set(id, value);
  while (map.size > most) map.delete(map.keys().next().value!);
}
const unsure = (e: unknown, shown: Error) => (isDropped(e) ? new DbStudioError("The connection dropped, so it isn't known whether this was saved. Reload the table to check.") : shown);

function isDropped(e: unknown): boolean {
  const { code, message } = e as { code?: string; message?: string };
  return ['ECONNRESET', 'EPIPE', 'PROTOCOL_CONNECTION_LOST', 'ECONNCLOSED', 'ESOCKET', 'ENOTOPEN', '57P01'].includes(code ?? '')
    || /connection terminated|connection is in closed state|Connection is closed/i.test(message ?? '');
}

/** Database messages stay, but the server's address and login don't reach Claude. */
function clean(e: unknown, c: Connection, hide = true): Error {
  if (e instanceof DbStudioError) return e;
  let message = (e as Error).message || (e as { code?: string }).code || 'Unknown error';
  if (e instanceof AggregateError) message = (e.errors[0] as Error | undefined)?.message ?? message;
  if (!hide) return new DbStudioError(message);
  for (const [secret, label] of [[c.ssh?.host, '[ssh server]'], [c.host, '[server]'], [c.user, '[login]']] as const) {
    if (secret && secret.length > 2) message = message.replaceAll(secret, label);
  }
  return new DbStudioError(message);
}
