import { autocompletion, closeCompletion } from '@codemirror/autocomplete';
import { MSSQL, MySQL, PostgreSQL, sql } from '@codemirror/lang-sql';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import { EditorView, keymap, placeholder } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { basicSetup } from 'codemirror';
import { useEffect, useRef } from 'react';
import type { DbType, SchemaColumn } from '@db-studio/engine';

const colors = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: 'var(--kw)' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--g)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--y)' },
  { tag: tags.comment, color: 'var(--mut)', fontStyle: 'italic' },
]);
const look = EditorView.theme({
  '&': { fontSize: '13px', backgroundColor: 'transparent', color: 'var(--ink)', maxHeight: '38vh' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: "'Geist Mono Variable', ui-monospace, monospace", lineHeight: '21px', minHeight: '104px' },
  '.cm-content': { caretColor: 'var(--ink)', padding: '10px 0' },
  '.cm-placeholder': { color: 'var(--mut)' },
  '.cm-cursor': { borderLeftColor: 'var(--ink)' },
  '.cm-gutters': { backgroundColor: 'transparent', border: '0', color: 'var(--mut)', opacity: '.7', padding: '0 8px 0 6px' },
  '& .cm-gutter.cm-foldGutter': { display: 'none !important' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'transparent' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: 'color-mix(in srgb, var(--acc) 35%, transparent) !important' },
  '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, var(--acc) 18%, transparent)' },
  '&.cm-focused .cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, var(--acc) 30%, transparent)' },
  '.cm-tooltip': { backgroundColor: 'var(--card)', border: '1px solid var(--edge)', boxShadow: '0 8px 24px #0004', borderRadius: '8px', color: 'var(--ink)', overflow: 'hidden' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': { fontFamily: 'inherit', padding: '4px' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { padding: '3px 8px', borderRadius: '5px' },
  '.cm-completionMatchedText': { textDecoration: 'none', fontWeight: '600' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--acc)', color: '#fff' },
  '.cm-panels': { backgroundColor: 'var(--raise)', color: 'var(--ink)' },
});

export interface Pick { text: string; from: number; to: number; cursor: number }
interface Props { focus: boolean; value: string; type: DbType; columns: SchemaColumn[]; schema: string; onChange(v: string): void; onRun(p: Pick): void; pick: React.RefObject<(() => Pick) | null> }

export function Editor({ focus, value, type, columns, schema, onChange, onRun, pick }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>(null);
  const language = useRef(new Compartment());
  const latest = useRef({ onChange, onRun });
  latest.current = { onChange, onRun };

  const support = () => {
    const tables: Record<string, string[]> = {};
    for (const c of columns) (tables[c.schema === schema ? c.table : `${c.schema}.${c.table}`] ??= []).push(c.name);
    return sql({ dialect: { mysql: MySQL, postgres: PostgreSQL, mssql: MSSQL }[type], schema: tables, upperCaseKeywords: true });
  };

  useEffect(() => {
    const read = (): Pick => {
      const { doc, selection: { main } } = view.current!.state;
      return { text: doc.toString(), from: main.from, to: main.to, cursor: main.head };
    };
    pick.current = () => { closeCompletion(view.current!); return read(); };
    view.current = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          Prec.highest(keymap.of([{ key: 'Mod-Enter', run: (v) => { closeCompletion(v); latest.current.onRun(read()); return true; } }])),
          basicSetup, autocompletion({ icons: false }), language.current.of(support()), syntaxHighlighting(colors), look, EditorView.lineWrapping, placeholder('Write SQL here. ⌘ Return runs the statement at the cursor.'),
          EditorView.contentAttributes.of({ 'aria-label': 'SQL query' }),
          EditorView.updateListener.of((u) => { if (u.docChanged && !u.transactions.some((t) => t.isUserEvent('app'))) latest.current.onChange(u.state.doc.toString()); }),
        ],
      }),
    });
    if (focus) view.current.focus();
    return () => { view.current?.destroy(); view.current = null; pick.current = null; };
  }, []);

  useEffect(() => { view.current?.dispatch({ effects: language.current.reconfigure(support()) }); }, [type, columns, schema]);
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== value) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value }, userEvent: 'app' });
  }, [value]);
  return <div className="editor" ref={host} />;
}
