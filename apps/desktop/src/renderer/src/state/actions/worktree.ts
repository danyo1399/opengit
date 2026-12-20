/** Staging, unstaging, discarding and committing. */
import type { FileChange, InProgressOperation, Sha, WorkingTreeStatus } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { api } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import type { CenterView, RepoState } from '@renderer/state/repoStore'
import { isWorkingTreeDiffStale, stagedFiles } from '@renderer/state/repoStore'
import { runOperation, runTracked } from '@renderer/state/run'
import { toast } from '@renderer/state/uiStore'
import { countLabel } from '@renderer/util/format'
import { confirm } from '@renderer/ui/confirm'
import { settleEdits } from './files'

/** Stage whole files. */
export async function stagePaths(store: StoreApi<RepoState>, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return
  // Edits made in the app but not saved yet are not on disk to be staged.
  if (!(await settleEdits(store, paths))) return
  await runOperation(store, 'Staging', () => api.git.stage(store.getState().path, [...paths]), 'worktree')
}

export async function stageAll(store: StoreApi<RepoState>): Promise<void> {
  if (!(await settleEdits(store, Object.keys(store.getState().drafts)))) return
  await runOperation(store, 'Staging', () => api.git.stageAll(store.getState().path), 'worktree')
}

/** Unstage whole files; the working tree is not touched. */
export async function unstagePaths(store: StoreApi<RepoState>, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return
  await runOperation(store, 'Unstaging', () => api.git.unstage(store.getState().path, [...paths]), 'worktree')
}

export async function unstageAll(store: StoreApi<RepoState>): Promise<void> {
  await runOperation(store, 'Unstaging', () => api.git.unstageAll(store.getState().path), 'worktree')
}

/** Apply a patch built from selected hunks or lines, e.g. to stage part of a file. */
export async function applyPatch(
  store: StoreApi<RepoState>,
  patch: string,
  options: { title: string; cached?: boolean; reverse?: boolean },
): Promise<void> {
  const path = store.getState().path
  const ok = await runOperation(
    store,
    options.title,
    async () => {
      const applies = await api.git.applyPatch(path, patch, { ...options, check: true })
      if (!applies) throw new Error('The selection no longer matches the file. Refresh and try again.')
      await api.git.applyPatch(path, patch, options)
    },
    'worktree',
  )
  if (ok && !options.cached && options.reverse) {
    store.getState().pushUndo({
      label: options.title,
      description: 'Restore the discarded changes in the working tree.',
      undo: async () => {
        await api.git.applyPatch(path, patch, { reverse: false })
        await store.getState().refresh('worktree')
      },
      redo: async () => {
        await api.git.applyPatch(path, patch, { reverse: true })
        await store.getState().refresh('worktree')
      },
    })
  }
}

/**
 * Throw away changes to files. Untracked files are deleted. The tracked
 * changes are backed up first, so the discard can be undone.
 */
export async function discardPaths(store: StoreApi<RepoState>, paths: readonly string[]): Promise<boolean> {
  if (paths.length === 0) return false
  const state = store.getState()
  const files = (state.status?.files ?? []).filter((file) => paths.includes(file.path))
  if (!(await confirmDiscard(files))) return false

  const path = state.path
  // Untracked files cannot be backed up, so only offer undo when tracked files were changed.
  const backup = files.some((file) => !file.untracked) ? await api.git.backupWorktree(path).catch(() => null) : null
  const ok = await runOperation(store, 'Discarding', () => api.git.discard(path, [...paths]), 'worktree')
  if (ok && backup) {
    state.pushUndo({
      label: 'Discard changes',
      description: 'Restore the discarded changes to tracked files. Untracked files are not restored.',
      undo: async () => {
        await api.git.restoreWorktree(path, backup)
        await store.getState().refresh('worktree')
      },
      redo: async () => {
        await api.git.discard(path, [...paths])
        await store.getState().refresh('worktree')
      },
    })
  }
  return ok
}

export async function discardAll(store: StoreApi<RepoState>): Promise<boolean> {
  const state = store.getState()
  const files = state.status?.files ?? []
  if (files.length === 0) return false
  if (!(await confirmDiscard(files, true))) return false
  const path = state.path
  const backup = files.some((file) => !file.untracked) ? await api.git.backupWorktree(path).catch(() => null) : null
  const ok = await runOperation(store, 'Discarding', () => api.git.discardAll(path), 'worktree')
  if (ok && backup) {
    state.pushUndo({
      label: 'Discard all changes',
      description: 'Restore the discarded changes to tracked files. Untracked files are not restored.',
      undo: async () => {
        await api.git.restoreWorktree(path, backup)
        await store.getState().refresh('worktree')
      },
      redo: async () => {
        await api.git.discardAll(path)
        await store.getState().refresh('worktree')
      },
    })
  }
  return ok
}

