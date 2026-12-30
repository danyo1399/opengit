import { AsyncLocalStorage } from 'node:async_hooks'
import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import { METHOD_LABELS, MUTATING_METHODS } from '../shared/api'
import { describeCall, describeCallError, type ActivityScope } from '../shared/activity'
import { sanitizeExternalUrlForLog } from '../shared/externalLinks'
import { isExtendedActivityLog, recordActivity, recordActivityError } from './activity'
import type { OpenGitApi } from '../shared/api'
import { serializeError, type IpcError, type IpcResult } from '../shared/ipc'
import type { AppEvents } from '../shared/types'
import { logger, shouldLog, writeLog, type LogLevel } from './log'
import { shapeOf } from './logFile'

const log = logger('rpc')

/** Calls not logged: keystrokes in a terminal (which may be a password), its every resize, clipboard text, and write-only secret mutations. */
const UNLOGGED_METHODS: ReadonlySet<string> = new Set([
  'terminal.write',
  'terminal.resize',
  'bots.writeCliTerminal',
  'bots.resizeCliTerminal',
  'app.readClipboardText',
  'app.writeClipboardText',
  'app.replaceMisspelling',
  'app.addWordToDictionary',
  'app.editCommand',
  'app.reportBotsWindowState',
  'secrets.set',
  'secrets.replaceValue',
])

/** Events not logged, for there being a great many of them, or their being logged elsewhere. */
const UNLOGGED_EVENTS: ReadonlySet<string> = new Set(['terminal:data', 'bots:cli-terminal-data', 'bots:cli-terminal-state', 'git:progress', 'git:checkouts', 'activity:entry', 'chat:event', 'chat:sessions', 'chat:defaultModel', 'bots:event', 'bots:list', 'bots:attachments', 'bots:knowledge', 'bots:pins', 'bots:routines', 'bots:routine-failed', 'bots:tasks', 'events:batch', 'jobs:changed', 'workflows:changed', 'workflow:host-action', 'context-menu:editable'])

const senderStorage = new AsyncLocalStorage<WebContents>()

/** The WebContents that invoked the currently executing IPC method, if any. */
export function currentSender(): WebContents | null {
  return senderStorage.getStore() ?? null
}

/** The live BrowserWindow that invoked the currently executing IPC method, if any. */
export function senderWindow(): BrowserWindow | null {
  const sender = currentSender()
  if (!sender || sender.isDestroyed()) return null
  const win = BrowserWindow.fromWebContents(sender)
  return win && !win.isDestroyed() ? win : null
}

/** A call that takes longer than this is logged as slow. */
const SLOW_MS = 5000

/** Sanitize sensitive IPC arguments before writing them to diagnostic debug/warn logs. */
export function sanitizeRpcArgs(method: string, args: readonly unknown[]): unknown[] {
  if (method === 'app.openExternal') {
    return [sanitizeExternalUrlForLog(args[0])]
  }
  return [...args]
}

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

/** The repository path to file an activity entry under, when the entry belongs to a repository. */
function activityRepoPath(method: string, args: unknown[], scope: ActivityScope): string | null {
  if (scope !== 'repository') return null
  if (
    method.startsWith('git.') ||
    method === 'repo.watch' ||
    method === 'repo.unwatch' ||
    method.startsWith('chat.') ||
    method.startsWith('liveServer.') ||
    method === 'terminal.open'
  ) {
    const first = args[0]
    return typeof first === 'string' && first !== '' ? first : null
  }
  return null
}

/** Format a failed IPC error with stderr and hint when they add context beyond the message. */
function formatFailureError(failure: IpcError): string {
  const base = (failure.message || failure.name).trim()
  const details = failure.details && typeof failure.details === 'object' ? (failure.details as { stderr?: unknown; hint?: unknown }) : null
  const parts = [base]
  if (details && typeof details.stderr === 'string') {
    const stderr = details.stderr.trim()
    if (stderr && !base.includes(stderr)) parts.push(stderr)
  }
  if (details && typeof details.hint === 'string') {
    const hint = details.hint.trim()
    if (hint && !base.includes(hint)) parts.push(hint)
  }
  return parts.join('\n')
}

/**
 * Handle `opengit:invoke` for every window. Results are wrapped so that
 * structured errors survive IPC.
 */
