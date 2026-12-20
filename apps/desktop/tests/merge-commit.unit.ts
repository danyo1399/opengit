import type { FileChange, InProgressOperation, WorkingTreeStatus } from '@opengit/core'
import type { AppSettings } from '@shared/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

let currentStatus: WorkingTreeStatus
let currentOperation: InProgressOperation | null = null

const commitChangesMock = vi.fn(async () => 'deadbeef'.repeat(5))
const toastMock = vi.fn()
const notifyDoneMock = vi.fn()

const apiMock = {
  repo: {
    inspect: vi.fn(async () => null),
  },
  git: {
    status: vi.fn(async () => currentStatus),
    operation: vi.fn(async () => currentOperation),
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
    commitChanges: commitChangesMock,
  },
}

vi.mock('@renderer/api/client', () => ({
  api: apiMock,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))
vi.mock('@renderer/state/appStore', () => ({ useApp: { getState: () => ({ settings: { confirmDiscardAll: true } }) } }))
vi.mock('@renderer/state/run', () => ({
  runOperation: vi.fn(),
  runTracked: vi.fn(async (_store, op: { run: () => Promise<string>; settle?: (phase: 'run' | 'undo', result: string) => void }) => {
    const result = await op.run()
    op.settle?.('run', result)
    return { ok: true as const, result }
  }),
}))
vi.mock('@renderer/state/uiStore', () => ({ toast: toastMock, notifyDone: notifyDoneMock }))
vi.mock('@renderer/ui/confirm', () => ({ confirm: vi.fn() }))

const { createRepoStore, mergeMessagePrefill } = await import('@renderer/state/repoStore')
const { canCommitChanges, commitStaged, hasSomethingToCommit, shouldShowWipRow } = await import('@renderer/state/actions/worktree')
const { completeMerge, openMergeCommitPanel } = await import('@renderer/state/actions/operations')

function makeStatus(files: FileChange[] = []): WorkingTreeStatus {
  return {
    head: { type: 'branch', name: 'main', sha: '1'.repeat(40) },
    files,
    clean: files.length === 0,
    stagedCount: files.filter((file) => file.staged).length,
    unstagedCount: files.filter((file) => file.unstaged).length,
    untrackedCount: files.filter((file) => file.untracked).length,
    conflictCount: files.filter((file) => file.conflicted).length,
  }
}

function stagedFile(path: string): FileChange {
  return {
    path,
    indexStatus: 'M',
    worktreeStatus: ' ',
    kind: 'modified',
    staged: true,
    unstaged: false,
    untracked: false,
    conflicted: false,
  }
}

function makeSettings(): AppSettings {
  return {
    graph: { pageSize: 100 },
    predictTargetConflicts: false,
    conflictPrevention: {},
    previewFeatures: { overlappingLinesWarning: false, oneClickUpdates: false },
  } as AppSettings
}

const mergeOp = (overrides: Partial<Extract<InProgressOperation, { type: 'merge' }>> = {}): Extract<InProgressOperation, { type: 'merge' }> => ({
  type: 'merge',
  heads: ['2'.repeat(40)],
  origHead: '1'.repeat(40),
  message: "Merge branch 'feature'",
  conflicted: ['a.txt'],
  ...overrides,
})

const rebaseOp: InProgressOperation = {
  type: 'rebase',
  onto: '2'.repeat(40),
  origHead: '1'.repeat(40),
  branch: 'main',
  step: 1,
  total: 2,
  stoppedForEdit: false,
  am: false,
  conflicted: [],
}

const cherryPickOp: InProgressOperation = {
  type: 'cherry-pick',
  heads: ['2'.repeat(40)],
  origHead: '1'.repeat(40),
  conflicted: [],
}

const revertOp: InProgressOperation = {
  type: 'revert',
  heads: ['2'.repeat(40)],
  origHead: '1'.repeat(40),
  conflicted: [],
}

describe('mergeMessagePrefill', () => {
  it('prefills and trims the summary when entering a merge with an empty or whitespace message', () => {
    expect(mergeMessagePrefill(null, mergeOp({ message: "Merge branch 'feature'\r" }), '')).toBe("Merge branch 'feature'")
    expect(mergeMessagePrefill(null, mergeOp(), '   \n\t')).toBe("Merge branch 'feature'")
  })

  it('does not overwrite an existing typed message', () => {
    expect(mergeMessagePrefill(null, mergeOp(), 'Custom merge summary')).toBeNull()
  })

  it('does not re-prefill on subsequent refreshes of the same merge', () => {
    const first = mergeOp({ conflicted: ['a.txt'] })
    const resolved = mergeOp({ conflicted: [] })
    expect(mergeMessagePrefill(first, resolved, '')).toBeNull()
  })

  it('prefills when switching directly to a different merge with an empty message', () => {
    const first = mergeOp({ heads: ['2'.repeat(40)], message: "Merge branch 'a'" })
    const second = mergeOp({ heads: ['3'.repeat(40)], message: "Merge branch 'b'" })
    expect(mergeMessagePrefill(first, second, '')).toBe("Merge branch 'b'")
    expect(mergeMessagePrefill(first, second, 'Keep mine')).toBeNull()
  })

  it('returns null for non-merge operations or blank merge messages', () => {
    expect(mergeMessagePrefill(null, null, '')).toBeNull()
    expect(mergeMessagePrefill(null, rebaseOp, '')).toBeNull()
    expect(mergeMessagePrefill(null, cherryPickOp, '')).toBeNull()
    expect(mergeMessagePrefill(null, mergeOp({ message: undefined }), '')).toBeNull()
    expect(mergeMessagePrefill(null, mergeOp({ message: '   ' }), '')).toBeNull()
  })
})

describe('repoStore merge message prefill on refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentStatus = makeStatus()
    currentOperation = null
  })

  it('prefills when a repository opens or refreshes into a merge without clobbering user edits', async () => {
    const store = createRepoStore('/repo', makeSettings)
    currentOperation = mergeOp()
    await store.getState().refresh('refs')
    expect(store.getState().commitMessage).toBe("Merge branch 'feature'")

    // Clearing the message while the same merge stays active must not be undone by a refresh.
    store.getState().setCommitMessage('')
    currentOperation = mergeOp({ conflicted: [] })
    await store.getState().refresh('worktree')
    expect(store.getState().commitMessage).toBe('')

    // Exiting and entering a new merge prefills again.
    currentOperation = null
    await store.getState().refresh('refs')
    currentOperation = mergeOp({ heads: ['4'.repeat(40)], message: "Merge branch 'other'" })
    await store.getState().refresh('refs')
    expect(store.getState().commitMessage).toBe("Merge branch 'other'")
  })

  it('preserves a message the user typed before entering a merge', async () => {
    const store = createRepoStore('/repo', makeSettings)
    store.getState().setCommitMessage('Already drafted')
    currentOperation = mergeOp()
    await store.getState().refresh('refs')
    expect(store.getState().commitMessage).toBe('Already drafted')
  })
})

