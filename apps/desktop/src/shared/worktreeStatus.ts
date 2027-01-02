/**
 * Pure classification, badge, and attention helpers for worktrees.
 * Must stay free of Node and DOM APIs.
 */
import type { AgentActivity, CliAgentStartupState } from './agentStatus'
import type { CheckoutSummary } from './types'

export const DEFAULT_IGNORED_ARTIFACT_PATTERNS: readonly string[] = [
  '.venv/',
  'venv/',
  'node_modules/',
  '__pycache__/',
  'dist/',
  'target/',
]

export interface WorktreeFileCounts {
  trackedChanged: number
  untrackedChanged: number
  ignoredUntrackedCount: number
}

export type WorktreeBadgeKind = 'unpushed' | 'tracked' | 'untracked'

export interface WorktreeBadge {
  kind: WorktreeBadgeKind
  label: string
  count: number
  tip: string
}

/** Normalize persisted ignored-artifact patterns, falling back to defaults when unset or invalid. */
export function normalizeIgnoredArtifactPatterns(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...DEFAULT_IGNORED_ARTIFACT_PATTERNS]
  const result: string[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (!trimmed || trimmed.startsWith('#') || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

/** Parse newline-separated ignored-artifact patterns from a Preferences text area. */
export function parseIgnoredArtifactPatternsText(text: string): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function globToRegexSource(glob: string): string {
  let source = ''
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          source += '(?:.*/)?'
          i += 2
        } else {
          source += '.*'
          i += 1
        }
      } else {
        source += '[^/]*'
      }
    } else if (ch === '?') {
      source += '[^/]'
    } else {
      source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  return source
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '')
}

/** True when `filePath` matches a single gitignore-style artifact pattern. */
export function matchesArtifactPattern(filePath: string, pattern: string): boolean {
  const trimmed = pattern.trim()
  if (!trimmed || trimmed.startsWith('#')) return false

  let pat = trimmed.replace(/\\/g, '/')
  const anchored = pat.startsWith('/')
  if (anchored) {
    pat = pat.replace(/^\/+/, '')
  } else {
    pat = pat.replace(/^\.\//, '')
  }
  if (!pat) return false

  const normalizedFile = normalizePath(filePath)
  if (!normalizedFile) return false
  const segments = normalizedFile.split('/')

  if (pat.endsWith('/')) {
    const dir = pat.replace(/\/+$/, '')
    if (!dir) return false
    if (dir.includes('*') || dir.includes('?')) {
      const globSource = globToRegexSource(dir)
      if (!anchored && !dir.includes('/')) {
        const segmentRegex = new RegExp(`^${globSource}$`)
        return segments.some((segment) => segmentRegex.test(segment))
      }
      const prefix = anchored ? '^' : '^(?:.*/)?'
      const dirRegex = new RegExp(`${prefix}${globSource}(?:/|$)`)
      return dirRegex.test(normalizedFile)
    }
    if (!anchored && !dir.includes('/')) {
      return segments.includes(dir)
    }
    if (anchored) {
      return normalizedFile === dir || normalizedFile.startsWith(`${dir}/`)
    }
    return (
      normalizedFile === dir ||
      normalizedFile.startsWith(`${dir}/`) ||
      normalizedFile.includes(`/${dir}/`) ||
      normalizedFile.endsWith(`/${dir}`)
    )
  }

  if (pat.includes('*') || pat.includes('?')) {
    const globSource = globToRegexSource(pat)
    if (!anchored && !pat.includes('/')) {
      const segmentRegex = new RegExp(`^${globSource}$`)
      return segments.some((segment) => segmentRegex.test(segment))
    }
    const regex = new RegExp(anchored ? `^${globSource}$` : `^(?:.*/)?${globSource}$`)
    return regex.test(normalizedFile)
  }

  if (anchored) {
    return normalizedFile === pat || normalizedFile.startsWith(`${pat}/`)
  }
  if (!pat.includes('/')) {
    return segments.includes(pat)
  }
  return (
    normalizedFile === pat ||
    normalizedFile.startsWith(`${pat}/`) ||
    normalizedFile.includes(`/${pat}/`) ||
    normalizedFile.endsWith(`/${pat}`)
  )
}

/** True when `filePath` matches any configured ignored-artifact pattern. */
export function isIgnoredArtifactPath(filePath: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesArtifactPattern(filePath, pattern))
}

