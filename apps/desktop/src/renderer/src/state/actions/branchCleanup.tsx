/** Open the merged-branch cleanup view and execute confirmed batch branch deletions. */
import type { MergedBranchCandidate } from '@opengit/core'
import { runningWorktreeAgentsWarning } from '@shared/worktreeStatus'
import { Cloud, FolderGit2, GitBranch, Trash2 } from 'lucide-react'
import type { StoreApi } from 'zustand'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import type { RepoState } from '@renderer/state/repoStore'
import { restoreSnapshot, snapshotRefs } from '@renderer/state/run'
import { toast } from '@renderer/state/uiStore'
import { DialogNote, worktreeRunningAgentsWarningBody } from '@renderer/ui/BranchCard'
import { prompt } from '@renderer/ui/prompt'
import { isBranchDeletable } from '@renderer/util/branchCleanup'
import { countLabel, shortSha } from '@renderer/util/format'
import {
  cleanupRemovedWorktree,
  closeWorktreeTerminals,
  runningAgentsInWorktree,
  stopWorktreeAgentChats,
} from './worktrees'

export interface BatchBranchDeleteResult {
  deletedRefs: string[]
  deletedLocal: MergedBranchCandidate[]
  deletedRemote: MergedBranchCandidate[]
  removedWorktrees: MergedBranchCandidate[]
  skippedDirty: MergedBranchCandidate[]
  failed: { branch: MergedBranchCandidate; error: string }[]
}

export interface DeleteMergedBranchesOptions {
  /** Allow removing linked worktrees checked out on selected branches. */
  includeWorktrees?: boolean
  /** Called immediately after each individual branch deletion succeeds. */
  onBranchDeleted?: (branch: MergedBranchCandidate) => void
}

/** Open the merged-branch cleanup view, optionally pre-selecting `target`. */
export function openBranchCleanup(store: StoreApi<RepoState>, target?: string): void {
  store.getState().openView({ kind: 'branchCleanup', ...(target ? { target } : {}) })
}

