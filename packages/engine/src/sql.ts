// Safe to load in the app's window: nothing here touches Node.
import { lex, type Token } from './lexer.js';
import type { DbType } from './types.js';

const word = (t: Token | undefined) => (t?.kind === 'word' ? t.text.toLowerCase() : '');
const symbol = (t: Token | undefined, s: string) => t?.kind === 'symbol' && t.text === s;
function tokens(sql: string, type: DbType): Token[] | null {
  try { return lex(sql, type); } catch { return null; }
}

/** Returns rows and changes nothing, as far as its shape tells. Decides how to fetch, not what is allowed. */
export function isRead(sql: string, type: DbType): boolean {
  const t = tokens(sql, type);
  if (!t || !['select', 'with', 'table', 'values'].includes(word(t[0]))) return false;
  return !t.some((x, i) => (symbol(x, ';') && i < t.length - 1) || ['insert', 'update', 'delete', 'merge', 'into', 'exec', 'execute'].includes(word(x)));
}

export interface Statement { text: string; start: number; end: number }

/** Splits at semicolons outside strings and comments. SQL that can't be read stays whole. */
export function statements(sql: string, type: DbType): Statement[] {
  const t = tokens(sql, type);
  const cuts = t ? t.filter((x) => symbol(x, ';')).map((x) => x.end) : [];
  const out: Statement[] = [];
  let from = 0;
  for (const to of [...cuts, sql.length]) {
    const part = sql.slice(from, to);
    const text = part.trim();
    if (text && text !== ';') { const start = from + part.indexOf(text[0]!); out.push({ text, start, end: start + text.length }); }
    from = to;
  }
  return out;
}

export function statementAt(sql: string, position: number, type: DbType): Statement | undefined {
  const all = statements(sql, type);
  return all.find((s) => position <= s.end) ?? all.at(-1);
}

/** One data change that can be tried and rolled back. T-SQL needs no semicolons, so every word is checked. */
export function canPreview(sql: string, type: DbType): boolean {
  const t = tokens(sql, type);
  if (!t || statements(sql, type).length !== 1 || !['insert', 'update', 'delete', 'merge', 'with'].includes(word(t[0])) || isRead(sql, type)) return false;
  return !t.some((x) => ['commit', 'rollback', 'begin', 'exec', 'execute', 'create', 'drop', 'alter', 'truncate', 'grant', 'revoke', 'call', 'save'].includes(word(x)));
}

export interface SingleChange { kind: 'update' | 'delete'; schema: string | null; table: string; /** The table as it was typed. */ ref: string; set: string[]; where: string }

/** Takes apart a plain UPDATE or DELETE of one table. Anything else gives null, because then its rows can't be found with certainty. */
export function singleChange(sql: string, type: DbType): SingleChange | null {
  const t = tokens(sql, type);
  if (!t) return null;
  while (symbol(t.at(-1), ';')) t.pop();
  // Variables and temporary tables belong to the tab's own connection, and a random WHERE finds other rows each time.
  if (t.some((x) => symbol(x, ';') || symbol(x, '@') || symbol(x, '#') || ['rand', 'random', 'newid', 'uuid', 'gen_random_uuid', 'sleep', 'pg_sleep', 'nextval', 'last_insert_id', 'row_count', 'found_rows'].includes(word(x)))) return null;
  const kind = word(t[0]);
  if (kind !== 'update' && kind !== 'delete') return null;
  let i = 1;
  if (kind === 'delete' && word(t[i++]) !== 'from') return null;
  const first = t[i]!;
  const parts: string[] = [];
  for (;;) {
    const name = t[i++];
    if (!name || !['word', 'quoted'].includes(name.kind)) return null;
    parts.push(type === 'postgres' && name.kind === 'word' ? name.text.toLowerCase() : name.text);
    if (!symbol(t[i], '.')) break;
    i++;
  }
  if (parts.length > 2) return null;
  const ref = sql.slice(first.start, t[i - 1]!.end);
  const set: string[] = [];
  if (kind === 'update' && word(t[i++]) !== 'set') return null;
  let depth = 0;
  let where = -1;
  let expectName = kind === 'update';
  for (; i < t.length; i++) {
    const x = t[i]!;
    if (expectName) {
      if (!['word', 'quoted'].includes(x.kind) || !symbol(t[i + 1], '=')) return null;
      set.push(type === 'postgres' && x.kind === 'word' ? x.text.toLowerCase() : x.text);
      expectName = false;
      continue;
    }
    if (symbol(x, '(')) depth++;
    if (symbol(x, ')')) depth--;
    if (depth) continue;
    if (word(x) === 'where' && where < 0) { where = i + 1; continue; }
    if (['from', 'join', 'order', 'limit', 'returning', 'output', 'option', 'using', 'current', 'where', 'set', 'with', 'select', 'insert', 'update', 'delete', 'merge', 'declare', ...(type === 'mssql' ? ['if'] : []), 'while', 'print', 'waitfor', 'use', 'exec', 'execute', 'truncate', 'drop', 'create', 'alter', 'begin', 'commit', 'rollback', 'go', 'union'].includes(word(x))) return null;
    if (where < 0 && (kind === 'delete')) return null;
    if (where < 0 && symbol(x, ',')) expectName = true;
  }
  if (depth || expectName || where === t.length) return null;
  return { kind, schema: parts.length === 2 ? parts[0]! : null, table: parts.at(-1)!, ref, set, where: where < 0 ? '' : sql.slice(t[where]!.start, t.at(-1)!.end) };
}

