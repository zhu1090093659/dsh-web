import { defineConfig } from 'vitest/config'
import { DSH_DYNAMIC_CLIENT_ALIASES } from '../../shared/vitest-client-aliases.ts'
import { sessionParserSourcePlugin } from './session-parser-source-plugin.mjs'

export default defineConfig({
  plugins: [sessionParserSourcePlugin()],
  resolve: {
    alias: DSH_DYNAMIC_CLIENT_ALIASES,
  },
  // Published SDK sourcemaps are absent, so do not load them during transform.
  server: {
    sourcemapIgnoreList: () => true,
  },
  test: {
    include: ['tests/**/*.{spec,test}.{ts,tsx}'],
    pool: 'forks',
    setupFiles: ['../../shared/vitest.setup.ts'],
    maxWorkers: process.env.CI ? 2 : 4,
    testTimeout: 30_000,
    // SDK browser bundles include CSS and must stay vite-transformed.
    server: {
      deps: {
        inline: [/@deepseek-ai\//],
      },
    },
  },
})
