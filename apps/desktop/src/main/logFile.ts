/**
 * The diagnostic log on disk: one file a day, a new part when a file grows
 * too large, and the files of more than a week ago removed. Lines are kept
 * in memory for a moment and written in one go, and synchronously, so that
 * what was logged just before a crash is on disk too (`flushSync`).
 *
 * Free of Electron, so that it can be checked on its own. What a line says,
 * and what is kept out of it, is decided in `formatLine` and `redact`.
 */
import { closeSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync, writeSync } from 'node:fs'
import path from 'node:path'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error']

export const levelRank = (level: LogLevel): number => LOG_LEVELS.indexOf(level)

export function parseLogLevel(value: string | undefined, fallback: LogLevel): LogLevel {
  const lower = value?.trim().toLowerCase()
  return (LOG_LEVELS as readonly string[]).includes(lower ?? '') ? (lower as LogLevel) : fallback
}

const pad = (value: number, width = 2): string => String(value).padStart(width, '0')

/** The local calendar day of `date`, as `YYYY-MM-DD`: the files go by the day the user lives in. */
export function dayOf(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Local time with its offset from UTC, to the millisecond: `2026-11-29T14:03:07.120+13:00`. */
export function timestamp(date: Date): string {
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  return `${dayOf(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

// ---------------------------------------------------------------------------
// Keeping secrets out
// ---------------------------------------------------------------------------

/** Names of fields whose values are never written down. */
const SECRET_KEY = /(token|password|passwd|secret|passphrase|api[-_]?key|authorization|credential|cookie|private[-_]?key|p256dh|vapid[-_]?private|push[-_]?endpoint|subscription[-_]?json|^auth$|^pat$|^key$)/i

/** Prompt-cache affinity field/header names that must never appear in diagnostic logs. */
const AFFINITY_LOG_KEY_RE =
  /prompt_cache_key|x-session-affinity|x-client-request-id|x-session-id|(?<![a-z0-9_-])session[_-]id(?![a-z0-9_-])/i

function scrubLogText(text: string): string {
  const redacted = redact(text)
  return AFFINITY_LOG_KEY_RE.test(redacted) ? '[redacted-affinity]' : redacted
}

function scrubLogStack(stack: string, forceHeaderScrub = false): string {
  const redacted = redact(stack)
  if (!forceHeaderScrub && !AFFINITY_LOG_KEY_RE.test(redacted)) return redacted
  const lines = redacted.split('\n')
  const firstFrameIdx = lines.findIndex((line) => /^\s+at\s+/.test(line))
  if (firstFrameIdx > 0) {
    const cleanFrames = lines
      .slice(firstFrameIdx)
      .map((line) => (AFFINITY_LOG_KEY_RE.test(line) ? '[redacted-affinity]' : line))
    return ['[redacted-affinity]', ...cleanFrames].join('\n')
  }
  return '[redacted-affinity]'
}

/** Patterns of secrets in free text, each with what stands in for it. */
const SECRET_TEXT: readonly [RegExp, string][] = [
  // https://user:token@host and https://token@host
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(:[^\s/@]*)?@/gi, '$1[redacted]@'],
  // Authorization: Bearer abc, Basic abc, token abc, vapid t=..., k=...
  [/\b(authorization\s*[:=]\s*)(bearer|basic|token|vapid)?\s*[^\s"',]+(?:,\s*k=[^\s"',]+)?/gi, '$1$2 [redacted]'],
  [/\b(vapid)\s+t=[A-Za-z0-9_.-]+(?:,\s*k=[A-Za-z0-9_-]+)?/gi, '$1 [redacted]'],
  [/\b(bearer)\s+[a-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  // Browser Web Push endpoint URLs (contain bearer-like subscription tokens in path/query)
  [/\b(https:\/\/(?:fcm\.googleapis\.com\/fcm\/send|fcm\.googleapis\.com\/wp|updates\.push\.services\.mozilla\.com\/wpush|web\.push\.apple\.com|[^/\s]+\.push\.apple\.com|[^/\s]+\.notify\.windows\.com)\/)[^\s"'<>)]+/gi, '$1[redacted]'],
  // Basic and base64 with a digit or a sign in it, so that "Basic configuration" stays.
  [/\b(Basic)\s+(?=[A-Za-z0-9+/]*[0-9+/=])[A-Za-z0-9+/]{12,}={0,2}/g, '$1 [redacted]'],
  // token=, key=, password=... in query strings and key=value text
  [/([?&;\s](?:access_token|refresh_token|private_token|token|key|api_key|apikey|password|secret|client_secret|sig|signature)=)[^&\s"']+/gi, '$1[redacted]'],
  // Well-known token shapes: GitHub, GitLab, Anthropic, OpenAI, Slack, Atlassian, OpenGit remote API key.
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|ATATT[A-Za-z0-9_=-]{20,}|ogk_[A-Za-z0-9_-]{32,})\b/g, '[redacted]'],
  // password=... in git credential protocol text
  [/^(password=).*$/gim, '$1[redacted]'],
]

/** `text` with anything that looks like a credential taken out. */
export function redact(text: string): string {
  let out = text
  for (const [pattern, replacement] of SECRET_TEXT) out = out.replace(pattern, replacement)
  return out
}

export interface SummarizeLimits {
  /** Longest string kept whole; longer ones are cut, saying by how much. */
  maxString: number
  maxArray: number
  maxKeys: number
  maxDepth: number
}

const DEFAULT_LIMITS: SummarizeLimits = { maxString: 1000, maxArray: 25, maxKeys: 40, maxDepth: 5 }

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…[+${text.length - max} chars]`
}

/**
 * A copy of `value` fit for a line of the log: secrets taken out, long text
 * cut short, deep or long structures trimmed, and errors spelt out with their
 * stack, cause and fields (a GitError's command and output among them).
 */
export function summarize(value: unknown, limits: Partial<SummarizeLimits> = {}): unknown {
  const max = { ...DEFAULT_LIMITS, ...limits }
  const seen = new WeakSet<object>()
  const walk = (item: unknown, depth: number): unknown => {
    if (item === null || item === undefined) return item
    switch (typeof item) {
      case 'string':
        return cut(scrubLogText(item), max.maxString)
      case 'number':
      case 'boolean':
        return item
      case 'bigint':
        return `${item}n`
      case 'function': {
        const rawName = (item as { name?: unknown }).name
        const safeName =
          typeof rawName === 'string' && rawName
            ? cut(scrubLogText(rawName), max.maxString)
            : 'anonymous'
        return `[function ${safeName}]`
      }
      case 'symbol': {
        const desc = item.description
        return desc === undefined ? 'Symbol()' : `Symbol(${cut(scrubLogText(desc), max.maxString)})`
      }
    }
    const object = item as object
    if (seen.has(object)) return '[circular]'
    if (depth >= max.maxDepth) return Array.isArray(object) ? `[array(${object.length})]` : '[object]'
    seen.add(object)
    if (object instanceof Error) {
      const hasAffinityError =
        (typeof object.name === 'string' && AFFINITY_LOG_KEY_RE.test(object.name)) ||
        (typeof object.message === 'string' && AFFINITY_LOG_KEY_RE.test(object.message))
      const fields: Record<string, unknown> = {
        name: walk(object.name, depth + 1),
        message: hasAffinityError ? '[redacted-affinity]' : walk(object.message, depth + 1),
      }
      const json = (object as Error & { toJSON?: () => unknown }).toJSON?.()
      const own = json && typeof json === 'object' ? (json as Record<string, unknown>) : (object as unknown as Record<string, unknown>)
      for (const key of Object.keys(own)) {
        if (key === 'name' || key === 'message' || key === 'stack') continue
        const isAffinityKey = AFFINITY_LOG_KEY_RE.test(key)
        const safeKey = isAffinityKey ? '[redacted-affinity]' : key
        fields[safeKey] = SECRET_KEY.test(key) || isAffinityKey ? '[redacted]' : walk(own[key], depth + 1)
      }
      if (typeof object.stack === 'string' && object.stack) {
        fields.stack = cut(scrubLogStack(object.stack, hasAffinityError), 4000)
      } else if (object.stack !== undefined && typeof object.stack !== 'string') {
        fields.stack = walk(object.stack, depth + 1)
      }
      if (object.cause !== undefined) fields.cause = walk(object.cause, depth + 1)
      return fields
    }
    if (Buffer.isBuffer(object) || object instanceof Uint8Array) return `[bytes(${object.byteLength})]`
    if (object instanceof Date) return object.toISOString()
    if (object instanceof Map) return walk(Object.fromEntries(object), depth)
    if (object instanceof Set) return walk([...object], depth)
    if (Array.isArray(object)) {
      const shown = object.slice(0, max.maxArray).map((entry) => walk(entry, depth + 1))
      if (object.length > max.maxArray) shown.push(`…[+${object.length - max.maxArray} items]`)
      return shown
    }
    const out: Record<string, unknown> = {}
    const keys = Object.keys(object)
    for (const key of keys.slice(0, max.maxKeys)) {
      const entry = (object as Record<string, unknown>)[key]
      const isAffinityKey = AFFINITY_LOG_KEY_RE.test(key)
      const safeKey = isAffinityKey ? '[redacted-affinity]' : key
      out[safeKey] =
        (SECRET_KEY.test(key) || isAffinityKey) &&
        entry !== '' &&
        entry !== undefined &&
        entry !== null &&
        typeof entry !== 'boolean' &&
        typeof entry !== 'number'
          ? '[redacted]'
          : walk(entry, depth + 1)
    }
    if (keys.length > max.maxKeys) out['…'] = `+${keys.length - max.maxKeys} keys`
    return out
  }
  return walk(value, 0)
}

/** What kind of value came back, and how big, without the value itself: `array(12)`, `string(340)`, `{path,name,…}`. */
export function shapeOf(value: unknown): string {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') return String(value)
  if (typeof value === 'string') return `string(${value.length})`
  if (Array.isArray(value)) return `array(${value.length})`
  if (typeof value === 'object') {
    const keys = Object.keys(value)
    return `{${keys.slice(0, 8).join(',')}${keys.length > 8 ? `,…+${keys.length - 8}` : ''}}`
  }
  return typeof value
}

/**
 * One line of the log: `<time> <LEVEL> [<scope>] <message> <context as JSON>`.
 * A line never spans lines, so that each can be found with grep: line breaks
 * in the message are written `\n`, and the context is JSON.
 */
export function formatLine(date: Date, level: LogLevel, scope: string, message: string, context?: unknown): string {
  const safeScope = scrubLogText(scope).replace(/\r?\n/g, '\\n')
  const text = scrubLogText(message).replace(/\r?\n/g, '\\n')
  let tail = ''
  if (context !== undefined) {
    try {
      tail = ` ${JSON.stringify(summarize(context))}`
    } catch (error) {
      let errText: string
      try {
        errText = cut(scrubLogText(String(error)), DEFAULT_LIMITS.maxString)
      } catch {
        errText = '[unserializable error]'
      }
      tail = ` {"logError":${JSON.stringify(errText)}}`
    }
  }
  return `${timestamp(date)} ${level.toUpperCase().padEnd(5)} [${safeScope}] ${text}${tail}\n`
}

// ---------------------------------------------------------------------------
// The files
// ---------------------------------------------------------------------------

export const DEFAULT_RETENTION_DAYS = 7
export const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024
export const DEFAULT_MAX_TOTAL_BYTES = 100 * 1024 * 1024
export const DEFAULT_MAX_DIR_BYTES = 100 * 1024 * 1024
export const DEFAULT_MAX_FILES = 20

export interface RollingLogOptions {
  dir: string
  /** The start of every file's name, e.g. `opengit` or `opengit.work` for a profile. */
  prefix: string
  /** How many calendar days of files are kept, today's among them. */
  retentionDays?: number
  /** A file that reaches this size is followed by a new part for the same day. */
  maxFileBytes?: number
  /** All the files of this prefix together; the oldest go first past it. */
  maxTotalBytes?: number
  /** All log files in the directory together (across profiles); the oldest unprotected go first past it. */
  maxDirBytes?: number
  /** Maximum number of log files kept for this prefix; the oldest go first past it. */
  maxFiles?: number
  /** How long lines wait in memory before they are written. */
  flushMs?: number
  now?: () => Date
}

const FILE = /^(.+)-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.log$/

/** The name of a log file: `opengit-2026-11-29.log`, and `opengit-2026-11-29.2.log` for its second part. */
export function logFileName(prefix: string, day: string, part: number): string {
  return part === 0 ? `${prefix}-${day}.log` : `${prefix}-${day}.${part}.log`
}

/** The file names under `dir` to remove: those of days before the last `retentionDays`, this prefix's oldest past `maxTotalBytes` / `maxFiles`, and oldest unprotected across profiles past `maxDirBytes`. */
export function filesToPrune(
  files: readonly { name: string; size: number }[],
  options: { prefix: string; today: Date; retentionDays: number; maxTotalBytes: number; maxDirBytes?: number; maxFiles?: number; keep?: string },
): string[] {
  const first = new Date(options.today.getFullYear(), options.today.getMonth(), options.today.getDate() - (options.retentionDays - 1))
  const oldestKept = dayOf(first)
  const doomed = new Set<string>()
  const remaining: { name: string; size: number; prefix: string; day: string; part: number }[] = []
  const ours: { name: string; size: number; day: string; part: number }[] = []
  for (const file of files) {
    const match = FILE.exec(file.name)
    if (!match) continue
    const [, prefix, day, part] = match
    // Any profile's file: past its week, it goes, whichever copy of the app notices.
    if (day < oldestKept) {
      doomed.add(file.name)
      continue
    }
    const entry = { ...file, prefix, day, part: Number(part ?? 0) }
    remaining.push(entry)
    if (prefix === options.prefix) ours.push(entry)
  }
  ours.sort((a, b) => (a.day === b.day ? a.part - b.part : a.day < b.day ? -1 : 1))
  let total = ours.reduce((sum, file) => sum + file.size, 0)
  let keptCount = ours.length
  for (const file of ours) {
    if (total <= options.maxTotalBytes && (options.maxFiles === undefined || keptCount <= options.maxFiles)) break
    if (file.name === options.keep) continue
    doomed.add(file.name)
    total -= file.size
    keptCount--
  }
  if (options.maxDirBytes !== undefined) {
    const protectedFiles = new Set<string>()
    if (options.keep) protectedFiles.add(options.keep)
    const todayStr = dayOf(options.today)
    const latestOtherByPrefix = new Map<string, { name: string; part: number }>()
    for (const file of remaining) {
      if (file.prefix === options.prefix || file.day !== todayStr) continue
      const current = latestOtherByPrefix.get(file.prefix)
      if (!current || file.part > current.part) {
        latestOtherByPrefix.set(file.prefix, { name: file.name, part: file.part })
      }
    }
    for (const entry of latestOtherByPrefix.values()) protectedFiles.add(entry.name)

    const survivors = remaining
      .filter((file) => !doomed.has(file.name))
      .sort((a, b) => (a.day !== b.day ? (a.day < b.day ? -1 : 1) : a.part !== b.part ? a.part - b.part : a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    let dirTotal = survivors.reduce((sum, file) => sum + file.size, 0)
    for (const file of survivors) {
      if (dirTotal <= options.maxDirBytes) break
      if (protectedFiles.has(file.name)) continue
      doomed.add(file.name)
      dirTotal -= file.size
    }
  }
  return [...doomed]
}

export class RollingLog {
  readonly dir: string
  readonly prefix: string
  private readonly retentionDays: number
  private readonly maxFileBytes: number
  private readonly maxTotalBytes: number
  private readonly maxDirBytes: number
  private readonly maxFiles: number
  private readonly flushMs: number
  private readonly now: () => Date
  private fd: number | null = null
  private day = ''
  private part = 0
  private size = 0
  private pending: string[] = []
  private timer: NodeJS.Timeout | null = null
  private broken = false

  constructor(options: RollingLogOptions) {
    this.dir = options.dir
    this.prefix = options.prefix
    this.retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
    this.maxDirBytes = options.maxDirBytes ?? Math.max(this.maxTotalBytes, DEFAULT_MAX_DIR_BYTES)
    this.maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES
    this.flushMs = options.flushMs ?? 200
    this.now = options.now ?? (() => new Date())
  }

  /** The file being written to now, or the one that would be. */
  get currentFile(): string {
    return path.join(this.dir, logFileName(this.prefix, this.day || dayOf(this.now()), this.part))
  }

  write(line: string): void {
    if (this.broken) return
    this.pending.push(line)
    if (!this.timer) {
      this.timer = setTimeout(() => this.flushSync(), this.flushMs)
      this.timer.unref?.()
    }
  }

  /** Write what waits in memory, now. */
  flushSync(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.pending.length === 0 || this.broken) return
    const data = this.pending.join('')
    this.pending = []
    try {
      const bytes = Buffer.byteLength(data)
      const opened = this.ensureFile(bytes)
      if (this.fd === null) return
      writeSync(this.fd, data)
      this.size += bytes
      if (opened) this.prune()
    } catch (error) {
      // A log that cannot be written is not worth breaking the app for; say so once where someone may see it.
      this.broken = true
      process.stderr.write(`opengit: the diagnostic log in ${this.dir} cannot be written: ${String(error)}\n`)
    }
  }

  close(): void {
    this.flushSync()
    if (this.fd !== null) closeSync(this.fd)
    this.fd = null
  }

  /** Remove the files past their week, and past the size allowed. */
  prune(): void {
    try {
      const files = readdirSync(this.dir).flatMap((name) => {
        try {
          return [{ name, size: statSync(path.join(this.dir, name)).size }]
        } catch {
          return []
        }
      })
      const keep = this.day ? logFileName(this.prefix, this.day, this.part) : undefined
      for (const name of filesToPrune(files, {
        prefix: this.prefix,
        today: this.now(),
        retentionDays: this.retentionDays,
        maxTotalBytes: this.maxTotalBytes,
        maxDirBytes: this.maxDirBytes,
        maxFiles: this.maxFiles,
        keep,
      })) {
        try {
          unlinkSync(path.join(this.dir, name))
        } catch {
          /* Removed by another copy, or held open on Windows: next time. */
        }
      }
    } catch {
      /* No folder yet. */
    }
  }

  /** Open the file for today, a new part of it when this one is full, or the first file of a new day. Returns true if a file was opened/rotated. */
  private ensureFile(incoming: number): boolean {
    const today = dayOf(this.now())
    if (this.fd !== null && today === this.day && this.size + incoming <= this.maxFileBytes) return false
    if (this.fd !== null) closeSync(this.fd)
    this.fd = null
    mkdirSync(this.dir, { recursive: true })
    if (today !== this.day) {
      this.day = today
      this.part = 0
      // Carry on in the last part already written today, e.g. after a restart.
      while (this.sizeOf(this.part + 1) !== null) this.part++
    }
    for (;;) {
      const size = this.sizeOf(this.part) ?? 0
      if (size === 0 || size + incoming <= this.maxFileBytes) {
        this.size = size
        break
      }
      this.part++
    }
    this.fd = openSync(path.join(this.dir, logFileName(this.prefix, this.day, this.part)), 'a')
    return true
  }

  private sizeOf(part: number): number | null {
    try {
      return statSync(path.join(this.dir, logFileName(this.prefix, this.day, part))).size
    } catch {
      return null
    }
  }
}
