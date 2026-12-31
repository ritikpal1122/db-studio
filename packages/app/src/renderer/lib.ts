import type { Change, DbType, Row, SchemaColumn, TableInfo } from '@db-studio/engine';
import type { Ran, SavedConnection } from '../shared/api.js';
import { text } from '../shared/text.js';

export interface TableName { schema: string; name: string }
export interface Edits { updates: Record<number, Row>; inserts: Row[]; deletes: number[] }
export const NO_EDITS: Edits = { updates: {}, inserts: [], deletes: [] };
export interface Order { column: string; desc: boolean }

export interface Tab {
  id: string;
  conn: string;
  title: string;
  /** Set when the tab was opened from a table. */
  table: TableName | null;
  view: 'data' | 'structure';
  sql: string;
  /** The SQL was written by the app from the filter and the order, not typed. */
  auto: boolean;
  /** Waiting for a connection. Nothing has been sent to the database yet. */
  connecting?: boolean;
  /** Show the SQL of an open table. SQL that isn't the app's own is always shown. */
  showSql?: boolean;
  where: string;
  /** The filter as picked from the dropdowns. Can be ahead of `where` until it is applied. */
  rules: Rule[];
  order: Order | null;
  ask: string;
  result: Ran | null;
  /** The table whose rows the result shows, when they can be traced back to one. */
  source: TableName | null;
  lastSql: string;
  /** When the rows were read. */
  at?: number;
  /** The rows are from an earlier visit and the current ones are on their way, or couldn't be read. */
  old?: boolean;
  maxRows: number;
  busy: '' | 'run' | 'claude' | 'preview' | 'save';
  error: string;
  /** The SQL that caused the error, for Claude to fix. */
  errorSql: string;
  note: string;
  explanation: string;
  selected: number | null;
  edits: Edits;
  labels: Record<string, Record<string, string>>;
  inTransaction: boolean;
}

export interface Schema { tables: TableInfo[]; columns: SchemaColumn[]; error: string; unknownHost: boolean; loading: boolean }

/** A setting this window keeps for itself. */
export const stored = <T>(key: string, fallback: T): T => { try { return JSON.parse(localStorage.getItem(key) ?? '') as T; } catch { return fallback; } };
export const TYPE_NAME = { mysql: 'MySQL', postgres: 'Postgres', mssql: 'SQL Server' } as const;
export const ENV_COLOR = { dev: 'var(--g)', stage: 'var(--y)', prod: 'var(--r)' } as const;
export const tint = (c: string, n = 16) => `color-mix(in srgb, ${c} ${n}%, transparent)`;
export const plural = (n: number, w: string) => `${n.toLocaleString('en')} ${w}${n === 1 ? '' : 's'}`;
export const countEdits = (e: Edits) => Object.keys(e.updates).length + e.inserts.length + e.deletes.length;
export const defaultSchema = (c: SavedConnection) => ({ mysql: c.database, postgres: 'public', mssql: 'dbo' })[c.type];

const RESERVED = new Set('all and any as asc between by case check column constraint create cross current default delete desc distinct drop else end exists false file foreign from full function grant group groups having in index inner insert intersect into is join key keys left like limit match not null of off offset on option or order outer percent plan primary public range rank read references right row rows schema select session set some system table then to top trigger true union unique update user using values view when where window with'.split(' '));
export function quote(type: DbType, name: string): string {
  if (/^[a-z_][a-z0-9_]*$/.test(name) && !RESERVED.has(name)) return name;
  if (type === 'mysql') return `\`${name.replaceAll('`', '``')}\``;
  return type === 'mssql' ? `[${name.replaceAll(']', ']]')}]` : `"${name.replaceAll('"', '""')}"`;
}
export function literal(type: DbType, v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' || typeof v === 'boolean') return type === 'mssql' && typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
  const t = text(v);
  if (v instanceof Uint8Array) return type === 'postgres' ? `'\\x${t.slice(2)}'` : t;
  const safe = (type === 'mysql' ? t.replaceAll('\\', '\\\\') : t).replaceAll("'", "''");
  return `${type === 'mssql' && /[^\x00-\x7f]/.test(t) ? 'N' : ''}'${safe}'`;
}
/** A value typed by the user for a column of this type. */
export const typed = (type: DbType, columnType: string, v: string) => (isNumeric(columnType) && /^-?\d+(\.\d+)?$/.test(v) ? v : literal(type, v));

