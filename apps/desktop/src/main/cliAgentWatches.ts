/**
 * Durable one-shot CLI agent watches (`watch_cli_agent`, `list_cli_agent_watches`,
 * `cancel_cli_agent_watch`) backed by `cli_agent_watches` in `opengit.sqlite` (v12)
 * and durable completion wakes on `bot.cli-agent-watch.wake` -> `bot.inbox`.
 *
 * Lets a bot register a non-blocking watch on a managed CLI agent and end its
 * turn immediately instead of polling `wait_cli_agent` in a loop. Watches survive
 * app restarts, reconcile on startup, enforce one active watch per `(botId, cliAgentId)`,
 * evaluate transitions against `CliAgentRuntime`'s coherent status/activity/turn
 * state (ignoring boot-time `ready` per #152), fire exactly once, and deliver
 * bounded/sanitized wake summaries over the durable bot wake path.
 */
import { findAgentById } from '../shared/agents'
import { toolSummary } from '../shared/agentChat'
import {
  createChildQueuedLineage,
  parseBotQueuedLineage,
  sanitizeCauseRef,
  type BotQueuedLineage,
  type BotTurnLineage,
} from '../shared/botMetrics'
import {
  BOT_CLI_AGENT_WATCH_WAKE_QUEUE,
  DEFAULT_WATCH_TIMEOUT_SECONDS,
  MAX_WATCH_TIMEOUT_SECONDS,
  MIN_WATCH_TIMEOUT_SECONDS,
  VALID_CLI_AGENT_WATCH_UNTIL,
  isCliAgentWatchStatus,
  isCliAgentWatchUntil,
  sanitizeWatchText,
  truncateWatchText,
  type CliAgentWatchBaseline,
  type CliAgentWatchRecord,
  type CliAgentWatchStatus,
  type CliAgentWatchUntil,
  type CliAgentWatchWakeItem,
  type CliAgentWatchWakeMessageExcerpt,
  type CliAgentWatchWakeTurnSummary,
} from '../shared/cliAgentWatches'
import type { CliAgentMessageRecord, CliAgentTurnCompletionRecord } from '../shared/cliAgents'
import { generateUuidV7 } from '../shared/uuid'
import type { DeliverBackgroundWakeOutcome } from './botBackgroundJobs'
import type { BotTool, BotToolContext, BotToolRegistry, BotToolResult } from './botToolRegistry'
import type { CliAgentRuntime, CliAgentRuntimeSnapshot } from './cliAgentRuntime'
import type { CliAgentsService } from './cliAgents'
import type { SharedOpengitDb } from './db/opengitDb'
import { withTransaction, type SqliteDatabase } from './db/sqlite'
import { logger } from './log'
import { redact } from './logFile'
import type { QueueConsumerHandle, QueuesService } from './queues'

const log = logger('cli-agent-watches')

export const CLI_AGENT_WATCH_READ_TOOL_NAMES = ['list_cli_agent_watches'] as const
export const CLI_AGENT_WATCH_MUTATING_TOOL_NAMES = ['watch_cli_agent', 'cancel_cli_agent_watch'] as const
export const CLI_AGENT_WATCH_TOOL_NAMES = [
  ...CLI_AGENT_WATCH_READ_TOOL_NAMES,
  ...CLI_AGENT_WATCH_MUTATING_TOOL_NAMES,
] as const

/** Clamp Node timer delays below the 32-bit signed integer limit (~24.8 days). */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Default coalescing window (ms) for combining near-simultaneous watch wakes for one bot. */
export const DEFAULT_CLI_AGENT_WATCH_COALESCE_MS = 150

/** Default retention age for terminal watch records (7 days). */
export const DEFAULT_WATCH_TERMINAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/** Default maximum retained terminal watch records per bot. */
export const DEFAULT_WATCH_MAX_TERMINAL_PER_BOT = 200

/** Default grace period when a live terminal just disappeared before `agent_exited` commits. */
const DEFAULT_TEARDOWN_GRACE_MS = 60

/** Periodic transcript sync interval for active watches on live non-hook harnesses. */
const DEFAULT_NON_HOOK_POLL_MS = 1_000

/** Periodic terminal watch pruning interval (1 hour). */
const DEFAULT_PRUNE_INTERVAL_MS = 60 * 60 * 1000

export type DeliverCliAgentWatchWakeOutcome = DeliverBackgroundWakeOutcome

export interface CreateCliAgentWatchServiceOptions {
  sharedDb: SharedOpengitDb
  queues: QueuesService
  cliAgents: Pick<CliAgentsService, 'cliAgentsApi' | 'isRecordingEnabled' | 'getSyncStateInfo' | 'syncAgentTranscript'>
  runtime: Pick<CliAgentRuntime, 'getSessionSnapshot' | 'onSessionChange'>
  /** Resolve bot metadata (`botName`, `homeDir`) for a `botId`, or `null` if unknown/deleted. */
  getBotContext: (botId: string) => { botId: string; botName: string; homeDir: string } | null
  /** Deliver one or more coalesced watch wakes to a bot via the durable inbox wake path. */
  deliverWake: (botId: string, items: readonly CliAgentWatchWakeItem[]) => Promise<DeliverCliAgentWatchWakeOutcome>
  /** Optional snapshot of the active turn lineage for `botId` when registering a CLI agent watch. */
  getActiveTurnLineage?: (botId: string) => BotTurnLineage | null
  /** Injectable clock (defaults to `Date.now`). */
  now?: () => number
  /** Coalescing delay window in ms before delivering wakes (default 150ms; 0 disables delay). */
  coalesceWindowMs?: number
  /** Retention window for terminal watch rows in ms (default 7 days). */
  terminalRetentionMs?: number
  /** Max retained terminal watch rows per bot (default 200). */
  maxTerminalPerBot?: number
  /** Teardown grace period (ms) when a live terminal disappears before `agent_exited` commits. */
  teardownGraceMs?: number
  /** Non-hook transcript poll interval (ms) while an active watch targets a non-hook harness. */
  nonHookPollMs?: number
  /** Optional retention pruning interval (ms); 0 disables periodic pruning timer. */
  pruneIntervalMs?: number
}

export interface WatchRegistrationInput {
  botId: string
  cliAgentId: string
  until?: CliAgentWatchUntil
  timeoutSeconds?: number
  /** Optional internal millisecond timeout override (for fast deterministic unit tests). */
  timeoutMs?: number
}

export type WatchRegistrationResult =
  | {
      ok: true
      matched: true
      watchId: null
      cliAgentId: string
      until: CliAgentWatchUntil
      timeoutSeconds: number
      timeoutAt: null
      expiresAt: null
      replacedWatchId: string | null
      snapshot: CliAgentRuntimeSnapshot
      recentMessages: CliAgentMessageRecord[]
      recentTurnCompletions: CliAgentTurnCompletionRecord[]
      recordingEnabled: boolean
    }
  | {
      ok: true
      matched: false
      watch: CliAgentWatchRecord
      replacedWatchId: string | null
      snapshot: CliAgentRuntimeSnapshot
    }
  | {
      ok: false
      code: 'invalid_input' | 'not_found' | 'ended' | 'degraded'
      message: string
    }

export type WatchCancelResult =
  | {
      ok: true
      cancelled: boolean
      alreadyTerminal: boolean
      watch: CliAgentWatchRecord
    }
  | {
      ok: false
      code: 'invalid_input' | 'not_found' | 'access_denied' | 'degraded'
      message: string
    }

export interface CliAgentWatchService {
  /** Phase 1: register the durable `bot.cli-agent-watch.wake` consumer before `queues.start()`. */
  register(): void
  /** Register `watch_cli_agent`, `list_cli_agent_watches`, and `cancel_cli_agent_watch` into `registry`. */
  registerTools(registry: BotToolRegistry): void
  /** Phase 2: attach runtime listeners, reconcile persisted active watches on startup, arm timers, and prune terminal rows. */
  start(): Promise<void>
  /** Register a durable one-shot watch (or return `matched: true` immediately if already satisfied). */
  registerWatch(input: WatchRegistrationInput): Promise<WatchRegistrationResult>
  /** List watches owned by `botId` (active only by default; include recent terminal when `includeExpired: true`). */
  listWatches(options: {
    botId: string
    cliAgentId?: string
    includeExpired?: boolean
    limit?: number
  }): CliAgentWatchRecord[]
  /** Cancel an active watch owned by `botId` (idempotent when already terminal; no wake). */
  cancelWatch(options: { botId: string; watchId: string }): WatchCancelResult
  /** Fetch a single watch record by ID (internal/testing helper). */
  getWatch(watchId: string): CliAgentWatchRecord | null
  /** Cancel all active watches for a deleted bot and purge pending wake queue entries. */
  onBotDeleted(botId: string): number
  /** Force immediate check of due timeouts (useful with injectable fake clocks in unit tests). */
  checkTimeouts(): Promise<number>
  /** Prune old/excess terminal watch records (never deletes `active` watches). */
  pruneTerminalWatches(): number
  /** Return whether an internal timeout timer is currently armed (for zero-idle-timer tests). */
  hasArmedTimeoutTimer(): boolean
  /** Unsubscribe listeners, cancel timers, and stop the wake consumer cleanly (preserving active watches in SQLite). */
  shutdown(): void
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
}

