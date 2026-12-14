import type { FileChange, Head, WorkingTreeStatus } from '@opengit/core'
import type { AppSettings } from '@shared/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

let currentStatus: WorkingTreeStatus = {
  head: { type: 'branch', name: 'main', sha: 'abc1234' },
  files: [],
  clean: true,
  stagedCount: 0,
  unstagedCount: 0,
  untrackedCount: 0,
  conflictCount: 0,
}

const apiMock = {
  repo: {
    inspect: vi.fn(async () => null),
  },
  git: {
    status: vi.fn(async () => currentStatus),
    operation: vi.fn(async () => null),
    refs: vi.fn(async () => []),
    branches: vi.fn(async () => []),
    tags: vi.fn(async () => []),
    remotes: vi.fn(async () => []),
    stashes: vi.fn(async () => []),
    worktrees: vi.fn(async () => []),
    submodules: vi.fn(async () => []),
    gitflowConfig: vi.fn(async () => null),
    defaultBranchOverride: vi.fn(async () => null),
    log: vi.fn(async () => []),
    searchCommits: vi.fn(async () => []),
    branchBase: vi.fn(async () => null),
  },
}

vi.mock('@renderer/api/client', () => ({
  api: apiMock,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))
vi.mock('@renderer/state/appStore', () => ({ useApp: { getState: () => ({ settings: { confirmDiscardAll: true } }) } }))
vi.mock('@renderer/state/run', () => ({ runOperation: vi.fn(), runTracked: vi.fn() }))
vi.mock('@renderer/state/uiStore', () => ({ toast: vi.fn() }))
vi.mock('@renderer/ui/confirm', () => ({ confirm: vi.fn() }))

const { createRepoStore, hasHeadChanged, isWorkingTreeDiffStale } = await import('@renderer/state/repoStore')
const { isWorkingTreeDiffStaleAfterCommit } = await import('@renderer/state/actions/worktree')

function makeFile(path: string, flags: Partial<Pick<FileChange, 'staged' | 'unstaged' | 'untracked' | 'conflicted'>> = {}): FileChange {
  return {
    path,
    indexStatus: flags.staged ? 'M' : ' ',
    worktreeStatus: flags.unstaged ? 'M' : flags.untracked ? '?' : ' ',
    kind: flags.untracked ? 'untracked' : 'modified',
    staged: Boolean(flags.staged),
    unstaged: Boolean(flags.unstaged),
    untracked: Boolean(flags.untracked),
    conflicted: Boolean(flags.conflicted),
  }
}

function makeStatus(
  files: FileChange[],
  head: Head = { type: 'branch', name: 'main', sha: 'abc1234' },
): WorkingTreeStatus {
  const stagedCount = files.filter((file) => file.staged).length
  const unstagedCount = files.filter((file) => file.unstaged).length
  const untrackedCount = files.filter((file) => file.untracked).length
  const conflictCount = files.filter((file) => file.conflicted).length
  return {
    head,
    files,
    clean: files.length === 0,
    stagedCount,
    unstagedCount,
    untrackedCount,
    conflictCount,
  }
}

function makeTestSettings(): AppSettings {
  return {
    graph: { pageSize: 100 },
    predictTargetConflicts: false,
    conflictPrevention: {},
    previewFeatures: { overlappingLinesWarning: false, oneClickUpdates: false },
  } as AppSettings
}

describe('isWorkingTreeDiffStaleAfterCommit', () => {
  it('returns false for null and non-diff views', () => {
    const clean = makeStatus([])
    expect(isWorkingTreeDiffStaleAfterCommit(null, clean)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'graph' }, clean)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'file', path: 'a.txt' }, clean)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'history', path: 'a.txt' }, clean)).toBe(false)
  })

  it('returns false for non-working-tree diff targets', () => {
    const clean = makeStatus([])
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'diff', target: { kind: 'commit', sha: 'abc1234' }, path: 'a.txt' }, clean)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'diff', target: { kind: 'range', from: 'a', to: 'b', title: 'a..b' } }, clean)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'diff', target: { kind: 'againstWorktree', sha: 'abc1234' } }, clean)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'diff', target: { kind: 'stash', index: 0 } }, clean)).toBe(false)
  })

  it('checks staged diffs against staged files and handles null status', () => {
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'diff', target: { kind: 'staged' }, path: 'a.txt' }, null)).toBe(true)
    expect(isWorkingTreeDiffStaleAfterCommit({ kind: 'diff', target: { kind: 'staged' } }, null)).toBe(true)
    expect(
      isWorkingTreeDiffStaleAfterCommit(
        { kind: 'diff', target: { kind: 'staged' }, path: 'a.txt' },
        makeStatus([makeFile('a.txt', { unstaged: true })]),
      ),
    ).toBe(true)
    expect(
      isWorkingTreeDiffStaleAfterCommit(
        { kind: 'diff', target: { kind: 'staged' }, path: 'a.txt' },
        makeStatus([makeFile('a.txt', { staged: true })]),
      ),
    ).toBe(false)
  })

  it('checks unstaged diffs with a specific path against unstaged or untracked files', () => {
    const view = { kind: 'diff', target: { kind: 'unstaged' }, path: 'a.txt' } as const
    expect(isWorkingTreeDiffStaleAfterCommit(view, null)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([makeFile('a.txt', { unstaged: true })]))).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([makeFile('a.txt', { untracked: true })]))).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([makeFile('a.txt', { staged: true })]))).toBe(true)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([makeFile('b.txt', { unstaged: true })]))).toBe(true)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([]))).toBe(true)
  })

  it('checks whole-tree unstaged diffs against any unstaged or untracked file', () => {
    const view = { kind: 'diff', target: { kind: 'unstaged' } } as const
    expect(isWorkingTreeDiffStaleAfterCommit(view, null)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([makeFile('b.txt', { unstaged: true })]))).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([makeFile('b.txt', { untracked: true })]))).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([makeFile('a.txt', { staged: true })]))).toBe(true)
    expect(isWorkingTreeDiffStaleAfterCommit(view, makeStatus([]))).toBe(true)
  })

  it('checks worktree diffs with and without a path against status files', () => {
    const fileView = { kind: 'diff', target: { kind: 'worktree' }, path: 'a.txt' } as const
    expect(isWorkingTreeDiffStaleAfterCommit(fileView, null)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(fileView, makeStatus([makeFile('a.txt', { unstaged: true })]))).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(fileView, makeStatus([makeFile('a.txt', { staged: true })]))).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(fileView, makeStatus([makeFile('b.txt', { unstaged: true })]))).toBe(true)
    expect(isWorkingTreeDiffStaleAfterCommit(fileView, makeStatus([]))).toBe(true)

    const allView = { kind: 'diff', target: { kind: 'worktree' } } as const
    expect(isWorkingTreeDiffStaleAfterCommit(allView, null)).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(allView, makeStatus([makeFile('b.txt', { untracked: true })]))).toBe(false)
    expect(isWorkingTreeDiffStaleAfterCommit(allView, makeStatus([]))).toBe(true)
  })
})

