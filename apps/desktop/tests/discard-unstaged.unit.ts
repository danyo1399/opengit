import type { FileChange } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoState, UndoEntry } from '@renderer/state/repoStore'

const discardMock = vi.fn(async () => undefined)
const discardAllMock = vi.fn(async () => undefined)
const backupWorktreeMock = vi.fn(async () => 'b'.repeat(40))
const restoreWorktreeMock = vi.fn(async () => undefined)
const confirmMock = vi.fn(async () => true)
const runOperationMock = vi.fn(async (_store: StoreApi<RepoState>, _title: string, fn: () => Promise<void>) => {
  await fn()
  return true
})
let confirmDiscardAllSetting = true

vi.mock('@renderer/api/client', () => ({
  api: {
    git: {
      discard: discardMock,
      discardAll: discardAllMock,
      backupWorktree: backupWorktreeMock,
      restoreWorktree: restoreWorktreeMock,
    },
  },
  errorMessage: (error: Error) => error.message,
}))

vi.mock('@renderer/state/appStore', () => ({
  useApp: {
    getState: () => ({ settings: { confirmDiscardAll: confirmDiscardAllSetting, editor: '' } }),
  },
}))

vi.mock('@renderer/state/run', () => ({
  runOperation: runOperationMock,
  runTracked: vi.fn(),
}))

vi.mock('@renderer/state/uiStore', () => ({
  toast: vi.fn(),
}))

vi.mock('@renderer/ui/confirm', () => ({
  confirm: confirmMock,
}))

vi.mock('@renderer/ui/prompt', () => ({
  prompt: vi.fn(async () => null),
}))

const { discardAll, discardAllUnstaged, discardPaths } = await import('@renderer/state/actions/worktree')
const { changeGroupMenu } = await import('@renderer/state/actions/fileMenus')

function makeChange(path: string, overrides: Partial<FileChange> = {}): FileChange {
  return {
    path,
    indexStatus: ' ',
    worktreeStatus: 'M',
    kind: 'modified',
    staged: false,
    unstaged: true,
    untracked: false,
    conflicted: false,
    ...overrides,
  }
}

function makeStore(files: FileChange[]) {
  const pushed: UndoEntry[] = []
  const refresh = vi.fn(async () => undefined)
  const state = {
    path: '/repo',
    status: {
      head: { type: 'branch', name: 'main', sha: '1'.repeat(40) },
      clean: files.length === 0,
      files,
    },
    pushUndo: (entry: UndoEntry) => pushed.push(entry),
    refresh,
  } as unknown as RepoState
  return {
    store: { getState: () => state } as StoreApi<RepoState>,
    pushed,
    refresh,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  confirmDiscardAllSetting = true
  confirmMock.mockResolvedValue(true)
  backupWorktreeMock.mockResolvedValue('b'.repeat(40))
})

describe('changeGroupMenu discard actions', () => {
  it('offers unstaged discard in the unstaged group menu (unfiltered, filtered, empty) and omits it from staged', () => {
    const unstaged = makeChange('src/a.ts')
    const staged = makeChange('src/s.ts', { staged: true, unstaged: false, indexStatus: 'M', worktreeStatus: ' ' })
    const { store } = makeStore([unstaged, staged])

    const unstagedMenu = changeGroupMenu(store, 'unstaged', [unstaged])
    expect(unstagedMenu[0]?.label).toBe('Create patch from all unstaged changes')
    const discardItem = unstagedMenu.find((item) => item.label === 'Discard all unstaged changes…')
    expect(discardItem).toBeDefined()
    expect(discardItem?.danger).toBe(true)
    expect(discardItem?.disabled).toBe(false)

    const filteredMenu = changeGroupMenu(store, 'unstaged', [unstaged], { filtered: true })
    const filteredDiscard = filteredMenu.find((item) => item.label === 'Discard unstaged changes of 1 matching file…')
    expect(filteredDiscard).toBeDefined()
    expect(filteredDiscard?.danger).toBe(true)
    expect(filteredDiscard?.disabled).toBe(false)

    const emptyMenu = changeGroupMenu(store, 'unstaged', [])
    expect(emptyMenu.find((item) => item.label === 'Discard all unstaged changes…')?.disabled).toBe(true)

    const stagedMenu = changeGroupMenu(store, 'staged', [staged])
    expect(stagedMenu.some((item) => item.label?.toLowerCase().includes('discard'))).toBe(false)
  })
})

