import { randomUUID } from 'node:crypto'
import { toolSummary, type MessageOrigin } from '../shared/agentChat'
import {
  createChildQueuedLineage,
  parseBotQueuedLineage,
  sanitizeCauseRef,
  type BotQueuedLineage,
  type BotTurnLineage,
} from '../shared/botMetrics'
import { generateUuidV7 } from '../shared/uuid'
import {
  MAX_ROUTINES_PER_BOT,
  ROUTINE_MAX_ATTEMPTS,
  ROUTINE_RETRY_BACKOFF_MS,
  deriveRoutineStatus,
  formatLocalDateTimeWithZone,
  formatLocalIsoDateTime,
  formatRoutineSchedule,
  isRoutineAutoFinished,
  normalizeRoutineInstructions,
  normalizeRoutineName,
  safeRoutineTimezone,
  sortBotRoutines,
  type BotRoutine,
  type BotRoutineFailureNotification,
  type BotRoutineRecord,
  type BotRoutineRun,
  type BotRoutinesChangedPayload,
  type CompleteRoutineInput,
  type CreateRoutineInput,
  type RoutineTriggerKind,
  type UpdateRoutinePatch,
} from '../shared/routines'
import { recordActivity } from './activity'
import type { BotsDb } from './botsDb'
import { resolveOwnedTargetBot } from './botSubBots'
import type { EventBus } from './events'
import type { JobSkipResult } from '../shared/jobs'
import type { JobsService } from './jobs'
import { redact } from './logFile'
import {
  computeNextCronOccurrence,
  previewCronOccurrences,
  validateRoutineSchedule,
} from './routineSchedule'
import type { CatalogTool, ToolCatalog, ToolContext, ToolResult } from './toolCatalog'

export const ROUTINE_FIRE_JOB_KIND = 'routine.fire'
const CATCH_UP_GRACE_MS = 60_000
const MAX_SUMMARY_OR_ERROR_CHARS = 2_000

export function routineSchedulerKey(routineId: string): string {
  return `${ROUTINE_FIRE_JOB_KIND}:${routineId}`
}

export function routineMutexKey(routineId: string): string {
  return `routine:${routineId}`
}

export interface RoutineFireJobPayload {
  routineId: string
  botId: string
  scheduledFor: number
  attempt: number
  triggerKind: RoutineTriggerKind
  scheduleRevision: number
  retryOfRunId?: string | null
  previousError?: string | null
  previousSummary?: string | null
  /** Correlation/causation lineage preserved across routine retries (metrics metadata only). */
  lineage?: BotQueuedLineage | null
}

export interface RoutineTriggerDispatchInput {
  botId: string
  routineId: string
  runId: string
  text: string
  origin: Extract<MessageOrigin, { kind: 'system' }>
  attempt?: number
  maxAttempts?: number
  scheduledFor?: number
  triggerKind?: RoutineTriggerKind
  scheduleRevisionAtStart?: number
  previousError?: string | null
  previousSummary?: string | null
  /** Correlation/causation lineage for this routine run (metrics metadata only). */
  lineage?: BotQueuedLineage
}

export type RoutineTriggerDispatchResult =
  | { status: 'dispatched' }
  | { status: 'queued' }
  | { status: 'dropped_unavailable' | 'dropped_unknown_bot' | 'dropped_no_model' | 'dropped_disabled'; reason: string }

export interface RoutineTurnSettlement {
  aborted: boolean
  manualAbort: boolean
  /** True when the turn was aborted because the owner disabled the bot (zero retry, preserves per-routine `enabled`). */
  disableAbort?: boolean
  turnError?: string | null
}

export interface CancelQueuedRoutinePromptsOptions {
  /** When true, only cancel non-manual triggers (scheduled, catch-up, retry), preserving queued manual Run now prompts. */
  excludeManual?: boolean
}

export interface RoutineBotBridge {
  deliverRoutineTrigger(input: RoutineTriggerDispatchInput): Promise<RoutineTriggerDispatchResult>
  hasQueuedRoutinePrompt(botId: string, routineId: string): boolean
  /** True when `runId` still has an undispatched durable trigger queued in `bot.inbox`. */
  hasPendingRoutineRun?(runId: string): boolean
  /** Cancel any still-queued durable inbox triggers for a routine; returns cancelled run IDs when available. */
  cancelQueuedRoutinePrompts?(
    botId: string,
    routineId: string,
    options?: CancelQueuedRoutinePromptsOptions,
  ): string[] | void
  getBotName?(botId: string): string | null
  /** Optional snapshot of active turn lineage when a bot manually invokes `run_routine_now`. */
  getActiveTurnLineage?(botId: string): BotTurnLineage | null
}

export interface CreateRoutineServiceOptions {
  getDb: () => BotsDb | null
  jobs: JobsService
  bots: RoutineBotBridge
  getTimezone: () => string
  eventBus?: EventBus
  now?: () => number
  /** Optional retry backoff schedule override (defaults to `[60_000, 300_000]`, 1m then 5m). */
  retryBackoffMs?: readonly number[]
  onFailureNotification?: (notification: BotRoutineFailureNotification) => void
  onLog?: (message: string) => void
}

interface ReportedCompletion {
  outcome: 'success' | 'failed'
  summary: string | null
  error: string | null
  retryable: boolean | null
}

interface InFlightRunState {
  runId: string
  routineId: string
  botId: string
  attempt: number
  maxAttempts: number
  triggerKind: RoutineTriggerKind
  scheduleRevisionAtStart: number
  reported: ReportedCompletion | null
}

export interface RoutineService {
  isJobsDegraded(): boolean
  scheduleBootstrappedRoutines(botId: string, routines: readonly BotRoutineRecord[]): void
  cancelBootstrappedRoutines(routines: readonly BotRoutineRecord[]): void
  broadcastRoutinesForBot(botId: string): void
  registerTools(catalog: ToolCatalog): void
  reconcileOnStartup(): void
  onTimezoneChanged(nextTimezone?: string): void
  onBotDeleted(botId: string): void
  onBotDisabledChanged(botId: string, disabled: boolean): void
  onRoutineTurnSettled(runId: string, settlement: RoutineTurnSettlement): void
  cancelQueuedRoutineRun(runId: string, reason?: string): void
  refreshRoutineTriggerForDispatch(input: {
    routineId: string
    runId: string
    previousError?: string | null
    previousSummary?: string | null
  }): { text: string; origin: Extract<MessageOrigin, { kind: 'system' }> } | null
  listRoutines(botId: string): BotRoutine[]
  getRoutine(botId: string, routineId: string): BotRoutine | null
  listRoutineRuns(botId: string, routineId: string, limit?: number): BotRoutineRun[]
  createRoutine(
    botId: string,
    input: CreateRoutineInput,
    actor?: 'user' | 'bot',
  ): { routine: BotRoutine; previewRuns: number[] }
  updateRoutine(
    botId: string,
    routineId: string,
    patch: UpdateRoutinePatch,
    actor?: 'user' | 'bot',
  ): { routine: BotRoutine; previewRuns: number[] }
  setRoutineEnabled(
    botId: string,
    routineId: string,
    enabled: boolean,
    actor?: 'user' | 'bot',
  ): BotRoutine
  deleteRoutine(botId: string, routineId: string, actor?: 'user' | 'bot'): boolean
  runRoutineNow(
    botId: string,
    routineId: string,
    actor?: 'user' | 'bot',
  ): Promise<{ routine: BotRoutine; run: BotRoutineRun }>
  completeRoutine(
    botId: string,
    input: CompleteRoutineInput,
  ): {
    ok: true
    idempotent: boolean
    outcome: 'success' | 'failed'
    runId: string
    routineId: string
    autoRetryEligible: boolean
  }
}

function capDetail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = redact(value.replace(/\r\n/g, '\n').trim())
  if (!trimmed) return null
  return trimmed.length > MAX_SUMMARY_OR_ERROR_CHARS
    ? `${trimmed.slice(0, MAX_SUMMARY_OR_ERROR_CHARS - 1).trimEnd()}…`
    : trimmed
}

function isRoutineRunnable(record: Pick<BotRoutineRecord, 'enabled' | 'completedAt' | 'failedAt'>): boolean {
  return record.enabled && !isRoutineAutoFinished(record)
}

/**
 * Compute the effective next scheduled run timestamp for a routine without mutating
 * SQLite scheduler state. Branches explicitly on `scheduleKind === 'cron'` vs `'once'`
 * so future non-scheduled kinds never run cron math.
 */
export function resolveEffectiveRoutineNextRunAt(
  record: Pick<
    BotRoutineRecord,
    'scheduleKind' | 'runAt' | 'cronExpression' | 'enabled' | 'nextRunAt' | 'completedAt' | 'failedAt'
  >,
  options: {
    activeRun?: Pick<BotRoutineRun, 'status' | 'scheduledFor' | 'triggerKind'> | null
    pendingRetryAttempt?: number | null
    timezone: string
    nowMs: number
  },
): number | null {
  if (record.scheduleKind === 'manual') {
    return null
  }
  if (!isRoutineRunnable(record)) {
    return null
  }

  const isRunning = Boolean(options.activeRun && options.activeRun.status === 'running')
  if (!isRunning && options.pendingRetryAttempt !== null && options.pendingRetryAttempt !== undefined) {
    return record.nextRunAt
  }

  if (record.scheduleKind === 'cron') {
    const isNonManualActive = isRunning && options.activeRun!.triggerKind !== 'manual'
    const anchorMs = isNonManualActive
      ? Math.max(options.nowMs, options.activeRun!.scheduledFor)
      : options.nowMs
    if (record.nextRunAt !== null && record.nextRunAt > options.nowMs && record.nextRunAt > anchorMs) {
      return record.nextRunAt
    }
    if (!record.cronExpression) return null
    try {
      return computeNextCronOccurrence(record.cronExpression, safeRoutineTimezone(options.timezone), anchorMs)
    } catch {
      return null
    }
  }

  if (record.scheduleKind === 'once') {
    if (!isRunning) {
      return record.nextRunAt
    }
    if (options.activeRun!.triggerKind === 'manual') {
      if (record.runAt !== null && record.runAt > options.nowMs) {
        return record.runAt
      }
      if (
        options.pendingRetryAttempt !== null &&
        options.pendingRetryAttempt !== undefined &&
        record.nextRunAt !== null &&
        record.nextRunAt > options.nowMs
      ) {
        return record.nextRunAt
      }
      return null
    }
    if (
      record.nextRunAt !== null &&
      record.nextRunAt > options.nowMs &&
      record.nextRunAt > options.activeRun!.scheduledFor
    ) {
      return record.nextRunAt
    }
    return null
  }

  return null
}

export interface BuildRoutineTriggerPayloadInput {
  routine: BotRoutineRecord
  run: BotRoutineRun
  timezone: string
  triggeredAt: number
  previousError?: string | null
  previousSummary?: string | null
}

export interface BuiltRoutineTriggerPayload {
  text: string
  origin: Extract<MessageOrigin, { kind: 'system' }>
  nextScheduledFor: number | null
}

/**
 * Build the routine trigger prompt text and system-origin metadata for a routine run
 * at execution time (used for both initial dispatch and queued dispatch-time refresh).
 */
