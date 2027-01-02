import { randomUUID } from 'node:crypto'
import { chmodSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawn as spawnPty, type IPty } from 'node-pty'
import type { TerminalAgentOpenOptions, TerminalApi, TerminalHandle } from '../shared/api'
import { buildResumeSessionCommand, buildSessionCommand, findAgentById, shellQuote } from '../shared/agents'
import { ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV } from '../shared/antigravityVersion'
import { buildCliAgentLaunchConfig, type CliAgentLaunchConfig } from '../shared/cliAgents'
import { closeAgentStatus, openAgentStatus } from './agentStatus'
import type { CliAgentTerminalHooks } from './cliAgents'
import { recordActivityError } from './activity'
import { clipboardFilePaths } from './clipboardFiles'
import { currentCredentialEnv } from './gitCredentials'
import { stageSessionFiles } from './sessionFiles'
import { broadcast } from './rpc'
import { logger } from './log'

const log = logger('terminal')

export const DEFAULT_RUN_WHEN_READY_FALLBACK_MS = 3_000
export const DEFAULT_RUN_WHEN_READY_SETTLE_MS = 150
export const DEFAULT_PROMPT_SUBMIT_DELAY_MS = 40
export const DEFAULT_HIDDEN_PTY_SCROLLBACK_BYTES = 512 * 1024
export const DEFAULT_HIDDEN_PTY_KILL_ESCALATION_MS = 3_000
/**
 * Maximum UTF-8 byte length written inline to a POSIX PTY startup command.
 * macOS/BSD canonical TTY input queues (`MAX_CANON` / `TTYHOG`) silently
 * truncate single lines longer than 1024 bytes when written before an
 * interactive shell's line editor (e.g. zsh ZLE) enters raw mode.
 */
export const MAX_INLINE_PTY_COMMAND_BYTES = 768

/**
 * Hidden PTY session owned internally by a subsystem (e.g. persistent CLI-backed bots)
 * without registering as a repository terminal tab or managed CLI agent session.
 */
export interface HiddenPtySession {
  readonly pid: number
  readonly cols: number
  readonly rows: number
  isLive(): boolean
  write(data: string): void
  writePrompt(text: string, options?: { submitDelayMs?: number }): Promise<boolean>
  resize(cols: number, rows: number): void
  getScrollback(): string
  getScrollbackSnapshot(): { data: string; seq: number }
  onData(listener: (data: string, seq: number) => void): () => void
  onExit(listener: (info: SessionExitInfo) => void): () => void
  kill(options?: { force?: boolean; escalationMs?: number }): Promise<void>
}

export interface CreateHiddenPtyOptions {
  command: string
  args: readonly string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  cols?: number
  rows?: number
  scrollbackBytes?: number
  /** Optional filter/redactor applied before buffering and emitting PTY output. */
  sanitizeOutput?: (chunk: string) => string
}

/**
 * Spawn an isolated, hidden PTY session reusing OpenGit's shared `node-pty` helper,
 * environment preparation, bracketed-paste prompt writer, scrollback ring buffer,
 * and process-group termination — without registering in repository terminals,
 * `agentStatus`, or managed `cliAgents`.
 */
