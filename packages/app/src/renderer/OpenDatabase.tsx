import { useEffect, useRef, useState } from 'react';
import { message } from './api.js';
import { Dialog } from './Dialog.js';
import { search } from './lib.js';

/** Pick a database on a server: type to search, arrows to move, Return to open. */
export function OpenDatabase({ load, current, onOpen, onClose }: { load(): Promise<string[]>; current?: string | undefined; onOpen(name: string): void; onClose(): void }) {
  const [all, setAll] = useState<string[] | null>(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { void load().then((x) => { setAll(x); setAt(Math.max(0, x.indexOf(current ?? ''))); }, (e) => setError(message(e))); }, []);
  useEffect(() => { list.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); }, [at, all]);
  const shown = search(all ?? [], q, (d) => d);
  const chosen = shown[at];
  return (
    <Dialog label="Open database" onClose={onClose}>
      <h2 className="center">Open database</h2>
      <input className="find big" aria-label="Search for a database" autoFocus placeholder="Search for a database" value={q} onChange={(e) => { setQ(e.target.value); setAt(0); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setAt(Math.max(0, Math.min(shown.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))); }
          if (e.key === 'Enter') { e.preventDefault(); if (chosen) onOpen(chosen); }
        }} />
      <div ref={list} className="palette dbs" role="listbox" aria-label="Databases">
        {shown.map((d, i) => (
          <button type="button" key={d} role="option" aria-selected={i === at} className={i === at ? 'on' : ''} onClick={() => setAt(i)} onDoubleClick={() => onOpen(d)}>
            <span><svg aria-hidden width="15" height="15" viewBox="0 0 15 15"><ellipse cx="7.5" cy="3.4" rx="5.3" ry="2.1" /><path d="M2.2 3.4v8.2c0 1.2 2.4 2.1 5.3 2.1s5.3-.9 5.3-2.1V3.4M2.2 7.5c0 1.2 2.4 2.1 5.3 2.1s5.3-.9 5.3-2.1" /></svg>{d}</span>
            {d === current && <small>Open now</small>}
          </button>
        ))}
        {error ? <p className="callout bad" role="alert">{error}</p> : !all ? <p className="hint">Loading…</p> : !shown.length && <p className="hint">{all.length ? 'Nothing found.' : "This login can't open any database."}</p>}
      </div>
      <div className="actions"><button type="button" className="sec" onClick={onClose}>Cancel</button><span className="grow1" /><button type="button" className="pri" disabled={!chosen} onClick={() => chosen && onOpen(chosen)}>Open</button></div>
    </Dialog>
  );
}
