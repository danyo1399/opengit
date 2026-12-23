/**
 * Formatting and throttling for per-command git diagnostic log entries.
 *
 * Free of Electron so it can be unit tested directly.
 */
import type { GitCommandRecord } from '@opengit/core/git'
import type { LogLevel } from './logFile'

/** The end of `text`, which is where git says what went wrong after its progress lines. */
export const tail = (text: string, max: number): string =>
  text.length <= max ? text : `…[${text.length - max} chars before]${text.slice(-max)}`

/** How a git command is written in a line: its arguments, cut short when it names a great many paths. */
export function gitCommandLine(args: readonly string[]): string {
  const text = `git ${args.map((arg) => (/[\s"']/.test(arg) || arg === '' ? JSON.stringify(arg) : arg)).join(' ')}`
  return text.length <= 600 ? text : `${text.slice(0, 600)}…[+${args.length} args in all]`
}

const GLOBAL_OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env'])
const HIGH_FREQUENCY_SUBCOMMANDS = new Set(['rev-parse', 'symbolic-ref', 'status', 'rev-list', 'merge-base'])

/**
 * Whether `args` runs a high-frequency read-only git command whose routine DEBUG
 * line only needs the command and exit code (skipping stdout/stderr/metadata).
 */
export function isHighFrequencyReadOnlyGitCommand(args: readonly string[]): boolean {
  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg === '--' || arg === '--end-of-options') return false
    if (GLOBAL_OPTS_WITH_VALUE.has(arg)) {
      i += 2
      continue
    }
    if (arg.startsWith('-')) {
      i += 1
      continue
    }
    const subcommand = arg
    if (HIGH_FREQUENCY_SUBCOMMANDS.has(subcommand)) return true
    if (subcommand === 'log') {
      for (let j = i + 1; j < args.length; j++) {
        const restArg = args[j]
        if (restArg === '--' || restArg === '--end-of-options') break
        if (restArg === '-g' || restArg === '--walk-reflogs') return true
      }
    }
    return false
  }
  return false
}

export interface FormattedGitCommandLog {
  level: LogLevel
  message: string
  context: Record<string, unknown>
  highFrequency: boolean
}

/** Format one git command record into its log level, message, and context payload. */
export function formatGitCommandLog(record: GitCommandRecord): FormattedGitCommandLog {
  const failed = record.exitCode !== 0 || record.error !== ''
  const level: LogLevel = failed && !record.allowFailure ? 'warn' : 'debug'
  const message = `${gitCommandLine(record.args)}${failed ? ' (failed)' : ''}`
  const highFrequency = isHighFrequencyReadOnlyGitCommand(record.args)
  if (level === 'debug' && highFrequency) {
    return { level, message, context: { exit: record.exitCode }, highFrequency: true }
  }
  const context: Record<string, unknown> = {
    cwd: record.cwd,
    exit: record.exitCode,
    durationMs: record.durationMs,
    stdoutBytes: record.stdoutBytes,
  }
  if (record.signal) context.signal = record.signal
  if (record.inputBytes) context.stdinBytes = record.inputBytes
  // A plain non-zero exit is said by `exit` and stderr; what else went wrong (git not found, a timeout, too much output) is not.
  if (record.error && (record.exitCode === null || !record.error.startsWith('Command failed'))) context.error = record.error
  if (record.stderr.trim()) context.stderr = tail(record.stderr.trim(), failed ? 4000 : 1000)
  if (failed && record.stdoutHead.trim()) context.stdoutHead = record.stdoutHead.trim()
  return { level, message, context, highFrequency }
}

export const DEFAULT_GIT_LOG_WINDOW_MS = 30_000
export const DEFAULT_GIT_LOG_MAX_KEYS = 1000

export interface GitLogThrottlerOptions {
  emit: (level: LogLevel, message: string, context: Record<string, unknown>) => void
  /** Deduplication window in milliseconds. */
  windowMs?: number
  /** Maximum distinct command keys tracked simultaneously. */
  maxKeys?: number
  /** Background sweep interval in milliseconds; pass 0 to disable the timer. */
  sweepIntervalMs?: number
  now?: () => number
}

interface ThrottleEntry {
  windowStartMs: number
  lastSeenMs: number
  suppressed: number
  message: string
  summaryContext: Record<string, unknown>
}

/**
 * Deduplicates repeated DEBUG git command lines within a rolling window,
 * emitting a periodic summary ("N identical calls in last Ms"). WARN/ERROR
 * entries always bypass throttling and emit immediately with full context.
 */
