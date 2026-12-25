/**
 * Azure DevOps integration, for each organization one of two ways: with the
 * token of an account signed in to in Preferences (Microsoft Entra ID OAuth
 * or a personal access token), through Azure DevOps's REST API (see
 * `azureClient.ts`); or, where there is none, through the user's own `az` CLI
 * with its Azure DevOps extension.
 */
import { execFile } from 'node:child_process'
import { recordActivityError } from './activity'
import { logProcess } from './log'
import * as core from '@opengit/core/git'
import type { AzureApi } from '../shared/api'
import {
  azureOrgName,
  azurePullRequestPage,
  azureRepo,
  azureSlug,
  azureWorkItemPage,
  isWorkItemClosed,
  normalizeAzureOrganization,
  pullRequestListArgs,
  sameAzureOrganization,
  workItemQuery,
  type AzureIssueQuery,
  type AzurePullRequestQuery,
  type AzureRepo,
} from '../shared/azure'
import { htmlToMarkdown } from '../shared/html'
import type {
  AzureAccount,
  AzureAccounts,
  AzureOrganization,
  ForgeConnection,
  Issue,
  IssueComment,
  IssueDetails,
  PullRequest,
  PullRequestCollaborator,
  UpdateIssueInput,
} from '../shared/types'
import { findExecutable } from './tooling'
import { gathered } from './concurrency'
import { setGitCredentialSource, withdrawGitCredential, type CredentialGrant } from './gitCredentials'
import type { AzureAccountStore, StoredAzureAccount } from './azureAccounts'
import * as azureClient from './azureClient'

/** A person or group as the service names them: by an id, which is how the signed-in user is recognised. */
export interface AzureIdentity {
  id?: string
  displayName?: string
  uniqueName?: string
  imageUrl?: string
  /** A reviewer's vote. */
  vote?: number
}

/** A pull request as `az repos pr` and the REST API return it. */
export interface AzurePullRequest {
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

/** A work item as `az boards` and the REST API return it: its fields by name. */
export interface AzureWorkItem {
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
  const assignee = identity(field(item, 'System.AssignedTo'))
  const assigneeName = assignee?.displayName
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
    assignees: assigneeName ? [assigneeName] : [],
    ...(assigneeName && assignee?.imageUrl ? { assigneeAvatars: { [assigneeName]: assignee.imageUrl } } : {}),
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
    ...(current ? { statusName: current } : {}),
    ...(states.length > 0 ? { states: statesToMoveTo(type, states, current) } : {}),
  }
}

/** Build the `az boards work-item update` CLI arguments for `input`. Pure. */
export function workItemUpdateArgs(org: string, number: number, input: UpdateIssueInput): string[] {
  if (input.title !== undefined && !input.title.trim()) {
    throw new Error('Work item title cannot be empty.')
  }
  const args: string[] = ['boards', 'work-item', 'update', '--id', String(number)]
  let changed = false
  if (input.title !== undefined) {
    args.push('--title', input.title.trim())
    changed = true
  }
  if (input.body !== undefined) {
    args.push('--description', input.body)
    changed = true
  }
  if (input.assignees !== undefined) {
    args.push('--assigned', input.assignees[0]?.trim() ?? '')
    changed = true
  }
  if (input.labels !== undefined) {
    const tags = [...new Set(input.labels.map((item) => item.trim()).filter(Boolean))].join('; ')
    args.push('--fields', `System.Tags=${tags}`)
    changed = true
  }
  if (!changed) return []
  args.push('--org', org, '--output', 'none')
  return args
}

