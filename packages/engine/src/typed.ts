import { randomUUID } from 'node:crypto';
import type { Driver, Tx } from './drivers/driver.js';
import { plain, same, show } from './changes.js';
import { singleChange, type SingleChange } from './sql.js';
import { DbStudioError, type ChangePlan, type Connection, type TableDetail } from './types.js';

/** More rows than this are counted but not listed, and can't be undone. */
export const MAX_ROWS = 500;
const SHOWN = 100;
const TIME = 40_000;

type Rows = Map<string, unknown[]>;
interface Known {
  sql: string;
  change: SingleChange;
  keys: string[];
  /** Every column, in the order of `before`. */
  columns: string[];
  types: Map<string, string>;
  /** The columns that SET names. Empty for a DELETE. */
  set: string[];
  generated: string[];
  before: Rows;
}
export interface Planned { plan: ChangePlan; known: Known | null }
/** `names` are the columns to write back, in the order of `after`. */
export interface Undo { known: Known; names: string[]; after: Rows }

class RolledBack extends Error { constructor(readonly value: Rows) { super(); } }

/** Finds out which rows a typed UPDATE or DELETE touches. Whatever it runs, it rolls back. */
export async function planChange(driver: Driver, c: Connection, sql: string): Promise<Planned> {
  const plan: ChangePlan = { id: null, table: null, kind: 'other', everyRow: false, total: null, keys: [], columns: [], changed: [], rows: [], why: '' };
  const give = (why: string): Planned => ({ plan: { ...plan, why }, known: null });
  const change = singleChange(sql, c.type);
  if (!change) return give("This SQL is too complex to list its rows first, so it can't be undone here.");
  const d = driver.dialect;
  const { kind, table, where } = change;
  Object.assign(plan, { kind, table, everyRow: !where });
  const schema = change.schema ?? { mysql: c.database, postgres: 'public', mssql: 'dbo' }[c.type];
  const detail = await driver.describeTable(schema, table);
  if (!detail) return give(`"${table}" isn't a table in this database that can be checked first, so this can't be undone here.`);

  const set = change.set.map((n) => {
    const real = detail.columns.find((x) => (c.type === 'postgres' ? x.name === n : x.name.toLowerCase() === n.toLowerCase()))?.name;
    if (!real) throw new DbStudioError(`"${detail.name}" has no column called "${n}".`);
    return real;
  });

  let found: { columns: string[]; rows: unknown[][] };
  let sideEffects: boolean, fixed: string | null | undefined, generated: string[];
  try {
    [found, sideEffects, fixed, generated] = await Promise.all([
      driver.select(rowsSql(driver, c, change, false), []), driver.hasSideEffects(detail.schema, detail.name),
      driver.cannotRollBack?.(detail.name), driver.generated(detail.schema, detail.name),
    ]);
  } catch (e) {
    if (/stopped after|timeout|timed out/i.test((e as Error).message)) return give("Finding the rows took too long, so they aren't listed, and this can't be undone here.");
    throw e;
  }
  const keys = detail.columns.filter((x) => x.primaryKey).map((x) => x.name);
  const at = keys.map((k) => found.columns.indexOf(k));
  const id = (row: unknown[]) => rowId(at.map((i) => row[i]));
  Object.assign(plan, { keys, columns: found.columns, total: found.rows.length, rows: found.rows.slice(0, SHOWN).map((before) => ({ before, after: null })) });
  if (!found.rows.length) return { plan, known: null };
  if (found.rows.length > MAX_ROWS) {
    const count = await driver.select(`SELECT COUNT(*) FROM ${change.ref}${where ? ` WHERE ${where}\n` : ''}`, []);
    plan.total = Number(count.rows[0]![0]);
    return give(`This is more than ${MAX_ROWS} rows, so it can't be undone here.`);
  }
  if (sideEffects) return give("This table has triggers or cascading links, so other data can change too, and this can't be undone here.");
  if (fixed) return give("This table doesn't support transactions, so this can't be undone.");
  if (!keys.length) return give("This table has no primary key, so its rows can't be told apart, and this can't be undone here.");

  if (set.some((n) => keys.includes(n))) return give("This changes the key of the rows, so they can't be found again, and this can't be undone here.");
  const known: Known = {
    sql, change, keys, set, generated, columns: found.columns, types: new Map(detail.columns.map((x) => [x.name, x.type])),
    before: new Map(found.rows.map((r) => [id(r), r])),
  };
  plan.changed = known.set;

  if (kind === 'update') {
    const after = await driver.transaction(async (tx): Promise<Rows> => {
      await tx.run(sql, []);
      // Throwing is what makes the transaction roll back.
      throw new RolledBack(await readRows(driver, tx, known, known.set, false));
    }, TIME).catch((e) => { if (e instanceof RolledBack) return e.value; throw e; });
    plan.rows = found.rows.slice(0, SHOWN).map((before) => ({ before, after: after.get(id(before)) ?? null }));
  }

  // Undo writes the old values back, so they must survive the trip through here exactly.
  const look = kind === 'update' ? known.set : found.columns.filter((n) => !generated.includes(n));
  const values = found.rows.flatMap((r) => look.map((n) => r[found.columns.indexOf(n)]));
  if (c.type === 'mssql' && kind === 'delete') return give("Deleted rows can't be put back on SQL Server.");
  if (c.type === 'mssql' && values.some((v) => v instanceof Date || v instanceof Uint8Array)) return give("Exact dates and binary data can't be put back on SQL Server.");
  if (values.some((v) => v !== null && typeof v === 'object' && !(v instanceof Date) && !(v instanceof Uint8Array) && !Array.isArray(v))) return give("One of the columns has a type that can't be put back.");
  plan.id = randomUUID();
  return { plan, known };
}

