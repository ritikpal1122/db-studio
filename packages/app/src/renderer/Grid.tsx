import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { SchemaColumn } from '@db-studio/engine';
import type { Ran } from '../shared/api.js';
import { text } from '../shared/text.js';
import { isBinary, isDate, isNumeric, pillColor, tint, type Edits, type Order } from './lib.js';

export interface GridProps {
  result: Ran;
  columns: Map<string, SchemaColumn>;
  pills: Record<string, string[]>;
  labels: Record<string, Record<string, string>>;
  edits: Edits;
  selected: number | null;
  editable: boolean;
  order: Order | null;
  /** Set when sorting should ask the database again, instead of sorting the loaded rows. */
  onSort?: ((column: string) => void) | undefined;
  onSelect(row: number): void;
  onEdit(row: number, column: string, value: string | null): void;
  onFilter?: ((column: string, value: string) => void) | undefined;
  onOpen(column: SchemaColumn, value: unknown): void;
}

const FACE = ['var(--b)', 'var(--g)', 'var(--y)', 'var(--r)'];
const PEOPLE = /user|owner|member|account|person|people|customer|employee|author|assignee/i;

/** The sign before a column's name: what kind of value it holds. */
const SIGN = {
  key: 'M4.5 9.5a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5M7 7h5.5M10.5 7v2',
  link: 'M6 8.5 8.5 6M5 6 3.5 7.5a2.1 2.1 0 0 0 3 3L8 9M6.5 5.5 8 4a2.1 2.1 0 0 1 3 3L9.5 8.5',
  num: 'M5.5 3 4.5 11M9.5 3l-1 8M3 5.5h8.5M2.5 8.5H11',
  date: 'M2.5 4h9v7.5h-9zM2.5 6.5h9M5 2.5V4M9 2.5V4',
  json: 'M5.5 3C3.5 3 5 6.5 3 7c2 .5 .5 4 2.5 4M8.5 3c2 0 .5 3.5 2.5 4-2 .5-.5 4-2.5 4',
  text: 'M3 4h8M3 7h8M3 10h5',
};
function signOf(type: string, c: SchemaColumn | undefined): keyof typeof SIGN | null {
  if (c?.primaryKey) return 'key';
  if (c?.toTable) return 'link';
  if (!type) return null;
  return /json/i.test(type) ? 'json' : isDate(type) ? 'date' : isNumeric(type) ? 'num' : 'text';
}

interface Summary { note?: string; bars?: number[]; parts?: { v: string; n: number }[] }
function summary(result: Ran, i: number, type: string, pill: string[] | undefined): Summary {
  const values = result.rows.map((r) => r[i]).filter((v) => v !== null);
  if (!values.length) return { note: 'all null' };
  if (pill) return { parts: pill.map((v) => ({ v, n: values.filter((x) => x === v).length })).sort((a, b) => b.n - a.n) };
  if (isNumeric(type) && values.length > 1) {
    const sorted = values.map(Number).sort((a, b) => a - b);
    const picked = Array.from({ length: Math.min(16, sorted.length) }, (_, k, n = Math.min(16, sorted.length)) => sorted[Math.round((k * (sorted.length - 1)) / (n - 1))]!);
    const low = Math.min(0, sorted[0]!);
    const range = sorted.at(-1)! - low;
    if (range > 0) return { bars: picked.map((v) => Math.max(2, Math.round((14 * (v - low)) / range))) };
  }
  if (isDate(type) && values.length) return { note: `latest ${values.map(text).reduce((a, b) => (a > b ? a : b)).slice(0, 10)}` };
  return { note: `${new Set(values.map(text)).size.toLocaleString('en')} unique` };
}