export function buildRoutineTriggerPayload(
  params: BuildRoutineTriggerPayloadInput,
): BuiltRoutineTriggerPayload {
  const { routine, run, triggeredAt, previousError, previousSummary } = params
  const timezone = safeRoutineTimezone(params.timezone)
  const humanSchedule = formatRoutineSchedule(routine, timezone)
  const nextScheduledFor = resolveEffectiveRoutineNextRunAt(routine, {
    activeRun: run,
    pendingRetryAttempt: null,
    timezone,
    nowMs: triggeredAt,
  })

  const currentLocal = formatLocalDateTimeWithZone(triggeredAt, timezone)
  const scheduledLocal = formatLocalDateTimeWithZone(run.scheduledFor, timezone)
  const scheduledSuffix =
    run.triggerKind === 'catch-up'
      ? ' [catch-up — overdue occurrence]'
      : run.triggerKind === 'manual'
        ? ' [manual run]'
        : ''

  const nextScheduledLine =
    routine.scheduleKind === 'manual'
      ? 'Next scheduled run: none (manual)'
      : nextScheduledFor !== null
        ? routine.scheduleKind === 'once'
          ? `Next scheduled run: ${formatLocalDateTimeWithZone(nextScheduledFor, timezone)} (one-off, provisional)`
          : `Next scheduled run: ${formatLocalDateTimeWithZone(nextScheduledFor, timezone)} (provisional)`
        : !routine.enabled
          ? 'Next scheduled run: none (paused)'
          : routine.scheduleKind === 'once'
            ? 'Next scheduled run: none (one-off)'
            : 'Next scheduled run: none'

  const lines: string[] = [
    `Routine: ${routine.name} (id: ${routine.id})`,
    `Run: ${run.id} (attempt ${run.attempt} of ${run.maxAttempts})`,
    `Current time: ${currentLocal}`,
    `Schedule: ${humanSchedule}`,
  ]

  if (routine.scheduleKind === 'cron' && routine.cronExpression) {
    lines.push(`Cron: ${routine.cronExpression}`)
  }

  lines.push(`Scheduled for: ${scheduledLocal}${scheduledSuffix}`, nextScheduledLine)

  if (run.triggerKind === 'manual') {
    lines.push(
      routine.scheduleKind === 'manual'
        ? 'Trigger: manual run requested (on-demand routine; single attempt, no automatic retry).'
        : 'Trigger: manual run requested (does not shift the regular schedule or auto-retry).',
    )
  }

  if (run.attempt > 1) {
    const errDetail = previousError?.trim() || 'previous attempt failed'
    const summaryPart = previousSummary?.trim() ? ` Previous summary: ${previousSummary.trim()}.` : ''
    lines.push(
      `Retry context (attempt ${run.attempt} of ${run.maxAttempts}): previous run failed with ${errDetail}.${summaryPart} Verify existing work and conversation transcript before repeating non-idempotent actions.`,
    )
  }

  lines.push('', 'Instructions:', routine.instructions, '')

  if (routine.scheduleKind === 'once') {
    if (nextScheduledFor !== null) {
      lines.push(
        'Note: This is a one-off routine. The next scheduled run above is provisional and may change if this routine is updated or paused; after that scheduled run fires, it will not fire again automatically unless you call `update_routine` with a future schedule or create a follow-up routine with `create_routine`.',
      )
    } else {
      lines.push(
        'Note: This is a one-off routine. It will not fire again automatically unless you call `update_routine` with a future schedule or create a follow-up routine with `create_routine`.',
      )
    }
  } else if (routine.scheduleKind === 'cron') {
    lines.push(
      'Note: Next scheduled run is provisional and may change if this routine is updated, paused, retried, or skipped. If you need to change future schedules, call `update_routine` or `create_routine` before `complete_routine`; call `get_routine` or `list_routines` to confirm authoritative state.',
    )
  }

  lines.push(
    routine.scheduleKind === 'manual'
      ? `When you finish, call \`complete_routine\` with \`routineId: "${routine.id}"\`, \`runId: "${run.id}"\`, and \`outcome: "success"\` or \`"failed"\` (plus optional \`summary\` and \`error\`).`
      : `When you finish (after scheduling any next run if needed), call \`complete_routine\` with \`routineId: "${routine.id}"\`, \`runId: "${run.id}"\`, and \`outcome: "success"\` or \`"failed"\` (plus optional \`summary\`, \`error\`, and \`retryable\`).`,
  )

  const origin: Extract<MessageOrigin, { kind: 'system' }> = {
    kind: 'system',
    source: 'routine',
    label: `Routine: ${routine.name}`,
    routineId: routine.id,
    routineName: routine.name,
    runId: run.id,
    attempt: run.attempt,
    maxAttempts: run.maxAttempts,
    scheduleLabel: humanSchedule,
    scheduledFor: run.scheduledFor,
    triggeredAt,
    nextScheduledFor,
    ...(routine.scheduleKind === 'cron' && routine.cronExpression
      ? { cronExpression: routine.cronExpression }
      : {}),
    timezone,
    triggerKind: run.triggerKind,
  }

  return {
    text: lines.join('\n'),
    origin,
    nextScheduledFor,
  }
}

function formatRetryBackoffLabel(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  return minutes === 1 ? '1 minute' : `${minutes} minutes`
}

