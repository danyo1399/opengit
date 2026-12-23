import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { GitProgress, ProgressCallback } from '../types'

export interface RunOptions {
  /** Extra environment; `undefined` removes a variable. */
  env?: Record<string, string | undefined>
  /** Bytes or text written to stdin. */
  input?: string | Buffer
  /** Resolve with the exit code instead of throwing a GitError. */
  allowFailure?: boolean
  encoding?: 'utf8' | 'buffer'
  /** Called with stderr chunks as they arrive (progress output). */
  onStderr?: (chunk: string) => void
  timeoutMs?: number
}

export interface RunResult {
  exitCode: number
  stdout: string
  stderr: string
  durationMs: number
}

/** Overrides applied to every git invocation; `undefined` removes a variable. */
const baseEnv: Record<string, string | undefined> = {
  // Stable, parseable output regardless of the user's locale.
  LC_ALL: 'C',
  // Never hang on a credential prompt: the app handles auth failures itself.
  GIT_TERMINAL_PROMPT: '0',
  // Accept git's default message when a command opens an editor; the app
  // always supplies commit and tag messages explicitly.
  GIT_EDITOR: 'true',
  // Frequent status calls must not take optional locks and contend with git
  // commands the user runs in a terminal.
  GIT_OPTIONAL_LOCKS: '0',
  // The app is itself sometimes launched from inside a repository or a hook
  // (e.g. from a terminal). Those variables would redirect every command to
  // that other repository, so they never reach git.
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_PREFIX: undefined,
  GIT_NAMESPACE: undefined,
}

let gitBinary = 'git'

/** What became of one git command, as handed to the listener of `onGitCommand`. */
export interface GitCommandRecord {
  cwd: string
  args: string[]
  /** Null when the process was killed, e.g. on a timeout. */
  exitCode: number | null
  signal: string | null
  durationMs: number
  /** Whether the caller asked for a failure to be returned rather than thrown. */
  allowFailure: boolean
  stdoutBytes: number
  stderr: string
  /** The beginning of stdout, kept only for a command that failed. */
  stdoutHead: string
  inputBytes: number
  /** The spawn error's message (git not found, timed out, output too large), if any. */
  error: string
}

let commandListener: ((record: GitCommandRecord) => void) | null = null

/**
 * Be told of every git command the engine runs once it has ended, for a
 * diagnostic log. The listener must not throw; one that does is ignored.
 */
export function onGitCommand(listener: ((record: GitCommandRecord) => void) | null): void {
  commandListener = listener
}

function report(record: GitCommandRecord): void {
  if (!commandListener) return
  try {
    commandListener(record)
  } catch {
    // Logging never breaks a git command.
  }
}

const byteLength = (value: string | Buffer | undefined): number =>
  value === undefined ? 0 : typeof value === 'string' ? Buffer.byteLength(value) : value.length

/** Point the engine at a specific git executable (used by the desktop app). */
export function setGitBinary(bin: string): void {
  gitBinary = bin
}

/** Return the currently configured git executable path or command name. */
export function getGitBinary(): string {
  return gitBinary
}

/**
 * Environment defaults for every command; `undefined` removes a variable.
 * Read when each command runs, so a change reaches repositories opened before it.
 */
export function setGitEnv(env: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(env)) {
    baseEnv[key] = value
  }
}

export class GitError extends Error {
  override name = 'GitError'

  constructor(
    message: string,
    readonly args: string[],
    readonly exitCode: number | null,
    readonly stdout: string,
    readonly stderr: string,
    readonly cwd: string,
  ) {
    super(message)
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      args: this.args,
      exitCode: this.exitCode,
      stdout: this.stdout,
      stderr: this.stderr,
      cwd: this.cwd,
    }
  }
}

export class GitNotFoundError extends GitError {
  override name = 'GitNotFoundError'

  constructor(
    readonly binary: string,
    args: string[],
    cwd: string,
    readonly code?: string,
    detail?: string,
  ) {
    const message =
      code === 'EACCES'
        ? `Git executable "${binary}" is not executable (permission denied).`
        : `Git executable "${binary}" could not be found. Install Git or configure its path in Preferences › Git.`
    super(message, args, null, '', detail ?? '', cwd)
  }

