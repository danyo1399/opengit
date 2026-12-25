/**
 * GitHub integration, for each host one of two ways: with the token of an
 * account signed in to in Preferences, through GitHub's API (see
 * `githubClient.ts`); or, where there is none, through the user's own `gh`
 * CLI, which brings its own login. Both are read in the shape `gh` prints.
 */
import { execFile } from 'node:child_process'
import { recordActivityError } from './activity'
import { logProcess } from './log'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as core from '@opengit/core/git'
import type { GitHubApi } from '../shared/api'
import type { CreateIssueInput, CreatePullRequestInput, GitHubAccount, GitHubAccounts, GitHubConnection, GitHubHost, GitHubIssueFilter, GitHubOwner, GitHubRepository, Issue, IssueComment, IssueCreateProgress, IssueDetails, PullRequest, PullRequestCollaborator, PullRequestDetails, WorkflowJob, WorkflowRun, WorkflowRunDetails, WorkflowStep } from '../shared/types'
import {
  MAX_ISSUE_IMAGES,
  defaultIssueImageAlt,
  detectIssueImageMimeType,
  sanitizeIssueImageFilename,
  uniqueIssueImageFilename,
  validateIssueImage,
} from '../shared/issueImages'
import { pooled } from './concurrency'
import { findExecutable } from './tooling'
import { githubPage, githubSlug, hostOf, isEnterpriseHost, setGitHubHosts, type IssueState } from '../shared/github'
import { normalizeGitHubFilterRepoKey } from '../shared/githubIssueFilters'
import * as client from './githubClient'
import { setGitCredentialSource, withdrawGitCredential } from './gitCredentials'
import type { GitHubAccountStore, StoredGitHubAccount } from './githubAccounts'
import type { GitHubIssueFilterStore } from './githubIssueFilters'

/**
 * How many pull requests are listed per repository. GitHub's API answers 502
 * to a heavier request: 100 results with every field, or any list with bodies.
 */
const PR_PAGE = 50

/**
 * Fields of a pull request that opengit reads. Bodies are left out of lists.
 */
const PR_FIELDS = [
  'number',
  'title',
  'state',
  'isDraft',
  'author',
  'headRefName',
  'headRefOid',
  'headRepository',
  'headRepositoryOwner',
  'isCrossRepository',
  'baseRefName',
  'reviewDecision',
  'mergeable',
  'statusCheckRollup',
  'additions',
  'deletions',
  'changedFiles',
  'createdAt',
  'updatedAt',
  'url',
  'labels',
  'milestone',
  'assignees',
  'reviewRequests',
  'latestReviews',
].join(',')

/** What a single pull request is read with: the list fields plus the body. */
const PR_VIEW_FIELDS = `body,${PR_FIELDS}`

/** Fields of `gh run list --json` that opengit reads. */
const RUN_FIELDS = 'databaseId,number,attempt,workflowName,displayTitle,status,conclusion,event,headBranch,headSha,startedAt,createdAt,updatedAt,url'

/** How many workflow runs are listed. */
const RUN_LIMIT = 30

/** The arguments that list a repository's recent runs of GitHub Actions workflows, for one branch when one is given. */
export function workflowRunListArgs(slug: string, branch?: string): string[] {
  return ['run', 'list', '--repo', slug, '--limit', String(RUN_LIMIT), '--json', RUN_FIELDS, ...(branch ? ['--branch', branch] : [])]
}

/** The outcome of a finished run, job, or step as the interface names it; `other` for the rest. */
function conclusionOf(value: unknown): WorkflowRun['conclusion'] {
  return value === 'success' || value === 'failure' || value === 'cancelled' || value === 'skipped' || value === 'neutral' || value === 'timed_out'
    ? value
    : 'other'
}

/** Normalize the execution status of a run, job, or step. */
function runStatusOf(value: unknown): WorkflowRun['status'] {
  return value === 'completed' ? 'completed' : value === 'in_progress' ? 'in_progress' : 'queued'
}

/**
 * Read the JSON of `gh run list`. A run without an identifier or an address
 * is left out: there would be nothing to show of it, or to open. A run that
 * has not finished has no outcome, whatever a field says.
 */
export function parseWorkflowRuns(json: string): WorkflowRun[] {
  return readWorkflowRuns(JSON.parse(json) as Array<Record<string, unknown>>)
}

/** The same from what is already read: the API's runs, put in the shape `gh` prints. */
export function readWorkflowRuns(listed: readonly Record<string, unknown>[]): WorkflowRun[] {
  const runs: WorkflowRun[] = []
  for (const run of listed) {
    if (typeof run.databaseId !== 'number' || typeof run.url !== 'string') continue
    const status = runStatusOf(run.status)
    const text = (value: unknown): string => (typeof value === 'string' ? value : '')
    const actor =
      typeof run.actor === 'string'
        ? run.actor
        : typeof (run.actor as { login?: unknown } | null)?.login === 'string'
          ? String((run.actor as { login: string }).login)
          : ''
    runs.push({
      id: run.databaseId,
      runNumber: typeof run.number === 'number' && Number.isFinite(run.number) ? run.number : 0,
      attempt: typeof run.attempt === 'number' && Number.isFinite(run.attempt) && run.attempt > 0 ? run.attempt : 1,
      name: text(run.workflowName),
      title: text(run.displayTitle),
      status,
      conclusion: status === 'completed' ? conclusionOf(run.conclusion) : null,
      event: text(run.event),
      branch: text(run.headBranch),
      sha: text(run.headSha),
      actor,
      actorAvatarUrl: text(run.actorAvatarUrl),
      startedAt: Date.parse(text(run.startedAt)) || 0,
      createdAt: Date.parse(text(run.createdAt)) || 0,
      updatedAt: Date.parse(text(run.updatedAt)) || 0,
      url: run.url,
    })
  }
  return runs
}

/** Parse workflow jobs and their steps from GitHub's REST `/actions/runs/{id}/jobs` payload. Pure. */
export function readWorkflowJobs(listed: readonly client.RestJob[]): WorkflowJob[] {
  const text = (value: unknown): string => (typeof value === 'string' ? value : '')
  const time = (value: unknown): number => Date.parse(text(value)) || 0
  const jobs: WorkflowJob[] = []
  for (const job of listed) {
    if (typeof job.id !== 'number') continue
    const status = runStatusOf(job.status)
    const steps: WorkflowStep[] = (Array.isArray(job.steps) ? job.steps : [])
      .map((step, index) => {
        const stepStatus = runStatusOf(step.status)
        return {
          name: text(step.name) || `Step ${index + 1}`,
          number: typeof step.number === 'number' && Number.isFinite(step.number) ? step.number : index + 1,
          status: stepStatus,
          conclusion: stepStatus === 'completed' ? conclusionOf(step.conclusion) : null,
          startedAt: time(step.started_at),
          completedAt: time(step.completed_at),
        }
      })
      .sort((a, b) => a.number - b.number)
    jobs.push({
      id: job.id,
      name: text(job.name) || `Job #${job.id}`,
      status,
      conclusion: status === 'completed' ? conclusionOf(job.conclusion) : null,
      startedAt: time(job.started_at),
      completedAt: time(job.completed_at),
      runnerName: text(job.runner_name),
      url: text(job.html_url),
      steps,
    })
  }
  return jobs
}

/** Combine a workflow run and its jobs from the REST API into `WorkflowRunDetails`. Pure. */
export function toWorkflowRunDetails(run: client.RestRun, jobs: readonly client.RestJob[]): WorkflowRunDetails {
  const parsed = readWorkflowRuns([client.toGhRun(run)])[0]
  if (!parsed) throw new Error('GitHub returned an invalid workflow run.')
  return { ...parsed, jobs: readWorkflowJobs(jobs) }
}

/** Fields of `gh issue list --json` that opengit reads. Bodies and comments are left out of lists, as they are asked for one issue at a time. */
const ISSUE_FIELDS = 'number,title,state,stateReason,author,url,createdAt,updatedAt,labels,assignees'

/** What a single issue is read with: the list fields, and what it says and what was said about it. */
const ISSUE_VIEW_FIELDS = `body,comments,${ISSUE_FIELDS}`

/** How many issues are listed. */
const ISSUE_LIMIT = 50

/** The arguments that list a repository's issues: those of `query.state`, only the signed-in user's own when `mine`, and the search handed on as typed. */
export function issueListArgs(slug: string, query: { state: IssueState; search: string; mine: boolean }): string[] {
  return [
    'issue',
    'list',
    '--repo',
    slug,
    `--state=${query.state}`,
    '--limit',
    String(ISSUE_LIMIT),
    ...(query.mine ? ['--assignee', '@me'] : []),
    ...(query.search ? ['--search', query.search] : []),
    '--json',
    ISSUE_FIELDS,
  ]
}

