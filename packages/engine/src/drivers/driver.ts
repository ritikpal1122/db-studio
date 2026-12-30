import type { QueryResult, RunResult, SchemaColumn, TableDetail, TableInfo, TlsMode } from '../types.js';

export interface Target {
  /** Where to connect: the server itself, or this Mac's end of a tunnel. */
  host: string;
  port: number;
  /** The server's real name, for checking its certificate. */
  serverName: string;
  database: string;
  user: string;
  password: string;
  tls: TlsMode;
}

export interface Limits { rows: number; timeoutMs: number }

/** What every database type can do. All of it is read-only. */
export interface Driver {
  otherDatabases(): Promise<string[]>;
  /** Databases on this server that the login can open, without the system's own. */
  databases(): Promise<string[]>;
  /** Why this login can change data, or null when it can only read. */
  writePermission(): Promise<string | null>;
  listTables(): Promise<TableInfo[]>;
  describeTable(schema: string | null, table: string): Promise<TableDetail | null>;
  /** The SQL must already have passed the guard. */
  read(sql: string, limits: Limits): Promise<QueryResult>;
  explain(sql: string, timeoutMs: number): Promise<string>;
  allColumns(): Promise<SchemaColumn[]>;
  /** Columns that come first in an index, so finding a value in them is quick. */
  indexed(): Promise<{ schema: string; table: string; column: string }[]>;
  /** A read made by DB Studio itself, with values passed separately. */
  select(sql: string, args: unknown[]): Promise<{ columns: string[]; rows: unknown[][] }>;
  /** True when changing this table also runs triggers or changes other tables. */
  hasSideEffects(schema: string, table: string): Promise<boolean>;
  /** Columns that the database fills in itself and that can't be written. */
  generated(schema: string, table: string): Promise<string[]>;
  /** Names a table whose changes can't be rolled back, if there is one. Only MySQL has these. */
  cannotRollBack?(table?: string): Promise<string | null>;
  dialect: Dialect;
  /** Runs everything or nothing. When the time is up before the commit, nothing is saved. */
  transaction<R>(work: (tx: Tx) => Promise<R>, timeoutMs?: number): Promise<R>;
  /** A connection of its own for one query tab, so transactions and temporary tables last. */
  openSession(readOnly: boolean): Promise<Session>;
  close(): Promise<void>;
}

export interface Dialect {
  name(id: string): string;
  /** The placeholder for value n, counted from 1. */
  value(n: number): string;
  /** Added after the table name, and at the end, to lock the rows that are read. */
  lockTable: string;
  lockEnd: string;
}
export interface Tx { run(sql: string, args: unknown[]): Promise<{ columns: string[]; rows: unknown[][]; affected: number; insertId: string | null }> }

export interface Session {
  run(sql: string, maxRows: number): Promise<RunResult>;
  /** Stops the running statement, on the server too. */
  cancel(): Promise<void>;
  readonly inTransaction: boolean;
  close(): Promise<void>;
}

export const POOL = { max: 3, idleMs: 5 * 60_000, connectMs: 15_000 };

/** Turns one row per column into one entry per key or index, keeping the order. */
export function group<T extends { name: string }>(rows: T[]): T[][] {
  const map = new Map<string, T[]>();
  for (const r of rows) map.set(r.name, [...(map.get(r.name) ?? []), r]);
  return [...map.values()];
}
