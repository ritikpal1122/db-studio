import { defineConfig } from '@playwright/test';
export default defineConfig({ testDir: 'test', testMatch: '*.app.ts', timeout: 60_000, workers: 3, fullyParallel: true, reporter: 'list', outputDir: 'test-results' });
