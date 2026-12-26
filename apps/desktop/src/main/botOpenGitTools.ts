/**
 * OpenGit action and inspection tools for Bots, registered into `BotToolRegistry`:
 *
 * Read tools (`category: 'opengit-read'`, allowed by default, read-only safe):
 * - `list_repositories`: list or search open/known repositories with paths, aliases, effective default branch, pinned refs, and status.
 * - `get_repository_info`: inspect OpenGit repository metadata, effective default branch, pinned refs/worktrees, settings, Gitflow, and sanitized remotes.
 * - `git_status`: working tree status, branch/HEAD/upstream, effective default branch, and in-progress operation.
 * - `git_show_commit`: commit metadata and bounded changed files/diff patch.
 * - `git_list_branches`: local (and optionally remote) branches with tracking info, default branch, and pinned markers.
 * - `git_list_tags`: tags with target SHA, annotation metadata, and message.
 * - `git_search_history`: search/log commits (by query, author, path, rev, limit).
 * - `view_issue`: view an issue/work item via GitHub, GitLab, Azure DevOps, or Jira.
 * - `list_issues`: list/search issues/work items via the connected forge integration.
 * - `list_pull_requests`: list or filter GitHub pull requests for a repository.
 * - `view_pull_request`: view a GitHub pull request with checks, reviews, and merge methods.
 * - `list_workflow_runs`: list recent GitHub Actions workflow runs for a repository, optionally filtered by branch.
 * - `view_workflow_run`: view one GitHub Actions workflow run with its jobs and steps.
 *
 * Action tools (`category: 'opengit-action'`, allowed by default in full access mode, mutating):
 * - `create_issue`: create an issue/work item on GitHub, GitLab, Azure DevOps, or Jira.
 * - `comment_on_issue`: post a comment on an issue/work item.
 * - `label_issue`: set, add, or remove labels/tags on an issue/work item.
 * - `update_issue`: update an existing issue or work item's title, body, assignees, or (GitHub/GitLab) open/closed state.
 * - `transition_issue`: transition an Azure DevOps or Jira work item to an available workflow state/transition.
 * - `delete_issue`: permanently delete an issue/work item (Azure moves to recycle bin).
 * - `create_pull_request`: create a GitHub pull request from a head branch into a base branch.
 * - `comment_on_pull_request`: post a conversation comment on a GitHub pull request.
 * - `review_pull_request`: submit a GitHub pull request review (APPROVE, REQUEST_CHANGES, or COMMENT).
 * - `set_pull_request_state`: close an open GitHub pull request or reopen a closed one.
 * - `mark_pull_request_ready_for_review`: mark an open draft GitHub pull request as ready for review.
 * - `merge_pull_request`: merge a GitHub pull request.
 * - `git_stage`: stage specific paths or all changes in a repository.
 * - `git_commit`: commit staged changes using the active profile's git identity.
 * - `open_file_in_editor`: open a repository or contained file in the configured editor.
 */
import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { Branch, Commit, FileDiff, Tag, WorkingTreeStatus } from '@opengit/core'
import type { AppApi, AzureApi, GitApi, GitHubApi, GitLabApi, JiraApi, TrelloApi } from '../shared/api'
import { toolSummary } from '../shared/agentChat'
import { WORD_BREAK, fuzzyMatch, fuzzyScore } from '../shared/fuzzy'
import { mergeRequestQuery } from '../shared/gitlab'
import { OWN_OPEN_WORK_ITEMS, workItemQuery } from '../shared/jira'
import {
  branchFullRef,
  formatPinnedBranchesInline,
  resolveDefaultBranchRef,
  type EffectiveDefaultBranchInfo,
  type RepositoryMetadata,
} from '../shared/repoMetadata'
import { findRepoAlias } from '../shared/settings'
import type {
  CreatePullRequestInput,
  Issue,
  IssueDetails,
  MergeMethod,
  PullRequest,
  PullRequestDetails,
  RepoInfo,
  UpdateIssueInput,
  WorkflowJob,
  WorkflowRun,
  WorkflowRunDetails,
  WorkflowStep,
} from '../shared/types'
import { BotToolRegistry, type BotTool, type BotToolContext, type BotToolResult } from './botToolRegistry'
import { redact } from './logFile'
import {
  buildRepositoryMetadata,
  collectKnownRepositories,
  resolveEffectiveDefaultBranch,
  resolvePinnedRefsForRepo,
  resolveRepositoryInfo,
  type KnownRepositoryBase,
} from './repoMetadata'
import type { RepoManager } from './repos'

export const OPENGIT_READ_TOOL_NAMES: readonly string[] = [
  'list_repositories',
  'get_repository_info',
  'git_status',
  'git_show_commit',
  'git_list_branches',
  'git_list_tags',
  'git_search_history',
  'view_issue',
  'list_issues',
  'list_pull_requests',
  'view_pull_request',
  'list_workflow_runs',
  'view_workflow_run',
]

export const OPENGIT_ACTION_TOOL_NAMES: readonly string[] = [
  'create_issue',
  'comment_on_issue',
  'label_issue',
  'update_issue',
  'transition_issue',
  'delete_issue',
  'create_pull_request',
  'comment_on_pull_request',
  'review_pull_request',
  'set_pull_request_state',
  'mark_pull_request_ready_for_review',
  'merge_pull_request',
  'git_stage',
  'git_commit',
  'open_file_in_editor',
]

export const OPENGIT_ISSUE_PROVIDERS = ['github', 'gitlab', 'azure', 'jira'] as const
export type OpenGitIssueProvider = (typeof OPENGIT_ISSUE_PROVIDERS)[number]

const OPENGIT_UPDATE_ISSUE_PROVIDERS = OPENGIT_ISSUE_PROVIDERS
const OPENGIT_TRANSITION_ISSUE_PROVIDERS = ['azure', 'jira'] as const
const MAX_AUDIT_VALUE_CHARS = 200

const JIRA_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/i
const MAX_OUTPUT_BYTES = 24_576
const MAX_OUTPUT_LINES = 300

export interface CreateOpenGitBotToolsOptions {
  repos: Pick<RepoManager, 'inspect' | 'resolve' | 'watchedPaths'>
  git: Pick<
    GitApi,
    | 'status'
    | 'operation'
    | 'commit'
    | 'diffCommit'
    | 'branches'
    | 'tags'
    | 'log'
    | 'searchCommits'
    | 'fileHistory'
    | 'stage'
    | 'stageAll'
    | 'commitChanges'
    | 'identity'
  > &
    Partial<Pick<GitApi, 'refs' | 'remotes' | 'gitflowConfig' | 'defaultBranchOverride'>>
  app: Pick<AppApi, 'getOpenTabs' | 'getRecentRepos' | 'getFavorites' | 'getWorkspaces' | 'getSettings' | 'openInEditor'> &
    Partial<Pick<AppApi, 'getRepoPins'>>
  github?: Pick<
    GitHubApi,
    | 'connection'
    | 'listIssues'
    | 'viewIssue'
    | 'createIssue'
    | 'commentOnIssue'
    | 'setIssueState'
    | 'updateIssue'
    | 'deleteIssue'
    | 'listPullRequests'
    | 'viewPullRequest'
    | 'createPullRequest'
    | 'commentOnPullRequest'
    | 'reviewPullRequest'
    | 'setPullRequestState'
    | 'markPullRequestReadyForReview'
    | 'mergePullRequest'
    | 'listWorkflowRuns'
    | 'viewWorkflowRun'
  >
  gitlab?: Pick<
    GitLabApi,
    'connection' | 'listIssues' | 'viewIssue' | 'createIssue' | 'commentOnIssue' | 'setIssueState' | 'updateIssue' | 'deleteIssue'
  >
  azure?: Pick<AzureApi, 'connection' | 'listIssues' | 'viewIssue' | 'createIssue' | 'commentOnIssue' | 'moveWorkItem' | 'updateIssue' | 'deleteIssue'>
  jira?: Pick<
    JiraApi,
    'connection' | 'listWorkItems' | 'viewWorkItem' | 'createWorkItem' | 'commentOnWorkItem' | 'transitionWorkItem' | 'updateWorkItem' | 'deleteIssue'
  >
  trello?: Pick<TrelloApi, 'connection' | 'listCards' | 'viewCard' | 'commentOnCard' | 'updateCard'>
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
}

function stringParam(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function stringArrayParam(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean)
  return items
}

function optionalBooleanParam(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

export type RepositoryListEntry = RepositoryMetadata

export type RepositoryMatchKind = 'exact' | 'prefix' | 'substring' | 'fuzzy'
export type RepositoryMatchField = 'name' | 'alias' | 'path'

export interface RepositoryQueryMatch {
  tier: number
  fieldRank: number
  score: number
  kind: RepositoryMatchKind
  field: RepositoryMatchField
}

function scoreFieldMatch(query: string, text: string, field: RepositoryMatchField): RepositoryQueryMatch | null {
  if (!text) return null
  const q = field === 'path' ? query.replace(/\\/g, '/') : query
  const t = field === 'path' ? text.replace(/\\/g, '/') : text
  const qLower = q.toLowerCase()
  const tLower = t.toLowerCase()
  const fieldRank = field === 'path' ? 1 : 2

  if (tLower === qLower) {
    return { tier: 4, fieldRank, score: 0, kind: 'exact', field }
  }
  if (tLower.startsWith(qLower)) {
    return { tier: 3, fieldRank, score: -t.length, kind: 'prefix', field }
  }
  if (tLower.includes(qLower)) {
    let bestIdx = tLower.indexOf(qLower)
    let isWordStart = bestIdx === 0 || WORD_BREAK.test(t[bestIdx - 1]!)
    if (!isWordStart) {
      let cursor = bestIdx + 1
      while (cursor <= tLower.length - qLower.length) {
        const nextIdx = tLower.indexOf(qLower, cursor)
        if (nextIdx < 0) break
        if (nextIdx === 0 || WORD_BREAK.test(t[nextIdx - 1]!)) {
          bestIdx = nextIdx
          isWordStart = true
          break
        }
        cursor = nextIdx + 1
      }
    }
    const score = (isWordStart ? 100 : 0) - bestIdx * 0.5 - (t.length - q.length) * 0.1
    return { tier: 2, fieldRank, score, kind: 'substring', field }
  }
  const positions = fuzzyMatch(q, t)
  if (positions !== null) {
    return { tier: 1, fieldRank, score: fuzzyScore(t, positions), kind: 'fuzzy', field }
  }
  return null
}

function compareRepositoryMatches(a: RepositoryQueryMatch, b: RepositoryQueryMatch): number {
  if (a.tier !== b.tier) return b.tier - a.tier
  if (a.fieldRank !== b.fieldRank) return b.fieldRank - a.fieldRank
  return b.score - a.score
}

function bestFieldMatchForQuery(
  entry: Pick<RepositoryListEntry, 'name' | 'alias' | 'path'>,
  query: string,
): RepositoryQueryMatch | null {
  const candidates: (RepositoryQueryMatch | null)[] = [
    entry.alias ? scoreFieldMatch(query, entry.alias, 'alias') : null,
    scoreFieldMatch(query, entry.name, 'name'),
    scoreFieldMatch(query, entry.path, 'path'),
  ]
  let best: RepositoryQueryMatch | null = null
  for (const candidate of candidates) {
    if (!candidate) continue
    if (!best || compareRepositoryMatches(candidate, best) < 0) {
      best = candidate
    }
  }
  return best
}

export function matchRepositoryQuery(
  entry: Pick<RepositoryListEntry, 'name' | 'alias' | 'path'>,
  rawQuery: string,
): RepositoryQueryMatch | null {
  const trimmed = rawQuery.trim()
  if (!trimmed) return null

  const singleField = bestFieldMatchForQuery(entry, trimmed)
  if (singleField) return singleField

  const tokens = trimmed.split(/\s+/).filter(Boolean)
  if (tokens.length > 1) {
    const tokenMatches: RepositoryQueryMatch[] = []
    for (const token of tokens) {
      const match = bestFieldMatchForQuery(entry, token)
      if (!match) return null
      tokenMatches.push(match)
    }
    const allSubstringOrBetter = tokenMatches.every((m) => m.tier >= 2)
    return {
      tier: allSubstringOrBetter ? 1.5 : 0.5,
      fieldRank: Math.min(...tokenMatches.map((m) => m.fieldRank)),
      score: tokenMatches.reduce((sum, m) => sum + m.score, 0),
      kind: allSubstringOrBetter ? 'substring' : 'fuzzy',
      field: tokenMatches[0]!.field,
    }
  }

  return null
}

function compareRepositoriesDefault(
  a: Pick<RepositoryListEntry, 'active' | 'open' | 'favorite' | 'lastOpened' | 'name'>,
  b: Pick<RepositoryListEntry, 'active' | 'open' | 'favorite' | 'lastOpened' | 'name'>,
): number {
  if (a.active !== b.active) return a.active ? -1 : 1
  if (a.open !== b.open) return a.open ? -1 : 1
  if (a.favorite !== b.favorite) return a.favorite ? -1 : 1
  if (a.lastOpened !== b.lastOpened) return b.lastOpened - a.lastOpened
  return a.name.localeCompare(b.name)
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  let parsed: number | undefined
  if (typeof value === 'number' && Number.isFinite(value)) parsed = Math.floor(value)
  else if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim())
    if (Number.isFinite(n)) parsed = Math.floor(n)
  }
  if (parsed === undefined) return fallback
  return Math.max(min, Math.min(max, parsed))
}

function parseIssueProvider(value: unknown): { ok: true; provider?: OpenGitIssueProvider } | { ok: false; error: string } {
  const raw = stringParam(value)?.toLowerCase()
  if (!raw) return { ok: true }
  if ((OPENGIT_ISSUE_PROVIDERS as readonly string[]).includes(raw)) {
    return { ok: true, provider: raw as OpenGitIssueProvider }
  }
  return {
    ok: false,
    error: `Unsupported issue provider "${raw}". Expected one of: ${OPENGIT_ISSUE_PROVIDERS.join(', ')}.`,
  }
}