describe('discardAllUnstaged', () => {
  it('confirms keeping staged changes, calls discardAll without includeStaged, and pushes worktree-only undo/redo', async () => {
    const files = [
      makeChange('staged.txt', { staged: true, unstaged: false, indexStatus: 'M', worktreeStatus: ' ' }),
      makeChange('both.txt', { staged: true, unstaged: true, indexStatus: 'M', worktreeStatus: 'M' }),
      makeChange('untracked.txt', { unstaged: false, untracked: true, worktreeStatus: '?', indexStatus: '?' }),
    ]
    const { store, pushed } = makeStore(files)

    await expect(discardAllUnstaged(store)).resolves.toBe(true)
    expect(confirmMock).toHaveBeenCalledWith({
      title: 'Discard all unstaged changes?',
      description: 'Unstaged changes to 2 files will be lost for good. 1 untracked file will be deleted. Staged changes will be kept.',
      confirmLabel: 'Discard unstaged',
      danger: true,
    })
    expect(discardAllMock).toHaveBeenCalledWith('/repo')
    expect(discardMock).not.toHaveBeenCalled()
    expect(pushed).toHaveLength(1)

    await pushed[0]?.undo()
    expect(restoreWorktreeMock).toHaveBeenCalledWith('/repo', 'b'.repeat(40), { mode: 'worktree', paths: undefined })

    await pushed[0]?.redo()
    expect(discardAllMock).toHaveBeenCalledTimes(2)
  })

  it('targets only unstaged paths via git.discard when conflicted files are present', async () => {
    const files = [
      makeChange('conflict.txt', { conflicted: true, unstaged: false, kind: 'conflicted', indexStatus: 'U', worktreeStatus: 'U' }),
      makeChange('unstaged.txt'),
    ]
    const { store, pushed } = makeStore(files)

    await expect(discardAllUnstaged(store)).resolves.toBe(true)
    expect(discardMock).toHaveBeenCalledWith('/repo', ['unstaged.txt'])
    expect(discardAllMock).not.toHaveBeenCalled()

    await pushed[0]?.undo()
    expect(restoreWorktreeMock).toHaveBeenCalledWith('/repo', 'b'.repeat(40), { mode: 'worktree', paths: ['unstaged.txt'] })
  })

  it('returns false without calling git when there are only staged files or user cancels', async () => {
    const stagedOnly = makeStore([makeChange('staged.txt', { staged: true, unstaged: false, indexStatus: 'M', worktreeStatus: ' ' })])
    await expect(discardAllUnstaged(stagedOnly.store)).resolves.toBe(false)
    expect(confirmMock).not.toHaveBeenCalled()
    expect(discardAllMock).not.toHaveBeenCalled()

    confirmMock.mockResolvedValueOnce(false)
    const withUnstaged = makeStore([makeChange('unstaged.txt')])
    await expect(discardAllUnstaged(withUnstaged.store)).resolves.toBe(false)
    expect(discardAllMock).not.toHaveBeenCalled()
  })
})

describe('discardAll', () => {
  it('states staged and unstaged scope and calls discardAll with includeStaged: true', async () => {
    const files = [
      makeChange('staged.txt', { staged: true, unstaged: false, indexStatus: 'M', worktreeStatus: ' ' }),
      makeChange('unstaged.txt'),
    ]
    const { store, pushed } = makeStore(files)

    await expect(discardAll(store)).resolves.toBe(true)
    expect(confirmMock).toHaveBeenCalledWith({
      title: 'Discard all changes?',
      description: 'Staged and unstaged changes to 2 files will be lost for good.',
      confirmLabel: 'Discard all',
      danger: true,
    })
    expect(discardAllMock).toHaveBeenCalledWith('/repo', { includeStaged: true })

    await pushed[0]?.undo()
    expect(restoreWorktreeMock).toHaveBeenCalledWith('/repo', 'b'.repeat(40))

    await pushed[0]?.redo()
    expect(discardAllMock).toHaveBeenLastCalledWith('/repo', { includeStaged: true })
  })
})

describe('discardPaths', () => {
  it('skips staged-only files by default and includes originalPath for staged renames when includeStaged is true', async () => {
    const stagedRename = makeChange('new.txt', {
      originalPath: 'old.txt',
      kind: 'renamed',
      staged: true,
      unstaged: false,
      indexStatus: 'R',
      worktreeStatus: ' ',
    })
    const unstaged = makeChange('a.txt')
    const { store, pushed } = makeStore([stagedRename, unstaged])

    // Default (unstaged-only) ignores stagedRename
    await expect(discardPaths(store, ['new.txt'])).resolves.toBe(false)
    expect(discardMock).not.toHaveBeenCalled()

    await expect(discardPaths(store, ['a.txt'])).resolves.toBe(true)
    expect(discardMock).toHaveBeenLastCalledWith('/repo', ['a.txt'], undefined)
    await pushed[0]?.undo()
    expect(restoreWorktreeMock).toHaveBeenLastCalledWith('/repo', 'b'.repeat(40), { mode: 'worktree', paths: ['a.txt'] })

    // includeStaged: true includes both old.txt and new.txt and restores with mode: 'all'
    await expect(discardPaths(store, ['new.txt'], { includeStaged: true })).resolves.toBe(true)
    expect(confirmMock).toHaveBeenLastCalledWith({
      title: 'Discard changes?',
      description: 'Staged changes to 1 file will be lost for good.',
      confirmLabel: 'Discard',
      danger: true,
    })
    expect(discardMock).toHaveBeenLastCalledWith('/repo', ['new.txt', 'old.txt'], { includeStaged: true })
    await pushed[1]?.undo()
    expect(restoreWorktreeMock).toHaveBeenLastCalledWith('/repo', 'b'.repeat(40), { mode: 'all', paths: ['new.txt', 'old.txt'] })
  })
})
