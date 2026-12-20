/** The strip above the panels while a merge, rebase, cherry-pick or revert is in progress. */
import { AlertTriangle, Bot, ChevronRight, GitCommitHorizontal, Play, SkipForward, X } from 'lucide-react'
import { handoffConflictsToAgent } from '@renderer/state/actions/chatContext'
import { abortOperation, completeMerge, continueOperation, openMergeCommitPanel, skipCommit } from '@renderer/state/actions/operations'
import { useApp } from '@renderer/state/appStore'
import { useRepo, useRepoStore, type RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import { Banner } from '@renderer/ui/Misc'
import { shortSha } from '@renderer/util/format'

type Operation = NonNullable<RepoState['operation']>

/**
 * A commit the way a user knows it: by the branch that points at it, when one
 * does, and by its id otherwise.
 */
function describeCommit(sha: string, branches: RepoState['branches']): string {
  return branches.find((branch) => branch.isLocal && branch.sha === sha && !branch.isCurrent)?.name ?? shortSha(sha)
}

function describe(operation: Operation, branches: RepoState['branches'], into: string): string {
  const commits = (shas: readonly string[]) => shas.map((sha) => describeCommit(sha, branches)).join(', ')
  switch (operation.type) {
    case 'merge':
      return `Merging ${commits(operation.heads)} into ${into}.`
    case 'rebase': {
      const where = operation.total > 0 ? `Step ${operation.step} of ${operation.total}` : 'Preparing'
      if (operation.am) return `Applying a patch series with git am. ${where}.`
      const branch = operation.branch ?? 'a detached HEAD'
      const paused = operation.stoppedForEdit ? ' — paused so the commit can be edited' : ''
      // The changes stashed for the rebase come back once it is finished.
      const stashed = operation.autostash ? ' Uncommitted changes are stashed until it is.' : ''
      return `Rebasing ${branch} onto ${describeCommit(operation.onto, branches)}. ${where}${paused}.${stashed}`
    }
    case 'cherry-pick':
      return `Cherry-picking ${commits(operation.heads)} onto ${into}.`
    case 'revert':
      return `Reverting ${commits(operation.heads)} on ${into}.`
  }
}

/** Explains what is in progress and offers to resolve, continue, skip or abort. */
export function OperationBanner() {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const operation = useRepo((state) => state.operation)
  const branches = useRepo((state) => state.branches)
  const panelOpen = useRepo((state) => state.panelOpen)
  const inspected = useRepo((state) => state.inspected)
  const busy = useApp((state) => Boolean(state.busy[repoPath]))
  if (!operation) return null
  const commitPanelOpen = panelOpen && inspected === null
  // HEAD stays on its branch through a merge, a cherry-pick or a revert.
  const current = branches.find((branch) => branch.isLocal && branch.isCurrent)?.name ?? 'the current branch'

  const conflicts = operation.conflicted.length
  const firstConflict = conflicts > 0 ? operation.conflicted[0] : null
  const name = operation.type
  const am = operation.type === 'rebase' && operation.am
  const title = name === 'cherry-pick' ? 'Cherry-pick' : am ? 'Patch application' : name === 'rebase' ? 'Rebase' : name === 'revert' ? 'Revert' : 'Merge'

  const resolve = () => {
    if (firstConflict) store.getState().openView({ kind: 'merge', path: firstConflict })
    else toast('info', 'Conflicts resolved', 'Stage the resolved files, then continue.')
  }

  return (
    <Banner tone={conflicts > 0 ? 'warning' : 'info'} icon={AlertTriangle} className="og-operation" testId="operation-banner">
      <strong>{title} in progress.</strong> <span className="og-muted">{describe(operation, branches, current)}</span>
      {conflicts > 0 && (
        <span className="og-operation__conflicts">
          {conflicts === 1 ? '1 conflicted file' : `${conflicts} conflicted files`}
        </span>
      )}
      <span className="og-operation__actions">
        {conflicts > 0 ? (
          <>
            <Button size="sm" variant="primary" onClick={resolve} data-testid="resolve-conflicts">
              <ChevronRight className="og-btn__icon" aria-hidden />
              Resolve conflicts
            </Button>
            <Button size="sm" onClick={() => handoffConflictsToAgent(store)} data-testid="banner-handoff-agent">
              <Bot className="og-btn__icon" aria-hidden />
              Resolve with Agent
            </Button>
            {name !== 'merge' && (
              <Button size="sm" onClick={() => void skipCommit(store)}>
                <SkipForward className="og-btn__icon" aria-hidden />
                Skip commit
              </Button>
            )}
          </>
        ) : name === 'merge' ? (
          <>
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => void completeMerge(store)}
              data-testid="complete-merge"
            >
              <GitCommitHorizontal className="og-btn__icon" aria-hidden />
              Complete merge
            </Button>
            {!commitPanelOpen && (
              <Button size="sm" onClick={() => openMergeCommitPanel(store)} data-testid="review-merge-commit">
                Review &amp; commit
              </Button>
            )}
          </>
        ) : (
          <Button size="sm" variant="primary" onClick={() => void continueOperation(store)} data-testid="continue-operation">
            <Play className="og-btn__icon" aria-hidden />
            Continue {name}
          </Button>
        )}
        <Button size="sm" variant="danger" onClick={() => void abortOperation(store)} data-testid="abort-operation">
          <X className="og-btn__icon" aria-hidden />
          Abort
        </Button>
      </span>
    </Banner>
  )
}
