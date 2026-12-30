import { useEffect, useRef, useState } from 'react';
import type { DbType, SchemaColumn } from '@db-studio/engine';
import { isDate, needsValue, opsFor, ruleSql, type Op, type Rule } from './lib.js';

let nextRule = 1;
export const newRule = (column: SchemaColumn): Rule => ({ id: nextRule++, column: column.name, op: opsFor(column.type)[0]![0], value: '' });

const Columns = ({ columns }: { columns: SchemaColumn[] }) => <>{columns.map((c) => <option key={c.name}>{c.name}</option>)}</>;

/** Lists every column. Picking one starts a filter on it. */
export function ColumnPicker({ columns, disabled, more, onPick }: { columns: SchemaColumn[]; disabled: boolean; more: boolean; onPick(c: SchemaColumn): void }) {
  return (
    <select className="pick" aria-label="Filter by a column" title="Filter by a column" value="" disabled={disabled} onChange={(e) => { const c = columns.find((x) => x.name === e.target.value); if (c) onPick(c); }}>
      <option value="" hidden>{more ? 'Add column' : 'Column'}</option><Columns columns={columns} />
    </select>
  );
}

interface Props { type: DbType; columns: SchemaColumn[]; rules: Rule[]; where: string; busy: boolean; suggest: Record<string, string[]>; onChange(rules: Rule[]): void; onApply(where: string, rules: Rule[]): void }

export function Filters({ type, columns, rules, where, busy, suggest, onChange, onApply }: Props) {
  const [tried, setTried] = useState(false);
  const last = useRef<HTMLInputElement>(null);
  const count = useRef(0);
  useEffect(() => { if (rules.length > count.current) { last.current?.focus(); setTried(false); } count.current = rules.length; }, [rules.length]);
  const built = (list: Rule[]) => list.map((r) => { const c = columns.find((x) => x.name === r.column); return c ? ruleSql(type, c, r.op, r.value) : { problem: 'This column is gone' }; });
  const join = (list: ReturnType<typeof built>) => list.flatMap((x) => ('sql' in x ? [x.sql] : [])).join('\n  AND ');
  const state = built(rules);
  const change = (id: number, part: Partial<Rule>) => onChange(rules.map((r) => (r.id === id ? { ...r, ...part } : r)));
  const apply = () => { setTried(true); if (!busy && state.every((x) => 'sql' in x)) onApply(join(state), rules); };
  // Taking a condition away shows the rows for what is left at once.
  const remove = (id: number) => { const rest = rules.filter((r) => r.id !== id); const next = join(built(rest)); if (next !== where) onApply(next, rest); else onChange(rest); };
  return (
    <form className="rules" aria-label="Filters" onSubmit={(e) => { e.preventDefault(); apply(); }}>
      {rules.map((r, i) => {
        const column = columns.find((c) => c.name === r.column);
        const ops = opsFor(column?.type ?? '');
        const problem = tried && 'problem' in state[i]! ? state[i].problem : '';
        const known = suggest[r.column] ?? [];
        return (
          <div key={r.id} className="rule">
            <span className="dim">{i ? 'and' : 'Where'}</span>
            <select aria-label="Column" value={r.column} onChange={(e) => { const c = columns.find((x) => x.name === e.target.value)!; const same = opsFor(c.type); change(r.id, { column: c.name, value: '', op: same.some(([o]) => o === r.op) ? r.op : same[0]![0] }); }}><Columns columns={columns} /></select>
            <select aria-label="Condition" value={r.op} onChange={(e) => change(r.id, { op: e.target.value as Op })}>{ops.map(([o, label]) => <option key={o} value={o}>{label}</option>)}</select>
            {needsValue(r.op) && <input ref={i === rules.length - 1 ? last : undefined} aria-label="Value" aria-invalid={!!problem} list={known.length ? `known-${r.id}` : undefined} spellCheck={false} autoComplete="off"
              placeholder={r.op === 'in' ? 'One, two, three' : isDate(column?.type ?? '') ? '2026-12-30' : 'Value'} value={r.value} onChange={(e) => change(r.id, { value: e.target.value })} />}
            {known.length > 0 && <datalist id={`known-${r.id}`}>{known.map((v) => <option key={v} value={v} />)}</datalist>}
            <button type="button" className="x" aria-label={`Remove the filter on ${r.column}`} disabled={busy} onClick={() => remove(r.id)}>×</button>
            {problem && <span className="bad" role="alert">{problem}</span>}
          </div>
        );
      })}
      <div className="rule"><span /><button className="pri" disabled={busy}>Apply</button><button type="button" className="quiet" disabled={busy} onClick={() => (where ? onApply('', []) : onChange([]))}>Clear filter</button></div>
    </form>
  );
}
