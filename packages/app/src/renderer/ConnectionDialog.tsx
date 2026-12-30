import { useState } from 'react';
import type { ClaudeAccess, Connection, DbType, Environment, SshConfig, TlsMode } from '@db-studio/engine';
import { UNSAVED, type SavedConnection } from '../shared/api.js';
import { api, ApiError, message } from './api.js';
import { Dialog } from './Dialog.js';
import { OpenDatabase } from './OpenDatabase.js';

const PORT: Record<DbType, number> = { mysql: 3306, postgres: 5432, mssql: 1433 };
const ACCESS: [ClaudeAccess, string, string][] = [
  ['off', 'Off', "Claude can't see this connection."],
  ['structure', 'Structure only', 'Claude sees table and column names, and can write queries. Never any rows.'],
  ['results', 'Structure and rows', 'Claude Code can also run read-only queries. Rows are sent to Claude, so check that you may share them.'],
];

type SshAuth = 'password' | 'key' | 'agent';
const sshId = (s: SshConfig) => JSON.stringify([s.host, s.port, s.user, s.keyFile ?? '']);

interface Props { all: SavedConnection[]; existing?: SavedConnection | undefined; onSaved(name: string): void; onRemoved(name: string): void; onClose(): void; locked: boolean }

export function ConnectionDialog({ all, existing, onSaved, onRemoved, onClose, locked }: Props) {
  const [f, setF] = useState(() => ({
    name: existing?.name ?? '', type: existing?.type ?? 'mysql' as DbType, environment: existing?.environment ?? 'dev' as Environment,
    host: existing?.host ?? '', port: String(existing?.port ?? 3306), database: existing?.database ?? '', user: existing?.user ?? '', writeUser: existing?.writeUser ?? '',
    tls: existing?.tls ?? 'on' as TlsMode, claudeAccess: existing?.claudeAccess ?? 'off' as ClaudeAccess,
    ssh: !!existing?.ssh, sshHost: existing?.ssh?.host ?? '', sshPort: String(existing?.ssh?.port ?? 22), sshUser: existing?.ssh?.user ?? '', keyFile: existing?.ssh?.keyFile ?? '~/.ssh/id_ed25519',
    sshAuth: (existing?.ssh?.keyFile ? 'key' : 'password') as SshAuth,
    shared: !!existing?.sharedLogin,
    password: '', writePassword: '', sshPassword: '',
  }));
  const [state, setState] = useState<{ busy?: 'test' | 'save'; works?: boolean; step?: 'test' | 'save'; error?: string; hostKey?: string; canWrite?: boolean; removing?: boolean; saved?: boolean | undefined }>({});
  const [choices, setChoices] = useState<string[] | null>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  /** SSH servers that other connections already use, each once. */
  const servers = [...new Map(all.filter((c) => c.ssh && c.name !== existing?.name).map((c) => [sshId(c.ssh!), { from: c.name, ssh: c.ssh! }])).values()];
  const ssh: SshConfig = { host: f.sshHost.trim(), port: Number(f.sshPort), user: f.sshUser.trim(), ...(f.sshAuth === 'key' ? { keyFile: f.keyFile.trim() } : {}) };
  const reused = servers.find((s) => sshId(s.ssh) === sshId(ssh));
  const reuse = ({ ssh: s }: { ssh: SshConfig }) => ({ ssh: true, sshHost: s.host, sshPort: String(s.port), sshUser: s.user, sshAuth: (s.keyFile ? 'key' : 'password') as SshAuth, keyFile: s.keyFile ?? f.keyFile, sshPassword: '' });
  const ownSsh = !!existing?.ssh && !!existing.ssh.keyFile === (f.sshAuth === 'key');
  const keep = existing || state.saved ? 'Leave empty to keep the saved one' : '';

  // Without a name, it is called after the database and the environment.
  const suggested = f.database.trim() ? `${f.database.trim()}-${f.environment}` : '';
  const named = (database: string) => f.name.trim() || (database.trim() ? `${database.trim().replace(/[^A-Za-z0-9 ._-]/g, '-')}-${f.environment}` : '');
  const name = named(f.database);

  const shared = f.shared && f.environment !== 'prod';
  const details = (extra: Partial<Connection> = {}): Parameters<typeof api.saveConnection> => {
    const need = (label: string, v: string) => { if (!v.trim()) throw new Error(`${label} is empty.`); };
    need('Host', f.host);
    need('User', f.user);
    if (!existing && !state.saved) need('Password', f.password);
    if (f.ssh) {
      need('SSH host', f.sshHost);
      need('SSH user', f.sshUser);
      if (f.sshAuth === 'key') need('Key file', f.keyFile);
      if (f.sshAuth === 'password' && !reused && !ownSsh && !state.saved) need('SSH password', f.sshPassword);
    }
    const c: Connection = {
      name, type: f.type, environment: f.environment, host: f.host.trim(), port: Number(f.port), database: f.database.trim(), user: f.user.trim(), tls: f.tls, claudeAccess: shared && f.claudeAccess === 'results' ? 'structure' : f.claudeAccess, ...(shared ? { sharedLogin: true } : {}),
      ...(f.environment !== 'prod' && !shared && f.writeUser.trim() ? { writeUser: f.writeUser.trim() } : {}),
      ...(f.ssh ? { ssh } : {}),
      ...extra,
    };
    if (c.sharedLogin) delete c.writeUser;
    return [c, { db: f.password, write: f.writePassword, ssh: f.sshAuth === 'agent' ? '' : f.sshPassword }, f.sshAuth === 'agent' ? { none: true } : reused && !ownSsh && !f.sshPassword ? { from: reused.from } : {}];
  };
  /** Without a database name, asks which one, then goes on with what you were doing. */
  const missingDatabase = async (step: 'test' | 'save', extra: Partial<Connection>) => {
    if ((extra.database ?? f.database).trim()) return false;
    const found = await api.listDatabases(...details({ name: name || 'new', ...extra }));
    if (!found.length) throw new Error('Connected, but this login has no databases it can open.');
    setChoices(found);
    setState({ saved: state.saved, step });
    return true;
  };
  const failed = (e: unknown, step: 'test' | 'save', saved = state.saved) => (e instanceof ApiError && e.failure.code === 'can-write' && f.environment !== 'prod' ? setState({ saved, step, canWrite: true }) : e instanceof ApiError && e.failure.code === 'unknown-host' ? setState({ saved, step, hostKey: e.message }) : setState({ saved, error: message(e) }));

  const tryOut = async (trust = false, extra: Partial<Connection> = {}) => {
    setState({ saved: state.saved, busy: 'test' });
    try {
      if (trust) await api.trustHost(UNSAVED);
      if (await missingDatabase('test', extra)) return;
      await api.testDetails(...details(extra));
      setState({ saved: state.saved, works: true });
    } catch (e) { failed(e, 'test'); }
  };
  const connect = async (trust = false, extra: Partial<Connection> = {}) => {
    setState({ saved: state.saved, busy: 'save' });
    let saved = state.saved;
    const name = named(extra.database ?? f.database);
    extra = { ...extra, ...(name ? { name } : {}) };
    try {
      if (trust) await api.trustHost(!saved ? UNSAVED : name);
      if (await missingDatabase('save', extra)) return;
      if (!trust || !saved) {
        if (!existing && !saved && (await api.connections()).some((x) => x.name.toLowerCase() === name.toLowerCase())) throw new Error(`"${name}" already exists. Pick another name.`);
        await api.saveConnection(...details(extra));
        saved = true;
        if (!f.name) setF((x) => ({ ...x, name }));
      }
      await api.test(name);
      onSaved(name);
    } catch (e) { failed(e, 'save', saved); }
  };

  const text = (label: string, k: keyof typeof f, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className="field"><span>{label}</span><input value={f[k] as string} onChange={set(k)} autoComplete="off" spellCheck={false} {...extra} /></label>
  );
  const choice = <T extends string>(label: string, k: keyof typeof f, options: [T, string][], change?: (v: T) => void) => (
    <div className="field"><span>{label}</span><div className="seg" role="radiogroup" aria-label={label}>
      {options.map(([v, l]) => <button type="button" key={v} role="radio" aria-checked={f[k] === v} onClick={() => (change ? change(v) : setF({ ...f, [k]: v }))}>{l}</button>)}
    </div></div>
  );

  return (<>
    <Dialog label={existing ? `Edit ${existing.name}` : 'New connection'} onClose={onClose} wide>
      <h2>{existing ? existing.name : 'New connection'}</h2>
      <form onSubmit={(e) => { e.preventDefault(); void connect(); }}>
        <div className="formbody">
          {!existing && text('Name', 'name', { placeholder: suggested || 'shop-dev', autoFocus: true, disabled: !!state.saved })}
          {choice<DbType>('Database', 'type', [['mysql', 'MySQL'], ['postgres', 'Postgres'], ['mssql', 'SQL Server']], (type) => setF({ ...f, type, port: Object.values(PORT).includes(Number(f.port)) ? String(PORT[type]) : f.port }))}
          {choice<Environment>('Environment', 'environment', [['dev', 'Dev'], ['stage', 'Stage'], ['prod', 'Prod']])}
          <div className="two">{text('Host', 'host', { placeholder: 'db.example.com' })}{text('Port', 'port', { inputMode: 'numeric' })}</div>
          {text('Database name', 'database', { placeholder: 'Optional. Leave empty to pick from a list' })}
          <label className="field"><span>User</span><input value={f.user} onChange={(e) => setF({ ...f, user: e.target.value, shared: false })} autoComplete="off" spellCheck={false} placeholder={f.environment === 'prod' ? 'A login that can only read' : ''} /></label>
          {text('Password', 'password', { type: 'password', placeholder: keep })}
          {choice<TlsMode>('Encryption', 'tls', [['verify', 'On, check certificate'], ['on', 'On'], ['off', 'Off']])}
          <hr />
          {f.environment === 'prod'
            ? <p className="hint">Prod is always read-only here, so there is no login for changes.</p>
            : shared ? <div className="field"><span>User for changes</span><span className="grow1">Same login. Your edits still need a review.</span><button type="button" className="quiet" onClick={() => setF({ ...f, shared: false })}>Change</button></div>
            : <>{text('User for changes', 'writeUser', { placeholder: 'Optional. Without it, this connection is read-only' })}{f.writeUser && text('Its password', 'writePassword', { type: 'password', placeholder: existing?.writeUser ? keep : '' })}</>}
          <hr />
          <label className="check"><input type="checkbox" checked={f.ssh} onChange={(e) => setF({ ...f, ssh: e.target.checked, ...(e.target.checked && !f.sshHost && servers[0] ? reuse(servers[0]) : {}) })} />Connect through SSH</label>
          {f.ssh && <>
            {servers.length > 0 && <div className="field"><span>Saved servers</span><div className="seg wrap" role="group" aria-label="Saved SSH servers">
              {servers.map((s) => <button type="button" key={sshId(s.ssh)} aria-pressed={s === reused} title={`Same as ${s.from}`} onClick={() => setF({ ...f, ...reuse(s) })}>{s.ssh.user}@{s.ssh.host}</button>)}
              <button type="button" aria-pressed={!reused} onClick={() => setF({ ...f, sshHost: '', sshPort: '22', sshUser: '', sshPassword: '', sshAuth: 'password' })}>Another</button>
            </div></div>}
            <div className="two">{text('SSH host', 'sshHost')}{text('SSH port', 'sshPort', { inputMode: 'numeric' })}</div>
            {text('SSH user', 'sshUser')}
            {choice<SshAuth>('SSH login', 'sshAuth', [['password', 'Password'], ['key', 'Key file'], ['agent', 'SSH agent']])}
            {f.sshAuth === 'key' && text('Key file', 'keyFile')}
            {f.sshAuth !== 'agent' && text(f.sshAuth === 'key' ? 'Key passphrase' : 'SSH password', 'sshPassword', { type: 'password', placeholder: ownSsh || state.saved ? 'Leave empty to keep the saved one' : reused ? `Saved, same as ${reused.from}` : f.sshAuth === 'key' ? 'If it has one' : '' })}
          </>}
          <hr />
          <div className="field top"><span>Claude</span><div role="radiogroup" aria-label="Claude" className="access">
            {ACCESS.map(([v, l, d]) => <label key={v} className={shared && v === 'results' ? 'off' : ''}><input type="radio" name="access" disabled={shared && v === 'results'} checked={(shared && f.claudeAccess === 'results' ? 'structure' : f.claudeAccess) === v} onChange={() => setF({ ...f, claudeAccess: v })} /><span><strong>{l}</strong><small>{shared && v === 'results' ? 'Needs a login that can only read, because this one can change data.' : d}</small></span></label>)}
          </div></div>
        </div>
        {state.hostKey && <div className="callout" role="alert"><p>{state.hostKey}</p><p>Is this the right server?</p><button type="button" className="pri" onClick={() => void (state.step === 'test' ? tryOut(true) : connect(true))}>Trust this server</button></div>}
        {state.canWrite && <div className="callout" role="alert"><p>Connected, but <b>{f.user}</b> can also change data. Use it for both reading and editing? Your edits still need a review, and Claude can see the structure but never run queries with it.</p><button type="button" className="pri" onClick={() => { setF({ ...f, shared: true }); const extra: Partial<Connection> = { sharedLogin: true, database: f.database.trim(), claudeAccess: f.claudeAccess === 'results' ? 'structure' : f.claudeAccess }; void (state.step === 'test' ? tryOut(false, extra) : connect(false, extra)); }}>Use this login</button></div>}
        {state.works && <p className="callout good" role="status">It works. {f.ssh ? 'SSH and the database both connected.' : 'The database connected.'} Nothing is saved yet.</p>}
        {state.error && <p className="callout bad" role="alert">{state.error}{state.saved && !existing ? ' The details are saved, so you can fix them here.' : ''}</p>}
        {locked && <p className="callout">Save or discard the changes in open tabs before you edit this connection.</p>}
        <div className="actions">
          {existing && (state.removing
            ? <button type="button" className="danger" disabled={locked} onClick={() => { void api.removeConnection(existing.name).then(() => onRemoved(existing.name), (e) => setState({ error: message(e) })); }}>Yes, remove it and its passwords</button>
            : <button type="button" className="quiet bad" onClick={() => setState({ removing: true })}>Remove</button>)}
          <span className="grow1" />
          <button type="button" className="sec" onClick={onClose}>{state.saved && !existing ? 'Close' : 'Cancel'}</button>
          <button type="button" className="sec" disabled={!!state.busy} onClick={() => void tryOut()}>{state.busy === 'test' ? 'Testing…' : 'Test'}</button>
          <button className="pri" disabled={!!state.busy || locked}>{state.busy === 'save' ? 'Connecting…' : 'Save and connect'}</button>
        </div>
      </form>
    </Dialog>
    {choices && <OpenDatabase load={async () => choices} onClose={() => setChoices(null)} onOpen={(database) => { setChoices(null); setF({ ...f, database }); void (state.step === 'test' ? tryOut(false, { database }) : connect(false, { database })); }} />}
  </>);
}