export function createHiddenPtySession(options: CreateHiddenPtyOptions): HiddenPtySession {
  if (!statSync(options.cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Cannot start CLI terminal: "${options.cwd}" is not a folder.`)
  }
  ensureHelperExecutable()
  let cols = Math.max(20, Math.trunc(options.cols ?? 120))
  let rows = Math.max(8, Math.trunc(options.rows ?? 36))
  const maxScrollbackBytes = Math.max(16 * 1024, options.scrollbackBytes ?? DEFAULT_HIDDEN_PTY_SCROLLBACK_BYTES)

  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(options.env ?? process.env)) {
    if (value !== undefined) env[key] = value
  }
  if (!env.TERM) env.TERM = 'xterm-256color'
  if (!env.COLORTERM) env.COLORTERM = 'truecolor'

  const pty = spawnPty(options.command, [...options.args], {
    name: 'xterm-256color',
    cols,
    rows,
    cwd: options.cwd,
    env,
  })

  let live = true
  let scrollbackChunks: string[] = []
  let scrollbackSize = 0
  let dataSeq = 0
  const dataListeners = new Set<(data: string, seq: number) => void>()
  const exitListeners = new Set<(info: SessionExitInfo) => void>()
  const cleanupTimers = new Set<NodeJS.Timeout>()

  const appendScrollback = (chunk: string): void => {
    if (!chunk) return
    scrollbackChunks.push(chunk)
    scrollbackSize += chunk.length
    if (scrollbackSize > maxScrollbackBytes) {
      const joined = scrollbackChunks.join('')
      const trimmed = joined.slice(joined.length - maxScrollbackBytes)
      scrollbackChunks = [trimmed]
      scrollbackSize = trimmed.length
    }
  }

  pty.onData((raw) => {
    const chunk = options.sanitizeOutput ? options.sanitizeOutput(raw) : raw
    appendScrollback(chunk)
    const seq = ++dataSeq
    for (const listener of [...dataListeners]) {
      try {
        listener(chunk, seq)
      } catch {
        // Ignore listener errors.
      }
    }
  })

  pty.onExit(({ exitCode, signal }) => {
    if (!live) return
    live = false
    for (const timer of cleanupTimers) clearTimeout(timer)
    cleanupTimers.clear()
    const info: SessionExitInfo = { exitCode: exitCode ?? null, signal }
    for (const listener of [...exitListeners]) {
      try {
        listener(info)
      } catch {
        // Ignore listener errors.
      }
    }
  })

  const kill = (killOpts?: { force?: boolean; escalationMs?: number }): Promise<void> => {
    if (!live) return Promise.resolve()
    const force = Boolean(killOpts?.force)
    const escalationMs = Math.max(50, killOpts?.escalationMs ?? DEFAULT_HIDDEN_PTY_KILL_ESCALATION_MS)
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(escalationTimer)
        cleanupTimers.delete(escalationTimer)
        unsub()
        resolve()
      }
      const unsub = () => {
        exitListeners.delete(onExited)
      }
      const onExited = () => finish()
      exitListeners.add(onExited)

      const escalationTimer = setTimeout(() => {
        if (live) {
          if (process.platform !== 'win32' && pty.pid > 0) {
            try {
              process.kill(-pty.pid, 'SIGKILL')
            } catch {
              // Ignore already-exited process group.
            }
          }
          try {
            pty.kill('SIGKILL')
          } catch {
            // Ignore already-exited PTY.
          }
        }
        finish()
      }, escalationMs)
      escalationTimer.unref?.()
      cleanupTimers.add(escalationTimer)

      if (process.platform !== 'win32' && pty.pid > 0) {
        try {
          process.kill(-pty.pid, force ? 'SIGKILL' : 'SIGTERM')
        } catch {
          // Process group may already be gone.
        }
      }
      try {
        pty.kill(force ? 'SIGKILL' : undefined)
      } catch {
        finish()
      }
    })
  }

  return {
    get pid() {
      return pty.pid
    },
    get cols() {
      return cols
    },
    get rows() {
      return rows
    },
    isLive() {
      return live
    },
    write(data: string) {
      if (!live) return
      try {
        pty.write(data)
      } catch {
        // Ignore writes to an already-exited PTY.
      }
    },
    async writePrompt(text: string, promptOpts?: { submitDelayMs?: number }): Promise<boolean> {
      if (!live) return false
      const { payload, normalized } = formatPtyPromptPayload(text)
      if (!normalized.trim()) return false
      try {
        pty.write(payload)
      } catch {
        return false
      }
      const delayMs = Math.max(0, promptOpts?.submitDelayMs ?? DEFAULT_PROMPT_SUBMIT_DELAY_MS)
      if (delayMs > 0 && live) {
        await new Promise<void>((resolve) => {
          let settled = false
          const finish = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            cleanupTimers.delete(timer)
            exitListeners.delete(finish)
            resolve()
          }
          const timer = setTimeout(finish, delayMs)
          timer.unref?.()
          cleanupTimers.add(timer)
          exitListeners.add(finish)
          if (!live) finish()
        })
      }
      if (!live) return false
      try {
        pty.write('\r')
      } catch {
        return false
      }
      return true
    },
    resize(nextCols: number, nextRows: number) {
      cols = Math.max(20, Math.trunc(nextCols))
      rows = Math.max(8, Math.trunc(nextRows))
      if (!live) return
      try {
        pty.resize(cols, rows)
      } catch {
        // Ignore resize on exited PTY.
      }
    },
    getScrollback() {
      return scrollbackChunks.join('')
    },
    getScrollbackSnapshot() {
      return { data: scrollbackChunks.join(''), seq: dataSeq }
    },
    onData(listener) {
      dataListeners.add(listener)
      return () => {
        dataListeners.delete(listener)
      }
    },
    onExit(listener) {
      exitListeners.add(listener)
      return () => {
        exitListeners.delete(listener)
      }
    },
    kill,
  }
}

/**
 * The shells of the built-in terminal panel. Each one is a pseudo-terminal
 * holding the user's login shell in a folder. What the shell prints is sent on
 * to the interface, which draws it; what is typed there is written to the shell.
 */

export interface SessionExitInfo {
  exitCode?: number | null
  signal?: number
  reason?: string
}

export interface RunWhenReadyResult {
  trigger: 'output' | 'fallback'
}

export interface RunWhenReadyHandle {
  /** Resolves once the startup command has been written to the PTY; rejects on terminal exit or cancellation before write. */
  promise: Promise<RunWhenReadyResult>
  /** Cancel a pending startup write (also rejects `promise` if not yet written). */
  cancel: () => void
}

interface Session {
  pty: IPty
  /** Login shell executable path used for this terminal session. */
  shell: string
  /** Output not sent yet. It goes out in batches, so a flood is not one message per byte. */
  pending: string[]
  timer: NodeJS.Timeout | null
  /** One-shot or active main-process listeners notified synchronously on PTY output. */
  dataListeners: Set<(data: string) => void>
  /** Listeners notified synchronously if the terminal closes or exits before teardown completes. */
  exitListeners: Set<(info: SessionExitInfo) => void>
  /** Pending timers (e.g. `runWhenReady` fallback/settle) cleared on close/exit. */
  cleanupTimers: Set<NodeJS.Timeout>
  /** Whether the shell has already emitted at least one byte of output (prompt ready). */
  hasOutput: boolean
}

export interface PreparedPtyStartupCommand {
  /** Shell command line to write into the PTY. */
  command: string
  /** Temporary script file staged for over-length POSIX commands; unlink if cancelled before write. */
  stagedFile?: string
}

/**
 * Prepare a shell startup command for `runWhenReady`. On POSIX shells, commands
 * exceeding `MAX_INLINE_PTY_COMMAND_BYTES` are written to a `0o600` temporary
 * script that deletes itself when sourced so the PTY write stays safely below
 * macOS/BSD's 1024-byte canonical TTY input queue limit (`MAX_CANON`).
 */
export function preparePtyStartupCommand(
  command: string,
  options?: {
    shell?: string
    platform?: string
    baseTmpDir?: string
  },
): PreparedPtyStartupCommand {
  const platform = options?.platform ?? process.platform
  if (platform === 'win32' || Buffer.byteLength(command, 'utf8') <= MAX_INLINE_PTY_COMMAND_BYTES) {
    return { command }
  }
  const dir = options?.baseTmpDir ?? tmpdir()
  const scriptPath = path.join(dir, `opengit-cmd-${randomUUID()}.sh`)
  const quotedPath = shellQuote(scriptPath)
  const shellName = options?.shell ? path.basename(options.shell).toLowerCase() : ''
  const isFish = shellName === 'fish'
  const cleanupLine = isFish
    ? `rm -f ${quotedPath} 2>/dev/null; or true`
    : `rm -f ${quotedPath} 2>/dev/null || true`
  const scriptBody = `${cleanupLine}\n${command}\n`
  try {
    writeFileSync(scriptPath, scriptBody, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    const invoke = isFish ? `source ${quotedPath}` : `. ${quotedPath}`
    return { command: invoke, stagedFile: scriptPath }
  } catch (error) {
    log.warn('failed to stage long PTY startup command; writing inline', { error })
    return { command }
  }
}

const sessions = new Map<string, Session>()
const FLUSH_MS = 8

/**
 * Normalize and sanitize a prompt before writing to an interactive CLI agent PTY:
 * - normalizes CRLF/CR line endings to LF
 * - strips NUL bytes and embedded bracketed-paste control markers (`\x1b[200~` / `\x1b[201~`)
 * - wraps multi-line prompts in bracketed paste so TUI harnesses treat them as one logical prompt
 */
export function formatPtyPromptPayload(text: string): { payload: string; normalized: string; isMultiline: boolean } {
  const normalized = text
    .replace(/\r\n?/g, '\n')
    .replace(/\0/g, '')
    .replace(/\x1b\[20[01]~/g, '')
  const isMultiline = normalized.includes('\n')
  const payload = isMultiline ? `\x1b[200~${normalized}\x1b[201~` : normalized
  return { payload, normalized, isMultiline }
}

/**
 * Schedule `command` to be written into a live terminal once its shell prints
 * its first output (prompt ready), or after `fallbackMs` if the shell stays silent.
 * Waits `settleMs` after the trigger so the shell's line editor is ready to read.
 *
 * Returns a handle whose `promise` resolves once the command has actually been
 * written and rejects if the terminal exits/tears down or `cancel()` is called
 * before the write completes.
 */
export function scheduleRunWhenReady(
  target: {
    hasOutput: boolean
    isLive: () => boolean
    onData: (listener: (data: string) => void) => () => void
    onExit?: (listener: (info?: SessionExitInfo) => void) => () => void
    write: (data: string) => void
    trackTimer?: (timer: NodeJS.Timeout) => void
    untrackTimer?: (timer: NodeJS.Timeout) => void
  },
  command: string,
  options?: { fallbackMs?: number; settleMs?: number },
): RunWhenReadyHandle {
  const fallbackMs = Math.max(0, options?.fallbackMs ?? DEFAULT_RUN_WHEN_READY_FALLBACK_MS)
  const settleMs = Math.max(0, options?.settleMs ?? DEFAULT_RUN_WHEN_READY_SETTLE_MS)
  let triggered = false
  let settled = false
  let fallbackTimer: NodeJS.Timeout | null = null
  let settleTimer: NodeJS.Timeout | null = null
  let unsubscribeData: (() => void) | null = null
  let unsubscribeExit: (() => void) | null = null

  let resolvePromise!: (value: RunWhenReadyResult) => void
  let rejectPromise!: (reason: Error) => void
  const promise = new Promise<RunWhenReadyResult>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })

  const clearTracked = (timer: NodeJS.Timeout | null) => {
    if (!timer) return
    clearTimeout(timer)
    target.untrackTimer?.(timer)
  }

  const cleanup = () => {
    clearTracked(fallbackTimer)
    fallbackTimer = null
    clearTracked(settleTimer)
    settleTimer = null
    unsubscribeData?.()
    unsubscribeData = null
    unsubscribeExit?.()
    unsubscribeExit = null
  }

  const fail = (error: Error) => {
    if (settled) return
    settled = true
    triggered = true
    cleanup()
    rejectPromise(error)
  }

  const exitError = (info?: SessionExitInfo): Error => {
    const parts: string[] = []
    if (info?.exitCode !== undefined && info.exitCode !== null) parts.push(`exit code ${info.exitCode}`)
    if (info?.signal !== undefined) parts.push(`signal ${info.signal}`)
    if (info?.reason) parts.push(`reason: ${info.reason}`)
    const suffix = parts.length > 0 ? ` (${parts.join(', ')})` : ''
    return new Error(`Terminal exited before the startup command could be written${suffix}.`)
  }

  const cancel = () => {
    if (settled) return
    fail(new Error('Startup command cancelled before write.'))
  }

  const triggerWrite = (trigger: 'output' | 'fallback') => {
    if (triggered || settled) return
    triggered = true
    clearTracked(fallbackTimer)
    fallbackTimer = null
    unsubscribeData?.()
    unsubscribeData = null
    const doWrite = () => {
      settleTimer = null
      if (settled) return
      if (!target.isLive()) {
        fail(exitError())
        return
      }
      try {
        target.write(`${command}\r`)
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)))
        return
      }
      settled = true
      cleanup()
      resolvePromise({ trigger })
    }
    if (settleMs === 0) {
      doWrite()
      return
    }
    settleTimer = setTimeout(() => {
      if (settleTimer) target.untrackTimer?.(settleTimer)
      doWrite()
    }, settleMs)
    target.trackTimer?.(settleTimer)
  }

  if (!target.isLive()) {
    fail(exitError())
    return { promise, cancel }
  }

  if (target.onExit) {
    unsubscribeExit = target.onExit((info) => {
      fail(exitError(info))
    })
  }

  if (target.hasOutput) {
    triggerWrite('output')
    return { promise, cancel }
  }

  unsubscribeData = target.onData(() => {
    triggerWrite('output')
  })
  fallbackTimer = setTimeout(() => {
    if (fallbackTimer) target.untrackTimer?.(fallbackTimer)
    fallbackTimer = null
    triggerWrite('fallback')
  }, fallbackMs)
  target.trackTimer?.(fallbackTimer)
  return { promise, cancel }
}

/**
 * Build the environment for a new terminal PTY, merging active in-app git
 * credentials and agent-status hooks over `base`. Keys whose value is
 * `undefined` are omitted because `node-pty` stringifies them as `"undefined"`.
 */
export function buildTerminalEnv(
  base: NodeJS.ProcessEnv = process.env,
  credentials: Record<string, string | undefined> = currentCredentialEnv(),
  statusEnv?: Record<string, string>,
  options?: { harnessId?: string | null },
): Record<string, string> {
  const knownHarness =
    (options?.harnessId ? findAgentById(options.harnessId)?.id : undefined) ??
    (statusEnv?.OPENGIT_AGENT_HARNESS ? findAgentById(statusEnv.OPENGIT_AGENT_HARNESS)?.id : undefined)
  const harnessEnv: Record<string, string | undefined> = {
    // Always clear any inherited OPENGIT_AGENT_HARNESS from base/process.env unless
    // this terminal explicitly declares a known harness marker.
    OPENGIT_AGENT_HARNESS: knownHarness,
    ...(knownHarness === 'antigravity' ? { [ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV]: '1' } : {}),
  }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries({ ...base, ...credentials, ...statusEnv, ...harnessEnv })) {
    if (value !== undefined) env[key] = value
  }
  return env
}

/** The shell a new terminal runs: the user's own, started as a login shell so that it sets up PATH as a terminal window would. */
function defaultShell(): { file: string; args: string[] } {
  if (process.platform === 'win32') return { file: 'powershell.exe', args: [] }
  const darwin = process.platform === 'darwin'
  return { file: process.env.SHELL || (darwin ? '/bin/zsh' : '/bin/bash'), args: ['-l'] }
}

/**
 * node-pty starts a shell through a helper program of its own, which the
 * package ships on macOS without the execute bit. Installing opengit sets it;
 * this covers a checkout whose install step did not run. Where the app cannot
 * be written to, the failure is reported when the shell is started.
 */
function ensureHelperExecutable(): void {
  if (process.platform !== 'darwin') return
  const installed = path.join(path.dirname(createRequire(import.meta.url).resolve('node-pty/package.json')), 'prebuilds', `${process.platform}-${process.arch}`)
  // In a packaged app the helper sits next to the archive, unpacked.
  const helper = installed.replace('app.asar', 'app.asar.unpacked') + '/spawn-helper'
  let mode: number
  try {
    mode = statSync(installed + '/spawn-helper').mode
  } catch {
    return
  }
  if (mode & 0o111) return
  chmodSync(helper, mode | 0o111)
}

function flush(id: string, session: Session): void {
  if (session.timer) clearTimeout(session.timer)
  session.timer = null
  if (session.pending.length === 0) return
  const data = session.pending.join('')
  session.pending = []
  broadcast('terminal:data', { id, data })
}

function queue(id: string, session: Session, data: string): void {
  session.pending.push(data)
  session.timer ??= setTimeout(() => flush(id, session), FLUSH_MS)
}

export interface CreateTerminalApiOptions {
  cliAgents?: CliAgentTerminalHooks
}

/**
 * Capture a frozen, secret-redacted launch configuration snapshot from terminal open options
 * and the generated agent-status settings path (if any).
 */
export function captureLaunchConfigForTerminal(
  cwd: string,
  agent: TerminalAgentOpenOptions,
  statusSettings: string | undefined,
  platform: string = process.platform,
): CliAgentLaunchConfig {
  const harnessId = agent.harnessId?.trim() || 'custom'
  const launch = agent.launch
  let launchCommand: string | null = launch?.launchCommand?.trim() || null
  if (!launchCommand) {
    if (launch?.resumed && agent.harnessSessionId) {
      launchCommand = buildResumeSessionCommand(harnessId, agent.harnessSessionId, statusSettings, {
        allowAllTools: launch.allowAllTools,
        trustPaths: launch.trustPaths,
        antigravitySettingsFile: launch.antigravitySettingsFile,
        platform,
        model: launch.model ?? undefined,
        reasoningEffort: launch.reasoningEffort ?? undefined,
      })
    } else if (launch || harnessId !== 'custom') {
      launchCommand = buildSessionCommand(
        {
          task: agent.task ?? '',
          sessionName: agent.sessionName ?? undefined,
          agent: harnessId,
          command: launch?.customCommand ?? '',
          setup: (launch?.setupCommands ?? []).join('\n'),
          attachments: launch?.attachments,
          promptFile: launch?.promptFile,
        },
        statusSettings,
        {
          cwd,
          platform,
          allowAllTools: launch?.allowAllTools,
          trustPaths: launch?.trustPaths,
          antigravitySettingsFile: launch?.antigravitySettingsFile,
          model: launch?.model ?? undefined,
          reasoningEffort: launch?.reasoningEffort ?? undefined,
        },
      )
    }
  }

  return buildCliAgentLaunchConfig({
    harnessId,
    agentName: launch?.agentName ?? null,
    customCommand: launch?.customCommand ?? null,
    launchCommand,
    model: launch?.model ?? null,
    reasoningEffort: launch?.reasoningEffort ?? null,
    allowAllTools: launch?.allowAllTools,
    setupCommands: launch?.setupCommands,
    trustPaths: launch?.trustPaths,
    attachments: launch?.attachments,
    task: agent.task ?? null,
    sessionName: agent.sessionName ?? null,
    harnessSessionId: agent.harnessSessionId ?? null,
    resumed: launch?.resumed,
    hooksKind: agent.hooks ?? null,
    hookSettingsCreated: Boolean(statusSettings),
    ...(launch?.origin ? { origin: launch.origin } : {}),
    ...(launch?.launchedByBotId !== undefined ? { launchedByBotId: launch.launchedByBotId } : {}),
    ...(typeof launch?.managedWorktree === 'boolean' ? { managedWorktree: launch.managedWorktree } : {}),
    ...(launch?.cliVersion !== undefined ? { cliVersion: launch.cliVersion } : {}),
    ...(launch?.cliVersionStatus !== undefined ? { cliVersionStatus: launch.cliVersionStatus } : {}),
    ...(launch?.template !== undefined ? { template: launch.template } : {}),
  })
}

export interface TerminalController {
  api: TerminalApi
  shutdown: () => void
  isLive: (id: string) => boolean
  runWhenReady: (id: string, command: string, options?: { fallbackMs?: number; settleMs?: number }) => RunWhenReadyHandle
  /** Subscribe to raw PTY output without taking ownership of the terminal. */
  onData?: (id: string, listener: (data: string) => void) => () => void
  writePrompt: (id: string, text: string, options?: { submitDelayMs?: number }) => Promise<boolean>
  closeWithReason: (id: string, reason?: string, options?: { broadcastExit?: boolean }) => boolean
}

/** The terminal API, and a way to end every shell, e.g. when the app quits. */
export function createTerminalApi(options: CreateTerminalApiOptions = {}): TerminalController {
  const cliAgents = options.cliAgents
  const notifyExitListeners = (session: Session, info: SessionExitInfo): void => {
    if (session.exitListeners.size === 0) return
    for (const listener of [...session.exitListeners]) {
      try {
        listener(info)
      } catch {
        // Ignore listener errors.
      }
    }
  }
  const clearSessionTimers = (session: Session): void => {
    for (const timer of session.cleanupTimers) clearTimeout(timer)
    session.cleanupTimers.clear()
    session.dataListeners.clear()
    session.exitListeners.clear()
  }

  const end = (id: string, force = false, reason?: string, broadcastExit = false): boolean => {
    const session = sessions.get(id)
    if (!session) return false
    sessions.delete(id)
    notifyExitListeners(session, { exitCode: null, ...(reason ? { reason } : {}) })
    clearSessionTimers(session)
    flush(id, session)
    // Taken off the list first, the shell's exit is not reported: so what is kept for it goes here.
    closeAgentStatus(id)
    cliAgents?.handleTerminalClosed(id, null, reason)
    if (broadcastExit) {
      broadcast('terminal:exit', { id, exitCode: 0 })
    }
    const pid = session.pty.pid
    log.debug('terminal closed', { id, pid, reason })
    if (process.platform !== 'win32' && pid > 0) {
      try {
        process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM')
      } catch {
        // Process group already gone.
      }
    }
    try {
      session.pty.kill()
    } catch (error) {
      // Already gone.
      log.debug('terminal was already gone', { id, error })
    }
    return true
  }

  const runWhenReady = (
    id: string,
    command: string,
    opts?: { fallbackMs?: number; settleMs?: number },
  ): RunWhenReadyHandle => {
    const session = sessions.get(id)
    if (!session) {
      return {
        promise: Promise.reject(new Error('Terminal exited before the startup command could be written.')),
        cancel: () => undefined,
      }
    }
    const prepared = preparePtyStartupCommand(command, { shell: session.shell })
    const handle = scheduleRunWhenReady(
      {
        hasOutput: session.hasOutput,
        isLive: () => sessions.get(id) === session,
        onData: (listener) => {
          session.dataListeners.add(listener)
          return () => {
            session.dataListeners.delete(listener)
          }
        },
        onExit: (listener) => {
          session.exitListeners.add(listener)
          return () => {
            session.exitListeners.delete(listener)
          }
        },
        write: (data) => {
          sessions.get(id)?.pty.write(data)
        },
        trackTimer: (timer) => {
          session.cleanupTimers.add(timer)
        },
        untrackTimer: (timer) => {
          session.cleanupTimers.delete(timer)
        },
      },
      prepared.command,
      opts,
    )
    if (!prepared.stagedFile) return handle
    const stagedFile = prepared.stagedFile
    const cleanupStaged = () => {
      try {
        unlinkSync(stagedFile)
      } catch {
        // Already unlinked by the shell or absent.
      }
    }
    const promise = handle.promise.catch((error) => {
      cleanupStaged()
      throw error
    })
    return {
      promise,
      cancel: () => {
        handle.cancel()
        cleanupStaged()
      },
    }
  }

  const writePrompt = async (
    id: string,
    text: string,
    opts?: { submitDelayMs?: number },
  ): Promise<boolean> => {
    const session = sessions.get(id)
    if (!session) return false
    const { payload, normalized } = formatPtyPromptPayload(text)
    if (!normalized.trim()) return false
    session.pty.write(payload)
    const delayMs = Math.max(0, opts?.submitDelayMs ?? DEFAULT_PROMPT_SUBMIT_DELAY_MS)
    if (delayMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          session.cleanupTimers.delete(timer)
          resolve()
        }, delayMs)
        session.cleanupTimers.add(timer)
      })
    }
    const live = sessions.get(id)
    if (!live || live !== session) return false
    live.pty.write('\r')
    return true
  }

  const onData = (id: string, listener: (data: string) => void): (() => void) => {
    const session = sessions.get(id)
    if (!session) return () => undefined
    session.dataListeners.add(listener)
    return () => {
      session.dataListeners.delete(listener)
    }
  }

  return {
    onData,
    api: {
      async open(cwd, size, agent): Promise<TerminalHandle> {
        if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
          throw new Error(`Cannot open a terminal: "${cwd}" is not a folder.`)
        }
        ensureHelperExecutable()
        const { file, args } = defaultShell()
        const id = randomUUID()
        // Every shell can tell what an agent in it is doing, by an agent plugin's hook; an agent started for a
        // session that can tell also gets the settings that make it, for the command that starts it. Not made,
        // for want of a folder to keep it in: the shell runs without, an agent in it known only by its shell.
        const status = await openAgentStatus(id, agent?.hooks, agent?.harnessId).catch((error: unknown) => {
          log.warn('agent status could not be set up; the shell runs without it', { id, error })
          recordActivityError({ scope: 'repository', repoPath: cwd, label: 'Terminal: Agent status', error })
          return undefined
        })
        const agentStatus = status?.settings ? { settings: status.settings } : undefined
        let pty: IPty
        try {
          pty = spawnPty(file, args, {
            name: 'xterm-256color',
            cols: size?.cols,
            rows: size?.rows,
            cwd,
            env: buildTerminalEnv(process.env, currentCredentialEnv(), status?.env, {
              harnessId: agent?.harnessId,
            }),
          })
        } catch (cause) {
          log.error('terminal could not start its shell', { id, file, args, cwd, error: cause })
          throw new Error(`The terminal could not start ${file}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
        }
        log.info('terminal opened', { id, pid: pty.pid, shell: file, args, cwd, cols: size?.cols, rows: size?.rows, agent: agent ? { hooks: agent.hooks, harnessId: agent.harnessId } : undefined })
        const session: Session = {
          pty,
          shell: file,
          pending: [],
          timer: null,
          dataListeners: new Set(),
          exitListeners: new Set(),
          cleanupTimers: new Set(),
          hasOutput: false,
        }
        sessions.set(id, session)
        const terminalContext = {
          cwd,
          repoPath: agent?.repoPath ?? cwd,
          worktreePath: agent?.worktreePath ?? null,
          branch: agent?.branch ?? null,
        }
        let cliAgentId: string | undefined
        if (agent?.harnessId || agent?.hooks) {
          const config = captureLaunchConfigForTerminal(cwd, agent, status?.settings)
          const registrationInput = {
            ...terminalContext,
            ...(agent.cliAgentId ? { cliAgentId: agent.cliAgentId } : {}),
            harnessId: agent.harnessId ?? 'custom',
            task: agent.task ?? null,
            sessionName: agent.sessionName ?? null,
            harnessSessionId: agent.harnessSessionId ?? null,
            initialStatus: agent.initialStatus,
            ...(agent.initialActivity !== undefined ? { activity: agent.initialActivity } : {}),
            config,
            ...(agent.launch?.origin ? { origin: agent.launch.origin } : {}),
            ...(agent.launch?.launchedByBotId !== undefined
              ? { launchedByBotId: agent.launch.launchedByBotId }
              : {}),
          }
          const registered = agent.resumeCliAgentId
            ? cliAgents?.resumeFromTerminal(id, agent.resumeCliAgentId, registrationInput)
            : cliAgents?.createFromTerminal(id, registrationInput)
          cliAgentId = registered?.id
        } else {
          cliAgents?.registerTerminalContext(id, terminalContext)
        }
        pty.onData((data) => {
          session.hasOutput = true
          try {
            cliAgents?.handleTerminalData?.(id, data)
          } catch {
            // Ignore terminal status detector errors.
          }
          if (session.dataListeners.size > 0) {
            for (const listener of [...session.dataListeners]) {
              try {
                listener(data)
              } catch {
                // Ignore listener errors.
              }
            }
          }
          queue(id, session, data)
        })
        pty.onExit(({ exitCode, signal }) => {
          if (!sessions.has(id)) return
          log.info('terminal shell exited', { id, exitCode, signal })
          sessions.delete(id)
          notifyExitListeners(session, { exitCode: exitCode ?? null, signal })
          clearSessionTimers(session)
          flush(id, session)
          closeAgentStatus(id)
          cliAgents?.handleTerminalClosed(id, exitCode ?? null)
          broadcast('terminal:exit', { id, exitCode })
        })
        if (agent?.startupCommand?.trim()) {
          void runWhenReady(id, agent.startupCommand.trim()).promise.catch(() => undefined)
        }
        return {
          id,
          pid: pty.pid,
          shell: path.basename(file),
          agentStatus,
          ...(cliAgentId ? { cliAgentId } : {}),
        }
      },

      write: (id, data) => sessions.get(id)?.pty.write(data),

      resize: (id, cols, rows) => {
        // A shell that has already exited cannot be resized; the view will hear of its exit.
        try {
          sessions.get(id)?.pty.resize(Math.max(1, Math.trunc(cols)), Math.max(1, Math.trunc(rows)))
        } catch {
          // Nothing to resize.
        }
      },

      close: (id) => {
        end(id, false, 'terminal_closed', false)
      },

      clipboardFiles: (images) => clipboardFilePaths(images),

      stageSessionFiles: (input) => stageSessionFiles(input),
    },
    shutdown: () => {
      for (const id of [...sessions.keys()]) end(id, true)
    },
    isLive: (id) => sessions.has(id),
    runWhenReady,
    writePrompt,
    closeWithReason: (id, reason, opts) => end(id, false, reason, opts?.broadcastExit ?? true),
  }
}
