/**
 * Editing files in the app: unsaved edits and their saving, and starting or
 * removing a file. opengit reads and writes text as UTF-8.
 */
import type { FileChange, IgnoreScope, TextEncoding } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { api, errorMessage } from '@renderer/api/client'
import type { RepoState } from '@renderer/state/repoStore'
import { runOperation } from '@renderer/state/run'
import { toast } from '@renderer/state/uiStore'
import { confirm } from '@renderer/ui/confirm'
import { prompt } from '@renderer/ui/prompt'
import { fileTextOf, newPathError } from '@renderer/util/fileText'
import { joinPath } from '@renderer/util/paths'

/** A file's unsaved edits, kept until they are saved or discarded. */
export function beginEditing(store: StoreApi<RepoState>, path: string, content: string, encoding: TextEncoding): void {
  // Edits already made are gone on with, not replaced by the file as it is on disk.
  if (store.getState().drafts[path]) return
  // The editor holds LF and no byte-order mark; both are put back on saving, in the file's encoding.
  store.getState().editFile(path, { text: content.replace(/^\ufeff/, '').replace(/\r\n|\r/g, '\n'), base: content, encoding, readAs: encoding })
}

/** Write a file's unsaved edits to disk. False when they were kept, because saving failed or was declined. */
export async function saveFile(store: StoreApi<RepoState>, path: string): Promise<boolean> {
  const state = store.getState()
  const draft = state.drafts[path]
  if (!draft) return true
  const file = joinPath(state.path, path)
  // Something else may have written the file since it was opened for editing: an agent, a build, another editor.
  const onDisk = await api.app.readTextFile(file, { encoding: draft.readAs })
  if (onDisk && onDisk.content !== draft.base) {
    const overwrite = await confirm({
      title: `"${path}" changed on disk`,
      description: 'Something else wrote to it since it was opened for editing. Saving replaces that with what is in the editor.',
      confirmLabel: 'Overwrite',
      cancelLabel: 'Keep editing',
      danger: true,
    })
    if (!overwrite) return false
  }
  try {
    await api.app.writeTextFile(file, fileTextOf(draft), draft.encoding)
  } catch (cause) {
    toast('error', `Could not save "${path}"`, errorMessage(cause))
    return false
  }
  store.getState().editFile(path, null)
  await store.getState().refresh('worktree')
  return true
}

/** Before files with unsaved edits are staged: save them first, or stage only what is on disk. False when nothing should be staged. */
export async function settleEdits(store: StoreApi<RepoState>, paths: readonly string[]): Promise<boolean> {
  const dirty = paths.filter((path) => store.getState().drafts[path])
  if (dirty.length === 0) return true
  const choice = await prompt<'save' | 'saved'>({
    title: dirty.length === 1 ? `"${dirty[0]}" has unsaved changes` : `${dirty.length} files have unsaved changes`,
    description: 'Save them before staging, or stage only what has been saved to disk.',
    choices: [
      { value: 'save', label: 'Save and stage', primary: true },
      { value: 'saved', label: 'Stage saved changes only' },
    ],
  })
  // Closed without choosing: nothing is staged.
  if (choice === null) return false
  if (choice === 'saved') return true
  for (const path of dirty) {
    if (!(await saveFile(store, path))) return false
  }
  return true
}

/**
 * Add an ignore rule for a file or folder to the `.gitignore` at the root of the repository.
 * Files git already tracks keep showing their changes under a rule alone, so for those the
 * choice is to stop tracking them as well: they are removed from the index, and stay on disk.
 * Files in a merge conflict cannot be removed from the index, so for those only the rule is offered.
 */