describe('commit validation and commitStaged alignment', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentStatus = makeStatus()
    currentOperation = null
  })

  it.each([
    ['merge', mergeOp({ conflicted: [] })],
    ['rebase', rebaseOp],
    ['cherry-pick', cherryPickOp],
    ['revert', revertOp],
  ] as const)('allows committing an in-progress %s with no staged files', async (_label, operation) => {
    const store = createRepoStore('/repo', makeSettings)
    currentOperation = operation
    await store.getState().refresh('refs')
    if (!store.getState().commitMessage) store.getState().setCommitMessage('Conclude operation')

    expect(hasSomethingToCommit(store.getState())).toBe(true)
    expect(canCommitChanges(store.getState())).toBe(true)
    expect(canCommitChanges(store.getState(), true)).toBe(false)

    const sha = await commitStaged(store)
    expect(sha).toBe('deadbeef'.repeat(5))
    expect(commitChangesMock).toHaveBeenCalledTimes(1)
    expect(toastMock).not.toHaveBeenCalled()
    expect(store.getState().commitMessage).toBe('')
  })

  it('rejects committing when idle with no staged files and not amending', async () => {
    const store = createRepoStore('/repo', makeSettings)
    await store.getState().refresh('refs')
    store.getState().setCommitMessage('No staged changes')

    expect(hasSomethingToCommit(store.getState())).toBe(false)
    expect(canCommitChanges(store.getState())).toBe(false)

    expect(await commitStaged(store)).toBeNull()
    expect(commitChangesMock).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenCalledWith('warning', 'Nothing staged', expect.any(String))
  })

  it('rejects committing when the message is empty or whitespace-only even during a merge', async () => {
    const store = createRepoStore('/repo', makeSettings)
    currentOperation = mergeOp({ conflicted: [], message: undefined })
    await store.getState().refresh('refs')
    store.getState().setCommitMessage('   ')

    expect(hasSomethingToCommit(store.getState())).toBe(true)
    expect(canCommitChanges(store.getState())).toBe(false)

    expect(await commitStaged(store)).toBeNull()
    expect(commitChangesMock).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenCalledWith('warning', 'Nothing to commit', expect.any(String))
  })

  it('allows committing when amending or when files are staged without an operation', async () => {
    const amendStore = createRepoStore('/repo', makeSettings)
    await amendStore.getState().refresh('refs')
    amendStore.getState().setCommitMessage('Amended', true)
    expect(canCommitChanges(amendStore.getState())).toBe(true)
    expect(await commitStaged(amendStore)).toBe('deadbeef'.repeat(5))

    currentStatus = makeStatus([stagedFile('a.txt')])
    const stagedStore = createRepoStore('/repo', makeSettings)
    await stagedStore.getState().refresh('refs')
    stagedStore.getState().setCommitMessage('Normal commit')
    expect(canCommitChanges(stagedStore.getState())).toBe(true)
    expect(await commitStaged(stagedStore)).toBe('deadbeef'.repeat(5))
  })
})

