import type { Branch, Head, WorkingTreeStatus, Worktree } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoState } from '@renderer/state/repoStore'

const checkoutApi = vi.fn(async () => undefined)
const listRunningChatsApi = vi.fn(async (): Promise<{ id: string; cwd: string; busy: boolean }[]> => [])
const openRepo = vi.fn(async () => null)
const confirmMock = vi.fn(async () => false)
const promptMock = vi.fn(async () => null)
let repoStoresMock: Record<string, StoreApi<RepoState>> = {}

vi.mock('@renderer/api/client', () => ({
  api: {
    git: {
      checkout: checkoutApi,
    },
    chat: {
      listRunning: listRunningChatsApi,
    },
  },
  errorMessage: (error: Error) => error.message,
}))

vi.mock('@renderer/state/appStore', () => ({
  useApp: {
    getState: () => ({ openRepo, repoStores: repoStoresMock }),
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
vi.mock('@renderer/ui/BranchCard', () => ({
  branchDeleteBody: vi.fn(),
  worktreeRunningAgentsWarningBody: vi.fn((text: string) => text),
}))

const { checkout, switchToBranch } = await import('@renderer/state/actions/branch')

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
    repoStoresMock = {}
    listRunningChatsApi.mockResolvedValue([])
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

describe('linked worktree branch mismatch warning', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    repoStoresMock = {}
    listRunningChatsApi.mockResolvedValue([])
  })

  it('warns before checking out a non-matching branch in a linked worktree when primary is on another branch', async () => {
    const linked = makeStore({
      path: '/repo.worktrees/feat-foo',
      branches: [makeBranch('main'), makeBranch('develop'), makeBranch('feat/foo', { isCurrent: true })],
      worktrees: [makeWorktree('/repo', 'develop', true), makeWorktree('/repo.worktrees/feat-foo', 'feat/foo')],
      status: makeStatus({ type: 'branch', name: 'feat/foo', sha: sha('1') }),
    })

    // Cancelling leaves the checkout unchanged.
    confirmMock.mockResolvedValueOnce(false)
    await expect(switchToBranch(linked.store, 'main')).resolves.toBe(false)
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Check out "main" in worktree "feat-foo"?',
        confirmLabel: 'Check out anyway',
        danger: true,
      }),
    )
    expect(checkoutApi).not.toHaveBeenCalled()

    // Confirming proceeds with checkout.
    confirmMock.mockResolvedValueOnce(true)
    await expect(checkout(linked.store, 'main')).resolves.toBe(true)
    expect(checkoutApi).toHaveBeenCalledWith('/repo.worktrees/feat-foo', { ref: 'main', createLocal: undefined })
    expect(linked.state.refresh).toHaveBeenCalledWith('refs')
  })

  it('skips the warning when the target branch matches the linked worktree name directly or via slash normalization', async () => {
    const exactMatch = makeStore({
      path: '/repo.worktrees/footer',
      branches: [makeBranch('main', { isCurrent: true }), makeBranch('footer')],
      worktrees: [makeWorktree('/repo', 'develop', true), makeWorktree('/repo.worktrees/footer', 'main')],
      status: makeStatus({ type: 'branch', name: 'main', sha: sha('1') }),
    })
    await expect(checkout(exactMatch.store, 'footer')).resolves.toBe(true)
    expect(confirmMock).not.toHaveBeenCalled()
    expect(checkoutApi).toHaveBeenCalledWith('/repo.worktrees/footer', { ref: 'footer', createLocal: undefined })

    vi.clearAllMocks()
    const slashMatch = makeStore({
      path: '/repo.worktrees/feat-foo',
      branches: [makeBranch('main', { isCurrent: true }), makeBranch('feat/foo')],
      worktrees: [makeWorktree('/repo', 'develop', true), makeWorktree('/repo.worktrees/feat-foo', 'main')],
      status: makeStatus({ type: 'branch', name: 'main', sha: sha('1') }),
    })
    await expect(switchToBranch(slashMatch.store, 'feat/foo')).resolves.toBe(true)
    expect(confirmMock).not.toHaveBeenCalled()
    expect(checkoutApi).toHaveBeenCalledWith('/repo.worktrees/feat-foo', { ref: 'feat/foo', createLocal: undefined })
  })

  it('does not warn in the primary worktree even when the branch name differs from the folder name', async () => {
    const primary = makeStore({
      path: '/repo',
      branches: [makeBranch('develop', { isCurrent: true }), makeBranch('main')],
      worktrees: [makeWorktree('/repo', 'develop', true)],
      status: makeStatus({ type: 'branch', name: 'develop', sha: sha('1') }),
    })

    await expect(switchToBranch(primary.store, 'main')).resolves.toBe(true)
    expect(confirmMock).not.toHaveBeenCalled()
    expect(checkoutApi).toHaveBeenCalledWith('/repo', { ref: 'main', createLocal: undefined })
  })

  it('handles remote branch checkouts with createLocal based on shortName matching the linked worktree name', async () => {
    const mismatched = makeStore({
      path: '/repo.worktrees/feat-foo',
      branches: [
        makeBranch('feat/foo', { isCurrent: true }),
        makeBranch('origin/main', { isLocal: false }),
        makeBranch('origin/feat/foo', { isLocal: false }),
      ],
      worktrees: [makeWorktree('/repo', 'develop', true), makeWorktree('/repo.worktrees/feat-foo', 'feat/foo')],
      status: makeStatus({ type: 'branch', name: 'feat/foo', sha: sha('1') }),
    })

    confirmMock.mockResolvedValueOnce(false)
    await expect(checkout(mismatched.store, 'origin/main', { createLocal: true })).resolves.toBe(false)
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Check out "main" in worktree "feat-foo"?',
        confirmLabel: 'Check out anyway',
        danger: true,
      }),
    )
    expect(checkoutApi).not.toHaveBeenCalled()

    vi.clearAllMocks()
    const matchingRemote = makeStore({
      path: '/repo.worktrees/feat-foo',
      branches: [makeBranch('main', { isCurrent: true }), makeBranch('origin/feat/foo', { isLocal: false })],
      worktrees: [makeWorktree('/repo', 'develop', true), makeWorktree('/repo.worktrees/feat-foo', 'main')],
      status: makeStatus({ type: 'branch', name: 'main', sha: sha('1') }),
    })

    await expect(checkout(matchingRemote.store, 'origin/feat/foo', { createLocal: true })).resolves.toBe(true)
    expect(confirmMock).not.toHaveBeenCalled()
    expect(checkoutApi).toHaveBeenCalledWith('/repo.worktrees/feat-foo', { ref: 'origin/feat/foo', createLocal: true })
  })

  it('offers to open the other worktree instead of showing a mismatch warning when the branch is checked out elsewhere', async () => {
    const linked = makeStore({
      path: '/repo.worktrees/feat-foo',
      branches: [makeBranch('main'), makeBranch('feat/foo', { isCurrent: true })],
      worktrees: [makeWorktree('/repo', 'main', true), makeWorktree('/repo.worktrees/feat-foo', 'feat/foo')],
      status: makeStatus({ type: 'branch', name: 'feat/foo', sha: sha('1') }),
    })

    await expect(switchToBranch(linked.store, 'main')).resolves.toBe(true)
    expect(openRepo).toHaveBeenCalledWith('/repo')
    expect(confirmMock).not.toHaveBeenCalled()

    vi.clearAllMocks()
    confirmMock.mockResolvedValueOnce(false)
    await expect(checkout(linked.store, 'main')).resolves.toBe(false)
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'main is checked out in another worktree',
        confirmLabel: 'Open worktree',
      }),
    )
  })

  it('does not show the branch mismatch warning for detached-HEAD commit checkouts', async () => {
    const linked = makeStore({
      path: '/repo.worktrees/feat-foo',
      branches: [makeBranch('main'), makeBranch('feat/foo', { isCurrent: true })],
      worktrees: [makeWorktree('/repo', 'develop', true), makeWorktree('/repo.worktrees/feat-foo', 'feat/foo')],
      status: makeStatus({ type: 'branch', name: 'feat/foo', sha: sha('1') }),
    })

    await expect(checkout(linked.store, sha('2'))).resolves.toBe(true)
    expect(confirmMock).not.toHaveBeenCalled()
    expect(checkoutApi).toHaveBeenCalledWith('/repo.worktrees/feat-foo', { ref: sha('2'), createLocal: undefined })
  })

  it('includes a running-agents warning strip when terminal agent sessions or agent chats are active in the worktree', async () => {
    const wtPath = '/repo.worktrees/feat-foo'
    const linked = makeStore({
      path: wtPath,
      branches: [makeBranch('main'), makeBranch('feat/foo', { isCurrent: true })],
      worktrees: [makeWorktree('/repo', 'develop', true), makeWorktree(wtPath, 'feat/foo')],
      status: makeStatus({ type: 'branch', name: 'feat/foo', sha: sha('1') }),
      terminals: [
        {
          id: 'term-1',
          cwd: wtPath,
          exitCode: null,
          agent: { id: 'codex', status: { activity: 'working' } },
        },
      ] as RepoState['terminals'],
    })
    repoStoresMock = { [wtPath]: linked.store }
    listRunningChatsApi.mockResolvedValue([{ id: 'chat-1', cwd: wtPath, busy: true }])
    confirmMock.mockResolvedValueOnce(false)

    await expect(checkout(linked.store, 'main')).resolves.toBe(false)
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Check out "main" in worktree "feat-foo"?',
        body: '1 AI agent chat and 1 AI agent session are currently running in this worktree; switching branches could disrupt their work.',
        danger: true,
      }),
    )
  })

  it('falls back to info.isLinkedWorktree when worktrees does not include the current path', async () => {
    const linked = makeStore({
      path: '/repo.worktrees/feat-foo',
      info: { isLinkedWorktree: true } as RepoState['info'],
      branches: [makeBranch('main'), makeBranch('feat/foo', { isCurrent: true })],
      worktrees: [],
      status: makeStatus({ type: 'branch', name: 'feat/foo', sha: sha('1') }),
    })

    confirmMock.mockResolvedValueOnce(false)
    await expect(checkout(linked.store, 'main')).resolves.toBe(false)
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Check out "main" in worktree "feat-foo"?',
        danger: true,
      }),
    )
  })
})
