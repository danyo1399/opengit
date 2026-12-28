/**
 * Compact relative timestamp and full-timestamp tooltip helpers for Remote Web
 * Bots sidebar rows.
 *
 * Kept free of React, Electron, and Node APIs so it can be unit-tested cleanly.
 */

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/**
 * Format a compact relative timestamp suitable for narrow/zoomed bot rows:
 * `now`, `1m`, `19m`, `22h`, `7d`, `2mo`, `1y`.
 */
export function formatCompactRelativeTime(timestamp: number, now: number = Date.now()): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return ''
  const elapsed = Math.max(0, now - timestamp)
  if (elapsed < MINUTE_MS) return 'now'
  if (elapsed < HOUR_MS) {
    const mins = Math.max(1, Math.floor(elapsed / MINUTE_MS))
    return `${mins}m`
  }
  if (elapsed < DAY_MS) {
    const hrs = Math.max(1, Math.floor(elapsed / HOUR_MS))
    return `${hrs}h`
  }
  const days = Math.max(1, Math.floor(elapsed / DAY_MS))
  if (days < 30) return `${days}d`
  if (days < 365) {
    const months = Math.max(1, Math.floor(days / 30))
    return `${months}mo`
  }
  const years = Math.max(1, Math.floor(days / 365))
  return `${years}y`
}

/**
 * Format a full localized date/time string for tooltip (`title`) attributes on
 * compact bot-row timestamps.
 */
export function formatBotRowFullTimestamp(timestamp: number): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return ''
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}
