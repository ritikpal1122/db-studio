import { createHash, createHmac } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import ssh2, { type ConnectConfig } from 'ssh2';
import { DbStudioError, type SshConfig } from './types.js';

/** The server's key isn't known yet. Show the fingerprint and ask before trusting it. */
export class UnknownHostKeyError extends DbStudioError {
  constructor(readonly host: string, readonly port: number, readonly keyType: string, readonly key: Buffer) {
    super(`The SSH server ${label(host, port)} is not known yet. Its ${keyType} key is ${fingerprint(key)}.`);
  }
}

const label = (host: string, port: number) => (port === 22 ? host : `[${host}]:${port}`);
export const fingerprint = (key: Buffer) => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
/** A key starts with the length and name of its type. */
const typeOf = (key: Buffer) => key.subarray(4, 4 + key.readUInt32BE(0)).toString('ascii');

interface KnownKey { type: string; key: string; revoked: boolean }

export class KnownHosts {
  constructor(private readonly own: string, private readonly files = [join(homedir(), '.ssh', 'known_hosts')]) {}

  find(host: string, port: number): KnownKey[] {
    const name = label(host.toLowerCase(), port);
    const found: KnownKey[] = [];
    for (const file of [this.own, ...this.files]) {
      if (!existsSync(file)) continue;
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const parts = line.trim().split(/\s+/);
        const marker = parts[0]?.startsWith('@') ? parts.shift() : undefined;
        const [hosts, type, key] = parts;
        if (!hosts || hosts.startsWith('#') || !type || !key || marker === '@cert-authority') continue;
        if (hosts.split(',').some((h) => matches(h, name))) found.push({ type, key, revoked: marker === '@revoked' });
      }
    }
    return found;
  }

  trust(e: UnknownHostKeyError): void {
    mkdirSync(dirname(this.own), { recursive: true, mode: 0o700 });
    appendFileSync(this.own, `${label(e.host.toLowerCase(), e.port)} ${e.keyType} ${e.key.toString('base64')}\n`, { mode: 0o600 });
  }
}

function matches(pattern: string, name: string): boolean {
  if (!pattern.startsWith('|1|')) return pattern.toLowerCase() === name;
  const [, , salt, hash] = pattern.split('|');
  return !!salt && createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64') === hash;
}

export interface Tunnel { port: number; close(): void; readonly closed: boolean }

/** Forwards a random port on this Mac, through the bastion, to the database. */
export async function openTunnel(config: SshConfig, secret: string | null, target: { host: string; port: number }, known: KnownHosts): Promise<Tunnel> {
  const trusted = known.find(config.host, config.port);
  const client = new ssh2.Client();
  let refusal: DbStudioError | undefined;
  const options: ConnectConfig = {
    host: config.host, port: config.port, username: config.user, readyTimeout: 15_000, keepaliveInterval: 10_000, keepaliveCountMax: 2,
    hostVerifier: (key: Buffer) => {
      const type = typeOf(key);
      const same = trusted.filter((k) => k.key === key.toString('base64'));
      if (same.some((k) => k.revoked)) refusal = new DbStudioError(`The key of the SSH server ${config.host} has been revoked. Not connecting.`);
      else if (same.length) return true;
      else if (trusted.some((k) => k.type === type && !k.revoked)) {
        refusal = new DbStudioError(`The SSH server ${config.host} has a different key than before (${fingerprint(key)}). This can mean someone is intercepting the connection. Check with whoever runs the server.`);
      } else refusal = new UnknownHostKeyError(config.host, config.port, type, key);
      return false;
    },
  };
  // Ask for a kind of key that is already known, so a server with several keys doesn't look new.
  const kinds = [...new Set(trusted.filter((k) => !k.revoked).map((k) => k.type))].flatMap((t) => (t === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256'] : [t]));
  if (kinds.length) options.algorithms = { serverHostKey: { prepend: kinds, append: [], remove: [] } as never };

  if (config.keyFile) {
    const file = config.keyFile.replace(/^~(?=\/)/, homedir());
    if (!existsSync(file)) throw new DbStudioError(`Can't find the SSH key ${config.keyFile}.`);
    options.privateKey = readFileSync(file);
    if (secret) options.passphrase = secret;
  } else if (secret) {
    options.password = secret;
    // Some servers ask for the password as a question. Anything else, such as a one-time code, is left unanswered.
    options.tryKeyboard = true;
    client.on('keyboard-interactive', (_n, _i, _l, prompts, answer) => answer(prompts.map((p) => (/password/i.test(p.prompt) ? secret : ''))));
  }
  else if (process.env['SSH_AUTH_SOCK']) options.agent = process.env['SSH_AUTH_SOCK'];

  await new Promise<void>((resolve, reject) => {
    client.once('ready', () => { client.setNoDelay(true); resolve(); });
    client.on('error', (e) => reject(refusal ?? new DbStudioError(`Can't connect to the SSH server. ${/authentication methods failed/i.test(e.message) ? 'It refused the login. Check the SSH user and password or key.' : e.message}`)));
    try { client.connect(options); } catch (e) { reject(new DbStudioError(`Can't use the SSH settings. ${(e as Error).message}`)); }
  });

  let closed = false;
  const server: Server = createServer({ noDelay: true }, (socket) => {
    client.forwardOut('127.0.0.1', socket.remotePort ?? 0, target.host, target.port, (error, stream) => {
      if (error) return void socket.destroy();
      socket.on('error', () => stream.destroy());
      stream.on('error', () => socket.destroy());
      socket.on('close', () => stream.destroy());
      stream.on('close', () => socket.destroy());
      socket.pipe(stream).pipe(socket);
    });
  });
  const close = () => { closed = true; server.close(); client.end(); };
  client.on('close', close);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { port: (server.address() as AddressInfo).port, close, get closed() { return closed; } };
}
