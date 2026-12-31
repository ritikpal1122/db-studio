import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Change, ChangePlan, HistoryEntry, SchemaColumn, TableDetail, TableInfo } from '@db-studio/engine';
import { canPreview, changesEveryRow, isRead, needsLook, singleTable, statementAt, statements } from '@db-studio/engine/dist/sql.js';
import type { Ran, SavedConnection, SavedQuery } from '../shared/api.js';
import { text } from '../shared/text.js';
import { api, ApiError, message } from './api.js';
import { ConnectionDialog } from './ConnectionDialog.js';
import { Dialog } from './Dialog.js';
import { OpenDatabase } from './OpenDatabase.js';
import { TableMap } from './TableMap.js';
import { TraceId, type Trail } from './TraceId.js';
import { Editor, type Pick } from './Editor.js';
import { Home } from './Home.js';
import { ColumnPicker, Filters, newRule } from './Filters.js';
import { Grid } from './Grid.js';
import { ago, changeSql, countEdits, defaultSchema, ENV_COLOR, groupTables, isBinary, literal, NO_EDITS, pillColumns, plural, quote, search, simpleFilter, stored, tableSql, toChanges, TYPE_NAME, typed, type Edits, type Order, type Schema, type Tab, type TableName } from './lib.js';

const PAGE = 500;
/** Rows seen earlier, kept in memory only, so opening a table again shows something at once. */
interface Seen { result: Ran; source: TableName | null; labels: Tab['labels']; at: number }
const seen = new Map<string, Seen>();
const seenKey = (c: SavedConnection, sql: string) => JSON.stringify([c.name, c.host, c.port, c.database, c.user, sql]);
function see(c: SavedConnection, sql: string, s: Seen): void {
  const key = seenKey(c, sql);
  seen.delete(key);
  if (s.result.rows.length * s.result.columns.length > 50_000) return;
  seen.set(key, s);
  if (seen.size > 40) seen.delete(seen.keys().next().value!);
}
const before = (c: SavedConnection, sql: string): Partial<Tab> => { const s = seen.get(seenKey(c, sql)); return s ? { result: s.result, source: s.source, labels: s.labels, at: s.at, lastSql: sql, old: true, selected: null } : { old: false }; };
const EMPTY: Schema = { tables: [], columns: [], error: '', unknownHost: false, loading: false };
let nextTab = 1;

type Modal =
  | { kind: 'connection'; name?: string }
  | { kind: 'palette' }
  | { kind: 'trace'; value: string }
  | { kind: 'map' }
  | { kind: 'databases'; name: string }
  | { kind: 'review' }
  | { kind: 'closing'; tab: string }
  | { kind: 'everyRow'; tab: string; sql: string[] }
  | { kind: 'change'; tab: string; sql: string; plan: ChangePlan }
  | { kind: 'sure'; tab: string; sql: string[] }
  | { kind: 'saveQuery'; sql: string }
  | null;
interface Saved { tab: string; conn: string; table: TableName; undo: Change[] | null; /** Undoes a typed change. */ undoId?: string; why: string; text: string }

