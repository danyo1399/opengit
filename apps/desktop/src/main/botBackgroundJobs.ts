/**
 * Background tool execution for persistent Bots (`bot.command` jobs + durable
 * completion wakes on `bot.background.wake`).
 *
 * Lets a bot offload slow shell commands via `run_in_background` so its session
 * stays immediately responsive to user messages while work executes on the
 * durable jobs service (#105). When a job reaches a terminal state, a compact
 * wake message is enqueued through the durable message queues (#103) and
 * coalesced per bot session to avoid redundant LLM turns.
 *
 * Security posture matches the in-turn `bash` / `powershell` tool: commands run
 * with the bot's local privileges (background execution is NOT sandboxed), with
 * secret redaction in persisted errors/summaries and no env/secrets in payloads.
 */
import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants, createWriteStream, existsSync, promises as fs, realpathSync } from 'node:fs'
import { constants as osConstants } from 'node:os'
import path from 'node:path'
import { toolSummary } from '../shared/agentChat'
import {
  createChildQueuedLineage,
  parseBotQueuedLineage,
  sanitizeCauseRef,
  type BotQueuedLineage,
  type BotTurnLineage,
} from '../shared/botMetrics'
import { isTerminalJobState, NonRetryableJobError, type JobChangeEvent, type JobRecord } from '../shared/jobs'
import { effectivePiShellTool } from '../shared/settings'
import type { AiWindowsShellTool } from '../shared/types'
import type { BotTool, BotToolContext, BotToolRegistry } from './botToolRegistry'
import { currentCredentialEnv } from './gitCredentials'
import type { JobsService } from './jobs'
import { logger } from './log'
import { redact } from './logFile'
import type { QueueConsumerHandle, QueuesService } from './queues'

const log = logger('bot-bg-jobs')

/** Durable job kind registered on the #105 jobs service. */
export const BOT_COMMAND_JOB_KIND = 'bot.command'

/** Durable queue name registered on the #103 message queues service for bot completion wakes. */
export const BOT_BACKGROUND_WAKE_QUEUE = 'bot.background.wake'

/** Subdirectory inside each bot's home folder storing truncated full-output logs. */
export const BOT_BACKGROUND_JOBS_DIR_NAME = 'background-jobs'

/** Bot-scoped tools exposed for background command execution and cancellation. */
export const BOT_BACKGROUND_TOOL_NAMES = ['run_in_background', 'cancel_background'] as const

/** Default per-bot cap on concurrent running background jobs (excess stays queued). */
export const DEFAULT_BOT_BACKGROUND_CONCURRENCY = 3

/** Default per-kind cap on concurrent running `bot.command` jobs across all bots. */
export const DEFAULT_BOT_BACKGROUND_KIND_CONCURRENCY = 6

/** Default timeout for a background command (5 minutes). */
export const DEFAULT_BOT_BACKGROUND_TIMEOUT_MS = 5 * 60 * 1000

/** Minimum accepted explicit timeout (100 ms). */
export const MIN_BOT_BACKGROUND_TIMEOUT_MS = 100

/** Maximum accepted explicit timeout (60 minutes). */
export const MAX_BOT_BACKGROUND_TIMEOUT_MS = 60 * 60 * 1000

/** Maximum inline output bytes kept in job results and wake messages before spilling to disk (16 KiB). */
export const DEFAULT_BOT_BACKGROUND_INLINE_OUTPUT_BYTES = 16 * 1024

/** Hard upper bound on bytes written to a per-job full output log file (5 MiB). */
export const DEFAULT_BOT_BACKGROUND_MAX_CAPTURE_BYTES = 5 * 1024 * 1024

/** Short default coalescing window (ms) for combining near-simultaneous idle completions. */
export const DEFAULT_BOT_BACKGROUND_COALESCE_MS = 150

/** Durable payload stored in `jobs.payload` for `bot.command` (never contains env or secrets). */
export interface BotCommandJobPayload {
  botId: string
  botName: string
  command: string
  cwd: string
  timeoutMs: number
  shellTool?: AiWindowsShellTool
  /** Correlation/causation lineage captured from the registering bot turn (metrics metadata only). */
  lineage?: BotQueuedLineage
}

/** Compact redacted result stored in `jobs.result` for `bot.command`. */
export interface BotCommandJobResult {
  status: 'exited' | 'timed_out' | 'spawn_error'
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  durationMs: number
  outputBytes: number
  truncated: boolean
  outputPreview: string
  outputPath: string | null
  summary: string
}

/** Durable wake payload pushed to `bot.background.wake` on terminal job transitions. */
export interface BotBackgroundWakeItem {
  botId: string
  botName: string
  jobId: string
  command: string
  cwd: string
  state: 'done' | 'failed' | 'cancelled'
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  durationMs: number | null
  outputBytes: number
  truncated: boolean
  outputPreview: string
  outputPath: string | null
  error: string | null
  cancelReason: string | null
  finishedAt: number
  /** Correlation/causation lineage propagated from the registering bot turn (metrics metadata only). */
  lineage?: BotQueuedLineage
}

export type DeliverBackgroundWakeOutcome =
  | { status: 'delivered' | 'queued' | 'coalesced' }
  | { status: 'dropped_unknown_bot' | 'dropped_no_model' | 'dropped_unavailable'; reason: string }

export interface BotBackgroundCommandExecInput {
  jobId: string
  botId: string
  botHomeDir: string
  command: string
  cwd: string
  timeoutMs: number
  shellTool: AiWindowsShellTool
  signal: AbortSignal
  inlineOutputBytes: number
  maxCaptureBytes: number
  env: Record<string, string | undefined>
}

export type BotBackgroundCommandExecutor = (
  input: BotBackgroundCommandExecInput,
) => Promise<BotCommandJobResult>

export interface CreateBotBackgroundJobsServiceOptions {
  jobs: JobsService
  queues: QueuesService
  /** Resolve bot metadata (`botName`, `homeDir`) for a `botId`, or `null` if unknown/deleted. */
  getBotContext: (botId: string) => { botId: string; botName: string; homeDir: string } | null
  /** Deliver one or more coalesced completion wakes to a bot session (reusing the bot-wake path). */
  deliverWake: (botId: string, items: readonly BotBackgroundWakeItem[]) => Promise<DeliverBackgroundWakeOutcome>
  /** Optional snapshot of the active turn lineage for `botId` when registering a background job. */
  getActiveTurnLineage?: (botId: string) => BotTurnLineage | null
  /** Resolve the active shell tool matching the in-turn `bash`/`powershell` tool. */
  getShellTool?: () => AiWindowsShellTool
  /** Optional platform override (defaults to `process.platform`). */
  platform?: NodeJS.Platform
  /** Optional environment provider matching in-turn shell execution (defaults to `buildBotShellEnv`). */
  getEnv?: () => Record<string, string | undefined>
  /** Optional clock override (defaults to `Date.now`). */
  now?: () => number
  /** Per-bot cap on concurrent running background jobs (default: 3). */
  perBotConcurrency?: number
  /** Per-kind cap on concurrent running `bot.command` jobs across all bots (default: 6). */
  kindConcurrency?: number
  /** Default command timeout in ms when omitted by the caller (default: 5 minutes). */
  defaultTimeoutMs?: number
  /** Maximum command timeout in ms allowed per call (default: 60 minutes). */
  maxTimeoutMs?: number
  /** Inline output byte cap before spilling full output to `<botHome>/background-jobs/<jobId>.log`. */
  inlineOutputBytes?: number
  /** Hard byte cap on full output written to disk per job. */
  maxCaptureBytes?: number
  /** Coalescing delay window in ms before delivering idle wakes (default: 150 ms; 0 disables delay). */
  coalesceWindowMs?: number
  /** Optional command executor override for deterministic unit tests. */
  executor?: BotBackgroundCommandExecutor
}

