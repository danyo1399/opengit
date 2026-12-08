/** Helpers for keeping issue views and lists synchronized with the remote service. */
import type { Issue, IssueDetails } from '@shared/types'

export const ISSUE_REFRESH_OPEN_MS = 30_000
export const ISSUE_REFRESH_CLOSED_MS = 60_000
export const ISSUE_REFRESH_MAX_BACKOFF_MS = 5 * 60_000
export const ISSUE_REFRESH_FOCUS_STALE_MS = 5_000
export const ISSUE_LIST_FOCUS_STALE_MS = 5_000

/** How long to wait before refreshing an issue in the background, backing off on consecutive failures. */
export function issueRefreshInterval(
  issue: Pick<IssueDetails, 'state'> | null,
  consecutiveFailures = 0,
): number | null {
  if (!issue) return null
  const base = issue.state === 'open' ? ISSUE_REFRESH_OPEN_MS : ISSUE_REFRESH_CLOSED_MS
  if (consecutiveFailures > 0) return Math.min(ISSUE_REFRESH_MAX_BACKOFF_MS, base * 2 ** Math.min(consecutiveFailures, 4))
  return base
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index])
}

/** True when summary fields shown in sidebar lists changed between issue snapshots. */
export function issueSummaryChanged(
  previous: Pick<Issue, 'title' | 'state' | 'stateReason' | 'labels' | 'assignees'>,
  next: Pick<Issue, 'title' | 'state' | 'stateReason' | 'labels' | 'assignees'>,
): boolean {
  return (
    previous.title !== next.title ||
    previous.state !== next.state ||
    previous.stateReason !== next.stateReason ||
    !sameStringList(previous.labels, next.labels) ||
    !sameStringList(previous.assignees, next.assignees)
  )
}

/**
 * Serialize a loaded issue or pull request while normalizing volatile signed GitHub
 * attachment JWT query strings so background refreshes do not flicker images.
 */
export function stableSnapshot(value: unknown): string {
  return JSON.stringify(value).replace(/(https:\/\/private-user-images\.githubusercontent\.com\/[^"\\?]+)\?jwt=[^"\\&]+/g, '$1')
}

function sameIssueIdentity(a: Issue, b: Issue): boolean {
  if (a.id && b.id) return a.id === b.id
  if (a.key && b.key) return a.key === b.key
  return a.number === b.number
}

/**
 * Patch an already-loaded issue list in place when `IssueView` observes a newer
 * summary for one of its items.
 */
export function mergeObservedIssue<T extends Issue>(items: readonly T[], observed: Issue): { items: T[]; changed: boolean } {
  const index = items.findIndex((item) => sameIssueIdentity(item, observed))
  if (index === -1) return { items: items as T[], changed: false }
  const existing = items[index]
  const changed =
    issueSummaryChanged(existing, observed) ||
    existing.updatedAt !== observed.updatedAt ||
    existing.url !== observed.url
  if (!changed) return { items: items as T[], changed: false }
  const next = items.slice()
  next[index] = {
    ...existing,
    title: observed.title,
    state: observed.state,
    stateReason: observed.stateReason,
    labels: observed.labels,
    assignees: observed.assignees,
    updatedAt: observed.updatedAt,
    url: observed.url,
  }
  return { items: next, changed: true }
}
