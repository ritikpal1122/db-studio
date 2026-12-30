import type { DbType } from './types.js';

export interface Token {
  kind: 'word' | 'quoted' | 'string' | 'number' | 'symbol';
  /** Names lose their quotes; words keep their case. */
  text: string;
  /** Where it stands in the original SQL. */
  start: number;
  end: number;
}

/** Thrown when the SQL can't be read with certainty. Callers must refuse the query. */
export class LexError extends Error {}

const WORD = /[\p{L}_][\p{L}\p{N}_$#]*/uy;
const NUMBER = /(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/y;

/**
 * Splits SQL into tokens and drops comments. It has to agree with the server on where
 * strings and comments end, so anything ambiguous is an error and never a guess.
 */
export function lex(sql: string, type: DbType): Token[] {
  const out: Token[] = [];
  let i = 0;
  const add = (kind: Token['kind'], text: string) => { out.push({ kind, text, start: 0, end: 0 }); };
  const match = (re: RegExp) => { re.lastIndex = i; return re.exec(sql)?.[0]; };

  /** Reads up to the closing quote; a doubled quote stands for itself. */
  const quoted = (close: string, backslash: boolean): string => {
    let text = '';
    for (i++; i < sql.length; i++) {
      const c = sql[i]!;
      if (backslash && c === '\\') { text += sql[++i] ?? ''; continue; }
      if (c === close) {
        if (sql[i + 1] !== close) { i++; return text; }
        i++;
      }
      text += c;
    }
    throw new LexError('A quote is never closed.');
  };

  let from = 0;
  let placed = 0;
  const place = () => { if (out.length > placed) { Object.assign(out[placed]!, { start: from, end: i }); placed++; } };
  while (i < sql.length) {
    place();
    from = i;
    const c = sql[i]!;
    const two = sql.slice(i, i + 2);
    if (c === '\0') throw new LexError('The query contains a null character.');
    if (/\s/.test(c)) { i++; continue; }

    if (two === '--') {
      if (type === 'mysql' && !/^(\s|$)/.test(sql.slice(i + 2, i + 3))) throw new LexError('Put a space after "--".');
      while (i < sql.length && sql[i] !== '\n') {
        // Servers differ on whether a lone carriage return ends a comment.
        if (sql[i] === '\r' && sql[i + 1] !== '\n') throw new LexError('A comment contains a stray carriage return.');
        i++;
      }
      continue;
    }
    if (type === 'mysql' && c === '#') { while (i < sql.length && sql[i] !== '\n') i++; continue; }
    if (two === '/*') {
      if (type === 'mysql' && /^(!|M!|\+)/.test(sql.slice(i + 2, i + 4))) throw new LexError('MySQL special comments are not allowed.');
      let depth = 1;
      for (i += 2; depth > 0; ) {
        if (i >= sql.length) throw new LexError('A comment is never closed.');
        const t = sql.slice(i, i + 2);
        if (t === '*/') { depth--; i += 2; }
        else if (t === '/*') {
          if (type === 'mysql') throw new LexError('Nested comments are not allowed.');
          depth++; i += 2;
        } else i++;
      }
      continue;
    }

    if (type === 'postgres') {
      if (/^[uU]&['"]/.test(sql.slice(i, i + 3))) throw new LexError('Unicode escape strings are not allowed.');
      if (/^[eE]'/.test(two)) { i++; add('string', quoted("'", true)); continue; }
      if (c === '$') {
        const tag = /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(sql.slice(i))?.[0];
        if (tag) {
          const end = sql.indexOf(tag, i + tag.length);
          if (end < 0) throw new LexError('A dollar-quoted string is never closed.');
          add('string', sql.slice(i + tag.length, end));
          i = end + tag.length;
          continue;
        }
      }
    }
    if (c === "'") { add('string', quoted("'", type === 'mysql')); continue; }
    // In MySQL this is a string or a name depending on settings, so treat it as a name: the stricter reading.
    if (c === '"') { add('quoted', quoted('"', type === 'mysql')); continue; }
    if (c === '`' && type === 'mysql') { add('quoted', quoted('`', false)); continue; }
    if (c === '[' && type === 'mssql') { add('quoted', quoted(']', false)); continue; }

    const word = match(WORD);
    if (word) { add('word', word); i += word.length; continue; }
    const number = match(NUMBER);
    if (number) { add('number', number); i += number.length; continue; }
    if (two === ':=') { add('symbol', ':='); i += 2; continue; }
    add('symbol', c);
    i++;
  }
  place();
  return out;
}