/**
 * The arguments that list the signed-in user's repositories on `host` through
 * `gh api`, as the REST API is asked with a token: one repository a line, as
 * compact JSON, for every page.
 */
export function repositoryListArgs(host: string): string[] {
  return [
    'api',
    '--paginate',
    ...(host === 'github.com' ? [] : ['--hostname', host]),
    'user/repos?affiliation=owner,collaborator,organization_member&sort=pushed&direction=desc&per_page=100',
    '--jq',
    '.[] | tojson',
  ]
}

/** Read what `repositoryListArgs` prints: a repository a line. A line that is not one is left out. Pure. */
export function parseRepositoryLines(output: string): GitHubRepository[] {
  const repositories: GitHubRepository[] = []
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    try {
      const read = client.toRepository(JSON.parse(line) as client.RestRepository)
      if (read) repositories.push(read)
    } catch {
      // Not JSON: nothing to list from it.
    }
  }
  return repositories
}

/** Shape of the JSON `gh` returns for a pull request; only the parts that are read. */
export interface GhPullRequest {
  number: number
  title: string
  body: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  isDraft: boolean
  author: { login: string; name?: string; avatarUrl?: string } | null
  headRefName: string
  headRefOid: string
  headRepository: { name: string } | null
  headRepositoryOwner: { login: string } | null
  isCrossRepository: boolean
  baseRefName: string
  reviewDecision: string
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  statusCheckRollup: { __typename?: string; conclusion?: string | null; state?: string | null; status?: string | null }[] | null
  additions: number
  deletions: number
  changedFiles: number
  createdAt: string
  updatedAt: string
  url: string
  labels?: ({ name?: string; color?: string } | null)[] | null
  milestone?: { title?: string } | null
  assignees?: ({ login?: string; avatarUrl?: string } | null)[] | null
  reviewRequests?: ({ __typename?: string; login?: string; name?: string; avatarUrl?: string } | null)[] | null
  latestReviews?: ({ author?: { login?: string; avatarUrl?: string } | null; state?: string } | null)[] | null
}

/** Shape of the JSON `gh` returns for an issue; only the parts that are read. `body` and `comments` come with one issue, not with a list. */
export interface GhIssue {
  number: number
  title: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  /** `REOPENED`, `NOT_PLANNED` or `COMPLETED` for a closed issue; empty for an open one. */
  stateReason?: string
  author: { login: string; name?: string; avatarUrl?: string } | null
  url: string
  createdAt: string
  updatedAt: string
  labels: { name: string; color?: string }[]
  assignees: { login: string; avatarUrl?: string }[]
  commentCount?: number
  reactionCount?: number
  body?: string
  comments?: { author: { login: string } | null; body: string; createdAt: string; url: string; isMinimized?: boolean }[] | null
}

function toIssue(issue: GhIssue): Issue {
  const labelColors: Record<string, string> = {}
  const labels: string[] = []
  for (const label of issue.labels ?? []) {
    if (!label?.name) continue
    labels.push(label.name)
    const cleanColor = typeof label.color === 'string' ? label.color.trim().replace(/^#/, '') : ''
    if (/^[0-9a-fA-F]{6}$/.test(cleanColor)) labelColors[label.name] = cleanColor.toLowerCase()
  }
  const assigneeAvatars: Record<string, string> = {}
  const assignees: string[] = []
  for (const assignee of issue.assignees ?? []) {
    if (!assignee?.login) continue
    assignees.push(assignee.login)
    if (typeof assignee.avatarUrl === 'string' && assignee.avatarUrl) assigneeAvatars[assignee.login] = assignee.avatarUrl
  }
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state === 'OPEN' ? 'open' : 'closed',
    stateReason: !issue.stateReason || issue.stateReason === 'REOPENED' ? null : issue.stateReason === 'NOT_PLANNED' ? 'not planned' : 'completed',
    author: issue.author?.login ?? 'unknown',
    authorAvatarUrl: issue.author?.avatarUrl ?? '',
    url: issue.url,
    createdAt: Date.parse(issue.createdAt),
    updatedAt: Date.parse(issue.updatedAt),
    labels,
    ...(Object.keys(labelColors).length > 0 ? { labelColors } : {}),
    assignees,
    ...(Object.keys(assigneeAvatars).length > 0 ? { assigneeAvatars } : {}),
    ...(typeof issue.commentCount === 'number' ? { commentCount: issue.commentCount } : {}),
    ...(typeof issue.reactionCount === 'number' ? { reactionCount: issue.reactionCount } : {}),
  }
}

/**
 * An issue as read on its own, for `login`: who takes part in it, and what
 * was said about it. Pure, so that the reading of what GitHub answers can be
 * checked on its own. Comments hidden on GitHub are left out, as they are there.
 */
export function toIssueDetails(issue: GhIssue, login: string): IssueDetails {
  const comments: IssueComment[] = (issue.comments ?? [])
    .filter((comment) => !comment.isMinimized && typeof comment.body === 'string')
    .map((comment) => ({
      author: comment.author?.login ?? 'unknown',
      createdAt: Date.parse(comment.createdAt),
      body: comment.body,
      url: comment.url,
    }))
  return {
    ...toIssue(issue),
    body: issue.body ?? '',
    comments,
    isAuthor: issue.author?.login === login,
    isAssignee: issue.assignees?.some((assignee) => assignee.login === login) ?? false,
  }
}

