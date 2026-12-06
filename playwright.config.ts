import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: '**/*.e2e.ts',
  timeout: 60_000,
  // One scratch DSH instance per run.
  workers: 1,
  reporter: [['list']],
  use: {
    headless: true,
  },
})
