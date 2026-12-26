import { defineConfig } from 'vitest/config'
import { DSH_DYNAMIC_CLIENT_ALIASES } from '../../shared/vitest-client-aliases.ts'

/**
 * Client tests need jsdom while Host tests must stay on Node. Inline the
 * @deepseek-ai browser bundles because their CSS imports fail when Node
 * externalizes them.
 */
export default defineConfig({
  resolve: {
    alias: DSH_DYNAMIC_CLIENT_ALIASES,
  },
  // Published SDK packages omit sourcemaps, so ignore their references during transform.
  server: {
    sourcemapIgnoreList: () => true,
  },
  test: {
    include: ['tests/**/*.{test,spec}.{ts,tsx}'],
    environment: 'node',
    environmentMatchGlobs: [['tests/client/**', 'jsdom']],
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
