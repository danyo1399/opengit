import type { FileChange } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoState } from '@renderer/state/repoStore'
import { buildFileTree } from '@renderer/util/fileTree'
import {
  contextMenuSelection,
  EMPTY_FILE_SELECTION,
  pruneFileSelection,
  selectFileRow,
  selectedFilesInOrder,
  visibleTreeFilePaths,
} from '@renderer/util/fileSelection'
import { workingTreePatchDialogTitle, workingTreePatchFileName } from '@renderer/util/patchFileName'

const workingTreePatchMock = vi.fn()
const pickSavePathMock = vi.fn()
const writeTextFileMock = vi.fn()
const writeClipboardTextMock = vi.fn()
const toastMock = vi.fn()
const notifyDoneMock = vi.fn()
const reportErrorMock = vi.fn()

vi.mock('@renderer/api/client', () => ({
  api: {
    git: {
      workingTreePatch: workingTreePatchMock,
    },
    app: {
      pickSavePath: pickSavePathMock,
      writeTextFile: writeTextFileMock,
    },
  },
  errorMessage: (error: Error) => error.message,
}))

vi.mock('@renderer/util/clipboard', () => ({
  writeClipboardText: writeClipboardTextMock,
}))

vi.mock('@renderer/state/appStore', () => ({
  useApp: { getState: () => ({ settings: { editor: '' } }) },
}))

vi.mock('@renderer/state/uiStore', () => ({
  toast: toastMock,
  notifyDone: notifyDoneMock,
}))

vi.mock('@renderer/state/run', () => ({
  reportError: reportErrorMock,
  runOperation: vi.fn(),
}))

const { exportWorkingTreePatch } = await import('@renderer/state/actions/patches')
const { changeGroupMenu, fileMenu, folderMenu, toolbarFileMenu } = await import('@renderer/state/actions/fileMenus')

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

function makeStore(files: FileChange[] = [], name = 'my-repo'): StoreApi<RepoState> {
  const state = {
    path: '/repos/my-repo',
    info: { name },
    status: {
      head: { type: 'branch', name: 'main', sha: '1'.repeat(40) },
      clean: files.length === 0,
      files,
    },
    openView: vi.fn(),
  } as unknown as RepoState
  return { getState: () => state } as StoreApi<RepoState>
}

describe('workingTreePatchFileName and workingTreePatchDialogTitle', () => {
  it('derives filenames deterministically for every scope', () => {
    expect(workingTreePatchFileName({ kind: 'file', path: 'src/nested/app.ts' })).toBe('app.ts.patch')
    expect(workingTreePatchFileName({ kind: 'folder', folderPath: 'src/nested' })).toBe('src-nested.patch')
    expect(workingTreePatchFileName({ kind: 'files', paths: [] })).toBe('changes.patch')
    expect(workingTreePatchFileName({ kind: 'files', paths: ['src/only.ts'] })).toBe('only.ts.patch')
    expect(workingTreePatchFileName({ kind: 'files', paths: ['src/a.ts', 'src/b.ts', 'src/c.ts'] })).toBe('3-files.patch')
    expect(workingTreePatchFileName({ kind: 'files', paths: ['a.ts', 'b.ts'] })).toBe('2-files.patch')
    expect(workingTreePatchFileName({ kind: 'files', paths: ['src/a.ts', 'docs/b.ts'] })).toBe('changes.patch')
    expect(workingTreePatchFileName({ kind: 'all', side: 'unstaged', repoName: 'opengit' })).toBe('opengit-unstaged.patch')
    expect(workingTreePatchFileName({ kind: 'all', side: 'staged', repoName: 'opengit' })).toBe('opengit-staged.patch')
    expect(workingTreePatchFileName({ kind: 'all', side: 'unstaged', repoName: '///' })).toBe('repo-unstaged.patch')

    const longRepo = 'a'.repeat(80)
    const longDerived = workingTreePatchFileName({ kind: 'all', side: 'unstaged', repoName: longRepo })
    expect(longDerived).toBe(`${'a'.repeat(50)}-unstaged.patch`)
  })

  it('builds descriptive save dialog titles for each scope', () => {
    expect(workingTreePatchDialogTitle({ kind: 'file', path: 'src/app.ts' })).toBe('Save changes in app.ts as a patch')
    expect(workingTreePatchDialogTitle({ kind: 'folder', folderPath: 'src/ui' })).toBe('Save changes in src/ui as a patch')
    expect(workingTreePatchDialogTitle({ kind: 'files', paths: ['a.ts', 'b.ts'] })).toBe('Save changes in 2 files as a patch')
    expect(workingTreePatchDialogTitle({ kind: 'all', side: 'unstaged', repoName: 'demo' })).toBe('Save all unstaged changes as a patch')
    expect(workingTreePatchDialogTitle({ kind: 'all', side: 'staged', repoName: 'demo' })).toBe('Save all staged changes as a patch')
  })
})

