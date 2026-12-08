import { defineConfig } from 'vitest/config'

// End-to-end tests drive the built app through Electron with bounded file parallelism.
export default defineConfig({
  test: {
    include: ['tests/**/*.e2e.ts'],
    environment: 'node',
    testTimeout: 45_000,
    hookTimeout: 45_000,
    expect: {
      poll: { timeout: 10_000 },
    },
    fileParallelism: true,
    maxWorkers: Number(process.env.OPENGIT_E2E_WORKERS) || 2,
    env: {
      OPENGIT_MOCK_KEYCHAIN: '1',
      GCM_INTERACTIVE: 'never',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
    },
  },
})
