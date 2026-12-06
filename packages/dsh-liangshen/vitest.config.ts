import { defineConfig } from 'vitest/config'

export default defineConfig({
  // SDK sourcemaps are unpublished; skip them during transform.
  server: {
    sourcemapIgnoreList: () => true,
  },
  test: {
    include: ['src/**/*.{test,spec}.{ts,tsx}', 'tests/**/*.{test,spec}.{ts,tsx}'],
    pool: 'forks',
    // SDK browser bundles include CSS; keep them Vite-transformed.
    server: {
      deps: {
        inline: [/@deepseek-ai\//],
      },
    },
  },
})