describe('fileSelection state machine', () => {
  const ordered = ['a.txt', 'b.txt', 'dir/c.txt', 'dir/d.txt', 'z.txt']

  it('supports plain-click reset, Cmd/Ctrl-click toggle, and Shift-click range selection', () => {
    let state = selectFileRow(EMPTY_FILE_SELECTION, 'unstaged', 'b.txt', ordered, { toggle: false, range: false })
    expect([...state.paths]).toEqual(['b.txt'])
    expect(state.anchor).toBe('b.txt')
    expect(state.explicit).toBe(false)

    // Shift-click forward extends contiguously from anchor
    state = selectFileRow(state, 'unstaged', 'dir/d.txt', ordered, { toggle: false, range: true })
    expect([...state.paths]).toEqual(['b.txt', 'dir/c.txt', 'dir/d.txt'])
    expect(state.anchor).toBe('b.txt')
    expect(state.explicit).toBe(true)

    // Shift-click backward from same anchor replaces range cleanly
    state = selectFileRow(state, 'unstaged', 'a.txt', ordered, { toggle: false, range: true })
    expect([...state.paths]).toEqual(['a.txt', 'b.txt'])
    expect(state.anchor).toBe('b.txt')

    // Cmd/Ctrl-click toggles another row in and out
    state = selectFileRow(state, 'unstaged', 'z.txt', ordered, { toggle: true, range: false })
    expect([...state.paths]).toEqual(['a.txt', 'b.txt', 'z.txt'])
    state = selectFileRow(state, 'unstaged', 'a.txt', ordered, { toggle: true, range: false })
    expect([...state.paths]).toEqual(['b.txt', 'z.txt'])

    // Toggling off the last remaining row returns EMPTY_FILE_SELECTION
    state = selectFileRow(state, 'unstaged', 'b.txt', ordered, { toggle: true, range: false })
    state = selectFileRow(state, 'unstaged', 'z.txt', ordered, { toggle: true, range: false })
    expect(state).toBe(EMPTY_FILE_SELECTION)

    // Plain click resets multi-selection to the clicked row
    state = selectFileRow(state, 'unstaged', 'a.txt', ordered, { toggle: true, range: false })
    state = selectFileRow(state, 'unstaged', 'z.txt', ordered, { toggle: true, range: false })
    state = selectFileRow(state, 'unstaged', 'dir/c.txt', ordered, { toggle: false, range: false })
    expect([...state.paths]).toEqual(['dir/c.txt'])
    expect(state.explicit).toBe(false)
  })

  it('switches sides cleanly when toggling or ranging in the other group', () => {
    let state = selectFileRow(EMPTY_FILE_SELECTION, 'unstaged', 'a.txt', ordered, { toggle: true, range: false })
    state = selectFileRow(state, 'staged', 'b.txt', ordered, { toggle: true, range: false })
    expect(state.side).toBe('staged')
    expect([...state.paths]).toEqual(['b.txt'])
  })

  it('handles right-click on selected vs unselected rows and preserves tree visibility order', () => {
    let state = selectFileRow(EMPTY_FILE_SELECTION, 'unstaged', 'a.txt', ordered, { toggle: true, range: false })
    state = selectFileRow(state, 'unstaged', 'dir/c.txt', ordered, { toggle: true, range: false })

    // Right-clicking a selected row keeps the multi-selection
    const onSelected = contextMenuSelection(state, 'unstaged', 'a.txt')
    expect(onSelected.nextState).toBe(state)
    expect([...onSelected.selectedPaths]).toEqual(['a.txt', 'dir/c.txt'])

    // Right-clicking an unselected row reduces selection to that row
    const onUnselected = contextMenuSelection(state, 'unstaged', 'z.txt')
    expect([...onUnselected.selectedPaths]).toEqual(['z.txt'])
    expect(onUnselected.nextState.explicit).toBe(false)

    // Tree order skips collapsed folders
    const tree = buildFileTree(ordered.map((path) => makeChange(path)), (f) => f.path)
    expect(visibleTreeFilePaths(tree, new Set())).toEqual(['dir/c.txt', 'dir/d.txt', 'a.txt', 'b.txt', 'z.txt'])
    expect(visibleTreeFilePaths(tree, new Set(['dir']))).toEqual(['a.txt', 'b.txt', 'z.txt'])
  })

  it('prunes vanished paths and orders selected files deterministically', () => {
    let state = selectFileRow(EMPTY_FILE_SELECTION, 'unstaged', 'a.txt', ordered, { toggle: true, range: false })
    state = selectFileRow(state, 'unstaged', 'dir/c.txt', ordered, { toggle: true, range: false })
    const pruned = pruneFileSelection(state, 'unstaged', new Set(['dir/c.txt', 'z.txt']))
    expect([...pruned.paths]).toEqual(['dir/c.txt'])
    expect(pruneFileSelection(pruned, 'unstaged', new Set(['z.txt']))).toBe(EMPTY_FILE_SELECTION)

    const files = [makeChange('z.txt'), makeChange('a.txt'), makeChange('dir/c.txt')]
    expect(selectedFilesInOrder(files, ordered, new Set(['dir/c.txt', 'a.txt'])).map((f) => f.path)).toEqual([
      'a.txt',
      'dir/c.txt',
    ])
  })
})

