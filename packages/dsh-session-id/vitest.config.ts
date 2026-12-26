import { defineConfig } from 'vitest/config'
import { DSH_DYNAMIC_CLIENT_ALIASES } from '../../shared/vitest-client-aliases.ts'

export default defineConfig({
  resolve: {
    alias: DSH_DYNAMIC_CLIENT_ALIASES,
  },
  test: {
    include: ['tests/**/*.{spec,test}.{ts,tsx}'],
    pool: 'forks',
    setupFiles: ['../../shared/vitest.setup.ts'],
    maxWorkers: process.env.CI ? 2 : 4,
    testTimeout: 30_000,
    // Keep SDK browser bundles and their CSS imports vite-transformed.
    server: {
      deps: {
        inline: [/@deepseek-ai\//],
      },
    },
  },
})