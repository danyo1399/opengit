import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AGENTS, shellQuote } from '../shared/agents'
import {
  ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV,
  DEFAULT_ANTIGRAVITY_VERSION_POLICY,
  evaluateAntigravityVersion,
  parseAntigravityVersion,
  type AntigravityVersionPolicy,
} from '../shared/antigravityVersion'
import { MIN_GIT_VERSION, compareGitVersion, formatParsedGitVersion, isSupportedGitVersion, parseGitVersion } from '../shared/gitStatus'
import { CUSTOM_TERMINAL, renderCustomTerminalArgs } from '../shared/terminals'
import type { AgentInfo, CustomTerminalConfig, EditorInfo, GitStatus, TerminalInfo } from '../shared/types'

export { MIN_GIT_VERSION, compareGitVersion, isSupportedGitVersion, parseGitVersion }

/**
 * GUI apps inherit a minimal PATH. These directories cover the usual install
 * locations of the tools opengit looks for.
 */
const COMMON_BIN_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  path.join(os.homedir(), '.local/bin'),
  path.join(os.homedir(), 'bin'),
  path.join(os.homedir(), '.local/share/mise/shims'),
  path.join(os.homedir(), '.asdf/shims'),
  '/snap/bin',
  '/usr/bin',
  '/bin',
]

let searchPathPromise: Promise<string> | null = null

function augmentPath(base: string): string {
  const toolboxDirs =
    process.platform === 'darwin'
      ? [path.join(os.homedir(), 'Library/Application Support/JetBrains/Toolbox/scripts')]
      : process.platform === 'win32'
        ? process.env.LOCALAPPDATA
          ? [path.win32.join(process.env.LOCALAPPDATA, 'JetBrains', 'Toolbox', 'scripts')]
          : []
        : [path.join(os.homedir(), '.local/share/JetBrains/Toolbox/scripts')]
  const extraDirs = process.platform === 'win32' ? toolboxDirs : [...COMMON_BIN_DIRS, ...toolboxDirs]
  const dirs = [...base.split(path.delimiter), ...extraDirs].filter(Boolean)
  return [...new Set(dirs)].join(path.delimiter)
}

/** Ask the login shell for its PATH, as a user's terminal would see it. */
function resolveShellPath(): Promise<string> {
  if (process.platform === 'win32') return Promise.resolve(process.env.PATH ?? '')
  const shell = process.env.SHELL ?? '/bin/sh'
  return new Promise((resolve) => {
    execFile(
      shell,
      ['-ilc', 'printf "%s" "$PATH"'],
      { timeout: 4000, encoding: 'utf8', windowsHide: true },
      (error, stdout) => {
        const last = stdout.trim().split('\n').pop() ?? ''
        resolve(!error && last.includes(path.delimiter) ? last : process.env.PATH ?? '')
      },
    ).stdin?.end()
  })
}

/** PATH used to locate git, gh, terminals and editors. Resolved once unless `refresh` is set. */
export function getSearchPath(options?: { refresh?: boolean }): Promise<string> {
  if (options?.refresh) {
    searchPathPromise = null
  }
  if (!searchPathPromise) {
    searchPathPromise = resolveShellPath()
      .then(augmentPath)
      .catch(() => augmentPath(process.env.PATH ?? ''))
  }
  return searchPathPromise
}

export interface GitVersionProbeResult {
  ok: boolean
  stdout: string
  stderr: string
  errorCode?: string
  errorMessage?: string
}

export interface AntigravityVersionProbeResult {
  ok: boolean
  stdout: string
  stderr: string
  errorCode?: string
  errorMessage?: string
}

export interface ToolingEnv {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  homeDir: string
  searchPath: (options?: { refresh?: boolean }) => Promise<string>
  isFile: (filePath: string) => Promise<boolean>
  isExecutable: (filePath: string) => Promise<boolean>
  exists: (targetPath: string) => Promise<boolean>
  readDir: (dirPath: string) => Promise<string[]>
  statFile?: (filePath: string) => Promise<{ mtimeMs: number; size: number } | null>
  execGitVersion?: (bin: string) => Promise<GitVersionProbeResult>
  execAntigravityVersion?: (bin: string) => Promise<AntigravityVersionProbeResult>
  hasMacXcodeClt?: () => Promise<boolean>
}

export interface EditorLaunch {
  command: string
  args: string[]
}

export interface TerminalLaunch {
  command: string
  args: string[]
}

export interface TerminalLaunchOptions {
  command?: string
  env?: Record<string, string>
  customTerminal?: CustomTerminalConfig
  scriptPath?: string
  warpLaunchName?: string
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile()
  } catch {
    return false
  }
}

