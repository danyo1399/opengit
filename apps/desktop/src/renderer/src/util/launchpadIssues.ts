/**
 * Pure helpers for the Launchpad's "My issues" tab: provider grouping,
 * repository/branch matching, relative age formatting, filtering, and sorting.
 */
import type { Branch } from '@opengit/core'
import { branchForIssue, hostOf } from '@shared/github'
import type { IssueProviderKind } from '@shared/issueTriage'
import type { Issue, RecentRepo } from '@shared/types'
import type { ForgeKind } from '@renderer/state/forge'

export type { IssueProviderKind }
export type IssueScope = 'mine' | 'created' | 'all' | 'closed'
export type IssueSortField = 'updatedAt' | 'state' | 'title' | 'author' | 'repo'
export type SortDirection = 'asc' | 'desc'
export type IssueAgeTone = 'fresh' | 'normal' | 'aging' | 'stale' | 'none'

export interface IssueProviderInfo {
  id: string
  kind: IssueProviderKind
  label: string
  actionLabel: string
  host?: string
  login?: string
  repoPaths: string[]
  tracker?: 'jira' | 'trello'
}

export interface RepoForgeEntry {
  repo: RecentRepo
  kind: ForgeKind
  slug: string
  host: string
  login: string
  branches: Branch[]
}

export interface LaunchpadIssueItem {
  key: string
  issue: Issue
  provider: IssueProviderInfo
  repoLabel: string
  localRepo: RecentRepo | null
  matchedBranch: Branch | null
  isAssignedToMe: boolean
  isCreatedByMe: boolean
}

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** Extract the host name from a forge slug returned by connection(). */
export function hostFromForgeSlug(kind: ForgeKind, slug: string): string {
  if (kind === 'github') return hostOf(slug)
  if (kind === 'gitlab') {
    const first = slug.split('/')[0]?.toLowerCase()
    return first || 'gitlab.com'
  }
  if (kind === 'azure') {
    const first = slug.split('/')[0]?.toLowerCase()
    return first || 'dev.azure.com'
  }
  return 'bitbucket.org'
}

/** Describe a forge host as an issue provider for filter pills and row action buttons. */
export function providerInfoForForge(
  kind: 'github' | 'gitlab' | 'azure',
  host: string,
  login: string,
  repoPaths: string[],
): IssueProviderInfo {
  if (kind === 'github') {
    const enterprise = host !== 'github.com'
    return {
      id: `github:${host}`,
      kind,
      label: enterprise ? `GitHub Enterprise (${host})` : 'GitHub',
      actionLabel: enterprise ? 'Open in GitHub Enterprise' : 'Open in GitHub',
      host,
      login,
      repoPaths,
    }
  }
  if (kind === 'gitlab') {
    const selfHosted = host !== 'gitlab.com'
    return {
      id: `gitlab:${host}`,
      kind,
      label: selfHosted ? `GitLab (${host})` : 'GitLab',
      actionLabel: 'Open in GitLab',
      host,
      login,
      repoPaths,
    }
  }
  return {
    id: 'azure',
    kind,
    label: 'Azure DevOps',
    actionLabel: 'Open in Azure DevOps',
    host,
    login,
    repoPaths,
  }
}

/** Describe a standalone issue tracker (Jira / Trello) as an issue provider. */
export function providerInfoForTracker(
  kind: 'jira' | 'trello',
  meta?: { host?: string; login?: string },
): IssueProviderInfo {
  if (kind === 'jira') {
    return {
      id: 'jira',
      kind,
      label: 'Jira',
      actionLabel: 'Open in Jira',
      ...(meta?.host ? { host: meta.host } : {}),
      ...(meta?.login ? { login: meta.login } : {}),
      repoPaths: [],
      tracker: 'jira',
    }
  }
  return {
    id: 'trello',
    kind,
    label: 'Trello',
    actionLabel: 'Open in Trello',
    ...(meta?.host ? { host: meta.host } : {}),
    ...(meta?.login ? { login: meta.login } : {}),
    repoPaths: [],
    tracker: 'trello',
  }
}

