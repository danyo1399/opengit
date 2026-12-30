/**
 * Unified per-bot Tasks domain: shared types, namespaced task IDs, canonical
 * kinds and statuses, safe target/summary sanitization helpers, active-task
 * indicator summaries, sorting, and cancel confirmation copy.
 *
 * Pure module free of Node, Electron, and DOM APIs so it can be shared between
 * main-process services, Desktop renderer, and Remote Web.
 *
 * Existing primitives (`jobs`, `cli_agent_watches`, `workflow_runs`, `bot.inbox`,
 * direct messaging, and channels) remain authoritative for execution/delivery;
 * this module defines the unified read-model contract and durable wait-task types.
 */

export const BOT_TASK_KINDS = [
  'direct_wait',
  'channel_wait',
  'cli_watch',
  'background_job',
  'workflow_run',
] as const

export type BotTaskKind = (typeof BOT_TASK_KINDS)[number]

export const BOT_TASK_ACTIVE_STATUSES = [
  'queued',
  'waiting',
  'running',
  'waiting_approval',
  'paused',
] as const

export const BOT_TASK_TERMINAL_STATUSES = [
  'completed',
  'failed',
  'cancelled',
  'timed_out',
] as const

export const BOT_TASK_STATUSES = [
  ...BOT_TASK_ACTIVE_STATUSES,
  ...BOT_TASK_TERMINAL_STATUSES,
] as const

export type BotTaskActiveStatus = (typeof BOT_TASK_ACTIVE_STATUSES)[number]
export type BotTaskTerminalStatus = (typeof BOT_TASK_TERMINAL_STATUSES)[number]
export type BotTaskStatus = (typeof BOT_TASK_STATUSES)[number]

export type BotTaskSourcePrefix = 'wait' | 'job' | 'watch' | 'workflow-run'

export const BOT_WAIT_TASK_KINDS = ['direct_wait', 'channel_wait'] as const
export type BotWaitTaskKind = (typeof BOT_WAIT_TASK_KINDS)[number]

/** Default retention age for terminal durable wait tasks (7 days). */
export const BOT_WAIT_TASK_RETENTION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** Default maximum retained terminal durable wait tasks per owning bot. */
export const BOT_WAIT_TASK_RETENTION_MAX_PER_BOT = 100

/** Default list limit for unified bot tasks queries. */
export const DEFAULT_BOT_TASKS_LIMIT = 50

/** Maximum list limit for unified bot tasks queries. */
export const MAX_BOT_TASKS_LIMIT = 200

const BOT_TASK_KIND_SET: ReadonlySet<string> = new Set(BOT_TASK_KINDS)
const BOT_TASK_STATUS_SET: ReadonlySet<string> = new Set(BOT_TASK_STATUSES)
const BOT_TASK_TERMINAL_SET: ReadonlySet<string> = new Set(BOT_TASK_TERMINAL_STATUSES)

export function isBotTaskKind(value: unknown): value is BotTaskKind {
  return typeof value === 'string' && BOT_TASK_KIND_SET.has(value)
}

export function isBotTaskStatus(value: unknown): value is BotTaskStatus {
  return typeof value === 'string' && BOT_TASK_STATUS_SET.has(value)
}

export function isTerminalBotTaskStatus(status: BotTaskStatus | string): status is BotTaskTerminalStatus {
  return BOT_TASK_TERMINAL_SET.has(status)
}

export function isActiveBotTaskStatus(status: BotTaskStatus | string): status is BotTaskActiveStatus {
  return isBotTaskStatus(status) && !BOT_TASK_TERMINAL_SET.has(status)
}

export function isBotWaitTaskKind(value: unknown): value is BotWaitTaskKind {
  return value === 'direct_wait' || value === 'channel_wait'
}

/** Build a stable opaque namespaced `taskId` for a backing source item. */
export function formatBotTaskId(source: BotTaskSourcePrefix, sourceId: string): string {
  return `${source}:${sourceId.trim()}`
}

export interface ParsedBotTaskId {
  source: BotTaskSourcePrefix
  sourceId: string
}

