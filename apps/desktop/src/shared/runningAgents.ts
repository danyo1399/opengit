/**
 * Global running-agents state and formatting helpers shared between the main
 * process and renderer. Must stay free of Node and DOM APIs.
 */
import type { AgentChatEvent } from './agentChat'
import type { AgentStatus } from './agentStatus'
import { firstNonEmptyLine } from './notifications'

export type RunningAgentState = 'working' | 'waiting' | 'running'

export type RunningAgentSource =
  | { kind: 'agent-terminal'; repoPath: string; terminalId: string; cwd: string; agentId?: string; agentName: string }
  | { kind: 'agent-chat'; repoPath: string; sessionId: string }

export interface RunningAgentItem {
  id: string
  source: RunningAgentSource
  title: string
  agentName: string
  sessionName?: string
  state: RunningAgentState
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
 * Exited shells and idle (`ready`/`done`/`failed`/`ended`) sessions do not count.
 */
export function isTerminalAgentRunning(tab: { exitCode: number | null; agent?: { status?: AgentStatus } }): boolean {
  if (tab.exitCode !== null || !tab.agent) return false
  const activity = tab.agent.status?.activity
  return activity === undefined || activity === 'working' || activity === 'waiting'
}

/** Map a running terminal agent's hook status to its global running state. */
export function terminalAgentRunningState(status?: AgentStatus): RunningAgentState {
  if (status?.activity === 'waiting') return 'waiting'
  if (status?.activity === 'working') return 'working'
  return 'running'
}

/** Concise display title for a running terminal agent, omitting redundant harness prefix when named. */
export function terminalAgentRunningTitle(agentName: string, sessionName?: string): string {
  return sessionName?.trim() || agentName
}

/** Concise one-line status detail for a running terminal agent. */
export function terminalAgentRunningDetail(status?: AgentStatus, task?: string): string {
  const fromStatus = status?.detail ? firstNonEmptyLine(status.detail) : ''
  if (fromStatus) return fromStatus
  if (status?.activity === 'waiting') return 'Waiting for input'
  if (status?.activity === 'working') return 'Working'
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
      const summary = firstNonEmptyLine(event.summary, 60)
      const detail = summary ? `${event.name}: ${summary}` : event.name
      return { detail, waitingApproval: false }
    }
    case 'tool_end':
      return { detail: 'Thinking…', waitingApproval: false }
    case 'approval': {
      const summary = firstNonEmptyLine(event.summary, 60)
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

/** Summarize total running agents, active vs waiting counts, and distinct repositories. */
export function runningAgentCounts(items: readonly RunningAgentItem[]): {
  total: number
  working: number
  waiting: number
  repos: number
} {
  let working = 0
  let waiting = 0
  const repoKeys = new Set<string>()
  for (const item of items) {
    if (item.state === 'waiting') waiting++
    else working++
    repoKeys.add(normalizeRepoKey(item.repoPath))
  }
  return { total: items.length, working, waiting, repos: repoKeys.size }
}

/** Accessible/tooltip summary describing global running agents and shutdown safety. */
export function runningAgentsSummaryLabel(items: readonly RunningAgentItem[]): string {
  const { total, repos } = runningAgentCounts(items)
  if (total === 0) return 'No agents running — safe to quit'
  const agentWord = total === 1 ? 'agent' : 'agents'
  const repoWord = repos === 1 ? 'repository' : 'repositories'
  return `${total} ${agentWord} running across ${repos} ${repoWord}`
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
