import { defineConfig } from 'vitest/config'

export default defineConfig({
    // npm SDK packages reference unpublished sourcemaps; do not load them during transform.
  server: {
    sourcemapIgnoreList: () => true,
  },
  test: {
    include: ['tests/**/*.{spec,test}.{ts,tsx}'],
    pool: 'forks',
    setupFiles: ['./vitest.setup.ts'],
    maxWorkers: process.env.CI ? 2 : 4,
    testTimeout: 30_000,
        // SDK browser bundles include CSS imports, so keep them vite-transformed.
    server: {
      deps: {
        inline: [/@deepseek-ai\//],
      },
    },
  },
})
