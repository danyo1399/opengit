/**
 * Actions for the working-tree file explorer: creating folders, renaming,
 * moving, copying/pasting, duplicating, and deleting files or directories,
 * while keeping open views, drafts, and chat context synchronized.
 */
import type { StoreApi } from 'zustand'
import type { AgentGitContext } from '@shared/agentChat'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import type { CenterView, FileDraft, RepoState } from '@renderer/state/repoStore'
import { toast, useUi, type ExplorerClipboard } from '@renderer/state/uiStore'
import { confirm } from '@renderer/ui/confirm'
import { prompt } from '@renderer/ui/prompt'
import { rebasePath } from '@renderer/util/explorerTree'
import { newPathError } from '@renderer/util/fileText'
import { baseName, dirName } from '@renderer/util/format'
import { samePath } from '@renderer/util/paths'

export type { ExplorerClipboard }

function findOpenRepoStore(repoPath: string): StoreApi<RepoState> | undefined {
  const stores = useApp.getState().repoStores
  return stores[repoPath] ?? Object.entries(stores).find(([key]) => samePath(key, repoPath))?.[1]
}

/** Update the shared File Explorer clipboard when its referenced source entry (or an ancestor) is renamed or moved. */
export function syncClipboardAfterRename(repoPath: string, fromPath: string, toPath: string): void {
  if (fromPath === toPath) return
  const clip = useUi.getState().explorerClipboard
  if (!clip || !samePath(clip.repoPath, repoPath)) return
  const rebased = rebasePath(clip.path, fromPath, toPath)
  if (rebased) useUi.getState().setExplorerClipboard({ ...clip, path: rebased })
}

/** Clear the shared File Explorer clipboard when its referenced source entry (or an ancestor) is deleted. */
export function syncClipboardAfterDelete(repoPath: string, targetPath: string): void {
  const clip = useUi.getState().explorerClipboard
  if (!clip || !samePath(clip.repoPath, repoPath)) return
  if (isTargetOrInside(clip.path, targetPath)) useUi.getState().setExplorerClipboard(null)
}

