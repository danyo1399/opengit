/**
 * Pure IANA-timezone wall-clock, DST resolution, and structured recurring date
 * advancement helpers shared across routines (`routineSchedule.ts`), Team Cards
 * scheduling (`botCards.ts` / `botTeamCards.ts`), Desktop renderer, and Remote Web.
 *
 * Free of Node, Electron, DOM, and third-party dependencies.
 */
import { formatLocalDateTimeWithZone, safeRoutineTimezone } from './routines'

export const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/
export const OFFSET_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|z|[+-]\d{2}:?\d{2})$/

export const MIN_SCHEDULE_YEAR = 1970
export const MAX_SCHEDULE_YEAR = 2999
export const MIN_SCHEDULE_EPOCH_MS = 0
export const MAX_SCHEDULE_EPOCH_MS = Date.UTC(MAX_SCHEDULE_YEAR, 11, 31, 23, 59, 59, 999)

export interface ZonedWallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

export function isValidWallClock(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): boolean {
  if (year < MIN_SCHEDULE_YEAR || year > MAX_SCHEDULE_YEAR) return false
  if (month < 1 || month > 12) return false
  if (day < 1 || day > daysInMonth(year, month)) return false
  if (hour < 0 || hour > 23) return false
  if (minute < 0 || minute > 59) return false
  if (second < 0 || second > 59) return false
  return true
}

export function getZonedWallClock(epochMs: number, timezone: string): ZonedWallClock {
  const tz = safeRoutineTimezone(timezone)
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const parts = formatter.formatToParts(new Date(epochMs))
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number.parseInt(parts.find((part) => part.type === type)?.value ?? '0', 10)
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
    second: get('second'),
  }
}

export function wallClockMatches(a: ZonedWallClock, b: ZonedWallClock): boolean {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute &&
    a.second === b.second
  )
}

export function wallClockMinuteMatches(a: ZonedWallClock, b: ZonedWallClock): boolean {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute
  )
}

export function zoneOffsetMsAt(epochMs: number, timezone: string): number {
  const tz = safeRoutineTimezone(timezone)
  const w = getZonedWallClock(epochMs, tz)
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second)
  const truncatedEpoch = Math.floor(epochMs / 1000) * 1000
  return asUtc - truncatedEpoch
}

/**
 * Resolve a local wall-clock timestamp in `timezone` into a UTC epoch ms instant.
 * - Rejects nonexistent spring-forward DST gap times (`kind: 'dst-gap'`).
 * - Deterministically selects the earlier instant for ambiguous fall-back times.
 */
export function resolveLocalWallClockInZone(
  target: ZonedWallClock,
  timezone: string,
): { ok: true; epochMs: number } | { ok: false; kind: 'dst-gap' } {
  const tz = safeRoutineTimezone(timezone)
  const utcGuess = Date.UTC(
    target.year,
    target.month - 1,
    target.day,
    target.hour,
    target.minute,
    target.second,
  )
  const sampleOffsets = new Set<number>([
    zoneOffsetMsAt(utcGuess - 24 * 60 * 60 * 1000, tz),
    zoneOffsetMsAt(utcGuess - 6 * 60 * 60 * 1000, tz),
    zoneOffsetMsAt(utcGuess, tz),
    zoneOffsetMsAt(utcGuess + 6 * 60 * 60 * 1000, tz),
    zoneOffsetMsAt(utcGuess + 24 * 60 * 60 * 1000, tz),
  ])

  const matches: number[] = []
  for (const offsetMs of sampleOffsets) {
    const candidate = utcGuess - offsetMs
    if (wallClockMatches(getZonedWallClock(candidate, tz), target)) {
      matches.push(candidate)
    }
  }
  if (matches.length === 0) {
    return { ok: false, kind: 'dst-gap' }
  }
  matches.sort((a, b) => a - b)
  return { ok: true, epochMs: matches[0]! }
}

/**
 * Resolve a local wall-clock timestamp for automated recurrence advancement:
 * - Normal and ambiguous fall-back times resolve via `resolveLocalWallClockInZone`
 *   (deterministically picking the earlier instant on fall-back).
 * - Nonexistent spring-forward gap times advance deterministically to the exact
 *   first valid local instant immediately after the DST gap (e.g. 02:30 -> 03:00
 *   in a 02:00->03:00 transition) so the caller can keep the original wall-clock
 *   anchor intact for subsequent cycles.
 */
