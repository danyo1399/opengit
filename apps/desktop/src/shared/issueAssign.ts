/**
 * Pure helpers for assigning an issue or tracker item (GitHub, GitLab, Azure DevOps,
 * Jira, Trello) to a coding agent session to complete the task.
 * This module must stay free of Node and DOM APIs.
 */
import { cleanSessionTitle } from './agents'
import {
  issueRefLabel,
  providerCliGuidance,
  providerDisplayName,
  providerItemWord,
  uniqueBranchName,
  type IssueProviderKind,
} from './issueTriage'
import { slug } from './slug'
import type { Issue, IssueComment, IssueDetails } from './types'

export { uniqueBranchName }

export const MAX_AI_SUMMARY_CHARS = 1_500
export const MAX_AI_BODY_CHARS = 20_000
export const MAX_AI_COMMENTS_CHARS = 12_000
export const MAX_FALLBACK_BODY_CHARS = 20_000
export const MAX_FALLBACK_COMMENTS_CHARS = 20_000
export const TRUNCATION_MARKER = '\n…truncated, see URL'
export const ISSUE_SUMMARY_FALLBACK_NOTICE =
  'The issue could not be summarized — the full issue text was used instead.'

export interface IssueAssignContext {
  issue: Pick<Issue, 'number' | 'key' | 'id' | 'title' | 'url' | 'state' | 'labels'>
  provider: IssueProviderKind
  /** Repository slug (e.g. `owner/repo` on GitHub/GitLab, or Azure slug) when applicable. */
  repoSlug?: string
  /** Undefined when full details are unavailable or failed to load. */
  details?: Pick<IssueDetails, 'body' | 'comments'>
}

export interface IssueSummaryInput {
  provider: string
  ref: string
  title: string
  labels?: readonly string[]
  body?: string
  comments?: readonly (Pick<IssueComment, 'author' | 'body'> & { createdAt?: number })[]
}

/** Deterministic default branch name for implementing `issue` in a dedicated worktree. */
export function assignBranchForIssue(issue: Pick<Issue, 'number' | 'key' | 'id' | 'title'>): string {
  const titleSlug = slug(issue.title).slice(0, 48).replace(/-+$/, '')
  const key = issue.key?.trim()
  if (key) {
    const keySlug = slug(key)
    if (keySlug) return titleSlug ? `${keySlug}-${titleSlug}` : keySlug
  }
  if (issue.number > 0) {
    return titleSlug ? `issue-${issue.number}-${titleSlug}` : `issue-${issue.number}`
  }
  const id = issue.id?.trim()
  if (id) {
    const idSlug = slug(id).slice(0, 24).replace(/-+$/, '')
    if (idSlug) return titleSlug ? `issue-${idSlug}-${titleSlug}` : `issue-${idSlug}`
  }
  return titleSlug ? `issue-${titleSlug}` : 'issue'
}

/** Deterministic default session display name for implementing `issue`. */
export function assignSessionName(issue: Pick<Issue, 'number' | 'key' | 'id' | 'title'>): string {
  return cleanSessionTitle(issue.title) || issueRefLabel(issue)
}

/** Trim and cap an AI-generated brief to `maxChars` without splitting mid-word when avoidable. */
export function boundAiSummary(summary: string, maxChars = MAX_AI_SUMMARY_CHARS): string {
  const trimmed = summary.trim()
  if (!trimmed) return ''
  if (trimmed.length <= maxChars) return trimmed
  const budget = Math.max(1, maxChars - 1)
  const slice = trimmed.slice(0, budget)
  const boundary = Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf(' '))
  const cut = boundary >= Math.floor(budget * 0.6) ? slice.slice(0, boundary) : slice
  return `${cut.trimEnd()}…`
}

/** Keep `text` verbatim up to `maxChars`, appending `marker` when truncated. */
export function truncateWithUrlMarker(text: string, maxChars: number, marker = TRUNCATION_MARKER): string {
  if (text.length <= maxChars) return text
  const limit = Math.max(0, maxChars - marker.length)
  return `${text.slice(0, limit).trimEnd()}${marker}`
}