describe('hasHeadChanged', () => {
  it('returns false when either status is null', () => {
    const status = makeStatus([])
    expect(hasHeadChanged(null, status)).toBe(false)
    expect(hasHeadChanged(status, null)).toBe(false)
    expect(hasHeadChanged(null, null)).toBe(false)
  })

  it('returns false when the HEAD sha is unchanged', () => {
    expect(
      hasHeadChanged(
        makeStatus([], { type: 'branch', name: 'main', sha: 'abc1234' }),
        makeStatus([], { type: 'branch', name: 'main', sha: 'abc1234' }),
      ),
    ).toBe(false)
    expect(
      hasHeadChanged(
        makeStatus([], { type: 'branch', name: 'main', sha: 'abc1234' }),
        makeStatus([], { type: 'detached', sha: 'abc1234' }),
      ),
    ).toBe(false)
    expect(
      hasHeadChanged(
        makeStatus([], { type: 'unborn', name: 'main' }),
        makeStatus([], { type: 'unborn', name: 'other' }),
      ),
    ).toBe(false)
  })

  it('returns true when HEAD moves to another sha or transitions with unborn', () => {
    expect(
      hasHeadChanged(
        makeStatus([], { type: 'branch', name: 'main', sha: 'abc1234' }),
        makeStatus([], { type: 'branch', name: 'main', sha: 'def5678' }),
      ),
    ).toBe(true)
    expect(
      hasHeadChanged(
        makeStatus([], { type: 'unborn', name: 'main' }),
        makeStatus([], { type: 'branch', name: 'main', sha: 'def5678' }),
      ),
    ).toBe(true)
    expect(
      hasHeadChanged(
        makeStatus([], { type: 'branch', name: 'main', sha: 'abc1234' }),
        makeStatus([], { type: 'unborn', name: 'main' }),
      ),
    ).toBe(true)
  })
})