/** Runs what was planned, but only on exactly the rows that were shown. */
export async function applyChange(driver: Driver, c: Connection, known: Known): Promise<Undo> {
  const { change, before, columns, keys, sql, set, generated } = known;
  return driver.transaction(async (tx) => {
    const now = await tx.run(rowsSql(driver, c, change, true), []);
    const at = keys.map((k) => columns.indexOf(k));
    if (now.rows.length !== before.size || now.rows.some((r) => !equal(r, before.get(rowId(at.map((i) => r[i])))))) {
      throw new DbStudioError('These rows changed after you looked at them. Nothing was saved. Run it again to see them as they are now.');
    }
    const r = await tx.run(sql, []);
    // MySQL can leave out rows that already had the new value.
    if (r.affected > before.size || (c.type !== 'mysql' && r.affected !== before.size)) throw new DbStudioError('It would have changed other rows than the ones you saw. Nothing was saved.');
    if (change.kind === 'delete') return { known, names: columns.filter((n) => !generated.includes(n)), after: new Map() };
    // MySQL can also set the time of the last change by itself, and an undo has to put that back too.
    const all = c.type === 'mysql' ? columns.filter((n) => !generated.includes(n) && !keys.includes(n)) : set;
    const after = await readRows(driver, tx, known, all, false);
    const names = all.filter((n, i) => set.includes(n) || [...after].some(([id, r]) => !same(r[i], before.get(id)![columns.indexOf(n)])));
    return { known, names, after: new Map([...after].map(([id, r]) => [id, names.map((n) => r[all.indexOf(n)])])) };
  }, TIME);
}

