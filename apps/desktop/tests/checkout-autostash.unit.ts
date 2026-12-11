import type { Branch, CheckoutResult, Head, WorkingTreeStatus, Worktree } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoState } from '@renderer/state/repoStore'

const checkoutApi = vi.fn<(...args: unknown[]) => Promise<CheckoutResult>>()
const promptMock = vi.fn<(...args: unknown[]) => Promise<'autostash' | 'force' | null>>()
const reportStashConflictsMock = vi.fn()
const toastMock = vi.fn()

vi.mock('@renderer/api/client', () => ({
  api: {
    git: {
      checkout: (...args: unknown[]) => checkoutApi(...args),
    },
  },
  errorMessage: (error: Error) => error.message,
}))

vi.mock('@renderer/state/appStore', () => ({
  useApp: { getState: () => ({ openRepo: vi.fn(async () => null) }) },
  liveSessionsOf: () => [],
}))

vi.mock('@renderer/state/run', () => ({
  headRef: (head: { type: string; name?: string; sha?: string }) => (head.type === 'branch' ? head.name : head.sha ?? ''),
  isOverwriteError: (error: unknown) => /would be overwritten|CheckoutConflictError/.test(String(error)),
  offerAutostash: vi.fn(),
  reportError: vi.fn(),
  reportStashConflicts: (...args: unknown[]) => reportStashConflictsMock(...args),
  restoreSnapshot: vi.fn(),
  runOperation: async (store: StoreApi<RepoState>, _title: string, operation: () => Promise<void>) => {
    await operation()
    await store.getState().refresh('refs')
    return true
  },
  runTracked: vi.fn(),
  snapshotRefs: vi.fn(),
}))

vi.mock('@renderer/state/uiStore', () => ({
  notifyDone: vi.fn(),
  toast: (...args: unknown[]) => toastMock(...args),
}))

vi.mock('@renderer/ui/confirm', () => ({ confirm: vi.fn(async () => false) }))
vi.mock('@renderer/ui/prompt', () => ({ prompt: (...args: unknown[]) => promptMock(...args) }))
vi.mock('@renderer/ui/BranchCard', () => ({ branchDeleteBody: vi.fn() }))

const { checkout } = await import('@renderer/state/actions/branch')

const sha = '1'.repeat(40)

function makeBranch(name: string, options: { isCurrent?: boolean } = {}): Branch {
  return {
    name,
    shortName: name,
    sha,
    isLocal: true,
    isRemote: false,
    isCurrent: options.isCurrent ?? false,
    ahead: 0,
    behind: 0,
    gone: false,
  }
}

function makeStatus(head: Head): WorkingTreeStatus {
  return { head, files: [], clean: true, stagedCount: 0, unstagedCount: 0, untrackedCount: 0, conflictCount: 0 }
}

function makeStore(): StoreApi<RepoState> {
  const state = {
    path: '/repo',
    branches: [makeBranch('main', { isCurrent: true }), makeBranch('feature')],
    worktrees: [{ path: '/repo', name: 'repo', branch: 'main', sha, isMain: true, isBare: false, locked: false, prunable: false }] as Worktree[],
    status: makeStatus({ type: 'branch', name: 'main', sha }),
    operation: null,
    refresh: vi.fn(async () => undefined),
    pushUndo: vi.fn(),
  } as unknown as RepoState
  return { getState: () => state } as StoreApi<RepoState>
}

describe('checkout autostash reporting', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    promptMock.mockResolvedValue('autostash')
  })

  it('reports stash conflicts when reapplying the autostash produces conflicted files', async () => {
    checkoutApi
      .mockRejectedValueOnce(new Error('CheckoutConflictError: would be overwritten'))
      .mockResolvedValueOnce({ type: 'branch', name: 'feature', sha, stashKept: true, stashConflicts: ['a.txt'] })

    await expect(checkout(makeStore(), 'feature')).resolves.toBe(true)
    expect(reportStashConflictsMock).toHaveBeenCalledWith({ conflicted: ['a.txt'], stashConflicts: true }, 'checkout')
    expect(toastMock).not.toHaveBeenCalled()
  })

  it('warns with a toast when the autostash is kept without merge conflicts (e.g. untracked collision)', async () => {
    checkoutApi
      .mockRejectedValueOnce(new Error('CheckoutConflictError: would be overwritten'))
      .mockResolvedValueOnce({ type: 'branch', name: 'feature', sha, stashKept: true })

    await expect(checkout(makeStore(), 'feature')).resolves.toBe(true)
    expect(reportStashConflictsMock).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenCalledWith(
      'warning',
      'Your saved changes need attention',
      expect.stringContaining('kept in the stash'),
    )
  })

  it('does not warn when the autostash re-applies cleanly', async () => {
    checkoutApi
      .mockRejectedValueOnce(new Error('CheckoutConflictError: would be overwritten'))
      .mockResolvedValueOnce({ type: 'branch', name: 'feature', sha })

    await expect(checkout(makeStore(), 'feature')).resolves.toBe(true)
    expect(reportStashConflictsMock).not.toHaveBeenCalled()
    expect(toastMock).not.toHaveBeenCalled()
  })
})
