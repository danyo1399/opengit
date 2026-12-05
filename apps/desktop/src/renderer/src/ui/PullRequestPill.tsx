import { AlertTriangle, Check, CircleAlert, GitMerge, GitPullRequest, GitPullRequestDraft } from 'lucide-react'
import type { PullRequest } from '@shared/types'
import { cx } from '@renderer/util/cx'
import { pullRequestStatusLabel, pullRequestTip, pullRequestTone } from '@renderer/util/pullRequests'

export interface PullRequestPillProps {
  pullRequest: PullRequest
  /** `compact` omits extra state text for drafts and review/conflict sub-icons to fit dense sidebar rows. */
  variant?: 'pill' | 'compact'
  className?: string
  testId?: string
  onClick: () => void
}

/**
 * Clickable status pill for an open, draft, or merged pull request.
 * Stops click and double-click propagation so embedding it inside branch or
 * worktree rows never triggers row selection or checkout.
 */
export function PullRequestPill({ pullRequest, variant = 'pill', className, testId, onClick }: PullRequestPillProps) {
  const tone = pullRequestTone(pullRequest)
  const statusLabel = pullRequestStatusLabel(pullRequest)
  const compact = variant === 'compact'
  const Icon = tone === 'merged' ? GitMerge : tone === 'draft' ? GitPullRequestDraft : GitPullRequest
  const showOpenDetails = pullRequest.state === 'open'
  const checkTone =
    pullRequest.checks === 'SUCCESS'
      ? 'success'
      : pullRequest.checks === 'FAILURE'
        ? 'failure'
        : pullRequest.checks === 'PENDING'
          ? 'pending'
          : null

  return (
    <button
      type="button"
      className={cx('og-pr-pill', `og-pr-pill--${tone}`, compact && 'og-pr-pill--compact', className)}
      data-pull-request={pullRequest.number}
      data-pr-state={tone}
      data-testid={testId}
      data-tip={pullRequestTip(pullRequest)}
      aria-label={`Pull request #${pullRequest.number} (${statusLabel}): ${pullRequest.title}`}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <Icon className="og-pr-pill__icon" aria-hidden />
      <span className="og-pr-pill__num">#{pullRequest.number}</span>
      {(tone === 'merged' || (!compact && tone === 'draft')) && (
        <span className="og-pr-pill__state">{statusLabel}</span>
      )}
      {showOpenDetails && checkTone && <span className={cx('og-pr-pill__check', `og-pr-pill__check--${checkTone}`)} aria-hidden />}
      {!compact && showOpenDetails && pullRequest.reviewDecision === 'APPROVED' && (
        <Check className="og-pr-pill__flag og-pr-pill__flag--ok" aria-hidden />
      )}
      {!compact && showOpenDetails && pullRequest.reviewDecision === 'CHANGES_REQUESTED' && (
        <CircleAlert className="og-pr-pill__flag og-pr-pill__flag--danger" aria-hidden />
      )}
      {!compact && showOpenDetails && pullRequest.mergeable === 'CONFLICTING' && (
        <AlertTriangle className="og-pr-pill__flag og-pr-pill__flag--warning" aria-hidden />
      )}
    </button>
  )
}
