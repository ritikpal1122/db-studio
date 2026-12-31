import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, powerMonitor, shell, type MenuItemConstructorOptions } from 'electron';
import { CanWriteError, DbStudioError, defaultHome, Engine, MemoryStore, UnknownHostKeyError, type Change, type Connection, type Row, type SchemaColumn, type TableInfo } from '@db-studio/engine';
import { UNSAVED, type Answer, type Api, type SavedQuery, type SshLogin } from '../shared/api.js';
import { connectProblem, csv, json } from '../shared/text.js';
import { Claude } from './claude.js';

const RUN_LIMIT_MS = 5 * 60_000;
const IDLE_MS = 60 * 60_000;

const home = defaultHome();
// Tests use this so they never touch the real Keychain.
const engine = new Engine(process.env['DB_STUDIO_MEMORY_SECRETS'] ? { secrets: new MemoryStore() } : {});
const claude = new Claude(engine, home);

type Session = Awaited<ReturnType<Engine['openSession']>>;
interface Open { name: string; session: Session; running: boolean; idle?: NodeJS.Timeout }
const sessions = new Map<string, Open>();
const unknownHosts = new Map<string, UnknownHostKeyError>();
let unsaved: string | null = null;
let window: BrowserWindow | undefined;

async function closeSession(tab: string): Promise<void> {
  const o = sessions.get(tab);
  sessions.delete(tab);
  clearTimeout(o?.idle);
  if (o?.running) await o.session.cancel().catch(() => {});
  await o?.session.close().catch(() => {});
}
/** Table and column names from last time, so the list is there before the server answers. */
type SchemaNames = { tables?: TableInfo[]; columns?: SchemaColumn[] };
const latestNames = new Map<string, SchemaNames>();
const schemaFile = (name: string) => join(home, 'schemas', `${createHash('sha256').update(name.toLowerCase()).digest('hex').slice(0, 24)}.json`);
const place = (c: Connection) => JSON.stringify([c.type, c.host, c.port, c.database, c.user, c.ssh?.host ?? null]);
function remember(name: string, part: SchemaNames): void {
  const all = { ...latestNames.get(name), ...part };
  latestNames.set(name, all);
  const c = engine.connections.get(name);
  if (!c || !all.tables || !all.columns) return;
  latestNames.delete(name);
  // Only a convenience, so a full disk must not stop the list from loading.
  try {
    mkdirSync(join(home, 'schemas'), { recursive: true, mode: 0o700 });
    writeFileSync(schemaFile(name), JSON.stringify({ place: place(c), ...all }), { mode: 0o600 });
  } catch { /* shown from the server instead */ }
}

/** One connection per database is opened ahead, so the next tab doesn't wait for it. */
const spares = new Map<string, { session: Promise<Session>; timer: NodeJS.Timeout }>();
function warm(name: string): void {
  if (spares.has(name)) return;
  const session = engine.openSession(name);
  const spare = { session, timer: setTimeout(() => dropSpare(name), IDLE_MS) };
  spares.set(name, spare);
  // If this fails, the tab that needs a connection tries again and shows why.
  session.catch(() => { clearTimeout(spare.timer); if (spares.get(name) === spare) spares.delete(name); });
}
function dropSpare(name: string): void {
  const spare = spares.get(name);
  spares.delete(name);
  clearTimeout(spare?.timer);
  void spare?.session.then((x) => x.close()).catch(() => {});
}
const opening = new Map<string, Promise<Open>>();
async function sessionFor(tab: string, name: string): Promise<Open> {
  const o = sessions.get(tab);
  if (o?.running || (o && o.name === name && !o.session.lost)) return o;
  const already = opening.get(tab);
  if (already) return already;
  let next!: Promise<Open>;
  next = (async () => {
    if (o) await closeSession(tab);
    const spare = spares.get(name);
    spares.delete(name);
    clearTimeout(spare?.timer);
    let session = await spare?.session.catch(() => undefined);
    if (session?.lost) { await session.close().catch(() => {}); session = undefined; }
    session ??= await engine.openSession(name);
    const made: Open = { name, session, running: false };
    // Closed while it was opening.
    if (opening.get(tab) !== next) { await session.close().catch(() => {}); throw new DbStudioError('The tab was closed.'); }
    sessions.set(tab, made);
    warm(name);
    return made;
  })();
  opening.set(tab, next);
  try { return await next; } finally { if (opening.get(tab) === next) opening.delete(tab); }
}