/** Changes or removes what is already there, so it's worth a look before it runs. */
export function needsLook(sql: string, type: DbType): boolean {
  const t = tokens(sql, type) ?? [];
  const first = word(t[0]);
  const risky = ['update', 'delete', 'merge', 'truncate', 'drop'];
  if (risky.includes(first)) return true;
  if (first === 'alter') return t.some((x) => word(x) === 'drop');
  if (first === 'with') return !isRead(sql, type);
  // T-SQL needs no semicolon between statements.
  return type === 'mssql' && !['create'].includes(first) && t.some((x) => risky.includes(word(x)));
}

/** An UPDATE or DELETE that would touch every row. */
export function changesEveryRow(sql: string, type: DbType): boolean {
  return statements(sql, type).some((s) => {
    const t = tokens(s.text, type) ?? [];
    let depth = 0;
    const top = t.filter((x) => { if (symbol(x, '(')) depth++; if (symbol(x, ')')) depth--; return depth === 0; }).map(word);
    return ['update', 'delete'].includes(top[0] === 'with' ? (top.find((w) => ['update', 'delete', 'select', 'insert'].includes(w)) ?? '') : (top[0] ?? '')) && !top.includes('where');
  });
}

/** The table behind a plain `SELECT * FROM table ...`, whose rows can then be edited. */
export function singleTable(sql: string, type: DbType): { schema: string | null; table: string } | null {
  const t = tokens(sql, type);
  if (!t) return null;
  while (symbol(t.at(-1), ';')) t.pop();
  let i = 0;
  if (word(t[i++]) !== 'select') return null;
  if (word(t[i]) === 'top') { i++; if (symbol(t[i], '(')) i += 3; else i++; }
  if (!symbol(t[i++], '*') || word(t[i++]) !== 'from') return null;
  const parts: string[] = [];
  for (;;) {
    const name = t[i++];
    if (!name || !['word', 'quoted'].includes(name.kind)) return null;
    parts.push(name.text);
    if (!symbol(t[i], '.')) break;
    i++;
  }
  if (parts.length > 2 || (t[i] && !['where', 'order', 'limit'].includes(word(t[i])))) return null;
  if (t.slice(i).some((x) => ['union', 'intersect', 'except', 'group', 'having'].includes(word(x)))) return null;
  return { schema: parts.length === 2 ? parts[0]! : null, table: parts.at(-1)! };
}

/** Takes out strings and numbers, so SQL can be shown to Claude without the values in it. */
export function withoutValues(sql: string, type: DbType): string {
  const t = tokens(sql, type);
  if (!t) return '[SQL left out, because its values could not be removed]';
  // Built from the tokens, so comments go too.
  return t.map((x) => (x.kind === 'string' ? "'…'" : x.kind === 'number' ? '0' : x.kind === 'quoted' ? (type === 'mysql' ? `\`${x.text}\`` : `"${x.text}"`) : x.text)).join(' ');
}
