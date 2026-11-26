/** Patch files: a commit written out as one, and one applied to the working tree. */
import type { Sha } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { api } from '@renderer/api/client'
import type { RepoState } from '@renderer/state/repoStore'
import { reportError, runOperation } from '@renderer/state/run'
import { notifyDone, toast } from '@renderer/state/uiStore'
import { shortSha } from '@renderer/util/format'
import { changesPatchFileName, patchFileName } from '@renderer/util/patchFileName'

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

/** Write working-tree (staged or unstaged) changes for `paths` to a `.patch` file chosen by the user. */
export async function saveWorkingTreePatch(
  store: StoreApi<RepoState>,
  kind: 'staged' | 'unstaged',
  paths: readonly string[],
  label: string,
): Promise<void> {
  if (paths.length === 0) return
  const state = store.getState()
  let patch: string
  try {
    patch = await api.git.workingTreePatch(state.path, kind, [...paths])
  } catch (error) {
    reportError(error, 'Create patch')
    return
  }
  if (!patch.trim()) {
    toast('info', 'No changes to save', 'There are no diffable changes to write to a patch.')
    return
  }
  const file = await api.app.pickSavePath({ title: `Save changes in ${label} as a patch`, defaultPath: changesPatchFileName(label) })
  if (!file) return
  try {
    await api.app.writeTextFile(file, patch)
    notifyDone('Patch saved', file)
  } catch (error) {
    reportError(error, 'Create patch')
  }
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
