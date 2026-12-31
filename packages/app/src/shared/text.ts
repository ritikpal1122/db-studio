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

/** Says what to do about a server that can't be reached. Any other message stays as it is. */
export function connectProblem(m: string): string {
  const code = /\b(?:connect|getaddrinfo) (E[A-Z_]+)|^(?=(connection timeout|timeout expired|Timed out while waiting for handshake)$)/i.exec(m);
  if (!code) return m;
  const start = /^Can't connect to the SSH server\. /.exec(m)?.[0] ?? '';
  const what = code[1]?.toUpperCase();
  if (what === 'ECONNREFUSED') return `${start}Nothing is listening at this address. Check the host and port, and that the server is running.`;
  if (what === 'ENOTFOUND' || what === 'EAI_AGAIN') return `${start}The host name wasn't found. Check the host, and that your internet or VPN is on.`;
  if (!what || ['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN'].includes(what)) return `${start}The server didn't answer. Check that your internet or VPN is on, then try again.`;
  return m;
}
