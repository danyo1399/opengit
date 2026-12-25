/**
 * Jira REST API client (Cloud v3 with Basic email + API token, and Data Center /
 * Server v2 with Bearer PAT). Pure Node `fetch` with zero Electron imports so
 * unit tests can exercise it directly against a local HTTP stand-in.
 */
import { textToAdf } from '../shared/adf'
import { WORK_ITEM_LIMIT } from '../shared/jira'
import type { IssueAssigneeOption, IssueLabelOption, UpdateIssueInput } from '../shared/types'
import type { JiraItem } from './jira'

export interface JiraCredential {
  baseUrl: string
  email: string
  token: string
  authType: 'basic' | 'bearer'
  apiVersion: 2 | 3
  accountId?: string
}

export interface JiraTransition {
  id: string
  name: string
  toName: string
}

/** Thrown when Jira rejects authentication/authorization on a REST call. */
export class JiraAuthError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'JiraAuthError'
    this.status = status
  }
}

export const SEARCH_FIELDS = [
  'summary',
  'status',
  'creator',
  'reporter',
  'assignee',
  'labels',
  'created',
  'updated',
  'comment',
] as const

/** Format the Authorization header for Basic (Cloud API token) or Bearer (Data Center / Server PAT). */
export function authHeader(credential: Pick<JiraCredential, 'email' | 'token' | 'authType'>): string {
  if (credential.authType === 'basic') {
    return `Basic ${Buffer.from(`${credential.email}:${credential.token}`).toString('base64')}`
  }
  return `Bearer ${credential.token}`
}

/** Extract a human-readable error message from a Jira REST error payload. */
export function jiraErrorMessage(status: number, body: unknown, statusText: string): string {
  if (body && typeof body === 'object') {
    const record = body as { errorMessages?: unknown; errors?: unknown; message?: unknown }
    const messages: string[] = []
    if (Array.isArray(record.errorMessages)) {
      for (const msg of record.errorMessages) {
        if (typeof msg === 'string' && msg.trim()) messages.push(msg.trim())
      }
    }
    if (record.errors && typeof record.errors === 'object' && !Array.isArray(record.errors)) {
      for (const [key, val] of Object.entries(record.errors as Record<string, unknown>)) {
        if (typeof val === 'string' && val.trim()) messages.push(`${key}: ${val.trim()}`)
      }
    }
    if (messages.length > 0) return messages.join('\n')
    if (typeof record.message === 'string' && record.message.trim()) return record.message.trim()
  }
  return statusText || String(status)
}

interface HttpResponse {
  status: number
  ok: boolean
  statusText: string
  body: unknown
}

async function request(baseUrl: string, auth: string, path: string, init: RequestInit = {}): Promise<HttpResponse> {
  let response: Response
  try {
    response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        Authorization: auth,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    throw new Error(`Jira could not be reached: ${(error as Error).message}`)
  }
  const text = await response.text().catch(() => '')
  let body: unknown = null
  if (text.trim()) {
    try {
      body = JSON.parse(text)
    } catch {
      body = null
    }
  }
  return { status: response.status, ok: response.ok, statusText: response.statusText, body }
}

function assertOk(res: HttpResponse): void {
  if (res.ok) return
  if (res.status === 401) throw new JiraAuthError(401, 'Jira refused your token.')
  throw new Error(`Jira answered ${res.status}: ${jiraErrorMessage(res.status, res.body, res.statusText)}`)
}

interface MyselfPayload {
  displayName?: string
  name?: string
  key?: string
  accountId?: string
  emailAddress?: string
}

function isUserPayload(body: unknown): body is MyselfPayload {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const user = body as MyselfPayload
  return (
    typeof user.displayName === 'string' ||
    typeof user.accountId === 'string' ||
    typeof user.name === 'string' ||
    typeof user.key === 'string' ||
    typeof user.emailAddress === 'string'
  )
}

/**
 * Verify a Jira site URL and credentials against `/rest/api/3/myself` (Cloud)
 * or `/rest/api/2/myself` (Data Center / Server) and detect the REST API version.
 */
export async function verifyCredentials(input: {
  baseUrl: string
  email: string
  token: string
}): Promise<{ displayName: string; email: string; authType: 'basic' | 'bearer'; apiVersion: 2 | 3; accountId: string }> {
  const email = input.email.trim()
  const authType: 'basic' | 'bearer' = email ? 'basic' : 'bearer'
  const auth = authHeader({ email, token: input.token, authType })

  let apiVersion: 2 | 3 = 3
  let res = await request(input.baseUrl, auth, '/rest/api/3/myself')
  if (res.status === 404 || res.status === 405) {
    apiVersion = 2
    res = await request(input.baseUrl, auth, '/rest/api/2/myself')
  }

  if (res.status === 401 || res.status === 403) {
    throw new JiraAuthError(
      res.status,
      `Jira refused these credentials. Check your token${authType === 'basic' ? ' and email address.' : '.'}`,
    )
  }
  if (!res.ok) {
    throw new Error(`Jira answered ${res.status}: ${jiraErrorMessage(res.status, res.body, res.statusText)}`)
  }
  if (!isUserPayload(res.body)) {
    throw new Error('Jira did not answer with a user profile. Check that the site URL points directly to your Jira server.')
  }

  const user = res.body
  return {
    displayName: user.displayName || user.name || user.emailAddress || email || 'Jira user',
    email,
    authType,
    apiVersion,
    accountId: user.accountId || user.key || user.name || '',
  }
}

