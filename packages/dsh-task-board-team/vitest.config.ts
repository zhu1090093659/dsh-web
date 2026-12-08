import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Published SDK sourcemaps are absent; ignore missing-map warnings during transforms.
  server: {
    sourcemapIgnoreList: () => true,
  },
  test: {
    include: ['tests/**/*.{spec,test}.{ts,tsx}'],
    pool: 'forks',
    environment: 'node',
    testTimeout: 20_000,
    server: {
      deps: {
        // Keep SDK browser bundles and board sources Vite-transformed instead of Node-externalized.
        inline: [/@deepseek-ai\//, /dsh-task-board\/src\//],
      },
    },
  },
})