/** Parse a namespaced `taskId` (`wait:<id>`, `job:<id>`, `watch:<id>`, `workflow-run:<id>`). */
export function parseBotTaskId(taskId: unknown): ParsedBotTaskId | null {
  if (typeof taskId !== 'string') return null
  const trimmed = taskId.trim()
  if (!trimmed) return null
  const idx = trimmed.indexOf(':')
  if (idx <= 0 || idx === trimmed.length - 1) return null
  const prefix = trimmed.slice(0, idx)
  const sourceId = trimmed.slice(idx + 1).trim()
  if (!sourceId) return null
  if (prefix === 'wait' || prefix === 'job' || prefix === 'watch' || prefix === 'workflow-run') {
    return { source: prefix, sourceId }
  }
  return null
}

/** Persisted durable wait-task record stored in `bots.sqlite` (`bot_wait_tasks`). */
export interface BotWaitTaskRecord {
  id: string
  ownerBotId: string
  kind: BotWaitTaskKind
  targetBotId: string
  targetBotName: string
  channelId: string | null
  channelSeq: number | null
  responseChannelSeq: number | null
  sourceMessageId: string | null
  toolCallId: string | null
  targetInboxId: string | null
  targetMessageId: string | null
  targetTurnId: string | null
  chainId: string | null
  traceId: string | null
  parentTurnId: string | null
  summary: string
  status: BotTaskStatus
  outcome: string | null
  failureReason: string | null
  cancelledBy: string | null
  createdAt: number
  updatedAt: number
  startedAt: number | null
  finishedAt: number | null
}

export type BotTaskTargetKind = 'bot' | 'channel' | 'cli_agent' | 'job' | 'workflow'

/** Safe, path-free target descriptor for a unified task item. */
export interface BotTaskTarget {
  kind: BotTaskTargetKind
  id: string
  name: string
  secondaryLabel?: string | null
  avatarKind?: 'emoji' | 'image'
  avatarColor?: string
  avatarEmoji?: string
  avatarImageVersion?: string | null
  deleted?: boolean
}

/** Safe lineage and navigation references attached to a unified task item. */
export interface BotTaskRefs {
  sourceId: string
  targetBotId?: string | null
  channelId?: string | null
  channelSeq?: number | null
  responseChannelSeq?: number | null
  outgoingMessageId?: string | null
  cliAgentId?: string | null
  workflowId?: string | null
  workflowRunId?: string | null
  jobId?: string | null
  traceId?: string | null
  parentTurnId?: string | null
  targetTurnId?: string | null
  chainId?: string | null
}

/** Optional safe, path-free supplemental metadata on a task summary. */
export interface BotTaskMetadata {
  until?: string | null
  timeoutAt?: number | null
  deliveryStatus?: string | null
  waitReason?: string | null
  resultTone?: 'default' | 'warning'
}

/**
 * Shared sanitized DTO returned across Desktop IPC, Remote Web REST/SSE, and
 * bot tools (`list_tasks`, `get_task`, `cancel_task`).
 * Never includes raw payloads, secrets, command lines, file contents, or local paths.
 */
export interface BotTaskSummary {
  taskId: string
  kind: BotTaskKind
  status: BotTaskStatus
  ownerBotId: string
  title: string
  target: BotTaskTarget
  createdAt: number
  updatedAt: number
  startedAt: number | null
  finishedAt: number | null
  cancellable: boolean
  nonCancellableReason: string | null
  outcome: string | null
  error: string | null
  cancelledBy: string | null
  refs: BotTaskRefs
  metadata?: BotTaskMetadata
}

/** Compact top-task descriptor carried on bot list/roster summaries for waiting tooltips. */
export interface BotActiveTaskPreview {
  taskId: string
  kind: BotTaskKind
  status: BotTaskStatus
  title: string
  targetName: string
}

/** Lightweight active-task indicator summary embedded on `BotSummary` and channel participants. */
export interface BotActiveTasksSummary {
  activeCount: number
  waitingCount: number
  runningCount: number
  topTasks: BotActiveTaskPreview[]
}

export const EMPTY_BOT_ACTIVE_TASKS_SUMMARY: BotActiveTasksSummary = {
  activeCount: 0,
  waitingCount: 0,
  runningCount: 0,
  topTasks: [],
}

export interface BotTasksListOptions {
  /** When true, return only non-terminal tasks. */
  activeOnly?: boolean
  /** When false, exclude terminal tasks (defaults to true unless `activeOnly` is true). */
  includeTerminal?: boolean
  kinds?: BotTaskKind[]
  statuses?: BotTaskStatus[]
  limit?: number
  offset?: number
}

