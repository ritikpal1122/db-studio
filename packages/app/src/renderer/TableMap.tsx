import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Dialog } from './Dialog.js';
import { plural, search, stored, type Schema, type TableName } from './lib.js';
import { arrange, busiest, findLinks, HIGH, nameOf, tableId, tableOf, type Link } from './map.js';

const detail = (l: Link) => l.columns.map((c) => `${nameOf(l.from)}.${c.from} → ${nameOf(l.to)}.${c.to}`).join('\n') + (l.likely ? '\nLikely, going by the name' : '');

/** Shows how tables are linked, from the names the app already has. It never asks the database anything. */
export function TableMap({ conn, schema, start, onSeen, onOpen, onClose }: { conn: string; schema: Schema; start: TableName | null; onSeen(t: TableName): void; onOpen(t: TableName): void; onClose(): void }) {
  const [likely, setLikely] = useState(() => stored('map likely', true));
  const [all, setAll] = useState(true);
  const [q, setQ] = useState('');
  const every = useMemo(() => findLinks(schema.tables, schema.columns), [schema.tables, schema.columns]);
  const links = useMemo(() => every.filter((l) => likely || !l.likely), [every, likely]);
  const tables = useMemo(() => schema.tables.filter((t) => t.kind === 'table'), [schema.tables]);
  const [picked, setPicked] = useState<string | null>(() => (start ? tableId(start) : null));
  const focus = picked && tables.some((t) => tableId(t) === picked) ? picked : (busiest(every) ?? (tables[0] ? tableId(tables[0]) : null));
  const linked = useMemo(() => new Set(links.flatMap((l) => [l.from, l.to])).size, [links]);
  const guesses = every.filter((l) => l.likely).length;
  /** Where Back leads: a table, or null for the whole database. */
  const [past, setPast] = useState<(string | null)[]>([]);
  const view = useRef<{ likely: boolean; view: View } | null>(null);
  const show = (to: string | null) => { setAll(to === null); setQ(''); if (to) { setPicked(to); onSeen(tableOf(to)); } };
  const go = (to: string | null) => { const now = all ? null : focus; if (to !== now) setPast([...past, now]); show(to); };
  const back = () => { if (past.length) { show(past.at(-1)!); setPast(past.slice(0, -1)); } };
  const last = past.at(-1);
  const bar = useRef<HTMLDivElement>(null);
  // The box that was clicked is gone afterwards, and without this Esc and ⌘[ would go nowhere.
  useEffect(() => { if (!bar.current?.closest('[role=dialog]')?.contains(document.activeElement)) bar.current?.focus(); }, [all, focus, past]);
  const found = q.trim() ? search(tables, q, (t) => t.name).slice(0, 8) : [];
  return (
    <Dialog label="Map of the tables" size="map" onClose={onClose} onKey={(e) => { if (e.metaKey && e.key === '[') { e.preventDefault(); back(); } }}>
      <div className="mapbar" ref={bar} tabIndex={-1}>
        <button className="sec" disabled={!past.length} title={last === undefined ? 'Nothing to go back to' : `Back to ${last === null ? 'the whole database' : nameOf(last)} (⌘[)`} onClick={back}>‹ Back</button>
        <div className="mapfind">
          <input className="find" aria-label="Find a table on the map" placeholder="Find a table" autoFocus value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && found[0]) go(tableId(found[0])); if (e.key === 'Escape' && q) { e.stopPropagation(); setQ(''); } }} />
          {q.trim() && <div className="palette found">{found.map((t, i) => <button key={tableId(t)} className={i ? '' : 'on'} onClick={() => go(tableId(t))}>{t.name}</button>)}{!found.length && <p className="hint">No table matches.</p>}</div>}
        </div>
        <div className="seg" role="group" aria-label="What to show"><button aria-pressed={all} onClick={() => go(null)}>Whole database</button><button aria-pressed={!all} onClick={() => { if (focus) go(focus); }}>One table</button></div>
        {guesses > 0 && <label className="check" title="Columns like order_id that match a table's name and key, although the database doesn't declare a link"><input type="checkbox" checked={likely} onChange={(e) => { setLikely(e.target.checked); localStorage.setItem('map likely', JSON.stringify(e.target.checked)); }} />Show likely links</label>}
        <span className="grow1" />
        <button className="x" aria-label="Close" onClick={onClose}>×</button>
      </div>
      {!focus || !schema.columns.length ? <p className="hint">{schema.loading ? 'Loading the tables…' : schema.error || 'This database has no tables.'}</p>
        : all ? <Whole key={`${likely}`} links={links} start={focus} kept={view.current?.likely === likely ? view.current.view : null} onView={(v) => { view.current = { likely, view: v }; }} onPick={go} /> : <One id={focus} links={links} onPick={go} onOpen={() => onOpen(tableOf(focus))} />}
      <p className="hint">{all && linked > 0 ? 'Click a table to see its links. ' : ''}{plural(linked, 'table')} of {tables.length} in {conn} {linked === 1 ? 'is' : 'are'} linked.{likely && guesses > 0 ? ' Dashed ones are likely links, going by column names.' : ''}</p>
    </Dialog>
  );
}

