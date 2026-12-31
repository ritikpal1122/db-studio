// Takes the pictures in docs/images from the demo database. Run it with: npm run screenshots
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron } from '@playwright/test';

const out = process.argv[2] ?? join(import.meta.dirname, '../../docs/images');
mkdirSync(out, { recursive: true });

async function shoot(theme) {
  const home = mkdtempSync(join(tmpdir(), 'db-studio-shots-'));
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
  const app = await _electron.launch({ args: [import.meta.dirname, `--user-data-dir=${join(home, 'chrome')}`], env: { ...env, DB_STUDIO_HOME: home, DB_STUDIO_MEMORY_SECRETS: '1', DB_STUDIO_HIDDEN: '1' } });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(8000);
    const picture = async (name) => { await page.waitForTimeout(250); await page.screenshot({ path: join(out, `${name}-${theme}.png`) }); };
    const button = (name) => page.getByRole('button', { name, exact: true });
    const table = (name) => page.locator('nav').getByRole('button', { name, exact: true });
    const dialog = page.getByRole('dialog');
    await button('Add a connection').waitFor(); // the app saves its own theme as it starts
    await page.evaluate((t) => localStorage.setItem('theme', JSON.stringify(t)), theme);
    await page.reload();
    await button('Add a connection').waitFor();
    await picture('welcome');
    await button('Add a connection').click();
    await dialog.waitFor();
    await picture('connection');
    await page.evaluate(async () => {
      const c = { name: 'shop-dev', type: 'mysql', environment: 'dev', host: '127.0.0.1', port: 43307, database: 'shop', user: 'demo', tls: 'on', claudeAccess: 'structure', sharedLogin: true };
      const pw = { db: 'demo', write: '', ssh: '' };
      await window.dbStudio.call('saveConnection', c, pw, {});
      await window.dbStudio.call('saveConnection', { ...c, name: 'shop-stage', environment: 'stage' }, pw, {});
    });
    await page.reload();
    await button('Add a connection').waitFor();
    await picture('connections');
    await page.getByRole('button', { name: /^shop-dev/ }).click();
    await table('orders').waitFor();
    await picture('start');
    await table('orders').click();
    await page.getByRole('gridcell').first().waitFor();
    await page.waitForTimeout(500);
    await picture('table');
    const column = page.getByLabel('Filter by a column');
    await column.selectOption('status');
    await page.getByLabel('Value').fill('delivered');
    await column.selectOption('total');
    await page.getByLabel('Condition').last().selectOption('over');
    await page.getByLabel('Value').last().fill('400');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(500);
    await picture('filter');
    await button('Clear filter').click();
    await page.getByRole('gridcell', { name: 'pending' }).first().waitFor();
    await page.getByRole('row').nth(4).click({ position: { x: 20, y: 10 } });
    await picture('row');
    await button('Find this ID').click();
    await dialog.getByText(/^Found in/).waitFor();
    await picture('find-id');
    await page.keyboard.press('Escape');
    await button('Map').click();
    await dialog.locator('.node').first().waitFor();
    await picture('map');
    await page.keyboard.press('Escape');
    await page.locator('.tabs').getByRole('button', { name: 'New query', exact: true }).first().click();
    await page.getByLabel('SQL query').click();
    await page.keyboard.insertText("UPDATE products SET price = price * 0.9 WHERE category = 'Kitchen'");
    await button('Run').click();
    await dialog.waitFor();
    await picture('preview');
    await button('Go back').click();
    await page.getByLabel('SQL query').click();
    await page.keyboard.press('Meta+A');
    await page.keyboard.insertText('SELECT c.city, COUNT(*) AS orders, SUM(o.total) AS revenue\nFROM orders o JOIN customers c ON c.id = o.customer_id\nGROUP BY c.city ORDER BY revenue DESC');
    await button('Run').click();
    await page.getByRole('gridcell', { name: 'Pune' }).waitFor();
    await picture('query');
  } finally {
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
await Promise.all(['dark', 'light'].map(shoot));
