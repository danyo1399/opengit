/**
 * Jira through a stored Personal Access Token / API token via its REST API,
 * or Atlassian's own command-line tool (`acli`) when no token is saved. What
 * both answer is read as the REST API's work item, an object with a `key` and
 * its `fields`.
 */
import { execFile } from 'node:child_process'
import { logProcess } from './log'
import { adfToMarkdown } from '../shared/adf'
import type { JiraApi } from '../shared/api'
import { commentCreateArgs, commentListArgs, createArgs, deleteArgs, editArgs, normalizeJiraBaseUrl, numberOf, searchArgs, viewArgs } from '../shared/jira'
import type { Issue, IssueComment, IssueDetails, JiraAccount } from '../shared/types'
import type { JiraAccountStore, StoredJiraAccount } from './jiraAccounts'
import * as jiraClient from './jiraClient'
import { findExecutable } from './tooling'

/** A person as Jira tells of one. */
export interface JiraIdentity {
  accountId?: string
  key?: string
  displayName?: string
  name?: string
  avatarUrls?: Record<string, string> | null
}

/** A work item as the REST API has it. */
export interface JiraItem {
  key?: string
  id?: string
  /** The item's own address on the service, which tells of the site. */
  self?: string
  fields?: Record<string, unknown> | null
}

interface JiraComment {
  id?: string | number
  body?: unknown
  author?: JiraIdentity | null
  createdBy?: JiraIdentity | null
  created?: string
}

const NOT_INSTALLED =
  'Install Atlassian’s command-line tool (acli) from developer.atlassian.com/cloud/acli, then run "acli jira auth login" in a terminal.'
const NOT_CONFIGURED =
  'Sign in to Jira with a personal access token or API token in Preferences › Jira, or install Atlassian’s command-line tool (acli).'
const UNREAD_LIST = 'acli answered, but not with work items as the REST API has them: the list could not be read.'

const when = (time: unknown): number => (typeof time === 'string' ? Date.parse(time) : 0)
const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const identity = (value: unknown): JiraIdentity | null => (value && typeof value === 'object' ? (value as JiraIdentity) : null)
const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : [])
/** The site a work item's own address is on, preserving any server context path; none where it is not an address. */
export const siteOf = (self: unknown): string => {
  if (typeof self !== 'string') return ''
  try {
    const parsed = new URL(self)
    const restIndex = parsed.pathname.indexOf('/rest/api/')
    if (restIndex >= 0) return `${parsed.origin}${parsed.pathname.slice(0, restIndex)}`
    return parsed.origin
  } catch {
    return ''
  }
}

/** An issue as the app shows one. Its number is the one in its key, where there is one. */
export function toIssue(item: JiraItem, fallbackSite = ''): Issue {
  const fields = item.fields ?? {}
  // A status is told by its name and by the category it is in, as the REST API has it.
  const status = (identity(fields.status) ?? {}) as { name?: string; displayName?: string; statusCategory?: { key?: unknown } }
  const closed = status.statusCategory?.key === 'done' || /^(?:done|closed|resolved|complete[d]?|finished)$/i.test(status.name ?? status.displayName ?? '')
  const creator = identity(fields.creator) ?? identity(fields.reporter)
  const assignee = identity(fields.assignee)
  const assigneeName = assignee?.displayName
  const assigneeAvatar = assignee?.avatarUrls?.['48x48'] ?? ''
  const key = item.key ?? ''
  const itemSite = siteOf(item.self) || fallbackSite
  const commentTotal = (fields.comment as { total?: unknown } | null)?.total
  return {
    number: numberOf(key),
    key,
    title: text(fields.summary),
    state: closed ? 'closed' : 'open',
    stateReason: closed ? 'completed' : null,
    author: creator?.displayName ?? 'unknown',
    authorAvatarUrl: creator?.avatarUrls?.['48x48'] ?? '',
    url: itemSite ? `${itemSite}/browse/${key}` : '',
    createdAt: when(fields.created),
    updatedAt: when(fields.updated),
    labels: names(fields.labels),
    assignees: assigneeName ? [assigneeName] : [],
    ...(assigneeName && assigneeAvatar ? { assigneeAvatars: { [assigneeName]: assigneeAvatar } } : {}),
    ...(typeof commentTotal === 'number' ? { commentCount: commentTotal } : {}),
  }
}

/** The work items in what a search answered, wherever in its answer they are; none where it is not an answer at all. Pure. */
export function parseItems(json: string): JiraItem[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(json.replace(/^\uFEFF/, ''))
  } catch {
    return []
  }
  const envelope = parsed as { issues?: unknown; values?: unknown; workItems?: unknown; results?: unknown } | null
  const listed = Array.isArray(parsed) ? parsed : ([envelope?.issues, envelope?.values, envelope?.workItems, envelope?.results].find(Array.isArray) ?? [])
  const items = (listed as unknown[]).filter((item): item is JiraItem => Boolean(item) && typeof item === 'object')
  // Answered with something that is not a work item as the REST API has one: said so, not passed for nothing.
  if (items.length > 0 && items.every((item) => typeof item.key !== 'string')) throw new Error(UNREAD_LIST)
  return items.filter((item) => typeof item.key === 'string')
}