async function isExecutable(file: string): Promise<boolean> {
  if (!(await isFile(file))) return false
  try {
    await fs.access(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function exists(file: string): Promise<boolean> {
  return fs
    .access(file)
    .then(() => true)
    .catch(() => false)
}

export const defaultToolingEnv: ToolingEnv = {
  platform: process.platform,
  env: process.env,
  homeDir: os.homedir(),
  searchPath: getSearchPath,
  isFile,
  isExecutable,
  exists,
  readDir: (dirPath) => fs.readdir(dirPath).catch(() => []),
}

async function findAllExecutablesIn(name: string, env: ToolingEnv, options?: { refreshPath?: boolean }): Promise<string[]> {
  const isWin = env.platform === 'win32'
  const p = isWin ? path.win32 : path.posix
  const delim = isWin ? ';' : ':'
  const check = isWin ? env.isFile : env.isExecutable
  if (p.isAbsolute(name)) return (await check(name)) ? [name] : []
  const suffixes = isWin ? ['', '.exe', '.cmd', '.bat'] : ['']
  const found: string[] = []
  const seen = new Set<string>()
  const add = (file: string): void => {
    const key = isWin ? file.toLowerCase() : file
    if (!seen.has(key)) {
      seen.add(key)
      found.push(file)
    }
  }
  for (const dir of (await env.searchPath({ refresh: options?.refreshPath })).split(delim)) {
    if (!dir) continue
    for (const suffix of suffixes) {
      const file = p.join(dir, `${name}${suffix}`)
      if (await check(file)) add(file)
    }
  }
  return found
}

async function findExecutableIn(name: string, env: ToolingEnv, options?: { refreshPath?: boolean }): Promise<string | null> {
  const matches = await findAllExecutablesIn(name, env, options)
  return matches[0] ?? null
}

/** Absolute path of an executable, or null when it is not installed. */
export async function findExecutable(name: string): Promise<string | null> {
  return findExecutableIn(name, defaultToolingEnv)
}

/** Format a Windows `cmd.exe /d /s /c` command line quoting batch file paths and arguments with spaces. */
export function winBatchCommandLine(command: string, args: string[]): string {
  const quote = (value: string) => `"${value.replaceAll('"', '')}"`
  return `"${[command, ...args].map(quote).join(' ')}"`
}

/** Start a program without keeping it attached to opengit. */
export function runDetached(
  command: string,
  args: string[],
  cwd: string,
  options: { windowsHide?: boolean; env?: NodeJS.ProcessEnv } = {},
): void {
  const windowsHide = options.windowsHide ?? true
  // Windows wrappers such as `code.cmd` run through cmd.exe; quote both command and arguments.
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const comspec = process.env.ComSpec ?? 'cmd.exe'
    const child = spawn(comspec, ['/d', '/s', '/c', winBatchCommandLine(command, args)], {
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide,
      windowsVerbatimArguments: true,
      ...(options.env ? { env: options.env } : {}),
    })
    child.on('error', () => undefined)
    child.unref()
    return
  }
  const child = spawn(command, args, {
    cwd,
    detached: true,
    stdio: 'ignore',
    windowsHide,
    ...(options.env ? { env: options.env } : {}),
  })
  child.on('error', () => undefined)
  child.unref()
}

export const ANTIGRAVITY_VERSION_PROBE_TIMEOUT_MS = 3_000
export const ANTIGRAVITY_VERSION_CACHE_TTL_MS = 10_000

interface CachedAntigravityVersionEntry {
  mtimeMs: number | null
  size: number | null
  expiresAt: number
  version: string | null
}

const antigravityVersionCache = new Map<string, CachedAntigravityVersionEntry>()
const antigravityVersionInFlight = new Map<string, Promise<string | null>>()

/** Clear cached `agy --version` probe entries (intended for tests and explicit refreshes). */
export function clearAntigravityVersionCache(): void {
  antigravityVersionCache.clear()
  antigravityVersionInFlight.clear()
}

async function defaultStatFile(filePath: string): Promise<{ mtimeMs: number; size: number } | null> {
  try {
    const st = await fs.stat(filePath)
    return { mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return null
  }
}

function defaultExecAntigravityVersion(
  bin: string,
  platform: NodeJS.Platform = process.platform,
): Promise<AntigravityVersionProbeResult> {
  const probeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    LC_ALL: 'C',
    [ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV]: '1',
  }
  return new Promise((resolve) => {
    const onDone = (error: Error | null, stdout: string, stderr: string): void => {
      const errno = error as NodeJS.ErrnoException | null
      resolve({
        ok: !error,
        stdout: stdout ?? '',
        stderr: stderr ?? '',
        ...(errno?.code !== undefined ? { errorCode: String(errno.code) } : {}),
        ...(error?.message ? { errorMessage: error.message } : {}),
      })
    }
    if (platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
      const comspec = process.env.ComSpec ?? 'cmd.exe'
      execFile(
        comspec,
        ['/d', '/s', '/c', winBatchCommandLine(bin, ['--version'])],
        {
          encoding: 'utf8',
          timeout: ANTIGRAVITY_VERSION_PROBE_TIMEOUT_MS,
          windowsHide: true,
          windowsVerbatimArguments: true,
          env: probeEnv,
        },
        onDone,
      ).stdin?.end()
      return
    }
    execFile(
      bin,
      ['--version'],
      {
        encoding: 'utf8',
        timeout: ANTIGRAVITY_VERSION_PROBE_TIMEOUT_MS,
        windowsHide: true,
        env: probeEnv,
      },
      onDone,
    ).stdin?.end()
  })
}

export interface ProbeAntigravityVersionOptions {
  platform?: NodeJS.Platform
  execVersion?: (bin: string) => Promise<AntigravityVersionProbeResult>
  statFile?: (filePath: string) => Promise<{ mtimeMs: number; size: number } | null>
  now?: () => number
  forceRefresh?: boolean
}

/**
 * Probe `agy --version` with a 3 s timeout and path+mtime/TTL caching so hot
 * `listAgents()` / availability checks do not incur repeated spawn latency.
 * Degrades cleanly to `null` on timeout, error, or unparseable output.
 */
export async function probeAntigravityVersion(
  binPath: string,
  options: ProbeAntigravityVersionOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform
  const now = options.now ?? Date.now
  const statFn = options.statFile ?? defaultStatFile
  const execFn = options.execVersion ?? ((bin: string) => defaultExecAntigravityVersion(bin, platform))
  const cacheKey = platform === 'win32' ? binPath.toLowerCase() : binPath

  const meta = await statFn(binPath).catch(() => null)
  const nowMs = now()
  const cached = antigravityVersionCache.get(cacheKey)
  if (
    !options.forceRefresh &&
    cached &&
    cached.expiresAt > nowMs &&
    (meta === null ||
      cached.mtimeMs === null ||
      (cached.mtimeMs === meta.mtimeMs && cached.size === meta.size))
  ) {
    return cached.version
  }

  const existingInFlight = antigravityVersionInFlight.get(cacheKey)
  if (!options.forceRefresh && existingInFlight) {
    return existingInFlight
  }

  const run = (async (): Promise<string | null> => {
    try {
      const res = await execFn(binPath)
      const parsed = res.ok ? parseAntigravityVersion(res.stdout) : null
      const version = parsed?.raw ?? null
      antigravityVersionCache.set(cacheKey, {
        mtimeMs: meta?.mtimeMs ?? null,
        size: meta?.size ?? null,
        expiresAt: now() + ANTIGRAVITY_VERSION_CACHE_TTL_MS,
        version,
      })
      return version
    } catch {
      antigravityVersionCache.set(cacheKey, {
        mtimeMs: meta?.mtimeMs ?? null,
        size: meta?.size ?? null,
        expiresAt: now() + ANTIGRAVITY_VERSION_CACHE_TTL_MS,
        version: null,
      })
      return null
    }
  })()

  antigravityVersionInFlight.set(cacheKey, run)
  void run.finally(() => {
    if (antigravityVersionInFlight.get(cacheKey) === run) {
      antigravityVersionInFlight.delete(cacheKey)
    }
  })
  return run
}

export interface ListAgentsOptions {
  env?: ToolingEnv
  versionPolicy?: AntigravityVersionPolicy
  now?: () => number
  forceVersionRefresh?: boolean
}

/** The coding agents that can be started in the terminal, and which of them are installed. */
export async function listAgents(options: ListAgentsOptions = {}): Promise<AgentInfo[]> {
  const env = options.env ?? defaultToolingEnv
  const policy = options.versionPolicy ?? DEFAULT_ANTIGRAVITY_VERSION_POLICY
  return Promise.all(
    AGENTS.map(async (agent): Promise<AgentInfo> => {
      const binPath = await findExecutableIn(agent.command, env)
      if (!binPath) {
        return { id: agent.id, name: agent.name, available: false }
      }
      if (agent.id === 'antigravity') {
        const probedVersion = await probeAntigravityVersion(binPath, {
          platform: env.platform,
          ...(env.execAntigravityVersion ? { execVersion: env.execAntigravityVersion } : {}),
          ...(env.statFile ? { statFile: env.statFile } : {}),
          ...(options.now ? { now: options.now } : {}),
          ...(options.forceVersionRefresh ? { forceRefresh: true } : {}),
        })
        const evaluation = evaluateAntigravityVersion(probedVersion, policy)
        return {
          id: agent.id,
          name: agent.name,
          available: true,
          version: evaluation.version,
          ...(evaluation.versionStatus ? { versionStatus: evaluation.versionStatus } : {}),
          versionWarning: evaluation.versionWarning,
        }
      }
      return { id: agent.id, name: agent.name, available: true }
    }),
  )
}

// ---------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------

function defaultExecGitVersion(bin: string): Promise<GitVersionProbeResult> {
  return new Promise((resolve) => {
    execFile(
      bin,
      ['--version'],
      { encoding: 'utf8', timeout: 5000, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } },
      (error, stdout, stderr) => {
        const errno = error as NodeJS.ErrnoException | null
        resolve({
          ok: !error,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          ...(errno?.code !== undefined ? { errorCode: String(errno.code) } : {}),
          ...(error?.message ? { errorMessage: error.message } : {}),
        })
      },
    ).stdin?.end()
  })
}

function defaultHasMacXcodeClt(env: ToolingEnv): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8', timeout: 3000, windowsHide: true }, (error, stdout) => {
      const devDir = (stdout ?? '').trim()
      if (error || !devDir) {
        resolve(false)
        return
      }
      void env.exists(devDir).then(resolve, () => resolve(false))
    }).stdin?.end()
  })
}

/**
 * Locate and validate the Git executable to use, preferring an explicit `preferred`
 * setting without silently falling back when it is invalid.
 */