export interface BotTasksListResult {
  botId: string
  tasks: BotTaskSummary[]
  activeCount: number
  totalCount: number
  hasMore: boolean
  updatedAt: number
}

export interface BotTaskCancelEffect {
  waitCancelled?: boolean
  inboxRemoved?: boolean
  targetTurnAborted?: boolean
  targetTurnSkippedReason?: string | null
  sourceCancelled?: boolean
  cliAgentStillRunning?: boolean
}

export type BotTaskCancelOutcome = 'cancelled' | 'already_terminal' | 'partial' | 'failed'

export type BotTaskCancelErrorCode =
  | 'not_found'
  | 'access_denied'
  | 'invalid_input'
  | 'not_cancellable'
  | 'degraded'
  | 'cancel_failed'

export interface BotTaskCancelResult {
  ok: boolean
  taskId: string
  kind?: BotTaskKind
  status?: BotTaskStatus
  outcome: BotTaskCancelOutcome
  task?: BotTaskSummary | null
  effect?: BotTaskCancelEffect
  partialErrors?: string[]
  error?: string
  code?: BotTaskCancelErrorCode
}

export interface BotTasksChangedPayload {
  botId: string
  activeSummary: BotActiveTasksSummary
  reason: string
  at: number
}

export interface BotTaskCancelConfirmationCopy {
  title: string
  body: string
  note?: string
  confirmLabel: string
}

