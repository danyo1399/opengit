/** Context menus for changed files, submodules and worktrees. */
import type { FileChange, FileDiff, IgnoreScope, Submodule, Worktree } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { MessageSquarePlus } from 'lucide-react'
import type { PullRequest } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import {
  copyText,
  deleteEntry,
  deleteFile,
  discardAllUnstaged,
  discardPaths,
  duplicateEntry,
  exportWorkingTreePatch,
  ignoreFile,
  ignoreFolder,
  moveEntry,
  newFile,
  openFileInDiffTool,
  openInTerminal,
  renameEntry,
  runOperation,
  stagePaths,
  stashPaths,
  unstagePaths,
} from '@renderer/state/actions'
import { addFilesToChat, addFileToChat, addWorktreeToChat } from '@renderer/state/actions/chatContext'
import { openPathInDefaultApp, openWithLiveServer } from '@renderer/state/actions/liveServer'
import { openProposal } from '@renderer/state/actions/github'
import { isHtmlPath } from '@renderer/components/code/htmlUtils'
import { tidy } from '@renderer/state/actions/menus'
import { findWorktreeInCommitGraph, removeWorktree, removeWorktreeAndDeleteBranch, resolveWorktreeSha } from '@renderer/state/actions/worktrees'
import type { ChangeSide } from '@renderer/panels/FileChangeRow'
import type { RepoState } from '@renderer/state/repoStore'
import type { MenuItem } from '@renderer/state/uiStore'
import { baseName, countLabel, dirName } from '@renderer/util/format'
import type { DiffListEntry } from '@renderer/util/fileTree'
import { newPathError } from '@renderer/util/fileText'
import type { WorkingTreePatchScope } from '@renderer/util/patchFileName'
import { joinPath, samePath } from '@renderer/util/paths'
import { prompt } from '@renderer/ui/prompt'

/** The rules a file can be ignored by: itself, every file with its extension, or everything in its folder. */
export function ignoreMenu(store: StoreApi<RepoState>, file: Pick<FileChange, 'path'>): MenuItem[] {
  const ignore = (scope: IgnoreScope): Pick<MenuItem, 'onSelect'> => ({ onSelect: () => void ignoreFile(store, file, scope) })
  const slash = file.path.lastIndexOf('/')
  const dot = file.path.lastIndexOf('.')
  // Dotfiles (e.g. `.env` or `app/.env`) have no extension, matching `path.posix.extname`.
  const extension = dot > slash + 1 && dot < file.path.length - 1 ? file.path.slice(dot + 1) : ''
  const folder = dirName(file.path)
  return [
    { label: 'Ignore this file', ...ignore('file') },
    extension === ''
      ? { label: 'Ignore all files with this extension', disabled: true }
      : { label: `Ignore all *.${extension} files`, ...ignore('extension') },
    // Nothing to offer for a file at the root of the repository.
    folder === '' ? { label: 'Ignore the folder it is in', disabled: true } : { label: `Ignore the “${folder}” folder`, ...ignore('directory') },
  ]
}

function repoDisplayName(state: RepoState): string {
  return state.info?.name || baseName(state.path)
}

function workingTreePatchSubmenu(
  store: StoreApi<RepoState>,
  kind: 'staged' | 'unstaged',
  paths: readonly string[],
  scope: WorkingTreePatchScope,
): MenuItem[] {
  return [
    { label: 'Save to file…', onSelect: () => void exportWorkingTreePatch(store, { kind, paths, destination: 'file', scope }) },
    { label: 'Copy to clipboard', onSelect: () => void exportWorkingTreePatch(store, { kind, paths, destination: 'clipboard', scope }) },
  ]
}

