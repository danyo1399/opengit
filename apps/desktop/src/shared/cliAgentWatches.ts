/**
 * Shared pure types, constants, validation helpers, and wake message formatting
 * for durable one-shot CLI agent watches (`watch_cli_agent`).
 *
 * Must stay free of Node, Electron, and DOM APIs.
 */
import type { BotQueuedLineage } from './botMetrics'
import type { AgentActivity } from './agentStatus'
import {
  redactCliConfigText,
  type CliAgentMessageKind,
  type CliAgentMessageRole,
  type CliAgentMessageStatus,
  type CliAgentStatus,
  type CliAgentTurnStatus,
} from './cliAgents'

/** Durable queue name in `opengit.sqlite` for CLI agent watch wake notifications. */
export const BOT_CLI_AGENT_WATCH_WAKE_QUEUE = 'bot.cli-agent-watch.wake'

/** Origin `source` tag stamped on `MessageOrigin` for CLI agent watch wakes. */
export const CLI_AGENT_WATCH_ORIGIN_SOURCE = 'cli-agent-watch'

export const DEFAULT_WATCH_TIMEOUT_SECONDS = 3600
export const MIN_WATCH_TIMEOUT_SECONDS = 1
export const MAX_WATCH_TIMEOUT_SECONDS = 86400

export const VALID_CLI_AGENT_WATCH_UNTIL = [
  'turn_complete',
  'waiting',
  'ended',
  'status_change',
] as const

export type CliAgentWatchUntil = (typeof VALID_CLI_AGENT_WATCH_UNTIL)[number]

export type CliAgentWatchStatus = 'active' | 'fired' | 'cancelled' | 'timed-out'

export type CliAgentWatchLifecycle = 'starting' | 'working' | 'idle' | 'ended'

export interface CliAgentWatchBaseline {
  status: CliAgentStatus
  lifecycle: CliAgentWatchLifecycle
  startupState: 'starting' | 'booting' | 'ready' | null
  pendingTurn: boolean
  activity: string | null
  liveActivity: AgentActivity | null
  live: boolean
  endedAt: number | null
  lastSeq: number
  latestTurnCompletedSeq: number
  messageCount: number
  /** Optional correlation/causation lineage captured from the registering bot turn (metrics metadata only). */
  lineage?: BotQueuedLineage
}

export interface CliAgentWatchRecord {
  id: string
  botId: string
  cliAgentId: string
  until: CliAgentWatchUntil
  status: CliAgentWatchStatus
  timeoutSeconds: number
  timeoutAt: number
  createdAt: number
  updatedAt: number
  firedAt: number | null
  baseline: CliAgentWatchBaseline | null
  lastObservedSeq: number
  lastObservedStatus: string | null
  lastObservedActivity: string | null
  fireReason: string | null
}

export interface CliAgentWatchWakeMessageExcerpt {
  id: number
  role: CliAgentMessageRole
  kind: CliAgentMessageKind
  text: string
  toolName?: string | null
  status?: CliAgentMessageStatus | null
  at: number
}

export interface CliAgentWatchWakeTurnSummary {
  eventSeq: number
  turnId: string | null
  status: CliAgentTurnStatus
  error: string | null
  at: number
}

/** Bounded, sanitized wake payload persisted in `bot.cli-agent-watch.wake` and `bot.inbox`. */
export interface CliAgentWatchWakeItem {
  watchId: string
  botId: string
  cliAgentId: string
  harnessId: string
  agentName: string
  sessionName: string | null
  taskPreview: string | null
  repoPath: string
  worktreePath: string | null
  cwd: string
  branch: string | null
  until: CliAgentWatchUntil
  outcome: 'matched' | 'ended' | 'timed-out'
  timedOut: boolean
  triggerReason: string
  status: CliAgentStatus
  lifecycle: CliAgentWatchLifecycle
  activity: string | null
  liveActivity: AgentActivity | null
  exitCode: number | null
  exitReason: string | null
  resumable: boolean
  recordingEnabled: boolean
  messageCount: number
  durationMs: number
  firedAt: number
  recentTurnCompletions: CliAgentWatchWakeTurnSummary[]
  recentMessages: CliAgentWatchWakeMessageExcerpt[]
  /** Optional correlation/causation lineage propagated from watch registration (metrics metadata only). */
  lineage?: BotQueuedLineage
}

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g

/** Maximum total UTF-8 characters for one formatted CLI agent watch wake message. */
export const MAX_CLI_AGENT_WATCH_WAKE_CHARS = 12_000

export function isCliAgentWatchUntil(value: unknown): value is CliAgentWatchUntil {
  return (
    value === 'turn_complete' ||
    value === 'waiting' ||
    value === 'ended' ||
    value === 'status_change'
  )
}

export function isCliAgentWatchStatus(value: unknown): value is CliAgentWatchStatus {
  return (
    value === 'active' ||
    value === 'fired' ||
    value === 'cancelled' ||
    value === 'timed-out'
  )
}

export function sanitizeWatchText(text: string): string {
  return redactCliConfigText(text.replace(ANSI_ESCAPE_RE, '').replace(CONTROL_CHARS_RE, ''))
}

