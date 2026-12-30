import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { connection, testEngine } from '../../engine/test/helpers.js';
import { createServer, fit } from '../src/server.js';

const t = testEngine();
const client = new Client({ name: 'test', version: '1' });
const call = async (name: string, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as { text: string }[])[0]!.text;
  return { text, error: !!r.isError, json: () => JSON.parse(text) };
};

beforeAll(async () => {
  for (const type of ['mysql', 'postgres', 'mssql'] as const) await t.add(connection(type));
  await t.add(connection('mysql', { name: 'schema only', claudeAccess: 'structure' }));
  await t.add(connection('mysql', { name: 'hidden', claudeAccess: 'off' }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(t.engine as never).connect(a);
  await client.connect(b);
});
afterAll(async () => { await client.close(); await t.done(); });

it('offers only read tools', async () => {
  const { tools } = await client.listTools();
  expect(tools.map((x) => x.name).sort()).toEqual(['describe_table', 'explain_query', 'list_connections', 'list_tables', 'run_query']);
  expect(tools.every((x) => x.annotations?.readOnlyHint)).toBe(true);
});

it('hides connections that are off, and every address and login', async () => {
  const r = await call('list_connections');
  expect(r.json().map((c: { name: string }) => c.name)).toEqual(['mssql', 'mysql', 'postgres', 'schema only']);
  expect(r.text).not.toMatch(/127\.0\.0\.1|reader|hidden|43306/);
  expect((await call('list_tables', { connection: 'hidden' })).text).toBe('There is no connection called "hidden".');
});

it.each(['mysql', 'postgres', 'mssql'])('answers a question on %s', async (name) => {
  expect((await call('list_tables', { connection: name })).json()).toHaveLength(3);
  expect((await call('describe_table', { connection: name, table: 'projects' })).json().columns).toHaveLength(4);
  const r = await call('run_query', { connection: name, sql: "SELECT name FROM projects WHERE status = 'paused'" });
  expect(r.json()).toMatchObject({ columns: ['name'], rows: [['Mobile app']], rowCount: 1 });
});

it('refuses writes and structure-only queries', async () => {
  expect(await call('run_query', { connection: 'mysql', sql: 'DROP TABLE projects' })).toMatchObject({ error: true, text: 'Only SELECT queries are allowed.' });
  expect((await call('run_query', { connection: 'schema only', sql: 'SELECT 1' })).error).toBe(true);
});

it('keeps answers to a reasonable size', () => {
  const r = fit({ columns: ['a'], rows: Array.from({ length: 500 }, () => ['x'.repeat(5_000)]), truncated: false, durationMs: 1 });
  expect(JSON.stringify(r).length).toBeLessThan(110_000);
  expect(r.note).toContain('There are more');
});

it('the built server speaks only MCP on stdout', () => {
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../dist/main.js')], { input: `${JSON.stringify(hello)}\n`, env: { ...process.env, DB_STUDIO_HOME: t.home }, encoding: 'utf8', timeout: 10_000 });
  expect(r.stdout.trim().split('\n').map((l) => JSON.parse(l).result?.serverInfo?.name)).toEqual(['db-studio']);
  expect(r.status).toBe(0);
});