function stringParam(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function isoTime(epochMs: number | null | undefined): string | null {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs) || epochMs <= 0) return null
  return new Date(epochMs).toISOString()
}

function sanitizeAndRedact(text: string): string {
  return redact(sanitizeWatchText(text))
}

function sanitizeNullable(text: string | null | undefined): string | null {
  if (typeof text !== 'string') return null
  const cleaned = sanitizeAndRedact(text)
  return cleaned.length > 0 ? cleaned : null
}

function parseBaselineJson(raw: unknown): CliAgentWatchBaseline | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as Partial<CliAgentWatchBaseline>
    if (!parsed || typeof parsed !== 'object') return null
    return {
      status: parsed.status === 'working' ? 'working' : 'idle',
      lifecycle:
        parsed.lifecycle === 'starting' ||
        parsed.lifecycle === 'working' ||
        parsed.lifecycle === 'idle' ||
        parsed.lifecycle === 'ended'
          ? parsed.lifecycle
          : 'idle',
      startupState:
        parsed.startupState === 'starting' || parsed.startupState === 'booting' || parsed.startupState === 'ready'
          ? parsed.startupState
          : null,
      pendingTurn: Boolean(parsed.pendingTurn),
      activity: typeof parsed.activity === 'string' ? parsed.activity : null,
      liveActivity: typeof parsed.liveActivity === 'string' ? (parsed.liveActivity as CliAgentWatchBaseline['liveActivity']) : null,
      live: Boolean(parsed.live),
      endedAt: typeof parsed.endedAt === 'number' && Number.isFinite(parsed.endedAt) ? parsed.endedAt : null,
      lastSeq: typeof parsed.lastSeq === 'number' && Number.isFinite(parsed.lastSeq) ? parsed.lastSeq : 0,
      latestTurnCompletedSeq:
        typeof parsed.latestTurnCompletedSeq === 'number' && Number.isFinite(parsed.latestTurnCompletedSeq)
          ? parsed.latestTurnCompletedSeq
          : 0,
      messageCount: typeof parsed.messageCount === 'number' && Number.isFinite(parsed.messageCount) ? parsed.messageCount : 0,
      ...(parseBotQueuedLineage(parsed.lineage) ? { lineage: parseBotQueuedLineage(parsed.lineage) } : {}),
    }
  } catch {
    return null
  }
}

function rowToWatchRecord(row: Record<string, unknown>): CliAgentWatchRecord {
  const until: CliAgentWatchUntil = isCliAgentWatchUntil(row.until_condition) ? row.until_condition : 'turn_complete'
  const status: CliAgentWatchStatus = isCliAgentWatchStatus(row.status) ? row.status : 'cancelled'
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    cliAgentId: String(row.cli_agent_id),
    until,
    status,
    timeoutSeconds: Number(row.timeout_seconds ?? DEFAULT_WATCH_TIMEOUT_SECONDS),
    timeoutAt: Number(row.timeout_at ?? 0),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    firedAt: row.fired_at === null || row.fired_at === undefined ? null : Number(row.fired_at),
    baseline: parseBaselineJson(row.baseline_json),
    lastObservedSeq: Number(row.last_observed_seq ?? 0),
    lastObservedStatus: typeof row.last_observed_status === 'string' ? row.last_observed_status : null,
    lastObservedActivity: typeof row.last_observed_activity === 'string' ? row.last_observed_activity : null,
    fireReason: typeof row.fire_reason === 'string' ? row.fire_reason : null,
  }
}

function baselineFromSnapshot(snap: CliAgentRuntimeSnapshot): CliAgentWatchBaseline {
  return {
    status: snap.status,
    lifecycle: snap.lifecycle,
    startupState: snap.startupState,
    pendingTurn: snap.pendingTurn,
    activity: snap.activity,
    liveActivity: snap.liveActivity,
    live: snap.live,
    endedAt: snap.record.endedAt,
    lastSeq: snap.record.lastSeq,
    latestTurnCompletedSeq: snap.latestTurnCompletedSeq,
    messageCount: snap.record.messageCount,
  }
}

/**
 * Pure predicate matching #152 `wait_cli_agent` completion semantics:
 * - Ended/non-live session -> complete.
 * - Still `starting` or `booting` -> NOT complete.
 * - Pending initial task or follow-up turn (including after boot-time `SessionStart`/`ready`) -> NOT complete.
 * - Live, ready, idle, and neither `working` nor `waiting` -> complete (covers `done`, `failed`, and interactive no-task `ready`).
 */
export function isSnapshotTurnComplete(snap: CliAgentRuntimeSnapshot): boolean {
  if (snap.record.endedAt !== null || !snap.live) return true
  if (snap.startupState === 'starting' || snap.startupState === 'booting') return false
  if (snap.pendingTurn) return false
  return snap.status === 'idle' && snap.liveActivity !== 'working' && snap.liveActivity !== 'waiting'
}

export function isWatchAlreadySatisfied(until: CliAgentWatchUntil, snap: CliAgentRuntimeSnapshot): boolean {
  switch (until) {
    case 'turn_complete':
      return isSnapshotTurnComplete(snap)
    case 'waiting':
      return snap.live && snap.liveActivity === 'waiting'
    case 'ended':
      return snap.record.endedAt !== null || !snap.live
    case 'status_change':
      return false
  }
}

export interface WatchConditionEvaluation {
  shouldFire: boolean
  outcome: 'matched' | 'ended'
  reason: string
}

export function evaluateWatchCondition(
  watch: Pick<CliAgentWatchRecord, 'until' | 'baseline'>,
  snap: CliAgentRuntimeSnapshot,
): WatchConditionEvaluation {
  const isEnded = snap.record.endedAt !== null || !snap.live
  switch (watch.until) {
    case 'turn_complete': {
      if (isEnded) {
        return {
          shouldFire: true,
          outcome: 'ended',
          reason: snap.record.exitReason ? `Session ended (${snap.record.exitReason})` : 'Session ended',
        }
      }
      if (isSnapshotTurnComplete(snap)) {
        const failed = snap.liveActivity === 'failed'
        return {
          shouldFire: true,
          outcome: 'matched',
          reason: failed ? 'Turn failed' : snap.liveActivity ? `Turn completed (${snap.liveActivity})` : 'Turn completed',
        }
      }
      return { shouldFire: false, outcome: 'matched', reason: '' }
    }
    case 'waiting': {
      if (snap.live && snap.liveActivity === 'waiting') {
        return {
          shouldFire: true,
          outcome: 'matched',
          reason: snap.activity ? `Waiting for input/approval (${snap.activity})` : 'Waiting for input/approval',
        }
      }
      if (isEnded) {
        return {
          shouldFire: true,
          outcome: 'ended',
          reason: snap.record.exitReason
            ? `Session ended before waiting (${snap.record.exitReason})`
            : 'Session ended before entering waiting state',
        }
      }
      return { shouldFire: false, outcome: 'matched', reason: '' }
    }
    case 'ended': {
      if (isEnded) {
        return {
          shouldFire: true,
          outcome: 'ended',
          reason: snap.record.exitReason ? `Session ended (${snap.record.exitReason})` : 'Session ended',
        }
      }
      return { shouldFire: false, outcome: 'matched', reason: '' }
    }
    case 'status_change': {
      const base = watch.baseline
      if (!base) {
        if (isEnded) {
          return { shouldFire: true, outcome: 'ended', reason: 'Session ended' }
        }
        return { shouldFire: false, outcome: 'matched', reason: '' }
      }
      const changes: string[] = []
      if (snap.lifecycle !== base.lifecycle) changes.push(`lifecycle ${base.lifecycle} -> ${snap.lifecycle}`)
      else if (snap.status !== base.status) changes.push(`status ${base.status} -> ${snap.status}`)
      if (snap.liveActivity !== base.liveActivity) {
        changes.push(`activity ${base.liveActivity ?? 'none'} -> ${snap.liveActivity ?? 'none'}`)
      }
      if (snap.startupState !== base.startupState) {
        changes.push(`startup ${base.startupState ?? 'none'} -> ${snap.startupState ?? 'none'}`)
      }
      if (snap.pendingTurn !== base.pendingTurn) {
        changes.push(`pendingTurn ${base.pendingTurn} -> ${snap.pendingTurn}`)
      }
      if ((snap.activity ?? null) !== (base.activity ?? null) && changes.length === 0) {
        changes.push(`detail changed to "${snap.activity ?? 'none'}"`)
      }
      if (snap.live !== base.live && changes.length === 0) {
        changes.push(`live ${base.live} -> ${snap.live}`)
      }
      if (snap.record.endedAt !== base.endedAt && changes.length === 0) {
        changes.push('session ended')
      }
      if (snap.latestTurnCompletedSeq > base.latestTurnCompletedSeq) {
        changes.push('turn completed')
      }
      if (changes.length > 0) {
        return {
          shouldFire: true,
          outcome: isEnded && !base.endedAt ? 'ended' : 'matched',
          reason: changes.join(', '),
        }
      }
      return { shouldFire: false, outcome: 'matched', reason: '' }
    }
  }
}

