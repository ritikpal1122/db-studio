import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { defaultHome } from './store.js';

export interface HistoryEntry {
  at: string;
  connection: string;
  who: 'you' | 'claude';
  sql: string;
  durationMs: number;
  rows: number | null;
  error: string | null;
}

const KEEP_DAYS = 90;

/** Queries that were run, never their results. */
export class History {
  private readonly db: DatabaseSync;
  constructor(home = defaultHome()) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = join(home, 'history.sqlite');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY, at TEXT NOT NULL, connection TEXT NOT NULL, who TEXT NOT NULL,
        sql TEXT NOT NULL, durationMs INTEGER NOT NULL, rows INTEGER, error TEXT)`);
    this.db.prepare('DELETE FROM history WHERE at < ?').run(new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString());
  }

  add(e: Omit<HistoryEntry, 'at'>): void {
    this.db.prepare('INSERT INTO history (at, connection, who, sql, durationMs, rows, error) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(new Date().toISOString(), e.connection, e.who, withoutPasswords(e.sql), Math.round(e.durationMs), e.rows, e.error);
  }

  recent(limit = 50): HistoryEntry[] {
    return this.db.prepare('SELECT at, connection, who, sql, durationMs, rows, error FROM history ORDER BY id DESC LIMIT ?').all(limit) as unknown as HistoryEntry[];
  }

  clear(): void { this.db.exec('DELETE FROM history'); }
  close(): void { this.db.close(); }
}

/** A statement that sets a password is kept only up to that point. */
function withoutPasswords(sql: string): string {
  const at = sql.search(/\b(password|identified)\b/i);
  return at < 0 || /^\s*(select|with|show|explain)\b/i.test(sql) ? sql : `${sql.slice(0, at)}[password removed]`;
}