export interface BotBackgroundJobsService {
  /** Register the `bot.command` job handler, terminal transition listener, and `bot.background.wake` consumer. */
  register(): void
  /** Register `run_in_background` and `cancel_background` bot-scoped tools into `registry`. */
  registerTools(registry: BotToolRegistry): void
  /** Cancel all outstanding (`queued`/`running`) `bot.command` jobs owned by `botId` (suppressing wakes). */
  cancelJobsForBot(botId: string): number
  /** Return true when `botId` owns any outstanding (`queued`/`running`) background command job. */
  hasActiveJobsForBot(botId: string): boolean
  /** Cancel all outstanding (`queued`/`running`) `bot.command` jobs whose `cwd` lies inside `worktreePath`. */
  cancelJobsForWorktree(worktreePath: string): number
  /** Unsubscribe listeners and stop the wake consumer cleanly. */
  shutdown(): void
}

const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'] as const
const UTF8_OUTPUT_PREFIX = 'try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n'
const WINDOWS_POWERSHELL_EXIT_SUFFIX =
  '\n;\nif ($?) { exit 0 }\nif (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\nexit 1'

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
}

/** Strip control chars (except tab/newline/CR) matching Pi's `sanitizeBinaryOutput`. */
export function sanitizeCommandOutput(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, '')
}

function formatDurationBrief(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const secs = ms / 1000
  if (secs < 60) return `${secs.toFixed(secs < 10 ? 1 : 0)}s`
  const mins = Math.floor(secs / 60)
  const remSecs = Math.round(secs % 60)
  return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function truncateInlineCommand(command: string, maxLen = 120): string {
  const collapsed = redact(command).replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxLen) return collapsed
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

function shellPathExists(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.F_OK)
    return true
  } catch {
    return false
  }
}

function isLegacyWslBashPath(filePath: string): boolean {
  const normalized = path.win32.normalize(filePath).toLowerCase()
  const systemRoot = process.env.SystemRoot
  if (systemRoot) {
    if (!/^[a-z]:[\\/]/i.test(systemRoot)) return false
    return ['System32', 'Sysnative'].some(
      (directory) => normalized === path.win32.join(systemRoot, directory, 'bash.exe').toLowerCase(),
    )
  }
  return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized)
}

function findExecutableOnPath(executable: string, platform: NodeJS.Platform): string | null {
  if (platform === 'win32') {
    try {
      const result = spawnSync('where', [executable], {
        encoding: 'utf8',
        timeout: 5_000,
        windowsHide: true,
      })
      if (result.status === 0 && result.stdout) {
        const first = result.stdout.trim().split(/\r?\n/)[0]
        if (first && shellPathExists(first)) return first
      }
    } catch {
      // Ignore lookup errors.
    }
    return null
  }
  try {
    const result = spawnSync('which', [executable], { encoding: 'utf8', timeout: 5_000 })
    if (result.status === 0 && result.stdout) {
      const first = result.stdout.trim().split(/\r?\n/)[0]
      if (first) return first
    }
  } catch {
    // Ignore lookup errors.
  }
  return null
}

function findGitBashOfGitOnPath(): string | null {
  const git = findExecutableOnPath('git.exe', 'win32')
  if (!git) return null
  const result = spawnSync(git, ['var', 'GIT_SHELL_PATH'], {
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
  })
  if (result.status !== 0) return null
  const suffix = path.win32.join('usr', 'bin', 'sh.exe')
  const gitShell = path.win32.normalize(result.stdout.trim())
  if (!gitShell.toLowerCase().endsWith(`\\${suffix}`)) return null
  const bash = path.win32.join(gitShell.slice(0, -suffix.length), 'bin', 'bash.exe')
  return shellPathExists(bash) ? bash : null
}

interface ResolvedShellSpawn {
  shell: string
  args: string[]
  command: string
  commandTransport?: 'stdin'
}

/**
 * Resolve shell executable and arguments matching Pi's built-in `bash` and
 * Windows `powershell` tools.
 */
export function resolveBotBackgroundShell(
  command: string,
  shellTool: AiWindowsShellTool,
  platform: NodeJS.Platform = process.platform,
): ResolvedShellSpawn {
  if (platform === 'win32' && shellTool === 'powershell') {
    let shell = findExecutableOnPath('pwsh.exe', 'win32')
    const programFiles = process.env.ProgramFiles
    if (!shell && programFiles) {
      const pwsh7 = path.win32.join(programFiles, 'PowerShell', '7', 'pwsh.exe')
      if (shellPathExists(pwsh7)) shell = pwsh7
    }
    shell ??= findExecutableOnPath('powershell.exe', 'win32')
    const systemRoot = process.env.SystemRoot
    if (!shell && systemRoot) {
      const winPs = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      if (shellPathExists(winPs)) shell = winPs
    }
    if (!shell) {
      throw new Error('No PowerShell executable found. Install PowerShell or add powershell.exe/pwsh.exe to PATH.')
    }
    const suffix =
      path.win32.basename(shell).toLowerCase() === 'powershell.exe' && !command.endsWith('`')
        ? WINDOWS_POWERSHELL_EXIT_SUFFIX
        : ''
    return {
      shell,
      args: [...POWERSHELL_ARGS],
      command: `${UTF8_OUTPUT_PREFIX}${command}${suffix}`,
    }
  }

  if (platform === 'win32') {
    const candidates: string[] = []
    if (process.env.ProgramFiles) candidates.push(`${process.env.ProgramFiles}\\Git\\bin\\bash.exe`)
    if (process.env['ProgramFiles(x86)']) candidates.push(`${process.env['ProgramFiles(x86)']}\\Git\\bin\\bash.exe`)
    for (const candidate of candidates) {
      if (shellPathExists(candidate)) {
        return { shell: candidate, args: ['-c'], command }
      }
    }
    const gitBash = findGitBashOfGitOnPath()
    if (gitBash) return { shell: gitBash, args: ['-c'], command }
    const bashOnPath = findExecutableOnPath('bash.exe', 'win32')
    if (bashOnPath) {
      return isLegacyWslBashPath(bashOnPath)
        ? { shell: bashOnPath, args: ['-s'], command, commandTransport: 'stdin' }
        : { shell: bashOnPath, args: ['-c'], command }
    }
    throw new Error('No bash shell found on Windows. Install Git for Windows or switch the shell tool to PowerShell.')
  }

  if (shellPathExists('/bin/bash')) {
    return { shell: '/bin/bash', args: ['-c'], command }
  }
  const bashOnPath = findExecutableOnPath('bash', platform)
  if (bashOnPath) {
    return { shell: bashOnPath, args: ['-c'], command }
  }
  return { shell: 'sh', args: ['-c'], command }
}

