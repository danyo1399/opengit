import type { UpdateIssueInput } from './types'

/**
 * Jira through Atlassian's own command-line tool (`acli`), as its reference
 * documents it. Work items are asked for by a query in JQL, Jira's own query
 * language; `--json` has the tool print each work item as the REST API's
 * object, with its `fields`.
 */
export const WORK_ITEM_LIMIT = 50

/** The work items a list starts from: the signed-in user's own, not yet resolved, most recently changed first. */
export const OWN_OPEN_WORK_ITEMS = 'assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC'

/** Whether a filter is written as JQL: a comparison, a keyword or a join, rather than words to look for. */
const isJql = (text: string): boolean => /(?:^|\s)(?:!=|>=|<=|!~|=|~|<|>|\bin\b|\bis\b|\bwas\b|\bchanged\b|\band\b|\bor\b|\bnot\b)(?:\s|$)/i.test(text)

/**
 * The JQL a filter asks for. Written as JQL, it is the query, ordered by
 * change unless it says how; otherwise each of its words is looked for in the
 * summaries. An empty filter asks for the user's own open work items.
 */
export function workItemQuery(filter: string): string {
  const typed = filter.trim()
  if (!typed) return OWN_OPEN_WORK_ITEMS
  if (/order\s+by\b/i.test(typed)) return typed
  const query = isJql(typed)
    ? typed
    : typed
        .split(/\s+/)
        .filter(Boolean)
        .map((word) => `text ~ "${word.replace(/"/g, '\\"')}"`)
        .join(' AND ')
  return `${query} ORDER BY updated DESC`
}

export const searchArgs = (jql: string): string[] => ['jira', 'workitem', 'search', '--jql', jql, '--limit', String(WORK_ITEM_LIMIT), '--json']
export const viewArgs = (key: string): string[] => ['jira', 'workitem', 'view', key, '--json']
export const deleteArgs = (key: string): string[] => ['jira', 'workitem', 'delete', '--key', key, '--yes']
export const commentListArgs = (key: string): string[] => ['jira', 'workitem', 'comment', 'list', '--key', key, '--json']
export const commentCreateArgs = (key: string, body: string): string[] => ['jira', 'workitem', 'comment', 'create', '--key', key, '--body', body, '--json']
/** A work item is made in a project and of a type; every project of Jira's has Task, where it has others. */
export const createArgs = (input: { project: string; type: string; title: string; body: string }): string[] => [
  'jira',
  'workitem',
  'create',
  '--project',
  input.project,
  '--type',
  input.type,
  '--summary',
  input.title,
  '--description',
  input.body,
  '--json',
]

/** Build `acli jira workitem edit` arguments for `input`. Pure. */
export function editArgs(key: string, input: UpdateIssueInput): string[] {
  if (input.title !== undefined && !input.title.trim()) {
    throw new Error('Work item summary cannot be empty.')
  }
  const args: string[] = ['jira', 'workitem', 'edit', '--key', key, '--yes']
  let changed = false
  if (input.title !== undefined) {
    args.push('--summary', input.title.trim())
    changed = true
  }
  if (input.body !== undefined) {
    args.push('--description', input.body)
    changed = true
  }
  if (input.labels !== undefined) {
    const labels = [...new Set(input.labels.map((item) => item.trim()).filter(Boolean))]
    args.push('--labels', labels.join(','))
    changed = true
  }
  if (input.assignees !== undefined) {
    const first = input.assignees[0]?.trim()
    if (first) args.push('--assignee', first)
    else args.push('--remove-assignee')
    changed = true
  }
  return changed ? args : []
}

/** The part of a key that is a number, as none where it is not: `TEAM-123` is 123. */
export const numberOf = (key: string): number => {
  const number = Number(/-(\d+)$/.exec(key)?.[1])
  return Number.isInteger(number) && number > 0 ? number : 0
}

/**
 * Normalize a Jira site URL entered by the user (Cloud or Data Center/Server
 * with an optional context path), rejecting unsupported schemes and embedded
 * credentials.
 */
export function normalizeJiraBaseUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('Enter the URL of your Jira site, e.g. https://your-site.atlassian.net.')
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new Error('Enter a valid Jira site URL, e.g. https://your-site.atlassian.net.')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Jira site URL must start with https:// or http://.')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Do not include a username or password in the Jira site URL.')
  }
  const cleanPath = parsed.pathname.replace(/\/rest\/api\/.*$/i, '').replace(/\/+$/, '')
  return `${parsed.origin}${cleanPath}`
}