export function tableRef(c: SavedConnection, t: TableName): string {
  return (t.schema.toLowerCase() === defaultSchema(c).toLowerCase() ? '' : `${quote(c.type, t.schema)}.`) + quote(c.type, t.name);
}
export function tableSql(c: SavedConnection, t: TableName, where: string, order: Order | null): string {
  return `SELECT *\nFROM ${tableRef(c, t)}${where ? `\nWHERE ${where}` : ''}${order ? `\nORDER BY ${quote(c.type, order.column)}${order.desc ? ' DESC' : ''}` : ''};`;
}

export const isNumeric = (type: string) => /^(tiny|small|medium|big)?int|^integer|^(decimal|numeric|float|real|double|money|smallmoney|bigserial|serial)/i.test(type);
export const isDate = (type: string) => /^(date|time|timestamp|smalldatetime)/i.test(type);
export const isBinary = (type: string) => /^(binary|varbinary|(tiny|medium|long)?blob|bytea|image|rowversion|timestamp$)/i.test(type);
export const isText = (type: string) => /char|text|enum|^set|uuid|uniqueidentifier/i.test(type);

const WORD = { over: '>', above: '>', under: '<', below: '<', is: '=', equals: '=', contains: 'like', '>': '>', '<': '<', '>=': '>=', '<=': '<=', '=': '=', '!=': '<>' } as const;

