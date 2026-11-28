import { defineConfig } from 'vitest/config'
import { DSH_DYNAMIC_CLIENT_ALIASES } from '../../shared/vitest-client-aliases.ts'

export default defineConfig({
  resolve: {
    alias: DSH_DYNAMIC_CLIENT_ALIASES,
  },
  test: {
    include: ['tests/**/*.{spec,test}.{ts,tsx}'],
    pool: 'forks',
    // @deepseek-ai SDK packages ship browser bundles (CSS imports included);
    // keep them vite-transformed instead of node-externalized.
    server: {
      deps: {
        inline: [/@deepseek-ai\//],
      },
    },
  },
})