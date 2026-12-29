/**
 * Centralized main-process external-link opener shared by `appApi.openExternal`
 * and `webContents.setWindowOpenHandler`.
 *
 * Security & launch invariants:
 * - Parses with `new URL`, rejects ASCII control characters (`\r`, `\n`, `\0`, etc.),
 *   restricts strictly to `http:` / `https:`, and hands off canonical `parsed.href`.
 * - Single-launch invariant: native fallbacks ONLY run inside the `catch` block
 *   when Electron `shell.openExternal` rejects — never after it resolves.
 * - Platform strategies:
 *   - `darwin`: primary `shell.openExternal(url, { activate: true })`; on rejection,
 *     fallback to `execFile('/usr/bin/open', [url])` with a bounded timeout.
 *   - `linux`: primary `shell.openExternal(url)`; on rejection, fallback to detached
 *     `spawn('xdg-open', [url], { detached: true, stdio: 'ignore' })` with a bounded
 *     startup check so inherited FDs never hang the main process.
 *   - `win32`: strictly `shell.openExternal(url)` (`ShellExecuteExW`); never invokes
 *     `cmd.exe` (prevents query-string metacharacter injection).
 * - Diagnostics never log query strings, fragments, userinfo, or OAuth/MCP tokens.
 */
import type { OpenExternalOptions } from 'electron'
import { shell } from 'electron'
import { execFile as nodeExecFile, spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import { promises as fs } from 'node:fs'
import {
  parseAllowedExternalUrl,
  sanitizeErrorTextForExternalUrl,
  sanitizeExternalUrlForLog,
} from '../shared/externalLinks'
import { logger, type Logger } from './log'

export type ExternalLinkStrategy = 'test-hook' | 'electron-shell' | 'native-fallback'

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout?: number },
) => Promise<{ stdout: string; stderr: string }>

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { detached: boolean; stdio: 'ignore' },
) => Pick<ChildProcess, 'on' | 'once' | 'removeListener' | 'unref'>

export interface ExternalLinkOpenerDeps {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  shellOpenExternal?: (url: string, options?: OpenExternalOptions) => Promise<void>
  execFile?: ExecFileFn
  spawn?: SpawnFn
  appendFile?: (filePath: string, data: string) => Promise<void>
  log?: Pick<Logger, 'debug' | 'info' | 'warn' | 'error'>
  now?: () => number
  macOpenTimeoutMs?: number
  linuxStartupMs?: number
}

const DEFAULT_MAC_OPEN_TIMEOUT_MS = 10_000
const DEFAULT_LINUX_STARTUP_MS = 250

const defaultExecFile: ExecFileFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    nodeExecFile(file, [...args], { timeout: options.timeout, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) {
        const enriched = error as Error & { stderr?: string; stdout?: string }
        if (stderr && !enriched.stderr) enriched.stderr = stderr
        reject(enriched)
        return
      }
      resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })
    })
  })

const defaultSpawn: SpawnFn = (command, args, options) => nodeSpawn(command, [...args], options)

function formatNativeFailure(cause: unknown): string {
  if (cause && typeof cause === 'object') {
    const err = cause as { stderr?: unknown; code?: unknown; signal?: unknown; message?: unknown }
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : ''
    const code = err.code !== undefined && err.code !== null ? String(err.code) : ''
    const signal = typeof err.signal === 'string' && err.signal ? err.signal : ''
    if (stderr) {
      return code ? `${stderr} (exit ${code})` : stderr
    }
    if (signal) return `terminated by signal ${signal}`
    if (code) return `exited with code ${code}`
    if (typeof err.message === 'string' && err.message.trim()) return err.message.trim()
  }
  return cause instanceof Error ? cause.message : String(cause)
}

function spawnDetachedXdgOpen(spawnFn: SpawnFn, canonicalUrl: string, startupMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    let child: Pick<ChildProcess, 'on' | 'once' | 'removeListener' | 'unref'>
    try {
      child = spawnFn('xdg-open', [canonicalUrl], { detached: true, stdio: 'ignore' })
    } catch (error) {
      reject(error)
      return
    }

    const ignoreLateError = () => undefined

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // Keep a no-op error listener attached after settling so late spawn errors
      // emitted after startupMs cannot crash the main process with an unhandled EventEmitter error.
      child.on('error', ignoreLateError)
      child.removeListener('error', onError)
      child.removeListener('exit', onExit)
      fn()
    }

    const onError = (error: Error) => {
      finish(() => reject(error))
    }

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) {
        finish(() => resolve())
        return
      }
      const detail = signal ? `xdg-open terminated by signal ${signal}` : `xdg-open exited with code ${code ?? 'unknown'}`
      finish(() => reject(new Error(detail)))
    }

    const timer = setTimeout(() => {
      try {
        child.unref()
      } catch {
        // Ignore unref errors on stubbed child handles.
      }
      finish(() => resolve())
    }, startupMs)
    if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()

    child.once('error', onError)
    child.once('exit', onExit)
  })
}

export interface ExternalLinkOpener {
  openExternal(url: string): Promise<void>
}