/** Build the `az boards work-item delete` CLI arguments (moves to recycle bin; never passes `--destroy`). Pure. */
export function workItemDeleteArgs(org: string, number: number): string[] {
  return ['boards', 'work-item', 'delete', '--id', String(number), '--org', org, '--yes', '--output', 'none']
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

// ---------------------------------------------------------------------------
// Stored accounts, token refresh, and Git credential injection
// ---------------------------------------------------------------------------

/** The accounts signed in to in Preferences; none until the app gives its store. */
let accountsOf: () => Promise<StoredAzureAccount[]> = async () => []
let accountStore: AzureAccountStore | null = null

const REFRESH_MARGIN_MS = 5 * 60_000
const MAX_REFRESH_DELAY_MS = 24 * 60 * 60_000
const TRANSIENT_RETRY_DELAY_MS = 60_000

const refused = new Set<string>()
const refusedKey = (accountId: string, token: string): string => `${accountId}\n${token}`
const isRefused = (account: { id: string; token: string }): boolean => refused.has(refusedKey(account.id, account.token))

const signedIn = new Map<string, { me: { id: string; name: string }; at: number }>()

function publicAccount(stored: StoredAzureAccount): AzureAccount {
  return {
    id: stored.id,
    organization: stored.organization,
    organizations: stored.organizations,
    login: stored.login,
    method: stored.method,
    encrypted: stored.encrypted,
    ...(isRefused(stored) ? { refused: true } : {}),
  }
}

function needsRefresh(account: StoredAzureAccount, now = Date.now()): boolean {
  return Boolean(account.refreshToken && account.expiresAt !== undefined && account.expiresAt - now <= REFRESH_MARGIN_MS)
}

async function usableAccounts(): Promise<StoredAzureAccount[]> {
  return (await accountsOf()).filter((account) => !isRefused(account))
}

function refuse(credential: azureClient.AzureCredential): void {
  const key = refusedKey(credential.accountId, credential.token)
  if (refused.has(key)) return
  refused.add(key)
  withdrawGitCredential(credential.token)
  signedIn.clear()
}
azureClient.onTokenRefused(refuse)

type RefreshOutcome =
  | { status: 'refreshed'; account: StoredAzureAccount }
  | { status: 'none' }
  | { status: 'refused' }
  | { status: 'transient' }

const refreshing = new Map<string, Promise<RefreshOutcome>>()

async function refreshAccountOnce(accountId: string, failedToken?: string): Promise<RefreshOutcome> {
  const account = (await accountsOf()).find((item) => item.id === accountId)
  if (!account || !account.refreshToken) return { status: 'none' }
  if (failedToken !== undefined && account.token !== failedToken) {
    refused.delete(refusedKey(accountId, account.token))
    return { status: 'refreshed', account }
  }
  const clientId = azureClient.oauthClientId()
  if (!accountStore || !clientId) return { status: 'none' }
  const started = Date.now()
  try {
    const grant = await azureClient.refreshOAuthToken(clientId, account.tenant ?? azureClient.oauthTenant(), account.refreshToken)
    const saved = await accountStore.save({
      id: account.id,
      organization: account.organization,
      organizations: account.organizations,
      login: account.login,
      method: account.method,
      ...(account.tenant ? { tenant: account.tenant } : {}),
      token: grant.token,
      refreshToken: grant.refreshToken ?? account.refreshToken,
      ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
    })
    refused.delete(refusedKey(accountId, account.token))
    refused.delete(refusedKey(accountId, grant.token))
    signedIn.clear()
    await applyStoredAzureCredentials(await accountsOf())
    return { status: 'refreshed', account: saved }
  } catch (error) {
    recordActivityError({ label: 'Azure DevOps: Refresh token', detail: account.organization || account.id, durationMs: Date.now() - started, error })
    if (error instanceof azureClient.AzureRequestError && error.status === 401) {
      refuse({ accountId: account.id, organization: account.organization, token: account.token, method: account.method, login: account.login })
      return { status: 'refused' }
    }
    return { status: 'transient' }
  }
}

function refreshAccount(accountId: string, failedToken?: string): Promise<RefreshOutcome> {
  const existing = refreshing.get(accountId)
  if (existing) return existing
  const promise = refreshAccountOnce(accountId, failedToken).finally(() => {
    if (refreshing.get(accountId) === promise) refreshing.delete(accountId)
  })
  refreshing.set(accountId, promise)
  return promise
}

azureClient.onTokenExpired(async (credential) => {
  const outcome = await refreshAccount(credential.accountId, credential.token)
  if (outcome.status === 'refreshed') {
    return {
      accountId: outcome.account.id,
      organization: credential.organization,
      token: outcome.account.token,
      method: outcome.account.method,
      login: outcome.account.login,
    }
  }
  if (outcome.status === 'transient') throw new Error('Could not reach Microsoft to refresh the token.')
  return null
})

let refreshTimer: ReturnType<typeof setTimeout> | null = null

/** Cancel any scheduled background Azure OAuth token refresh. */
export function stopAzureTokenRefreshTimer(): void {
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
    const outcome = await refreshAccount(account.id, account.token)
    if (outcome.status === 'transient') hadTransient = true
  }
  if (hadTransient && accountStore && !refreshTimer) {
    refreshTimer = setTimeout(() => {
      void refreshDueAccounts()
    }, TRANSIENT_RETRY_DELAY_MS)
    refreshTimer.unref?.()
  }
}

