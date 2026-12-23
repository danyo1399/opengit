/**
 * Azure DevOps, as its own command-line tool names things: `az` with its Azure
 * DevOps extension, which the user signs in to themselves. A repository is
 * named by its organization, its project and its name, all read from the
 * address of its remote. Its pull requests are narrowed by the options `az
 * repos pr list` takes, as its web list does by its filters. Its work items
 * are asked for in WIQL, the query language of Azure Boards.
 */
/** The organization, project and repository read from an Azure DevOps remote address. */
export interface AzureRepo {
  /** The organization as `az` names it: `https://dev.azure.com/{organization}`. */
  organization: string
  project: string
  repository: string
}

const ORG_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i

/**
 * The Azure DevOps organization name read from a bare name (`acme`), an address
 * on `dev.azure.com` (`https://dev.azure.com/acme/...`, `dev.azure.com/acme`),
 * or an older `visualstudio.com` host (`https://acme.visualstudio.com/...`);
 * null when none is named. Pure.
 */
export function azureOrgName(input: string): string | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  if (!/[:/]/.test(trimmed) && !trimmed.includes('.')) {
    return ORG_NAME.test(trimmed) ? trimmed : null
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  const host = parsed.hostname.toLowerCase()
  if (host === 'dev.azure.com') {
    const first = parsed.pathname.split('/').filter(Boolean)[0]
    return first && ORG_NAME.test(first) ? first : null
  }
  if (host.endsWith('.visualstudio.com')) {
    const org = host.slice(0, -'.visualstudio.com'.length)
    return ORG_NAME.test(org) ? org : null
  }
  return null
}

/** Canonical organization URL (`https://dev.azure.com/{org}`), or null when `input` is not an Azure DevOps organization. */
export function normalizeAzureOrganization(input: string): string | null {
  const org = azureOrgName(input)
  return org ? `https://dev.azure.com/${org}` : null
}

/** Whether two organization names or URLs refer to the same Azure DevOps organization. */
export function sameAzureOrganization(a: string, b: string): boolean {
  const orgA = azureOrgName(a)
  const orgB = azureOrgName(b)
  return Boolean(orgA && orgB && orgA.toLowerCase() === orgB.toLowerCase())
}

/** A project or a repository as it is written in an address: spaces and the like are escaped there. */
function named(part: string | undefined): string | null {
  if (!part) return null
  try {
    return decodeURIComponent(part)
  } catch {
    return null
  }
}

/**
 * The Azure DevOps repository an address names, in any of the forms it is
 * cloned by, or null where it names none. Only the service itself is
 * recognised, not a server of one's own: the tool does not serve those.
 */
