/**
 * The diagnostic log: what the app did and what went wrong, written to files
 * that a person, or an agent, reads to find the cause of a bug. Every call
 * the interface makes of the main process, every git command, every request
 * over the network, the renderer's errors and the app's own crashes are
 * written there, with their timings, arguments and git's own output.
 *
 * The files are in `<base data folder>/logs` (macOS: `~/Library/Application
 * Support/opengit/logs`), one a day: `opengit-YYYY-MM-DD.log` for the default
 * profile and `opengit.<profile>-YYYY-MM-DD.log` for another, a part `.1`,
 * `.2`… when one grows past 20 MB. Seven days are kept. `OPENGIT_LOG_LEVEL`
 * (debug, info, warn, error) sets how much is written; debug, everything, by default.
 *
 * Unlike the activity log, which is for the user and lives in memory, this is
 * for diagnosis and lives on disk. Credentials are taken out of every line.
 */
import { app, type WebContents } from 'electron'
import os from 'node:os'
import path from 'node:path'
import { onGitCommand, type GitCommandRecord } from '@opengit/core/git'
import { formatLine, levelRank, parseLogLevel, RollingLog, type LogLevel } from './logFile'
import { recordActivityError } from './activity'
import { appVersion } from './version'

export type { LogLevel }

export interface Logger {
  debug(message: string, context?: unknown): void
  info(message: string, context?: unknown): void
  warn(message: string, context?: unknown): void
  error(message: string, context?: unknown): void
}

let file: RollingLog | null = null
/** Lines logged before the file is known: written to it as soon as it is. */
const early: string[] = []
const threshold: LogLevel = parseLogLevel(process.env.OPENGIT_LOG_LEVEL, 'debug')
/** Also written to the terminal the app was started from, for `pnpm dev`. */
const echo = process.env.OPENGIT_LOG_STDERR === '1'

export function shouldLog(level: LogLevel): boolean {
  return levelRank(level) >= levelRank(threshold)
}

export function writeLog(level: LogLevel, scope: string, message: string, context?: unknown): void {
  if (!shouldLog(level)) return
  let line: string
  try {
    line = formatLine(new Date(), level, scope, message, context)
  } catch {
    return
  }
  if (echo) process.stderr.write(line)
  if (file) file.write(line)
  else if (early.length < 5000) early.push(line)
}

/** A logger whose lines all name `scope`, e.g. `git` or `rpc`. */
export function logger(scope: string): Logger {
  return {
    debug: (message, context) => writeLog('debug', scope, message, context),
    info: (message, context) => writeLog('info', scope, message, context),
    warn: (message, context) => writeLog('warn', scope, message, context),
    error: (message, context) => writeLog('error', scope, message, context),
  }
}

const log = logger('app')

/** Write every line waiting in memory, e.g. before the process ends. */
export function flushLogs(): void {
  file?.flushSync()
}

/** The folder the log files are in, once logging has started. */
export function logsDir(): string {
  return file?.dir ?? ''
}

/** The file being written to now. */
export function currentLogFile(): string {
  return file?.currentFile ?? ''
}

/**
 * Start writing to disk, in `dir`, under the profile's name. What was logged
 * before is written first. Called once the profile is known.
 */
export function startLogging(options: { dir: string; profileId: string; isDefaultProfile: boolean }): void {
  if (file) return
  const prefix = options.isDefaultProfile ? 'opengit' : `opengit.${options.profileId}`
  file = new RollingLog({ dir: options.dir, prefix })
  for (const line of early.splice(0)) file.write(line)
  file.prune()
  log.info('session started', {
    pid: process.pid,
    version: appVersion(),
    packaged: app.isPackaged,
    profile: options.profileId,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: `${process.platform} ${os.release()} ${process.arch}`,
    locale: app.getLocale?.() ?? '',
    userData: app.getPath('userData'),
    logFile: file.currentFile,
    level: threshold,
    argv: process.argv,
    cwd: process.cwd(),
    shell: process.env.SHELL ?? '',
    memoryMB: Math.round(os.totalmem() / 1024 / 1024),
  })
  file.flushSync()
}

/** Where a page's console message stands among the levels; Electron passes a name in newer versions and a number in older ones. */
function consoleLevel(level: unknown): LogLevel {
  if (level === 'error' || level === 3) return 'error'
  if (level === 'warning' || level === 2) return 'warn'
  if (level === 'info' || level === 1) return 'info'
  return 'debug'
}