/** Split status files into tracked changes, visible untracked files, and ignored untracked artifacts. */
export function classifyWorktreeFiles(
  files: readonly { path: string; untracked: boolean }[],
  ignoredPatterns: readonly string[] = DEFAULT_IGNORED_ARTIFACT_PATTERNS,
): WorktreeFileCounts {
  let trackedChanged = 0
  let untrackedChanged = 0
  let ignoredUntrackedCount = 0

  for (const file of files) {
    if (!file.untracked) {
      trackedChanged++
    } else if (isIgnoredArtifactPath(file.path, ignoredPatterns)) {
      ignoredUntrackedCount++
    } else {
      untrackedChanged++
    }
  }

  return { trackedChanged, untrackedChanged, ignoredUntrackedCount }
}

/** Number of untracked files displayed for a checkout given the "Show ignored artifacts" toggle. */
export function visibleUntrackedCount(
  checkout: Pick<CheckoutSummary, 'untrackedChanged' | 'ignoredUntrackedCount'>,
  showIgnoredArtifacts: boolean,
): number {
  return showIgnoredArtifacts
    ? checkout.untrackedChanged + checkout.ignoredUntrackedCount
    : checkout.untrackedChanged
}

export type WorktreeStatusCheckout = Pick<
  CheckoutSummary,
  'trackedChanged' | 'untrackedChanged' | 'unpushed' | 'mergedIntoDefault'
> &
  Partial<Pick<CheckoutSummary, 'branch' | 'defaultBranch' | 'hasMergedCommits'>>

export type WorktreeGroup = 'attention' | 'running' | 'settled'

export interface WorktreeStatusContext {
  /** True when at least one live AI agent session or built-in agent chat is actively busy (no user action required). */
  hasRunningAgent?: boolean
  /** True when at least one live AI agent session or built-in agent chat needs user input (`waiting`, `ready`, or pending chat approval). */
  hasAttentionAgent?: boolean
  /** True when at least one open AI agent terminal session in this checkout stopped at `done` or `failed`. */
  hasStoppedAgent?: boolean
  /** True when a linked pull request / merge request for this checkout's branch is merged. */
  hasMergedPullRequest?: boolean
}

export interface AgentSessionStatusLike {
  exitCode: number | null
  agent?: { status?: { activity?: AgentActivity }; startupState?: CliAgentStartupState; pendingTurn?: boolean }
}

/**
 * True when an agent terminal session is actively busy with no user action
 * required: its shell has not exited and the agent is either hookless/starting
 * (`undefined`) or `working`.
 */
export function isRunningAgentSession(tab: AgentSessionStatusLike): boolean {
  if (!tab.agent || tab.exitCode !== null) return false
  const activity = tab.agent.status?.activity
  if (activity === 'waiting') return false
  // Pending work and unverified startup remain active even if a raw hook
  // carries a terminal activity before its SQLite transition is known.
  if (tab.agent.pendingTurn) return true
  const startupState = tab.agent.startupState
  if (startupState === 'starting' || startupState === 'booting' || startupState === 'unverified') return true
  if (activity === 'ended' || activity === 'done' || activity === 'failed') return false
  return activity === undefined || activity === 'working'
}

/**
 * True when an open agent terminal session needs user action to continue:
 * waiting on input/permission (`waiting`) or idle at its prompt (`ready`).
 */
export function isAttentionAgentSession(tab: AgentSessionStatusLike): boolean {
  if (!tab.agent || tab.exitCode !== null) return false
  const activity = tab.agent.status?.activity
  if (activity === 'waiting') return true
  const startupState = tab.agent.startupState
  if (tab.agent.pendingTurn) return false
  if (startupState === 'starting' || startupState === 'booting' || startupState === 'unverified') return false
  return activity === 'ready'
}

/**
 * True when an open agent terminal session has stopped at `done` or `failed`
 * while its shell remains open. Pending or unverified startup states are not stopped.
 */
export function isStoppedAgentSession(tab: AgentSessionStatusLike): boolean {
  if (!tab.agent || tab.exitCode !== null) return false
  if (tab.agent.pendingTurn) return false
  const startupState = tab.agent.startupState
  if (startupState === 'starting' || startupState === 'booting' || startupState === 'unverified') return false
  const activity = tab.agent.status?.activity
  return activity === 'done' || activity === 'failed'
}

/**
 * True when a non-default checkout actually has commits of its own that were merged
 * into the default branch (either detected in git history/reflogs or via a merged PR).
 */
