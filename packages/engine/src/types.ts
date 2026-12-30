export type DbType = 'mysql' | 'postgres' | 'mssql';
export type Environment = 'dev' | 'stage' | 'prod';
/** off: Claude can't see the connection. structure: schema only. results: may also run reads. */
export type ClaudeAccess = 'off' | 'structure' | 'results';
/** off: plain. on: encrypted, certificate not checked. verify: encrypted and checked. */
export type TlsMode = 'off' | 'on' | 'verify';

export interface SshConfig {
  host: string;
  port: number;
  user: string;
  /** Path to a private key. Without it, the SSH agent or a saved password is used. */
  keyFile?: string;
}

export interface Connection {
  name: string;
  environment: Environment;
  type: DbType;
  host: string;
  port: number;
  database: string;
  /** The read-only login. The only one Claude ever uses. */
  user: string;
  /** A second login that can write, for your own work. Never on prod, never used by Claude. */
  writeUser?: string;
  /** `user` can also change data, and you chose to use it anyway. Never on prod. Claude then gets the structure at most. */
  sharedLogin?: boolean;
  tls: TlsMode;
  ssh?: SshConfig;
  claudeAccess: ClaudeAccess;
}

export interface TableInfo { schema: string; name: string; kind: 'table' | 'view'; estimatedRows: number | null }
export interface ColumnInfo { name: string; type: string; nullable: boolean; default: string | null; primaryKey: boolean }
export interface ForeignKey { name: string; columns: string[]; toSchema: string; toTable: string; toColumns: string[] }
export interface IndexInfo { name: string; columns: string[]; unique: boolean }
export interface TableDetail { schema: string; name: string; columns: ColumnInfo[]; foreignKeys: ForeignKey[]; indexes: IndexInfo[] }

export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  /** True when the database had more rows than the limit. */
  truncated: boolean;
  durationMs: number;
}

/** One column of any table: enough for autocomplete, links and Claude's picture of the database. */
export interface SchemaColumn { schema: string; table: string; name: string; type: string; primaryKey: boolean; toSchema: string | null; toTable: string | null; toColumn: string | null }

export interface RunResult extends QueryResult {
  /** Rows changed, for statements that return none. */
  affected: number | null;
}

export type Row = Record<string, unknown>;
export type Change =
  | { kind: 'update'; key: Row; before: Row; after: Row }
  | { kind: 'insert'; after: Row }
  | { kind: 'delete'; key: Row; before: Row };
export interface SaveResult {
  saved: number;
  /** The changes that would reverse this save, or null with the reason. */
  undo: Change[] | null;
  noUndo?: string;
}

/** What a typed UPDATE or DELETE would do, found out before it is run. */
export interface ChangePlan {
  /** Set when it can be run on exactly these rows and undone afterwards. */
  id: string | null;
  table: string | null;
  kind: 'update' | 'delete' | 'other';
  everyRow: boolean;
  /** How many rows, or null when that isn't known. */
  total: number | null;
  keys: string[];
  columns: string[];
  /** The columns that get a new value, in the order of `after`. */
  changed: string[];
  /** The first rows. `after` is null when the new values aren't known. */
  rows: { before: unknown[]; after: unknown[] | null }[];
  /** Why it can't be undone. */
  why: string;
}

/** A column that an ID could be in. */
export interface Place { schema: string; table: string; column: string; type: string; /** It's the table's whole key. */ key: boolean }
export interface TraceHit extends Place { count: number; /** There are more rows than `count`. */ more: boolean }
/** Where one ID is used across a database. */
export interface Trace {
  value: string;
  hits: TraceHit[];
  /** The rows whose key it is, with the other IDs in them. */
  homes: { schema: string; table: string; column: string; label: string; next: { column: string; value: string }[] }[];
  searched: number;
  /** Not searched yet, because it means reading a big table in full. */
  slow: Place[];
}

/** An error whose message is safe and useful to show as it is. */
export class DbStudioError extends Error {
  override name = 'DbStudioError';
}

/** The login that should only read can also change data. */
export class CanWriteError extends DbStudioError {
  readonly canWrite = true;
}
