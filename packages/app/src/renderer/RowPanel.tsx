import { useEffect, useRef, useState } from 'react';
import type { SchemaColumn } from '@db-studio/engine';
import { text } from '../shared/text.js';
import { isBinary, isDate, isNumeric, pillColor, prettyJson, stored, tint, type Edits, type Tab, type TableName } from './lib.js';
import { useWidth } from './useWidth.js';

export interface RowPanelProps {
  tab: Tab;
  columns: Map<string, SchemaColumn>;
  all: SchemaColumn[];
  pills: Record<string, string[]>;
  editable: boolean;
  onEdit(row: number, column: string, v: string | null): void;
  onEdits(e: Partial<Edits>): void;
  onClose(): void;
  onOpen(t: TableName, column: string, v: unknown): void;
  onTrace(value: string): void;
}

export function RowPanel({ tab, columns, all, pills, editable, onEdit, onEdits, onClose, onOpen, onTrace }: RowPanelProps) {
  const r = tab.result!;
  const row = tab.selected;
  const { inserts, deletes, updates } = tab.edits;
  const { width, wide, grip, toggle } = useWidth('row panel', 340, 260);
  const [find, setFind] = useState('');
  const [hideEmpty, setHideEmpty] = useState(() => stored('hide empty', false));
  const [copied, setCopied] = useState('');
  const timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = (what: string, value: string) => { void navigator.clipboard.writeText(value).then(() => { setCopied(what); clearTimeout(timer.current); timer.current = window.setTimeout(() => setCopied(''), 1200); }); };

  const deleted = row !== null && deletes.includes(row);
  const at = (c: string, i: number) => { const e = row === null ? undefined : updates[row]; return e && c in e ? e[c] : row === null ? null : r.rows[row]![i]; };
  const named = r.columns.findIndex((c) => /^(name|title|full_name|email|username)$/i.test(c));
  const title = row === null ? '' : text(at(r.columns[Math.max(0, named)]!, Math.max(0, named))) || 'Row';
  const key = [...columns.values()].filter((c) => c.primaryKey);
  const id = row !== null && key.length === 1 && r.columns.includes(key[0]!.name) ? text(r.rows[row]![r.columns.indexOf(key[0]!.name)]) : '';
  const linked = row === null || !tab.source ? [] : all.filter((c) => c.toTable === tab.source!.name && c.toSchema === tab.source!.schema && c.toColumn && r.columns.includes(c.toColumn));

  const q = find.trim().toLowerCase();
  const fields = row === null ? [] : r.columns.map((c, i) => ({ c, i, v: at(c, i), dirty: !!updates[row] && c in updates[row]! }));
  const shown = fields.filter((f) => (!q || f.c.toLowerCase().includes(q) || text(f.v).toLowerCase().includes(q)) && (!hideEmpty || f.dirty || text(f.v) !== ''));
  const empty = fields.filter((f) => text(f.v) === '' && !f.dirty).length;
  const asJson = () => `${JSON.stringify(Object.fromEntries(fields.map((f) => [f.c, f.v === null || f.v === undefined ? null : typeof f.v === 'number' || typeof f.v === 'boolean' ? f.v : text(f.v)])), null, 2)}`;

  return (
    <aside aria-label="Selected row" style={{ width }}>
      <span className="side-grip left" {...grip} />
      {row !== null && <div className="top">
        <div>{tab.source && <small className="dim">{tab.source.name}</small>}<h2 className={named < 0 ? 'mono' : ''}>{title}</h2></div>
        <div className="tools">
          <button className="x" aria-label={wide ? 'Make the panel narrow' : 'Make the panel wide'} title={wide ? 'Make narrow' : 'Make wide'} onClick={toggle}><svg aria-hidden width="14" height="14" viewBox="0 0 14 14"><path d={wide ? 'M2 7h9M7.5 3.5 11 7l-3.5 3.5' : 'M12 7H3M6.5 3.5 3 7l3.5 3.5'} /></svg></button>
          <button className="x" aria-label="Close details" title="Close" onClick={onClose}>×</button>
        </div>
      </div>}
      {row !== null && fields.length > 6 && <div className="fieldbar">
        <input className="find" aria-label="Find a field" placeholder="Find a field or value" value={find} onChange={(e) => setFind(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') setFind(''); }} />
        {(empty > 0 || hideEmpty) && <button className="quiet" aria-pressed={hideEmpty} title={hideEmpty ? 'Show empty fields' : 'Hide null and blank fields'} onClick={() => { localStorage.setItem('hide empty', JSON.stringify(!hideEmpty)); setHideEmpty(!hideEmpty); }}>{hideEmpty ? `Show ${empty} empty` : 'Hide empty'}</button>}
      </div>}
      <div className="scroll">
        {inserts.map((x, i) => (
          <div key={i} className="newrow">
            <div className="top"><h2>New row</h2><button className="x" aria-label="Remove new row" onClick={() => onEdits({ inserts: inserts.filter((_, k) => k !== i) })}>×</button></div>
            {[...columns.values()].filter((c) => !isBinary(c.type)).map((c) => <label key={c.name}><span title={c.type}>{c.name}</span><input aria-label={`New ${c.name}`} value={text(x[c.name])} placeholder="default" onChange={(e) => { const next = { ...x }; if (e.target.value === '') delete next[c.name]; else next[c.name] = e.target.value; onEdits({ inserts: inserts.map((y, k) => (k === i ? next : y)) }); }} /></label>)}
          </div>
        ))}
        {row !== null && <>
          <div className="fields">
            {shown.map(({ c, i, v, dirty }) => {
              const column = columns.get(c);
              return <Field key={`${row} ${i}`} name={c} column={column} value={v} dirty={dirty} pill={!!pills[c]} label={tab.labels[c]?.[text(v)]}
                locked={!editable || deleted || !column || isBinary(column.type)} copied={copied === String(i)} onCopy={() => copy(String(i), text(v))} onEdit={(x) => onEdit(row, c, x)}
                onOpen={column?.toTable && column.toColumn && v !== null && !dirty ? () => onOpen({ schema: column.toSchema!, name: column.toTable! }, column.toColumn!, v) : undefined} />;
            })}
            {!shown.length && <p className="hint">{q ? `No field matches “${find.trim()}”.` : 'Every field is empty.'}</p>}
          </div>
          {linked.length > 0 && <div className="linked"><span>Linked rows</span>{linked.map((c) => <button key={`${c.schema}.${c.table}.${c.name}`} className="sec" onClick={() => onOpen({ schema: c.schema, name: c.table }, c.name, r.rows[row]![r.columns.indexOf(c.toColumn!)])}><span>{c.table}</span><span className="dim">{c.name} ›</span></button>)}</div>}
        </>}
      </div>
      {row !== null && <div className="rowfoot">
        {id && <button className="sec" title="Find this ID in every table" onClick={() => onTrace(id)}>Find this ID</button>}
        <button className="sec" onClick={() => copy('row', asJson())}>{copied === 'row' ? 'Copied' : 'Copy as JSON'}</button>
        <span className="grow1" />
        {editable && <button className="quiet bad" onClick={() => { const { [row]: _, ...rest } = updates; onEdits(deleted ? { deletes: deletes.filter((x) => x !== row) } : { deletes: [...deletes, row], updates: rest }); }}>{deleted ? 'Keep row' : 'Delete row'}</button>}
      </div>}
    </aside>
  );
}

interface FieldProps { name: string; column: SchemaColumn | undefined; value: unknown; dirty: boolean; pill: boolean; label: string | undefined; locked: boolean; copied: boolean; onCopy(): void; onEdit(v: string | null): void; onOpen: (() => void) | undefined }
function Field({ name, column, value, dirty, pill, label, locked, copied, onCopy, onEdit, onOpen }: FieldProps) {
  const [raw, setRaw] = useState(false);
  const t = text(value);
  const type = column?.type ?? '';
  const pretty = raw || dirty ? null : prettyJson(t);
  const block = !!pretty || t.length > 90 || t.includes('\n');
  const look = value === null ? '' : pill ? 'pill' : column?.primaryKey || /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(t) ? 'mono' : isNumeric(type) || isDate(type) ? 'num' : '';
  // A line break belongs in long text only. Anywhere else Enter would add one by accident.
  const keys = (e: React.KeyboardEvent) => { if (e.key === 'Enter' && !block && !e.shiftKey) e.preventDefault(); };
  return (
    <div className={block ? 'long' : ''}>
      <span className="name" title={type ? `${name}, ${type}` : name}>{name.split(/(?<=_)/).map((part, i) => <span key={i}>{part}<wbr /></span>)}</span>
      {pretty
        ? <pre className="json" role="group" aria-label={name} tabIndex={0}>{pretty.map((p, i) => (p.kind ? <span key={i} className={p.kind}>{p.text}</span> : p.text))}</pre>
        : pill && locked && value !== null ? <span className="value"><span className="pill" style={{ background: tint(pillColor(t)), color: pillColor(t) }}>{t}</span></span>
        : <textarea rows={1} aria-label={name} value={t} readOnly={locked} placeholder={value === null ? 'null' : locked ? 'blank' : ''} spellCheck={false} className={`${look}${dirty ? ' dirty' : ''}`} style={pill && !dirty ? { color: pillColor(t), background: 'none' } : undefined} onKeyDown={keys} onChange={(e) => onEdit(e.target.value)} />}
      {label && !dirty && <small className="dim label">{label}</small>}
      <span className="tools">
        {pretty && !locked && <button title={`Edit ${name}`} aria-label={`Edit the text of ${name}`} onClick={() => setRaw(true)}>Edit</button>}
        {onOpen && <button title={`Open in ${column!.toTable}`} aria-label={`Open ${name} in ${column!.toTable}`} onClick={onOpen}>›</button>}
        {!locked && value !== null && !column!.primaryKey && <button title={`Set ${name} to null`} aria-label={`Set ${name} to null`} onClick={() => onEdit(null)}>∅</button>}
        {t !== '' && <button title={`Copy ${name}`} aria-label={`Copy ${name}`} onClick={onCopy}>{copied ? '✓' : <svg aria-hidden width="12" height="12" viewBox="0 0 12 12"><rect x="4" y="4" width="7" height="7" rx="1.5" /><path d="M8 2.5A1.5 1.5 0 0 0 6.5 1h-4A1.5 1.5 0 0 0 1 2.5v4A1.5 1.5 0 0 0 2.5 8" /></svg>}</button>}
      </span>
    </div>
  );
}