/** Menu for a file in the staged or unstaged list. `side` is the list it was clicked in. */
export function fileMenu(
  store: StoreApi<RepoState>,
  file: FileChange,
  side: 'staged' | 'unstaged',
  selectedFiles?: readonly FileChange[],
): MenuItem[] {
  const state = store.getState()
  const absolute = joinPath(state.path, file.path)
  const view = (target: 'staged' | 'unstaged') =>
    state.openView({ kind: 'diff', target: { kind: target }, path: file.path, oldPath: target === 'staged' ? file.originalPath : undefined })
  const open = (service: () => Promise<void>) => () => void service().catch(() => undefined)
  const unborn = state.status?.head.type === 'unborn'
  const canDiffTool = file.conflicted || !(side === 'unstaged' && file.untracked && !file.staged)

  return tidy([
    { label: 'View staged changes', disabled: !file.staged, onSelect: () => view('staged') },
    { label: 'View unstaged changes', disabled: !file.unstaged && !file.untracked, onSelect: () => view('unstaged') },
    { type: 'separator' },
    ...(side === 'staged'
      ? [{ label: 'Unstage file', onSelect: () => void unstagePaths(store, [file.path]) }]
      : [
          { label: 'Stage file', onSelect: () => void stagePaths(store, [file.path]) },
          { label: 'Discard changes…', danger: true, onSelect: () => void discardPaths(store, [file.path]) },
        ]),
    { type: 'separator' },
    { label: 'Add to chat', icon: <MessageSquarePlus />, onSelect: () => addFileToChat(store, file) },
    { type: 'separator' },
    { label: 'Ignore', submenu: ignoreMenu(store, file) },
    {
      label: 'Stash file',
      disabled: unborn || file.conflicted,
      onSelect: () => void stashPaths(store, [file.path], { label: file.path }),
    },
    { type: 'separator' },
    { label: 'File history', onSelect: () => state.openView({ kind: 'history', path: file.path }) },
    { label: 'Blame', onSelect: () => state.openView({ kind: 'blame', path: file.path }) },
    { type: 'separator' },
    {
      label: file.conflicted ? 'Open in external merge tool' : 'Open in external diff tool',
      disabled: !canDiffTool,
      onSelect: () => openFileInDiffTool(store, file, side),
    },
    { label: 'Open in editor', onSelect: open(() => api.app.openInEditor(state.path, file.path, useApp.getState().settings.editor)) },
    { label: 'Open in default app', onSelect: () => void openPathInDefaultApp(absolute) },
    ...(isHtmlPath(file.path)
      ? [{ label: 'Open with Live Server', onSelect: () => void openWithLiveServer(state.path, file.path) }]
      : []),
    { label: 'Reveal in file manager', onSelect: () => void api.app.showItemInFolder(absolute) },
    { type: 'separator' },
    { label: 'Copy path', onSelect: () => void copyText(file.path, 'Path') },
    { label: 'Copy absolute path', onSelect: () => void copyText(absolute, 'Path') },
    {
      label: 'Create patch from file changes…',
      disabled: file.conflicted,
      submenu: workingTreePatchSubmenu(store, side, [file.path], { kind: 'file', path: file.path }),
    },
    ...(selectedFiles && selectedFiles.length > 1
      ? (() => {
          const nonConflictedPaths = selectedFiles.filter((item) => !item.conflicted).map((item) => item.path)
          return [
            {
              label: `Create patch from ${selectedFiles.length} selected files…`,
              disabled: nonConflictedPaths.length === 0,
              submenu: workingTreePatchSubmenu(store, side, nonConflictedPaths, { kind: 'files', paths: nonConflictedPaths }),
            },
          ]
        })()
      : []),
    { type: 'separator' },
    { label: 'Edit file', onSelect: () => state.openView({ kind: 'file', path: file.path, editing: true }) },
    { label: 'Delete file…', danger: true, onSelect: () => void deleteFile(store, file.path) },
  ])
}

