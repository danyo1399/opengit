/**
 * Azure DevOps through the user's own `az`, the Azure CLI, with its Azure
 * DevOps extension: opengit never handles a token there either, as for GitHub
 * and GitLab. The tool is told the organization, the project and the
 * repository itself, read from the address of the remote, so nothing is asked
 * of the service to find them. What it prints as JSON is what the REST API of
 * Azure DevOps answers, under the API's own names.
 */
import { execFile } from 'node:child_process'
import { logProcess } from './log'
import * as core from '@opengit/core/git'
import type { AzureApi } from '../shared/api'
import {
  azurePullRequestPage,
  azureRepo,
  azureSlug,
  azureWorkItemPage,
  isWorkItemClosed,
  pullRequestListArgs,
  workItemQuery,
  type AzureIssueQuery,
  type AzurePullRequestQuery,
  type AzureRepo,
} from '../shared/azure'
import { htmlToMarkdown } from '../shared/html'
import type { ForgeConnection, Issue, IssueComment, IssueDetails, PullRequest, PullRequestCollaborator } from '../shared/types'
import { findExecutable } from './tooling'
import { gathered } from './concurrency'

/** A person or group as the service names them: by an id, which is how the signed-in user is recognised. */
export interface AzureIdentity {
  id?: string
  displayName?: string
  uniqueName?: string
  imageUrl?: string
  /** A reviewer's vote. */
  vote?: number
}

/** A pull request as `az repos pr` prints it. */
interface AzurePullRequest {
  pullRequestId: number
  status: string
  isDraft?: boolean
  title: string
  description?: string | null
  sourceRefName: string
  targetRefName: string
  createdBy?: AzureIdentity | null
  creationDate: string
  closedDate?: string
  mergeStatus?: string
  reviewers?: AzureIdentity[] | null
  labels?: { name?: string }[] | null
  repository?: { name?: string; project?: { name?: string } } | null
  lastMergeSourceCommit?: { commitId?: string } | null
}

/** A work item as `az boards` prints it: its fields by name. */
interface AzureWorkItem {
  id: number
  fields: Record<string, unknown>
}

/** A comment on a work item, as the Comments of the REST API list them. */
interface AzureComment {
  id?: number
  commentId?: number
  text: string
  format?: string
  createdBy?: AzureIdentity | null
  createdDate: string
  isDeleted?: boolean
}