export function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => stored('theme', 'dark'));
  const [connections, setConnections] = useState<SavedConnection[] | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [used, setUsed] = useState<Record<string, number>>(() => stored('used', {}));
  const [schemas, setSchemas] = useState<Record<string, Schema>>({});
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState<Record<string, string>>({});
  const [modal, setModal] = useState<Modal>(null);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [toast, setToast] = useState('');
  const pick = useRef<(() => Pick) | null>(null);
  const live = useRef({ tabs, connections, schemas });
  live.current = { tabs, connections, schemas };
  const trail = useRef<Trail | null>(null);
  /** The table each map was left on. */
  const mapped = useRef<Record<string, TableName>>({});
  const runs = useRef<Record<string, number>>({});

  const conn = connections?.find((c) => c.name === current) ?? null;
  const schema = (conn && schemas[conn.name]) || EMPTY;
  const tab = tabs.find((t) => t.conn === conn?.name && t.id === active[conn.name]) ?? null;

  const patch = useCallback((id: string, change: Partial<Tab> | ((t: Tab) => Partial<Tab>)) => setTabs((all) => all.map((t) => (t.id === id ? { ...t, ...(typeof change === 'function' ? change(t) : change) } : t))), []);
  const say = useCallback((m: string) => { setToast(m); setTimeout(() => setToast((t) => (t === m ? '' : t)), 5000); }, []);

  const loadSchema = useCallback(async (name: string) => {
    setSchemas((s) => ({ ...s, [name]: { ...(s[name] ?? EMPTY), loading: true, error: '', unknownHost: false } }));
    if (!live.current.schemas[name]) {
      const last = await api.cachedSchema(name).catch(() => null);
      if (last) setSchemas((s) => (s[name]?.tables.length ? s : { ...s, [name]: { ...EMPTY, ...last, loading: true } }));
    }
    try {
      const [tables, columns] = await Promise.all([api.tables(name), api.columns(name)]);
      setSchemas((s) => ({ ...s, [name]: { tables, columns, error: '', unknownHost: false, loading: false } }));
    } catch (e) {
      setSchemas((s) => ({ ...s, [name]: { ...(s[name] ?? EMPTY), loading: false, error: message(e), unknownHost: e instanceof ApiError && e.failure.code === 'unknown-host' } }));
    }
  }, []);
  const loadConnections = useCallback(async () => {
    const all = await api.connections();
    setConnections(all);
    setCurrent((c) => (all.some((x) => x.name === c) ? c : null));
    return all;
  }, []);

  useEffect(() => { void loadConnections().catch((e) => { setConnections([]); say(message(e)); }); }, []);
  useEffect(() => { document.documentElement.dataset['theme'] = theme; localStorage.setItem('theme', JSON.stringify(theme)); }, [theme]);
  useEffect(() => {
    if (!current || !connections) return;
    setUsed((u) => { const next = { ...u, [current]: Date.now() }; localStorage.setItem('used', JSON.stringify(next)); return next; });
    if (!schemas[current]) void loadSchema(current);
  }, [current, connections]);
  useEffect(() => {
    const edits = tabs.reduce((n, t) => n + countEdits(t.edits), 0);
    const open = tabs.filter((t) => t.inTransaction).length;
    void api.unsaved([edits && `${plural(edits, 'change')} not saved.`, open && `${plural(open, 'open transaction')} will be rolled back.`].filter(Boolean).join(' ') || null);
  }, [tabs]);

  const columnsOf = useCallback((name: string, t: TableName | null): SchemaColumn[] => (t ? (live.current.schemas[name]?.columns ?? []).filter((c) => c.schema === t.schema && c.table === t.name) : []), []);

  /** Runs statements one after another and shows the last result. */
  const run = useCallback(async (id: string, list: string[], maxRows = PAGE) => {
    const t = live.current.tabs.find((x) => x.id === id);
    const c = live.current.connections?.find((x) => x.name === t?.conn);
    if (!t || !c || !list.length) return;
    const n = (runs.current[id] = (runs.current[id] ?? 0) + 1);
    const current = () => runs.current[id] === n;
    patch(id, { busy: 'run', connecting: true, error: '', note: '', explanation: '', maxRows });
    let result: Ran | undefined;
    let changed = 0;
    let sql = '';
    try {
      sql = list[0]!;
      await api.prepare(id, c.name);
      if (!current()) return;
      patch(id, { connecting: false });
      for (sql of list) {
        result = await api.run(id, c.name, sql, maxRows);
        if (!current()) return;
        changed += result.affected ?? 0;
      }
    } catch (e) {
      if (current()) patch(id, { busy: '', error: message(e), errorSql: sql, inTransaction: e instanceof ApiError && !!e.failure.inTransaction });
      return;
    }
    const r = result!;
    if (list.some((s) => /^\s*(create|alter|drop|rename|truncate)\b/i.test(s))) void loadSchema(c.name);
    if (!r.columns.length) {
      const wrote = list.some((s) => /\b(insert|update|delete|merge|replace)\b/i.test(s));
      patch(id, { busy: '', inTransaction: r.inTransaction, note: `${wrote ? `${plural(changed, 'row')} changed` : 'Done'} in ${Math.round(r.durationMs)} ms` });
      return;
    }
    const from = singleTable(sql, c.type);
    const found = from && (live.current.schemas[c.name]?.tables ?? []).find((x) => x.name.toLowerCase() === from.table.toLowerCase() && x.schema.toLowerCase() === (from.schema ?? defaultSchema(c)).toLowerCase());
    const source = found ? { schema: found.schema, name: found.name } : null;
    patch(id, { busy: '', result: r, source, lastSql: sql, selected: null, edits: NO_EDITS, labels: {}, inTransaction: r.inTransaction, note: '', at: Date.now(), old: false });
    const mine: Seen = { result: r, source, labels: {}, at: Date.now() };
    if (list.length === 1 && maxRows === PAGE && !r.inTransaction && isRead(sql, c.type)) see(c, sql, mine);
    for (const col of columnsOf(c.name, source).filter((x) => x.toTable && x.toColumn)) {
      const i = r.columns.indexOf(col.name);
      const ids = [...new Map(r.rows.map((x) => x[i]).filter((v) => v !== null).map((v) => [text(v), v])).values()].slice(0, 500);
      // Only a nicety, so a failure is left out quietly.
      void api.labels(c.name, col.toSchema!, col.toTable!, col.toColumn!, ids).then((l) => { if (l) mine.labels = { ...mine.labels, [col.name]: Object.fromEntries(l.labels) }; if (l && current()) patch(id, (x) => ({ labels: { ...x.labels, [col.name]: Object.fromEntries(l.labels) } })); }, () => {});
    }
  }, []);

  /** Edits belong to the loaded rows, so those must stay until they are saved or discarded. */
  const free = (t: Tab) => { if (!countEdits(t.edits)) return true; say('Save or discard your changes first.'); return false; };

  const start = (t: Tab, list: string[], maxRows?: number, sure = false) => {
    if (!free(t) || t.busy) return;
    const type = live.current.connections!.find((c) => c.name === t.conn)!.type;
    const c = live.current.connections!.find((x) => x.name === t.conn)!;
    // Inside your own transaction you can still roll back, so nothing gets in the way there.
    if (!sure && c.canWrite && !t.inTransaction && !/^\s*(begin|start)\b/i.test(list[0] ?? '') && list.some((s) => needsLook(s, type))) {
      if (list.length === 1 && canPreview(list[0]!, type)) return void look(t, c, list[0]!);
      return setModal({ kind: 'sure', tab: t.id, sql: list });
    }
    if (!sure && list.some((s) => changesEveryRow(s, type))) return setModal({ kind: 'everyRow', tab: t.id, sql: list });
    void run(t.id, list, maxRows);
  };
  /** Open tables that show these rows get the new ones. */
  const refresh = (name: string, table: string) => {
    for (const x of live.current.tabs) if (x.conn === name && x.source?.name.toLowerCase() === table.toLowerCase() && !x.busy && !x.inTransaction && !countEdits(x.edits) && x.lastSql) void run(x.id, [x.lastSql], x.maxRows);
  };
  /** Shows which rows a typed change would touch, before it runs. */
  const look = async (t: Tab, c: SavedConnection, sql: string) => {
    const n = (runs.current[t.id] = (runs.current[t.id] ?? 0) + 1);
    const current = () => runs.current[t.id] === n;
    patch(t.id, { busy: 'preview', error: '', note: '', explanation: '' });
    try {
      const plan = await api.planChange(c.name, sql);
      if (!current()) return;
      patch(t.id, { busy: '', note: plan.total === 0 ? 'No rows match, so nothing was changed' : '' });
      if (plan.total !== 0) setModal({ kind: 'change', tab: t.id, sql, plan });
    } catch (e) { if (current()) patch(t.id, { busy: '', error: message(e), errorSql: sql }); }
  };
  const applyLook = async (t: Tab, sql: string, plan: ChangePlan) => {
    setModal(null);
    if (!plan.id) return start(t, [sql], undefined, true);
    patch(t.id, { busy: 'save', error: '', note: '' });
    try {
      const r = await api.applyChange(plan.id);
      const text = `${plural(r.changed, 'row')} ${plan.kind === 'delete' ? 'deleted' : 'changed'}`;
      patch(t.id, { busy: '', note: text });
      setSaved({ tab: t.id, conn: t.conn, table: { schema: '', name: plan.table! }, undo: null, undoId: r.undo, why: '', text: `${text} in ${t.conn}` });
      refresh(t.conn, plan.table!);
    } catch (e) { patch(t.id, { busy: '', error: message(e), errorSql: '' }); }
  };
  const runPicked = (p: Pick | undefined) => {
    if (!tab || !conn || !p) return;
    const list = p.from !== p.to ? statements(p.text.slice(p.from, p.to), conn.type).map((s) => s.text) : [statementAt(p.text, p.cursor, conn.type)?.text ?? ''].filter(Boolean);
    start(tab, list);
  };

  const add = (c: SavedConnection, t: Partial<Tab>) => {
    const full: Tab = { id: `t${nextTab++}`, conn: c.name, title: 'New query', table: null, view: 'data', sql: '', auto: false, where: '', rules: [], order: null, ask: '', result: null, source: null, lastSql: '', maxRows: PAGE, busy: '', error: '', errorSql: '', note: '', explanation: '', selected: null, edits: NO_EDITS, labels: {}, inTransaction: false, ...t };
    live.current.tabs = [...live.current.tabs, full];
    setTabs(live.current.tabs);
    setActive((a) => ({ ...a, [c.name]: full.id }));
    setCurrent(c.name);
    return full;
  };
  const newQuery = (sql = '', title?: string) => { if (conn) add(conn, { sql, ...(title ? { title } : {}) }); };
  const firstOrder = (c: SavedConnection, t: TableName): Order | null => { const pk = columnsOf(c.name, t).filter((x) => x.primaryKey); return pk.length === 1 ? { column: pk[0]!.name, desc: true } : null; };
  const openTable = (c: SavedConnection, t: TableName, where = '') => {
    const same = live.current.tabs.find((x) => x.conn === c.name && x.table?.name === t.name && x.table.schema === t.schema);
    const order = firstOrder(c, t);
    if (same) {
      setCurrent(c.name);
      setActive((a) => ({ ...a, [c.name]: same.id }));
      if (where && where !== same.where && free(same)) filter(same, where);
      return;
    }
    const sql = tableSql(c, t, where, order);
    const made = add(c, { title: t.name, table: t, auto: true, where, order, sql, ...before(c, sql) });
    void run(made.id, [sql]);
  };
  const filter = (t: Tab, where: string, order = t.order, rules = where === t.where ? t.rules : []) => {
    const c = live.current.connections!.find((x) => x.name === t.conn)!;
    const table = t.table ?? t.source;
    if (!table || !free(t) || t.busy) return;
    const sql = tableSql(c, table, where, order);
    patch(t.id, { sql, auto: true, where, rules, order, table, title: table.name, ...before(c, sql) });
    void run(t.id, [sql]);
  };
  const close = (id: string, sure = false) => {
    const t = live.current.tabs.find((x) => x.id === id);
    if (!t) return;
    if (!sure && (countEdits(t.edits) || t.inTransaction)) return setModal({ kind: 'closing', tab: id });
    runs.current[id] = -1;
    void api.closeTab(id).catch(() => {});
    const rest = live.current.tabs.filter((x) => x.conn === t.conn);
    const at = rest.findIndex((x) => x.id === id);
    setTabs((all) => all.filter((x) => x.id !== id));
    setActive((a) => (a[t.conn] === id ? { ...a, [t.conn]: (rest[at + 1] ?? rest[at - 1])?.id ?? '' } : a));
    setModal(null);
  };

  const sourceColumns = useMemo(() => columnsOf(conn?.name ?? '', tab?.source ?? null), [tab?.source, schema.columns, conn?.name]);
  const byName = useMemo(() => new Map(sourceColumns.map((c) => [c.name, c])), [sourceColumns]);
  const keys = useMemo(() => sourceColumns.filter((c) => c.primaryKey).map((c) => c.name), [sourceColumns]);
  const pills = useMemo(() => (tab?.result ? pillColumns(tab.result, new Map(sourceColumns.map((c) => [c.name, c.type])), new Set(sourceColumns.filter((c) => c.primaryKey || c.toTable).map((c) => c.name))) : {}), [tab?.result, sourceColumns]);
  // Values seen before stay on offer after a filter has hidden their rows.
  const offered = useRef<Record<string, Record<string, string[]>>>({});
  const known = useMemo(() => {
    if (!tab?.source) return {};
    const all = (offered.current[JSON.stringify([tab.conn, tab.source.schema, tab.source.name])] ??= {});
    for (const [c, values] of Object.entries(pills)) all[c] = [...new Set([...(all[c] ?? []), ...values])].sort();
    return { ...all };
  }, [pills, tab?.source, tab?.conn]);
  const editable = !!conn?.canWrite && !!tab?.source && keys.length > 0 && keys.every((k) => tab.result?.columns.includes(k)) && !tab.inTransaction && !tab.busy;
  const askColumns = tab ? columnsOf(tab.conn, tab.table ?? tab.source) : [];
  const simple = conn && tab?.ask.trim() ? simpleFilter(tab.ask, conn.type, askColumns, pills) : null;

  const claude = async (t: Tab, work: () => Promise<Partial<Tab>>) => {
    if (t.busy) return;
    patch(t.id, { busy: 'claude', error: '', explanation: '' });
    try { patch(t.id, { ...(await work()), busy: '' }); } catch (e) { patch(t.id, { busy: '', error: message(e), errorSql: '' }); }
  };
  const ask = () => {
    if (!tab || !conn || !tab.ask.trim()) return;
    if (simple) return filter(tab, simple);
    void claude(tab, async () => ({ sql: await api.ask(conn.name, tab.ask, tab.sql), auto: false, note: 'Claude wrote this. Check it, then press Run.' }));
  };

  const edit = (row: number, column: string, v: string | null) => {
    if (!tab?.result) return;
    const old = tab.result.rows[row]![tab.result.columns.indexOf(column)];
    setSaved(null);
    patch(tab.id, (t) => {
      const mine = { ...t.edits.updates[row] };
      if (v === null ? old === null : old !== null && text(old) === v) delete mine[column]; else mine[column] = v;
      const updates = { ...t.edits.updates, [row]: mine };
      if (!Object.keys(mine).length) delete updates[row];
      return { edits: { ...t.edits, updates } };
    });
  };
  const setEdits = (e: Partial<Edits>) => { if (tab) { setSaved(null); patch(tab.id, { edits: { ...tab.edits, ...e } }); } };
  const save = async () => {
    if (!tab?.source || !conn) return;
    const { id, source, lastSql, maxRows } = tab;
    const changes = toChanges(tab, keys);
    setModal(null);
    patch(id, { busy: 'save', error: '' });
    try {
      const r = await api.save(conn.name, source.schema, source.name, changes);
      setSaved({ tab: id, conn: conn.name, table: source, undo: r.undo, why: r.noUndo ?? '', text: `Saved to ${conn.name}` });
      patch(id, { edits: NO_EDITS });
      void run(id, [lastSql], maxRows);
    } catch (e) { patch(id, { busy: '', error: message(e), errorSql: '' }); }
  };
  const undo = async () => {
    if (!saved?.undo && !saved?.undoId) return;
    const s = saved;
    if (s.undoId) {
      setSaved(null);
      try { say(`Undone. ${plural(await api.undoChange(s.undoId), 'row')} put back.`); patch(s.tab, { note: 'Undone' }); refresh(s.conn, s.table.name); } catch (e) { setSaved(s); say(message(e)); }
      return;
    }
    const t = live.current.tabs.find((x) => x.id === s.tab);
    if (t && !free(t)) return;
    setSaved(null);
    try {
      await api.save(s.conn, s.table.schema, s.table.name, s.undo!);
      say('The last save was undone.');
      if (t) void run(t.id, [t.lastSql], t.maxRows);
    } catch (e) { say(message(e)); }
  };

  const stop = () => {
    if (!tab) return;
    if (tab.busy === 'preview') { runs.current[tab.id] = (runs.current[tab.id] ?? 0) + 1; patch(tab.id, { busy: '', note: 'Stopped. Nothing was changed' }); } else if (tab.connecting) { runs.current[tab.id] = (runs.current[tab.id] ?? 0) + 1; patch(tab.id, { busy: '', connecting: false, note: 'Stopped before it ran' }); } else void api.cancel(tab.id).catch((e) => say(message(e)));
  };
  const clearFilter = () => { if (tab) { patch(tab.id, { ask: '' }); filter(tab, ''); } };
  const actions: Record<string, () => void> = {
    home: () => setCurrent(null),
    new: () => newQuery(), palette: () => setModal({ kind: 'palette' }), trace: () => { if (conn) setModal({ kind: 'trace', value: '' }); }, database: () => { if (conn) setModal({ kind: 'databases', name: conn.name }); }, connect: () => setModal({ kind: 'connection' }), map: () => { if (conn) setModal({ kind: 'map' }); },
    review: () => { if (tab && countEdits(tab.edits)) setModal({ kind: 'review' }); }, close: () => { if (tab) close(tab.id); },
    sql: () => { if (tab && plain && tab.view === 'data') patch(tab.id, { showSql: !tab.showSql }); },
    reload: () => { if (tab?.lastSql && isRead(tab.lastSql, conn!.type)) start(tab, [tab.lastSql], tab.maxRows); }, theme: () => setTheme((t) => (t === 'dark' ? 'light' : 'dark')),
  };
  const latest = useRef(actions);
  latest.current = modal ? {} : actions;
  useEffect(() => window.dbStudio.onCommand((name) => latest.current[name]?.()), []);

  // An open table shows only its rows. SQL that you or Claude wrote is never hidden.
  const plain = !!tab?.table && tab.auto && !tab.inTransaction;
  const sqlShown = !plain || !!tab?.showSql;
  const n = tab ? countEdits(tab.edits) : 0;
  const modalTab = modal && 'tab' in modal ? tabs.find((t) => t.id === modal.tab) : null;
  if (!connections) return null;
  const opened = connections.filter((c) => schemas[c.name]);
  const wantClaude = conn?.claudeAccess !== 'off';
  const explain = () => { if (!tab || !conn) return; if (!wantClaude) return setModal({ kind: 'connection', name: conn.name }); const p = pick.current?.(); const sql = p && statementAt(p.text, p.cursor, conn.type)?.text; if (sql) void claude(tab, async () => ({ explanation: await api.explain(conn.name, sql) })); };
  const fix = () => {
    if (!tab || !conn) return;
    void claude(tab, async () => {
      const fixed = await api.fix(conn.name, tab.errorSql, tab.error);
      const hidden = conn.claudeAccess !== 'results' && fixed.includes("'…'");
      return { sql: tab.sql.includes(tab.errorSql) ? tab.sql.replace(tab.errorSql, () => fixed) : fixed, auto: false, note: hidden ? "Claude didn't see your values, so fill in each '…' again." : 'Claude changed the query. Check it, then press Run.' };
    });
  };
  const preview = async () => {
    const p = pick.current?.();
    const sql = p && conn && statementAt(p.text, p.cursor, conn.type)?.text;
    if (!tab || !conn || !sql || tab.busy) return;
    patch(tab.id, { busy: 'preview', error: '', note: '' });
    try { patch(tab.id, { busy: '', note: `This would change ${plural(await api.preview(conn.name, sql), 'row')}. Nothing was saved.` }); } catch (e) { patch(tab.id, { busy: '', error: message(e), errorSql: sql }); }
  };

  return (
    <div className="app">
      <header className={conn?.environment === 'prod' ? 'prod' : ''}>
        {connections.length > 0 && <button className="sec" aria-pressed={!conn} onClick={actions['home']} title="Show every connection (⌘⇧O)">All connections</button>}
        {opened.length > 0 && <div className="seg conns" role="group" aria-label="Open connections">
          {opened.map((c) => (
            <button key={c.name} aria-pressed={c.name === conn?.name} onClick={() => setCurrent(c.name)} title={`${c.database} on ${c.host}${schemas[c.name]?.error ? '. Not connected' : ''}`}>
              <span className={`dot${schemas[c.name]?.error ? ' off' : ''}`} style={{ color: ENV_COLOR[c.environment] }} />{c.name}{tabs.some((t) => t.conn === c.name && (countEdits(t.edits) || t.inTransaction)) && <span className="unsaved" title="Has changes that are not saved" />}
            </button>
          ))}
          <button aria-label="New connection" title="New connection" onClick={() => setModal({ kind: 'connection' })}>+</button>
        </div>}
        {conn && <button className="sec" onClick={() => setModal({ kind: 'databases', name: conn.name })} title="Open another database on this server (⌘O)">{conn.database} ▾</button>}
        {conn && <button className="sec" onClick={actions['trace']} title="Find an ID in every table (⌘⇧F)">Find an ID</button>}
        {conn && <button className="sec" onClick={actions['map']} title="See how the tables are linked (⌘⇧M)">Map</button>}
        {conn && <button className="sec" onClick={() => setModal({ kind: 'connection', name: conn.name })} title="Settings of this connection">Settings</button>}
        <span className="grow1 drag" />
        {conn && <span className="state" style={conn.environment === 'prod' ? { color: 'var(--r)' } : {}}>{TYPE_NAME[conn.type]}. {conn.environment === 'prod' ? 'Prod is locked. Nothing can be changed here.' : conn.canWrite ? 'Edits need a review' : 'Read-only'}</span>}
        <button className="quiet" onClick={actions['theme']}>{theme === 'dark' ? 'Light theme' : 'Dark theme'}</button>
      </header>

      {!conn && connections.length ? (
        <Home connections={connections} schemas={schemas} used={used} onOpen={(name) => { setCurrent(name); if (schemas[name]?.error) void loadSchema(name); }} onEdit={(name) => setModal({ kind: 'connection', name })} onAdd={() => setModal({ kind: 'connection' })}><Credit /></Home>
      ) : !conn ? (
        <div className="welcome"><h1>Connect your first database</h1><p>MySQL, Postgres or SQL Server, directly or through SSH. Passwords stay in your Mac's Keychain.</p><button className="pri" onClick={() => setModal({ kind: 'connection' })}>Add a connection</button><Credit /></div>
      ) : (
        <main>
          <Sidebar key={conn.name} conn={conn} schema={schema} open={tab?.table ?? null} onOpen={(t) => openTable(conn, t)} onReload={() => void loadSchema(conn.name)} onQuery={(sql, title) => newQuery(sql, title)}
            onTrust={() => { void api.trustHost(conn.name).then(() => loadSchema(conn.name), (e) => say(message(e))); }} onEdit={() => setModal({ kind: 'connection', name: conn.name })} />
          <section aria-label="Workspace">
            <div className="tabs">
              {tabs.filter((t) => t.conn === conn.name).map((t) => (
                <div key={t.id} className={`tab${t.id === tab?.id ? ' on' : ''}`} onAuxClick={(e) => { if (e.button === 1) close(t.id); }}>
                  <button aria-pressed={t.id === tab?.id} onClick={() => setActive({ ...active, [conn.name]: t.id })}><span className="dot small" style={{ background: ENV_COLOR[conn.environment] }} />{t.title}{(countEdits(t.edits) > 0 || t.inTransaction) && <span className="unsaved" />}</button>
                  <button className="x" aria-label={`Close ${t.title}`} onClick={() => close(t.id)}>×</button>
                </div>
              ))}
              <button className="quiet" aria-label="New query" title="New query (⌘T)" onClick={() => newQuery()}>+</button>
              <span className="grow1" />
              {tab?.table && <div className="seg">{(['data', 'structure'] as const).map((v) => <button key={v} aria-pressed={tab.view === v} onClick={() => patch(tab.id, { view: v })}>{v === 'data' ? 'Data' : 'Structure'}</button>)}</div>}
            </div>

            {!tab ? (
              <div className="card blank"><h2>Pick a table on the left to see its rows</h2>
                <div className="starts">{([['Go to a table', '⌘ K', 'palette'], ['New query', '⌘ T', 'new'], ['Find an ID in every table', '⇧ ⌘ F', 'trace'], ['See how tables are linked', '⇧ ⌘ M', 'map'], ['Open another database', '⌘ O', 'database']] as const).map(([label, key, action]) => <button key={action} onClick={() => actions[action]?.()}><span>{label}</span><kbd aria-hidden>{key}</kbd></button>)}</div></div>
            ) : tab.view === 'structure' && tab.table ? (
              <Structure key={tab.id} conn={conn.name} table={tab.table} onOpen={(t) => openTable(conn, t)} />
            ) : (
              <>
                <div className={`card query${sqlShown ? '' : ' slim'}`}>
                  <form className="ask" onSubmit={(e) => { e.preventDefault(); ask(); }}>
                    <svg aria-hidden width="14" height="14" viewBox="0 0 14 14"><path d="M7 0.5 8.6 5.4 13.5 7 8.6 8.6 7 13.5 5.4 8.6 0.5 7 5.4 5.4Z" /></svg>
                    {plain && askColumns.length > 0 && <ColumnPicker columns={askColumns} disabled={!!tab.busy && !tab.result} more={tab.rules.length > 0} onPick={(c) => patch(tab.id, { rules: [...tab.rules, newRule(c)] })} />}
                    <input aria-label="Ask or filter" value={tab.ask} onChange={(e) => patch(tab.id, { ask: e.target.value })} placeholder={hint(askColumns, pills, wantClaude, schema.tables)} />
                    {tab.ask.trim() && (simple || wantClaude ? <button className="quiet accent">{tab.busy === 'claude' ? 'Claude is writing…' : simple ? 'Filter ↵' : 'Ask Claude ↵'}</button>
                      : <button type="button" className="quiet accent" onClick={() => setModal({ kind: 'connection', name: conn.name })}>Turn on Claude</button>)}
                    {!sqlShown && <>
                      {tab.where && !tab.rules.length && <><code className="where" title={tab.where}>{tab.where}</code><button type="button" className="quiet accent" disabled={!!tab.busy} onClick={clearFilter}>Clear filter</button></>}
                      <Status tab={tab} />
                      {tab.busy === 'run' && <button type="button" className="quiet" onClick={stop}>Stop</button>}
                    </>}
                    {plain && <button type="button" className="sec" aria-pressed={!!tab.showSql} title="Show or hide the SQL (⌘E)" onClick={() => patch(tab.id, { showSql: !tab.showSql })}>SQL</button>}
                    {tab.table && !plain && !tab.inTransaction && <button type="button" className="quiet" disabled={!!tab.busy} title="Leave this SQL and show the table's rows again" onClick={clearFilter}>Back to table</button>}
                  </form>
                  {plain && tab.rules.length > 0 && <Filters key={`filters ${tab.id}`} type={conn.type} columns={askColumns} rules={tab.rules} where={tab.where} busy={!!tab.busy} suggest={known} onChange={(rules) => patch(tab.id, { rules })} onApply={(where, rules) => filter(tab, where, tab.order, rules)} />}
                  {sqlShown && <><Editor key={tab.id} value={tab.sql} type={conn.type} columns={schema.columns} schema={defaultSchema(conn)} pick={pick} onRun={runPicked}
                    onChange={(sql) => patch(tab.id, { sql, auto: false, explanation: '' })} />
                  {tab.explanation && <p className="explain">{tab.explanation}</p>}
                  <div className="runbar">
                    {tab.busy === 'run' || tab.busy === 'preview' ? <button className="sec" onClick={stop}>Stop</button> : <button className="pri" disabled={!!tab.busy || !tab.sql.trim()} title="Run (⌘ Return)" onClick={() => runPicked(pick.current?.())}>Run</button>}
                    <span className="key">⌘ Return</span>
                    {conn.canWrite && canPreview(tab.sql, conn.type) && !needsLook(tab.sql, conn.type) && <button className="sec" disabled={!!tab.busy} onClick={() => void preview()} title="Runs it, counts the rows, then rolls back. It can briefly lock rows, run triggers and skip ID numbers.">Try without saving</button>}
                    {tab.auto && tab.where && !tab.rules.length && <button className="quiet accent" onClick={clearFilter}>Clear filter</button>}
                    {tab.sql.trim() && !tab.auto && <button className="quiet accent" disabled={!!tab.busy} onClick={explain}>Explain</button>}
                    {tab.sql.trim() && !tab.auto && <button className="quiet" onClick={() => setModal({ kind: 'saveQuery', sql: tab.sql })}>Save query</button>}
                    {tab.inTransaction && <span className="tx">Transaction open <button className="sec" disabled={!!tab.busy} onClick={() => start(tab, ['COMMIT'])}>Commit</button><button className="sec" disabled={!!tab.busy} onClick={() => start(tab, ['ROLLBACK'])}>Roll back</button></span>}
                    <span className="grow1" />
                    <Status tab={tab} />
                  </div></>}
                  {tab.error && <div className="error" role="alert"><p>{tab.error}</p>{tab.errorSql && wantClaude && <button className="sec" disabled={!!tab.busy} onClick={fix}>Fix with Claude</button>}</div>}
                </div>
                {tab.result && (
                  <div className={`card data${tab.busy === 'run' && !tab.old ? ' stale' : ''}`}>
                    <Grid result={tab.result} columns={byName} pills={pills} labels={tab.labels} edits={tab.edits} selected={tab.selected} editable={editable}
                      order={tab.auto ? tab.order : null} onSort={tab.auto ? (c) => filter(tab, tab.where, { column: c, desc: tab.order?.column === c && !tab.order.desc }) : undefined}
                      onSelect={(selected) => { if (selected !== tab.selected) patch(tab.id, { selected }); }} onEdit={edit}
                      onFilter={tab.source ? (c, v) => filter(tab, `${quote(conn.type, c)} = ${literal(conn.type, v)}`) : undefined}
                      onOpen={(c, v) => openTable(conn, { schema: c.toSchema!, name: c.toTable! }, `${quote(conn.type, c.toColumn!)} = ${typeof v === 'number' || /^\d+$/.test(text(v)) ? text(v) : literal(conn.type, v)}`)} />
                    {!tab.result.rows.length && !tab.edits.inserts.length && <p className="empty">No rows match.</p>}
                    <div className="foot">
                      {editable && <button className="quiet" onClick={() => setEdits({ inserts: [...tab.edits.inserts, {}] })}>Add row</button>}
                      {!editable && conn.canWrite && tab.source && !keys.length && <span>No primary key, so rows can't be edited here.</span>}
                      <span className="grow1" />
                      {tab.result.truncated && <button className="quiet accent" disabled={!!tab.busy} onClick={() => start(tab, [tab.lastSql], tab.maxRows + 2000)}>Load more rows</button>}
                      {(['csv', 'json'] as const).map((f) => <button key={f} className="quiet" onClick={() => { void api.exportRows(tab.source?.name ?? 'query', f, tab.result!.columns, tab.result!.rows).then((x) => x && say(`Exported ${plural(tab.result!.rows.length, 'row')}.`), (e) => say(message(e))); }}>Export {f.toUpperCase()}</button>)}
                    </div>
                  </div>
                )}
              </>
            )}
          </section>
          {tab?.view === 'data' && tab.result && (tab.selected !== null || tab.edits.inserts.length > 0) && (
            <Details onTrace={(value) => setModal({ kind: 'trace', value })} key={`${tab.id} ${tab.selected}`} tab={tab} columns={byName} all={schema.columns} editable={editable} onEdit={edit} onEdits={setEdits} onClose={() => { patch(tab.id, { selected: null }); if (tab.edits.inserts.some((i) => !Object.keys(i).length)) setEdits({ inserts: tab.edits.inserts.filter((i) => Object.keys(i).length) }); }}
              onOpen={(t, column, v) => openTable(conn, t, `${quote(conn.type, column)} = ${/^\d+$/.test(text(v)) ? text(v) : literal(conn.type, v)}`)} />
          )}
        </main>
      )}

      {tab && n > 0 && <div className="bar" role="status"><strong>{plural(n, 'change')} not saved</strong><button className="quiet" disabled={!!tab.busy} onClick={() => patch(tab.id, { edits: NO_EDITS })}>Discard</button><button className="pri" disabled={!!tab.busy} onClick={() => setModal({ kind: 'review' })}>Review</button></div>}
      {!n && saved && saved.conn === conn?.name && <div className="bar" role="status"><strong title={saved.why}>{saved.text}{saved.undo || saved.undoId ? '' : `. ${saved.why}`}</strong>{(saved.undo || saved.undoId) && <button className="pri" onClick={() => void undo()}>Undo</button>}<button className="quiet" aria-label="Dismiss" onClick={() => setSaved(null)}>×</button></div>}
      {toast && <div className="bar up" role="status"><strong>{toast}</strong></div>}

      {modal?.kind === 'connection' && <ConnectionDialog all={connections} existing={connections.find((c) => c.name === modal.name)} onClose={() => { setModal(null); void loadConnections(); }}
        locked={tabs.some((t) => t.conn === modal.name && (countEdits(t.edits) > 0 || t.inTransaction))}
        onSaved={(name) => { setModal(null); void loadConnections().then(() => { setCurrent(name); return loadSchema(name); }); }}
        onRemoved={(name) => { setModal(null); setTabs((all) => all.filter((t) => t.conn !== name)); setSchemas(({ [name]: _, ...rest }) => rest); setSaved(null); void loadConnections(); }} />}
      {modal?.kind === 'palette' && <Palette onTrace={conn ? (value) => setModal({ kind: 'trace', value }) : undefined} connections={connections} schemas={schemas} current={current} onClose={() => setModal(null)} onOpen={(c, t) => { setModal(null); if (t) openTable(c, t); else setCurrent(c.name); }} />}
      {modal?.kind === 'trace' && conn && <TraceId conn={conn.name} start={modal.value} last={trail.current} onLast={(t) => { trail.current = t; }} onClose={() => setModal(null)} onOpen={(h, v) => { setModal(null); openTable(conn, { schema: h.schema, name: h.table }, `${quote(conn.type, h.column)} = ${typed(conn.type, h.type, v)}`); }} />}
      {modal?.kind === 'map' && conn && <TableMap conn={conn.name} schema={schema} start={tab?.table ?? tab?.source ?? mapped.current[conn.name] ?? null} onSeen={(t) => { mapped.current[conn.name] = t; }} onClose={() => setModal(null)} onOpen={(t) => { setModal(null); openTable(conn, t); }} />}
      {modal?.kind === 'databases' && <OpenDatabase load={() => api.databases(modal.name)} current={connections.find((c) => c.name === modal.name)?.database} onClose={() => setModal(null)} onOpen={(d) => { const from = modal.name; setModal(null); void api.addDatabase(from, d).then(async (name) => { await loadConnections(); setCurrent(name); }).catch((e) => say(message(e))); }} />}
      {modal?.kind === 'review' && tab?.source && conn && n > 0 && <Review conn={conn} table={tab.source} changes={toChanges(tab, keys)} onClose={() => setModal(null)} onSave={() => void save()} />}
      {modal?.kind === 'closing' && modalTab && <Confirm title={`Close ${modalTab.title}?`} text={modalTab.inTransaction ? 'Its open transaction will be rolled back.' : `${plural(countEdits(modalTab.edits), 'change')} will be lost.`} yes="Close anyway" no="Keep open" onNo={() => setModal(null)} onYes={() => close(modal.tab, true)} />}
      {modal?.kind === 'change' && modalTab && <Look plan={modal.plan} sql={modal.sql} conn={modalTab.conn} onClose={() => { setModal(null); patch(modalTab.id, { note: 'Nothing was changed' }); }} onRun={() => void applyLook(modalTab, modal.sql, modal.plan)} />}
      {modal?.kind === 'sure' && modalTab && <Confirm title={modal.sql.length > 1 ? 'Run these together?' : 'Run this?'} text={`${modal.sql.length > 1 ? 'Some of these change or remove data' : 'This changes or removes data'} on ${modalTab.conn}, and it can't be undone here.${modal.sql.length > 1 ? ' Run one at a time to see its rows first.' : ''}`} yes="Run it" no="Go back" onNo={() => setModal(null)} onYes={() => { setModal(null); start(modalTab, modal.sql, undefined, true); }} />}
      {modal?.kind === 'everyRow' && modalTab && <Confirm title="Change every row?" text={`This has no WHERE, so it changes the whole table on ${modalTab.conn}.`} yes="Run it" no="Go back" onNo={() => setModal(null)} onYes={() => { setModal(null); start(modalTab, modal.sql, undefined, true); }} />}
      {modal?.kind === 'saveQuery' && conn && <Dialog label="Save query" onClose={() => setModal(null)}><h2>Save query</h2><form onSubmit={(e) => { e.preventDefault(); const name = String(new FormData(e.currentTarget).get('name')).trim(); if (name) void api.saveQuery({ name, connection: conn.name, sql: modal.sql }).then(() => { setModal(null); if (tab) patch(tab.id, { title: name }); say(`Saved as "${name}".`); }, (x) => say(message(x))); }}><label className="field"><span>Name</span><input name="name" autoFocus defaultValue={tab && !tab.table && tab.title !== 'New query' ? tab.title : ''} /></label><div className="actions"><span className="grow1" /><button type="button" className="sec" onClick={() => setModal(null)}>Cancel</button><button className="pri">Save</button></div></form></Dialog>}
    </div>
  );
}

