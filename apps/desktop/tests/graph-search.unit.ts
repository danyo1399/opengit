import { compileCommitSearch, type Commit } from '@opengit/core'
import type { AppSettings } from '@shared/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  collectGraphSearchMatches,
  formatSearchMatchCounter,
  stepGraphSearchMatch,
} from '@renderer/components/graph/graphSearch'

const apiMock = {
  repo: {
    inspect: vi.fn(async () => null),
  },
  git: {
    status: vi.fn(async () => ({
      head: { type: 'branch', name: 'main', sha: 'c1' },
      files: [],
      clean: true,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      conflictCount: 0,
    })),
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
    log: vi.fn(async (): Promise<Commit[]> => []),
    searchCommits: vi.fn(async (): Promise<Commit[]> => []),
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

const { createRepoStore } = await import('@renderer/state/repoStore')

function makeCommit(sha: string, summary: string, date = 1_700_000_000_000): Commit {
  return {
    sha,
    parents: [],
    author: { name: 'Ada Lovelace', email: 'ada@example.com' },
    authorDate: date,
    committer: { name: 'Ada Lovelace', email: 'ada@example.com' },
    commitDate: date,
    message: summary,
    summary,
    body: '',
  }
}

function makeTestSettings(pageSize = 2): AppSettings {
  return {
    graph: { pageSize },
    predictTargetConflicts: false,
    conflictPrevention: {},
    previewFeatures: { overlappingLinesWarning: false, oneClickUpdates: false },
  } as AppSettings
}

describe('graphSearch helpers', () => {
  it('collectGraphSearchMatches preserves shown order and appends unloaded non-hidden remote matches', () => {
    const c1 = makeCommit('c1', 'fix: one')
    const c2 = makeCommit('c2', 'feat: two')
    const c3 = makeCommit('c3', 'fix: three')
    const hiddenStashParent = makeCommit('h1', 'fix: internal stash index')
    const unloaded = makeCommit('c4', 'fix: four')
    const compiled = compileCommitSearch('fix')

    expect(
      collectGraphSearchMatches({
        shown: [c1, c2, c3],
        compiled: compileCommitSearch(''),
        remoteResults: [c1, unloaded],
        commitsExhausted: false,
      }),
    ).toEqual([])

    expect(
      collectGraphSearchMatches({
        shown: [c1, c2, c3],
        compiled: compileCommitSearch('[unclosed', { regex: true }),
        remoteResults: [c1, unloaded],
        commitsExhausted: false,
      }),
    ).toEqual([])

    expect(
      collectGraphSearchMatches({
        shown: [c1, c2, c3],
        compiled,
        remoteResults: [c3, hiddenStashParent, unloaded, c1],
        commitsExhausted: false,
        hiddenShas: new Set(['h1']),
      }),
    ).toEqual(['c1', 'c3', 'c4'])

    expect(
      collectGraphSearchMatches({
        shown: [c1, c2, c3],
        compiled,
        remoteResults: [unloaded],
        commitsExhausted: true,
      }),
    ).toEqual(['c1', 'c3'])
  })

  it('stepGraphSearchMatch steps forward, backward, from non-matching rows, and wraps around', () => {
    const matchShas = ['c1', 'c3', 'c5']
    const shownIndexOf = new Map([
      ['c0', 0],
      ['c1', 1],
      ['c2', 2],
      ['c3', 3],
      ['c4', 4],
    ])

    expect(stepGraphSearchMatch({ matchShas: [], shownIndexOf, delta: 1 })).toBeNull()
    expect(stepGraphSearchMatch({ matchShas, shownIndexOf, delta: 1 })).toBe('c1')
    expect(stepGraphSearchMatch({ matchShas, shownIndexOf, delta: -1 })).toBe('c5')

    // On a match: moves forward/backward with wrap-around
    expect(stepGraphSearchMatch({ matchShas, primarySha: 'c1', shownIndexOf, delta: 1 })).toBe('c3')
    expect(stepGraphSearchMatch({ matchShas, primarySha: 'c3', shownIndexOf, delta: 1 })).toBe('c5')
    expect(stepGraphSearchMatch({ matchShas, primarySha: 'c5', shownIndexOf, delta: 1 })).toBe('c1')
    expect(stepGraphSearchMatch({ matchShas, primarySha: 'c1', shownIndexOf, delta: -1 })).toBe('c5')
    expect(stepGraphSearchMatch({ matchShas, primarySha: 'c5', shownIndexOf, delta: -1 })).toBe('c3')

    // On a non-matching loaded row: moves to nearest match in direction, including unloaded match below
    expect(stepGraphSearchMatch({ matchShas, primarySha: 'c0', shownIndexOf, delta: 1 })).toBe('c1')
    expect(stepGraphSearchMatch({ matchShas, primarySha: 'c0', shownIndexOf, delta: -1 })).toBe('c5')
    expect(stepGraphSearchMatch({ matchShas, primarySha: 'c2', shownIndexOf, delta: 1 })).toBe('c3')
    expect(stepGraphSearchMatch({ matchShas, primarySha: 'c2', shownIndexOf, delta: -1 })).toBe('c1')
    expect(stepGraphSearchMatch({ matchShas, primarySha: 'c4', shownIndexOf, delta: 1 })).toBe('c5')
    expect(stepGraphSearchMatch({ matchShas, primarySha: 'c4', shownIndexOf, delta: -1 })).toBe('c3')
  })

  it('formatSearchMatchCounter formats active, unfocused, empty, and searching states', () => {
    expect(formatSearchMatchCounter({ activeIndex: 0, total: 61 })).toBe('1 of 61')
    expect(formatSearchMatchCounter({ activeIndex: -1, total: 61 })).toBe('0 of 61')
    expect(formatSearchMatchCounter({ activeIndex: -1, total: 0 })).toBe('No matches')
    expect(formatSearchMatchCounter({ activeIndex: -1, total: 0, searching: true })).toBe('Searching…')
    expect(formatSearchMatchCounter({ activeIndex: 1, total: 5, searching: true })).toBe('2 of 5')
  })
})

describe('repoStore search & focusCommit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('matches synchronously without IPC when commitsExhausted is true', async () => {
    const c1 = makeCommit('c1', 'fix: first')
    const c2 = makeCommit('c2', 'feat: second')
    const c3 = makeCommit('c3', 'fix: third')
    const store = createRepoStore('/tmp/repo', () => makeTestSettings())
    store.setState({ commits: [c1, c2, c3], commitsExhausted: true })

    await store.getState().setGraphFilter('fix')
    expect(apiMock.git.searchCommits).not.toHaveBeenCalled()
    expect(store.getState().graphResults?.map((c) => c.sha)).toEqual(['c1', 'c3'])
    expect(store.getState().graphSearching).toBe(false)
    expect(store.getState().graphFilterError).toBeNull()

    await store.getState().setGraphFilterRegex(true)
    await store.getState().setGraphFilter('^feat:')
    expect(apiMock.git.searchCommits).not.toHaveBeenCalled()
    expect(store.getState().graphResults?.map((c) => c.sha)).toEqual(['c2'])

    await store.getState().setGraphFilter('[unclosed')
    expect(store.getState().graphFilterError).toBeTruthy()
    expect(store.getState().graphResults).toEqual([])
    expect(store.getState().graphSearching).toBe(false)
  })

  it('merges local and remote matches when commitsExhausted is false', async () => {
    const c1 = makeCommit('c1', 'fix: local one')
    const c2 = makeCommit('c2', 'feat: two')
    const c3 = makeCommit('c3', 'fix: remote three')
    let resolveRemote!: (commits: Commit[]) => void
    apiMock.git.searchCommits.mockImplementationOnce(
      () =>
        new Promise<Commit[]>((resolve) => {
          resolveRemote = resolve
        }),
    )

    const store = createRepoStore('/tmp/repo', () => makeTestSettings())
    store.setState({ commits: [c1, c2], commitsExhausted: false })

    const pending = store.getState().setGraphFilter('fix')
    expect(store.getState().graphSearching).toBe(true)
    expect(store.getState().graphResults?.map((c) => c.sha)).toEqual(['c1'])

    resolveRemote([c1, c3])
    await pending

    expect(apiMock.git.searchCommits).toHaveBeenCalledWith(
      '/tmp/repo',
      expect.objectContaining({ query: 'fix', regex: false, limit: 500 }),
    )
    expect(store.getState().graphSearching).toBe(false)
    expect(store.getState().graphResults?.map((c) => c.sha)).toEqual(['c1', 'c3'])
  })

  it('focusCommit updates selection without opening closed details panel, updates open inspected commit, and loads unloaded commits', async () => {
    const c1 = makeCommit('c1', 'newest')
    const c2 = makeCommit('c2', 'middle')
    const c3 = makeCommit('c3', 'older target')
    const store = createRepoStore('/tmp/repo', () => makeTestSettings(2))
    store.setState({ commits: [c1, c2], commitsExhausted: false, panelOpen: false, inspected: null })

    // Closed panel stays closed when focusing a loaded commit
    store.getState().focusCommit('c2')
    expect(store.getState().selected).toEqual(['c2'])
    expect(store.getState().revealRequest).toBe(1)
    expect(store.getState().panelOpen).toBe(false)
    expect(store.getState().inspected).toBeNull()
    expect(apiMock.git.log).not.toHaveBeenCalled()

    // Open commit panel follows focusCommit
    store.setState({ panelOpen: true, inspected: 'c2' })
    store.getState().focusCommit('c1')
    expect(store.getState().selected).toEqual(['c1'])
    expect(store.getState().inspected).toBe('c1')
    expect(store.getState().revealRequest).toBe(2)

    // Unloaded commit triggers progressive loadCommits
    apiMock.git.log.mockResolvedValueOnce([c1, c2, c3])
    store.getState().focusCommit('c3')
    expect(store.getState().selected).toEqual(['c3'])
    expect(store.getState().revealRequest).toBe(3)
    await vi.waitFor(() => {
      expect(store.getState().commits.map((c) => c.sha)).toEqual(['c1', 'c2', 'c3'])
    })
  })
})