const when = (time: unknown): number => (typeof time === 'string' ? Date.parse(time) : 0)
const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const identity = (value: unknown): AzureIdentity | null => (value && typeof value === 'object' ? (value as AzureIdentity) : null)
const nameOf = (value: unknown): string => identity(value)?.displayName ?? 'unknown'
/** A branch as it is named on a ref: `refs/heads/dev` is `dev`. */
const branch = (ref: string): string => ref.replace(/^refs\/heads\//, '')

/** How the review of a pull request stands, by the votes of its reviewers: 10 approved, 5 with suggestions, 0 not yet, -5 waiting on its author, -10 rejected. */
function decision(reviewers: AzureIdentity[]): PullRequest['reviewDecision'] {
  const votes = reviewers.map((reviewer) => reviewer.vote ?? 0)
  if (votes.some((vote) => vote === -10)) return 'CHANGES_REQUESTED'
  if (votes.length > 0 && votes.every((vote) => vote === 10)) return 'APPROVED'
  return votes.some((vote) => vote <= 0) ? 'REVIEW_REQUIRED' : ''
}

/** A pull request as the app shows one. `me` is the signed-in user, as the service names them. */
export function toPullRequest(request: AzurePullRequest, repo: AzureRepo, me: string): PullRequest {
  const reviewers = request.reviewers ?? []
  const mergeable = request.mergeStatus === 'succeeded' ? 'MERGEABLE' : request.mergeStatus === 'conflicts' ? 'CONFLICTING' : 'UNKNOWN'
  const authorId = request.createdBy?.id
  const authorNameLower = nameOf(request.createdBy).toLowerCase()
  const labels = (request.labels ?? []).map((label) => label?.name?.trim() ?? '').filter(Boolean)
  const collaboratorsMap = new Map<string, PullRequestCollaborator>()
  for (const reviewer of reviewers) {
    if (authorId && reviewer.id === authorId) continue
    const login = reviewer.displayName?.trim()
    if (!login || (!authorId && login.toLowerCase() === authorNameLower)) continue
    const key = reviewer.id || login.toLowerCase()
    const avatarUrl = reviewer.imageUrl?.trim() ?? ''
    const existing = collaboratorsMap.get(key)
    if (!existing) collaboratorsMap.set(key, { login, avatarUrl })
    else if (!existing.avatarUrl && avatarUrl) existing.avatarUrl = avatarUrl
  }
  return {
    number: request.pullRequestId,
    title: request.title ?? '',
    body: text(request.description),
    state: request.status === 'active' ? 'open' : request.status === 'completed' ? 'merged' : 'closed',
    draft: request.isDraft === true,
    author: nameOf(request.createdBy),
    authorAvatarUrl: request.createdBy?.imageUrl ?? '',
    // The repository as the Launchpad knows it, by its project and its name.
    head: { label: branch(request.sourceRefName ?? ''), ref: branch(request.sourceRefName ?? ''), sha: request.lastMergeSourceCommit?.commitId ?? '', repo: `${repo.project}/${repo.repository}` },
    base: { label: branch(request.targetRefName ?? ''), ref: branch(request.targetRefName ?? ''), sha: '', repo: `${repo.project}/${repo.repository}` },
    url: azurePullRequestPage(repo, request.pullRequestId),
    createdAt: when(request.creationDate),
    // A pull request says when it was made and when it was closed, not when it last changed.
    updatedAt: when(request.closedDate) || when(request.creationDate),
    isAuthor: request.createdBy?.id === me,
    // Waiting on the signed-in user: asked to review, and not yet voted.
    isReviewer: reviewers.some((reviewer) => reviewer.id === me && (reviewer.vote ?? 0) === 0),
    reviewDecision: decision(reviewers),
    mergeable,
    // Policies are not part of a pull request's own answer, so nothing is known of its checks.
    checks: 'NONE',
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    ...(labels.length > 0 ? { labels } : {}),
    ...(collaboratorsMap.size > 0 ? { collaborators: [...collaboratorsMap.values()] } : {}),
    hasReviewers: reviewers.length > 0,
  }
}

/** The work item's field of that name, as the service keeps them: by a name of its own, `System.Title` and the like. */
const field = (item: AzureWorkItem, name: string): unknown => item.fields?.[name]

/** A work item as the app shows an issue. */
export function toIssue(item: AzureWorkItem, repo: AzureRepo): Issue {
  const state = text(field(item, 'System.State'))
  const closed = isWorkItemClosed(state)
  // Assigned to one person at most.
  const assignee = identity(field(item, 'System.AssignedTo'))?.displayName
  return {
    number: item.id,
    title: text(field(item, 'System.Title')),
    state: closed ? 'closed' : 'open',
    stateReason: closed ? (state === 'Removed' ? 'not planned' : 'completed') : null,
    author: nameOf(field(item, 'System.CreatedBy')),
    authorAvatarUrl: '',
    url: azureWorkItemPage(repo, item.id),
    createdAt: when(field(item, 'System.CreatedDate')),
    updatedAt: when(field(item, 'System.ChangedDate')),
    // Tags are kept in one field, separated by semicolons.
    labels: text(field(item, 'System.Tags'))
      .split(';')
      .map((label) => label.trim())
      .filter(Boolean),
    assignees: assignee ? [assignee] : [],
  }
}

/** The comments made on a work item, as the Comments of the REST API list them; deleted ones are left out. */
function commentsOf(listed: unknown, page: string): IssueComment[] {
  const comments = Array.isArray(listed) ? listed : ((listed as { comments?: unknown } | null)?.comments ?? [])
  if (!Array.isArray(comments)) return []
  return comments
    .filter((comment: AzureComment) => !comment.isDeleted && typeof comment.text === 'string')
    .map((comment: AzureComment) => ({
      author: nameOf(comment.createdBy),
      createdAt: when(comment.createdDate),
      // A comment is Markdown; one kept as HTML, from before, is read as that.
      body: comment.format === 'html' ? htmlToMarkdown(comment.text) : comment.text,
      url: `${page}#discussionComment_${comment.commentId ?? comment.id ?? ''}`,
    }))
}

/** The comments of a work item from what the tool answered, for a page that links to each. */
export function parseWorkItemComments(json: string, page: string): IssueComment[] {
  let listed: unknown
  try {
    listed = JSON.parse(json)
  } catch {
    return []
  }
  return commentsOf(listed, page)
}

/** A state as the service tells of a work item type: its name, and the category it is in. */
export interface AzureState {
  name: string
  category: string
}

/** The states a work item type allows, from what the service says of the type: a `states` list, each named and in a category. Pure. */
export function statesOf(type: unknown): AzureState[] {
  const states = (type as { states?: unknown } | null)?.states
  return Array.isArray(states)
    ? states.filter((state) => typeof state?.name === 'string').map((state) => ({ name: state.name, category: typeof state.category === 'string' ? state.category : '' }))
    : []
}

/**
 * The states a work item may be moved to from the one it is in: those its type
 * leads to from there, where it says which do; otherwise every other one of
 * its type. Pure.
 */
export function statesToMoveTo(type: unknown, states: AzureState[], current: string): string[] {
  const leads = (type as { transitions?: Record<string, { to?: unknown }[] | null> } | null)?.transitions?.[current]
  const names = Array.isArray(leads) ? leads.map((lead) => lead?.to) : states.map((state) => state.name)
  return names.filter((name): name is string => typeof name === 'string' && name !== current)
}

/** Whether a state is one in which a work item is over: by the category the service puts it in, where that is known; by its name otherwise. */
const over = (state: string, states: AzureState[]): boolean => (states.length > 0 ? states.some((known) => known.name === state && known.category === 'Completed') : isWorkItemClosed(state))

/** A work item with what it says and what was said about it, for `me`. Its description is HTML, read as Markdown. */
export function toIssueDetails(item: AzureWorkItem, comments: unknown, repo: AzureRepo, me: string, states: AzureState[] = [], type: unknown = null): IssueDetails {
  const current = text(field(item, 'System.State'))
  return {
    ...toIssue(item, repo),
    state: over(current, states) ? 'closed' : 'open',
    stateReason: over(current, states) ? 'completed' : null,
    body: htmlToMarkdown(text(field(item, 'System.Description'))),
    comments: commentsOf(comments, azureWorkItemPage(repo, item.id)),
    isAuthor: identity(field(item, 'System.CreatedBy'))?.id === me,
    isAssignee: identity(field(item, 'System.AssignedTo'))?.id === me,
    ...(states.length > 0 ? { states: statesToMoveTo(type, states, current) } : {}),
  }
}

/** Who is signed in, from what the service says of the connection. Nobody, where it says nobody does. Pure. */
export function parseSignedIn(json: string): { id: string; name: string } | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return null
  }
  const user = (parsed as { authenticatedUser?: { id?: unknown; providerDisplayName?: unknown } } | null)?.authenticatedUser
  // "Anonymous" is what it says of a public project read by nobody in particular.
  if (!user || typeof user.id !== 'string' || !user.id || user.providerDisplayName === 'Anonymous') return null
  return { id: user.id, name: text(user.providerDisplayName) }
}