function normalizeJiraIssueRef(rawIssue: unknown): string | null {
  const rawKey = String(rawIssue).trim()
  if (JIRA_KEY_RE.test(rawKey)) return rawKey.toUpperCase()
  if (/^[1-9]\d*$/.test(rawKey)) return rawKey
  return null
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null
  }
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(/^#/, '')
    if (!/^\d+$/.test(cleaned)) return null
    const parsed = Number.parseInt(cleaned, 10)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

function normalizePathKey(target: string): string {
  const resolved = path.resolve(target)
  const stripped = resolved.length > 1 && resolved.endsWith(path.sep) ? resolved.slice(0, -1) : resolved
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped
}

function canonicalizeExistingOrAncestor(target: string): string {
  const resolved = path.resolve(target)
  try {
    return realpathSync(resolved)
  } catch {
    const tail: string[] = []
    let cursor = resolved
    while (true) {
      const parent = path.dirname(cursor)
      if (parent === cursor) return resolved
      tail.unshift(path.basename(cursor))
      cursor = parent
      try {
        return path.join(realpathSync(cursor), ...tail)
      } catch {
        // Keep walking upward until an existing ancestor is found.
      }
    }
  }
}

function isInsideRoot(candidate: string, root: string): boolean {
  const normCandidate = normalizePathKey(candidate)
  const normRoot = normalizePathKey(root)
  if (normCandidate === normRoot) return true
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`
  return normCandidate.startsWith(prefix)
}

function truncateText(text: string, maxLines = MAX_OUTPUT_LINES, maxBytes = MAX_OUTPUT_BYTES): { text: string; truncated: boolean } {
  const lines = text.split('\n')
  let truncated = false
  let output = text
  if (lines.length > maxLines) {
    output = lines.slice(0, maxLines).join('\n')
    truncated = true
  }
  if (Buffer.byteLength(output, 'utf8') > maxBytes) {
    output = output.slice(0, maxBytes)
    // Avoid slicing inside a trailing multi-byte sequence when Buffer length exceeded limit.
    while (Buffer.byteLength(output, 'utf8') > maxBytes && output.length > 0) {
      output = output.slice(0, Math.floor(output.length * 0.9))
    }
    truncated = true
  }
  return truncated ? { text: `${output}\n\n[truncated]`, truncated: true } : { text: output, truncated: false }
}

function errorResult(message: string, details: Record<string, unknown> = {}, repoPath?: string | null): BotToolResult {
  return {
    text: message,
    details: { error: true, ...details },
    isError: true,
    ...(repoPath !== undefined ? { repoPath } : {}),
  }
}

function abortedResult(): BotToolResult {
  return {
    text: 'Aborted.',
    details: { aborted: true },
  }
}

function formatDateIso(epochMs: number | undefined): string {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs) || epochMs <= 0) return ''
  return new Date(epochMs).toISOString()
}

function formatIssueRef(issue: Pick<Issue, 'number' | 'key'>): string {
  return issue.key ? issue.key : `#${issue.number}`
}

function formatIssueSummaryLine(issue: Issue): string {
  const ref = formatIssueRef(issue)
  const labels = issue.labels.length > 0 ? ` [${issue.labels.join(', ')}]` : ''
  const assignees = issue.assignees.length > 0 ? ` (@${issue.assignees.join(', @')})` : ''
  return `- ${ref} (${issue.state}) ${issue.title}${labels}${assignees}`
}

function formatIssueDetails(provider: OpenGitIssueProvider, issue: IssueDetails): string {
  const ref = formatIssueRef(issue)
  const stateLabel = issue.statusName ? `${issue.state} (${issue.statusName})` : issue.stateReason ? `${issue.state} (${issue.stateReason})` : issue.state
  const lines: string[] = [`${provider.toUpperCase()} issue ${ref}: ${issue.title}`, `State: ${stateLabel}`]
  if (issue.states && issue.states.length > 0) {
    lines.push(`Available states: ${issue.states.join(', ')}`)
  }
  if (issue.author) lines.push(`Author: ${issue.author}`)
  if (issue.labels.length > 0) lines.push(`Labels: ${issue.labels.join(', ')}`)
  if (issue.assignees.length > 0) lines.push(`Assignees: ${issue.assignees.join(', ')}`)
  if (issue.url) lines.push(`URL: ${issue.url}`)
  const updated = formatDateIso(issue.updatedAt)
  if (updated) lines.push(`Updated: ${updated}`)
  lines.push('', issue.body.trim() ? issue.body.trim() : '(no description)')

  if (issue.commentsUnavailable) {
    lines.push('', `Comments unavailable: ${issue.commentsUnavailable}`)
  } else if (issue.comments.length > 0) {
    lines.push('', `Comments (${issue.comments.length}):`)
    for (const comment of issue.comments) {
      const when = formatDateIso(comment.createdAt)
      lines.push(`- ${comment.author || 'unknown'}${when ? ` (${when})` : ''}: ${comment.body.trim()}`)
    }
  } else {
    lines.push('', 'Comments: none')
  }

  return truncateText(lines.join('\n')).text
}

function formatPullRequestSummaryLine(pr: PullRequest): string {
  const stateLabel = pr.draft ? `${pr.state}, draft` : pr.state
  const metaParts: string[] = [
    `author: ${pr.author || 'unknown'}`,
    `branches: ${pr.head.ref} -> ${pr.base.ref}`,
  ]
  if (pr.reviewDecision) metaParts.push(`review: ${pr.reviewDecision}`)
  if (pr.checks && pr.checks !== 'NONE') metaParts.push(`checks: ${pr.checks}`)
  const updated = formatDateIso(pr.updatedAt)
  if (updated) metaParts.push(`updated: ${updated}`)
  const lines: string[] = [`- #${pr.number} [${stateLabel}] ${pr.title}`, `  ${metaParts.join(' | ')}`]
  if (pr.url) lines.push(`  url: ${pr.url}`)
  return lines.join('\n')
}

function formatPullRequestDetails(pr: PullRequestDetails): string {
  const stateLabel = pr.draft ? `${pr.state} (draft)` : pr.state
  const lines: string[] = [
    `GitHub PR #${pr.number}: ${pr.title}`,
    `State: ${stateLabel}`,
    `Branches: ${pr.head.ref} -> ${pr.base.ref}`,
    `Author: ${pr.author}`,
    `Mergeable: ${pr.mergeable}${pr.reviewDecision ? ` | Review: ${pr.reviewDecision}` : ''} | Checks: ${pr.checks}`,
    `Changes: +${pr.additions} -${pr.deletions} across ${pr.changedFiles} ${pr.changedFiles === 1 ? 'file' : 'files'}`,
  ]
  if (pr.mergeMethods.length > 0) lines.push(`Allowed merge methods: ${pr.mergeMethods.join(', ')}`)
  if (pr.labels.length > 0) lines.push(`Labels: ${pr.labels.join(', ')}`)
  if (pr.assignees.length > 0) lines.push(`Assignees: ${pr.assignees.join(', ')}`)
  if (pr.requestedReviewers.length > 0) lines.push(`Requested reviewers: ${pr.requestedReviewers.join(', ')}`)
  if (pr.url) lines.push(`URL: ${pr.url}`)
  lines.push('', pr.body.trim() ? pr.body.trim() : '(no description)')

  if (pr.checkRuns.length > 0) {
    lines.push('', `Checks (${pr.checkRuns.length}):`)
    for (const check of pr.checkRuns) {
      lines.push(`- [${check.status}] ${check.name}`)
    }
  }
  if (pr.reviews.length > 0) {
    lines.push('', `Reviews (${pr.reviews.length}):`)
    for (const review of pr.reviews.slice(-10)) {
      lines.push(`- ${review.author} [${review.state}]${review.body.trim() ? `: ${review.body.trim()}` : ''}`)
    }
  }
  if (pr.comments.length > 0) {
    lines.push('', `Comments (${pr.comments.length}):`)
    for (const comment of pr.comments.slice(-10)) {
      lines.push(`- ${comment.author}: ${comment.body.trim()}`)
    }
  }

  return truncateText(lines.join('\n')).text
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalMinutes < 60) return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
}

function formatWorkflowState(status: WorkflowRun['status'], conclusion: WorkflowRun['conclusion']): string {
  if (status === 'completed') {
    return conclusion ? `completed (${conclusion})` : 'completed'
  }
  return status
}

function formatWorkflowRunHeading(run: Pick<WorkflowRun, 'id' | 'name' | 'runNumber' | 'attempt' | 'title'>): string {
  const workflowName = run.name.trim() || 'Workflow'
  const runNumPart = run.runNumber > 0 ? ` #${run.runNumber}` : ''
  const attempt = Number.isFinite(run.attempt) && run.attempt > 0 ? run.attempt : 1
  const titlePart = run.title.trim() ? ` — ${run.title.trim()}` : ''
  return `${workflowName}${runNumPart} (id: ${run.id}, attempt ${attempt})${titlePart}`
}

function formatWorkflowRunSummaryLine(run: WorkflowRun): string {
  const state = formatWorkflowState(run.status, run.conclusion)
  const heading = formatWorkflowRunHeading(run)
  const metaParts: string[] = []
  if (run.branch) metaParts.push(`branch: ${run.branch}`)
  if (run.sha) metaParts.push(`sha: ${run.sha.slice(0, 7)}`)
  if (run.event) metaParts.push(`event: ${run.event}`)
  if (run.actor) metaParts.push(`actor: ${run.actor}`)
  const started = formatDateIso(run.startedAt)
  const updated = formatDateIso(run.updatedAt)
  const created = formatDateIso(run.createdAt)
  if (started) metaParts.push(`started: ${started}`)
  else if (created) metaParts.push(`created: ${created}`)
  if (updated) metaParts.push(`updated: ${updated}`)
  if (run.status === 'completed' && run.startedAt > 0 && run.updatedAt >= run.startedAt) {
    const dur = formatDurationMs(run.updatedAt - run.startedAt)
    if (dur) metaParts.push(`duration: ${dur}`)
  }

  const lines: string[] = [`- [${state}] ${heading}`]
  if (metaParts.length > 0) lines.push(`  ${metaParts.join(' | ')}`)
  if (run.url) lines.push(`  url: ${run.url}`)
  return lines.join('\n')
}

function formatWorkflowStepLine(step: WorkflowStep): string {
  const state = formatWorkflowState(step.status, step.conclusion)
  const timingParts: string[] = []
  if (step.startedAt > 0 && step.completedAt > 0 && step.completedAt >= step.startedAt) {
    const dur = formatDurationMs(step.completedAt - step.startedAt)
    if (dur) timingParts.push(dur)
  }
  const started = formatDateIso(step.startedAt)
  const completed = formatDateIso(step.completedAt)
  if (started && completed) timingParts.push(`${started}..${completed}`)
  else if (started) timingParts.push(`started ${started}`)
  else if (completed) timingParts.push(`completed ${completed}`)
  const timingSuffix = timingParts.length > 0 ? ` (${timingParts.join(', ')})` : ''
  return `    ${step.number}. ${step.name} [${state}]${timingSuffix}`
}

function formatWorkflowJobLines(job: WorkflowJob): string[] {
  const state = formatWorkflowState(job.status, job.conclusion)
  const name = job.name.trim() || `Job #${job.id}`
  const lines: string[] = [`- ${name} (id: ${job.id}) [${state}]`]
  const metaParts: string[] = []
  if (job.runnerName) metaParts.push(`runner: ${job.runnerName}`)
  const started = formatDateIso(job.startedAt)
  const completed = formatDateIso(job.completedAt)
  if (started) metaParts.push(`started: ${started}`)
  if (completed) metaParts.push(`completed: ${completed}`)
  if (job.startedAt > 0 && job.completedAt > 0 && job.completedAt >= job.startedAt) {
    const dur = formatDurationMs(job.completedAt - job.startedAt)
    if (dur) metaParts.push(`duration: ${dur}`)
  }
  if (job.url) metaParts.push(`url: ${job.url}`)
  if (metaParts.length > 0) lines.push(`  ${metaParts.join(' | ')}`)

  if (job.steps.length === 0) {
    lines.push('  Steps: none')
  } else {
    lines.push(`  Steps (${job.steps.length}):`)
    for (const step of job.steps) {
      lines.push(formatWorkflowStepLine(step))
    }
  }
  return lines
}

function formatWorkflowRunDetails(run: WorkflowRunDetails): string {
  const lines: string[] = [
    `GitHub Actions run: ${formatWorkflowRunHeading(run)}`,
    `Status: ${formatWorkflowState(run.status, run.conclusion)}`,
  ]
  if (run.branch) lines.push(`Branch: ${run.branch}`)
  if (run.sha) {
    const shortSha = run.sha.slice(0, 7)
    lines.push(run.sha.length > 7 ? `Commit: ${shortSha} (${run.sha})` : `Commit: ${shortSha}`)
  }
  if (run.event) lines.push(`Event: ${run.event}`)
  if (run.actor) lines.push(`Actor: ${run.actor}`)
  const created = formatDateIso(run.createdAt)
  const started = formatDateIso(run.startedAt)
  const updated = formatDateIso(run.updatedAt)
  if (created) lines.push(`Created: ${created}`)
  if (started) lines.push(`Started: ${started}`)
  if (updated) lines.push(`Updated: ${updated}`)
  if (run.status === 'completed' && run.startedAt > 0 && run.updatedAt >= run.startedAt) {
    const dur = formatDurationMs(run.updatedAt - run.startedAt)
    if (dur) lines.push(`Duration: ${dur}`)
  }
  if (run.url) lines.push(`URL: ${run.url}`)

  if (run.jobs.length === 0) {
    lines.push('', 'Jobs: none')
  } else {
    lines.push('', `Jobs (${run.jobs.length}):`)
    for (const job of run.jobs) {
      lines.push(...formatWorkflowJobLines(job))
    }
  }

  return truncateText(lines.join('\n')).text
}

function formatCommitLine(commit: Commit): string {
  const shortSha = commit.sha.slice(0, 7)
  const date = formatDateIso(commit.authorDate).slice(0, 10)
  return `- ${shortSha} ${date} ${commit.author.name} <${commit.author.email}>: ${commit.summary}`
}

function formatDefaultBranchLine(info: EffectiveDefaultBranchInfo): string {
  if (info.defaultBranch) {
    const staleNote =
      info.defaultBranchOverrideStale && info.defaultBranchOverride
        ? `; stale override: ${info.defaultBranchOverride}`
        : ''
    const overrideNote =
      !info.defaultBranchOverrideStale && info.defaultBranchOverride && info.defaultBranchSource !== 'override'
        ? `; override: ${info.defaultBranchOverride}`
        : ''
    return `Default branch: ${info.defaultBranch} (source: ${info.defaultBranchSource}${overrideNote}${staleNote})`
  }
  if (info.defaultBranchOverrideStale && info.defaultBranchOverride) {
    return `Default branch: none (stale override: ${info.defaultBranchOverride})`
  }
  return 'Default branch: none'
}

function formatRepositoryInfo(meta: RepositoryMetadata): string {
  const display = meta.alias ? `${meta.alias} (${meta.name})` : meta.name
  const lines: string[] = [
    `Repository: ${display}`,
    `Status: ${meta.exists ? 'exists' : 'missing on disk'}`,
    `Path: ${meta.path}`,
  ]
  if (meta.canonicalRoot && meta.canonicalRoot !== meta.path) {
    lines.push(`Canonical root: ${meta.canonicalRoot}`)
  }
  if (meta.alias) lines.push(`Alias: ${meta.alias}`)
  if (meta.webUrl) lines.push(`Web URL: ${meta.webUrl}`)
  if (meta.commonDir) lines.push(`Common dir: ${meta.commonDir}`)

  const layoutParts: string[] = []
  if (meta.isBare) layoutParts.push('bare')
  else if (meta.isLinkedWorktree) {
    layoutParts.push(meta.mainWorktreePath ? `linked worktree (main: ${meta.mainWorktreePath})` : 'linked worktree')
  } else if (meta.exists) {
    layoutParts.push('standard')
  }
  if (meta.isShallow) layoutParts.push('shallow')
  if (meta.usesLfs) layoutParts.push('LFS')
  if (layoutParts.length > 0) lines.push(`Layout: ${layoutParts.join(', ')}`)

  lines.push(formatDefaultBranchLine(meta))
  if (meta.defaultBranchOverride) {
    lines.push(
      `Default branch override: ${meta.defaultBranchOverride}${meta.defaultBranchOverrideStale ? ' (stale)' : ''}`,
    )
  }

  if (meta.pinnedRefs.length > 0) {
    const pinnedText = meta.pinnedRefs
      .map((ref, idx) => {
        const label = meta.pinnedBranches[idx] ?? ref
        return label === ref ? ref : `${label} (${ref})`
      })
      .join(', ')
    lines.push(`Pinned refs: ${pinnedText}`)
  } else {
    lines.push('Pinned refs: none')
  }

  if (meta.pinnedWorktrees.length > 0) {
    lines.push(`Pinned worktrees: ${meta.pinnedWorktrees.join(', ')}`)
  } else {
    lines.push('Pinned worktrees: none')
  }

  const membership: string[] = []
  if (meta.active) membership.push('active')
  if (meta.open) membership.push('open')
  if (meta.watched) membership.push('watched')
  if (meta.favorite) membership.push('favorite')
  if (meta.recent) membership.push('recent')
  lines.push(`Membership: ${membership.length > 0 ? membership.join(', ') : 'none'}`)
  if (meta.lastOpened > 0) {
    lines.push(`Last opened: ${formatDateIso(meta.lastOpened)}`)
  }
  lines.push(`Workspaces: ${meta.workspaces.length > 0 ? meta.workspaces.join(', ') : 'none'}`)

  const cp = meta.settings.conflictPrevention
  lines.push(
    `Conflict prevention: ${cp.enabled ? 'enabled' : 'disabled'} (baseBranches: ${cp.baseBranches.length > 0 ? cp.baseBranches.join(', ') : 'none'})`,
  )
  const liveRoots = meta.settings.liveServerRoots.map((root) => (root === '' ? '(repo root)' : root))
  lines.push(`Live server roots: ${liveRoots.length > 0 ? liveRoots.join(', ') : 'none'}`)

  if (meta.gitflow) {
    const gf = meta.gitflow
    lines.push(
      `Gitflow: main=${gf.main}, develop=${gf.develop}, feature=${gf.feature}, release=${gf.release}, hotfix=${gf.hotfix}, versionTag=${gf.versionTag || '(none)'}`,
    )
  } else {
    lines.push('Gitflow: not initialized')
  }

  if (meta.remotes.length > 0) {
    lines.push(`Remotes (${meta.remotes.length}):`)
    for (const remote of meta.remotes) {
      const def = remote.isDefault ? ' [default]' : ''
      if (remote.fetchUrl && remote.pushUrl && remote.fetchUrl !== remote.pushUrl) {
        lines.push(`- ${remote.name}${def}: fetch=${remote.fetchUrl}, push=${remote.pushUrl}`)
      } else {
        const url = remote.fetchUrl ?? remote.pushUrl ?? '(no URL)'
        lines.push(`- ${remote.name}${def}: ${url}`)
      }
    }
  } else {
    lines.push('Remotes: none')
  }

  return truncateText(lines.join('\n')).text
}