export function createRoutineService(options: CreateRoutineServiceOptions): RoutineService {
  const now = options.now ?? (() => Date.now())
  const retryBackoffMs =
    options.retryBackoffMs && options.retryBackoffMs.length > 0
      ? options.retryBackoffMs
      : ROUTINE_RETRY_BACKOFF_MS
  const inFlightRuns = new Map<string, InFlightRunState>()

  const currentTimezone = (): string => safeRoutineTimezone(options.getTimezone())

  const requireDb = (): BotsDb => {
    const db = options.getDb()
    if (!db) {
      throw new Error('Bots database is currently unavailable.')
    }
    return db
  }

  const getBotName = (db: BotsDb, botId: string): string => {
    return options.bots.getBotName?.(botId) ?? db.getBot(botId)?.name ?? botId
  }

  const isBotDisabled = (db: BotsDb | null, botId: string): boolean => {
    return Boolean(db?.getBot(botId)?.disabled)
  }

  const getPendingRetryJobPayload = (routineId: string): RoutineFireJobPayload | null => {
    const scheduled = options.jobs.getScheduled(routineSchedulerKey(routineId))
    if (!scheduled || scheduled.state !== 'queued') return null
    const payload = scheduled.payload as Partial<RoutineFireJobPayload> | null | undefined
    if (!payload || payload.triggerKind !== 'retry') return null
    return payload as RoutineFireJobPayload
  }

  const toBotRoutineDto = (db: BotsDb, record: BotRoutineRecord, timezone: string): BotRoutine => {
    const activeRun = db.getActiveRoutineRun(record.id)
    const botDisabled = isBotDisabled(db, record.botId)
    const pendingRetry = record.scheduleKind === 'manual' || botDisabled ? null : getPendingRetryJobPayload(record.id)
    const pendingRetryAttempt = pendingRetry && typeof pendingRetry.attempt === 'number' ? pendingRetry.attempt : null
    const status = deriveRoutineStatus(record, { activeRun, pendingRetryAttempt })
    const effectiveNextRunAt = botDisabled
      ? null
      : resolveEffectiveRoutineNextRunAt(record, {
          activeRun,
          pendingRetryAttempt,
          timezone,
          nowMs: now(),
        })
    return {
      ...record,
      nextRunAt: effectiveNextRunAt,
      status,
      humanSchedule: formatRoutineSchedule(record, timezone),
      timezone,
      activeRun,
      pendingRetryAttempt,
      maxAttempts: record.scheduleKind === 'manual' ? 1 : ROUTINE_MAX_ATTEMPTS,
    }
  }

  const listRoutinesInternal = (db: BotsDb, botId: string, timezone = currentTimezone()): BotRoutine[] => {
    const records = db.listRoutinesForBot(botId)
    return sortBotRoutines(records.map((rec) => toBotRoutineDto(db, rec, timezone)))
  }

  const broadcastBotRoutines = (db: BotsDb | null, botId: string, timezone = currentTimezone()): void => {
    if (!options.eventBus) return
    const routines = db ? listRoutinesInternal(db, botId, timezone) : []
    const payload: BotRoutinesChangedPayload = {
      botId,
      routines,
      timezone,
    }
    options.eventBus.publish('bot.routines', payload)
  }

  const emitFailureNotification = (
    db: BotsDb,
    routine: BotRoutineRecord,
    run: BotRoutineRun,
    errorText: string,
    summaryText: string | null,
  ): void => {
    const notification: BotRoutineFailureNotification = {
      botId: routine.botId,
      botName: getBotName(db, routine.botId),
      routineId: routine.id,
      routineName: routine.name,
      runId: run.id,
      attempt: run.attempt,
      maxAttempts: run.maxAttempts,
      error: errorText,
      summary: summaryText,
    }
    options.onFailureNotification?.(notification)
    options.eventBus?.publish('bot.routineFailure', notification)
  }

  const upsertFireJob = (
    routine: BotRoutineRecord,
    params: {
      runAt: number
      scheduledFor: number
      attempt: number
      triggerKind: RoutineTriggerKind
      retryOfRunId?: string | null
      previousError?: string | null
      previousSummary?: string | null
      lineage?: BotQueuedLineage | null
    },
  ): void => {
    const payload: RoutineFireJobPayload = {
      routineId: routine.id,
      botId: routine.botId,
      scheduledFor: Math.floor(params.scheduledFor),
      attempt: Math.max(1, Math.floor(params.attempt)),
      triggerKind: params.triggerKind,
      scheduleRevision: routine.scheduleRevision,
      ...(params.retryOfRunId ? { retryOfRunId: params.retryOfRunId } : {}),
      ...(params.previousError ? { previousError: params.previousError } : {}),
      ...(params.previousSummary ? { previousSummary: params.previousSummary } : {}),
      ...(params.lineage ? { lineage: params.lineage } : {}),
    }
    const db = options.getDb()
    if (isBotDisabled(db, routine.botId)) {
      cancelFireJob(routine.id)
      return
    }
    const resolvedBotName = options.bots.getBotName?.(routine.botId) ?? db?.getBot(routine.botId)?.name ?? undefined
    const trimmedBotName = resolvedBotName?.trim() || undefined
    options.jobs.schedule<RoutineFireJobPayload>(ROUTINE_FIRE_JOB_KIND, payload, {
      schedulerKey: routineSchedulerKey(routine.id),
      mutexKey: routineMutexKey(routine.id),
      runAt: Math.floor(params.runAt),
      maxAttempts: 3,
      createdBy: trimmedBotName
        ? { kind: 'bot', botId: routine.botId, botName: trimmedBotName }
        : { kind: 'bot', botId: routine.botId },
    })
  }

  const cancelFireJob = (routineId: string): void => {
    try {
      options.jobs.cancelScheduled(routineSchedulerKey(routineId), { includeRunning: false })
    } catch {
      // Best effort: job may already be terminal or missing.
    }
  }

  const refreshRoutineTriggerForDispatch = (input: {
    routineId: string
    runId: string
    previousError?: string | null
    previousSummary?: string | null
  }): { text: string; origin: Extract<MessageOrigin, { kind: 'system' }> } | null => {
    const db = options.getDb()
    if (!db) return null
    const routine = db.getRoutine(input.routineId)
    const run = db.getRoutineRun(input.runId)
    if (!routine || !run || run.routineId !== routine.id || run.status !== 'running') {
      return null
    }
    const { text, origin } = buildRoutineTriggerPayload({
      routine,
      run,
      timezone: currentTimezone(),
      triggeredAt: now(),
      previousError: input.previousError,
      previousSummary: input.previousSummary,
    })
    return { text, origin }
  }

  const dispatchRoutineRun = async (
    db: BotsDb,
    routine: BotRoutineRecord,
    params: {
      scheduledFor: number
      attempt: number
      triggerKind: RoutineTriggerKind
      previousError?: string | null
      previousSummary?: string | null
      lineage?: BotQueuedLineage | null
    },
  ): Promise<{ run: BotRoutineRun; dispatched: boolean }> => {
    const timezone = currentTimezone()
    const runId = `run-${randomUUID()}`
    const startedAt = now()
    const botName = getBotName(db, routine.botId)
    const causeRef = sanitizeCauseRef(`routine:${routine.id}/run:${runId}`)
    const incomingLineage = parseBotQueuedLineage(params.lineage)
    const runLineage: BotQueuedLineage = incomingLineage
      ? {
          ...incomingLineage,
          causeKind: 'routine',
          causeRef,
        }
      : {
          traceId: generateUuidV7(startedAt),
          parentTurnId: null,
          parentBotId: null,
          parentBotName: null,
          causeKind: 'routine',
          causeRef,
          triggerKind: params.triggerKind === 'manual' ? 'user' : 'routine',
          delegationDepth: 0,
          rootBotId: routine.botId,
          rootBotName: botName,
        }

    const run = db.createRoutineRun({
      id: runId,
      routineId: routine.id,
      scheduledFor: params.scheduledFor,
      attempt: params.attempt,
      maxAttempts: params.triggerKind === 'manual' || routine.scheduleKind === 'manual' ? 1 : ROUTINE_MAX_ATTEMPTS,
      status: 'running',
      triggerKind: params.triggerKind,
      retryable: null,
      summary: null,
      error: null,
      startedAt,
      finishedAt: null,
      traceId: runLineage.traceId,
      lineage: runLineage,
    })

    inFlightRuns.set(run.id, {
      runId: run.id,
      routineId: routine.id,
      botId: routine.botId,
      attempt: run.attempt,
      maxAttempts: run.maxAttempts,
      triggerKind: run.triggerKind,
      scheduleRevisionAtStart: routine.scheduleRevision,
      reported: null,
    })

    db.updateRoutine(routine.id, {
      lastRunAt: startedAt,
      lastRunStatus: 'running',
      updatedAt: startedAt,
    })
    broadcastBotRoutines(db, routine.botId, timezone)

    const { text: promptText, origin } = buildRoutineTriggerPayload({
      routine,
      run,
      timezone,
      triggeredAt: startedAt,
      previousError: params.previousError,
      previousSummary: params.previousSummary,
    })

    const result = await options.bots.deliverRoutineTrigger({
      botId: routine.botId,
      routineId: routine.id,
      runId: run.id,
      text: promptText,
      origin,
      attempt: run.attempt,
      maxAttempts: run.maxAttempts,
      scheduledFor: run.scheduledFor,
      triggerKind: run.triggerKind,
      scheduleRevisionAtStart: routine.scheduleRevision,
      ...(params.previousError !== undefined ? { previousError: params.previousError } : {}),
      ...(params.previousSummary !== undefined ? { previousSummary: params.previousSummary } : {}),
      lineage: runLineage,
    })

    if (result.status !== 'dispatched' && result.status !== 'queued') {
      if (result.status === 'dropped_disabled') {
        finalizeRunInternal(run.id, {
          aborted: true,
          manualAbort: false,
          disableAbort: true,
          turnError: null,
        })
        const updatedRun = db.getRoutineRun(run.id) ?? run
        return { run: updatedRun, dispatched: false }
      }
      // Bot unavailable / deleted / no model: finalize immediately as non-retryable failure.
      const state = inFlightRuns.get(run.id)
      if (state) {
        state.reported = {
          outcome: 'failed',
          summary: null,
          error: result.reason,
          retryable: false,
        }
      }
      finalizeRunInternal(run.id, { aborted: false, manualAbort: false, turnError: result.reason })
      const updatedRun = db.getRoutineRun(run.id) ?? run
      return { run: updatedRun, dispatched: false }
    }

    return { run, dispatched: true }
  }

  const markMissedOneOffSkipped = (
    db: BotsDb,
    routine: BotRoutineRecord,
    nowMs: number,
  ): boolean => {
    if (routine.scheduleKind !== 'once' || routine.runAt === null || routine.runAt > nowMs) {
      return false
    }
    const existing = db.getRoutineRunByOccurrence(routine.id, routine.runAt, 1)
    if (existing) {
      if (routine.nextRunAt !== null) {
        db.updateRoutine(routine.id, { nextRunAt: null, updatedAt: nowMs })
      }
      cancelFireJob(routine.id)
      return false
    }
    db.createRoutineRun({
      id: `run-${randomUUID()}`,
      routineId: routine.id,
      scheduledFor: routine.runAt,
      attempt: 1,
      maxAttempts: ROUTINE_MAX_ATTEMPTS,
      status: 'skipped',
      triggerKind: 'scheduled',
      retryable: false,
      summary: null,
      error: 'Skipped: bot was disabled',
      startedAt: nowMs,
      finishedAt: nowMs,
    })
    db.updateRoutine(routine.id, {
      lastRunAt: nowMs,
      lastRunStatus: 'skipped',
      lastRunError: 'Skipped: bot was disabled',
      nextRunAt: null,
      updatedAt: nowMs,
    })
    db.pruneRoutineRuns(routine.id, { now: nowMs })
    cancelFireJob(routine.id)
    return true
  }

  const advanceRecurringAfterSkipOrSettle = (
    db: BotsDb,
    routine: BotRoutineRecord,
    afterMs: number,
    timezone: string,
  ): void => {
    if (routine.scheduleKind !== 'cron' || !routine.cronExpression) return
    if (isBotDisabled(db, routine.botId)) {
      if (routine.nextRunAt !== null) {
        db.updateRoutine(routine.id, { nextRunAt: null, updatedAt: now() })
      }
      cancelFireJob(routine.id)
      return
    }
    try {
      const nextAt = computeNextCronOccurrence(routine.cronExpression, timezone, afterMs)
      const updated = db.updateRoutine(routine.id, {
        nextRunAt: nextAt,
        updatedAt: now(),
      })
      if (updated && isRoutineRunnable(updated)) {
        upsertFireJob(updated, {
          runAt: nextAt,
          scheduledFor: nextAt,
          attempt: 1,
          triggerKind: 'scheduled',
        })
      }
    } catch (error) {
      options.onLog?.(
        `routine ${routine.id}: failed to compute next cron occurrence: ${error instanceof Error ? error.message : String(error)}`,
      )
      db.updateRoutine(routine.id, { nextRunAt: null, updatedAt: now() })
    }
  }

  const cancelQueuedRoutineRunInternal = (
    db: BotsDb,
    runId: string,
    reason: string,
    finishedAt: number,
  ): string | null => {
    inFlightRuns.delete(runId)
    const run = db.getRoutineRun(runId)
    if (!run || run.status !== 'running') return null

    db.updateRoutineRun(runId, {
      status: 'cancelled',
      retryable: false,
      error: reason,
      finishedAt,
    })

    const routine = db.getRoutine(run.routineId)
    if (!routine) return null

    if (!db.getActiveRoutineRun(routine.id) && routine.lastRunStatus === 'running') {
      db.updateRoutine(routine.id, {
        lastRunAt: run.startedAt,
        lastRunStatus: 'cancelled',
        lastRunError: reason,
        updatedAt: finishedAt,
      })
    }
    db.pruneRoutineRuns(routine.id, { now: finishedAt })
    return routine.botId
  }

  const cancelQueuedRoutineRun = (runId: string, reason = 'Cancelled before dispatch'): void => {
    const db = options.getDb()
    if (!db) {
      inFlightRuns.delete(runId)
      return
    }
    const botId = cancelQueuedRoutineRunInternal(db, runId, reason, now())
    if (botId) {
      broadcastBotRoutines(db, botId, currentTimezone())
    }
  }

  const finalizeRunInternal = (runId: string, settlement: RoutineTurnSettlement): void => {
    const db = options.getDb()
    const inFlight = inFlightRuns.get(runId)
    inFlightRuns.delete(runId)
    if (!db) return

    const run = db.getRoutineRun(runId)
    if (!run || run.status !== 'running') return

    const finishedAt = now()
    const timezone = currentTimezone()
    const reported = inFlight?.reported ?? null
    const scheduleRevisionAtStart = inFlight?.scheduleRevisionAtStart
    const routineAtSettle = db.getRoutine(run.routineId)
    const botDisabled = Boolean(routineAtSettle && isBotDisabled(db, routineAtSettle.botId))
    const isManualNonRetryable = run.triggerKind === 'manual' || routineAtSettle?.scheduleKind === 'manual'

    let finalStatus: 'succeeded' | 'failed' | 'cancelled'
    let finalSummary: string | null = reported?.summary ?? run.summary ?? null
    let finalError: string | null = null
    let finalRetryable: boolean | null = null

    if (settlement.disableAbort || (botDisabled && (settlement.aborted || settlement.manualAbort))) {
      finalStatus = 'cancelled'
      finalError = 'Cancelled: bot disabled'
      finalRetryable = false
    } else if (settlement.manualAbort) {
      finalStatus = 'cancelled'
      finalError = 'Cancelled by user'
      finalRetryable = false
    } else if (reported) {
      if (reported.outcome === 'success') {
        finalStatus = 'succeeded'
        finalError = null
        finalRetryable = null
      } else {
        finalStatus = 'failed'
        finalError = reported.error ?? 'Routine reported failure'
        finalRetryable = isManualNonRetryable ? false : reported.retryable !== false
      }
    } else if (settlement.turnError) {
      finalStatus = 'failed'
      const cleanErr = capDetail(settlement.turnError) ?? 'Unknown model error'
      finalError = cleanErr.startsWith('model_error:') ? cleanErr : `model_error: ${cleanErr}`
      finalRetryable = !isManualNonRetryable
    } else if (settlement.aborted) {
      finalStatus = 'failed'
      finalError = 'aborted'
      finalRetryable = !isManualNonRetryable
    } else {
      finalStatus = 'failed'
      finalError = 'completion_not_reported'
      finalRetryable = !isManualNonRetryable
    }

    const updatedRun =
      db.updateRoutineRun(runId, {
        status: finalStatus,
        retryable: finalRetryable,
        summary: finalSummary,
        error: finalError,
        finishedAt,
      }) ?? run

    const routine = routineAtSettle
    if (!routine) {
      if (inFlight?.botId) broadcastBotRoutines(db, inFlight.botId, timezone)
      return
    }

    db.updateRoutine(routine.id, {
      lastRunAt: run.startedAt,
      lastRunStatus: finalStatus,
      lastRunError: finalError,
      lastRunSummary: finalSummary,
      updatedAt: finishedAt,
    })
    db.pruneRoutineRuns(routine.id, { now: finishedAt })

    const refreshed = db.getRoutine(routine.id) ?? routine
    const botChangedScheduleDuringTurn =
      scheduleRevisionAtStart !== undefined && refreshed.scheduleRevision !== scheduleRevisionAtStart

    if (run.triggerKind === 'manual' || refreshed.scheduleKind === 'manual') {
      // Manual run or manual (on-demand) routine: no schedule shift, auto-finish, or automatic retry.
      broadcastBotRoutines(db, refreshed.botId, timezone)
      return
    }

    if (!refreshed.enabled) {
      db.updateRoutine(refreshed.id, { nextRunAt: null, updatedAt: finishedAt })
      cancelFireJob(refreshed.id)
      broadcastBotRoutines(db, refreshed.botId, timezone)
      return
    }

    if (botDisabled) {
      // Bot is disabled: never schedule retries, never mutate per-routine `enabled`, and never re-arm fire jobs.
      if (finalStatus === 'succeeded' && refreshed.scheduleKind === 'once') {
        db.updateRoutine(refreshed.id, {
          completedAt: finishedAt,
          failedAt: null,
          nextRunAt: null,
          updatedAt: finishedAt,
        })
      } else {
        db.updateRoutine(refreshed.id, {
          nextRunAt: null,
          updatedAt: finishedAt,
        })
      }
      cancelFireJob(refreshed.id)
      broadcastBotRoutines(db, refreshed.botId, timezone)
      return
    }

    if (botChangedScheduleDuringTurn) {
      // Bot explicitly updated this routine's schedule during the turn: respect that schedule.
      broadcastBotRoutines(db, refreshed.botId, timezone)
      return
    }

    if (finalStatus === 'succeeded') {
      if (refreshed.scheduleKind === 'once') {
        db.updateRoutine(refreshed.id, {
          completedAt: finishedAt,
          failedAt: null,
          nextRunAt: null,
          updatedAt: finishedAt,
        })
        cancelFireJob(refreshed.id)
      } else {
        advanceRecurringAfterSkipOrSettle(db, refreshed, finishedAt, timezone)
      }
    } else if (finalStatus === 'failed') {
      const canRetry = finalRetryable !== false && run.attempt < run.maxAttempts
      if (canRetry) {
        const delayMs =
          retryBackoffMs[Math.min(run.attempt - 1, retryBackoffMs.length - 1)] ?? 60_000
        const retryAt = finishedAt + delayMs
        const updated =
          db.updateRoutine(refreshed.id, {
            nextRunAt: retryAt,
            updatedAt: finishedAt,
          }) ?? refreshed
        const retryLineage: BotQueuedLineage | null =
          run.lineage ??
          (run.traceId
            ? {
                traceId: run.traceId,
                parentTurnId: null,
                causeKind: 'routine',
                causeRef: sanitizeCauseRef(`routine:${refreshed.id}/retry-of:${run.id}`),
                triggerKind: 'routine',
                delegationDepth: 0,
                rootBotId: refreshed.botId,
                rootBotName: getBotName(db, refreshed.botId),
              }
            : null)
        upsertFireJob(updated, {
          runAt: retryAt,
          scheduledFor: retryAt,
          attempt: run.attempt + 1,
          triggerKind: 'retry',
          retryOfRunId: run.id,
          previousError: finalError,
          previousSummary: finalSummary,
          lineage: retryLineage,
        })
      } else {
        emitFailureNotification(db, refreshed, updatedRun, finalError ?? 'Routine failed', finalSummary)
        if (refreshed.scheduleKind === 'once') {
          db.updateRoutine(refreshed.id, {
            failedAt: finishedAt,
            completedAt: null,
            nextRunAt: null,
            updatedAt: finishedAt,
          })
          cancelFireJob(refreshed.id)
        } else {
          // Recurring routine stays enabled for its next normal cron occurrence.
          advanceRecurringAfterSkipOrSettle(db, refreshed, finishedAt, timezone)
        }
      }
    } else if (settlement.disableAbort) {
      // Aborted due to bot disable: preserve per-routine `enabled` flag and never schedule a retry.
      if (refreshed.scheduleKind === 'once') {
        db.updateRoutine(refreshed.id, {
          nextRunAt: null,
          updatedAt: finishedAt,
        })
        cancelFireJob(refreshed.id)
      } else {
        advanceRecurringAfterSkipOrSettle(db, refreshed, finishedAt, timezone)
      }
    } else {
      // Manual user abort -> cancelled, no automatic retry, advance normal schedule.
      if (refreshed.scheduleKind === 'once') {
        db.updateRoutine(refreshed.id, {
          enabled: false,
          nextRunAt: null,
          updatedAt: finishedAt,
        })
        cancelFireJob(refreshed.id)
      } else {
        advanceRecurringAfterSkipOrSettle(db, refreshed, finishedAt, timezone)
      }
    }

    broadcastBotRoutines(db, refreshed.botId, timezone)
  }

  // Register the durable routine.fire job kind on JobsService.
  options.jobs.register<RoutineFireJobPayload, { runId: string; status: string } | JobSkipResult>(
    ROUTINE_FIRE_JOB_KIND,
    {
      label: 'Scheduled routine',
      description: 'Fire a scheduled bot routine',
      concurrency: 4,
      maxAttempts: 3,
      mutexKey: (payload) => routineMutexKey(payload.routineId),
      describeTarget: (payload) => {
        const db = options.getDb()
        const routine = db?.getRoutine(payload.routineId)
        if (!routine) return payload.routineId
        const botName = db ? getBotName(db, routine.botId) : payload.botId
        return `${botName} · ${routine.name}`
      },
      describeResult: (result) => {
        if (result && typeof result === 'object' && 'skipped' in result && result.skipped) {
          return result.reason ? `Skipped: ${result.reason}` : 'Skipped'
        }
        if (result && typeof result === 'object' && 'runId' in result) {
          return `Dispatched (${result.runId})`
        }
        return 'Done'
      },
      resolveCreatedBy: (payload) => {
        const db = options.getDb()
        const routine = payload?.routineId ? db?.getRoutine(payload.routineId) : null
        const botId = (routine?.botId ?? payload?.botId ?? '').trim()
        if (!botId) return null
        const resolvedName = (options.bots.getBotName?.(botId) ?? db?.getBot(botId)?.name ?? '').trim()
        return resolvedName ? { kind: 'bot', botId, botName: resolvedName } : { kind: 'bot', botId }
      },
      handler: async (payload) => {
        const db = options.getDb()
        if (!db) {
          return { skipped: true, reason: 'bots-db-unavailable' }
        }
        const routine = db.getRoutine(payload.routineId)
        if (!routine || routine.botId !== payload.botId) {
          return { skipped: true, reason: 'routine-deleted' }
        }
        const bot = db.getBot(routine.botId)
        if (!bot) {
          return { skipped: true, reason: 'bot-deleted' }
        }
        if (bot.disabled) {
          cancelFireJob(routine.id)
          const nowMs = now()
          if (routine.scheduleKind === 'once' && routine.runAt !== null && routine.runAt <= nowMs) {
            markMissedOneOffSkipped(db, routine, nowMs)
          } else if (routine.nextRunAt !== null) {
            db.updateRoutine(routine.id, { nextRunAt: null, updatedAt: nowMs })
          }
          broadcastBotRoutines(db, routine.botId, currentTimezone())
          return { skipped: true, reason: 'bot-disabled' }
        }
        if (routine.scheduleKind === 'manual') {
          return { skipped: true, reason: 'routine-manual' }
        }
        if (!isRoutineRunnable(routine)) {
          return { skipped: true, reason: 'routine-disabled' }
        }

        const existingOccurrence = db.getRoutineRunByOccurrence(routine.id, payload.scheduledFor, payload.attempt)
        if (existingOccurrence) {
          return { skipped: true, reason: 'already-dispatched' }
        }

        const nowMs = now()
        const timezone = currentTimezone()

        // Busy-bot one-queued-occurrence-per-routine rule:
        if (options.bots.hasQueuedRoutinePrompt(routine.botId, routine.id)) {
          db.createRoutineRun({
            id: `run-${randomUUID()}`,
            routineId: routine.id,
            scheduledFor: payload.scheduledFor,
            attempt: payload.attempt,
            maxAttempts: ROUTINE_MAX_ATTEMPTS,
            status: 'skipped',
            triggerKind: payload.triggerKind,
            retryable: false,
            summary: null,
            error: 'Skipped: previous occurrence already queued',
            startedAt: nowMs,
            finishedAt: nowMs,
          })
          db.pruneRoutineRuns(routine.id, { now: nowMs })
          if (routine.scheduleKind === 'cron') {
            advanceRecurringAfterSkipOrSettle(db, routine, nowMs, timezone)
          }
          broadcastBotRoutines(db, routine.botId, timezone)
          return { skipped: true, reason: 'already-queued' }
        }

        const effectiveTriggerKind: RoutineTriggerKind =
          payload.triggerKind === 'scheduled' && nowMs - payload.scheduledFor > CATCH_UP_GRACE_MS
            ? 'catch-up'
            : payload.triggerKind

        const { run } = await dispatchRoutineRun(db, routine, {
          scheduledFor: payload.scheduledFor,
          attempt: payload.attempt,
          triggerKind: effectiveTriggerKind,
          previousError: payload.previousError,
          previousSummary: payload.previousSummary,
          lineage: payload.lineage ?? null,
        })

        return { runId: run.id, status: run.status }
      },
    },
  )

  const reconcileOnStartup = (): void => {
    const db = options.getDb()
    if (!db) return
    const nowMs = now()
    const timezone = currentTimezone()
    const affectedBots = new Set<string>()
    const retryScheduledRoutines = new Set<string>()

    // 1. Recover runs left 'running' from a previous process.
    //    Runs still queued in the durable `bot.inbox` (not yet dispatched to an active turn)
    //    stay pending and are re-registered in `inFlightRuns` so startup auto-drain executes
    //    them cleanly rather than marking them interrupted.
    const orphanedRuns = db.listRunningRoutineRuns()
    for (const run of orphanedRuns) {
      if (inFlightRuns.has(run.id)) continue
      const routine = db.getRoutine(run.routineId)
      if (options.bots.hasPendingRoutineRun?.(run.id)) {
        if (routine) {
          inFlightRuns.set(run.id, {
            runId: run.id,
            routineId: routine.id,
            botId: routine.botId,
            attempt: run.attempt,
            maxAttempts: run.maxAttempts,
            triggerKind: run.triggerKind,
            scheduleRevisionAtStart: routine.scheduleRevision,
            reported: null,
          })
          affectedBots.add(routine.botId)
          if (run.triggerKind !== 'manual') {
            retryScheduledRoutines.add(routine.id)
          }
        }
        continue
      }

      const bot = routine ? db.getBot(routine.botId) : null
      if (bot?.disabled) {
        // Pre-crash interrupted non-queued routine run for a disabled bot: finalize as cancelled with zero retry.
        db.updateRoutineRun(run.id, {
          status: 'cancelled',
          error: 'Cancelled: bot disabled',
          retryable: false,
          finishedAt: nowMs,
        })
        if (routine) {
          affectedBots.add(routine.botId)
          db.updateRoutine(routine.id, {
            lastRunAt: run.startedAt,
            lastRunStatus: 'cancelled',
            lastRunError: 'Cancelled: bot disabled',
            lastRunSummary: run.summary,
            nextRunAt: null,
            updatedAt: nowMs,
          })
          db.pruneRoutineRuns(routine.id, { now: nowMs })
          cancelFireJob(routine.id)
        }
        continue
      }

      const updatedRun =
        db.updateRoutineRun(run.id, {
          status: 'failed',
          error: 'interrupted',
          retryable: run.triggerKind !== 'manual',
          finishedAt: nowMs,
        }) ?? run

      if (!routine) continue
      affectedBots.add(routine.botId)

      db.updateRoutine(routine.id, {
        lastRunAt: run.startedAt,
        lastRunStatus: 'failed',
        lastRunError: 'interrupted',
        lastRunSummary: run.summary,
        updatedAt: nowMs,
      })
      db.pruneRoutineRuns(routine.id, { now: nowMs })

      if (run.triggerKind === 'manual' || routine.scheduleKind === 'manual') continue

      if (isRoutineRunnable(routine) && run.attempt < run.maxAttempts) {
        const delayMs =
          retryBackoffMs[Math.min(run.attempt - 1, retryBackoffMs.length - 1)] ?? 60_000
        const retryAt = nowMs + delayMs
        const updated =
          db.updateRoutine(routine.id, {
            nextRunAt: retryAt,
            updatedAt: nowMs,
          }) ?? routine
        const retryLineage: BotQueuedLineage | null =
          run.lineage ??
          (run.traceId
            ? {
                traceId: run.traceId,
                parentTurnId: null,
                causeKind: 'routine',
                causeRef: sanitizeCauseRef(`routine:${routine.id}/retry-of:${run.id}`),
                triggerKind: 'routine',
                delegationDepth: 0,
                rootBotId: routine.botId,
                rootBotName: getBotName(db, routine.botId),
              }
            : null)
        upsertFireJob(updated, {
          runAt: retryAt,
          scheduledFor: retryAt,
          attempt: run.attempt + 1,
          triggerKind: 'retry',
          retryOfRunId: run.id,
          previousError: 'interrupted',
          previousSummary: run.summary,
          lineage: retryLineage,
        })
        retryScheduledRoutines.add(routine.id)
      } else if (isRoutineRunnable(routine)) {
        emitFailureNotification(db, routine, updatedRun, 'interrupted', run.summary)
        if (routine.scheduleKind === 'once') {
          db.updateRoutine(routine.id, {
            failedAt: nowMs,
            completedAt: null,
            nextRunAt: null,
            updatedAt: nowMs,
          })
          cancelFireJob(routine.id)
        } else {
          advanceRecurringAfterSkipOrSettle(db, routine, nowMs, timezone)
          retryScheduledRoutines.add(routine.id)
        }
      }
    }

    // 2. Schedule all enabled routines and catch up overdue ones once (skipping disabled bots).
    const enabledRoutines = db.listEnabledRoutines()
    for (const routine of enabledRoutines) {
      if (routine.scheduleKind === 'manual') continue
      if (retryScheduledRoutines.has(routine.id)) continue
      const bot = db.getBot(routine.botId)
      if (!bot) continue
      affectedBots.add(routine.botId)

      if (bot.disabled) {
        cancelFireJob(routine.id)
        if (routine.scheduleKind === 'once' && routine.runAt !== null && routine.runAt <= nowMs) {
          markMissedOneOffSkipped(db, routine, nowMs)
        } else if (routine.nextRunAt !== null) {
          db.updateRoutine(routine.id, { nextRunAt: null, updatedAt: nowMs })
        }
        continue
      }

      // If a pending retry job is already queued in opengit.sqlite for this routine, preserve it.
      const pendingRetry = getPendingRetryJobPayload(routine.id)
      if (pendingRetry) {
        const existingRetryRun = db.getRoutineRunByOccurrence(
          routine.id,
          pendingRetry.scheduledFor,
          pendingRetry.attempt,
        )
        if (!existingRetryRun) {
          continue
        }
      }

      if (routine.scheduleKind === 'once') {
        if (routine.runAt === null) {
          db.updateRoutine(routine.id, { nextRunAt: null, updatedAt: nowMs })
          cancelFireJob(routine.id)
          continue
        }
        const alreadyRan = db.getRoutineRunByOccurrence(routine.id, routine.runAt, 1)
        if (alreadyRan) {
          // Occurrence was already dispatched earlier (e.g. finished before crash without clearing).
          continue
        }
        if (routine.runAt <= nowMs) {
          // Overdue one-off: catch up once immediately.
          db.updateRoutine(routine.id, { nextRunAt: nowMs, updatedAt: nowMs })
          upsertFireJob(routine, {
            runAt: nowMs,
            scheduledFor: routine.runAt,
            attempt: 1,
            triggerKind: 'catch-up',
          })
        } else {
          if (routine.nextRunAt !== routine.runAt) {
            db.updateRoutine(routine.id, { nextRunAt: routine.runAt, updatedAt: nowMs })
          }
          upsertFireJob(routine, {
            runAt: routine.runAt,
            scheduledFor: routine.runAt,
            attempt: 1,
            triggerKind: 'scheduled',
          })
        }
      } else if (routine.cronExpression) {
        if (routine.nextRunAt !== null && routine.nextRunAt <= nowMs) {
          const alreadyRan = db.getRoutineRunByOccurrence(routine.id, routine.nextRunAt, 1)
          if (!alreadyRan) {
            // Overdue recurring: run catch-up once; settlement jumps to next future slot.
            upsertFireJob(routine, {
              runAt: nowMs,
              scheduledFor: routine.nextRunAt,
              attempt: 1,
              triggerKind: 'catch-up',
            })
          } else {
            advanceRecurringAfterSkipOrSettle(db, routine, nowMs, timezone)
          }
        } else if (routine.nextRunAt === null) {
          advanceRecurringAfterSkipOrSettle(db, routine, nowMs, timezone)
        } else {
          upsertFireJob(routine, {
            runAt: routine.nextRunAt,
            scheduledFor: routine.nextRunAt,
            attempt: 1,
            triggerKind: 'scheduled',
          })
        }
      }
    }

    for (const botId of affectedBots) {
      broadcastBotRoutines(db, botId, timezone)
    }
  }

  const onTimezoneChanged = (nextTimezone?: string): void => {
    const db = options.getDb()
    if (!db) return
    const timezone = safeRoutineTimezone(nextTimezone ?? options.getTimezone())
    const nowMs = now()
    const allRoutines = db.listAllRoutines()
    const botIds = new Set<string>()

    for (const routine of allRoutines) {
      botIds.add(routine.botId)
      if (!isRoutineRunnable(routine)) continue
      if (isBotDisabled(db, routine.botId)) {
        cancelFireJob(routine.id)
        if (routine.nextRunAt !== null) {
          db.updateRoutine(routine.id, { nextRunAt: null, updatedAt: nowMs })
        }
        continue
      }
      if (routine.scheduleKind === 'manual') {
        // Manual (on-demand) routines have no schedule to recompute.
        continue
      }
      if (routine.scheduleKind === 'once') {
        // One-off routines keep their absolute UTC instant unchanged; display updates via broadcast.
        continue
      }
      if (!routine.cronExpression) continue
      // Preserve active retry backoff if a retry is currently pending.
      if (getPendingRetryJobPayload(routine.id)) continue
      try {
        const nextAt = computeNextCronOccurrence(routine.cronExpression, timezone, nowMs)
        const updated =
          db.updateRoutine(routine.id, {
            nextRunAt: nextAt,
            updatedAt: nowMs,
          }) ?? routine
        upsertFireJob(updated, {
          runAt: nextAt,
          scheduledFor: nextAt,
          attempt: 1,
          triggerKind: 'scheduled',
        })
      } catch (error) {
        options.onLog?.(
          `routine ${routine.id}: timezone change reschedule failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    // Broadcast for all bots with routines (plus any open bots via listBots) so timezone captions update.
    for (const bot of db.listBots()) {
      botIds.add(bot.id)
    }
    for (const botId of botIds) {
      broadcastBotRoutines(db, botId, timezone)
    }
  }

  const onBotDeleted = (botId: string): void => {
    const db = options.getDb()
    if (db) {
      for (const routine of db.listRoutinesForBot(botId)) {
        cancelFireJob(routine.id)
      }
    }
    for (const [runId, state] of inFlightRuns) {
      if (state.botId === botId) {
        inFlightRuns.delete(runId)
      }
    }
  }

  const onBotDisabledChanged = (botId: string, disabled: boolean): void => {
    const db = options.getDb()
    if (!db) return
    const nowMs = now()
    const timezone = currentTimezone()
    const routines = db.listRoutinesForBot(botId)

    if (disabled) {
      for (const routine of routines) {
        cancelFireJob(routine.id)
        if (routine.scheduleKind !== 'manual' && routine.nextRunAt !== null) {
          db.updateRoutine(routine.id, { nextRunAt: null, updatedAt: nowMs })
        }
      }
      broadcastBotRoutines(db, botId, timezone)
      return
    }

    // Enabling: skip missed one-offs and reschedule enabled future one-off & recurring routines
    // to their next strictly future occurrence without catch-up.
    for (const routine of routines) {
      if (routine.scheduleKind === 'manual') continue
      if (!isRoutineRunnable(routine)) {
        cancelFireJob(routine.id)
        if (routine.nextRunAt !== null) {
          db.updateRoutine(routine.id, { nextRunAt: null, updatedAt: nowMs })
        }
        continue
      }

      if (routine.scheduleKind === 'once') {
        if (routine.runAt === null) {
          cancelFireJob(routine.id)
          if (routine.nextRunAt !== null) {
            db.updateRoutine(routine.id, { nextRunAt: null, updatedAt: nowMs })
          }
          continue
        }
        const alreadyRan = db.getRoutineRunByOccurrence(routine.id, routine.runAt, 1)
        if (alreadyRan) {
          cancelFireJob(routine.id)
          if (routine.nextRunAt !== null) {
            db.updateRoutine(routine.id, { nextRunAt: null, updatedAt: nowMs })
          }
          continue
        }
        if (routine.runAt <= nowMs) {
          markMissedOneOffSkipped(db, routine, nowMs)
        } else {
          const updated =
            db.updateRoutine(routine.id, {
              nextRunAt: routine.runAt,
              updatedAt: nowMs,
            }) ?? routine
          upsertFireJob(updated, {
            runAt: routine.runAt,
            scheduledFor: routine.runAt,
            attempt: 1,
            triggerKind: 'scheduled',
          })
        }
      } else if (routine.cronExpression) {
        try {
          const nextAt = computeNextCronOccurrence(routine.cronExpression, timezone, nowMs)
          const updated =
            db.updateRoutine(routine.id, {
              nextRunAt: nextAt,
              updatedAt: nowMs,
            }) ?? routine
          upsertFireJob(updated, {
            runAt: nextAt,
            scheduledFor: nextAt,
            attempt: 1,
            triggerKind: 'scheduled',
          })
        } catch (error) {
          options.onLog?.(
            `routine ${routine.id}: enable reschedule failed: ${error instanceof Error ? error.message : String(error)}`,
          )
          db.updateRoutine(routine.id, { nextRunAt: null, updatedAt: nowMs })
          cancelFireJob(routine.id)
        }
      }
    }

    broadcastBotRoutines(db, botId, timezone)
  }

  const recordUserRoutineActivity = (botId: string, label: string, detail: string): void => {
    recordActivity({
      scope: 'bot',
      repoPath: null,
      botId,
      at: now(),
      label,
      detail,
      durationMs: 0,
      ok: true,
      error: '',
    })
  }

  const listRoutines = (botId: string): BotRoutine[] => {
    const db = requireDb()
    if (!db.getBot(botId)) {
      throw new Error(`Bot not found: ${botId}`)
    }
    return listRoutinesInternal(db, botId)
  }

  const getRoutine = (botId: string, routineId: string): BotRoutine | null => {
    const db = requireDb()
    const record = db.getRoutineForBot(botId, routineId)
    if (!record) return null
    return toBotRoutineDto(db, record, currentTimezone())
  }

  const listRoutineRuns = (botId: string, routineId: string, limit = 20): BotRoutineRun[] => {
    const db = requireDb()
    const record = db.getRoutineForBot(botId, routineId)
    if (!record) {
      throw new Error(`Routine "${routineId}" was not found for this bot.`)
    }
    return db.listRoutineRuns(routineId, limit)
  }

  const createRoutine = (
    botId: string,
    input: CreateRoutineInput,
    actor: 'user' | 'bot' = 'user',
  ): { routine: BotRoutine; previewRuns: number[] } => {
    const db = requireDb()
    const bot = db.getBot(botId)
    if (!bot) {
      throw new Error(`Bot not found: ${botId}`)
    }
    const existingCount = db.countRoutinesForBot(botId)
    if (existingCount >= MAX_ROUTINES_PER_BOT) {
      throw new Error(`Maximum of ${MAX_ROUTINES_PER_BOT} routines per bot reached. Delete an existing routine first.`)
    }

    const nameRes = normalizeRoutineName(input?.name)
    if (!nameRes.ok) throw new Error(nameRes.error)
    const instructionsRes = normalizeRoutineInstructions(input?.instructions)
    if (!instructionsRes.ok) throw new Error(instructionsRes.error)

    const nowMs = now()
    const timezone = currentTimezone()
    const scheduleRes = validateRoutineSchedule(input?.schedule, timezone, nowMs)
    if (!scheduleRes.ok) throw new Error(scheduleRes.error)

    const id = `rtn-${randomUUID()}`
    const created = db.createRoutine({
      id,
      botId,
      name: nameRes.value,
      instructions: instructionsRes.value,
      scheduleKind: scheduleRes.scheduleKind,
      runAt: scheduleRes.runAt,
      cronExpression: scheduleRes.cronExpression,
      enabled: true,
      nextRunAt: bot.disabled ? null : scheduleRes.nextRunAt,
      createdAt: nowMs,
      updatedAt: nowMs,
    })

    if (!bot.disabled && scheduleRes.scheduleKind !== 'manual' && scheduleRes.nextRunAt !== null) {
      upsertFireJob(created, {
        runAt: scheduleRes.nextRunAt,
        scheduledFor: scheduleRes.nextRunAt,
        attempt: 1,
        triggerKind: 'scheduled',
      })
    }

    if (actor === 'user') {
      recordUserRoutineActivity(botId, 'Routine created', `${created.name} · ${scheduleRes.humanSchedule}`)
    }
    broadcastBotRoutines(db, botId, timezone)
    return {
      routine: toBotRoutineDto(db, created, timezone),
      previewRuns: scheduleRes.previewRuns,
    }
  }

  const updateRoutine = (
    botId: string,
    routineId: string,
    patch: UpdateRoutinePatch,
    actor: 'user' | 'bot' = 'user',
  ): { routine: BotRoutine; previewRuns: number[] } => {
    const db = requireDb()
    const existing = db.getRoutineForBot(botId, routineId)
    if (!existing) {
      throw new Error(`Routine "${routineId}" was not found for this bot.`)
    }
    if (!patch || typeof patch !== 'object') {
      throw new Error('Update patch must specify at least one of name, instructions, or schedule.')
    }
    if (patch.name === undefined && patch.instructions === undefined && patch.schedule === undefined) {
      throw new Error('Update patch must specify at least one of name, instructions, or schedule.')
    }

    let nextName = existing.name
    if (patch.name !== undefined) {
      const nameRes = normalizeRoutineName(patch.name)
      if (!nameRes.ok) throw new Error(nameRes.error)
      nextName = nameRes.value
    }

    let nextInstructions = existing.instructions
    if (patch.instructions !== undefined) {
      const instructionsRes = normalizeRoutineInstructions(patch.instructions)
      if (!instructionsRes.ok) throw new Error(instructionsRes.error)
      nextInstructions = instructionsRes.value
    }

    const nowMs = now()
    const timezone = currentTimezone()
    let scheduleKind = existing.scheduleKind
    let runAt = existing.runAt
    let cronExpression = existing.cronExpression
    let enabled = existing.enabled
    let nextRunAt = existing.nextRunAt
    let completedAt = existing.completedAt
    let failedAt = existing.failedAt
    let scheduleRevision = existing.scheduleRevision
    let previewRuns: number[] = []
    let scheduleChanged = false

    if (patch.schedule !== undefined) {
      const scheduleRes = validateRoutineSchedule(patch.schedule, timezone, nowMs)
      if (!scheduleRes.ok) throw new Error(scheduleRes.error)
      scheduleChanged = true
      scheduleKind = scheduleRes.scheduleKind
      runAt = scheduleRes.runAt
      cronExpression = scheduleRes.cronExpression
      previewRuns = scheduleRes.previewRuns
      scheduleRevision = existing.scheduleRevision + 1
      completedAt = null
      failedAt = null
      if (scheduleRes.scheduleKind === 'manual') {
        // Converting to manual clears schedule state and forces enabled = true (always runnable).
        enabled = true
        nextRunAt = null
      } else if (existing.scheduleKind === 'manual') {
        // Converting manual -> once/cron enables and schedules the routine.
        enabled = true
        nextRunAt = scheduleRes.nextRunAt
      } else {
        // Updating a scheduled routine with a valid future schedule clears auto-finished state while respecting explicit user disable.
        nextRunAt = existing.enabled ? scheduleRes.nextRunAt : null
      }
    } else if (existing.scheduleKind === 'cron' && existing.cronExpression) {
      try {
        previewRuns = previewCronOccurrences(existing.cronExpression, timezone, nowMs, 3)
      } catch {
        previewRuns = []
      }
    } else if (existing.scheduleKind === 'once' && existing.runAt !== null) {
      previewRuns = [existing.runAt]
    }

    const botDisabled = isBotDisabled(db, botId)
    const updated = db.updateRoutine(routineId, {
      name: nextName,
      instructions: nextInstructions,
      scheduleKind,
      runAt,
      cronExpression,
      enabled,
      nextRunAt: botDisabled ? null : nextRunAt,
      completedAt,
      failedAt,
      scheduleRevision,
      updatedAt: nowMs,
    })
    if (!updated) {
      throw new Error(`Routine "${routineId}" was not found for this bot.`)
    }

    if (scheduleChanged) {
      if (updated.scheduleKind === 'manual') {
        cancelFireJob(updated.id)
        const cancelledRunIds =
          options.bots.cancelQueuedRoutinePrompts?.(botId, routineId, { excludeManual: true }) ?? []
        if (Array.isArray(cancelledRunIds)) {
          for (const cancelledRunId of cancelledRunIds) {
            cancelQueuedRoutineRunInternal(db, cancelledRunId, 'Cancelled: routine converted to manual', nowMs)
          }
        }
      } else if (!botDisabled && isRoutineRunnable(updated) && updated.nextRunAt !== null) {
        upsertFireJob(updated, {
          runAt: updated.nextRunAt,
          scheduledFor: updated.nextRunAt,
          attempt: 1,
          triggerKind: 'scheduled',
        })
      } else {
        cancelFireJob(updated.id)
      }
    }

    const latestRecord = db.getRoutine(updated.id) ?? updated
    const dto = toBotRoutineDto(db, latestRecord, timezone)
    if (actor === 'user') {
      recordUserRoutineActivity(botId, 'Routine updated', `${dto.name} · ${dto.humanSchedule}`)
    }
    broadcastBotRoutines(db, botId, timezone)
    return { routine: dto, previewRuns }
  }

  const setRoutineEnabled = (
    botId: string,
    routineId: string,
    enabled: boolean,
    actor: 'user' | 'bot' = 'user',
  ): BotRoutine => {
    const db = requireDb()
    const existing = db.getRoutineForBot(botId, routineId)
    if (!existing) {
      throw new Error(`Routine "${routineId}" was not found for this bot.`)
    }
    if (typeof enabled !== 'boolean') {
      throw new Error('"enabled" must be a boolean.')
    }
    if (existing.scheduleKind === 'manual') {
      throw new Error(
        `Manual routine "${existing.name}" has no schedule and cannot be enabled or paused; it is always runnable on demand via Run now.`,
      )
    }

    const nowMs = now()
    const timezone = currentTimezone()

    if (!enabled) {
      const updated = db.updateRoutine(routineId, {
        enabled: false,
        nextRunAt: null,
        updatedAt: nowMs,
      })!
      cancelFireJob(routineId)
      const dto = toBotRoutineDto(db, updated, timezone)
      if (actor === 'user') {
        recordUserRoutineActivity(botId, 'Routine paused', dto.name)
      }
      broadcastBotRoutines(db, botId, timezone)
      return dto
    }

    // Enabling: validate that there is a valid future occurrence.
    const botDisabled = isBotDisabled(db, botId)
    if (existing.scheduleKind === 'once') {
      if (isRoutineAutoFinished(existing)) {
        throw new Error(
          `One-off routine "${existing.name}" has already ${existing.completedAt !== null ? 'completed' : 'failed'}. Update its schedule to a future date/time to re-enable it.`,
        )
      }
      if (existing.runAt === null || existing.runAt <= nowMs) {
        throw new Error(
          `One-off routine "${existing.name}" is scheduled in the past (${existing.runAt ? formatLocalDateTimeWithZone(existing.runAt, timezone) : 'unset'}). Update its schedule to a future date/time before enabling it.`,
        )
      }
      const updated = db.updateRoutine(routineId, {
        enabled: true,
        nextRunAt: botDisabled ? null : existing.runAt,
        updatedAt: nowMs,
      })!
      if (!botDisabled) {
        upsertFireJob(updated, {
          runAt: existing.runAt,
          scheduledFor: existing.runAt,
          attempt: 1,
          triggerKind: 'scheduled',
        })
      } else {
        cancelFireJob(routineId)
      }
      const dto = toBotRoutineDto(db, updated, timezone)
      if (actor === 'user') {
        recordUserRoutineActivity(botId, 'Routine enabled', `${dto.name} · next ${formatLocalDateTimeWithZone(existing.runAt, timezone)}`)
      }
      broadcastBotRoutines(db, botId, timezone)
      return dto
    }

    // Recurring cron routine
    if (!existing.cronExpression) {
      throw new Error(`Routine "${existing.name}" has no cron expression.`)
    }
    const nextAt = computeNextCronOccurrence(existing.cronExpression, timezone, nowMs)
    const updated = db.updateRoutine(routineId, {
      enabled: true,
      completedAt: null,
      failedAt: null,
      nextRunAt: botDisabled ? null : nextAt,
      updatedAt: nowMs,
    })!
    if (!botDisabled) {
      upsertFireJob(updated, {
        runAt: nextAt,
        scheduledFor: nextAt,
        attempt: 1,
        triggerKind: 'scheduled',
      })
    } else {
      cancelFireJob(routineId)
    }
    const dto = toBotRoutineDto(db, updated, timezone)
    if (actor === 'user') {
      recordUserRoutineActivity(botId, 'Routine enabled', `${dto.name} · next ${formatLocalDateTimeWithZone(nextAt, timezone)}`)
    }
    broadcastBotRoutines(db, botId, timezone)
    return dto
  }

  const deleteRoutine = (botId: string, routineId: string, actor: 'user' | 'bot' = 'user'): boolean => {
    const db = requireDb()
    const existing = db.getRoutineForBot(botId, routineId)
    if (!existing) {
      throw new Error(`Routine "${routineId}" was not found for this bot.`)
    }
    cancelFireJob(routineId)
    options.bots.cancelQueuedRoutinePrompts?.(botId, routineId)
    db.deleteRoutine(routineId)
    if (actor === 'user') {
      recordUserRoutineActivity(botId, 'Routine deleted', existing.name)
    }
    broadcastBotRoutines(db, botId)
    return true
  }

  const runRoutineNow = async (
    botId: string,
    routineId: string,
    actor: 'user' | 'bot' = 'user',
    meta?: { callerBotId?: string },
  ): Promise<{ routine: BotRoutine; run: BotRoutineRun }> => {
    const db = requireDb()
    const existing = db.getRoutineForBot(botId, routineId)
    if (!existing) {
      throw new Error(`Routine "${routineId}" was not found for this bot.`)
    }
    const bot = db.getBot(botId)
    if (bot?.disabled) {
      throw new Error(`Bot "${bot.name}" is disabled. Enable the bot before running routines.`)
    }
    const nowMs = now()
    // Ensure unique (routine_id, scheduled_for, attempt) even if triggered multiple times in same ms.
    let scheduledFor = nowMs
    while (db.getRoutineRunByOccurrence(existing.id, scheduledFor, 1)) {
      scheduledFor += 1
    }

    if (actor === 'user') {
      recordUserRoutineActivity(botId, 'Routine run now', existing.name)
    }

    const lineageCallerId = meta?.callerBotId?.trim() || botId
    const activeCallerLineage = actor === 'bot' ? options.bots.getActiveTurnLineage?.(lineageCallerId) ?? null : null
    const manualLineage =
      actor === 'bot' && activeCallerLineage
        ? createChildQueuedLineage({
            parent: activeCallerLineage,
            parentBotId: lineageCallerId,
            parentBotName: getBotName(db, lineageCallerId),
            causeKind: 'routine',
            causeRef: `routine:${existing.id}`,
            now: nowMs,
          })
        : null

    const { run } = await dispatchRoutineRun(db, existing, {
      scheduledFor,
      attempt: 1,
      triggerKind: 'manual',
      lineage: manualLineage,
    })
    const refreshed = db.getRoutine(existing.id) ?? existing
    return {
      routine: toBotRoutineDto(db, refreshed, currentTimezone()),
      run,
    }
  }

  const completeRoutine = (
    botId: string,
    input: CompleteRoutineInput,
  ): {
    ok: true
    idempotent: boolean
    outcome: 'success' | 'failed'
    runId: string
    routineId: string
    autoRetryEligible: boolean
  } => {
    const db = requireDb()
    const routineId = typeof input?.routineId === 'string' ? input.routineId.trim() : ''
    const runId = typeof input?.runId === 'string' ? input.runId.trim() : ''
    const outcome = input?.outcome

    if (!routineId) throw new Error('routineId is required.')
    if (!runId) throw new Error('runId is required.')
    if (outcome !== 'success' && outcome !== 'failed') {
      throw new Error('outcome must be "success" or "failed".')
    }

    const routine = db.getRoutineForBot(botId, routineId)
    if (!routine) {
      throw new Error(`Routine "${routineId}" was not found for this bot.`)
    }

    const run = db.getRoutineRun(runId)
    if (!run || run.routineId !== routine.id) {
      throw new Error(`Run "${runId}" was not found for routine "${routine.id}".`)
    }
    if (run.status !== 'running') {
      throw new Error(`Run "${runId}" is already finalized with status "${run.status}".`)
    }

    const isManualRun = routine.scheduleKind === 'manual' || run.triggerKind === 'manual'
    const autoRetryEligible = !isManualRun

    let state = inFlightRuns.get(runId)
    if (!state) {
      state = {
        runId: run.id,
        routineId: routine.id,
        botId: routine.botId,
        attempt: run.attempt,
        maxAttempts: run.maxAttempts,
        triggerKind: run.triggerKind,
        scheduleRevisionAtStart: routine.scheduleRevision,
        reported: null,
      }
      inFlightRuns.set(runId, state)
    }

    if (state.reported) {
      if (state.reported.outcome !== outcome) {
        throw new Error(
          `Conflicting completion for run "${runId}": already reported as "${state.reported.outcome}", cannot change to "${outcome}".`,
        )
      }
      return {
        ok: true,
        idempotent: true,
        outcome,
        runId,
        routineId,
        autoRetryEligible,
      }
    }

    const summary = capDetail(input.summary)
    const error = outcome === 'failed' ? capDetail(input.error) ?? 'Routine reported failure' : null
    const retryable = outcome === 'failed' ? (isManualRun ? false : input.retryable !== false) : null

    state.reported = {
      outcome,
      summary,
      error,
      retryable,
    }

    // Persist reported metadata on the running row (status stays 'running' until turn settles).
    db.updateRoutineRun(runId, {
      summary,
      error,
      retryable,
    })

    return {
      ok: true,
      idempotent: false,
      outcome,
      runId,
      routineId,
      autoRetryEligible,
    }
  }

  // ---- Bot Tools (`routines` category) ----

  const requireBotId = (ctx: ToolContext): string => {
    const botId = ctx.botId?.trim()
    if (!botId) {
      throw new Error('Routine tools require a bot context.')
    }
    return botId
  }

  const resolveRoutineTarget = (
    ctx: ToolContext,
    rawBotId: unknown,
  ): { callerBotId: string; targetBotId: string; targetName: string | undefined; isSelf: boolean } => {
    const callerBotId = requireBotId(ctx)
    const db = requireDb()
    const access = resolveOwnedTargetBot(callerBotId, rawBotId, db.listBots())
    if (!access.allowed) {
      throw new Error(access.reason)
    }
    return {
      callerBotId,
      targetBotId: access.targetBotId,
      targetName: access.target.name,
      isSelf: access.isSelf,
    }
  }

  const formatTargetSuffix = (targetBotId: string, targetName: string | undefined, isSelf: boolean): string => {
    if (isSelf) return ''
    return targetName ? ` for "${targetName}" (${targetBotId})` : ` for ${targetBotId}`
  }

  const OPTIONAL_TARGET_BOT_ID_SCHEMA = {
    type: 'string',
    description:
      'Optional target bot (`@<id>`, `@<name-slug>`, or bare ID/slug). Omit to operate on yourself; team leaders may specify one of their direct team members.',
  } as const

  const toolError = (message: string): ToolResult => ({
    text: `Error: ${message}`,
    isError: true,
  })

  const formatRoutineNextRunText = (routine: BotRoutine, timezone: string): string => {
    if (routine.scheduleKind === 'manual') return 'none (manual)'
    if (routine.nextRunAt === null) return 'none'
    const formatted = formatLocalDateTimeWithZone(routine.nextRunAt, timezone)
    return routine.activeRun !== null ? `${formatted} (provisional)` : formatted
  }

  const formatRoutineSummaryBlock = (routine: BotRoutine, timezone: string): string => {
    const lines = [
      `- ${routine.name} (id: ${routine.id})`,
      `  Status: ${routine.status}${routine.scheduleKind !== 'manual' && !routine.enabled ? ' (disabled)' : ''}`,
      `  Schedule: ${routine.humanSchedule}`,
    ]
    if (routine.scheduleKind === 'cron' && routine.cronExpression) {
      lines.push(`  Cron: ${routine.cronExpression}`)
    }
    lines.push(`  Next run: ${formatRoutineNextRunText(routine, timezone)}`)
    if (routine.activeRun) {
      lines.push(
        `  Active run: ${routine.activeRun.id} (attempt ${routine.activeRun.attempt}/${routine.activeRun.maxAttempts}, trigger: ${routine.activeRun.triggerKind})`,
      )
    }
    if (routine.lastRunAt !== null) {
      lines.push(
        `  Last run: ${formatLocalDateTimeWithZone(routine.lastRunAt, timezone)} — ${routine.lastRunStatus ?? 'unknown'}`,
      )
    }
    if (routine.lastRunSummary) {
      lines.push(`  Last summary: ${routine.lastRunSummary}`)
    }
    if (routine.lastRunError) {
      lines.push(`  Last error: ${routine.lastRunError}`)
    }
    return lines.join('\n')
  }

  const buildTools = (): CatalogTool[] => [
    {
      name: 'create_routine',
      label: 'Create routine',
      category: 'routines',
      scope: 'bot',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      workflowEligible: false,
      botEligible: true,
      description:
        'Create a routine owned by this bot (or an owned direct team member when botId is passed by its team leader). Supports one-off schedules ({ kind: "once", at: "YYYY-MM-DDTHH:mm[:ss]" or ISO timestamp with offset }), recurring 5-field cron expressions ({ kind: "cron", expression: "0 9 * * *" }) evaluated in the user profile timezone, or manual on-demand routines ({ kind: "manual" }) triggered only via Run now / run_routine_now.',
      parameters: {
        type: 'object',
        properties: {
          botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
          name: {
            type: 'string',
            description: 'Short routine name (1–80 characters).',
          },
          instructions: {
            type: 'string',
            description: 'Instructions executed when this routine fires (1–20,000 characters).',
          },
          schedule: {
            type: 'object',
            description:
              'Schedule object: { kind: "once", at: "YYYY-MM-DDTHH:mm" | ISO with offset }, { kind: "cron", expression: "<5-field cron>" }, or { kind: "manual" } (on-demand, no schedule).',
            properties: {
              kind: { type: 'string', enum: ['once', 'cron', 'manual'] },
              at: { type: 'string', description: 'For kind="once": local YYYY-MM-DDTHH:mm[:ss] in profile timezone or ISO with offset.' },
              expression: { type: 'string', description: 'For kind="cron": standard 5-field cron expression in profile timezone.' },
            },
            required: ['kind'],
          },
        },
        required: ['name', 'instructions', 'schedule'],
        additionalProperties: false,
      },
      summarize: (args) => toolSummary('create_routine', args),
      handler: async (ctx, rawArgs) => {
        if (ctx.signal?.aborted) return toolError('Aborted.')
        try {
          const args = (rawArgs ?? {}) as Record<string, unknown>
          const { targetBotId, targetName, isSelf } = resolveRoutineTarget(ctx, args.botId)
          const { routine, previewRuns } = createRoutine(
            targetBotId,
            {
              name: args.name as string,
              instructions: args.instructions as string,
              schedule: args.schedule as CreateRoutineInput['schedule'],
            },
            'bot',
          )
          const tz = routine.timezone
          const targetSuffix = formatTargetSuffix(targetBotId, targetName, isSelf)
          const lines = [
            `Created routine "${routine.name}" (id: ${routine.id})${targetSuffix}.`,
            `Schedule: ${routine.humanSchedule}`,
            `Timezone: ${tz}`,
            `Next run: ${formatRoutineNextRunText(routine, tz)}`,
          ]
          if (routine.scheduleKind === 'cron' && previewRuns.length > 1) {
            lines.push(
              `Upcoming runs: ${previewRuns.map((ms) => formatLocalDateTimeWithZone(ms, tz)).join(', ')}`,
            )
          }
          return {
            text: lines.join('\n'),
            activityDetail: redact(`${routine.name} (${routine.humanSchedule})${targetSuffix}`),
            details: { routine, previewRuns, ...(isSelf ? {} : { targetBotId }) },
          }
        } catch (error) {
          return toolError(error instanceof Error ? error.message : String(error))
        }
      },
    },
    {
      name: 'list_routines',
      label: 'List routines',
      category: 'routines',
      scope: 'bot',
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      workflowEligible: false,
      botEligible: true,
      description:
        'List all scheduled routines belonging to this bot (or an owned direct team member when botId is passed by its team leader), along with the current local date/time and profile timezone for relative schedule calculations.',
      parameters: {
        type: 'object',
        properties: {
          botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        },
        additionalProperties: false,
      },
      summarize: (args) => toolSummary('list_routines', args),
      handler: async (ctx, rawArgs) => {
        if (ctx.signal?.aborted) return toolError('Aborted.')
        try {
          const args = (rawArgs ?? {}) as Record<string, unknown>
          const { targetBotId, targetName, isSelf } = resolveRoutineTarget(ctx, args.botId)
          const tz = currentTimezone()
          const nowMs = now()
          const routines = listRoutines(targetBotId)
          const targetSuffix = formatTargetSuffix(targetBotId, targetName, isSelf)
          const header = `Now: ${formatLocalIsoDateTime(nowMs, tz)} (${formatLocalDateTimeWithZone(nowMs, tz)})`
          if (routines.length === 0) {
            return {
              text: `${header}\n\nNo routines scheduled${targetSuffix || ' for this bot'}.`,
              details: { now: nowMs, timezone: tz, routines: [], ...(isSelf ? {} : { targetBotId }) },
            }
          }
          const body = routines.map((r) => formatRoutineSummaryBlock(r, tz)).join('\n\n')
          return {
            text: `${header}\n\nRoutines${targetSuffix} (${routines.length}):\n${body}`,
            details: { now: nowMs, timezone: tz, routines, ...(isSelf ? {} : { targetBotId }) },
          }
        } catch (error) {
          return toolError(error instanceof Error ? error.message : String(error))
        }
      },
    },
    {
      name: 'get_routine',
      label: 'Get routine',
      category: 'routines',
      scope: 'bot',
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      workflowEligible: false,
      botEligible: true,
      description:
        'Inspect full details, instructions, schedule, and recent run metadata for one routine belonging to this bot (or an owned direct sub-bot via optional botId).',
      parameters: {
        type: 'object',
        properties: {
          botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
          routineId: { type: 'string', description: 'Routine ID to inspect.' },
        },
        required: ['routineId'],
        additionalProperties: false,
      },
      summarize: (args) => toolSummary('get_routine', args),
      handler: async (ctx, rawArgs) => {
        if (ctx.signal?.aborted) return toolError('Aborted.')
        try {
          const args = (rawArgs ?? {}) as Record<string, unknown>
          const { targetBotId, targetName, isSelf } = resolveRoutineTarget(ctx, args.botId)
          const routineId = typeof args.routineId === 'string' ? args.routineId.trim() : ''
          if (!routineId) return toolError('routineId is required.')
          const routine = getRoutine(targetBotId, routineId)
          const targetSuffix = formatTargetSuffix(targetBotId, targetName, isSelf)
          if (!routine) return toolError(`Routine "${routineId}" was not found${targetSuffix || ' for this bot'}.`)
          const tz = routine.timezone
          const runs = listRoutineRuns(targetBotId, routineId, 5)
          const lines = [
            `Routine: ${routine.name} (id: ${routine.id})${targetSuffix}`,
            `Status: ${routine.status} (enabled: ${routine.enabled})`,
            `Schedule: ${routine.humanSchedule}`,
            ...(routine.scheduleKind === 'cron' && routine.cronExpression ? [`Cron: ${routine.cronExpression}`] : []),
            `Timezone: ${tz}`,
            `Next run: ${formatRoutineNextRunText(routine, tz)}`,
            `Last run: ${routine.lastRunAt !== null ? `${formatLocalDateTimeWithZone(routine.lastRunAt, tz)} (${routine.lastRunStatus ?? 'unknown'})` : 'never'}`,
          ]
          if (routine.lastRunSummary) lines.push(`Last summary: ${routine.lastRunSummary}`)
          if (routine.lastRunError) lines.push(`Last error: ${routine.lastRunError}`)
          if (routine.activeRun) {
            lines.push(
              `Active run: ${routine.activeRun.id} (attempt ${routine.activeRun.attempt}/${routine.activeRun.maxAttempts}, trigger: ${routine.activeRun.triggerKind})`,
            )
          }
          lines.push('', 'Instructions:', routine.instructions)
          if (runs.length > 0) {
            lines.push('', 'Recent runs:')
            for (const run of runs) {
              lines.push(
                `- ${run.id} · ${run.status} · attempt ${run.attempt}/${run.maxAttempts} · ${run.triggerKind} · started ${formatLocalDateTimeWithZone(run.startedAt, tz)}${run.error ? ` · error: ${run.error}` : ''}${run.summary ? ` · summary: ${run.summary}` : ''}`,
              )
            }
          }
          return {
            text: lines.join('\n'),
            details: { routine, recentRuns: runs, ...(isSelf ? {} : { targetBotId }) },
          }
        } catch (error) {
          return toolError(error instanceof Error ? error.message : String(error))
        }
      },
    },
    {
      name: 'update_routine',
      label: 'Update routine',
      category: 'routines',
      scope: 'bot',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      workflowEligible: false,
      botEligible: true,
      description:
        'Update a routine’s name, instructions, and/or schedule for this bot (or an owned direct sub-bot via optional botId). Supports converting between scheduled ({ kind: "once" | "cron" }) and manual on-demand ({ kind: "manual" }) routines. Updating a completed or failed one-off routine with a future schedule re-arms it unless explicitly paused by the user.',
      parameters: {
        type: 'object',
        properties: {
          botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
          routineId: { type: 'string', description: 'Routine ID to update.' },
          name: { type: 'string', description: 'Updated routine name (1–80 chars).' },
          instructions: { type: 'string', description: 'Updated routine instructions (1–20,000 chars).' },
          schedule: {
            type: 'object',
            description: 'Updated schedule ({ kind: "once", at }, { kind: "cron", expression }, or { kind: "manual" }).',
            properties: {
              kind: { type: 'string', enum: ['once', 'cron', 'manual'] },
              at: { type: 'string' },
              expression: { type: 'string' },
            },
            required: ['kind'],
          },
        },
        required: ['routineId'],
        additionalProperties: false,
      },
      summarize: (args) => toolSummary('update_routine', args),
      handler: async (ctx, rawArgs) => {
        if (ctx.signal?.aborted) return toolError('Aborted.')
        try {
          const args = (rawArgs ?? {}) as Record<string, unknown>
          const { targetBotId, targetName, isSelf } = resolveRoutineTarget(ctx, args.botId)
          const routineId = typeof args.routineId === 'string' ? args.routineId.trim() : ''
          if (!routineId) return toolError('routineId is required.')
          const patch: UpdateRoutinePatch = {}
          if (args.name !== undefined) patch.name = args.name as string
          if (args.instructions !== undefined) patch.instructions = args.instructions as string
          if (args.schedule !== undefined) patch.schedule = args.schedule as UpdateRoutinePatch['schedule']
          const { routine, previewRuns } = updateRoutine(targetBotId, routineId, patch, 'bot')
          const tz = routine.timezone
          const targetSuffix = formatTargetSuffix(targetBotId, targetName, isSelf)
          const lines = [
            `Updated routine "${routine.name}" (id: ${routine.id})${targetSuffix}.`,
            `Status: ${routine.status}`,
            `Schedule: ${routine.humanSchedule}`,
            `Next run: ${formatRoutineNextRunText(routine, tz)}`,
          ]
          if (routine.scheduleKind === 'cron' && previewRuns.length > 1) {
            lines.push(
              `Upcoming runs: ${previewRuns.map((ms) => formatLocalDateTimeWithZone(ms, tz)).join(', ')}`,
            )
          }
          return {
            text: lines.join('\n'),
            activityDetail: redact(`${routine.name} (${routine.humanSchedule})${targetSuffix}`),
            details: { routine, previewRuns, ...(isSelf ? {} : { targetBotId }) },
          }
        } catch (error) {
          return toolError(error instanceof Error ? error.message : String(error))
        }
      },
    },
    {
      name: 'set_routine_enabled',
      label: 'Set routine enabled',
      category: 'routines',
      scope: 'bot',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      workflowEligible: false,
      botEligible: true,
      description:
        'Pause or resume one scheduled routine belonging to this bot (or an owned direct sub-bot via optional botId). Disabling cancels pending future fires and retries without aborting an active turn. Manual (on-demand) routines are always runnable and cannot be paused or disabled.',
      parameters: {
        type: 'object',
        properties: {
          botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
          routineId: { type: 'string', description: 'Routine ID to enable or disable.' },
          enabled: { type: 'boolean', description: 'True to enable/resume, false to pause.' },
        },
        required: ['routineId', 'enabled'],
        additionalProperties: false,
      },
      summarize: (args) => toolSummary('set_routine_enabled', args),
      handler: async (ctx, rawArgs) => {
        if (ctx.signal?.aborted) return toolError('Aborted.')
        try {
          const args = (rawArgs ?? {}) as Record<string, unknown>
          const { targetBotId, targetName, isSelf } = resolveRoutineTarget(ctx, args.botId)
          const routineId = typeof args.routineId === 'string' ? args.routineId.trim() : ''
          if (!routineId) return toolError('routineId is required.')
          if (typeof args.enabled !== 'boolean') return toolError('"enabled" must be a boolean.')
          const routine = setRoutineEnabled(targetBotId, routineId, args.enabled, 'bot')
          const tz = routine.timezone
          const targetSuffix = formatTargetSuffix(targetBotId, targetName, isSelf)
          return {
            text: routine.enabled
              ? `Enabled routine "${routine.name}" (id: ${routine.id})${targetSuffix}. Next run: ${routine.nextRunAt !== null ? formatLocalDateTimeWithZone(routine.nextRunAt, tz) : 'none'}.`
              : `Paused routine "${routine.name}" (id: ${routine.id})${targetSuffix}. Pending fires and retries cancelled.`,
            activityDetail: redact(`${routine.name} -> ${routine.enabled ? 'enabled' : 'paused'}${targetSuffix}`),
            details: { routine, ...(isSelf ? {} : { targetBotId }) },
          }
        } catch (error) {
          return toolError(error instanceof Error ? error.message : String(error))
        }
      },
    },
    {
      name: 'delete_routine',
      label: 'Delete routine',
      category: 'routines',
      scope: 'bot',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      workflowEligible: false,
      botEligible: true,
      description:
        'Delete one routine belonging to this bot (or an owned direct sub-bot via optional botId) and cancel any pending fires. Does not abort an already-running turn.',
      parameters: {
        type: 'object',
        properties: {
          botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
          routineId: { type: 'string', description: 'Routine ID to delete.' },
        },
        required: ['routineId'],
        additionalProperties: false,
      },
      summarize: (args) => toolSummary('delete_routine', args),
      handler: async (ctx, rawArgs) => {
        if (ctx.signal?.aborted) return toolError('Aborted.')
        try {
          const args = (rawArgs ?? {}) as Record<string, unknown>
          const { targetBotId, targetName, isSelf } = resolveRoutineTarget(ctx, args.botId)
          const routineId = typeof args.routineId === 'string' ? args.routineId.trim() : ''
          if (!routineId) return toolError('routineId is required.')
          const existing = getRoutine(targetBotId, routineId)
          deleteRoutine(targetBotId, routineId, 'bot')
          const targetSuffix = formatTargetSuffix(targetBotId, targetName, isSelf)
          return {
            text: `Deleted routine "${existing?.name ?? routineId}" (id: ${routineId})${targetSuffix}.`,
            activityDetail: redact(`${existing?.name ?? routineId}${targetSuffix}`),
            details: { routineId, deleted: true, ...(isSelf ? {} : { targetBotId }) },
          }
        } catch (error) {
          return toolError(error instanceof Error ? error.message : String(error))
        }
      },
    },
    {
      name: 'run_routine_now',
      label: 'Run routine now',
      category: 'routines',
      scope: 'bot',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      workflowEligible: false,
      botEligible: true,
      description:
        'Manually trigger one routine belonging to this bot (or an owned direct sub-bot via optional botId) immediately (trigger_kind="manual"). Records a run without shifting its next scheduled occurrence or scheduling automatic retries.',
      parameters: {
        type: 'object',
        properties: {
          botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
          routineId: { type: 'string', description: 'Routine ID to run now.' },
        },
        required: ['routineId'],
        additionalProperties: false,
      },
      summarize: (args) => toolSummary('run_routine_now', args),
      handler: async (ctx, rawArgs) => {
        if (ctx.signal?.aborted) return toolError('Aborted.')
        try {
          const args = (rawArgs ?? {}) as Record<string, unknown>
          const { callerBotId, targetBotId, targetName, isSelf } = resolveRoutineTarget(ctx, args.botId)
          const routineId = typeof args.routineId === 'string' ? args.routineId.trim() : ''
          if (!routineId) return toolError('routineId is required.')
          const { routine, run } = await runRoutineNow(targetBotId, routineId, 'bot', { callerBotId })
          const targetSuffix = formatTargetSuffix(targetBotId, targetName, isSelf)
          return {
            text: `Triggered manual run ${run.id} for routine "${routine.name}" (id: ${routine.id})${targetSuffix}.`,
            activityDetail: redact(`${routine.name} (${run.id})${targetSuffix}`),
            details: { routine, run, ...(isSelf ? {} : { targetBotId }) },
          }
        } catch (error) {
          return toolError(error instanceof Error ? error.message : String(error))
        }
      },
    },
    {
      name: 'complete_routine',
      label: 'Complete routine',
      category: 'routines',
      scope: 'bot',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      workflowEligible: false,
      botEligible: true,
      description:
        'Report the completion outcome ("success" or "failed") for this bot’s own currently executing routine run. Strictly self-only (cannot complete another bot’s routine run). Call this after completing the routine work and after any schedule updates.',
      parameters: {
        type: 'object',
        properties: {
          routineId: { type: 'string', description: 'ID of the routine currently running.' },
          runId: { type: 'string', description: 'ID of the active routine run.' },
          outcome: { type: 'string', enum: ['success', 'failed'], description: 'Semantic outcome of the routine run.' },
          summary: { type: 'string', description: 'Optional concise summary of what was accomplished.' },
          error: { type: 'string', description: 'Optional error description when outcome is "failed".' },
          retryable: {
            type: 'boolean',
            description: 'Optional opt-out for automatic retries when outcome is "failed" (defaults to true; set false to disable retries).',
          },
        },
        required: ['routineId', 'runId', 'outcome'],
        additionalProperties: false,
      },
      summarize: (args) => toolSummary('complete_routine', args),
      handler: async (ctx, rawArgs) => {
        if (ctx.signal?.aborted) return toolError('Aborted.')
        try {
          const botId = requireBotId(ctx)
          const args = (rawArgs ?? {}) as Record<string, unknown>
          if (args.botId !== undefined) {
            return toolError(
              'complete_routine is strictly self-scoped for the executing bot’s active routine run and does not accept botId.',
            )
          }
          const res = completeRoutine(botId, {
            routineId: args.routineId as string,
            runId: args.runId as string,
            outcome: args.outcome as 'success' | 'failed',
            summary: typeof args.summary === 'string' ? args.summary : undefined,
            error: typeof args.error === 'string' ? args.error : undefined,
            retryable: typeof args.retryable === 'boolean' ? args.retryable : undefined,
          })
          const retryHint =
            res.outcome === 'failed'
              ? !res.autoRetryEligible
                ? ' No automatic retry for manual runs.'
                : args.retryable === false
                  ? ' Retries disabled (retryable: false).'
                  : ` Retries follow fixed backoff (${ROUTINE_RETRY_BACKOFF_MS.map(formatRetryBackoffLabel).join(', ')}) up to ${ROUTINE_MAX_ATTEMPTS} total attempts if enabled.`
              : ''
          return {
            text: res.idempotent
              ? `Completion already recorded for routine ${res.routineId} run ${res.runId} (${res.outcome}).`
              : `Recorded "${res.outcome}" completion for routine ${res.routineId} run ${res.runId}.${retryHint}`,
            activityDetail: `${res.routineId} · ${res.outcome}`,
            details: res,
          }
        } catch (error) {
          return toolError(error instanceof Error ? error.message : String(error))
        }
      },
    },
  ]

  const registerTools = (catalog: ToolCatalog): void => {
    catalog.registerAll(buildTools(), { replace: true })
  }

  const isJobsDegraded = (): boolean => {
    return typeof options.jobs.isDegraded === 'function' ? options.jobs.isDegraded() : false
  }

  const scheduleBootstrappedRoutines = (botId: string, routines: readonly BotRoutineRecord[]): void => {
    if (isBotDisabled(options.getDb(), botId)) return
    const scheduledIds: string[] = []
    try {
      for (const routine of routines) {
        if (routine.scheduleKind === 'manual' || !routine.enabled || routine.nextRunAt === null) continue
        upsertFireJob(routine, {
          runAt: routine.nextRunAt,
          scheduledFor: routine.nextRunAt,
          attempt: 1,
          triggerKind: 'scheduled',
        })
        scheduledIds.push(routine.id)
      }
    } catch (error) {
      for (const id of scheduledIds) {
        cancelFireJob(id)
      }
      throw error
    }
  }

  const cancelBootstrappedRoutines = (routines: readonly BotRoutineRecord[]): void => {
    for (const routine of routines) {
      cancelFireJob(routine.id)
    }
  }

  const broadcastRoutinesForBot = (botId: string): void => {
    broadcastBotRoutines(options.getDb(), botId)
  }

  return {
    isJobsDegraded,
    scheduleBootstrappedRoutines,
    cancelBootstrappedRoutines,
    broadcastRoutinesForBot,
    registerTools,
    reconcileOnStartup,
    onTimezoneChanged,
    onBotDeleted,
    onBotDisabledChanged,
    onRoutineTurnSettled: finalizeRunInternal,
    cancelQueuedRoutineRun,
    refreshRoutineTriggerForDispatch,
    listRoutines,
    getRoutine,
    listRoutineRuns,
    createRoutine,
    updateRoutine,
    setRoutineEnabled,
    deleteRoutine,
    runRoutineNow,
    completeRoutine,
  }
}
