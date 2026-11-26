import { defineConfig } from 'vitest/config'

// End-to-end tests drive the built app through Electron, one at a time.
export default defineConfig({
  test: {
    include: ['tests/**/*.e2e.ts'],
    environment: 'node',
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
})