/** Strip POSIX/Windows absolute paths and control characters from task text for safe display. */
export function sanitizeBotTaskDisplayText(raw: string | null | undefined, maxLen = 200): string {
  if (typeof raw !== 'string') return ''
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    // Scrub Unix absolute paths (/Users/..., /home/..., /var/..., /tmp/..., /private/..., /opt/..., /etc/...)
    .replace(/(^|[\s("'`])\/(?:Users|home|var|tmp|private|opt|etc|Volumes|mnt|srv|root)\/[^\s"'`),;]+/g, '$1[path]')
    // Scrub Windows drive paths (C:\..., D:/...)
    .replace(/(^|[\s("'`])[A-Za-z]:[\\/][^\s"'`),;]+/g, '$1[path]')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

export function botTaskKindLabel(kind: BotTaskKind): string {
  switch (kind) {
    case 'direct_wait':
      return 'Direct wait'
    case 'channel_wait':
      return 'Channel wait'
    case 'cli_watch':
      return 'CLI watch'
    case 'background_job':
      return 'Background job'
    case 'workflow_run':
      return 'Workflow run'
  }
}

export function botTaskStatusLabel(status: BotTaskStatus): string {
  switch (status) {
    case 'queued':
      return 'Queued'
    case 'waiting':
      return 'Waiting'
    case 'running':
      return 'Running'
    case 'waiting_approval':
      return 'Waiting approval'
    case 'paused':
      return 'Paused'
    case 'completed':
      return 'Completed'
    case 'failed':
      return 'Failed'
    case 'cancelled':
      return 'Cancelled'
    case 'timed_out':
      return 'Timed out'
  }
}

/** Sort tasks: active tasks first (most recently updated), then terminal tasks (most recently finished/updated). */
export function sortBotTasks<T extends Pick<BotTaskSummary, 'taskId' | 'status' | 'createdAt' | 'updatedAt' | 'finishedAt'>>(
  tasks: readonly T[],
): T[] {
  return [...tasks].sort((a, b) => {
    const aActive = isActiveBotTaskStatus(a.status) ? 0 : 1
    const bActive = isActiveBotTaskStatus(b.status) ? 0 : 1
    if (aActive !== bActive) return aActive - bActive
    const aTime = aActive === 0 ? a.updatedAt : (a.finishedAt ?? a.updatedAt)
    const bTime = bActive === 0 ? b.updatedAt : (b.finishedAt ?? b.updatedAt)
    if (bTime !== aTime) return bTime - aTime
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt
    return a.taskId.localeCompare(b.taskId)
  })
}

/** Compute lightweight active-task indicator summary from a bot's unified task summaries. */
export function buildBotActiveTasksSummary(tasks: readonly BotTaskSummary[]): BotActiveTasksSummary {
  const active = sortBotTasks(tasks.filter((t) => isActiveBotTaskStatus(t.status)))
  if (active.length === 0) return EMPTY_BOT_ACTIVE_TASKS_SUMMARY
  let runningCount = 0
  let waitingCount = 0
  for (const task of active) {
    if (task.status === 'running') runningCount++
    else waitingCount++
  }
  return {
    activeCount: active.length,
    waitingCount,
    runningCount,
    topTasks: active.slice(0, 3).map((t) => ({
      taskId: t.taskId,
      kind: t.kind,
      status: t.status,
      title: t.title,
      targetName: t.target.name,
    })),
  }
}

/** Format concise accessible tooltip/summary describing what a bot is waiting on. */
export function formatBotActiveTasksTooltip(summary: BotActiveTasksSummary | null | undefined): string {
  if (!summary || summary.activeCount <= 0) return ''
  const head =
    summary.activeCount === 1
      ? 'Waiting on 1 active task'
      : `Waiting on ${summary.activeCount} active tasks`
  if (summary.topTasks.length === 0) return head
  const details = summary.topTasks.map(
    (t) => `${botTaskKindLabel(t.kind)} (${botTaskStatusLabel(t.status).toLowerCase()}): ${t.targetName}`,
  )
  const remainder = summary.activeCount - summary.topTasks.length
  if (remainder > 0) details.push(`+${remainder} more`)
  return `${head} · ${details.join('; ')}`
}

/** Format human-friendly elapsed time or duration from milliseconds. */
export function formatTaskDurationMs(durationMs: number): string {
  const safe = Math.max(0, Math.floor(durationMs))
  const totalSec = Math.floor(safe / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`
}

/** Build consistent Cancel confirmation dialog copy across Desktop and Remote Web (FR-10). */
export function buildCancelTaskConfirmationCopy(task: BotTaskSummary): BotTaskCancelConfirmationCopy {
  switch (task.kind) {
    case 'direct_wait':
      return {
        title: `Cancel direct wait on "${task.target.name}"?`,
        body: `This marks the wait task cancelled, removes the queued message if "${task.target.name}" has not started it yet, and stops "${task.target.name}" only if it is currently processing this exact request.`,
        note: 'Unrelated prompts, jobs, and active turns on the target bot will not be touched.',
        confirmLabel: 'Cancel task',
      }
    case 'channel_wait':
      return {
        title: `Cancel channel wait on "${task.target.name}"?`,
        body: `This marks the channel mention wait cancelled, removes the queued mention if "${task.target.name}" has not started it yet, and stops "${task.target.name}" only if it is currently processing that channel mention.`,
        note: 'Unrelated turns and queued events on the target bot will not be touched.',
        confirmLabel: 'Cancel task',
      }
    case 'cli_watch':
      return {
        title: `Cancel CLI watch on "${task.target.name}"?`,
        body: `This stops watching "${task.target.name}" so this bot will not receive a completion or timeout wake.`,
        note: 'The CLI agent session itself keeps running — stop the CLI agent separately if you want to terminate it.',
        confirmLabel: 'Cancel watch',
      }
    case 'background_job':
      return {
        title: `Cancel background job "${task.title}"?`,
        body: 'This cancels the queued or running background job via the background jobs service.',
        confirmLabel: 'Cancel job',
      }
    case 'workflow_run':
      return {
        title: `Cancel workflow run "${task.target.name}"?`,
        body: 'This cancels the active workflow run, aborting any running slice and clearing pending wait timers.',
        confirmLabel: 'Cancel run',
      }
  }
}

export function activeTasksSummaryEqual(
  a: BotActiveTasksSummary | null | undefined,
  b: BotActiveTasksSummary | null | undefined,
): boolean {
  const left = a ?? EMPTY_BOT_ACTIVE_TASKS_SUMMARY
  const right = b ?? EMPTY_BOT_ACTIVE_TASKS_SUMMARY
  if (
    left.activeCount !== right.activeCount ||
    left.waitingCount !== right.waitingCount ||
    left.runningCount !== right.runningCount ||
    left.topTasks.length !== right.topTasks.length
  ) {
    return false
  }
  for (let i = 0; i < left.topTasks.length; i++) {
    const l = left.topTasks[i]
    const r = right.topTasks[i]
    if (
      l.taskId !== r.taskId ||
      l.kind !== r.kind ||
      l.status !== r.status ||
      l.title !== r.title ||
      l.targetName !== r.targetName
    ) {
      return false
    }
  }
  return true
}
