import type { Branch, Head, WorkingTreeStatus, Worktree } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoState } from '@renderer/state/repoStore'

const checkoutApi = vi.fn(async () => undefined)
const confirmMock = vi.fn(async () => false)
const promptMock = vi.fn(async () => null)

vi.mock('@renderer/api/client', () => ({
  api: {
    git: {
      checkout: checkoutApi,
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
  isOverwriteError: () => false,
  offerAutostash: vi.fn(),
  reportError: vi.fn(),
  reportStashConflicts: vi.fn(),
  restoreSnapshot: vi.fn(),
  runOperation: vi.fn(async () => true),
  runTracked: vi.fn(),
  snapshotRefs: vi.fn(),
}))

vi.mock('@renderer/state/uiStore', () => ({
  notifyDone: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@renderer/ui/confirm', () => ({ confirm: confirmMock }))
vi.mock('@renderer/ui/prompt', () => ({ prompt: promptMock }))
vi.mock('@renderer/ui/BranchCard', () => ({ branchDeleteBody: vi.fn() }))

const { checkout } = await import('@renderer/state/actions/branch')

const sha = '1'.repeat(40)

function makeBranch(name: string, options: { isLocal?: boolean; isCurrent?: boolean } = {}): Branch {
  const isLocal = options.isLocal ?? true
  return {
    name,
    shortName: name.replace(/^origin\//, ''),
    sha,
    isLocal,
    isRemote: !isLocal,
    isCurrent: options.isCurrent ?? false,
    ahead: 0,
    behind: 0,
    gone: false,
  }
}

function makeStatus(head: Head): WorkingTreeStatus {
  return { head, files: [], clean: true, stagedCount: 0, unstagedCount: 0, untrackedCount: 0, conflictCount: 0 }
}

function makeStore(branches: Branch[]): { store: StoreApi<RepoState>; state: RepoState } {
  const state = {
    path: '/repo',
    branches,
    worktrees: [{ path: '/repo', name: 'repo', branch: 'main', sha, isMain: true, isBare: false, locked: false, prunable: false }] as Worktree[],
    status: makeStatus({ type: 'branch', name: 'main', sha }),
    operation: null,
    refresh: vi.fn(async () => undefined),
    pushUndo: vi.fn(),
  } as unknown as RepoState
  return { store: { getState: () => state } as StoreApi<RepoState>, state }
}

describe('repro: checkout origin/develop from the UI', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('passes createLocal to the API for a remote branch without a local counterpart', async () => {
    const { store } = makeStore([
      makeBranch('main', { isCurrent: true }),
      makeBranch('origin/main', { isLocal: false }),
      makeBranch('origin/develop', { isLocal: false }),
    ])

    await expect(checkout(store, 'origin/develop', { createLocal: true })).resolves.toBe(true)
    console.log('checkoutApi calls:', JSON.stringify(checkoutApi.mock.calls))
    expect(checkoutApi).toHaveBeenCalledWith('/repo', { ref: 'origin/develop', createLocal: true })
  })

  it('checks out the local branch when a remote branch has a local counterpart', async () => {
    const { store } = makeStore([
      makeBranch('main', { isCurrent: true }),
      makeBranch('feature', { isCurrent: false }),
      makeBranch('origin/feature', { isLocal: false }),
      makeBranch('origin/develop', { isLocal: false }),
    ])

    await expect(checkout(store, 'origin/feature', { createLocal: true })).resolves.toBe(true)
    console.log('checkoutApi calls:', JSON.stringify(checkoutApi.mock.calls))
  })
})