/** Why `az` could not do as asked, from what it wrote and how it ended. */
export function azureFailure(written: string): string {
  written = written.trim()
  if (/run the login command|az devops login|AZURE_DEVOPS_EXT_PAT/i.test(written)) return 'Sign in to Azure DevOps: run "az devops login" in a terminal.'
  if (/misspelled or not recognized|is not in the 'az' command group|az extension add/i.test(written))
    return 'Add the Azure DevOps extension to the Azure CLI: run "az extension add --name azure-devops" in a terminal.'
  return written.split('\n')[0]?.trim() || 'az failed.'
}

/** Path of the `az` executable, resolved on first use. */
let cli: string | null = null

/** Run `az` once. Its warnings go to its stderr as well, as when an option is marked old: only a failure counts. */
function runAz(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // It is a slow tool to start: given longer than the others.
    const startedAt = Date.now()
    execFile(cli!, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120_000, windowsHide: true }, (error, stdout, stderr) => {
      logProcess('azure', cli!, args, { startedAt, error, stdout, stderr })
      if (error) reject(new Error(azureFailure(stderr || stdout)))
      else resolve({ stdout, stderr })
    }).stdin?.end()
  })
}

/** Run `az`, found first. */
async function az(args: string[]): Promise<{ stdout: string; stderr: string }> {
  cli ??= await findExecutable('az')
  if (!cli) throw new Error('The Azure CLI (az) is not installed. Install it from aka.ms/azure-cli, then run "az devops login".')
  return runAz(args)
}

