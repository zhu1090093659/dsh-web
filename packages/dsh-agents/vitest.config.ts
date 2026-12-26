import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.{spec,test}.{ts,tsx}'],
    pool: 'forks',
    setupFiles: ['../../shared/vitest.setup.ts'],
    maxWorkers: process.env.CI ? 2 : 4,
    testTimeout: 30_000,
    // Keep SDK browser bundles vite-transformed because they include CSS imports.
    server: {
      deps: {
        inline: [/@deepseek-ai\//],
      },
    },
  },
})
