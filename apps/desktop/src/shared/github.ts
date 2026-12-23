/**
 * What is known about GitHub without asking it, shared by the main process
 * and the interface.
 */
import { splitUnquotedCommas, tokenizeGitHubFilterQuery } from './githubIssueFilters'
import { slug } from './slug'

/**
 * A GitHub Enterprise Server host has the shape of a host name: small letters, digits, dots and dashes.
 * github.com is not one of them, as it is GitHub whoever is asked.
 */
export function isEnterpriseHost(host: string): boolean {
  const name = host.trim().toLowerCase()
  return name !== 'github.com' && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(name)
}

/**
 * The GitHub hosts a remote's address can be on: github.com always, and the
 * GitHub Enterprise Server hosts beside it, which are noted once `gh` has told
 * which of them it is signed in to. The same list is kept in the main process
 * and in the interface, and read whenever a remote's address is read.
 */
let enterpriseHosts: readonly string[] = []

/** Note the GitHub Enterprise Server hosts that count: those `gh` is signed in to. github.com always counts. */
export function setGitHubHosts(hosts: readonly string[]): void {
  enterpriseHosts = [...new Set(hosts.filter(isEnterpriseHost))]
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The repository a GitHub remote URL names (HTTPS, SSH or git protocol), in
 * the form `gh` names it: `owner/repo`, or `host/owner/repo` for one on GitHub
 * Enterprise Server. Null for any other host.
 */
export function githubSlug(url: string): string | null {
  const address = url.trim()
  const known = ['github.com', ...enterpriseHosts].map(escaped).join('|')
  // The host is anchored after the scheme and the user, where it ends at a colon, a port or a slash: no other host may end with its name.
  const match = new RegExp(`^(?:https?:\\/\\/|ssh:\\/\\/|git:\\/\\/)?(?:[\\w.-]+@)?(${known})(?::\\d+)?[:/]`, 'i').exec(address)
  if (!match) return null
  const host = match[1].toLowerCase()
  const slug = address
    .slice(match[0].length)
    .replace(/\/$/, '')
    .replace(/\.git$/, '')
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) return null
  return host === 'github.com' ? slug : `${host}/${slug}`
}

/** The host a repository named for `gh` is on: another one when its name says so, and else github.com. */
export function hostOf(slug: string): string {
  const parts = slug.split('/')
  return parts.length === 3 ? parts[0].toLowerCase() : 'github.com'
}

/** A page of the repository on its GitHub host: `https://github.com/owner/repo/pulls`, or on the server it is on. */
export function githubPage(slug: string, page: string): string {
  const withHost = slug.split('/').length === 2 ? `github.com/${slug}` : slug
  return `https://${withHost}/${page}`
}

/** The states a list of pull requests can be asked for, as `gh pr list --state` takes them. */
export type PullRequestState = 'open' | 'closed' | 'merged' | 'all'

/**
 * What a filter typed into the pull request panel comes to: the state of the
 * pull requests to list, and the search to hand GitHub for the rest. The
 * search is GitHub's own syntax (`author:`, `label:`, `base:`, `review:…`,
 * free words, `-` to leave out), which `gh` passes on as it is. Of that
 * syntax only `is:open`, `is:closed`, `is:merged` and `is:all` are taken out
 * here, as they say which pull requests to list at all; the last of them
 * wins.
 */
export function pullRequestQuery(filter: string): { state: PullRequestState; search: string } {
  let state: PullRequestState = 'open'
  const search = filter
    .trim()
    .split(/\s+/)
    .filter((word) => {
      const kind = /^is:(open|closed|merged|all)$/i.exec(word)
      if (!kind) return true
      state = kind[1].toLowerCase() as PullRequestState
      return false
    })
    .join(' ')
  return { state, search }
}

/** The states a list of issues can be asked for, as `gh issue list --state` takes them. */
export type IssueState = 'open' | 'closed' | 'all'

const BARE_SORT_RE = /^sort:(created|updated|comments|interactions|reactions(?:-(?:\+1|-1|smile|tada|thinking_face|heart|rocket|eyes))?)$/i