const signedIn = new Map<string, { me: { id: string; name: string }; at: number }>()

/** Who the tool is signed in to an organization as, asked of the service once in a while. */
async function meOf(organization: string): Promise<{ id: string; name: string }> {
  const cached = signedIn.get(organization)
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.me
  const me = parseSignedIn((await az(['devops', 'invoke', '--org', organization, '--area', 'location', '--resource', 'connectionData', '--api-version', '7.1-preview.1', '--output', 'json'])).stdout)
  if (!me) throw new Error('Azure DevOps did not say who is signed in.')
  signedIn.set(organization, { me, at: Date.now() })
  return me
}

/** The Azure DevOps repository a local repository is on, from its default remote; null where it is on none. */
async function repoOf(repoPath: string): Promise<AzureRepo | null> {
  const repo = await core.openRepo(repoPath)
  if (!repo) return null
  const remotes = await core.listRemotes(repo)
  const url = (remotes.find((remote) => remote.isDefault) ?? remotes[0])?.fetchUrl
  return url ? azureRepo(url) : null
}

async function connect(repoPath: string): Promise<ForgeConnection & { repo: AzureRepo | null }> {
  const repo = await repoOf(repoPath)
  if (!repo) return { ready: false, reason: 'Available for repositories on Azure DevOps.', slug: null, login: '', repo: null }
  const connection = { slug: azureSlug(repo), repo }
  if (!(await findExecutable('az'))) {
    return { ...connection, ready: false, login: '', reason: 'Install the Azure CLI (az) and its Azure DevOps extension, then run "az devops login".' }
  }
  // Asked who is signed in. Where nobody is, the tool says so itself, and that is the reason.
  const me = await meOf(repo.organization).then(
    (signedIn) => signedIn,
    (error: Error) => ({ error }),
  )
  if ('error' in me) return { ...connection, ready: false, login: '', reason: me.error.message }
  return { ...connection, ready: true, login: me.name, reason: '' }
}

const parse = (output: string): unknown => JSON.parse(output.replace(/^\uFEFF/, ''))

