/**
 * The service a repository is hosted on: GitHub, GitLab or Azure DevOps, each
 * reached through the user's own command-line tool for it, or Bitbucket,
 * reached through its API with the token git keeps for it. And what the panels
 * say of its proposed changes: pull requests everywhere but on GitLab, which
 * calls them merge requests. Issues are listed where the service has them.
 */
import { useEffect, useMemo, useState } from 'react'
import { api } from '@renderer/api/client'
import type { CreateIssueInput, CreatePullRequestInput, ForgeConnection, Issue, IssueDetails, IssueEditOptions, PullRequest, UpdateIssueInput } from '@shared/types'
import { githubPage, issueQuery, pullRequestQuery } from '@shared/github'
import type { IssueProviderKind } from '@shared/issueTriage'
import { gitlabPage, mergeRequestQuery, type GitLabQuery } from '@shared/gitlab'
import { parseAzureIssueFilter, pullRequestQuery as azurePullRequestQuery } from '@shared/azure'
import { issueNumberFromSearch } from '@renderer/util/issues'

/** What is listed of a repository, and how the listing was narrowed. */
export interface Listed<T> {
  items: T[]
  /** Which were asked for by state: `open`, `closed`, `merged` or `all`. */
  state: string
  /** Said under the list for how it was narrowed; empty for the plain open ones. */
  summary: string
  /** What the service's own filter bar takes but its command-line tool has no option for. */
  unsupported: string[]
}

export interface Proposals {
  words: {
    /** As a section is titled. */
    plural: string
    /** One, for a menu item or a message. */
    one: string
    create: string
    /** Of the form that opens one. */
    createTitle: string
    /** Of a toast, once one is opened. */
    created: (number: number) => string
    refresh: string
    filter: string
    /** Of the issues panel, where a service has another syntax for those. */
    issueFilter?: string
    /** What one of its issues is called, where not an issue: Azure DevOps has work items. */
    issueOne?: string
    /** Where the rest are. */
    on: string
    looking: string
    none: string
    noneMatching: string
    unavailable: string
  }
  connection(path: string): Promise<ForgeConnection>
  /** The proposed changes, narrowed by the panel's filter, in the service's own search syntax. */
  listProposals(path: string, filter: string): Promise<Listed<PullRequest>>
  /** Recently merged proposed changes, used to annotate branches and worktrees whose PRs shipped. */
  listMergedProposals(path: string): Promise<PullRequest[]>
  createProposal(path: string, input: CreatePullRequestInput): Promise<PullRequest>
  /** The page of the repository's own pull requests, for the rest of them. */
  proposalsPage(slug: string): string
  /**
   * The ref the service keeps for a proposed change's own head, on the
   * repository's remote: what a change from a fork is fetched by, or one whose
   * branch is since deleted. Absent where the service keeps none.
   */
  proposalRef?(pullRequest: PullRequest): string
  /** The open ones across several repositories, each asked of on its own; for the Launchpad. */
  listProposalsAcross?(repoPaths: string[]): Promise<PullRequest[]>
}

/** A service with issues too: all of them but Bitbucket, whose API no longer lists any. */
export interface ForgeApi extends Proposals {
  issuesPage(slug: string): string
  /** The open ones assigned to the signed-in user across several repositories; for the Launchpad. */
  listIssuesAcross?(repoPaths: string[]): Promise<Issue[]>
  /** The issues; only the signed-in user's own when `mine`. */
  listIssues(path: string, filter: string, mine: boolean): Promise<Listed<Issue>>
  viewIssue(path: string, number: number): Promise<IssueDetails>
  commentOnIssue(path: string, number: number, body: string): Promise<IssueDetails>
  /** Close an open issue, or reopen a closed one; absent where what closes one is not the service's to say. */
  setIssueState?(path: string, number: number, state: 'open' | 'closed'): Promise<IssueDetails>
  /** Move it to one of the other states its type allows, by name; where the service names its states per project. */
  moveIssueTo?(path: string, number: number, state: string): Promise<IssueDetails>
  /** Update an issue's title, description, labels, or assignees. */
  updateIssue?(path: string, number: number, input: UpdateIssueInput): Promise<IssueDetails>
  /** Permanently delete an issue (or move to the recycle bin on Azure DevOps). */
  deleteIssue?(path: string, number: number): Promise<IssueDetails>
  /** Available labels and assignees for editing an issue. */
  issueEditOptions?(path: string, number: number): Promise<IssueEditOptions>
  createIssue(path: string, input: CreateIssueInput): Promise<IssueDetails>
  /** Available labels and assignees for new issues, when the forge exposes them. */
  issueMetadata?(path: string): Promise<IssueEditOptions>
  /** Whether new issues accept label names on creation. */
  supportsIssueLabels?: boolean
  /** Whether new issues accept assignee logins on creation. */
  supportsIssueAssignees?: boolean
  /** Whether new issues accept staged image attachments. */
  supportsIssueImages?: boolean
}

