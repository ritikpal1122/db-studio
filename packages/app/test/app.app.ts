import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron, expect, test as base, type ElectronApplication, type Page } from '@playwright/test';

type Fixtures = { home: string; app: ElectronApplication; page: Page };
const test = base.extend<Fixtures>({
  home: async ({}, use) => { const home = mkdtempSync(join(tmpdir(), 'db-studio-ui-')); await use(home); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); },
  app: async ({ home }, use) => {
    const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env as Record<string, string>;
    const app = await _electron.launch({ args: [join(import.meta.dirname, '..'), `--user-data-dir=${join(home, 'chrome')}`], env: { ...env, DB_STUDIO_HOME: home, DB_STUDIO_MEMORY_SECRETS: '1', DB_STUDIO_HIDDEN: '1' } });
    await use(app);
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
  },
  page: async ({ app }, use) => {
    const page = await app.firstWindow();
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
    await use(page);
    expect(problems).toEqual([]);
  },
});

const TYPES = { mysql: ['MySQL', '43306'], postgres: ['Postgres', '45432'], mssql: ['SQL Server', '41433'] } as const;
async function connect(page: Page, type: keyof typeof TYPES, o: { name?: string; env?: string; user?: string; password?: string; write?: boolean } = {}) {
  await page.getByRole('button', { name: /^(Add a|New) connection$/ }).first().click();
  const d = page.getByRole('dialog');
  await d.getByLabel('Name', { exact: true }).fill(o.name ?? type);
  await d.getByRole('radio', { name: TYPES[type][0] }).click();
  await d.getByRole('radio', { name: o.env ?? 'Dev' }).click();
  await d.getByLabel('Host', { exact: true }).fill('127.0.0.1');
  await d.getByLabel('Port', { exact: true }).fill(TYPES[type][1]);
  await d.getByLabel('Database name').fill('shop');
  await d.getByLabel('User', { exact: true }).fill(o.user ?? 'reader');
  await d.getByLabel('Password', { exact: true }).fill(o.password ?? 'Reader-test-1');
  if (type === 'postgres') await d.getByRole('radio', { name: 'Off', exact: true }).first().click();
  if (o.write) { await d.getByLabel('User for changes').fill('writer'); await d.getByLabel('Its password').fill('Writer-test-1'); }
  await d.getByRole('button', { name: 'Save and connect' }).click();
}
const grid = (page: Page) => page.getByRole('grid');
const cell = (page: Page, text: string) => grid(page).getByRole('gridcell', { name: text });
async function write(page: Page, sql: string) {
  await page.getByLabel('SQL query').click();
  await page.keyboard.press('Meta+A');
  await page.keyboard.press('Backspace');
  await page.keyboard.insertText(sql);
}
const status = (page: Page) => page.locator('.status');