/** Menu for the Unstaged Files or Staged Files section header. */
export function changeGroupMenu(
  store: StoreApi<RepoState>,
  side: 'staged' | 'unstaged',
  files: readonly FileChange[],
  options: { filtered?: boolean } = {},
): MenuItem[] {
  const nonConflictedPaths = files.filter((file) => !file.conflicted).map((file) => file.path)
  const label = options.filtered
    ? `Create patch from ${countLabel(files.length, 'matching file')}…`
    : side === 'unstaged'
      ? 'Create patch from all unstaged changes'
      : 'Create patch from all staged changes'
  return [
    {
      label,
      disabled: nonConflictedPaths.length === 0,
      submenu: workingTreePatchSubmenu(store, side, nonConflictedPaths, {
        kind: 'all',
        side,
        repoName: repoDisplayName(store.getState()),
      }),
    },
    ...(side === 'unstaged'
      ? [
          { type: 'separator' as const },
          {
            label: options.filtered
              ? `Discard unstaged changes of ${countLabel(files.length, 'matching file')}…`
              : 'Discard all unstaged changes…',
            danger: true,
            disabled: files.length === 0,
            onSelect: () => void (options.filtered ? discardPaths(store, files.map((file) => file.path)) : discardAllUnstaged(store)),
          },
        ]
      : []),
    { type: 'separator' },
    {
      label: 'Scan changes for TODOs',
      onSelect: () => store.getState().openView({ kind: 'todoScan' }),
    },
  ]
}

/** Menu for a clean working-tree file opened in a toolbar view (file or blame). */
export function workingTreeFileMenu(store: StoreApi<RepoState>, filePath: string): MenuItem[] {
  const state = store.getState()
  const absolute = joinPath(state.path, filePath)
  const open = (service: () => Promise<void>) => () => void service().catch(() => undefined)

  return tidy([
    { label: 'Add to chat', icon: <MessageSquarePlus />, onSelect: () => addFileToChat(store, { path: filePath }) },
    { type: 'separator' },
    { label: 'Ignore', submenu: ignoreMenu(store, { path: filePath }) },
    { type: 'separator' },
    { label: 'File history', onSelect: () => state.openView({ kind: 'history', path: filePath }) },
    { label: 'Blame', onSelect: () => state.openView({ kind: 'blame', path: filePath }) },
    { type: 'separator' },
    { label: 'Open in editor', onSelect: open(() => api.app.openInEditor(state.path, filePath, useApp.getState().settings.editor)) },
    { label: 'Open in default app', onSelect: () => void openPathInDefaultApp(absolute) },
    ...(isHtmlPath(filePath)
      ? [{ label: 'Open with Live Server', onSelect: () => void openWithLiveServer(state.path, filePath) }]
      : []),
    { label: 'Reveal in file manager', onSelect: () => void api.app.showItemInFolder(absolute) },
    { type: 'separator' },
    { label: 'Copy path', onSelect: () => void copyText(filePath, 'Path') },
    { label: 'Copy absolute path', onSelect: () => void copyText(absolute, 'Path') },
    { type: 'separator' },
    { label: 'Rename…', onSelect: () => void renameEntry(store, filePath, 'file') },
    { label: 'Move to…', onSelect: () => void moveEntry(store, filePath, 'file') },
    { label: 'Duplicate', onSelect: () => void duplicateEntry(store, filePath) },
    { type: 'separator' },
    { label: 'Edit file', onSelect: () => state.openView({ kind: 'file', path: filePath, editing: true }) },
    { label: 'Delete file…', danger: true, onSelect: () => void deleteEntry(store, filePath, 'file') },
  ])
}

/** Menu for the "More file actions" button in `DiffToolbar`: uses `fileMenu` for changed files and `workingTreeFileMenu` otherwise. */
export function toolbarFileMenu(store: StoreApi<RepoState>, filePath: string, side?: 'staged' | 'unstaged'): MenuItem[] {
  const file = store.getState().status?.files.find((item) => item.path === filePath)
  if (file) {
    const effectiveSide = side ?? (file.staged && !file.unstaged && !file.untracked ? 'staged' : 'unstaged')
    return fileMenu(store, file, effectiveSide)
  }
  return workingTreeFileMenu(store, filePath)
}