function formatLabelValue(raw: string): string {
  const unquoted = raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw
  const trimmed = unquoted.trim()
  if (!trimmed) return ''
  return /\s/.test(trimmed) ? `"${trimmed}"` : trimmed
}

/**
 * What a filter typed into the issues panel comes to: the state of the issues
 * to list, and the search to hand GitHub for the rest. Supports GitHub's own
 * search syntax (`label:`, `assignee:`, `author:`, `milestone:`, free words,
 * `-` to leave out) as well as saved-filter syntax aliases (`state:`, `creator:`,
 * `mentioned:`, `assignee:none`, `labels:a,b`, `since:`, `sort:` + `direction:`).
 */
export function issueQuery(
  filter: string,
  options?: { defaultState?: IssueState },
): { state: IssueState; search: string } {
  let state: IssueState = options?.defaultState ?? 'open'
  let sortField: string | null = null
  let direction: 'asc' | 'desc' | null = null

  const tokenized = tokenizeGitHubFilterQuery(filter)
  const words = tokenized.error ? filter.trim().split(/\s+/).filter(Boolean) : tokenized.tokens
  const searchTokens: string[] = []

  for (const word of words) {
    const stateMatch = /^(?:is|state):(open|closed|all)$/i.exec(word)
    if (stateMatch) {
      state = stateMatch[1].toLowerCase() as IssueState
      continue
    }

    const creatorMatch = /^(-?)creator:(.+)$/i.exec(word)
    if (creatorMatch) {
      searchTokens.push(`${creatorMatch[1]}author:${creatorMatch[2]}`)
      continue
    }

    const mentionedMatch = /^(-?)mentioned:(.+)$/i.exec(word)
    if (mentionedMatch) {
      searchTokens.push(`${mentionedMatch[1]}mentions:${mentionedMatch[2]}`)
      continue
    }

    if (/^assignee:none$/i.test(word)) {
      searchTokens.push('no:assignee')
      continue
    }

    if (/^milestone:none$/i.test(word)) {
      searchTokens.push('no:milestone')
      continue
    }

    const labelsMatch = /^(-?)labels:(.+)$/i.exec(word)
    if (labelsMatch) {
      const neg = labelsMatch[1]
      for (const segment of splitUnquotedCommas(labelsMatch[2])) {
        const formatted = formatLabelValue(segment)
        if (formatted) searchTokens.push(`${neg}label:${formatted}`)
      }
      continue
    }

    const sinceMatch = /^since:(.+)$/i.exec(word)
    if (sinceMatch) {
      searchTokens.push(`updated:>=${sinceMatch[1]}`)
      continue
    }

    const sortMatch = BARE_SORT_RE.exec(word)
    if (sortMatch) {
      sortField = sortMatch[1].toLowerCase()
      continue
    }

    const dirMatch = /^direction:(asc|desc)$/i.exec(word)
    if (dirMatch) {
      direction = dirMatch[1].toLowerCase() as 'asc' | 'desc'
      continue
    }

    searchTokens.push(word)
  }

  if (sortField !== null || direction !== null) {
    searchTokens.push(`sort:${sortField ?? 'created'}-${direction ?? 'desc'}`)
  }

  return { state, search: searchTokens.join(' ') }
}

/** GitHub web URL for the issues list with the given filter query pre-applied. */
export function githubFilteredIssuesPage(
  slug: string,
  filter: string,
  options?: { defaultState?: IssueState },
): string {
  const { state, search } = issueQuery(filter, options)
  const base = githubPage(slug, 'issues')
  if (state === 'open' && !search) return base
  const query = ['is:issue', state === 'all' ? '' : `is:${state}`, search].filter(Boolean).join(' ')
  return `${base}?q=${encodeURIComponent(query)}`
}

/**
 * The name offered for a branch made for an issue: its number, then its title
 * as a branch can be named (`123-nothing-works`), so that the branch says
 * which issue it is for. Nothing left of the title gives the number alone.
 */
export function branchForIssue(issue: { number: number; title: string; key?: string }): string {
  const title = slug(issue.title).slice(0, 60).replace(/-+$/, '')
  // Where the service names the issue by a key, as Jira does, the branch says that.
  const name = issue.key ? slug(issue.key) : String(issue.number)
  return title ? `${name}-${title}` : name
}