/** Log what a window's page says on its console, and what becomes of the page itself. */
function watchWebContents(contents: WebContents): void {
  const scope = logger(`window:${contents.id}`)
  scope.debug('web contents created', { type: contents.getType() })
  contents.on('console-message', (event) => {
    const details = event as unknown as { level?: unknown; message?: string; lineNumber?: number; sourceId?: string }
    const level = consoleLevel(details.level)
    // The page's own debug chatter is left out; warnings and errors are what explain a bug.
    if (level === 'debug' || level === 'info') return
    writeLog(level, `console:${contents.id}`, details.message ?? '', { source: details.sourceId, line: details.lineNumber })
  })
  contents.on('did-start-loading', () => scope.debug('page loading', { url: contents.getURL() }))
  contents.on('did-finish-load', () => scope.info('page loaded', { url: contents.getURL() }))
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    scope.error('page failed to load', { errorCode, errorDescription, url: validatedURL, isMainFrame })
    if (isMainFrame) {
      recordActivityError({ label: 'Page failed to load', detail: validatedURL, error: `${errorDescription} (${errorCode})` })
    }
  })
  contents.on('preload-error', (_event, preloadPath, error) => {
    scope.error('preload script failed', { preloadPath, error })
    recordActivityError({ label: 'Preload error', detail: preloadPath, error })
  })
  contents.on('render-process-gone', (_event, details) => {
    scope.error('renderer process gone', details)
    recordActivityError({ label: 'Renderer process exited', error: `${details.reason} (exit ${details.exitCode})` })
  })
  contents.on('unresponsive', () => scope.warn('page unresponsive'))
  contents.on('responsive', () => scope.info('page responsive again'))
  contents.on('destroyed', () => scope.debug('web contents destroyed'))
}

/**
 * Log what can go wrong with the process itself: an exception nothing caught,
 * a promise rejected with nothing to handle it, a child or renderer process
 * that died, and the steps of quitting. Also copies the main process's own
 * console warnings and errors (libraries write there) to the log.
 */
export function installProcessLogging(): void {
  // A monitor: logged, and the exception goes on to whatever handles it as before.
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    writeLog('error', 'process', `uncaught exception (${origin})`, { error })
    recordActivityError({ label: `Uncaught exception (${origin})`, error })
    flushLogs()
  })
  process.on('unhandledRejection', (reason) => {
    writeLog('error', 'process', 'unhandled promise rejection', { reason })
    recordActivityError({ label: 'Unhandled promise rejection', error: reason })
  })
  process.on('warning', (warning) => writeLog('warn', 'process', `node warning: ${warning.name}`, { warning }))
  process.on('exit', (code) => {
    writeLog('info', 'process', 'exit', { code })
    flushLogs()
  })

  for (const method of ['warn', 'error'] as const) {
    const original = console[method].bind(console)
    console[method] = (...args: unknown[]) => {
      original(...args)
      const [first, ...rest] = args
      writeLog(method, 'console', typeof first === 'string' ? first : String(first), rest.length > 0 ? { args: rest } : undefined)
    }
  }

  app.on('web-contents-created', (_event, contents) => watchWebContents(contents))
  app.on('child-process-gone', (_event, details) => {
    writeLog(details.reason === 'clean-exit' ? 'info' : 'error', 'process', 'child process gone', details)
    if (details.reason !== 'clean-exit') {
      recordActivityError({ label: 'Child process exited', detail: details.type, error: `${details.reason} (exit ${details.exitCode})` })
    }
  })
  app.on('ready', () => log.info('app ready'))
  app.on('second-instance', (_event, argv) => log.info('second instance started; handed over to this one', { argv }))
  app.on('open-url', (_event, url) => log.info('asked to open a link', { url }))
  app.on('browser-window-focus', (_event, window) => log.debug('window focused', { id: window.id }))
  app.on('before-quit', () => log.info('quitting'))
  app.on('will-quit', () => {
    log.info('will quit')
    flushLogs()
  })
  app.on('window-all-closed', () => log.info('all windows closed'))
  app.on('quit', (_event, exitCode) => {
    log.info('quit', { exitCode })
    flushLogs()
  })
}

/**
 * Log every request the main process makes over the network: its method and
 * address (credentials taken out), its status, how long it took, and the
 * start of the answer when it was an error. All of GitHub, Bitbucket, Trello
 * and the AI provider go through `fetch`.
 */