function buildMessageExcerpt(msg: CliAgentMessageRecord): CliAgentWatchWakeMessageExcerpt {
  let rawText = ''
  switch (msg.kind) {
    case 'text':
    case 'thinking':
      rawText = msg.text
      break
    case 'tool_call':
      rawText = msg.toolInput ?? msg.text
      break
    case 'tool_result':
      rawText = msg.toolOutput ?? msg.error ?? msg.text
      break
  }
  return {
    id: msg.id,
    role: msg.role,
    kind: msg.kind,
    text: truncateWatchText(sanitizeAndRedact(rawText), 500),
    ...(msg.toolName ? { toolName: msg.toolName } : {}),
    ...(msg.status ? { status: msg.status } : {}),
    at: msg.at,
  }
}

function buildTurnSummary(tc: CliAgentTurnCompletionRecord): CliAgentWatchWakeTurnSummary {
  return {
    eventSeq: tc.eventSeq,
    turnId: tc.turnId,
    status: tc.status,
    error: tc.error ? truncateWatchText(sanitizeAndRedact(tc.error), 300) : null,
    at: tc.at,
  }
}

function formatWatchListLine(watch: CliAgentWatchRecord): string {
  const deadline = isoTime(watch.timeoutAt) ?? String(watch.timeoutAt)
  const created = isoTime(watch.createdAt) ?? String(watch.createdAt)
  const firedPart = watch.firedAt ? ` | fired: ${isoTime(watch.firedAt) ?? watch.firedAt}` : ''
  const reasonPart = watch.fireReason ? ` (${sanitizeAndRedact(watch.fireReason)})` : ''
  return `- ${watch.id} | agent=${watch.cliAgentId} | until=${watch.until} | status=${watch.status}${reasonPart} | expires=${deadline} | created=${created}${firedPart}`
}

function watchRecordToToolDetail(watch: CliAgentWatchRecord): Record<string, unknown> {
  return {
    watchId: watch.id,
    cliAgentId: watch.cliAgentId,
    until: watch.until,
    status: watch.status,
    timeoutSeconds: watch.timeoutSeconds,
    timeoutAt: watch.timeoutAt,
    expiresAt: isoTime(watch.timeoutAt),
    createdAt: watch.createdAt,
    updatedAt: watch.updatedAt,
    firedAt: watch.firedAt,
    fireReason: sanitizeNullable(watch.fireReason),
    lastObservedSeq: watch.lastObservedSeq,
    lastObservedStatus: watch.lastObservedStatus,
    lastObservedActivity: sanitizeNullable(watch.lastObservedActivity),
  }
}

function errorResult(message: string, details: Record<string, unknown> = {}): BotToolResult {
  return {
    text: sanitizeAndRedact(message),
    details: { error: true, ...details },
    isError: true,
  }
}

function abortedResult(): BotToolResult {
  return { text: 'Aborted.', details: { aborted: true } }
}

/**
 * Create the durable CLI agent watch service coordinating `cli_agent_watches`
 * in `opengit.sqlite` and `bot.cli-agent-watch.wake` -> `bot.inbox` wakes.
 */