  override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      binary: this.binary,
      code: this.code,
    }
  }
}

function spawnBinaryError(error: unknown, exitCode: number | null): NodeJS.ErrnoException | null {
  if (!error || typeof error !== 'object') return null
  // A process that actually ran and exited has a non-negative exit code; Node reports
  // spawn failures with `exitCode === null` or a negative libuv errno (e.g. -2, -13).
  if (exitCode !== null && exitCode >= 0) return null
  const errno = error as NodeJS.ErrnoException
  return errno.code === 'ENOENT' || errno.code === 'EACCES' ? errno : null
}

export interface OpenRepoOptions {
  /** Environment applied to every command run in this repo. */
  env?: Record<string, string | undefined>
}

/**
 * A handle to a git repository. All engine functions take a `Repo` as their
 * first argument.
 */
export class Repo {
  /** Working tree root; for bare repos this is the git directory. */
  readonly rootDir: string
  /** `.git` directory of this worktree. */
  readonly gitDir: string
  /** Git directory shared by all worktrees. */
  readonly commonDir: string
  readonly isBare: boolean
  /** True when this is a linked (non-main) worktree. */
  readonly isLinkedWorktree: boolean

  private env: Record<string, string | undefined>
  private lock: Promise<unknown> = Promise.resolve()

  constructor(options: {
    rootDir: string
    gitDir: string
    commonDir: string
    isBare: boolean
    isLinkedWorktree: boolean
    env?: Record<string, string | undefined>
  }) {
    this.rootDir = options.rootDir
    this.gitDir = options.gitDir
    this.commonDir = options.commonDir
    this.isBare = options.isBare
    this.isLinkedWorktree = options.isLinkedWorktree
    this.env = { ...options.env }
  }

  /** Replace the per-repo environment, layered over the defaults of `setGitEnv`. */
  setEnv(env: Record<string, string | undefined>): void {
    this.env = { ...env }
  }

  /** Run a git command in this repository. */
  async run(args: string[], options: RunOptions = {}): Promise<RunResult> {
    return execute(this.rootDir, args, buildEnv({ ...baseEnv, ...this.env }, options.env), options)
  }

  /** Trimmed stdout; throws on failure. */
  async text(args: string[], options: RunOptions = {}): Promise<string> {
    const result = await this.run(args, options)
    return result.stdout.trim()
  }

  /** Stdout split into lines, without a trailing empty line. */
  async lines(args: string[], options: RunOptions = {}): Promise<string[]> {
    const result = await this.run(args, options)
    const out = result.stdout
    return (out.endsWith('\n') ? out.slice(0, -1) : out).split('\n')
  }

  /**
   * Run mutating commands one at a time. Commands queued with `mutate` never
   * run concurrently with each other.
   */
  mutate<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lock.then(fn, fn)
    this.lock = next.catch(() => undefined)
    return next
  }

  /** Path of a file inside this worktree's git directory. */
  gitPath(...parts: string[]): string {
    return path.join(this.gitDir, ...parts)
  }

  /** Path of a file inside the shared git directory. */
  commonPath(...parts: string[]): string {
    return path.join(this.commonDir, ...parts)
  }

  /** UTF-8 content of a small text file (state files inside `.git`), or null when missing. */
  async readFileMaybe(file: string, maxBytes = 1024 * 1024): Promise<string | null> {
    try {
      const content = await fs.readFile(file, 'utf8')
      return content.length > maxBytes ? content.slice(0, maxBytes) : content
    } catch {
      return null
    }
  }

  async exists(file: string): Promise<boolean> {
    try {
      await fs.access(file)
      return true
    } catch {
      return false
    }
  }
}

/**
 * The environment for one git command: the process environment, so git can
 * find the user's credential helpers, SSH and LFS, with the defaults and then
 * the per-command overrides layered on top. `undefined` removes a variable.
 */
function buildEnv(
  base: Record<string, string | undefined>,
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries({ ...process.env, ...base, ...extra })) {
    if (value !== undefined) env[key] = value
  }
  return env
}