/**
 * Ask before discarding, unless the user turned that confirmation off. Only
 * tracked changes can be restored afterwards; untracked files are deleted.
 */
async function confirmDiscard(files: readonly FileChange[], all = false): Promise<boolean> {
  if (!useApp.getState().settings.confirmDiscardAll) return true
  const untracked = files.filter((file) => file.untracked).length
  return confirm({
    title: all ? 'Discard all changes?' : 'Discard changes?',
    description: [
      `Changes to ${countLabel(files.length, 'file')} will be lost for good.`,
      untracked > 0 ? `${countLabel(untracked, 'untracked file')} will be deleted.` : '',
    ]
      .filter(Boolean)
      .join(' '),
    confirmLabel: all ? 'Discard all' : 'Discard',
    danger: true,
  })
}

/**
 * Whether an open view is a working-tree diff whose changes are gone after a commit.
 * After a successful commit, staged changes are always empty; unstaged/worktree diffs
 * are stale when the file (or whole tree) no longer has matching changes in `status`.
 */
export function isWorkingTreeDiffStaleAfterCommit(view: CenterView | null, status: WorkingTreeStatus | null): boolean {
  if (view?.kind === 'diff' && view.target.kind === 'staged' && !status) return true
  return isWorkingTreeDiffStale(view, status)
}

/**
 * Whether the commit graph should show the current checkout's WIP row: whenever
 * there are uncommitted changes, or while a merge is in progress so the merge
 * commit panel stays reachable even when the resolved index matches HEAD.
 */
export function shouldShowWipRow(status: WorkingTreeStatus | null, operation: InProgressOperation | null): boolean {
  return Boolean(status && (!status.clean || operation?.type === 'merge'))
}

/**
 * Whether there is something to commit: amending the last commit, staged files,
 * or an in-progress operation (merge, rebase, cherry-pick, or revert) that may
 * conclude with no diff against HEAD.
 */
export function hasSomethingToCommit(state: Pick<RepoState, 'amend' | 'status' | 'operation'>): boolean {
  return state.amend || stagedFiles(state.status).length > 0 || Boolean(state.operation)
}

/** Whether the repository's commit state passes client-side validation. */
export function canCommitChanges(
  state: Pick<RepoState, 'commitMessage' | 'amend' | 'status' | 'operation'>,
  busy = false,
): boolean {
  return state.commitMessage.trim().length > 0 && hasSomethingToCommit(state) && !busy
}

/**
 * Commit the staged changes (or amend the last commit) with the message typed
 * in the commit panel. Returns the new sha, or null when nothing was committed.
 */
export async function commitStaged(
  store: StoreApi<RepoState>,
  options: { noVerify?: boolean; signoff?: boolean; amend?: boolean } = {},
): Promise<Sha | null> {
  const state = store.getState()
  const path = state.path
  const message = state.commitMessage.trim()
  const amend = options.amend ?? state.amend
  if (!message) {
    toast('warning', 'Nothing to commit', 'Write a commit message first.')
    return null
  }
  if (!hasSomethingToCommit({ ...state, amend })) {
    toast('warning', 'Nothing staged', 'Stage files, hunks or lines before committing.')
    return null
  }

  const result = await runTracked(store, {
    title: amend ? 'Amend commit' : 'Commit',
    mode: 'soft',
    describe: () => `Move the branch back to the previous commit and keep the changes staged.`,
    run: () => api.git.commitChanges(path, { message, amend, noVerify: options.noVerify || undefined, signoff: options.signoff || undefined }),
    settle: (phase, sha) => {
      if (phase === 'run') {
        store.getState().setCommitMessage('', false)
        store.getState().suppressSmartAmendFor(sha ?? null)
      } else {
        // The message comes back after an undo, so the commit can be redone.
        store.getState().setCommitMessage(message, amend)
      }
    },
  })
  if (result.ok) {
    const next = store.getState()
    if (isWorkingTreeDiffStaleAfterCommit(next.view, next.status)) next.closeView()
    return result.result
  }
  return null
}