export function registerApi(api: OpenGitApi, options: { onRepoMutated?: (repoPath: string) => void } = {}): void {
  const busy = new Map<string, number>()
  let nextCall = 1

  // Lines of the diagnostic log from the page: its errors, and what it told the user went wrong.
  ipcMain.on('opengit:log', (event, level: unknown, scope: unknown, message: unknown, context: unknown) => {
    const known: LogLevel = level === 'debug' || level === 'info' || level === 'warn' || level === 'error' ? level : 'info'
    const scopeName = typeof scope === 'string' ? scope : ''
    const text = String(message ?? '')
    writeLog(known, `renderer:${event.sender.id}${scopeName ? `:${scopeName}` : ''}`, text, context)
    if (known === 'error' && (scopeName === 'page' || scopeName === 'react' || scopeName === 'activity')) {
      const ctx = context && typeof context === 'object' ? (context as { label?: unknown; repoPath?: unknown; detail?: unknown }) : null
      const repoPath = typeof ctx?.repoPath === 'string' && ctx.repoPath ? ctx.repoPath : null
      const label =
        scopeName === 'react'
          ? 'UI render error'
          : scopeName === 'page'
            ? 'Renderer error'
            : typeof ctx?.label === 'string' && ctx.label
              ? ctx.label
              : 'Error'
      const detail = typeof ctx?.detail === 'string' ? ctx.detail : ''
      recordActivityError({
        scope: repoPath ? 'repository' : 'application',
        repoPath,
        label,
        detail,
        error: text,
      })
    }
  })

  ipcMain.handle('opengit:invoke', async (event, method: string, args: unknown[]): Promise<IpcResult<unknown>> => {
    const resolved = resolveMethod(api, method)
    const call = nextCall++
    const logged = !UNLOGGED_METHODS.has(method)
    if (!resolved) {
      log.error(`unknown method ${method}`, { call })
      recordActivityError({ scope: 'application', label: 'API error', detail: method, error: `Unknown API method: ${method}` })
      return { ok: false, error: { name: 'UnknownMethod', message: `Unknown API method: ${method}` } }
    }
    const repoPath = MUTATING_METHODS.has(method) ? repoKeyOf(method, args) : null
    if (repoPath) {
      busy.set(repoPath, (busy.get(repoPath) ?? 0) + 1)
      broadcast('op:busy', { repoPath, busy: true, label: METHOD_LABELS[method] ?? 'Working' })
    }
    const started = Date.now()
    const shown = describeCall(method, args, isExtendedActivityLog())
    if (logged && shouldLog('debug')) log.debug(`→ #${call} ${method}`, { args: sanitizeRpcArgs(method, args) })
    try {
      const value = await senderStorage.run(event.sender, () => resolved.fn.apply(resolved.target, args))
      const updaterReturnedError =
        (method === 'app.checkForUpdates' || method === 'app.downloadUpdate') &&
        Boolean(value && typeof value === 'object' && (value as { status?: unknown }).status === 'error')
      if (shown && !updaterReturnedError) {
        const entryRepo = activityRepoPath(method, args, shown.scope)
        recordActivity({ ...shown, scope: entryRepo ? shown.scope : 'application', repoPath: entryRepo, at: started, durationMs: Date.now() - started, ok: true, error: '' })
      }
      if (logged) {
        const durationMs = Date.now() - started
        if (durationMs >= SLOW_MS) log.info(`← #${call} ${method} ok (slow)`, { durationMs, result: shapeOf(value) })
        else log.debug(`← #${call} ${method} ok`, { durationMs, result: shapeOf(value) })
      }
      return { ok: true, value }
    } catch (error) {
      const failure = serializeError(error)
      const described = shown ?? describeCallError(method, args)
      const entryRepo = activityRepoPath(method, args, described.scope)
      recordActivity({
        ...described,
        scope: entryRepo ? described.scope : 'application',
        repoPath: entryRepo,
        at: started,
        durationMs: Date.now() - started,
        ok: false,
        error: formatFailureError(failure),
      })
      // The arguments again, so that the failure can be understood from its own line.
      log.warn(`← #${call} ${method} failed: ${failure.message.split('\n')[0]}`, {
        durationMs: Date.now() - started,
        args: logged ? sanitizeRpcArgs(method, args) : undefined,
        error,
      })
      return { ok: false, error: failure }
    } finally {
      if (repoPath) {
        options.onRepoMutated?.(repoPath)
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

/** Send an event to one specific window. Returns false if the window is missing or destroyed. */
export function sendToWindow<K extends keyof AppEvents>(
  win: BrowserWindow | null | undefined,
  event: K,
  payload: AppEvents[K],
): boolean {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false
  if (!UNLOGGED_EVENTS.has(event)) log.debug(`event ${event} -> window:${win.webContents.id}`, payload)
  win.webContents.send('opengit:event', event, payload)
  return true
}

/** Send an event to every open window. */
export function broadcast<K extends keyof AppEvents>(event: K, payload: AppEvents[K]): void {
  if (!UNLOGGED_EVENTS.has(event)) log.debug(`event ${event}`, payload)
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('opengit:event', event, payload)
  }
}
