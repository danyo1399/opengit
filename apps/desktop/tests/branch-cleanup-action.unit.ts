import type { MergedBranchCandidate, RefSnapshot } from '@opengit/core'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import type { StoreApi } from 'zustand'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoState } from '@renderer/state/repoStore'

const isWorktreeCleanMock = vi.fn(async (_repoPath: string, _wtPath: string): Promise<boolean> => true)
const removeWorktreeMock = vi.fn(async (_repoPath: string, _wtPath: string, _options?: { force?: boolean }) => undefined)
const deleteBranchMock = vi.fn(async (_repoPath: string, _name: string, _options?: { force?: boolean; remote?: string }) => undefined)
const promptMock = vi.fn(async (_options: unknown): Promise<boolean | null> => true)
const toastMock = vi.fn()
const snapshotRefsMock = vi.fn(async (): Promise<RefSnapshot> => ({
  head: { type: 'branch', name: 'main', sha: '1'.repeat(40) },
  refs: { 'refs/heads/main': '1'.repeat(40) },
  timestamp: 1,
}))
const restoreSnapshotMock = vi.fn(async () => undefined)
const closeWorktreeTerminalsMock = vi.fn(() => [])
const stopWorktreeAgentChatsMock = vi.fn(async () => undefined)
const cleanupRemovedWorktreeMock = vi.fn(async () => undefined)
const runningAgentsInWorktreeMock = vi.fn(async () => ({ agentSessions: 0, agentChats: 0 }))
const preserveSavedAgentSessionsMock = vi.fn()

vi.mock('@renderer/api/client', () => ({
  api: {
    git: {
      isWorktreeClean: isWorktreeCleanMock,
      removeWorktree: removeWorktreeMock,
      deleteBranch: deleteBranchMock,
    },
  },
  errorMessage: (error: Error) => error.message,
}))

vi.mock('@renderer/state/appStore', () => ({
  useApp: {
    getState: () => ({ preserveSavedAgentSessions: preserveSavedAgentSessionsMock }),
  },
}))

vi.mock('@renderer/state/run', () => ({
  snapshotRefs: snapshotRefsMock,
  restoreSnapshot: restoreSnapshotMock,
}))

vi.mock('@renderer/state/uiStore', () => ({
  toast: toastMock,
}))

vi.mock('@renderer/ui/prompt', () => ({
  prompt: promptMock,
}))

vi.mock('@renderer/state/actions/worktrees', () => ({
  closeWorktreeTerminals: closeWorktreeTerminalsMock,
  stopWorktreeAgentChats: stopWorktreeAgentChatsMock,
  cleanupRemovedWorktree: cleanupRemovedWorktreeMock,
  runningAgentsInWorktree: runningAgentsInWorktreeMock,
}))

const { deleteMergedBranches } = await import('@renderer/state/actions/branchCleanup')

function makeCandidate(overrides: Partial<MergedBranchCandidate> = {}): MergedBranchCandidate {
  const name = overrides.name ?? 'feat/example'
  const isRemote = overrides.isRemote ?? false
  return {
    name,
    shortName: isRemote ? name.slice(name.indexOf('/') + 1) : name,
    fullRef: isRemote ? `refs/remotes/${name}` : `refs/heads/${name}`,
    sha: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
    isLocal: !isRemote,
    isRemote,
    ...(isRemote ? { remote: name.slice(0, name.indexOf('/')) } : {}),
    isCurrent: false,
    gone: false,
    isTargetCounterpart: false,
    isDefaultBranch: false,
    matchKind: 'ancestor',
    unmergedCommitCount: 0,
    commitDate: 1_700_000_000_000,
    authorName: 'Ada Lovelace',
    summary: 'Implement feature',
    ...overrides,
  }
}

function makeStore() {
  const pushUndo = vi.fn()
  const refresh = vi.fn(async () => undefined)
  const state = {
    path: '/repo',
    refresh,
    pushUndo,
  } as unknown as RepoState
  return {
    store: { getState: () => state } as StoreApi<RepoState>,
    refresh,
    pushUndo,
  }
}