export class GitLogThrottler {
  private readonly emit: (level: LogLevel, message: string, context: Record<string, unknown>) => void
  private readonly windowMs: number
  private readonly maxKeys: number
  private readonly sweepIntervalMs: number
  private readonly now: () => number
  private readonly entries = new Map<string, ThrottleEntry>()
  private timer: NodeJS.Timeout | null = null

  constructor(options: GitLogThrottlerOptions) {
    this.emit = options.emit
    this.windowMs = options.windowMs ?? DEFAULT_GIT_LOG_WINDOW_MS
    this.maxKeys = options.maxKeys ?? DEFAULT_GIT_LOG_MAX_KEYS
    this.sweepIntervalMs = options.sweepIntervalMs ?? Math.min(this.windowMs, 5_000)
    this.now = options.now ?? (() => Date.now())
  }

  log(record: GitCommandRecord): void {
    const formatted = formatGitCommandLog(record)
    if (formatted.level !== 'debug') {
      this.emit(formatted.level, formatted.message, formatted.context)
      return
    }
    const key = formatted.highFrequency
      ? `hf\0${formatted.message}\0${record.exitCode ?? 'null'}`
      : `std\0${record.cwd}\0${formatted.message}\0${record.exitCode ?? 'null'}`
    const summaryContext: Record<string, unknown> = formatted.highFrequency
      ? { exit: record.exitCode }
      : { cwd: record.cwd, exit: record.exitCode }

    const t = this.now()
    const entry = this.entries.get(key)
    if (!entry) {
      this.emit('debug', formatted.message, formatted.context)
      this.entries.set(key, {
        windowStartMs: t,
        lastSeenMs: t,
        suppressed: 0,
        message: formatted.message,
        summaryContext,
      })
      if (this.entries.size > this.maxKeys) {
        const oldestKey = this.entries.keys().next().value
        if (oldestKey !== undefined) {
          const oldest = this.entries.get(oldestKey)!
          this.entries.delete(oldestKey)
          if (oldest.suppressed > 0) {
            this.emitSummary(oldest, oldest.suppressed, Math.max(1000, oldest.lastSeenMs - oldest.windowStartMs))
          }
        }
      }
      this.ensureTimer()
      return
    }

    if (t - entry.windowStartMs < this.windowMs) {
      entry.suppressed++
      entry.lastSeenMs = t
      return
    }

    if (entry.suppressed > 0) {
      if (t - entry.lastSeenMs < this.windowMs) {
        this.emitSummary(entry, entry.suppressed + 1, t - entry.windowStartMs)
        entry.windowStartMs = t
        entry.lastSeenMs = t
        entry.suppressed = 0
      } else {
        this.emitSummary(entry, entry.suppressed, Math.max(1000, entry.lastSeenMs - entry.windowStartMs))
        this.emit('debug', formatted.message, formatted.context)
        entry.windowStartMs = t
        entry.lastSeenMs = t
        entry.suppressed = 0
      }
    } else {
      this.emit('debug', formatted.message, formatted.context)
      entry.windowStartMs = t
      entry.lastSeenMs = t
      entry.suppressed = 0
    }
  }

  sweep(): void {
    const t = this.now()
    for (const [key, entry] of this.entries) {
      if (t - entry.windowStartMs < this.windowMs) continue
      if (entry.suppressed > 0) {
        this.emitSummary(entry, entry.suppressed, t - entry.windowStartMs)
        if (t - entry.lastSeenMs < this.windowMs) {
          entry.windowStartMs = t
          entry.suppressed = 0
        } else {
          this.entries.delete(key)
        }
      } else {
        this.entries.delete(key)
      }
    }
    if (this.entries.size === 0) this.clearTimer()
  }

  flushAll(): void {
    const t = this.now()
    for (const entry of this.entries.values()) {
      if (entry.suppressed > 0) {
        this.emitSummary(entry, entry.suppressed, t - entry.windowStartMs)
      }
    }
    this.entries.clear()
    this.clearTimer()
  }

  dispose(): void {
    this.flushAll()
  }

  private emitSummary(entry: ThrottleEntry, count: number, elapsedMs: number): void {
    const elapsedSec = Math.max(1, Math.round(elapsedMs / 1000))
    this.emit('debug', `${entry.message} (${count} identical ${count === 1 ? 'call' : 'calls'} in last ${elapsedSec}s)`, entry.summaryContext)
  }

  private ensureTimer(): void {
    if (this.timer || this.sweepIntervalMs <= 0) return
    this.timer = setInterval(() => this.sweep(), this.sweepIntervalMs)
    this.timer.unref?.()
  }

  private clearTimer(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }
}