export function isMergedIntoDefaultBranch(
  checkout: Pick<CheckoutSummary, 'mergedIntoDefault'> &
    Partial<Pick<CheckoutSummary, 'branch' | 'defaultBranch' | 'hasMergedCommits'>>,
  context: Pick<WorktreeStatusContext, 'hasMergedPullRequest'> = {},
): boolean {
  if (!checkout.mergedIntoDefault) return false
  if (!checkout.defaultBranch || checkout.branch === checkout.defaultBranch) return false
  return Boolean(checkout.hasMergedCommits || context.hasMergedPullRequest)
}

/**
 * True when a worktree needs user attention:
 * - an open agent needs user input (`waiting`, `ready`, or pending approval), or
 * - no agent is actively running and the worktree has uncommitted tracked changes,
 *   unpushed commits, non-ignored untracked files, a branch not fully merged into
 *   the repo's default branch, or an open stopped (`done`/`failed`) session on an
 *   unmerged checkout.
 */
export function needsAttention(
  checkout: WorktreeStatusCheckout,
  context: WorktreeStatusContext = {},
): boolean {
  if (context.hasAttentionAgent) return true
  if (context.hasRunningAgent) return false
  if (
    checkout.trackedChanged > 0 ||
    checkout.unpushed > 0 ||
    checkout.untrackedChanged > 0 ||
    !checkout.mergedIntoDefault
  ) {
    return true
  }
  return Boolean(context.hasStoppedAgent && !isMergedIntoDefaultBranch(checkout, context))
}

export interface RunningWorktreeAgents {
  /** Live terminal/workspace agent sessions running in this worktree. */
  agentSessions: number
  /** Built-in AI agent chat sessions currently running in this worktree. */
  agentChats: number
}

/** Warning message describing any running AI agent chats or workspace agent sessions that will be stopped on worktree removal. */
export function runningWorktreeAgentsWarning(counts: RunningWorktreeAgents): string {
  const { agentSessions, agentChats } = counts
  if (agentSessions <= 0 && agentChats <= 0) return ''
  if (agentSessions > 0 && agentChats <= 0) {
    if (agentSessions === 1) return 'An AI agent session is currently running in this worktree and will be closed.'
    return `${agentSessions} AI agent sessions are currently running in this worktree and will be closed.`
  }
  if (agentChats > 0 && agentSessions <= 0) {
    if (agentChats === 1) return 'An AI agent chat is currently running in this worktree and will be stopped and removed.'
    return `${agentChats} AI agent chats are currently running in this worktree and will be stopped and removed.`
  }
  const chats = agentChats === 1 ? '1 AI agent chat' : `${agentChats} AI agent chats`
  const sessions = agentSessions === 1 ? '1 AI agent session' : `${agentSessions} AI agent sessions`
  return `${chats} and ${sessions} are currently running in this worktree and will be stopped and removed.`
}

/** True when a branch name matches a worktree folder name directly or after normalizing path separators to `-`. */
export function branchMatchesWorktreeName(branchName: string, worktreeName: string): boolean {
  if (!branchName || !worktreeName) return false
  return branchName === worktreeName || branchName.replace(/[\\/]+/g, '-') === worktreeName
}

/** Warning message describing running AI agent chats or workspace agent sessions that could be disrupted by switching branches in a worktree. */
export function runningWorktreeCheckoutAgentsWarning(counts: RunningWorktreeAgents): string {
  const { agentSessions, agentChats } = counts
  if (agentSessions <= 0 && agentChats <= 0) return ''
  if (agentSessions > 0 && agentChats <= 0) {
    if (agentSessions === 1) return 'An AI agent session is currently running in this worktree; switching branches could disrupt its work.'
    return `${agentSessions} AI agent sessions are currently running in this worktree; switching branches could disrupt their work.`
  }
  if (agentChats > 0 && agentSessions <= 0) {
    if (agentChats === 1) return 'An AI agent chat is currently running in this worktree; switching branches could disrupt its work.'
    return `${agentChats} AI agent chats are currently running in this worktree; switching branches could disrupt their work.`
  }
  const chats = agentChats === 1 ? '1 AI agent chat' : `${agentChats} AI agent chats`
  const sessions = agentSessions === 1 ? '1 AI agent session' : `${agentSessions} AI agent sessions`
  return `${chats} and ${sessions} are currently running in this worktree; switching branches could disrupt their work.`
}

/** Clean, merged/unchanged, nothing unpushed, no unmerged stopped agent, and no running or attention-needing AI agent (ignored regenerable artifacts do not prevent settling). */
export function isSettled(
  checkout: WorktreeStatusCheckout,
  context: WorktreeStatusContext = {},
): boolean {
  return !needsAttention(checkout, context) && !context.hasRunningAgent
}

