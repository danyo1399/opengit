/** Reading pull requests for the interface: pure, so that each can be checked on its own. */
import type { Branch } from '@opengit/core'
import type { PullRequest, PullRequestDetails, PullRequestReview } from '@shared/types'

/** Logins or labels typed as a list: split on commas and spaces, an `@` before a login dropped, each once. */
export function listOf(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map((item) => item.replace(/^@/, '').trim()).filter(Boolean))]
}

/**
 * The open pull requests by the name of the branch they come from, as it is
 * named on the repository's own remote. One from a fork is left out: its branch
 * is not one of these, whatever it is called.
 */
export function pullRequestsByBranch(pullRequests: readonly PullRequest[]): Map<string, PullRequest> {
  const byBranch = new Map<string, PullRequest>()
  for (const pullRequest of pullRequests) {
    if (pullRequest.head.repo && pullRequest.base.repo && pullRequest.head.repo.toLowerCase() !== pullRequest.base.repo.toLowerCase()) continue
    // The newest one of a branch, where there are several.
    const known = byBranch.get(pullRequest.head.ref)
    if (!known || known.number < pullRequest.number) byBranch.set(pullRequest.head.ref, pullRequest)
  }
  return byBranch
}

export const PR_REFRESH_ACTIVE_MS = 15_000
export const PR_REFRESH_IDLE_MS = 30_000
export const PR_REFRESH_CLOSED_MS = 60_000
export const PR_REFRESH_MAX_BACKOFF_MS = 5 * 60_000
export const PR_REFRESH_FOCUS_STALE_MS = 5_000

/** How long to wait before refreshing a pull request in the background, backing off on consecutive failures. */
export function pullRequestRefreshInterval(
  pullRequest: Pick<PullRequestDetails, 'state' | 'checks' | 'checkRuns' | 'mergeable'> | null,
  consecutiveFailures = 0,
): number | null {
  if (!pullRequest) return null
  let base = PR_REFRESH_IDLE_MS
  if (pullRequest.state !== 'open') base = PR_REFRESH_CLOSED_MS
  else if (pullRequest.checks === 'PENDING' || pullRequest.checkRuns.some((check) => check.status === 'pending') || pullRequest.mergeable === 'UNKNOWN') {
    base = PR_REFRESH_ACTIVE_MS
  }
  if (consecutiveFailures > 0) return Math.min(PR_REFRESH_MAX_BACKOFF_MS, base * 2 ** Math.min(consecutiveFailures, 4))
  return base
}

/** True when enough time has passed since the last load to refresh on window focus. */
export function shouldRefreshOnFocus(lastLoadedAt: number, now: number, staleMs = PR_REFRESH_FOCUS_STALE_MS): boolean {
  return lastLoadedAt > 0 && now - lastLoadedAt >= staleMs
}

/** True when summary fields shown in the PR list or commit graph changed between snapshots. */
export function pullRequestSummaryChanged(
  previous: Pick<PullRequest, 'state' | 'draft' | 'title' | 'reviewDecision' | 'checks' | 'mergeable' | 'head'>,
  next: Pick<PullRequest, 'state' | 'draft' | 'title' | 'reviewDecision' | 'checks' | 'mergeable' | 'head'>,
): boolean {
  return (
    previous.state !== next.state ||
    previous.draft !== next.draft ||
    previous.title !== next.title ||
    previous.reviewDecision !== next.reviewDecision ||
    previous.checks !== next.checks ||
    previous.mergeable !== next.mergeable ||
    previous.head.sha !== next.head.sha
  )
}

/** Each reviewer's last say: approved, changes asked for, or only commented; and who is asked and has not yet said. */
export function reviewerStates(pullRequest: Pick<PullRequestDetails, 'reviews' | 'requestedReviewers'>): { who: string; state: PullRequestReview['state'] | 'REQUESTED' }[] {
  const last = new Map<string, PullRequestReview['state'] | 'REQUESTED'>()
  for (const review of [...pullRequest.reviews].sort((a, b) => a.submittedAt - b.submittedAt)) {
    // A comment after an approval or a request for changes leaves that standing, as on GitHub.
    if (review.state === 'COMMENTED' && last.has(review.author)) continue
    if (review.state !== 'PENDING') last.set(review.author, review.state)
  }
  for (const who of pullRequest.requestedReviewers) last.set(who, 'REQUESTED')
  return [...last].map(([who, state]) => ({ who, state }))
}