export async function detectGit(
  preferred: string,
  options: { refreshPath?: boolean } = {},
  env: ToolingEnv = defaultToolingEnv,
): Promise<GitStatus> {
  if (env === defaultToolingEnv) {
    process.env.PATH = await env.searchPath({ refresh: options.refreshPath })
  }

  let macCltCache: boolean | null = null
  const checkMacClt = async (): Promise<boolean> => {
    if (macCltCache === null) {
      macCltCache = await (env.hasMacXcodeClt ?? (() => defaultHasMacXcodeClt(env)))()
    }
    return macCltCache
  }

  const probeGitBinary = async (bin: string, configuredPath?: string): Promise<GitStatus> => {
    if (env.platform === 'darwin' && bin === '/usr/bin/git' && !(await checkMacClt())) {
      const detail = 'macOS Xcode Command Line Tools are not installed (found /usr/bin/git stub).'
      return configuredPath
        ? { status: 'invalid-custom-path', path: '', configuredPath, version: '', minVersion: MIN_GIT_VERSION, detail }
        : { status: 'missing', path: '', version: '', minVersion: MIN_GIT_VERSION, detail }
    }

    const res = await (env.execGitVersion ?? defaultExecGitVersion)(bin)
    if (!res.ok) {
      const reason = res.stderr.trim() || res.stdout.trim() || res.errorMessage || 'Failed to execute --version.'
      return configuredPath
        ? {
            status: 'invalid-custom-path',
            path: '',
            configuredPath,
            version: '',
            minVersion: MIN_GIT_VERSION,
            detail: `Running "${configuredPath} --version" failed: ${reason}`,
          }
        : {
            status: 'error',
            path: bin,
            version: '',
            minVersion: MIN_GIT_VERSION,
            detail: `Running "${bin} --version" failed: ${reason}`,
          }
    }

    const firstLine = res.stdout.trim().split(/\r?\n/)[0]?.trim() ?? ''
    const parsed = parseGitVersion(firstLine)
    if (!parsed) {
      const detail = firstLine
        ? `Unexpected output from "${bin} --version": ${firstLine}`
        : `"${bin} --version" returned no version information.`
      return configuredPath
        ? { status: 'invalid-custom-path', path: '', configuredPath, version: firstLine, minVersion: MIN_GIT_VERSION, detail }
        : { status: 'error', path: bin, version: firstLine, minVersion: MIN_GIT_VERSION, detail }
    }

    if (!isSupportedGitVersion(parsed)) {
      return {
        status: 'unsupported-version',
        path: bin,
        ...(configuredPath ? { configuredPath } : {}),
        version: firstLine,
        parsedVersion: parsed,
        minVersion: MIN_GIT_VERSION,
        detail: `Git ${formatParsedGitVersion(parsed)} is older than the minimum supported version ${MIN_GIT_VERSION}.`,
      }
    }

    return {
      status: 'ok',
      path: bin,
      ...(configuredPath ? { configuredPath } : {}),
      version: firstLine,
      parsedVersion: parsed,
      minVersion: MIN_GIT_VERSION,
    }
  }

  const configured = preferred.trim()
  if (configured) {
    const found = await findExecutableIn(configured, env, options)
    if (!found) {
      const isWin = env.platform === 'win32'
      const p = isWin ? path.win32 : path.posix
      let detail = `"${configured}" does not exist or could not be found.`
      if (p.isAbsolute(configured)) {
        if (await env.isFile(configured)) {
          detail = `"${configured}" is not executable.`
        } else if (await env.exists(configured)) {
          detail = `"${configured}" is not an executable file.`
        }
      }
      return {
        status: 'invalid-custom-path',
        path: '',
        configuredPath: configured,
        version: '',
        minVersion: MIN_GIT_VERSION,
        detail,
      }
    }
    return probeGitBinary(found, configured)
  }

  if (env.env.OPENGIT_TEST_NO_SYSTEM_GIT === '1') {
    return {
      status: 'missing',
      path: '',
      version: '',
      minVersion: MIN_GIT_VERSION,
      detail: 'Git was not found on PATH.',
    }
  }

  const isWin = env.platform === 'win32'
  const candidates = await findAllExecutablesIn('git', env, options)
  const seen = new Set(candidates.map((item) => (isWin ? item.toLowerCase() : item)))

  if (isWin) {
    const winCandidates = [
      ...winPrograms(env.env, ['Git'], ['cmd\\git.exe']),
      ...winPrograms(env.env, ['Git'], ['bin\\git.exe']),
    ]
    for (const candidate of winCandidates) {
      const key = candidate.toLowerCase()
      if (!seen.has(key) && (await env.isFile(candidate))) {
        seen.add(key)
        candidates.push(candidate)
      }
    }
  }

  let sawMacCltStub = false
  for (const candidate of candidates) {
    if (env.platform === 'darwin' && candidate === '/usr/bin/git' && !(await checkMacClt())) {
      sawMacCltStub = true
      continue
    }
    return probeGitBinary(candidate)
  }

  return {
    status: 'missing',
    path: '',
    version: '',
    minVersion: MIN_GIT_VERSION,
    detail: sawMacCltStub
      ? 'macOS Xcode Command Line Tools are not installed (found /usr/bin/git stub).'
      : 'Git was not found on PATH or in standard installation locations.',
  }
}

// ---------------------------------------------------------------------------
// Terminals
// ---------------------------------------------------------------------------

/** Escape `value` as a double-quoted AppleScript string literal. */
export function appleScriptString(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

/**
 * Build a self-cleaning POSIX launcher script that enters `cwd`, sets environment variables,
 * and executes `command`. When `keepOpen` is true (direct-exec terminals), it runs through the
 * user's interactive login shell when possible and drops into a shell after `command` finishes.
 */
export function buildPosixLaunchScript(options: {
  cwd: string
  command: string
  searchPath?: string
  env?: Record<string, string>
  keepOpen: boolean
  cleanupPaths?: readonly string[]
}): string {
  const lines: string[] = ['#!/bin/sh', `cd ${shellQuote(options.cwd)} || exit 1`]
  if (options.searchPath) lines.push(`export PATH=${shellQuote(options.searchPath)}`)
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      lines.push(`export ${key}=${shellQuote(value)}`)
    }
  }
  const cleanup = ['"$0"', ...(options.cleanupPaths ?? []).map((file) => shellQuote(file))].join(' ')
  if (!options.keepOpen) {
    lines.push('{', `  rm -f -- ${cleanup}`, `  ${options.command}`, '}')
    return `${lines.join('\n')}\n`
  }
  // Direct-exec terminals bypass the user's shell rc files unless we invoke a login/interactive shell.
  lines.push(
    `rm -f -- ${cleanup}`,
    'case "${SHELL##*/}" in',
    '  zsh|bash)',
    '    if [ -x "$SHELL" ]; then',
    `      exec "$SHELL" -ilc 'eval "$1"; exec "$SHELL" -l' opengit ${shellQuote(options.command)}`,
    '    fi',
    '    ;;',
    'esac',
    options.command,
    'exec "${SHELL:-/bin/sh}" -l',
  )
  return `${lines.join('\n')}\n`
}

/** Build a self-cleaning PowerShell launcher script that enters `cwd`, sets env, and runs `command`. */
export function buildWindowsLaunchScript(options: {
  cwd: string
  command: string
  env?: Record<string, string>
  cleanupPaths?: readonly string[]
}): string {
  const lines: string[] = [
    'Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue',
    ...(options.cleanupPaths ?? []).map(
      (file) => `Remove-Item -LiteralPath ${psQuote(file)} -Force -ErrorAction SilentlyContinue`,
    ),
    `Set-Location -LiteralPath ${psQuote(options.cwd)}`,
  ]
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      lines.push(`$env:${key} = ${psQuote(value)}`)
    }
  }
  lines.push(options.command)
  return `${lines.join('\n')}\n`
}

interface TerminalDef {
  id: string
  name: string
  platforms: readonly NodeJS.Platform[]
  commands?: readonly string[]
  macApps?: readonly string[]
  macAppBins?: readonly string[]
  /** Prefer launching the macOS `.app` bundle via `open` even if a CLI binary is on PATH. */
  preferMacApp?: boolean
  winPaths?: (env: NodeJS.ProcessEnv) => string[]
  linuxPaths?: (homeDir: string) => string[]
  /** Always available on Windows via system binaries (`powershell.exe`, `cmd.exe`). */
  alwaysAvailableOnWin?: boolean
  /** Whether the launcher script needs to spawn/keep an interactive shell open afterwards. */
  keepOpen?: boolean
  /** Script format used when executing a command (`git-bash` uses POSIX `.sh` on Windows). */
  scriptStyle?: 'posix' | 'windows'
  plainArgs?: (cwd: string) => string[]
  commandArgs?: (context: { cwd: string; scriptPath: string; psBin: string }) => string[]
  customLaunch?: (context: {
    cwd: string
    scriptPath?: string
    warpLaunchName?: string
    macApp?: { appName: string; appPath: string } | null
    bin?: string | null
    psBin: string
    env: ToolingEnv
  }) => Promise<TerminalLaunch | null> | TerminalLaunch | null
}

function winPsCommandArgs(scriptPath: string): string[] {
  return ['-NoExit', '-ExecutionPolicy', 'Bypass', '-File', scriptPath]
}

