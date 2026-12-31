import cronstrue from 'cronstrue'
import type { BotQueuedLineage } from './botMetrics'
import { DEFAULT_USER_CONTEXT_TIMEZONE, normalizeIanaTimezone } from './userContext'

export const ROUTINE_NAME_MIN_CHARS = 1
export const ROUTINE_NAME_MAX_CHARS = 80
export const ROUTINE_INSTRUCTIONS_MIN_CHARS = 1
export const ROUTINE_INSTRUCTIONS_MAX_CHARS = 20_000
export const MAX_ROUTINES_PER_BOT = 50
export const ROUTINE_MAX_ATTEMPTS = 3
export const ROUTINE_RETRY_BACKOFF_MS: readonly number[] = [60_000, 300_000]
export const ROUTINE_RUN_RETENTION_MAX_PER_ROUTINE = 100
export const ROUTINE_RUN_RETENTION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

export const MANUAL_ROUTINE_SCHEDULE_LABEL = 'Manual (run on demand)'

export type RoutineScheduleKind = 'once' | 'cron' | 'manual'

export type RoutineSchedule =
  | { kind: 'once'; at: string }
  | { kind: 'cron'; expression: string }
  | { kind: 'manual' }

export type RoutineRunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped'

export type RoutineTriggerKind = 'scheduled' | 'retry' | 'catch-up' | 'manual'

export type RoutineStatus = 'active' | 'paused' | 'completed' | 'failed' | 'running' | 'retrying'

export interface BotRoutineRecord {
  id: string
  botId: string
  name: string
  instructions: string
  scheduleKind: RoutineScheduleKind
  runAt: number | null
  cronExpression: string | null
  enabled: boolean
  nextRunAt: number | null
  completedAt: number | null
  failedAt: number | null
  lastRunAt: number | null
  lastRunStatus: RoutineRunStatus | null
  lastRunError: string | null
  lastRunSummary: string | null
  scheduleRevision: number
  createdAt: number
  updatedAt: number
}

export interface BotRoutineRun {
  id: string
  routineId: string
  scheduledFor: number
  attempt: number
  maxAttempts: number
  status: RoutineRunStatus
  triggerKind: RoutineTriggerKind
  retryable: boolean | null
  summary: string | null
  error: string | null
  startedAt: number
  finishedAt: number | null
  /** Optional root trace correlation ID preserved across routine retries and restarts (metrics metadata only). */
  traceId?: string | null
  /** Optional persisted causation lineage preserved across routine retries and restarts (metrics metadata only). */
  lineage?: BotQueuedLineage | null
}

export interface BotRoutine extends BotRoutineRecord {
  status: RoutineStatus
  humanSchedule: string
  timezone: string
  activeRun: BotRoutineRun | null
  pendingRetryAttempt: number | null
  maxAttempts: number
}

export interface BotRoutinesChangedPayload {
  botId: string
  routines: BotRoutine[]
  timezone: string
}

export interface BotRoutineFailureNotification {
  botId: string
  botName: string
  routineId: string
  routineName: string
  runId: string
  attempt: number
  maxAttempts: number
  error: string
  summary: string | null
}

export interface CreateRoutineInput {
  name: string
  instructions: string
  schedule: RoutineSchedule
}

export interface UpdateRoutinePatch {
  name?: string
  instructions?: string
  schedule?: RoutineSchedule
}

export interface CompleteRoutineInput {
  routineId: string
  runId: string
  outcome: 'success' | 'failed'
  summary?: string
  error?: string
  retryable?: boolean
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_SINGLE_LINE = /[\u0000-\u001F\u007F-\u009F]/g

export function normalizeRoutineName(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Routine name must be a non-empty string.' }
  }
  const normalized = raw
    .replace(/[\r\n]+/g, ' ')
    .replace(CONTROL_CHARS_SINGLE_LINE, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (normalized.length < ROUTINE_NAME_MIN_CHARS) {
    return { ok: false, error: 'Routine name cannot be empty.' }
  }
  if (normalized.length > ROUTINE_NAME_MAX_CHARS) {
    return {
      ok: false,
      error: `Routine name must be at most ${ROUTINE_NAME_MAX_CHARS} characters (got ${normalized.length}).`,
    }
  }
  return { ok: true, value: normalized }
}

export function normalizeRoutineInstructions(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Routine instructions must be a non-empty string.' }
  }
  const normalized = raw.replace(/\r\n/g, '\n').trim()
  if (normalized.length < ROUTINE_INSTRUCTIONS_MIN_CHARS) {
    return { ok: false, error: 'Routine instructions cannot be empty.' }
  }
  if (normalized.length > ROUTINE_INSTRUCTIONS_MAX_CHARS) {
    return {
      ok: false,
      error: `Routine instructions must be at most ${ROUTINE_INSTRUCTIONS_MAX_CHARS} characters (got ${normalized.length}).`,
    }
  }
  return { ok: true, value: normalized }
}

export function safeRoutineTimezone(timezone: string | null | undefined): string {
  return normalizeIanaTimezone(timezone) ?? DEFAULT_USER_CONTEXT_TIMEZONE
}

