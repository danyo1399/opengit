/**
 * Azure DevOps reached with a token opengit holds, through Azure DevOps's REST
 * API: what the `az` CLI does for opengit where no account is signed in in
 * Preferences. Also the Microsoft Entra ID OAuth 2.0 device code flow, by which
 * a token is obtained through the browser without a client secret.
 *
 * Addresses are read when used so tests can point them at stand-ins:
 * `OPENGIT_AZURE_API_URL`, `OPENGIT_AZURE_VSSPS_URL`,
 * `OPENGIT_AZURE_LOGIN_URL`, `OPENGIT_AZURE_GIT_URL`.
 */
import { AZURE_LIST_LIMIT, WORK_ITEM_FIELD_NAMES, azureOrgName, type AzurePullRequestQuery, type AzureRepo } from '../shared/azure'
import type { CreatePullRequestInput, GitHubRepository, IssueLabelOption, UpdateIssueInput } from '../shared/types'
import { pooled } from './concurrency'
import type { AzureIdentity, AzurePullRequest, AzureWorkItem } from './azure'

/**
 * The well-known Microsoft Entra ID public client ID for Azure CLI, which is
 * pre-authorized for Azure DevOps Services (`499b84ac-1321-427f-aa17-267ca6975798`)
 * and supports the OAuth 2.0 device code flow without a client secret.
 * `OPENGIT_AZURE_CLIENT_ID` overrides it.
 */
export const AZURE_OAUTH_CLIENT_ID = '04b07795-8ddb-461a-bbee-02f9e1bf7b46'

/** The global Microsoft Entra ID resource ID for Azure DevOps Services. */
export const AZURE_DEVOPS_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798'

/** Delegated scopes requested during the Microsoft device code flow. */
export const OAUTH_SCOPES = `${AZURE_DEVOPS_RESOURCE}/.default offline_access`

/** The client ID the device flow uses, or empty when disabled. */
export const oauthClientId = (): string => (process.env.OPENGIT_AZURE_CLIENT_ID ?? AZURE_OAUTH_CLIENT_ID).trim()

/** The Microsoft Entra tenant segment used for device-code sign-in. */
export const oauthTenant = (): string => (process.env.OPENGIT_AZURE_TENANT_ID ?? 'common').trim() || 'common'

/** The root URL of Azure DevOps's REST API for `organization`. */
export function orgRoot(organization: string): string {
  const override = process.env.OPENGIT_AZURE_API_URL?.trim()
  if (override) {
    const org = azureOrgName(organization) ?? organization.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
    return `${override.replace(/\/+$/, '')}/${encodeURIComponent(org)}`
  }
  return organization.replace(/\/+$/, '')
}

/** Where global Azure DevOps profile and account-membership APIs live. */
export const vsspsRoot = (): string => (process.env.OPENGIT_AZURE_VSSPS_URL ?? 'https://app.vssps.visualstudio.com').replace(/\/+$/, '')

/** Where Microsoft Entra ID sign-in endpoints live. */
export const loginRoot = (): string => (process.env.OPENGIT_AZURE_LOGIN_URL ?? 'https://login.microsoftonline.com').replace(/\/+$/, '')

/**
 * The HTTPS addresses under which git is given a credential for `organization`.
 * Covers both `dev.azure.com/{org}` and `{org}.visualstudio.com`.
 */
export function gitCredentialUrls(organization: string): string[] {
  const override = process.env.OPENGIT_AZURE_GIT_URL?.trim()
  if (override) return [override.replace(/\/+$/, '')]
  if (!organization) return ['https://dev.azure.com']
  const org = azureOrgName(organization)
  if (!org) return [organization.replace(/\/+$/, '')]
  return [`https://dev.azure.com/${org}`, `https://${org}.visualstudio.com`]
}

