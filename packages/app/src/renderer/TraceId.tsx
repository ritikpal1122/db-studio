import { useEffect, useRef, useState } from 'react';
import type { Place, Trace } from '@db-studio/engine';
import { api, message } from './api.js';
import { Dialog } from './Dialog.js';
import { plural } from './lib.js';

/** What was found last, so coming back shows it again. */
export interface Trail { conn: string; found: Trace; path: string[] }

/** Follows an ID through the database: where it is, what it is, and which IDs it leads to. */
export function TraceId({ conn, start, last, onLast, onOpen, onClose }: { conn: string; start: string; last: Trail | null; onLast(t: Trail): void; onOpen(p: Place, value: string): void; onClose(): void }) {
  const keep = last?.conn === conn && (!start || start === last.found.value) ? last : null;
  const [q, setQ] = useState(start || keep?.found.value || '');
  const [found, setFound] = useState<Trace | null>(keep?.found ?? null);
  const [path, setPath] = useState<string[]>(keep?.path ?? []);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const turn = useRef(0);
  useEffect(() => { if (start && !keep) void go(start, []); return () => { turn.current++; }; }, []);

  async function go(value: string, before: string[]) {
    if (!value.trim()) return;
    const n = ++turn.current;
    setQ(value); setError(''); setBusy('Looking…');
    try {
      const t = await api.trace(conn, value);
      if (n !== turn.current) return;
      const steps = [...before, t.value];
      setFound(t); setPath(steps); setQ(t.value); onLast({ conn, found: t, path: steps });
    } catch (e) { if (n === turn.current) setError(message(e)); }
    if (n === turn.current) setBusy('');
  }
  async function rest() {
    if (!found) return;
    const n = ++turn.current;
    const tables = [...new Set(found.slow.map((p) => `${p.schema}.${p.table}`))];
    let now = found;
    const missed: Place[] = [];
    setError('');
    try {
      for (const [i, t] of tables.entries()) {
        setBusy(`Reading ${t.split('.').at(-1)}, ${i + 1} of ${tables.length}…`);
        const mine = now.slow.filter((p) => `${p.schema}.${p.table}` === t && !missed.includes(p));
        const r = await api.traceIn(conn, now.value, mine);
        if (n !== turn.current) return;
        missed.push(...r.missed);
        now = { ...now, hits: [...now.hits, ...r.hits], searched: now.searched + mine.length - r.missed.length, slow: now.slow.filter((p) => !mine.includes(p)) };
        setFound(now); onLast({ conn, found: now, path });
      }
      if (missed.length) setError(`Couldn't finish ${[...new Set(missed.map((p) => p.table))].join(', ')}. ${missed.length === 1 ? 'It' : 'They'} took too long or can't be read.`);
    } catch (e) { if (n === turn.current) setError(message(e)); }
    if (n === turn.current) setBusy('');
  }
  const stop = () => { turn.current++; setBusy(''); };
  const shown = found && !(busy === 'Looking…') ? found : null;
  const bigTables = shown ? new Set(shown.slow.map((p) => `${p.schema}.${p.table}`)).size : 0;
  return (
    <Dialog label="Find an ID" size="big trace" onClose={onClose}>
      <form className="tracebar" onSubmit={(e) => { e.preventDefault(); void go(q, []); }}>
        <input className="find big" aria-label="ID to find" autoFocus spellCheck={false} placeholder={`Paste an ID to find it in every table of ${conn}`} value={q} onChange={(e) => setQ(e.target.value)} onFocus={(e) => e.target.select()} />
        {busy ? <button type="button" className="sec" onClick={stop}>Stop</button> : <button className="pri" disabled={!q.trim()}>Find</button>}
      </form>
      {path.length > 1 && <div className="path" aria-label="Path">{path.map((v, i) => <span key={i}>{i > 0 && <span aria-hidden className="dim">›</span>}<button type="button" className="quiet" disabled={i === path.length - 1} onClick={() => void go(v, path.slice(0, i))}>{v}</button></span>)}</div>}
      {busy && <p className="hint" role="status">{busy}</p>}
      {error && <p className="callout bad" role="alert">{error}</p>}
      {shown && <div className="traced">
        {shown.homes.map((h) => (
          <div key={`${h.schema}.${h.table}`} className="home">
            <p>This is the key of a row in <b>{h.table}</b>{h.label && <>: <b>{h.label}</b></>}</p>
            {h.next.length > 0 && <div className="next"><span className="dim">Follow</span>{h.next.map((x) => <button type="button" key={x.column} className="sec" title={x.value} disabled={!!busy} onClick={() => void go(x.value, path)}><span className="dim">{x.column}</span> <span>{x.value.length > 28 ? `${x.value.slice(0, 27)}…` : x.value}</span></button>)}</div>}
          </div>
        ))}
        <p className="hint" role="status">{shown.hits.length ? `Found in ${plural(new Set(shown.hits.map((h) => `${h.schema}.${h.table}`)).size, 'table')}` : 'Not found'}. {plural(shown.searched, 'column')} searched.</p>
        {/^\d{1,6}$/.test(shown.value) && shown.hits.length > 1 && <p className="hint">Short numbers are often reused, so some of these can be a different thing with the same number.</p>}
        <div className="palette hits">{shown.hits.map((h) => <button type="button" key={`${h.schema}.${h.table}.${h.column}`} onClick={() => onOpen(h, shown.value)} title="Open these rows"><span>{h.table} <span className="dim">{h.column}</span></span><small>{h.key ? 'Its own row' : `${h.count}${h.more ? '+' : ''} row${h.count === 1 ? '' : 's'}`} ›</small></button>)}</div>
        {shown.slow.length > 0 && !busy && <div className="callout"><p>{plural(bigTables, 'big table')} {bigTables === 1 ? 'was' : 'were'} left out, because {bigTables === 1 ? 'it has' : 'they have'} no index for this and must be read in full.</p><button type="button" className="sec" onClick={() => void rest()}>Search {bigTables === 1 ? 'it' : 'them'} too</button></div>}
      </div>}
      {!shown && !busy && !error && <p className="hint">Shows which tables use the ID, and lets you follow it from one to the next.</p>}
    </Dialog>
  );
}