/** The comments in what their listing answered, as the REST API has them: `{ comments }`, or a list. Pure. */
export function parseComments(json: string, page: string): IssueComment[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(json.replace(/^\uFEFF/, ''))
  } catch {
    return []
  }
  const listed = (Array.isArray(parsed) ? parsed : (parsed as { comments?: unknown } | null)?.comments) ?? []
  if (!Array.isArray(listed)) return []
  return (listed as JiraComment[]).map((comment) => ({
    author: (comment.createdBy ?? comment.author)?.displayName ?? 'unknown',
    createdAt: when(comment.created),
    // Kept as Atlassian Document Format, or as text: read as either.
    body: adfToMarkdown(comment.body),
    url: comment.id === undefined ? page : `${page}?focusedCommentId=${comment.id}`,
  }))
}

function matchesUser(person: JiraIdentity | null, accountId?: string, displayName?: string): boolean {
  if (!person) return false
  if (accountId && (person.accountId === accountId || person.key === accountId || person.name === accountId)) return true
  if (!person.accountId && !person.key && !person.name && displayName && person.displayName) {
    return person.displayName.toLowerCase() === displayName.toLowerCase()
  }
  return !accountId && Boolean(displayName && person.displayName?.toLowerCase() === displayName.toLowerCase())
}

/** A work item with what it says and what was said about it. Its description is Atlassian Document Format, or text. */
export function toIssueDetails(
  item: JiraItem,
  comments: unknown,
  site: string,
  options?: { accountId?: string; displayName?: string; states?: string[] },
): IssueDetails {
  const issue = toIssue(item, site)
  const page = issue.url || (site ? `${site}/browse/${issue.key}` : '')
  const fields = item.fields ?? {}
  const creator = identity(fields.creator) ?? identity(fields.reporter)
  const assignee = identity(fields.assignee)
  const status = (identity(fields.status) ?? {}) as { name?: string; displayName?: string }
  const statusName = text(status.name) || text(status.displayName)
  return {
    ...issue,
    url: page,
    body: adfToMarkdown(item.fields?.description),
    comments: parseComments(JSON.stringify(comments ?? null), page),
    isAuthor: options ? matchesUser(creator, options.accountId, options.displayName) : false,
    isAssignee: options ? matchesUser(assignee, options.accountId, options.displayName) : false,
    ...(statusName ? { statusName } : {}),
    ...(options?.states && options.states.length > 0 ? { states: options.states } : {}),
  }
}

/** The key of the work item that was just made, from what the tool wrote: the item itself, or a key in its text. Pure. */
export function createdKey(output: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(output.replace(/^\uFEFF/, ''))
  } catch {
    parsed = null
  }
  const item = (Array.isArray(parsed) ? parsed[0] : parsed) as JiraItem | null
  if (typeof item?.key === 'string') return item.key
  const key = /\b([A-Z][A-Z0-9]+-\d+)\b/i.exec(output)?.[1]
  if (!key) throw new Error('The work item was made, but its key could not be read from what acli wrote.')
  return key.toUpperCase()
}

export function isWorkItemKey(key: string): boolean {
  return /^[A-Z][A-Z0-9_]+-\d+$/.test(key.trim())
}

/** True when `ref` is either a Jira issue key (e.g. `TEAM-7`) or a positive numeric Jira issue ID. */
export function isWorkItemIdOrKey(ref: string): boolean {
  const trimmed = ref.trim()
  return isWorkItemKey(trimmed) || /^[1-9]\d*$/.test(trimmed)
}

/** Why the tool could not do as asked, from what it wrote: its own first lines. */
export function failure(written: string): string {
  const lines = written.trim().split('\n').filter(Boolean)
  return lines.slice(0, 3).join('\n') || 'acli failed.'
}

/** Path of the `acli` executable, resolved on first use. */
let cli: string | null = null

async function acli(args: string[]): Promise<{ stdout: string; stderr: string }> {
  cli ??= await findExecutable('acli')
  if (!cli) throw new Error(NOT_INSTALLED)
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    execFile(cli!, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60_000, windowsHide: true }, (error, stdout, stderr) => {
      logProcess('jira', cli!, args, { startedAt, error, stdout, stderr })
      if (error) reject(new Error(failure(stderr || stdout)))
      else resolve({ stdout, stderr })
    }).stdin?.end()
  })
}