/** A failure Azure DevOps or Microsoft Entra ID answered with, phrased for the user. */
export class AzureRequestError extends Error {
  override name = 'AzureRequestError'
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

/** A signed-in Azure DevOps account credential to make requests with. */
export interface AzureCredential {
  accountId: string
  organization: string
  token: string
  method: 'oauth' | 'token'
  login?: string
}

/** An OAuth token grant returned by Microsoft Entra ID's device or refresh-token flow. */
export interface AzureOAuthTokenGrant {
  token: string
  refreshToken?: string
  expiresAt?: number
}

/** What Microsoft Entra ID answers to a request for a device code. */
export interface AzureDeviceCode {
  deviceCode: string
  userCode: string
  verificationUri: string
  interval: number
  expiresAt: number
}

const authHeader = (token: string, method: 'oauth' | 'token'): string =>
  method === 'oauth' ? `Bearer ${token}` : `Basic ${Buffer.from(`:${token}`, 'utf8').toString('base64')}`

const headers = (token: string, method: 'oauth' | 'token', extra: Record<string, string> = {}): Record<string, string> => ({
  Accept: 'application/json',
  Authorization: authHeader(token, method),
  'User-Agent': 'opengit',
  'X-TFS-FedAuthRedirect': 'Suppress',
  ...extra,
})

const normalizeSpace = (value: unknown): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '')

const isHtmlResponse = (body: string, contentType: string): boolean =>
  /text\/html/i.test(contentType) || /^\s*(?:<!doctype\s+html|<html)\b/i.test(body)

function failure(status: number, body: string, target: string): AzureRequestError {
  if (status === 401 || status === 203) {
    return new AzureRequestError(`Azure DevOps did not accept opengit's token for ${target}. Sign in again in Preferences › Azure DevOps.`, 401)
  }
  let said = ''
  try {
    const parsed = JSON.parse(body) as { message?: unknown; typeName?: unknown }
    said = normalizeSpace(parsed.message)
  } catch {
    said = normalizeSpace(body).slice(0, 200)
  }
  return new AzureRequestError(`Azure DevOps answered ${status}${said ? `: ${said}` : ''}`, status)
}

/** Told of each token Azure DevOps refused, so that it is used no more. */
let tokenRefused: (credential: AzureCredential) => void = () => undefined

export function onTokenRefused(listener: (credential: AzureCredential) => void): void {
  tokenRefused = listener
}

/** Called on HTTP 401/203 to try refreshing an expired OAuth token before marking it refused. */
export type AzureTokenRefresher = (credential: AzureCredential) => Promise<AzureCredential | null>

let tokenExpired: AzureTokenRefresher = async () => null

export function onTokenExpired(refresher: AzureTokenRefresher | null): void {
  tokenExpired = refresher ?? (async () => null)
}

function failed(status: number, text: string, credential: AzureCredential): AzureRequestError {
  const effectiveStatus = status === 203 ? 401 : status
  if (effectiveStatus === 401) tokenRefused(credential)
  return failure(effectiveStatus, text, credential.organization || 'Azure DevOps')
}

async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
  let response = await fetch(url, init)
  if ([502, 503, 504].includes(response.status)) {
    await new Promise((resolve) => setTimeout(resolve, 1500))
    response = await fetch(url, init)
  }
  return response
}

/** Make a request of the Azure DevOps REST API, retrying once on transient 5xx and refreshing expired OAuth tokens. */
async function rest<T>(
  credential: AzureCredential,
  baseUrl: string,
  path: string,
  options: { method?: string; body?: unknown; contentType?: string } = {},
  retried = false,
): Promise<T> {
  const method = options.method ?? 'GET'
  const extra: Record<string, string> = options.body === undefined ? {} : { 'Content-Type': options.contentType ?? 'application/json' }
  const response = await fetchWithRetry(`${baseUrl}${path}`, {
    method,
    headers: headers(credential.token, credential.method, extra),
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(45_000),
  })
  const text = await response.text()
  const contentType = response.headers.get('content-type') ?? ''
  // Azure DevOps returns 203 Non-Authoritative Information (or an HTML sign-in page) when a PAT or bearer token is invalid/expired.
  const unauthorized = response.status === 401 || response.status === 203 || (response.ok && isHtmlResponse(text, contentType))
  if (unauthorized) {
    if (!retried) {
      let refreshed: AzureCredential | null = null
      try {
        refreshed = await tokenExpired(credential)
      } catch {
        throw failure(401, text, credential.organization || 'Azure DevOps')
      }
      if (refreshed) return rest<T>(refreshed, baseUrl, path, options, true)
    }
    throw failed(401, text, credential)
  }
  if (!response.ok) throw failed(response.status, text, credential)
  return (text ? JSON.parse(text) : null) as T
}