/**
 * Build the child process environment matching the in-turn `bash` / `powershell`
 * tool: inherits `process.env` (including `GIT_CONFIG_GLOBAL` and mirrored git
 * credentials) overlaid with active credential env vars. Never persisted to SQLite.
 */
export function buildBotShellEnv(): Record<string, string | undefined> {
  return {
    ...process.env,
    ...currentCredentialEnv(),
  }
}

/** Kill a child process and all of its descendants cross-platform. */
export function killBackgroundProcessTree(pid: number, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') {
    try {
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
      const killer = spawn(taskkill, ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      })
      killer.once('error', () => undefined)
    } catch {
      // Ignore taskkill errors if process already exited.
    }
    return
  }

  if (platform === 'darwin') {
    try {
      process.kill(-pid, 'SIGSTOP')
    } catch {
      // Ignore if group already gone.
    }
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Process already dead.
    }
  }
}

/**
 * Bounded output capture accumulator:
 * - Keeps a rolling UTF-8 tail buffer up to `inlineOutputBytes`.
 * - Once total bytes exceed `inlineOutputBytes`, spills full output (up to
 *   `maxCaptureBytes`) into `<botHomeDir>/background-jobs/<jobId>.log`.
 */
class BackgroundOutputCapture {
  private readonly inlineLimit: number
  private readonly maxCaptureLimit: number
  private readonly spillPath: string
  private totalBytes = 0
  private writtenToDiskBytes = 0
  private diskTruncated = false
  private spilled = false
  private spillFailed = false
  private chunks: Buffer[] = []
  private chunkBytes = 0
  private fileStream: ReturnType<typeof createWriteStream> | null = null

  constructor(options: { spillPath: string; inlineOutputBytes: number; maxCaptureBytes: number }) {
    this.spillPath = options.spillPath
    this.inlineLimit = Math.max(256, Math.floor(options.inlineOutputBytes))
    this.maxCaptureLimit = Math.max(this.inlineLimit, Math.floor(options.maxCaptureBytes))
  }

  private ensureSpillStream(): void {
    if (this.fileStream || this.spillFailed) return
    try {
      const dir = path.dirname(this.spillPath)
      if (!existsSync(dir)) {
        // Ensure parent directory synchronously on first overflow so writes stay ordered.
        // We also pre-create the directory asynchronously before spawning when possible.
        throw new Error(`Missing output directory: ${dir}`)
      }
      const stream = createWriteStream(this.spillPath, { flags: 'w' })
      stream.on('error', () => {
        this.spillFailed = true
      })
      this.fileStream = stream
      this.spilled = true
      for (const prev of this.chunks) {
        this.writeToStreamBounded(prev)
      }
    } catch {
      this.spillFailed = true
    }
  }

  private writeToStreamBounded(buf: Buffer): void {
    if (!this.fileStream || this.spillFailed || this.diskTruncated) return
    const remaining = this.maxCaptureLimit - this.writtenToDiskBytes
    if (remaining <= 0) {
      this.diskTruncated = true
      this.fileStream.write(`\n[output truncated at ${formatByteSize(this.maxCaptureLimit)} limit]\n`)
      return
    }
    if (buf.length <= remaining) {
      this.fileStream.write(buf)
      this.writtenToDiskBytes += buf.length
    } else {
      this.fileStream.write(buf.subarray(0, remaining))
      this.writtenToDiskBytes += remaining
      this.diskTruncated = true
      this.fileStream.write(`\n[output truncated at ${formatByteSize(this.maxCaptureLimit)} limit]\n`)
    }
  }

  append(chunk: Buffer | string): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (buf.length === 0) return

    this.totalBytes += buf.length

    if (!this.spilled && !this.spillFailed && this.totalBytes > this.inlineLimit) {
      this.ensureSpillStream()
    }

    if (this.spilled && !this.spillFailed) {
      this.writeToStreamBounded(buf)
    }

    // Keep rolling tail bounded to `inlineLimit` bytes.
    this.chunks.push(buf)
    this.chunkBytes += buf.length
    while (this.chunkBytes > this.inlineLimit && this.chunks.length > 1) {
      const dropped = this.chunks.shift()!
      this.chunkBytes -= dropped.length
    }
    if (this.chunkBytes > this.inlineLimit && this.chunks.length === 1) {
      const only = this.chunks[0]
      let start = only.length - this.inlineLimit
      // Advance past any split UTF-8 continuation bytes so the truncated tail starts on a valid code point.
      while (start < only.length && (only[start] & 0xc0) === 0x80) {
        start += 1
      }
      this.chunks[0] = only.subarray(start)
      this.chunkBytes = this.chunks[0].length
    }
  }

  async finalize(): Promise<{
    outputBytes: number
    truncated: boolean
    outputPreview: string
    outputPath: string | null
  }> {
    if (this.fileStream) {
      const stream = this.fileStream
      this.fileStream = null
      await new Promise<void>((resolve) => {
        if (stream.writableFinished || stream.destroyed) {
          resolve()
          return
        }
        stream.once('finish', () => resolve())
        stream.once('error', () => resolve())
        stream.once('close', () => resolve())
        stream.end()
      })
    }

    const rawTail = Buffer.concat(this.chunks).toString('utf8')
    const sanitizedTail = sanitizeCommandOutput(rawTail)
    const redactedTail = redact(sanitizedTail).trimEnd()
    const truncated = this.totalBytes > this.inlineLimit
    return {
      outputBytes: this.totalBytes,
      truncated,
      outputPreview: redactedTail,
      outputPath: truncated && this.spilled && !this.spillFailed ? this.spillPath : null,
    }
  }
}

/**
 * Default local executor for `bot.command` jobs.
 * Runs the command with shell & env semantics matching Pi's in-turn shell tool,
 * captures bounded output (spilling overflow to `<botHomeDir>/background-jobs/<jobId>.log`),
 * enforces per-job timeout, and kills the entire process tree on timeout or abort.
 */
