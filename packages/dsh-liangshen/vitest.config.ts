import { defineConfig } from 'vitest/config'

export default defineConfig({
  // SDK sourcemaps are unpublished; skip them during transform.
  server: {
    sourcemapIgnoreList: () => true,
  },
  test: {
    include: ['src/**/*.{test,spec}.{ts,tsx}', 'tests/**/*.{test,spec}.{ts,tsx}'],
    pool: 'forks',
    setupFiles: ['../../shared/vitest.setup.ts'],
    maxWorkers: process.env.CI ? 2 : 4,
    testTimeout: 30_000,
    // SDK browser bundles include CSS; keep them Vite-transformed.
    server: {
      deps: {
        inline: [/@deepseek-ai\//],
      },
    },
  },
})