const GITHUB: ForgeApi = {
  words: {
    plural: 'Pull requests',
    one: 'pull request',
    create: 'Create pull request',
    createTitle: 'Create a pull request',
    created: (number) => `Pull request #${number} created`,
    refresh: 'Refresh pull requests',
    filter: 'Filter: author:me, label:bug, is:merged…',
    issueFilter: 'Search issues (#123, label:bug, is:closed…)',
    on: 'GitHub',
    looking: 'Looking up pull requests…',
    none: 'No open pull requests.',
    noneMatching: 'No pull requests match the filter.',
    unavailable: 'Available for repositories on GitHub.',
  },
  connection: (path) => api.github.connection(path),
  async listProposals(path, filter) {
    const { state, search } = pullRequestQuery(filter)
    return { items: await api.github.listPullRequests(path, state, search), state, summary: search || (state !== 'open' ? state : ''), unsupported: [] }
  },
  listMergedProposals: (path) => api.github.listPullRequests(path, 'merged', ''),
  createProposal: (path, input) => api.github.createPullRequest(path, input),
  proposalsPage: (slug) => githubPage(slug, 'pulls'),
  listProposalsAcross: (paths) => api.github.listPullRequestsAcross(paths, 'open'),
  proposalRef: (pullRequest) => `pull/${pullRequest.number}/head`,
  issuesPage: (slug) => githubPage(slug, 'issues'),
  listIssuesAcross: (paths) => api.github.listIssuesAcross(paths),
  async listIssues(path, filter, mine) {
    const typed = filter.trim()
    const { state, search } = issueQuery(filter, typed ? { defaultState: 'all' } : undefined)
    const effectiveMine = mine && !/(?:^|\s)(?:-?assignee:|no:assignee\b)/i.test(search)
    const directNumber = issueNumberFromSearch(search)
    const [listed, direct] = await Promise.all([
      api.github.listIssues(path, { state, search, mine: effectiveMine }),
      directNumber !== null ? api.github.viewIssue(path, directNumber).catch(() => null) : Promise.resolve(null),
    ])
    const items =
      direct && (state === 'all' || direct.state === state)
        ? [direct, ...listed.filter((item) => item.number !== direct.number)]
        : listed
    const summary = !typed ? '' : search ? [search, state !== 'all' ? state : ''].filter(Boolean).join(' ') : state
    return { items, state, summary, unsupported: [] }
  },
  viewIssue: (path, number) => api.github.viewIssue(path, number),
  commentOnIssue: (path, number, body) => api.github.commentOnIssue(path, number, body),
  setIssueState: (path, number, state) => api.github.setIssueState(path, number, state),
  updateIssue: (path, number, input) => api.github.updateIssue(path, number, input),
  deleteIssue: (path, number) => api.github.deleteIssue(path, number),
  issueEditOptions: (path, number) => api.github.issueEditOptions(path, number),
  createIssue: (path, input) => api.github.createIssue(path, input),
  issueMetadata: (path) => api.github.issueMetadata(path),
  supportsIssueLabels: true,
  supportsIssueAssignees: true,
  supportsIssueImages: true,
}

/** Whether the service is GitHub, where pull requests are read and acted on in the app. */
export function isGitHub(forge: Proposals | null | undefined): boolean {
  return forge === GITHUB
}

export type ForgeKind = 'github' | 'gitlab' | 'azure' | 'bitbucket'

/** Which hosting service `forge` represents, or null when unknown. */
export function forgeKind(forge: Proposals | null | undefined): ForgeKind | null {
  if (forge === GITHUB) return 'github'
  if (forge === GITLAB) return 'gitlab'
  if (forge === AZURE) return 'azure'
  if (forge === BITBUCKET) return 'bitbucket'
  return null
}