/**
 * Run git in `dir`. Rejects with a GitError carrying the command's output,
 * unless `allowFailure` is set.
 */
async function execute(
  cwd: string,
  args: string[],
  env: Record<string, string>,
  options: RunOptions,
): Promise<RunResult> {
  const started = Date.now()
  return new Promise<RunResult>((resolve, reject) => {
    const child = execFile(
      gitBinary,
      ['-c', 'core.quotepath=false', '-C', cwd, ...args],
      {
        cwd,
        env,
        encoding: options.encoding ?? 'utf8',
        maxBuffer: 512 * 1024 * 1024,
        timeout: options.timeoutMs,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const result: RunResult = {
          exitCode: child.exitCode ?? (error ? 1 : 0),
          stdout: stdout as string,
          stderr: stderr as string,
          durationMs: Date.now() - started,
        }
        // A killed or timeout'd process has no exit code; treat it as a failure.
        const failed = result.exitCode !== 0 || (error !== null && error !== undefined)
        if (commandListener) {
          const stderrText = typeof stderr === 'string' ? stderr : (stderr as Buffer | undefined)?.toString('utf8') ?? ''
          const stdoutText = failed ? (typeof stdout === 'string' ? stdout : (stdout as Buffer | undefined)?.toString('utf8') ?? '') : ''
          report({
            cwd,
            args,
            exitCode: child.exitCode,
            signal: child.signalCode,
            durationMs: result.durationMs,
            allowFailure: options.allowFailure === true,
            stdoutBytes: byteLength(stdout as string | Buffer),
            stderr: stderrText,
            stdoutHead: stdoutText.slice(0, 2000),
            inputBytes: byteLength(options.input),
            error: error?.message ?? '',
          })
        }
        const spawnErr = spawnBinaryError(error, child.exitCode)
        if (spawnErr) {
          void fs
            .stat(cwd)
            .then((stat) => stat.isDirectory())
            .catch(() => false)
            .then((cwdExists) => {
              if (cwdExists) {
                reject(new GitNotFoundError(gitBinary, args, cwd, spawnErr.code, spawnErr.message))
              } else if (options.allowFailure) {
                resolve(result)
              } else {
                reject(
                  new GitError(
                    (result.stderr || result.stdout || '').trim() || error?.message || `git exited with code ${result.exitCode}`,
                    args,
                    result.exitCode,
                    result.stdout,
                    result.stderr,
                    cwd,
                  ),
                )
              }
            })
          return
        }
        if (failed && !options.allowFailure) {
          reject(
            new GitError(
              (result.stderr || result.stdout || '').trim() || error?.message || `git exited with code ${result.exitCode}`,
              args,
              result.exitCode,
              result.stdout,
              result.stderr,
              cwd,
            ),
          )
        } else {
          resolve(result)
        }
      },
    )
    if (options.onStderr) {
      child.stderr?.on('data', (chunk: Buffer) => options.onStderr?.(chunk.toString('utf8')))
    }
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(options.input)
  })
}

/** Run git outside any repository, e.g. `git ls-remote <url>` or `git clone`. */
export async function runGit(args: string[], options: RunOptions = {}): Promise<RunResult> {
  return execute(process.cwd(), args, buildEnv(baseEnv, options.env), options)
}

/**
 * Resolve `dir` (or any directory inside it) to a repository. Returns null when
 * `dir` is not inside a git repository.
 */
