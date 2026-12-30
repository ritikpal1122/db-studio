import { rmSync } from 'node:fs';
import { build as bundle } from 'esbuild';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const here = new URL('.', import.meta.url).pathname;
rmSync(`${here}dist`, { recursive: true, force: true });
// The database drivers' optional native parts are left out; each has a JavaScript fallback.
const node = { bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'pg-native', 'cpu-features', '*.node'], logLevel: 'error' };
await Promise.all([
  bundle({ ...node, entryPoints: [`${here}src/main/main.ts`], outfile: `${here}dist/main.cjs` }),
  bundle({ ...node, entryPoints: [`${here}src/main/preload.ts`], outfile: `${here}dist/preload.cjs` }),
  build({ root: `${here}src/renderer`, base: './', plugins: [react()], logLevel: 'error', build: { outDir: `${here}dist/renderer`, chunkSizeWarningLimit: 2000 } }),
]);