export async function executeBotBackgroundCommand(
  input: BotBackgroundCommandExecInput,
  platform: NodeJS.Platform = process.platform,
): Promise<BotCommandJobResult> {
  if (input.signal.aborted) {
    throw new Error('aborted')
  }

  const stat = await fs.stat(input.cwd).catch(() => null)
  if (!stat || !stat.isDirectory()) {
    throw new NonRetryableJobError(`Working directory does not exist or is not a directory: ${input.cwd}`, {
      result: {
        status: 'spawn_error',
        exitCode: null,
        signal: null,
        timedOut: false,
        durationMs: 0,
        outputBytes: 0,
        truncated: false,
        outputPreview: '',
        outputPath: null,
        summary: `Invalid working directory: ${input.cwd}`,
      } satisfies BotCommandJobResult,
    })
  }

  const bgDir = path.join(input.botHomeDir, BOT_BACKGROUND_JOBS_DIR_NAME)
  await fs.mkdir(bgDir, { recursive: true })
  const spillPath = path.join(bgDir, `${input.jobId}.log`)

  const shellSpawn = resolveBotBackgroundShell(input.command, input.shellTool, platform)
  const commandFromStdin = shellSpawn.commandTransport === 'stdin'
  const spawnArgs = commandFromStdin ? shellSpawn.args : [...shellSpawn.args, shellSpawn.command]

  const capture = new BackgroundOutputCapture({
    spillPath,
    inlineOutputBytes: input.inlineOutputBytes,
    maxCaptureBytes: input.maxCaptureBytes,
  })

  const startedAt = Date.now()
  let timedOut = false
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null

  const child = spawn(shellSpawn.shell, spawnArgs, {
    cwd: input.cwd,
    detached: platform !== 'win32',
    env: input.env,
    stdio: [commandFromStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  if (commandFromStdin) {
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(shellSpawn.command)
  }

  const onAbort = (): void => {
    if (child.pid) killBackgroundProcessTree(child.pid, platform)
  }

  if (input.signal.aborted) {
    onAbort()
  } else {
    input.signal.addEventListener('abort', onAbort, { once: true })
  }

  if (input.timeoutMs > 0 && Number.isFinite(input.timeoutMs)) {
    timeoutHandle = setTimeout(() => {
      timeoutHandle = null
      if (input.signal.aborted) return
      timedOut = true
      if (child.pid) killBackgroundProcessTree(child.pid, platform)
    }, input.timeoutMs)
    timeoutHandle.unref?.()
  }

  child.stdout?.on('data', (chunk: Buffer) => capture.append(chunk))
  child.stderr?.on('data', (chunk: Buffer) => capture.append(chunk))

  let spawnErr: Error | null = null
  const exitOutcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    let settled = false
    const finish = (code: number | null, sig: NodeJS.Signals | null): void => {
      if (settled) return
      settled = true
      resolve({ code, signal: sig })
    }
    child.once('error', (err) => {
      spawnErr = err
      finish(null, null)
    })
    // Wait for `close` when normal exit, or `exit` if aborted/timed out so detached descendants
    // holding inherited pipes cannot hang cleanup.
    child.once('close', (code, sig) => finish(code, sig))
    child.once('exit', (code, sig) => {
      if (timedOut || input.signal.aborted) {
        // Give buffered stdio pipes a short tick to flush, then resolve.
        const drainTimer = setTimeout(() => finish(code, sig), 75)
        drainTimer.unref?.()
      }
    })
  })

  if (timeoutHandle !== null) {
    clearTimeout(timeoutHandle)
    timeoutHandle = null
  }
  input.signal.removeEventListener('abort', onAbort)

  const durationMs = Math.max(0, Date.now() - startedAt)
  const captured = await capture.finalize()

  if (input.signal.aborted && !timedOut) {
    throw new Error('aborted')
  }

  if (spawnErr) {
    const errObj: Error = spawnErr
    const message = redact(`Failed to start command: ${errObj.message}`)
    const result: BotCommandJobResult = {
      status: 'spawn_error',
      exitCode: null,
      signal: null,
      timedOut: false,
      durationMs,
      ...captured,
      summary: message,
    }
    throw new NonRetryableJobError(message, { result, cause: errObj })
  }

  if (timedOut) {
    const message = `Background command timed out after ${formatDurationBrief(input.timeoutMs)}`
    const result: BotCommandJobResult = {
      status: 'timed_out',
      exitCode: exitOutcome.code,
      signal: exitOutcome.signal,
      timedOut: true,
      durationMs,
      ...captured,
      summary: captured.outputPath ? `${message} · full output saved` : message,
    }
    throw new NonRetryableJobError(message, { result })
  }

  const resolvedExitCode =
    exitOutcome.code ?? (exitOutcome.signal ? 128 + (osConstants.signals[exitOutcome.signal] ?? 0) : 1)
  const summaryParts = [`Exit ${resolvedExitCode} (${formatDurationBrief(durationMs)})`]
  if (captured.outputPath) summaryParts.push('full output saved')
  const result: BotCommandJobResult = {
    status: 'exited',
    exitCode: resolvedExitCode,
    signal: exitOutcome.signal,
    timedOut: false,
    durationMs,
    ...captured,
    summary: summaryParts.join(' · '),
  }

  if (resolvedExitCode !== 0) {
    const reason = exitOutcome.signal
      ? `Command terminated by signal ${exitOutcome.signal} (exit ${resolvedExitCode})`
      : `Command exited with code ${resolvedExitCode}`
    throw new NonRetryableJobError(reason, { result })
  }

  return result
}

function normalizePathForContainment(target: string, platform: NodeJS.Platform = process.platform): string {
  let resolved = path.resolve(target)
  try {
    resolved = realpathSync(resolved)
  } catch {
    // Directory may already be removed; fall back to lexical resolved path.
  }
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved
  return platform === 'win32' || platform === 'darwin' ? trimmed.toLowerCase() : trimmed
}

/** Return true iff `candidate` equals or is a descendant path of `root`. */
export function isPathInsideOrEqual(
  candidate: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normCandidate = normalizePathForContainment(candidate, platform)
  const normRoot = normalizePathForContainment(root, platform)
  if (normCandidate === normRoot) return true
  const sep = platform === 'win32' ? '\\' : '/'
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`
  return normCandidate.startsWith(prefix)
}

function formatWakeExitState(item: BotBackgroundWakeItem): string {
  if (item.state === 'done') {
    return `succeeded (exit code ${item.exitCode ?? 0})`
  }
  if (item.state === 'cancelled') {
    return item.cancelReason ? `cancelled (${item.cancelReason})` : 'cancelled'
  }
  if (item.timedOut) {
    return item.error || 'timed out'
  }
  if (item.exitCode !== null) {
    return item.signal
      ? `failed (exit code ${item.exitCode}, signal ${item.signal})`
      : `failed (exit code ${item.exitCode})`
  }
  return item.error ? `failed (${item.error})` : 'failed'
}

function formatSingleWakeBlock(item: BotBackgroundWakeItem): string {
  const lines = [
    `- Job ID: \`${item.jobId}\``,
    `- Command: \`${truncateInlineCommand(item.command, 400)}\``,
    `- Working directory: \`${item.cwd}\``,
    `- Exit state: ${formatWakeExitState(item)}`,
  ]
  if (item.durationMs !== null) {
    lines.push(`- Duration: ${formatDurationBrief(item.durationMs)}`)
  }
  if (item.error && item.state === 'failed' && !item.timedOut && item.exitCode === null) {
    lines.push(`- Error: ${redact(item.error)}`)
  }
  if (item.outputPreview) {
    lines.push(`- Output${item.truncated ? ' (tail, truncated)' : ''}:`)
    lines.push('```')
    lines.push(item.outputPreview)
    lines.push('```')
  } else {
    lines.push('- Output: (no output)')
  }
  if (item.truncated && item.outputPath) {
    lines.push(`- Full output (${formatByteSize(item.outputBytes)}): \`${item.outputPath}\` (use \`read\` to inspect)`)
  }
  return lines.join('\n')
}