/** Read one issue with its text. `number` is checked before it is put on a command line. */
async function viewForSlug(slug: string, number: number): Promise<IssueDetails> {
  if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of an issue.`)
  const host = hostOf(slug)
  const credential = await credentialFor(host)
  const [issue, login] = await Promise.all([
    credential
      ? client.viewIssue(credential, slug, number)
      : gh(['issue', 'view', String(number), '--repo', slug, '--json', ISSUE_VIEW_FIELDS]).then((text) => JSON.parse(text) as GhIssue),
    loginName(host),
  ])
  if (
    !credential &&
    (client.hasGitHubAttachmentUrl(issue.body ?? '') || (issue.comments ?? []).some((comment) => client.hasGitHubAttachmentUrl(comment.body)))
  ) {
    const html = await client.viewIssueBodyHtml(ghRequester(host), slug, number).catch(() => null)
    if (html) {
      if (typeof issue.body === 'string') {
        issue.body = client.resolveGitHubAttachmentUrls(issue.body, html.bodyHTML)
      }
      if (Array.isArray(issue.comments)) {
        const byUrl = new Map(html.comments.filter((item) => item.url).map((item) => [item.url, item.bodyHTML]))
        issue.comments = issue.comments.map((comment, index) => {
          const commentHtml = (comment.url ? byUrl.get(comment.url) : undefined) ?? html.comments[index]?.bodyHTML
          return commentHtml ? { ...comment, body: client.resolveGitHubAttachmentUrls(comment.body, commentHtml) } : comment
        })
      }
    }
  }
  return toIssueDetails(issue, login ?? '')
}

/** The accounts signed in to in Preferences; none until the app gives its store. */
let accountsOf: () => Promise<StoredGitHubAccount[]> = async () => []
let accountStore: GitHubAccountStore | null = null

/** Refresh expiring OAuth tokens this long before their recorded expiry. */
const REFRESH_MARGIN_MS = 5 * 60_000
const MAX_REFRESH_DELAY_MS = 24 * 60 * 60_000
const TRANSIENT_RETRY_DELAY_MS = 60_000

/**
 * Tokens GitHub has refused (answered 401 to, and could not be refreshed), each as its host and itself.
 * OAuth apps with expiring tokens issue 8-hour access tokens paired with a rotating refresh token;
 * those are refreshed automatically before expiry or on 401, and only permanently rejected tokens
 * (revoked, or whose refresh token expired/was rejected) are set aside.
 * A refused token is set aside until a sign-in brings another: its account stays in Preferences,
 * marked, and meanwhile requests and git go as where no account is signed in, through `gh` and
 * the user's own git credentials.
 */
const refused = new Set<string>()
const refusedKey = (host: string, token: string): string => `${host}\n${token}`
const isRefused = (account: { host: string; token: string }): boolean => refused.has(refusedKey(account.host, account.token))

/** Public account shape exposed to the renderer; never carries tokens or expiry metadata. */
function publicAccount(stored: StoredGitHubAccount): GitHubAccount {
  return {
    host: stored.host,
    login: stored.login,
    method: stored.method,
    encrypted: stored.encrypted,
    scopes: stored.scopes,
    ...(isRefused(stored) ? { refused: true } : {}),
  }
}

/** True when `account` has a refresh token and its access token is expired or within the refresh margin. */
function needsRefresh(account: StoredGitHubAccount, now = Date.now()): boolean {
  return Boolean(account.refreshToken && account.expiresAt !== undefined && account.expiresAt - now <= REFRESH_MARGIN_MS)
}

/** The accounts signed in to in Preferences whose tokens GitHub still takes. */
async function usableAccounts(): Promise<StoredGitHubAccount[]> {
  return (await accountsOf()).filter((account) => !isRefused(account))
}

/** Set aside a token GitHub refused, so that nothing asks with it again. */
function refuse(credential: client.Credential): void {
  const key = refusedKey(credential.host, credential.token)
  if (refused.has(key)) return
  refused.add(key)
  withdrawGitCredential(credential.token)
  hostCache = null
  loginCache.delete(credential.host)
}
client.onTokenRefused(refuse)

type RefreshOutcome =
  | { status: 'refreshed'; account: StoredGitHubAccount }
  | { status: 'none' }
  | { status: 'refused' }
  | { status: 'transient' }

/** Per-host in-flight refresh promises so concurrent 401s never spend a rotating refresh token twice. */
const refreshing = new Map<string, Promise<RefreshOutcome>>()

async function refreshAccountOnce(host: string, failedToken?: string): Promise<RefreshOutcome> {
  const account = (await accountsOf()).find((item) => item.host === host)
  if (!account || !account.refreshToken) return { status: 'none' }
  // Another caller already rotated the token since `failedToken` was issued.
  if (failedToken !== undefined && account.token !== failedToken) {
    refused.delete(refusedKey(host, account.token))
    return { status: 'refreshed', account }
  }
  const clientId = client.oauthClientId()
  if (!accountStore || !clientId) return { status: 'none' }
  const started = Date.now()
  try {
    const grant = await client.refreshOAuthToken(clientId, account.refreshToken)
    const saved = await accountStore.save({
      host: account.host,
      login: account.login,
      method: account.method,
      scopes: account.scopes,
      token: grant.token,
      refreshToken: grant.refreshToken ?? account.refreshToken,
      expiresAt: grant.expiresAt,
      refreshExpiresAt: grant.refreshExpiresAt,
    })
    refused.delete(refusedKey(host, account.token))
    refused.delete(refusedKey(host, grant.token))
    await applyStoredCredentials(await accountsOf())
    return { status: 'refreshed', account: saved }
  } catch (error) {
    recordActivityError({ label: 'GitHub: Refresh token', detail: host, durationMs: Date.now() - started, error })
    if (error instanceof client.GitHubRequestError && error.status === 401) {
      refuse({ host: account.host, token: account.token })
      return { status: 'refused' }
    }
    return { status: 'transient' }
  }
}

/** Deduplicate OAuth token refreshes per host across concurrent API calls, timers, and startup checks. */
function refreshAccount(host: string, failedToken?: string): Promise<RefreshOutcome> {
  const existing = refreshing.get(host)
  if (existing) return existing
  const promise = refreshAccountOnce(host, failedToken).finally(() => {
    if (refreshing.get(host) === promise) refreshing.delete(host)
  })
  refreshing.set(host, promise)
  return promise
}

client.onTokenExpired(async (credential) => {
  const outcome = await refreshAccount(credential.host, credential.token)
  if (outcome.status === 'refreshed') {
    return {
      host: outcome.account.host,
      token: outcome.account.token,
      login: outcome.account.login,
      method: outcome.account.method,
    }
  }
  if (outcome.status === 'transient') throw new Error('Could not reach GitHub to refresh the token.')
  return null
})

let refreshTimer: ReturnType<typeof setTimeout> | null = null

/** Cancel any scheduled background OAuth token refresh. */
export function stopTokenRefreshTimer(): void {
  if (refreshTimer) {
    clearTimeout(refreshTimer)
    refreshTimer = null
  }
}

async function refreshDueAccounts(): Promise<void> {
  refreshTimer = null
  const accounts = await usableAccounts()
  let hadTransient = false
  for (const account of accounts) {
    if (!needsRefresh(account)) continue
    const outcome = await refreshAccount(account.host, account.token)
    if (outcome.status === 'transient') hadTransient = true
  }
  if (hadTransient && accountStore && !refreshTimer) {
    refreshTimer = setTimeout(() => {
      void refreshDueAccounts()
    }, TRANSIENT_RETRY_DELAY_MS)
    refreshTimer.unref?.()
  }
}

/** Schedule a background refresh shortly before the earliest expiring stored OAuth token. */
function scheduleTokenRefresh(accounts: readonly StoredGitHubAccount[]): void {
  stopTokenRefreshTimer()
  if (!accountStore) return
  let earliest = Number.POSITIVE_INFINITY
  for (const account of accounts) {
    if (isRefused(account) || !account.refreshToken || account.expiresAt === undefined) continue
    if (account.expiresAt < earliest) earliest = account.expiresAt
  }
  if (!Number.isFinite(earliest)) return
  const delay = Math.max(5_000, Math.min(earliest - Date.now() - REFRESH_MARGIN_MS, MAX_REFRESH_DELAY_MS))
  refreshTimer = setTimeout(() => {
    void refreshDueAccounts()
  }, delay)
  refreshTimer.unref?.()
}

/**
 * Ask GitHub whether it still takes each token in use, refreshing expiring OAuth
 * tokens first and setting aside those it refuses. Says whether one was refreshed
 * or set aside, so that what failed for it may be tried again. A failure to reach
 * GitHub sets nothing aside.
 */
export async function checkStoredTokens(): Promise<boolean> {
  let any = false
  await Promise.all(
    (await usableAccounts()).map(async (account) => {
      if (needsRefresh(account)) {
        const outcome = await refreshAccount(account.host, account.token)
        if (outcome.status === 'refreshed' || outcome.status === 'refused') any = true
        return
      }
      try {
        await client.tokenOwner({ host: account.host, token: account.token })
        const latest = (await accountsOf()).find((item) => item.host === account.host)
        if (latest && latest.token !== account.token) any = true
      } catch (error) {
        if (error instanceof client.GitHubRequestError && error.status === 401 && isRefused(account)) any = true
      }
    }),
  )
  if (any) void signedInHosts().catch(() => undefined)
  return any
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Regex source matching `gitCredentialUrl(host)` with an optional `user@` authority prefix. */
function gitCredentialUrlPattern(host: string): string {
  const url = client.gitCredentialUrl(host)
  const sep = url.indexOf('://')
  if (sep < 0) return escapeRegex(url)
  const scheme = escapeRegex(url.slice(0, sep))
  const authority = escapeRegex(url.slice(sep + 3))
  return `${scheme}://(?:[^/@'"\\s]+@)?${authority}`
}

/** Pure matcher for `refusedSignInHint`, given the accounts whose tokens GitHub refused. */
export function findRefusedSignInHint(
  output: string,
  refusedAccounts: readonly { host: string; login: string }[],
): string | undefined {
  // Git names the address with a path ("Authentication failed for 'https://github.com/o/r.git/'"), bare ("could not read Username for 'https://github.com'"), or with a username ("could not read Password for 'https://user@github.com'").
  const account = refusedAccounts.find((item) => new RegExp(`${gitCredentialUrlPattern(item.host)}(?=[/'"\\s]|$)`, 'i').test(output))
  if (!account) return undefined
  return `GitHub no longer accepts the token opengit was given when ${account.login} signed in to ${account.host}, and git found no other sign-in to use. Sign in again in Preferences › GitHub.`
}

/**
 * What to tell the user when git could not sign in to a remote whose host's
 * token GitHub refused, and nothing else of the user's signed git in either;
 * undefined for any other remote. `output` is git's, which names the address.
 */
export async function refusedSignInHint(output: string): Promise<string | undefined> {
  return findRefusedSignInHint(output, (await accountsOf()).filter(isRefused))
}

/** What to tell the user when git failed to reach a GitHub repository because the signed-in token lacks org/OAuth/SAML access. */
export function findGitHubAccessHint(
  output: string,
  accounts: readonly { host: string; login: string; method: 'oauth' | 'token' }[],
): string | undefined {
  if (!/Repository not found|returned error: 403|SAML SSO/i.test(output)) return undefined
  const sso = /SAML/i.test(output)
  for (const account of accounts) {
    const base = gitCredentialUrlPattern(account.host)
    const match = new RegExp(`${base}/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\\.git)?(?=[/'"\\s]|$)`, 'i').exec(output)
    if (!match) continue
    const [, owner, name] = match
    if (sso || (account.method === 'oauth' && owner.toLowerCase() !== account.login.toLowerCase())) {
      return client.repositoryAccessError(`${owner}/${name}`, { host: account.host, token: '', login: account.login, method: account.method }, sso) ?? undefined
    }
  }
  return undefined
}