/** Menu for a folder row in the pending changes tree. `files` are the changed files currently shown under it. */
export function folderMenu(
  store: StoreApi<RepoState>,
  folderPath: string,
  files: readonly FileChange[],
  side: ChangeSide,
): MenuItem[] {
  const state = store.getState()
  const paths = files.map((file) => file.path)
  const absolute = joinPath(state.path, folderPath)
  const open = (service: () => Promise<void>) => () => void service().catch(() => undefined)
  const unborn = state.status?.head.type === 'unborn'
  const allConflicted = files.length > 0 && files.every((file) => file.conflicted)
  const nonConflictedPaths = files.filter((file) => !file.conflicted).map((file) => file.path)

  return tidy([
    ...(side === 'unstaged'
      ? [
          { label: 'Stage folder', onSelect: () => void stagePaths(store, paths) },
          { label: 'Discard all changes in folder…', danger: true, onSelect: () => void discardPaths(store, paths) },
        ]
      : side === 'staged'
        ? [{ label: 'Unstage folder', onSelect: () => void unstagePaths(store, paths) }]
        : []),
    { type: 'separator' },
    { label: 'Add to chat', icon: <MessageSquarePlus />, disabled: files.length === 0, onSelect: () => addFilesToChat(store, files) },
    { type: 'separator' },
    { label: `Ignore all files in “${folderPath}/”`, onSelect: () => void ignoreFolder(store, folderPath) },
    ...(side === 'unstaged' || side === 'staged'
      ? [
          {
            label: 'Stash folder',
            disabled: unborn || allConflicted || nonConflictedPaths.length === 0,
            onSelect: () => void stashPaths(store, nonConflictedPaths, { label: `${folderPath}/` }),
          },
          {
            label: 'Create patch from folder changes…',
            disabled: allConflicted || nonConflictedPaths.length === 0,
            submenu: workingTreePatchSubmenu(store, side, nonConflictedPaths, { kind: 'folder', folderPath }),
          },
        ]
      : []),
    { type: 'separator' },
    { label: 'Open folder', onSelect: () => void openPathInDefaultApp(absolute) },
    { label: 'Reveal in file manager', onSelect: () => void api.app.showItemInFolder(absolute) },
    { label: 'Open in editor', onSelect: open(() => api.app.openInEditor(state.path, folderPath, useApp.getState().settings.editor)) },
    { label: 'Open in terminal', onSelect: () => openInTerminal(absolute) },
    { label: 'Create a file in this folder…', onSelect: () => void newFile(store, folderPath) },
    { type: 'separator' },
    { label: 'Copy path', onSelect: () => void copyText(folderPath, 'Path') },
    { label: 'Copy absolute path', onSelect: () => void copyText(absolute, 'Path') },
  ])
}

function diffEntryFile(entry: DiffListEntry<FileDiff>): Pick<FileChange, 'path' | 'originalPath'> {
  const oldPath = entry.diff?.oldPath
  return {
    path: entry.path,
    ...(oldPath && oldPath !== entry.path ? { originalPath: oldPath } : {}),
  }
}

/** Menu for a file row in a commit or multi-commit diff file list. */
export function commitFileMenu(store: StoreApi<RepoState>, entry: DiffListEntry<FileDiff>): MenuItem[] {
  const state = store.getState()
  const absolute = joinPath(state.path, entry.path)
  return tidy([
    { label: 'Add to chat', icon: <MessageSquarePlus />, onSelect: () => addFileToChat(store, diffEntryFile(entry)) },
    { type: 'separator' },
    { label: 'Copy path', onSelect: () => void copyText(entry.path, 'Path') },
    { label: 'Copy absolute path', onSelect: () => void copyText(absolute, 'Path') },
  ])
}

/** Menu for a folder row in a commit or multi-commit diff file tree. */
export function commitFolderMenu(
  store: StoreApi<RepoState>,
  folderPath: string,
  entries: readonly DiffListEntry<FileDiff>[],
): MenuItem[] {
  const state = store.getState()
  const absolute = joinPath(state.path, folderPath)
  return tidy([
    {
      label: 'Add to chat',
      icon: <MessageSquarePlus />,
      disabled: entries.length === 0,
      onSelect: () => addFilesToChat(store, entries.map(diffEntryFile)),
    },
    { type: 'separator' },
    { label: 'Copy path', onSelect: () => void copyText(folderPath, 'Path') },
    { label: 'Copy absolute path', onSelect: () => void copyText(absolute, 'Path') },
  ])
}