const Credit = () => <p className="credit">Made by Ritik Pal</p>;

function hint(columns: SchemaColumn[], pills: Record<string, string[]>, claude: boolean, tables: TableInfo[]): string {
  const pill = Object.values(pills)[0]?.[0];
  const number = columns.find((c) => !c.primaryKey && !c.toTable && /int|decimal|numeric|float|double/i.test(c.type) && !/^tinyint/i.test(c.type) && !/^(is|has)_|(^|_)(id|by)$/i.test(c.name))?.name;
  const example = [pill, number && `${number} over 10`].filter(Boolean).join(' with ') || (columns[1] ? `${columns[1].name} contains …` : columns[0] ? `${columns[0].name} = 1` : '');
  if (claude) return example ? `Filter, such as "${example}", or ask Claude anything` : columns.length || !tables.length ? 'Ask Claude for a query in your own words' : `Ask Claude, such as "how many ${tables[0]!.name} are there?"`;
  return example ? `Filter, for example: ${example}` : 'Filter works once a table is open';
}

function Status({ tab }: { tab: Tab }) {
  const [, tick] = useState(0);
  const from = useRef(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 30_000); return () => clearInterval(t); }, []);
  useEffect(() => { if (tab.busy !== 'run') return; from.current = Date.now(); const t = setInterval(() => tick((x) => x + 1), 200); return () => clearInterval(t); }, [tab.busy, tab.id]);
  const r = tab.result;
  const age = tab.at ? ago(tab.at) : '';
  const shown = tab.busy === 'run' ? `${tab.old ? `Rows from ${age}. ` : ''}${tab.connecting ? 'Connecting' : 'Running'}, ${((Date.now() - (from.current || Date.now())) / 1000).toFixed(1)} s` : tab.busy === 'save' ? 'Saving…' : tab.busy === 'preview' ? 'Finding the rows…' : tab.busy === 'claude' ? 'Claude is thinking…'
    : tab.note || (r && tab.old ? `Rows from ${age}` : r ? `${r.truncated ? 'First ' : ''}${plural(r.rows.length, 'row')} in ${Math.round(r.durationMs)} ms${age && age !== 'just now' ? `, ${age}` : ''}` : '');
  return <span role="status" className="status">{shown}</span>;
}

