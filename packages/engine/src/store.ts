import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DbStudioError, type Connection } from './types.js';

export type SecretKind = 'db' | 'ssh' | 'write';
export interface SecretStore {
  get(connection: string, kind: SecretKind): Promise<string | null>;
  set(connection: string, kind: SecretKind, value: string): Promise<void>;
  remove(connection: string, kind: SecretKind): Promise<void>;
}

export function defaultHome(): string {
  return process.env['DB_STUDIO_HOME'] ?? join(homedir(), 'Library', 'Application Support', 'DB Studio');
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;

/** Saved connections, without passwords, in a file only this user can read. */
export class ConnectionStore {
  private readonly file: string;
  constructor(private readonly home = defaultHome()) {
    this.file = join(home, 'connections.json');
  }

  /** Read from disk each time, so a changed access level applies at once in every process. */
  list(): Connection[] {
    if (!existsSync(this.file)) return [];
    try {
      return (JSON.parse(readFileSync(this.file, 'utf8')) as { connections: Connection[] }).connections;
    } catch {
      throw new DbStudioError(`Can't read ${this.file}. Fix or remove the file.`);
    }
  }

  get(name: string): Connection | undefined {
    return this.list().find((c) => c.name.toLowerCase() === name.toLowerCase());
  }

  save(connection: Connection): void {
    validate(connection);
    const others = this.list().filter((c) => c.name.toLowerCase() !== connection.name.toLowerCase());
    this.write([...others, connection].sort((a, b) => a.name.localeCompare(b.name)));
  }

  remove(name: string): void {
    this.write(this.list().filter((c) => c.name.toLowerCase() !== name.toLowerCase()));
  }

  private write(connections: Connection[]): void {
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ version: 1, connections }, null, 2) + '\n', { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, this.file);
  }
}

export function validate(c: Connection): void {
  const fail = (m: string): never => { throw new DbStudioError(m); };
  if (!NAME.test(c.name)) fail('Use 1 to 60 letters, numbers, spaces, dots, dashes or underscores for the name.');
  if (!['dev', 'stage', 'prod'].includes(c.environment)) fail('Environment must be dev, stage or prod.');
  if (!['mysql', 'postgres', 'mssql'].includes(c.type)) fail('Type must be mysql, postgres or mssql.');
  if (!['off', 'on', 'verify'].includes(c.tls)) fail('TLS must be off, on or verify.');
  if (!['off', 'structure', 'results'].includes(c.claudeAccess)) fail('Claude access must be off, structure or results.');
  for (const [label, v] of [['Host', c.host], ['Database', c.database], ['User', c.user]] as const) if (!v?.trim()) fail(`${label} is missing.`);
  for (const p of [c.port, c.ssh?.port ?? 22]) if (!Number.isInteger(p) || p < 1 || p > 65535) fail('Port must be between 1 and 65535.');
  if (c.writeUser && c.environment === 'prod') fail("Prod is always read-only, so it can't have a login that writes.");
  if (c.sharedLogin && c.environment === 'prod') fail('Prod needs a login that can only read.');
  if (c.sharedLogin && c.claudeAccess === 'results') fail('Claude can only read rows through a login that can only read. Set Claude to structure only, or use another login.');
  if (c.ssh && (!c.ssh.host?.trim() || !c.ssh.user?.trim())) fail('SSH host and user are both needed.');
}

const SERVICE = 'DB Studio';

/** Passwords in the macOS Keychain, through Apple's own `security` tool. */
export class KeychainStore implements SecretStore {
  constructor(private readonly service = SERVICE) {}

  get(connection: string, kind: SecretKind): Promise<string | null> {
    return new Promise((resolve, reject) => {
      execFile('/usr/bin/security', ['find-generic-password', '-s', this.service, '-a', account(connection, kind), '-w'], (error, stdout) => {
        if (!error) return resolve(Buffer.from(stdout.trim(), 'base64').toString('utf8'));
        if (error.code === 44) return resolve(null);
        reject(new DbStudioError("Can't read the password from the Keychain. Unlock it and try again."));
      });
    });
  }

  /** The value goes in through stdin, because arguments are visible to every process. */
  set(connection: string, kind: SecretKind, value: string): Promise<void> {
    const encoded = Buffer.from(value, 'utf8').toString('base64');
    return new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/security', ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
      let problem = '';
      child.stderr.on('data', (d) => (problem += d));
      child.on('error', reject);
      child.on('close', async () => {
        // `security -i` exits with 0 even when a command fails, so read the value back.
        if (!problem && (await this.get(connection, kind).catch(() => null)) === value) resolve();
        else reject(new DbStudioError("Can't save the password in the Keychain."));
      });
      child.stdin.end(`add-generic-password -U -s "${this.service}" -a "${account(connection, kind)}" -w "${encoded}"\n`);
    });
  }

  remove(connection: string, kind: SecretKind): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile('/usr/bin/security', ['delete-generic-password', '-s', this.service, '-a', account(connection, kind)], (error) =>
        !error || error.code === 44 ? resolve() : reject(new DbStudioError("Can't remove the password from the Keychain.")));
    });
  }
}

/** Connection names are limited to characters that are safe inside the quotes above. */
function account(connection: string, kind: SecretKind): string {
  if (!NAME.test(connection)) throw new DbStudioError('That is not a valid connection name.');
  return `${connection.toLowerCase()}:${kind}`;
}

export class MemoryStore implements SecretStore {
  private readonly values = new Map<string, string>();
  async get(c: string, k: SecretKind) { return this.values.get(account(c, k)) ?? null; }
  async set(c: string, k: SecretKind, v: string) { this.values.set(account(c, k), v); }
  async remove(c: string, k: SecretKind) { this.values.delete(account(c, k)); }
}