export function truncateWatchText(text: string, maxChars: number): string {
  const cleaned = sanitizeWatchText(text).trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

export function formatWatchDurationBrief(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const secs = Math.round(ms / 1000)
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  const remSecs = secs % 60
  if (mins < 60) return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`
}

function formatWatchOriginDisplayName(item: CliAgentWatchWakeItem): string {
  const name = item.sessionName?.trim() || item.agentName?.trim() || item.harnessId || item.cliAgentId
  return truncateWatchText(name.replace(/\s+/g, ' '), 60)
}

export function formatCliAgentWatchOriginLabel(items: readonly CliAgentWatchWakeItem[]): string {
  if (items.length === 0) return 'CLI agent'
  if (items.length === 1) {
    return `CLI agent: ${formatWatchOriginDisplayName(items[0])}`
  }
  return `CLI agents (${items.length} watches)`
}

function formatWakeHeadline(item: CliAgentWatchWakeItem): string {
  const display = formatWatchOriginDisplayName(item)
  if (item.timedOut || item.outcome === 'timed-out') {
    return `CLI agent watch timed out for ${display} (\`${item.cliAgentId}\`) while waiting for \`${item.until}\`.`
  }
  if (item.outcome === 'ended' && item.until !== 'ended' && item.until !== 'turn_complete') {
    return `CLI agent ${display} (\`${item.cliAgentId}\`) ended before matching \`${item.until}\`.`
  }
  return `CLI agent watch matched \`${item.until}\` for ${display} (\`${item.cliAgentId}\`).`
}

function formatSingleWatchWakeBlock(item: CliAgentWatchWakeItem): string {
  const lines: string[] = [
    `- Watch ID: \`${item.watchId}\``,
    `- CLI Agent ID: \`${item.cliAgentId}\``,
    `- Agent: ${truncateWatchText(item.agentName, 80)} (${item.harnessId})`,
  ]
  if (item.sessionName) {
    lines.push(`- Session name: ${truncateWatchText(item.sessionName.replace(/\s+/g, ' '), 120)}`)
  }
  if (item.taskPreview) {
    lines.push(`- Task: ${truncateWatchText(item.taskPreview.replace(/\s+/g, ' '), 200)}`)
  }
  if (item.branch) {
    lines.push(`- Branch: \`${truncateWatchText(item.branch, 120)}\``)
  }
  lines.push(`- Working directory: \`${item.cwd}\``)
  const liveSuffix = item.liveActivity ? ` (${item.liveActivity})` : ''
  lines.push(
    `- Condition: \`${item.until}\` | Outcome: ${item.timedOut ? 'timed-out (timedOut: true)' : item.outcome} (${truncateWatchText(item.triggerReason, 120)})`,
  )
  lines.push(
    `- State: lifecycle=${item.lifecycle}, status=${item.status}${liveSuffix}${item.activity ? ` | activity: ${truncateWatchText(item.activity, 200)}` : ''}`,
  )
  if (item.exitCode !== null || item.exitReason) {
    lines.push(
      `- Exit: code=${item.exitCode ?? 'unknown'}${item.exitReason ? `, reason=${truncateWatchText(item.exitReason, 120)}` : ''}`,
    )
  }
  lines.push(
    `- Duration watched: ${formatWatchDurationBrief(item.durationMs)} | Messages recorded: ${item.messageCount} | Resumable: ${item.resumable ? 'yes' : 'no'}`,
  )

  if (item.recentTurnCompletions.length > 0) {
    lines.push('- Recent turn completions:')
    for (const tc of item.recentTurnCompletions.slice(-3)) {
      const errPart = tc.error ? ` — ${truncateWatchText(tc.error, 200)}` : ''
      lines.push(`  - status=${tc.status}${tc.turnId ? ` turnId=${tc.turnId}` : ''}${errPart}`)
    }
  }

  if (!item.recordingEnabled && item.messageCount === 0) {
    lines.push('- Messages: conversation recording is disabled in Preferences.')
  } else if (item.recentMessages.length > 0) {
    lines.push('- Recent messages:')
    for (const msg of item.recentMessages.slice(-4)) {
      const prefix =
        msg.kind === 'tool_call'
          ? `tool_call ${msg.toolName || 'tool'}`
          : msg.kind === 'tool_result'
            ? `tool_result ${msg.toolName || 'tool'}${msg.status ? ` (${msg.status})` : ''}`
            : msg.kind === 'thinking'
              ? 'thinking'
              : msg.role
      const snippet = truncateWatchText(msg.text.replace(/\s+/g, ' '), 400)
      lines.push(`  - [#${msg.id}] ${prefix}: ${snippet || '(empty)'}`)
    }
  }

  return lines.join('\n')
}

/** Format one or more coalesced CLI agent watch wake events for delivery to a bot session. */
export function formatCliAgentWatchWakeMessage(items: readonly CliAgentWatchWakeItem[]): string {
  if (items.length === 0) return ''
  let raw: string
  if (items.length === 1) {
    const item = items[0]
    raw =
      `${formatWakeHeadline(item)}\n\n${formatSingleWatchWakeBlock(item)}\n\n` +
      'Use `get_cli_agent`, `read_cli_agent_messages`, or `list_cli_agent_watches` to inspect full state, or `send_cli_agent_message` / `watch_cli_agent` / `stop_cli_agent` to follow up.'
  } else {
    const sections = items.map(
      (item, index) => `### ${index + 1}. ${formatWakeHeadline(item)}\n${formatSingleWatchWakeBlock(item)}`,
    )
    raw =
      `${items.length} CLI agent watches fired:\n\n${sections.join('\n\n')}\n\n` +
      'Use `get_cli_agent`, `read_cli_agent_messages`, or `list_cli_agent_watches` to inspect full state.'
  }
  const sanitized = sanitizeWatchText(raw)
  if (sanitized.length <= MAX_CLI_AGENT_WATCH_WAKE_CHARS) return sanitized
  return `${sanitized.slice(0, MAX_CLI_AGENT_WATCH_WAKE_CHARS - 16).trimEnd()}\n\n[truncated]`
}
