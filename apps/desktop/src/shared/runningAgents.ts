/**
 * Global running-agents state and formatting helpers shared between the main
 * process and renderer. Must stay free of Node and DOM APIs.
 */
import type { AgentChatEvent } from './agentChat'
import type { AgentStatus, CliAgentStartupState } from './agentStatus'
import { firstNonEmptyLine } from './notifications'
import { needsAttention, type WorktreeStatusCheckout, type WorktreeStatusContext } from './worktreeStatus'

export type RunningAgentState = 'working' | 'waiting' | 'running' | 'ready' | 'stopped'

export type AgentAttentionReason = 'waiting-approval' | 'ready-unmerged' | 'unpushed' | 'stopped-unmerged'

export const AGENT_ATTENTION_LABELS: Record<AgentAttentionReason, string> = {
  'waiting-approval': 'Waiting for approval',
  'ready-unmerged': 'Ready — unmerged changes',
  unpushed: 'Unpushed commits',
  'stopped-unmerged': 'Stopped with unmerged work',
}

/** Delay before a waiting-for-approval indicator escalates from steady amber to a gentle pulse. */
export const ATTENTION_PULSE_DELAY_MS = 60_000

export type RunningAgentSource =
  | { kind: 'agent-terminal'; repoPath: string; terminalId: string; cwd: string; agentId?: string; agentName: string; cliAgentId?: string }
  | { kind: 'agent-chat'; repoPath: string; sessionId: string }

export interface RunningAgentItem {
  id: string
  source: RunningAgentSource
  title: string
  agentName: string
  sessionName?: string
  state: RunningAgentState
  /** Set when the agent requires user action and should be pinned in the Needs attention section. */
  attentionReason?: AgentAttentionReason
  detail: string
  cwd: string
  repoPath: string
  context: string
  workspaceName?: string
  updatedAt: number
}

/**
 * True when a terminal tab holds a coding agent whose turn/process is active
 * (either hookless/starting up, actively working, or waiting on user input/approval).
 * Exited shells and idle (`ready`/`done`/`failed`/`ended`) sessions do not count;
 * a pending turn remains active until its committed completion is known.
 */
export function isTerminalAgentRunning(tab: {
  exitCode: number | null
  agent?: { status?: AgentStatus; startupState?: CliAgentStartupState; pendingTurn?: boolean }
}): boolean {
  if (tab.exitCode !== null || !tab.agent) return false
  const activity = tab.agent.status?.activity
  // A pending turn is authoritative for a still-open terminal. Raw or stale
  // done/failed/ended activity must not settle it before the commit is known.
  if (tab.agent.pendingTurn) return true
  const startupState = tab.agent.startupState
  if (startupState === 'starting' || startupState === 'booting' || startupState === 'unverified') return true
  if (activity === 'ended' || activity === 'done' || activity === 'failed') return false
  return activity === undefined || activity === 'working' || activity === 'waiting'
}

/**
 * True when an open agent terminal is idle or stopped (`ready`, `done`, or `failed`)
 * and needs checkout git state to decide whether it requires user attention.
 */
export function isTerminalAgentInspectable(tab: {
  exitCode: number | null
  agent?: { status?: AgentStatus; startupState?: CliAgentStartupState; pendingTurn?: boolean }
}): boolean {
  if (tab.exitCode !== null || !tab.agent) return false
  const activity = tab.agent.status?.activity
  if (tab.agent.pendingTurn) return false
  const startupState = tab.agent.startupState
  if (startupState === 'starting' || startupState === 'booting' || startupState === 'unverified') return false
  return activity === 'ready' || activity === 'done' || activity === 'failed'
}

/**
 * Resolve why an open agent terminal needs user attention, or `null` when it does not.
 * Reuses `needsAttention` from `worktreeStatus` for `ready` and stopped (`done`/`failed`) sessions.
 */
export function terminalAgentAttentionReason(
  tab: { exitCode: number | null; agent?: { status?: AgentStatus; startupState?: CliAgentStartupState; pendingTurn?: boolean } },
  checkout: WorktreeStatusCheckout | undefined,
  context: Pick<WorktreeStatusContext, 'hasRunningAgent' | 'hasMergedPullRequest'> = {},
): AgentAttentionReason | null {
  if (tab.exitCode !== null || !tab.agent) return null
  const activity = tab.agent.status?.activity
  const startupState = tab.agent.startupState
  if (startupState === 'starting' || startupState === 'booting' || startupState === 'unverified') return null
  if (tab.agent.pendingTurn && activity !== 'waiting') return null
  if (activity === 'waiting') return 'waiting-approval'
  if (activity !== 'ready' && activity !== 'done' && activity !== 'failed') return null
  if (!checkout) return null

  const isReady = activity === 'ready'
  const isStopped = activity === 'done' || activity === 'failed'
  const attention = needsAttention(checkout, {
    hasRunningAgent: context.hasRunningAgent,
    hasAttentionAgent: isReady,
    hasStoppedAgent: isStopped,
    hasMergedPullRequest: context.hasMergedPullRequest,
  })
  if (!attention) return null

  const hasUncommitted = checkout.trackedChanged > 0 || checkout.untrackedChanged > 0
  const hasUnpushed = checkout.unpushed > 0
  const hasUnmerged = !checkout.mergedIntoDefault && !context.hasMergedPullRequest

  if (hasUncommitted) return isReady ? 'ready-unmerged' : 'stopped-unmerged'
  if (hasUnpushed) return 'unpushed'
  if (hasUnmerged) return isReady ? 'ready-unmerged' : 'stopped-unmerged'
  return null
}

