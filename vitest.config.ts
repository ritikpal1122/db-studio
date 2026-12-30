import { defineConfig } from 'vitest/config';
// Tests use the engine's source, so there is only one copy of its classes.
const resolve = { alias: { '@db-studio/engine': new URL('./packages/engine/src/index.ts', import.meta.url).pathname } };

export default defineConfig({
  test: {
    projects: [
      { resolve, test: { name: 'unit', include: ['packages/*/test/**/*.test.ts'], exclude: ['**/*.db.test.ts'] } },
      { resolve, test: { name: 'db', include: ['packages/*/test/**/*.db.test.ts'], testTimeout: 60_000, hookTimeout: 120_000, fileParallelism: false } },
    ],
  },
});
