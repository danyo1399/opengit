/** Stashes: saving, applying, popping and dropping. */
import type { Stash } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { api } from '@renderer/api/client'
import { errorDetail, isOverwriteError, reportError, runOperation } from '@renderer/state/actions'
import { stashRef } from '@renderer/state/refVisibility'
import type { RepoState } from '@renderer/state/repoStore'
import { notifyDone, toast } from '@renderer/state/uiStore'
import { countLabel } from '@renderer/util/format'
import { confirm } from '@renderer/ui/confirm'
import { prompt } from '@renderer/ui/prompt'

/** Find a stash entry again by its commit; others may have been added since it was seen. */
async function findStash(repoPath: string, sha: string): Promise<Stash | undefined> {
  return (await api.git.stashes(repoPath)).find((stash) => stash.sha === sha)
}

/** Save the working tree changes to the stash. Undoing removes exactly that entry. */
export async function stashSave(store: StoreApi<RepoState>, options: { includeUntracked?: boolean } = {}): Promise<void> {
  const state = store.getState()
  if (state.status?.clean) {
    toast('info', 'Nothing to stash', 'The working tree is clean.')
    return
  }
  const hasUntracked = (state.status?.untrackedCount ?? 0) > 0
  // Suggest a message from the changes; with no AI provider it is a plain description of the files.
  const suggestion = await api.ai.stashMessage(state.path).catch(() => '')
  await prompt({
    title: 'Stash changes',
    fields: [
      { name: 'message', type: 'text', label: 'Message', value: suggestion, placeholder: 'Optional: what is this stash for?' },
      { name: 'untracked', type: 'checkbox', label: 'Include untracked files', value: options.includeUntracked ?? hasUntracked },
    ],
    submitLabel: 'Stash',
    onSubmit: async (values) => {
      await stashChanges(store, { message: String(values.message), includeUntracked: Boolean(values.untracked) })
    },
  })
}

/**
 * Save the working tree changes (or only `paths`) to the stash under a message,
 * without asking. Undoing removes exactly that entry. Returns whether a stash entry was made.
 */
export async function stashChanges(
  store: StoreApi<RepoState>,
  options: { message?: string; includeUntracked?: boolean; paths?: readonly string[] },
): Promise<boolean> {
  const repoPath = store.getState().path
  const paths = options.paths && options.paths.length > 0 ? [...options.paths] : undefined
  const save = async (): Promise<Stash | null> => {
    const stash = await api.git.stashPush(repoPath, {
      message: options.message?.trim() || undefined,
      includeUntracked: Boolean(options.includeUntracked),
      paths,
    })
    await store.getState().refresh('refs')
    return stash
  }
  try {
    const stash = await save()
    if (!stash) {
      toast('info', 'Nothing to stash', paths ? 'There are no local changes to stash for the selected path.' : 'The working tree is clean.')
      return false
    }
    store.getState().pushUndo({
      label: 'Stash changes',
      description: 'Remove the stash entry. The working tree is left as it is.',
      undo: async () => {
        const entry = await findStash(repoPath, stash.sha)
        if (entry) await api.git.stashDrop(repoPath, entry.index)
        await store.getState().refresh('refs')
      },
      redo: async () => {
        await save()
      },
    })
    return true
  } catch (error) {
    reportError(error, 'Stash changes')
    await store.getState().refresh('worktree')
    return false
  }
}

/** Stash changes for the given file paths, including untracked files by default. */
export async function stashPaths(
  store: StoreApi<RepoState>,
  paths: readonly string[],
  options: { label?: string; includeUntracked?: boolean } = {},
): Promise<boolean> {
  if (paths.length === 0) return false
  const saved = await stashChanges(store, {
    message: options.label ? `Stash ${options.label}` : undefined,
    includeUntracked: options.includeUntracked ?? true,
    paths,
  })
  if (saved) notifyDone('Changes stashed', options.label ?? countLabel(paths.length, 'file'))
  return saved
}

/** Apply a stash entry, dropping it afterwards when `pop` is set and the apply is clean. */
export async function stashApply(store: StoreApi<RepoState>, index: number, options: { pop?: boolean } = {}): Promise<void> {
  const state = store.getState()
  try {
    const outcome = options.pop ? await api.git.stashPop(state.path, index) : await api.git.stashApply(state.path, index)
    if (outcome.status === 'conflicts') toast('warning', 'The stash did not apply cleanly', 'Resolve the conflicted files to finish.')
    await store.getState().refresh('refs')
  } catch (error) {
    // git will not merge a stash into files that have uncommitted changes of their own now. It says
    // so only in its own words, which name no way forward, so the way forward is what gets shown.
    toast(
      'error',
      isOverwriteError(error)
        ? 'The stash could not be applied: its files have uncommitted changes. Commit or discard those first, or save them to another stash.'
        : 'The stash could not be applied',
      errorDetail(error),
    )
    await store.getState().refresh('worktree')
  }
}