export function createAzureApi(): AzureApi {
  /** The repository on the service and the user signed in there, or why not. */
  const connected = async (repoPath: string): Promise<{ repo: AzureRepo; me: string }> => {
    const connection = await connect(repoPath)
    if (!connection.repo) throw new Error('This repository is not hosted on Azure DevOps.')
    if (!connection.ready) throw new Error(connection.reason)
    return { repo: connection.repo, me: (await meOf(connection.repo.organization)).id }
  }
  const view = async (repoPath: string, number: number): Promise<IssueDetails> => {
    if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of a work item.`)
    const { repo, me } = await connected(repoPath)
    const item = parse((await az(['boards', 'work-item', 'show', '--id', String(number), '--org', repo.organization, '--output', 'json'])).stdout) as AzureWorkItem
    // Its comments have no command of their own: the REST resource is asked for as it is. Failing there is said so, as the work item still reads.
    const comments = await az([
      'devops',
      'invoke',
      '--org',
      repo.organization,
      '--area',
      'wit',
      '--resource',
      'comments',
      '--route-parameters',
      `project=${repo.project}`,
      `workItemId=${number}`,
      '--query-parameters',
      'order=asc',
      '$top=200',
      '--api-version',
      '7.2-preview.4',
      '--output',
      'json',
    ]).then(
      (output) => ({ listed: parse(output.stdout), failure: '' }),
      (error: Error) => ({ listed: [], failure: error.message }),
    )
    // The states its type allows, as the service tells of them, for where it may be moved to; not had, it is simply not offered.
    const type = await az([
      'devops',
      'invoke',
      '--org',
      repo.organization,
      '--area',
      'wit',
      '--resource',
      'workitemtypes',
      '--route-parameters',
      `project=${repo.project}`,
      `type=${text(field(item, 'System.WorkItemType'))}`,
      '--api-version',
      '7.1',
      '--output',
      'json',
    ]).then(
      (output) => parse(output.stdout) as unknown,
      () => null,
    )
    const details = toIssueDetails(item, comments.listed, repo, me, type ? statesOf(type) : [], type)
    return comments.failure ? { ...details, commentsUnavailable: comments.failure } : details
  }

  return {
    async connection(repoPath) {
      const { repo: _repo, ...connection } = await connect(repoPath)
      return connection
    },

    async listPullRequests(repoPath, query: AzurePullRequestQuery) {
      const { repo, me } = await connected(repoPath)
      const listed = (parse((await az(pullRequestListArgs(repo, query))).stdout) as AzurePullRequest[]) ?? []
      // The tool is not asked for words: they are looked for in titles, as the search of the web list is.
      const words = query.text.toLowerCase().split(/\s+/).filter(Boolean)
      return listed.filter((request) => words.every((word) => request.title?.toLowerCase().includes(word))).map((request) => toPullRequest(request, repo, me))
    },

    async createPullRequest(repoPath, input) {
      const { repo, me } = await connected(repoPath)
      const request = parse(
        (
          await az([
            'repos',
            'pr',
            'create',
            '--org',
            repo.organization,
            '--project',
            repo.project,
            '--repository',
            repo.repository,
            '--source-branch',
            input.head,
            '--target-branch',
            input.base,
            '--title',
            input.title,
            '--description',
            input.body,
            ...(input.draft ? ['--draft'] : []),
            '--output',
            'json',
          ])
        ).stdout,
      ) as AzurePullRequest
      return toPullRequest(request, repo, me)
    },

    async listIssues(repoPath, query: AzureIssueQuery) {
      const { repo } = await connected(repoPath)
      const listed = (parse((await az(['boards', 'query', '--wiql', workItemQuery(query, repo.project), '--org', repo.organization, '--project', repo.project, '--output', 'json'])).stdout) as AzureWorkItem[]) ?? []
      return listed.map((item) => toIssue(item, repo))
    },

    viewIssue: view,

    async createIssue(repoPath, input) {
      const { repo, me } = await connected(repoPath)
      // A work item is of a type, and each process of Azure Boards has a Task.
      const item = parse(
        (await az(['boards', 'work-item', 'create', '--type', 'Task', '--title', input.title, '--description', input.body, '--org', repo.organization, '--project', repo.project, '--output', 'json'])).stdout,
      ) as AzureWorkItem
      return toIssueDetails(item, [], repo, me)
    },

    async commentOnIssue(repoPath, number, body) {
      const { repo } = await connected(repoPath)
      await az(['boards', 'work-item', 'update', '--id', String(number), '--discussion', body, '--org', repo.organization, '--output', 'none'])
      return view(repoPath, number)
    },

    async moveWorkItem(repoPath, number, state) {
      const { repo } = await connected(repoPath)
      if (!state.trim()) throw new Error('Name the state to move the work item to.')
      await az(['boards', 'work-item', 'update', '--id', String(number), '--state', state, '--org', repo.organization, '--output', 'none'])
      return view(repoPath, number)
    },

    /** The active pull requests of several repositories, for the Launchpad. */
    async listPullRequestsAcross(repoPaths) {
      return gathered(repoPaths, async (repoPath) => {
        const { repo, me } = await connected(repoPath)
        return ((parse((await az(pullRequestListArgs(repo, { status: 'active', args: [], text: '' }))).stdout) as AzurePullRequest[]) ?? []).map((request) => toPullRequest(request, repo, me))
      })
    },

    /** The work items assigned to the signed-in user across several repositories, for the Launchpad. */
    async listIssuesAcross(repoPaths) {
      return gathered(repoPaths, async (repoPath) => {
        const { repo } = await connected(repoPath)
        const found = parse((await az(['boards', 'query', '--wiql', workItemQuery({ filter: '', mine: true }, repo.project), '--org', repo.organization, '--project', repo.project, '--output', 'json'])).stdout) as AzureWorkItem[]
        return (found ?? []).map((item) => toIssue(item, repo))
      })
    },
  }
}
