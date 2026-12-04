/** Human-friendly descriptions of times, sizes and identifiers. */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`
}

/** "just now", "5 minutes ago", "yesterday", "3 weeks ago", … */
export function relativeTime(timestamp: number, now: number = Date.now()): string {
  const elapsed = Math.max(0, now - timestamp)
  if (elapsed < MINUTE) return 'just now'
  if (elapsed < HOUR) return plural(Math.round(elapsed / MINUTE), 'minute')
  if (elapsed < DAY) return plural(Math.round(elapsed / HOUR), 'hour')
  const days = Math.round(elapsed / DAY)
  if (days === 1) return 'yesterday'
  if (days < 30) return plural(days, 'day')
  if (days < 365) return plural(Math.round(days / 30), 'month')
  return plural(Math.round(days / 365), 'year')
}

/** Compact relative timestamp for narrow sidebar rows: "now", "3m", "4h", "4d", "2mo", "1y". */
export function compactRelativeTime(timestamp: number, now: number = Date.now()): string {
  const elapsed = Math.max(0, now - timestamp)
  if (elapsed < MINUTE) return 'now'
  if (elapsed < HOUR) return `${Math.round(elapsed / MINUTE)}m`
  if (elapsed < DAY) return `${Math.round(elapsed / HOUR)}h`
  const days = Math.round(elapsed / DAY)
  if (days < 30) return `${days}d`
  if (days < 365) return `${Math.max(1, Math.round(days / 30))}mo`
  return `${Math.max(1, Math.round(days / 365))}y`
}

/** Concise human duration for workflow runs and steps: "42s", "2m 14s", "1h 5m". */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalMinutes < 60) return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
}

/** Locale date and time without seconds, e.g. "Mar 3, 2024, 2:05 PM". */
export function fullDateTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** Short hash for display. */
export function shortSha(sha: string, length = 7): string {
  return sha.slice(0, length)
}

/** Initials for an author name, e.g. "Ada Lovelace" → "AL". */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}

/** A stable hue (0-359) for a name, used to colour author circles. */
export function hueFor(name: string): number {
  let hash = 0
  for (let index = 0; index < name.length; index++) {
    hash = (hash * 31 + name.charCodeAt(index)) >>> 0
  }
  return hash % 360
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Count of commits ahead/behind as a compact label, e.g. "↑3 ↓1". */
export function aheadBehind(ahead: number, behind: number): string {
  const parts: string[] = []
  if (ahead > 0) parts.push(`↑${ahead}`)
  if (behind > 0) parts.push(`↓${behind}`)
  return parts.join(' ')
}

/** The name of a path's file or directory, without a trailing slash. */
export function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  return trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1)
}

/** Everything before the last path separator, or "" for a top-level file. */
export function dirName(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index < 0 ? '' : path.slice(0, index)
}

/** Noun phrase for a number of items. */
export function countLabel(count: number, singular: string, pluralWord = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralWord}`
}