/** Turns "active with cases over 100" into a WHERE clause, or null when it isn't a simple filter. */
export function simpleFilter(q: string, type: DbType, columns: SchemaColumn[], pills: Record<string, string[]>): string | null {
  const parts = q.trim().split(/\s+(?:and|with)\s+|\s*,\s*/i).filter(Boolean);
  if (!parts.length) return null;
  const out: string[] = [];
  for (const part of parts) {
    const m = part.match(/^([\w ]+?)\s*(>=|<=|!=|>|<|=|\b(?:over|above|under|below|is|equals|contains)\b)\s*(.+)$/i);
    const column = m && columns.find((c) => c.name.toLowerCase() === m[1]!.trim().toLowerCase().replaceAll(' ', '_'));
    if (m && column) {
      const op = WORD[m[2]!.toLowerCase() as keyof typeof WORD];
      const value = m[3]!.trim().replace(/^(['"])(.*)\1$/, '$2');
      const name = quote(type, column.name);
      if (/^(null|empty)$/i.test(value) && op === '=') out.push(`${name} IS NULL`);
      else if (op === 'like') out.push(`${name} LIKE ${literal(type, `%${value}%`)}`);
      else out.push(`${name} ${op} ${typed(type, column.type, value)}`);
      continue;
    }
    const pill = Object.entries(pills).flatMap(([c, values]) => values.filter((v) => v.toLowerCase() === part.toLowerCase()).map((v) => [c, v] as const))[0];
    if (!pill) return null;
    out.push(`${quote(type, pill[0])} = ${literal(type, pill[1])}`);
  }
  return out.join('\n  AND ');
}

export type Op = 'is' | 'not' | 'contains' | 'lacks' | 'starts' | 'over' | 'least' | 'under' | 'most' | 'in' | 'null' | 'filled';
export interface Rule { id: number; column: string; op: Op; value: string }
const EMPTY_OPS: [Op, string][] = [['null', 'is null'], ['filled', 'is not null']];
const LIKE_OPS: [Op, string][] = [['contains', 'contains'], ['lacks', "doesn't contain"], ['starts', 'starts with']];
/** What a column of this type can be compared with, the usual one first. */
export function opsFor(type: string): [Op, string][] {
  const same: [Op, string][] = [['is', 'is'], ['not', 'is not']];
  if (isDate(type)) return [['is', 'is'], ['over', 'is after'], ['least', 'is on or after'], ['under', 'is before'], ['most', 'is on or before'], ...EMPTY_OPS];
  if (isBinary(type)) return EMPTY_OPS;
  if (/^json/i.test(type)) return [...LIKE_OPS.slice(0, 2), ...EMPTY_OPS];
  if (isNumeric(type)) return [...same, ['over', 'is over'], ['least', 'is at least'], ['under', 'is under'], ['most', 'is at most'], ['in', 'is one of'], ...EMPTY_OPS];
  if (/char|text/i.test(type)) return [...same, ...LIKE_OPS, ['in', 'is one of'], ...EMPTY_OPS];
  return [...same, ...EMPTY_OPS];
}
export const needsValue = (op: Op) => op !== 'null' && op !== 'filled';

/** One picked condition as SQL, or what is missing from it. */
export function ruleSql(type: DbType, column: SchemaColumn, op: Op, input: string): { sql: string } | { problem: string } {
  const name = quote(type, column.name);
  if (op === 'null') return { sql: `${name} IS NULL` };
  if (op === 'filled') return { sql: `${name} IS NOT NULL` };
  const values = (op === 'in' ? input.split(',') : [input]).map((v) => v.trim()).filter(Boolean);
  if (!values.length) return { problem: 'Enter a value' };
  if (isNumeric(column.type) && !values.every((v) => /^-?\d+(\.\d+)?$/.test(v))) return { problem: 'Enter a number' };
  const value = values[0]!;
  const v = typed(type, column.type, value);
  if (op === 'in') return { sql: `${name} IN (${values.map((x) => typed(type, column.type, x)).join(', ')})` };
  if (op === 'contains' || op === 'lacks' || op === 'starts') {
    // % and _ typed by the user mean themselves.
    const plain = value.replace(/[!%_[]/g, '!$&');
    const like = `${type === 'postgres' && !/char|text/i.test(column.type) ? `${name}::text` : name} ${op === 'lacks' ? 'NOT ' : ''}${type === 'postgres' ? 'ILIKE' : 'LIKE'} ${literal(type, `${op === 'starts' ? '' : '%'}${plain}%`)}${plain === value ? '' : " ESCAPE '!'"}`;
    return { sql: op === 'lacks' ? `(${like} OR ${name} IS NULL)` : like };
  }
  if (/^(date|timestamp|smalldatetime)/i.test(column.type)) {
    const day = /^\d{4}-\d\d-\d\d$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
    if (!/^\d{4}-\d\d-\d\d([ T]\d\d:\d\d.*)?$/.test(value) || (day && (Number.isNaN(+day) || day.toISOString().slice(0, 10) !== value))) return { problem: 'Enter a date, such as 2026-12-30' };
    // A day in a column with a time means the whole day, not midnight.
    if (day && !/^date$/i.test(column.type)) {
      const next = literal(type, new Date(+day + 86_400_000).toISOString().slice(0, 10));
      if (op === 'is') return { sql: `${name} >= ${v}\n  AND ${name} < ${next}` };
      if (op === 'over') return { sql: `${name} >= ${next}` };
      if (op === 'most') return { sql: `${name} < ${next}` };
    }
  }
  if (op === 'not') return { sql: `(${name} <> ${v} OR ${name} IS NULL)` };
  return { sql: `${name} ${{ is: '=', over: '>', least: '>=', under: '<', most: '<=' }[op]} ${v}` };
}

/** Columns that hold a few repeating words, such as a status. They are shown as pills. */
export function pillColumns(result: Ran, types: Map<string, string>, keys: Set<string>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  result.columns.forEach((name, i) => {
    const type = types.get(name) ?? '';
    if (keys.has(name) || (type && !isText(type))) return;
    const seen = new Set<string>();
    let filled = 0;
    for (const r of result.rows) {
      const v = r[i];
      if (v === null) continue;
      if (typeof v !== 'string' || v.length > 24 || !v || v.split(/\s+/).length > 2) return;
      filled++;
      seen.add(v);
      if (seen.size > 8) return;
    }
    if (!seen.size) return;
    if (/^enum/i.test(type) || /status|state|priority|severity|^type$|_type$|role|environment/i.test(name) || (seen.size <= 6 && filled >= 20)) out[name] = [...seen];
  });
  return out;
}

const WORD_COLOR: [RegExp, string][] = [
  [/^(active|passed|pass|success|succeeded|done|completed?|enabled|open|approved|online|healthy|yes|live|paid|delivered)$/i, 'var(--g)'],
  [/^(paused|pending|warning|skipped|draft|waiting|on[ _]hold|blocked|medium|stage|refunded)$/i, 'var(--y)'],
  [/^(failed|fail|error|rejected|cancell?ed|deleted|critical|high|offline|prod)$/i, 'var(--r)'],
  [/^(running|in[ _]progress|queued|started|new|processing|shipped)$/i, 'var(--b)'],
];
export const pillColor = (v: string) => WORD_COLOR.find(([r]) => r.test(v))?.[1] ?? 'var(--n)';

export function rowKey(result: Ran, row: number, keys: string[]): Row {
  return Object.fromEntries(keys.map((k) => [k, result.rows[row]![result.columns.indexOf(k)]]));
}

export function toChanges(tab: Tab, keys: string[]): Change[] {
  const r = tab.result!;
  const at = (row: number, column: string) => r.rows[row]![r.columns.indexOf(column)];
  return [
    ...Object.entries(tab.edits.updates).map(([i, after]): Change => ({ kind: 'update', key: rowKey(r, +i, keys), before: Object.fromEntries(Object.keys(after).map((c) => [c, at(+i, c)])), after })),
    ...tab.edits.deletes.map((i): Change => ({ kind: 'delete', key: rowKey(r, i, keys), before: Object.fromEntries(r.columns.filter((c) => !(at(i, c) instanceof Uint8Array)).map((c) => [c, at(i, c)])) })),
    ...tab.edits.inserts.map((after): Change => ({ kind: 'insert', after })),
  ];
}

export function changeSql(c: SavedConnection, t: TableName, x: Change): string {
  const q = (n: string) => quote(c.type, n);
  const list = (row: Row, join: string) => Object.entries(row).map(([n, v]) => `${q(n)} = ${literal(c.type, v)}`).join(join);
  if (x.kind === 'insert') return `INSERT INTO ${tableRef(c, t)} (${Object.keys(x.after).map(q).join(', ')}) VALUES (${Object.values(x.after).map((v) => literal(c.type, v)).join(', ')});`;
  if (x.kind === 'delete') return `DELETE FROM ${tableRef(c, t)} WHERE ${list(x.key, ' AND ')};`;
  return `UPDATE ${tableRef(c, t)} SET ${list(x.after, ', ')} WHERE ${list(x.key, ' AND ')};`;
}

export const ago = (at: number, now = Date.now()) => { const m = Math.floor((now - at) / 60_000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 2880 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} days ago`; };

/** Names that contain the search, the exact one first, then those that start with it. */
export function search<T>(items: T[], q: string, name: (x: T) => string): T[] {
  const w = q.trim().toLowerCase();
  const rank = (x: T) => { const n = name(x).toLowerCase(); return n === w ? 0 : n.startsWith(w) ? 1 : 2; };
  return items.filter((x) => name(x).toLowerCase().includes(w)).sort((a, b) => rank(a) - rank(b));
}

/** Tables that share a first word are grouped once there are three of them. */
export function groupTables(tables: TableInfo[], pinned: string[], home: string): { name: string; items: TableInfo[] }[] {
  const id = (t: TableInfo) => `${t.schema}.${t.name}`;
  const pins = tables.filter((t) => pinned.includes(id(t)));
  const groups = new Map<string, TableInfo[]>();
  const word = (t: TableInfo) => `${t.schema === home ? '' : `${t.schema}.`}${t.name.toLowerCase().split('_')[0]}`;
  for (const t of tables) groups.set(word(t), [...(groups.get(word(t)) ?? []), t]);
  // A list that fits on the screen reads best as one list.
  const big = tables.length > 25 ? [...groups].filter(([, l]) => l.length >= 3) : [];
  const inBig = new Set(big.flatMap(([, l]) => l));
  const rest = tables.filter((t) => !inBig.has(t));
  return [
    ...(pins.length ? [{ name: 'Pinned', items: pins }] : []),
    ...(rest.length ? [{ name: big.length ? 'Other tables' : 'Tables', items: rest }] : []),
    ...big.map(([name, items]) => ({ name, items })),
  ];
}

export interface Piece { text: string; kind: '' | 'key' | 'str' | 'lit' }
/** JSON laid out over several lines, or null for anything else. Works on the text itself, so long numbers keep every digit. */
export function prettyJson(t: string): Piece[] | null {
  if (!/^\s*[[{]/.test(t) || t.length > 200_000) return null;
  try { JSON.parse(t); } catch { return null; }
  const tokens = t.match(/"(?:[^"\\]|\\.)*"|[[\]{},:]|[^\s[\]{},:"]+/g)!;
  const out: Piece[] = [];
  const put = (text: string, kind: Piece['kind'] = '') => { const last = out.at(-1); if (last && !kind && !last.kind) last.text += text; else out.push({ text, kind }); };
  let depth = 0;
  const line = () => put(`\n${'  '.repeat(depth)}`);
  tokens.forEach((x, i) => {
    if (x === '{' || x === '[') { put(x); depth++; if (!']}'.includes(tokens[i + 1]!)) line(); }
    else if (x === '}' || x === ']') { depth--; if (!'[{'.includes(tokens[i - 1]!)) line(); put(x); }
    else if (x === ',') { put(x); line(); }
    else if (x === ':') put(': ');
    else put(x, x[0] !== '"' ? 'lit' : tokens[i + 1] === ':' ? 'key' : 'str');
  });
  return out;
}