describe('shouldShowWipRow', () => {
  it('shows the WIP row for dirty trees and for clean trees during a merge only', () => {
    expect(shouldShowWipRow(null, null)).toBe(false)
    expect(shouldShowWipRow(null, mergeOp({ conflicted: [] }))).toBe(false)
    expect(shouldShowWipRow(makeStatus(), null)).toBe(false)
    expect(shouldShowWipRow(makeStatus(), rebaseOp)).toBe(false)
    expect(shouldShowWipRow(makeStatus(), cherryPickOp)).toBe(false)
    expect(shouldShowWipRow(makeStatus(), revertOp)).toBe(false)
    expect(shouldShowWipRow(makeStatus(), mergeOp({ conflicted: [] }))).toBe(true)
    expect(shouldShowWipRow(makeStatus([stagedFile('a.txt')]), null)).toBe(true)
  })
})

describe('completeMerge and openMergeCommitPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentStatus = makeStatus()
    currentOperation = null
  })

  it('commits a resolved merge with no staged files and never amends', async () => {
    const store = createRepoStore('/repo', makeSettings)
    currentOperation = mergeOp({ conflicted: [] })
    await store.getState().refresh('refs')
    store.getState().setCommitMessage("Merge branch 'feature'", true)

    const sha = await completeMerge(store)
    expect(sha).toBe('deadbeef'.repeat(5))
    expect(commitChangesMock).toHaveBeenCalledWith('/repo', {
      message: "Merge branch 'feature'",
      amend: false,
      noVerify: undefined,
      signoff: undefined,
    })
    expect(store.getState().commitMessage).toBe('')
    expect(store.getState().amend).toBe(false)
    expect(notifyDoneMock).toHaveBeenCalledWith('The merge is complete')
  })

  it('refuses to complete a merge while conflicts remain', async () => {
    const store = createRepoStore('/repo', makeSettings)
    currentOperation = mergeOp({ conflicted: ['a.txt'] })
    await store.getState().refresh('refs')

    expect(await completeMerge(store)).toBeNull()
    expect(commitChangesMock).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenCalledWith('warning', 'Conflicts remain', expect.any(String))
  })

  it('opens the commit panel and warns instead of committing when the message is empty or whitespace-only', async () => {
    const store = createRepoStore('/repo', makeSettings)
    currentOperation = mergeOp({ conflicted: [], message: undefined })
    await store.getState().refresh('refs')
    store.getState().setCommitMessage('   ')
    store.getState().openView({ kind: 'merge', path: 'a.txt' })
    expect(store.getState().panelOpen).toBe(false)

    expect(await completeMerge(store)).toBeNull()
    expect(commitChangesMock).not.toHaveBeenCalled()
    expect(store.getState().view).toBeNull()
    expect(store.getState().panelOpen).toBe(true)
    expect(store.getState().inspected).toBeNull()
    expect(toastMock).toHaveBeenCalledWith('warning', 'Commit message required', expect.any(String))
  })

  it('closes a merge view when opening the merge commit panel, leaving other views open', () => {
    const store = createRepoStore('/repo', makeSettings)
    store.getState().openView({ kind: 'merge', path: 'a.txt' })
    openMergeCommitPanel(store)
    expect(store.getState().view).toBeNull()
    expect(store.getState().panelOpen).toBe(true)
    expect(store.getState().inspected).toBeNull()

    store.getState().closePanel()
    store.getState().openView({ kind: 'diff', target: { kind: 'staged' }, path: 'a.txt' })
    openMergeCommitPanel(store)
    expect(store.getState().view).toEqual({ kind: 'diff', target: { kind: 'staged' }, path: 'a.txt' })
    expect(store.getState().panelOpen).toBe(true)
    expect(store.getState().inspected).toBeNull()
  })
})