for (const type of ['mysql', 'postgres', 'mssql'] as const) {
  test(`${type}: browse, filter, edit, undo`, async ({ page, home }) => {
    await connect(page, type, { write: true });
    await page.locator('nav').getByRole('button', { name: 'projects', exact: true }).click();
    await expect(cell(page, 'Checkout web')).toBeVisible();
    await expect(grid(page).getByRole('button', { name: /Asha/ })).toBeVisible();

    // Pick a column, a condition and a value, for every column of the table.
    const pick = page.getByLabel('Filter by a column');
    await expect(pick.locator('option:not([hidden])')).toHaveText(['id', 'name', 'status', 'owner_id']);
    await pick.selectOption('name');
    await page.getByLabel('Condition').selectOption('contains');
    await page.getByLabel('Value').fill('API');
    await page.keyboard.press('Enter');
    await expect(status(page)).toContainText('1 row');
    await expect(cell(page, 'Public API')).toBeVisible();
    await pick.selectOption('id');
    await expect(page.getByLabel('Value').last()).toBeFocused();
    await page.keyboard.insertText('abc');
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page.getByRole('alert')).toHaveText('Enter a number');
    await page.getByLabel('Value').last().fill('1');
    await page.keyboard.press('Enter');
    await expect(status(page)).toContainText('0 rows');
    await page.getByRole('button', { name: 'Remove the filter on name' }).click();
    await expect(cell(page, 'Checkout web')).toBeVisible();
    await expect(status(page)).toContainText('1 row');
    await page.getByRole('button', { name: 'Clear filter' }).click();
    await expect(status(page)).toContainText('3 rows');
    await expect(page.getByLabel('Condition')).toBeHidden();

    await page.getByLabel('Ask or filter').fill('paused');
    await page.keyboard.press('Enter');
    await expect(status(page)).toContainText('1 row');
    await expect(page.getByLabel('SQL query')).toBeHidden();
    await expect(page.locator('.where')).toHaveText("status = 'paused'");
    await page.getByRole('button', { name: 'SQL', exact: true }).click();
    await expect(page.getByLabel('SQL query')).toContainText("status = 'paused'");
    await write(page, 'SELECT 1 AS mine');
    await expect(page.getByRole('button', { name: 'SQL', exact: true })).toBeHidden();
    await page.getByRole('button', { name: 'Back to table' }).click();
    await expect(status(page)).toContainText('3 rows');
    await page.getByRole('button', { name: 'SQL', exact: true }).click();
    await expect(page.getByLabel('SQL query')).toBeHidden();
    await page.getByLabel('Ask or filter').fill('paused');
    await page.keyboard.press('Enter');
    await expect(status(page)).toContainText('1 row');
    await page.getByRole('button', { name: 'Clear filter' }).click();
    await expect(status(page)).toContainText('3 rows');

    await cell(page, 'Mobile app').dblclick();
    await page.getByLabel('Edit name').fill("Mobile's app");
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Review' }).click();
    await expect(page.getByRole('dialog')).toContainText("SET name = 'Mobile''s app'");
    await page.getByRole('button', { name: `Save to ${type}` }).click();
    await expect(cell(page, "Mobile's app")).toBeVisible();
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(page.getByText('The last save was undone.')).toBeVisible();
    await expect(cell(page, 'Mobile app')).toBeVisible();

    await grid(page).getByRole('button', { name: /Mira/ }).first().click();
    await expect(page.locator('.tab.on')).toContainText('users');
    await expect(status(page)).toContainText('1 row');
    await cell(page, 'Mira').click();
    await page.getByLabel('Selected row').getByRole('button', { name: /projects/ }).click();
    await expect(page.locator('.tab.on')).toContainText('projects');
    // Mira owns two of the three projects.
    await expect(status(page)).toContainText('2 rows');

    await page.getByRole('button', { name: 'Structure' }).click();
    await expect(page.getByRole('cell', { name: 'idx_status' })).toBeVisible();

    const saved = readdirSync(home).filter((f) => /json|sqlite|known/.test(f)).map((f) => readFileSync(join(home, f), 'latin1')).join();
    expect(saved).toContain('127.0.0.1');
    expect(saved).not.toMatch(/(Reader|Writer)-test-1/);
  });
}