const TERMINALS: TerminalDef[] = [
  {
    id: 'terminal',
    name: 'Terminal',
    platforms: ['darwin'],
    macApps: ['Terminal'],
    keepOpen: false,
    customLaunch: ({ cwd, scriptPath, macApp }) => {
      if (!macApp) return null
      if (!scriptPath) return { command: 'open', args: ['-a', macApp.appPath, cwd] }
      const osa = `tell application "Terminal"\n  activate\n  do script "cd " & quoted form of ${appleScriptString(cwd)} & "; sh " & quoted form of ${appleScriptString(scriptPath)}\nend tell`
      return { command: 'osascript', args: ['-e', osa] }
    },
  },
  {
    id: 'iterm',
    name: 'iTerm2',
    platforms: ['darwin'],
    macApps: ['iTerm', 'iTerm2'],
    keepOpen: false,
    customLaunch: ({ cwd, scriptPath, macApp }) => {
      if (!macApp) return null
      const cmd = scriptPath
        ? `"cd " & quoted form of ${appleScriptString(cwd)} & "; sh " & quoted form of ${appleScriptString(scriptPath)}`
        : `"cd " & quoted form of ${appleScriptString(cwd)}`
      const osa = [
        `tell application ${appleScriptString(macApp.appName)}`,
        '  activate',
        '  create window with default profile',
        '  tell current session of current window',
        `    write text ${cmd}`,
        '  end tell',
        'end tell',
      ].join('\n')
      return { command: 'osascript', args: ['-e', osa] }
    },
  },
  {
    id: 'kitty',
    name: 'Kitty',
    platforms: ['darwin', 'linux'],
    commands: ['kitty'],
    macApps: ['kitty', 'Kitty'],
    macAppBins: ['Contents/MacOS/kitty'],
    linuxPaths: (homeDir) => [path.posix.join(homeDir, '.local/kitty.app/bin/kitty')],
    plainArgs: (cwd) => ['--directory', cwd],
    commandArgs: ({ cwd, scriptPath }) => ['--directory', cwd, scriptPath],
  },
  {
    id: 'ghostty',
    name: 'Ghostty',
    platforms: ['darwin', 'linux'],
    macApps: ['Ghostty'],
    commands: ['ghostty'],
    preferMacApp: true,
    plainArgs: (cwd) => [`--working-directory=${cwd}`],
    commandArgs: ({ cwd, scriptPath }) => [`--working-directory=${cwd}`, '-e', scriptPath],
    customLaunch: ({ cwd, scriptPath, macApp, bin }) => {
      if (macApp) {
        if (!scriptPath) return { command: 'open', args: ['-a', macApp.appPath, cwd] }
        return { command: 'open', args: ['-na', macApp.appPath, '--args', `--working-directory=${cwd}`, '-e', scriptPath] }
      }
      if (bin) {
        return {
          command: bin,
          args: scriptPath ? [`--working-directory=${cwd}`, '-e', scriptPath] : [`--working-directory=${cwd}`],
        }
      }
      return null
    },
  },
  {
    id: 'warp',
    name: 'Warp',
    platforms: ['darwin', 'linux', 'win32'],
    macApps: ['Warp'],
    commands: ['warp-terminal'],
    winPaths: (env) => (env.LOCALAPPDATA ? [path.win32.join(env.LOCALAPPDATA, 'Programs', 'Warp', 'warp.exe')] : []),
    keepOpen: false,
    customLaunch: async ({ cwd, scriptPath, warpLaunchName, macApp, bin, env }) => {
      if (!macApp && !bin) return null
      if (!scriptPath) {
        if (env.platform === 'darwin' && macApp) return { command: 'open', args: ['-a', macApp.appPath, cwd] }
        return { command: bin!, args: [] }
      }
      const uri = `warp://launch/${warpLaunchName ?? 'opengit-launch'}`
      if (env.platform === 'darwin') return { command: 'open', args: [uri] }
      if (env.platform === 'win32') return { command: 'cmd.exe', args: ['/c', 'start', '', uri] }
      const xdgOpen = (await findExecutableIn('xdg-open', env)) ?? 'xdg-open'
      return { command: xdgOpen, args: [uri] }
    },
  },
  {
    id: 'alacritty',
    name: 'Alacritty',
    platforms: ['darwin', 'linux', 'win32'],
    commands: ['alacritty'],
    macApps: ['Alacritty'],
    macAppBins: ['Contents/MacOS/alacritty'],
    winPaths: (env) => winPrograms(env, ['Alacritty'], ['alacritty.exe']),
    plainArgs: (cwd) => ['--working-directory', cwd],
    commandArgs: ({ cwd, scriptPath, psBin }) =>
      psBin ? ['--working-directory', cwd, '-e', psBin, ...winPsCommandArgs(scriptPath)] : ['--working-directory', cwd, '-e', scriptPath],
  },
  {
    id: 'wezterm',
    name: 'WezTerm',
    platforms: ['darwin', 'linux', 'win32'],
    commands: ['wezterm', 'wezterm-gui'],
    macApps: ['WezTerm'],
    macAppBins: ['Contents/MacOS/wezterm'],
    winPaths: (env) => winPrograms(env, ['WezTerm'], ['wezterm-gui.exe', 'wezterm.exe']),
    plainArgs: (cwd) => ['start', '--cwd', cwd],
    commandArgs: ({ cwd, scriptPath, psBin }) =>
      psBin ? ['start', '--cwd', cwd, '--', psBin, ...winPsCommandArgs(scriptPath)] : ['start', '--cwd', cwd, '--', scriptPath],
  },
  {
    id: 'rio',
    name: 'Rio',
    platforms: ['darwin', 'linux', 'win32'],
    commands: ['rio'],
    macApps: ['Rio'],
    macAppBins: ['Contents/MacOS/rio'],
    winPaths: (env) => winPrograms(env, ['Rio'], ['rio.exe']),
    plainArgs: (cwd) => ['--working-dir', cwd],
    commandArgs: ({ cwd, scriptPath, psBin }) =>
      psBin ? ['--working-dir', cwd, '-e', psBin, ...winPsCommandArgs(scriptPath)] : ['--working-dir', cwd, '-e', scriptPath],
  },
  {
    id: 'tabby',
    name: 'Tabby',
    platforms: ['darwin', 'linux', 'win32'],
    commands: ['tabby'],
    macApps: ['Tabby'],
    macAppBins: ['Contents/MacOS/Tabby'],
    winPaths: (env) => winPrograms(env, ['Tabby'], ['Tabby.exe']),
    plainArgs: (cwd) => ['open', cwd],
    commandArgs: ({ scriptPath, psBin }) =>
      psBin ? ['run', psBin, ...winPsCommandArgs(scriptPath)] : ['run', scriptPath],
  },
  {
    id: 'wt',
    name: 'Windows Terminal',
    platforms: ['win32'],
    commands: ['wt'],
    winPaths: (env) => (env.LOCALAPPDATA ? [path.win32.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'wt.exe')] : []),
    plainArgs: (cwd) => ['-d', cwd],
    commandArgs: ({ cwd, scriptPath, psBin }) => ['-d', cwd, psBin, ...winPsCommandArgs(scriptPath)],
  },
  {
    id: 'powershell',
    name: 'PowerShell',
    platforms: ['win32'],
    commands: ['pwsh', 'powershell'],
    alwaysAvailableOnWin: true,
    plainArgs: (cwd) => ['-NoExit', '-Command', `Set-Location -LiteralPath ${psQuote(cwd)}`],
    commandArgs: ({ scriptPath }) => ['-NoExit', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
  },
  {
    id: 'cmd',
    name: 'Command Prompt',
    platforms: ['win32'],
    commands: ['cmd'],
    alwaysAvailableOnWin: true,
    plainArgs: (cwd) => ['/k', `cd /d "${cwd}"`],
    commandArgs: ({ scriptPath, psBin }) => ['/k', psBin, '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
  },
  {
    id: 'git-bash',
    name: 'Git Bash',
    platforms: ['win32'],
    commands: ['git-bash'],
    winPaths: (env) => winPrograms(env, ['Git'], ['git-bash.exe']),
    scriptStyle: 'posix',
    plainArgs: (cwd) => [`--cd=${cwd}`],
    commandArgs: ({ cwd, scriptPath }) => [
      `--cd=${cwd}`,
      '-c',
      `sh ${shellQuote(scriptPath.replaceAll('\\', '/'))}; exec bash`,
    ],
  },
  {
    id: 'gnome-terminal',
    name: 'GNOME Terminal',
    platforms: ['linux'],
    commands: ['gnome-terminal'],
    plainArgs: (cwd) => ['--working-directory', cwd],
    commandArgs: ({ cwd, scriptPath }) => ['--working-directory', cwd, '--', scriptPath],
  },
  {
    id: 'kgx',
    name: 'GNOME Console',
    platforms: ['linux'],
    commands: ['kgx'],
    plainArgs: (cwd) => ['--working-directory', cwd],
    commandArgs: ({ cwd, scriptPath }) => ['--working-directory', cwd, '--', scriptPath],
  },
  {
    id: 'ptyxis',
    name: 'Ptyxis',
    platforms: ['linux'],
    commands: ['ptyxis'],
    plainArgs: (cwd) => ['--new-window', '--working-directory', cwd],
    commandArgs: ({ cwd, scriptPath }) => ['--new-window', '--working-directory', cwd, '--', scriptPath],
  },
  {
    id: 'konsole',
    name: 'Konsole',
    platforms: ['linux'],
    commands: ['konsole'],
    plainArgs: (cwd) => ['--workdir', cwd],
    commandArgs: ({ cwd, scriptPath }) => ['--workdir', cwd, '-e', scriptPath],
  },
  {
    id: 'xfce4-terminal',
    name: 'Xfce Terminal',
    platforms: ['linux'],
    commands: ['xfce4-terminal'],
    plainArgs: (cwd) => ['--working-directory', cwd],
    commandArgs: ({ cwd, scriptPath }) => ['--working-directory', cwd, '-x', scriptPath],
  },
  {
    id: 'foot',
    name: 'Foot',
    platforms: ['linux'],
    commands: ['foot'],
    plainArgs: (cwd) => ['--working-directory', cwd],
    commandArgs: ({ cwd, scriptPath }) => ['--working-directory', cwd, scriptPath],
  },
  {
    id: 'tilix',
    name: 'Tilix',
    platforms: ['linux'],
    commands: ['tilix'],
    plainArgs: (cwd) => ['--working-directory', cwd],
    commandArgs: ({ cwd, scriptPath }) => ['--working-directory', cwd, '-e', scriptPath],
  },
  {
    id: 'terminator',
    name: 'Terminator',
    platforms: ['linux'],
    commands: ['terminator'],
    plainArgs: (cwd) => ['--working-directory', cwd],
    commandArgs: ({ cwd, scriptPath }) => ['--working-directory', cwd, '-x', scriptPath],
  },
  {
    id: 'xterm',
    name: 'xterm',
    platforms: ['linux'],
    commands: ['xterm'],
    plainArgs: () => [],
    commandArgs: ({ scriptPath }) => ['-e', scriptPath],
  },
]

function isTerminalSupportedOnPlatform(terminal: TerminalDef, platform: NodeJS.Platform): boolean {
  return terminal.platforms.includes(platform)
}

async function findMacApp(
  appNames: readonly string[] | undefined,
  env: ToolingEnv,
  extraDirs: readonly string[] = [],
): Promise<{ appName: string; appPath: string } | null> {
  if (!appNames || appNames.length === 0) return null
  const dirs = [
    '/Applications',
    path.posix.join(env.homeDir, 'Applications'),
    '/System/Applications/Utilities',
    ...extraDirs,
  ]
  for (const appName of appNames) {
    for (const dir of dirs) {
      const appPath = path.posix.join(dir, `${appName}.app`)
      if (await env.exists(appPath)) return { appName, appPath }
    }
  }
  return null
}

async function resolveWindowsPowerShell(env: ToolingEnv): Promise<string> {
  if (env.platform !== 'win32') return ''
  return (await findExecutableIn('pwsh', env)) ?? (await findExecutableIn('powershell', env)) ?? 'powershell.exe'
}

function defaultScriptPlaceholder(platform: NodeJS.Platform, scriptStyle?: 'posix' | 'windows'): string {
  return platform === 'win32' && scriptStyle !== 'posix' ? 'C:\\temp\\opengit-launch.ps1' : '/tmp/opengit-launch.sh'
}

async function resolveTerminalDefLaunch(
  terminal: TerminalDef,
  cwd: string,
  options: TerminalLaunchOptions | undefined,
  env: ToolingEnv,
): Promise<TerminalLaunch | null> {
  if (!isTerminalSupportedOnPlatform(terminal, env.platform)) return null
  const wantsCommand = Boolean(options?.command || options?.scriptPath)
  const scriptPath = wantsCommand
    ? options?.scriptPath ?? defaultScriptPlaceholder(env.platform, terminal.scriptStyle)
    : undefined
  const psBin = await resolveWindowsPowerShell(env)

  let macApp: { appName: string; appPath: string } | null = null
  let bin: string | null = null

  if (env.platform === 'darwin') {
    macApp = await findMacApp(terminal.macApps, env)
    if (!(terminal.preferMacApp && macApp)) {
      for (const cmd of terminal.commands ?? []) {
        const found = await findExecutableIn(cmd, env)
        if (found) {
          bin = found
          break
        }
      }
      if (!bin && macApp && terminal.macAppBins) {
        for (const rel of terminal.macAppBins) {
          const candidate = path.posix.join(macApp.appPath, rel)
          if (await env.isExecutable(candidate)) {
            bin = candidate
            break
          }
        }
      }
    }
  } else if (env.platform === 'win32') {
    for (const cmd of terminal.commands ?? []) {
      const found = await findExecutableIn(cmd, env)
      if (found) {
        bin = found
        break
      }
    }
    if (!bin) {
      for (const candidate of terminal.winPaths?.(env.env) ?? []) {
        if (await env.isFile(candidate)) {
          bin = candidate
          break
        }
      }
    }
    if (!bin && terminal.alwaysAvailableOnWin && terminal.commands?.[0]) {
      bin = `${terminal.commands[0]}.exe`
    }
  } else {
    for (const cmd of terminal.commands ?? []) {
      const found = await findExecutableIn(cmd, env)
      if (found) {
        bin = found
        break
      }
    }
    if (!bin) {
      for (const candidate of terminal.linuxPaths?.(env.homeDir) ?? []) {
        if (await env.isExecutable(candidate)) {
          bin = candidate
          break
        }
      }
    }
  }

  if (terminal.customLaunch) {
    return terminal.customLaunch({
      cwd,
      scriptPath,
      warpLaunchName: options?.warpLaunchName,
      macApp,
      bin,
      psBin,
      env,
    })
  }

  const launchArgs = scriptPath
    ? terminal.commandArgs?.({ cwd, scriptPath, psBin }) ?? []
    : terminal.plainArgs?.(cwd) ?? []

  if (bin) return { command: bin, args: launchArgs }
  if (env.platform === 'darwin' && macApp) {
    return {
      command: 'open',
      args: launchArgs.length > 0 ? ['-na', macApp.appPath, '--args', ...launchArgs] : ['-a', macApp.appPath, cwd],
    }
  }
  return null
}

async function resolveCustomTerminalLaunch(
  cwd: string,
  options: TerminalLaunchOptions | undefined,
  env: ToolingEnv,
): Promise<TerminalLaunch | null> {
  const config = options?.customTerminal
  const rawCmd = config?.command.trim() ?? ''
  if (!rawCmd) return null

  const wantsCommand = Boolean(options?.command || options?.scriptPath)
  const scriptPath = wantsCommand
    ? options?.scriptPath ?? defaultScriptPlaceholder(env.platform)
    : undefined

  const plainArgs = config?.args ? renderCustomTerminalArgs(config.args, { cwd }) : []
  const launchArgs = scriptPath
    ? config?.commandArgs.trim()
      ? (() => {
          const rendered = renderCustomTerminalArgs(config.commandArgs, { cwd, command: scriptPath })
          return config.commandArgs.includes('{command}') ? rendered : [...rendered, scriptPath]
        })()
      : [...plainArgs, '-e', scriptPath]
    : plainArgs

  if (env.platform === 'darwin' && /\.app$/i.test(rawCmd)) {
    const appPath = rawCmd.startsWith('/') ? rawCmd : path.posix.join('/Applications', rawCmd)
    const target = (await env.exists(rawCmd)) ? rawCmd : (await env.exists(appPath)) ? appPath : null
    if (!target) return null
    if (launchArgs.length > 0) return { command: 'open', args: ['-na', target, '--args', ...launchArgs] }
    return { command: 'open', args: ['-a', target, cwd] }
  }

  const bin = await findExecutableIn(rawCmd, env)
  if (!bin) return null
  return { command: bin, args: launchArgs }
}

async function resolveDefaultTerminalId(env: ToolingEnv): Promise<string> {
  if (env.platform === 'darwin') return 'terminal'
  if (env.platform === 'win32') {
    for (const id of ['wt', 'powershell', 'cmd']) {
      const def = TERMINALS.find((candidate) => candidate.id === id)
      if (def && (await resolveTerminalDefLaunch(def, 'C:\\', undefined, env))) return id
    }
    return 'cmd'
  }
  const envTerm = env.env.TERMINAL?.trim()
  if (envTerm) {
    const base = path.posix.basename(envTerm)
    const matched = TERMINALS.find(
      (candidate) =>
        isTerminalSupportedOnPlatform(candidate, env.platform) &&
        (candidate.id === envTerm || candidate.commands?.includes(base)),
    )
    if (matched && (await resolveTerminalDefLaunch(matched, env.homeDir || '/', undefined, env))) {
      return matched.id
    }
  }
  const supported = TERMINALS.filter((terminal) => isTerminalSupportedOnPlatform(terminal, env.platform))
  for (const terminal of supported) {
    if (await resolveTerminalDefLaunch(terminal, env.homeDir || '/', undefined, env)) return terminal.id
  }
  return 'xterm'
}

export async function listTerminals(env: ToolingEnv = defaultToolingEnv): Promise<TerminalInfo[]> {
  const supported = TERMINALS.filter((terminal) => isTerminalSupportedOnPlatform(terminal, env.platform))
  const checks = await Promise.all(
    supported.map(async (terminal) => ({
      id: terminal.id,
      name: terminal.name,
      available:
        terminal.alwaysAvailableOnWin && env.platform === 'win32'
          ? true
          : (await resolveTerminalDefLaunch(terminal, env.homeDir || '/', undefined, env)) !== null,
    })),
  )
  return [{ id: '', name: 'System default', available: true }, ...checks]
}

/** Resolve the executable and arguments to open `cwd` (optionally running a script) in `terminalId`. */
export async function resolveTerminalLaunch(
  terminalId: string,
  cwd: string,
  options?: TerminalLaunchOptions,
  env: ToolingEnv = defaultToolingEnv,
): Promise<TerminalLaunch | null> {
  if (terminalId === CUSTOM_TERMINAL) {
    return resolveCustomTerminalLaunch(cwd, options, env)
  }

  let effectiveId = terminalId
  if (!effectiveId) {
    if (env.platform !== 'darwin' && env.platform !== 'win32') {
      const envTerm = env.env.TERMINAL?.trim()
      if (envTerm) {
        const base = path.posix.basename(envTerm)
        const matched = TERMINALS.find(
          (candidate) =>
            isTerminalSupportedOnPlatform(candidate, env.platform) &&
            (candidate.id === envTerm || candidate.commands?.includes(base)),
        )
        if (matched) {
          const matchedLaunch = await resolveTerminalDefLaunch(matched, cwd, options, env)
          if (matchedLaunch) return matchedLaunch
        }
        const bin = await findExecutableIn(envTerm, env)
        if (bin) {
          const wantsCommand = Boolean(options?.command || options?.scriptPath)
          const scriptPath = wantsCommand ? options?.scriptPath ?? defaultScriptPlaceholder(env.platform) : undefined
          return { command: bin, args: scriptPath ? ['-e', scriptPath] : [] }
        }
      }
    }
    effectiveId = await resolveDefaultTerminalId(env)
  }

  const def = TERMINALS.find((candidate) => candidate.id === effectiveId)
  if (!def) return null
  const resolved = await resolveTerminalDefLaunch(def, cwd, options, env)
  if (resolved) return resolved

  if (!terminalId && env.platform === 'darwin') {
    const wantsCommand = Boolean(options?.command || options?.scriptPath)
    if (!wantsCommand) return { command: 'open', args: ['-a', 'Terminal', cwd] }
  }
  if (!terminalId && env.platform !== 'darwin' && env.platform !== 'win32') {
    const wantsCommand = Boolean(options?.command || options?.scriptPath)
    const scriptPath = wantsCommand ? options?.scriptPath ?? defaultScriptPlaceholder(env.platform) : undefined
    return { command: 'xterm', args: scriptPath ? ['-e', scriptPath] : [] }
  }
  return null
}

function warpLaunchConfigDir(env: ToolingEnv): string {
  if (env.platform === 'win32') {
    const appData = env.env.APPDATA || path.win32.join(env.homeDir, 'AppData', 'Roaming')
    return path.win32.join(appData, 'warp', 'Warp', 'data', 'launch_configurations')
  }
  return path.posix.join(env.homeDir, '.warp', 'launch_configurations')
}

function buildWarpLaunchYaml(name: string, cwd: string, execCommand: string): string {
  const yamlQuote = (value: string) => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  return [
    '---',
    `name: ${yamlQuote(name)}`,
    'windows:',
    '  - tabs:',
    '      - layout:',
    `          cwd: ${yamlQuote(cwd)}`,
    '          commands:',
    `            - exec: ${yamlQuote(execCommand)}`,
    '',
  ].join('\n')
}

/** Open a terminal emulator with `cwd` as its working directory, optionally running `options.command`. */
export async function openTerminal(
  cwd: string,
  terminalId: string,
  options: TerminalLaunchOptions = {},
  env: ToolingEnv = defaultToolingEnv,
): Promise<void> {
  if (terminalId === CUSTOM_TERMINAL && !options.customTerminal?.command.trim()) {
    throw new Error('No custom terminal command is configured.')
  }

  const effectiveId = terminalId || (await resolveDefaultTerminalId(env))
  const def = TERMINALS.find((candidate) => candidate.id === effectiveId)
  if (terminalId && terminalId !== CUSTOM_TERMINAL && !def) {
    throw new Error(`Unknown terminal: ${terminalId}`)
  }

  const createdFiles: string[] = []
  let resolveOptions: TerminalLaunchOptions = options

  try {
    if (options.command) {
      const usePosixScript = env.platform !== 'win32' || def?.scriptStyle === 'posix'
      const keepOpen = def?.keepOpen ?? true
      const id = randomUUID()
      const scriptPath = path.join(os.tmpdir(), `opengit-term-${id}.${usePosixScript ? 'sh' : 'ps1'}`)
      createdFiles.push(scriptPath)

      const cleanupPaths: string[] = []
      let warpLaunchName: string | undefined
      if (effectiveId === 'warp') {
        warpLaunchName = `opengit-${id}`
        const warpDir = warpLaunchConfigDir(env)
        const warpYamlPath = path.join(warpDir, `${warpLaunchName}.yaml`)
        await fs.mkdir(warpDir, { recursive: true })
        const execCmd =
          env.platform === 'win32'
            ? `${await resolveWindowsPowerShell(env)} -NoExit -ExecutionPolicy Bypass -File "${scriptPath}"`
            : `sh ${shellQuote(scriptPath)}`
        await fs.writeFile(warpYamlPath, buildWarpLaunchYaml(warpLaunchName, cwd, execCmd), 'utf8')
        createdFiles.push(warpYamlPath)
        cleanupPaths.push(warpYamlPath)
      }

      if (usePosixScript) {
        const searchPath = env.platform === 'win32' ? undefined : await env.searchPath()
        const content = buildPosixLaunchScript({
          cwd,
          command: options.command,
          searchPath,
          env: options.env,
          keepOpen,
          cleanupPaths,
        })
        await fs.writeFile(scriptPath, content, { mode: 0o755 })
        await fs.chmod(scriptPath, 0o755).catch(() => undefined)
      } else {
        const content = buildWindowsLaunchScript({
          cwd,
          command: options.command,
          env: options.env,
          cleanupPaths,
        })
        await fs.writeFile(scriptPath, content, 'utf8')
      }

      resolveOptions = { ...options, scriptPath, ...(warpLaunchName ? { warpLaunchName } : {}) }
    }

    const launch = await resolveTerminalLaunch(terminalId, cwd, resolveOptions, env)
    if (!launch) {
      if (terminalId === CUSTOM_TERMINAL) {
        throw new Error(`Custom terminal "${options.customTerminal?.command.trim()}" was not found.`)
      }
      throw new Error(def ? `${def.name} is not installed` : `Unknown terminal: ${terminalId}`)
    }
    runDetached(launch.command, launch.args, cwd, { windowsHide: false })
  } catch (error) {
    for (const file of createdFiles) {
      await fs.rm(file, { force: true }).catch(() => undefined)
    }
    throw error
  }
}

// ---------------------------------------------------------------------------
// Editors
// ---------------------------------------------------------------------------

interface EditorDef {
  id: string
  name: string
  platforms?: readonly NodeJS.Platform[]
  commands?: readonly string[]
  /** Arguments that open `target` (file at `line`, or directory when `isFile` is false). */
  args: (target: string, line: number | undefined, isFile: boolean) => string[]
  macApps?: readonly string[]
  macAppBins?: readonly string[]
  winPaths?: (env: NodeJS.ProcessEnv) => string[]
  winJetBrains?: { prefixes: readonly string[]; exe: string }
  linuxPaths?: (homeDir: string) => string[]
  flatpaks?: readonly string[]
}

function vscodeArgs(target: string, line: number | undefined, isFile: boolean): string[] {
  return isFile && line ? ['-g', `${target}:${line}:1`] : [target]
}

function colonLineArgs(target: string, line: number | undefined, isFile: boolean): string[] {
  return isFile && line ? [`${target}:${line}`] : [target]
}

function jetbrainsArgs(target: string, line: number | undefined, isFile: boolean): string[] {
  return isFile && line ? ['--line', String(line), target] : [target]
}

function plainArgs(target: string): string[] {
  return [target]
}

function winPrograms(env: NodeJS.ProcessEnv, folders: readonly string[], relPaths: readonly string[]): string[] {
  const bases = [
    env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, 'Programs') : '',
    env.ProgramFiles ?? '',
    env['ProgramFiles(x86)'] ?? '',
  ].filter(Boolean)
  const paths: string[] = []
  for (const base of bases) {
    for (const folder of folders) {
      for (const rel of relPaths) {
        paths.push(path.win32.join(base, folder, rel))
      }
    }
  }
  return paths
}