function Sidebar({ conn, schema, open, onOpen, onReload, onQuery, onTrust, onEdit }: { conn: SavedConnection; schema: Schema; open: TableName | null; onOpen(t: TableInfo): void; onReload(): void; onQuery(sql: string, title?: string): void; onTrust(): void; onEdit(): void }) {
  const [side, setSide] = useState<'tables' | 'queries' | 'history'>('tables');
  const [find, setFind] = useState('');
  const [pinned, setPinned] = useState<string[]>(() => stored(`pins ${conn.name}`, []));
  const [shut, setShut] = useState<Record<string, boolean>>({});
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [queries, setQueries] = useState<SavedQuery[]>([]);
  useEffect(() => { if (side === 'history') void api.history().then(setHistory); if (side === 'queries') void api.queries().then(setQueries); }, [side]);
  const groups = groupTables(schema.tables, pinned, defaultSchema(conn)).map((g) => ({ ...g, items: g.items.filter((t) => t.name.toLowerCase().includes(find.toLowerCase())) })).filter((g) => g.items.length);
  const many = schema.tables.length > 25;
  const [width, setWidth] = useState<number>(() => stored('sidebar', 250));
  const resize = (e: React.PointerEvent) => {
    e.preventDefault();
    const [x, w] = [e.clientX, width];
    let next = w;
    const move = (m: PointerEvent) => { next = Math.max(180, Math.min(520, w + m.clientX - x)); setWidth(next); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', () => { window.removeEventListener('pointermove', move); localStorage.setItem('sidebar', JSON.stringify(next)); }, { once: true });
  };
  const isOpen = (g: string) => !!find || !(shut[g] ?? (many && !['Pinned', 'Other tables', 'Tables'].includes(g)));
  const pin = (id: string) => { const next = pinned.includes(id) ? pinned.filter((x) => x !== id) : [...pinned, id]; setPinned(next); localStorage.setItem(`pins ${conn.name}`, JSON.stringify(next)); };
  return (
    <nav aria-label="Browse" style={{ width }}>
      <span className="side-grip" title="Drag to resize" onPointerDown={resize} />
      <div className="seg fill">{([['tables', 'Tables'], ['queries', 'Saved'], ['history', 'History']] as const).map(([k, l]) => <button key={k} aria-pressed={side === k} onClick={() => setSide(k)}>{l}</button>)}</div>
      {side === 'tables' && <>
        <input className="find" aria-label="Find a table" placeholder="Find a table" value={find} onChange={(e) => setFind(e.target.value)} onKeyDown={(e) => { const first = search(schema.tables, find, (t) => t.name)[0]; if (e.key === 'Enter' && first) onOpen(first); if (e.key === 'Escape') setFind(''); }} />
        {schema.error ? <div className="callout" role="alert"><p>{schema.error}</p>{schema.unknownHost ? <button className="pri" onClick={onTrust}>Trust this server</button> : <><button className="sec" onClick={onReload}>Try again</button> <button className="quiet" onClick={onEdit}>Settings</button></>}</div>
          : schema.loading && !schema.tables.length ? <p className="hint">Connecting…</p>
          : !schema.tables.length ? <p className="hint">This database has no tables.</p> : null}
        <div className="scroll">{groups.map((g) => (
          <div key={g.name}>
            <button className="group" aria-expanded={isOpen(g.name)} onClick={() => setShut({ ...shut, [g.name]: isOpen(g.name) })}><span>{g.name}</span><span>{g.items.length}</span></button>
            {isOpen(g.name) && g.items.map((t) => {
              const id = `${t.schema}.${t.name}`;
              return (
                <div key={id} className={`table${open?.name === t.name && open.schema === t.schema ? ' on' : ''}`}>
                  <button onClick={() => onOpen(t)} title={`${id}${t.estimatedRows === null ? '' : `, about ${plural(t.estimatedRows, 'row')}`}`}><svg aria-hidden width="14" height="14" viewBox="0 0 14 14"><rect x="1.5" y="2" width="11" height="10" rx="2" strokeDasharray={t.kind === 'view' ? '2 1.5' : ''} /><path d="M1.5 5.5h11M5.5 5.5V12" /></svg><span>{t.name}</span></button>
                  <button className="pin" aria-label={`${pinned.includes(id) ? 'Unpin' : 'Pin'} ${t.name}`} aria-pressed={pinned.includes(id)} onClick={() => pin(id)}>{pinned.includes(id) ? '★' : '☆'}</button>
                </div>
              );
            })}
          </div>
        ))}</div>
      </>}
      {side === 'queries' && <div className="scroll">{!queries.length && <p className="hint">No saved queries yet. Write one and press Save query.</p>}
        {queries.map((q) => <div key={q.name} className="table"><button onClick={() => onQuery(q.sql, q.name)} title={q.sql}><span>{q.name}</span></button><button className="pin" aria-label={`Delete ${q.name}`} onClick={() => { void api.removeQuery(q.name).then(() => api.queries()).then(setQueries); }}>×</button></div>)}</div>}
      {side === 'history' && <div className="scroll"><p className="hint">What you and Claude ran. The app's own queries are hidden.</p>
        {history.map((h, i) => <button key={i} className="past" onClick={() => onQuery(h.sql)} title={`${h.sql}${h.error ? `\n\n${h.error}` : ''}`}><code>{h.sql.replace(/\s+/g, ' ').slice(0, 90)}</code><small>{h.who === 'claude' ? 'Claude, ' : ''}{h.connection}, {new Date(h.at).toLocaleString('en', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}{h.error ? <b> failed</b> : h.rows === null ? '' : `, ${plural(h.rows, 'row')}`}</small></button>)}
        {history.length > 0 && <button className="quiet" onClick={() => { void api.clearHistory().then(() => setHistory([])); }}>Clear history</button>}</div>}
      <Credit />
    </nav>
  );
}

function Details({ tab, columns, all, editable, onEdit, onEdits, onClose, onOpen, onTrace }: { onTrace(value: string): void; tab: Tab; columns: Map<string, SchemaColumn>; all: SchemaColumn[]; editable: boolean; onEdit(row: number, column: string, v: string | null): void; onEdits(e: Partial<Edits>): void; onClose(): void; onOpen(t: TableName, column: string, v: unknown): void }) {
  const r = tab.result!;
  const row = tab.selected;
  const { inserts, deletes, updates } = tab.edits;
  const deleted = row !== null && deletes.includes(row);
  const at = (c: string) => { const e = row === null ? undefined : updates[row]; return e && c in e ? e[c] : row === null ? null : r.rows[row]![r.columns.indexOf(c)]; };
  const title = row === null ? '' : text(at(r.columns.find((c) => /^(name|title|full_name|email|username)$/i.test(c)) ?? r.columns[0]!)) || 'Row';
  const kind = tab.source?.name ?? '';
  const key = [...columns.values()].filter((c) => c.primaryKey);
  const id = row !== null && key.length === 1 && r.columns.includes(key[0]!.name) ? text(r.rows[row]![r.columns.indexOf(key[0]!.name)]) : '';
  const linked = row === null || !tab.source ? [] : all.filter((c) => c.toTable === tab.source!.name && c.toSchema === tab.source!.schema && c.toColumn && r.columns.includes(c.toColumn));
  return (
    <aside aria-label="Selected row">
      {inserts.map((x, i) => (
        <div key={i} className="newrow">
          <div className="top"><h2>New row</h2><button className="x" aria-label="Remove new row" onClick={() => onEdits({ inserts: inserts.filter((_, k) => k !== i) })}>×</button></div>
          {[...columns.values()].filter((c) => !isBinary(c.type)).map((c) => <label key={c.name}><span title={c.type}>{c.name}</span><input aria-label={`New ${c.name}`} value={text(x[c.name])} placeholder="default" onChange={(e) => { const next = { ...x }; if (e.target.value === '') delete next[c.name]; else next[c.name] = e.target.value; onEdits({ inserts: inserts.map((y, k) => (k === i ? next : y)) }); }} /></label>)}
        </div>
      ))}
      {row !== null && <>
        <div className="top"><div>{kind && <small className="dim">{kind}</small>}<h2>{title}</h2></div><button className="x" aria-label="Close details" onClick={onClose}>×</button></div>
        <div className="fields">{r.columns.map((c, i) => {
          const v = at(c);
          const locked = !editable || deleted || !columns.has(c) || isBinary(columns.get(c)!.type);
          const long = text(v).length > 40;
          const props = { 'aria-label': c, value: text(v), readOnly: locked, placeholder: v === null ? 'null' : '', className: updates[row] && c in updates[row]! ? 'dirty' : '', onChange: (e: { target: { value: string } }) => onEdit(row, c, e.target.value) };
          return <div key={i} className={long ? 'long' : ''}><span title={columns.get(c)?.type ?? c}>{c}</span>{long ? <textarea rows={Math.min(8, Math.ceil(text(v).length / 34))} {...props} /> : <input {...props} />}{!locked && v !== null && !columns.get(c)!.primaryKey && <button className="setnull" title={`Set ${c} to null`} aria-label={`Set ${c} to null`} onClick={() => onEdit(row, c, null)}>∅</button>}</div>;
        })}</div>
        {id && <button className="sec" onClick={() => onTrace(id)}>Find this ID in every table</button>}
        {linked.length > 0 && <div className="linked"><span>Linked rows</span>{linked.map((c) => <button key={`${c.schema}.${c.table}.${c.name}`} className="sec" onClick={() => onOpen({ schema: c.schema, name: c.table }, c.name, r.rows[row]![r.columns.indexOf(c.toColumn!)])}><span>{c.table}</span><span className="dim">{c.name} ›</span></button>)}</div>}
        {editable && <button className="quiet bad" onClick={() => { const { [row]: _, ...rest } = updates; onEdits(deleted ? { deletes: deletes.filter((x) => x !== row) } : { deletes: [...deletes, row], updates: rest }); }}>{deleted ? 'Keep this row' : 'Delete this row'}</button>}
      </>}
    </aside>
  );
}

function Structure({ conn, table, onOpen }: { conn: string; table: TableName; onOpen(t: TableName): void }) {
  const [d, setD] = useState<TableDetail | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { void api.describe(conn, table.schema, table.name).then(setD, (e) => setError(message(e))); }, []);
  if (error) return <div className="card blank"><p role="alert">{error}</p></div>;
  if (!d) return <div className="card blank"><p>Loading…</p></div>;
  return (
    <div className="card structure">
      <table><thead><tr><th>Column</th><th>Type</th><th>Empty allowed</th><th>Default</th><th>Links to</th></tr></thead><tbody>
        {d.columns.map((c) => { const f = d.foreignKeys.find((k) => k.columns.includes(c.name)); return <tr key={c.name}><td><b>{c.name}</b></td><td className="mono type">{c.type}</td><td className="dim">{c.nullable ? 'Yes' : 'No'}</td><td className="mono dim">{c.default}</td><td>{f ? <button className="quiet accent" onClick={() => onOpen({ schema: f.toSchema, name: f.toTable })}>{f.toTable}.{f.toColumns[f.columns.indexOf(c.name)]} ›</button> : <span className="dim">{c.primaryKey ? 'Primary key' : ''}</span>}</td></tr>; })}
      </tbody></table>
      {d.indexes.length > 0 && <table><thead><tr><th>Index</th><th>Columns</th><th>Unique</th></tr></thead><tbody>{d.indexes.map((x) => <tr key={x.name}><td><b>{x.name}</b></td><td className="mono type">{x.columns.join(', ')}</td><td className="dim">{x.unique ? 'Yes' : 'No'}</td></tr>)}</tbody></table>}
    </div>
  );
}

function Palette({ onTrace, connections, schemas, current, onClose, onOpen }: { onTrace: ((value: string) => void) | undefined; connections: SavedConnection[]; schemas: Record<string, Schema>; current: string | null; onClose(): void; onOpen(c: SavedConnection, t?: TableInfo): void }) {
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const items = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const all = [...connections].sort((a, b) => Number(b.name === current) - Number(a.name === current)).flatMap((c) => [...(schemas[c.name]?.tables ?? []).map((t) => ({ c, t: t as TableInfo | undefined, label: t.name })), { c, t: undefined, label: c.name }]);
    return all.filter((x) => words.every((w) => `${x.label} ${x.c.name}`.toLowerCase().includes(w))).sort((a, b) => Number(b.label.toLowerCase() === words[0]) - Number(a.label.toLowerCase() === words[0]) || Number(b.label.toLowerCase().startsWith(words[0] ?? '')) - Number(a.label.toLowerCase().startsWith(words[0] ?? ''))).slice(0, 12);
  }, [q]);
  return (
    <Dialog label="Go to table" onClose={onClose}>
      <input className="find big" aria-label="Go to table" autoFocus placeholder="Table or connection" value={q} onChange={(e) => { setQ(e.target.value); setAt(0); }}
        onKeyDown={(e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setAt(Math.max(0, Math.min(items.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))); } if (e.key === 'Enter') { if (items[at]) onOpen(items[at].c, items[at].t); else if (q.trim()) onTrace?.(q); } }} />
      <div className="palette">{items.map((x, i) => <button key={`${x.c.name} ${x.t?.schema} ${x.label}`} className={i === at ? 'on' : ''} onMouseMove={() => setAt(i)} onClick={() => onOpen(x.c, x.t)}><span>{x.label}</span><small><span className="dot small" style={{ background: ENV_COLOR[x.c.environment] }} />{x.t ? x.c.name : 'Connection'}</small></button>)}{!items.length && q.trim() && onTrace && <button className="on" onClick={() => onTrace(q)}><span>Find “{q.trim().slice(0, 40)}” in every table</span><small>{current}</small></button>}{!items.length && <p className="hint">No table has this name. Tables show up after you open their connection once.</p>}</div>
    </Dialog>
  );
}