test('typed queries: limits, transactions, confirmation, preview, errors', async ({ page }) => {
  await connect(page, 'postgres', { write: true });
  await expect(page.locator('nav').getByRole('button', { name: 'big', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'New query' }).first().click();
  await write(page, 'SELECT id FROM big ORDER BY id; SELECT 42 AS answer');
  await page.keyboard.press('Meta+Enter');
  await expect(cell(page, '42')).toBeVisible();
  await write(page, 'SELECT id FROM big ORDER BY id');
  await page.keyboard.press('Meta+Enter');
  await expect(status(page)).toContainText('First 500 rows');
  await page.getByRole('button', { name: 'Load more rows' }).click();
  await expect(status(page)).toHaveText(/^2,000 rows/);

  await write(page, "UPDATE projects SET status = 'x'");
  await page.keyboard.press('Meta+Enter');
  await expect(page.getByRole('dialog')).toContainText('changes the whole table');
  await page.getByRole('button', { name: 'Go back' }).click();
  await expect(status(page)).toHaveText('Nothing was changed');

  // An open table follows the change and its undo.
  await page.locator('nav').getByRole('button', { name: 'projects', exact: true }).click();
  await expect(cell(page, 'Mobile app')).toBeVisible();
  await page.locator('.tabs').getByRole('button', { name: 'New query', exact: true }).first().click();
  await write(page, "UPDATE projects SET status = 'late' WHERE status = 'paused'");
  await page.keyboard.press('Meta+Enter');
  const look = page.getByRole('dialog');
  await expect(look.getByRole('heading')).toHaveText('Change 1 row in projects on postgres?');
  await expect(look.locator('tbody tr')).toHaveText(/Mobile app.*paused.*→.*late/);
  await look.getByRole('button', { name: 'Change 1 row' }).click();
  await expect(page.locator('.bar')).toContainText('1 row changed in postgres');
  await page.locator('.tabs').getByRole('button', { name: 'projects', exact: true }).click();
  await expect(cell(page, 'late')).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('.bar')).toContainText('1 row put back');
  await expect(cell(page, 'paused')).toBeVisible();

  // A table seen before shows its rows at once, then the current ones.
  await page.getByRole('button', { name: 'Close projects' }).click();
  await page.locator('nav').getByRole('button', { name: 'projects', exact: true }).click();
  expect(await cell(page, 'Mobile app').count()).toBe(1);
  await expect(status(page)).toContainText('3 rows in');
  await page.getByRole('button', { name: 'Close projects' }).click();
  await page.locator('.tabs').getByRole('button', { name: 'New query', exact: true }).first().click();

  await write(page, 'DROP TABLE projects');
  await page.keyboard.press('Meta+Enter');
  await expect(page.getByRole('dialog')).toContainText("can't be undone here");
  await page.getByRole('button', { name: 'Go back' }).click();
  await write(page, "INSERT INTO projects (name) VALUES ('try')");
  await page.getByRole('button', { name: 'Try without saving' }).click();
  await expect(status(page)).toHaveText('This would change 1 row. Nothing was saved.');

  await write(page, 'BEGIN');
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(page.getByText('Transaction open')).toBeVisible();
  await page.getByRole('button', { name: 'Roll back' }).click();
  await expect(page.getByText('Transaction open')).toBeHidden();

  await write(page, 'SELECT nope FROM projects');
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('nope');

  await write(page, 'SELECT COUNT(*) FROM big a, big b, big c, big d WHERE a.id + b.id + c.id + d.id = 7');
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByRole('alert')).toContainText('cancel');
});

test('add and delete rows, conflict, and unsaved changes are protected', async ({ page }) => {
  await connect(page, 'mssql', { write: true });
  await page.locator('nav').getByRole('button', { name: 'users', exact: true }).click();
  await expect(cell(page, 'Asha')).toBeVisible();
  await page.getByRole('button', { name: 'Add row' }).click();
  await page.getByLabel('New name').fill('Temp ünï');
  await page.getByRole('button', { name: 'Close users' }).click();
  await expect(page.getByRole('dialog')).toContainText('1 change will be lost');
  await page.getByRole('button', { name: 'Keep open' }).click();
  await page.getByRole('button', { name: 'Review' }).click();
  await page.getByRole('button', { name: 'Save to mssql' }).click();
  await expect(cell(page, 'Temp ünï')).toBeVisible();
  await cell(page, 'Temp ünï').click();
  await page.getByRole('button', { name: 'Delete row' }).click();
  await page.getByRole('button', { name: 'Review' }).click();
  await page.getByRole('button', { name: 'Save to mssql' }).click();
  await expect(cell(page, 'Temp ünï')).toBeHidden();
  await expect(page.locator('.bar')).toContainText("can't be put back");
});