function formatStatus(
  repoPath: string,
  status: WorkingTreeStatus,
  operation: { type: string } | null,
  defaultBranchInfo?: EffectiveDefaultBranchInfo,
): string {
  const headText =
    status.head.type === 'branch'
      ? `branch ${status.head.name} (${status.head.sha.slice(0, 7)})`
      : status.head.type === 'unborn'
        ? `unborn branch ${status.head.name}`
        : `detached HEAD at ${status.head.sha.slice(0, 7)}`
  const lines: string[] = [`Repository: ${repoPath}`, `HEAD: ${headText}`]
  if (defaultBranchInfo) {
    lines.push(formatDefaultBranchLine(defaultBranchInfo))
  }
  if (status.branch?.upstream) {
    const tracking = status.branch.gone
      ? `${status.branch.upstream} (gone)`
      : `${status.branch.upstream} (ahead ${status.branch.ahead}, behind ${status.branch.behind})`
    lines.push(`Tracking: ${tracking}`)
  }
  if (operation) lines.push(`In-progress operation: ${operation.type}`)
  if (status.clean) {
    lines.push('Working tree clean.')
    return lines.join('\n')
  }

  lines.push(
    `Changes: ${status.stagedCount} staged, ${status.unstagedCount} unstaged, ${status.untrackedCount} untracked, ${status.conflictCount} conflicted`,
  )

  const conflicted = status.files.filter((f) => f.conflicted)
  const staged = status.files.filter((f) => f.staged && !f.conflicted)
  const unstaged = status.files.filter((f) => f.unstaged && !f.untracked && !f.conflicted)
  const untracked = status.files.filter((f) => f.untracked)

  const appendSection = (title: string, files: typeof status.files) => {
    if (files.length === 0) return
    lines.push('', `${title} (${files.length}):`)
    for (const file of files) {
      const renamed = file.originalPath ? `${file.originalPath} -> ${file.path}` : file.path
      lines.push(`- [${file.kind}] ${renamed}`)
    }
  }
  appendSection('Conflicted', conflicted)
  appendSection('Staged', staged)
  appendSection('Unstaged', unstaged)
  appendSection('Untracked', untracked)

  return truncateText(lines.join('\n')).text
}