describe('isWorkingTreeDiffStale', () => {
  it('returns false when status is null or view is not a working-tree diff', () => {
    const clean = makeStatus([])
    expect(isWorkingTreeDiffStale({ kind: 'diff', target: { kind: 'staged' }, path: 'a.txt' }, null)).toBe(false)
    expect(isWorkingTreeDiffStale(null, clean)).toBe(false)
    expect(isWorkingTreeDiffStale({ kind: 'graph' }, clean)).toBe(false)
    expect(isWorkingTreeDiffStale({ kind: 'diff', target: { kind: 'commit', sha: 'abc1234' }, path: 'a.txt' }, clean)).toBe(false)
    expect(isWorkingTreeDiffStale({ kind: 'diff', target: { kind: 'range', from: 'a', to: 'b', title: 'a..b' } }, clean)).toBe(false)
    expect(isWorkingTreeDiffStale({ kind: 'diff', target: { kind: 'againstWorktree', sha: 'abc1234' } }, clean)).toBe(false)
    expect(isWorkingTreeDiffStale({ kind: 'diff', target: { kind: 'stash', index: 0 } }, clean)).toBe(false)
  })

  it('evaluates staged, unstaged, and worktree diffs against status files', () => {
    expect(
      isWorkingTreeDiffStale(
        { kind: 'diff', target: { kind: 'staged' }, path: 'a.txt' },
        makeStatus([makeFile('a.txt', { staged: true })]),
      ),
    ).toBe(false)
    expect(
      isWorkingTreeDiffStale(
        { kind: 'diff', target: { kind: 'staged' }, path: 'a.txt' },
        makeStatus([makeFile('a.txt', { unstaged: true })]),
      ),
    ).toBe(true)
    expect(
      isWorkingTreeDiffStale(
        { kind: 'diff', target: { kind: 'staged' } },
        makeStatus([makeFile('b.txt', { staged: true })]),
      ),
    ).toBe(false)
    expect(isWorkingTreeDiffStale({ kind: 'diff', target: { kind: 'staged' } }, makeStatus([]))).toBe(true)

    expect(
      isWorkingTreeDiffStale(
        { kind: 'diff', target: { kind: 'unstaged' }, path: 'a.txt' },
        makeStatus([makeFile('a.txt', { untracked: true })]),
      ),
    ).toBe(false)
    expect(
      isWorkingTreeDiffStale(
        { kind: 'diff', target: { kind: 'unstaged' }, path: 'a.txt' },
        makeStatus([makeFile('a.txt', { staged: true })]),
      ),
    ).toBe(true)

    expect(
      isWorkingTreeDiffStale(
        { kind: 'diff', target: { kind: 'worktree' }, path: 'a.txt' },
        makeStatus([makeFile('a.txt', { staged: true })]),
      ),
    ).toBe(false)
    expect(isWorkingTreeDiffStale({ kind: 'diff', target: { kind: 'worktree' } }, makeStatus([]))).toBe(true)
  })
})

