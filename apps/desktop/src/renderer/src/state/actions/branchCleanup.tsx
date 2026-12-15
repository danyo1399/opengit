/** Open the merged-branch cleanup view and execute confirmed batch branch deletions. */
import type { MergedBranchCandidate } from '@opengit/core'
import { Cloud, GitBranch, Trash2 } from 'lucide-react'
import type { StoreApi } from 'zustand'
import { api, errorMessage } from '@renderer/api/client'
import type { RepoState } from '@renderer/state/repoStore'
import { restoreSnapshot, snapshotRefs } from '@renderer/state/run'
import { toast } from '@renderer/state/uiStore'
import { DialogNote } from '@renderer/ui/BranchCard'
import { prompt } from '@renderer/ui/prompt'
import { isBranchDeletable } from '@renderer/util/branchCleanup'
import { countLabel, shortSha } from '@renderer/util/format'

export interface BatchBranchDeleteResult {
  deletedRefs: string[]
  deletedLocal: MergedBranchCandidate[]
  deletedRemote: MergedBranchCandidate[]
  failed: { branch: MergedBranchCandidate; error: string }[]
}

export interface DeleteMergedBranchesOptions {
  /** Called immediately after each individual branch deletion succeeds. */
  onBranchDeleted?: (branch: MergedBranchCandidate) => void
}

/** Open the merged-branch cleanup view, optionally pre-selecting `target`. */
export function openBranchCleanup(store: StoreApi<RepoState>, target?: string): void {
  store.getState().openView({ kind: 'branchCleanup', ...(target ? { target } : {}) })
}

/** Confirm and delete the user-selected merged local and/or remote branches. */
export async function deleteMergedBranches(
  store: StoreApi<RepoState>,
  items: readonly MergedBranchCandidate[],
  options?: DeleteMergedBranchesOptions,
): Promise<BatchBranchDeleteResult | null> {
  const deletable = items.filter(isBranchDeletable)
  if (deletable.length === 0) return null

  const localItems = deletable.filter((item) => !item.isRemote)
  const remoteItems = deletable.filter((item) => item.isRemote)

  const confirmed = await prompt<boolean>({
    eyebrow: 'Clean up merged branches',
    title: `Delete ${countLabel(deletable.length, 'branch', 'branches')}?`,
    icon: Trash2,
    submitLabel: `Delete ${countLabel(deletable.length, 'branch', 'branches')}`,
    danger: true,
    body: (
      <>
        {remoteItems.length > 0 && (
          <DialogNote tone="danger" icon={Cloud} testId="cleanup-confirm-remote-warning">
            <strong>{countLabel(remoteItems.length, 'remote branch', 'remote branches')}</strong> will be deleted on the remote server. Remote deletions cannot be undone.
          </DialogNote>
        )}
        {localItems.length > 0 && remoteItems.length === 0 && (
          <DialogNote tone="info" testId="cleanup-confirm-local-info">
            {countLabel(localItems.length, 'local branch', 'local branches')} will be deleted. You can restore deleted local branches with Undo.
          </DialogNote>
        )}
        <div className="og-cleanup-confirm__list" data-testid="cleanup-confirm-list">
          {deletable.map((item) => (
            <div key={item.fullRef} className="og-cleanup-confirm__row">
              <span className="og-cleanup-confirm__icon" aria-hidden>
                {item.isRemote ? <Cloud /> : <GitBranch />}
              </span>
              <span className="og-cleanup-confirm__name og-truncate" title={item.name}>
                {item.name}
              </span>
              {item.isRemote && <span className="og-cleanup-confirm__tag">remote</span>}
              <span className="og-cleanup-confirm__sha mono">{shortSha(item.sha)}</span>
            </div>
          ))}
        </div>
      </>
    ),
    onSubmit: () => true,
  })

  if (!confirmed) return null

  const path = store.getState().path
  const snapshot = await snapshotRefs(store)

  const deletedRefs: string[] = []
  const deletedLocal: MergedBranchCandidate[] = []
  const deletedRemote: MergedBranchCandidate[] = []
  const failed: { branch: MergedBranchCandidate; error: string }[] = []

  for (const item of localItems) {
    try {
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
      description: `Restore ${countLabel(deletedLocal.length, 'deleted local branch', 'deleted local branches')}.`,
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

  const failedSummary = failed.map((entry) => `${entry.branch.name}: ${entry.error}`).join('\n')
  if (failed.length === 0) {
    toast('success', `Deleted ${countLabel(deletedRefs.length, 'branch', 'branches')}`)
  } else if (deletedRefs.length > 0) {
    toast('warning', `Deleted ${deletedRefs.length} of ${deletable.length} branches`, failedSummary)
  } else {
    toast('error', 'Could not delete selected branches', failedSummary)
  }

  return { deletedRefs, deletedLocal, deletedRemote, failed }
}
