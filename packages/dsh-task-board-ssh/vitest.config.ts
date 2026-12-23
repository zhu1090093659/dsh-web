import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts'],
    // Core specs need Node and real sh processes.
    environment: 'node',
    pool: 'forks',
    maxWorkers: 4,
    testTimeout: 30_000,
  },
})