/** Confirm and delete the user-selected merged local and/or remote branches (removing clean linked worktrees when enabled). */
export async function deleteMergedBranches(
  store: StoreApi<RepoState>,
  items: readonly MergedBranchCandidate[],
  options?: DeleteMergedBranchesOptions,
): Promise<BatchBranchDeleteResult | null> {
  const includeWorktrees = options?.includeWorktrees === true
  const deletable = items.filter((item) => isBranchDeletable(item, { includeWorktrees }))
  if (deletable.length === 0) return null

  const path = store.getState().path

  // Safety pre-check: verify every affected linked worktree is clean (`git status --porcelain`) before confirming.
  const worktreeCandidates = deletable.filter((item) => !item.isRemote && Boolean(item.worktreePath))
  const skippedDirty: MergedBranchCandidate[] = []
  const dirtyRefs = new Set<string>()

  if (worktreeCandidates.length > 0) {
    const checks = await Promise.all(
      worktreeCandidates.map(async (item) => {
        try {
          const clean = await api.git.isWorktreeClean(path, item.worktreePath!)
          return { item, clean }
        } catch {
          return { item, clean: false }
        }
      }),
    )
    for (const { item, clean } of checks) {
      if (!clean) {
        skippedDirty.push(item)
        dirtyRefs.add(item.fullRef)
      }
    }
  }

  const toDelete = deletable.filter((item) => !dirtyRefs.has(item.fullRef))
  if (toDelete.length === 0) {
    const skippedDetail = skippedDirty
      .map((item) => `${item.name} (${item.worktreeName ?? item.worktreePath})`)
      .join('\n')
    toast(
      'warning',
      `Skipped ${countLabel(skippedDirty.length, 'dirty worktree', 'dirty worktrees')}`,
      `Commit, stash, or discard changes before removing these worktrees:\n${skippedDetail}`,
    )
    return {
      deletedRefs: [],
      deletedLocal: [],
      deletedRemote: [],
      removedWorktrees: [],
      skippedDirty,
      failed: [],
    }
  }

  const localItems = toDelete.filter((item) => !item.isRemote)
  const remoteItems = toDelete.filter((item) => item.isRemote)
  const worktreeItems = localItems.filter((item) => Boolean(item.worktreePath))

  let runningAgentsWarning: string | null = null
  if (worktreeItems.length > 0) {
    let agentSessions = 0
    let agentChats = 0
    for (const item of worktreeItems) {
      const running = await runningAgentsInWorktree(item.worktreePath!)
      agentSessions += running.agentSessions
      agentChats += running.agentChats
    }
    runningAgentsWarning = runningWorktreeAgentsWarning({ agentSessions, agentChats })
  }

  const title =
    worktreeItems.length > 0
      ? `Delete ${countLabel(toDelete.length, 'branch', 'branches')} and remove ${countLabel(worktreeItems.length, 'worktree', 'worktrees')}?`
      : `Delete ${countLabel(toDelete.length, 'branch', 'branches')}?`

  const submitLabel =
    worktreeItems.length > 0
      ? `Delete ${countLabel(toDelete.length, 'branch', 'branches')} & remove ${countLabel(worktreeItems.length, 'worktree', 'worktrees')}`
      : `Delete ${countLabel(toDelete.length, 'branch', 'branches')}`

  const confirmed = await prompt<boolean>({
    eyebrow: 'Clean up merged branches',
    title,
    icon: Trash2,
    submitLabel,
    danger: true,
    body: (
      <>
        {skippedDirty.length > 0 && (
          <DialogNote tone="warning" testId="cleanup-confirm-dirty-warning">
            <strong>{countLabel(skippedDirty.length, 'dirty worktree', 'dirty worktrees')}</strong> will be skipped because of uncommitted or untracked changes:{' '}
            {skippedDirty.map((item) => item.name).join(', ')}.
          </DialogNote>
        )}
        {worktreeItems.length > 0 && (
          <DialogNote tone="danger" testId="cleanup-confirm-worktree-warning">
            <strong>Destructive action:</strong>{' '}
            <strong>{countLabel(worktreeItems.length, 'worktree directory', 'worktree directories')}</strong> will be permanently removed from disk along with their Git worktree registrations. Undo restores deleted local branch refs, but does <strong>not</strong> restore removed worktree directories or registrations.
          </DialogNote>
        )}
        {runningAgentsWarning && worktreeRunningAgentsWarningBody(runningAgentsWarning)}
        {remoteItems.length > 0 && (
          <DialogNote tone="danger" icon={Cloud} testId="cleanup-confirm-remote-warning">
            <strong>{countLabel(remoteItems.length, 'remote branch', 'remote branches')}</strong> will be deleted on the remote server. Remote deletions cannot be undone.
          </DialogNote>
        )}
        {localItems.length > 0 && remoteItems.length === 0 && worktreeItems.length === 0 && (
          <DialogNote tone="info" testId="cleanup-confirm-local-info">
            {countLabel(localItems.length, 'local branch', 'local branches')} will be deleted. You can restore deleted local branches with Undo.
          </DialogNote>
        )}
        {worktreeItems.length > 0 && (
          <div className="og-cleanup-confirm__section">
            <div className="og-cleanup-confirm__section-label">Worktrees to remove</div>
            <div className="og-cleanup-confirm__list" data-testid="cleanup-confirm-worktree-list">
              {worktreeItems.map((item) => (
                <div key={item.worktreePath} className="og-cleanup-confirm__row">
                  <span className="og-cleanup-confirm__icon" aria-hidden>
                    <FolderGit2 />
                  </span>
                  <span className="og-cleanup-confirm__name og-truncate" title={item.worktreePath}>
                    {item.worktreeName ?? item.worktreePath}
                  </span>
                  <span className="og-cleanup-confirm__path og-truncate mono" title={item.worktreePath}>
                    {item.worktreePath}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="og-cleanup-confirm__list" data-testid="cleanup-confirm-list">
          {toDelete.map((item) => (
            <div key={item.fullRef} className="og-cleanup-confirm__row">
              <span className="og-cleanup-confirm__icon" aria-hidden>
                {item.isRemote ? <Cloud /> : <GitBranch />}
              </span>
              <span className="og-cleanup-confirm__name og-truncate" title={item.name}>
                {item.name}
              </span>
              {item.isRemote && <span className="og-cleanup-confirm__tag">remote</span>}
              {item.worktreePath && (
                <span className="og-cleanup-confirm__tag og-cleanup-confirm__tag--worktree">worktree</span>
              )}
              <span className="og-cleanup-confirm__sha mono">{shortSha(item.sha)}</span>
            </div>
          ))}
        </div>
      </>
    ),
    onSubmit: () => true,
  })

  if (!confirmed) return null

  const snapshot = await snapshotRefs(store)

  const deletedRefs: string[] = []
  const deletedLocal: MergedBranchCandidate[] = []
  const deletedRemote: MergedBranchCandidate[] = []
  const removedWorktrees: MergedBranchCandidate[] = []
  const failed: { branch: MergedBranchCandidate; error: string }[] = []

  const state = store.getState()
  const mainCwd = state.worktrees?.find((wt) => wt.isMain)?.path ?? state.info?.mainWorktreePath ?? path

  for (const item of localItems) {
    try {
      if (item.worktreePath) {
        const closedSessions = closeWorktreeTerminals(item.worktreePath)
        await stopWorktreeAgentChats(item.worktreePath)
        try {
          // Remove the worktree without `--force` so dirty/locked worktrees are never forcibly destroyed.
          await api.git.removeWorktree(path, item.worktreePath)
        } catch (error) {
          if (closedSessions.length > 0) useApp.getState().preserveSavedAgentSessions?.(closedSessions)
          throw error
        }
        await cleanupRemovedWorktree(item.worktreePath, {
          mainCwd,
          branch: item.name,
          ...(item.worktreeName ? { worktreeName: item.worktreeName } : {}),
        })
        removedWorktrees.push(item)
      }
      await api.git.deleteBranch(path, item.name, { force: true })
      deletedRefs.push(item.fullRef)
      deletedLocal.push(item)
      options?.onBranchDeleted?.(item)
    } catch (error) {
      failed.push({ branch: item, error: errorMessage(error) })
    }
  }

  for (const item of remoteItems) {
    try {
      await api.git.deleteBranch(path, item.shortName, { remote: item.remote })
      deletedRefs.push(item.fullRef)
      deletedRemote.push(item)
      options?.onBranchDeleted?.(item)
    } catch (error) {
      failed.push({ branch: item, error: errorMessage(error) })
    }
  }

  await store.getState().refresh('refs')

  if (deletedLocal.length > 0) {
    store.getState().pushUndo({
      label: `Delete ${countLabel(deletedLocal.length, 'merged branch', 'merged branches')}`,
      description:
        removedWorktrees.length > 0
          ? `Restore ${countLabel(deletedLocal.length, 'deleted local branch ref', 'deleted local branch refs')}. Removed worktree directories and registrations are not restored.`
          : `Restore ${countLabel(deletedLocal.length, 'deleted local branch', 'deleted local branches')}.`,
      undo: async () => {
        await restoreSnapshot(store, snapshot, 'refs')
      },
      redo: async () => {
        for (const item of deletedLocal) {
          await api.git.deleteBranch(path, item.name, { force: true })
        }
        await store.getState().refresh('refs')
      },
    })
  }

  const skippedSummary =
    skippedDirty.length > 0
      ? `Skipped ${countLabel(skippedDirty.length, 'dirty worktree', 'dirty worktrees')}: ${skippedDirty.map((item) => item.name).join(', ')}`
      : ''
  const failedSummary = failed.map((entry) => `${entry.branch.name}: ${entry.error}`).join('\n')
  const detailLines = [failedSummary, skippedSummary].filter(Boolean).join('\n')
  const removedSuffix =
    removedWorktrees.length > 0
      ? ` and removed ${countLabel(removedWorktrees.length, 'worktree', 'worktrees')}`
      : ''

  if (failed.length === 0) {
    if (skippedDirty.length > 0) {
      toast('warning', `Deleted ${countLabel(deletedRefs.length, 'branch', 'branches')}${removedSuffix}`, skippedSummary)
    } else {
      toast('success', `Deleted ${countLabel(deletedRefs.length, 'branch', 'branches')}${removedSuffix}`)
    }
  } else if (deletedRefs.length > 0) {
    toast('warning', `Deleted ${deletedRefs.length} of ${toDelete.length} branches${removedSuffix}`, detailLines)
  } else {
    toast('error', 'Could not delete selected branches', detailLines)
  }

  return { deletedRefs, deletedLocal, deletedRemote, removedWorktrees, skippedDirty, failed }
}