test('prod is locked, a login that can write is refused, several databases stay open', async ({ page }) => {
  await connect(page, 'mysql', { name: 'live', env: 'Prod' });
  await page.locator('nav').getByRole('button', { name: 'projects', exact: true }).click();
  await expect(cell(page, 'Checkout web')).toBeVisible();
  await expect(page.locator('header')).toHaveClass('prod');
  await cell(page, 'Checkout web').dblclick();
  await expect(page.getByLabel('Edit name')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Add row' })).toBeHidden();
  await page.getByRole('button', { name: 'SQL', exact: true }).click();
  await write(page, 'DELETE FROM projects WHERE id = 1');
  await page.keyboard.press('Meta+Enter');
  await expect(page.getByRole('alert')).toContainText('read-only');

  await connect(page, 'postgres');
  await expect(page.locator('nav').getByRole('button', { name: 'users', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'live' }).click();
  await expect(page.locator('.tab.on')).toContainText('projects');

  await connect(page, 'mysql', { name: 'bad', user: 'writer', password: 'Writer-test-1' });
  const d = page.getByRole('dialog');
  await expect(d.getByRole('alert')).toContainText('can also change data');
  await d.getByRole('radio', { name: 'Prod' }).click();
  await d.getByRole('button', { name: 'Save and connect' }).click();
  await expect(d.getByRole('alert')).toContainText('not read-only');
  await expect(d.getByRole('button', { name: 'Use this login' })).toBeHidden();
});

test('follows an ID from table to table', async ({ page }) => {
  await connect(page, 'mysql');
  await page.locator('nav').getByRole('button', { name: 'projects', exact: true }).click();
  await cell(page, 'Mobile app').click();
  await page.getByRole('button', { name: 'Find this ID' }).click();
  const d = page.getByRole('dialog');
  await expect(d).toContainText('row in projects: Mobile app');
  await d.getByRole('button', { name: /^owner_id/ }).click();
  await expect(d.getByLabel('Path')).toBeVisible();
  await d.getByRole('button', { name: /^projects owner_id/ }).click();
  await expect(d).toBeHidden();
  await expect(page.locator('.where')).toHaveText('owner_id = 2');
  await expect(status(page)).toContainText('2 rows');
  await page.getByRole('button', { name: 'Find an ID', exact: true }).click();
  await expect(d).toContainText('row in projects: Mobile app');
  await d.getByLabel('ID to find').fill('nowhere-1');
  await page.keyboard.press('Enter');
  await expect(d).toContainText('Not found');
});

test('one login for reading and editing on dev, and the database picked from a list', async ({ page }) => {
  await expect(page.getByText('Made by Ritik Pal')).toBeVisible();
  await page.getByRole('button', { name: 'Add a connection' }).click();
  const d = page.getByRole('dialog');
  await d.getByLabel('Host', { exact: true }).fill('127.0.0.1');
  await d.getByLabel('Port', { exact: true }).fill('43306');
  await d.getByLabel('User', { exact: true }).fill('writer');
  await d.getByLabel('Password', { exact: true }).fill('Writer-test-1');
  await d.getByRole('radio', { name: /^Structure and rows/ }).check();
  await d.getByRole('button', { name: 'Test', exact: true }).click();
  const open = page.getByRole('dialog', { name: 'Open database' });
  await open.getByLabel('Search for a database').fill('sho');
  await expect(open.getByRole('option')).toContainText(['shop']);
  await page.keyboard.press('Enter');
  await expect(d.getByLabel('Database name')).toHaveValue('shop');
  await d.getByRole('button', { name: 'Use this login' }).click();
  await expect(d.getByRole('status')).toContainText('It works');
  await expect(d.getByRole('radio', { name: /^Structure and rows/ })).toBeDisabled();
  await expect(d.getByRole('radio', { name: /^Structure only/ })).toBeChecked();
  await d.getByRole('button', { name: 'Save and connect' }).click();
  await expect(page.locator('nav').getByText('Made by Ritik Pal')).toBeVisible();
  await page.locator('nav').getByRole('button', { name: 'users', exact: true }).click();
  await cell(page, 'Asha').dblclick();
  await page.getByLabel('Edit name').fill('Asha K');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Review' }).click();
  await page.getByRole('button', { name: 'Save to shop-dev' }).click();
  await expect(cell(page, 'Asha K')).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(cell(page, 'Asha K')).toBeHidden();
  await page.getByRole('button', { name: 'shop ▾' }).click();
  await expect(open.getByRole('option', { name: /^shop/ })).toContainText('Open now');
  await open.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(open).toBeHidden();

  // Switching tabs or clicking an open table must not run anything again.
  const count = () => page.evaluate(async () => ((await (window as unknown as { dbStudio: { call(m: string): Promise<{ value: unknown[] }> } }).dbStudio.call('history')).value.length));
  await page.locator('nav').getByRole('button', { name: 'projects', exact: true }).click();
  await expect(cell(page, 'Public API')).toBeVisible();
  const before = await count();
  await page.locator('.tabs').getByRole('button', { name: 'users', exact: true }).click();
  await page.locator('nav').getByRole('button', { name: 'projects', exact: true }).click();
  await expect(cell(page, 'Public API')).toBeVisible();
  await page.waitForTimeout(300);
  expect(await count()).toBe(before);
});

test('an SSH login is typed once and reused', async ({ page, home }) => {
  const fill = async (name: string, type: 'MySQL' | 'Postgres', host: string, port: string) => {
    await page.getByRole('button', { name: /^(Add a|New) connection$/ }).first().click();
    const d = page.getByRole('dialog');
    await d.getByLabel('Name', { exact: true }).fill(name);
    await d.getByRole('radio', { name: type }).click();
    await d.getByLabel('Host', { exact: true }).fill(host);
    await d.getByLabel('Port', { exact: true }).fill(port);
    await d.getByLabel('Database name').fill('shop');
    await d.getByLabel('User', { exact: true }).fill('reader');
    await d.getByLabel('Password', { exact: true }).fill('Reader-test-1');
    if (type === 'Postgres') await d.getByRole('radio', { name: 'Off', exact: true }).first().click();
    await d.getByLabel('Connect through SSH').check();
    return d;
  };
  const users = page.locator('nav').getByRole('button', { name: 'users', exact: true });
  let d = await fill('one', 'MySQL', 'mysql', '3306');
  await d.getByLabel('SSH host').fill('127.0.0.1');
  await d.getByLabel('SSH port').fill('42222');
  await d.getByLabel('SSH user').fill('tunnel');
  const testButton = d.getByRole('button', { name: 'Test', exact: true });
  await testButton.click();
  await expect(d.getByRole('alert')).toHaveText('SSH password is empty.');
  await d.getByLabel('SSH password').fill('wrong');
  await testButton.click();
  await d.getByRole('button', { name: 'Trust this server' }).click();
  await expect(d.getByRole('alert')).toContainText('refused the login');
  await d.getByLabel('SSH password').fill('Tunnel-test-1');
  await testButton.click();
  await expect(d.getByRole('status')).toContainText('SSH and the database both connected');
  await expect(testButton).toBeInViewport({ ratio: 1 });
  expect(readdirSync(home)).not.toContain('connections.json');
  await d.getByRole('button', { name: 'Save and connect' }).click();
  await expect(users).toBeVisible();

  d = await fill('', 'Postgres', 'postgres', '5432');
  await expect(d.getByRole('button', { name: 'tunnel@127.0.0.1' })).toHaveAttribute('aria-pressed', 'true');
  await expect(d.getByLabel('SSH password')).toHaveAttribute('placeholder', 'Saved, same as one');
  await d.getByRole('button', { name: 'Save and connect' }).click();
  await expect(d).toBeHidden();
  await expect(page.getByRole('button', { name: 'shop-dev' })).toBeVisible();
  await expect(users).toBeVisible();

  // The saved password must not follow to another server.
  const r = await page.evaluate(() => (window as unknown as { dbStudio: { call(...a: unknown[]): Promise<{ ok: boolean }> } }).dbStudio.call('saveConnection',
    { name: 'three', type: 'mysql', environment: 'dev', host: 'mysql', port: 3306, database: 'shop', user: 'reader', tls: 'on', claudeAccess: 'off', ssh: { host: 'elsewhere.test', port: 22, user: 'tunnel' } }, { db: 'x' }, { from: 'one' }));
  expect(r.ok).toBe(false);
  expect(readFileSync(join(home, 'connections.json'), 'utf8')).not.toMatch(/-test-1|elsewhere/);
});

test('starts with every connection and connects only to the one you pick', async ({ page }) => {
  const c = { type: 'mysql', host: '127.0.0.1', port: 1, database: 'shop', user: 'reader', tls: 'off', claudeAccess: 'off' };
  await page.evaluate(async (all) => { for (const x of all) await window.dbStudio.call('saveConnection', x, { db: 'x' }, {}); }, [{ ...c, name: 'one', environment: 'dev' }, { ...c, name: 'two', environment: 'prod', type: 'postgres' }]);
  await page.reload();
  const row = (name: string) => page.locator('.conn').filter({ has: page.getByText(name, { exact: true }) });
  const open = page.getByRole('group', { name: 'Open connections' });
  await expect(row('one')).toContainText('Not opened yet');
  await expect(row('two')).toContainText('Postgres, shop');
  await expect(open).toBeHidden();
  await expect(page.locator('nav')).toBeHidden();

  await page.getByLabel('Find a connection').fill('prod');
  await expect(row('one')).toBeHidden();
  await page.keyboard.press('Enter');
  await expect(page.locator('header')).toHaveClass('prod');
  await expect(page.getByRole('alert')).toContainText('Nothing is listening at this address');
  await expect(open.locator('.dot')).toHaveClass('dot off');

  await page.getByRole('button', { name: 'All connections' }).click();
  await expect(row('two')).toContainText('Not connected');
  await expect(page.locator('.conn').first()).toContainText('two');
  await expect(row('one')).toContainText('Not opened yet');
  await page.getByRole('button', { name: 'Settings of one' }).click();
  await expect(page.getByRole('dialog').getByRole('heading')).toContainText('one');
});

test('shows how tables are linked, from names saved earlier', async ({ page, home }) => {
  await page.evaluate(() => window.dbStudio.call('saveConnection', { name: 'one', environment: 'dev', type: 'mysql', host: '127.0.0.1', port: 1, database: 'shop', user: 'reader', tls: 'off', claudeAccess: 'off' }, { db: 'x' }, {}));
  const c = (table: string, name: string, to: string | null = null) => ({ schema: 'shop', table, name, type: 'bigint', primaryKey: name === 'id', toSchema: to && 'shop', toTable: to, toColumn: to && 'id' });
  const names = ['customers', 'orders', 'notes', 'alone'];
  mkdirSync(join(home, 'schemas'), { recursive: true });
  writeFileSync(join(home, 'schemas', `${createHash('sha256').update('one').digest('hex').slice(0, 24)}.json`), JSON.stringify({
    place: JSON.stringify(['mysql', '127.0.0.1', 1, 'shop', 'reader', null]), tables: names.map((name) => ({ schema: 'shop', name, kind: 'table', estimatedRows: 1 })),
    columns: [...names.map((n) => c(n, 'id')), c('orders', 'customer_id', 'customers'), c('notes', 'order_id')],
  }));
  await page.reload();
  await page.getByRole('button', { name: /^one/ }).click();
  await expect(page.locator('nav').getByRole('button', { name: 'orders', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Map', exact: true }).click();
  const map = page.getByRole('dialog');
  const node = (name: string) => map.locator('.canvas').getByRole('button', { name: new RegExp(`^${name}`) });
  await expect(map.locator('.canvas .node')).toHaveCount(3);
  await node('orders').click();
  await expect(map.locator('.here')).toContainText('orders');
  await expect(map).toContainText('Points to 1 table');
  await expect(map).toContainText('3 tables of 4');
  await expect(node('notes')).toHaveClass(/likely/);
  await expect(node('notes')).toHaveAttribute('title', /notes\.order_id → orders\.id\nLikely/);
  await map.getByLabel('Show likely links').uncheck();
  await expect(node('notes')).toBeHidden();
  await map.getByLabel('Show likely links').check();
  await node('customers').click();
  await expect(map.locator('.here')).toContainText('customers');
  const back = map.getByRole('button', { name: 'Back' });
  await back.click();
  await expect(map.locator('.here')).toContainText('orders');
  await back.click();
  await expect(map.locator('.canvas .node')).toHaveCount(3);
  await expect(back).toBeDisabled();
  await map.getByRole('button', { name: 'Zoom in' }).click();
  const placed = await map.locator('.stage').getAttribute('style');
  await node('customers').click();
  await expect(map.locator('.here')).toContainText('customers');
  await page.keyboard.press('Meta+[');
  await expect(map.locator('.canvas .node')).toHaveCount(3);
  expect(await map.locator('.stage').getAttribute('style')).toBe(placed);
  await expect(map.locator('.canvas .node')).toHaveCount(3);
  await node('notes').click();
  await expect(map.locator('.here')).toContainText('notes');
  await map.getByLabel('Find a table on the map').fill('alo');
  await page.keyboard.press('Enter');
  await expect(map).toContainText('No table points to it');
  await back.click();
  await node('orders').click();
  await page.keyboard.press('Escape');
  await expect(map).toBeHidden();
  await page.getByRole('button', { name: 'Map', exact: true }).click();
  await map.getByLabel('Find a table on the map').fill('alo');
  await page.keyboard.press('Enter');
  await map.getByRole('button', { name: 'Open rows' }).click();
  await expect(map).toBeHidden();
  await expect(page.locator('.tab.on')).toContainText('alone');
});

test('shows a whole row in a panel that can be resized and searched', async ({ page }) => {
  await connect(page, 'mysql', { write: true });
  await page.getByRole('button', { name: 'New query', exact: true }).first().click();
  const uuid = 'aae1a525-9e9b-4e1d-84c5-dfc1a3376d5e';
  await write(page, `SELECT '${uuid}' AS id, 'running' AS status, NULL AS ended_at, '' AS remark, 7 AS priority, 'web' AS kind, 1 AS max_origin_concurrent_sessions, '{"region":"eastus2","big":12345678901234567890}' AS config`);
  await page.keyboard.press('Meta+Enter');
  await cell(page, uuid).click();
  const panel = page.getByLabel('Selected row');
  await expect(panel.getByRole('group', { name: 'config' })).toHaveText('{\n  "region": "eastus2",\n  "big": 12345678901234567890\n}');
  // No value and no name is cut off, even in the narrow panel.
  expect(await panel.locator('.name, textarea').evaluateAll((all) => all.filter((e) => e.scrollWidth > e.clientWidth || e.scrollHeight > e.clientHeight + 1).map((e) => e.textContent))).toEqual([]);

  const width = async () => Math.round((await panel.boundingBox())!.width);
  const first = await width();
  const grip = panel.getByRole('separator');
  const b = (await grip.boundingBox())!;
  await page.mouse.move(b.x + 4, b.y + 200);
  await page.mouse.down();
  await page.mouse.move(b.x - 196, b.y + 200, { steps: 4 });
  await page.mouse.up();
  expect(await width()).toBe(first + 200);
  await page.mouse.move(b.x - 196, b.y + 200);
  await page.mouse.down();
  await page.mouse.move(5, b.y + 200, { steps: 4 });
  await page.mouse.up();
  expect((await grid(page).boundingBox())!.width).toBeGreaterThan(330);
  await grip.dblclick();
  expect(await width()).toBe(first);
  await panel.getByRole('button', { name: 'Make the panel wide' }).click();
  const wide = await width();
  expect(wide).toBeGreaterThan(first + 200);
  await panel.getByRole('button', { name: 'Close details' }).click();
  await cell(page, uuid).click();
  expect(await width()).toBe(wide);

  await panel.getByLabel('Find a field').fill('eastus');
  await expect(panel.locator('.fields > div')).toHaveCount(1);
  await panel.getByLabel('Find a field').fill('');
  await panel.getByRole('button', { name: 'Hide empty' }).click();
  await expect(panel.locator('.fields > div')).toHaveCount(6);
  await panel.getByRole('button', { name: 'Show 2 empty' }).click();
  await expect(panel.locator('.fields > div')).toHaveCount(8);
});

test('opens a fresh tab for writing SQL and offers earlier queries', async ({ page }) => {
  await connect(page, 'mysql');
  const add = page.locator('.tabs').getByRole('button', { name: 'New query', exact: true });
  await add.click();
  await expect(page.locator('.tab.on')).toContainText('Query 1');
  // Ready to type, with no click into the editor.
  await expect(page.getByLabel('SQL query')).toBeFocused();
  await page.keyboard.insertText('SELECT name, 5 AS n FROM projects');
  expect((await page.locator('.editor').boundingBox())!.height).toBeGreaterThan(300);
  await page.keyboard.press('Meta+Enter');
  await expect(cell(page, 'Mobile app')).toBeVisible();
  await expect(grid(page).locator('.nr').nth(1)).toHaveText('1');
  await add.click();
  await expect(page.locator('.tab.on')).toContainText('Query 2');
  await expect(grid(page)).toBeHidden();
  await page.keyboard.insertText('SELECT 1');
  await page.getByRole('group', { name: 'Start from an earlier query' }).getByRole('button', { name: /5 AS n/ }).click();
  // What was typed stays.
  await expect(page.getByLabel('SQL query')).toContainText('SELECT 1');
  await expect(page.getByLabel('SQL query')).toContainText('5 AS n');
});