const GITLAB: ForgeApi = {
  words: {
    plural: 'Merge requests',
    one: 'merge request',
    create: 'Create merge request',
    createTitle: 'Create a merge request',
    created: (number) => `Merge request #${number} created`,
    refresh: 'Refresh merge requests',
    filter: 'Filter: label = bug, assignee = @me, status = merged…',
    issueFilter: 'Search issues (#123, label = bug, status = closed…)',
    on: 'GitLab',
    looking: 'Looking up merge requests…',
    none: 'No open merge requests.',
    noneMatching: 'No merge requests match the filter.',
    unavailable: 'Available for repositories on GitLab.',
  },
  connection: (path) => api.gitlab.connection(path),
  async listProposals(path, filter) {
    const query = mergeRequestQuery(filter, 'mr')
    return { items: await api.gitlab.listMergeRequests(path, query), state: query.state, summary: summaryOf(filter, query), unsupported: query.unsupported }
  },
  listMergedProposals: (path) => api.gitlab.listMergeRequests(path, { state: 'merged', args: [], search: '', unsupported: [] }),
  createProposal: (path, input) => api.gitlab.createMergeRequest(path, input),
  proposalsPage: (slug) => gitlabPage(slug, 'merge_requests'),
  listProposalsAcross: (paths) => api.gitlab.listMergeRequestsAcross(paths),
  proposalRef: (pullRequest) => `merge-requests/${pullRequest.number}/head`,
  issuesPage: (slug) => gitlabPage(slug, 'issues'),
  listIssuesAcross: (paths) => api.gitlab.listIssuesAcross(paths),
  async listIssues(path, filter, mine) {
    const typed = filter.trim()
    const base = mergeRequestQuery(filter, 'issue', typed ? { defaultState: 'all' } : undefined)
    const hasAssignee = base.args.includes('--assignee') || base.args.includes('--not-assignee')
    const query: GitLabQuery = mine && !hasAssignee ? { ...base, args: ['--assignee', '@me', ...base.args] } : base
    const directNumber = base.args.length === 0 ? issueNumberFromSearch(base.search) : null
    const [listed, direct] = await Promise.all([
      api.gitlab.listIssues(path, query),
      directNumber !== null ? api.gitlab.viewIssue(path, directNumber).catch(() => null) : Promise.resolve(null),
    ])
    const matchesState = (item: Issue) =>
      query.state === 'all' || (query.state === 'opened' ? item.state === 'open' : item.state === 'closed')
    const items =
      direct && matchesState(direct)
        ? [direct, ...listed.filter((item) => item.number !== direct.number)]
        : listed
    return { items, state: query.state, summary: summaryOf(filter, query), unsupported: query.unsupported }
  },
  viewIssue: (path, number) => api.gitlab.viewIssue(path, number),
  commentOnIssue: (path, number, body) => api.gitlab.commentOnIssue(path, number, body),
  // GitLab says "opened" for what the app, and GitHub, call open.
  setIssueState: (path, number, state) => api.gitlab.setIssueState(path, number, state === 'open' ? 'opened' : 'closed'),
  updateIssue: (path, number, input) => api.gitlab.updateIssue(path, number, input),
  deleteIssue: (path, number) => api.gitlab.deleteIssue(path, number),
  issueEditOptions: (path, number) => api.gitlab.issueEditOptions(path, number),
  createIssue: (path, input) => api.gitlab.createIssue(path, input),
  supportsIssueLabels: true,
  supportsIssueAssignees: true,
  supportsIssueImages: true,
}