function visualStudioPaths(env: NodeJS.ProcessEnv): string[] {
  const bases = [env.ProgramFiles ?? '', env['ProgramFiles(x86)'] ?? ''].filter(Boolean)
  const years = ['2026', '2022', '2019', '2017']
  const editions = ['Enterprise', 'Professional', 'Community', 'Preview']
  const paths: string[] = []
  for (const base of bases) {
    for (const year of years) {
      for (const edition of editions) {
        paths.push(path.win32.join(base, 'Microsoft Visual Studio', year, edition, 'Common7', 'IDE', 'devenv.exe'))
      }
    }
  }
  return paths
}

const EDITORS: EditorDef[] = [
  {
    id: 'vscode',
    name: 'VS Code',
    commands: ['code'],
    args: vscodeArgs,
    macApps: ['Visual Studio Code'],
    macAppBins: ['Contents/Resources/app/bin/code'],
    winPaths: (env) => winPrograms(env, ['Microsoft VS Code'], ['bin\\code.cmd', 'Code.exe']),
    flatpaks: ['com.visualstudio.code'],
  },
  {
    id: 'vscode-insiders',
    name: 'VS Code Insiders',
    commands: ['code-insiders'],
    args: vscodeArgs,
    macApps: ['Visual Studio Code - Insiders'],
    macAppBins: ['Contents/Resources/app/bin/code'],
    winPaths: (env) => winPrograms(env, ['Microsoft VS Code Insiders'], ['bin\\code-insiders.cmd', 'Code - Insiders.exe']),
  },
  {
    id: 'vscodium',
    name: 'VSCodium',
    commands: ['codium'],
    args: vscodeArgs,
    macApps: ['VSCodium'],
    macAppBins: ['Contents/Resources/app/bin/codium'],
    winPaths: (env) => winPrograms(env, ['VSCodium'], ['bin\\codium.cmd', 'VSCodium.exe']),
    flatpaks: ['com.vscodium.codium'],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    commands: ['cursor'],
    args: vscodeArgs,
    macApps: ['Cursor'],
    macAppBins: ['Contents/Resources/app/bin/cursor'],
    winPaths: (env) => winPrograms(env, ['cursor'], ['resources\\app\\bin\\cursor.cmd', 'Cursor.exe', 'bin\\cursor.cmd']),
    linuxPaths: () => ['/usr/share/cursor/cursor', '/opt/cursor/cursor'],
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    commands: ['windsurf'],
    args: vscodeArgs,
    macApps: ['Windsurf'],
    macAppBins: ['Contents/Resources/app/bin/windsurf'],
    winPaths: (env) => winPrograms(env, ['Windsurf'], ['bin\\windsurf.cmd', 'Windsurf.exe']),
    linuxPaths: () => ['/usr/share/windsurf/windsurf', '/opt/windsurf/windsurf'],
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    commands: ['antigravity-ide', 'antigravity'],
    args: vscodeArgs,
    macApps: ['Antigravity IDE'],
    macAppBins: ['Contents/Resources/app/bin/antigravity-ide', 'Contents/Resources/app/bin/antigravity'],
    winPaths: (env) => [
      ...winPrograms(env, ['Antigravity IDE'], ['bin\\antigravity-ide.cmd', 'Antigravity IDE.exe']),
      ...winPrograms(env, ['Antigravity'], ['bin\\antigravity.cmd', 'Antigravity.exe']),
    ],
    linuxPaths: () => ['/usr/share/antigravity/antigravity', '/opt/antigravity/antigravity'],
  },
  {
    id: 'zed',
    name: 'Zed',
    commands: ['zed', 'zeditor'],
    args: colonLineArgs,
    macApps: ['Zed'],
    macAppBins: ['Contents/MacOS/cli'],
    winPaths: (env) => (env.LOCALAPPDATA ? [path.win32.join(env.LOCALAPPDATA, 'Programs', 'Zed', 'Zed.exe')] : []),
    flatpaks: ['dev.zed.Zed'],
  },
  {
    id: 'sublime',
    name: 'Sublime Text',
    commands: ['subl', 'sublime_text'],
    args: colonLineArgs,
    macApps: ['Sublime Text'],
    macAppBins: ['Contents/SharedSupport/bin/subl'],
    winPaths: (env) => winPrograms(env, ['Sublime Text', 'Sublime Text 3'], ['subl.exe', 'sublime_text.exe']),
    linuxPaths: () => ['/opt/sublime_text/sublime_text'],
    flatpaks: ['com.sublimetext.three'],
  },
  {
    id: 'xcode',
    name: 'Xcode',
    platforms: ['darwin'],
    // Do NOT detect `/usr/bin/xed`: macOS ships that stub even when Xcode is not installed.
    args: plainArgs,
    macApps: ['Xcode'],
  },
  {
    id: 'android-studio',
    name: 'Android Studio',
    commands: ['studio', 'android-studio'],
    args: jetbrainsArgs,
    macApps: ['Android Studio'],
    winPaths: (env) => winPrograms(env, ['Android\\Android Studio', 'Android Studio'], ['bin\\studio64.exe']),
    linuxPaths: () => ['/opt/android-studio/bin/studio.sh', '/usr/local/android-studio/bin/studio.sh'],
    flatpaks: ['com.google.AndroidStudio'],
  },
  {
    id: 'idea',
    name: 'IntelliJ IDEA',
    commands: ['idea', 'intellij-idea-ultimate', 'intellij-idea-community'],
    args: jetbrainsArgs,
    macApps: ['IntelliJ IDEA', 'IntelliJ IDEA Ultimate', 'IntelliJ IDEA CE', 'IntelliJ IDEA Community Edition'],
    winJetBrains: { prefixes: ['IntelliJ IDEA'], exe: 'idea64.exe' },
    flatpaks: ['com.jetbrains.IntelliJ-IDEA-Ultimate', 'com.jetbrains.IntelliJ-IDEA-Community'],
  },
  {
    id: 'webstorm',
    name: 'WebStorm',
    commands: ['webstorm'],
    args: jetbrainsArgs,
    macApps: ['WebStorm'],
    winJetBrains: { prefixes: ['WebStorm'], exe: 'webstorm64.exe' },
    flatpaks: ['com.jetbrains.WebStorm'],
  },
  {
    id: 'pycharm',
    name: 'PyCharm',
    commands: ['pycharm', 'pycharm-professional', 'pycharm-community'],
    args: jetbrainsArgs,
    macApps: ['PyCharm', 'PyCharm Professional', 'PyCharm CE', 'PyCharm Community Edition'],
    winJetBrains: { prefixes: ['PyCharm'], exe: 'pycharm64.exe' },
    flatpaks: ['com.jetbrains.PyCharm-Professional', 'com.jetbrains.PyCharm-Community'],
  },
  {
    id: 'goland',
    name: 'GoLand',
    commands: ['goland'],
    args: jetbrainsArgs,
    macApps: ['GoLand'],
    winJetBrains: { prefixes: ['GoLand'], exe: 'goland64.exe' },
    flatpaks: ['com.jetbrains.GoLand'],
  },
  {
    id: 'rustrover',
    name: 'RustRover',
    commands: ['rustrover'],
    args: jetbrainsArgs,
    macApps: ['RustRover'],
    winJetBrains: { prefixes: ['RustRover'], exe: 'rustrover64.exe' },
    flatpaks: ['com.jetbrains.RustRover'],
  },
  {
    id: 'rider',
    name: 'Rider',
    commands: ['rider'],
    args: jetbrainsArgs,
    macApps: ['Rider'],
    winJetBrains: { prefixes: ['Rider', 'JetBrains Rider'], exe: 'rider64.exe' },
    flatpaks: ['com.jetbrains.Rider'],
  },
  {
    id: 'clion',
    name: 'CLion',
    commands: ['clion'],
    args: jetbrainsArgs,
    macApps: ['CLion'],
    winJetBrains: { prefixes: ['CLion'], exe: 'clion64.exe' },
    flatpaks: ['com.jetbrains.CLion'],
  },
  {
    id: 'phpstorm',
    name: 'PhpStorm',
    commands: ['phpstorm'],
    args: jetbrainsArgs,
    macApps: ['PhpStorm'],
    winJetBrains: { prefixes: ['PhpStorm'], exe: 'phpstorm64.exe' },
    flatpaks: ['com.jetbrains.PhpStorm'],
  },
  {
    id: 'rubymine',
    name: 'RubyMine',
    commands: ['rubymine'],
    args: jetbrainsArgs,
    macApps: ['RubyMine'],
    winJetBrains: { prefixes: ['RubyMine'], exe: 'rubymine64.exe' },
    flatpaks: ['com.jetbrains.RubyMine'],
  },
  {
    id: 'visual-studio',
    name: 'Visual Studio',
    platforms: ['win32'],
    commands: ['devenv'],
    args: plainArgs,
    winPaths: visualStudioPaths,
  },
]