/**
 * The pull request associated with each branch on the repository's own remote:
 * merged ones first, then open ones on top so an active PR always wins over an
 * older merged PR for the same branch name.
 */
export function branchPullRequests(open: readonly PullRequest[], merged: readonly PullRequest[] = []): Map<string, PullRequest> {
  const byBranch = pullRequestsByBranch(merged.filter((item) => item.state === 'merged'))
  for (const [branch, pullRequest] of pullRequestsByBranch(open.filter((item) => item.state === 'open'))) {
    byBranch.set(branch, pullRequest)
  }
  return byBranch
}

/** Visual tone for a pull request badge or pill. */
export function pullRequestTone(pullRequest: Pick<PullRequest, 'state' | 'draft'>): 'open' | 'draft' | 'merged' | 'closed' {
  if (pullRequest.state === 'merged') return 'merged'
  if (pullRequest.state === 'closed') return 'closed'
  return pullRequest.draft ? 'draft' : 'open'
}

/** Human-readable status label for a pull request. */
export function pullRequestStatusLabel(pullRequest: Pick<PullRequest, 'state' | 'draft'>): 'Open' | 'Draft' | 'Merged' | 'Closed' {
  switch (pullRequestTone(pullRequest)) {
    case 'merged':
      return 'Merged'
    case 'closed':
      return 'Closed'
    case 'draft':
      return 'Draft'
    case 'open':
      return 'Open'
  }
}

type PullRequestTipInput = Pick<PullRequest, 'number' | 'title'> &
  Partial<Pick<PullRequest, 'state' | 'draft' | 'reviewDecision' | 'checks' | 'mergeable' | 'isReviewer'>>

/** Multi-line tooltip summarizing a pull request's number, title, and state. */
export function pullRequestTip(pullRequest: PullRequestTipInput): string {
  const header = `#${pullRequest.number} ${pullRequest.title}`
  const hasState =
    pullRequest.state !== undefined ||
    pullRequest.draft !== undefined ||
    pullRequest.reviewDecision !== undefined ||
    pullRequest.checks !== undefined ||
    pullRequest.mergeable !== undefined ||
    pullRequest.isReviewer !== undefined
  if (!hasState) return header

  const state = pullRequest.state ?? 'open'
  const parts: string[] = [pullRequestStatusLabel({ state, draft: Boolean(pullRequest.draft) })]
  if (state === 'open') {
    if (pullRequest.reviewDecision === 'APPROVED') parts.push('Approved')
    else if (pullRequest.reviewDecision === 'CHANGES_REQUESTED') parts.push('Changes requested')
    else if (pullRequest.isReviewer) parts.push('Review requested')

    if (pullRequest.checks === 'SUCCESS') parts.push('Checks pass')
    else if (pullRequest.checks === 'FAILURE') parts.push('Checks failing')
    else if (pullRequest.checks === 'PENDING') parts.push('Checks pending')

    if (pullRequest.mergeable === 'CONFLICTING') parts.push('Conflicts')
  }
  return `${header}\n${parts.join(' · ')}`
}

export interface MergedProposalsGateInput {
  linkedWorktreeCount: number
  isLinkedWorktree: boolean
  currentBranch: Branch | undefined
  openPullRequests: ReadonlyMap<string, PullRequest>
  openSettled: boolean
  branches: readonly Branch[]
  defaultBranchNames: readonly string[]
}

/**
 * Whether to look up recently merged PRs in the background: always when the repository
 * has linked worktrees (to show the Merged pill on worktrees), or when the checked-out
 * non-default local branch has/had a remote counterpart and no open PR.
 */
export function shouldFetchMergedProposals({
  linkedWorktreeCount,
  isLinkedWorktree,
  currentBranch,
  openPullRequests,
  openSettled,
  branches,
  defaultBranchNames,
}: MergedProposalsGateInput): boolean {
  if (linkedWorktreeCount > 0 || isLinkedWorktree) return true
  if (!openSettled || !currentBranch || !currentBranch.isLocal) return false
  if (defaultBranchNames.includes(currentBranch.name)) return false
  if (openPullRequests.has(currentBranch.name)) return false
  return Boolean(currentBranch.upstream || currentBranch.gone || branches.some((branch) => branch.isRemote && branch.shortName === currentBranch.name))
}