/**
 * Classify a worktree into its Agents panel group:
 * - `attention`: user action is needed (an agent is waiting/ready, or no agent is actively busy and the worktree has uncommitted/unpushed/unmerged changes or a stopped unmerged agent).
 * - `running`: an AI agent session or chat is actively busy and needs no user action.
 * - `settled`: clean, merged or unchanged with no stopped unmerged agent, nothing unpushed, and no running or attention-needing agent.
 */
export function worktreeGroup(
  checkout: WorktreeStatusCheckout,
  context: WorktreeStatusContext = {},
): WorktreeGroup {
  if (needsAttention(checkout, context)) return 'attention'
  if (context.hasRunningAgent) return 'running'
  return 'settled'
}

export interface WorktreeSettledIndicator {
  kind: 'merged' | 'unchanged' | 'clean'
  label: string
  tip: string
}

/** Explicit indicator badge for a settled worktree: merged into default branch, unchanged beyond default branch, or clean on default/unknown branch. */
export function worktreeSettledIndicator(
  checkout: Pick<
    CheckoutSummary,
    'trackedChanged' | 'untrackedChanged' | 'unpushed' | 'mergedIntoDefault' | 'missing' | 'branch' | 'defaultBranch'
  > &
    Partial<Pick<CheckoutSummary, 'hasMergedCommits'>>,
  context: WorktreeStatusContext = {},
): WorktreeSettledIndicator | null {
  if (checkout.missing || !isSettled(checkout, context)) return null
  if (isMergedIntoDefaultBranch(checkout, context)) {
    return {
      kind: 'merged',
      label: `Merged into ${checkout.defaultBranch}`,
      tip: `Merged into ${checkout.defaultBranch} with no pending changes`,
    }
  }
  if (checkout.defaultBranch && checkout.branch !== checkout.defaultBranch) {
    return {
      kind: 'unchanged',
      label: 'No changes',
      tip: `No commits or pending changes beyond ${checkout.defaultBranch}`,
    }
  }
  return {
    kind: 'clean',
    label: 'Clean',
    tip: 'No pending changes or unpushed commits',
  }
}

/**
 * Severity-ordered change badges for a worktree card:
 * highest visual weight first — unpushed commits, tracked changes, untracked files.
 */
export function worktreeBadges(
  checkout: Pick<CheckoutSummary, 'trackedChanged' | 'untrackedChanged' | 'ignoredUntrackedCount' | 'unpushed'>,
  options: { showIgnoredArtifacts?: boolean } = {},
): WorktreeBadge[] {
  const badges: WorktreeBadge[] = []

  if (checkout.unpushed > 0) {
    badges.push({
      kind: 'unpushed',
      label: `↑${checkout.unpushed}`,
      count: checkout.unpushed,
      tip: `${checkout.unpushed} unpushed ${checkout.unpushed === 1 ? 'commit' : 'commits'}`,
    })
  }

  if (checkout.trackedChanged > 0) {
    badges.push({
      kind: 'tracked',
      label: `${checkout.trackedChanged} changed`,
      count: checkout.trackedChanged,
      tip: `${checkout.trackedChanged} tracked ${checkout.trackedChanged === 1 ? 'file' : 'files'} changed`,
    })
  }

  const showIgnored = Boolean(options.showIgnoredArtifacts)
  const untracked = visibleUntrackedCount(checkout, showIgnored)
  if (untracked > 0) {
    const noun = untracked === 1 ? 'file' : 'files'
    const tip =
      showIgnored && checkout.ignoredUntrackedCount > 0
        ? `${untracked} untracked ${noun} (including ${checkout.ignoredUntrackedCount} ignored)`
        : `${untracked} untracked ${noun}`
    badges.push({
      kind: 'untracked',
      label: `+${untracked} untracked`,
      count: untracked,
      tip,
    })
  }

  return badges
}

/**
 * Filter checkouts to the linked worktrees that should get WIP rows in the commit graph.
 * Only non-current, non-missing worktrees with pending changes are included; clean worktrees
 * (even with an active or finished agent session) are omitted.
 */
export function selectWorktreeWip<TSession>(
  checkouts: readonly CheckoutSummary[],
  repoPath: string,
  sessions: ReadonlyMap<string, TSession>,
  pathKeyOf: (file: string) => string,
): { checkout: CheckoutSummary; session?: TSession }[] {
  const currentKey = pathKeyOf(repoPath)
  return checkouts
    .filter((checkout) => !checkout.missing && checkout.changed > 0 && pathKeyOf(checkout.path) !== currentKey)
    .map((checkout) => ({ checkout, session: sessions.get(pathKeyOf(checkout.path)) }))
}