/**
 * Format non-empty comments oldest-first within `maxChars`.
 * Comments are kept verbatim; when the thread exceeds the budget, `truncationMarker` is appended.
 */
export function formatIssueComments(
  comments: readonly { author: string; createdAt?: number; body: string }[],
  maxChars: number,
  truncationMarker = TRUNCATION_MARKER,
): string {
  const nonEmpty = comments
    .filter((comment) => comment.body.trim().length > 0)
    .slice()
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  if (nonEmpty.length === 0) return ''

  const parts: string[] = []
  let currentLength = 0
  let truncated = false

  for (const comment of nonEmpty) {
    const author = comment.author.trim() || 'unknown'
    const entry = `${author}:\n${comment.body}`
    const sepLength = parts.length > 0 ? 2 : 0
    if (currentLength + sepLength + entry.length <= maxChars) {
      parts.push(entry)
      currentLength += sepLength + entry.length
    } else {
      if (parts.length === 0) {
        return truncateWithUrlMarker(entry, maxChars, truncationMarker)
      }
      truncated = true
      break
    }
  }

  const joined = parts.join('\n\n')
  if (!truncated) return joined
  if (joined.length + truncationMarker.length <= maxChars) {
    return `${joined}${truncationMarker}`
  }
  const limit = Math.max(0, maxChars - truncationMarker.length)
  return `${joined.slice(0, limit).trimEnd()}${truncationMarker}`
}

/** Build the user prompt sent to the AI summarizer without any issue URL. */
export function buildIssueSummaryRequest(input: IssueSummaryInput): string {
  const lines: string[] = [`${input.provider} (${input.ref}): ${input.title}`]
  if (input.labels && input.labels.length > 0) {
    lines.push(`Labels: ${input.labels.join(', ')}`)
  }
  const body = input.body?.trim()
    ? truncateWithUrlMarker(input.body, MAX_AI_BODY_CHARS, '\n…truncated')
    : '(no description)'
  lines.push('', 'Description:', body)
  const comments = input.comments?.length
    ? formatIssueComments(input.comments, MAX_AI_COMMENTS_CHARS, '\n…truncated')
    : ''
  if (comments) {
    lines.push('', 'Comments:', comments)
  }
  return lines.join('\n')
}

/** Compose the editable agent-session prompt for completing the work described by `ctx.issue`. */
export function buildIssueAssignPrompt(ctx: IssueAssignContext, aiSummary?: string): string {
  const ref = issueRefLabel(ctx.issue)
  const itemWord = providerItemWord(ctx.provider)
  const lines: string[] = [
    `Complete the work described in this ${providerDisplayName(ctx.provider)} ${itemWord} (${ref}): ${ctx.issue.title}`,
  ]
  if (ctx.issue.url) lines.push(`URL: ${ctx.issue.url}`)
  if (ctx.issue.labels.length > 0) lines.push(`Labels: ${ctx.issue.labels.join(', ')}`)

  const boundedSummary = aiSummary ? boundAiSummary(aiSummary) : ''
  if (boundedSummary) {
    lines.push('', 'Task brief:', boundedSummary)
  } else if (ctx.details !== undefined) {
    const description = ctx.details.body.trim()
      ? truncateWithUrlMarker(ctx.details.body, MAX_FALLBACK_BODY_CHARS)
      : '(no description)'
    lines.push('', 'Issue description:', description)
    const comments = formatIssueComments(ctx.details.comments, MAX_FALLBACK_COMMENTS_CHARS, TRUNCATION_MARKER)
    if (comments) {
      lines.push('', 'Comments to consider:', comments)
    }
  }

  lines.push(
    '',
    'Requirements:',
    '- Implement the change in this repository, following its existing conventions.',
    '- Add or update tests where the project\'s conventions call for them, and run them.',
    '- Keep the change scoped to the issue; note anything out of scope in the final message.',
    '- Do not commit, push, or update the issue; the user reviews the work first.',
    '',
    'Tooling:',
    `- ${providerCliGuidance(ctx.provider, ctx.issue, ctx.repoSlug)}`,
  )
  return lines.join('\n')
}
