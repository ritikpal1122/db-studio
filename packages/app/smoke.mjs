// Opens a packaged DB Studio.app and checks that its first screen shows: node packages/app/smoke.mjs "<path to DB Studio.app>"
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from '@playwright/test';

const home = mkdtempSync(join(tmpdir(), 'db-studio-smoke-'));
const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
const app = await _electron.launch({ executablePath: join(resolve(process.argv[2]), 'Contents/MacOS/DB Studio'), args: [`--user-data-dir=${join(home, 'chrome')}`], env: { ...env, DB_STUDIO_HOME: home, DB_STUDIO_MEMORY_SECRETS: '1', DB_STUDIO_HIDDEN: '1' }, timeout: 120_000 });
const page = await app.firstWindow();
await page.getByText('Connect your first database').waitFor();
console.log(await app.evaluate(({ app }) => `DB Studio ${app.getVersion()} opens on ${process.arch}`));
await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
// The app opened, which is all this checks. Its last helper may still be writing here, and a leftover temporary folder is no failure.
try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { console.log(`Left ${home} behind: ${e.code}`); }
process.exit(0);