function formatDiffs(diffs: readonly FileDiff[]): string {
  const lines: string[] = []
  if (diffs.length === 0) return '(no file changes)'
  lines.push(`Files changed (${diffs.length}):`)
  for (const file of diffs) {
    const name = file.oldPath && file.oldPath !== file.path ? `${file.oldPath} -> ${file.path}` : file.path
    lines.push(`- [${file.status}] ${name} (+${file.additions} -${file.deletions})${file.binary ? ' (binary)' : ''}`)
  }
  for (const file of diffs) {
    if (file.binary || file.hunks.length === 0) continue
    lines.push('', `diff --git a/${file.oldPath || file.path} b/${file.path}`)
    for (const hunk of file.hunks) {
      const header = hunk.section ? ` ${hunk.section}` : ''
      lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@${header}`)
      for (const line of hunk.lines) {
        const prefix = line.type === 'insert' ? '+' : line.type === 'delete' ? '-' : ' '
        lines.push(`${prefix}${line.text}`)
      }
    }
  }
  return lines.join('\n')
}

function formatBranchLine(branch: Branch, markers: { isDefault?: boolean; isPinned?: boolean } = {}): string {
  const current = branch.isCurrent ? '* ' : '  '
  const shortSha = branch.sha.slice(0, 7)
  const upstream = branch.upstream
    ? branch.gone
      ? ` -> ${branch.upstream} [gone]`
      : ` -> ${branch.upstream} [ahead ${branch.ahead}, behind ${branch.behind}]`
    : ''
  const tags: string[] = []
  if (markers.isDefault) tags.push('[default]')
  if (markers.isPinned) tags.push('[pinned]')
  const markerText = tags.length > 0 ? ` ${tags.join(' ')}` : ''
  return `${current}${branch.name} (${shortSha})${upstream}${markerText}`
}

function formatTagLine(tag: Tag): string {
  const kind = tag.annotated ? 'annotated' : 'lightweight'
  const date = formatDateIso(tag.date).slice(0, 10)
  const tagger = tag.tagger ? ` by ${tag.tagger.name}` : ''
  const msg = tag.message?.trim() ? ` — ${tag.message.trim().split('\n')[0]}` : ''
  return `- ${tag.name} (${tag.sha.slice(0, 7)}, ${kind}${date ? `, ${date}` : ''}${tagger})${msg}`
}

function mergeLabels(existing: readonly string[], add: readonly string[], remove: readonly string[]): string[] {
  const removeLower = new Set(remove.map((item) => item.toLowerCase()))
  const next: string[] = []
  const seenLower = new Set<string>()

  for (const label of existing) {
    const trimmed = label.trim()
    const key = trimmed.toLowerCase()
    if (!trimmed || removeLower.has(key) || seenLower.has(key)) continue
    seenLower.add(key)
    next.push(trimmed)
  }
  for (const label of add) {
    const trimmed = label.trim()
    const key = trimmed.toLowerCase()
    if (!trimmed || seenLower.has(key)) continue
    seenLower.add(key)
    next.push(trimmed)
  }
  return next
}

function deduplicateStrings(values: readonly string[]): string[] {
  return mergeLabels(values, [], [])
}

function deduplicateLabels(labels: readonly string[]): string[] {
  return deduplicateStrings(labels)
}

function truncateAuditValue(value: string, maxChars = MAX_AUDIT_VALUE_CHARS): string {
  const normalized = value.replace(/\r?\n/g, ' ')
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, maxChars - 1)}…`
}

function formatAssigneesForAudit(assignees: readonly string[]): string {
  return assignees.length > 0 ? assignees.join(', ') : '(none)'
}

type ProviderResolution =
  | { ok: true; provider: OpenGitIssueProvider }
  | { ok: false; error: string }

async function resolveIssueProvider(
  options: CreateOpenGitBotToolsOptions,
  input: {
    explicitProvider?: OpenGitIssueProvider
    repoPath?: string
    issueKeyOrNumber?: string | number
    jql?: string
    project?: string
    mode: 'issue' | 'create' | 'list'
  },
): Promise<ProviderResolution> {
  const { explicitProvider, repoPath, issueKeyOrNumber, jql, project, mode } = input

  if (explicitProvider) {
    if (explicitProvider === 'jira') {
      if (!options.jira) return { ok: false, error: 'Jira integration is not available.' }
      const conn = await options.jira.connection()
      if (!conn.ready) return { ok: false, error: conn.reason || 'Jira is not configured.' }
      return { ok: true, provider: 'jira' }
    }
    const api = options[explicitProvider]
    if (!api) return { ok: false, error: `${explicitProvider} integration is not available.` }
    if (!repoPath) return { ok: false, error: `Provide repoPath when using provider "${explicitProvider}".` }
    const conn = await api.connection(repoPath)
    if (!conn.ready) return { ok: false, error: conn.reason || `${explicitProvider} is not connected for ${repoPath}.` }
    return { ok: true, provider: explicitProvider }
  }

  // Auto-detect Jira from key, project, or JQL (or missing repoPath for list).
  if (mode === 'issue' && typeof issueKeyOrNumber === 'string' && JIRA_KEY_RE.test(issueKeyOrNumber.trim())) {
    if (!options.jira) return { ok: false, error: 'Jira integration is not available.' }
    const conn = await options.jira.connection()
    if (!conn.ready) return { ok: false, error: conn.reason || 'Jira is not configured.' }
    return { ok: true, provider: 'jira' }
  }
  if (mode === 'create' && project && !repoPath) {
    if (!options.jira) return { ok: false, error: 'Jira integration is not available.' }
    const conn = await options.jira.connection()
    if (!conn.ready) return { ok: false, error: conn.reason || 'Jira is not configured.' }
    return { ok: true, provider: 'jira' }
  }
  if (mode === 'list' && (jql || !repoPath)) {
    if (!options.jira) {
      return { ok: false, error: repoPath ? 'Jira integration is not available.' : 'Provide repoPath or configure Jira.' }
    }
    const conn = await options.jira.connection()
    if (!conn.ready) return { ok: false, error: conn.reason || 'Jira is not configured.' }
    return { ok: true, provider: 'jira' }
  }

  if (!repoPath) {
    return { ok: false, error: 'Provide repoPath (or a Jira issue key / project / JQL query).' }
  }

  let matchedReason: string | null = null
  const repoProviders: readonly ('github' | 'gitlab' | 'azure')[] = ['github', 'gitlab', 'azure']
  for (const name of repoProviders) {
    const api = options[name]
    if (!api) continue
    const conn = await api.connection(repoPath)
    if (conn.ready) return { ok: true, provider: name }
    if (conn.slug !== null && !matchedReason) {
      matchedReason = conn.reason || `${name} is not connected for ${repoPath}.`
    }
  }

  if (matchedReason) return { ok: false, error: matchedReason }
  return {
    ok: false,
    error: `No supported forge integration (GitHub, GitLab, Azure DevOps) is connected for ${repoPath}.`,
  }
}

async function viewIssueWithProvider(
  options: CreateOpenGitBotToolsOptions,
  provider: OpenGitIssueProvider,
  repoPath: string | undefined,
  rawIssue: string | number,
): Promise<{ ok: true; details: IssueDetails; ref: string } | { ok: false; error: string }> {
  if (provider === 'jira') {
    const key = String(rawIssue).trim()
    if (!key) return { ok: false, error: 'Provide a valid Jira issue key (e.g. TEAM-12).' }
    const details = await options.jira!.viewWorkItem(key)
    return { ok: true, details, ref: details.key ?? key }
  }
  const num = parsePositiveInt(rawIssue)
  if (num === null) {
    return { ok: false, error: `Provide a valid positive numeric issue number (got "${String(rawIssue)}").` }
  }
  if (!repoPath) return { ok: false, error: `Provide repoPath for ${provider} issue #${num}.` }
  const details = await options[provider]!.viewIssue(repoPath, num)
  return { ok: true, details, ref: `#${details.number}` }
}

function parseOptionalStringArray(
  params: Record<string, unknown>,
  key: string,
): { ok: true; value?: string[] } | { ok: false; error: string } {
  if (!(key in params) || params[key] === undefined) return { ok: true }
  const raw = params[key]
  if (!Array.isArray(raw) || !raw.every((item): item is string => typeof item === 'string')) {
    return { ok: false, error: `${key} must be an array of strings.` }
  }
  const items = deduplicateStrings(raw)
  return { ok: true, value: items }
}

async function requireGitHubConnection(
  options: CreateOpenGitBotToolsOptions,
  repoPath: string,
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; result: BotToolResult }> {
  if (!options.github) {
    return { ok: false, result: errorResult('GitHub integration is not available.', { repoPath }, repoPath) }
  }
  const conn = await options.github.connection(repoPath)
  if (signal?.aborted) return { ok: false, result: abortedResult() }
  if (!conn.ready) {
    return {
      ok: false,
      result: errorResult(conn.reason || `GitHub is not connected for ${repoPath}.`, { repoPath }, repoPath),
    }
  }
  return { ok: true }
}

function summarizeRepoArg(args: unknown): string {
  const params = asRecord(args)
  const repoPath = stringParam(params.repoPath)
  return repoPath ? path.basename(repoPath) : ''
}

/** Build the 13 read-only OpenGit tools (`category: 'opengit-read'`). */
export function createOpenGitReadBotTools(options: CreateOpenGitBotToolsOptions): BotTool[] {
  const listRepositoriesTool: BotTool = {
    name: 'list_repositories',
    label: 'List repositories',
    category: 'opengit-read',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'List or search open, recent, favorite, and workspace Git repositories known to OpenGit with default branch and pinned refs',
    description:
      'List or search local Git repositories known to OpenGit (currently open/watched tabs, recent repositories, favorites, and workspaces) with their paths, aliases, effective default branch, pinned branches/refs, and status. Supports optional substring/fuzzy query matching on name, alias, and path, plus combinable filter flags.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional search text matched (case-insensitive substring and fuzzy) against repository name, alias, and path.',
        },
        open: {
          type: 'boolean',
          description: 'Filter by open/watched status (true = currently open/watched only, false = closed only).',
        },
        favorite: {
          type: 'boolean',
          description: 'Filter by favorite status (true = favorites only, false = non-favorites only).',
        },
        recent: {
          type: 'boolean',
          description: 'Filter by recent repositories list membership (true = recent only, false = non-recent only).',
        },
        workspace: {
          oneOf: [{ type: 'boolean' }, { type: 'string' }],
          description:
            'Filter by workspace membership: true for repositories in any workspace, false for repositories in no workspace, or a workspace name (case-insensitive substring) or workspace ID.',
        },
        missing: {
          type: 'boolean',
          description:
            'Filter by missing-on-disk status (true = missing repositories only, false = existing repositories only). Overrides default missing exclusion when true.',
        },
        includeMissing: {
          type: 'boolean',
          description: 'Include known repository paths that no longer exist on disk when missing is not specified (default false).',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const parts: string[] = []
      const query = stringParam(params.query)
      if (query) parts.push(JSON.stringify(query))
      const openFilter = optionalBooleanParam(params.open)
      if (openFilter === true) parts.push('open')
      else if (openFilter === false) parts.push('!open')
      const favoriteFilter = optionalBooleanParam(params.favorite)
      if (favoriteFilter === true) parts.push('favorite')
      else if (favoriteFilter === false) parts.push('!favorite')
      const recentFilter = optionalBooleanParam(params.recent)
      if (recentFilter === true) parts.push('recent')
      else if (recentFilter === false) parts.push('!recent')
      if (params.workspace === true) parts.push('workspace')
      else if (params.workspace === false) parts.push('!workspace')
      else if (typeof params.workspace === 'string') {
        const ws = stringParam(params.workspace)
        if (ws) parts.push(`workspace:${ws}`)
      }
      const missingFilter = optionalBooleanParam(params.missing)
      if (missingFilter === true) parts.push('missing')
      else if (missingFilter === false) parts.push('!missing')
      else if (params.includeMissing === true) parts.push('including missing')
      return parts.join(', ')
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const query = stringParam(params.query)
      const openFilter = optionalBooleanParam(params.open)
      const favoriteFilter = optionalBooleanParam(params.favorite)
      const recentFilter = optionalBooleanParam(params.recent)
      const missingFilter = optionalBooleanParam(params.missing)
      const includeMissing = params.includeMissing === true
      const workspaceFilter: boolean | string | undefined =
        typeof params.workspace === 'boolean'
          ? params.workspace
          : typeof params.workspace === 'string'
            ? stringParam(params.workspace)
            : undefined

      const snapshot = await collectKnownRepositories(options)

      const filteredBases = snapshot.entries.filter((entry) => {
        if (missingFilter === true) {
          if (entry.exists) return false
        } else if (missingFilter === false) {
          if (!entry.exists) return false
        } else if (!(includeMissing || entry.exists || entry.watched)) {
          return false
        }
        if (openFilter !== undefined && entry.open !== openFilter) return false
        if (favoriteFilter !== undefined && entry.favorite !== favoriteFilter) return false
        if (recentFilter !== undefined && entry.recent !== recentFilter) return false
        if (workspaceFilter !== undefined) {
          const wsList = entry.workspaceMeta
          if (workspaceFilter === true) {
            if (wsList.length === 0) return false
          } else if (workspaceFilter === false) {
            if (wsList.length > 0) return false
          } else {
            const needle = workspaceFilter.toLowerCase()
            if (!wsList.some((w) => w.name.toLowerCase().includes(needle) || w.id.toLowerCase() === needle)) {
              return false
            }
          }
        }
        return true
      })

      interface CandidateWithInfo {
        base: KnownRepositoryBase
        info: RepoInfo | null
        name: string
        alias?: string
        path: string
        active: boolean
        open: boolean
        favorite: boolean
        lastOpened: number
      }

      const candidates: CandidateWithInfo[] = await Promise.all(
        filteredBases.map(async (base) => {
          const info = base.exists ? await options.repos.inspect(base.path).catch(() => null) : null
          const name = info?.name || base.name
          const alias = findRepoAlias(snapshot.settings?.repoAliases, {
            repoPath: info?.path ?? base.path,
            commonDir: info?.commonDir ?? null,
          })?.alias
          return {
            base,
            info,
            name,
            alias,
            path: base.path,
            active: base.active,
            open: base.open,
            favorite: base.favorite,
            lastOpened: base.lastOpened,
          }
        }),
      )

      let selectedCandidates: CandidateWithInfo[]
      if (query) {
        selectedCandidates = candidates
          .map((candidate) => ({ candidate, match: matchRepositoryQuery(candidate, query) }))
          .filter((item): item is { candidate: CandidateWithInfo; match: RepositoryQueryMatch } => item.match !== null)
          .sort((a, b) => compareRepositoryMatches(a.match, b.match) || compareRepositoriesDefault(a.candidate, b.candidate))
          .map((item) => item.candidate)
      } else {
        selectedCandidates = candidates.sort(compareRepositoriesDefault)
      }

      const hasSearchOrFilters =
        Boolean(query) ||
        openFilter !== undefined ||
        favoriteFilter !== undefined ||
        recentFilter !== undefined ||
        workspaceFilter !== undefined ||
        missingFilter !== undefined

      if (selectedCandidates.length === 0) {
        return {
          text: hasSearchOrFilters
            ? 'No repositories matched the specified search or filter criteria.'
            : 'No repositories are currently open or recorded in OpenGit.',
          details: { count: 0, repositories: [] },
        }
      }

      // Resolve effective default branch and full metadata only for repositories actually returned.
      const results: RepositoryListEntry[] = await Promise.all(
        selectedCandidates.map((candidate) =>
          buildRepositoryMetadata(options, candidate.base, {
            info: candidate.info,
            settings: snapshot.settings,
            repoPins: snapshot.repoPins,
            resolveGitMetadata: true,
          }),
        ),
      )

      const lines = results.map((entry) => {
        const flags: string[] = []
        if (entry.active) flags.push('active')
        else if (entry.open) flags.push('open')
        if (entry.favorite) flags.push('favorite')
        if (!entry.exists) flags.push('missing')
        const display = entry.alias ? `${entry.alias} (${entry.name})` : entry.name
        const tagText = flags.length > 0 ? ` [${flags.join(', ')}]` : ''
        const wsText = entry.workspaces.length > 0 ? ` (workspaces: ${entry.workspaces.join(', ')})` : ''
        const extras: string[] = []
        if (entry.defaultBranch) extras.push(`default: ${entry.defaultBranch}`)
        if (entry.pinnedBranches.length > 0) {
          extras.push(`pinned: ${formatPinnedBranchesInline(entry.pinnedBranches)}`)
        }
        const metaText = extras.length > 0 ? ` | ${extras.join(' | ')}` : ''
        return `- ${display}${tagText}: ${entry.path}${wsText}${metaText}`
      })

      const body = `Found ${results.length} ${results.length === 1 ? 'repository' : 'repositories'}:\n${lines.join('\n')}`
      return {
        text: truncateText(body).text,
        details: { count: results.length, repositories: results },
      }
    },
  }

  const getRepositoryInfoTool: BotTool = {
    name: 'get_repository_info',
    label: 'Repository info',
    category: 'opengit-read',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Inspect OpenGit metadata, effective default branch, pinned refs/worktrees, settings, Gitflow, and remotes for a repository',
    description:
      'Inspect OpenGit repository metadata and Git layout for repoPath (a repository or linked worktree), including display alias, effective default branch (honoring opengit.defaultBranch override, source, and stale override state), ordered pinned branches/refs and pinned worktrees, membership flags, workspaces, last opened time, repo-level OpenGit settings, Gitflow configuration, and remotes with credentials redacted.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: {
          type: 'string',
          description: 'Absolute path to the Git repository or linked worktree.',
        },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    summarize: summarizeRepoArg,
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const repoPath = stringParam(asRecord(args).repoPath)
      if (!repoPath) return errorResult('Provide repoPath.')

      const resolved = await resolveRepositoryInfo(options, repoPath)
      if (!resolved.ok) {
        return errorResult(resolved.error, { repoPath, exists: false }, repoPath)
      }

      const meta = resolved.metadata
      return {
        text: formatRepositoryInfo(meta),
        details: { ...meta },
        repoPath: meta.path,
      }
    },
  }

  const gitStatusTool: BotTool = {
    name: 'git_status',
    label: 'Git status',
    category: 'opengit-read',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Inspect working tree status, branch, effective default branch, tracking info, and in-progress git operation',
    description:
      'Inspect the working tree status for a repository at repoPath, including current branch/HEAD, OpenGit effective default branch (honoring opengit.defaultBranch override), ahead/behind counts, staged/unstaged/untracked/conflicted files, and any merge/rebase/cherry-pick in progress.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the Git repository.' },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    summarize: summarizeRepoArg,
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const repoPath = stringParam(asRecord(args).repoPath)
      if (!repoPath) return errorResult('Provide repoPath.')
      const [status, operation, defaultBranchInfo] = await Promise.all([
        options.git.status(repoPath),
        options.git.operation(repoPath).catch(() => null),
        resolveEffectiveDefaultBranch(options, repoPath),
      ])
      return {
        text: formatStatus(repoPath, status, operation, defaultBranchInfo),
        details: {
          repoPath,
          status,
          operation,
          defaultBranch: defaultBranchInfo.defaultBranch,
          defaultBranchSource: defaultBranchInfo.defaultBranchSource,
          defaultBranchOverride: defaultBranchInfo.defaultBranchOverride,
          defaultBranchOverrideStale: defaultBranchInfo.defaultBranchOverrideStale,
        },
        repoPath,
      }
    },
  }

  const gitShowCommitTool: BotTool = {
    name: 'git_show_commit',
    label: 'Show commit',
    category: 'opengit-read',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Inspect a commit’s metadata, message, changed files, and bounded diff',
    description:
      'Inspect one commit (by SHA, branch, tag, or rev expression) including author, committer, date, parents, full message, changed files, and optionally its unified diff.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the Git repository.' },
        rev: { type: 'string', description: 'Commit SHA, branch, tag, or revision expression (e.g. "HEAD").' },
        includeDiff: { type: 'boolean', description: 'Include file diffs in the response (default true).' },
      },
      required: ['repoPath', 'rev'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const rev = stringParam(params.rev) ?? ''
      const repo = stringParam(params.repoPath)
      return repo ? `${path.basename(repo)} ${rev}`.trim() : rev
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      const rev = stringParam(params.rev)
      if (!repoPath) return errorResult('Provide repoPath.')
      if (!rev) return errorResult('Provide rev (commit SHA, branch, tag, or revision).')
      const includeDiff = params.includeDiff !== false

      const commit = await options.git.commit(repoPath, rev)
      if (!commit) return errorResult(`Commit "${rev}" was not found in ${repoPath}.`, { found: false })

      const lines: string[] = [
        `Commit ${commit.sha}`,
        `Author: ${commit.author.name} <${commit.author.email}> (${formatDateIso(commit.authorDate)})`,
        `Committer: ${commit.committer.name} <${commit.committer.email}> (${formatDateIso(commit.commitDate)})`,
      ]
      if (commit.parents.length > 0) lines.push(`Parents: ${commit.parents.map((p) => p.slice(0, 7)).join(', ')}`)
      lines.push('', commit.message || '(empty commit message)')

      let diffs: FileDiff[] = []
      if (includeDiff) {
        diffs = await options.git.diffCommit(repoPath, commit.sha)
        lines.push('', formatDiffs(diffs))
      }

      const rendered = truncateText(lines.join('\n'))
      return {
        text: rendered.text,
        details: { repoPath, commit, diffs: includeDiff ? diffs : undefined, truncated: rendered.truncated },
        repoPath,
      }
    },
  }

  const gitListBranchesTool: BotTool = {
    name: 'git_list_branches',
    label: 'List branches',
    category: 'opengit-read',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'List local (and optionally remote) branches in a repository with default and pinned markers',
    description:
      'List local branches (and optionally remote-tracking branches) in a repository, including current branch, commit SHA, upstream ahead/behind status, effective OpenGit default branch ([default]), and pinned branches/refs ([pinned]).',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the Git repository.' },
        includeRemote: { type: 'boolean', description: 'Include remote-tracking branches (default false).' },
        filter: { type: 'string', description: 'Optional case-insensitive substring filter on branch name.' },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const repo = stringParam(params.repoPath)
      const filter = stringParam(params.filter)
      return [repo ? path.basename(repo) : '', filter ?? ''].filter(Boolean).join(' ')
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      if (!repoPath) return errorResult('Provide repoPath.')
      const includeRemote = params.includeRemote === true
      const filter = stringParam(params.filter)?.toLowerCase()

      const [all, pinnedRefs] = await Promise.all([
        options.git.branches(repoPath),
        resolvePinnedRefsForRepo(options, repoPath),
      ])
      const defaultBranchInfo = await resolveEffectiveDefaultBranch(options, repoPath, { branches: all })
      const defaultBranchRef = resolveDefaultBranchRef(all, defaultBranchInfo.defaultBranch)
      const pinnedRefSet = new Set(pinnedRefs)

      const branches = all
        .filter((branch) => {
          if (!includeRemote && !branch.isLocal) return false
          if (filter && !branch.name.toLowerCase().includes(filter)) return false
          return true
        })
        .map((branch) => {
          const fullRef = branchFullRef(branch)
          return {
            ...branch,
            fullRef,
            isDefault: defaultBranchRef !== null && fullRef === defaultBranchRef,
            isPinned: pinnedRefSet.has(fullRef),
          }
        })

      const defaultDetails = {
        defaultBranch: defaultBranchInfo.defaultBranch,
        defaultBranchRef,
        defaultBranchSource: defaultBranchInfo.defaultBranchSource,
        defaultBranchOverride: defaultBranchInfo.defaultBranchOverride,
        defaultBranchOverrideStale: defaultBranchInfo.defaultBranchOverrideStale,
        pinnedRefs,
      }

      if (branches.length === 0) {
        return {
          text: filter ? `No branches matched "${filter}" in ${repoPath}.` : `No branches found in ${repoPath}.`,
          details: { repoPath, count: 0, branches: [], ...defaultDetails },
          repoPath,
        }
      }

      const lines = branches.map((branch) =>
        formatBranchLine(branch, { isDefault: branch.isDefault, isPinned: branch.isPinned }),
      )
      const headerParts = [`Branches (${branches.length}):`]
      const defaultShown = branches.some((branch) => branch.isDefault)
      if (defaultBranchInfo.defaultBranch && !defaultShown) {
        const remoteOnlyNote =
          defaultBranchRef?.startsWith('refs/remotes/') && !includeRemote ? '; remote-only' : ''
        headerParts.push(
          `Default branch: ${defaultBranchInfo.defaultBranch} (source: ${defaultBranchInfo.defaultBranchSource}${remoteOnlyNote})`,
        )
      }
      return {
        text: truncateText(`${headerParts.join('\n')}\n${lines.join('\n')}`).text,
        details: { repoPath, count: branches.length, branches, ...defaultDetails },
        repoPath,
      }
    },
  }

  const gitListTagsTool: BotTool = {
    name: 'git_list_tags',
    label: 'List tags',
    category: 'opengit-read',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'List tags in a repository with target commit and annotation details',
    description: 'List tags in a repository with their target commit SHA, whether they are annotated, tagger, date, and message summary.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the Git repository.' },
        filter: { type: 'string', description: 'Optional case-insensitive substring filter on tag name.' },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const repo = stringParam(params.repoPath)
      const filter = stringParam(params.filter)
      return [repo ? path.basename(repo) : '', filter ?? ''].filter(Boolean).join(' ')
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      if (!repoPath) return errorResult('Provide repoPath.')
      const filter = stringParam(params.filter)?.toLowerCase()

      const all = await options.git.tags(repoPath)
      const tags = filter ? all.filter((tag) => tag.name.toLowerCase().includes(filter)) : all

      if (tags.length === 0) {
        return {
          text: filter ? `No tags matched "${filter}" in ${repoPath}.` : `No tags found in ${repoPath}.`,
          details: { repoPath, count: 0, tags: [] },
          repoPath,
        }
      }

      const lines = tags.map(formatTagLine)
      return {
        text: truncateText(`Tags (${tags.length}):\n${lines.join('\n')}`).text,
        details: { repoPath, count: tags.length, tags },
        repoPath,
      }
    },
  }

  const gitSearchHistoryTool: BotTool = {
    name: 'git_search_history',
    label: 'Search git history',
    category: 'opengit-read',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Search or browse commit history by message, author, file path, or rev',
    description: 'Search commit history in a repository by free-form query, author, file path, or starting revision.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the Git repository.' },
        query: { type: 'string', description: 'Search text matching commit message, author, or SHA.' },
        author: { type: 'string', description: 'Filter commits by author name or email.' },
        path: { type: 'string', description: 'Restrict history to commits touching this repository-relative path.' },
        rev: { type: 'string', description: 'Optional revision/branch to search from.' },
        limit: { type: 'integer', description: 'Maximum commits to return (1–50, default 20).', minimum: 1, maximum: 50 },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const query = stringParam(params.query) ?? stringParam(params.author) ?? stringParam(params.path)
      const repo = stringParam(params.repoPath)
      return [repo ? path.basename(repo) : '', query ?? 'recent'].filter(Boolean).join(': ')
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      if (!repoPath) return errorResult('Provide repoPath.')
      const query = stringParam(params.query)
      const author = stringParam(params.author)
      const filePath = stringParam(params.path)
      const rev = stringParam(params.rev)
      const limit = clampInt(params.limit, 20, 1, 50)

      let commits: Commit[]
      if (filePath && !query && !author) {
        commits = await options.git.fileHistory(repoPath, filePath, { rev, limit })
      } else if (filePath) {
        commits = await options.git.log(repoPath, {
          paths: [filePath],
          ...(rev ? { refs: [rev] } : {}),
          ...(author ? { author } : {}),
          ...(query ? { message: query } : {}),
          limit,
        })
      } else if (query || author) {
        commits = await options.git.searchCommits(repoPath, {
          ...(query ? { query } : {}),
          ...(author ? { author } : {}),
          ...(rev ? { refs: [rev] } : {}),
          limit,
        })
      } else {
        commits = await options.git.log(repoPath, {
          ...(rev ? { refs: [rev] } : {}),
          limit,
        })
      }

      if (commits.length === 0) {
        return {
          text: `No matching commits found in ${repoPath}.`,
          details: { repoPath, count: 0, commits: [] },
          repoPath,
        }
      }

      const lines = commits.map(formatCommitLine)
      return {
        text: truncateText(`Commits (${commits.length}):\n${lines.join('\n')}`).text,
        details: { repoPath, count: commits.length, commits },
        repoPath,
      }
    },
  }

  const viewIssueTool: BotTool = {
    name: 'view_issue',
    label: 'View issue',
    category: 'opengit-read',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'View an issue or work item (GitHub, GitLab, Azure DevOps, or Jira)',
    description:
      'Fetch an issue or work item with its description, state, labels, assignees, and comments from GitHub, GitLab, Azure DevOps, or Jira (auto-detected from repoPath or Jira key when provider is omitted).',
    parameters: {
      type: 'object',
      properties: {
        issue: {
          description: 'Issue number (e.g. 7 or "#7"), Jira work item key (e.g. "TEAM-7"), or Trello card id.',
          oneOf: [{ type: 'integer' }, { type: 'string' }],
        },
        repoPath: { type: 'string', description: 'Absolute path to the repository (required for GitHub, GitLab, and Azure DevOps).' },
        provider: {
          type: 'string',
          enum: [...OPENGIT_ISSUE_PROVIDERS, 'trello'],
          description: 'Optional explicit forge/tracker provider.',
        },
        expectedRepoSlug: {
          type: 'string',
          description: 'Optional repository slug guard (if set and repoPath belongs to a different slug, returns an error instead of querying the wrong repository).',
        },
      },
      required: ['issue'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const issue = params.issue !== undefined ? String(params.issue) : ''
      const provider = stringParam(params.provider)
      return provider ? `${provider}:${issue}` : issue
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const rawIssue = params.issue
      if (rawIssue === undefined || rawIssue === null || String(rawIssue).trim() === '') {
        return errorResult('Provide an issue number or Jira key.')
      }
      const repoPath = stringParam(params.repoPath)
      const expectedRepoSlug = stringParam(params.expectedRepoSlug)

      if (typeof params.provider === 'string' && params.provider.trim().toLowerCase() === 'trello') {
        if (!options.trello) return errorResult('Trello integration is not available.')
        const cardId = String(rawIssue).trim()
        try {
          const details = await options.trello.viewCard(cardId)
          return {
            text: formatIssueDetails('jira', details).replace('Jira', 'Trello'),
            details: { provider: 'trello', repoPath: null, issue: details },
            repoPath: null,
          }
        } catch (error) {
          return errorResult(error instanceof Error ? error.message : String(error), { provider: 'trello' })
        }
      }

      const providerResult = parseIssueProvider(params.provider)
      if (!providerResult.ok) return errorResult(providerResult.error)

      const resolved = await resolveIssueProvider(options, {
        explicitProvider: providerResult.provider,
        repoPath,
        issueKeyOrNumber: typeof rawIssue === 'number' || typeof rawIssue === 'string' ? rawIssue : String(rawIssue),
        mode: 'issue',
      })
      if (!resolved.ok) return errorResult(resolved.error)

      if (
        expectedRepoSlug &&
        repoPath &&
        (resolved.provider === 'github' || resolved.provider === 'gitlab' || resolved.provider === 'azure')
      ) {
        const api = options[resolved.provider]
        const conn = api ? await api.connection(repoPath).catch(() => null) : null
        if (conn?.slug && conn.slug.toLowerCase() !== expectedRepoSlug.toLowerCase()) {
          return errorResult(
            `Repository at "${repoPath}" points to "${conn.slug}", which does not match expected slug "${expectedRepoSlug}".`,
            { provider: resolved.provider, repoPath },
          )
        }
      }

      const viewed = await viewIssueWithProvider(
        options,
        resolved.provider,
        repoPath,
        typeof rawIssue === 'number' || typeof rawIssue === 'string' ? rawIssue : String(rawIssue),
      )
      if (!viewed.ok) return errorResult(viewed.error)

      return {
        text: formatIssueDetails(resolved.provider, viewed.details),
        details: { provider: resolved.provider, repoPath: repoPath ?? null, issue: viewed.details },
        repoPath: repoPath ?? null,
      }
    },
  }

  const listIssuesTool: BotTool = {
    name: 'list_issues',
    label: 'List issues',
    category: 'opengit-read',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'List or search issues/work items on GitHub, GitLab, Azure DevOps, or Jira',
    description:
      'List or search issues/work items across the connected integration (GitHub, GitLab, Azure DevOps, or Jira).',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the repository (for GitHub, GitLab, Azure DevOps).' },
        provider: { type: 'string', enum: [...OPENGIT_ISSUE_PROVIDERS], description: 'Optional explicit forge provider.' },
        state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Filter issues by state (default "open").' },
        search: { type: 'string', description: 'Optional search text or forge filter.' },
        jql: { type: 'string', description: 'Optional explicit JQL query when listing Jira work items.' },
        mine: { type: 'boolean', description: 'Only return issues assigned to the signed-in user (default false).' },
        limit: { type: 'integer', description: 'Maximum issues to return (1–50, default 20).', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const search = stringParam(params.jql) ?? stringParam(params.search)
      const repo = stringParam(params.repoPath)
      return [repo ? path.basename(repo) : (stringParam(params.provider) ?? ''), search ?? ''].filter(Boolean).join(': ')
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      const providerResult = parseIssueProvider(params.provider)
      if (!providerResult.ok) return errorResult(providerResult.error)
      const rawState = stringParam(params.state)?.toLowerCase()
      const state: 'open' | 'closed' | 'all' = rawState === 'closed' || rawState === 'all' ? rawState : 'open'
      const search = stringParam(params.search) ?? ''
      const jql = stringParam(params.jql)
      const mine = params.mine === true
      const limit = clampInt(params.limit, 20, 1, 50)

      const resolved = await resolveIssueProvider(options, {
        explicitProvider: providerResult.provider,
        repoPath,
        jql,
        mode: 'list',
      })
      if (!resolved.ok) return errorResult(resolved.error)

      let issues: Issue[]
      switch (resolved.provider) {
        case 'github':
          issues = await options.github!.listIssues(repoPath!, { state, search, mine })
          break
        case 'gitlab': {
          const parts: string[] = []
          if (state === 'closed') parts.push('state=closed')
          else if (state === 'all') parts.push('state=all')
          if (mine) parts.push('assignee=@me')
          if (search) parts.push(search)
          issues = await options.gitlab!.listIssues(repoPath!, mergeRequestQuery(parts.join(' '), 'issue'))
          break
        }
        case 'azure':
          issues = await options.azure!.listIssues(repoPath!, { filter: search, mine })
          break
        case 'jira': {
          const effectiveJql = jql || (mine && !search ? OWN_OPEN_WORK_ITEMS : workItemQuery(search))
          issues = await options.jira!.listWorkItems(effectiveJql)
          break
        }
      }

      const sliced = issues.slice(0, limit)
      if (sliced.length === 0) {
        return {
          text: `No matching ${resolved.provider} issues found.`,
          details: { provider: resolved.provider, repoPath: repoPath ?? null, count: 0, issues: [] },
          repoPath: repoPath ?? null,
        }
      }

      const lines = sliced.map(formatIssueSummaryLine)
      const suffix = issues.length > sliced.length ? `\n\n(Showing ${sliced.length} of ${issues.length})` : ''
      return {
        text: truncateText(`Issues (${resolved.provider}, ${sliced.length}):\n${lines.join('\n')}${suffix}`).text,
        details: { provider: resolved.provider, repoPath: repoPath ?? null, count: sliced.length, total: issues.length, issues: sliced },
        repoPath: repoPath ?? null,
      }
    },
  }

  const listPullRequestsTool: BotTool = {
    name: 'list_pull_requests',
    label: 'List pull requests',
    category: 'opengit-read',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'List or filter GitHub pull requests for a repository',
    description:
      'List GitHub pull requests for a repository by state (open, closed, or merged; defaults to open) with an optional GitHub search filter (same syntax as the pull requests panel).',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the GitHub repository.' },
        state: {
          type: 'string',
          enum: ['open', 'closed', 'merged'],
          description: 'Pull request state to list: open (default), closed, or merged.',
        },
        filter: {
          type: 'string',
          description: 'Optional GitHub search filter syntax (e.g. "author:octocat label:bug base:main") passed through to GitHub.',
        },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const repo = stringParam(params.repoPath)
      const state = stringParam(params.state)?.toLowerCase()
      const filter = stringParam(params.filter)
      return [repo ? path.basename(repo) : '', state && state !== 'open' ? state : '', filter ?? ''].filter(Boolean).join(' ')
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      if (!repoPath) return errorResult('Provide repoPath.')

      let state: 'open' | 'closed' | 'merged' = 'open'
      if ('state' in params && params.state !== undefined) {
        if (typeof params.state !== 'string') {
          return errorResult('Invalid pull request state. Expected "open", "closed", or "merged".', { repoPath }, repoPath)
        }
        const normalized = params.state.trim().toLowerCase()
        if (normalized !== 'open' && normalized !== 'closed' && normalized !== 'merged') {
          return errorResult(
            `Invalid pull request state "${params.state}". Expected "open", "closed", or "merged".`,
            { repoPath },
            repoPath,
          )
        }
        state = normalized
      }

      let filter: string | undefined
      if ('filter' in params && params.filter !== undefined) {
        if (typeof params.filter !== 'string') {
          return errorResult('Pull request filter must be a string.', { repoPath }, repoPath)
        }
        if (params.filter.includes('\0')) {
          return errorResult('Pull request filter contains an invalid NUL byte.', { repoPath }, repoPath)
        }
        const trimmed = params.filter.trim()
        if (trimmed) filter = trimmed
      }

      try {
        const connected = await requireGitHubConnection(options, repoPath, ctx.signal)
        if (!connected.ok) return connected.result

        const pullRequests = await options.github!.listPullRequests(repoPath, state, filter)
        if (ctx.signal?.aborted) return abortedResult()

        if (pullRequests.length === 0) {
          return {
            text: filter
              ? `No pull requests matched "${filter}" (state: ${state}) in ${repoPath}.`
              : `No pull requests found (state: ${state}) in ${repoPath}.`,
            details: { repoPath, state, filter: filter ?? null, count: 0, pullRequests: [] },
            repoPath,
          }
        }

        const header = filter
          ? `Pull requests (${pullRequests.length}, state: ${state}, filter: ${filter}):`
          : `Pull requests (${pullRequests.length}, state: ${state}):`
        const lines = pullRequests.map(formatPullRequestSummaryLine)
        return {
          text: truncateText(`${header}\n${lines.join('\n')}`).text,
          details: { repoPath, state, filter: filter ?? null, count: pullRequests.length, pullRequests },
          repoPath,
        }
      } catch (error) {
        if (ctx.signal?.aborted) return abortedResult()
        return errorResult(error instanceof Error ? error.message : String(error), { repoPath }, repoPath)
      }
    },
  }

  const viewPullRequestTool: BotTool = {
    name: 'view_pull_request',
    label: 'View pull request',
    category: 'opengit-read',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'View a GitHub pull request with checks, reviews, comments, and merge methods',
    description: 'Fetch details of a GitHub pull request including branches, mergeability, review decision, checks, comments, and allowed merge methods.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the GitHub repository.' },
        number: { type: 'integer', description: 'Pull request number.', minimum: 1 },
      },
      required: ['repoPath', 'number'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const num = parsePositiveInt(params.number)
      return num !== null ? `#${num}` : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      const number = parsePositiveInt(params.number)
      if (!repoPath) return errorResult('Provide repoPath.')
      if (number === null) return errorResult('Provide a valid positive pull request number.')
      if (!options.github) return errorResult('GitHub integration is not available.')
      const conn = await options.github.connection(repoPath)
      if (!conn.ready) return errorResult(conn.reason || `GitHub is not connected for ${repoPath}.`)

      const pr = await options.github.viewPullRequest(repoPath, number)
      return {
        text: formatPullRequestDetails(pr),
        details: { repoPath, pullRequest: pr },
        repoPath,
      }
    },
  }

  const listWorkflowRunsTool: BotTool = {
    name: 'list_workflow_runs',
    label: 'List workflow runs',
    category: 'opengit-read',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'List recent GitHub Actions workflow runs for a repository, optionally filtered by branch',
    description:
      'List recent GitHub Actions workflow runs for a GitHub repository, optionally filtered to one branch, returning workflow name, run ID, run number, attempt, status, conclusion, display title, commit SHA, trigger event, branch, actor, timestamps/duration, and URL.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the GitHub repository.' },
        branch: { type: 'string', description: 'Optional branch name filter (matches Actions sidebar "This branch" mode).' },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const repo = stringParam(params.repoPath)
      const branch = stringParam(params.branch)
      return [repo ? path.basename(repo) : '', branch ?? ''].filter(Boolean).join(' ')
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      if (!repoPath) return errorResult('Provide repoPath.')
      const branch = stringParam(params.branch)
      if (!options.github) return errorResult('GitHub integration is not available.')
      const conn = await options.github.connection(repoPath)
      if (ctx.signal?.aborted) return abortedResult()
      if (!conn.ready) return errorResult(conn.reason || `GitHub is not connected for ${repoPath}.`, { repoPath }, repoPath)

      const runs = await options.github.listWorkflowRuns(repoPath, branch)
      if (ctx.signal?.aborted) return abortedResult()
      if (runs.length === 0) {
        return {
          text: branch
            ? `No workflow runs found for branch "${branch}" in ${repoPath}.`
            : `No workflow runs found in ${repoPath}.`,
          details: { repoPath, branch: branch ?? null, count: 0, runs: [] },
          repoPath,
        }
      }

      const header = branch
        ? `Workflow runs (${runs.length}, branch: ${branch}):`
        : `Workflow runs (${runs.length}):`
      const lines = runs.map(formatWorkflowRunSummaryLine)
      return {
        text: truncateText(`${header}\n${lines.join('\n')}`).text,
        details: { repoPath, branch: branch ?? null, count: runs.length, runs },
        repoPath,
      }
    },
  }

  const viewWorkflowRunTool: BotTool = {
    name: 'view_workflow_run',
    label: 'View workflow run',
    category: 'opengit-read',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'View one GitHub Actions workflow run with its jobs, steps, status, timing, runner, and URLs',
    description:
      'Fetch details of one GitHub Actions workflow run by runId, including run metadata, jobs in order, runner names, step numbers/names/statuses/conclusions, timing, and URLs.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the GitHub repository.' },
        runId: {
          type: 'integer',
          description: 'Positive GitHub Actions workflow run database ID (from list_workflow_runs or a run URL).',
          minimum: 1,
        },
      },
      required: ['repoPath', 'runId'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const repo = stringParam(params.repoPath)
      const runId = parsePositiveInt(params.runId)
      return [repo ? path.basename(repo) : '', runId !== null ? `run ${runId}` : ''].filter(Boolean).join(' ')
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      const runId = parsePositiveInt(params.runId)
      if (!repoPath) return errorResult('Provide repoPath.')
      if (runId === null) return errorResult('Provide a valid positive workflow runId.')
      if (!options.github) return errorResult('GitHub integration is not available.')
      const conn = await options.github.connection(repoPath)
      if (ctx.signal?.aborted) return abortedResult()
      if (!conn.ready) return errorResult(conn.reason || `GitHub is not connected for ${repoPath}.`, { repoPath }, repoPath)

      const run = await options.github.viewWorkflowRun(repoPath, runId)
      if (ctx.signal?.aborted) return abortedResult()
      return {
        text: formatWorkflowRunDetails(run),
        details: { repoPath, run },
        repoPath,
      }
    },
  }

  return [
    listRepositoriesTool,
    getRepositoryInfoTool,
    gitStatusTool,
    gitShowCommitTool,
    gitListBranchesTool,
    gitListTagsTool,
    gitSearchHistoryTool,
    viewIssueTool,
    listIssuesTool,
    listPullRequestsTool,
    viewPullRequestTool,
    listWorkflowRunsTool,
    viewWorkflowRunTool,
  ]
}