export function azureRepo(url: string): AzureRepo | null {
  const match = /^(?:https?:\/\/|ssh:\/\/)?(?:[\w.-]+@)?([\w.-]+)(?::\d+)?[:/]([^?#]+?)(?:\.git)?\/?$/i.exec(url.trim())
  if (!match) return null
  const host = match[1].toLowerCase()
  const parts = match[2].split('/').filter(Boolean)
  // https://dev.azure.com/{organization}/{project}/_git/{repository}, or git@ssh.dev.azure.com:v3/{organization}/{project}/{repository}
  if (host === 'dev.azure.com' || host === 'ssh.dev.azure.com') {
    const [first, second, third, fourth] = parts
    const [organization, project, repository] = first === 'v3' ? [second, third, fourth] : third === '_git' ? [first, second, fourth] : []
    const namedProject = named(project)
    const namedRepository = named(repository)
    if (organization && namedProject && namedRepository) return { organization: `https://dev.azure.com/${organization}`, project: namedProject, repository: namedRepository }
    return null
  }
  // https://{organization}.visualstudio.com/{project}/_git/{repository}, with a collection named before the project in the older form,
  // or git@{organization}.visualstudio.com:v3/{project}/{repository}
  if (host.endsWith('.visualstudio.com')) {
    const [first, second, third, fourth] = parts
    const [project, repository] =
      first === 'v3' ? [second, third] : parts.length === 4 ? (third === '_git' ? [second, fourth] : []) : second === '_git' ? [first, third] : []
    if (project && repository) {
      const namedProject = named(project)
      const namedRepository = named(repository)
      if (namedProject && namedRepository) return { organization: `https://${host}`, project: namedProject, repository: namedRepository }
    }
  }
  return null
}

/** The page of a pull request, or of a work item, on the service. */
export const azurePullRequestPage = (repo: AzureRepo, number: number): string =>
  `${repo.organization}/${encodeURIComponent(repo.project)}/_git/${encodeURIComponent(repo.repository)}/pullrequest/${number}`
export const azureWorkItemPage = (repo: AzureRepo, number: number): string => `${repo.organization}/${encodeURIComponent(repo.project)}/_workitems/edit/${number}`

/** How a repository is named under a list: its address on the service without the scheme. `https://` before it is the repository's page; a page of its own follows it. */
export const azureSlug = (repo: AzureRepo): string =>
  `${repo.organization.replace(/^https?:\/\//i, '')}/${encodeURIComponent(repo.project)}/_git/${encodeURIComponent(repo.repository)}`

/**
 * Words as typed, with what is quoted kept together: `status="in review"` is
 * one word, and its quotes are gone. A quote inside a word, as an apostrophe,
 * is part of it.
 */
function wordsOf(filter: string): string[] {
  const words: string[] = []
  let current = ''
  for (let at = 0; at < filter.length; at++) {
    const char = filter[at]
    // A quote opens a word: at the start of one, or right after the `=` or `:` of a filter's name.
    if ((char === '"' || char === "'") && (current === '' || /[=:]$/.test(current)) && filter[at + 1] !== undefined && !/\s/.test(filter[at + 1])) {
      const end = filter.indexOf(char, at + 1)
      current += filter.slice(at + 1, end < 0 ? filter.length : end)
      at = end < 0 ? filter.length : end
    } else if (/\s/.test(char)) {
      if (current) words.push(current)
      current = ''
    } else {
      current += char
    }
  }
  if (current) words.push(current)
  return words
}

const quoted = (value: string): string => `'${value.replace(/'/g, "''")}'`
const attribute = /^([a-z-]+)[:=](.+)/i

/** A filter as the tool and the web list name things, with the space around a `:` or an `=` taken out where a filter is named; a word that merely ends in a name is left as typed. */
const namedFilters = (filter: string, names: string): string => filter.replace(new RegExp(`(^|\\s)(${names})\\s*[:=]\\s*`, 'gi'), '$1$2=')

export type AzurePullRequestStatus = 'active' | 'completed' | 'abandoned' | 'all'

export interface AzurePullRequestQuery {
  status: AzurePullRequestStatus
  /** The options `az repos pr list` takes to narrow a list, each followed by its value. */
  args: string[]
  /** What is left: matched against titles here, as the search box of the web list is. */
  text: string
}

const STATUSES: Record<string, AzurePullRequestStatus> = { active: 'active', open: 'active', completed: 'completed', merged: 'completed', abandoned: 'abandoned', closed: 'abandoned', all: 'all' }
const OPTIONS: Record<string, string> = { source: '--source-branch', 'source-branch': '--source-branch', target: '--target-branch', 'target-branch': '--target-branch', creator: '--creator', reviewer: '--reviewer' }

/**
 * What the panel's filter asks of the tool's list. Azure DevOps has no query
 * language for pull requests: its web list filters by status, by the branches
 * and by who made it or reviews it, so a filter names those as the tool does
 * (`status=completed`, `source=dev`, `target=main`, `creator=ada`,
 * `reviewer=ada`) and anything else is searched for in titles.
 */
export function pullRequestQuery(filter: string): AzurePullRequestQuery {
  const query: AzurePullRequestQuery = { status: 'active', args: [], text: '' }
  const options = new Map<string, string>()
  const text: string[] = []
  for (const word of wordsOf(namedFilters(filter, 'status|source(?:-branch)?|target(?:-branch)?|creator|reviewer'))) {
    const found = attribute.exec(word)
    if (!found) {
      text.push(word)
      continue
    }
    const status = STATUSES[found[2].toLowerCase()]
    if (found[1].toLowerCase() === 'status' && status) query.status = status
    else if (OPTIONS[found[1].toLowerCase()]) options.set(OPTIONS[found[1].toLowerCase()], found[2])
    else text.push(word)
  }
  // The tool takes one value for each option: the last one asked for.
  for (const [option, value] of options) query.args.push(option, value)
  query.text = text.join(' ')
  return query
}

/** How many the tool is asked for at most. */
export const AZURE_LIST_LIMIT = 50

/** What is asked of `az repos pr list` for a repository. */
export function pullRequestListArgs(repo: AzureRepo, query: AzurePullRequestQuery): string[] {
  return ['repos', 'pr', 'list', '--org', repo.organization, '--project', repo.project, '--repository', repo.repository, '--status', query.status, ...query.args, '--top', String(AZURE_LIST_LIMIT), '--output', 'json']
}

export interface AzureIssueQuery {
  filter: string
  /** Only those assigned to the signed-in user. */
  mine: boolean
}

/** What is read of a work item in a list. */
export const WORK_ITEM_COLUMNS = [
  '[System.Id]',
  '[System.Title]',
  '[System.State]',
  '[System.WorkItemType]',
  '[System.AssignedTo]',
  '[System.CreatedBy]',
  '[System.CreatedDate]',
  '[System.ChangedDate]',
  '[System.Tags]',
]

/** Work item field reference names without WIQL brackets, for REST batch reads. */
export const WORK_ITEM_FIELD_NAMES: readonly string[] = WORK_ITEM_COLUMNS.map((col) => col.replace(/^\[|\]$/g, ''))

/** The states in which a work item is over, named as the processes of Azure Boards name them. */
const DONE = ['Closed', 'Done', 'Removed', 'Completed']
export const isWorkItemClosed = (state: unknown): boolean => typeof state === 'string' && DONE.includes(state)

export interface ParsedAzureIssueFilter {
  isWiql: boolean
  state: string
  terms: string[]
}

/** Split an Azure DevOps work item filter into raw WIQL vs. optional `state=` and title search terms. */
export function parseAzureIssueFilter(filter: string): ParsedAzureIssueFilter {
  if (/^\s*select\b/i.test(filter)) return { isWiql: true, state: '', terms: [] }
  let state = ''
  const terms: string[] = []
  for (const word of wordsOf(namedFilters(filter, 'state'))) {
    const found = /^state[:=](.+)/i.exec(word)
    if (found) state = found[1]
    else terms.push(word)
  }
  return { isWiql: false, state, terms }
}

/**
 * The WIQL a list of work items is asked for: the project's open ones when
 * unfiltered, those assigned to the signed-in user when asked, and titles
 * holding every other word of the filter. Search terms without an explicit
 * `state=Done` search across both open and closed work items; a filter that
 * starts with SELECT is a query of the user's own, used as it stands.
 */
export function workItemQuery(query: AzureIssueQuery, project: string): string {
  const parsed = parseAzureIssueFilter(query.filter)
  if (parsed.isWiql) return query.filter.trim()
  const conditions = [`[System.TeamProject] = ${quoted(project)}`]
  if (query.mine) conditions.push('[System.AssignedTo] = @me')
  for (const word of parsed.terms) {
    conditions.push(`[System.Title] CONTAINS ${quoted(word)}`)
  }
  if (parsed.state) {
    conditions.push(`[System.State] = ${quoted(parsed.state)}`)
  } else if (parsed.terms.length === 0) {
    conditions.push(DONE.map((name) => `[System.State] <> ${quoted(name)}`).join(' AND '))
  }
  return `SELECT ${WORK_ITEM_COLUMNS.join(', ')} FROM WorkItems WHERE ${conditions.join(' AND ')} ORDER BY [System.ChangedDate] DESC`
}