/** Extract repository host, normalized slug, and display label from an issue's URL or key. */
export function extractIssueRepo(issue: Issue, kind: IssueProviderKind): { host: string; slug: string; label: string } {
  if (kind === 'jira') {
    const prefix = issue.key?.split('-')[0]?.trim()
    return { host: '', slug: prefix || '', label: prefix || 'Jira' }
  }
  if (kind === 'trello') {
    return { host: '', slug: '', label: 'Trello' }
  }

  let parsed: URL | null = null
  try {
    if (issue.url) parsed = new URL(issue.url)
  } catch {
    parsed = null
  }
  if (!parsed) {
    return { host: '', slug: '', label: kind === 'azure' ? 'Azure DevOps' : '' }
  }

  const host = parsed.hostname.toLowerCase()
  const segments = parsed.pathname.split('/').filter(Boolean).map(safeDecode)

  if (kind === 'github') {
    if (segments.length >= 2) {
      const repoSlug = `${segments[0]}/${segments[1]}`
      return { host, slug: host === 'github.com' ? repoSlug : `${host}/${repoSlug}`, label: repoSlug }
    }
    return { host, slug: '', label: '' }
  }

  if (kind === 'gitlab') {
    const match = /^\/(.+?)\/(?:-\/)?issues\/\d+/i.exec(parsed.pathname)
    const project = match ? safeDecode(match[1]) : segments.slice(0, -2).join('/')
    if (project) return { host, slug: `${host}/${project}`, label: project }
    return { host, slug: '', label: '' }
  }

  // Azure DevOps: dev.azure.com/{org}/{project}/_workitems/... or {org}.visualstudio.com/{project}/_workitems/...
  if (host === 'dev.azure.com' && segments.length >= 2) {
    const org = segments[0]
    const project = segments[1]
    return { host, slug: `${host}/${org}/${project}`, label: project }
  }
  if (host.endsWith('.visualstudio.com') && segments.length >= 1) {
    const project = segments[0]
    return { host, slug: `${host}/${project}`, label: project }
  }
  return { host, slug: '', label: 'Azure DevOps' }
}

/** Find the local repository entry corresponding to an issue, or null when none matches. */
export function matchIssueLocalRepo(
  issue: Issue,
  kind: IssueProviderKind,
  repoEntries: readonly RepoForgeEntry[],
): RepoForgeEntry | null {
  if (kind === 'jira' || kind === 'trello') return null
  const { host, slug, label } = extractIssueRepo(issue, kind)
  const candidates = repoEntries.filter((entry) => entry.kind === kind)
  if (candidates.length === 0) return null

  if (kind === 'azure') {
    const needle = `/${label.toLowerCase()}/_git/`
    const prefix = slug ? `${slug.toLowerCase()}/_git/` : ''
    return (
      candidates.find((entry) => {
        const decodedSlug = safeDecode(entry.slug).toLowerCase()
        if (prefix && decodedSlug.startsWith(prefix)) return true
        return (!host || entry.host === host) && decodedSlug.includes(needle)
      }) ?? null
    )
  }

  if (slug) {
    const exact = candidates.find((entry) => entry.slug.toLowerCase() === slug.toLowerCase())
    if (exact) return exact
  }

  const repoName = label.split('/').pop()?.toLowerCase()
  if (repoName) {
    const sameHost = candidates.filter((entry) => !host || entry.host === host)
    return (
      sameHost.find((entry) => entry.repo.name.toLowerCase() === repoName) ??
      sameHost.find((entry) => entry.slug.toLowerCase().endsWith(`/${repoName}`)) ??
      null
    )
  }
  return null
}

/** Find a local branch whose name corresponds to `issue`, preferring the currently checked-out branch. */
export function matchIssueBranch(issue: Issue, branches: readonly Branch[]): Branch | null {
  const local = [
    ...branches.filter((branch) => branch.isLocal && branch.isCurrent),
    ...branches.filter((branch) => branch.isLocal && !branch.isCurrent),
  ]
  if (local.length === 0) return null

  const expected = branchForIssue(issue).toLowerCase()
  const exact = local.find((branch) => branch.name.toLowerCase() === expected)
  if (exact) return exact

  if (issue.key) {
    const pattern = new RegExp(`(?:^|[/._-])${escapeRegExp(issue.key)}(?:$|[/._-])`, 'i')
    return local.find((branch) => pattern.test(branch.name)) ?? null
  }

  if (issue.number > 0) {
    const pattern = new RegExp(`(?:^|/)(?:(?:issue|issues|gh|fix|bug|feat)[-_ /])?${issue.number}(?:[-/_]|$)`, 'i')
    return local.find((branch) => pattern.test(branch.name)) ?? null
  }

  return null
}

