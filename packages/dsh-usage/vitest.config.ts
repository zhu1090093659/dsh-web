import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [tsconfigPaths({
    projects: [
      './tsconfig.vitest.json',
    ],
  })],
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    pool: 'forks',
    environment: 'jsdom',
    setupFiles: ['../../shared/vitest.setup.ts'],
    maxWorkers: process.env.CI ? 2 : 4,
    testTimeout: 30_000,

    server: {
      deps: {
        inline: [/@deepseek-ai\//],
      },
    },
  },
})
