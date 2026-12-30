import type { Place, Trace, TraceHit, ChangePlan, Change, Connection, HistoryEntry, RunResult, SaveResult, SchemaColumn, SecretKind, TableDetail, TableInfo } from '@db-studio/engine';

export type SavedConnection = Connection & { canWrite: boolean };
/** Stands for details that aren't saved yet, when accepting an SSH key. */
export const UNSAVED = '(not saved)';

/** Where the SSH password comes from, when it isn't typed. The window never sees it. */
export interface SshLogin { from?: string; none?: boolean }
export interface SavedQuery { name: string; connection: string; sql: string }
export type Ran = RunResult & { inTransaction: boolean };

/** Everything the window can ask for. The window never talks to a database or the disk itself. */
export interface Api {
  connections(): SavedConnection[];
  saveConnection(c: Connection, passwords: Partial<Record<SecretKind, string>>, ssh?: SshLogin): Promise<void>;
  test(name: string): Promise<void>;
  /** Tries these details without saving anything. */
  testDetails(c: Connection, passwords: Partial<Record<SecretKind, string>>, ssh?: SshLogin): Promise<void>;
  /** The databases these details can open. The database in them may be empty. */
  listDatabases(c: Connection, passwords: Partial<Record<SecretKind, string>>, ssh?: SshLogin): Promise<string[]>;
  databases(name: string): Promise<string[]>;
  /** Saves the same details again for another database on that server, and returns the new name. */
  addDatabase(name: string, database: string): Promise<string>;
  /** Accepts the SSH key that the last failed attempt showed. */
  trustHost(name: string): void;
  removeConnection(name: string): Promise<void>;
  tables(name: string): Promise<TableInfo[]>;
  columns(name: string): Promise<SchemaColumn[]>;
  describe(name: string, schema: string, table: string): Promise<TableDetail>;
  run(tab: string, name: string, sql: string, maxRows: number): Promise<Ran>;
  /** Opens the tab's own connection, if it doesn't have one yet. */
  prepare(tab: string, name: string): Promise<void>;
  cancel(tab: string): Promise<void>;
  closeTab(tab: string): Promise<void>;
  preview(name: string, sql: string): Promise<number>;
  planChange(name: string, sql: string): Promise<ChangePlan>;
  applyChange(id: string): Promise<{ changed: number; undo: string }>;
  undoChange(id: string): Promise<number>;
  /** The names from last time, to show while the current ones load. Never any rows. */
  cachedSchema(name: string): { tables: TableInfo[]; columns: SchemaColumn[] } | null;
  save(name: string, schema: string, table: string, changes: Change[]): Promise<SaveResult>;
  labels(name: string, schema: string, table: string, column: string, ids: unknown[]): Promise<{ column: string; labels: [string, string][] } | null>;
  trace(name: string, value: string): Promise<Trace>;
  traceIn(name: string, value: string, places: Place[]): Promise<{ hits: TraceHit[]; missed: Place[] }>;
  history(): HistoryEntry[];
  clearHistory(): void;
  queries(): SavedQuery[];
  saveQuery(q: SavedQuery): void;
  removeQuery(name: string): void;
  exportRows(name: string, format: 'csv' | 'json', columns: string[], rows: unknown[][]): Promise<string | null>;
  ask(name: string, question: string, sql: string): Promise<string>;
  explain(name: string, sql: string): Promise<string>;
  fix(name: string, sql: string, error: string): Promise<string>;
  /** What would be lost by closing the window. */
  unsaved(what: string | null): void;
}
export type Failure = { message: string; code?: 'unknown-host' | 'can-write'; inTransaction?: boolean };
export type Answer = { ok: true; value: unknown } | { ok: false; error: Failure };