// ---------------------------------------------------------------------------
// Microsoft Entra ID device code flow & refresh
// ---------------------------------------------------------------------------

async function postForm(url: string, form: Record<string, string>, signal?: AbortSignal): Promise<{ status: number; body: Record<string, unknown> }> {
  const send = (): Promise<Response> =>
    fetch(url, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'opengit' },
      body: new URLSearchParams(form).toString(),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    })
  let response = await send()
  if ([502, 503, 504].includes(response.status)) {
    await wait(1500, signal)
    if (signal?.aborted) throw new AzureRequestError('The sign-in was cancelled.', 0)
    response = await send()
  }
  if (!response.ok && response.status >= 500) {
    throw new AzureRequestError(`Microsoft answered ${response.status} to the sign-in.`, response.status)
  }
  const text = await response.text()
  let parsed: Record<string, unknown> = {}
  try {
    parsed = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new AzureRequestError(`Microsoft answered ${response.status} to the sign-in.`, response.status)
  }
  return { status: response.status, body: parsed }
}

/** Parse an OAuth token grant (`access_token`, optional `refresh_token`, and lifetime) from Entra ID's JSON response. */
export function parseTokenGrant(answer: Record<string, unknown>, now = Date.now()): AzureOAuthTokenGrant | null {
  if (typeof answer.access_token !== 'string' || !answer.access_token) return null
  const grant: AzureOAuthTokenGrant = { token: answer.access_token }
  if (typeof answer.refresh_token === 'string' && answer.refresh_token) grant.refreshToken = answer.refresh_token
  const expiresIn = typeof answer.expires_in === 'string' ? Number(answer.expires_in) : answer.expires_in
  if (typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0) {
    grant.expiresAt = now + expiresIn * 1000
  }
  return grant
}

function deviceError(code: string, description?: unknown): string {
  switch (code) {
    case 'authorization_declined':
    case 'access_denied':
      return 'The sign-in was declined in the browser.'
    case 'expired_token':
      return 'The code expired before it was entered. Sign in again.'
    case 'bad_verification_code':
      return 'Microsoft did not recognize the verification code. Sign in again.'
    case 'invalid_grant':
    case 'interaction_required':
      return 'Your Microsoft session expired. Sign in again in Preferences › Azure DevOps.'
    default:
      return typeof description === 'string' && description ? normalizeSpace(description) : `Microsoft could not sign you in (${code}).`
  }
}

/** Request a device code from Microsoft Entra ID for the user to enter in their browser. */
export async function requestDeviceCode(clientId: string, tenant = oauthTenant(), scope = OAUTH_SCOPES): Promise<AzureDeviceCode> {
  const { body } = await postForm(`${loginRoot()}/${encodeURIComponent(tenant)}/oauth2/v2.0/devicecode`, {
    client_id: clientId,
    scope,
  })
  if (typeof body.error === 'string') throw new AzureRequestError(deviceError(body.error, body.error_description), 400)
  if (typeof body.device_code !== 'string' || typeof body.user_code !== 'string' || typeof body.verification_uri !== 'string') {
    throw new AzureRequestError('Microsoft did not give a code to sign in with.', 200)
  }
  const interval = typeof body.interval === 'number' && body.interval >= 0 ? body.interval : 5
  const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 900
  return {
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUri: body.verification_uri,
    interval,
    expiresAt: Date.now() + expiresIn * 1000,
  }
}