const AZURE: ForgeApi = {
  words: {
    issueOne: 'work item',
    plural: 'Pull requests',
    one: 'pull request',
    create: 'Create pull request',
    createTitle: 'Create a pull request',
    created: (number) => `Pull request #${number} created`,
    refresh: 'Refresh pull requests',
    filter: 'Filter: words, status=completed, source=dev, target=main…',
    issueFilter: 'Search work items (#123, state=Done, or WIQL…)',
    on: 'Azure DevOps',
    looking: 'Looking up pull requests…',
    none: 'No active pull requests.',
    noneMatching: 'No pull requests match the filter.',
    unavailable: 'Available for repositories on Azure DevOps.',
  },
  connection: (path) => api.azure.connection(path),
  async listProposals(path, filter) {
    const query = azurePullRequestQuery(filter)
    return { items: await api.azure.listPullRequests(path, query), state: query.status, summary: query.text || (query.status !== 'active' ? query.status : ''), unsupported: [] }
  },
  listMergedProposals: (path) => api.azure.listPullRequests(path, { status: 'completed', args: [], text: '' }),
  createProposal: (path, input) => api.azure.createPullRequest(path, input),
  // The slug is the repository's own address; its pull requests are a page of it, and work items are the project's, before it.
  proposalsPage: (slug) => `https://${slug}/pullrequests`,
  listProposalsAcross: (paths) => api.azure.listPullRequestsAcross(paths),
  issuesPage: (slug) => `https://${slug.slice(0, slug.indexOf('/_git/'))}/_workitems`,
  listIssuesAcross: (paths) => api.azure.listIssuesAcross(paths),
  async listIssues(path, filter, mine) {
    const parsed = parseAzureIssueFilter(filter)
    const directNumber = !parsed.isWiql && parsed.terms.length === 1 ? issueNumberFromSearch(parsed.terms[0]) : null
    const [listed, direct] = await Promise.all([
      api.azure.listIssues(path, { filter, mine }),
      directNumber !== null ? api.azure.viewIssue(path, directNumber).catch(() => null) : Promise.resolve(null),
    ])
    const items =
      direct && (!parsed.state || (direct.statusName ?? '').toLowerCase() === parsed.state.toLowerCase())
        ? [direct, ...listed.filter((item) => item.number !== direct.number)]
        : listed
    return { items, state: parsed.state || (filter.trim() ? 'all' : 'open'), summary: filter.trim() || (mine ? '' : 'all'), unsupported: [] }
  },
  viewIssue: (path, number) => api.azure.viewIssue(path, number),
  commentOnIssue: (path, number, body) => api.azure.commentOnIssue(path, number, body),
  // Where each project names its own states, a work item is moved to one of them rather than closed or reopened.
  moveIssueTo: (path, number, state) => api.azure.moveWorkItem(path, number, state),
  updateIssue: (path, number, input) => api.azure.updateIssue(path, number, input),
  deleteIssue: (path, number) => api.azure.deleteIssue(path, number),
  issueEditOptions: (path, number) => api.azure.issueEditOptions(path, number),
  createIssue: (path, input) => api.azure.createIssue(path, input),
}

/** Said under a GitLab list for how it was narrowed: the filter as typed, when anything is; for none, the state alone. */
function summaryOf(filter: string, query: { state: string }): string {
  const typed = filter.trim()
  if (typed) return typed
  return query.state === 'opened' ? '' : query.state
}

/** A few names in a sentence: "Epic and Weight", or "Epic, Weight and Iteration". */
export function listWords(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? ''
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`
}

const BITBUCKET: Proposals = {
  words: {
    plural: 'Pull requests',
    one: 'pull request',
    create: 'Create pull request',
    createTitle: 'Create a pull request',
    created: (number) => `Pull request #${number} created`,
    refresh: 'Refresh pull requests',
    filter: 'Filter: state = "MERGED", destination.branch.name = "main", author = me…',
    on: 'Bitbucket',
    looking: 'Looking up pull requests…',
    none: 'No open pull requests.',
    noneMatching: 'No pull requests match the filter.',
    unavailable: 'Available for repositories on Bitbucket.',
  },
  connection: (path) => api.bitbucket.connection(path),
  // The filter is handed on as typed: it is in the API's own query language.
  async listProposals(path, filter) {
    return { items: await api.bitbucket.listPullRequests(path, filter), state: 'open', summary: filter.trim(), unsupported: [] }
  },
  listMergedProposals: (path) => api.bitbucket.listPullRequests(path, 'state = "MERGED"'),
  createProposal: (path, input) => api.bitbucket.createPullRequest(path, input),
  // The slug is the repository's address; its pull requests are a page of it.
  proposalsPage: (slug) => `https://${slug}/pull-requests/`,
  listProposalsAcross: (paths) => api.bitbucket.listPullRequestsAcross(paths),
  // No ref is kept for a change from a fork, so only a branch that is on a remote can be checked out.
}