/**
 * Add a repository as a submodule: `.gitmodules` gets the entry, the repository is cloned
 * at the path and checked out at its tip, and both are staged for a commit.
 */
export async function addSubmoduleDialog(store: StoreApi<RepoState>): Promise<void> {
  const repoPath = store.getState().path
  await prompt({
    title: 'Add a submodule',
    description: 'The repository is cloned into this one at the path, and recorded at the commit it is then at.',
    width: 'lg',
    fields: [
      {
        name: 'url',
        type: 'text',
        label: 'Remote URL',
        autoFocus: true,
        mono: true,
        placeholder: 'https://github.com/user/library.git',
        validate: (value) => (value.trim() ? undefined : 'Enter the address of the repository.'),
      },
      { name: 'path', type: 'text', label: 'Path', mono: true, placeholder: 'vendor/library', validate: (value) => newPathError(value.trim()) },
    ],
    submitLabel: 'Add submodule',
    onSubmit: async (values) => {
      const url = String(values.url).trim()
      const submodulePath = String(values.path).trim()
      if (store.getState().submodules.some((submodule) => submodule.path === submodulePath)) {
        throw new Error(`A submodule is already at "${submodulePath}".`)
      }
      try {
        await api.git.addSubmodule(repoPath, url, submodulePath)
      } catch (cause) {
        throw new Error(errorMessage(cause))
      }
      await store.getState().refresh('refs')
    },
  })
}

/** Menu for a submodule. */
export function submoduleMenu(store: StoreApi<RepoState>, submodule: Submodule): MenuItem[] {
  const repoPath = store.getState().path
  return [
    { label: 'Open in new tab', onSelect: () => void useApp.getState().openRepo(joinPath(repoPath, submodule.path)) },
    {
      // Either way, the commit the parent records is checked out, fetched first when needed.
      label: submodule.initialized ? 'Update to the recorded commit' : 'Initialize',
      onSelect: () => void runOperation(store, 'Update submodule', () => api.git.submoduleUpdate(repoPath, submodule.path), 'worktree'),
    },
    { label: 'Open in terminal', onSelect: () => openInTerminal(joinPath(repoPath, submodule.path)) },
    { type: 'separator' },
    { label: 'Copy path', onSelect: () => void copyText(submodule.path, 'Path') },
  ]
}

/** Menu for a worktree row in the left panel or on the commit graph. */
export function worktreeMenu(store: StoreApi<RepoState>, worktree: Worktree, pullRequest?: PullRequest): MenuItem[] {
  const state = store.getState()
  const current = samePath(worktree.path, state.path)
  const canFindInGraph = resolveWorktreeSha(state, worktree) !== ''
  return [
    ...(pullRequest
      ? [
          { label: `Open pull request #${pullRequest.number}`, onSelect: () => openProposal(store, pullRequest) },
          { type: 'separator' as const },
        ]
      : []),
    ...(!current ? [{ label: 'Open worktree', onSelect: () => void useApp.getState().openRepo(worktree.path) }] : []),
    { label: 'Find in commit graph', disabled: !canFindInGraph, onSelect: () => void findWorktreeInCommitGraph(store, worktree) },
    { label: 'Open in terminal', onSelect: () => openInTerminal(worktree.path) },
    { type: 'separator' as const },
    { label: 'Add to chat', icon: <MessageSquarePlus />, onSelect: () => addWorktreeToChat(store, worktree) },
    ...(!worktree.isMain
      ? [
          { type: 'separator' as const },
          { label: 'Remove worktree…', danger: true, onSelect: () => void removeWorktree(store, worktree) },
          ...(worktree.branch
            ? [{ label: 'Remove worktree and delete branch…', danger: true, onSelect: () => void removeWorktreeAndDeleteBranch(store, worktree, worktree.branch!) }]
            : []),
        ]
      : []),
  ]
}
