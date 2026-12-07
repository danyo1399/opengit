/**
 * Grouping, sorting, filtering, diff-scale, action, and pinning helpers
 * for the Launchpad "My pull requests" view.
 */
import type { PullRequest } from '@shared/types'

export type LaunchpadPrGroupId =
  | 'pinned'
  | 'ready'
  | 'changesRequested'
  | 'unassigned'
  | 'ciFailing'
  | 'conflicts'
  | 'waitingForReview'
  | 'draft'

export interface LaunchpadPrSort {
  column: 'updated' | 'item'
  direction: 'asc' | 'desc'
}

export interface LaunchpadPrGroup {
  id: LaunchpadPrGroupId
  label: string
  items: PullRequest[]
}

export interface PrPrimaryAction {
  kind: 'merge' | 'ci-errors' | 'conflict' | 'review' | 'open'
  label: string
}

export interface DiffSizeScale {
  squares: number
  tone: 'xs' | 'sm' | 'md' | 'lg' | 'xl'
}

const STATUS_GROUP_META: readonly { id: Exclude<LaunchpadPrGroupId, 'pinned'>; label: string }[] = [
  { id: 'ready', label: 'READY TO MERGE' },
  { id: 'changesRequested', label: 'CHANGES REQUESTED' },
  { id: 'unassigned', label: 'UNASSIGNED' },
  { id: 'ciFailing', label: 'CI FAILING' },
  { id: 'conflicts', label: 'MERGE CONFLICTS' },
  { id: 'waitingForReview', label: 'WAITING FOR REVIEW' },
  { id: 'draft', label: 'DRAFT' },
]

const PINNED_STORAGE_KEY = 'opengit.launchpad-pinned-prs'

/** True when a non-draft pull request has no review decision and no reviewers assigned. */
export function isUnassignedPullRequest(pr: PullRequest): boolean {
  if (pr.draft) return false
  if (pr.reviewDecision === 'APPROVED' || pr.reviewDecision === 'CHANGES_REQUESTED') return false
  if (pr.hasReviewers === false) return true
  return pr.hasReviewers === undefined && (pr.collaborators?.length ?? 0) === 0
}

/** Determine which status section a pull request belongs to. */
export function classifyMyPullRequest(pr: PullRequest): Exclude<LaunchpadPrGroupId, 'pinned'> {
  if (pr.draft) return 'draft'
  if (pr.mergeable !== 'CONFLICTING' && pr.checks !== 'FAILURE' && pr.checks !== 'PENDING' && pr.reviewDecision === 'APPROVED') {
    return 'ready'
  }
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return 'changesRequested'
  if (pr.checks === 'FAILURE') return 'ciFailing'
  if (isUnassignedPullRequest(pr)) return 'unassigned'
  if (pr.mergeable === 'CONFLICTING') return 'conflicts'
  return 'waitingForReview'
}

function comparePullRequests(a: PullRequest, b: PullRequest, sort: LaunchpadPrSort): number {
  const dir = sort.direction === 'asc' ? 1 : -1
  if (sort.column === 'item') {
    const titleCmp = a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })
    if (titleCmp !== 0) return titleCmp * dir
    return (a.number - b.number) * dir
  }
  const timeCmp = a.updatedAt - b.updatedAt
  if (timeCmp !== 0) return timeCmp * dir
  return (b.number - a.number) * dir
}

/**
 * Group authored pull requests into PINNED (when pinned) followed by non-empty status
 * sections in priority order. Pinned items remain in their status section below as well.
 */
export function groupMyPullRequests(
  pullRequests: readonly PullRequest[],
  pinnedUrls: ReadonlySet<string> | readonly string[],
  sort: LaunchpadPrSort,
): LaunchpadPrGroup[] {
  const pinnedSet = pinnedUrls instanceof Set ? pinnedUrls : new Set(pinnedUrls)
  const sorted = [...pullRequests].sort((a, b) => comparePullRequests(a, b, sort))

  const groups: LaunchpadPrGroup[] = []
  const pinnedItems = sorted.filter((pr) => pinnedSet.has(pr.url))
  if (pinnedItems.length > 0) {
    groups.push({ id: 'pinned', label: 'PINNED', items: pinnedItems })
  }

  const buckets = new Map<Exclude<LaunchpadPrGroupId, 'pinned'>, PullRequest[]>()
  for (const pr of sorted) {
    const bucketId = classifyMyPullRequest(pr)
    const list = buckets.get(bucketId)
    if (list) list.push(pr)
    else buckets.set(bucketId, [pr])
  }

  for (const { id, label } of STATUS_GROUP_META) {
    const items = buckets.get(id)
    if (items && items.length > 0) {
      groups.push({ id, label, items })
    }
  }

  return groups
}

