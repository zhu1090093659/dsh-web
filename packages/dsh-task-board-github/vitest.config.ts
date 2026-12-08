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
        // SDK browser bundles include CSS imports, so keep them vite-transformed.
    server: {
      deps: {
        inline: [/@deepseek-ai\//],
      },
    },
  },
})