/** Pure matcher for `repositoryAccessHint` when a refused token caused git to fall back to the user's own credentials. */
export function findRefusedAccessHint(
  output: string,
  refusedAccounts: readonly { host: string; login: string }[],
): string | undefined {
  if (!/Permission to .+ denied|Repository not found|returned error: 403/i.test(output)) return undefined
  const account = refusedAccounts.find((item) => new RegExp(`${gitCredentialUrlPattern(item.host)}(?=[/'"\\s]|$)`, 'i').test(output))
  if (!account) return undefined
  return `GitHub no longer accepts the token opengit was given when ${account.login} signed in to ${account.host}, so git fell back to your own credentials. Sign in again in Preferences › GitHub.`
}

/** What to tell the user when git failed because opengit's signed-in token cannot access an organization repository or needs SAML SSO, or when a refused token caused fallback to the user's own credentials. */
export async function repositoryAccessHint(output: string): Promise<string | undefined> {
  const all = await accountsOf()
  return (
    findGitHubAccessHint(output, all.filter((account) => !isRefused(account))) ??
    findRefusedAccessHint(output, all.filter(isRefused))
  )
}

/** The account signed in to in Preferences for `host`, to make requests as; null where `gh` is to be used. */
async function credentialFor(host: string): Promise<(client.Credential & { login: string }) | null> {
  const account = (await usableAccounts()).find((item) => item.host === host)
  if (!account) return null
  if (needsRefresh(account)) {
    const outcome = await refreshAccount(host, account.token)
    if (outcome.status === 'refreshed') {
      const fresh = outcome.account
      return { host, token: fresh.token, login: fresh.login, method: fresh.method }
    }
    if (outcome.status === 'refused') return null
  }
  return { host, token: account.token, login: account.login, method: account.method }
}

/** Give opengit's own git commands the tokens of the accounts, for HTTPS to their hosts; a refused token is left out. */
export async function applyStoredCredentials(accounts: readonly StoredGitHubAccount[]): Promise<void> {
  setGitCredentialSource(
    'github',
    accounts.filter((account) => !isRefused(account)).map((account) => ({ url: client.gitCredentialUrl(account.host), username: account.login, token: account.token })),
    core.setGitEnv,
  )
  scheduleTokenRefresh(accounts)
}

/** `host` as named for GitHub, checked to be one: github.com, or a GitHub Enterprise Server. */
function githubHost(host: string): string {
  const name = host.trim().toLowerCase()
  if (name !== 'github.com' && !isEnterpriseHost(name)) throw new Error(`"${host}" is not the name of a GitHub host.`)
  return name
}

/** What the interface says where nothing is signed in to: Preferences first, then `gh`. */
const SIGN_IN = 'Sign in to GitHub in Preferences › GitHub, or run "gh auth login" in a terminal.'

/** Path of the `gh` executable, resolved on first use. */
let gitHubCli: string | null = null

/** Run `gh` once, in a folder of a repository where the command needs to know which one, with `input` on its standard input. */
function ghOnce(bin: string, args: string[], cwd?: string, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    execFile(bin, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 45_000, windowsHide: true, cwd }, (error, stdout, stderr) => {
      // `gh auth token` answers with the token itself.
      logProcess('github', bin, args, { startedAt, error, stdout, stderr, cwd, stdoutSecret: args.includes('token') })
      if (error) {
        // gh exits 4 when run outside a repository, 1 for most other failures.
        const message = (stderr || stdout || error.message).trim().split('\n').slice(0, 4).join('\n')
        reject(new Error(message || `gh ${args[0]} failed`))
      } else {
        resolve(stdout)
      }
    }).stdin?.end(input)
  })
}

/** Run `gh` and return its stdout. A server error on GitHub's side is retried once. */
async function gh(args: string[], cwd?: string, input?: string): Promise<string> {
  gitHubCli ??= await findExecutable('gh')
  const bin = gitHubCli
  if (!bin) throw new Error('The GitHub CLI (gh) is not installed. Install it from cli.github.com, then run "gh auth login".')
  try {
    return await ghOnce(bin, args, cwd, input)
  } catch (error) {
    if (!/HTTP 50[234]\b/.test(String(error))) throw error
    await new Promise((resolve) => setTimeout(resolve, 1500))
    return ghOnce(bin, args, cwd, input)
  }
}

/** The arguments that make a request of GitHub's REST API through `gh api`, the body, when there is one, given on standard input. Pure. */
export function ghRestArgs(host: string, method: string, path: string, hasBody: boolean): string[] {
  return ['api', '--method', method, ...(host === 'github.com' ? [] : ['--hostname', host]), path.replace(/^\/+/, ''), ...(hasBody ? ['--input', '-'] : [])]
}

/** Requests made through the user's own `gh`, signed in to `host`: what is asked with a token otherwise, the same way. */
function ghRequester(host: string): client.Requester {
  return {
    async rest<T>(method: string, path: string, body?: unknown): Promise<T> {
      const output = await gh(ghRestArgs(host, method, path, body !== undefined), undefined, body === undefined ? undefined : JSON.stringify(body))
      return (output.trim() ? JSON.parse(output) : null) as T
    },
    async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
      const output = await gh(['api', ...(host === 'github.com' ? [] : ['--hostname', host]), 'graphql', '--input', '-'], undefined, JSON.stringify({ query, variables }))
      const answer = JSON.parse(output) as { data?: T; errors?: { message?: string }[] }
      if (answer.errors?.length) throw new Error(`GitHub answered: ${answer.errors.map((error) => error.message ?? '').join('; ')}`)
      if (!answer.data) throw new Error('GitHub answered without data.')
      return answer.data
    },
  }
}

/** How to reach `host`: with the account signed in to in Preferences, else through `gh` where it is signed in; neither, it says where to sign in. */
async function requesterFor(host: string): Promise<client.Requester> {
  const credential = await credentialFor(host)
  if (credential) return client.tokenRequester(credential)
  if (!(await loginName(host))) throw new Error(SIGN_IN)
  return ghRequester(host)
}

/** The places GitHub looks for a pull request template, by folder; the name is matched whatever its case. */
const TEMPLATE_FOLDERS = ['.github', '', 'docs']

/**
 * The repository's pull request template, read from its working tree where
 * GitHub looks for one: `pull_request_template.md` in `.github`, the root or
 * `docs`, or else the first template of `.github/PULL_REQUEST_TEMPLATE`. Empty
 * when there is none.
 */
export async function findPullRequestTemplate(root: string): Promise<string> {
  const read = async (file: string): Promise<string> => {
    const handle = await fs.open(file, 'r')
    try {
      const buffer = Buffer.alloc(64 * 1024)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      return buffer.subarray(0, bytesRead).toString('utf8')
    } finally {
      await handle.close()
    }
  }
  const entries = async (folder: string) => fs.readdir(join(root, folder), { withFileTypes: true }).catch(() => [])
  for (const folder of TEMPLATE_FOLDERS) {
    const file = (await entries(folder)).find((entry) => entry.isFile() && entry.name.toLowerCase() === 'pull_request_template.md')
    if (file) return read(join(root, folder, file.name))
  }
  const many = (await entries('.github')).find((entry) => entry.isDirectory() && entry.name.toLowerCase() === 'pull_request_template')
  if (many) {
    const first = (await entries(join('.github', many.name))).filter((entry) => entry.isFile() && /\.md$/i.test(entry.name)).sort((a, b) => a.name.localeCompare(b.name))[0]
    if (first) return read(join(root, '.github', many.name, first.name))
  }
  return ''
}

const GITHUB_COM: GitHubHost = { host: 'github.com', login: null }

const byHost = (a: GitHubHost, b: GitHubHost): number => (a.host === 'github.com' ? -1 : b.host === 'github.com' ? 1 : a.host.localeCompare(b.host))

/**
 * The hosts `gh` is signed in to, from what `gh auth status --json hosts`
 * answers: for each host the account in use, when it is signed in. github.com
 * comes first and always, as it is GitHub whoever is asked. Pure, so that the
 * reading of what `gh` answers can be checked on its own.
 */
export function parseGitHubHosts(json: string): GitHubHost[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return [GITHUB_COM]
  }
  const accounts = (parsed as { hosts?: unknown } | null)?.hosts
  if (!accounts || typeof accounts !== 'object') return [GITHUB_COM]
  const hosts = new Map<string, GitHubHost>([['github.com', GITHUB_COM]])
  for (const [host, listed] of Object.entries(accounts as Record<string, unknown>)) {
    if (!Array.isArray(listed)) continue
    // The account in use, where it is signed in; else any that is.
    const account =
      listed.find((item) => signedIn(item) && inUse(item)) ?? listed.find((item) => signedIn(item)) ?? {}
    hosts.set(host.toLowerCase(), { host: host.toLowerCase(), login: typeof account.login === 'string' && /^[\w-]+$/.test(account.login) ? account.login : null })
  }
  return [...hosts.values()].filter((item) => item.host === 'github.com' || isEnterpriseHost(item.host)).sort(byHost)
}