export function resolveLocalWallClockForRecurrence(
  target: ZonedWallClock,
  timezone: string,
): number {
  const tz = safeRoutineTimezone(timezone)
  const direct = resolveLocalWallClockInZone(target, tz)
  if (direct.ok) return direct.epochMs

  const utcGuess = Date.UTC(
    target.year,
    target.month - 1,
    target.day,
    target.hour,
    target.minute,
    target.second,
  )
  const offBefore = zoneOffsetMsAt(utcGuess - 12 * 60 * 60 * 1000, tz)
  const offAfter = zoneOffsetMsAt(utcGuess + 12 * 60 * 60 * 1000, tz)

  // Binary-search (in 1-second steps) for the exact transition instant where
  // the zone offset switches from `offBefore` to `offAfter`.
  let loSec = Math.floor((utcGuess - offBefore - 6 * 60 * 60 * 1000) / 1000)
  let hiSec = Math.ceil((utcGuess - offAfter + 6 * 60 * 60 * 1000) / 1000)
  while (loSec < hiSec) {
    const midSec = loSec + Math.floor((hiSec - loSec) / 2)
    const midOffset = zoneOffsetMsAt(midSec * 1000, tz)
    if (midOffset === offBefore) {
      loSec = midSec + 1
    } else {
      hiSec = midSec
    }
  }
  return loSec * 1000
}

export type ParsedZonedDateTimeResult =
  | { ok: true; epochMs: number; localFormatted: string }
  | { ok: false; error: string }

/**
 * Parse an absolute epoch ms number, ISO-8601 string with explicit offset/`Z`,
 * or profile-local `YYYY-MM-DDTHH:mm(:ss)` string into UTC epoch ms.
 * - Rejects nonexistent spring-forward DST gap manual inputs.
 * - Resolves ambiguous fall-back manual inputs deterministically to the earlier instant.
 * - Allows past or future timestamps (unlike one-off routines).
 */