/** Search work items using JQL, respecting v3 `/search/jql` (with explicit fields) and v2 `/search`. */
export async function searchWorkItems(
  credential: JiraCredential,
  jql: string,
  limit = WORK_ITEM_LIMIT,
): Promise<JiraItem[]> {
  const auth = authHeader(credential)
  const payload = JSON.stringify({ jql, maxResults: limit, fields: SEARCH_FIELDS })

  let res: HttpResponse
  if (credential.apiVersion === 3) {
    res = await request(credential.baseUrl, auth, '/rest/api/3/search/jql', { method: 'POST', body: payload })
    if (res.status === 404) {
      res = await request(credential.baseUrl, auth, '/rest/api/3/search', { method: 'POST', body: payload })
    }
  } else {
    res = await request(credential.baseUrl, auth, '/rest/api/2/search', { method: 'POST', body: payload })
    if (res.status === 410) {
      res = await request(credential.baseUrl, auth, '/rest/api/2/search/jql', { method: 'POST', body: payload })
    }
  }

  assertOk(res)
  const issues = (res.body as { issues?: unknown } | null)?.issues
  if (!Array.isArray(issues)) return []
  return issues.filter((item): item is JiraItem => Boolean(item) && typeof item === 'object' && typeof (item as JiraItem).key === 'string')
}

/** Fetch a single work item by key. */
export async function getWorkItem(credential: JiraCredential, key: string): Promise<JiraItem> {
  const auth = authHeader(credential)
  const res = await request(credential.baseUrl, auth, `/rest/api/${credential.apiVersion}/issue/${encodeURIComponent(key)}`)
  assertOk(res)
  if (!res.body || typeof res.body !== 'object' || typeof (res.body as JiraItem).key !== 'string') {
    throw new Error('Jira answered, but the work item could not be read.')
  }
  return res.body as JiraItem
}

/** Fetch comments on a work item. */
export async function listComments(credential: JiraCredential, key: string): Promise<unknown> {
  const auth = authHeader(credential)
  const res = await request(
    credential.baseUrl,
    auth,
    `/rest/api/${credential.apiVersion}/issue/${encodeURIComponent(key)}/comment?maxResults=200`,
  )
  assertOk(res)
  return res.body
}

/** Add a comment to a work item (ADF for v3, plain text for v2). */
export async function addComment(credential: JiraCredential, key: string, body: string): Promise<void> {
  const auth = authHeader(credential)
  const payload = JSON.stringify({
    body: credential.apiVersion === 3 ? textToAdf(body) : body,
  })
  const res = await request(credential.baseUrl, auth, `/rest/api/${credential.apiVersion}/issue/${encodeURIComponent(key)}/comment`, {
    method: 'POST',
    body: payload,
  })
  assertOk(res)
}

/** List available workflow transitions for a work item. */
export async function listTransitions(credential: JiraCredential, key: string): Promise<JiraTransition[]> {
  const auth = authHeader(credential)
  const res = await request(credential.baseUrl, auth, `/rest/api/${credential.apiVersion}/issue/${encodeURIComponent(key)}/transitions`)
  assertOk(res)
  const raw = (res.body as { transitions?: unknown } | null)?.transitions
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry): JiraTransition[] => {
    if (!entry || typeof entry !== 'object') return []
    const t = entry as { id?: unknown; name?: unknown; to?: { name?: unknown } | null }
    if (typeof t.id !== 'string' || typeof t.name !== 'string') return []
    return [{ id: t.id, name: t.name, toName: typeof t.to?.name === 'string' ? t.to.name : '' }]
  })
}

/** Transition a work item by transition name or target status name. */
export async function transitionWorkItem(credential: JiraCredential, key: string, transitionName: string): Promise<void> {
  const transitions = await listTransitions(credential, key)
  const target = transitionName.trim()
  const lower = target.toLowerCase()
  const match =
    transitions.find((t) => t.name === target || t.toName === target) ??
    transitions.find((t) => t.name.toLowerCase() === lower || t.toName.toLowerCase() === lower)
  if (!match) {
    throw new Error(`No transition named "${transitionName}" is available for ${key}.`)
  }
  const auth = authHeader(credential)
  const res = await request(credential.baseUrl, auth, `/rest/api/${credential.apiVersion}/issue/${encodeURIComponent(key)}/transitions`, {
    method: 'POST',
    body: JSON.stringify({ transition: { id: match.id } }),
  })
  assertOk(res)
}