const signedIn = (item: unknown): boolean => Boolean(item) && (item as { state?: unknown }).state === 'success'
const inUse = (item: unknown): boolean => Boolean(item) && (item as { active?: unknown }).active === true

/**
 * The same from what an older `gh` writes, which is not JSON: a line for each
 * account, "Logged in to HOST account LOGIN", for those it is signed in as.
 */
export function parseGitHubHostsText(status: string): GitHubHost[] {
  const hosts = new Map<string, GitHubHost>([['github.com', GITHUB_COM]])
  for (const match of status.matchAll(/Logged in to (\S+) account ([\w-]+)/g)) hosts.set(match[1].toLowerCase(), { host: match[1].toLowerCase(), login: match[2] })
  return [...hosts.values()].filter((item) => item.host === 'github.com' || isEnterpriseHost(item.host)).sort(byHost)
}

let hostCache: { hosts: GitHubHost[]; at: number } | null = null
/** Told the hosts once they are known. The app has them sent on to its interface, which draws what depends on them again. */
let tellHosts: (hosts: GitHubHost[]) => void = () => undefined

/**
 * The hosts `gh` is signed in to, noted for `githubSlug` as well and told to
 * the interface. Asked of `gh` only once it matters, a remote not being on
 * github.com, and then once in a while: the answer tests each login, and
 * github.com alone is known when `gh` is not there or cannot be asked.
 */
async function signedInHosts(): Promise<GitHubHost[]> {
  if (hostCache && Date.now() - hostCache.at < 5 * 60_000) return hostCache.hosts
  let hosts: GitHubHost[] = [GITHUB_COM]
  try {
    hosts = parseGitHubHosts(await gh(['auth', 'status', '--json', 'hosts']))
  } catch {
    // An older `gh` has no JSON for this: what it writes names each host it is signed in to.
    hosts = parseGitHubHostsText(await gh(['auth', 'status']).catch(() => ''))
  }
  // An account signed in to in Preferences counts for its host, and is the one in use there.
  const byName = new Map(hosts.map((item) => [item.host, item]))
  for (const account of await usableAccounts()) byName.set(account.host, { host: account.host, login: account.login })
  hosts = [...byName.values()].sort(byHost)
  setGitHubHosts(hosts.map((item) => item.host))
  hostCache = { hosts, at: Date.now() }
  tellHosts(hosts)
  return hosts
}

/**
 * The GitHub repository a local repository tracks, from its default remote,
 * named with its host when it is on GitHub Enterprise Server. Another host
 * counts only once `gh` has said it is signed in to it.
 */
async function repoSlug(repoPath: string): Promise<string | null> {
  const repo = await core.openRepo(repoPath)
  if (!repo) return null
  const remotes = await core.listRemotes(repo)
  const preferred = remotes.find((remote) => remote.isDefault) ?? remotes[0]
  const url = preferred?.fetchUrl
  if (!url) return null
  return githubSlug(url) ?? ((await signedInHosts()), githubSlug(url))
}

const loginCache = new Map<string, { login: string | null; at: number }>()

/** The user `gh` is signed in as on `host`, or null when it cannot be used there. The answer is cached for a few minutes. */
async function loginName(host = 'github.com'): Promise<string | null> {
  const credential = await credentialFor(host)
  if (credential) return credential.login
  const cached = loginCache.get(host)
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.login
  let login: string | null = null
  try {
    // `--jq` already unwraps the field: the output is the bare login, not JSON.
    // github.com is asked as it always was; another server by its name.
    const output = (await gh(['api', 'user', ...(host === 'github.com' ? [] : ['--hostname', host]), '--jq', '.login'])).trim()
    login = /^[\w-]+$/.test(output) ? output : null
  } catch {
    login = null
  }
  loginCache.set(host, { login, at: Date.now() })
  return login
}

/** Collapse the checks of a pull request into one status. */
function checksOf(pullRequest: GhPullRequest): PullRequest['checks'] {
  const rollup = pullRequest.statusCheckRollup ?? []
  if (rollup.length === 0) return 'NONE'
  const states = rollup.map((check) => check.conclusion ?? check.state ?? check.status ?? 'PENDING')
  if (states.some((state) => /FAILURE|CANCELLED|TIMED_OUT|ACTION_REQUIRED|ERROR/.test(state))) return 'FAILURE'
  if (states.every((state) => /SUCCESS|SKIPPED|NEUTRAL/.test(state))) return 'SUCCESS'
  return 'PENDING'
}

function mergeCollaborator(
  map: Map<string, PullRequestCollaborator>,
  authorLower: string,
  login: string | undefined,
  avatarUrl: string | undefined,
): void {
  const clean = login?.trim()
  if (!clean) return
  const key = clean.toLowerCase()
  if (key === authorLower) return
  const existing = map.get(key)
  const avatar = avatarUrl?.trim() ?? ''
  if (!existing) map.set(key, { login: clean, avatarUrl: avatar })
  else if (!existing.avatarUrl && avatar) existing.avatarUrl = avatar
}

