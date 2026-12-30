import { createHmac } from 'node:crypto';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConnectionStore, History, KeychainStore, KnownHosts } from '../src/index.js';
import { connection } from './helpers.js';

const temp = () => mkdtempSync(join(tmpdir(), 'db-studio-'));

describe('connections', () => {
  it('saves privately, replaces by name and removes', () => {
    const home = temp();
    const s = new ConnectionStore(home);
    s.save(connection('mysql'));
    s.save(connection('mysql', { name: 'MySQL', port: 1 }));
    expect(s.list()).toHaveLength(1);
    expect(s.get('mysql')?.port).toBe(1);
    expect(statSync(join(home, 'connections.json')).mode & 0o777).toBe(0o600);
    s.remove('mysql');
    expect(s.list()).toEqual([]);
  });
  it.each([{ name: 'a"b' }, { name: '' }, { port: 0 }, { host: ' ' }, { environment: 'x' as never }, { claudeAccess: 'all' as never }])('refuses %o', (bad) => {
    expect(() => new ConnectionStore(temp()).save(connection('mysql', bad))).toThrow();
  });
});

describe('history', () => {
  it('removes passwords from statements that set one', () => {
    const h = new History(temp());
    const add = (sql: string) => { h.add({ connection: 'a', who: 'you', sql, durationMs: 1, rows: null, error: null }); return h.recent(1)[0]!.sql; };
    expect(add("CREATE USER x IDENTIFIED BY 'hunter2'")).toBe('CREATE USER x [password removed]');
    expect(add('SELECT password FROM users')).toBe('SELECT password FROM users');
    h.close();
  });
});

describe('known hosts', () => {
  it('reads plain, port and hashed entries', () => {
    const file = join(temp(), 'known_hosts');
    const salt = Buffer.from('salt'.repeat(5));
    const hash = createHmac('sha1', salt).update('hidden.example').digest('base64');
    writeFileSync(file, `# note\nplain.example,other.example ssh-ed25519 AAA\n[port.example]:2222 ssh-rsa BBB\n|1|${salt.toString('base64')}|${hash} ssh-ed25519 CCC\n@revoked bad.example ssh-rsa DDD\n`);
    const k = new KnownHosts(file, []);
    expect(k.find('other.example', 22)[0]?.key).toBe('AAA');
    expect(k.find('port.example', 2222)[0]?.key).toBe('BBB');
    expect(k.find('port.example', 22)).toEqual([]);
    expect(k.find('hidden.example', 22)[0]?.key).toBe('CCC');
    expect(k.find('bad.example', 22)[0]?.revoked).toBe(true);
  });
});

describe.runIf(process.platform === 'darwin' && !process.env['CI'])('Keychain', () => {
  it('saves, replaces, reads and removes', async () => {
    const k = new KeychainStore('DB Studio test');
    expect(await k.get('probe', 'db')).toBeNull();
    for (const value of ['simple', 'q"uo\'te \\ $HOME ünï 🔑']) {
      await k.set('probe', 'db', value);
      expect(await k.get('probe', 'db')).toBe(value);
    }
    await k.remove('probe', 'db');
    expect(await k.get('probe', 'db')).toBeNull();
  });
});
