import { beforeEach, describe, expect, it, vi } from 'vitest'

const toasts = vi.hoisted(() => [] as unknown[][])
vi.mock('@renderer/state/uiStore', () => ({ toast: (...args: unknown[]) => toasts.push(args) }))
vi.mock('@renderer/ui/confirm', () => ({ confirm: async () => false }))
vi.mock('@renderer/api/client', async () => {
  class ApiError extends Error {
    constructor(
      message: string,
      readonly kind: string,
      readonly details: unknown,
    ) {
      super(message)
    }
  }
  return {
    ApiError,
    api: {},
    errorMessage: (error: Error) => error.message.replace(/^(fatal|error):\s*/i, '').trim(),
  }
})

const { ApiError } = (await import('@renderer/api/client')) as unknown as {
  ApiError: new (message: string, kind: string, details: unknown) => Error
}
const { reportError } = await import('@renderer/state/run')

beforeEach(() => {
  toasts.length = 0
})

describe('reportError', () => {
  it("says why when git's reason is a single line, the same as the error's message", () => {
    const stderr = "fatal: 'feature' is already used by worktree at '/tmp/repo.worktrees/feature'\n"
    reportError(new ApiError(stderr.trim(), 'GitError', { stderr, stdout: '' }), 'Checkout feature')
    expect(toasts).toEqual([['error', 'Checkout feature failed', "'feature' is already used by worktree at '/tmp/repo.worktrees/feature'"]])
  })

  it('gives the reason the app knows for a refused sign-in in place of the general advice', () => {
    const stderr = "remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/ada/demo.git/'\n"
    reportError(new ApiError(stderr.trim(), 'AuthError', { stderr, stdout: '', hint: 'Sign in again in Preferences › GitHub.' }), 'Push')
    expect(toasts).toEqual([['error', 'Push failed: Git could not sign in to the remote', `Sign in again in Preferences › GitHub.\n\n${stderr.trim()}`]])
    toasts.length = 0
    reportError(new ApiError(stderr.trim(), 'AuthError', { stderr, stdout: '' }), 'Push')
    expect(toasts[0][2]).toMatch(/^Check your credentials, or the SSH key Git uses\./)
  })

  it("shows git's output when it says more than the message", () => {
    reportError(new ApiError('Could not push', 'GitError', { stderr: 'error: failed to push some refs\nhint: pull first' }), 'Push')
    expect(toasts).toEqual([['error', 'Push failed', 'error: failed to push some refs\nhint: pull first']])
  })
})