function isEditorSupportedOnPlatform(editor: EditorDef, platform: NodeJS.Platform): boolean {
  return !editor.platforms || editor.platforms.includes(platform)
}

async function resolveMacEditor(editor: EditorDef, target: string, editorArgs: string[], env: ToolingEnv): Promise<EditorLaunch | null> {
  if (!editor.macApps) return null
  const appDirs = ['/Applications', path.posix.join(env.homeDir, 'Applications'), path.posix.join(env.homeDir, 'Applications', 'JetBrains Toolbox')]
  for (const appName of editor.macApps) {
    for (const dir of appDirs) {
      const appPath = path.posix.join(dir, `${appName}.app`)
      if (!(await env.exists(appPath))) continue
      for (const relBin of editor.macAppBins ?? []) {
        const binPath = path.posix.join(appPath, relBin)
        if (await env.isExecutable(binPath)) return { command: binPath, args: editorArgs }
      }
      return { command: 'open', args: ['-a', appPath, target] }
    }
  }
  return null
}

async function resolveWindowsEditor(editor: EditorDef, editorArgs: string[], env: ToolingEnv): Promise<EditorLaunch | null> {
  for (const candidate of editor.winPaths?.(env.env) ?? []) {
    if (await env.isFile(candidate)) return { command: candidate, args: editorArgs }
  }
  if (editor.winJetBrains) {
    const { prefixes, exe } = editor.winJetBrains
    if (env.env.LOCALAPPDATA) {
      for (const prefix of prefixes) {
        const toolboxApp = path.win32.join(env.env.LOCALAPPDATA, 'Programs', prefix, 'bin', exe)
        if (await env.isFile(toolboxApp)) return { command: toolboxApp, args: editorArgs }
      }
    }
    const programDirs = [env.env.ProgramFiles, env.env['ProgramFiles(x86)']].filter((dir): dir is string => Boolean(dir))
    for (const baseDir of programDirs) {
      const jbDir = path.win32.join(baseDir, 'JetBrains')
      const entries = (await env.readDir(jbDir)).slice().sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      for (const entry of entries) {
        const lower = entry.toLowerCase()
        if (!prefixes.some((prefix) => lower.startsWith(prefix.toLowerCase()))) continue
        const candidate = path.win32.join(jbDir, entry, 'bin', exe)
        if (await env.isFile(candidate)) return { command: candidate, args: editorArgs }
      }
    }
  }
  return null
}