export async function openRepo(
  dir: string,
  options: OpenRepoOptions = {},
): Promise<Repo | null> {
  if (!(await fs.stat(dir).catch(() => null))?.isDirectory()) return null
  const env = buildEnv(baseEnv, options.env)
  const probe = (args: string[]): Promise<{ code: number; out: string }> =>
    new Promise((resolve, reject) => {
      const started = Date.now()
      const child = execFile(
        gitBinary,
        ['-C', dir, ...args],
        { cwd: dir, env, encoding: 'utf8', windowsHide: true },
        (error, stdout, stderr) => {
          report({
            cwd: dir,
            args,
            exitCode: child.exitCode,
            signal: child.signalCode,
            durationMs: Date.now() - started,
            allowFailure: true,
            stdoutBytes: byteLength(stdout),
            stderr: stderr ?? '',
            stdoutHead: error ? (stdout ?? '').slice(0, 2000) : '',
            inputBytes: 0,
            error: error?.message ?? '',
          })
          const spawnErr = spawnBinaryError(error, child.exitCode)
          if (spawnErr) {
            reject(new GitNotFoundError(gitBinary, args, dir, spawnErr.code, spawnErr.message))
            return
          }
          resolve({ code: error ? (child.exitCode ?? 1) : 0, out: stdout.trim() })
        },
      )
      child.stdin?.on('error', () => undefined)
      child.stdin?.end()
    })

  const full = await probe(['rev-parse', '--path-format=absolute', '--git-dir', '--is-bare-repository', '--git-common-dir', '--show-toplevel'])
  if (full.code === 0 && full.out) {
    const [rawGitDir, isBareStr, rawCommon, rawTopLevel] = full.out.split(/\r?\n/)
    if (!rawGitDir) return null
    const isBare = isBareStr === 'true'
    const [gitDir, commonDir, topLevel] = await Promise.all([
      realPath(rawGitDir),
      !isBare && rawCommon ? realPath(rawCommon) : Promise.resolve(''),
      !isBare && rawTopLevel ? realPath(rawTopLevel) : Promise.resolve(''),
    ])
    if (isBare) {
      return new Repo({ rootDir: gitDir, gitDir, commonDir: gitDir, isBare: true, isLinkedWorktree: false, env: options.env })
    }
    const resolvedCommon = commonDir || gitDir
    const rootDir = topLevel || path.dirname(gitDir)
    return new Repo({
      rootDir,
      gitDir,
      commonDir: resolvedCommon,
      isBare: false,
      isLinkedWorktree: resolvedCommon !== gitDir,
      env: options.env,
    })
  }

  const fallback = await probe(['rev-parse', '--path-format=absolute', '--git-dir', '--is-bare-repository', '--git-common-dir'])
  if (fallback.code !== 0 || !fallback.out) return null
  const [rawGitDir, isBareStr, rawCommon] = fallback.out.split(/\r?\n/)
  if (!rawGitDir) return null
  const isBare = isBareStr === 'true'
  const gitDir = await realPath(rawGitDir)
  if (isBare) {
    return new Repo({ rootDir: gitDir, gitDir, commonDir: gitDir, isBare: true, isLinkedWorktree: false, env: options.env })
  }
  const commonDir = rawCommon ? await realPath(rawCommon) : gitDir
  return new Repo({
    rootDir: path.dirname(gitDir),
    gitDir,
    commonDir,
    isBare: false,
    isLinkedWorktree: commonDir !== gitDir,
    env: options.env,
  })
}

async function realPath(file: string): Promise<string> {
  try {
    return (await fs.realpath(file)).normalize()
  } catch {
    return path.normalize(file)
  }
}

/**
 * Translate `--progress` output on stderr into structured progress updates.
 */
export function trackProgress(onProgress?: ProgressCallback): ((chunk: string) => void) | undefined {
  if (!onProgress) return undefined
  const seen = new Set<string>()
  let buffer = ''
  return (chunk) => {
    buffer += chunk
    const parts = buffer.split(/[\r\n]+/)
    buffer = parts.pop() ?? ''
    for (const line of parts) {
      const text = line.trim()
      if (!text || seen.has(text)) continue
      seen.add(text)
      const progress = parseProgressLine(text)
      if (progress) onProgress(progress)
    }
  }
}

/** Parse a line such as `Receiving objects:  45% (453/1000), 12.34 MiB | 4.00 MiB/s`. */
export function parseProgressLine(line: string): GitProgress | null {
  const match = /^([^:,%]{1,60}?):\s+(\d{1,3})%\s*(\(([^)]*)\))?(.*)$/.exec(line)
  if (!match) return null
  const percent = Number(match[2])
  if (!Number.isFinite(percent) || percent > 100) return null
  return { phase: match[1].trim(), percent, text: line }
}
