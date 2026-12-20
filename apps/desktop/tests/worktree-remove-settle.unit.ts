import type { Branch, Worktree } from '@opengit/core'
import type { DeleteForCwdOptions } from '@shared/api'
import type { RepoInfo } from '@shared/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore, type StoreApi } from 'zustand'
import type { RepoState } from '@renderer/state/repoStore'

const removeWorktreeApiMock = vi.fn<(repoPath: string, path: string, options?: { force?: boolean }) => Promise<void>>(
  async () => undefined,
)
const deleteBranchApiMock = vi.fn<
  (repoPath: string, name: string, options?: { force?: boolean; remote?: string }) => Promise<void>
>(async () => undefined)
const branchesApiMock = vi.fn<(repoPath: string) => Promise<Branch[]>>(async () => [])
const isAncestorApiMock = vi.fn<(repoPath: string, a: string, b: string) => Promise<boolean>>(async () => true)
const inspectRepoMock = vi.fn<(dir: string) => Promise<RepoInfo | null>>(async () => null)
const watchRepoMock = vi.fn<(dir: string) => Promise<void>>(async () => undefined)
const unwatchRepoMock = vi.fn<(dir: string) => Promise<void>>(async () => undefined)
const listRunningChatsMock = vi.fn(async () => [])
const stopForCwdMock = vi.fn(async () => undefined)
const deleteForCwdMock = vi.fn<(cwd: string, options?: DeleteForCwdOptions) => Promise<void>>(async () => undefined)
const addRecentRepoMock = vi.fn(async () => undefined)
const getRecentReposMock = vi.fn(async () => [])
const setSavedAgentSessionsMock = vi.fn(async () => undefined)
const liveServerStopMock = vi.fn(async () => undefined)
const reportErrorMock = vi.fn()
const promptMock = vi.fn(async (options: { onSubmit?: (values: Record<string, unknown>) => unknown }) => {
  return options.onSubmit ? options.onSubmit({ force: false }) : true
})

const createdStores = new Map<string, { store: StoreApi<RepoState>; refresh: ReturnType<typeof vi.fn>; init: ReturnType<typeof vi.fn> }>()

function makeRepoInfo(repoPath: string, mainWorktreePath: string, commonDir: string): RepoInfo {
  const isLinkedWorktree = repoPath !== mainWorktreePath
  return {
    path: repoPath,
    name: 'demo',
    commonDir,
    isLinkedWorktree,
    ...(isLinkedWorktree ? { mainWorktreePath } : {}),
  } as RepoInfo
}

function makeFakeRepoStore(
  repoPath: string,
  mainWorktreePath: string,
  commonDir: string,
  overrides: Partial<RepoState> = {},
) {
  const info = makeRepoInfo(repoPath, mainWorktreePath, commonDir)
  const refresh = vi.fn(async () => undefined)
  const init = vi.fn(async () => undefined)
  const store = createStore<RepoState>()(
    () =>
      ({
        path: repoPath,
        info,
        worktrees: [],
        branches: [],
        remotes: [],
        terminals: [],
        status: null,
        refresh,
        init,
        ...overrides,
      }) as unknown as RepoState,
  )
  createdStores.set(repoPath, { store, refresh, init })
  return { store, refresh, init }
}

vi.mock('@renderer/api/client', () => ({
  api: {
    git: {
      removeWorktree: removeWorktreeApiMock,
      deleteBranch: deleteBranchApiMock,
      branches: branchesApiMock,
      isAncestor: isAncestorApiMock,
    },
    repo: {
      inspect: inspectRepoMock,
      watch: watchRepoMock,
      unwatch: unwatchRepoMock,
    },
    chat: {
      listRunning: listRunningChatsMock,
      stopForCwd: stopForCwdMock,
      deleteForCwd: deleteForCwdMock,
    },
    app: {
      addRecentRepo: addRecentRepoMock,
      getRecentRepos: getRecentReposMock,
      setSavedAgentSessions: setSavedAgentSessionsMock,
    },
    liveServer: {
      stop: liveServerStopMock,
    },
  },
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/components/diff/highlight', () => ({
  setHighlightTheme: vi.fn(async () => undefined),
}))