async function resolveLinuxEditor(editor: EditorDef, editorArgs: string[], env: ToolingEnv): Promise<EditorLaunch | null> {
  for (const candidate of editor.linuxPaths?.(env.homeDir) ?? []) {
    if (await env.isExecutable(candidate)) return { command: candidate, args: editorArgs }
  }
  if (editor.flatpaks && editor.flatpaks.length > 0) {
    const flatpakBin = await findExecutableIn('flatpak', env)
    if (flatpakBin) {
      for (const appId of editor.flatpaks) {
        const roots = [path.posix.join('/var/lib/flatpak/app', appId), path.posix.join(env.homeDir, '.local/share/flatpak/app', appId)]
        for (const root of roots) {
          if (await env.exists(root)) return { command: flatpakBin, args: ['run', appId, ...editorArgs] }
        }
      }
    }
  }
  return null
}

async function resolveEditorDefLaunch(
  editor: EditorDef,
  cwd: string,
  filePath: string | undefined,
  line: number | undefined,
  env: ToolingEnv,
): Promise<EditorLaunch | null> {
  if (!isEditorSupportedOnPlatform(editor, env.platform)) return null
  const p = env.platform === 'win32' ? path.win32 : path.posix
  const isFileTarget = Boolean(filePath)
  const target = filePath ? p.resolve(cwd, filePath) : cwd
  const editorArgs = editor.args(target, line, isFileTarget)

  for (const cmd of editor.commands ?? []) {
    const command = await findExecutableIn(cmd, env)
    if (command) return { command, args: editorArgs }
  }

  if (env.platform === 'darwin') return resolveMacEditor(editor, target, editorArgs, env)
  if (env.platform === 'win32') return resolveWindowsEditor(editor, editorArgs, env)
  return resolveLinuxEditor(editor, editorArgs, env)
}

