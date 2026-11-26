/** Reading pull requests for the interface: pure, so that each can be checked on its own. */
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