async function ignoreTarget(store: StoreApi<RepoState>, target: string, scope: IgnoreScope, displayLabel: string): Promise<void> {
  const { path } = store.getState()
  await runOperation(
    store,
    `Ignore ${displayLabel}`,
    async () => {
      const tracked = await api.git.ignoreTracked(path, target, scope)
      const conflicted = new Set(store.getState().status?.files.filter((item) => item.conflicted).map((item) => item.path))
      let untrack = false
      if (tracked.length > 0 && !tracked.some((item) => conflicted.has(item))) {
        const what = tracked.length === 1 ? `"${tracked[0]}" is` : `${tracked.length} files are`
        const choice = await prompt<'ignore' | 'untrack' | 'cancel'>({
          title: `Ignore "${displayLabel}"?`,
          description: `${what} tracked by git, so its changes keep showing under an ignore rule alone. Stop tracking ${tracked.length === 1 ? 'it' : 'them'} too? The ${tracked.length === 1 ? 'file stays' : 'files stay'} on disk.`,
          choices: [
            { value: 'ignore', label: 'Ignore' },
            { value: 'untrack', label: 'Ignore and stop tracking', primary: true },
            { value: 'cancel', label: 'Cancel' },
          ],
        })
        if (choice === null || choice === 'cancel') return
        untrack = choice === 'untrack'
      }
      await api.git.ignore(path, [target], scope, { untrack })
    },
    'worktree',
  )
}

/** Add an ignore rule for a file to the root `.gitignore`. */
export async function ignoreFile(store: StoreApi<RepoState>, file: Pick<FileChange, 'path'>, scope: IgnoreScope): Promise<void> {
  await ignoreTarget(store, file.path, scope, file.path)
}

/** Add an ignore rule for a folder to the root `.gitignore`. */
export async function ignoreFolder(store: StoreApi<RepoState>, folderPath: string): Promise<void> {
  const normalized = folderPath.replace(/^\/+|\/+$/g, '')
  await ignoreTarget(store, normalized, 'folder', `${normalized}/`)
}

/** Create an empty file in the working tree (optionally prefilled under `folder`) and open it for editing. */
export async function newFile(store: StoreApi<RepoState>, folder?: string): Promise<void> {
  const repoPath = store.getState().path
  const prefix = folder ? `${folder.replace(/^\/+|\/+$/g, '')}/` : ''
  await prompt({
    title: 'New file',
    description: 'The file is created in the working tree and opened for editing.',
    fields: [
      {
        name: 'path',
        type: 'text',
        label: 'Path',
        autoFocus: true,
        mono: true,
        value: prefix,
        placeholder: prefix ? `${prefix}name.ts` : 'src/greeting.ts',
        validate: (value) => newPathError(value.trim()),
      },
    ],
    submitLabel: 'Create file',
    onSubmit: async (values) => {
      const path = String(values.path).trim()
      // An existing file must not be emptied by mistake.
      if (await api.app.readTextFile(joinPath(repoPath, path))) throw new Error(`"${path}" already exists.`)
      try {
        await api.app.writeTextFile(joinPath(repoPath, path), '')
      } catch (cause) {
        throw new Error(errorMessage(cause))
      }
      await store.getState().refresh('worktree')
      store.getState().openView({ kind: 'file', path, editing: true })
    },
  })
}

/**
 * Open a file of the working tree for editing, chosen in the system's file picker. From the fuzzy
 * finder, this reaches any file of the repository, changed or not.
 */
export async function editAnyFile(store: StoreApi<RepoState>): Promise<void> {
  const repoPath = store.getState().path
  const picked = await api.app.pickFile({ title: 'Edit a file', defaultPath: repoPath })
  if (!picked) return
  // Every view of a file names it by its path in the repository, as git does.
  const root = repoPath.replace(/[\\/]+$/, '')
  if (!(picked.startsWith(`${root}/`) || picked.startsWith(`${root}\\`))) {
    toast('error', 'The file is not in this repository', `"${picked}" lies outside ${root}.`)
    return
  }
  store.getState().openView({ kind: 'file', path: picked.slice(root.length + 1), editing: true })
}

/** Remove a file from the working tree. A committed one then shows as a deletion, which can be discarded. */
export async function deleteFile(store: StoreApi<RepoState>, path: string): Promise<void> {
  const confirmed = await confirm({
    title: `Delete "${path}"?`,
    description: 'The file is removed from the working tree. A committed version can be brought back by discarding the deletion.',
    confirmLabel: 'Delete file',
    danger: true,
  })
  if (!confirmed) return
  await runOperation(
    store,
    `Delete ${path}`,
    async () => {
      await api.app.deleteFile(joinPath(store.getState().path, path))
    },
    'worktree',
  )
}