/** What a typed UPDATE or DELETE is about to do. */
function Look({ plan, sql, conn, onClose, onRun }: { plan: ChangePlan; sql: string; conn: string; onClose(): void; onRun(): void }) {
  const show = (v: unknown) => { const t = v === null || v === undefined ? 'null' : text(v) === '' ? '(empty text)' : text(v); return t.length > 120 ? `${t.slice(0, 120)}…` : t; };
  const what = plan.kind === 'delete' ? 'Delete' : 'Change';
  const update = plan.kind === 'update';
  const name = plan.columns.find((c) => ['name', 'title', 'email', 'username'].includes(c.toLowerCase()) && !plan.changed.includes(c) && !plan.keys.includes(c));
  const columns = update && plan.changed.length ? [...plan.keys, ...(name ? [name] : [])] : plan.columns;
  const careful = plan.everyRow || !plan.id || plan.kind === 'delete';
  return (
    <Dialog label="Check the change" size={plan.rows.length ? 'big' : ''} onClose={onClose}>
      <h2>{plan.total === null ? `Run this on ${conn}?` : `${what} ${plural(plan.total, 'row')} in ${plan.table} on ${conn}?`}</h2>
      {plan.everyRow && <p className="callout">This has no WHERE, so it changes the whole table.</p>}
      {plan.why && <p className="callout">{plan.why}</p>}
      {plan.rows.length > 0 && <div className="look"><table>
        <thead><tr>{columns.map((c) => <th key={c}>{c}</th>)}{update && plan.changed.map((c) => <th key={`new ${c}`}>{c}</th>)}</tr></thead>
        <tbody>{plan.rows.map((r, i) => <tr key={i}>
          {columns.map((c) => { const v = show(r.before[plan.columns.indexOf(c)]); return <td key={c}>{plan.kind === 'delete' ? <del>{v}</del> : v}</td>; })}
          {update && plan.changed.map((c, x) => { const old = show(r.before[plan.columns.indexOf(c)]); const next = r.after ? show(r.after[x]) : '?'; return <td key={`new ${c}`}>{old === next ? <span className="dim">{old}, same</span> : <><del>{old}</del> <span aria-hidden className="dim">→</span> <ins>{next}</ins></>}</td>; })}
        </tr>)}</tbody></table></div>}
      {plan.total !== null && plan.total > plan.rows.length && <p className="hint">Showing the first {plan.rows.length} of {plan.total.toLocaleString('en')}.</p>}
      {!plan.rows.length && <code className="looksql">{sql}</code>}
      <div className="actions">{plan.id && <span className="hint">You can undo this afterwards.</span>}<span className="grow1" /><button className="sec" autoFocus={careful} onClick={onClose}>Go back</button><button className={careful ? 'danger' : 'pri'} autoFocus={!careful} onClick={onRun}>{plan.total === null ? 'Run it' : `${what} ${plural(plan.total, 'row')}`}</button></div>
    </Dialog>
  );
}