export function parseZonedDateTimeInput(
  rawInput: unknown,
  timezone: string,
  fieldLabel = 'dueAt',
): ParsedZonedDateTimeResult {
  const tz = safeRoutineTimezone(timezone)

  if (typeof rawInput === 'number') {
    if (
      !Number.isFinite(rawInput) ||
      !Number.isInteger(rawInput) ||
      rawInput < MIN_SCHEDULE_EPOCH_MS ||
      rawInput > MAX_SCHEDULE_EPOCH_MS
    ) {
      return {
        ok: false,
        error: `${fieldLabel} must be a valid UTC epoch millisecond integer (1970–2999), an ISO-8601 timestamp with offset/Z, or a local YYYY-MM-DDTHH:mm(:ss) string in ${tz}.`,
      }
    }
    return {
      ok: true,
      epochMs: rawInput,
      localFormatted: formatLocalDateTimeWithZone(rawInput, tz),
    }
  }

  if (typeof rawInput !== 'string' || !rawInput.trim()) {
    return {
      ok: false,
      error: `${fieldLabel} must be an ISO-8601 timestamp with offset/Z, a profile-local YYYY-MM-DDTHH:mm(:ss) string in ${tz}, or UTC epoch ms.`,
    }
  }

  const raw = rawInput.trim()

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
        error: `Invalid ${fieldLabel} date/time "${raw}".`,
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
    if (epochMs < MIN_SCHEDULE_EPOCH_MS || epochMs > MAX_SCHEDULE_EPOCH_MS) {
      return { ok: false, error: `${fieldLabel} "${raw}" is outside the supported 1970–2999 range.` }
    }
    return {
      ok: true,
      epochMs,
      localFormatted: formatLocalDateTimeWithZone(epochMs, tz),
    }
  }

  const localMatch = LOCAL_DATETIME_RE.exec(raw)
  if (!localMatch) {
    return {
      ok: false,
      error: `Invalid ${fieldLabel} "${raw}". Use YYYY-MM-DDTHH:mm(:ss) in ${tz} or an ISO-8601 timestamp with offset/Z.`,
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
      error: `Invalid calendar date/time "${raw}".`,
    }
  }

  const resolved = resolveLocalWallClockInZone({ year, month, day, hour, minute, second }, tz)
  if (!resolved.ok) {
    return {
      ok: false,
      error: `Local time "${raw}" does not exist in ${tz} due to a daylight saving time spring-forward transition. Choose a valid local time.`,
    }
  }

  return {
    ok: true,
    epochMs: resolved.epochMs,
    localFormatted: formatLocalDateTimeWithZone(resolved.epochMs, tz),
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** Format an epoch ms timestamp as `YYYY-MM-DDTHH:mm` in `timezone` (for `<input type="datetime-local">`). */
export function formatLocalDateTimeInputValue(epochMs: number, timezone: string): string {
  const w = getZonedWallClock(epochMs, timezone)
  return `${w.year}-${pad2(w.month)}-${pad2(w.day)}T${pad2(w.hour)}:${pad2(w.minute)}`
}

export type StructuredRecurrenceFrequency = 'daily' | 'weekly' | 'monthly' | 'yearly'

export interface StructuredRecurrenceRule {
  frequency: StructuredRecurrenceFrequency
  interval: number
}

function buildOccurrenceAtStep(
  anchor: ZonedWallClock,
  rule: StructuredRecurrenceRule,
  step: number,
  timezone: string,
): number {
  let targetYear = anchor.year
  let targetMonth = anchor.month
  let targetDay = anchor.day

  if (rule.frequency === 'daily' || rule.frequency === 'weekly') {
    const dayDelta = step * rule.interval * (rule.frequency === 'weekly' ? 7 : 1)
    const d = new Date(Date.UTC(anchor.year, anchor.month - 1, anchor.day + dayDelta))
    targetYear = d.getUTCFullYear()
    targetMonth = d.getUTCMonth() + 1
    targetDay = d.getUTCDate()
  } else if (rule.frequency === 'monthly') {
    const totalMonths = anchor.year * 12 + (anchor.month - 1) + step * rule.interval
    targetYear = Math.floor(totalMonths / 12)
    targetMonth = (totalMonths % 12) + 1
    targetDay = Math.min(anchor.day, daysInMonth(targetYear, targetMonth))
  } else {
    targetYear = anchor.year + step * rule.interval
    targetMonth = anchor.month
    targetDay = Math.min(anchor.day, daysInMonth(targetYear, targetMonth))
  }

  if (targetYear > MAX_SCHEDULE_YEAR) {
    throw new Error('Recurrence advancement exceeded maximum supported year (2999).')
  }

  return resolveLocalWallClockForRecurrence(
    {
      year: targetYear,
      month: targetMonth,
      day: targetDay,
      hour: anchor.hour,
      minute: anchor.minute,
      second: anchor.second,
    },
    timezone,
  )
}

/**
 * Advance a recurring due timestamp to the earliest cadence occurrence strictly
 * after `Math.max(currentDueAt, completedAt)` in `timezone`.
 *
 * Preserves the wall-clock anchor from `anchorAt` across month-end clamping
 * (e.g. Jan 31 -> Feb 28 -> Mar 31) and DST spring-forward gaps (e.g. 02:30 ->
 * 03:00 on gap day -> 02:30 on next day), and skips missed past occurrences.
 */
export function computeNextRecurringDueAt(input: {
  currentDueAt: number
  anchorAt?: number | null
  recurrence: StructuredRecurrenceRule
  timezone: string
  completedAt: number
}): number {
  const tz = safeRoutineTimezone(input.timezone)
  const anchorEpochMs =
    typeof input.anchorAt === 'number' && Number.isFinite(input.anchorAt)
      ? input.anchorAt
      : input.currentDueAt
  const threshold = Math.max(input.currentDueAt, input.completedAt)
  const anchorWall = getZonedWallClock(anchorEpochMs, tz)
  const threshWall = getZonedWallClock(threshold, tz)
  const interval = Math.max(1, Math.floor(input.recurrence.interval))
  const rule: StructuredRecurrenceRule = {
    frequency: input.recurrence.frequency,
    interval,
  }

  // Compute an O(1) lower-bound step near `threshold` so even multi-year overdue
  // daily cards advance in a handful of iterations.
  let step = 1
  if (threshold > anchorEpochMs) {
    if (rule.frequency === 'daily') {
      const approxDays = Math.floor((threshold - anchorEpochMs) / 86_400_000)
      step = Math.max(1, Math.floor(approxDays / interval) - 2)
    } else if (rule.frequency === 'weekly') {
      const approxDays = Math.floor((threshold - anchorEpochMs) / 86_400_000)
      step = Math.max(1, Math.floor(approxDays / (7 * interval)) - 2)
    } else if (rule.frequency === 'monthly') {
      const approxMonths = (threshWall.year - anchorWall.year) * 12 + (threshWall.month - anchorWall.month)
      step = Math.max(1, Math.floor(approxMonths / interval) - 2)
    } else {
      const approxYears = threshWall.year - anchorWall.year
      step = Math.max(1, Math.floor(approxYears / interval) - 2)
    }
  }

  // Ensure we didn't overshoot `threshold` due to timezone/month-length approximation.
  while (step > 1 && buildOccurrenceAtStep(anchorWall, rule, step - 1, tz) > threshold) {
    step -= 1
  }

  // Advance until strictly greater than `threshold`.
  for (let guard = 0; guard < 10_000; guard++) {
    const candidate = buildOccurrenceAtStep(anchorWall, rule, step, tz)
    if (candidate > threshold) {
      return candidate
    }
    step += 1
  }

  throw new Error('Could not compute next recurring due timestamp within iteration bounds.')
}
