/** A database value as text, exact enough to edit and send back. */
export function text(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().replace('T', ' ').replace(/(\.000)?Z$/, '');
  if (v instanceof Uint8Array) return `0x${[...v].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

export function csv(columns: string[], rows: unknown[][]): string {
  const cell = (v: unknown) => { const t = text(v); return /[",\r\n]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t; };
  return [columns, ...rows].map((r) => r.map(cell).join(',')).join('\n') + '\n';
}

export function json(columns: string[], rows: unknown[][]): string {
  // Two columns can share a name, for example after a join.
  const names = columns.map((c, i) => { const before = columns.slice(0, i).filter((x) => x === c).length; return before ? `${c}_${before + 1}` : c; });
  return JSON.stringify(rows.map((r) => Object.fromEntries(names.map((n, i) => { const v = r[i]; return [n, v === null || ['number', 'boolean'].includes(typeof v) ? v : text(v)]; }))), null, 2) + '\n';
}