/** Map a running terminal agent's hook status to its global running state. */
export function terminalAgentRunningState(
  status?: AgentStatus,
  startupState?: CliAgentStartupState,
  pendingTurn?: boolean,
): RunningAgentState {
  if (pendingTurn) return status?.activity === 'waiting' ? 'waiting' : 'working'
  if (startupState === 'starting' || startupState === 'booting' || startupState === 'unverified') return 'running'
  if (status?.activity === 'ended') return 'stopped'
  if (status?.activity === 'waiting') return 'waiting'
  if (status?.activity === 'working') return 'working'
  return 'running'
}

/** Concise display title for a running terminal agent, omitting redundant harness prefix when named. */
export function terminalAgentRunningTitle(agentName: string, sessionName?: string): string {
  return sessionName?.trim() || agentName
}

/** Concise one-line status detail for a running or attention-needing terminal agent. */
export function terminalAgentRunningDetail(
  status?: AgentStatus,
  task?: string,
  startupState?: CliAgentStartupState,
  pendingTurn?: boolean,
): string {
  if (pendingTurn) return status?.activity === 'waiting' ? 'Waiting for input' : 'Task in progress'
  if (startupState === 'unverified') return 'Startup unverified — readiness not confirmed'
  if (startupState === 'starting' || startupState === 'booting') return 'Starting agent…'
  const fromStatus = status?.detail ? firstNonEmptyLine(status.detail) : ''
  if (fromStatus) return fromStatus
  if (status?.activity === 'waiting') return 'Waiting for input'
  if (status?.activity === 'working') return 'Working'
  if (status?.activity === 'ready') return 'Ready for input'
  if (status?.activity === 'done') return 'Finished'
  if (status?.activity === 'failed') return 'Failed'
  const fromTask = task ? firstNonEmptyLine(task) : ''
  return fromTask || 'Running'
}

/** Extract concise live activity detail and approval state from an `AgentChatEvent`. */
export function chatRunningDetailFromEvent(event: AgentChatEvent): { detail?: string; waitingApproval?: boolean } | null {
  switch (event.type) {
    case 'user': {
      const prompt = firstNonEmptyLine(event.text, 80)
      return { detail: prompt ? `On: ${prompt}` : 'Starting…', waitingApproval: false }
    }
    case 'thinking_start':
    case 'thinking':
      return { detail: 'Thinking…', waitingApproval: false }
    case 'toolcall_start':
      return { detail: 'Preparing tool call…', waitingApproval: false }
    case 'tool_start': {
      const summary = firstNonEmptyLine(event.summary, 400)
      const detail = summary ? `${event.name}: ${summary}` : event.name
      return { detail, waitingApproval: false }
    }
    case 'tool_end':
      return { detail: 'Thinking…', waitingApproval: false }
    case 'approval': {
      const summary = firstNonEmptyLine(event.summary, 400)
      const detail = summary ? `Needs approval: ${event.tool} (${summary})` : `Needs approval: ${event.tool}`
      return { detail, waitingApproval: true }
    }
    case 'approval_done':
      return { detail: event.allowed ? 'Running tool…' : 'Tool denied', waitingApproval: false }
    case 'text':
      return { detail: 'Responding…', waitingApproval: false }
    default:
      return null
  }
}

function normalizeRepoKey(value: string): string {
  const cleaned = value.replace(/\\/g, '/').replace(/\/+$/, '')
  return (cleaned || '/').toLowerCase()
}

export interface RunningAgentCounts {
  /** Live active turns (`working` + `waiting`); excludes idle/stopped attention-only agents. */
  total: number
  /** Actively working or hookless running agents. */
  working: number
  /** Agents mid-turn waiting for approval or input. */
  waiting: number
  /** All agents needing user attention (waiting, ready-with-work, stopped-with-work, unpushed). */
  attention: number
  /** True when no agent is actively working or mid-turn waiting for approval. */
  safeToQuit: boolean
  /** Distinct repositories across all listed agents. */
  repos: number
}