describe('deleteMergedBranches with worktrees', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    isWorktreeCleanMock.mockResolvedValue(true)
    removeWorktreeMock.mockResolvedValue(undefined)
    deleteBranchMock.mockResolvedValue(undefined)
    promptMock.mockResolvedValue(true)
    runningAgentsInWorktreeMock.mockResolvedValue({ agentSessions: 0, agentChats: 0 })
  })

  it('ignores worktree-backed branches when includeWorktrees is not enabled', async () => {
    const { store } = makeStore()
    const wt = makeCandidate({ name: 'feat/wt', worktreePath: '/repo-wt', worktreeName: 'repo-wt' })

    const result = await deleteMergedBranches(store, [wt])
    expect(result).toBeNull()
    expect(isWorktreeCleanMock).not.toHaveBeenCalled()
    expect(promptMock).not.toHaveBeenCalled()
    expect(removeWorktreeMock).not.toHaveBeenCalled()
    expect(deleteBranchMock).not.toHaveBeenCalled()
  })

  it('skips dirty worktrees before confirmation and warns without opening the dialog when nothing clean remains', async () => {
    const { store } = makeStore()
    const dirtyWt = makeCandidate({ name: 'feat/dirty', worktreePath: '/repo-dirty', worktreeName: 'repo-dirty' })
    isWorktreeCleanMock.mockResolvedValue(false)

    const result = await deleteMergedBranches(store, [dirtyWt], { includeWorktrees: true })

    expect(isWorktreeCleanMock).toHaveBeenCalledWith('/repo', '/repo-dirty')
    expect(promptMock).not.toHaveBeenCalled()
    expect(removeWorktreeMock).not.toHaveBeenCalled()
    expect(deleteBranchMock).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenCalledWith('warning', expect.stringContaining('1 dirty worktree'), expect.stringContaining('feat/dirty'))
    expect(result).toEqual({
      deletedRefs: [],
      deletedLocal: [],
      deletedRemote: [],
      removedWorktrees: [],
      skippedDirty: [dirtyWt],
      failed: [],
    })
  })

  it('removes clean worktrees without --force, force-deletes branches, warns about dirty/destructive/undo, and records Undo', async () => {
    const { store, refresh, pushUndo } = makeStore()
    const cleanWt = makeCandidate({ name: 'feat/clean-wt', worktreePath: '/repo-clean', worktreeName: 'repo-clean' })
    const dirtyWt = makeCandidate({ name: 'feat/dirty-wt', worktreePath: '/repo-dirty', worktreeName: 'repo-dirty' })
    const plain = makeCandidate({ name: 'feat/plain' })

    isWorktreeCleanMock.mockImplementation(async (_repoPath, wtPath) => wtPath === '/repo-clean')

    const callOrder: string[] = []
    removeWorktreeMock.mockImplementation(async (_repoPath, wtPath) => {
      callOrder.push(`removeWorktree:${wtPath}`)
    })
    deleteBranchMock.mockImplementation(async (_repoPath, name) => {
      callOrder.push(`deleteBranch:${name}`)
    })

    const onBranchDeleted = vi.fn()
    const result = await deleteMergedBranches(store, [cleanWt, dirtyWt, plain], {
      includeWorktrees: true,
      onBranchDeleted,
    })

    // Confirm dialog copy includes dirty skip warning, destructive worktree warning, undo limitation, and worktree path list.
    expect(promptMock).toHaveBeenCalledTimes(1)
    const promptOpts = promptMock.mock.calls[0][0] as { title: string; submitLabel: string; danger: boolean; body: ReactElement }
    expect(promptOpts.danger).toBe(true)
    expect(promptOpts.title).toContain('2 branches')
    expect(promptOpts.title).toContain('1 worktree')
    const html = renderToStaticMarkup(promptOpts.body)
    expect(html).toContain('cleanup-confirm-dirty-warning')
    expect(html).toContain('feat/dirty-wt')
    expect(html).toContain('cleanup-confirm-worktree-warning')
    expect(html).toContain('Destructive action')
    expect(html).toContain('not</strong> restore removed worktree directories or registrations')
    expect(html).toContain('cleanup-confirm-worktree-list')
    expect(html).toContain('/repo-clean')

    // Worktree removed without --force before deleting branch with --force.
    expect(removeWorktreeMock).toHaveBeenCalledTimes(1)
    expect(removeWorktreeMock).toHaveBeenCalledWith('/repo', '/repo-clean')
    expect(deleteBranchMock).toHaveBeenCalledWith('/repo', 'feat/clean-wt', { force: true })
    expect(deleteBranchMock).toHaveBeenCalledWith('/repo', 'feat/plain', { force: true })
    expect(callOrder).toEqual([
      'removeWorktree:/repo-clean',
      'deleteBranch:feat/clean-wt',
      'deleteBranch:feat/plain',
    ])
    expect(cleanupRemovedWorktreeMock).toHaveBeenCalledWith('/repo-clean', {
      mainCwd: '/repo',
      branch: 'feat/clean-wt',
      worktreeName: 'repo-clean',
    })
    expect(onBranchDeleted).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledWith('refs')

    // Undo entry restores ref snapshot and documents that worktrees are not restored.
    expect(pushUndo).toHaveBeenCalledTimes(1)
    const undoEntry = pushUndo.mock.calls[0][0] as { description: string; undo: () => Promise<void> }
    expect(undoEntry.description).toContain('Removed worktree directories and registrations are not restored.')
    await undoEntry.undo()
    expect(restoreSnapshotMock).toHaveBeenCalledWith(store, expect.any(Object), 'refs')

    expect(result).toEqual({
      deletedRefs: [cleanWt.fullRef, plain.fullRef],
      deletedLocal: [cleanWt, plain],
      deletedRemote: [],
      removedWorktrees: [cleanWt],
      skippedDirty: [dirtyWt],
      failed: [],
    })
  })

  it('does not delete the branch if worktree removal fails and continues deleting remaining branches', async () => {
    const { store } = makeStore()
    const failingWt = makeCandidate({ name: 'feat/wt-fail', worktreePath: '/repo-fail', worktreeName: 'repo-fail' })
    const plain = makeCandidate({ name: 'feat/plain' })

    removeWorktreeMock.mockRejectedValueOnce(new Error('contains modified or untracked files'))

    const result = await deleteMergedBranches(store, [failingWt, plain], { includeWorktrees: true })

    expect(removeWorktreeMock).toHaveBeenCalledWith('/repo', '/repo-fail')
    expect(deleteBranchMock).not.toHaveBeenCalledWith('/repo', 'feat/wt-fail', expect.anything())
    expect(deleteBranchMock).toHaveBeenCalledWith('/repo', 'feat/plain', { force: true })
    expect(result?.deletedLocal).toEqual([plain])
    expect(result?.removedWorktrees).toEqual([])
    expect(result?.failed).toEqual([{ branch: failingWt, error: 'contains modified or untracked files' }])
    expect(toastMock).toHaveBeenCalledWith('warning', expect.stringContaining('Deleted 1 of 2 branches'), expect.stringContaining('feat/wt-fail'))
  })
})
