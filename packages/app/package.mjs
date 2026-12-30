// Makes DB Studio.app. Everything is already bundled into dist, so nothing else goes in.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packager } from '@electron/packager';

const here = new URL('.', import.meta.url).pathname;
const { name, productName, version } = JSON.parse(readFileSync(`${here}package.json`, 'utf8'));
const electronVersion = JSON.parse(readFileSync(`${here}../../node_modules/electron/package.json`, 'utf8')).version;
const dir = mkdtempSync(join(tmpdir(), 'db-studio-app-'));
cpSync(`${here}dist`, join(dir, 'dist'), { recursive: true });
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, productName, version, main: 'dist/main.cjs' }));
const [out] = await packager({ dir, out: `${here}out`, name: productName, electronVersion, overwrite: true, prune: false, asar: true, appBundleId: 'local.db-studio', quiet: true });
rmSync(dir, { recursive: true, force: true });
const app = join(out, `${productName}.app`);
execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'ignore' });
console.log(app);
