import type { FileChange, FileDiff } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { describe, expect, it, vi } from 'vitest'
import type { RepoState } from '@renderer/state/repoStore'
import type { DiffListEntry } from '@renderer/util/fileTree'

vi.mock('@renderer/api/client', () => ({ api: {}, errorMessage: (error: Error) => error.message }))
vi.mock('@renderer/state/appStore', () => ({ useApp: { getState: () => ({ settings: { editor: '' } }) } }))
vi.mock('@renderer/state/actions', () => ({
  copyText: vi.fn(),
  deleteFile: vi.fn(),
  discardPaths: vi.fn(),
  ignoreFile: vi.fn(),
  ignoreFolder: vi.fn(),
  newFile: vi.fn(),
  openFileInDiffTool: vi.fn(),
  openInTerminal: vi.fn(),
  runOperation: vi.fn(),
  saveWorkingTreePatch: vi.fn(),
  stagePaths: vi.fn(),
  stashPaths: vi.fn(),
  unstagePaths: vi.fn(),
}))
vi.mock('@renderer/state/actions/github', () => ({ openProposal: vi.fn() }))
vi.mock('@renderer/state/actions/worktrees', () => ({
  findWorktreeInCommitGraph: vi.fn(),
  removeWorktree: vi.fn(),
  removeWorktreeAndDeleteBranch: vi.fn(),
  resolveWorktreeSha: vi.fn(),
}))
vi.mock('@renderer/ui/prompt', () => ({ prompt: vi.fn(async () => null) }))

const { addFilesToChat } = await import('@renderer/state/actions/chatContext')
const { commitFileMenu, commitFolderMenu, folderMenu } = await import('@renderer/state/actions/fileMenus')

function makeStore() {
  const addChatContext = vi.fn()
  const state = {
    path: '/repo',
    status: {
      head: { type: 'branch', name: 'main', sha: '1'.repeat(40) },
      clean: false,
      files: [],
    },
    addChatContext,
  } as unknown as RepoState
  return {
    store: { getState: () => state } as StoreApi<RepoState>,
    addChatContext,
  }
}

function makeChange(path: string, originalPath?: string): FileChange {
  return {
    path,
    ...(originalPath ? { originalPath } : {}),
    indexStatus: ' ',
    worktreeStatus: 'M',
    kind: 'modified',
    staged: false,
    unstaged: true,
    untracked: false,
    conflicted: false,
  }
}

function makeDiff(path: string, oldPath = path, status: FileDiff['status'] = 'modified'): FileDiff {
  return {
    path,
    oldPath,
    status,
    binary: false,
    additions: 1,
    deletions: 0,
    hunks: [],
    isImage: false,
    truncated: false,
  }
}

describe('addFilesToChat', () => {
  it('attaches multiple files in one call and omits originalPath when absent', () => {
    const { store, addChatContext } = makeStore()
    addFilesToChat(store, [
      { path: 'src/a.ts' },
      { path: 'src/renamed.ts', originalPath: 'src/old.ts' },
    ])

    expect(addChatContext).toHaveBeenCalledTimes(1)
    expect(addChatContext).toHaveBeenCalledWith([
      { kind: 'file', path: 'src/a.ts' },
      { kind: 'file', path: 'src/renamed.ts', originalPath: 'src/old.ts' },
    ])
  })

  it('does nothing when given an empty list', () => {
    const { store, addChatContext } = makeStore()
    addFilesToChat(store, [])
    expect(addChatContext).not.toHaveBeenCalled()
  })
})

describe('folderMenu', () => {
  it.each(['unstaged', 'staged', 'conflicted'] as const)('offers "Add to chat" for %s folders and attaches files under it', (side) => {
    const { store, addChatContext } = makeStore()
    const files = [makeChange('src/a.ts'), makeChange('src/nested/b.ts', 'src/nested/old-b.ts')]
    const items = folderMenu(store, 'src', files, side)
    const addItem = items.find((item) => item.label === 'Add to chat')

    expect(addItem).toBeDefined()
    expect(addItem?.disabled).toBeFalsy()
    expect(items[0]?.type).not.toBe('separator')

    addItem?.onSelect?.()
    expect(addChatContext).toHaveBeenCalledWith([
      { kind: 'file', path: 'src/a.ts' },
      { kind: 'file', path: 'src/nested/b.ts', originalPath: 'src/nested/old-b.ts' },
    ])
  })

  it('disables "Add to chat" when the folder has no files', () => {
    const { store } = makeStore()
    const items = folderMenu(store, 'src', [], 'unstaged')
    const addItem = items.find((item) => item.label === 'Add to chat')
    expect(addItem?.disabled).toBe(true)
  })
})

describe('commitFileMenu', () => {
  it('offers "Add to chat" and sets originalPath only when oldPath differs from path', () => {
    const { store, addChatContext } = makeStore()

    const modifiedEntry: DiffListEntry<FileDiff> = { path: 'src/app.ts', diff: makeDiff('src/app.ts') }
    commitFileMenu(store, modifiedEntry).find((item) => item.label === 'Add to chat')?.onSelect?.()
    expect(addChatContext).toHaveBeenLastCalledWith({ kind: 'file', path: 'src/app.ts' })

    const renamedEntry: DiffListEntry<FileDiff> = { path: 'src/new.ts', diff: makeDiff('src/new.ts', 'src/old.ts', 'renamed') }
    commitFileMenu(store, renamedEntry).find((item) => item.label === 'Add to chat')?.onSelect?.()
    expect(addChatContext).toHaveBeenLastCalledWith({ kind: 'file', path: 'src/new.ts', originalPath: 'src/old.ts' })

    const unchangedEntry: DiffListEntry<FileDiff> = { path: 'docs/readme.md' }
    commitFileMenu(store, unchangedEntry).find((item) => item.label === 'Add to chat')?.onSelect?.()
    expect(addChatContext).toHaveBeenLastCalledWith({ kind: 'file', path: 'docs/readme.md' })
  })
})

describe('commitFolderMenu', () => {
  it('offers "Add to chat" and attaches all entries under the folder', () => {
    const { store, addChatContext } = makeStore()
    const entries: DiffListEntry<FileDiff>[] = [
      { path: 'src/app.ts', diff: makeDiff('src/app.ts') },
      { path: 'src/nested/new.ts', diff: makeDiff('src/nested/new.ts', 'src/nested/old.ts', 'renamed') },
      { path: 'src/unchanged.ts' },
    ]
    const items = commitFolderMenu(store, 'src', entries)
    const addItem = items.find((item) => item.label === 'Add to chat')

    expect(addItem).toBeDefined()
    expect(addItem?.disabled).toBeFalsy()
    addItem?.onSelect?.()
    expect(addChatContext).toHaveBeenCalledWith([
      { kind: 'file', path: 'src/app.ts' },
      { kind: 'file', path: 'src/nested/new.ts', originalPath: 'src/nested/old.ts' },
      { kind: 'file', path: 'src/unchanged.ts' },
    ])
  })

  it('disables "Add to chat" when entries are empty', () => {
    const { store } = makeStore()
    const addItem = commitFolderMenu(store, 'src', []).find((item) => item.label === 'Add to chat')
    expect(addItem?.disabled).toBe(true)
  })
})
