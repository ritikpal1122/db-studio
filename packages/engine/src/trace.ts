// Safe to load in the app's window: nothing here touches Node.
import type { Driver } from './drivers/driver.js';
import { DbStudioError, type DbType, type Place, type SchemaColumn, type TableInfo, type Trace, type TraceHit } from './types.js';

/** Counting stops here, so one busy table can't hold up the rest. */
const COUNT_TO = 100;
/** A table up to this size is read in full without asking, even without an index. */
const SMALL = 20_000;
const BATCH = 60;

/** Whether a column looks like it holds an ID, going by its name. */
export const isIdName = (name: string) => /(^|_)(id|ids|uid|uuid|guid|ulid|key|ref|by)$/i.test(name) || /[a-z](Id|ID|Uuid|UUID|Guid|Key|By)$/.test(name);

/** Whether a column of this type could hold the value at all. */
export function fits(type: string, value: string): boolean {
  const t = type.toLowerCase();
  const whole = /^(small|medium|big)?int(eger)?\b/.exec(t);
  if (whole) {
    if (!/^-?\d{1,19}$/.test(value)) return false;
    const most = { small: 32767n, medium: 8388607n, big: 9223372036854775807n }[whole[1] ?? ''] ?? 2147483647n;
    const n = BigInt(value);
    return n <= (t.includes('unsigned') ? most * 2n + 1n : most) && n >= (t.includes('unsigned') ? 0n : -most);
  }
  if (t === 'uuid' || t === 'uniqueidentifier') return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
  if (!/char|^text|^citext/.test(t)) return false;
  const size = /\((\d+)\)/.exec(t);
  return !size || value.length <= Number(size[1]);
}

/** Splits the columns that could hold the value into quick ones and ones that need a big table to be read in full. */
export function places(type: DbType, value: string, tables: TableInfo[], columns: SchemaColumn[], indexed: { schema: string; table: string; column: string }[]): { quick: Place[]; slow: Place[] } {
  const id = (schema: string, table: string, column = '') => JSON.stringify([schema, table, column]);
  const known = new Map(tables.filter((t) => t.kind === 'table').map((t) => [id(t.schema, t.name), t]));
  const lookup = new Set(indexed.map((x) => id(x.schema, x.table, x.column)));
  const keys = new Map<string, number>();
  for (const c of columns) if (c.primaryKey) keys.set(id(c.schema, c.table), (keys.get(id(c.schema, c.table)) ?? 0) + 1);
  const out = { quick: [] as Place[], slow: [] as Place[] };
  for (const c of columns) {
    const table = known.get(id(c.schema, c.table));
    if (!table || !fits(c.type, value) || (type === 'mssql' && c.type === 'text')) continue;
    const like = isIdName(c.name) || c.primaryKey || !!c.toTable;
    const has = lookup.has(id(c.schema, c.table, c.name));
    // A number in any other column is a count or a setting, not this ID.
    if (!like && (!has || /int/i.test(c.type))) continue;
    const place: Place = { schema: c.schema, table: c.table, column: c.name, type: c.type, key: c.primaryKey && keys.get(id(c.schema, c.table)) === 1 };
    (has || (table.estimatedRows !== null && table.estimatedRows <= SMALL) ? out.quick : out.slow).push(place);
  }
  return out;
}