/** Filter pull requests by search query and optional exact `base.repo` slug. */
export function filterMyPullRequests(pullRequests: readonly PullRequest[], query: string, repoFilter: string): PullRequest[] {
  const trimmed = query.trim().toLowerCase()
  const needle = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed
  return pullRequests.filter((pr) => {
    if (repoFilter && pr.base.repo !== repoFilter) return false
    if (!trimmed) return true
    if (pr.title.toLowerCase().includes(trimmed)) return true
    if (`#${pr.number}`.includes(trimmed) || (needle && String(pr.number).includes(needle))) return true
    if (pr.base.repo.toLowerCase().includes(trimmed)) return true
    if (pr.head.ref.toLowerCase().includes(trimmed)) return true
    if (pr.milestone && pr.milestone.toLowerCase().includes(trimmed)) return true
    if (pr.labels?.some((label) => label.toLowerCase().includes(trimmed))) return true
    return false
  })
}

/** Pick the primary split-button action for a pull request row. */
export function primaryActionFor(pr: PullRequest, _canActInApp = false): PrPrimaryAction {
  if (pr.checks === 'FAILURE') return { kind: 'ci-errors', label: 'View CI Errors' }
  if (pr.mergeable === 'CONFLICTING') return { kind: 'conflict', label: 'View Conflict' }
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return { kind: 'review', label: 'View Review' }
  if (!pr.draft && pr.reviewDecision === 'APPROVED' && pr.checks !== 'PENDING') {
    return { kind: 'merge', label: 'Merge' }
  }
  return { kind: 'open', label: 'Open PR' }
}

/** Map total changed lines to a 1–5 diff size scale and tone. */
export function diffSizeOf(additions: number, deletions: number): DiffSizeScale {
  const total = Math.max(0, additions) + Math.max(0, deletions)
  if (total <= 10) return { squares: 1, tone: 'xs' }
  if (total <= 50) return { squares: 2, tone: 'sm' }
  if (total <= 200) return { squares: 3, tone: 'md' }
  if (total <= 500) return { squares: 4, tone: 'lg' }
  return { squares: 5, tone: 'xl' }
}

/** Extract the repository short name from a `owner/repo` or `host/owner/repo` slug. */
export function repoNameOf(slug: string): string {
  const trimmed = slug.trim().replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed
}

/** Validate and normalize a 6-digit hex color (without `#`); returns null when invalid. */
export function sanitizedLabelColor(hex: string | undefined): string | null {
  if (!hex) return null
  const clean = hex.trim().replace(/^#/, '')
  return /^[0-9a-fA-F]{6}$/.test(clean) ? clean.toLowerCase() : null
}

/** Read pinned pull request URLs from `localStorage`. */
export function loadPinnedPullRequests(): string[] {
  try {
    const raw = localStorage.getItem(PINNED_STORAGE_KEY)
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0))]
  } catch {
    return []
  }
}

/** Persist pinned pull request URLs to `localStorage`. */
export function savePinnedPullRequests(urls: readonly string[]): void {
  try {
    const unique = [...new Set(urls.filter((item) => typeof item === 'string' && item.length > 0))]
    if (unique.length === 0) localStorage.removeItem(PINNED_STORAGE_KEY)
    else localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(unique))
  } catch {
    // Ignore storage quota or access errors.
  }
}

/** Toggle `url` in the pinned URL list without mutating the input array. */
export function togglePinnedPullRequest(pinned: readonly string[], url: string): string[] {
  if (pinned.includes(url)) return pinned.filter((item) => item !== url)
  return [...pinned, url]
}