/**
 * Poll Microsoft Entra ID until the user completes or declines sign-in.
 * Entra ID returns HTTP 400 with `error: "authorization_pending"` or `"slow_down"` while waiting.
 */
export async function pollDeviceToken(
  clientId: string,
  tenant: string,
  code: AzureDeviceCode,
  signal: AbortSignal,
  sleep = (ms: number) => wait(ms, signal),
): Promise<AzureOAuthTokenGrant> {
  let interval = code.interval
  for (;;) {
    await sleep(interval * 1000)
    if (signal.aborted) throw new AzureRequestError('The sign-in was cancelled.', 0)
    if (Date.now() > code.expiresAt) throw new AzureRequestError(deviceError('expired_token'), 400)
    const { body } = await postForm(
      `${loginRoot()}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
      {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: clientId,
        device_code: code.deviceCode,
      },
      signal,
    )
    const grant = parseTokenGrant(body)
    if (grant) return grant
    const error = typeof body.error === 'string' ? body.error : 'unknown'
    if (error === 'authorization_pending') continue
    if (error === 'slow_down') {
      interval += 5
      continue
    }
    throw new AzureRequestError(deviceError(error, body.error_description), 400)
  }
}

/** Exchange an Entra ID refresh token for a fresh access token without a client secret. */
export async function refreshOAuthToken(clientId: string, tenant: string, refreshToken: string, scope = OAUTH_SCOPES): Promise<AzureOAuthTokenGrant> {
  const { body } = await postForm(`${loginRoot()}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: refreshToken,
    scope,
  })
  const grant = parseTokenGrant(body)
  if (grant) return grant
  const error = typeof body.error === 'string' ? body.error : 'unknown'
  const status = error === 'invalid_grant' || error === 'expired_token' || error === 'interaction_required' || error === 'access_denied' ? 401 : 400
  throw new AzureRequestError(deviceError(error, body.error_description), status)
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
    function done(): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
  })
}

// ---------------------------------------------------------------------------
// Identity & organization discovery
// ---------------------------------------------------------------------------

/** Connection identity on an organization, returning the org-scoped user GUID and display name. */
export async function connectionData(credential: AzureCredential, organization: string): Promise<{ id: string; name: string }> {
  const payload = await rest<{ authenticatedUser?: { id?: unknown; providerDisplayName?: unknown } }>(
    credential,
    orgRoot(organization),
    '/_apis/connectionData?api-version=7.1-preview.1',
  )
  const user = payload?.authenticatedUser
  if (!user || typeof user.id !== 'string' || !user.id || user.providerDisplayName === 'Anonymous') {
    throw failed(401, '', credential)
  }
  return { id: user.id, name: typeof user.providerDisplayName === 'string' ? user.providerDisplayName : '' }
}

/** The signed-in Microsoft user's global Azure DevOps profile (for OAuth sign-in). */
export async function userProfile(token: string): Promise<{ id: string; displayName: string; emailAddress: string }> {
  const credential: AzureCredential = { accountId: 'dev.azure.com', organization: '', token, method: 'oauth' }
  const profile = await rest<{ id?: unknown; displayName?: unknown; emailAddress?: unknown }>(
    credential,
    vsspsRoot(),
    '/_apis/profile/profiles/me?api-version=7.1',
  )
  if (typeof profile?.id !== 'string' || !profile.id) {
    throw new AzureRequestError('Azure DevOps did not return a user profile.', 200)
  }
  return {
    id: profile.id,
    displayName: typeof profile.displayName === 'string' ? profile.displayName : '',
    emailAddress: typeof profile.emailAddress === 'string' ? profile.emailAddress : '',
  }
}