function toPullRequest(pr: GhPullRequest, slug: string, login: string, reviewers: ReadonlySet<number>): PullRequest {
  const headRepo = pr.headRepositoryOwner?.login && pr.headRepository ? `${pr.headRepositoryOwner.login}/${pr.headRepository.name}` : slug
  const author = pr.author?.login ?? 'unknown'
  const authorLower = author.toLowerCase()

  const labels: string[] = []
  const labelColors: Record<string, string> = {}
  for (const label of pr.labels ?? []) {
    const name = label?.name?.trim()
    if (!name) continue
    labels.push(name)
    const color = label?.color?.trim().replace(/^#/, '')
    if (color && /^[0-9a-fA-F]{6}$/.test(color)) labelColors[name] = color
  }

  const milestone = pr.milestone?.title?.trim() || undefined
  const assignees = (pr.assignees ?? []).map((item) => item?.login?.trim() ?? '').filter(Boolean)

  const collaboratorsMap = new Map<string, PullRequestCollaborator>()
  let reviewerCount = 0
  for (const review of pr.latestReviews ?? []) {
    const who = review?.author?.login?.trim()
    if (!who) continue
    if (who.toLowerCase() !== authorLower) reviewerCount++
    mergeCollaborator(collaboratorsMap, authorLower, who, review?.author?.avatarUrl)
  }
  for (const req of pr.reviewRequests ?? []) {
    const who = req?.login?.trim() || req?.name?.trim()
    if (!who) continue
    if (who.toLowerCase() !== authorLower) reviewerCount++
    mergeCollaborator(collaboratorsMap, authorLower, who, req?.avatarUrl)
  }
  for (const assignee of pr.assignees ?? []) {
    mergeCollaborator(collaboratorsMap, authorLower, assignee?.login, assignee?.avatarUrl)
  }

  const hasReviewerFields = pr.reviewRequests !== undefined || pr.latestReviews !== undefined
  const hasReviewers = hasReviewerFields ? reviewerCount > 0 || reviewers.has(pr.number) : undefined

  return {
    number: pr.number,
    title: pr.title,
    body: pr.body ?? '',
    state: pr.state === 'OPEN' ? 'open' : pr.state === 'MERGED' ? 'merged' : 'closed',
    draft: pr.isDraft,
    author,
    authorAvatarUrl: pr.author?.avatarUrl ?? '',
    head: {
      label: pr.isCrossRepository && pr.headRepositoryOwner ? `${pr.headRepositoryOwner.login}:${pr.headRefName}` : pr.headRefName,
      ref: pr.headRefName,
      sha: pr.headRefOid,
      repo: headRepo,
    },
    base: { label: pr.baseRefName, ref: pr.baseRefName, sha: '', repo: slug },
    url: pr.url,
    createdAt: Date.parse(pr.createdAt),
    updatedAt: Date.parse(pr.updatedAt),
    isAuthor: pr.author?.login === login,
    isReviewer: reviewers.has(pr.number),
    reviewDecision: (pr.reviewDecision ?? '') as PullRequest['reviewDecision'],
    mergeable: pr.mergeable ?? 'UNKNOWN',
    checks: checksOf(pr),
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changedFiles,
    ...(labels.length > 0 ? { labels } : {}),
    ...(Object.keys(labelColors).length > 0 ? { labelColors } : {}),
    ...(milestone ? { milestone } : {}),
    ...(assignees.length > 0 ? { assignees } : {}),
    ...(collaboratorsMap.size > 0 ? { collaborators: [...collaboratorsMap.values()] } : {}),
    ...(hasReviewers !== undefined ? { hasReviewers } : {}),
  }
}

const GH_STATE: Record<string, string> = { open: 'open', closed: 'closed', merged: 'merged', all: 'all' }

async function listForSlug(slug: string, state: string, login: string, search = ''): Promise<PullRequest[]> {
  const credential = await credentialFor(hostOf(slug))
  if (credential) {
    const [pullRequests, requested] = await Promise.all([client.listPullRequests(credential, slug, state, search), client.reviewRequested(credential, slug)])
    return pullRequests.map((pr) => toPullRequest(pr, slug, login, new Set(requested)))
  }
  const [listed, requested] = await Promise.all([
    // The filter is GitHub's own search syntax, passed on as typed.
    gh(['pr', 'list', '--repo', slug, `--state=${GH_STATE[state] ?? 'open'}`, '--limit', String(PR_PAGE), ...(search ? ['--search', search] : []), '--json', PR_FIELDS]),
    // Who is asked to review is not part of the list fields, so it is looked up by search.
    gh(['pr', 'list', '--repo', slug, '--state=open', '--limit', String(PR_PAGE), '--search', 'review-requested:@me', '--json', 'number']),
  ])
  const pullRequests = JSON.parse(listed) as GhPullRequest[]
  const reviewers = new Set((JSON.parse(requested) as { number: number }[]).map((pr) => pr.number))
  return pullRequests.map((pr) => toPullRequest(pr, slug, login, reviewers))
}

/** The repository's issues of `query`: from the API with an account for its host, else from `gh`. */
async function issuesOf(slug: string, query: { state: IssueState; search: string; mine: boolean }): Promise<Issue[]> {
  const credential = await credentialFor(hostOf(slug))
  if (credential) return (await client.listIssues(credential, slug, credential.login, query)).map(toIssue)
  return ((JSON.parse(await gh(issueListArgs(slug, query))) as GhIssue[]) ?? []).map(toIssue)
}

async function issuesForSlug(slug: string): Promise<Issue[]> {
  return issuesOf(slug, { state: 'open', search: '', mine: true })
}

/** Rewrite `attachment:<id>` placeholders in `body` to local temporary file paths so `gh --attach` rewrites them in-place. Pure. */
export function rewriteBodyForLocalAttachments(body: string, files: readonly { id: string; filePath: string }[]): string {
  let next = body
  for (const file of files) {
    const escapedId = file.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp(`(\\]\\()attachment:${escapedId}(\\))`, 'g')
    next = next.replace(pattern, (_match, open: string, close: string) => `${open}${file.filePath}${close}`)
  }
  return next
}

/** Build a `gh --attach` `<file>#<alt>` argument, stripping `#` and newlines from alt text. Pure. */
export function ghAttachSpec(filePath: string, alt: string): string {
  const cleanAlt = alt.replace(/#/g, '').replace(/[\r\n]+/g, ' ').trim()
  return cleanAlt ? `${filePath}#${cleanAlt}` : filePath
}

/** The `gh` arguments that open an issue with optional labels, assignees, and attachments. */
export function issueCreateArgs(slug: string, input: CreateIssueInput, attachments: readonly string[] = []): string[] {
  const args = ['issue', 'create', '--repo', slug, '--title', input.title, '--body', input.body]
  for (const label of input.labels ?? []) args.push('--label', label)
  for (const assignee of input.assignees ?? []) args.push('--assignee', assignee)
  for (const attachment of attachments) args.push('--attach', attachment)
  return args
}

/** The `gh` arguments that open a pull request from `head` into `base`. */
export function pullRequestCreateArgs(slug: string, input: CreatePullRequestInput): string[] {
  const args = ['pr', 'create', '--repo', slug, '--base', input.base, '--head', input.head, '--title', input.title, '--body', input.body]
  if (input.draft) args.push('--draft')
  for (const reviewer of input.reviewers ?? []) args.push('--reviewer', reviewer)
  for (const assignee of input.assignees ?? []) args.push('--assignee', assignee)
  for (const label of input.labels ?? []) args.push('--label', label)
  return args
}

/** A pull request read on its own, for `login`. */
async function detailsOf(slug: string, number: number): Promise<PullRequestDetails> {
  if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of a pull request.`)
  const host = hostOf(slug)
  const [read, login] = await Promise.all([client.viewPullRequestDetails(await requesterFor(host), slug, number), loginName(host)])
  const parts = client.pullRequestParts(read.node)
  const base = toPullRequest(client.toGhPullRequest(read.node), slug, login ?? '', new Set(parts.requestedReviewers.includes(login ?? '') ? [number] : []))
  return { ...base, ...parts, mergeMethods: read.mergeMethods }
}

/** Where the GitHub integration finds what it needs of the app. */
export interface GitHubContext {
  /** Told the hosts whenever they are known again. */
  onHosts?: (hosts: GitHubHost[]) => void
  /** The accounts signed in to in Preferences. Without it, `gh` alone is used. */
  accounts?: GitHubAccountStore
  /** Saved issue filters store, scoped per repository and shared across profiles. */
  issueFilters?: GitHubIssueFilterStore
  /** Told when saved issue filters change for a repository key. */
  onIssueFiltersChanged?: (repoKey: string, filters: GitHubIssueFilter[]) => void
  /** Told of image upload and creation progress when creating an issue. */
  onIssueCreateProgress?: (progress: IssueCreateProgress) => void
}

/** A sign-in through the browser under way, which `finishDeviceSignIn` waits for. */
interface PendingSignIn {
  code: client.DeviceCode
  clientId: string
  abort: AbortController
}

export function createGitHubApi(context: GitHubContext = {}): GitHubApi {
  tellHosts = context.onHosts ?? (() => undefined)
  const store = context.accounts
  accountStore = store ?? null
  accountsOf = store ? () => store.list() : async () => []
  void accountsOf().then(scheduleTokenRefresh).catch(() => undefined)
  let pending: PendingSignIn | null = null

  const slugsOf = async (repoPaths: readonly string[]): Promise<string[]> => {
    const found = await pooled(repoPaths, 4, repoSlug)
    return [...new Set(found.filter((slug): slug is string => slug !== null))].slice(0, 10)
  }

  /** What follows a sign-in or a sign-out: git is given the tokens now held, and the hosts are asked again and told. */
  const changed = async (): Promise<void> => {
    await applyStoredCredentials(await accountsOf())
    hostCache = null
    loginCache.clear()
    await signedInHosts()
  }

  /** Keep a token once GitHub has said whom it belongs to. */
  const keep = async (host: string, granted: string | client.OAuthTokenGrant, method: GitHubAccount['method']): Promise<GitHubAccount> => {
    if (!store) throw new Error('Accounts cannot be kept here.')
    const grant: client.OAuthTokenGrant = typeof granted === 'string' ? { token: granted } : granted
    const owner = await client.tokenOwner({ host, token: grant.token })
    // GitHub has just taken it, whatever it said of the same token before.
    refused.delete(refusedKey(host, grant.token))
    const saved = await store.save({
      host,
      login: owner.login,
      method,
      scopes: owner.scopes,
      token: grant.token,
      ...(grant.refreshToken ? { refreshToken: grant.refreshToken } : {}),
      ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
      ...(grant.refreshExpiresAt !== undefined ? { refreshExpiresAt: grant.refreshExpiresAt } : {}),
    })
    await changed()
    return publicAccount(saved)
  }

  return {
    /** The hosts signed in to, in Preferences or through `gh`, for the interface to know which remote addresses are GitHub's. */
    async hosts(): Promise<GitHubHost[]> {
      return signedInHosts()
    },

    async connection(repoPath): Promise<GitHubConnection> {
      const slug = await repoSlug(repoPath)
      if (!slug) return { ready: false, reason: 'Available for repositories on GitHub.', slug: null, login: '' }
      const login = await loginName(hostOf(slug))
      if (!login) {
        const installed = (await findExecutable('gh')) !== null
        return {
          ready: false,
          reason: installed ? SIGN_IN : 'Sign in to GitHub in Preferences › GitHub to see pull requests, or install the GitHub CLI (gh) and sign in with it.',
          slug,
          login: '',
        }
      }
      return { ready: true, reason: '', slug, login }
    },

    async listPullRequests(repoPath, state, filter) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      const login = await loginName(hostOf(slug))
      if (!login) throw new Error(SIGN_IN)
      return listForSlug(slug, state, login, filter)
    },

    async listPullRequestsAcross(repoPaths, state) {
      const slugs = await slugsOf(repoPaths)
      // Signed in per host, as each may have an account of its own; not signed in anywhere, it is said so.
      const signedInSomewhere = (await Promise.all([...new Set(slugs.map(hostOf))].map((host) => loginName(host)))).some(Boolean)
      if (slugs.length > 0 && !signedInSomewhere) throw new Error(SIGN_IN)
      const groups = await pooled(slugs, 4, async (slug) => {
        try {
          const login = await loginName(hostOf(slug))
          return login ? await listForSlug(slug, state, login) : []
        } catch {
          // One unreachable repository must not hide the others.
          return []
        }
      })
      return groups.flat().sort((a, b) => b.updatedAt - a.updatedAt)
    },

    async listIssues(repoPath, query) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      return issuesOf(slug, query)
    },

    async viewIssue(repoPath, number) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      return viewForSlug(slug, number)
    },

    async createIssue(repoPath, input) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      const host = hostOf(slug)
      const emitProgress = (progress: client.IssueCreateProgressUpdate) => {
        context.onIssueCreateProgress?.({ repoPath, ...progress })
      }
      const credential = await credentialFor(host)
      if (credential) {
        return viewForSlug(slug, await client.createIssue(credential, slug, input, emitProgress))
      }

      const images = input.images ?? []
      if (images.length === 0) {
        // gh prints the new issue's address.
        const url = (await gh(issueCreateArgs(slug, input))).trim().split('\n').pop() ?? ''
        const number = Number(/\/issues\/(\d+)/.exec(url)?.[1] ?? Number.NaN)
        if (!Number.isInteger(number)) throw new Error(`The issue was created, but its number could not be read from: ${url}`)
        return viewForSlug(slug, number)
      }

      if (images.length > MAX_ISSUE_IMAGES) {
        throw new Error(`At most ${MAX_ISSUE_IMAGES} images can be attached to an issue.`)
      }
      client.checkGitHubImageUploadHost(host)

      const decoded: { id: string; name: string; mimeType: string; bytes: Buffer; alt: string }[] = []
      for (const image of images) {
        const bytes = Buffer.from(image.data, 'base64')
        const mimeType = detectIssueImageMimeType(image.name, image.mimeType)
        const validationError = validateIssueImage({ name: image.name, mimeType: mimeType ?? '', sizeBytes: bytes.byteLength })
        if (validationError || !mimeType) {
          throw new Error(validationError ?? 'Unsupported image format.')
        }
        decoded.push({
          id: image.id,
          name: image.name,
          mimeType,
          bytes,
          alt: image.alt?.trim() || defaultIssueImageAlt(image.name),
        })
      }

      const tempDir = await fs.mkdtemp(join(tmpdir(), 'opengit-issue-images-'))
      try {
        const usedNames = new Set<string>()
        const written: { id: string; filePath: string; alt: string }[] = []
        const attachSpecs: string[] = []
        for (const item of decoded) {
          const fileName = uniqueIssueImageFilename(sanitizeIssueImageFilename(item.name, item.mimeType), usedNames)
          const filePath = join(tempDir, fileName)
          await fs.writeFile(filePath, item.bytes)
          written.push({ id: item.id, filePath, alt: item.alt })
          attachSpecs.push(ghAttachSpec(filePath, item.alt))
        }
        const preparedBody = rewriteBodyForLocalAttachments(input.body, written)
        emitProgress({ phase: 'uploading', current: 1, total: images.length, fileName: images[0].name })
        try {
          const url = (await gh(issueCreateArgs(slug, { ...input, body: preparedBody }, attachSpecs))).trim().split('\n').pop() ?? ''
          const number = Number(/\/issues\/(\d+)/.exec(url)?.[1] ?? Number.NaN)
          if (!Number.isInteger(number)) throw new Error(`The issue was created, but its number could not be read from: ${url}`)
          return viewForSlug(slug, number)
        } catch (error) {
          if (!/unknown flag:.*--attach/i.test(String(error))) throw error
          const token = (await gh(['auth', 'token', ...(host === 'github.com' ? [] : ['--hostname', host])]).catch(() => '')).trim()
          if (!token) {
            throw new Error('Your GitHub CLI (gh) does not support --attach. Update gh to v2.99.0 or newer, or sign in to GitHub in Preferences › GitHub.')
          }
          const number = await client.createIssue({ host, token }, slug, input, emitProgress)
          return viewForSlug(slug, number)
        }
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
      }
    },

    async issueMetadata(repoPath) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      return client.listIssueEditOptions(await requesterFor(hostOf(slug)), slug)
    },

    async commentOnIssue(repoPath, number, body) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      // The number is checked before anything is said under it.
      await viewForSlug(slug, number)
      const credential = await credentialFor(hostOf(slug))
      if (credential) await client.commentOnIssue(credential, slug, number, body)
      else await gh(['issue', 'comment', String(number), '--repo', slug, '--body', body])
      return viewForSlug(slug, number)
    },

    async setIssueState(repoPath, number, state) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      await viewForSlug(slug, number)
      const credential = await credentialFor(hostOf(slug))
      if (credential) await client.setIssueState(credential, slug, number, state)
      else await gh(['issue', state === 'closed' ? 'close' : 'reopen', String(number), '--repo', slug])
      return viewForSlug(slug, number)
    },

    async updateIssue(repoPath, number, input) {
      if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of an issue.`)
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      await client.updateIssue(await requesterFor(hostOf(slug)), slug, number, input)
      return viewForSlug(slug, number)
    },

    async deleteIssue(repoPath, number) {
      if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of an issue.`)
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      const snapshot = await viewForSlug(slug, number)
      await client.deleteIssue(await requesterFor(hostOf(slug)), slug, number)
      return snapshot
    },

    async issueEditOptions(repoPath, number) {
      if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of an issue.`)
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      return client.listIssueEditOptions(await requesterFor(hostOf(slug)), slug)
    },

    async listIssueFilters(repoPath) {
      if (!context.issueFilters) return []
      const slug = await repoSlug(repoPath)
      if (!slug) return []
      return context.issueFilters.list(normalizeGitHubFilterRepoKey(slug))
    },

    async saveIssueFilter(repoPath, input) {
      if (!context.issueFilters) throw new Error('Issue filters cannot be saved here.')
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      const repoKey = normalizeGitHubFilterRepoKey(slug)
      const { filters } = await context.issueFilters.save(repoKey, input)
      context.onIssueFiltersChanged?.(repoKey, filters)
      return filters
    },

    async deleteIssueFilter(repoPath, filterId) {
      if (!context.issueFilters) throw new Error('Issue filters cannot be saved here.')
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      const repoKey = normalizeGitHubFilterRepoKey(slug)
      const filters = await context.issueFilters.remove(repoKey, filterId)
      context.onIssueFiltersChanged?.(repoKey, filters)
      return filters
    },

    async reorderIssueFilters(repoPath, filterIds) {
      if (!context.issueFilters) throw new Error('Issue filters cannot be saved here.')
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      const repoKey = normalizeGitHubFilterRepoKey(slug)
      const filters = await context.issueFilters.reorder(repoKey, filterIds)
      context.onIssueFiltersChanged?.(repoKey, filters)
      return filters
    },

    async listWorkflowRuns(repoPath, branch) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      const credential = await credentialFor(hostOf(slug))
      if (credential) return readWorkflowRuns(await client.listWorkflowRuns(credential, slug, RUN_LIMIT, branch))
      if (!(await loginName(hostOf(slug)))) throw new Error(SIGN_IN)
      return parseWorkflowRuns(await gh(workflowRunListArgs(slug, branch)))
    },

    async viewWorkflowRun(repoPath, runId) {
      if (!Number.isInteger(runId) || runId <= 0) throw new Error(`"${runId}" is not a workflow run id.`)
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      const read = await client.viewWorkflowRun(await requesterFor(hostOf(slug)), slug, runId)
      return toWorkflowRunDetails(read.run, read.jobs)
    },

    async listIssuesAcross(repoPaths) {
      const slugs = await slugsOf(repoPaths)
      const groups = await pooled(slugs, 4, async (slug) => {
        try {
          return await issuesForSlug(slug)
        } catch {
          return []
        }
      })
      return groups.flat().sort((a, b) => b.updatedAt - a.updatedAt)
    },

    /** Make a fork of the repository on GitHub under the signed-in user's account, and point the repository at it. */
    async forkRepository(repoPath): Promise<{ slug: string; url: string }> {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      if (!(await loginName(hostOf(slug)))) throw new Error(SIGN_IN)
      const credential = await credentialFor(hostOf(slug))
      if (credential) {
        const fork = await client.forkRepository(credential, slug)
        const repo = await core.openRepo(repoPath)
        if (!repo) throw new Error('The fork was made, but the repository could not be opened to point it there.')
        const remotes = await core.listRemotes(repo)
        const origin = remotes.find((remote) => remote.name === 'origin')
        // The fork is reached the way the repository was: over SSH where origin was, else over HTTPS.
        const url = origin?.fetchUrl && !/^https?:\/\//i.test(origin.fetchUrl) ? fork.sshUrl : fork.cloneUrl
        // As `gh repo fork --remote` does: the remote before becomes `upstream`, and the fork `origin`.
        if (origin && !remotes.some((remote) => remote.name === 'upstream')) {
          await repo.run(['remote', 'rename', 'origin', 'upstream'])
          await core.addRemote(repo, 'origin', url)
        } else if (origin) {
          await core.setRemoteUrl(repo, 'origin', url)
        } else {
          await core.addRemote(repo, 'origin', url)
        }
        return { slug, url }
      }
      // With `--remote`, gh makes the fork `origin` and renames the remote there before to `upstream`.
      // Run in the repository, as gh finds the remotes to change from where it is.
      await gh(['repo', 'fork', slug, '--remote'], repoPath)
      const repo = await core.openRepo(repoPath)
      const origin = repo ? (await core.listRemotes(repo)).find((remote) => remote.name === 'origin') : undefined
      return { slug, url: origin?.fetchUrl ?? githubPage(slug, '') }
    },

    async listRepositories(host) {
      const name = host.trim().toLowerCase()
      if (name !== 'github.com' && !isEnterpriseHost(name)) throw new Error(`"${host}" is not the name of a GitHub host.`)
      const credential = await credentialFor(name)
      if (credential) return client.listRepositories(credential)
      if (!(await loginName(name))) throw new Error(SIGN_IN)
      return parseRepositoryLines(await gh(repositoryListArgs(name)))
    },

    async listForks(repoPath) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      return client.listForks(await requesterFor(hostOf(slug)), slug)
    },

    async listOwners(host) {
      return client.listOwners(await requesterFor(githubHost(host)))
    },

    async createRepository(input) {
      const host = githubHost(input.host)
      const name = client.repositoryNameFor(input.name)
      if (!name) throw new Error('Enter a name for the repository.')
      const login = await loginName(host)
      const ownerKind: GitHubOwner['kind'] = !input.owner || input.owner === login ? 'user' : 'organization'
      return client.createRepository(await requesterFor(host), { owner: input.owner, ownerKind, name, description: input.description, private: input.private })
    },

    async addSshKey(input) {
      const host = githubHost(input.host)
      if (!/^(ssh-|ecdsa-|sk-)\S+ \S+/.test(input.key.trim())) throw new Error('That is not a public SSH key.')
      try {
        await client.addSshKey(await requesterFor(host), { title: input.title.trim() || 'opengit', key: input.key })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (/key is already in use/i.test(message)) throw new Error('This key is already on a GitHub account.')
        // The token was got before opengit asked to add keys: GitHub answers 404, or 403, to a token without the scope.
        if (/\b(403|404)\b|admin:public_key|write:public_key|Not Found/i.test(message)) {
          throw new Error(
            (await credentialFor(host))
              ? 'Your GitHub sign-in cannot add SSH keys. Sign in again in Preferences › GitHub to allow it, or use a token with the "write:public_key" scope.'
              : 'gh cannot add SSH keys with its sign-in. Run "gh auth refresh -s admin:public_key" in a terminal, then try again.',
          )
        }
        throw error
      }
    },

    async viewPullRequest(repoPath, number) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      return detailsOf(slug, number)
    },

    async commentOnPullRequest(repoPath, number, body) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      await detailsOf(slug, number)
      await client.commentOn(await requesterFor(hostOf(slug)), slug, number, body)
      return detailsOf(slug, number)
    },

    async reviewPullRequest(repoPath, number, input) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      if (input.event !== 'APPROVE' && !input.body.trim()) throw new Error(input.event === 'REQUEST_CHANGES' ? 'Say what should change.' : 'Write the comment first.')
      await detailsOf(slug, number)
      await client.reviewPullRequest(await requesterFor(hostOf(slug)), slug, number, input)
      return detailsOf(slug, number)
    },

    async mergePullRequest(repoPath, number, input) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      const before = await detailsOf(slug, number)
      if (!before.mergeMethods.includes(input.method)) throw new Error(`${slug} does not allow merging that way.`)
      await client.mergePullRequest(await requesterFor(hostOf(slug)), slug, number, input.method)
      return detailsOf(slug, number)
    },

    async setPullRequestState(repoPath, number, state) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      await detailsOf(slug, number)
      await client.setPullRequestState(await requesterFor(hostOf(slug)), slug, number, state)
      return detailsOf(slug, number)
    },

    async markPullRequestReadyForReview(repoPath, number) {
      if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of a pull request.`)
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      const requester = await requesterFor(hostOf(slug))
      const read = await client.viewPullRequestDetails(requester, slug, number)
      const state = typeof read.node.state === 'string' ? read.node.state : ''
      if (state !== 'OPEN') throw new Error(`Pull request #${number} is not open.`)
      const pullRequestId = typeof read.node.id === 'string' && read.node.id ? read.node.id : undefined
      if (read.node.isDraft !== false) {
        await client.markPullRequestReadyForReview(requester, slug, number, pullRequestId)
      }
      return detailsOf(slug, number)
    },

    async pullRequestTemplate(repoPath) {
      return findPullRequestTemplate(repoPath)
    },

    async avatars(repoPath, authors) {
      const found: Record<string, string> = {}
      const asked: { email: string; sha: string }[] = []
      for (const author of authors.slice(0, 500)) {
        const known = client.noreplyAvatar(author.email)
        if (known) found[author.email] = known
        else asked.push(author)
      }
      if (asked.length === 0) return found
      const slug = await repoSlug(repoPath)
      if (!slug || !(await loginName(hostOf(slug)))) return found
      return { ...found, ...(await client.commitAvatars(await requesterFor(hostOf(slug)), slug, asked)) }
    },

    async createPullRequest(repoPath, input: CreatePullRequestInput) {
      const slug = await repoSlug(repoPath)
      if (!slug) throw new Error('This repository is not hosted on GitHub.')
      const login = (await loginName(hostOf(slug))) ?? ''
      const credential = await credentialFor(hostOf(slug))
      if (credential) {
        const number = await client.createPullRequest(credential, slug, input)
        await client.addPullRequestExtras(client.tokenRequester(credential), slug, number, input)
        return toPullRequest(await client.viewPullRequest(credential, slug, number), slug, login, new Set())
      }
      const url = (await gh(pullRequestCreateArgs(slug, input))).trim().split('\n').pop() ?? ''
      const number = Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? Number.NaN)
      if (!Number.isFinite(number)) throw new Error(`The pull request was created, but its number could not be read from: ${url}`)
      const viewed = JSON.parse(await gh(['pr', 'view', String(number), '--repo', slug, '--json', PR_VIEW_FIELDS])) as GhPullRequest
      return toPullRequest(viewed, slug, login, new Set())
    },

    async accounts(): Promise<GitHubAccounts> {
      const accounts = (await accountsOf()).map(publicAccount)
      return { accounts, deviceFlow: client.oauthClientId() !== '' }
    },

    async signInWithToken({ host, token }) {
      const name = host.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
      if (name !== 'github.com' && !isEnterpriseHost(name)) throw new Error(`"${host}" is not the name of a GitHub host.`)
      if (!token.trim()) throw new Error('Paste a token to sign in with.')
      return keep(name, token.trim(), 'token')
    },

    async startDeviceSignIn() {
      const clientId = client.oauthClientId()
      if (!clientId) throw new Error("Signing in through the browser needs opengit's OAuth App client ID, which this build does not have. Paste a personal access token instead.")
      pending?.abort.abort()
      const code = await client.requestDeviceCode(clientId)
      pending = { code, clientId, abort: new AbortController() }
      return { userCode: code.userCode, verificationUri: code.verificationUri, expiresAt: code.expiresAt }
    },

    async finishDeviceSignIn() {
      const signIn = pending
      if (!signIn) throw new Error('No sign-in is under way.')
      try {
        const grant = await client.pollDeviceToken(signIn.clientId, signIn.code, signIn.abort.signal)
        return await keep('github.com', grant, 'oauth')
      } catch (error) {
        // Cancelled while a poll was on its way: said as a cancel, not as the aborted request.
        if (signIn.abort.signal.aborted) throw new Error('The sign-in was cancelled.')
        throw error
      } finally {
        if (pending === signIn) pending = null
      }
    },

    async cancelDeviceSignIn() {
      pending?.abort.abort()
      pending = null
    },

    async signOut(host) {
      if (!store) return
      await store.remove(host)
      await changed()
    },
  }
}