/** Create a DI-overridable external link opener for main-process and unit test use. */
export function createExternalLinkOpener(deps: ExternalLinkOpenerDeps = {}): ExternalLinkOpener {
  const platform = deps.platform ?? process.platform
  const env = deps.env ?? process.env
  const shellOpenExternal = deps.shellOpenExternal ?? ((url, options) => shell.openExternal(url, options))
  const execFileFn = deps.execFile ?? defaultExecFile
  const spawnFn = deps.spawn ?? defaultSpawn
  const appendFileFn = deps.appendFile ?? ((filePath, data) => fs.appendFile(filePath, data))
  const log = deps.log ?? logger('external-links')
  const now = deps.now ?? Date.now
  const macOpenTimeoutMs = deps.macOpenTimeoutMs ?? DEFAULT_MAC_OPEN_TIMEOUT_MS
  const linuxStartupMs = deps.linuxStartupMs ?? DEFAULT_LINUX_STARTUP_MS

  return {
    async openExternal(rawUrl: string): Promise<void> {
      const started = now()
      let parsed: URL
      try {
        parsed = parseAllowedExternalUrl(rawUrl)
      } catch (validationError) {
        const message = validationError instanceof Error ? validationError.message : String(validationError)
        log.warn('rejected external link', {
          ...sanitizeExternalUrlForLog(rawUrl),
          platform,
          strategy: 'rejected',
          durationMs: Math.max(0, now() - started),
          error: message,
        })
        throw validationError instanceof Error ? validationError : new Error(message)
      }

      const canonicalUrl = parsed.href
      const sanitized = sanitizeExternalUrlForLog(parsed)

      // Under automated tests, record the canonical URL instead of launching a real browser.
      const testHookPath = env.OPENGIT_OPENED_LINKS?.trim()
      if (testHookPath) {
        try {
          await appendFileFn(testHookPath, `${canonicalUrl}\n`)
          log.info('opened external link', {
            ...sanitized,
            platform,
            strategy: 'test-hook' satisfies ExternalLinkStrategy,
            durationMs: Math.max(0, now() - started),
          })
          return
        } catch (hookError) {
          const message = sanitizeErrorTextForExternalUrl(
            hookError instanceof Error ? hookError.message : String(hookError),
            parsed,
            rawUrl,
          )
          log.error('failed to record external link via test hook', {
            ...sanitized,
            platform,
            strategy: 'test-hook' satisfies ExternalLinkStrategy,
            durationMs: Math.max(0, now() - started),
            error: message,
          })
          throw new Error(message)
        }
      }

      // Primary strategy: Electron's shell.openExternal (with explicit activate: true on macOS).
      // Single-launch invariant: if this resolves, never invoke any native fallback.
      try {
        if (platform === 'darwin') {
          await shellOpenExternal(canonicalUrl, { activate: true })
        } else {
          await shellOpenExternal(canonicalUrl)
        }
        log.info('opened external link', {
          ...sanitized,
          platform,
          strategy: 'electron-shell' satisfies ExternalLinkStrategy,
          durationMs: Math.max(0, now() - started),
        })
        return
      } catch (shellError) {
        const shellMessage = sanitizeErrorTextForExternalUrl(
          shellError instanceof Error ? shellError.message : String(shellError),
          parsed,
          rawUrl,
        )
        log.warn('electron shell.openExternal failed', {
          ...sanitized,
          platform,
          strategy: 'electron-shell' satisfies ExternalLinkStrategy,
          durationMs: Math.max(0, now() - started),
          error: shellMessage,
        })

        if (platform === 'darwin') {
          try {
            await execFileFn('/usr/bin/open', [canonicalUrl], { timeout: macOpenTimeoutMs })
            log.info('opened external link via native fallback', {
              ...sanitized,
              platform,
              strategy: 'native-fallback' satisfies ExternalLinkStrategy,
              durationMs: Math.max(0, now() - started),
            })
            return
          } catch (fallbackError) {
            const fallbackMessage = sanitizeErrorTextForExternalUrl(formatNativeFailure(fallbackError), parsed, rawUrl)
            log.error('native fallback /usr/bin/open failed', {
              ...sanitized,
              platform,
              strategy: 'native-fallback' satisfies ExternalLinkStrategy,
              durationMs: Math.max(0, now() - started),
              error: fallbackMessage,
            })
            throw new Error(`Could not open URL in browser (${shellMessage}; fallback failed: ${fallbackMessage})`)
          }
        }

        if (platform === 'linux') {
          try {
            await spawnDetachedXdgOpen(spawnFn, canonicalUrl, linuxStartupMs)
            log.info('opened external link via native fallback', {
              ...sanitized,
              platform,
              strategy: 'native-fallback' satisfies ExternalLinkStrategy,
              durationMs: Math.max(0, now() - started),
            })
            return
          } catch (fallbackError) {
            const fallbackMessage = sanitizeErrorTextForExternalUrl(formatNativeFailure(fallbackError), parsed, rawUrl)
            log.error('native fallback xdg-open failed', {
              ...sanitized,
              platform,
              strategy: 'native-fallback' satisfies ExternalLinkStrategy,
              durationMs: Math.max(0, now() - started),
              error: fallbackMessage,
            })
            throw new Error(`Could not open URL in browser (${shellMessage}; fallback failed: ${fallbackMessage})`)
          }
        }

        // Windows (`win32`) and other platforms: stay strictly on ShellExecuteExW via Electron;
        // never spawn `cmd.exe /c start` (command-injection risk via &, |, ^, %VAR% in URLs).
        log.error('failed to open external link', {
          ...sanitized,
          platform,
          strategy: 'electron-shell' satisfies ExternalLinkStrategy,
          durationMs: Math.max(0, now() - started),
          error: shellMessage,
        })
        throw new Error(shellMessage)
      }
    },
  }
}

const defaultOpener = createExternalLinkOpener()

/** Open an `http:` or `https:` URL in the user's default system browser. */
export function openExternalUrl(url: string): Promise<void> {
  return defaultOpener.openExternal(url)
}