describe('exportWorkingTreePatch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('saves and copies byte-identical patches without trimming binary or trailing content', async () => {
    const patchText = 'diff --git a/a.txt b/a.txt\nindex 111..222 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n'
    const store = makeStore([makeChange('a.txt'), makeChange('b.txt', { untracked: true, worktreeStatus: '?', kind: 'untracked' })])
    workingTreePatchMock.mockResolvedValue(patchText)
    pickSavePathMock.mockResolvedValue('/tmp/out.patch')

    const saved = await exportWorkingTreePatch(store, {
      kind: 'unstaged',
      paths: ['a.txt', 'b.txt'],
      destination: 'file',
      scope: { kind: 'files', paths: ['a.txt', 'b.txt'] },
    })
    expect(saved).toBe(true)
    expect(workingTreePatchMock).toHaveBeenCalledWith('/repos/my-repo', 'unstaged', ['a.txt', 'b.txt'])
    expect(pickSavePathMock).toHaveBeenCalledWith({
      title: 'Save changes in 2 files as a patch',
      defaultPath: '2-files.patch',
    })
    expect(writeTextFileMock).toHaveBeenCalledWith('/tmp/out.patch', patchText)
    expect(notifyDoneMock).toHaveBeenCalledWith('Patch saved', '/tmp/out.patch')
    expect(writeClipboardTextMock).not.toHaveBeenCalled()

    vi.clearAllMocks()
    workingTreePatchMock.mockResolvedValue(patchText)
    const copied = await exportWorkingTreePatch(store, {
      kind: 'unstaged',
      paths: ['a.txt', 'b.txt'],
      destination: 'clipboard',
      scope: { kind: 'files', paths: ['a.txt', 'b.txt'] },
    })
    expect(copied).toBe(true)
    expect(pickSavePathMock).not.toHaveBeenCalled()
    expect(writeTextFileMock).not.toHaveBeenCalled()
    expect(writeClipboardTextMock).toHaveBeenCalledWith(patchText)
    expect(notifyDoneMock).toHaveBeenCalledWith('Patch copied')
  })

  it('excludes conflicted files from multi-file patches and aborts empty or all-conflicted sets without side effects', async () => {
    const store = makeStore([
      makeChange('clean.txt'),
      makeChange('conflict.txt', { conflicted: true, worktreeStatus: 'U', kind: 'conflicted' }),
    ])
    workingTreePatchMock.mockResolvedValue('diff --git a/clean.txt b/clean.txt\n+hi\n')

    await exportWorkingTreePatch(store, {
      kind: 'unstaged',
      paths: ['clean.txt', 'conflict.txt'],
      destination: 'clipboard',
      scope: { kind: 'files', paths: ['clean.txt', 'conflict.txt'] },
    })
    expect(workingTreePatchMock).toHaveBeenCalledWith('/repos/my-repo', 'unstaged', ['clean.txt'])

    vi.clearAllMocks()
    const allConflicted = await exportWorkingTreePatch(store, {
      kind: 'unstaged',
      paths: ['conflict.txt'],
      destination: 'clipboard',
      scope: { kind: 'files', paths: ['conflict.txt'] },
    })
    expect(allConflicted).toBe(false)
    expect(workingTreePatchMock).not.toHaveBeenCalled()
    expect(pickSavePathMock).not.toHaveBeenCalled()
    expect(writeClipboardTextMock).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenCalledWith('info', 'No changes to save', 'There are no diffable changes to write to a patch.')

    vi.clearAllMocks()
    const emptyPaths = await exportWorkingTreePatch(store, {
      kind: 'unstaged',
      paths: [],
      destination: 'file',
      scope: { kind: 'all', side: 'unstaged', repoName: 'my-repo' },
    })
    expect(emptyPaths).toBe(false)
    expect(workingTreePatchMock).not.toHaveBeenCalled()
    expect(pickSavePathMock).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenCalledWith('info', 'No changes to save', 'There are no diffable changes to write to a patch.')

    vi.clearAllMocks()
    workingTreePatchMock.mockResolvedValue('   \n')
    const emptyPatch = await exportWorkingTreePatch(store, {
      kind: 'unstaged',
      paths: ['clean.txt'],
      destination: 'clipboard',
      scope: { kind: 'file', path: 'clean.txt' },
    })
    expect(emptyPatch).toBe(false)
    expect(pickSavePathMock).not.toHaveBeenCalled()
    expect(writeClipboardTextMock).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenCalledWith('info', 'No changes to save', 'There are no diffable changes to write to a patch.')
  })

  it('writes and copies large patches (>256KB) without truncation', async () => {
    const bigPatch = 'diff --git a/big.txt b/big.txt\n' + '+line\n'.repeat(50_000)
    expect(bigPatch.length).toBeGreaterThan(256 * 1024)
    const store = makeStore([makeChange('big.txt')])
    workingTreePatchMock.mockResolvedValue(bigPatch)
    pickSavePathMock.mockResolvedValue('/tmp/big.patch')

    await exportWorkingTreePatch(store, {
      kind: 'unstaged',
      paths: ['big.txt'],
      destination: 'file',
      scope: { kind: 'file', path: 'big.txt' },
    })
    expect(writeTextFileMock).toHaveBeenCalledWith('/tmp/big.patch', bigPatch)

    await exportWorkingTreePatch(store, {
      kind: 'unstaged',
      paths: ['big.txt'],
      destination: 'clipboard',
      scope: { kind: 'file', path: 'big.txt' },
    })
    expect(writeClipboardTextMock).toHaveBeenCalledWith(bigPatch)
  })
})

