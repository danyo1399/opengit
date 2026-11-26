/**
 * Lines of the diagnostic log on disk, from the page: what it caught going
 * wrong and what it told the user had failed. The main process writes them,
 * with its own, to the log files (see `src/main/log.ts`).
 */
type Level = 'debug' | 'info' | 'warn' | 'error'

/** An error as plain data, since what crosses to the main process is copied, and an Error's own fields would be lost. */
export function plainError(error: unknown): unknown {
  if (error instanceof Error) {
    // An ApiError's `kind` and `details` (a GitError's command and output) are what tell the cause.
    const { kind, details } = error as Error & { kind?: unknown; details?: unknown }
    return { name: error.name, kind, message: error.message, details, stack: error.stack, cause: error.cause === undefined ? undefined : plainError(error.cause) }
  }
  return error
}

/** A context that can be copied to the main process: errors spelt out, the rest as JSON has it. */
function plain(context: unknown): unknown {
  if (context === undefined) return undefined
  if (context instanceof Error) return plainError(context)
  try {
    return JSON.parse(JSON.stringify(context, (_key, value: unknown) => (value instanceof Error ? plainError(value) : value)))
  } catch {
    return String(context)
  }
}

function write(level: Level, scope: string, message: string, context?: unknown): void {
  try {
    (globalThis as { opengit?: Partial<Window['opengit']> }).opengit?.log?.(level, scope, message, plain(context))
  } catch {
    // The log is a help, never a reason for something else to fail.
  }
}

export const log = {
  debug: (scope: string, message: string, context?: unknown) => write('debug', scope, message, context),
  info: (scope: string, message: string, context?: unknown) => write('info', scope, message, context),
  warn: (scope: string, message: string, context?: unknown) => write('warn', scope, message, context),
  error: (scope: string, message: string, context?: unknown) => write('error', scope, message, context),
}

/** Log every error nothing in the page caught, and every rejected promise nothing handled. */
export function installErrorLogging(): void {
  window.addEventListener('error', (event) => {
    log.error('page', `uncaught error: ${event.message}`, { source: event.filename, line: event.lineno, column: event.colno, error: plainError(event.error) })
  })
  window.addEventListener('unhandledrejection', (event) => {
    const reason: unknown = event.reason
    log.error('page', `unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`, { reason: plainError(reason) })
  })
}
