// Makes DB Studio.app. Everything is already bundled into dist, so nothing else goes in.
// With --release it makes one for each kind of Mac, zipped.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { packager } from '@electron/packager';

const here = new URL('.', import.meta.url).pathname;
const root = join(here, '../..');
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const release = process.argv.includes('--release');
const { name, productName, version, devDependencies } = json(`${here}package.json`);
const electronVersion = json(`${root}/node_modules/electron/package.json`).version;

/** The licences of everything that is bundled into the app, which has to come with it. */
function licences() {
  const tools = /^(@types\/|@playwright\/|@electron\/|@vitejs\/|(electron|esbuild|vite)$)/;
  const found = new Map();
  const find = (from, dep) => { for (let d = from; ; d = dirname(d)) { const at = join(d, 'node_modules', dep); if (existsSync(join(at, 'package.json'))) return at; if (d === root || d === dirname(d)) return null; } };
  const visit = (from, dep) => {
    const at = find(from, dep);
    if (!at || found.has(at)) return;
    const p = json(join(at, 'package.json'));
    const file = readdirSync(at).find((f) => /^(licen[cs]e|copying)/i.test(f));
    found.set(at, `${p.name} ${p.version} (${typeof p.license === 'string' ? p.license : 'see below'})\n\n${file ? readFileSync(join(at, file), 'utf8').trim() : `Its package has no licence file. See ${p.homepage ?? p.name}`}`);
    for (const next of Object.keys(p.dependencies ?? {})) visit(at, next);
  };
  for (const dep of Object.keys(json(`${root}/packages/engine/package.json`).dependencies)) visit(`${root}/packages/engine`, dep);
  for (const dep of Object.keys(devDependencies).filter((d) => !tools.test(d))) visit(here.replace(/\/$/, ''), dep);
  return [...found.values()].sort().join(`\n\n${'-'.repeat(70)}\n\n`) + '\n';
}

const dir = mkdtempSync(join(tmpdir(), 'db-studio-app-'));
cpSync(`${here}dist`, join(dir, 'dist'), { recursive: true });
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, productName, version, main: 'dist/main.cjs' }));
const outs = await packager({ dir, out: `${here}out`, name: productName, electronVersion, overwrite: true, prune: false, asar: true, appBundleId: 'local.db-studio', icon: `${here}icon.icns`, quiet: true, ...(release ? { platform: 'darwin', arch: ['arm64', 'x64'] } : {}) });
rmSync(dir, { recursive: true, force: true });
const text = licences();
for (const out of outs) {
  const app = join(out, `${productName}.app`);
  const resources = join(app, 'Contents/Resources');
  cpSync(join(root, 'LICENSE'), join(resources, 'LICENSE.txt'));
  cpSync(join(out, 'LICENSE'), join(resources, 'LICENSE.electron.txt'));
  cpSync(join(out, 'LICENSES.chromium.html'), join(resources, 'LICENSES.chromium.html'));
  writeFileSync(join(resources, 'LICENSES.packages.txt'), text);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'ignore' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app]);
  if (!release) { console.log(app); continue; }
  const zip = `${here}out/DB-Studio-${version}-${out.endsWith('arm64') ? 'apple-silicon' : 'intel'}.zip`;
  rmSync(zip, { force: true });
  execFileSync('ditto', ['-c', '-k', '--keepParent', app, zip]);
  console.log(zip);
}