vi.mock('@renderer/state/actions/links', () => ({
  followLink: vi.fn(async () => undefined),
}))

vi.mock('@renderer/state/actions/updater', () => ({
  notifyInitialUpdateState: vi.fn(),
}))

vi.mock('@renderer/state/actions/terminal', () => ({
  adoptWorktreeTerminals: vi.fn(),
  closeTerminal: vi.fn(),
  closeTerminals: vi.fn(),
  moveTerminal: vi.fn(() => true),
}))

vi.mock('@renderer/state/run', () => ({
  reportError: reportErrorMock,
  runOperation: vi.fn(),
}))

vi.mock('@renderer/ui/confirm', () => ({
  confirm: vi.fn(async () => true),
}))

vi.mock('@renderer/ui/prompt', () => ({
  prompt: promptMock,
}))

vi.mock('@renderer/state/repoStore', async () => {
  const actual = await vi.importActual<typeof import('@renderer/state/repoStore')>('@renderer/state/repoStore')
  return {
    ...actual,
    createRepoStore: (repoPath: string, _getSettings: unknown, info?: RepoInfo) => {
      const existing = createdStores.get(repoPath)
      if (existing) return existing.store
      const mainPath = info?.mainWorktreePath ?? repoPath
      const commonDir = info?.commonDir ?? `${mainPath}/.git`
      return makeFakeRepoStore(repoPath, mainPath, commonDir).store
    },
  }
})

const { useApp } = await import('@renderer/state/appStore')
const { removeWorktree, removeWorktreeAndDeleteBranch } = await import('@renderer/state/actions/worktrees')

const MAIN = '/repos/demo'
const COMMON = '/repos/demo/.git'
const WT_A = '/repos/demo.worktrees/wt-a'
const WT_B = '/repos/demo.worktrees/wt-b'
const OTHER = '/repos/other'
const OTHER_COMMON = '/repos/other/.git'
const SHA = 'a'.repeat(40)

function makeWorktrees(): Worktree[] {
  return [
    { path: MAIN, name: 'demo', branch: 'main', sha: SHA, isMain: true, isBare: false, locked: false, prunable: false },
    { path: WT_A, name: 'wt-a', branch: 'feat/a', sha: SHA, isMain: false, isBare: false, locked: false, prunable: false },
    { path: WT_B, name: 'wt-b', branch: 'feat/b', sha: SHA, isMain: false, isBare: false, locked: false, prunable: false },
  ]
}