function normalizeFolderInput(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

function validateSegmentName(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return 'Enter a name.'
  if (trimmed === '.' || trimmed === '..' || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    return 'Enter a single file or folder name without slashes.'
  }
  return undefined
}

function validateDestinationFolder(raw: string): string | undefined {
  const normalized = normalizeFolderInput(raw)
  if (!normalized) return undefined
  return newPathError(normalized)
}

function isTargetOrInside(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`)
}

/** Update any open views, unsaved drafts, and chat context items after a file or folder rename/move. */
export function syncRenamedPathsInStore(store: StoreApi<RepoState>, fromPath: string, toPath: string): void {
  if (fromPath === toPath) return
  store.setState((state) => {
    let draftsChanged = false
    const nextDrafts: Record<string, FileDraft> = {}
    for (const [draftPath, draft] of Object.entries(state.drafts)) {
      const rebased = rebasePath(draftPath, fromPath, toPath)
      if (rebased) {
        draftsChanged = true
        nextDrafts[rebased] = draft
      } else {
        nextDrafts[draftPath] = draft
      }
    }

    let nextView: CenterView | null = state.view
    if (nextView && 'path' in nextView && typeof nextView.path === 'string') {
      const rebased = rebasePath(nextView.path, fromPath, toPath)
      if (rebased) nextView = { ...nextView, path: rebased }
    }

    const updateContextList = (items: readonly AgentGitContext[]): { items: AgentGitContext[]; changed: boolean } => {
      let changed = false
      const next = items.map((item) => {
        if (item.kind !== 'file' && item.kind !== 'folder') return item
        const rebased = rebasePath(item.path, fromPath, toPath)
        if (!rebased) return item
        changed = true
        return { ...item, path: rebased }
      })
      return { items: next, changed }
    }

    const nextContext = updateContextList(state.chatContext)
    let sessionMapChanged = false
    const nextContextBySession: RepoState['chatContextBySession'] = {}
    for (const [key, entry] of Object.entries(state.chatContextBySession)) {
      const updated = updateContextList(entry.items)
      if (updated.changed) {
        sessionMapChanged = true
        nextContextBySession[key] = { ...entry, items: updated.items }
      } else {
        nextContextBySession[key] = entry
      }
    }

    const rebasedDraftFolder = state.chatDraftFolder ? rebasePath(state.chatDraftFolder, fromPath, toPath) : null

    return {
      ...(draftsChanged ? { drafts: nextDrafts } : {}),
      ...(nextView !== state.view ? { view: nextView } : {}),
      ...(nextContext.changed ? { chatContext: nextContext.items } : {}),
      ...(sessionMapChanged ? { chatContextBySession: nextContextBySession } : {}),
      ...(rebasedDraftFolder ? { chatDraftFolder: rebasedDraftFolder } : {}),
    }
  })
}

/** Drop drafts and close open file/blame/history views when a path (or its parent folder) is deleted. */
export function syncDeletedPathInStore(store: StoreApi<RepoState>, targetPath: string): void {
  store.setState((state) => {
    let draftsChanged = false
    const nextDrafts: Record<string, FileDraft> = {}
    for (const [draftPath, draft] of Object.entries(state.drafts)) {
      if (isTargetOrInside(draftPath, targetPath)) {
        draftsChanged = true
      } else {
        nextDrafts[draftPath] = draft
      }
    }

    let closeOpenView = false
    if (state.view && (state.view.kind === 'file' || state.view.kind === 'blame' || state.view.kind === 'history')) {
      if (isTargetOrInside(state.view.path, targetPath)) closeOpenView = true
    }

    return {
      ...(draftsChanged ? { drafts: nextDrafts } : {}),
      ...(closeOpenView ? { view: null } : {}),
    }
  })
}

/** Create a new folder inside the working tree (optionally prefilled under `parentFolder`). */
export async function newFolder(store: StoreApi<RepoState>, parentFolder?: string): Promise<string | null> {
  const repoPath = store.getState().path
  const prefix = parentFolder ? `${normalizeFolderInput(parentFolder)}/` : ''
  let createdPath: string | null = null
  await prompt({
    title: 'New folder',
    description: 'The folder is created in the working tree.',
    fields: [
      {
        name: 'path',
        type: 'text',
        label: 'Path',
        autoFocus: true,
        mono: true,
        value: prefix,
        placeholder: prefix ? `${prefix}components` : 'src/components',
        validate: (value) => newPathError(value.trim()),
      },
    ],
    submitLabel: 'Create folder',
    onSubmit: async (values) => {
      const target = normalizeFolderInput(String(values.path))
      try {
        await api.app.createDirectory(repoPath, target)
      } catch (cause) {
        throw new Error(errorMessage(cause))
      }
      createdPath = target
      await store.getState().refresh('worktree')
    },
  })
  return createdPath
}

/** Rename a file or folder in place. */
export async function renameEntry(store: StoreApi<RepoState>, entryPath: string, kind: 'file' | 'dir'): Promise<string | null> {
  const repoPath = store.getState().path
  const parent = dirName(entryPath)
  const currentName = baseName(entryPath)
  let renamedTo: string | null = null

  await prompt({
    title: `Rename ${kind === 'dir' ? 'folder' : 'file'}`,
    description: `Enter a new name for "${entryPath}".`,
    fields: [
      {
        name: 'name',
        type: 'text',
        label: 'Name',
        autoFocus: true,
        mono: true,
        value: currentName,
        validate: validateSegmentName,
      },
    ],
    submitLabel: 'Rename',
    onSubmit: async (values) => {
      const nextName = String(values.name).trim()
      const nextPath = parent ? `${parent}/${nextName}` : nextName
      if (nextPath === entryPath) {
        renamedTo = nextPath
        return
      }
      try {
        await api.app.renamePath(repoPath, entryPath, nextPath)
      } catch (cause) {
        throw new Error(errorMessage(cause))
      }
      syncRenamedPathsInStore(store, entryPath, nextPath)
      syncClipboardAfterRename(repoPath, entryPath, nextPath)
      renamedTo = nextPath
      await store.getState().refresh('worktree')
    },
  })
  return renamedTo
}

/** Move a file or folder into `destinationFolder` (or prompt for one when omitted). */
export async function moveEntry(
  store: StoreApi<RepoState>,
  entryPath: string,
  kind: 'file' | 'dir',
  destinationFolder?: string,
): Promise<string | null> {
  const repoPath = store.getState().path
  const name = baseName(entryPath)

  if (destinationFolder !== undefined) {
    const folder = normalizeFolderInput(destinationFolder)
    const nextPath = folder ? `${folder}/${name}` : name
    if (nextPath === entryPath) return entryPath
    if (kind === 'dir' && isTargetOrInside(nextPath, entryPath)) {
      toast('error', 'Cannot move folder', `Cannot move "${entryPath}" into itself.`)
      return null
    }
    try {
      await api.app.renamePath(repoPath, entryPath, nextPath)
      syncRenamedPathsInStore(store, entryPath, nextPath)
      syncClipboardAfterRename(repoPath, entryPath, nextPath)
      await store.getState().refresh('worktree')
      return nextPath
    } catch (cause) {
      toast('error', `Could not move "${entryPath}"`, errorMessage(cause))
      return null
    }
  }

  let movedTo: string | null = null
  await prompt({
    title: `Move ${kind === 'dir' ? 'folder' : 'file'}`,
    description: `Move "${entryPath}" to another folder (leave blank for repository root).`,
    fields: [
      {
        name: 'folder',
        type: 'text',
        label: 'Destination folder',
        autoFocus: true,
        mono: true,
        value: dirName(entryPath),
        placeholder: 'src/components',
        validate: validateDestinationFolder,
      },
    ],
    submitLabel: 'Move',
    onSubmit: async (values) => {
      const folder = normalizeFolderInput(String(values.folder))
      const nextPath = folder ? `${folder}/${name}` : name
      if (nextPath === entryPath) {
        movedTo = entryPath
        return
      }
      if (kind === 'dir' && isTargetOrInside(nextPath, entryPath)) {
        throw new Error(`Cannot move "${entryPath}" into itself.`)
      }
      try {
        await api.app.renamePath(repoPath, entryPath, nextPath)
      } catch (cause) {
        throw new Error(errorMessage(cause))
      }
      syncRenamedPathsInStore(store, entryPath, nextPath)
      syncClipboardAfterRename(repoPath, entryPath, nextPath)
      movedTo = nextPath
      await store.getState().refresh('worktree')
    },
  })
  return movedTo
}

/** Paste a copied or cut entry into `targetFolder` (empty string for repository root), within the same repository or from another repository. */
export async function pasteEntry(
  store: StoreApi<RepoState>,
  clipboard: ExplorerClipboard,
  targetFolder: string,
): Promise<{ pastedPath: string; clearClipboard: boolean } | null> {
  const targetRepoPath = store.getState().path
  const sourceRepoPath = clipboard.repoPath
  const isSameRepo = samePath(sourceRepoPath, targetRepoPath)
  const folder = normalizeFolderInput(targetFolder)
  const name = baseName(clipboard.path)
  const destPath = folder ? `${folder}/${name}` : name

  if (clipboard.mode === 'cut') {
    if (isSameRepo) {
      const moved = await moveEntry(store, clipboard.path, clipboard.kind, folder)
      return moved ? { pastedPath: moved, clearClipboard: true } : null
    }
    try {
      await api.app.renamePath(sourceRepoPath, clipboard.path, destPath, targetRepoPath)
      const sourceStore = findOpenRepoStore(sourceRepoPath)
      if (sourceStore) {
        syncDeletedPathInStore(sourceStore, clipboard.path)
        void sourceStore.getState().refresh('worktree')
      }
      await store.getState().refresh('worktree')
      return { pastedPath: destPath, clearClipboard: true }
    } catch (cause) {
      toast('error', `Could not paste "${clipboard.path}"`, errorMessage(cause))
      return null
    }
  }

  try {
    const pastedPath = await api.app.copyPath(sourceRepoPath, clipboard.path, destPath, targetRepoPath)
    await store.getState().refresh('worktree')
    return { pastedPath, clearClipboard: false }
  } catch (cause) {
    toast('error', `Could not paste "${clipboard.path}"`, errorMessage(cause))
    return null
  }
}

/** Duplicate a file or folder alongside itself in the working tree. */
export async function duplicateEntry(store: StoreApi<RepoState>, entryPath: string): Promise<string | null> {
  try {
    const created = await api.app.copyPath(store.getState().path, entryPath, entryPath)
    await store.getState().refresh('worktree')
    return created
  } catch (cause) {
    toast('error', `Could not duplicate "${entryPath}"`, errorMessage(cause))
    return null
  }
}

/** Confirm and delete a file, folder, or symbolic link from the working tree. */
export async function deleteEntry(
  store: StoreApi<RepoState>,
  entryPath: string,
  kind: 'file' | 'dir',
  symlink = false,
): Promise<boolean> {
  const confirmed = await confirm({
    title: `Delete "${entryPath}"?`,
    description: symlink
      ? 'Only the symbolic link will be removed from the working tree. Its target will not be deleted.'
      : kind === 'dir'
        ? 'The folder and all files inside it will be removed from the working tree. Committed files can be restored by discarding the deletions.'
        : 'The file will be removed from the working tree. A committed version can be brought back by discarding the deletion.',
    confirmLabel: symlink ? 'Delete link' : kind === 'dir' ? 'Delete folder' : 'Delete file',
    danger: true,
  })
  if (!confirmed) return false
  try {
    const repoPath = store.getState().path
    await api.app.deletePath(repoPath, entryPath)
    syncDeletedPathInStore(store, entryPath)
    syncClipboardAfterDelete(repoPath, entryPath)
    await store.getState().refresh('worktree')
    return true
  } catch (cause) {
    toast('error', `Could not delete "${entryPath}"`, errorMessage(cause))
    return false
  }
}