export function installFetchLogging(): void {
  const original = globalThis.fetch
  if (!original || (original as { logged?: boolean }).logged) return
  const net = logger('http')
  let next = 1
  const logged = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const id = next++
    const started = Date.now()
    const request = input instanceof Request ? input : null
    const url = request ? request.url : String(input)
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
    net.debug(`→ #${id} ${method} ${url}`, { bodyBytes: typeof init?.body === 'string' ? init.body.length : undefined })
    try {
      const response = await original(input, init)
      const durationMs = Date.now() - started
      const context: Record<string, unknown> = {
        status: response.status,
        durationMs,
        contentType: response.headers.get('content-type') ?? '',
        rateLimitRemaining: response.headers.get('x-ratelimit-remaining') ?? undefined,
        requestId: response.headers.get('x-github-request-id') ?? response.headers.get('x-request-id') ?? undefined,
      }
      if (!response.ok) {
        // A copy is read, so that the caller still has the answer to read.
        context.body = await response
          .clone()
          .text()
          .then((text) => text.slice(0, 2000))
          .catch((error: unknown) => `[unreadable: ${String(error)}]`)
        net.warn(`← #${id} ${method} ${url} ${response.status}`, context)
      } else {
        net.debug(`← #${id} ${method} ${url} ${response.status}`, context)
      }
      return response
    } catch (error) {
      net.warn(`✗ #${id} ${method} ${url} failed`, { durationMs: Date.now() - started, error })
      throw error
    }
  }
  ;(logged as { logged?: boolean }).logged = true
  globalThis.fetch = logged as typeof fetch
}

/** The end of `text`, which is where git says what went wrong after its progress lines. */
const tail = (text: string, max: number): string => (text.length <= max ? text : `…[${text.length - max} chars before]${text.slice(-max)}`)

/** How a git command is written in a line: its arguments, cut short when it names a great many paths. */
export function gitCommandLine(args: readonly string[]): string {
  const text = `git ${args.map((arg) => (/[\s"']/.test(arg) || arg === '' ? JSON.stringify(arg) : arg)).join(' ')}`
  return text.length <= 600 ? text : `${text.slice(0, 600)}…[+${args.length} args in all]`
}

/**
 * Log every git command the engine runs: what it ran, where, how it ended and
 * how long it took, with git's stderr. A failure the caller did not expect is
 * a warning, with the start of stdout as well; one it asked to be told of
 * (`allowFailure`, as when probing for a ref) is not.
 */
export function installGitLogging(): void {
  onGitCommand((record: GitCommandRecord) => {
    const failed = record.exitCode !== 0 || record.error !== ''
    const level: LogLevel = failed && !record.allowFailure ? 'warn' : 'debug'
    if (!shouldLog(level)) return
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
    writeLog(level, 'git', `${gitCommandLine(record.args)}${failed ? ' (failed)' : ''}`, context)
  })
}

/**
 * Log one run of another program (gh, glab, az, acli, git credential…) once
 * it has ended: what was run, how it ended, its stderr, and on a failure the
 * start of its stdout unless that may hold a secret (`stdoutSecret`).
 */
export function logProcess(
  scope: string,
  command: string,
  args: readonly string[],
  outcome: { startedAt: number; error: (Error & { code?: unknown; signal?: unknown; killed?: boolean }) | null; stdout?: string; stderr?: string; cwd?: string; stdoutSecret?: boolean },
): void {
  const failed = outcome.error !== null
  const level: LogLevel = failed ? 'warn' : 'debug'
  if (!shouldLog(level)) return
  const stdout = outcome.stdout ?? ''
  const stderr = (outcome.stderr ?? '').trim()
  const context: Record<string, unknown> = { durationMs: Date.now() - outcome.startedAt, stdoutBytes: stdout.length }
  if (outcome.cwd) context.cwd = outcome.cwd
  if (failed) {
    context.exit = outcome.error?.code
    if (outcome.error?.signal) context.signal = outcome.error.signal
    if (outcome.error?.killed) context.killed = true
    context.error = outcome.error?.message
    if (!outcome.stdoutSecret && stdout.trim()) context.stdoutHead = stdout.trim().slice(0, 2000)
  }
  if (stderr) context.stderr = tail(stderr, failed ? 4000 : 1000)
  writeLog(level, scope, `${path.basename(command)} ${gitCommandLine(args).slice(4)}${failed ? ' (failed)' : ''}`, context)
}

/** The folder logs go in: beside the profiles, so that all of them are in one place. */
export function logsFolderUnder(baseDataDir: string): string {
  return path.join(baseDataDir, 'logs')
}