function makeBranch(name: string): Branch {
  return {
    name,
    shortName: name,
    sha: SHA,
    isLocal: true,
    isRemote: false,
    isCurrent: false,
    ahead: 0,
    behind: 0,
    gone: false,
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('worktree removal tab settlement', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    createdStores.clear()
    useApp.setState({
      tabs: [],
      activeTabId: null,
      repoStores: {},
      repoCommonDirs: {},
      savedAgentSessions: [],
    })
    inspectRepoMock.mockImplementation(async (dir: string) => {
      if (dir === MAIN) return makeRepoInfo(MAIN, MAIN, COMMON)
      if (dir === WT_A) return makeRepoInfo(WT_A, MAIN, COMMON)
      if (dir === WT_B) return makeRepoInfo(WT_B, MAIN, COMMON)
      if (dir === OTHER) return makeRepoInfo(OTHER, OTHER, OTHER_COMMON)
      return null
    })
    branchesApiMock.mockResolvedValue([makeBranch('main'), makeBranch('feat/a'), makeBranch('feat/b')])
    isAncestorApiMock.mockResolvedValue(true)
    removeWorktreeApiMock.mockResolvedValue(undefined)
    deleteBranchApiMock.mockResolvedValue(undefined)
  })

  it('preserves worktree B when the user switches to B while removing worktree A', async () => {
    const worktrees = makeWorktrees()
    const wtA = makeFakeRepoStore(WT_A, MAIN, COMMON, { worktrees })
    const wtB = makeFakeRepoStore(WT_B, MAIN, COMMON, { worktrees })
    const main = makeFakeRepoStore(MAIN, MAIN, COMMON, { worktrees })
    useApp.setState({
      tabs: [{ id: `repo:${WT_A}`, kind: 'repo', repoPath: WT_A, commonDir: COMMON, name: 'demo', worktree: 'wt-a' }],
      activeTabId: `repo:${WT_A}`,
      repoStores: { [WT_A]: wtA.store, [MAIN]: main.store },
    })

    const gate = deferred()
    removeWorktreeApiMock.mockImplementationOnce(async () => gate.promise)

    const removal = removeWorktree(wtA.store, worktrees[1]!)
    // Wait until removeWorktree IPC is in flight.
    await vi.waitFor(() => expect(removeWorktreeApiMock).toHaveBeenCalledTimes(1))

    // User opens worktree B in place while worktree A is still being deleted.
    await useApp.getState().openRepo(WT_B)
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([WT_B])
    expect(useApp.getState().activeTabId).toBe(`repo:${WT_B}`)

    // Reset inspect counter to verify settlement performs no redirect to MAIN.
    inspectRepoMock.mockClear()
    wtB.refresh.mockClear()
    main.refresh.mockClear()

    gate.resolve()
    await expect(removal).resolves.toBe(true)

    // Tab stays on worktree B; no redirect to the primary checkout happened.
    expect(inspectRepoMock).not.toHaveBeenCalled()
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([WT_B])
    expect(useApp.getState().activeTabId).toBe(`repo:${WT_B}`)

    // Worktree A was cleaned up and forgotten; surviving stores (B and MAIN) were refreshed, A was not.
    expect(deleteForCwdMock).toHaveBeenCalledWith(WT_A, { mainCwd: MAIN, branch: 'feat/a', worktreeName: 'wt-a' })
    expect(useApp.getState().repoStores[WT_A]).toBeUndefined()
    expect(wtA.refresh).not.toHaveBeenCalled()
    expect(wtB.refresh).toHaveBeenCalledWith('refs')
    expect(main.refresh).toHaveBeenCalledWith('refs')
  })

  it('performs no redundant redirect when the user opens the primary checkout mid-delete', async () => {
    const worktrees = makeWorktrees()
    const wtA = makeFakeRepoStore(WT_A, MAIN, COMMON, { worktrees })
    const main = makeFakeRepoStore(MAIN, MAIN, COMMON, { worktrees })
    useApp.setState({
      tabs: [{ id: `repo:${WT_A}`, kind: 'repo', repoPath: WT_A, commonDir: COMMON, name: 'demo', worktree: 'wt-a' }],
      activeTabId: `repo:${WT_A}`,
      repoStores: { [WT_A]: wtA.store, [MAIN]: main.store },
    })

    const gate = deferred()
    removeWorktreeApiMock.mockImplementationOnce(async () => gate.promise)

    const removal = removeWorktree(wtA.store, worktrees[1]!)
    await vi.waitFor(() => expect(removeWorktreeApiMock).toHaveBeenCalledTimes(1))

    // User opens the primary checkout while deletion is in flight.
    await useApp.getState().openRepo(MAIN)
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([MAIN])

    inspectRepoMock.mockClear()
    main.refresh.mockClear()

    gate.resolve()
    await expect(removal).resolves.toBe(true)

    // No redundant openRepo / inspect call.
    expect(inspectRepoMock).not.toHaveBeenCalled()
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([MAIN])
    expect(useApp.getState().activeTabId).toBe(`repo:${MAIN}`)
    expect(useApp.getState().repoStores[WT_A]).toBeUndefined()
    expect(wtA.refresh).not.toHaveBeenCalled()
    expect(main.refresh).toHaveBeenCalledWith('refs')
  })

  it('redirects to the primary checkout and keeps it active when worktree A is still the active tab', async () => {
    const worktrees = makeWorktrees()
    const wtA = makeFakeRepoStore(WT_A, MAIN, COMMON, { worktrees })
    const main = makeFakeRepoStore(MAIN, MAIN, COMMON, { worktrees })
    useApp.setState({
      tabs: [{ id: `repo:${WT_A}`, kind: 'repo', repoPath: WT_A, commonDir: COMMON, name: 'demo', worktree: 'wt-a' }],
      activeTabId: `repo:${WT_A}`,
      repoStores: { [WT_A]: wtA.store },
    })

    await expect(removeWorktree(wtA.store, worktrees[1]!)).resolves.toBe(true)

    expect(inspectRepoMock).toHaveBeenCalledWith(MAIN)
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([MAIN])
    expect(useApp.getState().activeTabId).toBe(`repo:${MAIN}`)
    expect(useApp.getState().repoStores[WT_A]).toBeUndefined()
    expect(useApp.getState().repoStores[MAIN]).toBe(main.store)
    expect(wtA.refresh).not.toHaveBeenCalled()
    expect(main.refresh).toHaveBeenCalledWith('refs')
  })

  it('redirects a backgrounded dead tab to the primary checkout without stealing focus from another active tab', async () => {
    const worktrees = makeWorktrees()
    const wtA = makeFakeRepoStore(WT_A, MAIN, COMMON, { worktrees })
    const main = makeFakeRepoStore(MAIN, MAIN, COMMON, { worktrees })
    const other = makeFakeRepoStore(OTHER, OTHER, OTHER_COMMON)
    useApp.setState({
      tabs: [
        { id: `repo:${WT_A}`, kind: 'repo', repoPath: WT_A, commonDir: COMMON, name: 'demo', worktree: 'wt-a' },
        { id: `repo:${OTHER}`, kind: 'repo', repoPath: OTHER, commonDir: OTHER_COMMON, name: 'other' },
      ],
      activeTabId: `repo:${WT_A}`,
      repoStores: { [WT_A]: wtA.store, [OTHER]: other.store },
    })

    const gate = deferred()
    removeWorktreeApiMock.mockImplementationOnce(async () => gate.promise)

    const removal = removeWorktree(wtA.store, worktrees[1]!)
    await vi.waitFor(() => expect(removeWorktreeApiMock).toHaveBeenCalledTimes(1))

    // User switches to another repository tab mid-delete, leaving wt-a's tab in the background.
    useApp.getState().activateTab(`repo:${OTHER}`)

    gate.resolve()
    await expect(removal).resolves.toBe(true)

    // Backgrounded wt-a tab is redirected in place to MAIN, while focus stays on OTHER.
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([MAIN, OTHER])
    expect(useApp.getState().activeTabId).toBe(`repo:${OTHER}`)
    expect(useApp.getState().repoStores[WT_A]).toBeUndefined()
    expect(wtA.refresh).not.toHaveBeenCalled()
    expect(main.refresh).toHaveBeenCalledWith('refs')
    expect(other.refresh).not.toHaveBeenCalled()
  })

  it('does not reopen a primary checkout tab if the user closed worktree A mid-delete', async () => {
    const worktrees = makeWorktrees()
    const wtA = makeFakeRepoStore(WT_A, MAIN, COMMON, { worktrees })
    const other = makeFakeRepoStore(OTHER, OTHER, OTHER_COMMON)
    useApp.setState({
      tabs: [
        { id: `repo:${WT_A}`, kind: 'repo', repoPath: WT_A, commonDir: COMMON, name: 'demo', worktree: 'wt-a' },
        { id: `repo:${OTHER}`, kind: 'repo', repoPath: OTHER, commonDir: OTHER_COMMON, name: 'other' },
      ],
      activeTabId: `repo:${WT_A}`,
      repoStores: { [WT_A]: wtA.store, [OTHER]: other.store },
    })

    const gate = deferred()
    removeWorktreeApiMock.mockImplementationOnce(async () => gate.promise)

    const removal = removeWorktree(wtA.store, worktrees[1]!)
    await vi.waitFor(() => expect(removeWorktreeApiMock).toHaveBeenCalledTimes(1))

    // User closes wt-a's tab mid-delete.
    useApp.getState().closeTab(`repo:${WT_A}`)
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([OTHER])

    gate.resolve()
    await expect(removal).resolves.toBe(true)

    expect(inspectRepoMock).not.toHaveBeenCalled()
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([OTHER])
    expect(useApp.getState().activeTabId).toBe(`repo:${OTHER}`)
    expect(deleteForCwdMock).toHaveBeenCalledWith(WT_A, { mainCwd: MAIN, branch: 'feat/a', worktreeName: 'wt-a' })
  })

  it('does not overwrite worktree B if the user switches to B while primary-checkout inspection is in flight', async () => {
    const worktrees = makeWorktrees()
    const wtA = makeFakeRepoStore(WT_A, MAIN, COMMON, { worktrees })
    const wtB = makeFakeRepoStore(WT_B, MAIN, COMMON, { worktrees })
    useApp.setState({
      tabs: [{ id: `repo:${WT_A}`, kind: 'repo', repoPath: WT_A, commonDir: COMMON, name: 'demo', worktree: 'wt-a' }],
      activeTabId: `repo:${WT_A}`,
      repoStores: { [WT_A]: wtA.store },
    })

    const mainInspectGate = deferred<RepoInfo | null>()
    inspectRepoMock.mockImplementation(async (dir: string) => {
      if (dir === MAIN) return mainInspectGate.promise
      if (dir === WT_B) return makeRepoInfo(WT_B, MAIN, COMMON)
      return null
    })

    const removal = removeWorktree(wtA.store, worktrees[1]!)
    // Wait until settleRemovedWorktree starts inspecting MAIN.
    await vi.waitFor(() => expect(inspectRepoMock).toHaveBeenCalledWith(MAIN))

    // User switches the tab to worktree B before MAIN inspection resolves.
    await useApp.getState().openRepo(WT_B)
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([WT_B])

    wtB.refresh.mockClear()
    mainInspectGate.resolve(makeRepoInfo(MAIN, MAIN, COMMON))
    await expect(removal).resolves.toBe(true)

    // Worktree B remains the open, active tab and gets refreshed.
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([WT_B])
    expect(useApp.getState().activeTabId).toBe(`repo:${WT_B}`)
    expect(useApp.getState().repoStores[WT_A]).toBeUndefined()
    expect(wtB.refresh).toHaveBeenCalledWith('refs')
  })

  it('falls back to closing the dead tab when redirecting to the primary checkout fails', async () => {
    const worktrees = makeWorktrees()
    const wtA = makeFakeRepoStore(WT_A, MAIN, COMMON, { worktrees })
    const other = makeFakeRepoStore(OTHER, OTHER, OTHER_COMMON)
    useApp.setState({
      tabs: [
        { id: `repo:${WT_A}`, kind: 'repo', repoPath: WT_A, commonDir: COMMON, name: 'demo', worktree: 'wt-a' },
        { id: `repo:${OTHER}`, kind: 'repo', repoPath: OTHER, commonDir: OTHER_COMMON, name: 'other' },
      ],
      activeTabId: `repo:${WT_A}`,
      repoStores: { [WT_A]: wtA.store, [OTHER]: other.store },
    })

    inspectRepoMock.mockResolvedValueOnce(null)

    await expect(removeWorktree(wtA.store, worktrees[1]!)).resolves.toBe(true)

    // Dead tab is closed and its store forgotten by cleanupRemovedWorktree.
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([OTHER])
    expect(useApp.getState().repoStores[WT_A]).toBeUndefined()
  })

  it('leaves the current tab alone when removing a non-open sibling worktree from the primary checkout', async () => {
    const worktrees = makeWorktrees()
    const main = makeFakeRepoStore(MAIN, MAIN, COMMON, { worktrees })
    const wtA = makeFakeRepoStore(WT_A, MAIN, COMMON, { worktrees })
    useApp.setState({
      tabs: [{ id: `repo:${MAIN}`, kind: 'repo', repoPath: MAIN, commonDir: COMMON, name: 'demo' }],
      activeTabId: `repo:${MAIN}`,
      repoStores: { [MAIN]: main.store, [WT_A]: wtA.store },
    })

    await expect(removeWorktree(main.store, worktrees[1]!)).resolves.toBe(true)

    expect(inspectRepoMock).not.toHaveBeenCalled()
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([MAIN])
    expect(useApp.getState().repoStores[WT_A]).toBeUndefined()
    expect(main.refresh).toHaveBeenCalledWith('refs')
    expect(wtA.refresh).not.toHaveBeenCalled()
  })

  it('preserves mid-delete switch to worktree B in removeWorktreeAndDeleteBranch (success and branch-delete failure)', async () => {
    const worktrees = makeWorktrees()
    const wtA = makeFakeRepoStore(WT_A, MAIN, COMMON, { worktrees })
    const wtB = makeFakeRepoStore(WT_B, MAIN, COMMON, { worktrees })
    useApp.setState({
      tabs: [{ id: `repo:${WT_A}`, kind: 'repo', repoPath: WT_A, commonDir: COMMON, name: 'demo', worktree: 'wt-a' }],
      activeTabId: `repo:${WT_A}`,
      repoStores: { [WT_A]: wtA.store },
    })

    const gate = deferred()
    removeWorktreeApiMock.mockImplementationOnce(async () => gate.promise)

    const removal = removeWorktreeAndDeleteBranch(wtA.store, worktrees[1]!, 'feat/a')
    await vi.waitFor(() => expect(removeWorktreeApiMock).toHaveBeenCalledTimes(1))

    await useApp.getState().openRepo(WT_B)
    inspectRepoMock.mockClear()
    wtB.refresh.mockClear()

    gate.resolve()
    await expect(removal).resolves.toBe(true)

    expect(deleteBranchApiMock).toHaveBeenCalledWith(MAIN, 'feat/a', { force: true })
    expect(inspectRepoMock).not.toHaveBeenCalled()
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([WT_B])
    expect(useApp.getState().activeTabId).toBe(`repo:${WT_B}`)
    expect(wtB.refresh).toHaveBeenCalledWith('refs')

    // Also verify branch-delete error path preserves mid-delete switch.
    const wtA2 = makeFakeRepoStore(WT_A, MAIN, COMMON, { worktrees })
    useApp.setState({
      tabs: [{ id: `repo:${WT_A}`, kind: 'repo', repoPath: WT_A, commonDir: COMMON, name: 'demo', worktree: 'wt-a' }],
      activeTabId: `repo:${WT_A}`,
      repoStores: { [WT_A]: wtA2.store },
    })

    const gate2 = deferred()
    removeWorktreeApiMock.mockImplementationOnce(async () => gate2.promise)
    deleteBranchApiMock.mockRejectedValueOnce(new Error('cannot delete branch'))

    const removal2 = removeWorktreeAndDeleteBranch(wtA2.store, worktrees[1]!, 'feat/a')
    await vi.waitFor(() => expect(removeWorktreeApiMock).toHaveBeenCalledTimes(2))

    await useApp.getState().openRepo(WT_B)
    inspectRepoMock.mockClear()
    wtB.refresh.mockClear()

    gate2.resolve()
    await expect(removal2).resolves.toBe(false)

    expect(reportErrorMock).toHaveBeenCalled()
    expect(inspectRepoMock).not.toHaveBeenCalled()
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([WT_B])
    expect(wtB.refresh).toHaveBeenCalledWith('refs')
  })

  it('matches paths across trailing separators when settling the active worktree tab', async () => {
    const worktrees = makeWorktrees()
    const wtA = makeFakeRepoStore(WT_A, MAIN, COMMON, { worktrees })
    const main = makeFakeRepoStore(MAIN, MAIN, COMMON, { worktrees })
    useApp.setState({
      tabs: [{ id: `repo:${WT_A}/`, kind: 'repo', repoPath: `${WT_A}/`, commonDir: COMMON, name: 'demo', worktree: 'wt-a' }],
      activeTabId: `repo:${WT_A}/`,
      repoStores: { [WT_A]: wtA.store },
    })

    await expect(removeWorktree(wtA.store, worktrees[1]!)).resolves.toBe(true)

    expect(inspectRepoMock).toHaveBeenCalledWith(MAIN)
    expect(useApp.getState().tabs.map((tab) => (tab.kind === 'repo' ? tab.repoPath : tab.id))).toEqual([MAIN])
    expect(useApp.getState().activeTabId).toBe(`repo:${MAIN}`)
    expect(main.refresh).toHaveBeenCalledWith('refs')
  })
})