async function closeConnection(name: string): Promise<void> {
  dropSpare(name);
  await Promise.all([...sessions].filter(([, o]) => o.name === name).map(([tab]) => closeSession(tab)));
  await engine.close(name);
  await engine.close(`${name}#write`);
}

const queriesFile = join(home, 'queries.json');
const queries = (): SavedQuery[] => (existsSync(queriesFile) ? JSON.parse(readFileSync(queriesFile, 'utf8')) as SavedQuery[] : []);
const writeQueries = (q: SavedQuery[]) => writeFileSync(queriesFile, JSON.stringify(q, null, 2), { mode: 0o600 });

/** Bytes arrive from the window as plain arrays, and the drivers want Buffers. */
const bytes = (row: Row): Row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? Buffer.from(v) : v]));

async function sshPassword(c: Connection, given: string | undefined, ssh: SshLogin): Promise<string | undefined> {
  if (!c.ssh || given || !ssh.from) return given;
  const source = engine.connections.get(ssh.from)?.ssh;
  // A saved password only ever goes to the server it was saved for.
  if (!source || !(['host', 'port', 'user', 'keyFile'] as const).every((k) => source[k] === c.ssh![k])) throw new DbStudioError('The SSH details were changed, so type the SSH password again.');
  return (await engine.secrets.get(ssh.from, 'ssh')) ?? undefined;
}

/** Uses details that aren't saved, in an engine that is thrown away afterwards. */
async function trial<R>(c: Connection, passwords: Partial<Record<'db' | 'write' | 'ssh', string>>, ssh: SshLogin = {}, work: (t: Engine) => Promise<R>): Promise<R> {
  const saved = async (kind: 'db' | 'write' | 'ssh') => (engine.connections.get(c.name) ? ((await engine.secrets.get(c.name, kind)) ?? undefined) : undefined);
  const secrets = new MemoryStore();
  const folder = mkdtempSync(join(tmpdir(), 'db-studio-test-'));
  const t = new Engine({ home: folder, secrets, knownHosts: engine.knownHosts });
  try {
    t.connections.save({ ...c, name: 'test' });
    const found = { db: passwords.db || (await saved('db')), write: passwords.write || (await saved('write')), ssh: ssh.none ? undefined : (await sshPassword(c, passwords.ssh, ssh)) || (await saved('ssh')) };
    if (!found.db) throw new DbStudioError('Add the database password.');
    if (c.writeUser && !found.write) throw new DbStudioError('Add the password of the user for changes.');
    for (const kind of ['db', 'write', 'ssh'] as const) if (found[kind]) await secrets.set('test', kind, found[kind]);
    return await work(t);
  } finally {
    await t.closeAll();
    rmSync(folder, { recursive: true, force: true });
  }
}

