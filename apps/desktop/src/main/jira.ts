/**
 * Jira through Atlassian's own command-line tool (`acli`), which the user
 * signs in to themselves: opengit never handles a token. What the tool prints
 * with `--json` is read as the REST API's work item, an object with a `key`
 * and its `fields`, the shape the tool's guide shows `view --json` passing
 * through. The reference does not show what a list prints: it is read wherever
 * in its answer the items are, and said so where they are not, as a list that
 * is merely unread must not pass for an empty one.
 */
import { execFile } from 'node:child_process'
import { logProcess } from './log'
import { adfToMarkdown } from '../shared/adf'
import type { JiraApi } from '../shared/api'
import { commentCreateArgs, commentListArgs, createArgs, numberOf, searchArgs, viewArgs } from '../shared/jira'
import type { Issue, IssueComment, IssueDetails } from '../shared/types'
import { findExecutable } from './tooling'

/** A person as Jira tells of one. */
interface JiraIdentity {
  displayName?: string
  name?: string
  avatarUrls?: Record<string, string> | null
}

/** A work item as the REST API has it. */
interface JiraItem {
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
const UNREAD_LIST = 'acli answered, but not with work items as the REST API has them: the list could not be read.'

const when = (time: unknown): number => (typeof time === 'string' ? Date.parse(time) : 0)
const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const identity = (value: unknown): JiraIdentity | null => (value && typeof value === 'object' ? (value as JiraIdentity) : null)
const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : [])
/** The site a work item's own address is on; none where it is not an address. */
export const siteOf = (self: unknown): string => {
  try {
    return typeof self === 'string' ? new URL(self).origin : ''
  } catch {
    return ''
  }
}

/** An issue as the app shows one. Its number is the one in its key, where there is one. */
export function toIssue(item: JiraItem): Issue {
  const fields = item.fields ?? {}
  // A status is told by its name and by the category it is in, as the REST API has it.
  const status = (identity(fields.status) ?? {}) as { name?: string; displayName?: string; statusCategory?: { key?: unknown } }
  const closed = status.statusCategory?.key === 'done' || /^(?:done|closed|resolved|complete[d]?|finished)$/i.test(status.name ?? status.displayName ?? '')
  const creator = identity(fields.creator) ?? identity(fields.reporter)
  const assignee = identity(fields.assignee)?.displayName
  const key = item.key ?? ''
  return {
    number: numberOf(key),
    key,
    title: text(fields.summary),
    state: closed ? 'closed' : 'open',
    stateReason: closed ? 'completed' : null,
    author: creator?.displayName ?? 'unknown',
    authorAvatarUrl: creator?.avatarUrls?.['48x48'] ?? '',
    url: siteOf(item.self) ? `${siteOf(item.self)}/browse/${key}` : '',
    createdAt: when(fields.created),
    updatedAt: when(fields.updated),
    labels: names(fields.labels),
    assignees: assignee ? [assignee] : [],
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

/** A work item with what it says and what was said about it. Its description is Atlassian Document Format, or text. */
export function toIssueDetails(item: JiraItem, comments: unknown, site: string): IssueDetails {
  const issue = toIssue(item)
  const page = issue.url || (site ? `${site}/browse/${issue.key}` : '')
  return {
    ...issue,
    url: page,
    body: adfToMarkdown(item.fields?.description),
    comments: parseComments(JSON.stringify(comments ?? null), page),
    // Who is signed in is said by the tool as text alone, and is not known here.
    isAuthor: false,
    isAssignee: false,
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
  return /^[A-Z][A-Z0-9]+-\d+$/.test(key.trim())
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

export function createJiraApi(): JiraApi {
  /** The site last heard of from a work item, for the addresses of those that do not say. */
  let site = ''

  /** One work item read by its key, as the REST API has it. */
  const read = async (key: string): Promise<JiraItem> => {
    if (!isWorkItemKey(key)) throw new Error(`"${key}" is not the key of a work item.`)
    const item = (await acli(viewArgs(key))).stdout
    const parsed = jsonOf(item) as JiraItem | null
    if (typeof parsed?.key !== 'string') throw new Error(UNREAD_LIST.replace('the list', 'the work item'))
    site = siteOf(parsed.self) || site
    return parsed
  }
  const view = async (key: string): Promise<IssueDetails> => {
    const item = await read(key)
    // What was said about it; where that could not be read, said so, as the item still reads.
    const said = await acli(commentListArgs(key)).then(
      (output) => ({ comments: jsonOf(output.stdout), failure: '' }),
      (error: Error) => ({ comments: null, failure: error.message }),
    )
    const details = toIssueDetails(item, said.comments, site)
    return said.failure ? { ...details, commentsUnavailable: said.failure } : details
  }

  return {
    /** Whether the tool is there. Whether it is signed in is learned by asking it, as its status is text alone. */
    async connection() {
      return (await findExecutable('acli')) ? { ready: true, reason: '' } : { ready: false, reason: NOT_INSTALLED }
    },

    async listWorkItems(jql) {
      const items = parseItems((await acli(searchArgs(jql))).stdout)
      items.slice(0, 1).forEach((item) => (site = siteOf(item.self) || site))
      return items.map(toIssue)
    },

    viewWorkItem: view,

    async commentOnWorkItem(key, body) {
      if (!isWorkItemKey(key)) throw new Error(`"${key}" is not the key of a work item.`)
      await acli(commentCreateArgs(key, body))
      return view(key)
    },

    async createWorkItem(input) {
      const output = await acli(createArgs(input))
      return view(createdKey(`${output.stdout}\n${output.stderr}`))
    },
  }
}