export function Grid(p: GridProps) {
  const { result, columns, edits } = p;
  const box = useRef<HTMLDivElement>(null);
  const [local, setLocal] = useState<{ i: number; desc: boolean } | null>(null);
  const [widths, setWidths] = useState<Record<number, number>>({});
  const [cell, setCell] = useState<number>(0);
  const [editing, setEditing] = useState<{ row: number; column: string } | null>(null);
  useEffect(() => { setLocal(null); setEditing(null); }, [result]);
  useEffect(() => { setWidths({}); setCell(0); }, [result.columns.join('\n')]);

  const rows = useMemo(() => {
    const all = result.rows.map((_, i) => i);
    if (!local) return all;
    const { i, desc } = local;
    const v = (r: number) => result.rows[r]![i];
    const numeric = result.rows.every((r) => r[i] === null || (text(r[i]) !== '' && Number.isFinite(Number(text(r[i])))));
    return all.sort((a, b) => {
      const [x, y] = [v(a), v(b)];
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
      return (numeric ? Number(x) - Number(y) : text(x).localeCompare(text(y))) * (desc ? -1 : 1);
    });
  }, [result, local]);
  const heads = useMemo(() => result.columns.map((name, i) => {
    const column = columns.get(name);
    const type = column?.type ?? (typeof result.rows.find((r) => r[i] !== null)?.[i] === 'number' ? 'int' : '');
    const sign = signOf(type, column);
    return { name, type, column, sign, right: sign === 'num', pill: p.pills[name], sum: result.rows.length > 1 && !column?.primaryKey ? summary(result, i, column?.toTable ? '' : type, p.pills[name]) : ({} as Summary) };
  }), [result, columns, p.pills]);
  const auto = useMemo(() => result.columns.map((name, i) => {
    let n = name.length + 5;
    for (const r of result.rows.slice(0, 60)) n = Math.max(n, text(r[i]).length + (p.labels[name] ? (p.labels[name][text(r[i])]?.length ?? 0) + 6 : 0) + (p.pills[name] ? 3 : 0));
    return Math.round(Math.min(340, Math.max(heads[i]!.sum.bars ? 112 : 84, n * 7.9 + 32)));
  }), [result, heads, p.labels]);
  // One row has nothing to sum up, so the space for it goes.
  const top = heads.some((h) => h.sum.note || h.sum.bars || h.sum.parts) ? 52 : 34;
  const width = (i: number) => widths[i] ?? auto[i]!;
  /** The row numbers stay in view while the columns scroll by. */
  const side = 22 + String(rows.length).length * 8;
  const total = result.columns.reduce((a, _, i) => a + width(i), side);
  const fit = (i: number) => setWidths((all) => ({ ...all, [i]: Math.round(Math.min(900, Math.max(84, ...[result.columns[i]!.length + 5, ...result.rows.slice(0, 500).map((r) => text(r[i]).length + (p.labels[result.columns[i]!]?.[text(r[i])]?.length ?? -6) + 6)].map((n) => n * 7.9 + 32)))) }));
  const reveal = (i: number) => {
    const b = box.current!;
    const left = result.columns.slice(0, i).reduce((a, _, k) => a + width(k), 0);
    if (left < b.scrollLeft) b.scrollLeft = left;
    else if (left + width(i) + side > b.scrollLeft + b.clientWidth) b.scrollLeft = Math.min(left, left + width(i) + side - b.clientWidth);
  };
  const virtual = useVirtualizer({ count: rows.length, getScrollElement: () => box.current, estimateSize: () => 32, overscan: 12, scrollPaddingStart: top });

  const resize = (i: number) => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const [x, w] = [e.clientX, width(i)];
    const move = (m: PointerEvent) => setWidths((all) => ({ ...all, [i]: Math.max(56, w + m.clientX - x) }));
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', () => window.removeEventListener('pointermove', move), { once: true });
  };
  const canEdit = (i: number, row: number) => p.editable && !!heads[i]!.column && !isBinary(heads[i]!.type) && !edits.deletes.includes(row);
  const value = (row: number, i: number) => { const e = edits.updates[row]; const n = result.columns[i]!; return e && n in e ? e[n] : result.rows[row]![i]; };

  const keys = (e: React.KeyboardEvent) => {
    if (editing || !rows.length) return;
    const at = p.selected === null ? -1 : rows.indexOf(p.selected);
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 15, PageUp: -15 }[e.key];
    if (step) {
      e.preventDefault();
      const next = Math.max(0, Math.min(rows.length - 1, at + step));
      p.onSelect(rows[next]!);
      virtual.scrollToIndex(next);
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = Math.max(0, Math.min(result.columns.length - 1, cell + (e.key === 'ArrowRight' ? 1 : -1)));
      setCell(next);
      reveal(next);
    } else if (e.key === 'c' && e.metaKey && p.selected !== null && !window.getSelection()?.toString()) {
      void navigator.clipboard.writeText(text(value(p.selected, cell)));
    } else if (e.key === 'Enter' && p.selected !== null && canEdit(cell, p.selected)) {
      e.preventDefault();
      setEditing({ row: p.selected, column: result.columns[cell]! });
    }
  };

  return (
    <div ref={box} className="grid" role="grid" aria-label="Results" aria-rowcount={rows.length + 1} tabIndex={0} onKeyDown={keys}>
      <div style={{ width: total, minWidth: '100%', height: virtual.getTotalSize() + top, position: 'relative' }}>
        <div className="ghead" role="row" style={{ height: top }}>
          <div className="nr" aria-hidden style={{ width: side }} />
          {heads.map((h, i) => {
            const sorted = local ? (local.i === i ? local : null) : p.order?.column === h.name ? p.order : null;
            return (
              <div key={i} role="columnheader" className={h.right ? 'right' : ''} aria-sort={sorted ? (sorted.desc ? 'descending' : 'ascending') : 'none'} style={{ width: width(i) }} title={h.type ? `${h.name}, ${h.type}` : h.name}>
                <button className="name" onClick={() => (p.onSort ? p.onSort(h.name) : setLocal({ i, desc: local?.i === i && !local.desc }))}>{h.sign && <svg aria-hidden width="13" height="13" viewBox="0 0 14 14" className={`sign ${h.sign === 'key' || h.sign === 'link' ? `is-${h.sign}` : ''}`}><path d={SIGN[h.sign]} /></svg>}{h.name}{sorted ? (sorted.desc ? ' ↓' : ' ↑') : ''}</button>
                <div className="sum" title="From the loaded rows">
                  {h.sum.note && <span>{h.sum.note}</span>}
                  {h.sum.bars?.map((b, k) => <i key={k} style={{ height: b }} />)}
                  {h.sum.parts?.map((x) => <button key={x.v} title={`${x.v}: ${x.n}`} aria-label={`Show ${x.v}`} disabled={!p.onFilter} onClick={() => p.onFilter?.(h.name, x.v)} style={{ flexGrow: x.n }}><b style={{ background: pillColor(x.v) }} /></button>)}
                </div>
                <span className="grip" title="Drag to resize, double-click to fit" onPointerDown={resize(i)} onDoubleClick={() => fit(i)} />
              </div>
            );
          })}
        </div>
        {virtual.getVirtualItems().map((v) => {
          const row = rows[v.index]!;
          const deleted = edits.deletes.includes(row);
          return (
            <div key={row} role="row" aria-rowindex={v.index + 2} aria-selected={row === p.selected} className={`grow${row === p.selected ? ' sel' : ''}${deleted ? ' gone' : ''}`} style={{ transform: `translateY(${v.start + top}px)` }} onClick={() => p.onSelect(row)}>
              <div className="nr" aria-hidden style={{ width: side }}>{v.index + 1}</div>
              {heads.map((h, i) => {
                const x = value(row, i);
                const dirty = !!edits.updates[row] && h.name in edits.updates[row]!;
                const isEditing = editing?.row === row && editing.column === h.name;
                return (
                  <div key={i} role="gridcell" className={`${h.right ? 'right' : ''}${dirty ? ' dirty' : ''}${row === p.selected && i === cell ? ' cell' : ''}`} style={{ width: width(i) }} onClick={() => setCell(i)} onDoubleClick={() => canEdit(i, row) && setEditing({ row, column: h.name })}>
                    {isEditing
                      ? <CellInput label={h.name} start={text(x)} done={(t) => { setEditing(null); box.current?.focus({ preventScroll: true }); if (t !== null && t !== text(x)) p.onEdit(row, h.name, t); }} />
                      : <Cell v={x} head={h} label={p.labels[h.name]?.[text(x)]} onOpen={h.column?.toTable && x !== null ? () => p.onOpen(h.column!, x) : undefined} />}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CellInput({ label, start, done }: { label: string; start: string; done(v: string | null): void }) {
  const finished = useRef(false);
  const finish = (v: string | null) => { if (!finished.current) { finished.current = true; done(v); } };
  return <input className="cellinput" aria-label={`Edit ${label}`} autoFocus defaultValue={start} onFocus={(e) => e.target.select()} onBlur={(e) => finish(e.target.value)}
    onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') finish(e.currentTarget.value); if (e.key === 'Escape') finish(null); }} />;
}

function Cell({ v, head, label, onOpen }: { v: unknown; head: { name: string; type: string; column?: SchemaColumn | undefined; pill?: string[] | undefined }; label?: string | undefined; onOpen?: (() => void) | undefined }) {
  if (v === null || v === undefined) return <span className="null">null</span>;
  const t = text(v);
  const short = t.length > 300 ? `${t.slice(0, 300)}…` : t;
  if (head.column?.primaryKey && !onOpen) return <span className="mono dim">{short}</span>;
  if (onOpen) {
    const color = FACE[[...(label ?? t)].reduce((a, c) => a + c.charCodeAt(0), 0) % 4]!;
    return (
      <button className="link" title={`Open in ${head.column!.toTable}`} onClick={(e) => { e.stopPropagation(); onOpen(); }}>
        {label && PEOPLE.test(`${head.name} ${head.column!.toTable}`) && <span className="face" aria-hidden style={{ background: tint(color), color }}>{label[0]!.toUpperCase()}</span>}
        <span>{label ?? short}</span>{label && <span className="mono dim">{short}</span>}<span aria-hidden className="dim">›</span>
      </button>
    );
  }
  if (head.pill) return <span className="pill" style={{ background: tint(pillColor(t)), color: pillColor(t) }}>{short}</span>;
  if (isDate(head.type)) return <span className="dim num">{short}</span>;
  return <span className={isNumeric(head.type) ? 'num' : ''}>{short.replace(/\s*\n\s*/g, ' ')}</span>;
}