const api: Api = {
  connections: () => engine.connections.list().map((c) => ({ ...c, canWrite: engine.canWrite(c) })),
  async saveConnection(c, passwords, ssh = {}) {
    const old = engine.connections.get(c.name);
    const next = { ...c };
    if (!next.writeUser) delete next.writeUser;
    if (!next.sharedLogin) delete next.sharedLogin;
    if (!next.ssh) delete next.ssh;
    if (!old && !passwords.db) throw new DbStudioError('A password is needed.');
    if (next.writeUser && !passwords.write && old?.writeUser !== next.writeUser) throw new DbStudioError('Add the password of the login that can write.');
    const sshSecret = await sshPassword(next, passwords.ssh, ssh);
    const stale = !sshSecret && (ssh.none || !next.ssh || !!next.ssh.keyFile !== !!old?.ssh?.keyFile);
    // Checks the details before any password is stored.
    engine.connections.save(next);
    for (const [kind, value] of [['db', passwords.db], ['write', passwords.write], ['ssh', sshSecret]] as const) if (value) await engine.secrets.set(c.name, kind, value);
    if (!next.writeUser) await engine.secrets.remove(c.name, 'write');
    if (stale) await engine.secrets.remove(c.name, 'ssh');
    await closeConnection(c.name);
  },
  async test(name) { await engine.test(name); },
  testDetails: (c, passwords, ssh) => trial(c, passwords, ssh, async (t) => {
    await t.test('test');
    if (t.connections.get('test')!.writeUser) await (await t.openSession('test').catch((e: Error) => { throw new DbStudioError(`Reading works, but the user for changes doesn't: ${e.message}`); })).close();
  }),
  // Every server has this one, so there is something to connect to. Only names are read, so any login will do.
  listDatabases: (c, passwords, ssh) => trial({ ...c, database: { mysql: 'information_schema', postgres: 'postgres', mssql: 'master' }[c.type], claudeAccess: 'off', ...(c.environment === 'prod' ? {} : { sharedLogin: true }) }, passwords, ssh, (t) => t.databases('test')),
  databases: (name) => engine.databases(name),
  async addDatabase(name, database) {
    const c = engine.connections.get(name);
    if (!c) throw new DbStudioError(`There is no connection called "${name}".`);
    const same = engine.connections.list().find((x) => x.database === database && x.type === c.type && x.environment === c.environment && x.host === c.host && x.port === c.port && x.user === c.user);
    if (same) return same.name;
    const base = `${database.replace(/[^A-Za-z0-9 ._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 40) || 'database'}-${c.environment}`;
    let free = base;
    for (let i = 2; engine.connections.get(free); i++) free = `${base}-${i}`;
    // Access to one database says nothing about the next, so Claude starts off.
    engine.connections.save({ ...c, name: free, database, claudeAccess: 'off' });
    for (const kind of ['db', 'write', 'ssh'] as const) { const v = await engine.secrets.get(c.name, kind); if (v) await engine.secrets.set(free, kind, v); }
    return free;
  },
  trustHost(name) {
    const e = unknownHosts.get(name);
    if (!e) throw new DbStudioError('There is no new SSH key to accept.');
    engine.knownHosts.trust(e);
    unknownHosts.delete(name);
  },
  async removeConnection(name) { await closeConnection(name); await engine.remove(name); rmSync(schemaFile(name), { force: true }); },
  async tables(name) { const tables = await engine.tables(name); warm(name); remember(name, { tables }); return tables; },
  async columns(name) { const columns = await engine.columns(name); remember(name, { columns }); return columns; },
  cachedSchema(name) {
    try {
      const c = engine.connections.get(name);
      const found = JSON.parse(readFileSync(schemaFile(name), 'utf8')) as SchemaNames & { place: string };
      return c && found.place === place(c) && found.tables && found.columns ? { tables: found.tables, columns: found.columns } : null;
    } catch { return null; }
  },
  describe: (name, schema, table) => engine.describe(name, table, schema),
  async prepare(tab, name) { await sessionFor(tab, name); },
  async run(tab, name, sql, maxRows) {
    const o = await sessionFor(tab, name);
    if (o.running) throw new DbStudioError('This tab is already running a query.');
    clearTimeout(o.idle);
    o.running = true;
    let late = false;
    const { session } = o;
    const timer = setTimeout(() => { late = true; void session.cancel().catch(() => {}); }, RUN_LIMIT_MS);
    try {
      const r = await session.run(sql, maxRows);
      return { ...r, inTransaction: session.inTransaction };
    } catch (e) {
      throw Object.assign(new DbStudioError(late ? 'Stopped after 5 minutes.' : (e as Error).message), { inTransaction: session.inTransaction });
    } finally {
      clearTimeout(timer);
      o.running = false;
      if (!session.inTransaction) o.idle = setTimeout(() => void closeSession(tab), IDLE_MS);
    }
  },
  async cancel(tab) { await sessions.get(tab)?.session.cancel(); },
  async closeTab(tab) { opening.delete(tab); await closeSession(tab); },
  preview: (name, sql) => engine.preview(name, sql),
  planChange: (name, sql) => engine.planChange(name, sql),
  applyChange: (id) => engine.applyChange(id),
  undoChange: (id) => engine.undoChange(id),
  save: (name, schema, table, changes) => engine.save(name, schema, table, changes.map((c) => ({
    ...c, ...('key' in c ? { key: bytes(c.key) } : {}), ...('before' in c ? { before: bytes(c.before) } : {}), ...('after' in c ? { after: bytes(c.after) } : {}),
  }) as Change)),
  labels: (name, schema, table, column, ids) => engine.labels(name, schema, table, column, ids),
  trace: (name, value) => engine.trace(name, value),
  traceIn: (name, value, places) => engine.traceIn(name, value, places),
  history: () => engine.history.recent(200),
  clearHistory: () => engine.history.clear(),
  queries,
  saveQuery: (q) => writeQueries([...queries().filter((x) => x.name !== q.name), q].sort((a, b) => a.name.localeCompare(b.name))),
  removeQuery: (name) => writeQueries(queries().filter((q) => q.name !== name)),
  async exportRows(name, format, columns, rows) {
    const { filePath } = await dialog.showSaveDialog(window!, { defaultPath: `${name}.${format}` });
    if (!filePath) return null;
    await writeFile(filePath, format === 'csv' ? csv(columns, rows) : json(columns, rows));
    return filePath;
  },
  ask: (name, question, sql) => claude.ask(name, question, sql),
  explain: (name, sql) => claude.explain(name, sql),
  fix: (name, sql, error) => claude.fix(name, sql, error),
  unsaved: (what) => { unsaved = what; },
};

