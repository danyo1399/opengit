/** Helpers for keeping issue views and lists synchronized with the remote service. */
import type { CSSProperties } from 'react'
import type { Branch } from '@opengit/core'
import type { IssueProviderKind } from '@shared/issueTriage'
import { slug } from '@shared/slug'
import type { Issue, IssueDetails } from '@shared/types'
import { sanitizedLabelColor } from './launchpadPullRequests'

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

export type SavedIssueGroupLoad =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; issues: Issue[] }

function issueIdentityKey(issue: Pick<Issue, 'id' | 'key' | 'number'>): string {
  if (issue.id) return `id:${issue.id}`
  if (issue.key) return `key:${issue.key}`
  return `num:${issue.number}`
}

/**
 * Filter the default Issues panel list by removing issues already present in any
 * settled (`status === 'ready'`) saved filter group. Groups that are idle, loading,
 * or errored suppress nothing so transient failures never hide issues.
 */
export function filterDefaultIssues<T extends Pick<Issue, 'id' | 'key' | 'number'>>(
  defaultIssues: readonly T[],
  savedGroupIds: readonly string[],
  groupLoads: Readonly<Record<string, SavedIssueGroupLoad | undefined>>,
): T[] {
  if (savedGroupIds.length === 0 || defaultIssues.length === 0) return defaultIssues as T[]
  const suppressed = new Set<string>()
  for (const id of savedGroupIds) {
    const group = groupLoads[id]
    if (group?.status !== 'ready') continue
    for (const issue of group.issues) {
      suppressed.add(issueIdentityKey(issue))
    }
  }
  if (suppressed.size === 0) return defaultIssues as T[]
  return defaultIssues.filter((issue) => !suppressed.has(issueIdentityKey(issue)))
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
    existing.url !== observed.url ||
    JSON.stringify(existing.labelColors ?? null) !== JSON.stringify(observed.labelColors ?? null)
  if (!changed) return { items: items as T[], changed: false }
  const next = items.slice()
  next[index] = {
    ...existing,
    title: observed.title,
    state: observed.state,
    stateReason: observed.stateReason,
    labels: observed.labels,
    ...(observed.labelColors ? { labelColors: observed.labelColors } : { labelColors: undefined }),
    assignees: observed.assignees,
    ...(observed.assigneeAvatars ? { assigneeAvatars: observed.assigneeAvatars } : { assigneeAvatars: undefined }),
    updatedAt: observed.updatedAt,
    url: observed.url,
  }
  return { items: next, changed: true }
}

/** Provider-specific view header title for `IssueView`. */
export function issueProviderHeading(kind: IssueProviderKind): string {
  switch (kind) {
    case 'github':
      return 'GitHub Issue'
    case 'gitlab':
      return 'GitLab Issue'
    case 'azure':
      return 'Azure DevOps Work Item'
    case 'jira':
      return 'Jira Work Item'
    case 'trello':
      return 'Trello Card'
  }
}

/** Subtle tinted badge styling derived from a service label hex color. */
export function labelBadgeStyle(colorHex: string | undefined): CSSProperties | undefined {
  const clean = sanitizedLabelColor(colorHex)
  if (!clean) return undefined
  const hex = `#${clean}`
  return {
    backgroundColor: `color-mix(in srgb, ${hex} 20%, transparent)`,
    borderColor: `color-mix(in srgb, ${hex} 45%, transparent)`,
    color: `color-mix(in srgb, ${hex} 75%, var(--text-strong))`,
  }
}

/** Case-insensitive set equality for comparing label/assignee selections against saved values. */
export function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a.map((item) => item.trim().toLowerCase()).filter(Boolean))
  const setB = new Set(b.map((item) => item.trim().toLowerCase()).filter(Boolean))
  if (setA.size !== setB.size) return false
  for (const item of setA) {
    if (!setB.has(item)) return false
  }
  return true
}

/** Extract a positive issue number when a search query is just `#123` or `123`, otherwise null. */
export function issueNumberFromSearch(search: string): number | null {
  const match = /^#?(\d+)$/.exec(search.trim())
  if (!match) return null
  const num = Number(match[1])
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

/** Local branches whose name references `issue`'s key or number. */
export function matchingIssueBranches(branches: readonly Branch[], issue: Pick<Issue, 'number' | 'key'>): Branch[] {
  const key = issue.key?.trim()
  const keySlug = key ? slug(key) : ''
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = keySlug
    ? new RegExp(`(?:^|[/_-])${escape(keySlug)}(?:$|[/_-])`, 'i')
    : issue.number > 0
      ? new RegExp(`(?:^|[/_-])${issue.number}(?:$|[/_-])`)
      : null
  if (!pattern) return []
  return branches.filter((branch) => branch.isLocal && pattern.test(branch.name))
}
