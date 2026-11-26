import { defineConfig } from 'vitest/config'

// End-to-end tests drive the built app through Electron, one at a time.
export default defineConfig({
  test: {
    include: ['tests/**/*.e2e.ts'],
    environment: 'node',
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    env: {
      OPENGIT_MOCK_KEYCHAIN: '1',
      GCM_INTERACTIVE: 'never',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
    },
  },
})