function scheduleTokenRefresh(accounts: readonly StoredAzureAccount[]): void {
  stopAzureTokenRefreshTimer()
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

const orgKey = (organization: string): string => (azureOrgName(organization) ?? organization).toLowerCase()

/** Give opengit's own git commands the tokens of the signed-in Azure DevOps accounts, for HTTPS remotes. */
export async function applyStoredAzureCredentials(accounts: readonly StoredAzureAccount[]): Promise<void> {
  const usable = accounts.filter((account) => !isRefused(account))
  const coveredOrgs = new Set(usable.filter((account) => account.organization).map((account) => orgKey(account.organization)))
  const grants: CredentialGrant[] = []
  const hasGitOverride = Boolean(process.env.OPENGIT_AZURE_GIT_URL?.trim())

  for (const account of usable) {
    if (!account.organization) continue
    for (const url of azureClient.gitCredentialUrls(account.organization)) {
      grants.push({
        url,
        username: 'pat',
        token: account.token,
        auth: 'basic',
        useHttpPath: !hasGitOverride,
      })
    }
  }

  for (const account of usable) {
    if (account.organization) continue
    if (hasGitOverride) {
      if (coveredOrgs.size === 0) {
        for (const url of azureClient.gitCredentialUrls('')) {
          grants.push({ url, username: account.login || 'azure', token: account.token, auth: 'bearer' })
        }
      }
      continue
    }
    if (account.organizations.length > 0) {
      for (const org of account.organizations) {
        if (coveredOrgs.has(orgKey(org))) continue
        for (const url of azureClient.gitCredentialUrls(org)) {
          grants.push({
            url,
            username: account.login || 'azure',
            token: account.token,
            auth: 'bearer',
            useHttpPath: true,
          })
        }
      }
    } else if (coveredOrgs.size === 0) {
      grants.push({ url: 'https://dev.azure.com', username: account.login || 'azure', token: account.token, auth: 'bearer' })
    }
  }

  setGitCredentialSource('azure', grants, core.setGitEnv)
  scheduleTokenRefresh(accounts)
}

/**
 * Ask Azure DevOps whether it still takes each stored token in use, refreshing
 * expiring OAuth tokens first and setting aside those it refuses.
 */
export async function checkStoredAzureTokens(): Promise<boolean> {
  let any = false
  await Promise.all(
    (await usableAccounts()).map(async (account) => {
      if (needsRefresh(account)) {
        const outcome = await refreshAccount(account.id, account.token)
        if (outcome.status === 'refreshed' || outcome.status === 'refused') any = true
        return
      }
      try {
        if (account.organization) {
          await azureClient.connectionData(
            { accountId: account.id, organization: account.organization, token: account.token, method: account.method, login: account.login },
            account.organization,
          )
        } else {
          await azureClient.userProfile(account.token)
        }
        const latest = (await accountsOf()).find((item) => item.id === account.id)
        if (latest && latest.token !== account.token) any = true
      } catch (error) {
        if (error instanceof azureClient.AzureRequestError && error.status === 401 && isRefused(account)) any = true
      }
    }),
  )
  return any
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function gitCredentialUrlPattern(url: string): string {
  const normalized = url.replace(/\/+$/, '')
  const sep = normalized.indexOf('://')
  if (sep < 0) return escapeRegex(normalized)
  const scheme = escapeRegex(normalized.slice(0, sep))
  const rest = escapeRegex(normalized.slice(sep + 3))
  return `${scheme}://(?:[^/@'"\\s]+@)?${rest}`
}

function accountMatchesOutput(output: string, account: { organization: string; organizations?: readonly string[] }): boolean {
  const urls = new Set<string>(azureClient.gitCredentialUrls(account.organization))
  for (const org of account.organizations ?? []) {
    for (const url of azureClient.gitCredentialUrls(org)) urls.add(url)
  }
  return [...urls].some((url) => new RegExp(`${gitCredentialUrlPattern(url)}(?=[/'"\\s]|$)`, 'i').test(output))
}

function accountPlaceLabel(account: { organization: string }): string {
  const name = account.organization ? azureOrgName(account.organization) : null
  return name ? ` to ${name}` : ' to Azure DevOps'
}

/** Pure matcher for `refusedAzureSignInHint`, given the accounts whose tokens Azure DevOps refused. */
export function findRefusedAzureSignInHint(
  output: string,
  refusedAccounts: readonly { organization: string; organizations?: readonly string[]; login: string }[],
): string | undefined {
  const account = refusedAccounts.find((item) => accountMatchesOutput(output, item))
  if (!account) return undefined
  return `Azure DevOps no longer accepts the token opengit was given when ${account.login} signed in${accountPlaceLabel(account)}, and git found no other sign-in to use. Sign in again in Preferences › Azure DevOps.`
}

/** What to tell the user when git could not sign in to an Azure DevOps remote whose token was refused. */
export async function refusedAzureSignInHint(output: string): Promise<string | undefined> {
  return findRefusedAzureSignInHint(output, (await accountsOf()).filter(isRefused))
}

/** Pure matcher for `azureRepositoryAccessHint` when a refused token caused git to fall back to the user's own credentials. */
export function findAzureRefusedAccessHint(
  output: string,
  refusedAccounts: readonly { organization: string; organizations?: readonly string[]; login: string }[],
): string | undefined {
  if (!/TF401019|Permission denied|Repository not found|returned error: 403/i.test(output)) return undefined
  const account = refusedAccounts.find((item) => accountMatchesOutput(output, item))
  if (!account) return undefined
  return `Azure DevOps no longer accepts the token opengit was given when ${account.login} signed in${accountPlaceLabel(account)}, so git fell back to your own credentials. Sign in again in Preferences › Azure DevOps.`
}

/** What to tell the user when git failed because a refused Azure DevOps token caused fallback to the user's own credentials. */
export async function azureRepositoryAccessHint(output: string): Promise<string | undefined> {
  return findAzureRefusedAccessHint(output, (await accountsOf()).filter(isRefused))
}

async function credentialFor(organization: string): Promise<azureClient.AzureCredential | null> {
  const accounts = await usableAccounts()
  const orgAccount = accounts.find((account) => account.organization && sameAzureOrganization(account.organization, organization))
  const oauthAccounts = accounts.filter((account) => !account.organization)
  const account =
    orgAccount ??
    oauthAccounts.find((item) => item.organizations.some((org) => sameAzureOrganization(org, organization))) ??
    oauthAccounts[0]
  if (!account) return null
  if (needsRefresh(account)) {
    const outcome = await refreshAccount(account.id, account.token)
    if (outcome.status === 'refreshed') {
      const fresh = outcome.account
      return { accountId: fresh.id, organization, token: fresh.token, method: fresh.method, login: fresh.login }
    }
    if (outcome.status === 'refused') return null
  }
  return { accountId: account.id, organization, token: account.token, method: account.method, login: account.login }
}

// ---------------------------------------------------------------------------
// `az` CLI fallback & API wiring
// ---------------------------------------------------------------------------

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
  if (!cli) throw new Error('Sign in to Azure DevOps in Preferences › Azure DevOps, or install the Azure CLI (az) from aka.ms/azure-cli and run "az devops login".')
  return runAz(args)
}

/** Who the tool or token is signed in to an organization as, asked of the service once in a while. */
async function meOf(organization: string, credential: azureClient.AzureCredential | null = null): Promise<{ id: string; name: string }> {
  const key = credential ? `${organization}\n${credential.token}` : organization
  const cached = signedIn.get(key)
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.me
  const me = credential
    ? await azureClient.connectionData(credential, organization)
    : parseSignedIn((await az(['devops', 'invoke', '--org', organization, '--area', 'location', '--resource', 'connectionData', '--api-version', '7.1-preview.1', '--output', 'json'])).stdout)
  if (!me) throw new Error('Azure DevOps did not say who is signed in.')
  signedIn.set(key, { me, at: Date.now() })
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

async function connect(repoPath: string): Promise<ForgeConnection & { repo: AzureRepo | null; credential: azureClient.AzureCredential | null }> {
  const repo = await repoOf(repoPath)
  if (!repo) return { ready: false, reason: 'Available for repositories on Azure DevOps.', slug: null, login: '', repo: null, credential: null }
  const connection = { slug: azureSlug(repo), repo }
  const credential = await credentialFor(repo.organization)
  if (credential) {
    const me = await meOf(repo.organization, credential).then(
      (who) => who,
      (error: Error) => ({ error }),
    )
    if ('error' in me) return { ...connection, ready: false, login: '', reason: me.error.message, credential: null }
    return { ...connection, ready: true, login: me.name || credential.login || 'Azure DevOps', reason: '', credential }
  }
  if (!(await findExecutable('az'))) {
    return {
      ...connection,
      ready: false,
      login: '',
      reason: 'Sign in to Azure DevOps in Preferences › Azure DevOps, or install the Azure CLI (az) and its Azure DevOps extension, then run "az devops login".',
      credential: null,
    }
  }
  // Asked who is signed in. Where nobody is, the tool says so itself, and that is the reason.
  const me = await meOf(repo.organization, null).then(
    (who) => who,
    (error: Error) => ({ error }),
  )
  if ('error' in me) return { ...connection, ready: false, login: '', reason: me.error.message, credential: null }
  return { ...connection, ready: true, login: me.name, reason: '', credential: null }
}

const parse = (output: string): unknown => JSON.parse(output.replace(/^\uFEFF/, ''))

/** Where the Azure DevOps integration finds what it needs of the app. */
export interface AzureContext {
  /** The accounts signed in to in Preferences. Without it, `az` alone is used. */
  accounts?: AzureAccountStore
}

/** A Microsoft sign-in through the browser under way, which `finishDeviceSignIn` waits for. */
interface PendingSignIn {
  code: azureClient.AzureDeviceCode
  clientId: string
  tenant: string
  abort: AbortController
}

export function createAzureApi(context: AzureContext = {}): AzureApi {
  const store = context.accounts
  accountStore = store ?? null
  accountsOf = store ? () => store.list() : async () => []
  void accountsOf().then(scheduleTokenRefresh).catch(() => undefined)
  let pending: PendingSignIn | null = null

  const changed = async (): Promise<void> => {
    signedIn.clear()
    await applyStoredAzureCredentials(await accountsOf())
  }

  /** The repository on the service and the user signed in there, or why not. */
  const connected = async (repoPath: string): Promise<{ repo: AzureRepo; me: string; credential: azureClient.AzureCredential | null }> => {
    const connection = await connect(repoPath)
    if (!connection.repo) throw new Error('This repository is not hosted on Azure DevOps.')
    if (!connection.ready) throw new Error(connection.reason)
    return { repo: connection.repo, me: (await meOf(connection.repo.organization, connection.credential)).id, credential: connection.credential }
  }

  const view = async (repoPath: string, number: number): Promise<IssueDetails> => {
    if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of a work item.`)
    const { repo, me, credential } = await connected(repoPath)
    const item = credential
      ? await azureClient.getWorkItem(credential, repo, number)
      : (parse((await az(['boards', 'work-item', 'show', '--id', String(number), '--org', repo.organization, '--output', 'json'])).stdout) as AzureWorkItem)
    // Its comments have no command of their own: the REST resource is asked for as it is. Failing there is said so, as the work item still reads.
    const comments = await (
      credential
        ? azureClient.listWorkItemComments(credential, repo, number)
        : az([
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
          ]).then((output) => parse(output.stdout))
    ).then(
      (listed) => ({ listed, failure: '' }),
      (error: Error) => ({ listed: [], failure: error.message }),
    )
    // The states its type allows, as the service tells of them, for where it may be moved to; not had, it is simply not offered.
    const typeName = text(field(item, 'System.WorkItemType'))
    const type = await (
      credential
        ? azureClient.getWorkItemType(credential, repo, typeName)
        : az([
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
            `type=${typeName}`,
            '--api-version',
            '7.1',
            '--output',
            'json',
          ]).then((output) => parse(output.stdout) as unknown)
    ).catch(() => null)
    const details = toIssueDetails(item, comments.listed, repo, me, type ? statesOf(type) : [], type)
    return comments.failure ? { ...details, commentsUnavailable: comments.failure } : details
  }

  return {
    async connection(repoPath) {
      const { repo: _repo, credential: _credential, ...connection } = await connect(repoPath)
      return connection
    },

    async listPullRequests(repoPath, query: AzurePullRequestQuery) {
      const { repo, me, credential } = await connected(repoPath)
      const listed = credential
        ? await azureClient.listPullRequests(credential, repo, query)
        : ((parse((await az(pullRequestListArgs(repo, query))).stdout) as AzurePullRequest[]) ?? [])
      // The tool is not asked for words: they are looked for in titles, as the search of the web list is.
      const words = query.text.toLowerCase().split(/\s+/).filter(Boolean)
      return listed.filter((request) => words.every((word) => request.title?.toLowerCase().includes(word))).map((request) => toPullRequest(request, repo, me))
    },

    async createPullRequest(repoPath, input) {
      const { repo, me, credential } = await connected(repoPath)
      const request = credential
        ? await azureClient.createPullRequest(credential, repo, input)
        : (parse(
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
          ) as AzurePullRequest)
      return toPullRequest(request, repo, me)
    },

    async listIssues(repoPath, query: AzureIssueQuery) {
      const { repo, credential } = await connected(repoPath)
      const wiql = workItemQuery(query, repo.project)
      const listed = credential
        ? await azureClient.listWorkItems(credential, repo, wiql)
        : ((parse((await az(['boards', 'query', '--wiql', wiql, '--org', repo.organization, '--project', repo.project, '--output', 'json'])).stdout) as AzureWorkItem[]) ?? [])
      return listed.map((item) => toIssue(item, repo))
    },

    viewIssue: view,

    async createIssue(repoPath, input) {
      if (input.images?.length) {
        throw new Error('Attaching images when creating Azure DevOps work items is not supported.')
      }
      const { repo, me, credential } = await connected(repoPath)
      // A work item is of a type, and each process of Azure Boards has a Task.
      const item = credential
        ? await azureClient.createWorkItem(credential, repo, input)
        : (parse(
            (await az(['boards', 'work-item', 'create', '--type', 'Task', '--title', input.title, '--description', input.body, '--org', repo.organization, '--project', repo.project, '--output', 'json'])).stdout,
          ) as AzureWorkItem)
      return toIssueDetails(item, [], repo, me)
    },

    async commentOnIssue(repoPath, number, body) {
      const { repo, credential } = await connected(repoPath)
      if (credential) await azureClient.commentOnWorkItem(credential, repo, number, body)
      else await az(['boards', 'work-item', 'update', '--id', String(number), '--discussion', body, '--org', repo.organization, '--output', 'none'])
      return view(repoPath, number)
    },

    async moveWorkItem(repoPath, number, state) {
      const { repo, credential } = await connected(repoPath)
      if (!state.trim()) throw new Error('Name the state to move the work item to.')
      if (credential) await azureClient.updateWorkItemState(credential, repo, number, state)
      else await az(['boards', 'work-item', 'update', '--id', String(number), '--state', state, '--org', repo.organization, '--output', 'none'])
      return view(repoPath, number)
    },

    async updateIssue(repoPath, number, input) {
      if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of a work item.`)
      const { repo, credential } = await connected(repoPath)
      if (credential) {
        await azureClient.updateWorkItem(credential, repo, number, input)
      } else {
        const args = workItemUpdateArgs(repo.organization, number, input)
        if (args.length > 0) await az(args)
      }
      return view(repoPath, number)
    },

    async deleteIssue(repoPath, number) {
      if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of a work item.`)
      const { repo, credential } = await connected(repoPath)
      const snapshot = await view(repoPath, number)
      if (credential) {
        await azureClient.deleteWorkItem(credential, repo, number)
      } else {
        await az(workItemDeleteArgs(repo.organization, number))
      }
      return snapshot
    },

    async issueEditOptions(repoPath, number) {
      if (!Number.isInteger(number) || number <= 0) throw new Error(`"${number}" is not the number of a work item.`)
      const { repo, credential } = await connected(repoPath)
      const labels = credential ? await azureClient.listWorkItemTags(credential, repo).catch(() => []) : []
      return {
        labels,
        assignees: [],
        singleAssignee: true,
        allowCustomLabels: true,
        allowCustomAssignees: true,
      }
    },

    /** The active pull requests of several repositories, for the Launchpad. */
    async listPullRequestsAcross(repoPaths) {
      return gathered(repoPaths, async (repoPath) => {
        const { repo, me, credential } = await connected(repoPath)
        const query: AzurePullRequestQuery = { status: 'active', args: [], text: '' }
        const listed = credential
          ? await azureClient.listPullRequests(credential, repo, query)
          : ((parse((await az(pullRequestListArgs(repo, query))).stdout) as AzurePullRequest[]) ?? [])
        return listed.map((request) => toPullRequest(request, repo, me))
      })
    },

    /** The work items assigned to the signed-in user across several repositories, for the Launchpad. */
    async listIssuesAcross(repoPaths) {
      return gathered(repoPaths, async (repoPath) => {
        const { repo, credential } = await connected(repoPath)
        const wiql = workItemQuery({ filter: '', mine: true }, repo.project)
        const found = credential
          ? await azureClient.listWorkItems(credential, repo, wiql)
          : ((parse((await az(['boards', 'query', '--wiql', wiql, '--org', repo.organization, '--project', repo.project, '--output', 'json'])).stdout) as AzureWorkItem[]) ?? [])
        return found.map((item) => toIssue(item, repo))
      })
    },

    async accounts(): Promise<AzureAccounts> {
      const accounts = (await accountsOf()).map(publicAccount)
      return { accounts, deviceFlow: azureClient.oauthClientId() !== '' }
    },

    async organizations(): Promise<AzureOrganization[]> {
      const usable = await usableAccounts()
      const byOrg = new Map<string, AzureOrganization>()
      for (const account of usable) {
        if (!account.organization) continue
        const key = orgKey(account.organization)
        byOrg.set(key, {
          organization: account.organization,
          name: azureOrgName(account.organization) ?? account.organization,
          login: account.login,
        })
      }
      for (const account of usable) {
        if (account.organization) continue
        for (const org of account.organizations) {
          const key = orgKey(org)
          if (byOrg.has(key)) continue
          byOrg.set(key, {
            organization: org,
            name: azureOrgName(org) ?? org,
            login: account.login,
          })
        }
      }
      return [...byOrg.values()].sort((a, b) => a.name.localeCompare(b.name))
    },

    async listRepositories(organization) {
      const org = normalizeAzureOrganization(organization)
      if (!org) throw new Error(`"${organization}" is not the name or address of an Azure DevOps organization.`)
      const credential = await credentialFor(org)
      if (!credential) throw new Error('Sign in to Azure DevOps in Preferences › Azure DevOps.')
      return azureClient.listRepositories(credential, org)
    },

    async signInWithToken({ organization, token }) {
      if (!store) throw new Error('Accounts cannot be kept here.')
      const org = normalizeAzureOrganization(organization)
      if (!org) throw new Error(`"${organization}" is not the name or address of an Azure DevOps organization.`)
      const trimmed = token.trim()
      if (!trimmed) throw new Error('Paste a personal access token to sign in with.')
      const id = org.toLowerCase()
      const owner = await azureClient.connectionData({ accountId: id, organization: org, token: trimmed, method: 'token' }, org)
      refused.delete(refusedKey(id, trimmed))
      const saved = await store.save({
        id,
        organization: org,
        organizations: [org],
        login: owner.name || azureOrgName(org) || 'Azure DevOps',
        method: 'token',
        token: trimmed,
      })
      await changed()
      return publicAccount(saved)
    },

    async startDeviceSignIn() {
      const clientId = azureClient.oauthClientId()
      if (!clientId) throw new Error('Signing in with Microsoft needs an Entra ID client ID, which this build does not have. Paste a personal access token instead.')
      const tenant = azureClient.oauthTenant()
      pending?.abort.abort()
      const code = await azureClient.requestDeviceCode(clientId, tenant)
      pending = { code, clientId, tenant, abort: new AbortController() }
      return { userCode: code.userCode, verificationUri: code.verificationUri, expiresAt: code.expiresAt }
    },

    async finishDeviceSignIn() {
      if (!store) throw new Error('Accounts cannot be kept here.')
      const signIn = pending
      if (!signIn) throw new Error('No sign-in is under way.')
      try {
        const grant = await azureClient.pollDeviceToken(signIn.clientId, signIn.tenant, signIn.code, signIn.abort.signal)
        const profile = await azureClient.userProfile(grant.token)
        const organizations = await azureClient.userOrganizations(grant.token, profile.id).catch(() => [])
        const id = 'dev.azure.com'
        refused.delete(refusedKey(id, grant.token))
        const saved = await store.save({
          id,
          organization: '',
          organizations,
          login: profile.displayName || profile.emailAddress || 'Microsoft account',
          method: 'oauth',
          tenant: signIn.tenant,
          token: grant.token,
          ...(grant.refreshToken ? { refreshToken: grant.refreshToken } : {}),
          ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
        })
        await changed()
        return publicAccount(saved)
      } catch (error) {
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

    async signOut(id) {
      if (!store) return
      await store.remove(id)
      await changed()
    },
  }
}