/** Whether a service has issues to list and to open; where it has none, nothing of issues is asked of it. */
export function hasIssues(forge: Proposals | null | undefined): forge is ForgeApi {
  return forge !== null && forge !== undefined && 'listIssues' in forge
}

/**
 * What the view of an issue asks of wherever the issue is: a service the
 * repository is hosted on, or Jira, which is tied to none. A reference to one
 * is its number or, where the service names it so, its key.
 */
export interface IssueSource {
  /** Which provider backs this issue source. */
  kind: IssueProviderKind
  /** Where the rest are. */
  on: string
  /** What one of its issues is called, as the view's messages name it. */
  one: string
  viewIssue(ref: string): Promise<IssueDetails>
  commentOnIssue(ref: string, body: string): Promise<IssueDetails>
  /** Close an open issue, or reopen a closed one; absent where that is not the service's to do. */
  setIssueState?(ref: string, state: 'open' | 'closed'): Promise<IssueDetails>
  /** Move it to another of its states or lists, by name; where the service names those per project or board. */
  moveIssueTo?(ref: string, name: string): Promise<IssueDetails>
  /** Update the issue's title, description, labels, or assignees. */
  updateIssue?(ref: string, input: UpdateIssueInput): Promise<IssueDetails>
  /** Permanently delete the issue (or move to the recycle bin on Azure DevOps). Absent when deletion is unsupported (e.g. Trello). */
  deleteIssue?(ref: string, options?: { deleteSubtasks?: boolean }): Promise<IssueDetails>
  /** Available labels and assignees for editing the issue. */
  issueEditOptions?(ref: string): Promise<IssueEditOptions>
}

/** A service of the repository's, as its issues are asked of. */
export function issueSource(forge: ForgeApi, path: string): IssueSource {
  const kind = (forgeKind(forge) ?? 'github') as 'github' | 'gitlab' | 'azure'
  return {
    kind,
    on: forge.words.on,
    one: forge.words.issueOne ?? 'issue',
    viewIssue: (ref) => forge.viewIssue(path, Number(ref)),
    commentOnIssue: (ref, body) => forge.commentOnIssue(path, Number(ref), body),
    ...(forge.setIssueState ? { setIssueState: (ref, state) => forge.setIssueState!(path, Number(ref), state) } : {}),
    ...(forge.moveIssueTo ? { moveIssueTo: (ref, name) => forge.moveIssueTo!(path, Number(ref), name) } : {}),
    ...(forge.updateIssue ? { updateIssue: (ref, input) => forge.updateIssue!(path, Number(ref), input) } : {}),
    ...(forge.deleteIssue ? { deleteIssue: (ref) => forge.deleteIssue!(path, Number(ref)) } : {}),
    ...(forge.issueEditOptions ? { issueEditOptions: (ref) => forge.issueEditOptions!(path, Number(ref)) } : {}),
  }
}

/** Jira, through a stored PAT/API token or Atlassian's command-line tool. */
const JIRA: IssueSource = {
  kind: 'jira',
  on: 'Jira',
  one: 'work item',
  viewIssue: (ref) => api.jira.viewWorkItem(ref),
  commentOnIssue: (ref, body) => api.jira.commentOnWorkItem(ref, body),
  moveIssueTo: (ref, state) => api.jira.transitionWorkItem(ref, state),
  updateIssue: (ref, input) => api.jira.updateWorkItem(ref, input),
  deleteIssue: (ref, options) => api.jira.deleteIssue(ref, options),
  issueEditOptions: (ref) => api.jira.workItemEditOptions(ref),
}

/** Trello, as its API answers for it. */
const TRELLO: IssueSource = {
  kind: 'trello',
  on: 'Trello',
  one: 'card',
  viewIssue: (ref) => api.trello.viewCard(ref),
  commentOnIssue: (ref, body) => api.trello.commentOnCard(ref, body),
  // Trello's own terms: a card is archived, which the service calls closing it.
  setIssueState: (ref, state) => api.trello.setCardState(ref, state),
  moveIssueTo: (ref, list) => api.trello.moveCard(ref, list),
  updateIssue: (ref, input) => api.trello.updateCard(ref, input),
  issueEditOptions: (ref) => api.trello.cardEditOptions(ref),
}