const ROW = 52, SIDE = 250, MID = 330, WIDTH = 940;

/** One table in the middle, what it points to on the left, and what points to it on the right. */
function One({ id, links, onPick, onOpen }: { id: string; links: Link[]; onPick(id: string): void; onOpen(): void }) {
  const box = useRef<HTMLDivElement>(null);
  const order = (a: { l: Link; id: string }, b: { l: Link; id: string }) => Number(a.l.likely) - Number(b.l.likely) || nameOf(a.id).localeCompare(nameOf(b.id));
  const to = links.filter((l) => l.from === id && l.to !== id).map((l) => ({ l, id: l.to })).sort(order);
  const by = links.filter((l) => l.to === id && l.from !== id).map((l) => ({ l, id: l.from })).sort(order);
  const self = links.find((l) => l.from === id && l.to === id);
  const height = Math.max(to.length, by.length, 3) * ROW;
  // A long list starts at the top, with the table itself still in view.
  const mid = Math.min(height / 2, 5.5 * ROW);
  useLayoutEffect(() => { if (box.current) box.current.scrollTop = 0; }, [id]);
  const y = (i: number, n: number) => Math.max(ROW / 2, mid - ((n - 1) / 2) * ROW) + i * ROW;
  const side = (list: typeof to, right: boolean) => list.map(({ l, id: other }, i) => (
    <button key={`${other}${l.likely}`} className={`node${l.likely ? ' likely' : ''}`} style={{ left: right ? WIDTH - SIDE : 0, width: SIDE, top: y(i, list.length) - 22 }} title={detail(l)} onClick={() => onPick(other)}><span>{nameOf(other)}</span><small>{l.columns.map((c) => c.from).join(', ')}</small></button>
  ));
  const line = (list: typeof to, right: boolean) => list.map(({ l, id: other }, i) => {
    const [a, b, m] = right ? [MID + 280, WIDTH - SIDE, 650] : [MID, SIDE, 290];
    return <path key={`${other}${l.likely}`} className={l.likely ? 'likely' : ''} d={`M${a} ${mid}C${m} ${mid} ${m} ${y(i, list.length)} ${b} ${y(i, list.length)}`} />;
  });
  return (
    <div className="canvas one" ref={box}>
      <div className="heads"><span>{to.length ? `Points to ${plural(to.length, 'table')}` : 'Points to no table'}</span><span>{by.length ? `Used by ${plural(by.length, 'table')}` : 'No table points to it'}</span></div>
      <div className="stage" style={{ width: WIDTH, height }}>
        <svg aria-hidden width={WIDTH} height={height}>{line(to, false)}{line(by, true)}</svg>
        {side(to, false)}
        <div className="node here" style={{ left: MID, width: 280, top: mid - 42 }}><strong title={nameOf(id)}>{nameOf(id)}</strong>{self && <small title={detail(self)}>Points to itself by {self.columns.map((c) => c.from).join(', ')}</small>}<button className="sec" onClick={onOpen}>Open rows</button></div>
        {side(by, true)}
      </div>
    </div>
  );
}