/** Looks for the value in these columns. `missed` are the ones that took too long or can't be read. */
export async function look(driver: Driver, type: DbType, value: string, list: Place[]): Promise<{ hits: TraceHit[]; missed: Place[] }> {
  const d = driver.dialect;
  const hits: TraceHit[] = [];
  const missed: Place[] = [];
  const query = async (part: Place[]) => {
    const args: string[] = [];
    const sql = part.map((p, i) => {
      args.push(value);
      const v = d.value(args.length);
      // The value takes the type of the column, never the other way round, or the index would go unused.
      const typed = type === 'postgres' ? `${v}::${/char|text/i.test(p.type) ? 'text' : p.type}` : type === 'mssql' ? `CAST(${v} AS ${/char/i.test(p.type) ? `${p.type.startsWith('n') ? 'nvarchar(4000)' : 'varchar(8000)'}` : p.type})` : v;
      return `SELECT ${i} AS i, COUNT(*) AS n FROM (SELECT ${type === 'mssql' ? `TOP (${COUNT_TO + 1}) ` : ''}1 AS x FROM ${d.name(p.schema)}.${d.name(p.table)} WHERE ${d.name(p.column)} = ${typed}${type === 'mssql' ? '' : ` LIMIT ${COUNT_TO + 1}`}) t${i}`;
    }).join(' UNION ALL ');
    const values = type === 'mysql' ? args.map((v, i) => (/int/i.test(part[i]!.type) && Number.isSafeInteger(Number(v)) ? Number(v) : v)) : args;
    for (const [i, n] of (await driver.select(sql, values)).rows) {
      const count = Number(n);
      if (count) hits.push({ ...part[Number(i)]!, count: Math.min(count, COUNT_TO), more: count > COUNT_TO });
    }
  };
  const batches: Place[][] = [];
  for (let i = 0; i < list.length; i += BATCH) batches.push(list.slice(i, i + BATCH));
  const work = async (queue: Place[][]) => {
    for (let part = queue.shift(); part; part = queue.shift()) {
      try { await query(part); } catch (e) {
        const { message = '', code = '' } = e as { message?: string; code?: string };
        if (/ECONN|EPIPE|PROTOCOL|ESOCKET|connection/i.test(`${code} ${message}`)) throw e;
        // One table that can't be read must not hide the others.
        if (part.length === 1 || /stopped after|timeout|timed out/i.test(message)) missed.push(...part);
        else queue.unshift(...part.map((p) => [p]));
      }
    }
  };
  // The driver has three connections.
  await Promise.all([work(batches), work(batches), work(batches)]);
  hits.sort((a, b) => Number(b.key) - Number(a.key) || a.table.localeCompare(b.table) || a.column.localeCompare(b.column));
  return { hits, missed };
}

export async function trace(driver: Driver, type: DbType, raw: string): Promise<Trace> {
  const value = clean(raw);
  const [tables, columns, indexed] = await Promise.all([driver.listTables(), driver.allColumns(), driver.indexed()]);
  const { quick, slow } = places(type, value, tables, columns, indexed);
  const { hits, missed } = await look(driver, type, value, quick);
  const d = driver.dialect;
  // Where the value is the key of a row, that row says what this ID is and where to go next.
  const homes = await Promise.all(hits.filter((h) => h.key).slice(0, 3).map(async (h) => {
    const r = await driver.select(`SELECT * FROM ${d.name(h.schema)}.${d.name(h.table)} WHERE ${d.name(h.column)} = ${d.value(1)}`, [value]).catch(() => null);
    const row = r?.rows[0];
    if (!row) return null;
    const at = (n: string) => row[r.columns.indexOf(n)];
    const label = r.columns.find((c) => /^(name|title|full_name|display_name|username|email)$/i.test(c));
    const next = r.columns.filter((c) => c !== h.column && isIdName(c) && ['string', 'number', 'bigint'].includes(typeof at(c)) && String(at(c)).length <= 200 && String(at(c)) !== '').map((c) => ({ column: c, value: String(at(c)) }));
    return { schema: h.schema, table: h.table, column: h.column, label: label && at(label) !== null ? String(at(label)) : '', next };
  }));
  return { value, hits, homes: homes.filter((h) => h !== null), searched: quick.length - missed.length, slow: [...slow, ...missed] };
}

export function clean(raw: string): string {
  const value = raw.trim().replace(/^(['"`])(.*)\1$/, '$2').trim();
  if (!value) throw new DbStudioError('Type an ID to find.');
  if (value.length > 200 || /[\r\n\0]/.test(value)) throw new DbStudioError('Paste one ID, not a longer text.');
  return value;
}