/** Puts the old values back in one transaction, and checks that they really are back. */
export async function undoChange(driver: Driver, c: Connection, { known, names, after }: Undo): Promise<number> {
  const { change: { kind, ref }, keys, columns, before, types } = known;
  const d = driver.dialect;
  const old = (row: unknown[], n: string) => row[columns.indexOf(n)];
  const rows = [...before.values()];
  await driver.transaction(async (tx) => {
    if (kind === 'update') {
      const now = await readRows(driver, tx, known, names, true);
      for (const [id, mine] of after) {
        const theirs = now.get(id);
        if (!theirs) throw new DbStudioError(`Row ${label(id)} no longer exists. Nothing was undone.`);
        const i = names.findIndex((_, x) => !same(theirs[x], mine[x]));
        if (i >= 0) throw new DbStudioError(`Row ${label(id)} was changed again after this: ${names[i]} is now ${show(theirs[i])}. Nothing was undone.`);
      }
    }
    // SQL Server takes at most 2,100 values at a time.
    const each = kind === 'update' ? names.length * (keys.length + 1) + keys.length : names.length;
    const size = Math.max(1, Math.floor(2000 / each));
    for (let from = 0; from < rows.length; from += size) {
      const part = rows.slice(from, from + size);
      const args: unknown[] = [];
      const value = (v: unknown, n?: string) => { args.push(v); return d.value(args.length) + (n && c.type === 'postgres' ? `::${types.get(n)}` : ''); };
      const is = (r: unknown[]) => keys.map((k) => `${d.name(k)} = ${value(old(r, k))}`).join(' AND ');
      if (kind === 'update') {
        const sets = names.map((n) => `${d.name(n)} = CASE ${part.map((r) => `WHEN ${is(r)} THEN ${value(old(r, n), n)}`).join(' ')} END`).join(', ');
        await tx.run(`UPDATE ${ref} SET ${sets} WHERE ${part.map((r) => `(${is(r)})`).join(' OR ')}`, args);
      } else {
        const lines = part.map((r) => `(${names.map((n) => value(old(r, n), n)).join(', ')})`).join(', ');
        await tx.run(`INSERT INTO ${ref} (${names.map(d.name).join(', ')}) ${c.type === 'postgres' ? 'OVERRIDING SYSTEM VALUE ' : ''}VALUES ${lines}`, args);
      }
    }
    const back = await readRows(driver, tx, known, names, false);
    for (const [id, row] of before) {
      if (!equal(back.get(id), names.map((n) => old(row, n)))) throw new DbStudioError(`Row ${label(id)} couldn't be put back exactly as it was. Nothing was undone.`);
    }
  }, TIME);
  return rows.length;
}

const rowId = (key: unknown[]) => JSON.stringify(key.map(plain));
const label = (id: string) => (JSON.parse(id) as string[]).join(', ');
const equal = (a: unknown[] | undefined, b: unknown[] | undefined) => !!a && !!b && a.length === b.length && a.every((v, i) => same(v, b[i]));

function rowsSql(driver: Driver, c: Connection, { ref, where }: SingleChange, lock: boolean): string {
  const d = driver.dialect;
  const max = MAX_ROWS + 1;
  return `SELECT ${c.type === 'mssql' ? `TOP (${max}) ` : ''}* FROM ${ref}${lock ? d.lockTable : ''}${where ? ` WHERE ${where}\n` : ''}${c.type === 'mssql' ? '' : ` LIMIT ${max}`}${lock ? d.lockEnd : ''}`;
}

/** Reads these columns of the known rows by key. */
async function readRows(driver: Driver, tx: Tx, { change, keys, columns, before }: Known, names: string[], lock: boolean): Promise<Rows> {
  const d = driver.dialect;
  const out: Rows = new Map();
  const all = [...before.values()].map((r) => keys.map((k) => r[columns.indexOf(k)]));
  const size = Math.max(1, Math.floor(2000 / keys.length));
  for (let from = 0; from < all.length; from += size) {
    const part = all.slice(from, from + size);
    let n = 0;
    const where = keys.length === 1 ? `${d.name(keys[0]!)} IN (${part.map(() => d.value(++n)).join(', ')})` : part.map(() => `(${keys.map((k) => `${d.name(k)} = ${d.value(++n)}`).join(' AND ')})`).join(' OR ');
    const r = await tx.run(`SELECT ${[...keys, ...names].map(d.name).join(', ')} FROM ${change.ref}${lock ? d.lockTable : ''} WHERE ${where}${lock ? d.lockEnd : ''}`, part.flat());
    for (const row of r.rows) out.set(rowId(row.slice(0, keys.length)), row.slice(keys.length));
  }
  return out;
}