/** Resolve the executable and arguments to open `cwd` (or `filePath` at `line`) in `editorId`, or null if not installed. */
export async function resolveEditorLaunch(
  editorId: string,
  cwd: string,
  filePath?: string,
  line?: number,
  env: ToolingEnv = defaultToolingEnv,
): Promise<EditorLaunch | null> {
  const editor = EDITORS.find((candidate) => candidate.id === editorId)
  if (!editor) return null
  return resolveEditorDefLaunch(editor, cwd, filePath, line, env)
}

export async function listEditors(env: ToolingEnv = defaultToolingEnv): Promise<EditorInfo[]> {
  const supported = EDITORS.filter((editor) => isEditorSupportedOnPlatform(editor, env.platform))
  const checks = await Promise.all(
    supported.map(async (editor) => ({
      id: editor.id,
      name: editor.name,
      available: (await resolveEditorDefLaunch(editor, env.homeDir || '/', undefined, undefined, env)) !== null,
    })),
  )
  return [{ id: '', name: 'System default', available: true }, ...checks]
}

/** Open a file (optionally at a line), or the repository root, in an editor. */
export async function openInEditor(
  cwd: string,
  filePath: string | undefined,
  editorId: string,
  line?: number,
  env: ToolingEnv = defaultToolingEnv,
): Promise<void> {
  const editor = EDITORS.find((candidate) => candidate.id === editorId)
  if (!editor) throw new Error(`Unknown editor: ${editorId}`)
  const launch = await resolveEditorDefLaunch(editor, cwd, filePath, line, env)
  if (!launch) throw new Error(`${editor.name} is not installed`)
  runDetached(launch.command, launch.args, cwd)
}