/** What a tool's answer holds as JSON; null where it holds nothing. */
function jsonOf(output: string): unknown {
  try {
    return JSON.parse(output.replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

export function createJiraApi(options?: {
  accounts?: JiraAccountStore
  onAccountChanged?: (account: JiraAccount | null) => void
}): JiraApi {
  /** The site last heard of from a work item, for the addresses of those that do not say. */
  let site = ''
  /** Set when Jira refuses the stored token with 401 until the user signs in again or signs out. */
  let refused = false

  const publicAccount = (stored: StoredJiraAccount): JiraAccount => ({
    baseUrl: stored.baseUrl,
    displayName: stored.displayName,
    email: stored.email,
    authType: stored.authType,
    apiVersion: stored.apiVersion,
    encrypted: stored.encrypted,
    ...(refused ? { refused: true } : {}),
  })

  const activeAccount = async (): Promise<StoredJiraAccount | null> => {
    const stored = (await options?.accounts?.get()) ?? null
    return stored && !refused ? stored : null
  }

  const toCredential = (stored: StoredJiraAccount): jiraClient.JiraCredential => ({
    baseUrl: stored.baseUrl,
    email: stored.email,
    token: stored.token,
    authType: stored.authType,
    apiVersion: stored.apiVersion,
    accountId: stored.accountId,
  })

  const runWithToken = async <T>(stored: StoredJiraAccount, fn: (cred: jiraClient.JiraCredential) => Promise<T>): Promise<T> => {
    try {
      return await fn(toCredential(stored))
    } catch (error) {
      if (error instanceof jiraClient.JiraAuthError && error.status === 401) {
        refused = true
        options?.onAccountChanged?.(publicAccount(stored))
        throw new Error('Jira refused your token. Sign in again in Preferences › Jira.')
      }
      throw error
    }
  }

  /** One work item read by its key or ID via acli, as the REST API has it. */
  const readCli = async (key: string): Promise<JiraItem> => {
    const trimmed = key.trim()
    if (!isWorkItemIdOrKey(trimmed)) throw new Error(`"${key}" is not the key of a work item.`)
    const item = (await acli(viewArgs(trimmed))).stdout
    const parsed = jsonOf(item) as JiraItem | null
    if (typeof parsed?.key !== 'string') throw new Error(UNREAD_LIST.replace('the list', 'the work item'))
    site = siteOf(parsed.self) || site
    return parsed
  }

  const view = async (key: string): Promise<IssueDetails> => {
    const trimmed = key.trim()
    if (!isWorkItemIdOrKey(trimmed)) throw new Error(`"${key}" is not the key of a work item.`)
    const stored = await activeAccount()
    if (stored) {
      const item = await runWithToken(stored, (cred) => jiraClient.getWorkItem(cred, trimmed))
      const resolvedKey = item.key ?? trimmed
      const [said, transitions] = await Promise.all([
        jiraClient.listComments(toCredential(stored), resolvedKey).then(
          (comments) => ({ comments, failure: '' }),
          (error: Error) => ({ comments: null, failure: error.message }),
        ),
        jiraClient.listTransitions(toCredential(stored), resolvedKey).catch(() => []),
      ])
      const currentStatus = text((item.fields?.status as { name?: unknown } | null)?.name).trim().toLowerCase()
      const states = [...new Set(transitions.map((t) => t.name).filter((name) => name && name.toLowerCase() !== currentStatus))]
      const details = toIssueDetails(item, said.comments, stored.baseUrl, {
        accountId: stored.accountId,
        displayName: stored.displayName,
        states,
      })
      return said.failure ? { ...details, commentsUnavailable: said.failure } : details
    }
    const item = await readCli(trimmed)
    const resolvedKey = item.key ?? trimmed
    // What was said about it; where that could not be read, said so, as the item still reads.
    const said = await acli(commentListArgs(resolvedKey)).then(
      (output) => ({ comments: jsonOf(output.stdout), failure: '' }),
      (error: Error) => ({ comments: null, failure: error.message }),
    )
    const details = toIssueDetails(item, said.comments, site)
    return said.failure ? { ...details, commentsUnavailable: said.failure } : details
  }

  return {
    /** Whether Jira is configured via a stored token or `acli`. */
    async connection() {
      const stored = await activeAccount()
      if (stored) {
        return { ready: true, reason: '', site: stored.baseUrl, displayName: stored.displayName }
      }
      if (await findExecutable('acli')) {
        return { ready: true, reason: '' }
      }
      return { ready: false, reason: NOT_CONFIGURED }
    },

    async account() {
      const stored = (await options?.accounts?.get()) ?? null
      return stored ? publicAccount(stored) : null
    },

    async signInWithToken(input) {
      if (!options?.accounts) throw new Error('Jira account storage is unavailable.')
      const baseUrl = normalizeJiraBaseUrl(input.baseUrl)
      const token = input.token.trim()
      if (!token) throw new Error('Paste a token to sign in with.')
      const verified = await jiraClient.verifyCredentials({
        baseUrl,
        email: (input.email ?? '').trim(),
        token,
      })
      const stored = await options.accounts.save({
        baseUrl,
        displayName: verified.displayName,
        email: verified.email,
        authType: verified.authType,
        apiVersion: verified.apiVersion,
        token,
        ...(verified.accountId ? { accountId: verified.accountId } : {}),
      })
      refused = false
      site = baseUrl
      const account = publicAccount(stored)
      options.onAccountChanged?.(account)
      return account
    },

    async signOut() {
      refused = false
      await options?.accounts?.remove()
      options?.onAccountChanged?.(null)
    },

    async listWorkItems(jql) {
      const stored = await activeAccount()
      if (stored) {
        const items = await runWithToken(stored, (cred) => jiraClient.searchWorkItems(cred, jql))
        return items.map((item) => toIssue(item, stored.baseUrl))
      }
      const items = parseItems((await acli(searchArgs(jql))).stdout)
      items.slice(0, 1).forEach((item) => (site = siteOf(item.self) || site))
      return items.map((item) => toIssue(item))
    },

    viewWorkItem: view,

    async commentOnWorkItem(key, body) {
      if (!isWorkItemKey(key)) throw new Error(`"${key}" is not the key of a work item.`)
      const stored = await activeAccount()
      if (stored) {
        await runWithToken(stored, (cred) => jiraClient.addComment(cred, key, body))
        return view(key)
      }
      await acli(commentCreateArgs(key, body))
      return view(key)
    },

    async transitionWorkItem(key, transitionName) {
      if (!isWorkItemKey(key)) throw new Error(`"${key}" is not the key of a work item.`)
      const stored = await activeAccount()
      if (!stored) throw new Error('Moving work items requires signing in to Jira with a token in Preferences › Jira.')
      await runWithToken(stored, (cred) => jiraClient.transitionWorkItem(cred, key, transitionName))
      return view(key)
    },

    async createWorkItem(input) {
      const stored = await activeAccount()
      if (stored) {
        const key = await runWithToken(stored, (cred) => jiraClient.createWorkItem(cred, input))
        return view(key)
      }
      const output = await acli(createArgs(input))
      return view(createdKey(`${output.stdout}\n${output.stderr}`))
    },

    async updateWorkItem(key, input) {
      if (!isWorkItemKey(key)) throw new Error(`"${key}" is not the key of a work item.`)
      const stored = await activeAccount()
      if (stored) {
        await runWithToken(stored, (cred) => jiraClient.updateWorkItem(cred, key, input))
        return view(key)
      }
      const args = editArgs(key, input)
      if (args.length > 0) await acli(args)
      return view(key)
    },

    async deleteIssue(issueKey, deleteOptions) {
      const trimmed = issueKey.trim()
      if (!isWorkItemIdOrKey(trimmed)) throw new Error(`"${issueKey}" is not the key of a work item.`)
      const deleteSubtasks = deleteOptions?.deleteSubtasks === true
      const snapshot = await view(trimmed)
      const targetKey = snapshot.key || trimmed
      const stored = await activeAccount()
      if (stored) {
        await runWithToken(stored, (cred) => jiraClient.deleteWorkItem(cred, targetKey, { deleteSubtasks }))
        return snapshot
      }
      if (deleteSubtasks) {
        throw new Error(
          'Deleting a Jira work item together with its subtasks requires signing in to Jira with a token in Preferences › Jira.',
        )
      }
      try {
        await acli(deleteArgs(targetKey))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (/sub-?task/i.test(message)) {
          throw new Error(
            `Cannot delete ${targetKey} because it has subtasks (${message}). Sign in to Jira with a token and pass deleteSubtasks: true, or delete the subtasks first.`,
          )
        }
        throw error
      }
      return snapshot
    },

    async workItemEditOptions(key) {
      if (!isWorkItemKey(key)) throw new Error(`"${key}" is not the key of a work item.`)
      const stored = await activeAccount()
      if (!stored) {
        return {
          labels: [],
          assignees: [],
          singleAssignee: true,
          allowCustomLabels: true,
          allowCustomAssignees: true,
        }
      }
      const [labels, assignees] = await Promise.all([
        runWithToken(stored, (cred) => jiraClient.listLabels(cred)).catch(() => []),
        runWithToken(stored, (cred) => jiraClient.listAssignableUsers(cred, key)).catch(() => []),
      ])
      return {
        labels,
        assignees,
        singleAssignee: true,
        allowCustomLabels: true,
        allowCustomAssignees: false,
      }
    },
  }
}
