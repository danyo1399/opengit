import type { Stash, WorkingTreeStatus } from '@opengit/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'

const statusMock = vi.fn<() => Promise<WorkingTreeStatus>>()
const stashesMock = vi.fn<() => Promise<Stash[]>>()
const defaultBranchOverrideMock = vi.fn<() => Promise<string | null>>(async () => null)
const branchBaseMock = vi.fn<() => Promise<string | null>>(async () => 'refs/heads/main')
const checkTargetConflictsMock = vi.fn(async () => null)
const refsMock = vi.fn(async () => [
  { name: 'refs/heads/main', shortName: 'main', type: 'local' as const, sha: '1'.repeat(40) },
  { name: 'refs/heads/develop', shortName: 'develop', type: 'local' as const, sha: '1'.repeat(40) },
])

vi.mock('@renderer/api/client', () => ({
  api: {
    repo: {
      inspect: vi.fn(async () => null),
    },
    git: {
      status: () => statusMock(),
      operation: vi.fn(async () => null),
      refs: () => refsMock(),
      branches: vi.fn(async () => []),
      tags: vi.fn(async () => []),
      remotes: vi.fn(async () => []),
      stashes: () => stashesMock(),
      worktrees: vi.fn(async () => []),
      submodules: vi.fn(async () => []),
      gitflowConfig: vi.fn(async () => null),
      defaultBranchOverride: () => defaultBranchOverrideMock(),
      branchBase: () => branchBaseMock(),
      log: vi.fn(async () => []),
      checkTargetConflicts: () => checkTargetConflictsMock(),
      detectOverlaps: vi.fn(async () => null),
    },
  },
  errorMessage: (error: Error) => error.message,
}))

const { createRepoStore } = await import('@renderer/state/repoStore')

const sha = '1'.repeat(40)
const statusResult: WorkingTreeStatus = {
  head: { type: 'branch', name: 'main', sha },
  files: [],
  clean: true,
  stagedCount: 0,
  unstagedCount: 0,
  untrackedCount: 0,
  conflictCount: 0,
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe('repoStore refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value)
      },
      removeItem: (key: string) => {
        storage.delete(key)
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('preserves a pending heavy refresh when a light worktree refresh arrives mid-flight', async () => {
    const store = createRepoStore('/repo', () => DEFAULT_SETTINGS)

    statusMock.mockResolvedValueOnce(statusResult)
    stashesMock.mockResolvedValueOnce([])
    await store.getState().refresh('refs')
    expect(store.getState().stashes).toEqual([])

    const heavyStatus = deferred<WorkingTreeStatus>()
    const lightStatus = deferred<WorkingTreeStatus>()
    const autostash: Stash = {
      index: 0,
      sha: '2'.repeat(40),
      message: 'On main: autostash',
      branch: 'main',
      baseSha: sha,
      date: 1_700_000_000_000,
      untracked: true,
    }
    statusMock.mockReturnValueOnce(heavyStatus.promise).mockReturnValueOnce(lightStatus.promise)
    stashesMock.mockResolvedValueOnce([autostash])

    const heavyRefresh = store.getState().refresh('refs')
    const lightRefresh = store.getState().refresh('worktree')

    heavyStatus.resolve(statusResult)
    lightStatus.resolve(statusResult)
    await Promise.all([heavyRefresh, lightRefresh])

    expect(store.getState().stashes).toEqual([autostash])
  })

  it('invalidates cached branchBase and re-runs conflict checks when defaultBranchOverride changes', async () => {
    const store = createRepoStore('/repo', () => ({ ...DEFAULT_SETTINGS, predictTargetConflicts: true }))
    store.getState().setRefVisibility({ ...store.getState().refVisibility, auto: true })

    statusMock.mockResolvedValue({
      ...statusResult,
      head: { type: 'branch', name: 'feat/test', sha },
    })
    stashesMock.mockResolvedValue([])
    defaultBranchOverrideMock.mockResolvedValueOnce(null)
    branchBaseMock.mockResolvedValueOnce('refs/heads/main')

    await store.getState().refresh('refs')
    expect(store.getState().defaultBranchOverride).toBeNull()
    expect(store.getState().branchBase).toEqual({ branch: 'feat/test', ref: 'refs/heads/main' })
    expect(branchBaseMock).toHaveBeenCalledTimes(1)
    expect(checkTargetConflictsMock).toHaveBeenCalledTimes(1)

    // A second refresh with unchanged override reuses cached branchBase.
    defaultBranchOverrideMock.mockResolvedValueOnce(null)
    await store.getState().refresh('refs')
    expect(branchBaseMock).toHaveBeenCalledTimes(1)

    // Changing defaultBranchOverride invalidates branchBase cache and triggers fresh branchBase + conflict check.
    defaultBranchOverrideMock.mockResolvedValueOnce('develop')
    branchBaseMock.mockResolvedValueOnce('refs/heads/develop')
    await store.getState().refresh('refs')
    expect(store.getState().defaultBranchOverride).toBe('develop')
    expect(store.getState().branchBase).toEqual({ branch: 'feat/test', ref: 'refs/heads/develop' })
    expect(branchBaseMock).toHaveBeenCalledTimes(2)
    expect(checkTargetConflictsMock).toHaveBeenCalledTimes(3)
  })
})