/** Compact age label and visual tone for the Launchpad issues table. */
export function issueAge(timestamp: number, now: number = Date.now()): { label: string; tone: IssueAgeTone } {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return { label: '--', tone: 'none' }
  const elapsed = Math.max(0, now - timestamp)
  if (elapsed < SECOND) return { label: 'now', tone: 'fresh' }
  if (elapsed < MINUTE) return { label: `${Math.floor(elapsed / SECOND)}s`, tone: 'fresh' }
  if (elapsed < HOUR) return { label: `${Math.floor(elapsed / MINUTE)}m`, tone: 'fresh' }
  if (elapsed < DAY) return { label: `${Math.floor(elapsed / HOUR)}h`, tone: 'fresh' }
  const days = Math.floor(elapsed / DAY)
  if (days < 30) return { label: `${days}d`, tone: days <= 7 ? 'fresh' : 'normal' }
  if (days < 365) return { label: `${Math.max(1, Math.floor(days / 30))}mo`, tone: days >= 180 ? 'stale' : 'aging' }
  return { label: `${Math.max(1, Math.floor(days / 365))}y`, tone: 'stale' }
}

/** Deduplicate issues by URL, id, key, or number while preserving order. */
export function dedupeIssues(issues: readonly Issue[]): Issue[] {
  const seen = new Set<string>()
  const result: Issue[] = []
  for (const issue of issues) {
    const key = issue.url || issue.id || issue.key || String(issue.number)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(issue)
  }
  return result
}

/** Enrich raw issues from `provider` with local repo and branch matches. */
export function buildIssueItems(
  issues: readonly Issue[],
  provider: IssueProviderInfo,
  repoEntries: readonly RepoForgeEntry[],
): LaunchpadIssueItem[] {
  return dedupeIssues(issues).map((issue) => {
    const entry = matchIssueLocalRepo(issue, provider.kind, repoEntries)
    const extracted = extractIssueRepo(issue, provider.kind)
    const repoLabel = extracted.label || entry?.repo.name || provider.label
    const matchedBranch = entry ? matchIssueBranch(issue, entry.branches) : null
    const login = (entry?.login || provider.login || '').toLowerCase()
    return {
      key: `${provider.id}:${issue.url || issue.id || issue.key || issue.number}`,
      issue,
      provider,
      repoLabel,
      localRepo: entry?.repo ?? null,
      matchedBranch,
      isAssignedToMe: Boolean(login) && issue.assignees.some((assignee) => assignee.toLowerCase() === login),
      isCreatedByMe: Boolean(login) && issue.author.toLowerCase() === login,
    }
  })
}

/** Filter and sort enriched Launchpad issue items. */
export function filterAndSortIssues(
  items: readonly LaunchpadIssueItem[],
  options: {
    providerId: string
    repoFilter: string
    search: string
    sortField: IssueSortField
    sortDirection: SortDirection
  },
): LaunchpadIssueItem[] {
  const query = options.search.trim().toLowerCase()
  const filtered = items.filter((item) => {
    if (options.providerId !== 'all' && item.provider.id !== options.providerId) return false
    if (options.repoFilter !== 'all' && item.repoLabel !== options.repoFilter) return false
    if (!query) return true
    const haystack = [
      item.issue.title,
      `#${item.issue.number}`,
      item.issue.key ?? '',
      item.repoLabel,
      item.issue.author,
      ...item.issue.assignees,
      ...item.issue.labels,
      item.matchedBranch?.name ?? '',
      item.provider.label,
    ]
      .join('\n')
      .toLowerCase()
    return haystack.includes(query)
  })

  const factor = options.sortDirection === 'asc' ? 1 : -1
  return [...filtered].sort((a, b) => {
    let cmp = 0
    if (options.sortField === 'updatedAt') {
      cmp = a.issue.updatedAt - b.issue.updatedAt
    } else if (options.sortField === 'state') {
      cmp = a.issue.state.localeCompare(b.issue.state)
    } else if (options.sortField === 'title') {
      cmp = a.issue.title.localeCompare(b.issue.title)
    } else if (options.sortField === 'author') {
      cmp = a.issue.author.localeCompare(b.issue.author)
    } else if (options.sortField === 'repo') {
      cmp = a.repoLabel.localeCompare(b.repoLabel)
    }
    if (cmp !== 0) return cmp * factor
    if (b.issue.updatedAt !== a.issue.updatedAt) return b.issue.updatedAt - a.issue.updatedAt
    return b.issue.number - a.issue.number
  })
}
