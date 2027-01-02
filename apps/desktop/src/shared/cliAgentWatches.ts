/**
 * Shared pure types, constants, validation helpers, and wake message formatting
 * for durable one-shot CLI agent watches (`watch_cli_agent`).
 *
 * Must stay free of Node, Electron, and DOM APIs.
 */
import type { BotQueuedLineage } from './botMetrics'
import type { AgentActivity, CliAgentStartupState } from './agentStatus'
import {
  redactCliConfigText,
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
  'attention',
  'turn_complete',
  'waiting',
  'ended',
  'status_change',
] as const

export type CliAgentWatchUntil = (typeof VALID_CLI_AGENT_WATCH_UNTIL)[number]

/** Default watch condition: wakes on completion/failure/exit OR interactive `waiting`. */
export const DEFAULT_CLI_AGENT_WATCH_UNTIL: CliAgentWatchUntil = 'attention'

export type CliAgentWatchStatus = 'active' | 'fired' | 'cancelled' | 'timed-out'

export type CliAgentWatchLifecycle = 'starting' | 'working' | 'idle' | 'ended'

export type CliAgentWatchOutcome = 'completed' | 'waiting' | 'ended' | 'failed' | 'timed-out'

export interface CliAgentWatchBaseline {
  status: CliAgentStatus
  lifecycle: CliAgentWatchLifecycle
  startupState: CliAgentStartupState | null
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

export interface CliAgentWatchWakeTurnSummary {
  eventSeq: number
  turnId: string | null
  status: CliAgentTurnStatus
  error: string | null
  at: number
}

export interface CliAgentWatchWakeFinalAssistantText {
  messageId: number
  text: string
  truncated: boolean
  at: number
}

/**
 * Bounded, sanitized, text-only wake payload persisted in `bot.cli-agent-watch.wake` and `bot.inbox`.
 * Excludes all internal actions (`tool_call`, `tool_result`, tool names, command lines, diffs,
 * internal activity/tool statuses, and mixed recent-message excerpts).
 */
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
  outcome: CliAgentWatchOutcome
  timedOut: boolean
  timeoutSeconds?: number
  triggerReason: string
  status: CliAgentStatus
  lifecycle: CliAgentWatchLifecycle
  liveActivity: AgentActivity | null
  exitCode: number | null
  exitReason: string | null
  resumable: boolean
  recordingEnabled: boolean
  messageCount: number
  durationMs: number
  firedAt: number
  latestTurnCompletion: CliAgentWatchWakeTurnSummary | null
  finalAssistantMessage: CliAgentWatchWakeFinalAssistantText | null
  /** Optional correlation/causation lineage propagated from watch registration (metrics metadata only). */
  lineage?: BotQueuedLineage
}

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g

/** Maximum UTF-8 characters for the bounded final assistant response in a watch wake. */
export const MAX_CLI_AGENT_WATCH_FINAL_ASSISTANT_CHARS = 4_000

/** Maximum total UTF-8 characters for one formatted CLI agent watch wake message. */
export const MAX_CLI_AGENT_WATCH_WAKE_CHARS = 12_000