export function createCliAgentWatchService(options: CreateCliAgentWatchServiceOptions): CliAgentWatchService {
  const now = options.now ?? Date.now
  const coalesceWindowMs =
    options.coalesceWindowMs !== undefined && Number.isFinite(options.coalesceWindowMs) && options.coalesceWindowMs >= 0
      ? Math.floor(options.coalesceWindowMs)
      : DEFAULT_CLI_AGENT_WATCH_COALESCE_MS
  const terminalRetentionMs =
    options.terminalRetentionMs !== undefined && Number.isFinite(options.terminalRetentionMs) && options.terminalRetentionMs >= 0
      ? Math.floor(options.terminalRetentionMs)
      : DEFAULT_WATCH_TERMINAL_RETENTION_MS
  const maxTerminalPerBot =
    options.maxTerminalPerBot !== undefined && Number.isFinite(options.maxTerminalPerBot) && options.maxTerminalPerBot >= 0
      ? Math.floor(options.maxTerminalPerBot)
      : DEFAULT_WATCH_MAX_TERMINAL_PER_BOT
  const teardownGraceMs =
    options.teardownGraceMs !== undefined && Number.isFinite(options.teardownGraceMs) && options.teardownGraceMs >= 0
      ? Math.floor(options.teardownGraceMs)
      : DEFAULT_TEARDOWN_GRACE_MS
  const nonHookPollMs =
    options.nonHookPollMs !== undefined && Number.isFinite(options.nonHookPollMs) && options.nonHookPollMs >= 20
      ? Math.floor(options.nonHookPollMs)
      : DEFAULT_NON_HOOK_POLL_MS
  const pruneIntervalMs =
    options.pruneIntervalMs !== undefined && Number.isFinite(options.pruneIntervalMs) && options.pruneIntervalMs >= 0
      ? Math.floor(options.pruneIntervalMs)
      : DEFAULT_PRUNE_INTERVAL_MS

  let registered = false
  let started = false
  let shutDown = false
  let wakeConsumer: QueueConsumerHandle | null = null
  let unsubRuntime: (() => void) | null = null
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null
  let nonHookPollTimer: ReturnType<typeof setInterval> | null = null
  let pruneTimer: ReturnType<typeof setInterval> | null = null

  const firingWatchIds = new Set<string>()
  const pendingEvaluationAgents = new Set<string>()
  const evaluatingAgents = new Set<string>()
  const teardownTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const teardownGraceElapsed = new Set<string>()

  function getRawDb(): SqliteDatabase | null {
    if (shutDown) return null
    return options.sharedDb.getRawDb()
  }

  function listActiveWatchesFromDb(db: SqliteDatabase, cliAgentId?: string): CliAgentWatchRecord[] {
    const rows = cliAgentId
      ? db
          .prepare(
            "SELECT * FROM cli_agent_watches WHERE status = 'active' AND cli_agent_id = ? ORDER BY created_at ASC, id ASC",
          )
          .all(cliAgentId)
      : db
          .prepare("SELECT * FROM cli_agent_watches WHERE status = 'active' ORDER BY timeout_at ASC, id ASC")
          .all()
    return rows.map(rowToWatchRecord)
  }

  function clearTimeoutTimer(): void {
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer)
      timeoutTimer = null
    }
  }

  function clearNonHookPollTimer(): void {
    if (nonHookPollTimer !== null) {
      clearInterval(nonHookPollTimer)
      nonHookPollTimer = null
    }
  }

  function clearTeardownTimer(agentId: string): void {
    const timer = teardownTimers.get(agentId)
    if (timer !== undefined) {
      clearTimeout(timer)
      teardownTimers.delete(agentId)
    }
    teardownGraceElapsed.delete(agentId)
  }

  function scheduleNextTimeout(): void {
    clearTimeoutTimer()
    if (shutDown || !started) return
    const db = getRawDb()
    if (!db) return
    const row = db
      .prepare("SELECT MIN(timeout_at) AS next_timeout FROM cli_agent_watches WHERE status = 'active'")
      .get()
    const nextTimeout =
      row?.next_timeout === null || row?.next_timeout === undefined ? null : Number(row.next_timeout)
    if (nextTimeout === null || !Number.isFinite(nextTimeout)) return
    const delayMs = Math.max(0, Math.min(MAX_TIMER_DELAY_MS, nextTimeout - now()))
    timeoutTimer = setTimeout(() => {
      timeoutTimer = null
      void checkTimeouts()
    }, delayMs)
    timeoutTimer.unref?.()
  }

  function syncNonHookPollTimer(): void {
    if (shutDown || !started) {
      clearNonHookPollTimer()
      return
    }
    const db = getRawDb()
    if (!db) {
      clearNonHookPollTimer()
      return
    }
    const active = listActiveWatchesFromDb(db)
    const needsPoll = active.some((watch) => {
      const syncInfo = options.cliAgents.getSyncStateInfo(watch.cliAgentId)
      return Boolean(syncInfo?.hasTranscript)
    })
    if (!needsPoll) {
      clearNonHookPollTimer()
      return
    }
    if (nonHookPollTimer !== null) return
    nonHookPollTimer = setInterval(() => {
      if (shutDown || !started) {
        clearNonHookPollTimer()
        return
      }
      const currentDb = getRawDb()
      if (!currentDb) {
        clearNonHookPollTimer()
        return
      }
      const activeWatches = listActiveWatchesFromDb(currentDb)
      const agentIds = new Set<string>()
      for (const w of activeWatches) {
        if (options.cliAgents.getSyncStateInfo(w.cliAgentId)?.hasTranscript) {
          agentIds.add(w.cliAgentId)
        }
      }
      if (agentIds.size === 0) {
        clearNonHookPollTimer()
        return
      }
      for (const agentId of agentIds) {
        void (async () => {
          const snap = await options.runtime.getSessionSnapshot(agentId)
          if (!snap || !snap.live || snap.hasSeenHook) return
          await options.cliAgents.syncAgentTranscript(agentId).catch(() => undefined)
          if (!shutDown) triggerAgentEvaluation(agentId)
        })()
      }
    }, nonHookPollMs)
    nonHookPollTimer.unref?.()
  }

  async function readRecentExcerpts(
    cliAgentId: string,
    isEnded: boolean,
  ): Promise<{
    recentMessages: CliAgentMessageRecord[]
    recentTurnCompletions: CliAgentTurnCompletionRecord[]
  }> {
    await options.cliAgents.syncAgentTranscript(cliAgentId, { isFinal: isEnded }).catch(() => undefined)
    const page = await options.cliAgents.cliAgentsApi
      .messages(cliAgentId, { order: 'desc', limit: 4 })
      .catch(() => ({
        messages: [] as CliAgentMessageRecord[],
        hasMore: false,
        nextAfterId: null,
        turnCompletions: [] as CliAgentTurnCompletionRecord[],
      }))
    return {
      recentMessages: [...page.messages].reverse(),
      recentTurnCompletions: (page.turnCompletions ?? []).slice(-3),
    }
  }

  function transitionWatchTerminal(
    db: SqliteDatabase,
    watchId: string,
    nextStatus: Exclude<CliAgentWatchStatus, 'active'>,
    fields: {
      firedAt: number | null
      lastObservedSeq: number
      lastObservedStatus: string | null
      lastObservedActivity: string | null
      fireReason: string | null
    },
  ): boolean {
    const ts = now()
    const res = db
      .prepare(
        `UPDATE cli_agent_watches
         SET status = ?,
             updated_at = ?,
             fired_at = ?,
             last_observed_seq = ?,
             last_observed_status = ?,
             last_observed_activity = ?,
             fire_reason = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(
        nextStatus,
        ts,
        fields.firedAt,
        fields.lastObservedSeq,
        fields.lastObservedStatus,
        fields.lastObservedActivity,
        fields.fireReason,
        watchId,
      )
    return Number(res.changes) > 0
  }

  async function fireWatch(
    watch: CliAgentWatchRecord,
    params: {
      nextStatus: 'fired' | 'timed-out'
      outcome: 'matched' | 'ended' | 'timed-out'
      timedOut: boolean
      triggerReason: string
      initialSnapshot: CliAgentRuntimeSnapshot
    },
  ): Promise<boolean> {
    if (shutDown) return false
    if (firingWatchIds.has(watch.id)) return false
    firingWatchIds.add(watch.id)
    try {
      const isEnded = params.initialSnapshot.record.endedAt !== null || !params.initialSnapshot.live
      const { recentMessages, recentTurnCompletions } = await readRecentExcerpts(watch.cliAgentId, isEnded)
      if (shutDown) return false

      // Re-fetch post-sync snapshot so exit details, message counts, and activity are fully coherent.
      const finalSnap = (await options.runtime.getSessionSnapshot(watch.cliAgentId)) ?? params.initialSnapshot
      const firedAt = now()

      const db = getRawDb()
      if (!db) return false

      const transitioned = withTransaction(
        db,
        () =>
          transitionWatchTerminal(db, watch.id, params.nextStatus, {
            firedAt,
            lastObservedSeq: finalSnap.record.lastSeq,
            lastObservedStatus: finalSnap.status,
            lastObservedActivity: sanitizeNullable(finalSnap.activity),
            fireReason: truncateWatchText(sanitizeAndRedact(params.triggerReason), 240),
          }),
        'IMMEDIATE',
      )

      if (!transitioned) {
        return false
      }

      const known = findAgentById(finalSnap.record.harnessId)
      const agentName = finalSnap.record.config?.agentName || known?.name || finalSnap.record.harnessId
      const recordingEnabled = options.cliAgents.isRecordingEnabled()
      const watchLineage = watch.baseline?.lineage
        ? {
            ...watch.baseline.lineage,
            causeKind: 'cli_agent_watch' as const,
            causeRef: sanitizeCauseRef(`watch:${watch.id}/agent:${watch.cliAgentId}`),
          }
        : undefined

      const wakeItem: CliAgentWatchWakeItem = {
        watchId: watch.id,
        botId: watch.botId,
        cliAgentId: watch.cliAgentId,
        harnessId: finalSnap.record.harnessId,
        agentName: truncateWatchText(sanitizeAndRedact(agentName), 80),
        sessionName: finalSnap.record.sessionName
          ? truncateWatchText(sanitizeAndRedact(finalSnap.record.sessionName), 120)
          : null,
        taskPreview: finalSnap.record.task
          ? truncateWatchText(sanitizeAndRedact(finalSnap.record.task.replace(/\s+/g, ' ')), 200)
          : null,
        repoPath: finalSnap.record.repoPath,
        worktreePath: finalSnap.record.worktreePath,
        cwd: finalSnap.record.cwd,
        branch: finalSnap.record.branch ? truncateWatchText(sanitizeAndRedact(finalSnap.record.branch), 120) : null,
        until: watch.until,
        outcome: params.outcome,
        timedOut: params.timedOut,
        triggerReason: truncateWatchText(sanitizeAndRedact(params.triggerReason), 200),
        status: finalSnap.status,
        lifecycle: finalSnap.lifecycle,
        activity: finalSnap.activity ? truncateWatchText(sanitizeAndRedact(finalSnap.activity), 200) : null,
        liveActivity: finalSnap.liveActivity,
        exitCode: finalSnap.record.exitCode,
        exitReason: finalSnap.record.exitReason
          ? truncateWatchText(sanitizeAndRedact(finalSnap.record.exitReason), 160)
          : null,
        resumable: finalSnap.resumable,
        recordingEnabled,
        messageCount: finalSnap.record.messageCount,
        durationMs: Math.max(0, firedAt - watch.createdAt),
        firedAt,
        recentTurnCompletions: recentTurnCompletions.map(buildTurnSummary),
        recentMessages: recentMessages.map(buildMessageExcerpt),
        ...(watchLineage ? { lineage: watchLineage } : {}),
      }

      try {
        options.queues.push(BOT_CLI_AGENT_WATCH_WAKE_QUEUE, wakeItem, {
          partitionKey: `bot:${watch.botId}`,
          dedupeKey: `cli-agent-watch-wake:${watch.id}`,
          ...(coalesceWindowMs > 0 ? { delayMs: coalesceWindowMs } : {}),
          maxAttempts: 3,
        })
      } catch (error) {
        log.warn('failed to enqueue CLI agent watch wake', {
          watchId: watch.id,
          botId: watch.botId,
          cliAgentId: watch.cliAgentId,
          error,
        })
      }

      scheduleNextTimeout()
      syncNonHookPollTimer()
      return true
    } finally {
      firingWatchIds.delete(watch.id)
    }
  }

  async function evaluateActiveWatchesForAgent(agentId: string): Promise<void> {
    if (shutDown) return
    const db = getRawDb()
    if (!db) return

    const active = listActiveWatchesFromDb(db, agentId)
    if (active.length === 0) return

    const snap = await options.runtime.getSessionSnapshot(agentId)
    if (shutDown) return
    if (!snap) {
      // CLI agent record disappeared; clean up any lingering active watches without waking.
      const currentDb = getRawDb()
      if (!currentDb) return
      withTransaction(
        currentDb,
        () => {
          for (const watch of active) {
            transitionWatchTerminal(currentDb, watch.id, 'cancelled', {
              firedAt: null,
              lastObservedSeq: watch.lastObservedSeq,
              lastObservedStatus: watch.lastObservedStatus,
              lastObservedActivity: watch.lastObservedActivity,
              fireReason: 'agent_missing',
            })
          }
        },
        'IMMEDIATE',
      )
      scheduleNextTimeout()
      syncNonHookPollTimer()
      return
    }

    // Brief teardown grace if a previously live terminal vanished before `agent_exited` finished committing.
    const anyWasLive = active.some((w) => w.baseline?.live === true)
    if (anyWasLive && !snap.live && snap.record.endedAt === null && teardownGraceMs > 0) {
      if (!teardownGraceElapsed.has(agentId)) {
        if (!teardownTimers.has(agentId)) {
          const timer = setTimeout(() => {
            teardownTimers.delete(agentId)
            teardownGraceElapsed.add(agentId)
            triggerAgentEvaluation(agentId)
          }, teardownGraceMs)
          timer.unref?.()
          teardownTimers.set(agentId, timer)
        }
        return
      }
    } else {
      clearTeardownTimer(agentId)
    }

    for (const watch of active) {
      if (shutDown) return
      if (!options.getBotContext(watch.botId)) {
        const currentDb = getRawDb()
        if (currentDb) {
          withTransaction(
            currentDb,
            () =>
              transitionWatchTerminal(currentDb, watch.id, 'cancelled', {
                firedAt: null,
                lastObservedSeq: snap.record.lastSeq,
                lastObservedStatus: snap.status,
                lastObservedActivity: sanitizeNullable(snap.activity),
                fireReason: 'bot_deleted',
              }),
            'IMMEDIATE',
          )
        }
        continue
      }

      const evaluated = evaluateWatchCondition(watch, snap)
      if (!evaluated.shouldFire) continue

      await fireWatch(watch, {
        nextStatus: 'fired',
        outcome: evaluated.outcome,
        timedOut: false,
        triggerReason: evaluated.reason,
        initialSnapshot: snap,
      })
    }

    scheduleNextTimeout()
    syncNonHookPollTimer()
  }

  function triggerAgentEvaluation(agentId: string): void {
    if (shutDown || !started) return
    if (evaluatingAgents.has(agentId)) {
      pendingEvaluationAgents.add(agentId)
      return
    }
    evaluatingAgents.add(agentId)
    void (async () => {
      try {
        do {
          pendingEvaluationAgents.delete(agentId)
          await evaluateActiveWatchesForAgent(agentId)
        } while (pendingEvaluationAgents.has(agentId) && !shutDown)
      } catch (error) {
        log.warn('CLI agent watch evaluation failed', { agentId, error })
      } finally {
        evaluatingAgents.delete(agentId)
      }
    })()
  }

  async function checkTimeouts(): Promise<number> {
    if (shutDown) return 0
    const db = getRawDb()
    if (!db) return 0

    const currentTs = now()
    const dueRows = db
      .prepare(
        "SELECT * FROM cli_agent_watches WHERE status = 'active' AND timeout_at <= ? ORDER BY timeout_at ASC, id ASC",
      )
      .all(currentTs)
      .map(rowToWatchRecord)

    let firedCount = 0
    for (const watch of dueRows) {
      if (shutDown) break
      if (!options.getBotContext(watch.botId)) {
        const currentDb = getRawDb()
        if (currentDb) {
          withTransaction(
            currentDb,
            () =>
              transitionWatchTerminal(currentDb, watch.id, 'cancelled', {
                firedAt: null,
                lastObservedSeq: watch.lastObservedSeq,
                lastObservedStatus: watch.lastObservedStatus,
                lastObservedActivity: watch.lastObservedActivity,
                fireReason: 'bot_deleted',
              }),
            'IMMEDIATE',
          )
        }
        continue
      }
      const snap = await options.runtime.getSessionSnapshot(watch.cliAgentId)
      if (!snap) {
        const currentDb = getRawDb()
        if (currentDb) {
          withTransaction(
            currentDb,
            () =>
              transitionWatchTerminal(currentDb, watch.id, 'cancelled', {
                firedAt: null,
                lastObservedSeq: watch.lastObservedSeq,
                lastObservedStatus: watch.lastObservedStatus,
                lastObservedActivity: watch.lastObservedActivity,
                fireReason: 'agent_missing',
              }),
            'IMMEDIATE',
          )
        }
        continue
      }
      const didFire = await fireWatch(watch, {
        nextStatus: 'timed-out',
        outcome: 'timed-out',
        timedOut: true,
        triggerReason: `Watch timed out after ${watch.timeoutSeconds}s while waiting for ${watch.until}`,
        initialSnapshot: snap,
      })
      if (didFire) firedCount += 1
    }

    scheduleNextTimeout()
    syncNonHookPollTimer()
    return firedCount
  }

  function pruneTerminalWatches(): number {
    const db = getRawDb()
    if (!db) return 0
    const cutoff = now() - terminalRetentionMs
    return withTransaction(
      db,
      () => {
        let deleted = 0
        if (terminalRetentionMs > 0) {
          const ageRes = db
            .prepare("DELETE FROM cli_agent_watches WHERE status != 'active' AND updated_at < ?")
            .run(cutoff)
          deleted += Number(ageRes.changes)
        }
        if (maxTerminalPerBot >= 0) {
          const bots = db
            .prepare("SELECT DISTINCT bot_id FROM cli_agent_watches WHERE status != 'active'")
            .all()
            .map((row) => String(row.bot_id))
          for (const botId of bots) {
            const overflowRes = db
              .prepare(
                `DELETE FROM cli_agent_watches
                 WHERE id IN (
                   SELECT id FROM cli_agent_watches
                   WHERE bot_id = ? AND status != 'active'
                   ORDER BY updated_at DESC, id DESC
                   LIMIT -1 OFFSET ?
                 )`,
              )
              .run(botId, maxTerminalPerBot)
            deleted += Number(overflowRes.changes)
          }
        }
        return deleted
      },
      'IMMEDIATE',
    )
  }

  function register(): void {
    if (registered) return
    registered = true

    wakeConsumer = options.queues.consume<CliAgentWatchWakeItem>(
      BOT_CLI_AGENT_WATCH_WAKE_QUEUE,
      async (message, ctx) => {
        if (shutDown || ctx.signal.aborted) return
        const primary = message.payload
        if (
          !primary ||
          typeof primary !== 'object' ||
          typeof primary.botId !== 'string' ||
          !primary.botId.trim() ||
          typeof primary.watchId !== 'string' ||
          !primary.watchId.trim()
        ) {
          log.warn('dropping malformed CLI agent watch wake message', { id: message.id })
          return
        }

        // Coalesce any additional queued watch wakes for the same bot into one wake turn.
        // Cancel absorbed siblings ONLY after delivery succeeds so crashes never lose wakes.
        const queuedSiblings = options.queues
          .peek<CliAgentWatchWakeItem>(BOT_CLI_AGENT_WATCH_WAKE_QUEUE, { state: 'queued', limit: 100 })
          .filter(
            (sibling) =>
              sibling.id !== message.id &&
              sibling.partitionKey === message.partitionKey &&
              sibling.payload &&
              sibling.payload.botId === primary.botId,
          )
          .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))

        const seenWatchIds = new Set<string>([primary.watchId])
        const batch: CliAgentWatchWakeItem[] = [primary]
        for (const sibling of queuedSiblings) {
          if (seenWatchIds.has(sibling.payload.watchId)) continue
          seenWatchIds.add(sibling.payload.watchId)
          batch.push(sibling.payload)
        }

        const outcome = await options.deliverWake(primary.botId, batch)
        if (
          outcome.status === 'dropped_unknown_bot' ||
          outcome.status === 'dropped_no_model' ||
          outcome.status === 'dropped_unavailable'
        ) {
          log.warn('dropping CLI agent watch wake for unavailable/dead bot session', {
            botId: primary.botId,
            status: outcome.status,
            reason: outcome.reason,
            watchIds: batch.map((item) => item.watchId),
          })
        }

        for (const sibling of queuedSiblings) {
          try {
            options.queues.cancel(BOT_CLI_AGENT_WATCH_WAKE_QUEUE, sibling.id)
          } catch {
            // Best-effort cleanup; sibling may have been cancelled concurrently.
          }
        }
      },
      {
        concurrency: 4,
        leaseMs: 30_000,
        maxAttempts: 3,
      },
    )
  }

  async function start(): Promise<void> {
    if (shutDown) return
    started = true

    if (!unsubRuntime) {
      unsubRuntime = options.runtime.onSessionChange((event) => {
        triggerAgentEvaluation(event.agentId)
      })
    }

    const db = getRawDb()
    if (!db) return

    const activeWatches = listActiveWatchesFromDb(db)
    const currentTs = now()

    for (const watch of activeWatches) {
      if (shutDown) break

      // 1. Bot deleted while app was down -> cancel without waking.
      if (!options.getBotContext(watch.botId)) {
        const currentDb = getRawDb()
        if (currentDb) {
          withTransaction(
            currentDb,
            () =>
              transitionWatchTerminal(currentDb, watch.id, 'cancelled', {
                firedAt: null,
                lastObservedSeq: watch.lastObservedSeq,
                lastObservedStatus: watch.lastObservedStatus,
                lastObservedActivity: watch.lastObservedActivity,
                fireReason: 'bot_deleted',
              }),
            'IMMEDIATE',
          )
        }
        continue
      }

      // 2. CLI agent record missing/removed -> cancel without waking.
      const snap = await options.runtime.getSessionSnapshot(watch.cliAgentId)
      if (!snap) {
        const currentDb = getRawDb()
        if (currentDb) {
          withTransaction(
            currentDb,
            () =>
              transitionWatchTerminal(currentDb, watch.id, 'cancelled', {
                firedAt: null,
                lastObservedSeq: watch.lastObservedSeq,
                lastObservedStatus: watch.lastObservedStatus,
                lastObservedActivity: watch.lastObservedActivity,
                fireReason: 'agent_missing',
              }),
            'IMMEDIATE',
          )
        }
        continue
      }

      // 3. Reconcile condition match vs deadline expiry while app was down.
      const evaluated = evaluateWatchCondition(watch, snap)
      const isPastDeadline = currentTs >= watch.timeoutAt
      const endedBeforeDeadline =
        evaluated.shouldFire && snap.record.endedAt !== null && snap.record.endedAt <= watch.timeoutAt

      if (evaluated.shouldFire && (!isPastDeadline || endedBeforeDeadline)) {
        await fireWatch(watch, {
          nextStatus: 'fired',
          outcome: evaluated.outcome,
          timedOut: false,
          triggerReason: evaluated.reason,
          initialSnapshot: snap,
        })
      } else if (isPastDeadline) {
        await fireWatch(watch, {
          nextStatus: 'timed-out',
          outcome: 'timed-out',
          timedOut: true,
          triggerReason: `Watch timed out after ${watch.timeoutSeconds}s while waiting for ${watch.until}`,
          initialSnapshot: snap,
        })
      }
    }

    pruneTerminalWatches()
    scheduleNextTimeout()
    syncNonHookPollTimer()

    if (pruneIntervalMs > 0 && pruneTimer === null) {
      pruneTimer = setInterval(() => {
        if (shutDown) return
        try {
          pruneTerminalWatches()
        } catch (error) {
          log.warn('failed to prune terminal CLI agent watches', { error })
        }
      }, pruneIntervalMs)
      pruneTimer.unref?.()
    }
  }

  async function registerWatch(input: WatchRegistrationInput): Promise<WatchRegistrationResult> {
    const botId = typeof input.botId === 'string' ? input.botId.trim() : ''
    const cliAgentId = typeof input.cliAgentId === 'string' ? input.cliAgentId.trim() : ''
    if (!botId) {
      return { ok: false, code: 'invalid_input', message: 'watch_cli_agent requires a bot context.' }
    }
    if (!cliAgentId) {
      return { ok: false, code: 'invalid_input', message: 'cliAgentId is required.' }
    }
    const until: CliAgentWatchUntil = input.until ?? 'turn_complete'
    if (!isCliAgentWatchUntil(until)) {
      return {
        ok: false,
        code: 'invalid_input',
        message: `Invalid until condition "${String(until)}". Expected one of: ${VALID_CLI_AGENT_WATCH_UNTIL.join(', ')}.`,
      }
    }
    const timeoutSeconds = input.timeoutSeconds ?? DEFAULT_WATCH_TIMEOUT_SECONDS
    if (
      typeof timeoutSeconds !== 'number' ||
      !Number.isFinite(timeoutSeconds) ||
      timeoutSeconds < MIN_WATCH_TIMEOUT_SECONDS ||
      timeoutSeconds > MAX_WATCH_TIMEOUT_SECONDS
    ) {
      return {
        ok: false,
        code: 'invalid_input',
        message: `Invalid timeoutSeconds (${String(timeoutSeconds)}): must be a number between ${MIN_WATCH_TIMEOUT_SECONDS} and ${MAX_WATCH_TIMEOUT_SECONDS} seconds.`,
      }
    }
    const normalizedTimeoutSeconds = Math.floor(timeoutSeconds)

    const db = getRawDb()
    if (!db) {
      return { ok: false, code: 'degraded', message: 'opengit database is unavailable (degraded mode).' }
    }

    // Flush non-hook transcript updates before evaluating initial snapshot so already-completed turns match immediately.
    const syncInfo = options.cliAgents.getSyncStateInfo(cliAgentId)
    const preSnap = await options.runtime.getSessionSnapshot(cliAgentId)
    if (!preSnap) {
      return { ok: false, code: 'not_found', message: `CLI agent session "${cliAgentId}" was not found.` }
    }
    if (preSnap.live && !preSnap.hasSeenHook && syncInfo?.hasTranscript) {
      await options.cliAgents.syncAgentTranscript(cliAgentId).catch(() => undefined)
    }
    const snap = (await options.runtime.getSessionSnapshot(cliAgentId)) ?? preSnap

    // Reject registering `until: 'waiting'` on an already-ended session.
    if (until === 'waiting' && (snap.record.endedAt !== null || !snap.live)) {
      const currentDb = getRawDb()
      if (currentDb) {
        withTransaction(
          currentDb,
          () => {
            const existing = currentDb
              .prepare("SELECT id FROM cli_agent_watches WHERE bot_id = ? AND cli_agent_id = ? AND status = 'active'")
              .get(botId, cliAgentId)
            if (existing?.id) {
              transitionWatchTerminal(currentDb, String(existing.id), 'cancelled', {
                firedAt: null,
                lastObservedSeq: snap.record.lastSeq,
                lastObservedStatus: snap.status,
                lastObservedActivity: sanitizeNullable(snap.activity),
                fireReason: 'replaced_by_ended_check',
              })
            }
          },
          'IMMEDIATE',
        )
      }
      scheduleNextTimeout()
      syncNonHookPollTimer()
      return {
        ok: false,
        code: 'ended',
        message: `CLI agent session "${cliAgentId}" has already ended and cannot enter waiting state.`,
      }
    }

    // If condition is ALREADY satisfied at registration, cancel any prior active watch and return immediately with `matched: true`.
    if (isWatchAlreadySatisfied(until, snap)) {
      const currentDb = getRawDb()
      let replacedWatchId: string | null = null
      if (currentDb) {
        replacedWatchId = withTransaction(
          currentDb,
          () => {
            const existing = currentDb
              .prepare("SELECT id FROM cli_agent_watches WHERE bot_id = ? AND cli_agent_id = ? AND status = 'active'")
              .get(botId, cliAgentId)
            if (!existing?.id) return null
            const existingId = String(existing.id)
            transitionWatchTerminal(currentDb, existingId, 'cancelled', {
              firedAt: null,
              lastObservedSeq: snap.record.lastSeq,
              lastObservedStatus: snap.status,
              lastObservedActivity: sanitizeNullable(snap.activity),
              fireReason: 'replaced_immediate_match',
            })
            return existingId
          },
          'IMMEDIATE',
        )
      }
      const isEnded = snap.record.endedAt !== null || !snap.live
      const { recentMessages, recentTurnCompletions } = await readRecentExcerpts(cliAgentId, isEnded)
      const finalSnap = (await options.runtime.getSessionSnapshot(cliAgentId)) ?? snap
      scheduleNextTimeout()
      syncNonHookPollTimer()
      return {
        ok: true,
        matched: true,
        watchId: null,
        cliAgentId,
        until,
        timeoutSeconds: normalizedTimeoutSeconds,
        timeoutAt: null,
        expiresAt: null,
        replacedWatchId,
        snapshot: finalSnap,
        recentMessages,
        recentTurnCompletions,
        recordingEnabled: options.cliAgents.isRecordingEnabled(),
      }
    }

    // Create durable active watch atomically, replacing any existing active watch for (botId, cliAgentId).
    const createdAt = now()
    const durationMs =
      typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.floor(input.timeoutMs)
        : normalizedTimeoutSeconds * 1000
    const timeoutAt = createdAt + durationMs
    const watchId = generateUuidV7(createdAt)
    const activeParentLineage = options.getActiveTurnLineage?.(botId) ?? null
    const botCtx = options.getBotContext(botId)
    const watchLineage: BotQueuedLineage | undefined = activeParentLineage
      ? createChildQueuedLineage({
          parent: activeParentLineage,
          parentBotId: botId,
          parentBotName: botCtx?.botName ?? botId,
          causeKind: 'cli_agent_watch',
          causeRef: `watch:${watchId}/agent:${cliAgentId}`,
          now: createdAt,
        })
      : undefined
    const baseline: CliAgentWatchBaseline = {
      ...baselineFromSnapshot(snap),
      ...(watchLineage ? { lineage: watchLineage } : {}),
    }
    const baselineJson = JSON.stringify(baseline)

    const currentDb = getRawDb()
    if (!currentDb) {
      return { ok: false, code: 'degraded', message: 'opengit database is unavailable (degraded mode).' }
    }

    const { watch, replacedWatchId } = withTransaction(
      currentDb,
      () => {
        const existing = currentDb
          .prepare("SELECT id FROM cli_agent_watches WHERE bot_id = ? AND cli_agent_id = ? AND status = 'active'")
          .get(botId, cliAgentId)
        let prevId: string | null = null
        if (existing?.id) {
          prevId = String(existing.id)
          transitionWatchTerminal(currentDb, prevId, 'cancelled', {
            firedAt: null,
            lastObservedSeq: snap.record.lastSeq,
            lastObservedStatus: snap.status,
            lastObservedActivity: sanitizeNullable(snap.activity),
            fireReason: 'replaced',
          })
        }

        currentDb
          .prepare(
            `INSERT INTO cli_agent_watches (
               id, bot_id, cli_agent_id, until_condition, status,
               timeout_seconds, timeout_at, created_at, updated_at, fired_at,
               baseline_json, last_observed_seq, last_observed_status, last_observed_activity, fire_reason
             ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL)`,
          )
          .run(
            watchId,
            botId,
            cliAgentId,
            until,
            normalizedTimeoutSeconds,
            timeoutAt,
            createdAt,
            createdAt,
            baselineJson,
            snap.record.lastSeq,
            snap.status,
            sanitizeNullable(snap.activity),
          )

        const inserted = currentDb.prepare('SELECT * FROM cli_agent_watches WHERE id = ?').get(watchId)
        return {
          watch: rowToWatchRecord(inserted!),
          replacedWatchId: prevId,
        }
      },
      'IMMEDIATE',
    )

    scheduleNextTimeout()
    syncNonHookPollTimer()
    // Re-evaluate immediately after committing the active row so any transition/exit that raced
    // with the async snapshot/transcript-sync awaits above is never missed.
    triggerAgentEvaluation(cliAgentId)
    return {
      ok: true,
      matched: false,
      watch,
      replacedWatchId,
      snapshot: snap,
    }
  }

  function listWatches(listOptions: {
    botId: string
    cliAgentId?: string
    includeExpired?: boolean
    limit?: number
  }): CliAgentWatchRecord[] {
    const db = getRawDb()
    if (!db) return []
    const botId = listOptions.botId.trim()
    if (!botId) return []
    const cliAgentId = listOptions.cliAgentId?.trim() || null
    const includeExpired = Boolean(listOptions.includeExpired)
    const limit = Math.max(1, Math.min(200, Math.floor(listOptions.limit ?? 50)))

    const whereParts = ['bot_id = ?']
    const params: unknown[] = [botId]
    if (cliAgentId) {
      whereParts.push('cli_agent_id = ?')
      params.push(cliAgentId)
    }
    if (!includeExpired) {
      whereParts.push("status = 'active'")
    }
    params.push(limit)

    const rows = db
      .prepare(
        `SELECT * FROM cli_agent_watches
         WHERE ${whereParts.join(' AND ')}
         ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END ASC, updated_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...params)
    return rows.map(rowToWatchRecord)
  }

  function getWatch(watchId: string): CliAgentWatchRecord | null {
    const db = getRawDb()
    if (!db) return null
    const trimmed = watchId.trim()
    if (!trimmed) return null
    const row = db.prepare('SELECT * FROM cli_agent_watches WHERE id = ?').get(trimmed)
    return row ? rowToWatchRecord(row) : null
  }

  function cancelWatch(cancelOptions: { botId: string; watchId: string }): WatchCancelResult {
    const botId = cancelOptions.botId.trim()
    const watchId = cancelOptions.watchId.trim()
    if (!botId) {
      return { ok: false, code: 'invalid_input', message: 'cancel_cli_agent_watch requires a bot context.' }
    }
    if (!watchId) {
      return { ok: false, code: 'invalid_input', message: 'watchId is required.' }
    }
    const db = getRawDb()
    if (!db) {
      return { ok: false, code: 'degraded', message: 'opengit database is unavailable (degraded mode).' }
    }

    const result = withTransaction<WatchCancelResult>(
      db,
      () => {
        const row = db.prepare('SELECT * FROM cli_agent_watches WHERE id = ?').get(watchId)
        if (!row) {
          return { ok: false, code: 'not_found', message: `CLI agent watch "${watchId}" was not found.` }
        }
        const watch = rowToWatchRecord(row)
        if (watch.botId !== botId) {
          return {
            ok: false,
            code: 'access_denied',
            message: `Access denied: CLI agent watch "${watchId}" belongs to another bot.`,
          }
        }
        if (watch.status !== 'active') {
          return {
            ok: true,
            cancelled: false,
            alreadyTerminal: true,
            watch,
          }
        }
        const changed = transitionWatchTerminal(db, watch.id, 'cancelled', {
          firedAt: null,
          lastObservedSeq: watch.lastObservedSeq,
          lastObservedStatus: watch.lastObservedStatus,
          lastObservedActivity: watch.lastObservedActivity,
          fireReason: 'cancelled_by_bot',
        })
        const updatedRow = db.prepare('SELECT * FROM cli_agent_watches WHERE id = ?').get(watchId)
        const updated = updatedRow ? rowToWatchRecord(updatedRow) : watch
        return {
          ok: true,
          cancelled: changed,
          alreadyTerminal: !changed,
          watch: updated,
        }
      },
      'IMMEDIATE',
    )

    scheduleNextTimeout()
    syncNonHookPollTimer()
    return result
  }

  function onBotDeleted(botId: string): number {
    const trimmed = botId.trim()
    if (!trimmed) return 0
    const db = getRawDb()
    let cancelled = 0
    if (db) {
      const ts = now()
      cancelled = withTransaction(
        db,
        () => {
          const res = db
            .prepare(
              `UPDATE cli_agent_watches
               SET status = 'cancelled',
                   updated_at = ?,
                   fire_reason = 'bot_deleted'
               WHERE bot_id = ? AND status = 'active'`,
            )
            .run(ts, trimmed)
          return Number(res.changes)
        },
        'IMMEDIATE',
      )
    }
    try {
      options.queues.purgePartition(BOT_CLI_AGENT_WATCH_WAKE_QUEUE, `bot:${trimmed}`, ['queued'])
    } catch {
      // Best-effort wake cleanup.
    }
    scheduleNextTimeout()
    syncNonHookPollTimer()
    return cancelled
  }

  function createTools(): BotTool[] {
    const watchCliAgentTool: BotTool = {
      name: 'watch_cli_agent',
      label: 'Watch CLI agent',
      category: 'cli-agents',
      scope: 'bot',
      approval: 'none',
      readOnlySafe: false,
      mutating: true,
      botEligible: true,
      workflowEligible: false,
      promptSnippet:
        'Register a non-blocking durable one-shot watch on a CLI agent to be woken automatically on completion/transition (default 1h, max 24h; prefer over polling wait_cli_agent)',
      description:
        `Register a durable, non-blocking one-shot watch on a managed CLI agent and return immediately so you can end your turn or continue other work instead of polling wait_cli_agent repeatedly. ` +
        `Automatically wakes you once with a bounded summary when the condition matches or times out. ` +
        `Conditions (until): "turn_complete" (default — waits for the current task turn to finish/fail/end, ignoring boot-time ready), "waiting" (agent requests permission/input), "ended" (session exits/stops), or "status_change" (first meaningful status/activity/turn transition after registration). ` +
        `Timeout: default ${DEFAULT_WATCH_TIMEOUT_SECONDS}s (1h), min ${MIN_WATCH_TIMEOUT_SECONDS}s, max ${MAX_WATCH_TIMEOUT_SECONDS}s (24h). ` +
        `If the condition is already satisfied at registration, returns the current snapshot with matched: true without creating a lingering watch. ` +
        `At most one active watch is kept per (bot, cliAgentId); registering again replaces your previous active watch for that agent. Watches survive app restarts.`,
      parameters: {
        type: 'object',
        properties: {
          cliAgentId: { type: 'string', description: 'The CLI agent session ID to watch.' },
          until: {
            type: 'string',
            enum: [...VALID_CLI_AGENT_WATCH_UNTIL],
            description:
              'Transition condition to watch for: "turn_complete" (default), "waiting", "ended", or "status_change".',
          },
          timeoutSeconds: {
            type: 'integer',
            minimum: MIN_WATCH_TIMEOUT_SECONDS,
            maximum: MAX_WATCH_TIMEOUT_SECONDS,
            description: `Watch deadline in seconds (${MIN_WATCH_TIMEOUT_SECONDS}–${MAX_WATCH_TIMEOUT_SECONDS}, default ${DEFAULT_WATCH_TIMEOUT_SECONDS}).`,
          },
        },
        required: ['cliAgentId'],
        additionalProperties: false,
      },
      summarize: (args) => toolSummary('watch_cli_agent', args),
      async handler(ctx: BotToolContext, args: unknown) {
        if (ctx.signal?.aborted) return abortedResult()
        const params = asRecord(args)
        const cliAgentId = stringParam(params.cliAgentId)
        if (!cliAgentId) return errorResult('cliAgentId is required.', { code: 'invalid_input' })
        if (!ctx.botId?.trim()) {
          return errorResult('watch_cli_agent is only available inside a bot session.', { code: 'invalid_input' })
        }

        let until: CliAgentWatchUntil = 'turn_complete'
        if (params.until !== undefined) {
          if (typeof params.until !== 'string' || !isCliAgentWatchUntil(params.until.trim())) {
            return errorResult(
              `Invalid until condition "${String(params.until)}". Expected one of: ${VALID_CLI_AGENT_WATCH_UNTIL.join(', ')}.`,
              { code: 'invalid_input' },
            )
          }
          until = params.until.trim() as CliAgentWatchUntil
        }

        let timeoutSeconds = DEFAULT_WATCH_TIMEOUT_SECONDS
        if (params.timeoutSeconds !== undefined) {
          if (typeof params.timeoutSeconds !== 'number' || !Number.isFinite(params.timeoutSeconds)) {
            return errorResult(
              `Invalid timeoutSeconds: must be a finite integer between ${MIN_WATCH_TIMEOUT_SECONDS} and ${MAX_WATCH_TIMEOUT_SECONDS}.`,
              { code: 'invalid_input' },
            )
          }
          const floored = Math.floor(params.timeoutSeconds)
          if (floored < MIN_WATCH_TIMEOUT_SECONDS || floored > MAX_WATCH_TIMEOUT_SECONDS) {
            return errorResult(
              `Invalid timeoutSeconds (${floored}): must be between ${MIN_WATCH_TIMEOUT_SECONDS} and ${MAX_WATCH_TIMEOUT_SECONDS} seconds.`,
              { code: 'invalid_input' },
            )
          }
          timeoutSeconds = floored
        }

        const outcome = await registerWatch({
          botId: ctx.botId,
          cliAgentId,
          until,
          timeoutSeconds,
        })
        if (!outcome.ok) {
          return errorResult(outcome.message, { code: outcome.code, cliAgentId })
        }

        const snap = outcome.snapshot
        const known = findAgentById(snap.record.harnessId)
        const agentName = snap.record.config?.agentName || known?.name || snap.record.harnessId
        const liveQualifier = snap.liveActivity
          ? ` (${snap.liveActivity})`
          : snap.startupState && snap.startupState !== 'ready'
            ? ` (${snap.startupState})`
            : ''

        if (outcome.matched) {
          const lines: string[] = [
            `CLI agent ${cliAgentId} (${agentName}) already satisfies "${until}" — no watch created.`,
            `State: lifecycle=${snap.lifecycle}${liveQualifier}, status=${snap.status}`,
            ...(snap.activity ? [`Activity: ${sanitizeAndRedact(snap.activity)}`] : []),
            ...(snap.record.exitCode !== null || snap.record.exitReason
              ? [
                  `Exit: code=${snap.record.exitCode ?? 'unknown'}${snap.record.exitReason ? ` reason=${sanitizeAndRedact(snap.record.exitReason)}` : ''}`,
                ]
              : []),
            `Messages recorded: ${snap.record.messageCount} | Resumable: ${snap.resumable ? 'yes' : 'no'}`,
            ...(outcome.replacedWatchId ? [`Cancelled previous active watch: ${outcome.replacedWatchId}`] : []),
          ]
          if (!outcome.recordingEnabled && snap.record.messageCount === 0) {
            lines.push('Note: conversation recording is currently disabled in Preferences.')
          }
          if (outcome.recentTurnCompletions.length > 0) {
            lines.push('', 'Recent turn completions:')
            for (const tc of outcome.recentTurnCompletions) {
              const errPart = tc.error ? ` — ${truncateWatchText(sanitizeAndRedact(tc.error), 200)}` : ''
              lines.push(`- status=${tc.status}${tc.turnId ? ` turnId=${tc.turnId}` : ''}${errPart}`)
            }
          }
          if (outcome.recentMessages.length > 0) {
            lines.push('', 'Recent messages:')
            for (const msg of outcome.recentMessages) {
              const excerpt = buildMessageExcerpt(msg)
              lines.push(`- [#${excerpt.id}] ${excerpt.role}: ${excerpt.text || '(empty)'}`)
            }
          }
          return {
            text: lines.join('\n'),
            repoPath: snap.record.repoPath,
            activityDetail: `${cliAgentId} (${until}, already matched)`,
            details: {
              matched: true,
              watchId: null,
              cliAgentId,
              until,
              timeoutSeconds: outcome.timeoutSeconds,
              timeoutAt: null,
              expiresAt: null,
              currentStatus: snap.status,
              status: snap.status,
              lifecycle: snap.lifecycle,
              startupState: snap.startupState,
              activity: sanitizeNullable(snap.activity),
              liveActivity: snap.liveActivity,
              live: snap.live,
              resumable: snap.resumable,
              exitCode: snap.record.exitCode,
              exitReason: sanitizeNullable(snap.record.exitReason),
              messageCount: snap.record.messageCount,
              recentMessages: outcome.recentMessages.map(buildMessageExcerpt),
              recentTurnCompletions: outcome.recentTurnCompletions.map(buildTurnSummary),
              recordingEnabled: outcome.recordingEnabled,
              ...(outcome.replacedWatchId ? { replacedWatchId: outcome.replacedWatchId } : {}),
            },
          }
        }

        const watch = outcome.watch
        const expiresAt = isoTime(watch.timeoutAt)
        const lines: string[] = [
          `Watching CLI agent ${watch.cliAgentId} (${agentName})`,
          `watchId: ${watch.id}`,
          `Condition: ${watch.until}`,
          `Timeout: ${watch.timeoutSeconds}s (expiresAt: ${expiresAt ?? watch.timeoutAt})`,
          `Current state: lifecycle=${snap.lifecycle}${liveQualifier}, status=${snap.status}${snap.activity ? ` | activity: ${sanitizeAndRedact(snap.activity)}` : ''}`,
          ...(outcome.replacedWatchId ? [`Replaced previous active watch: ${outcome.replacedWatchId}`] : []),
          'You will be woken automatically when the condition matches or times out. End your turn now or continue other work instead of polling.',
        ]

        return {
          text: lines.join('\n'),
          repoPath: snap.record.repoPath,
          activityDetail: `Watch ${watch.cliAgentId} (${watch.until}, ${watch.timeoutSeconds}s)`,
          details: {
            matched: false,
            watchId: watch.id,
            cliAgentId: watch.cliAgentId,
            until: watch.until,
            timeoutSeconds: watch.timeoutSeconds,
            timeoutAt: watch.timeoutAt,
            expiresAt,
            currentStatus: snap.status,
            status: snap.status,
            lifecycle: snap.lifecycle,
            startupState: snap.startupState,
            activity: sanitizeNullable(snap.activity),
            liveActivity: snap.liveActivity,
            live: snap.live,
            ...(outcome.replacedWatchId ? { replacedWatchId: outcome.replacedWatchId } : {}),
          },
        }
      },
    }

    const listCliAgentWatchesTool: BotTool = {
      name: 'list_cli_agent_watches',
      label: 'List CLI agent watches',
      category: 'cli-agents',
      scope: 'bot',
      approval: 'none',
      readOnlySafe: true,
      mutating: false,
      botEligible: true,
      workflowEligible: false,
      promptSnippet: 'List this bot’s active (and optionally recent terminal) CLI agent watches',
      description:
        'List your own active CLI agent watches (and optionally recent fired/cancelled/timed-out watches when includeExpired is true), including condition, deadline, and timestamps.',
      parameters: {
        type: 'object',
        properties: {
          cliAgentId: { type: 'string', description: 'Optional CLI agent session ID to filter watches.' },
          includeExpired: {
            type: 'boolean',
            description: 'When true, also include recent terminal (fired, cancelled, timed-out) watches. Default false.',
          },
        },
        additionalProperties: false,
      },
      summarize: (args) => toolSummary('list_cli_agent_watches', args),
      async handler(ctx: BotToolContext, args: unknown) {
        if (ctx.signal?.aborted) return abortedResult()
        if (!ctx.botId?.trim()) {
          return errorResult('list_cli_agent_watches is only available inside a bot session.', { code: 'invalid_input' })
        }
        const params = asRecord(args)
        const cliAgentId = stringParam(params.cliAgentId)
        const includeExpired = params.includeExpired === true
        const watches = listWatches({
          botId: ctx.botId,
          ...(cliAgentId ? { cliAgentId } : {}),
          includeExpired,
        })

        const detailsWatches = watches.map(watchRecordToToolDetail)
        if (watches.length === 0) {
          return {
            text: includeExpired
              ? 'No CLI agent watches found.'
              : 'No active CLI agent watches.',
            details: { watches: [], total: 0, includeExpired },
          }
        }
        const header = includeExpired
          ? `CLI agent watches (${watches.length}):`
          : `Active CLI agent watches (${watches.length}):`
        return {
          text: [header, ...watches.map(formatWatchListLine)].join('\n'),
          details: {
            watches: detailsWatches,
            total: watches.length,
            includeExpired,
          },
        }
      },
    }

    const cancelCliAgentWatchTool: BotTool = {
      name: 'cancel_cli_agent_watch',
      label: 'Cancel CLI agent watch',
      category: 'cli-agents',
      scope: 'bot',
      approval: 'none',
      readOnlySafe: false,
      mutating: true,
      botEligible: true,
      workflowEligible: false,
      promptSnippet: 'Cancel an active CLI agent watch owned by this bot (no wake emitted)',
      description:
        'Cancel an active CLI agent watch previously registered by this bot via watch_cli_agent. Idempotent if the watch already fired, timed out, or was cancelled. Does not emit a wake.',
      parameters: {
        type: 'object',
        properties: {
          watchId: { type: 'string', description: 'The watchId returned by watch_cli_agent.' },
        },
        required: ['watchId'],
        additionalProperties: false,
      },
      summarize: (args) => toolSummary('cancel_cli_agent_watch', args),
      async handler(ctx: BotToolContext, args: unknown) {
        if (ctx.signal?.aborted) return abortedResult()
        if (!ctx.botId?.trim()) {
          return errorResult('cancel_cli_agent_watch is only available inside a bot session.', { code: 'invalid_input' })
        }
        const params = asRecord(args)
        const watchId = stringParam(params.watchId)
        if (!watchId) return errorResult('watchId is required.', { code: 'invalid_input' })

        const outcome = cancelWatch({ botId: ctx.botId, watchId })
        if (!outcome.ok) {
          return errorResult(outcome.message, { code: outcome.code, watchId })
        }

        if (outcome.alreadyTerminal) {
          return {
            text: `CLI agent watch \`${outcome.watch.id}\` is already ${outcome.watch.status}.`,
            activityDetail: `${outcome.watch.id} (already ${outcome.watch.status})`,
            details: {
              cancelled: false,
              alreadyTerminal: true,
              ...watchRecordToToolDetail(outcome.watch),
            },
          }
        }

        return {
          text: `Cancelled CLI agent watch \`${outcome.watch.id}\` (agent: ${outcome.watch.cliAgentId}).`,
          activityDetail: `Cancelled watch ${outcome.watch.id} (${outcome.watch.cliAgentId})`,
          details: {
            cancelled: true,
            alreadyTerminal: false,
            ...watchRecordToToolDetail(outcome.watch),
          },
        }
      },
    }

    return [watchCliAgentTool, listCliAgentWatchesTool, cancelCliAgentWatchTool]
  }

  function registerTools(registry: BotToolRegistry): void {
    registry.registerAll(createTools())
  }

  function shutdown(): void {
    if (shutDown) return
    shutDown = true
    started = false
    clearTimeoutTimer()
    clearNonHookPollTimer()
    if (pruneTimer !== null) {
      clearInterval(pruneTimer)
      pruneTimer = null
    }
    for (const timer of teardownTimers.values()) {
      clearTimeout(timer)
    }
    teardownTimers.clear()
    teardownGraceElapsed.clear()
    unsubRuntime?.()
    unsubRuntime = null
    if (wakeConsumer) {
      const handle = wakeConsumer
      wakeConsumer = null
      void handle.stop({ waitForInFlight: false, releaseInFlight: true }).catch(() => undefined)
    }
    firingWatchIds.clear()
    pendingEvaluationAgents.clear()
    evaluatingAgents.clear()
  }

  return {
    register,
    registerTools,
    start,
    registerWatch,
    listWatches,
    cancelWatch,
    getWatch,
    onBotDeleted,
    checkTimeouts,
    pruneTerminalWatches,
    hasArmedTimeoutTimer: () => timeoutTimer !== null,
    shutdown,
  }
}