describe('patch menu builders', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('provides save and copy submenus for single file, multi-selection, folder, and group headers', async () => {
    const fileA = makeChange('src/a.ts')
    const fileB = makeChange('docs/b.ts')
    const conflict = makeChange('src/c.ts', { conflicted: true, worktreeStatus: 'U', kind: 'conflicted' })
    const store = makeStore([fileA, fileB, conflict], 'demo-repo')

    // Single file menu + toolbar menu
    const singleItems = fileMenu(store, fileA, 'unstaged', [fileA])
    const singlePatch = singleItems.find((item) => item.label === 'Create patch from file changes…')
    expect(singlePatch?.disabled).toBeFalsy()
    expect(singlePatch?.submenu?.map((item) => item.label)).toEqual(['Save to file…', 'Copy to clipboard'])
    expect(singleItems.some((item) => item.label?.includes('selected files'))).toBe(false)

    const toolbarPatch = toolbarFileMenu(store, 'src/a.ts', 'unstaged').find((item) => item.label === 'Create patch from file changes…')
    expect(toolbarPatch?.submenu?.map((item) => item.label)).toEqual(['Save to file…', 'Copy to clipboard'])

    // Multi-selection adds "Create patch from N selected files…" and excludes conflicted files
    const multiItems = fileMenu(store, fileA, 'unstaged', [fileA, fileB, conflict])
    const multiPatch = multiItems.find((item) => item.label === 'Create patch from 3 selected files…')
    expect(multiPatch?.disabled).toBe(false)
    expect(multiPatch?.submenu?.map((item) => item.label)).toEqual(['Save to file…', 'Copy to clipboard'])

    workingTreePatchMock.mockResolvedValue('diff --git a/src/a.ts b/src/a.ts\n+x\n')
    await multiPatch?.submenu?.[1].onSelect?.()
    expect(workingTreePatchMock).toHaveBeenCalledWith('/repos/my-repo', 'unstaged', ['src/a.ts', 'docs/b.ts'])

    // All selected conflicted -> disabled
    const allConflictedItems = fileMenu(store, conflict, 'unstaged', [conflict, conflict])
    expect(allConflictedItems.find((item) => item.label === 'Create patch from 2 selected files…')?.disabled).toBe(true)
    expect(allConflictedItems.find((item) => item.label === 'Create patch from file changes…')?.disabled).toBe(true)

    // Folder menu keeps name and offers submenu
    const folderItems = folderMenu(store, 'src', [fileA, conflict], 'unstaged')
    const folderPatch = folderItems.find((item) => item.label === 'Create patch from folder changes…')
    expect(folderPatch?.disabled).toBe(false)
    expect(folderPatch?.submenu?.map((item) => item.label)).toEqual(['Save to file…', 'Copy to clipboard'])

    // Unstaged & staged group header menus (unfiltered, filtered, empty, all-conflicted)
    const unstagedAll = changeGroupMenu(store, 'unstaged', [fileA, fileB, conflict])
    expect(unstagedAll[0]?.label).toBe('Create patch from all unstaged changes')
    expect(unstagedAll[0]?.disabled).toBe(false)
    expect(unstagedAll[0]?.submenu?.map((item) => item.label)).toEqual(['Save to file…', 'Copy to clipboard'])

    const unstagedFiltered = changeGroupMenu(store, 'unstaged', [fileA], { filtered: true })
    expect(unstagedFiltered[0]?.label).toBe('Create patch from 1 matching file…')

    const stagedAll = changeGroupMenu(store, 'staged', [makeChange('s.ts', { staged: true, unstaged: false, indexStatus: 'M', worktreeStatus: ' ' })])
    expect(stagedAll[0]?.label).toBe('Create patch from all staged changes')
    expect(stagedAll[0]?.disabled).toBe(false)

    expect(changeGroupMenu(store, 'unstaged', [])[0]?.disabled).toBe(true)
    expect(changeGroupMenu(store, 'unstaged', [conflict])[0]?.disabled).toBe(true)
  })
})
