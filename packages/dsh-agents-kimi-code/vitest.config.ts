import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.{spec,test}.{ts,tsx}'],
    pool: 'forks',
    // Keep SDK browser bundles vite-transformed because they include CSS imports.
    server: {
      deps: {
        inline: [/@deepseek-ai\//],
      },
    },
  },
})