/** Organizations the Microsoft user belongs to, returned as canonical `https://dev.azure.com/{org}` URLs. */
export async function userOrganizations(token: string, memberId: string): Promise<string[]> {
  const credential: AzureCredential = { accountId: 'dev.azure.com', organization: '', token, method: 'oauth' }
  const payload = await rest<{ value?: { accountName?: unknown }[] }>(
    credential,
    vsspsRoot(),
    `/_apis/accounts?memberId=${encodeURIComponent(memberId)}&api-version=7.1`,
  )
  const seen = new Set<string>()
  const orgs: string[] = []
  for (const item of payload?.value ?? []) {
    if (typeof item?.accountName !== 'string' || !item.accountName.trim()) continue
    const org = `https://dev.azure.com/${item.accountName.trim()}`
    const key = org.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    orgs.push(org)
  }
  return orgs.sort((a, b) => a.localeCompare(b))
}

// ---------------------------------------------------------------------------
// Pull requests, work items, and repositories
// ---------------------------------------------------------------------------

const enc = encodeURIComponent
const refOf = (branch: string): string => (branch.startsWith('refs/heads/') ? branch : `refs/heads/${branch}`)

function identityMatches(identity: AzureIdentity | null | undefined, filter: string): boolean {
  if (!identity) return false
  const needle = filter.toLowerCase()
  return (
    (identity.displayName ?? '').toLowerCase().includes(needle) ||
    (identity.uniqueName ?? '').toLowerCase().includes(needle) ||
    (identity.id ?? '').toLowerCase() === needle
  )
}

/** Pull requests of a repository, narrowed by `query`. */
export async function listPullRequests(credential: AzureCredential, repo: AzureRepo, query: AzurePullRequestQuery): Promise<AzurePullRequest[]> {
  const params = new URLSearchParams({
    'searchCriteria.status': query.status,
    $top: String(AZURE_LIST_LIMIT),
    'api-version': '7.1',
  })
  let creatorFilter = ''
  let reviewerFilter = ''
  for (let i = 0; i < query.args.length; i += 2) {
    const flag = query.args[i]
    const value = query.args[i + 1] ?? ''
    if (!value) continue
    if (flag === '--source-branch') params.set('searchCriteria.sourceRefName', refOf(value))
    else if (flag === '--target-branch') params.set('searchCriteria.targetRefName', refOf(value))
    else if (flag === '--creator') creatorFilter = value
    else if (flag === '--reviewer') reviewerFilter = value
  }
  const path = `/${enc(repo.project)}/_apis/git/repositories/${enc(repo.repository)}/pullrequests?${params}`
  const payload = await rest<{ value?: AzurePullRequest[] }>(credential, orgRoot(repo.organization), path)
  let items = payload?.value ?? []
  if (creatorFilter) items = items.filter((pr) => identityMatches(pr.createdBy, creatorFilter))
  if (reviewerFilter) items = items.filter((pr) => (pr.reviewers ?? []).some((reviewer) => identityMatches(reviewer, reviewerFilter)))
  return items
}

/** Create a pull request in `repo`. */
export async function createPullRequest(credential: AzureCredential, repo: AzureRepo, input: CreatePullRequestInput): Promise<AzurePullRequest> {
  const path = `/${enc(repo.project)}/_apis/git/repositories/${enc(repo.repository)}/pullrequests?api-version=7.1`
  return rest<AzurePullRequest>(credential, orgRoot(repo.organization), path, {
    method: 'POST',
    body: {
      sourceRefName: refOf(input.head),
      targetRefName: refOf(input.base),
      title: input.title,
      description: input.body,
      isDraft: input.draft,
    },
  })
}

/** Execute a WIQL query and hydrate the matching work items in the order WIQL returned them. */
export async function listWorkItems(credential: AzureCredential, repo: AzureRepo, wiql: string): Promise<AzureWorkItem[]> {
  const wiqlResult = await rest<{ workItems?: { id?: number }[] }>(
    credential,
    orgRoot(repo.organization),
    `/${enc(repo.project)}/_apis/wit/wiql?$top=${AZURE_LIST_LIMIT}&api-version=7.1`,
    { method: 'POST', body: { query: wiql } },
  )
  const ids = (wiqlResult?.workItems ?? []).map((item) => item.id).filter((id): id is number => typeof id === 'number')
  if (ids.length === 0) return []
  const fields = WORK_ITEM_FIELD_NAMES.join(',')
  const batch = await rest<{ value?: AzureWorkItem[] }>(
    credential,
    orgRoot(repo.organization),
    `/${enc(repo.project)}/_apis/wit/workitems?ids=${ids.join(',')}&fields=${encodeURIComponent(fields)}&api-version=7.1`,
  )
  const byId = new Map((batch?.value ?? []).map((item) => [item.id, item]))
  return ids.map((id) => byId.get(id)).filter((item): item is AzureWorkItem => item !== undefined)
}

