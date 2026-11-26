/** Context menus for changed files, submodules and worktrees. */
import type { FileChange, IgnoreScope, Submodule, Worktree } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { copyText, deleteFile, discardPaths, ignoreFile, openInTerminal, runOperation, stagePaths, unstagePaths } from '@renderer/state/actions'
import { removeWorktree } from '@renderer/state/actions/worktrees'
import type { RepoState } from '@renderer/state/repoStore'
import type { MenuItem } from '@renderer/state/uiStore'
import { dirName } from '@renderer/util/format'
import { newPathError } from '@renderer/util/fileText'
import { joinPath } from '@renderer/util/paths'
import { prompt } from '@renderer/ui/prompt'

/** The rules a file can be ignored by: itself, every file with its extension, or everything in its folder. */
export function ignoreMenu(store: StoreApi<RepoState>, file: FileChange): MenuItem[] {
  const ignore = (scope: IgnoreScope): Pick<MenuItem, 'onSelect'> => ({ onSelect: () => void ignoreFile(store, file, scope) })
  const dot = file.path.lastIndexOf('.')
  const extension = dot > file.path.lastIndexOf('/') ? file.path.slice(dot + 1) : ''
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

/** Menu for a file in the staged or unstaged list. `side` is the list it was clicked in. */
export function fileMenu(store: StoreApi<RepoState>, file: FileChange, side: 'staged' | 'unstaged'): MenuItem[] {
  const state = store.getState()
  const absolute = joinPath(state.path, file.path)
  const view = (target: 'staged' | 'unstaged') => state.openView({ kind: 'diff', target: { kind: target }, path: file.path, title: file.path })
  const open = (service: () => Promise<void>) => () => void service().catch(() => undefined)

  return [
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
    { label: 'Ignore', submenu: ignoreMenu(store, file) },
    { type: 'separator' },
    { label: 'File history', onSelect: () => state.openView({ kind: 'history', path: file.path }) },
    { label: 'Blame', onSelect: () => state.openView({ kind: 'blame', path: file.path }) },
    { label: 'Edit file', onSelect: () => state.openView({ kind: 'file', path: file.path, editing: true }) },
    { label: 'Open in editor', onSelect: open(() => api.app.openInEditor(state.path, file.path, useApp.getState().settings.editor)) },
    { label: 'Open in default app', onSelect: open(() => api.app.openPath(absolute)) },
    { label: 'Reveal in file manager', onSelect: () => void api.app.showItemInFolder(absolute) },
    { type: 'separator' },
    { label: 'Copy path', onSelect: () => void copyText(file.path, 'Path') },
    { label: 'Copy absolute path', onSelect: () => void copyText(absolute, 'Path') },
    { type: 'separator' },
    { label: 'Delete file…', danger: true, onSelect: () => void deleteFile(store, file.path) },
  ]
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

/** Menu for a linked worktree. */
export function worktreeMenu(store: StoreApi<RepoState>, worktree: Worktree): MenuItem[] {
  return [
    { label: 'Open in new tab', onSelect: () => void useApp.getState().openRepo(worktree.path) },
    { label: 'Open in terminal', onSelect: () => openInTerminal(worktree.path) },
    { type: 'separator' },
    { label: 'Remove worktree…', danger: true, onSelect: () => void removeWorktree(store, worktree) },
  ]
}
