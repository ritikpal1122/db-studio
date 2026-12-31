import { useEffect, useState } from 'react';
import type { HistoryEntry } from '@db-studio/engine';
import type { SavedQuery } from '../shared/api.js';
import { api } from './api.js';
import { ago } from './lib.js';

/** What opening a table runs. It is one click away in the sidebar, so it isn't worth a place here. */
const OPENED = /^SELECT (TOP \(?\d+\)? )?\*\nFROM [^\n]+(\nORDER BY [^\n]+)?;?$/;

/** What a new query tab offers below its empty editor: the last queries on this connection, and the saved ones. */
export function StartQuery({ conn, onUse }: { conn: string; onUse(sql: string): void }) {
  const [recent, setRecent] = useState<HistoryEntry[]>([]);
  const [saved, setSaved] = useState<SavedQuery[]>([]);
  useEffect(() => {
    let on = true;
    void api.history().then((all) => { const seen = new Set<string>(); if (on) setRecent(all.filter((h) => h.connection === conn && !h.error && !OPENED.test(h.sql.trim()) && !seen.has(h.sql.trim()) && seen.add(h.sql.trim())).slice(0, 6)); });
    void api.queries().then((all) => { if (on) setSaved(all.slice(0, 6)); });
    return () => { on = false; };
  }, [conn]);
  if (!recent.length && !saved.length) return null;
  const list = (title: string, items: { key: string; name: string; note: string; sql: string }[]) => items.length > 0 && (
    <div><h3>{title}</h3>{items.map((x) => <button key={x.key} title={x.sql} onClick={() => onUse(x.sql)}><code>{x.name}</code><small>{x.note}</small></button>)}</div>
  );
  const line = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 200);
  return (
    <div className="card startq" role="group" aria-label="Start from an earlier query">
      {list('Recent', recent.map((h, i) => ({ key: `${i}`, name: line(h.sql), note: ago(new Date(h.at).getTime()), sql: h.sql })))}
      {list('Saved', saved.map((q) => ({ key: q.name, name: q.name, note: '', sql: q.sql })))}
    </div>
  );
}