export async function getWorkItem(credential: AzureCredential, repo: AzureRepo, id: number): Promise<AzureWorkItem> {
  return rest<AzureWorkItem>(credential, orgRoot(repo.organization), `/${enc(repo.project)}/_apis/wit/workitems/${id}?api-version=7.1`)
}

export async function listWorkItemComments(credential: AzureCredential, repo: AzureRepo, id: number): Promise<unknown> {
  return rest<unknown>(
    credential,
    orgRoot(repo.organization),
    `/${enc(repo.project)}/_apis/wit/workitems/${id}/comments?order=asc&$top=200&api-version=7.1-preview.4`,
  )
}

export async function getWorkItemType(credential: AzureCredential, repo: AzureRepo, typeName: string): Promise<unknown> {
  return rest<unknown>(
    credential,
    orgRoot(repo.organization),
    `/${enc(repo.project)}/_apis/wit/workitemtypes/${enc(typeName)}?api-version=7.1`,
  )
}

export async function createWorkItem(credential: AzureCredential, repo: AzureRepo, input: { title: string; body: string }): Promise<AzureWorkItem> {
  const patch: { op: string; path: string; value: unknown }[] = [{ op: 'add', path: '/fields/System.Title', value: input.title }]
  if (input.body) patch.push({ op: 'add', path: '/fields/System.Description', value: input.body })
  return rest<AzureWorkItem>(credential, orgRoot(repo.organization), `/${enc(repo.project)}/_apis/wit/workitems/$Task?api-version=7.1`, {
    method: 'POST',
    contentType: 'application/json-patch+json',
    body: patch,
  })
}

export async function commentOnWorkItem(credential: AzureCredential, repo: AzureRepo, id: number, body: string): Promise<void> {
  await rest(credential, orgRoot(repo.organization), `/${enc(repo.project)}/_apis/wit/workitems/${id}/comments?api-version=7.1-preview.4`, {
    method: 'POST',
    body: { text: body },
  })
}

export async function updateWorkItemState(credential: AzureCredential, repo: AzureRepo, id: number, state: string): Promise<void> {
  await rest(credential, orgRoot(repo.organization), `/${enc(repo.project)}/_apis/wit/workitems/${id}?api-version=7.1`, {
    method: 'PATCH',
    contentType: 'application/json-patch+json',
    body: [{ op: 'add', path: '/fields/System.State', value: state }],
  })
}

/** Update a work item's title, description, tags, or assignee via Azure DevOps REST JSON Patch. */
export async function updateWorkItem(credential: AzureCredential, repo: AzureRepo, id: number, input: UpdateIssueInput): Promise<void> {
  if (input.title !== undefined && !input.title.trim()) {
    throw new Error('Work item title cannot be empty.')
  }
  const patch: { op: string; path: string; value: unknown }[] = []
  if (input.title !== undefined) patch.push({ op: 'add', path: '/fields/System.Title', value: input.title.trim() })
  if (input.body !== undefined) patch.push({ op: 'add', path: '/fields/System.Description', value: input.body })
  if (input.labels !== undefined) {
    const tags = [...new Set(input.labels.map((item) => item.trim()).filter(Boolean))].join('; ')
    patch.push({ op: 'add', path: '/fields/System.Tags', value: tags })
  }
  if (input.assignees !== undefined) {
    patch.push({ op: 'add', path: '/fields/System.AssignedTo', value: input.assignees[0]?.trim() ?? '' })
  }
  if (patch.length === 0) return
  await rest(credential, orgRoot(repo.organization), `/${enc(repo.project)}/_apis/wit/workitems/${id}?api-version=7.1`, {
    method: 'PATCH',
    contentType: 'application/json-patch+json',
    body: patch,
  })
}

