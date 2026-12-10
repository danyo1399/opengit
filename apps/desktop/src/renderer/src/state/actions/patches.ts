/** Patch files: a commit written out as one, and one applied to the working tree. */
import type { Sha } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { api } from '@renderer/api/client'
import type { RepoState } from '@renderer/state/repoStore'
import { reportError, runOperation } from '@renderer/state/run'
import { notifyDone, toast } from '@renderer/state/uiStore'
import { shortSha } from '@renderer/util/format'
import { writeClipboardText } from '@renderer/util/clipboard'
import {
  patchFileName,
  workingTreePatchDialogTitle,
  workingTreePatchFileName,
  type WorkingTreePatchScope,
} from '@renderer/util/patchFileName'

export type PatchDestination = 'file' | 'clipboard'

export interface WorkingTreePatchRequest {
  kind: 'staged' | 'unstaged'
  paths: readonly string[]
  destination: PatchDestination
  scope: WorkingTreePatchScope
}

/** Write a commit as a patch file, where the user chooses, for `git am` or Apply patch to take. */
export async function savePatch(store: StoreApi<RepoState>, sha: Sha): Promise<void> {
  const state = store.getState()
  const summary = state.commits.find((commit) => commit.sha === sha)?.summary ?? (await api.git.commit(state.path, sha).catch(() => null))?.summary ?? ''
  const file = await api.app.pickSavePath({ title: `Save ${shortSha(sha)} as a patch`, defaultPath: patchFileName(summary) })
  if (!file) return
  try {
    await api.app.writeTextFile(file, await api.git.formatPatch(state.path, sha))
    notifyDone('Patch saved', file)
  } catch (error) {
    reportError(error, 'Create patch')
  }
}

async function savePatchToFile(patch: string, scope: WorkingTreePatchScope): Promise<boolean> {
  const file = await api.app.pickSavePath({
    title: workingTreePatchDialogTitle(scope),
    defaultPath: workingTreePatchFileName(scope),
  })
  if (!file) return false
  try {
    await api.app.writeTextFile(file, patch)
    notifyDone('Patch saved', file)
    return true
  } catch (error) {
    reportError(error, 'Create patch')
    return false
  }
}

async function copyPatchToClipboard(patch: string): Promise<boolean> {
  try {
    await writeClipboardText(patch)
    notifyDone('Patch copied')
    return true
  } catch (error) {
    reportError(error, 'Create patch')
    return false
  }
}

/**
 * Build a working-tree (staged or unstaged) patch for `request.paths`, excluding any
 * conflicted files, and send it to either a `.patch` file or the clipboard.
 */
export async function exportWorkingTreePatch(store: StoreApi<RepoState>, request: WorkingTreePatchRequest): Promise<boolean> {
  const state = store.getState()
  const conflicted = new Set((state.status?.files ?? []).filter((file) => file.conflicted).map((file) => file.path))
  const eligiblePaths = request.paths.filter((filePath) => !conflicted.has(filePath))
  if (eligiblePaths.length === 0) {
    toast('info', 'No changes to save', 'There are no diffable changes to write to a patch.')
    return false
  }
  let patch: string
  try {
    patch = await api.git.workingTreePatch(state.path, request.kind, eligiblePaths)
  } catch (error) {
    reportError(error, 'Create patch')
    return false
  }
  if (!patch.trim()) {
    toast('info', 'No changes to save', 'There are no diffable changes to write to a patch.')
    return false
  }
  return request.destination === 'clipboard' ? copyPatchToClipboard(patch) : savePatchToFile(patch, request.scope)
}

/** Write working-tree (staged or unstaged) changes for `paths` to a `.patch` file chosen by the user. */
export async function saveWorkingTreePatch(
  store: StoreApi<RepoState>,
  kind: 'staged' | 'unstaged',
  paths: readonly string[],
  label: string,
): Promise<void> {
  await exportWorkingTreePatch(store, {
    kind,
    paths,
    destination: 'file',
    scope: { kind: 'folder', folderPath: label },
  })
}

/** Pick a patch file and apply its changes to the working tree, to be looked over and committed. */
export async function applyPatchFile(store: StoreApi<RepoState>): Promise<void> {
  const path = store.getState().path
  const file = await api.app.pickFile({ title: 'Apply a patch', filters: [{ name: 'Patches', extensions: ['patch', 'diff'] }] })
  if (!file) return
  const read = await api.app.readTextFile(file).catch(() => null)
  if (!read || read.binary || read.truncated || !read.content.trim()) {
    toast('error', 'Cannot apply the patch', 'The file could not be read as a patch.')
    return
  }
  const applied = await runOperation(
    store,
    'Apply patch',
    async () => {
      if (!(await api.git.applyPatch(path, read.content, { check: true }))) {
        throw new Error('The patch does not apply to the working tree: the files it changes differ from what it expects.')
      }
      await api.git.applyPatch(path, read.content)
    },
    'worktree',
  )
  if (applied) notifyDone('Patch applied', 'Its changes are in the working tree, unstaged.')
}