export function isCliAgentWatchUntil(value: unknown): value is CliAgentWatchUntil {
  return (
    value === 'attention' ||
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

export function isCliAgentWatchOutcome(value: unknown): value is CliAgentWatchOutcome {
  return (
    value === 'completed' ||
    value === 'waiting' ||
    value === 'ended' ||
    value === 'failed' ||
    value === 'timed-out'
  )
}

export function sanitizeWatchText(text: string): string {
  return redactCliConfigText(
    text.replace(/\r\n?/g, '\n').replace(ANSI_ESCAPE_RE, '').replace(CONTROL_CHARS_RE, ''),
  )
}

export function truncateWatchText(text: string, maxChars: number): string {
  const cleaned = sanitizeWatchText(text).trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

export function boundWatchAssistantText(
  text: string,
  maxChars = MAX_CLI_AGENT_WATCH_FINAL_ASSISTANT_CHARS,
): { text: string; truncated: boolean } {
  const cleaned = sanitizeWatchText(text).trim()
  if (cleaned.length <= maxChars) {
    return { text: cleaned, truncated: false }
  }
  return {
    text: `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`,
    truncated: true,
  }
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

/** Normalize an outcome (including graceful fallback for any legacy queued wake payload). */
export function normalizeCliAgentWatchOutcome(
  item: Pick<CliAgentWatchWakeItem, 'outcome' | 'timedOut' | 'lifecycle' | 'liveActivity'>,
): CliAgentWatchOutcome {
  if (item.timedOut || item.outcome === 'timed-out') return 'timed-out'
  if (isCliAgentWatchOutcome(item.outcome)) return item.outcome
  if (item.liveActivity === 'waiting' && item.lifecycle !== 'ended') return 'waiting'
  if (item.lifecycle === 'ended') return 'ended'
  if (item.liveActivity === 'failed') return 'failed'
  return 'completed'
}

/** Outcome-specific next-step guidance for the awakened bot. */
export function formatCliAgentWatchGuidance(
  outcome: CliAgentWatchOutcome,
  options: { resumable?: boolean; truncated?: boolean } = {},
): string {
  switch (outcome) {
    case 'waiting':
      return (
        'Next steps: The CLI agent needs user approval or interactive input. ' +
        '`send_cli_agent_message` cannot answer interactive approval prompts. ' +
        'Inform the user so they can approve or respond in the terminal, or call `close_cli_agent` if the session should be closed.'
      )
    case 'completed':
      return (
        `Next steps: Act on the final assistant text above${
          options.truncated ? ' (truncated; call `read_cli_agent_messages` only if you need the omitted tail)' : ''
        }. Follow up with \`send_cli_agent_message\` only if a next step is actually needed; once coding work is merged or no longer needed, call \`close_cli_agent\` to close the session and \`remove_cli_worktree\` to clean up its linked worktree.`
      )
    case 'failed':
      return (
        `Next steps: Surface the turn error and resumability (${
          options.resumable ? 'resumable via `resume_cli_agent`' : 'not resumable'
        }) to the user. Do not silently retry.`
      )
    case 'ended':
      return (
        `Next steps: The CLI agent session ended. Inspect with \`get_cli_agent\` / \`read_cli_agent_messages\` or call \`resume_cli_agent\` to continue if appropriate${
          options.resumable === false ? ' (session is currently marked not resumable)' : ''
        }.`
      )
    case 'timed-out':
      return (
        'Next steps: The CLI agent task is still running. Inspect progress with `get_cli_agent` / `read_cli_agent_messages` ' +
        'or re-register another `watch_cli_agent` instead of switching to repeated `wait_cli_agent` polling.'
      )
  }
}

function formatWakeHeadline(item: CliAgentWatchWakeItem, outcome: CliAgentWatchOutcome): string {
  const display = formatWatchOriginDisplayName(item)
  switch (outcome) {
    case 'timed-out':
      return `CLI agent watch timed out for ${display} (\`${item.cliAgentId}\`) while waiting for \`${item.until}\`.`
    case 'waiting':
      return `CLI agent ${display} (\`${item.cliAgentId}\`) is waiting for user approval/input (watch \`${item.until}\`).`
    case 'failed':
      return `CLI agent ${display} (\`${item.cliAgentId}\`) failed its turn (watch \`${item.until}\`).`
    case 'ended':
      if (item.until === 'waiting') {
        return `CLI agent ${display} (\`${item.cliAgentId}\`) ended before entering \`waiting\`.`
      }
      return `CLI agent ${display} (\`${item.cliAgentId}\`) ended (watch \`${item.until}\`).`
    case 'completed':
      if (item.until === 'status_change') {
        return `CLI agent watch matched \`status_change\` for ${display} (\`${item.cliAgentId}\`).`
      }
      return `CLI agent ${display} (\`${item.cliAgentId}\`) completed its turn (watch \`${item.until}\`).`
  }
}

function formatSingleWatchWakeBlock(item: CliAgentWatchWakeItem, outcome: CliAgentWatchOutcome): {
  block: string
  truncatedAssistant: boolean
} {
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
  if (item.worktreePath && item.worktreePath !== item.cwd) {
    lines.push(`- Worktree: \`${item.worktreePath}\``)
  }
  lines.push(`- Working directory: \`${item.cwd}\``)
  lines.push(
    `- Condition: \`${item.until}\` | Outcome: \`${outcome}\`${item.timedOut || outcome === 'timed-out' ? ' (timedOut: true)' : ''} (${truncateWatchText(item.triggerReason, 120)})`,
  )
  lines.push(`- Lifecycle: ${item.lifecycle} | Resumable: ${item.resumable ? 'yes' : 'no'}`)
  if (item.exitCode !== null || item.exitReason) {
    lines.push(
      `- Exit: code=${item.exitCode ?? 'unknown'}${item.exitReason ? `, reason=${truncateWatchText(item.exitReason, 120)}` : ''}`,
    )
  }
  lines.push(`- Duration watched: ${formatWatchDurationBrief(item.durationMs)}`)

  if (outcome === 'timed-out' || item.timedOut) {
    const budgetHint =
      typeof item.timeoutSeconds === 'number' && Number.isFinite(item.timeoutSeconds) && item.timeoutSeconds > 0
        ? ` after ${formatWatchDurationBrief(item.timeoutSeconds * 1000)} (${item.timeoutSeconds}s)`
        : ''
    lines.push(`- Timeout hint: Watch deadline elapsed${budgetHint} while the task is still running.`)
  }

  if (item.latestTurnCompletion) {
    const tc = item.latestTurnCompletion
    const errPart = tc.error ? ` — ${truncateWatchText(tc.error, 300)}` : ''
    lines.push(
      `- Latest turn completion: status=${tc.status}${tc.turnId ? ` turnId=${tc.turnId}` : ''}${errPart}`,
    )
  }

  let truncatedAssistant = false
  if (item.finalAssistantMessage) {
    const bounded = boundWatchAssistantText(item.finalAssistantMessage.text)
    truncatedAssistant = item.finalAssistantMessage.truncated || bounded.truncated
    const truncNote = truncatedAssistant ? ', truncated: true' : ', truncated: false'
    lines.push(`- Final assistant response (message #${item.finalAssistantMessage.messageId}${truncNote}):`)
    if (bounded.text) {
      lines.push('', bounded.text)
    }
  } else if (!item.recordingEnabled && item.messageCount === 0) {
    lines.push('- Final assistant response: unavailable (conversation recording is disabled in Preferences).')
  }

  return { block: lines.join('\n'), truncatedAssistant }
}

/** Format one or more coalesced CLI agent watch wake events for delivery to a bot session. */
export function formatCliAgentWatchWakeMessage(items: readonly CliAgentWatchWakeItem[]): string {
  if (items.length === 0) return ''
  let raw: string
  if (items.length === 1) {
    const item = items[0]
    const outcome = normalizeCliAgentWatchOutcome(item)
    const { block, truncatedAssistant } = formatSingleWatchWakeBlock(item, outcome)
    const guidance = formatCliAgentWatchGuidance(outcome, {
      resumable: item.resumable,
      truncated: truncatedAssistant,
    })
    raw = `${formatWakeHeadline(item, outcome)}\n\n${block}\n\n${guidance}`
  } else {
    const sections = items.map((item, index) => {
      const outcome = normalizeCliAgentWatchOutcome(item)
      const { block, truncatedAssistant } = formatSingleWatchWakeBlock(item, outcome)
      const guidance = formatCliAgentWatchGuidance(outcome, {
        resumable: item.resumable,
        truncated: truncatedAssistant,
      })
      return `### ${index + 1}. ${formatWakeHeadline(item, outcome)}\n${block}\n\n${guidance}`
    })
    raw = `${items.length} CLI agent watches fired:\n\n${sections.join('\n\n')}`
  }
  const sanitized = sanitizeWatchText(raw)
  if (sanitized.length <= MAX_CLI_AGENT_WATCH_WAKE_CHARS) return sanitized
  return `${sanitized.slice(0, MAX_CLI_AGENT_WATCH_WAKE_CHARS - 16).trimEnd()}\n\n[truncated]`
}
