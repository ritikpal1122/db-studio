import { useState, type ReactNode } from 'react';
import type { SavedConnection } from '../shared/api.js';
import { ago, ENV_COLOR, tint, TYPE_NAME, type Schema } from './lib.js';

const ENV_NAME = { dev: 'Dev', stage: 'Stage', prod: 'Prod' } as const;

/** Every saved connection. Nothing connects until you pick one. */
export function Home({ connections, schemas, used, onOpen, onEdit, onAdd, children }: { connections: SavedConnection[]; schemas: Record<string, Schema>; used: Record<string, number>; onOpen(name: string): void; onEdit(name: string): void; onAdd(): void; children: ReactNode }) {
  const [find, setFind] = useState('');
  const words = find.toLowerCase().split(/\s+/).filter(Boolean);
  const list = connections.filter((c) => { const all = [c.name, c.database, c.host, TYPE_NAME[c.type], c.environment].join(' ').toLowerCase(); return words.every((w) => all.includes(w)); })
    .sort((a, b) => (used[b.name] ?? 0) - (used[a.name] ?? 0) || a.name.localeCompare(b.name));
  const state = (c: SavedConnection) => { const s = schemas[c.name]; return !s ? (used[c.name] ? `Opened ${ago(used[c.name]!)}` : 'Not opened yet') : s.error ? 'Not connected' : s.loading ? 'Connecting…' : 'Open'; };
  return (
    <div className="homepage">
      <div>
        <div className="top"><h1>Connections</h1><button className="pri" onClick={onAdd}>Add a connection</button></div>
        <input className="find big" aria-label="Find a connection" placeholder="Find a connection" autoFocus value={find} onChange={(e) => setFind(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && list[0]) onOpen(list[0].name); if (e.key === 'Escape') setFind(''); }} />
        {list.length ? <div className="boxes">{list.map((c) => (
          <div key={c.name} className="conn card">
            <button onClick={() => onOpen(c.name)} title={`${c.database} on ${c.host}${c.ssh ? ` through ${c.ssh.host}` : ''}`}>
              <span className="line"><strong>{c.name}</strong><span className="pill" style={{ color: ENV_COLOR[c.environment], background: tint(ENV_COLOR[c.environment]) }}>{ENV_NAME[c.environment]}</span></span>
              <span className="what">{TYPE_NAME[c.type]}, {c.database}</span>
              <small>{c.host}</small>
              {c.ssh && <small>SSH through {c.ssh.host}</small>}
            </button>
            <div className="under"><small>{state(c)}</small><button className="quiet" aria-label={`Settings of ${c.name}`} onClick={() => onEdit(c.name)}>Settings</button></div>
          </div>
        ))}</div> : <p className="hint">No connection matches "{find}".</p>}
      </div>
      {children}
    </div>
  );
}
