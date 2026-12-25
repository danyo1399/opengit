/**
 * GitHub reached with a token opengit holds, through GitHub's REST and
 * GraphQL APIs: what the `gh` CLI does for opengit where no token is held.
 * What is read is put in the shape `gh` prints, so that one reading of it
 * serves both. Also the device flow, by which a token is got through the
 * browser without a client secret.
 *
 * Every address is read when it is used, so that a test can point it at a
 * stand-in: `OPENGIT_GITHUB_API_URL` for github.com's API,
 * `OPENGIT_GITHUB_LOGIN_URL` for its sign-in pages.
 */
import type { CreateIssueInput, CreatePullRequestInput, GitHubOwner, GitHubRepository, IssueAssigneeOption, IssueEditOptions, IssueImageAttachment, IssueLabelOption, MergeMethod, PullRequestCheck, PullRequestDetails, PullRequestReview, UpdateIssueInput } from '../shared/types'
import {
  MAX_ISSUE_IMAGES,
  defaultIssueImageAlt,
  detectIssueImageMimeType,
  embedUploadedIssueImages,
  sanitizeIssueImageFilename,
  validateIssueImage,
} from '../shared/issueImages'
import { decodeEntities } from '../shared/html'
import type { IssueState } from '../shared/github'
import type { GhIssue, GhPullRequest } from './github'

/**
 * The client ID of opengit's OAuth App on github.com, which the device flow
 * signs in with, registered with "Enable Device Flow" ticked. An OAuth App has
 * no secret to keep for the device flow, so the ID is no secret either. Left
 * empty, only a pasted token can be used. `OPENGIT_GITHUB_CLIENT_ID` overrides it.
 */
export const GITHUB_OAUTH_CLIENT_ID = 'Ov23lijOcbCA9FWLpoqc'

/**
 * What a token got through the browser may do: the repositories, Actions
 * workflow files (to push them), and reading organisations, as `gh` asks; and
 * adding SSH keys to the account, for Preferences › SSH.
 */
export const OAUTH_SCOPES = 'repo read:org workflow write:public_key'

/** The client ID the device flow uses, or empty when none is set. */
export const oauthClientId = (): string => (process.env.OPENGIT_GITHUB_CLIENT_ID ?? GITHUB_OAUTH_CLIENT_ID).trim()

/** The root of the REST API on `host`: api.github.com for github.com, `/api/v3` on a GitHub Enterprise Server. */
export function apiRoot(host: string): string {
  if (host === 'github.com') return (process.env.OPENGIT_GITHUB_API_URL ?? 'https://api.github.com').replace(/\/+$/, '')
  return `https://${host}/api/v3`
}

/** The root of the user-attachment upload endpoint on `host` (`github.com` or `*.ghe.com`). */
export function uploadRoot(host: string): string {
  if (host === 'github.com') return (process.env.OPENGIT_GITHUB_UPLOAD_URL ?? 'https://uploads.github.com').replace(/\/+$/, '')
  if (host.endsWith('.ghe.com')) return `https://uploads.${host}`
  throw new GitHubRequestError('Attaching images is not supported on GitHub Enterprise Server.', 400)
}

/** Verify that `host` supports GitHub issue image attachment uploads. */
export function checkGitHubImageUploadHost(host: string): void {
  uploadRoot(host)
}

/** The GraphQL endpoint on `host`. */
export function graphqlUrl(host: string): string {
  if (host === 'github.com') return `${apiRoot(host)}/graphql`
  return `https://${host}/api/graphql`
}

/** Where github.com's sign-in pages are. */
const loginRoot = (): string => (process.env.OPENGIT_GITHUB_LOGIN_URL ?? 'https://github.com').replace(/\/+$/, '')

/**
 * The address under which git is given the token for `host`: every HTTPS
 * remote on it. `OPENGIT_GITHUB_GIT_URL` puts github.com's elsewhere, for a
 * test's stand-in.
 */
export function gitCredentialUrl(host: string): string {
  if (host === 'github.com') return (process.env.OPENGIT_GITHUB_GIT_URL ?? 'https://github.com').replace(/\/+$/, '')
  return `https://${host}`
}

/** A failure GitHub answered with, phrased for the user. */
export class GitHubRequestError extends Error {
  override name = 'GitHubRequestError'
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

/** Who a token belongs to, and what it may do. */
export interface TokenOwner {
  login: string
  scopes: string[]
}

/** An OAuth token grant returned by GitHub's device or refresh-token flow. */
export interface OAuthTokenGrant {
  token: string
  refreshToken?: string
  /** Epoch milliseconds when `token` expires, when GitHub gave `expires_in`. */
  expiresAt?: number
  /** Epoch milliseconds when `refreshToken` expires, when GitHub gave `refresh_token_expires_in`. */
  refreshExpiresAt?: number
}

/** A signed-in account to make requests as. */
export interface Credential {
  host: string
  token: string
  login?: string
  method?: 'oauth' | 'token'
}

const headers = (token: string): Record<string, string> => ({
  Accept: 'application/vnd.github+json',
  Authorization: `Bearer ${token}`,
  'User-Agent': 'opengit',
  'X-GitHub-Api-Version': '2022-11-28',
})

const normalizeSpace = (value: unknown): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '')

const CODE_REASONS: Record<string, string> = {
  missing_field: 'is required',
  already_exists: 'already exists',
  missing: 'was not found',
  invalid: 'is invalid',
  unprocessable: 'could not be processed',
}

/** Format one entry from GitHub's REST `errors` array into a single-line human-readable reason. */
function formatRestErrorEntry(entry: unknown): string | null {
  if (typeof entry === 'string') return normalizeSpace(entry) || null
  if (!entry || typeof entry !== 'object') return null
  const { resource, field, code, message } = entry as Record<string, unknown>
  const res = normalizeSpace(resource)
  const fld = normalizeSpace(field)
  const cd = normalizeSpace(code)
  const msg = normalizeSpace(message)
  if (msg) {
    if (fld) {
      const escapedField = fld.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (!new RegExp(`\\b${escapedField}\\b`, 'i').test(msg)) {
        return /^[a-z]/.test(msg) ? `${fld} ${msg}` : `${fld}: ${msg}`
      }
    }
    return msg
  }
  if (res === 'PullRequest' && cd === 'invalid' && fld === 'head') {
    return 'Pull request head branch is invalid (make sure it has been pushed to GitHub)'
  }
  if (res === 'PullRequest' && cd === 'invalid' && fld === 'base') {
    return 'Pull request base branch is invalid (make sure it exists on GitHub)'
  }
  if (fld) {
    if (!cd) return `${fld} is invalid`
    return CODE_REASONS[cd] ? `${fld} ${CODE_REASONS[cd]}` : `${fld}: ${cd}`
  }
  if (res && cd) {
    return CODE_REASONS[cd] ? `${res} ${CODE_REASONS[cd]}` : `${res}: ${cd}`
  }
  return cd || null
}

/** Extract a single-line explanation from a parsed GitHub REST error response body. */
function formatRestErrorBody(parsed: { message?: unknown; errors?: unknown }): string {
  const message = typeof parsed.message === 'string' ? normalizeSpace(parsed.message) : parsed.message == null ? '' : normalizeSpace(String(parsed.message))
  const details: string[] = []
  if (Array.isArray(parsed.errors)) {
    const seen = new Set<string>()
    for (const entry of parsed.errors) {
      const formatted = formatRestErrorEntry(entry)
      if (formatted && !seen.has(formatted)) {
        seen.add(formatted)
        details.push(formatted)
      }
    }
  }
  if (details.length > 0) {
    const detail = details.join('; ')
    if (!message || /^validation failed\.?$/i.test(message) || details.some((item) => item.toLowerCase() === message.toLowerCase())) {
      return detail
    }
    return `${message.replace(/\.+$/, '')}: ${detail}`
  }
  return message
}

/** What GitHub says went wrong, from the body of a failed answer. */
function failure(status: number, body: string, host: string): GitHubRequestError {
  let said = ''
  try {
    said = formatRestErrorBody(JSON.parse(body) as { message?: unknown; errors?: unknown })
  } catch {
    said = normalizeSpace(body).slice(0, 200)
  }
  if (status === 401) return new GitHubRequestError(`GitHub did not accept opengit's token for ${host}. Sign in again in Preferences › GitHub.`, status)
  return new GitHubRequestError(`GitHub answered ${status}${said ? `: ${said}` : ''}`, status)
}