/** Whether the service can be asked, asked once; if it can, what its issues are asked through. */
function sourceOf(service: 'jira' | 'trello'): Promise<IssueSource | null> {
  const known = sources.get(service)
  if (known) return known
  const found = api[service]
    .connection()
    .then((connection) => (connection.ready ? (service === 'jira' ? JIRA : TRELLO) : null))
    .catch(() => null)
  sources.set(service, found)
  return found
}
const sources = new Map<'jira' | 'trello', Promise<IssueSource | null>>()
const trackerListeners = new Set<() => void>()
let trackerRevision = 0

/** Clear cached tracker readiness (e.g. after Jira sign-in/out) and notify active hooks. */
export function invalidateTracker(service: 'jira' | 'trello'): void {
  sources.delete(service)
  trackerRevision += 1
  for (const listener of trackerListeners) listener()
}

/** A service that tracks work, once it is known whether it can be asked: `undefined` until then, null where it cannot. */
export function useTracker(service: 'jira' | 'trello'): IssueSource | null | undefined {
  const [source, setSource] = useState<IssueSource | null | undefined>(undefined)
  const [rev, setRev] = useState(trackerRevision)
  useEffect(() => {
    const onChange = () => setRev(trackerRevision)
    trackerListeners.add(onChange)
    return () => {
      trackerListeners.delete(onChange)
    }
  }, [])
  useEffect(() => {
    let live = true
    void sourceOf(service).then(
      (found) => {
        if (live) setSource(found)
      },
      () => {
        if (live) setSource(null)
      },
    )
    return () => {
      live = false
    }
  }, [service, rev])
  return source
}

/** Jira, once it is known whether its tool is there. */
export const useJira = (): IssueSource | null | undefined => useTracker('jira')
/** Trello, once it is known whether its key and token are there. */
export const useTrello = (): IssueSource | null | undefined => useTracker('trello')
/** For a view to ask where an issue is: by which tracker it was opened. */
export function trackerSource(service: 'jira' | 'trello'): Promise<IssueSource | null> {
  return sourceOf(service)
}

/** Where an issue's view asks: the tracker it was opened from, where it was; the repository's service otherwise. */
export function useIssueSource(path: string, key: string | undefined, tracker?: 'jira' | 'trello'): IssueSource | null | undefined {
  const opened = useTracker(tracker ?? 'jira')
  const found = useForge(path)
  // Made once for a service and a repository: were it made on every render, the view would read the issue again after each.
  const service = useMemo(() => (found !== undefined && found !== null && hasIssues(found) ? issueSource(found, path) : null), [found, path])
  if (key !== undefined && tracker !== undefined) return opened
  if (found === undefined) return undefined
  return service
}

/** The service a repository is hosted on and its remote slug; settled once, as an address does not change. */
const known = new Map<string, Promise<{ forge: Proposals; slug: string } | null>>()

export function forgeInfoOf(path: string): Promise<{ forge: Proposals; slug: string } | null> {
  let found = known.get(path)
  if (!found) {
    // Asked of each: every one says so itself when the address is not its service's.
    found = Promise.all([
      GITHUB.connection(path).catch(() => null),
      GITLAB.connection(path).catch(() => null),
      AZURE.connection(path).catch(() => null),
      BITBUCKET.connection(path).catch(() => null),
    ]).then(([github, gitlab, azure, bitbucket]) => {
      if (github?.slug) return { forge: GITHUB, slug: github.slug }
      if (gitlab?.slug) return { forge: GITLAB, slug: gitlab.slug }
      if (azure?.slug) return { forge: AZURE, slug: azure.slug }
      if (bitbucket?.slug) return { forge: BITBUCKET, slug: bitbucket.slug }
      return null
    })
    known.set(path, found)
  }
  return found
}

export function forgeOf(path: string): Promise<Proposals | null> {
  return forgeInfoOf(path).then((info) => info?.forge ?? null)
}

/**
 * The service a repository is hosted on: `undefined` until it is known, and
 * null for a repository on none of them.
 */
export function useForge(path: string): Proposals | null | undefined {
  const [forge, setForge] = useState<Proposals | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    setForge(undefined)
    void forgeOf(path).then(
      (found) => {
        if (live) setForge(found)
      },
      () => {
        if (live) setForge(null)
      },
    )
    return () => {
      live = false
    }
  }, [path])
  return forge
}