ipcMain.handle('call', async (event, method: string, args: unknown[]): Promise<Answer> => {
  if (event.senderFrame !== window?.webContents.mainFrame || !Object.hasOwn(api, method)) return { ok: false, error: { message: 'Not allowed.' } };
  try {
    return { ok: true, value: await (api[method as keyof Api] as (...a: unknown[]) => unknown)(...args) };
  } catch (e) {
    if (e instanceof UnknownHostKeyError) {
      unknownHosts.set(['testDetails', 'listDatabases'].includes(method) ? UNSAVED : String(args[method === 'run' ? 1 : 0]), e);
      return { ok: false, error: { message: e.message, code: 'unknown-host' } };
    }
    if (e instanceof CanWriteError) return { ok: false, error: { message: e.message, code: 'can-write' } };
    return { ok: false, error: { message: connectProblem((e as Error).message), inTransaction: (e as { inTransaction?: boolean }).inTransaction } };
  }
});

function open(): void {
  unsaved = null;
  window = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 560, titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 15 }, backgroundColor: '#0d0f12', show: !process.env['DB_STUDIO_HIDDEN'],
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (e) => e.preventDefault());
  window.on('close', (e) => {
    if (!unsaved) return;
    const choice = dialog.showMessageBoxSync(window!, { type: 'warning', message: `Close DB Studio?`, detail: unsaved, buttons: ['Keep open', 'Close anyway'], defaultId: 0, cancelId: 0 });
    if (choice === 0) e.preventDefault();
  });
  window.on('closed', () => { window = undefined; opening.clear(); for (const name of [...spares.keys()]) dropSpare(name); for (const tab of [...sessions.keys()]) void closeSession(tab); });
  void window.loadFile(join(__dirname, 'renderer/index.html'));
}

const command = (label: string, accelerator: string, name: string): MenuItemConstructorOptions => ({ label, accelerator, click: () => window?.webContents.send('command', name) });
const menu = Menu.buildFromTemplate([
  { role: 'appMenu' },
  { label: 'File', submenu: [command('New Query', 'Cmd+T', 'new'), command('Go to Table', 'Cmd+K', 'palette'), command('Find an ID in Every Table', 'Cmd+Shift+F', 'trace'), command('Map of the Tables', 'Cmd+Shift+M', 'map'), command('Open Database', 'Cmd+O', 'database'), command('All Connections', 'Cmd+Shift+O', 'home'), command('New Connection', 'Cmd+N', 'connect'), { type: 'separator' }, command('Review Changes', 'Cmd+S', 'review'), command('Close Tab', 'Cmd+W', 'close')] },
  { role: 'editMenu' },
  { label: 'View', submenu: [command('Run Again', 'Cmd+R', 'reload'), command('Show or Hide SQL', 'Cmd+E', 'sql'), command('Switch Theme', 'Cmd+Shift+L', 'theme'), { type: 'separator' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
  { role: 'windowMenu' },
  { role: 'help', submenu: [{ label: 'Show Saved Files', click: () => void shell.openPath(home) }] },
]);

if (!process.env['DB_STUDIO_MEMORY_SECRETS'] && !app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { window?.show(); });
  app.on('window-all-closed', () => app.quit());
  let closed = false;
  app.on('will-quit', (e) => {
    if (closed) return;
    e.preventDefault();
    closed = true;
    void Promise.race([engine.closeAll(), new Promise((r) => setTimeout(r, 2_000))]).finally(() => app.quit());
  });
  void app.whenReady().then(() => { Menu.setApplicationMenu(menu); open();
    // Connections rarely survive sleep, and a dead one would hang. One with an open transaction is left to you.
    powerMonitor.on('resume', () => { for (const name of new Set([...spares.keys(), ...[...sessions.values()].map((o) => o.name)])) if (![...sessions.values()].some((o) => o.name === name && (o.running || o.session.inTransaction))) void closeConnection(name).then(() => warm(name)); });
  });
}