/** Told of each token GitHub refused, so that it is used no more; see `onTokenRefused`. */
let tokenRefused: (credential: Credential) => void = () => undefined

/**
 * Be told when GitHub answers 401 to a token: it was revoked, or is no
 * longer valid, and asking again with it will not change that.
 */
export function onTokenRefused(listener: (credential: Credential) => void): void {
  tokenRefused = listener
}

/** Called on HTTP 401 to try refreshing an expired OAuth token before marking it refused. */
export type TokenRefresher = (credential: Credential) => Promise<Credential | null>

let tokenExpired: TokenRefresher = async () => null

/**
 * Register a refresher invoked once when GitHub answers 401. Returning a fresh
 * `Credential` retries the request; returning `null` falls back to `onTokenRefused`;
 * throwing preserves a transient refresh failure without refusing the token.
 */
export function onTokenExpired(refresher: TokenRefresher | null): void {
  tokenExpired = refresher ?? (async () => null)
}

/** The error for a failed answer, telling of a refused token first. */
function failed(status: number, text: string, credential: Credential): GitHubRequestError {
  if (status === 401) tokenRefused(credential)
  return failure(status, text, credential.host)
}

/** Explain why GitHub could not resolve or authorize access to a repository for `credential`, when `method` is known. */
export function repositoryAccessError(repo: string, credential: Credential, sso = false): string | null {
  const owner = repo.split('/')[0]
  if (sso) {
    const who = credential.login ? ` for ${credential.login}` : ''
    return `GitHub requires SAML SSO authorization for "${owner}"${who}. Authorize opengit's ${credential.method === 'oauth' ? 'OAuth app' : 'token'} for "${owner}" on GitHub, or update your sign-in in Preferences › GitHub.`
  }
  if (credential.method === 'oauth') {
    if (credential.login && owner.toLowerCase() !== credential.login.toLowerCase()) {
      return `Could not access "${repo}" as ${credential.login}. If "${owner}" is an organization with OAuth App access restrictions, approve opengit for "${owner}" on GitHub (Settings › Applications › Authorized OAuth Apps), or sign in with a personal access token in Preferences › GitHub.`
    }
    return `Could not find "${repo}"${credential.login ? ` as ${credential.login}` : ''}. Check that the repository exists and that ${credential.login ?? 'this account'} has access to it.`
  }
  if (credential.method === 'token') {
    const who = credential.login ? `${credential.login}'s` : 'this'
    return `Could not access "${repo}" with ${who} token. Check that it has access to "${repo}" (including "${owner}" organization access and SAML SSO, if required) in Preferences › GitHub.`
  }
  return null
}

/** Make a request of the REST API, and read its JSON. A server error on GitHub's side is retried once, as `gh` is. */
async function rest<T>(credential: Credential, method: string, path: string, body?: unknown, retried = false): Promise<{ value: T; response: Response }> {
  const send = (): Promise<Response> =>
    fetch(`${apiRoot(credential.host)}${path}`, {
      method,
      headers: { ...headers(credential.token), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
    })
  let response = await send()
  if ([502, 503, 504].includes(response.status)) {
    await new Promise((resolve) => setTimeout(resolve, 1500))
    response = await send()
  }
  const text = await response.text()
  if (!response.ok) {
    if (response.status === 401 && !retried) {
      let refreshed: Credential | null = null
      try {
        refreshed = await tokenExpired(credential)
      } catch {
        throw failure(401, text, credential.host)
      }
      if (refreshed) return rest<T>(refreshed, method, path, body, true)
    }
    if (response.status !== 401) {
      const sso = Boolean(response.headers.get('x-github-sso'))
      const repoMatch = /^\/repos\/([^/]+)\/([^/]+)(?:\/|$)/.exec(path.split('?')[0])
      if (repoMatch && (sso || response.status === 404)) {
        const repo = `${decodeURIComponent(repoMatch[1])}/${decodeURIComponent(repoMatch[2])}`
        const hint = repositoryAccessError(repo, credential, sso)
        if (hint) throw new GitHubRequestError(hint, response.status)
      }
    }
    throw failed(response.status, text, credential)
  }
  return { value: (text ? JSON.parse(text) : null) as T, response }
}

/** Ask the GraphQL API. Errors it answers with, beside or instead of data, fail the request. */
async function graphql<T>(credential: Credential, query: string, variables: Record<string, unknown>, retried = false): Promise<T> {
  const send = (): Promise<Response> =>
    fetch(graphqlUrl(credential.host), {
      method: 'POST',
      headers: { ...headers(credential.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(45_000),
    })
  let response = await send()
  if ([502, 503, 504].includes(response.status)) {
    await new Promise((resolve) => setTimeout(resolve, 1500))
    response = await send()
  }
  const text = await response.text()
  if (!response.ok) {
    if (response.status === 401 && !retried) {
      let refreshed: Credential | null = null
      try {
        refreshed = await tokenExpired(credential)
      } catch {
        throw failure(401, text, credential.host)
      }
      if (refreshed) return graphql<T>(refreshed, query, variables, true)
    }
    throw failed(response.status, text, credential)
  }
  const answer = JSON.parse(text) as { data?: T; errors?: { type?: string; message?: string }[] }
  if (answer.errors?.length) {
    const raw = answer.errors.map((error) => error.message ?? '').join('; ')
    const sso = answer.errors.some((error) => error.type === 'FORBIDDEN' && /SAML/i.test(error.message ?? ''))
    const notFound = /Could not resolve to a Repository with the name '([^']+)'/.exec(raw)
    if (notFound) {
      const hint = repositoryAccessError(notFound[1], credential, sso)
      if (hint) throw new GitHubRequestError(hint, 200)
    } else if (sso) {
      const target = /'([^']+)'/.exec(raw)?.[1] ?? 'this organization'
      const hint = repositoryAccessError(target, credential, true)
      if (hint) throw new GitHubRequestError(hint, 200)
    }
    throw new GitHubRequestError(`GitHub answered: ${raw}`, 200)
  }
  if (!answer.data) throw new GitHubRequestError('GitHub answered without data.', 200)
  return answer.data
}

/** Who the token is of, and its scopes as GitHub reports them for a classic or OAuth token. */
export async function tokenOwner(credential: Credential): Promise<TokenOwner> {
  const { value, response } = await rest<{ login?: unknown }>(credential, 'GET', '/user')
  if (typeof value?.login !== 'string' || !/^[\w-]+$/.test(value.login)) throw new GitHubRequestError('GitHub did not say whom the token belongs to.', 200)
  const scopes = (response.headers.get('x-oauth-scopes') ?? '')
    .split(',')
    .map((scope) => scope.trim())
    .filter(Boolean)
  return { login: value.login, scopes }
}

// ---------------------------------------------------------------------------
// The device flow
// ---------------------------------------------------------------------------

/** What GitHub answers to a request for a device code. */
export interface DeviceCode {
  deviceCode: string
  userCode: string
  verificationUri: string
  /** Seconds between two polls. */
  interval: number
  expiresAt: number
}

async function postForm(url: string, form: Record<string, string>, signal?: AbortSignal): Promise<Record<string, unknown>> {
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
    if (signal?.aborted) throw new GitHubRequestError('The sign-in was cancelled.', 0)
    response = await send()
  }
  if (!response.ok && response.status >= 500) {
    throw new GitHubRequestError(`GitHub answered ${response.status} to the sign-in.`, response.status)
  }
  const text = await response.text()
  let parsed: Record<string, unknown> = {}
  try {
    parsed = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new GitHubRequestError(`GitHub answered ${response.status} to the sign-in.`, response.status)
  }
  return parsed
}

/** Parse an OAuth token grant (`access_token`, optional `refresh_token`, and lifetimes) from GitHub's JSON response. */
export function parseTokenGrant(answer: Record<string, unknown>, now = Date.now()): OAuthTokenGrant | null {
  if (typeof answer.access_token !== 'string' || !answer.access_token) return null
  const grant: OAuthTokenGrant = { token: answer.access_token }
  if (typeof answer.refresh_token === 'string' && answer.refresh_token) grant.refreshToken = answer.refresh_token
  if (typeof answer.expires_in === 'number' && Number.isFinite(answer.expires_in) && answer.expires_in > 0) {
    grant.expiresAt = now + answer.expires_in * 1000
  }
  if (typeof answer.refresh_token_expires_in === 'number' && Number.isFinite(answer.refresh_token_expires_in) && answer.refresh_token_expires_in > 0) {
    grant.refreshExpiresAt = now + answer.refresh_token_expires_in * 1000
  }
  return grant
}