/** Create a new work item in Jira and return its key. */
export async function createWorkItem(
  credential: JiraCredential,
  input: { project: string; type: string; title: string; body: string },
): Promise<string> {
  const auth = authHeader(credential)
  const payload = JSON.stringify({
    fields: {
      project: { key: input.project },
      issuetype: { name: input.type },
      summary: input.title,
      ...(input.body.trim()
        ? { description: credential.apiVersion === 3 ? textToAdf(input.body) : input.body }
        : {}),
    },
  })
  const res = await request(credential.baseUrl, auth, `/rest/api/${credential.apiVersion}/issue`, {
    method: 'POST',
    body: payload,
  })
  assertOk(res)
  const key = (res.body as { key?: unknown } | null)?.key
  if (typeof key !== 'string' || !key) {
    throw new Error('The work item was made, but Jira did not return its key.')
  }
  return key
}

/** Update a Jira work item's summary, description, labels, or assignee via REST API. */
export async function updateWorkItem(credential: JiraCredential, key: string, input: UpdateIssueInput): Promise<void> {
  if (input.title !== undefined && !input.title.trim()) {
    throw new Error('Work item summary cannot be empty.')
  }
  const fields: Record<string, unknown> = {}
  if (input.title !== undefined) fields.summary = input.title.trim()
  if (input.body !== undefined) {
    fields.description = credential.apiVersion === 3 ? textToAdf(input.body) : input.body
  }
  if (input.labels !== undefined) {
    fields.labels = [...new Set(input.labels.map((item) => item.trim()).filter(Boolean))]
  }
  if (input.assignees !== undefined) {
    const first = input.assignees[0]?.trim()
    if (!first) fields.assignee = null
    else if (credential.apiVersion === 3) fields.assignee = { accountId: first }
    else fields.assignee = { name: first }
  }
  if (Object.keys(fields).length === 0) return
  const auth = authHeader(credential)
  const res = await request(credential.baseUrl, auth, `/rest/api/${credential.apiVersion}/issue/${encodeURIComponent(key)}`, {
    method: 'PUT',
    body: JSON.stringify({ fields }),
  })
  assertOk(res)
}

/** Delete a Jira work item via REST API (`deleteSubtasks` defaults to `false`). */
export async function deleteWorkItem(
  credential: JiraCredential,
  key: string,
  options?: { deleteSubtasks?: boolean },
): Promise<void> {
  const deleteSubtasks = options?.deleteSubtasks === true
  const auth = authHeader(credential)
  const res = await request(
    credential.baseUrl,
    auth,
    `/rest/api/${credential.apiVersion}/issue/${encodeURIComponent(key)}?deleteSubtasks=${deleteSubtasks ? 'true' : 'false'}`,
    { method: 'DELETE' },
  )
  if (res.ok) return
  if (res.status === 401) throw new JiraAuthError(401, 'Jira refused your token.')
  const message = jiraErrorMessage(res.status, res.body, res.statusText)
  if (!deleteSubtasks && res.status === 400 && /sub-?task/i.test(message)) {
    throw new Error(
      `Cannot delete ${key} because it has subtasks (${message}). Pass deleteSubtasks: true to delete subtasks as well, or delete the subtasks first.`,
    )
  }
  throw new Error(`Jira answered ${res.status}: ${message}`)
}

/** List users assignable to `key`. */
export async function listAssignableUsers(credential: JiraCredential, key: string): Promise<IssueAssigneeOption[]> {
  const auth = authHeader(credential)
  const res = await request(
    credential.baseUrl,
    auth,
    `/rest/api/${credential.apiVersion}/user/assignable/search?issueKey=${encodeURIComponent(key)}&maxResults=50`,
  )
  assertOk(res)
  if (!Array.isArray(res.body)) return []
  const options: IssueAssigneeOption[] = []
  for (const entry of res.body) {
    if (!entry || typeof entry !== 'object') continue
    const user = entry as {
      accountId?: unknown
      name?: unknown
      key?: unknown
      displayName?: unknown
      emailAddress?: unknown
      avatarUrls?: Record<string, unknown> | null
    }
    const id =
      (typeof user.accountId === 'string' && user.accountId) ||
      (typeof user.name === 'string' && user.name) ||
      (typeof user.key === 'string' && user.key) ||
      ''
    const label =
      (typeof user.displayName === 'string' && user.displayName) ||
      (typeof user.name === 'string' && user.name) ||
      id
    if (!id || !label) continue
    const avatarUrl = typeof user.avatarUrls?.['48x48'] === 'string' ? user.avatarUrls['48x48'] : ''
    const secondary =
      typeof user.emailAddress === 'string' && user.emailAddress && user.emailAddress !== label
        ? user.emailAddress
        : undefined
    options.push({
      id,
      label,
      ...(secondary ? { secondary } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
    })
  }
  return options.sort((a, b) => a.label.localeCompare(b.label))
}

/** List labels from Jira Cloud v3 `/rest/api/3/label`; returns `[]` on v2. */
export async function listLabels(credential: JiraCredential): Promise<IssueLabelOption[]> {
  if (credential.apiVersion !== 3) return []
  const auth = authHeader(credential)
  const res = await request(credential.baseUrl, auth, '/rest/api/3/label?maxResults=100')
  assertOk(res)
  const values = (res.body as { values?: unknown } | null)?.values
  if (!Array.isArray(values)) return []
  return values
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((name) => ({ name: name.trim() }))
    .sort((a, b) => a.name.localeCompare(b.name))
}
