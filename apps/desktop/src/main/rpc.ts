import { BrowserWindow, ipcMain } from 'electron'
import { METHOD_LABELS, MUTATING_METHODS } from '../shared/api'
import { describeCall } from '../shared/activity'
import { isExtendedActivityLog, recordActivity } from './activity'
import type { OpenGitApi } from '../shared/api'
import { serializeError, type IpcResult } from '../shared/ipc'
import type { AppEvents } from '../shared/types'
import { logger, shouldLog, writeLog, type LogLevel } from './log'
import { shapeOf } from './logFile'

const log = logger('rpc')

/** Calls not logged: keystrokes in a terminal (which may be a password) and its every resize. */
const UNLOGGED_METHODS: ReadonlySet<string> = new Set(['terminal.write', 'terminal.resize'])

/** Events not logged, for there being a great many of them, or their being logged elsewhere. */
const UNLOGGED_EVENTS: ReadonlySet<string> = new Set(['terminal:data', 'git:progress', 'activity:entry', 'chat:event', 'chat:sessions'])

/** A call that takes longer than this is logged as slow. */
const SLOW_MS = 5000

interface Resolved {
  target: Record<string, unknown>
  fn: (...fnArgs: unknown[]) => unknown
}

function resolveMethod(api: OpenGitApi, method: string): Resolved | undefined {
  const dot = method.indexOf('.')
  if (dot < 0) return undefined
  const domain = method.slice(0, dot)
  const name = method.slice(dot + 1)
  const target = (api as unknown as Record<string, Record<string, unknown>>)[domain]
  if (!target || typeof target[name] !== 'function') return undefined
  return { target, fn: target[name] as (...fnArgs: unknown[]) => unknown }
}

/** The repository a mutating call applies to, used to report busy state. */
function repoKeyOf(method: string, args: unknown[]): string | null {
  if (method === 'repo.clone') return typeof args[1] === 'string' ? args[1] : null
  const first = args[0]
  return typeof first === 'string' && first !== '' ? first : null
}

/**
 * Handle `opengit:invoke` for every window. Results are wrapped so that
 * structured errors survive IPC.
 */
export function registerApi(api: OpenGitApi): void {
  const busy = new Map<string, number>()
  let nextCall = 1

  // Lines of the diagnostic log from the page: its errors, and what it told the user went wrong.
  ipcMain.on('opengit:log', (event, level: unknown, scope: unknown, message: unknown, context: unknown) => {
    const known: LogLevel = level === 'debug' || level === 'info' || level === 'warn' || level === 'error' ? level : 'info'
    writeLog(known, `renderer:${event.sender.id}${typeof scope === 'string' && scope ? `:${scope}` : ''}`, String(message ?? ''), context)
  })

  ipcMain.handle('opengit:invoke', async (_event, method: string, args: unknown[]): Promise<IpcResult<unknown>> => {
    const resolved = resolveMethod(api, method)
    const call = nextCall++
    const logged = !UNLOGGED_METHODS.has(method)
    if (!resolved) {
      log.error(`unknown method ${method}`, { call })
      return { ok: false, error: { name: 'UnknownMethod', message: `Unknown API method: ${method}` } }
    }
    const repoPath = MUTATING_METHODS.has(method) ? repoKeyOf(method, args) : null
    if (repoPath) {
      busy.set(repoPath, (busy.get(repoPath) ?? 0) + 1)
      broadcast('op:busy', { repoPath, busy: true, label: METHOD_LABELS[method] ?? 'Working' })
    }
    const started = Date.now()
    const repoKey = method.startsWith('git.') ? repoKeyOf(method, args) : null
    const shown = describeCall(method, args, isExtendedActivityLog())
    if (logged && shouldLog('debug')) log.debug(`→ #${call} ${method}`, { args })
    try {
      const value = await resolved.fn.apply(resolved.target, args)
      if (shown) recordActivity({ ...shown, repoPath: repoKey, at: started, durationMs: Date.now() - started, ok: true, error: '' })
      if (logged) {
        const durationMs = Date.now() - started
        if (durationMs >= SLOW_MS) log.info(`← #${call} ${method} ok (slow)`, { durationMs, result: shapeOf(value) })
        else log.debug(`← #${call} ${method} ok`, { durationMs, result: shapeOf(value) })
      }
      return { ok: true, value }
    } catch (error) {
      const failure = serializeError(error)
      if (shown) recordActivity({ ...shown, repoPath: repoKey, at: started, durationMs: Date.now() - started, ok: false, error: failure.message })
      // The arguments again, so that the failure can be understood from its own line.
      log.warn(`← #${call} ${method} failed: ${failure.message.split('\n')[0]}`, { durationMs: Date.now() - started, args: logged ? args : undefined, error })
      return { ok: false, error: failure }
    } finally {
      if (repoPath) {
        const remaining = (busy.get(repoPath) ?? 1) - 1
        if (remaining <= 0) {
          busy.delete(repoPath)
          broadcast('op:busy', { repoPath, busy: false, label: '' })
        } else {
          busy.set(repoPath, remaining)
        }
      }
    }
  })
}

/** Send an event to every open window. */
export function broadcast<K extends keyof AppEvents>(event: K, payload: AppEvents[K]): void {
  if (!UNLOGGED_EVENTS.has(event)) log.debug(`event ${event}`, payload)
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('opengit:event', event, payload)
  }
}