/** Ask github.com for a code for the user to enter in the browser. */
export async function requestDeviceCode(clientId: string, scope = OAUTH_SCOPES): Promise<DeviceCode> {
  const answer = await postForm(`${loginRoot()}/login/device/code`, { client_id: clientId, scope })
  if (typeof answer.error === 'string') throw new GitHubRequestError(deviceError(answer.error, answer.error_description), 400)
  if (typeof answer.device_code !== 'string' || typeof answer.user_code !== 'string' || typeof answer.verification_uri !== 'string') {
    throw new GitHubRequestError('GitHub did not give a code to sign in with.', 200)
  }
  const interval = typeof answer.interval === 'number' && answer.interval >= 0 ? answer.interval : 5
  const expiresIn = typeof answer.expires_in === 'number' ? answer.expires_in : 900
  return { deviceCode: answer.device_code, userCode: answer.user_code, verificationUri: answer.verification_uri, interval, expiresAt: Date.now() + expiresIn * 1000 }
}

/** What an error of the device flow means for the user. */
function deviceError(code: string, description?: unknown): string {
  switch (code) {
    case 'access_denied':
      return 'The sign-in was declined in the browser.'
    case 'expired_token':
      return 'The code expired before it was entered. Sign in again.'
    case 'bad_refresh_token':
      return 'Your GitHub session expired. Sign in again in Preferences › GitHub.'
    case 'device_flow_disabled':
      return "Signing in through the browser is not enabled for opengit's OAuth App."
    case 'incorrect_client_credentials':
      return "GitHub does not know opengit's OAuth App client ID."
    default:
      return typeof description === 'string' && description ? description : `GitHub could not sign you in (${code}).`
  }
}

/**
 * Poll until the user has approved the code, then resolve with the token grant.
 * Waits as long as GitHub asks between polls, and longer when it says to
 * slow down. Rejects when the code is declined or expires, or on `signal`.
 */
