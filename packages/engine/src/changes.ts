import type { Driver, Tx } from './drivers/driver.js';
import { DbStudioError, type Change, type Row, type SaveResult, type TableDetail } from './types.js';

/** Saves edits from the grid in one transaction, and only if nobody changed those rows in the meantime. */
export async function saveChanges(driver: Driver, table: TableDetail, changes: Change[], log: (sql: string) => void): Promise<SaveResult> {
  const d = driver.dialect;
  const keys = table.columns.filter((c) => c.primaryKey).map((c) => c.name);
  const known = new Set(table.columns.map((c) => c.name));
  if (!keys.length) throw new DbStudioError(`"${table.name}" has no primary key, so its rows can't be edited safely.`);
  for (const c of changes) for (const row of [c.kind === 'insert' ? {} : c.key, 'before' in c ? c.before : {}, 'after' in c ? c.after : {}]) {
    const strange = Object.keys(row).find((n) => !known.has(n));
    if (strange) throw new DbStudioError(`"${table.name}" has no column called "${strange}".`);
  }

  if (await driver.cannotRollBack?.(table.name)) throw new DbStudioError(`"${table.name}" doesn't support transactions, so edits here can't be saved safely. Use SQL instead.`);

  const target = `${d.name(table.schema)}.${d.name(table.name)}`;
  const sideEffects = await driver.hasSideEffects(table.schema, table.name);
  const undo: Change[] = [];
  let noUndo: string | undefined = sideEffects ? 'This table has triggers or cascading links, so an undo could leave other changes behind.' : undefined;
  const sent: string[] = [];

  await driver.transaction(async (tx) => {
    const run = (sql: string, args: unknown[]) => { sent.push(sql); return tx.run(sql, args); };
    for (const c of changes) {
      if (c.kind === 'insert') {
        const names = Object.keys(c.after);
        if (!names.length) throw new DbStudioError('Fill in at least one value for the new row.');
        const r = await run(`INSERT INTO ${target} (${names.map(d.name).join(', ')}) VALUES (${names.map((_, i) => d.value(i + 1)).join(', ')})${driver.dialect.value(1) === '$1' ? ` RETURNING ${keys.map(d.name).join(', ')}` : ''}`, Object.values(c.after));
        const key: Row = {};
        for (const [i, k] of keys.entries()) key[k] = r.rows[0]?.[i] ?? c.after[k] ?? (keys.length === 1 ? r.insertId : undefined);
        if (Object.values(key).some((v) => v === undefined || v === null)) noUndo ??= "The new row's key isn't known, so it can't be removed again.";
        else undo.unshift({ kind: 'delete', key, before: await read(tx, key) });
        continue;
      }
      if (keys.some((k) => c.key[k] === undefined || c.key[k] === null)) throw new DbStudioError('The key of a row is missing. Reload the table.');
      const now = await read(tx, c.key);
      const moved = Object.keys(c.before).filter((n) => !same(now[n], c.before[n]));
      if (moved.length) {
        throw new DbStudioError(`Row ${Object.values(c.key).join(', ')} was changed by someone else. ${moved.map((n) => `${n} was ${show(c.before[n])} and is now ${show(now[n])}`).join('; ')}. Nothing was saved.`);
      }
      const where = (from: number) => keys.map((k, i) => `${d.name(k)} = ${d.value(from + i)}`).join(' AND ');
      const keyValues = keys.map((k) => c.key[k]);
      if (c.kind === 'delete') {
        one(await run(`DELETE FROM ${target} WHERE ${where(1)}`, keyValues));
        undo.unshift({ kind: 'insert', after: now });
        // Reversing this needs values exactly as they were, which dates and generated columns don't guarantee here.
        if (d.lockTable) noUndo ??= "Deleted rows can't be put back on SQL Server.";
      } else {
        const names = Object.keys(c.after);
        if (names.some((n) => Object.values(now).some((v) => v instanceof Date) && now[n] instanceof Date)) noUndo ??= "An exact date can't be put back on SQL Server.";
        one(await run(`UPDATE ${target} SET ${names.map((n, i) => `${d.name(n)} = ${d.value(i + 1)}`).join(', ')} WHERE ${where(names.length + 1)}`, [...Object.values(c.after), ...keyValues]));
        const key = Object.fromEntries(keys.map((k) => [k, c.after[k] ?? c.key[k]]));
        const saved = await read(tx, key);
        undo.unshift({ kind: 'update', key, before: pick(saved, names), after: pick(now, names) });
      }
    }
  });
  for (const sql of sent) log(sql);
  return noUndo ? { saved: changes.length, undo: null, noUndo } : { saved: changes.length, undo };

  async function read(tx: Tx, key: Row): Promise<Row> {
    const r = await tx.run(`SELECT * FROM ${target}${d.lockTable} WHERE ${keys.map((k, i) => `${d.name(k)} = ${d.value(i + 1)}`).join(' AND ')}${d.lockEnd}`, keys.map((k) => key[k]));
    if (r.rows.length !== 1) throw new DbStudioError(`Row ${Object.values(key).join(', ')} no longer exists. Nothing was saved.`);
    return Object.fromEntries(r.columns.map((n, i) => [n, r.rows[0]![i]]));
  }
}

/** MySQL counts only rows whose values really changed, so zero is fine there: the row was just read and locked. */
function one(r: { affected: number }): void {
  if (r.affected > 1) throw new DbStudioError('More than one row would have changed. Nothing was saved.');
}
const pick = (row: Row, names: string[]): Row => Object.fromEntries(names.map((n) => [n, row[n]]));
export const plain = (v: unknown): string => (v instanceof Date ? v.toISOString() : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : typeof v === 'object' ? JSON.stringify(v) : String(v));
export const same = (a: unknown, b: unknown) => plain(a ?? null) === plain(b ?? null);
export const show = (v: unknown) => (v === null || v === undefined ? 'empty' : `"${plain(v).slice(0, 80)}"`);