/** Every linked table. Drag to move, pinch or use the buttons to zoom. */
interface View { x: number; y: number; k: number }
function Whole({ links, start, kept, onView, onPick }: { links: Link[]; start: string; kept: View | null; onView(v: View): void; onPick(id: string): void }) {
  const box = useRef<HTMLDivElement>(null);
  const pic = useMemo(() => arrange(links), [links]);
  const spot = useMemo(() => new Map(pic.spots.map((s) => [s.id, s])), [pic]);
  const [view, setView] = useState<View>(kept ?? { x: 0, y: 0, k: 1 });
  const placed = useRef(!!kept);
  const [over, setOver] = useState<string | null>(null);
  const near = useMemo(() => new Set(over ? links.filter((l) => l.from === over || l.to === over).flatMap((l) => [l.from, l.to]) : []), [over, links]);
  const zoom = (by: number, px?: number, py?: number) => setView((v) => {
    const b = box.current!, k = Math.min(2, Math.max(0.15, v.k * by)), x = px ?? b.clientWidth / 2, y = py ?? b.clientHeight / 2;
    return { k, x: x - ((x - v.x) * k) / v.k, y: y - ((y - v.y) * k) / v.k };
  });
  const fit = () => { const b = box.current!; const k = Math.min(1, (b.clientWidth - 48) / pic.width, (b.clientHeight - 48) / pic.height); setView({ k, x: (b.clientWidth - pic.width * k) / 2, y: (b.clientHeight - pic.height * k) / 2 }); };
  // Starts large enough to read. A big database then doesn't fit, so it starts at the open table, or the one with the most links.
  useLayoutEffect(() => {
    if (!pic.spots.length || placed.current) return;
    placed.current = true;
    const b = box.current!, all = Math.min((b.clientWidth - 48) / pic.width, (b.clientHeight - 48) / pic.height);
    if (all >= 0.7) return fit();
    const s = spot.get(start) ?? spot.get(busiest(links)!) ?? pic.spots[0]!;
    setView({ k: 0.8, x: b.clientWidth / 2 - s.x * 0.8, y: b.clientHeight / 2 - s.y * 0.8 });
  }, [pic]);
  useEffect(() => { if (placed.current) onView(view); }, [view]);
  useEffect(() => {
    const b = box.current!;
    // React listens passively, and then the page would zoom too.
    const wheel = (e: WheelEvent) => { e.preventDefault(); const r = b.getBoundingClientRect(); if (e.ctrlKey || e.metaKey) zoom(Math.exp(-e.deltaY / 120), e.clientX - r.left, e.clientY - r.top); else setView((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY })); };
    b.addEventListener('wheel', wheel, { passive: false });
    return () => b.removeEventListener('wheel', wheel);
  }, []);
  const drag = (e: React.PointerEvent<HTMLDivElement>) => { if (e.target instanceof Element && !e.target.closest('button')) e.currentTarget.setPointerCapture(e.pointerId); };
  const move = (e: React.PointerEvent<HTMLDivElement>) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setView((v) => ({ ...v, x: v.x + e.movementX, y: v.y + e.movementY })); };
  return (
    <div className="canvas whole" ref={box} onPointerDown={drag} onPointerMove={move}>
      {!links.length && <p className="hint">No table here is linked to another.</p>}
      <div className={`stage${over ? ' dim-rest' : ''}`} style={{ width: pic.width, height: pic.height, transform: `translate(${view.x}px,${view.y}px) scale(${view.k})` }}>
        <svg aria-hidden width={pic.width} height={pic.height}>{links.filter((l) => l.from !== l.to).map((l) => { const a = spot.get(l.from)!, b = spot.get(l.to)!; return <g key={`${l.from}${l.to}${l.likely}`} className={`${l.likely ? 'likely' : ''}${over && (l.from === over || l.to === over) ? ' lit' : ''}`}><path d={`M${a.x} ${a.y}L${b.x} ${b.y}`} /><path className="touch" d={`M${a.x} ${a.y}L${b.x} ${b.y}`}><title>{detail(l)}</title></path></g>; })}</svg>
        {pic.spots.map((s) => <button key={s.id} className={`node small${s.id === start ? ' at' : ''}${over && near.has(s.id) ? ' lit' : ''}`} title={nameOf(s.id)} style={{ left: s.x - s.w / 2, top: s.y - HIGH / 2, width: s.w, height: HIGH }} onPointerEnter={() => setOver(s.id)} onPointerLeave={() => setOver(null)} onClick={() => onPick(s.id)}><span>{nameOf(s.id)}</span></button>)}
      </div>
      <div className="zoom seg"><button aria-label="Zoom out" onClick={() => zoom(1 / 1.3)}>−</button><button onClick={fit}>Fit</button><button aria-label="Zoom in" onClick={() => zoom(1.3)}>+</button></div>
    </div>
  );
}