/** Build the 15 mutating OpenGit tools (`category: 'opengit-action'`). */
export function createOpenGitActionBotTools(options: CreateOpenGitBotToolsOptions): BotTool[] {
  const createIssueTool: BotTool = {
    name: 'create_issue',
    label: 'Create issue',
    category: 'opengit-action',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Create an issue or work item on GitHub, GitLab, Azure DevOps, or Jira',
    description: 'Create a new issue or work item on GitHub, GitLab, Azure DevOps, or Jira.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Title/summary of the new issue.' },
        body: { type: 'string', description: 'Description/body of the new issue.' },
        repoPath: { type: 'string', description: 'Absolute path to the repository (required for GitHub, GitLab, Azure DevOps).' },
        provider: { type: 'string', enum: [...OPENGIT_ISSUE_PROVIDERS], description: 'Optional explicit forge provider.' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Optional labels to apply (where supported).' },
        assignees: { type: 'array', items: { type: 'string' }, description: 'Optional assignees (where supported).' },
        project: { type: 'string', description: 'Jira project key (required when creating a Jira work item).' },
        type: { type: 'string', description: 'Jira work item type (default "Task").' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      return stringParam(params.title) ?? ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const title = stringParam(params.title)
      if (!title) return errorResult('Provide a non-empty issue title.')
      const body = typeof params.body === 'string' ? params.body : ''
      const repoPath = stringParam(params.repoPath)
      const labels = stringArrayParam(params.labels)
      const assignees = stringArrayParam(params.assignees)
      const project = stringParam(params.project)
      const type = stringParam(params.type) ?? 'Task'

      const providerResult = parseIssueProvider(params.provider)
      if (!providerResult.ok) return errorResult(providerResult.error)

      const resolved = await resolveIssueProvider(options, {
        explicitProvider: providerResult.provider,
        repoPath,
        project,
        mode: 'create',
      })
      if (!resolved.ok) return errorResult(resolved.error)

      let created: IssueDetails
      switch (resolved.provider) {
        case 'jira':
          if (!project) return errorResult('Provide a Jira project key when creating a Jira work item.')
          created = await options.jira!.createWorkItem({ project, type, title, body })
          break
        case 'github':
          created = await options.github!.createIssue(repoPath!, {
            title,
            body,
            ...(labels?.length ? { labels } : {}),
            ...(assignees?.length ? { assignees } : {}),
          })
          break
        case 'gitlab':
          created = await options.gitlab!.createIssue(repoPath!, {
            title,
            body,
            ...(labels?.length ? { labels } : {}),
            ...(assignees?.length ? { assignees } : {}),
          })
          break
        case 'azure':
          created = await options.azure!.createIssue(repoPath!, {
            title,
            body,
            ...(labels?.length ? { labels } : {}),
            ...(assignees?.length ? { assignees } : {}),
          })
          break
      }

      const ref = formatIssueRef(created)
      return {
        text: `Created ${resolved.provider} issue ${ref}: ${created.title}${created.url ? `\n${created.url}` : ''}`,
        details: { provider: resolved.provider, repoPath: repoPath ?? null, issue: created },
        repoPath: repoPath ?? null,
        activityDetail: `${ref} ${created.title}`,
      }
    },
  }

  const commentOnIssueTool: BotTool = {
    name: 'comment_on_issue',
    label: 'Comment on issue',
    category: 'opengit-action',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Post a comment on an issue or work item',
    description: 'Post a comment on an issue or work item in GitHub, GitLab, Azure DevOps, or Jira.',
    parameters: {
      type: 'object',
      properties: {
        issue: {
          description: 'Issue number (e.g. 7 or "#7") or Jira work item key (e.g. "TEAM-7").',
          oneOf: [{ type: 'integer' }, { type: 'string' }],
        },
        body: { type: 'string', description: 'Comment text to post.' },
        repoPath: { type: 'string', description: 'Absolute path to the repository (required for GitHub, GitLab, Azure DevOps).' },
        provider: { type: 'string', enum: [...OPENGIT_ISSUE_PROVIDERS], description: 'Optional explicit forge provider.' },
      },
      required: ['issue', 'body'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const issue = params.issue !== undefined ? String(params.issue) : ''
      const body = (stringParam(params.body) ?? '').replace(/\s+/g, ' ')
      const snippet = body.length > 80 ? `${body.slice(0, 79).trimEnd()}…` : body
      return issue ? `${issue}: ${snippet}` : snippet
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const rawIssue = params.issue
      const body = stringParam(params.body)
      if (rawIssue === undefined || rawIssue === null || String(rawIssue).trim() === '') {
        return errorResult('Provide an issue number or Jira key.')
      }
      if (!body) return errorResult('Provide a non-empty comment body.')
      const repoPath = stringParam(params.repoPath)
      const providerResult = parseIssueProvider(params.provider)
      if (!providerResult.ok) return errorResult(providerResult.error)

      const resolved = await resolveIssueProvider(options, {
        explicitProvider: providerResult.provider,
        repoPath,
        issueKeyOrNumber: typeof rawIssue === 'number' || typeof rawIssue === 'string' ? rawIssue : String(rawIssue),
        mode: 'issue',
      })
      if (!resolved.ok) return errorResult(resolved.error)

      let updated: IssueDetails
      if (resolved.provider === 'jira') {
        const key = String(rawIssue).trim()
        updated = await options.jira!.commentOnWorkItem(key, body)
      } else {
        const num = parsePositiveInt(rawIssue)
        if (num === null) return errorResult(`Provide a valid positive numeric issue number (got "${String(rawIssue)}").`)
        updated = await options[resolved.provider]!.commentOnIssue(repoPath!, num, body)
      }

      const ref = formatIssueRef(updated)
      return {
        text: `Commented on ${resolved.provider} issue ${ref}: ${updated.title}`,
        details: { provider: resolved.provider, repoPath: repoPath ?? null, issue: updated },
        repoPath: repoPath ?? null,
        activityDetail: `${ref} (${resolved.provider})`,
      }
    },
  }

  const labelIssueTool: BotTool = {
    name: 'label_issue',
    label: 'Label issue',
    category: 'opengit-action',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Set, add, or remove labels/tags on an issue or work item',
    description:
      'Replace, add, or remove labels/tags on an issue or work item in GitHub, GitLab, Azure DevOps, or Jira.',
    parameters: {
      type: 'object',
      properties: {
        issue: {
          description: 'Issue number (e.g. 7 or "#7") or Jira work item key (e.g. "TEAM-7").',
          oneOf: [{ type: 'integer' }, { type: 'string' }],
        },
        repoPath: { type: 'string', description: 'Absolute path to the repository (required for GitHub, GitLab, Azure DevOps).' },
        provider: { type: 'string', enum: [...OPENGIT_ISSUE_PROVIDERS], description: 'Optional explicit forge provider.' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Full replacement list of labels.' },
        add: { type: 'array', items: { type: 'string' }, description: 'Labels to add to the issue’s existing labels.' },
        remove: { type: 'array', items: { type: 'string' }, description: 'Labels to remove from the issue’s existing labels.' },
      },
      required: ['issue'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const issue = params.issue !== undefined ? String(params.issue) : ''
      const labels = stringArrayParam(params.labels)
      const add = stringArrayParam(params.add)
      const remove = stringArrayParam(params.remove)
      const parts: string[] = []
      if (labels) parts.push(`=${labels.join(',')}`)
      if (add?.length) parts.push(`+${add.join(',')}`)
      if (remove?.length) parts.push(`-${remove.join(',')}`)
      return [issue, parts.join(' ')].filter(Boolean).join(' ')
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const rawIssue = params.issue
      if (rawIssue === undefined || rawIssue === null || String(rawIssue).trim() === '') {
        return errorResult('Provide an issue number or Jira key.')
      }
      const explicitLabels = stringArrayParam(params.labels)
      const add = stringArrayParam(params.add) ?? []
      const remove = stringArrayParam(params.remove) ?? []
      if (explicitLabels === undefined && add.length === 0 && remove.length === 0) {
        return errorResult('Provide labels, add, or remove.')
      }
      const repoPath = stringParam(params.repoPath)
      const providerResult = parseIssueProvider(params.provider)
      if (!providerResult.ok) return errorResult(providerResult.error)

      const resolved = await resolveIssueProvider(options, {
        explicitProvider: providerResult.provider,
        repoPath,
        issueKeyOrNumber: typeof rawIssue === 'number' || typeof rawIssue === 'string' ? rawIssue : String(rawIssue),
        mode: 'issue',
      })
      if (!resolved.ok) return errorResult(resolved.error)

      let nextLabels: string[]
      if (explicitLabels !== undefined) {
        nextLabels = deduplicateLabels(explicitLabels)
      } else {
        const current = await viewIssueWithProvider(
          options,
          resolved.provider,
          repoPath,
          typeof rawIssue === 'number' || typeof rawIssue === 'string' ? rawIssue : String(rawIssue),
        )
        if (!current.ok) return errorResult(current.error)
        nextLabels = mergeLabels(current.details.labels, add, remove)
      }

      let updated: IssueDetails
      if (resolved.provider === 'jira') {
        const key = String(rawIssue).trim()
        updated = await options.jira!.updateWorkItem(key, { labels: nextLabels })
      } else {
        const num = parsePositiveInt(rawIssue)
        if (num === null) return errorResult(`Provide a valid positive numeric issue number (got "${String(rawIssue)}").`)
        updated = await options[resolved.provider]!.updateIssue(repoPath!, num, { labels: nextLabels })
      }

      const ref = formatIssueRef(updated)
      const labelText = updated.labels.length > 0 ? updated.labels.join(', ') : '(none)'
      return {
        text: `Updated labels on ${resolved.provider} issue ${ref}: ${labelText}`,
        details: { provider: resolved.provider, repoPath: repoPath ?? null, issue: updated, labels: updated.labels },
        repoPath: repoPath ?? null,
        activityDetail: `${ref} [${labelText}]`,
      }
    },
  }

  const updateIssueTool: BotTool = {
    name: 'update_issue',
    label: 'Update issue',
    category: 'opengit-action',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Update an existing issue’s title, body, assignees, or (GitHub/GitLab) open/closed state',
    description:
      'Update an existing issue or work item’s title, body, assignees, or (on GitHub/GitLab) open/closed state on GitHub, GitLab, Azure DevOps, or Jira using PATCH semantics (only provided fields are changed; use label_issue for labels). Requires repoPath for GitHub, GitLab, and Azure DevOps; Jira keys (e.g. "TEAM-7") auto-detect Jira without repoPath, while numeric Jira IDs require explicit provider: "jira". For Azure DevOps or Jira workflow state changes, use transition_issue with a target state from view_issue.',
    parameters: {
      type: 'object',
      properties: {
        issue: {
          description: 'Issue number (e.g. 7 or "#7") or Jira work item key/ID (e.g. "TEAM-7"). Numeric Jira IDs require explicit provider: "jira".',
          oneOf: [{ type: 'integer' }, { type: 'string' }],
        },
        repoPath: {
          type: 'string',
          description: 'Absolute path to the repository (required for GitHub, GitLab, and Azure DevOps; optional/omitted for Jira).',
        },
        provider: {
          type: 'string',
          enum: [...OPENGIT_UPDATE_ISSUE_PROVIDERS],
          description: 'Optional explicit forge provider (github, gitlab, azure, or jira). Auto-detected from Jira key or repository remote when omitted.',
        },
        title: { type: 'string', description: 'New non-empty issue title.' },
        body: { type: 'string', description: 'New issue description/body (empty string clears the description).' },
        state: {
          type: 'string',
          enum: ['open', 'closed'],
          description: 'New issue state ("open" or "closed"; supported on GitHub and GitLab only — use transition_issue for Azure DevOps and Jira workflow states).',
        },
        assignees: {
          type: 'array',
          items: { type: 'string' },
          description: 'Replacement list of assignees (empty array clears assignees).',
        },
      },
      required: ['issue'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const rawIssue = params.issue
      const provider = stringParam(params.provider)?.toLowerCase()
      let issueRef = ''
      if (rawIssue !== undefined && rawIssue !== null) {
        const rawStr = String(rawIssue).trim()
        if (JIRA_KEY_RE.test(rawStr)) {
          issueRef = rawStr.toUpperCase()
        } else if (provider === 'jira') {
          issueRef = rawStr
        } else {
          const issueNum = parsePositiveInt(rawIssue)
          issueRef = issueNum !== null ? `#${issueNum}` : rawStr
        }
      }
      const fields: string[] = []
      if ('title' in params && params.title !== undefined) fields.push('title')
      if ('body' in params && params.body !== undefined) fields.push('body')
      if ('state' in params && params.state !== undefined) {
        const stateText = typeof params.state === 'string' ? params.state.trim().toLowerCase() : String(params.state)
        fields.push(`state=${stateText}`)
      }
      if ('assignees' in params && params.assignees !== undefined) fields.push('assignees')
      return [issueRef, fields.length > 0 ? `[${fields.join(', ')}]` : ''].filter(Boolean).join(' ')
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)

      const providerResult = parseIssueProvider(params.provider)
      if (!providerResult.ok) return errorResult(providerResult.error)

      const rawIssue = params.issue
      if (rawIssue === undefined || rawIssue === null || String(rawIssue).trim() === '') {
        return errorResult('Provide an issue number or Jira key.')
      }

      const repoPath = stringParam(params.repoPath)

      if ('labels' in params && params.labels !== undefined) {
        return errorResult('Use label_issue to modify labels; update_issue only supports title, body, state, and assignees.')
      }

      const hasTitle = 'title' in params && params.title !== undefined
      let nextTitle: string | undefined
      if (hasTitle) {
        if (typeof params.title !== 'string' || !params.title.trim()) {
          return errorResult('Issue title cannot be empty.')
        }
        nextTitle = params.title.trim()
      }

      const hasBody = 'body' in params && params.body !== undefined
      let nextBody: string | undefined
      if (hasBody) {
        if (typeof params.body !== 'string') {
          return errorResult('Issue body must be a string.')
        }
        nextBody = params.body
      }

      const hasState = 'state' in params && params.state !== undefined

      const hasAssignees = 'assignees' in params && params.assignees !== undefined
      let nextAssignees: string[] | undefined
      if (hasAssignees) {
        if (!Array.isArray(params.assignees) || !params.assignees.every((item): item is string => typeof item === 'string')) {
          return errorResult('Assignees must be an array of strings.')
        }
        nextAssignees = deduplicateStrings(params.assignees)
      }

      if (!hasTitle && !hasBody && !hasState && !hasAssignees) {
        return errorResult('Provide at least one field to update: title, body, state, or assignees.')
      }

      const resolved = await resolveIssueProvider(options, {
        explicitProvider: providerResult.provider,
        repoPath,
        issueKeyOrNumber: typeof rawIssue === 'number' || typeof rawIssue === 'string' ? rawIssue : String(rawIssue),
        mode: 'issue',
      })
      if (ctx.signal?.aborted) return abortedResult()
      if (!resolved.ok) return errorResult(resolved.error, {}, repoPath ?? null)

      const effectiveRepoPath = resolved.provider === 'jira' ? null : (repoPath ?? null)

      let normalizedJiraKey: string | null = null
      let issueNum: number | null = null
      if (resolved.provider === 'jira') {
        normalizedJiraKey = normalizeJiraIssueRef(rawIssue)
        if (!normalizedJiraKey) {
          return errorResult(
            `Provide a valid Jira issue key (e.g. TEAM-7) or positive numeric Jira issue ID (got "${String(rawIssue).trim()}").`,
            { provider: 'jira', repoPath: null },
            null,
          )
        }
      } else {
        issueNum = parsePositiveInt(rawIssue)
        if (issueNum === null) {
          return errorResult(
            `Provide a valid positive numeric issue number (got "${String(rawIssue)}").`,
            { provider: resolved.provider, repoPath: effectiveRepoPath },
            effectiveRepoPath,
          )
        }
        if (!repoPath) {
          return errorResult(
            `Provide repoPath for ${resolved.provider} issue #${issueNum}.`,
            { provider: resolved.provider, repoPath: null },
            null,
          )
        }
      }

      let nextState: 'open' | 'closed' | undefined
      if (hasState) {
        if (resolved.provider === 'azure' || resolved.provider === 'jira') {
          const providerLabel = resolved.provider === 'azure' ? 'Azure DevOps' : 'Jira'
          let availableStates: string[] = []
          try {
            const current = await viewIssueWithProvider(
              options,
              resolved.provider,
              resolved.provider === 'jira' ? undefined : repoPath,
              resolved.provider === 'jira' ? normalizedJiraKey! : issueNum!,
            )
            if (ctx.signal?.aborted) return abortedResult()
            if (current.ok && current.details.states?.length) {
              availableStates = current.details.states.map((s) => s.trim()).filter(Boolean)
            }
          } catch {
            // Fall back to transition_issue guidance without listing states when unavailable.
          }
          const statesHint = availableStates.length > 0 ? ` Available states: ${availableStates.join(', ')}.` : ''
          return errorResult(
            `Updating workflow state is not supported by update_issue for ${providerLabel} work items. Use transition_issue with a target state from view_issue.${statesHint} Omit state to update title, body, or assignees.`,
            {
              provider: resolved.provider,
              repoPath: effectiveRepoPath,
              ...(availableStates.length > 0 ? { availableStates } : {}),
            },
            effectiveRepoPath,
          )
        }

        const normalizedState = typeof params.state === 'string' ? params.state.trim().toLowerCase() : ''
        if (normalizedState !== 'open' && normalizedState !== 'closed') {
          return errorResult(
            `Invalid issue state "${String(params.state)}". Expected "open" or "closed".`,
            { provider: resolved.provider, repoPath: effectiveRepoPath },
            effectiveRepoPath,
          )
        }
        nextState = normalizedState
      }

      try {
        const viewedBefore = await viewIssueWithProvider(
          options,
          resolved.provider,
          resolved.provider === 'jira' ? undefined : repoPath,
          resolved.provider === 'jira' ? normalizedJiraKey! : issueNum!,
        )
        if (ctx.signal?.aborted) return abortedResult()
        if (!viewedBefore.ok) {
          return errorResult(viewedBefore.error, { provider: resolved.provider, repoPath: effectiveRepoPath }, effectiveRepoPath)
        }
        const before = viewedBefore.details

        const fieldPatch: UpdateIssueInput = {}
        if (hasTitle) fieldPatch.title = nextTitle
        if (hasBody) fieldPatch.body = nextBody
        if (hasAssignees) fieldPatch.assignees = nextAssignees

        let updated: IssueDetails = before
        if (resolved.provider === 'jira') {
          const targetKey = before.key || normalizedJiraKey!
          if (Object.keys(fieldPatch).length > 0) {
            updated = await options.jira!.updateWorkItem(targetKey, fieldPatch)
          }
        } else {
          if (Object.keys(fieldPatch).length > 0) {
            updated = await options[resolved.provider]!.updateIssue(repoPath!, issueNum!, fieldPatch)
          }
          if (hasState) {
            if (resolved.provider === 'github') {
              updated = await options.github!.setIssueState(repoPath!, issueNum!, nextState!)
            } else if (resolved.provider === 'gitlab') {
              updated = await options.gitlab!.setIssueState(repoPath!, issueNum!, nextState === 'open' ? 'opened' : 'closed')
            }
          }
        }

        const changes: { field: 'title' | 'body' | 'state' | 'assignees'; before: string; after: string }[] = []
        if (hasTitle) {
          changes.push({
            field: 'title',
            before: truncateAuditValue(before.title, MAX_AUDIT_VALUE_CHARS),
            after: truncateAuditValue(updated.title, MAX_AUDIT_VALUE_CHARS),
          })
        }
        if (hasBody) {
          changes.push({
            field: 'body',
            before: truncateAuditValue(before.body, MAX_AUDIT_VALUE_CHARS),
            after: truncateAuditValue(updated.body, MAX_AUDIT_VALUE_CHARS),
          })
        }
        if (hasState) {
          changes.push({
            field: 'state',
            before: truncateAuditValue(before.state, MAX_AUDIT_VALUE_CHARS),
            after: truncateAuditValue(updated.state, MAX_AUDIT_VALUE_CHARS),
          })
        }
        if (hasAssignees) {
          changes.push({
            field: 'assignees',
            before: truncateAuditValue(formatAssigneesForAudit(before.assignees), MAX_AUDIT_VALUE_CHARS),
            after: truncateAuditValue(formatAssigneesForAudit(updated.assignees), MAX_AUDIT_VALUE_CHARS),
          })
        }

        const changedFields = changes.map((c) => c.field)
        const ref = formatIssueRef(updated)
        const changeSummary = changes.map((c) => `${c.field}: ${JSON.stringify(c.before)} -> ${JSON.stringify(c.after)}`).join('; ')
        const activityDetail = `${ref} [${changedFields.join(', ')}] ${changeSummary}`

        return {
          text: `Updated ${resolved.provider} issue ${ref} (${changedFields.join(', ')}): ${updated.title}${updated.url ? `\n${updated.url}` : ''}`,
          details: { provider: resolved.provider, repoPath: effectiveRepoPath, issue: updated, changedFields, changes },
          repoPath: effectiveRepoPath,
          activityDetail,
        }
      } catch (error) {
        const message = redact(error instanceof Error ? error.message : String(error))
        return errorResult(message, { provider: resolved.provider, repoPath: effectiveRepoPath }, effectiveRepoPath)
      }
    },
  }

  const transitionIssueTool: BotTool = {
    name: 'transition_issue',
    label: 'Transition issue',
    category: 'opengit-action',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Transition an Azure DevOps or Jira work item to an available workflow state',
    description:
      'Transition an Azure DevOps work item to a process workflow state or a Jira work item via an available workflow transition name. Pass a target state from view_issue’s Available states list (matched case-insensitively). Requires repoPath for Azure DevOps; Jira keys (e.g. "TEAM-7") auto-detect Jira without repoPath, while numeric Jira IDs require explicit provider: "jira". For GitHub or GitLab open/closed state changes, use update_issue with state: "open" or "closed".',
    parameters: {
      type: 'object',
      properties: {
        issue: {
          description: 'Work item number (e.g. 123 or "#123" for Azure DevOps) or Jira work item key/ID (e.g. "TEAM-7"). Numeric Jira IDs require explicit provider: "jira".',
          oneOf: [{ type: 'integer' }, { type: 'string' }],
        },
        repoPath: {
          type: 'string',
          description: 'Absolute path to the repository (required for Azure DevOps; optional/omitted for Jira).',
        },
        provider: {
          type: 'string',
          enum: [...OPENGIT_TRANSITION_ISSUE_PROVIDERS],
          description: 'Optional explicit provider ("azure" or "jira"). Auto-detected from Jira key or repository remote when omitted.',
        },
        state: {
          type: 'string',
          description: 'Target workflow state name (Azure DevOps) or transition name (Jira) from view_issue.',
        },
      },
      required: ['issue', 'state'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('transition_issue', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const rawIssue = params.issue
      if (rawIssue === undefined || rawIssue === null || String(rawIssue).trim() === '') {
        return errorResult('Provide an issue number or Jira key.')
      }

      if (typeof params.state !== 'string' || !params.state.trim()) {
        return errorResult('Provide a non-empty target workflow state (check view_issue for available states).')
      }
      const requestedState = params.state.trim()

      const repoPath = stringParam(params.repoPath)
      const providerResult = parseIssueProvider(params.provider)
      if (!providerResult.ok) return errorResult(providerResult.error, {}, repoPath ?? null)

      if (providerResult.provider === 'github' || providerResult.provider === 'gitlab') {
        const providerLabel = providerResult.provider === 'github' ? 'GitHub' : 'GitLab'
        return errorResult(
          `Workflow state transitions via transition_issue are only supported for Azure DevOps and Jira. For ${providerLabel}, use update_issue with state: "open" or "closed".`,
          { provider: providerResult.provider, repoPath: repoPath ?? null },
          repoPath ?? null,
        )
      }

      const resolved = await resolveIssueProvider(options, {
        explicitProvider: providerResult.provider,
        repoPath,
        issueKeyOrNumber: typeof rawIssue === 'number' || typeof rawIssue === 'string' ? rawIssue : String(rawIssue),
        mode: 'issue',
      })
      if (ctx.signal?.aborted) return abortedResult()
      if (!resolved.ok) return errorResult(resolved.error, {}, repoPath ?? null)

      if (resolved.provider === 'github' || resolved.provider === 'gitlab') {
        const providerLabel = resolved.provider === 'github' ? 'GitHub' : 'GitLab'
        return errorResult(
          `Workflow state transitions via transition_issue are only supported for Azure DevOps and Jira. For ${providerLabel}, use update_issue with state: "open" or "closed".`,
          { provider: resolved.provider, repoPath: repoPath ?? null },
          repoPath ?? null,
        )
      }

      const effectiveRepoPath = resolved.provider === 'jira' ? null : (repoPath ?? null)
      let normalizedJiraKey: string | null = null
      let issueNum: number | null = null

      if (resolved.provider === 'jira') {
        normalizedJiraKey = normalizeJiraIssueRef(rawIssue)
        if (!normalizedJiraKey) {
          return errorResult(
            `Provide a valid Jira issue key (e.g. TEAM-7) or positive numeric Jira issue ID (got "${String(rawIssue).trim()}").`,
            { provider: 'jira', repoPath: null },
            null,
          )
        }
      } else {
        issueNum = parsePositiveInt(rawIssue)
        if (issueNum === null) {
          return errorResult(
            `Provide a valid positive numeric issue number (got "${String(rawIssue)}").`,
            { provider: 'azure', repoPath: effectiveRepoPath },
            effectiveRepoPath,
          )
        }
        if (!repoPath) {
          return errorResult(
            `Provide repoPath for azure issue #${issueNum}.`,
            { provider: 'azure', repoPath: null },
            null,
          )
        }
      }

      try {
        const viewedBefore = await viewIssueWithProvider(
          options,
          resolved.provider,
          resolved.provider === 'jira' ? undefined : repoPath,
          resolved.provider === 'jira' ? normalizedJiraKey! : issueNum!,
        )
        if (ctx.signal?.aborted) return abortedResult()
        if (!viewedBefore.ok) {
          return errorResult(viewedBefore.error, { provider: resolved.provider, repoPath: effectiveRepoPath }, effectiveRepoPath)
        }
        const before = viewedBefore.details
        const availableStates = (before.states ?? []).map((s) => s.trim()).filter(Boolean)
        if (availableStates.length === 0) {
          const guidance =
            resolved.provider === 'jira'
              ? `No available workflow transitions were returned for Jira issue ${viewedBefore.ref}. Sign in to Jira with a token in Preferences › Jira (acli does not list transitions) or check view_issue.`
              : `No available workflow states were returned for Azure DevOps issue ${viewedBefore.ref}. Check the work item in view_issue or verify your Azure DevOps connection.`
          return errorResult(
            guidance,
            { provider: resolved.provider, repoPath: effectiveRepoPath, issue: before, availableStates: [] },
            effectiveRepoPath,
          )
        }

        const requestedLower = requestedState.toLowerCase()
        const matchedState =
          availableStates.find((candidate) => candidate === requestedState) ??
          availableStates.find((candidate) => candidate.toLowerCase() === requestedLower)
        if (!matchedState) {
          return errorResult(
            `State "${requestedState}" is not available for ${resolved.provider} issue ${viewedBefore.ref}. Available states: ${availableStates.join(', ')}.`,
            { provider: resolved.provider, repoPath: effectiveRepoPath, issue: before, availableStates },
            effectiveRepoPath,
          )
        }

        const updated =
          resolved.provider === 'azure'
            ? await options.azure!.moveWorkItem(repoPath!, issueNum!, matchedState)
            : await options.jira!.transitionWorkItem(before.key || normalizedJiraKey!, matchedState)

        const fromState = before.statusName?.trim() || before.state
        const toState = updated.statusName?.trim() || matchedState || updated.state
        const remainingStates = updated.states ?? []
        const ref = formatIssueRef(updated)
        const auditFrom = truncateAuditValue(fromState, MAX_AUDIT_VALUE_CHARS)
        const auditTo = truncateAuditValue(toState, MAX_AUDIT_VALUE_CHARS)
        const activityDetail = `${ref} (${resolved.provider}): ${auditFrom} -> ${auditTo}`

        const lines = [
          `Transitioned ${resolved.provider} issue ${ref} (${fromState} -> ${toState}): ${updated.title}`,
        ]
        if (remainingStates.length > 0) {
          lines.push(`Available states: ${remainingStates.join(', ')}`)
        }
        if (updated.url) {
          lines.push(updated.url)
        }

        return {
          text: lines.join('\n'),
          details: {
            provider: resolved.provider,
            repoPath: effectiveRepoPath,
            issue: updated,
            fromState,
            toState,
            transition: matchedState,
            states: remainingStates,
          },
          repoPath: effectiveRepoPath,
          activityDetail,
        }
      } catch (error) {
        const message = redact(error instanceof Error ? error.message : String(error))
        return errorResult(message, { provider: resolved.provider, repoPath: effectiveRepoPath }, effectiveRepoPath)
      }
    },
  }

  const deleteIssueTool: BotTool = {
    name: 'delete_issue',
    label: 'Delete issue',
    category: 'opengit-action',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Permanently delete an issue or work item (Azure moves to recycle bin); use update_issue to close instead',
    description:
      'Permanently delete an issue or work item on GitHub, GitLab, Azure DevOps, or Jira. Deletion is destructive and irreversible (except Azure DevOps, which moves work items to the recycle bin). To close or reopen an issue instead of deleting it, use update_issue. Requires repoPath for GitHub, GitLab, and Azure DevOps; Jira keys (e.g. "TEAM-7") auto-detect Jira without repoPath, while numeric Jira IDs require explicit provider: "jira". Jira’s deleteSubtasks option defaults to false and is rejected for non-Jira providers.',
    parameters: {
      type: 'object',
      properties: {
        issue: {
          description: 'Issue number (e.g. 7 or "#7") or Jira work item key (e.g. "TEAM-7"). Numeric Jira IDs require explicit provider: "jira".',
          oneOf: [{ type: 'integer' }, { type: 'string' }],
        },
        repoPath: {
          type: 'string',
          description: 'Absolute path to the repository (required for GitHub, GitLab, and Azure DevOps; optional/omitted for Jira).',
        },
        provider: {
          type: 'string',
          enum: [...OPENGIT_ISSUE_PROVIDERS],
          description: 'Optional explicit forge provider (github, gitlab, azure, or jira). Auto-detected from Jira key or repository remote when omitted.',
        },
        deleteSubtasks: {
          type: 'boolean',
          description: 'Jira only: also delete subtasks of this work item (default false; rejected for non-Jira providers).',
        },
      },
      required: ['issue'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('delete_issue', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const rawIssue = params.issue
      if (rawIssue === undefined || rawIssue === null || String(rawIssue).trim() === '') {
        return errorResult('Provide an issue number or Jira key.')
      }

      const hasDeleteSubtasks = 'deleteSubtasks' in params && params.deleteSubtasks !== undefined
      if (hasDeleteSubtasks && typeof params.deleteSubtasks !== 'boolean') {
        return errorResult('deleteSubtasks must be a boolean.')
      }
      const deleteSubtasks = params.deleteSubtasks === true

      const repoPath = stringParam(params.repoPath)
      const providerResult = parseIssueProvider(params.provider)
      if (!providerResult.ok) return errorResult(providerResult.error, {}, repoPath ?? null)

      const resolved = await resolveIssueProvider(options, {
        explicitProvider: providerResult.provider,
        repoPath,
        issueKeyOrNumber: typeof rawIssue === 'number' || typeof rawIssue === 'string' ? rawIssue : String(rawIssue),
        mode: 'issue',
      })
      if (ctx.signal?.aborted) return abortedResult()
      if (!resolved.ok) return errorResult(resolved.error, {}, repoPath ?? null)

      if (hasDeleteSubtasks && resolved.provider !== 'jira') {
        return errorResult(
          'The deleteSubtasks option is only supported for Jira work items.',
          { provider: resolved.provider, repoPath: repoPath ?? null },
          repoPath ?? null,
        )
      }

      try {
        let snapshot: IssueDetails
        if (resolved.provider === 'jira') {
          const rawKey = String(rawIssue).trim()
          const normalizedKey = normalizeJiraIssueRef(rawIssue)
          if (!normalizedKey) {
            return errorResult(
              `Provide a valid Jira issue key (e.g. TEAM-7) or positive numeric Jira issue ID (got "${rawKey}").`,
              { provider: 'jira', repoPath: null },
              null,
            )
          }
          const current = await viewIssueWithProvider(options, 'jira', undefined, normalizedKey)
          if (ctx.signal?.aborted) return abortedResult()
          if (!current.ok) return errorResult(current.error, { provider: 'jira', repoPath: null }, null)
          const deleted = await options.jira!.deleteIssue(
            current.details.key || normalizedKey,
            hasDeleteSubtasks ? { deleteSubtasks } : undefined,
          )
          snapshot = deleted ?? current.details
        } else {
          const num = parsePositiveInt(rawIssue)
          if (num === null) {
            return errorResult(
              `Provide a valid positive numeric issue number (got "${String(rawIssue)}").`,
              { provider: resolved.provider, repoPath: repoPath ?? null },
              repoPath ?? null,
            )
          }
          if (!repoPath) {
            return errorResult(
              `Provide repoPath for ${resolved.provider} issue #${num}.`,
              { provider: resolved.provider, repoPath: null },
              null,
            )
          }
          const current = await viewIssueWithProvider(options, resolved.provider, repoPath, num)
          if (ctx.signal?.aborted) return abortedResult()
          if (!current.ok) return errorResult(current.error, { provider: resolved.provider, repoPath }, repoPath)
          const deleted = await options[resolved.provider]!.deleteIssue(repoPath, num)
          snapshot = deleted ?? current.details
        }

        const ref = formatIssueRef(snapshot)
        const effectiveRepoPath = resolved.provider === 'jira' ? null : (repoPath ?? null)
        return {
          text: `Deleted ${resolved.provider} issue ${ref}: ${snapshot.title}${snapshot.url ? `\n${snapshot.url}` : ''}`,
          details: {
            deleted: true,
            provider: resolved.provider,
            repoPath: effectiveRepoPath,
            issue: snapshot,
          },
          repoPath: effectiveRepoPath,
          activityDetail: `${ref} (${resolved.provider}): ${truncateAuditValue(snapshot.title)}`,
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const effectiveRepoPath = resolved.provider === 'jira' ? null : (repoPath ?? null)
        return errorResult(message, { provider: resolved.provider, repoPath: effectiveRepoPath }, effectiveRepoPath)
      }
    },
  }

  const createPullRequestTool: BotTool = {
    name: 'create_pull_request',
    label: 'Create pull request',
    category: 'opengit-action',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Create a GitHub pull request from a head branch into a base branch',
    description:
      'Create a new GitHub pull request from head into base with an optional body, draft flag, reviewers, assignees, and labels.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the GitHub repository.' },
        title: { type: 'string', description: 'Pull request title (required, non-empty).' },
        head: { type: 'string', description: 'Head branch or ref containing changes (e.g. "feat/login" or "owner:branch").' },
        base: { type: 'string', description: 'Base branch to merge into (e.g. "main").' },
        body: { type: 'string', description: 'Optional pull request description (defaults to empty string).' },
        draft: { type: 'boolean', description: 'Create as a draft pull request (default false).' },
        reviewers: { type: 'array', items: { type: 'string' }, description: 'Optional GitHub logins asked to review.' },
        assignees: { type: 'array', items: { type: 'string' }, description: 'Optional GitHub logins assigned to the pull request.' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Optional labels to apply to the pull request.' },
      },
      required: ['repoPath', 'title', 'head', 'base'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const draft = params.draft === true ? '[draft]' : ''
      const title = stringParam(params.title) ?? ''
      const head = stringParam(params.head)
      const base = stringParam(params.base)
      const branches = head && base ? `(${head} -> ${base})` : ''
      return [draft, title, branches].filter(Boolean).join(' ')
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      const title = stringParam(params.title)
      const head = stringParam(params.head)
      const base = stringParam(params.base)
      if (!repoPath) return errorResult('Provide repoPath.')
      if (!title) return errorResult('Provide a non-empty pull request title.', { repoPath }, repoPath)
      if (!head) return errorResult('Provide a non-empty head branch or ref.', { repoPath }, repoPath)
      if (!base) return errorResult('Provide a non-empty base branch or ref.', { repoPath }, repoPath)

      if ('body' in params && params.body !== undefined && typeof params.body !== 'string') {
        return errorResult('Pull request body must be a string.', { repoPath }, repoPath)
      }
      const body = typeof params.body === 'string' ? params.body : ''

      if ('draft' in params && params.draft !== undefined && typeof params.draft !== 'boolean') {
        return errorResult('draft must be a boolean.', { repoPath }, repoPath)
      }
      const draft = params.draft === true

      const reviewersResult = parseOptionalStringArray(params, 'reviewers')
      if (!reviewersResult.ok) return errorResult(reviewersResult.error, { repoPath }, repoPath)
      const assigneesResult = parseOptionalStringArray(params, 'assignees')
      if (!assigneesResult.ok) return errorResult(assigneesResult.error, { repoPath }, repoPath)
      const labelsResult = parseOptionalStringArray(params, 'labels')
      if (!labelsResult.ok) return errorResult(labelsResult.error, { repoPath }, repoPath)

      try {
        const connected = await requireGitHubConnection(options, repoPath, ctx.signal)
        if (!connected.ok) return connected.result

        const input: CreatePullRequestInput = {
          title,
          head,
          base,
          body,
          draft,
          ...(reviewersResult.value?.length ? { reviewers: reviewersResult.value } : {}),
          ...(assigneesResult.value?.length ? { assignees: assigneesResult.value } : {}),
          ...(labelsResult.value?.length ? { labels: labelsResult.value } : {}),
        }
        const created = await options.github!.createPullRequest(repoPath, input)
        if (ctx.signal?.aborted) return abortedResult()

        const stateLabel = created.draft ? `${created.state}, draft` : created.state
        return {
          text: `Created GitHub PR #${created.number} [${stateLabel}]: ${created.title} (${created.head.ref} -> ${created.base.ref})${created.url ? `\n${created.url}` : ''}`,
          details: { repoPath, pullRequest: created },
          repoPath,
          activityDetail: `PR #${created.number}: ${truncateAuditValue(created.title)}`,
        }
      } catch (error) {
        if (ctx.signal?.aborted) return abortedResult()
        return errorResult(error instanceof Error ? error.message : String(error), { repoPath }, repoPath)
      }
    },
  }

  const commentOnPullRequestTool: BotTool = {
    name: 'comment_on_pull_request',
    label: 'Comment on pull request',
    category: 'opengit-action',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Post a conversation comment on a GitHub pull request',
    description: 'Post a conversation comment on a GitHub pull request and return the updated pull request state and summary.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the GitHub repository.' },
        number: { type: 'integer', description: 'Pull request number.', minimum: 1 },
        body: { type: 'string', description: 'Comment text to post (required, non-empty).' },
      },
      required: ['repoPath', 'number', 'body'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const num = parsePositiveInt(params.number)
      const body = (stringParam(params.body) ?? '').replace(/\s+/g, ' ')
      const snippet = body.length > 80 ? `${body.slice(0, 79).trimEnd()}…` : body
      return num !== null ? `PR #${num}${snippet ? `: ${snippet}` : ''}` : snippet
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      const number = parsePositiveInt(params.number)
      const body = stringParam(params.body)
      if (!repoPath) return errorResult('Provide repoPath.')
      if (number === null) return errorResult('Provide a valid positive pull request number.', { repoPath }, repoPath)
      if (!body) return errorResult('Provide a non-empty comment body.', { repoPath }, repoPath)

      try {
        const connected = await requireGitHubConnection(options, repoPath, ctx.signal)
        if (!connected.ok) return connected.result

        const updated = await options.github!.commentOnPullRequest(repoPath, number, body)
        if (ctx.signal?.aborted) return abortedResult()

        const stateLabel = updated.draft ? `${updated.state}, draft` : updated.state
        return {
          text: `Commented on GitHub PR #${updated.number} [${stateLabel}]: ${updated.title} (${updated.comments.length} ${updated.comments.length === 1 ? 'comment' : 'comments'})${updated.url ? `\n${updated.url}` : ''}`,
          details: { repoPath, number: updated.number, pullRequest: updated },
          repoPath,
          activityDetail: `PR #${updated.number}: ${truncateAuditValue(updated.title)}`,
        }
      } catch (error) {
        if (ctx.signal?.aborted) return abortedResult()
        return errorResult(error instanceof Error ? error.message : String(error), { repoPath }, repoPath)
      }
    },
  }

  const reviewPullRequestTool: BotTool = {
    name: 'review_pull_request',
    label: 'Review pull request',
    category: 'opengit-action',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Submit a GitHub pull request review (APPROVE, REQUEST_CHANGES, or COMMENT)',
    description:
      'Submit a formal GitHub pull request review (APPROVE, REQUEST_CHANGES, or COMMENT) — a submitted GitHub review rather than a general conversation comment (use comment_on_pull_request for conversation comments). A non-empty body is required for REQUEST_CHANGES and COMMENT, and optional for APPROVE.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the GitHub repository.' },
        number: { type: 'integer', description: 'Pull request number.', minimum: 1 },
        event: {
          type: 'string',
          enum: ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'],
          description: 'Review event: APPROVE, REQUEST_CHANGES, or COMMENT.',
        },
        body: {
          type: 'string',
          description: 'Review body text (required non-empty for REQUEST_CHANGES and COMMENT; optional for APPROVE).',
        },
      },
      required: ['repoPath', 'number', 'event'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const num = parsePositiveInt(params.number)
      const event = stringParam(params.event)?.toUpperCase()
      return [num !== null ? `PR #${num}` : '', event ? `[${event}]` : ''].filter(Boolean).join(' ')
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      const number = parsePositiveInt(params.number)
      if (!repoPath) return errorResult('Provide repoPath.')
      if (number === null) return errorResult('Provide a valid positive pull request number.', { repoPath }, repoPath)

      const rawEvent = typeof params.event === 'string' ? params.event.trim().toUpperCase() : ''
      if (rawEvent !== 'APPROVE' && rawEvent !== 'REQUEST_CHANGES' && rawEvent !== 'COMMENT') {
        return errorResult(
          `Invalid review event "${String(params.event ?? '')}". Expected APPROVE, REQUEST_CHANGES, or COMMENT.`,
          { repoPath },
          repoPath,
        )
      }
      const event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT' = rawEvent

      if ('body' in params && params.body !== undefined && typeof params.body !== 'string') {
        return errorResult('Review body must be a string.', { repoPath }, repoPath)
      }
      const body = typeof params.body === 'string' ? params.body.trim() : ''
      if (event !== 'APPROVE' && !body) {
        return errorResult(`A non-empty body is required when submitting a ${event} review.`, { repoPath }, repoPath)
      }

      try {
        const connected = await requireGitHubConnection(options, repoPath, ctx.signal)
        if (!connected.ok) return connected.result

        const updated = await options.github!.reviewPullRequest(repoPath, number, { event, body })
        if (ctx.signal?.aborted) return abortedResult()

        const stateLabel = updated.draft ? `${updated.state}, draft` : updated.state
        const reviewDecision = updated.reviewDecision ? ` | review: ${updated.reviewDecision}` : ''
        return {
          text: `Submitted ${event} review on GitHub PR #${updated.number} [${stateLabel}${reviewDecision}]: ${updated.title}${updated.url ? `\n${updated.url}` : ''}`,
          details: { repoPath, number: updated.number, event, pullRequest: updated },
          repoPath,
          activityDetail: `PR #${updated.number} (${event})`,
        }
      } catch (error) {
        if (ctx.signal?.aborted) return abortedResult()
        return errorResult(error instanceof Error ? error.message : String(error), { repoPath }, repoPath)
      }
    },
  }

  const setPullRequestStateTool: BotTool = {
    name: 'set_pull_request_state',
    label: 'Set pull request state',
    category: 'opengit-action',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Close an open GitHub pull request or reopen a closed one',
    description:
      'Close an open GitHub pull request or reopen a closed pull request (state: "open" or "closed"). Does not merge pull requests and cannot reopen merged pull requests.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the GitHub repository.' },
        number: { type: 'integer', description: 'Pull request number.', minimum: 1 },
        state: {
          type: 'string',
          enum: ['open', 'closed'],
          description: 'Target pull request state: "open" or "closed".',
        },
      },
      required: ['repoPath', 'number', 'state'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const num = parsePositiveInt(params.number)
      const state = stringParam(params.state)?.toLowerCase()
      return [num !== null ? `PR #${num}` : '', state ? `-> ${state}` : ''].filter(Boolean).join(' ')
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      const number = parsePositiveInt(params.number)
      if (!repoPath) return errorResult('Provide repoPath.')
      if (number === null) return errorResult('Provide a valid positive pull request number.', { repoPath }, repoPath)

      const rawState = typeof params.state === 'string' ? params.state.trim().toLowerCase() : ''
      if (rawState !== 'open' && rawState !== 'closed') {
        return errorResult(
          `Invalid pull request state "${String(params.state ?? '')}". Expected "open" or "closed".`,
          { repoPath },
          repoPath,
        )
      }
      const state: 'open' | 'closed' = rawState

      try {
        const connected = await requireGitHubConnection(options, repoPath, ctx.signal)
        if (!connected.ok) return connected.result

        const updated = await options.github!.setPullRequestState(repoPath, number, state)
        if (ctx.signal?.aborted) return abortedResult()

        const verb = state === 'closed' ? 'Closed' : 'Reopened'
        const stateLabel = updated.draft ? `${updated.state}, draft` : updated.state
        return {
          text: `${verb} GitHub PR #${updated.number} [${stateLabel}]: ${updated.title}${updated.url ? `\n${updated.url}` : ''}`,
          details: { repoPath, number: updated.number, state: updated.state, pullRequest: updated },
          repoPath,
          activityDetail: `PR #${updated.number} -> ${updated.state}`,
        }
      } catch (error) {
        if (ctx.signal?.aborted) return abortedResult()
        return errorResult(error instanceof Error ? error.message : String(error), { repoPath }, repoPath)
      }
    },
  }

  const markPullRequestReadyForReviewTool: BotTool = {
    name: 'mark_pull_request_ready_for_review',
    label: 'Mark pull request ready for review',
    category: 'opengit-action',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Mark an open draft GitHub pull request as ready for review',
    description:
      'Mark an open draft GitHub pull request as ready for review (idempotent for already-ready open pull requests; rejects closed or merged pull requests). Converting a ready pull request back to draft is not supported.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the GitHub repository.' },
        number: { type: 'integer', description: 'Pull request number.', minimum: 1 },
      },
      required: ['repoPath', 'number'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const num = parsePositiveInt(params.number)
      return num !== null ? `PR #${num}` : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      const number = parsePositiveInt(params.number)
      if (!repoPath) return errorResult('Provide repoPath.')
      if (number === null) return errorResult('Provide a valid positive pull request number.', { repoPath }, repoPath)

      try {
        const connected = await requireGitHubConnection(options, repoPath, ctx.signal)
        if (!connected.ok) return connected.result

        const updated = await options.github!.markPullRequestReadyForReview(repoPath, number)
        if (ctx.signal?.aborted) return abortedResult()

        const ready = updated.state === 'open' && !updated.draft
        const stateLabel = updated.draft ? `${updated.state}, draft` : `${updated.state}, ready for review`
        return {
          text: `GitHub PR #${updated.number} is ${ready ? 'ready for review' : 'still a draft'} [${stateLabel}]: ${updated.title}${updated.url ? `\n${updated.url}` : ''}`,
          details: { repoPath, number: updated.number, ready, pullRequest: updated },
          repoPath,
          activityDetail: `PR #${updated.number} (${ready ? 'ready for review' : 'draft'})`,
        }
      } catch (error) {
        if (ctx.signal?.aborted) return abortedResult()
        return errorResult(error instanceof Error ? error.message : String(error), { repoPath }, repoPath)
      }
    },
  }

  const mergePullRequestTool: BotTool = {
    name: 'merge_pull_request',
    label: 'Merge pull request',
    category: 'opengit-action',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Merge a GitHub pull request',
    description: 'Merge a GitHub pull request using merge, squash, or rebase.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the GitHub repository.' },
        number: { type: 'integer', description: 'Pull request number.', minimum: 1 },
        method: { type: 'string', enum: ['merge', 'squash', 'rebase'], description: 'Optional merge method (defaults to repository preference or first allowed method).' },
      },
      required: ['repoPath', 'number'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const num = parsePositiveInt(params.number)
      const method = stringParam(params.method)
      return [num !== null ? `PR #${num}` : '', method ? `(${method})` : ''].filter(Boolean).join(' ')
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      const number = parsePositiveInt(params.number)
      const rawMethod = stringParam(params.method)?.toLowerCase()
      if (!repoPath) return errorResult('Provide repoPath.')
      if (number === null) return errorResult('Provide a valid positive pull request number.')
      let explicitMethod: MergeMethod | undefined
      if (rawMethod !== undefined) {
        if (rawMethod === 'merge' || rawMethod === 'squash' || rawMethod === 'rebase') {
          explicitMethod = rawMethod
        } else {
          return errorResult(`Invalid merge method "${rawMethod}". Expected merge, squash, or rebase.`)
        }
      }
      if (!options.github) return errorResult('GitHub integration is not available.')
      const conn = await options.github.connection(repoPath)
      if (!conn.ready) return errorResult(conn.reason || `GitHub is not connected for ${repoPath}.`)

      let method: MergeMethod
      if (explicitMethod) {
        method = explicitMethod
      } else {
        const [pr, settings] = await Promise.all([
          options.github.viewPullRequest(repoPath, number),
          options.app.getSettings().catch(() => null),
        ])
        const preferred = settings?.pullRequestMergeMethod
        method =
          preferred && pr.mergeMethods.includes(preferred)
            ? preferred
            : (pr.mergeMethods[0] ?? 'merge')
      }

      const merged = await options.github.mergePullRequest(repoPath, number, { method })
      return {
        text: `Merged PR #${merged.number} (${method}): ${merged.title} [state: ${merged.state}]`,
        details: { repoPath, number: merged.number, method, pullRequest: merged },
        repoPath,
        activityDetail: `PR #${merged.number} (${method})`,
      }
    },
  }

  const gitStageTool: BotTool = {
    name: 'git_stage',
    label: 'Git stage',
    category: 'opengit-action',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Stage specific files or all changes in a Git repository',
    description: 'Stage specific repository-relative paths or all changes in a repository.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the Git repository.' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Repository-relative paths to stage.' },
        all: { type: 'boolean', description: 'Stage all changes instead of specific paths.' },
        includeUntracked: { type: 'boolean', description: 'Include untracked files when all is true (default true).' },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      if (params.all === true) return 'all changes'
      const paths = stringArrayParam(params.paths)
      return paths?.length ? paths.join(', ') : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      if (!repoPath) return errorResult('Provide repoPath.')
      const stageAll = params.all === true
      const paths = stringArrayParam(params.paths) ?? []

      if (!stageAll && paths.length === 0) {
        return errorResult('Provide non-empty paths or set all: true.')
      }

      if (stageAll) {
        await options.git.stageAll(repoPath, { includeUntracked: params.includeUntracked !== false })
      } else {
        await options.git.stage(repoPath, paths)
      }

      const status = await options.git.status(repoPath)
      const detail = stageAll ? 'all changes' : paths.join(', ')
      return {
        text: `Staged ${detail} in ${repoPath}. Staged files: ${status.stagedCount}.`,
        details: { repoPath, stagedCount: status.stagedCount, all: stageAll, paths: stageAll ? undefined : paths },
        repoPath,
        activityDetail: detail,
      }
    },
  }

  const gitCommitTool: BotTool = {
    name: 'git_commit',
    label: 'Git commit',
    category: 'opengit-action',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Commit staged changes under the active profile’s git identity',
    description:
      'Commit staged changes in a repository using the active profile’s configured git identity (GIT_CONFIG_GLOBAL).',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the Git repository.' },
        message: { type: 'string', description: 'Commit message.' },
        amend: { type: 'boolean', description: 'Amend the previous commit (default false).' },
        allowEmpty: { type: 'boolean', description: 'Allow creating an empty commit (default false).' },
      },
      required: ['repoPath', 'message'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const msg = stringParam(params.message)?.split('\n')[0] ?? ''
      return msg.length > 80 ? `${msg.slice(0, 79).trimEnd()}…` : msg
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      const message = stringParam(params.message)
      if (!repoPath) return errorResult('Provide repoPath.')
      if (!message) return errorResult('Provide a non-empty commit message.')

      // Intentionally omit `author` so git uses the active profile's GIT_CONFIG_GLOBAL
      // (with normal repository-local config precedence).
      const sha = await options.git.commitChanges(repoPath, {
        message,
        amend: params.amend === true,
        allowEmpty: params.allowEmpty === true,
      })
      const created = await options.git.commit(repoPath, sha)
      const shortSha = sha.slice(0, 7)
      const subject = created?.summary ?? message.split('\n')[0]
      const authorText = created ? `${created.author.name} <${created.author.email}>` : `${ctx.profileIdentity.authorName} <${ctx.profileIdentity.email}>`

      return {
        text: `Committed ${shortSha}: ${subject}\nAuthor: ${authorText}`,
        details: { repoPath, sha, commit: created },
        repoPath,
        activityDetail: `${shortSha} ${subject}`,
      }
    },
  }

  const openFileInEditorTool: BotTool = {
    name: 'open_file_in_editor',
    label: 'Open file in editor',
    category: 'opengit-action',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Open a repository or a file inside it in the configured editor',
    description: 'Open a repository folder or a file contained within it in the user’s configured editor (or OS default).',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Absolute path to the Git repository.' },
        filePath: { type: 'string', description: 'Optional repository-relative file path to open.' },
        editorId: { type: 'string', description: 'Optional editor ID override; defaults to the configured editor in Preferences.' },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      return stringParam(params.filePath) ?? stringParam(params.repoPath) ?? ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      const filePath = stringParam(params.filePath)
      const explicitEditorId = stringParam(params.editorId)
      if (!repoPath) return errorResult('Provide repoPath.')

      const info = await options.repos.inspect(repoPath).catch(() => null)
      const repoRoot = info?.path ?? (await options.repos.resolve(repoPath).catch(() => null))
      if (!repoRoot) return errorResult(`Not a git repository: ${repoPath}`)

      if (filePath) {
        if (filePath.includes('\0')) return errorResult('File path contains a NUL byte.')
        const realRoot = canonicalizeExistingOrAncestor(repoRoot)
        const target = path.resolve(repoRoot, filePath)
        const realTarget = canonicalizeExistingOrAncestor(target)
        if (!isInsideRoot(realTarget, realRoot)) {
          return errorResult(`Refusing to open path outside repository "${repoRoot}": ${filePath}`)
        }
        if (!existsSync(target)) {
          return errorResult(`File not found in repository: ${filePath}`)
        }
      }

      const editorId = explicitEditorId ?? ((await options.app.getSettings().catch(() => null))?.editor || undefined)
      await options.app.openInEditor(repoRoot, filePath, editorId)
      const detail = filePath ?? repoRoot
      return {
        text: filePath
          ? `Opened ${filePath} in editor${editorId ? ` (${editorId})` : ''}.`
          : `Opened ${repoRoot} in editor${editorId ? ` (${editorId})` : ''}.`,
        details: { repoPath: repoRoot, filePath: filePath ?? null, editorId: editorId ?? null },
        repoPath: repoRoot,
        activityDetail: detail,
      }
    },
  }

  return [
    createIssueTool,
    commentOnIssueTool,
    labelIssueTool,
    updateIssueTool,
    transitionIssueTool,
    deleteIssueTool,
    createPullRequestTool,
    commentOnPullRequestTool,
    reviewPullRequestTool,
    setPullRequestStateTool,
    markPullRequestReadyForReviewTool,
    mergePullRequestTool,
    gitStageTool,
    gitCommitTool,
    openFileInEditorTool,
  ]
}

/** Build all OpenGit read and action tools. */
export function createOpenGitBotTools(options: CreateOpenGitBotToolsOptions): BotTool[] {
  return [...createOpenGitReadBotTools(options), ...createOpenGitActionBotTools(options)]
}

/** Register all OpenGit read and action tools into `registry`. */
export function registerOpenGitBotTools(
  registry: BotToolRegistry,
  options: CreateOpenGitBotToolsOptions,
): void {
  registry.registerAll(createOpenGitBotTools(options))
}