/** Format one or more coalesced background-command completion wakes for delivery to a bot session. */
export function formatBackgroundJobWakeMessage(items: readonly BotBackgroundWakeItem[]): string {
  if (items.length === 0) return ''
  if (items.length === 1) {
    const item = items[0]
    return `Background command job \`${item.jobId}\` finished (${formatWakeExitState(item)}).\n\n${formatSingleWakeBlock(item)}`
  }
  const sections = items.map(
    (item, index) => `### ${index + 1}. Job \`${item.jobId}\` — ${formatWakeExitState(item)}\n${formatSingleWakeBlock(item)}`,
  )
  return `${items.length} background command jobs finished:\n\n${sections.join('\n\n')}`
}

function isBotCommandPayload(value: unknown): value is BotCommandJobPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return typeof rec.botId === 'string' && typeof rec.command === 'string' && typeof rec.cwd === 'string'
}

function parseBotCommandResult(value: unknown): BotCommandJobResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const rec = value as Record<string, unknown>
  if (rec.status !== 'exited' && rec.status !== 'timed_out' && rec.status !== 'spawn_error') return null
  return {
    status: rec.status,
    exitCode: typeof rec.exitCode === 'number' ? rec.exitCode : null,
    signal: typeof rec.signal === 'string' ? rec.signal : null,
    timedOut: rec.timedOut === true,
    durationMs: typeof rec.durationMs === 'number' ? rec.durationMs : 0,
    outputBytes: typeof rec.outputBytes === 'number' ? rec.outputBytes : 0,
    truncated: rec.truncated === true,
    outputPreview: typeof rec.outputPreview === 'string' ? rec.outputPreview : '',
    outputPath: typeof rec.outputPath === 'string' ? rec.outputPath : null,
    summary: typeof rec.summary === 'string' ? rec.summary : '',
  }
}

/** Build the `run_in_background` and `cancel_background` bot-scoped tools. */
export function createBackgroundBotTools(deps: {
  enqueueCommand: (input: {
    botId: string
    botName: string
    homeDir: string
    command: string
    cwd?: string
    timeoutMs?: number
  }) => Promise<
    | { ok: true; jobId: string; command: string; cwd: string; timeoutMs: number; state: string }
    | { ok: false; reason: string }
  >
  cancelCommand: (input: {
    botId: string
    jobId: string
  }) => { ok: true; jobId: string; state: string; alreadyTerminal: boolean; command?: string } | { ok: false; reason: string }
  defaultTimeoutMs: number
  maxTimeoutMs: number
  perBotConcurrency: number
}): BotTool[] {
  const runInBackgroundTool: BotTool = {
    name: 'run_in_background',
    label: 'Run in background',
    category: 'sandbox',
    scope: 'bot',
    workflowEligible: false,
    botEligible: true,
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet:
      'Run a long-running shell command in the background so you can keep responding to the user and get woken when it finishes',
    description:
      `Enqueue a long-running shell command on the durable background jobs service and return immediately with its jobId so your session stays responsive to the user while the command runs. ` +
      `Runs with your working directory (defaults to your home folder; relative cwd resolves against it) and local environment/privileges matching the in-turn bash/powershell tool — background execution is NOT sandboxed. ` +
      `Up to ${deps.perBotConcurrency} background commands run concurrently per bot (excess stays queued). Default timeout is ${Math.round(deps.defaultTimeoutMs / 1000)}s (max ${Math.round(deps.maxTimeoutMs / 1000)}s). ` +
      `When the command finishes, fails, times out, or is cancelled externally, you will be woken automatically with the jobId, exit state, and output summary (large outputs are saved to a log file and referenced by path). ` +
      `Do not block/poll in a loop waiting for it; let the user know it started and continue chatting. Use cancel_background(jobId) to stop a running or queued background job. ` +
      `Note: use run_in_background for shell commands/builds/tests; use start_cli_agent/watch_cli_agent/wait_cli_agent for interactive managed CLI coding agent sessions.`,
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Shell command to execute in the background.',
        },
        cwd: {
          type: 'string',
          description:
            'Optional working directory (absolute path or path relative to this bot’s home folder). Defaults to this bot’s home folder.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: MIN_BOT_BACKGROUND_TIMEOUT_MS,
          maximum: deps.maxTimeoutMs,
          description: `Optional execution timeout in milliseconds (default ${deps.defaultTimeoutMs}, max ${deps.maxTimeoutMs}).`,
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('run_in_background', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { enqueued: false, aborted: true }, isError: true }
      }
      const params = asRecord(args)
      const command = typeof params.command === 'string' ? params.command.trim() : ''
      if (!command) {
        return {
          text: 'Provide a non-empty shell command to run in the background.',
          details: { enqueued: false },
          isError: true,
        }
      }
      let cwd: string | undefined
      if (params.cwd !== undefined) {
        if (typeof params.cwd !== 'string' || !params.cwd.trim()) {
          return {
            text: 'Invalid cwd: provide a non-empty directory path string or omit cwd.',
            details: { enqueued: false },
            isError: true,
          }
        }
        cwd = params.cwd.trim()
      }
      let timeoutMs: number | undefined
      if (params.timeoutMs !== undefined) {
        if (typeof params.timeoutMs !== 'number' || !Number.isFinite(params.timeoutMs)) {
          return {
            text: `Invalid timeoutMs: provide a finite number between ${MIN_BOT_BACKGROUND_TIMEOUT_MS} and ${deps.maxTimeoutMs}.`,
            details: { enqueued: false },
            isError: true,
          }
        }
        const floored = Math.floor(params.timeoutMs)
        if (floored < MIN_BOT_BACKGROUND_TIMEOUT_MS || floored > deps.maxTimeoutMs) {
          return {
            text: `Invalid timeoutMs (${floored}): must be between ${MIN_BOT_BACKGROUND_TIMEOUT_MS} and ${deps.maxTimeoutMs} ms.`,
            details: { enqueued: false },
            isError: true,
          }
        }
        timeoutMs = floored
      }

      const homeDir = ctx.homeDir?.trim()
      if (!ctx.botId || !homeDir) {
        return {
          text: 'run_in_background is only available inside a bot session.',
          details: { enqueued: false },
          isError: true,
        }
      }

      const outcome = await deps.enqueueCommand({
        botId: ctx.botId,
        botName: ctx.botName?.trim() || ctx.botId,
        homeDir,
        command,
        cwd,
        timeoutMs,
      })

      if (!outcome.ok) {
        return {
          text: outcome.reason,
          details: { enqueued: false, reason: outcome.reason },
          isError: true,
        }
      }

      const redactedCmd = truncateInlineCommand(outcome.command, 200)
      return {
        text:
          `Started background command job \`${outcome.jobId}\` (status: ${outcome.state}, timeout: ${formatDurationBrief(outcome.timeoutMs)}).\n` +
          `Working directory: \`${outcome.cwd}\`\n` +
          `Command: \`${redactedCmd}\`\n` +
          `You will be woken automatically when it finishes. Use \`cancel_background\` with jobId \`${outcome.jobId}\` to cancel it.`,
        activityDetail: `${redactedCmd} (${outcome.jobId})`,
        details: {
          enqueued: true,
          jobId: outcome.jobId,
          status: outcome.state,
          cwd: outcome.cwd,
          timeoutMs: outcome.timeoutMs,
        },
      }
    },
  }

  const cancelBackgroundTool: BotTool = {
    name: 'cancel_background',
    label: 'Cancel background job',
    category: 'sandbox',
    scope: 'bot',
    workflowEligible: false,
    botEligible: true,
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Cancel a queued or running background command job started by this bot',
    description:
      'Cancel a queued or running background command job previously started by this bot via run_in_background (delegating to the durable jobs service). Only cancels jobs owned by this bot. Self-cancelled jobs do not trigger a redundant completion wake.',
    parameters: {
      type: 'object',
      properties: {
        jobId: {
          type: 'string',
          description: 'The jobId returned by run_in_background.',
        },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('cancel_background', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { cancelled: false, aborted: true }, isError: true }
      }
      const params = asRecord(args)
      const jobId = typeof params.jobId === 'string' ? params.jobId.trim() : ''
      if (!jobId) {
        return {
          text: 'Provide a non-empty jobId to cancel.',
          details: { cancelled: false },
          isError: true,
        }
      }
      if (!ctx.botId) {
        return {
          text: 'cancel_background is only available inside a bot session.',
          details: { cancelled: false },
          isError: true,
        }
      }

      const outcome = deps.cancelCommand({ botId: ctx.botId, jobId })
      if (!outcome.ok) {
        return {
          text: outcome.reason,
          details: { cancelled: false, jobId, reason: outcome.reason },
          isError: true,
        }
      }

      if (outcome.alreadyTerminal) {
        return {
          text: `Background job \`${outcome.jobId}\` is already ${outcome.state}.`,
          activityDetail: `${outcome.jobId} (already ${outcome.state})`,
          details: {
            cancelled: false,
            alreadyTerminal: true,
            jobId: outcome.jobId,
            state: outcome.state,
          },
        }
      }

      const cmdSuffix = outcome.command ? ` (\`${truncateInlineCommand(outcome.command, 120)}\`)` : ''
      return {
        text: `Cancelled background job \`${outcome.jobId}\`${cmdSuffix}.`,
        activityDetail: `${outcome.jobId}`,
        details: {
          cancelled: true,
          alreadyTerminal: false,
          jobId: outcome.jobId,
          state: outcome.state,
        },
      }
    },
  }

  return [runInBackgroundTool, cancelBackgroundTool]
}