function Review({ conn, table, changes, onClose, onSave }: { conn: SavedConnection; table: TableName; changes: Change[]; onClose(): void; onSave(): void }) {
  const show = (v: unknown) => (v === null || v === undefined ? 'null' : text(v) === '' ? '(empty text)' : text(v));
  const empty = changes.some((c) => c.kind === 'insert' && !Object.keys(c.after).length);
  return (
    <Dialog label="Review changes" onClose={onClose}>
      <h2>Save {plural(changes.length, 'change')} to {conn.name}?</h2>
      <div className="changes">{changes.map((c, i) => (
        <div key={i}>
          <span className="dim">{table.name}{c.kind === 'insert' ? ', new row' : `, row ${Object.values(c.key).map(text).join(', ')}`}</span>
          {c.kind === 'update' && Object.keys(c.after).map((k) => <div key={k} className="diff"><span className="dim">{k}</span><del>{show(c.before[k])}</del><span aria-hidden className="dim">→</span><ins>{show(c.after[k])}</ins></div>)}
          {c.kind === 'delete' && <div className="diff"><del>This row is deleted</del></div>}
          <code>{c.kind === 'insert' && !Object.keys(c.after).length ? 'Fill in at least one value.' : changeSql(conn, table, c)}</code>
        </div>
      ))}</div>
      <div className="actions"><span className="grow1" /><button className="sec" onClick={onClose}>Keep editing</button><button className="pri" autoFocus disabled={empty} onClick={onSave}>Save to {conn.name}</button></div>
    </Dialog>
  );
}

function Confirm({ title, text: body, yes, no, onYes, onNo }: { title: string; text: string; yes: string; no: string; onYes(): void; onNo(): void }) {
  return <Dialog label={title} onClose={onNo}><h2>{title}</h2><p>{body}</p><div className="actions"><span className="grow1" /><button className="sec" autoFocus onClick={onNo}>{no}</button><button className="danger" onClick={onYes}>{yes}</button></div></Dialog>;
}