/** Delete a work item into the Azure Boards recycle bin (omits `destroy=true`). */
export async function deleteWorkItem(credential: AzureCredential, repo: AzureRepo, id: number): Promise<void> {
  await rest(credential, orgRoot(repo.organization), `/${enc(repo.project)}/_apis/wit/workitems/${id}?api-version=7.1`, {
    method: 'DELETE',
  })
}

/** List tags defined in the Azure DevOps project for suggesting work item tags. */
export async function listWorkItemTags(credential: AzureCredential, repo: AzureRepo): Promise<IssueLabelOption[]> {
  const payload = await rest<{ value?: { name?: unknown }[] }>(
    credential,
    orgRoot(repo.organization),
    `/${enc(repo.project)}/_apis/wit/tags?api-version=7.1-preview.1`,
  )
  return (payload?.value ?? [])
    .filter((item): item is { name: string } => typeof item?.name === 'string' && item.name.trim().length > 0)
    .map((item) => ({ name: item.name.trim() }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** An Azure DevOps Git repository as returned by `/_apis/git/repositories`. */
export interface AzureRestRepository {
  id?: unknown
  name?: unknown
  remoteUrl?: unknown
  sshUrl?: unknown
  isDisabled?: unknown
  isFork?: unknown
  project?: {
    name?: unknown
    description?: unknown
    visibility?: unknown
  } | null
}

/** Map an Azure DevOps REST repository to the shared repository picker shape; null if lacking name or clone URL. Pure. */
export function toAzureRepository(raw: AzureRestRepository, projectDescription = ''): GitHubRepository | null {
  const text = (value: unknown): string => (typeof value === 'string' ? value : '')
  const name = text(raw.name)
  const owner = text(raw.project?.name)
  const httpsUrl = text(raw.remoteUrl)
  if (!name || !owner || !httpsUrl) return null
  return {
    fullName: `${owner}/${name}`,
    owner,
    name,
    description: text(raw.project?.description) || projectDescription,
    private: raw.project?.visibility !== 'public',
    fork: raw.isFork === true,
    archived: raw.isDisabled === true,
    pushedAt: 0,
    httpsUrl,
    sshUrl: text(raw.sshUrl),
  }
}

interface AzureRestProject {
  name?: unknown
  description?: unknown
}

/** List projects in `organization`. */
export async function listProjects(credential: AzureCredential, organization: string): Promise<{ name: string; description: string }[]> {
  const payload = await rest<{ value?: AzureRestProject[] }>(credential, orgRoot(organization), '/_apis/projects?$top=200&api-version=7.1')
  const projects: { name: string; description: string }[] = []
  for (const project of payload?.value ?? []) {
    if (typeof project?.name !== 'string' || !project.name) continue
    projects.push({ name: project.name, description: typeof project.description === 'string' ? project.description : '' })
  }
  return projects
}

/** List Git repositories across every project in `organization`. */
export async function listRepositories(credential: AzureCredential, organization: string): Promise<GitHubRepository[]> {
  const projects = await listProjects(credential, organization)
  let firstError: unknown = null
  const groups = await pooled(projects, 4, async (project) => {
    try {
      const payload = await rest<{ value?: AzureRestRepository[] }>(
        credential,
        orgRoot(organization),
        `/${enc(project.name)}/_apis/git/repositories?api-version=7.1`,
      )
      return (payload?.value ?? [])
        .map((repo) => toAzureRepository(repo, project.description))
        .filter((repo): repo is GitHubRepository => repo !== null)
    } catch (error) {
      if (error instanceof AzureRequestError && error.status === 401) throw error
      firstError ??= error
      return []
    }
  })
  const repositories = groups.flat().sort((a, b) => a.fullName.localeCompare(b.fullName))
  if (repositories.length === 0 && firstError) throw firstError
  return repositories
}
