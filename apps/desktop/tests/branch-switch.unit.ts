import type { Branch, Head, WorkingTreeStatus, Worktree } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoState } from '@renderer/state/repoStore'

const checkoutApi = vi.fn(async () => undefined)
const openRepo = vi.fn(async () => null)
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
  useApp: {
    getState: () => ({ openRepo }),
  },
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

const { switchToBranch } = await import('@renderer/state/actions/branch')

const sha = (digit: string) => digit.repeat(40)

function makeBranch(name: string, options: { isLocal?: boolean; isCurrent?: boolean; sha?: string } = {}): Branch {
  const isLocal = options.isLocal ?? true
  return {
    name,
    shortName: name.replace(/^origin\//, ''),
    sha: options.sha ?? sha('1'),
    isLocal,
    isRemote: !isLocal,
    isCurrent: options.isCurrent ?? false,
    ahead: 0,
    behind: 0,
    gone: false,
  }
}

function makeWorktree(path: string, branch: string, isMain = false): Worktree {
  return {
    path,
    name: path.split('/').pop() ?? path,
    branch,
    sha: sha('1'),
    isMain,
    isBare: false,
    locked: false,
    prunable: false,
  }
}

function makeStatus(head: Head): WorkingTreeStatus {
  return {
    head,
    files: [],
    clean: true,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictCount: 0,
  }
}

function makeStore(overrides: Partial<RepoState> = {}) {
  const state = {
    path: '/repo',
    branches: [makeBranch('main', { isCurrent: true }), makeBranch('topic')],
    worktrees: [makeWorktree('/repo', 'main', true)],
    status: makeStatus({ type: 'branch', name: 'main', sha: sha('1') }),
    operation: null,
    refresh: vi.fn(async () => undefined),
    pushUndo: vi.fn(),
    ...overrides,
  } as unknown as RepoState

  return {
    store: { getState: () => state } as StoreApi<RepoState>,
    state,
  }
}

describe('switchToBranch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('opens a linked worktree directly without confirmation or git checkout', async () => {
    const { store } = makeStore({
      branches: [makeBranch('main', { isCurrent: true }), makeBranch('feat/wt')],
      worktrees: [makeWorktree('/repo', 'main', true), makeWorktree('/repo.wt/feat', 'feat/wt')],
    })

    await expect(switchToBranch(store, 'feat/wt')).resolves.toBe(true)
    expect(openRepo).toHaveBeenCalledWith('/repo.wt/feat')
    expect(confirmMock).not.toHaveBeenCalled()
    expect(checkoutApi).not.toHaveBeenCalled()
  })

  it('opens the main worktree directly when called from a linked worktree', async () => {
    const { store } = makeStore({
      path: '/repo.wt/feat',
      branches: [makeBranch('main'), makeBranch('feat/wt', { isCurrent: true })],
      worktrees: [makeWorktree('/repo', 'main', true), makeWorktree('/repo.wt/feat', 'feat/wt')],
      status: makeStatus({ type: 'branch', name: 'feat/wt', sha: sha('1') }),
    })

    await expect(switchToBranch(store, 'main')).resolves.toBe(true)
    expect(openRepo).toHaveBeenCalledWith('/repo')
    expect(confirmMock).not.toHaveBeenCalled()
    expect(checkoutApi).not.toHaveBeenCalled()
  })

  it('checks out a local branch in place when it is not in another worktree', async () => {
    const { store, state } = makeStore({
      branches: [makeBranch('main', { isCurrent: true }), makeBranch('topic')],
      worktrees: [makeWorktree('/repo', 'main', true)],
    })

    await expect(switchToBranch(store, 'topic')).resolves.toBe(true)
    expect(checkoutApi).toHaveBeenCalledWith('/repo', { ref: 'topic', createLocal: undefined })
    expect(state.refresh).toHaveBeenCalledWith('refs')
    expect(openRepo).not.toHaveBeenCalled()
  })

  it('is a no-op for the current branch or the currently rebasing branch', async () => {
    const current = makeStore({
      branches: [makeBranch('main', { isCurrent: true })],
    })
    await expect(switchToBranch(current.store, 'main')).resolves.toBe(true)

    const rebasing = makeStore({
      branches: [makeBranch('main'), makeBranch('topic')],
      status: makeStatus({ type: 'detached', sha: sha('1') }),
      operation: { type: 'rebase', branch: 'topic' } as RepoState['operation'],
    })
    await expect(switchToBranch(rebasing.store, 'topic')).resolves.toBe(true)

    expect(openRepo).not.toHaveBeenCalled()
    expect(checkoutApi).not.toHaveBeenCalled()
  })

  it('returns false and does nothing for remote-only or unknown branch names', async () => {
    const { store } = makeStore({
      branches: [makeBranch('main', { isCurrent: true }), makeBranch('origin/remote-only', { isLocal: false })],
    })

    await expect(switchToBranch(store, 'origin/remote-only')).resolves.toBe(false)
    await expect(switchToBranch(store, 'does-not-exist')).resolves.toBe(false)
    expect(openRepo).not.toHaveBeenCalled()
    expect(checkoutApi).not.toHaveBeenCalled()
  })
})