/**
 * Create the durable Bot Background Jobs service coordinating `bot.command`
 * jobs (#105) and `bot.background.wake` completion queues (#103).
 */
export function createBotBackgroundJobsService(
  options: CreateBotBackgroundJobsServiceOptions,
): BotBackgroundJobsService {
  const platform = options.platform ?? process.platform
  const now = options.now ?? Date.now
  const getShellTool = options.getShellTool ?? (() => effectivePiShellTool(undefined, platform))
  const getEnv = options.getEnv ?? buildBotShellEnv
  const perBotConcurrency =
    options.perBotConcurrency !== undefined && Number.isFinite(options.perBotConcurrency) && options.perBotConcurrency >= 1
      ? Math.floor(options.perBotConcurrency)
      : DEFAULT_BOT_BACKGROUND_CONCURRENCY
  const kindConcurrency =
    options.kindConcurrency !== undefined && Number.isFinite(options.kindConcurrency) && options.kindConcurrency >= 1
      ? Math.floor(options.kindConcurrency)
      : Math.max(perBotConcurrency, DEFAULT_BOT_BACKGROUND_KIND_CONCURRENCY)
  const defaultTimeoutMs =
    options.defaultTimeoutMs !== undefined && Number.isFinite(options.defaultTimeoutMs) && options.defaultTimeoutMs >= MIN_BOT_BACKGROUND_TIMEOUT_MS
      ? Math.floor(options.defaultTimeoutMs)
      : DEFAULT_BOT_BACKGROUND_TIMEOUT_MS
  const maxTimeoutMs =
    options.maxTimeoutMs !== undefined && Number.isFinite(options.maxTimeoutMs) && options.maxTimeoutMs >= defaultTimeoutMs
      ? Math.floor(options.maxTimeoutMs)
      : Math.max(defaultTimeoutMs, MAX_BOT_BACKGROUND_TIMEOUT_MS)
  const inlineOutputBytes =
    options.inlineOutputBytes !== undefined && Number.isFinite(options.inlineOutputBytes) && options.inlineOutputBytes >= 256
      ? Math.floor(options.inlineOutputBytes)
      : DEFAULT_BOT_BACKGROUND_INLINE_OUTPUT_BYTES
  const maxCaptureBytes =
    options.maxCaptureBytes !== undefined && Number.isFinite(options.maxCaptureBytes) && options.maxCaptureBytes >= inlineOutputBytes
      ? Math.floor(options.maxCaptureBytes)
      : Math.max(inlineOutputBytes, DEFAULT_BOT_BACKGROUND_MAX_CAPTURE_BYTES)
  const coalesceWindowMs =
    options.coalesceWindowMs !== undefined && Number.isFinite(options.coalesceWindowMs) && options.coalesceWindowMs >= 0
      ? Math.floor(options.coalesceWindowMs)
      : DEFAULT_BOT_BACKGROUND_COALESCE_MS
  const executor: BotBackgroundCommandExecutor =
    options.executor ?? ((input) => executeBotBackgroundCommand(input, platform))

  const suppressedWakeJobIds = new Set<string>()
  const cancelReasonsByJobId = new Map<string, string>()
  const enqueuedTransitionKeys = new Set<string>()

  let registered = false
  let shutDown = false
  let unsubJobChange: (() => void) | null = null
  let wakeConsumer: QueueConsumerHandle | null = null

  function resolveBotDisplayName(botId: string, fallbackName?: string): string {
    const liveName = options.getBotContext(botId)?.botName?.trim()
    if (liveName) return liveName
    const fallback = fallbackName?.trim()
    return fallback || botId
  }

  function rememberTransitionKey(key: string): boolean {
    if (enqueuedTransitionKeys.has(key)) return false
    if (enqueuedTransitionKeys.size > 2_000) {
      // Bound memory while preserving recent deduplication; SQLite dedupeKey handles active durability.
      const first = enqueuedTransitionKeys.values().next().value
      if (first !== undefined) enqueuedTransitionKeys.delete(first)
    }
    enqueuedTransitionKeys.add(key)
    return true
  }

  function handleJobChange(event: JobChangeEvent): void {
    if (shutDown) return
    if (event.job.kind !== BOT_COMMAND_JOB_KIND) return
    if (!isTerminalJobState(event.job.state)) return

    const jobId = event.job.id
    const cancelReason = cancelReasonsByJobId.get(jobId) ?? null
    cancelReasonsByJobId.delete(jobId)

    if (suppressedWakeJobIds.delete(jobId)) {
      return
    }

    const record = options.jobs.get(jobId)
    if (!record || !isBotCommandPayload(record.payload)) return

    const finishedAt = record.finishedAt ?? event.at ?? now()
    const transitionKey = `${jobId}:${record.attempts}:${record.state}:${finishedAt}`
    if (!rememberTransitionKey(transitionKey)) return

    const parsedResult = parseBotCommandResult(record.result)
    const botId = record.payload.botId
    const botName = resolveBotDisplayName(botId, record.payload.botName)
    const durationMs =
      parsedResult?.durationMs ??
      (record.startedAt !== null && record.finishedAt !== null ? Math.max(0, record.finishedAt - record.startedAt) : null)

    const payloadLineage = parseBotQueuedLineage(record.payload.lineage)
    const wakeLineage: BotQueuedLineage | undefined = payloadLineage
      ? {
          ...payloadLineage,
          causeKind: 'background_job',
          causeRef: sanitizeCauseRef(`job:${jobId}`),
        }
      : undefined

    const wakeItem: BotBackgroundWakeItem = {
      botId,
      botName,
      jobId,
      command: redact(record.payload.command),
      cwd: record.payload.cwd,
      state: record.state as 'done' | 'failed' | 'cancelled',
      exitCode: parsedResult?.exitCode ?? null,
      signal: parsedResult?.signal ?? null,
      timedOut: parsedResult?.timedOut ?? false,
      durationMs,
      outputBytes: parsedResult?.outputBytes ?? 0,
      truncated: parsedResult?.truncated ?? false,
      outputPreview: parsedResult?.outputPreview ?? '',
      outputPath: parsedResult?.outputPath ?? null,
      error: record.lastError ? redact(record.lastError) : null,
      cancelReason,
      finishedAt,
      ...(wakeLineage ? { lineage: wakeLineage } : {}),
    }

    try {
      options.queues.push(BOT_BACKGROUND_WAKE_QUEUE, wakeItem, {
        partitionKey: `bot:${botId}`,
        dedupeKey: `bot-bg-wake:${transitionKey}`,
        ...(coalesceWindowMs > 0 ? { delayMs: coalesceWindowMs } : {}),
        maxAttempts: 3,
      })
    } catch (error) {
      log.warn('failed to enqueue bot background completion wake', {
        jobId,
        botId,
        state: record.state,
        error,
      })
    }
  }

  function register(): void {
    if (registered) return
    registered = true

    options.jobs.register<BotCommandJobPayload, BotCommandJobResult>(BOT_COMMAND_JOB_KIND, {
      label: 'Bot background command',
      description: 'Shell command started in the background by a bot',
      concurrency: kindConcurrency,
      concurrencyKey: (payload) => (isBotCommandPayload(payload) ? `bot:${payload.botId}` : null),
      concurrencyPerKey: perBotConcurrency,
      maxAttempts: 1,
      describeTarget: (payload) => {
        if (!isBotCommandPayload(payload)) return null
        const name = resolveBotDisplayName(payload.botId, payload.botName)
        return `${name} · ${truncateInlineCommand(payload.command, 100)}`
      },
      describeResult: (result) => {
        const parsed = parseBotCommandResult(result)
        return parsed?.summary || null
      },
      resolveCreatedBy: (payload) => {
        if (!isBotCommandPayload(payload)) return null
        const botId = payload.botId.trim()
        if (!botId) return null
        const liveName = options.getBotContext(botId)?.botName?.trim()
        const storedName = payload.botName?.trim()
        const botName = liveName || storedName || undefined
        return botName ? { kind: 'bot', botId, botName } : { kind: 'bot', botId }
      },
      handler: async (payload, ctx) => {
        if (!isBotCommandPayload(payload)) {
          throw new NonRetryableJobError('Invalid bot.command job payload.')
        }
        // Prevent silently re-running an arbitrary shell command if it was requeued by app shutdown.
        // Explicit user retries reset attempts to 0 (so attempt === 1) and run normally.
        if (ctx.attempt > 1) {
          throw new NonRetryableJobError('Background command interrupted by application shutdown.')
        }
        const botCtx = options.getBotContext(payload.botId)
        if (!botCtx) {
          throw new NonRetryableJobError(`Owning bot "${payload.botId}" no longer exists.`)
        }
        const effectiveShell = payload.shellTool ?? getShellTool()
        const resolvedTimeout =
          typeof payload.timeoutMs === 'number' && Number.isFinite(payload.timeoutMs) && payload.timeoutMs >= MIN_BOT_BACKGROUND_TIMEOUT_MS
            ? Math.min(maxTimeoutMs, Math.floor(payload.timeoutMs))
            : defaultTimeoutMs

        return executor({
          jobId: ctx.jobId,
          botId: payload.botId,
          botHomeDir: botCtx.homeDir,
          command: payload.command,
          cwd: payload.cwd,
          timeoutMs: resolvedTimeout,
          shellTool: effectiveShell,
          signal: ctx.signal,
          inlineOutputBytes,
          maxCaptureBytes,
          env: getEnv(),
        })
      },
    })

    unsubJobChange = options.jobs.onJobChange(handleJobChange)

    wakeConsumer = options.queues.consume<BotBackgroundWakeItem>(
      BOT_BACKGROUND_WAKE_QUEUE,
      async (message, ctx) => {
        if (shutDown || ctx.signal.aborted) return
        const primary = message.payload
        if (!primary || typeof primary !== 'object' || typeof primary.botId !== 'string' || !primary.botId.trim()) {
          log.warn('dropping malformed bot background wake message', { id: message.id })
          return
        }

        // Coalesce any additional queued wake messages for the same bot into one wake turn.
        // We cancel absorbed siblings ONLY after delivery succeeds so a crash mid-delivery loses nothing.
        const queuedSiblings = options.queues
          .peek<BotBackgroundWakeItem>(BOT_BACKGROUND_WAKE_QUEUE, { state: 'queued', limit: 100 })
          .filter(
            (sibling) =>
              sibling.id !== message.id &&
              sibling.partitionKey === message.partitionKey &&
              sibling.payload &&
              sibling.payload.botId === primary.botId,
          )
          .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))

        const batch: BotBackgroundWakeItem[] = [primary, ...queuedSiblings.map((sibling) => sibling.payload)]
        const outcome = await options.deliverWake(primary.botId, batch)

        if (
          outcome.status === 'dropped_unknown_bot' ||
          outcome.status === 'dropped_no_model' ||
          outcome.status === 'dropped_unavailable'
        ) {
          log.warn('dropping bot background wake for unavailable/dead bot session', {
            botId: primary.botId,
            status: outcome.status,
            reason: outcome.reason,
            jobIds: batch.map((item) => item.jobId),
          })
        }

        for (const sibling of queuedSiblings) {
          try {
            options.queues.cancel(BOT_BACKGROUND_WAKE_QUEUE, sibling.id)
          } catch {
            // Best-effort cleanup; sibling may have been cancelled concurrently.
          }
        }
      },
      {
        concurrency: 4,
        leaseMs: 30_000,
        maxAttempts: 3,
      },
    )
  }

  async function enqueueCommand(input: {
    botId: string
    botName: string
    homeDir: string
    command: string
    cwd?: string
    timeoutMs?: number
  }): Promise<
    | { ok: true; jobId: string; command: string; cwd: string; timeoutMs: number; state: string }
    | { ok: false; reason: string }
  > {
    if (shutDown) {
      return { ok: false, reason: 'Background jobs service is shutting down.' }
    }
    const resolvedCwd = input.cwd ? path.resolve(input.homeDir, input.cwd) : path.resolve(input.homeDir)
    const stat = await fs.stat(resolvedCwd).catch(() => null)
    if (!stat || !stat.isDirectory()) {
      return {
        ok: false,
        reason: `Working directory does not exist or is not a directory: ${resolvedCwd}`,
      }
    }

    const timeoutMs = input.timeoutMs ?? defaultTimeoutMs
    const activeParentLineage = options.getActiveTurnLineage?.(input.botId) ?? null
    const jobLineage = activeParentLineage
      ? createChildQueuedLineage({
          parent: activeParentLineage,
          parentBotId: input.botId,
          parentBotName: input.botName,
          causeKind: 'background_job',
          causeRef: null,
          now: now(),
        })
      : undefined
    const payload: BotCommandJobPayload = {
      botId: input.botId,
      botName: input.botName,
      command: input.command,
      cwd: resolvedCwd,
      timeoutMs,
      shellTool: getShellTool(),
      ...(jobLineage ? { lineage: jobLineage } : {}),
    }

    try {
      const { job } = options.jobs.enqueue(BOT_COMMAND_JOB_KIND, payload, {
        maxAttempts: 1,
        createdBy: {
          kind: 'bot',
          botId: input.botId,
          ...(input.botName?.trim() ? { botName: input.botName.trim() } : {}),
        },
      })
      return {
        ok: true,
        jobId: job.id,
        command: input.command,
        cwd: resolvedCwd,
        timeoutMs,
        state: job.state,
      }
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  function cancelCommand(input: {
    botId: string
    jobId: string
  }): { ok: true; jobId: string; state: string; alreadyTerminal: boolean; command?: string } | { ok: false; reason: string } {
    if (shutDown) {
      return { ok: false, reason: 'Background jobs service is shutting down.' }
    }
    const record = options.jobs.get(input.jobId)
    if (!record || record.kind !== BOT_COMMAND_JOB_KIND || !isBotCommandPayload(record.payload)) {
      return {
        ok: false,
        reason: `Background job "${input.jobId}" was not found.`,
      }
    }
    if (record.payload.botId !== input.botId) {
      return {
        ok: false,
        reason: `Access denied: background job "${input.jobId}" belongs to another bot.`,
      }
    }
    if (isTerminalJobState(record.state)) {
      return {
        ok: true,
        jobId: record.id,
        state: record.state,
        alreadyTerminal: true,
        command: record.payload.command,
      }
    }

    suppressedWakeJobIds.add(record.id)
    try {
      const cancelled = options.jobs.cancel(record.id)
      if (!cancelled) {
        suppressedWakeJobIds.delete(record.id)
        return { ok: false, reason: `Background job "${input.jobId}" was not found.` }
      }
      return {
        ok: true,
        jobId: cancelled.id,
        state: cancelled.state,
        alreadyTerminal: false,
        command: record.payload.command,
      }
    } catch (error) {
      suppressedWakeJobIds.delete(record.id)
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  function listActiveBotCommandJobs(): JobRecord<BotCommandJobPayload>[] {
    try {
      return options.jobs
        .list({ kinds: [BOT_COMMAND_JOB_KIND], states: ['queued', 'running'], limit: 1_000 })
        .filter((job): job is JobRecord<BotCommandJobPayload> => isBotCommandPayload(job.payload))
    } catch {
      return []
    }
  }

  function hasActiveJobsForBot(botId: string): boolean {
    const trimmed = botId.trim()
    if (!trimmed || shutDown) return false
    return listActiveBotCommandJobs().some((job) => job.payload.botId === trimmed)
  }

  function cancelJobsForBot(botId: string): number {
    const trimmed = botId.trim()
    if (!trimmed || shutDown) return 0
    let cancelledCount = 0
    for (const job of listActiveBotCommandJobs()) {
      if (job.payload.botId !== trimmed) continue
      suppressedWakeJobIds.add(job.id)
      try {
        const res = options.jobs.cancel(job.id)
        if (res?.state === 'cancelled') cancelledCount += 1
        else suppressedWakeJobIds.delete(job.id)
      } catch {
        suppressedWakeJobIds.delete(job.id)
      }
    }
    return cancelledCount
  }

  function cancelJobsForWorktree(worktreePath: string): number {
    const trimmed = worktreePath.trim()
    if (!trimmed || shutDown) return 0
    let cancelledCount = 0
    for (const job of listActiveBotCommandJobs()) {
      if (!isPathInsideOrEqual(job.payload.cwd, trimmed, platform)) continue
      cancelReasonsByJobId.set(job.id, `Worktree removed: ${trimmed}`)
      try {
        const res = options.jobs.cancel(job.id)
        if (res?.state === 'cancelled') cancelledCount += 1
        else cancelReasonsByJobId.delete(job.id)
      } catch {
        cancelReasonsByJobId.delete(job.id)
      }
    }
    return cancelledCount
  }

  function registerTools(registry: BotToolRegistry): void {
    registry.registerAll(
      createBackgroundBotTools({
        enqueueCommand,
        cancelCommand,
        defaultTimeoutMs,
        maxTimeoutMs,
        perBotConcurrency,
      }),
    )
  }

  function shutdown(): void {
    if (shutDown) return
    shutDown = true
    unsubJobChange?.()
    unsubJobChange = null
    if (wakeConsumer) {
      const handle = wakeConsumer
      wakeConsumer = null
      void handle.stop({ waitForInFlight: false, releaseInFlight: true }).catch(() => undefined)
    }
    suppressedWakeJobIds.clear()
    cancelReasonsByJobId.clear()
    enqueuedTransitionKeys.clear()
  }

  return {
    register,
    registerTools,
    cancelJobsForBot,
    hasActiveJobsForBot,
    cancelJobsForWorktree,
    shutdown,
  }
}