function getDateTimeParts(epochMs: number, timezone: string): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  monthShort: string
} {
  const tz = safeRoutineTimezone(timezone)
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const parts = formatter.formatToParts(new Date(epochMs))
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? ''
  const numericFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const numParts = numericFormatter.formatToParts(new Date(epochMs))
  const getNum = (type: Intl.DateTimeFormatPartTypes): number =>
    Number.parseInt(numParts.find((part) => part.type === type)?.value ?? '0', 10)
  return {
    year: getNum('year'),
    month: getNum('month'),
    day: getNum('day'),
    hour: getNum('hour') % 24,
    minute: getNum('minute'),
    second: getNum('second'),
    monthShort: get('month'),
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/**
 * Format an absolute UTC epoch timestamp as a readable local date/time in `timezone`,
 * e.g. `31 Dec 2026, 14:00`. Includes seconds when non-zero or requested.
 */
export function formatLocalDateTime(
  epochMs: number,
  timezone: string,
  options?: { includeSeconds?: boolean },
): string {
  const p = getDateTimeParts(epochMs, timezone)
  const time = options?.includeSeconds || p.second !== 0
    ? `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`
    : `${pad2(p.hour)}:${pad2(p.minute)}`
  return `${p.day} ${p.monthShort} ${p.year}, ${time}`
}

/** Format an absolute UTC epoch timestamp with an explicit IANA timezone label. */
export function formatLocalDateTimeWithZone(
  epochMs: number,
  timezone: string,
  options?: { includeSeconds?: boolean },
): string {
  const tz = safeRoutineTimezone(timezone)
  return `${formatLocalDateTime(epochMs, tz, options)} (${tz})`
}

/** Format an absolute UTC epoch timestamp as local wall-clock ISO (`YYYY-MM-DDTHH:mm:ss`) in `timezone`. */
export function formatLocalIsoDateTime(epochMs: number, timezone: string): string {
  const p = getDateTimeParts(epochMs, timezone)
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`
}

/**
 * Format a 5-field cron expression into human-readable English with an optional IANA timezone label.
 * Normalizes bare daily expressions like `"At 09:00"` into `"Every day at 09:00"`.
 */
export function formatCronScheduleHuman(expression: string, timezone?: string): string {
  const trimmed = expression.trim().replace(/\s+/g, ' ')
  let description = trimmed
  try {
    description = cronstrue.toString(trimmed, {
      use24HourTimeFormat: true,
      throwExceptionOnParseError: true,
    })
    // Normalize bare "At HH:MM" (daily without day qualifier) -> "Every day at HH:MM"
    if (/^At \d{2}:\d{2}$/.test(description)) {
      description = `Every day at ${description.slice(3)}`
    }
  } catch {
    description = `Cron ${trimmed}`
  }
  if (timezone) {
    return `${description} (${safeRoutineTimezone(timezone)})`
  }
  return description
}

/**
 * Format a routine's schedule into a human-readable string labeled with `timezone`.
 * Examples:
 * - `Once on 31 Dec 2026, 14:00 (Europe/London)`
 * - `Every day at 09:00 (Europe/London)`
 * - `Manual (run on demand)`
 */
export function formatRoutineSchedule(
  schedule: { scheduleKind: RoutineScheduleKind; runAt: number | null; cronExpression: string | null },
  timezone: string,
): string {
  if (schedule.scheduleKind === 'manual') {
    return MANUAL_ROUTINE_SCHEDULE_LABEL
  }
  const tz = safeRoutineTimezone(timezone)
  if (schedule.scheduleKind === 'once') {
    if (typeof schedule.runAt === 'number' && Number.isFinite(schedule.runAt)) {
      return `Once on ${formatLocalDateTime(schedule.runAt, tz)} (${tz})`
    }
    return `Once (${tz})`
  }
  if (schedule.cronExpression) {
    return formatCronScheduleHuman(schedule.cronExpression, tz)
  }
  return `Recurring (${tz})`
}

/** Derive the display status for a routine row given its active run / retry state. */
export function deriveRoutineStatus(
  record: Pick<BotRoutineRecord, 'enabled' | 'completedAt' | 'failedAt'> & {
    scheduleKind?: RoutineScheduleKind
  },
  options?: { activeRun?: BotRoutineRun | null; pendingRetryAttempt?: number | null },
): RoutineStatus {
  if (options?.activeRun && options.activeRun.status === 'running') {
    return 'running'
  }
  if (record.scheduleKind === 'manual') {
    return 'active'
  }
  if (!record.enabled) {
    if (record.completedAt !== null) return 'completed'
    if (record.failedAt !== null) return 'failed'
    return 'paused'
  }
  if (record.completedAt !== null) return 'completed'
  if (record.failedAt !== null) return 'failed'
  if (options?.pendingRetryAttempt && options.pendingRetryAttempt > 1) {
    return 'retrying'
  }
  return 'active'
}

/** Whether a routine is effectively toggleable as active vs auto-finished one-off. */
export function isRoutineAutoFinished(record: Pick<BotRoutineRecord, 'completedAt' | 'failedAt'>): boolean {
  return record.completedAt !== null || record.failedAt !== null
}

/** Sort routines: active/running/retrying first by soonest `nextRunAt`, then paused/completed/failed by `updatedAt` desc. */
export function sortBotRoutines(routines: readonly BotRoutine[]): BotRoutine[] {
  const rank = (status: RoutineStatus): number => {
    switch (status) {
      case 'running':
        return 0
      case 'retrying':
        return 1
      case 'active':
        return 2
      case 'paused':
        return 3
      case 'failed':
        return 4
      case 'completed':
        return 5
    }
  }
  return [...routines].sort((a, b) => {
    const aScheduled = a.status === 'running' || a.status === 'retrying' || a.status === 'active'
    const bScheduled = b.status === 'running' || b.status === 'retrying' || b.status === 'active'
    if (aScheduled && bScheduled) {
      const aNext = a.nextRunAt ?? Number.MAX_SAFE_INTEGER
      const bNext = b.nextRunAt ?? Number.MAX_SAFE_INTEGER
      if (aNext !== bNext) return aNext - bNext
    }
    const rDiff = rank(a.status) - rank(b.status)
    if (rDiff !== 0) return rDiff
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
    return a.name.localeCompare(b.name)
  })
}