export async function pollDeviceToken(clientId: string, code: DeviceCode, signal: AbortSignal, sleep = (ms: number) => wait(ms, signal)): Promise<OAuthTokenGrant> {
  let interval = code.interval
  for (;;) {
    await sleep(interval * 1000)
    if (signal.aborted) throw new GitHubRequestError('The sign-in was cancelled.', 0)
    if (Date.now() > code.expiresAt) throw new GitHubRequestError(deviceError('expired_token'), 400)
    const answer = await postForm(
      `${loginRoot()}/login/oauth/access_token`,
      { client_id: clientId, device_code: code.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' },
      signal,
    )
    const grant = parseTokenGrant(answer)
    if (grant) return grant
    const error = typeof answer.error === 'string' ? answer.error : 'unknown'
    if (error === 'authorization_pending') continue
    if (error === 'slow_down') {
      interval = typeof answer.interval === 'number' ? answer.interval : interval + 5
      continue
    }
    throw new GitHubRequestError(deviceError(error, answer.error_description), 400)
  }
}

/** Exchange an OAuth refresh token for a fresh access token (and rotated refresh token) without a client secret. */
export async function refreshOAuthToken(clientId: string, refreshToken: string): Promise<OAuthTokenGrant> {
  const answer = await postForm(`${loginRoot()}/login/oauth/access_token`, {
    client_id: clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  })
  const grant = parseTokenGrant(answer)
  if (grant) return grant
  const error = typeof answer.error === 'string' ? answer.error : 'unknown'
  const status = error === 'bad_refresh_token' || error === 'expired_token' || error === 'access_denied' ? 401 : 400
  throw new GitHubRequestError(deviceError(error, answer.error_description), status)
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
// Pull requests, issues and runs
// ---------------------------------------------------------------------------

/** The owner and name of a repository named for `gh`: `owner/repo`, or `host/owner/repo`. */
const ownerAndName = (slug: string): { owner: string; name: string } => {
  const [owner, name] = slug.split('/').slice(-2)
  return { owner, name }
}

/** The repository's path in the REST API. */
const repoPath = (slug: string): string => {
  const { owner, name } = ownerAndName(slug)
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
}

/** The last commit's checks, in the shape `gh` gives `statusCheckRollup`. */
const CHECKS = 'commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { __typename ... on CheckRun { status conclusion } ... on StatusContext { state } } } } } } }'

/** What a pull request is, without its checks. */
const PR_BASE_FIELDS = 'number title state isDraft author { login avatarUrl } headRefName headRefOid headRepository { name } headRepositoryOwner { login } isCrossRepository baseRefName reviewDecision mergeable additions deletions changedFiles createdAt updatedAt url'

/** Extra metadata fetched for pull request lists (kept out of `PR_BASE_FIELDS` so `PR_DETAIL_FIELDS` does not duplicate selections). */
const PR_LIST_META =
  'labels(first: 10) { nodes { name color } } milestone { title } assignees(first: 10) { nodes { login avatarUrl } } reviewRequests(first: 10) { nodes { requestedReviewer { __typename ... on User { login avatarUrl } ... on Team { name avatarUrl } } } } latestReviews(first: 10) { nodes { author { login avatarUrl } state } }'

/** What a pull request is listed with; the body is left out of lists, as `gh` leaves it. */
const PR_FIELDS = `${PR_BASE_FIELDS} ${PR_LIST_META} ${CHECKS}`

/** What a pull request is read with on its own: its text, its conversation, its reviews, and each check of its last commit by name. */
const PR_DETAIL_FIELDS = `id body bodyHTML ${PR_BASE_FIELDS}
  comments(first: 100) { nodes { author { login avatarUrl } body bodyHTML createdAt url isMinimized } }
  reviews(last: 50) { nodes { author { login avatarUrl } state body bodyHTML submittedAt url } }
  reviewRequests(first: 30) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { name } } } }
  assignees(first: 20) { nodes { login } }
  labels(first: 30) { nodes { name } }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { __typename ... on CheckRun { name status conclusion detailsUrl } ... on StatusContext { context state targetUrl } } } } } } }`

const ISSUE_FIELDS =
  'number title state stateReason author { login avatarUrl } url createdAt updatedAt labels(first: 20) { nodes { name color } } assignees(first: 20) { nodes { login avatarUrl } } commentCount: comments { totalCount } thumbsUp: reactions(content: THUMBS_UP) { totalCount }'

const ISSUE_VIEW_FIELDS = `body bodyHTML comments(first: 100) { nodes { author { login } body bodyHTML createdAt url isMinimized } } ${ISSUE_FIELDS}`

const ATTACHMENT_URL_TEST_RE =
  /https?:\/\/[^\s"'<>)\]]+\/(?:user-attachments\/assets|assets\/\d+)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const ATTACHMENT_URL_MATCH_RE =
  /https?:\/\/[^\s"'<>)\]]+\/(?:user-attachments\/assets|assets\/\d+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.[a-z0-9]+)?/gi
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/** True when `text` contains a GitHub attachment asset URL that may require a signed URL from `bodyHTML`. */
export function hasGitHubAttachmentUrl(text: string): boolean {
  return ATTACHMENT_URL_TEST_RE.test(text)
}

function isSignedAttachmentUrl(url: string): boolean {
  return /private-user-images\.githubusercontent\.com|[?&]jwt=/i.test(url)
}

function recordAttachmentUrl(map: Map<string, string>, key: string, src: string): void {
  const existing = map.get(key)
  if (!existing || (isSignedAttachmentUrl(src) && !isSignedAttachmentUrl(existing))) {
    map.set(key, src)
  }
}

function extractImgAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  let i = 4
  const end = tag.length - 1
  while (i < end) {
    while (i < end && (/\s/.test(tag[i]) || tag[i] === '/')) i++
    if (i >= end) break
    const nameStart = i
    while (i < end && !/\s/.test(tag[i]) && tag[i] !== '=' && tag[i] !== '/') i++
    const name = tag.slice(nameStart, i).toLowerCase()
    if (!name) break
    while (i < end && /\s/.test(tag[i])) i++
    let value = ''
    if (i < end && tag[i] === '=') {
      i++
      while (i < end && /\s/.test(tag[i])) i++
      if (i < end && (tag[i] === '"' || tag[i] === "'")) {
        const quote = tag[i++]
        const valStart = i
        while (i < end && tag[i] !== quote) i++
        value = tag.slice(valStart, i)
        if (i < end && tag[i] === quote) i++
      } else {
        const valStart = i
        while (i < end && !/\s/.test(tag[i])) i++
        value = tag.slice(valStart, i)
      }
    }
    if (!(name in attrs)) attrs[name] = decodeEntities(value)
  }
  return attrs
}

/**
 * Replace private-repo GitHub attachment URLs (`github.com/user-attachments/assets/<uuid>`)
 * in Markdown `body` with the signed `private-user-images.githubusercontent.com` URLs from `bodyHTML`.
 */
export function resolveGitHubAttachmentUrls(body: string, bodyHTML?: string | null): string {
  if (!body || !bodyHTML || !hasGitHubAttachmentUrl(body)) return body
  const byCanonical = new Map<string, string>()
  const byUuid = new Map<string, string>()

  let i = 0
  while (i < bodyHTML.length) {
    const lt = bodyHTML.indexOf('<', i)
    if (lt === -1) break
    if (bodyHTML.slice(lt + 1, lt + 4).toLowerCase() === 'img') {
      const next = bodyHTML[lt + 4]
      if (next === '>' || next === '/' || (next !== undefined && /\s/.test(next))) {
        let quote: '"' | "'" | null = null
        let gt = -1
        for (let j = lt + 1; j < bodyHTML.length; j++) {
          const ch = bodyHTML[j]
          if (quote) {
            if (ch === quote) quote = null
          } else if (ch === '"' || ch === "'") {
            quote = ch
          } else if (ch === '>') {
            gt = j
            break
          }
        }
        if (gt !== -1) {
          const attrs = extractImgAttributes(bodyHTML.slice(lt, gt + 1))
          const src = attrs.src?.trim()
          if (src && /^https?:/i.test(src)) {
            const canonical = attrs['data-canonical-src']?.trim()
            if (canonical) recordAttachmentUrl(byCanonical, canonical, src)
            let pathname = src
            try {
              pathname = new URL(src).pathname
            } catch {
              // Fall back to raw src when URL parsing fails.
            }
            const uuidMatch = UUID_RE.exec(pathname)
            if (uuidMatch) recordAttachmentUrl(byUuid, uuidMatch[0].toLowerCase(), src)
          }
          i = gt + 1
          continue
        }
      }
    }
    i = lt + 1
  }

  if (byCanonical.size === 0 && byUuid.size === 0) return body
  return body.replace(ATTACHMENT_URL_MATCH_RE, (match, uuid: string) => {
    const resolved = byCanonical.get(match) ?? byUuid.get(uuid.toLowerCase())
    return resolved ? resolved.replace(/\)/g, '%29').replace(/"/g, '%22') : match
  })
}

/** How many are listed, as with `gh`. */
const PAGE = 50

function unwrapConnection<T>(value: unknown): T[] | undefined {
  if (Array.isArray(value)) return value.filter((item): item is T => item !== null && item !== undefined)
  if (value && typeof value === 'object' && Array.isArray((value as { nodes?: unknown[] }).nodes)) {
    return (value as { nodes: unknown[] }).nodes.filter((item): item is T => item !== null && item !== undefined)
  }
  return undefined
}

/** A pull request as GraphQL answers for it, put in the shape `gh` prints: the checks and list metadata flattened. Pure. */
export function toGhPullRequest(node: Record<string, unknown>): GhPullRequest {
  const { commits, labels, milestone, assignees, reviewRequests, latestReviews, bodyHTML, ...rest } = node as Record<string, unknown> & {
    commits?: { nodes?: { commit?: { statusCheckRollup?: { contexts?: { nodes?: unknown[] } } | null } }[] }
    bodyHTML?: unknown
  }
  const rollup = commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []
  const flatLabels = unwrapConnection<{ name?: string; color?: string }>(labels)
  const flatAssignees = unwrapConnection<{ login?: string; avatarUrl?: string }>(assignees)
  const rawRequests = unwrapConnection<{ requestedReviewer?: Record<string, unknown> | null } & Record<string, unknown>>(reviewRequests)
  const flatRequests = rawRequests?.map((item) => item.requestedReviewer ?? item).filter(Boolean)
  const flatReviews = unwrapConnection<{ author?: { login?: string; avatarUrl?: string } | null; state?: string }>(latestReviews)
  const rawBody = typeof rest.body === 'string' ? rest.body : ''
  return {
    ...(rest as unknown as GhPullRequest),
    body: resolveGitHubAttachmentUrls(rawBody, typeof bodyHTML === 'string' ? bodyHTML : undefined),
    statusCheckRollup: rollup as GhPullRequest['statusCheckRollup'],
    ...(flatLabels !== undefined ? { labels: flatLabels } : {}),
    ...(milestone !== undefined ? { milestone: milestone as GhPullRequest['milestone'] } : {}),
    ...(flatAssignees !== undefined ? { assignees: flatAssignees } : {}),
    ...(flatRequests !== undefined ? { reviewRequests: flatRequests as GhPullRequest['reviewRequests'] } : {}),
    ...(flatReviews !== undefined ? { latestReviews: flatReviews } : {}),
  }
}

/** An issue as GraphQL answers for it, put in the shape `gh` prints: the connections flattened to lists. Pure. */
export function toGhIssue(node: Record<string, unknown>): GhIssue {
  const listOf = <T>(value: unknown): T[] => ((value as { nodes?: T[] } | null)?.nodes ?? []).filter(Boolean)
  const commentCount = (node.commentCount as { totalCount?: unknown } | null)?.totalCount
  const reactionCount = (node.thumbsUp as { totalCount?: unknown } | null)?.totalCount
  const { commentCount: _c, thumbsUp: _t, bodyHTML, ...rest } = node
  const html = typeof bodyHTML === 'string' ? bodyHTML : undefined
  const rawComments =
    node.comments !== undefined
      ? listOf<{ author: { login: string } | null; body: string; bodyHTML?: unknown; createdAt: string; url: string; isMinimized?: boolean }>(node.comments).map(
          ({ bodyHTML: commentHtml, ...comment }) => ({
            ...comment,
            body: typeof comment.body === 'string' ? resolveGitHubAttachmentUrls(comment.body, typeof commentHtml === 'string' ? commentHtml : undefined) : comment.body,
          }),
        )
      : undefined
  return {
    ...(rest as unknown as GhIssue),
    ...(typeof rest.body === 'string' ? { body: resolveGitHubAttachmentUrls(rest.body, html) } : {}),
    stateReason: typeof node.stateReason === 'string' ? node.stateReason : '',
    labels: listOf<{ name: string; color?: string }>(node.labels),
    assignees: listOf<{ login: string; avatarUrl?: string }>(node.assignees),
    ...(rawComments !== undefined ? { comments: rawComments } : {}),
    ...(typeof commentCount === 'number' ? { commentCount } : {}),
    ...(typeof reactionCount === 'number' ? { reactionCount } : {}),
  }
}

/** The search that lists a repository's pull requests of `state`, narrowed by the panel's search in GitHub's own syntax. Pure. */
export function pullRequestSearch(slug: string, state: string, search: string): string {
  const { owner, name } = ownerAndName(slug)
  const qualifier = state === 'closed' ? 'is:closed' : state === 'merged' ? 'is:merged' : state === 'all' ? '' : 'is:open'
  return [`repo:${owner}/${name}`, 'is:pr', qualifier, search.trim()].filter(Boolean).join(' ')
}

/** The search that lists a repository's issues, as `gh issue list` with `--search` does. Pure. */
export function issueSearch(slug: string, query: { state: IssueState; search: string; mine: boolean }): string {
  const { owner, name } = ownerAndName(slug)
  return [`repo:${owner}/${name}`, 'is:issue', query.state === 'all' ? '' : `is:${query.state}`, query.mine ? 'assignee:@me' : '', query.search.trim()].filter(Boolean).join(' ')
}

/** The pull request states GraphQL is asked for, as `gh pr list --state` asks: closed ones include the merged. */
const PR_STATES: Record<string, string[]> = { open: ['OPEN'], closed: ['CLOSED', 'MERGED'], merged: ['MERGED'], all: ['OPEN', 'CLOSED', 'MERGED'] }

const ISSUE_STATES: Record<IssueState, string[] | null> = { open: ['OPEN'], closed: ['CLOSED'], all: null }

type Nodes = { nodes: (Record<string, unknown> | null)[] }

/** A repository's pull requests: listed from the repository without a search, as `gh` does, and from GitHub's search with one. */
export async function listPullRequests(credential: Credential, slug: string, state: string, search: string): Promise<GhPullRequest[]> {
  if (search.trim()) {
    const data = await graphql<{ search: Nodes }>(credential, `query($q: String!, $first: Int!) { search(query: $q, type: ISSUE, first: $first) { nodes { ... on PullRequest { ${PR_FIELDS} } } } }`, {
      q: pullRequestSearch(slug, state, search),
      first: PAGE,
    })
    return data.search.nodes.filter((node): node is Record<string, unknown> => typeof node?.number === 'number').map(toGhPullRequest)
  }
  const data = await graphql<{ repository: { pullRequests: Nodes } }>(
    credential,
    `query($owner: String!, $name: String!, $states: [PullRequestState!], $first: Int!) { repository(owner: $owner, name: $name) { pullRequests(states: $states, first: $first, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ${PR_FIELDS} } } } }`,
    { ...ownerAndName(slug), states: PR_STATES[state] ?? PR_STATES.open, first: PAGE },
  )
  return data.repository.pullRequests.nodes.filter((node): node is Record<string, unknown> => node !== null).map(toGhPullRequest)
}

/** The numbers of the open pull requests the signed-in user is asked to review. */
export async function reviewRequested(credential: Credential, slug: string): Promise<number[]> {
  const data = await graphql<{ search: { nodes: ({ number?: number } | null)[] } }>(credential, 'query($q: String!, $first: Int!) { search(query: $q, type: ISSUE, first: $first) { nodes { ... on PullRequest { number } } } }', {
    q: pullRequestSearch(slug, 'open', 'review-requested:@me'),
    first: PAGE,
  })
  return data.search.nodes.map((node) => node?.number).filter((number): number is number => typeof number === 'number')
}

/** One pull request, with its body. */
export async function viewPullRequest(credential: Credential, slug: string, number: number): Promise<GhPullRequest> {
  const data = await graphql<{ repository: { pullRequest: Record<string, unknown> | null } }>(
    credential,
    `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { body bodyHTML ${PR_FIELDS} } } }`,
    { ...ownerAndName(slug), number },
  )
  if (!data.repository.pullRequest) throw new GitHubRequestError(`There is no pull request #${number} on ${slug}.`, 404)
  return toGhPullRequest(data.repository.pullRequest)
}

/** Open a pull request; resolves with its number. */
export async function createPullRequest(credential: Credential, slug: string, input: CreatePullRequestInput): Promise<number> {
  const { value } = await rest<{ number: number }>(credential, 'POST', `${repoPath(slug)}/pulls`, { title: input.title, head: input.head, base: input.base, body: input.body, draft: input.draft })
  return value.number
}

/** A repository's issues, of `query.state`, the signed-in user's own when `mine`. */
export async function listIssues(credential: Credential, slug: string, login: string, query: { state: IssueState; search: string; mine: boolean }): Promise<GhIssue[]> {
  if (query.search.trim()) {
    const data = await graphql<{ search: Nodes }>(credential, `query($q: String!, $first: Int!) { search(query: $q, type: ISSUE, first: $first) { nodes { ... on Issue { ${ISSUE_FIELDS} } } } }`, {
      q: issueSearch(slug, query),
      first: PAGE,
    })
    return data.search.nodes.filter((node): node is Record<string, unknown> => typeof node?.number === 'number').map(toGhIssue)
  }
  const data = await graphql<{ repository: { issues: Nodes } }>(
    credential,
    `query($owner: String!, $name: String!, $states: [IssueState!], $assignee: String, $first: Int!) { repository(owner: $owner, name: $name) { issues(states: $states, first: $first, filterBy: { assignee: $assignee }, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ${ISSUE_FIELDS} } } } }`,
    { ...ownerAndName(slug), states: ISSUE_STATES[query.state], assignee: query.mine ? login : null, first: PAGE },
  )
  return data.repository.issues.nodes.filter((node): node is Record<string, unknown> => node !== null).map(toGhIssue)
}

/** One issue, with its body and its comments. */
export async function viewIssue(credential: Credential, slug: string, number: number): Promise<GhIssue> {
  const data = await graphql<{ repository: { issue: Record<string, unknown> | null } }>(
    credential,
    `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { ${ISSUE_VIEW_FIELDS} } } }`,
    { ...ownerAndName(slug), number },
  )
  if (!data.repository.issue) throw new GitHubRequestError(`There is no issue #${number} on ${slug}.`, 404)
  return toGhIssue(data.repository.issue)
}

/** Fetch rendered `bodyHTML` for an issue and its comments so private attachment URLs can be resolved. */
export async function viewIssueBodyHtml(
  requester: Requester,
  slug: string,
  number: number,
): Promise<{ bodyHTML: string; comments: { url: string; bodyHTML: string }[] } | null> {
  const data = await requester.graphql<{
    repository: {
      issue: {
        bodyHTML?: string | null
        comments?: { nodes?: ({ url?: string | null; bodyHTML?: string | null } | null)[] } | null
      } | null
    } | null
  }>(
    `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { bodyHTML comments(first: 100) { nodes { url bodyHTML } } } } }`,
    { ...ownerAndName(slug), number },
  )
  const issue = data.repository?.issue
  if (!issue) return null
  const comments = (issue.comments?.nodes ?? [])
    .filter((item): item is { url?: string | null; bodyHTML?: string | null } => item !== null)
    .map((item) => ({ url: typeof item.url === 'string' ? item.url : '', bodyHTML: typeof item.bodyHTML === 'string' ? item.bodyHTML : '' }))
  return {
    bodyHTML: typeof issue.bodyHTML === 'string' ? issue.bodyHTML : '',
    comments,
  }
}

export interface IssueCreateProgressUpdate {
  phase: 'uploading' | 'creating'
  current: number
  total: number
  fileName?: string
}

/** Look up the numeric repository ID required by GitHub's user-attachments upload endpoint. */
export async function resolveRepositoryId(credential: Credential, slug: string): Promise<number> {
  const { value } = await rest<{ id?: unknown }>(credential, 'GET', repoPath(slug))
  if (typeof value?.id !== 'number' || !Number.isInteger(value.id) || value.id <= 0) {
    throw new GitHubRequestError('Could not determine the repository ID for image upload.', 200)
  }
  return value.id
}

function formatUploadFailure(status: number, text: string, fileName: string, credential: Credential): GitHubRequestError {
  if (status === 401) return failed(401, text, credential)
  if (status === 404) {
    return new GitHubRequestError(`Could not upload ${fileName}: attaching images requires write access to the repository.`, 404)
  }
  if (status === 413) {
    return new GitHubRequestError(`Could not upload ${fileName}: image is too large (maximum 10 MB).`, 413)
  }
  if (status === 422) {
    let said = ''
    try {
      said = formatRestErrorBody(JSON.parse(text) as { message?: unknown; errors?: unknown })
    } catch {
      said = normalizeSpace(text).slice(0, 200)
    }
    return new GitHubRequestError(`Could not upload ${fileName}${said ? `: ${said}` : ''}`, 422)
  }
  if (status === 429) {
    return new GitHubRequestError(`Could not upload ${fileName}: rate limited; please wait and try again.`, 429)
  }
  return failed(status, text, credential)
}

/** Upload one staged issue image to GitHub's user-attachments endpoint and return its permanent asset URL. */
export async function uploadIssueImage(
  credential: Credential,
  repositoryId: number,
  image: IssueImageAttachment,
  retried = false,
): Promise<string> {
  const bytes = Buffer.from(image.data, 'base64')
  const mimeType = detectIssueImageMimeType(image.name, image.mimeType)
  const validationError = validateIssueImage({ name: image.name, mimeType: mimeType ?? '', sizeBytes: bytes.byteLength })
  if (validationError || !mimeType) {
    throw new GitHubRequestError(validationError ?? 'Unsupported image format.', 400)
  }
  const fileName = sanitizeIssueImageFilename(image.name, mimeType)
  const query = new URLSearchParams({
    name: fileName,
    content_type: mimeType,
    repository_id: String(repositoryId),
  })
  const url = `${uploadRoot(credential.host)}/user-attachments/assets?${query}`
  const send = (): Promise<Response> =>
    fetch(url, {
      method: 'POST',
      headers: {
        ...headers(credential.token),
        'Content-Type': 'application/octet-stream',
      },
      body: bytes,
      signal: AbortSignal.timeout(60_000),
    })

  let response = await send()
  if ([502, 503, 504].includes(response.status)) {
    await new Promise((resolve) => setTimeout(resolve, 1500))
    response = await send()
  }
  const text = await response.text()
  if (!response.ok) {
    if (response.status === 401 && !retried) {
      let refreshed: Credential | null = null
      try {
        refreshed = await tokenExpired(credential)
      } catch {
        throw failure(401, text, credential.host)
      }
      if (refreshed) return uploadIssueImage(refreshed, repositoryId, image, true)
    }
    throw formatUploadFailure(response.status, text, fileName, credential)
  }
  let parsed: { url?: unknown } | null = null
  try {
    parsed = text ? (JSON.parse(text) as { url?: unknown }) : null
  } catch {
    parsed = null
  }
  if (typeof parsed?.url !== 'string' || !parsed.url.trim()) {
    throw new GitHubRequestError(`GitHub did not return an asset URL for ${fileName}.`, 200)
  }
  return parsed.url.trim()
}

/** Open an issue; resolves with its number. */
export async function createIssue(
  credential: Credential,
  slug: string,
  input: CreateIssueInput,
  onProgress?: (progress: IssueCreateProgressUpdate) => void,
): Promise<number> {
  const images = input.images ?? []
  let body = input.body
  if (images.length > 0) {
    if (images.length > MAX_ISSUE_IMAGES) {
      throw new GitHubRequestError(`At most ${MAX_ISSUE_IMAGES} images can be attached to an issue.`, 400)
    }
    checkGitHubImageUploadHost(credential.host)
    for (const img of images) {
      const bytes = Buffer.from(img.data, 'base64')
      const mimeType = detectIssueImageMimeType(img.name, img.mimeType)
      const error = validateIssueImage({ name: img.name, mimeType: mimeType ?? '', sizeBytes: bytes.byteLength })
      if (error) throw new GitHubRequestError(error, 400)
    }
    const repositoryId = await resolveRepositoryId(credential, slug)
    const uploaded: { id: string; alt: string; url: string }[] = []
    for (let index = 0; index < images.length; index++) {
      const image = images[index]
      onProgress?.({ phase: 'uploading', current: index + 1, total: images.length, fileName: image.name })
      const url = await uploadIssueImage(credential, repositoryId, image)
      uploaded.push({
        id: image.id,
        alt: image.alt?.trim() || defaultIssueImageAlt(image.name),
        url,
      })
    }
    body = embedUploadedIssueImages(input.body, uploaded)
    onProgress?.({ phase: 'creating', current: images.length, total: images.length })
  }
  const payload: Record<string, unknown> = { title: input.title, body }
  if (input.labels?.length) payload.labels = input.labels
  if (input.assignees?.length) payload.assignees = input.assignees
  const { value } = await rest<{ number: number }>(credential, 'POST', `${repoPath(slug)}/issues`, payload)
  return value.number
}

export async function commentOnIssue(credential: Credential, slug: string, number: number, body: string): Promise<void> {
  await rest(credential, 'POST', `${repoPath(slug)}/issues/${number}/comments`, { body })
}

export async function setIssueState(credential: Credential, slug: string, number: number, state: 'open' | 'closed'): Promise<void> {
  await rest(credential, 'PATCH', `${repoPath(slug)}/issues/${number}`, { state })
}

/** Update an issue's title, body, labels, or assignees via GitHub's REST API. */
export async function updateIssue(requester: Requester, slug: string, number: number, input: UpdateIssueInput): Promise<void> {
  if (input.title !== undefined && !input.title.trim()) {
    throw new Error('Issue title cannot be empty.')
  }
  const payload: Record<string, unknown> = {}
  if (input.title !== undefined) payload.title = input.title.trim()
  if (input.body !== undefined) payload.body = input.body
  if (input.labels !== undefined) payload.labels = input.labels
  if (input.assignees !== undefined) payload.assignees = input.assignees
  if (Object.keys(payload).length === 0) return
  await requester.rest('PATCH', `${repoPath(slug)}/issues/${number}`, payload)
}

/** Permanently delete an issue via GitHub's GraphQL `deleteIssue` mutation (REST has no delete issue endpoint). */
export async function deleteIssue(requester: Requester, slug: string, number: number, issueId?: string): Promise<void> {
  let id = issueId?.trim() ?? ''
  if (!id) {
    const data = await requester.graphql<{ repository: { issue: { id?: string | null } | null } | null }>(
      'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { id } } }',
      { ...ownerAndName(slug), number },
    )
    const issue = data.repository?.issue
    if (!issue) throw new GitHubRequestError(`There is no issue #${number} on ${slug}.`, 404)
    id = typeof issue.id === 'string' ? issue.id.trim() : ''
    if (!id) throw new GitHubRequestError(`Could not determine the node ID for issue #${number} on ${slug}.`, 200)
  }
  await requester.graphql<{ deleteIssue: { repository?: { nameWithOwner?: string | null } | null } | null }>(
    'mutation($issueId: ID!) { deleteIssue(input: { issueId: $issueId }) { repository { nameWithOwner } } }',
    { issueId: id },
  )
}

/** List labels and assignable users available on `slug` for editing an issue. */
export async function listIssueEditOptions(requester: Requester, slug: string): Promise<IssueEditOptions> {
  const [rawLabels, rawAssignees] = await Promise.all([
    requester.rest<{ name?: unknown; color?: unknown; description?: unknown }[] | null>('GET', `${repoPath(slug)}/labels?per_page=100`).catch(() => []),
    requester.rest<{ login?: unknown; avatar_url?: unknown }[] | null>('GET', `${repoPath(slug)}/assignees?per_page=100`).catch(() => []),
  ])
  const labels: IssueLabelOption[] = (Array.isArray(rawLabels) ? rawLabels : [])
    .filter((item): item is { name: string; color?: unknown; description?: unknown } => typeof item?.name === 'string' && item.name.length > 0)
    .map((item) => {
      const color = typeof item.color === 'string' ? item.color.trim().replace(/^#/, '') : ''
      const description = typeof item.description === 'string' ? item.description.trim() : ''
      return {
        name: item.name,
        ...(color ? { color } : {}),
        ...(description ? { description } : {}),
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
  const assignees: IssueAssigneeOption[] = (Array.isArray(rawAssignees) ? rawAssignees : [])
    .filter((item): item is { login: string; avatar_url?: unknown } => typeof item?.login === 'string' && item.login.length > 0)
    .map((item) => ({
      id: item.login,
      label: item.login,
      ...(typeof item.avatar_url === 'string' && item.avatar_url ? { avatarUrl: item.avatar_url } : {}),
    }))
    .sort((a, b) => a.label.localeCompare(b.label))
  return {
    labels,
    assignees,
    singleAssignee: false,
    allowCustomLabels: false,
    allowCustomAssignees: false,
  }
}

/** A run as the REST API answers for it. */
export interface RestRun {
  id: number
  run_number?: number
  run_attempt?: number
  name?: string
  display_title?: string
  status?: string
  conclusion?: string | null
  event?: string
  head_branch?: string | null
  head_sha?: string
  actor?: { login?: string; avatar_url?: string } | null
  run_started_at?: string | null
  created_at?: string
  updated_at?: string
  html_url?: string
}

/** One step inside a job as the REST API answers for it. */
export interface RestJobStep {
  name?: string
  number?: number
  status?: string
  conclusion?: string | null
  started_at?: string | null
  completed_at?: string | null
}

/** One job inside a workflow run as the REST API answers for it. */
export interface RestJob {
  id: number
  name?: string
  status?: string
  conclusion?: string | null
  started_at?: string | null
  completed_at?: string | null
  runner_name?: string | null
  html_url?: string
  steps?: RestJobStep[]
}

/** A REST workflow run put in the shape `gh run list --json` prints it. Pure. */
export function toGhRun(run: RestRun): Record<string, unknown> {
  return {
    databaseId: run.id,
    number: run.run_number,
    attempt: run.run_attempt,
    workflowName: run.name,
    displayTitle: run.display_title,
    status: run.status,
    conclusion: run.conclusion,
    event: run.event,
    headBranch: run.head_branch ?? '',
    headSha: run.head_sha ?? '',
    actor: run.actor?.login ?? '',
    actorAvatarUrl: run.actor?.avatar_url ?? '',
    startedAt: run.run_started_at ?? '',
    createdAt: run.created_at,
    updatedAt: run.updated_at,
    url: run.html_url,
  }
}

/** Recent runs of the repository's workflows, in the shape `gh run list --json` prints them. */
export async function listWorkflowRuns(credential: Credential, slug: string, limit: number, branch?: string): Promise<Record<string, unknown>[]> {
  const query = new URLSearchParams({ per_page: String(limit), ...(branch ? { branch } : {}) })
  const { value } = await rest<{ workflow_runs?: RestRun[] }>(credential, 'GET', `${repoPath(slug)}/actions/runs?${query}`)
  return (value?.workflow_runs ?? []).map(toGhRun)
}

/** One workflow run together with its jobs and steps. */
export async function viewWorkflowRun(requester: Requester, slug: string, runId: number): Promise<{ run: RestRun; jobs: RestJob[] }> {
  const [run, jobsResponse] = await Promise.all([
    requester.rest<RestRun>('GET', `${repoPath(slug)}/actions/runs/${runId}`),
    requester.rest<{ jobs?: RestJob[] }>('GET', `${repoPath(slug)}/actions/runs/${runId}/jobs?per_page=100`),
  ])
  return { run, jobs: jobsResponse?.jobs ?? [] }
}

/** A repository as the REST API lists it; only the parts that are read. */
export interface RestRepository {
  full_name?: unknown
  name?: unknown
  owner?: { login?: unknown } | null
  description?: unknown
  private?: unknown
  fork?: unknown
  archived?: unknown
  pushed_at?: unknown
  clone_url?: unknown
  ssh_url?: unknown
}

/** How many repositories a page of `/user/repos` holds, the most GitHub gives. */
const REPO_PAGE = 100

/** How many pages are read at most: enough for a thousand repositories, without waiting on an account that reaches tens of thousands. */
const REPO_PAGES = 10

/** A repository as the REST API lists it, put in the shape the interface reads; null when it lacks a name or an address to clone. Pure. */
export function toRepository(repo: RestRepository): GitHubRepository | null {
  const text = (value: unknown): string => (typeof value === 'string' ? value : '')
  const fullName = text(repo.full_name)
  const httpsUrl = text(repo.clone_url)
  if (!fullName.includes('/') || !httpsUrl) return null
  return {
    fullName,
    owner: text(repo.owner?.login) || fullName.split('/')[0],
    name: text(repo.name) || fullName.split('/')[1],
    description: text(repo.description),
    private: repo.private === true,
    fork: repo.fork === true,
    archived: repo.archived === true,
    pushedAt: Date.parse(text(repo.pushed_at)) || 0,
    httpsUrl,
    sshUrl: text(repo.ssh_url),
  }
}

/** The repositories the token's owner owns, collaborates on, or reaches through an organisation, most recently pushed first. */
export async function listRepositories(credential: Credential): Promise<GitHubRepository[]> {
  const repositories: GitHubRepository[] = []
  for (let page = 1; page <= REPO_PAGES; page++) {
    const query = new URLSearchParams({ affiliation: 'owner,collaborator,organization_member', sort: 'pushed', direction: 'desc', per_page: String(REPO_PAGE), page: String(page) })
    const { value } = await rest<RestRepository[] | null>(credential, 'GET', `/user/repos?${query}`)
    const listed = Array.isArray(value) ? value : []
    for (const repo of listed) {
      const read = toRepository(repo)
      if (read) repositories.push(read)
    }
    if (listed.length < REPO_PAGE) break
  }
  return repositories
}

/** Fork the repository under the signed-in user's account: the fork's addresses. */
export async function forkRepository(credential: Credential, slug: string): Promise<{ fullName: string; cloneUrl: string; sshUrl: string }> {
  const { value } = await rest<{ full_name: string; clone_url: string; ssh_url: string }>(credential, 'POST', `${repoPath(slug)}/forks`, {})
  return { fullName: value.full_name, cloneUrl: value.clone_url, sshUrl: value.ssh_url }
}

// ---------------------------------------------------------------------------
// Asked either way: with a token, or through `gh api`
// ---------------------------------------------------------------------------

/** How requests reach GitHub: with a token opengit holds, or through the user's own `gh`. */
export interface Requester {
  rest<T>(method: string, path: string, body?: unknown): Promise<T>
  graphql<T>(query: string, variables: Record<string, unknown>): Promise<T>
}

/** Requests made with the token of an account signed in to in Preferences. */
export function tokenRequester(credential: Credential): Requester {
  return {
    rest: async <T>(method: string, path: string, body?: unknown): Promise<T> => (await rest<T>(credential, method, path, body)).value,
    graphql: <T>(query: string, variables: Record<string, unknown>): Promise<T> => graphql<T>(credential, query, variables),
  }
}

/** The forks of a repository, newest first. */
export async function listForks(requester: Requester, slug: string): Promise<GitHubRepository[]> {
  const listed = await requester.rest<RestRepository[] | null>('GET', `${repoPath(slug)}/forks?sort=newest&per_page=100`)
  return (Array.isArray(listed) ? listed : []).map(toRepository).filter((repo): repo is GitHubRepository => repo !== null)
}

/** The signed-in user, then the organisations they belong to. */
export async function listOwners(requester: Requester): Promise<GitHubOwner[]> {
  const [user, orgs] = await Promise.all([requester.rest<{ login?: unknown }>('GET', '/user'), requester.rest<{ login?: unknown }[] | null>('GET', '/user/orgs?per_page=100')])
  const owners: GitHubOwner[] = []
  if (typeof user?.login === 'string') owners.push({ login: user.login, kind: 'user' })
  for (const org of Array.isArray(orgs) ? orgs : []) if (typeof org?.login === 'string') owners.push({ login: org.login, kind: 'organization' })
  return owners
}

/** The name GitHub would give a repository called `name`: what it keeps of it, the rest made dashes. Pure. */
export function repositoryNameFor(name: string): string {
  return name
    .trim()
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** Make an empty repository under the signed-in user, or under one of their organisations. */
export async function createRepository(requester: Requester, input: { owner: string; ownerKind: GitHubOwner['kind']; name: string; description: string; private: boolean }): Promise<GitHubRepository> {
  const path = input.ownerKind === 'user' ? '/user/repos' : `/orgs/${encodeURIComponent(input.owner)}/repos`
  const created = await requester.rest<RestRepository>('POST', path, { name: input.name, description: input.description, private: input.private, auto_init: false })
  const repo = toRepository(created ?? {})
  if (!repo) throw new GitHubRequestError('GitHub made the repository, but did not say where it is.', 200)
  return repo
}

/** Add a public key to the signed-in user's account, for git over SSH. */
export async function addSshKey(requester: Requester, input: { title: string; key: string }): Promise<void> {
  await requester.rest('POST', '/user/keys', { title: input.title, key: input.key.trim() })
}

/** The state a check is in, for one GitHub Actions run or for another service's status. Pure. */
export function checkOf(node: Record<string, unknown>): PullRequestCheck | null {
  const text = (value: unknown): string => (typeof value === 'string' ? value : '')
  if (node.__typename === 'CheckRun') {
    const conclusion = text(node.conclusion)
    const status: PullRequestCheck['status'] =
      node.status !== 'COMPLETED'
        ? 'pending'
        : conclusion === 'SUCCESS'
          ? 'success'
          : conclusion === 'NEUTRAL'
            ? 'neutral'
            : conclusion === 'SKIPPED' || conclusion === 'STALE'
              ? 'skipped'
              : 'failure'
    return { name: text(node.name) || 'Check', status, url: text(node.detailsUrl) }
  }
  if (node.__typename === 'StatusContext') {
    const state = text(node.state)
    const status: PullRequestCheck['status'] = state === 'SUCCESS' ? 'success' : state === 'FAILURE' || state === 'ERROR' ? 'failure' : 'pending'
    return { name: text(node.context) || 'Status', status, url: text(node.targetUrl) }
  }
  return null
}

/** What is read of a pull request beyond what it is listed with: put in the shape the interface reads. Pure. */
export function pullRequestParts(
  node: Record<string, unknown>,
): Pick<PullRequestDetails, 'comments' | 'reviews' | 'checkRuns' | 'requestedReviewers' | 'assignees' | 'labels'> {
  const nodes = <T>(value: unknown): T[] => ((value as { nodes?: (T | null)[] } | null)?.nodes ?? []).filter((item): item is T => item !== null && item !== undefined)
  const text = (value: unknown): string => (typeof value === 'string' ? value : '')
  const time = (value: unknown): number => Date.parse(text(value)) || 0
  type Who = { login?: string; avatarUrl?: string } | null
  const comments = nodes<{ author: Who; body?: string; bodyHTML?: string; createdAt?: string; url?: string; isMinimized?: boolean }>(node.comments)
    .filter((comment) => !comment.isMinimized)
    .map((comment) => ({
      author: comment.author?.login ?? 'ghost',
      authorAvatarUrl: comment.author?.avatarUrl ?? '',
      body: resolveGitHubAttachmentUrls(text(comment.body), text(comment.bodyHTML)),
      createdAt: time(comment.createdAt),
      url: text(comment.url),
    }))
  const STATES = ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING']
  const reviews: PullRequestReview[] = nodes<{ author: Who; state?: string; body?: string; bodyHTML?: string; submittedAt?: string; url?: string }>(node.reviews)
    .filter((review) => STATES.includes(text(review.state)))
    .map((review) => ({
      author: review.author?.login ?? 'ghost',
      authorAvatarUrl: review.author?.avatarUrl ?? '',
      state: review.state as PullRequestReview['state'],
      body: resolveGitHubAttachmentUrls(text(review.body), text(review.bodyHTML)),
      submittedAt: time(review.submittedAt),
      url: text(review.url),
    }))
  const requestedReviewers = nodes<{ requestedReviewer?: { login?: string; name?: string } | null }>(node.reviewRequests)
    .map((request) => request.requestedReviewer?.login ?? request.requestedReviewer?.name ?? '')
    .filter(Boolean)
  const contexts = (node.commits as { nodes?: { commit?: { statusCheckRollup?: { contexts?: { nodes?: Record<string, unknown>[] } } | null } }[] } | undefined)?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []
  return {
    comments,
    reviews,
    checkRuns: contexts.map((context) => (context ? checkOf(context) : null)).filter((check): check is PullRequestCheck => check !== null),
    requestedReviewers,
    assignees: nodes<{ login?: string }>(node.assignees).map((item) => text(item.login)).filter(Boolean),
    labels: nodes<{ name?: string }>(node.labels).map((item) => text(item.name)).filter(Boolean),
  }
}

/** One pull request with all that is read of it, and the merge methods its repository allows. */
export async function viewPullRequestDetails(requester: Requester, slug: string, number: number): Promise<{ node: Record<string, unknown>; mergeMethods: MergeMethod[] }> {
  const data = await requester.graphql<{ repository: { mergeCommitAllowed?: boolean; squashMergeAllowed?: boolean; rebaseMergeAllowed?: boolean; pullRequest: Record<string, unknown> | null } }>(
    `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed pullRequest(number: $number) { ${PR_DETAIL_FIELDS} } } }`,
    { ...ownerAndName(slug), number },
  )
  if (!data.repository.pullRequest) throw new GitHubRequestError(`There is no pull request #${number} on ${slug}.`, 404)
  const methods: MergeMethod[] = []
  if (data.repository.mergeCommitAllowed !== false) methods.push('merge')
  if (data.repository.squashMergeAllowed !== false) methods.push('squash')
  if (data.repository.rebaseMergeAllowed !== false) methods.push('rebase')
  return { node: data.repository.pullRequest, mergeMethods: methods }
}

/** Say something in a pull request's conversation, as on an issue's. */
export async function commentOn(requester: Requester, slug: string, number: number, body: string): Promise<void> {
  await requester.rest('POST', `${repoPath(slug)}/issues/${number}/comments`, { body })
}

/** Submit a review: an approval, a request for changes, or a comment alone. */
export async function reviewPullRequest(requester: Requester, slug: string, number: number, input: { event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; body: string }): Promise<void> {
  await requester.rest('POST', `${repoPath(slug)}/pulls/${number}/reviews`, { event: input.event, ...(input.body.trim() ? { body: input.body } : {}) })
}

export async function mergePullRequest(requester: Requester, slug: string, number: number, method: MergeMethod): Promise<void> {
  await requester.rest('PUT', `${repoPath(slug)}/pulls/${number}/merge`, { merge_method: method })
}

export async function setPullRequestState(requester: Requester, slug: string, number: number, state: 'open' | 'closed'): Promise<void> {
  await requester.rest('PATCH', `${repoPath(slug)}/pulls/${number}`, { state })
}

/** Mark a draft pull request ready for review via GitHub's GraphQL API (REST does not support clearing `draft`). */
export async function markPullRequestReadyForReview(
  requester: Requester,
  slug: string,
  number: number,
  pullRequestId?: string,
): Promise<void> {
  let id = pullRequestId?.trim() ?? ''
  if (!id) {
    const data = await requester.graphql<{ repository: { pullRequest: { id?: string | null } | null } | null }>(
      'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } } }',
      { ...ownerAndName(slug), number },
    )
    const pr = data.repository?.pullRequest
    if (!pr) throw new GitHubRequestError(`There is no pull request #${number} on ${slug}.`, 404)
    id = typeof pr.id === 'string' ? pr.id.trim() : ''
    if (!id) throw new GitHubRequestError(`Could not determine the node ID for pull request #${number} on ${slug}.`, 200)
  }
  await requester.graphql<{ markPullRequestReadyForReview: { pullRequest: { isDraft?: boolean } | null } | null }>(
    'mutation($pullRequestId: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) { pullRequest { isDraft } } }',
    { pullRequestId: id },
  )
}

/** Ask for reviews, assign and label a pull request just opened; each only where some are given. */
export async function addPullRequestExtras(requester: Requester, slug: string, number: number, input: Pick<CreatePullRequestInput, 'reviewers' | 'assignees' | 'labels'>): Promise<void> {
  const reviewers = input.reviewers ?? []
  const assignees = input.assignees ?? []
  const labels = input.labels ?? []
  if (reviewers.length) await requester.rest('POST', `${repoPath(slug)}/pulls/${number}/requested_reviewers`, { reviewers })
  if (assignees.length) await requester.rest('POST', `${repoPath(slug)}/issues/${number}/assignees`, { assignees })
  if (labels.length) await requester.rest('POST', `${repoPath(slug)}/issues/${number}/labels`, { labels })
}

/** The avatar GitHub gives an address of its own, without asking it: `ID+login@users.noreply.github.com`, or the older `login@…`. Pure. */
export function noreplyAvatar(email: string): string | null {
  const withId = /^(\d+)\+[\w-]+@users\.noreply\.github\.com$/i.exec(email)
  if (withId) return `https://avatars.githubusercontent.com/u/${withId[1]}?s=64&v=4`
  const plain = /^([\w-]+)@users\.noreply\.github\.com$/i.exec(email)
  return plain ? `https://github.com/${plain[1]}.png?size=64` : null
}

/** How many authors are looked up in one request. */
const AVATAR_BATCH = 50

/** The avatars of commit authors, by email, each looked up through one of their commits: authors GitHub links to no account are left out. */
export async function commitAvatars(requester: Requester, slug: string, authors: readonly { email: string; sha: string }[]): Promise<Record<string, string>> {
  const found: Record<string, string> = {}
  const asked = authors.filter((author) => /^[0-9a-f]{40}$/i.test(author.sha))
  for (let start = 0; start < asked.length; start += AVATAR_BATCH) {
    const batch = asked.slice(start, start + AVATAR_BATCH)
    const declared = batch.map((_, index) => `$o${index}: GitObjectID!`).join(', ')
    const fields = batch.map((_, index) => `a${index}: object(oid: $o${index}) { ... on Commit { author { user { avatarUrl(size: 64) } } } }`).join(' ')
    const variables: Record<string, unknown> = { ...ownerAndName(slug) }
    batch.forEach((author, index) => (variables[`o${index}`] = author.sha))
    const data = await requester.graphql<{ repository: Record<string, { author?: { user?: { avatarUrl?: string } | null } | null } | null> | null }>(
      `query($owner: String!, $name: String!, ${declared}) { repository(owner: $owner, name: $name) { ${fields} } }`,
      variables,
    )
    batch.forEach((author, index) => {
      const url = data.repository?.[`a${index}`]?.author?.user?.avatarUrl
      if (url) found[author.email] = url
    })
  }
  return found
}