/** Remove a stash entry. Undoing puts the same entry back on top of the list. */
export async function stashDrop(store: StoreApi<RepoState>, index: number): Promise<void> {
  const repoPath = store.getState().path
  const stash = store.getState().stashes.find((item) => item.index === index)
  const confirmed = await confirm({
    title: `Delete stash@{${index}}?`,
    description: stash ? `"${stash.message}" is removed from the stash list. This can be undone.` : undefined,
    confirmLabel: 'Delete stash',
    danger: true,
  })
  if (!confirmed) return

  const dropAgain = async () => {
    if (!stash) return
    const entry = await findStash(repoPath, stash.sha)
    if (entry) await api.git.stashDrop(repoPath, entry.index)
    await store.getState().refresh('refs')
  }
  const ok = await runOperation(store, `Delete stash@{${index}}`, () => api.git.stashDrop(repoPath, index))
  if (ok && stash) {
    store.getState().pushUndo({
      label: `Delete stash@{${index}}`,
      description: `Put "${stash.message}" back on the stash list.`,
      undo: async () => {
        await api.git.storeStash(repoPath, stash.sha, stash.message)
        await store.getState().refresh('refs')
      },
      redo: dropAgain,
    })
  }
}

/** Edit a stash entry's message. Undoing restores its previous message. */
export async function editStashMessage(store: StoreApi<RepoState>, index: number): Promise<void> {
  const state = store.getState()
  const stash = state.stashes.find((item) => item.index === index)
  if (!stash) return

  const repoPath = state.path
  const oldMessage = stash.message

  const applyMessage = async (targetSha: string, fallbackIndex: number, message: string): Promise<Stash | null> => {
    const entry = await findStash(repoPath, targetSha)
    const targetIndex = entry?.index ?? fallbackIndex
    const updated = await api.git.stashEditMessage(repoPath, targetIndex, message)

    const currentState = store.getState()
    const oldRef = stashRef({ sha: targetSha })
    const newRef = stashRef(updated)
    const { auto, hidden, solo } = currentState.refVisibility
    const replaceRef = (rules: string[]) => rules.map((rule) => (rule === oldRef ? newRef : rule))
    if (hidden.includes(oldRef) || solo.includes(oldRef)) {
      currentState.setRefVisibility({ auto, hidden: replaceRef(hidden), solo: replaceRef(solo) })
    }

    await currentState.refresh('refs')

    const refreshed = store.getState()
    if (refreshed.selected.includes(targetSha)) {
      refreshed.select(refreshed.selected.map((sha) => (sha === targetSha ? updated.sha : sha)))
    }
    if (refreshed.inspected === targetSha) {
      refreshed.inspect(updated.sha)
    }
    return updated
  }

  await prompt({
    title: 'Edit stash message',
    fields: [
      {
        name: 'message',
        type: 'text',
        label: 'Message',
        value: stash.message,
        autoFocus: true,
        selectOnFocus: true,
        validate: (value) => (value.trim() === '' ? 'Enter a stash message.' : undefined),
      },
    ],
    submitLabel: 'Save',
    onSubmit: async (values) => {
      const nextMessage = String(values.message).trim().replace(/\r?\n/g, ' ')
      if (nextMessage === oldMessage) return
      let currentSha = stash.sha
      try {
        const updated = await applyMessage(currentSha, stash.index, nextMessage)
        if (!updated) return
        currentSha = updated.sha
        store.getState().pushUndo({
          label: 'Edit stash message',
          description: `Restore stash message "${oldMessage}".`,
          undo: async () => {
            const reverted = await applyMessage(currentSha, stash.index, oldMessage)
            if (reverted) currentSha = reverted.sha
          },
          redo: async () => {
            const reapplied = await applyMessage(currentSha, stash.index, nextMessage)
            if (reapplied) currentSha = reapplied.sha
          },
        })
      } catch (error) {
        reportError(error, 'Edit stash message')
        await store.getState().refresh('refs')
      }
    },
  })
}

/** Show a stash entry's changes in a diff page. */
export function viewStash(store: StoreApi<RepoState>, index: number): void {
  const stash = store.getState().stashes.find((item) => item.index === index)
  store.getState().openView({ kind: 'diff', target: { kind: 'stash', index }, title: stash?.message ?? `stash@{${index}}` })
}
