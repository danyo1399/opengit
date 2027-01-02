import { CronExpressionParser } from 'cron-parser'
import {
  MANUAL_ROUTINE_SCHEDULE_LABEL,
  formatCronScheduleHuman,
  formatLocalDateTimeWithZone,
  safeRoutineTimezone,
  type RoutineSchedule,
} from '../shared/routines'
import {
  LOCAL_DATETIME_RE,
  OFFSET_DATETIME_RE,
  daysInMonth,
  getZonedWallClock,
  isValidWallClock,
  resolveLocalWallClockInZone,
  wallClockMatches,
  wallClockMinuteMatches,
  zoneOffsetMsAt,
  type ZonedWallClock,
} from '../shared/zonedSchedule'

export {
  LOCAL_DATETIME_RE,
  OFFSET_DATETIME_RE,
  daysInMonth,
  getZonedWallClock,
  isValidWallClock,
  resolveLocalWallClockInZone,
  wallClockMatches,
  wallClockMinuteMatches,
  zoneOffsetMsAt,
  type ZonedWallClock,
}

export type OneOffParseResult =
  | { ok: true; epochMs: number; localFormatted: string }
  | { ok: false; error: string }

/**
 * Parse a one-off routine schedule (`YYYY-MM-DDTHH:mm[:ss]` in profile timezone, or ISO-8601 with explicit offset).
 * Rejects invalid dates, DST spring-forward gaps, and times in the past (at or before `nowMs`).
 */
export function parseOneOffSchedule(at: unknown, timezone: string, nowMs: number): OneOffParseResult {
  const tz = safeRoutineTimezone(timezone)
  if (typeof at !== 'string' || !at.trim()) {
    return {
      ok: false,
      error: `One-off schedule requires "at" as YYYY-MM-DDTHH:mm[:ss] in ${tz} or an ISO timestamp with offset (now: ${formatLocalDateTimeWithZone(nowMs, tz)}).`,
    }
  }
  const raw = at.trim()

  const offsetMatch = OFFSET_DATETIME_RE.exec(raw)
  if (offsetMatch) {
    const year = Number.parseInt(offsetMatch[1]!, 10)
    const month = Number.parseInt(offsetMatch[2]!, 10)
    const day = Number.parseInt(offsetMatch[3]!, 10)
    const hour = Number.parseInt(offsetMatch[4]!, 10)
    const minute = Number.parseInt(offsetMatch[5]!, 10)
    const second = offsetMatch[6] ? Number.parseInt(offsetMatch[6], 10) : 0
    const ms = offsetMatch[7] ? Number.parseInt(offsetMatch[7].padEnd(3, '0'), 10) : 0
    if (!isValidWallClock(year, month, day, hour, minute, second)) {
      return {
        ok: false,
        error: `Invalid date/time "${raw}". Current time in ${tz}: ${formatLocalDateTimeWithZone(nowMs, tz)}.`,
      }
    }
    const offsetStr = offsetMatch[8]!
    let offsetMs = 0
    if (offsetStr !== 'Z' && offsetStr !== 'z') {
      const sign = offsetStr[0] === '-' ? -1 : 1
      const digits = offsetStr.slice(1).replace(':', '')
      const offH = Number.parseInt(digits.slice(0, 2), 10)
      const offM = Number.parseInt(digits.slice(2, 4), 10)
      if (offH > 23 || offM > 59) {
        return { ok: false, error: `Invalid UTC offset "${offsetStr}" in "${raw}".` }
      }
      offsetMs = sign * (offH * 60 + offM) * 60 * 1000
    }
    const epochMs = Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMs
    if (epochMs <= nowMs) {
      return {
        ok: false,
        error: `One-off schedule "${raw}" resolves to ${formatLocalDateTimeWithZone(epochMs, tz)}, which is in the past (now: ${formatLocalDateTimeWithZone(nowMs, tz)}). Provide a future date/time.`,
      }
    }
    return { ok: true, epochMs, localFormatted: formatLocalDateTimeWithZone(epochMs, tz) }
  }

  const localMatch = LOCAL_DATETIME_RE.exec(raw)
  if (!localMatch) {
    return {
      ok: false,
      error: `Invalid one-off timestamp "${raw}". Use YYYY-MM-DDTHH:mm[:ss] in ${tz} or an ISO timestamp with explicit offset (now: ${formatLocalDateTimeWithZone(nowMs, tz)}).`,
    }
  }

  const year = Number.parseInt(localMatch[1]!, 10)
  const month = Number.parseInt(localMatch[2]!, 10)
  const day = Number.parseInt(localMatch[3]!, 10)
  const hour = Number.parseInt(localMatch[4]!, 10)
  const minute = Number.parseInt(localMatch[5]!, 10)
  const second = localMatch[6] ? Number.parseInt(localMatch[6], 10) : 0

  if (!isValidWallClock(year, month, day, hour, minute, second)) {
    return {
      ok: false,
      error: `Invalid calendar date/time "${raw}". Current time in ${tz}: ${formatLocalDateTimeWithZone(nowMs, tz)}.`,
    }
  }

  const resolved = resolveLocalWallClockInZone({ year, month, day, hour, minute, second }, tz)
  if (!resolved.ok) {
    return {
      ok: false,
      error: `Local time "${raw}" does not exist in ${tz} due to a daylight saving time spring-forward transition. Choose a valid local time.`,
    }
  }

  if (resolved.epochMs <= nowMs) {
    return {
      ok: false,
      error: `One-off schedule "${raw}" resolves to ${formatLocalDateTimeWithZone(resolved.epochMs, tz)}, which is in the past (now: ${formatLocalDateTimeWithZone(nowMs, tz)}). Provide a future date/time.`,
    }
  }

  return {
    ok: true,
    epochMs: resolved.epochMs,
    localFormatted: formatLocalDateTimeWithZone(resolved.epochMs, tz),
  }
}