/** Effective attention reason for a global agent item, or `null` when it needs no action. */
export function agentAttentionReason(item: Pick<RunningAgentItem, 'state' | 'attentionReason'>): AgentAttentionReason | null {
  if (item.attentionReason) return item.attentionReason
  return item.state === 'waiting' ? 'waiting-approval' : null
}

/** Summarize active, waiting, and needs-attention agent counts, quit safety, and distinct repositories. */
export function runningAgentCounts(items: readonly RunningAgentItem[]): RunningAgentCounts {
  let working = 0
  let waiting = 0
  let attention = 0
  const repoKeys = new Set<string>()
  for (const item of items) {
    const reason = agentAttentionReason(item)
    if (reason) {
      attention++
      if (item.state === 'waiting') waiting++
    } else if (item.state === 'working' || item.state === 'running') {
      working++
    }
    repoKeys.add(normalizeRepoKey(item.repoPath))
  }
  return {
    total: working + waiting,
    working,
    waiting,
    attention,
    safeToQuit: working === 0 && waiting === 0,
    repos: repoKeys.size,
  }
}

/** Accessible/tooltip summary describing global running agents, attention items, and shutdown safety. */
export function runningAgentsSummaryLabel(items: readonly RunningAgentItem[]): string {
  const { working, attention, safeToQuit, repos } = runningAgentCounts(items)
  if (attention === 0 && working === 0) return 'No agents running — safe to quit'
  if (attention === 0) {
    const agentWord = working === 1 ? 'agent' : 'agents'
    const repoWord = repos === 1 ? 'repository' : 'repositories'
    return `${working} ${agentWord} running across ${repos} ${repoWord}`
  }
  const attentionPhrase = attention === 1 ? '1 agent needs attention' : `${attention} agents need attention`
  if (working > 0) return `${attentionPhrase}, ${working} working`
  return safeToQuit ? `${attentionPhrase} — safe to quit` : attentionPhrase
}

/** Compact badge/pill text capping counts above 99. */
export function runningAgentBadgeText(count: number): string {
  if (count <= 0) return '0'
  return count > 99 ? '99+' : String(count)
}

const STATE_ORDER: Record<RunningAgentState, number> = {
  working: 0,
  running: 1,
  waiting: 2,
  ready: 3,
  stopped: 4,
}

const ATTENTION_ORDER: Record<AgentAttentionReason, number> = {
  'waiting-approval': 0,
  'ready-unmerged': 1,
  'stopped-unmerged': 2,
  unpushed: 3,
}

/** Sort actively working/running agents ahead of waiting ones, newest first. */
export function sortRunningAgents(items: readonly RunningAgentItem[]): RunningAgentItem[] {
  return [...items].sort((a, b) => {
    const stateDiff = STATE_ORDER[a.state] - STATE_ORDER[b.state]
    if (stateDiff !== 0) return stateDiff
    const timeDiff = b.updatedAt - a.updatedAt
    if (timeDiff !== 0) return timeDiff
    return a.id.localeCompare(b.id)
  })
}

/** Split global agents into attention items (sorted by urgency, newest first) and running items. */
export function partitionGlobalAgents(items: readonly RunningAgentItem[]): {
  attention: RunningAgentItem[]
  running: RunningAgentItem[]
} {
  const attention: RunningAgentItem[] = []
  const running: RunningAgentItem[] = []
  for (const item of items) {
    if (agentAttentionReason(item)) attention.push(item)
    else if (item.state === 'working' || item.state === 'running') running.push(item)
  }
  attention.sort((a, b) => {
    const reasonA = agentAttentionReason(a)!
    const reasonB = agentAttentionReason(b)!
    const reasonDiff = ATTENTION_ORDER[reasonA] - ATTENTION_ORDER[reasonB]
    if (reasonDiff !== 0) return reasonDiff
    const timeDiff = b.updatedAt - a.updatedAt
    if (timeDiff !== 0) return timeDiff
    return a.id.localeCompare(b.id)
  })
  return { attention, running: sortRunningAgents(running) }
}

/**
 * Milliseconds until the earliest waiting-for-approval agent crosses `ATTENTION_PULSE_DELAY_MS`,
 * `0` if already crossed, or `null` when no agent is waiting with a known timestamp.
 */
export function nextAttentionPulseDelayMs(items: readonly RunningAgentItem[], now: number): number | null {
  let earliest: number | null = null
  for (const item of items) {
    if (agentAttentionReason(item) !== 'waiting-approval') continue
    if (item.updatedAt <= 0) continue
    if (earliest === null || item.updatedAt < earliest) earliest = item.updatedAt
  }
  if (earliest === null) return null
  return Math.max(0, earliest + ATTENTION_PULSE_DELAY_MS - now)
}