describe('repoStore.refresh post-commit diff closing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentStatus = makeStatus([])
  })

  it('does not close a working-tree diff on initial refresh when previous status is null', async () => {
    currentStatus = makeStatus([], { type: 'branch', name: 'main', sha: 'aaa1111' })
    const store = createRepoStore('/repo', makeTestSettings)
    store.getState().openView({ kind: 'diff', target: { kind: 'unstaged' }, path: 'a.txt' })

    await store.getState().refresh('worktree')

    expect(store.getState().view).toEqual({ kind: 'diff', target: { kind: 'unstaged' }, path: 'a.txt' })
  })

  it('does not close a working-tree diff when HEAD has not changed', async () => {
    currentStatus = makeStatus([makeFile('a.txt', { unstaged: true })], { type: 'branch', name: 'main', sha: 'aaa1111' })
    const store = createRepoStore('/repo', makeTestSettings)
    await store.getState().refresh('refs')
    store.getState().openView({ kind: 'diff', target: { kind: 'unstaged' }, path: 'a.txt' })

    // File is staged without moving HEAD: unstaged diff stays open.
    currentStatus = makeStatus([makeFile('a.txt', { staged: true })], { type: 'branch', name: 'main', sha: 'aaa1111' })
    await store.getState().refresh('index')

    expect(store.getState().view).toEqual({ kind: 'diff', target: { kind: 'unstaged' }, path: 'a.txt' })
  })

  it('closes an open unstaged file diff when HEAD advances and that file is committed', async () => {
    currentStatus = makeStatus([makeFile('a.txt', { unstaged: true })], { type: 'branch', name: 'main', sha: 'aaa1111' })
    const store = createRepoStore('/repo', makeTestSettings)
    await store.getState().refresh('refs')
    store.getState().openView({ kind: 'diff', target: { kind: 'unstaged' }, path: 'a.txt' })

    currentStatus = makeStatus([], { type: 'branch', name: 'main', sha: 'bbb2222' })
    await store.getState().refresh('head')

    expect(store.getState().view).toBeNull()
  })

  it('closes an open staged file diff when HEAD advances and that file is committed', async () => {
    currentStatus = makeStatus([makeFile('a.txt', { staged: true })], { type: 'branch', name: 'main', sha: 'aaa1111' })
    const store = createRepoStore('/repo', makeTestSettings)
    await store.getState().refresh('refs')
    store.getState().openView({ kind: 'diff', target: { kind: 'staged' }, path: 'a.txt' })

    currentStatus = makeStatus([], { type: 'branch', name: 'main', sha: 'bbb2222' })
    await store.getState().refresh('head')

    expect(store.getState().view).toBeNull()
  })

  it('keeps an open unstaged file diff open when a different file was committed', async () => {
    currentStatus = makeStatus(
      [makeFile('a.txt', { staged: true }), makeFile('b.txt', { unstaged: true })],
      { type: 'branch', name: 'main', sha: 'aaa1111' },
    )
    const store = createRepoStore('/repo', makeTestSettings)
    await store.getState().refresh('refs')
    store.getState().openView({ kind: 'diff', target: { kind: 'unstaged' }, path: 'b.txt' })

    currentStatus = makeStatus([makeFile('b.txt', { unstaged: true })], { type: 'branch', name: 'main', sha: 'bbb2222' })
    await store.getState().refresh('head')

    expect(store.getState().view).toEqual({ kind: 'diff', target: { kind: 'unstaged' }, path: 'b.txt' })
  })

  it('keeps an open staged file diff open when a different file was committed', async () => {
    currentStatus = makeStatus(
      [makeFile('a.txt', { staged: true }), makeFile('b.txt', { staged: true })],
      { type: 'branch', name: 'main', sha: 'aaa1111' },
    )
    const store = createRepoStore('/repo', makeTestSettings)
    await store.getState().refresh('refs')
    store.getState().openView({ kind: 'diff', target: { kind: 'staged' }, path: 'b.txt' })

    currentStatus = makeStatus([makeFile('b.txt', { staged: true })], { type: 'branch', name: 'main', sha: 'bbb2222' })
    await store.getState().refresh('head')

    expect(store.getState().view).toEqual({ kind: 'diff', target: { kind: 'staged' }, path: 'b.txt' })
  })

  it('keeps non-working-tree views open when HEAD advances', async () => {
    currentStatus = makeStatus([], { type: 'branch', name: 'main', sha: 'aaa1111' })
    const store = createRepoStore('/repo', makeTestSettings)
    await store.getState().refresh('refs')

    store.getState().openView({ kind: 'diff', target: { kind: 'commit', sha: 'aaa1111' }, path: 'a.txt' })
    currentStatus = makeStatus([], { type: 'branch', name: 'main', sha: 'bbb2222' })
    await store.getState().refresh('head')
    expect(store.getState().view).toEqual({ kind: 'diff', target: { kind: 'commit', sha: 'aaa1111' }, path: 'a.txt' })

    store.getState().openView({ kind: 'file', path: 'a.txt' })
    currentStatus = makeStatus([], { type: 'branch', name: 'main', sha: 'ccc3333' })
    await store.getState().refresh('head')
    expect(store.getState().view).toEqual({ kind: 'file', path: 'a.txt' })
  })

  it('closes a stale working-tree diff on initial commit from unborn head', async () => {
    currentStatus = makeStatus([makeFile('a.txt', { staged: true })], { type: 'unborn', name: 'main' })
    const store = createRepoStore('/repo', makeTestSettings)
    await store.getState().refresh('refs')
    store.getState().openView({ kind: 'diff', target: { kind: 'staged' }, path: 'a.txt' })

    currentStatus = makeStatus([], { type: 'branch', name: 'main', sha: 'aaa1111' })
    await store.getState().refresh('head')

    expect(store.getState().view).toBeNull()
  })
})
