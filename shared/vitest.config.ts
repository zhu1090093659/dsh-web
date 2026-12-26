import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Published SDK sourcemaps are absent, so ignore every sourcemap reference during transform.
  server: {
    sourcemapIgnoreList: () => true,
  },
  test: {
    include: ['tests/**/*.spec.{ts,tsx}'],
    pool: 'forks',
    environment: 'jsdom',
    setupFiles: ['./vitest.setup.ts'],
    maxWorkers: process.env.CI ? 2 : 4,
    testTimeout: 30_000,
    // SDK browser bundles include CSS imports and must stay Vite-transformed.
    server: {
      deps: {
        inline: [/@deepseek-ai\//],
      },
    },
  },
})