/**
 * Check whether `epochMs` is the second (repeated) occurrence of an ambiguous DST fall-back
 * local wall-clock time in `timezone`.
 */
function isSecondFallBackOccurrence(epochMs: number, timezone: string): boolean {
  const current = getZonedWallClock(epochMs, timezone)
  // Check common DST shift amounts (30m, 1h, 2h) earlier
  for (const shiftMs of [30 * 60 * 1000, 60 * 60 * 1000, 120 * 60 * 1000]) {
    const earlier = getZonedWallClock(epochMs - shiftMs, timezone)
    if (wallClockMinuteMatches(earlier, current)) {
      return true
    }
  }
  return false
}

export function normalizeFiveFieldCron(expression: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof expression !== 'string') {
    return {
      ok: false,
      error: 'Cron expression must be a standard 5-field string (minute hour day-of-month month day-of-week), e.g. "0 9 * * *".',
    }
  }
  const normalized = expression.trim().replace(/\s+/g, ' ')
  if (!normalized) {
    return {
      ok: false,
      error: 'Cron expression cannot be empty. Provide a 5-field cron expression (e.g. "0 9 * * *").',
    }
  }
  if (normalized.startsWith('@')) {
    return {
      ok: false,
      error: `Cron preset "${normalized}" is not supported. Provide a standard 5-field cron expression (minute hour day-of-month month day-of-week), e.g. "0 9 * * *".`,
    }
  }
  const fields = normalized.split(' ')
  if (fields.length !== 5) {
    return {
      ok: false,
      error: `Cron expression "${normalized}" must have exactly 5 fields (minute hour day-of-month month day-of-week); got ${fields.length}.`,
    }
  }
  return { ok: true, value: normalized }
}

/**
 * Compute up to `count` future occurrences of a standard 5-field cron expression strictly after `afterMs`
 * in the IANA `timezone`, honoring DST rules:
 * - Spring-forward nonexistent local times are skipped (never shifted to a later hour/minute).
 * - Ambiguous fall-back local times fire once (the earlier occurrence), never twice.
 */
export function previewCronOccurrences(
  expression: string,
  timezone: string,
  afterMs: number,
  count = 3,
): number[] {
  const tz = safeRoutineTimezone(timezone)
  const norm = normalizeFiveFieldCron(expression)
  if (!norm.ok) {
    throw new Error(norm.error)
  }

  const parsed = CronExpressionParser.parse(norm.value, {
    currentDate: new Date(afterMs),
    tz,
  })
  const allowedMinutes = new Set<number>(parsed.fields.minute.values)
  const allowedHours = new Set<number>(parsed.fields.hour.values)
  const allowedMonths = new Set<number>(parsed.fields.month.values)

  const results: number[] = []
  let lastAcceptedMs = afterMs
  const maxIterations = Math.max(200, count * 64)

  for (let i = 0; i < maxIterations && results.length < count; i++) {
    const candidateMs = parsed.next().getTime()
    if (candidateMs <= lastAcceptedMs) continue

    const wall = getZonedWallClock(candidateMs, tz)
    // If cron-parser shifted a nonexistent spring-forward wall time (e.g. 02:30 -> 03:30),
    // its actual local minute/hour/month will not match the parsed cron fields: skip it.
    if (!allowedMinutes.has(wall.minute) || !allowedHours.has(wall.hour) || !allowedMonths.has(wall.month)) {
      continue
    }

    // If this is the second pass of a fall-back repeated hour, skip it so ambiguous times run once.
    if (isSecondFallBackOccurrence(candidateMs, tz)) {
      continue
    }

    results.push(candidateMs)
    lastAcceptedMs = candidateMs
  }

  if (results.length === 0) {
    throw new Error(`Cron expression "${norm.value}" produced no upcoming occurrences in ${tz}.`)
  }
  return results
}

