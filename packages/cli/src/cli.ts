import { DbStudioError, Engine, UnknownHostKeyError, validate, type ClaudeAccess, type Connection, type DbType } from '@db-studio/engine';
import { Prompt } from './prompt.js';

const HELP = `DB Studio

  db-studio add                      Add a connection
  db-studio edit <name>              Change a connection
  db-studio list                     Show saved connections
  db-studio test <name>              Connect and check that the login is read-only
  db-studio access <name> <level>    What Claude may do: off, structure or results
  db-studio history                  Show recent queries
  db-studio remove <name>            Remove a connection and its password
`;
const PORT: Record<DbType, number> = { mysql: 3306, postgres: 5432, mssql: 1433 };
const LEVELS = ['off', 'structure', 'results'] as const;
const print = (text: string) => process.stdout.write(`${text}\n`);

export async function main(args: string[], engine = new Engine()): Promise<number> {
  const [command, ...rest] = args;
  let prompt: Prompt | undefined;
  const ask = () => (prompt ??= new Prompt());
  const find = (name: string | undefined): Connection => {
    if (!name) throw new DbStudioError('Add the name of the connection.');
    const c = engine.connections.get(name);
    if (!c) throw new DbStudioError(`There is no connection called "${name}".`);
    return c;
  };

  try {
    switch (command) {
      case 'add': return await save(engine, ask());
      case 'edit': return await save(engine, ask(), find(rest.join(' ')));
      case 'list': {
        const all = engine.connections.list();
        if (!all.length) print('No connections yet. Add one with: db-studio add');
        for (const c of all) print(`${c.name}  ${c.environment}  ${c.type}  ${c.database} on ${c.host}${c.ssh ? ` through ${c.ssh.host}` : ''}  Claude: ${c.claudeAccess}`);
        return 0;
      }
      case 'test': return await test(engine, ask(), find(rest.join(' ')));
      case 'access': {
        const level = rest.at(-1) as ClaudeAccess;
        const c = find(rest.slice(0, -1).join(' '));
        if (!LEVELS.includes(level)) throw new DbStudioError('The level must be off, structure or results.');
        engine.connections.save({ ...c, claudeAccess: level });
        print({
          off: `Claude can no longer see "${c.name}".`,
          structure: `Claude can see the tables and columns of "${c.name}", but no rows.`,
          results: `Claude can read rows from "${c.name}". They are sent to Claude, so make sure you are allowed to share them.`,
        }[level]);
        return 0;
      }
      case 'history':
        for (const h of engine.history.recent().reverse()) print(`${h.at.slice(0, 19).replace('T', ' ')}  ${h.connection}  ${h.who}  ${h.error ? `failed: ${h.error}` : `${h.rows ?? '-'} rows`}  ${h.sql.replace(/\s+/g, ' ').slice(0, 120)}`);
        return 0;
      case 'remove': {
        const c = find(rest.join(' '));
        if (!(await ask().yes(`Remove "${c.name}" and its password from this Mac?`))) return 1;
        await engine.secrets.remove(c.name, 'db');
        await engine.secrets.remove(c.name, 'ssh');
        engine.connections.remove(c.name);
        print(`Removed "${c.name}". The database itself is unchanged.`);
        return 0;
      }
      default:
        print(HELP);
        return command && !['help', '--help', '-h'].includes(command) ? 1 : 0;
    }
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 1;
  } finally {
    prompt?.close();
    await engine.closeAll();
  }
}

async function save(engine: Engine, p: Prompt, old?: Connection): Promise<number> {
  const name = old?.name ?? (await p.ask('Name, such as shop-dev'));
  if (!old && engine.connections.get(name)) throw new DbStudioError(`"${name}" already exists. Use: db-studio edit ${name}`);
  const type = await p.choose('Database', ['mysql', 'postgres', 'mssql'] as const, old?.type ?? 'mysql');
  const environment = await p.choose('Environment', ['dev', 'stage', 'prod'] as const, old?.environment ?? 'dev');
  const host = await p.ask('Host', old?.host);
  const port = Number(await p.ask('Port', String(old && old.type === type ? old.port : PORT[type])));
  const database = await p.ask('Database', old?.database);
  const user = await p.ask('Read-only user', old?.user);
  const password = await p.hidden(old ? 'Password (empty keeps the old one)' : 'Password');
  const tls = await p.choose('Encryption: verify checks the certificate, on does not', ['verify', 'on', 'off'] as const, old?.tls ?? 'verify');

  const c: Connection = { name, type, environment, host, port, database, user, tls, claudeAccess: old?.claudeAccess ?? 'off', ...(old?.sharedLogin && old.user === user && environment !== 'prod' ? { sharedLogin: true } : {}), ...(old?.writeUser && environment !== 'prod' ? { writeUser: old.writeUser } : {}) };
  let sshSecret = '';
  if (await p.choose('Connect through SSH', ['yes', 'no'] as const, old?.ssh ? 'yes' : 'no') === 'yes') {
    const sshHost = await p.ask('SSH host', old?.ssh?.host);
    const sshPort = Number(await p.ask('SSH port', String(old?.ssh?.port ?? 22)));
    const sshUser = await p.ask('SSH user', old?.ssh?.user);
    const keyFile = await p.ask('SSH key file, or "none"', old?.ssh ? (old.ssh.keyFile ?? 'none') : '~/.ssh/id_ed25519');
    const usesKey = keyFile !== 'none';
    c.ssh = { host: sshHost, port: sshPort, user: sshUser, ...(usesKey ? { keyFile } : {}) };
    sshSecret = await p.hidden(usesKey ? 'Key passphrase (empty if none)' : 'SSH password (empty uses the SSH agent)');
  }
  validate(c);
  if (!old && !password) throw new DbStudioError('A password is needed.');

  if (password) await engine.secrets.set(name, 'db', password);
  if (sshSecret) await engine.secrets.set(name, 'ssh', sshSecret);
  else if (!c.ssh || c.ssh.keyFile !== old?.ssh?.keyFile) await engine.secrets.remove(name, 'ssh');
  engine.connections.save(c);
  print(`Saved "${name}".`);
  const result = await test(engine, p, c).catch((e: Error) => { process.stderr.write(`${e.message}\nThe connection is saved. Fix it with: db-studio edit ${name}\n`); return 1; });
  if (result === 0 && c.claudeAccess === 'off') print(`Claude can't see it yet. To allow that: db-studio access ${name} structure`);
  return result;
}

async function test(engine: Engine, p: Prompt, c: Connection): Promise<number> {
  try {
    await engine.test(c.name);
  } catch (e) {
    if (!(e instanceof UnknownHostKeyError)) throw e;
    print(e.message);
    if (!(await p.yes('Is this the right server? Trust it from now on?'))) return 1;
    engine.knownHosts.trust(e);
    await engine.test(c.name);
  }
  print(`Connected to "${c.name}". ${c.sharedLogin ? 'The login can also change data.' : 'The login is read-only.'}`);
  return 0;
}