/** Compute the single next future occurrence strictly after `afterMs` in `timezone`. */
export function computeNextCronOccurrence(expression: string, timezone: string, afterMs: number): number {
  const occurrences = previewCronOccurrences(expression, timezone, afterMs, 1)
  return occurrences[0]!
}

export type CronValidationResult =
  | {
      ok: true
      normalized: string
      nextRunAt: number
      previewRuns: number[]
      humanSchedule: string
    }
  | { ok: false; error: string }

export function validateCronExpression(expression: unknown, timezone: string, nowMs: number): CronValidationResult {
  const tz = safeRoutineTimezone(timezone)
  const norm = normalizeFiveFieldCron(expression)
  if (!norm.ok) return norm

  try {
    const previewRuns = previewCronOccurrences(norm.value, tz, nowMs, 3)
    const humanSchedule = formatCronScheduleHuman(norm.value, tz)
    return {
      ok: true,
      normalized: norm.value,
      nextRunAt: previewRuns[0]!,
      previewRuns,
      humanSchedule,
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      error: `Invalid 5-field cron expression "${norm.value}": ${detail}. Current time in ${tz}: ${formatLocalDateTimeWithZone(nowMs, tz)}.`,
    }
  }
}

export type RoutineScheduleValidationResult =
  | {
      ok: true
      scheduleKind: 'once'
      runAt: number
      cronExpression: null
      nextRunAt: number
      previewRuns: number[]
      humanSchedule: string
    }
  | {
      ok: true
      scheduleKind: 'cron'
      runAt: null
      cronExpression: string
      nextRunAt: number
      previewRuns: number[]
      humanSchedule: string
    }
  | {
      ok: true
      scheduleKind: 'manual'
      runAt: null
      cronExpression: null
      nextRunAt: null
      previewRuns: []
      humanSchedule: string
    }
  | { ok: false; error: string }

export function validateRoutineSchedule(
  schedule: unknown,
  timezone: string,
  nowMs: number,
): RoutineScheduleValidationResult {
  const tz = safeRoutineTimezone(timezone)
  if (!schedule || typeof schedule !== 'object') {
    return {
      ok: false,
      error:
        'Schedule must be an object: { kind: "once", at: "..." }, { kind: "cron", expression: "..." }, or { kind: "manual" }.',
    }
  }
  const obj = schedule as Partial<RoutineSchedule> & Record<string, unknown>
  if (obj.kind === 'manual') {
    return {
      ok: true,
      scheduleKind: 'manual',
      runAt: null,
      cronExpression: null,
      nextRunAt: null,
      previewRuns: [],
      humanSchedule: MANUAL_ROUTINE_SCHEDULE_LABEL,
    }
  }
  if (obj.kind === 'once') {
    const parsed = parseOneOffSchedule(obj.at, tz, nowMs)
    if (!parsed.ok) return parsed
    return {
      ok: true,
      scheduleKind: 'once',
      runAt: parsed.epochMs,
      cronExpression: null,
      nextRunAt: parsed.epochMs,
      previewRuns: [parsed.epochMs],
      humanSchedule: `Once on ${parsed.localFormatted}`,
    }
  }
  if (obj.kind === 'cron') {
    const parsed = validateCronExpression(obj.expression, tz, nowMs)
    if (!parsed.ok) return parsed
    return {
      ok: true,
      scheduleKind: 'cron',
      runAt: null,
      cronExpression: parsed.normalized,
      nextRunAt: parsed.nextRunAt,
      previewRuns: parsed.previewRuns,
      humanSchedule: parsed.humanSchedule,
    }
  }
  return {
    ok: false,
    error: `Unsupported schedule kind "${String(obj.kind)}". Use "once", "cron", or "manual".`,
  }
}
