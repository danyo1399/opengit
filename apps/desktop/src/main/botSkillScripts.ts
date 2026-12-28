/**
 * First-class skill script execution (`run_skill_script`) for persistent Bots.
 *
 * Safely resolves a skill-owned script attachment, stages all attachments of
 * that skill into a unique temporary execution workspace using sanitized
 * original filenames (copying so live stored attachments can never be mutated),
 * resolves the platform runtime executable, executes via `spawn` with
 * `shell: false` and literal argv array (no shell interpolation), enforces a
 * controlled allowlisted environment, bounded stdout/stderr capture, timeout
 * and abort-signal process-tree termination, per-bot concurrency cap, guaranteed
 * workspace cleanup, structured results, and bot-scoped activity auditing.
 */
import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants, promises as fs, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { toolSummary } from '../shared/agentChat'
import {
  BOT_SKILL_SCRIPT_DEFAULT_TIMEOUT_MS,
  BOT_SKILL_SCRIPT_EXTENSIONS,
  BOT_SKILL_SCRIPT_MAX_CONCURRENCY,
  BOT_SKILL_SCRIPT_MAX_OUTPUT_BYTES,
  BOT_SKILL_SCRIPT_MAX_TIMEOUT_MS,
  BOT_SKILL_SCRIPT_MIN_TIMEOUT_MS,
  EXTERNAL_SKILL_IGNORED_DIR_NAMES,
  EXTERNAL_SKILL_MAX_DEPTH,
  EXTERNAL_SKILL_MAX_FILES,
  EXTERNAL_SKILL_MAX_STAGE_TOTAL_BYTES,
  detectSkillScriptRuntime,
  formatLibraryAttachmentHandle,
  normalizeExternalRelativePath,
  parseExternalFileHandle,
  parseLibraryAttachmentHandle,
  type BotSkillScriptRuntime,
  type ExternalSkillRuntimeKind,
} from '../shared/bots'
import { killBackgroundProcessTree, sanitizeCommandOutput } from './botBackgroundJobs'
import type { BotsDb } from './botsDb'
import type { BotTool, BotToolContext, BotToolRegistry } from './botToolRegistry'
import { resolveSingleEffectiveSkill } from './effectiveSkills'
import {
  extractShebangLine,
  inspectBinaryMagic,
  isRealPathInsideRoot,
  resolveContainedExternalFile,
} from './externalSkillSources'
import { redact } from './logFile'

export const BOT_SKILL_SCRIPT_TOOL_NAMES = ['run_skill_script'] as const

const POSIX_SAFE_ENV_KEYS: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
])

const WIN32_SAFE_ENV_KEYS_LOWER: ReadonlySet<string> = new Set([
  'path',
  'pathext',
  'comspec',
  'systemroot',
  'windir',
  'systemdrive',
  'userprofile',
  'homedrive',
  'homepath',
  'appdata',
  'localappdata',
  'programfiles',
  'programfiles(x86)',
  'programw6432',
  'commonprogramfiles',
  'os',
  'number_of_processors',
  'processor_architecture',
  'temp',
  'tmp',
  'lang',
  'lc_all',
  'tz',
  'no_color',
  'force_color',
])

/**
 * Build a controlled child-process environment containing only safe OS/runtime
 * essentials (PATH, HOME, temp, locale). Prevents leaking unrelated OpenGit
 * secrets, API keys, or git credential env vars into skill scripts.
 */
export function buildSkillScriptEnv(
  sourceEnv: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== 'string') continue
    if (platform === 'win32') {
      if (WIN32_SAFE_ENV_KEYS_LOWER.has(key.toLowerCase())) {
        env[key] = value
      }
    } else if (POSIX_SAFE_ENV_KEYS.has(key)) {
      env[key] = value
    }
  }
  if (!env.TMPDIR && !env.TMP && !env.TEMP) {
    const tmp = os.tmpdir()
    if (platform === 'win32') {
      env.TEMP = tmp
      env.TMP = tmp
    } else {
      env.TMPDIR = tmp
    }
  }
  env.PYTHONIOENCODING = 'utf-8'
  env.PYTHONUTF8 = '1'
  return env
}

/**
 * Sanitize an original attachment filename for staging inside a temporary skill
 * execution workspace while preserving normal filenames and extensions so
 * relative imports and helper paths work as expected.
 */
export function sanitizeSkillStageFilename(originalName: string): string | null {
  const rawBase = originalName.split(/[\\/]/).pop() ?? ''
  // eslint-disable-next-line no-control-regex
  const cleaned = rawBase.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[<>:"/\\|?*]/g, '_').trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return null
  return cleaned
}

export interface ResolvedSkillScriptRuntime {
  ok: true
  runtime: BotSkillScriptRuntime
  executable: string
  prefixArgs: string[]
}

export interface UnresolvedSkillScriptRuntime {
  ok: false
  runtime: BotSkillScriptRuntime
  error: string
}

export type SkillScriptRuntimeResolution = ResolvedSkillScriptRuntime | UnresolvedSkillScriptRuntime

export interface ResolveSkillScriptRuntimeOptions {
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  /** Optional executable lookup override for deterministic tests. */
  findExecutable?: (name: string) => string | null
  /** Optional Python 3 version check override for deterministic tests. */
  verifyPython3?: (executable: string, prefixArgs: readonly string[]) => boolean
}

function fileIsExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return false
    if (platform === 'win32') {
      // Skip 0-byte WindowsApps Store alias stubs when probing python/python3.
      if (st.size === 0 && filePath.toLowerCase().includes('\\microsoft\\windowsapps\\')) {
        return false
      }
      accessSync(filePath, fsConstants.F_OK)
      return true
    }
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function getEnvCaseInsensitive(env: Record<string, string | undefined>, key: string): string | undefined {
  if (env[key] !== undefined) return env[key]
  const target = key.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target) return v
  }
  return undefined
}

function isLegacyWslBashPath(filePath: string, env: Record<string, string | undefined>): boolean {
  const normalized = path.win32.normalize(filePath).toLowerCase()
  const systemRoot = getEnvCaseInsensitive(env, 'SystemRoot')
  if (systemRoot && /^[a-z]:[\\/]/i.test(systemRoot)) {
    return ['System32', 'Sysnative'].some(
      (dir) => normalized === path.win32.join(systemRoot, dir, 'bash.exe').toLowerCase(),
    )
  }
  return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized)
}

function searchExecutableOnPath(
  name: string,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): string | null {
  const pathValue = getEnvCaseInsensitive(env, 'PATH') ?? ''
  if (!pathValue) return null
  const delimiter = platform === 'win32' ? ';' : ':'
  const pathOps = platform === 'win32' ? path.win32 : path.posix
  const dirs = pathValue
    .split(delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)

  const candidatesForDir = (dir: string): string[] => {
    if (platform !== 'win32') return [pathOps.join(dir, name)]
    const hasExt = /\.[a-z0-9]+$/i.test(name)
    if (hasExt) return [pathOps.join(dir, name)]
    const pathext = (getEnvCaseInsensitive(env, 'PATHEXT') ?? '.EXE;.CMD;.BAT;.COM')
      .split(';')
      .map((ext) => ext.trim())
      .filter(Boolean)
    return [pathOps.join(dir, name), ...pathext.map((ext) => pathOps.join(dir, `${name}${ext}`))]
  }

  for (const dir of dirs) {
    for (const candidate of candidatesForDir(dir)) {
      if (fileIsExecutable(candidate, platform)) {
        return candidate
      }
    }
  }
  return null
}

function defaultVerifyPython3(executable: string, prefixArgs: readonly string[]): boolean {
  try {
    const res = spawnSync(executable, [...prefixArgs, '--version'], {
      encoding: 'utf8',
      timeout: 3_000,
      windowsHide: true,
    })
    if (res.status !== 0) return false
    const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
    return /\bPython\s+3\.\d+/i.test(combined)
  } catch {
    return false
  }
}

/**
 * Resolve the platform runtime executable and fixed prefix argv for a supported
 * skill script runtime without spawning the script itself.
 */
export function resolveSkillScriptRuntime(
  runtime: BotSkillScriptRuntime,
  options: ResolveSkillScriptRuntimeOptions = {},
): SkillScriptRuntimeResolution {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const findExec = options.findExecutable ?? ((name: string) => searchExecutableOnPath(name, env, platform))
  const verifyPy3 = options.verifyPython3 ?? defaultVerifyPython3

  switch (runtime) {
    case 'bash': {
      if (platform === 'win32') {
        const directGitBashCandidates: string[] = []
        const pf = getEnvCaseInsensitive(env, 'ProgramFiles')
        const pf86 = getEnvCaseInsensitive(env, 'ProgramFiles(x86)')
        if (pf) directGitBashCandidates.push(path.win32.join(pf, 'Git', 'bin', 'bash.exe'))
        if (pf86) directGitBashCandidates.push(path.win32.join(pf86, 'Git', 'bin', 'bash.exe'))
        if (!options.findExecutable) {
          for (const candidate of directGitBashCandidates) {
            if (fileIsExecutable(candidate, platform)) {
              return { ok: true, runtime, executable: candidate, prefixArgs: [] }
            }
          }
        }
        const bashOnPath = findExec('bash.exe') ?? findExec('bash')
        if (bashOnPath && !isLegacyWslBashPath(bashOnPath, env)) {
          return { ok: true, runtime, executable: bashOnPath, prefixArgs: [] }
        }
        return {
          ok: false,
          runtime,
          error:
            'runtime unavailable: bash executable was not found (install Git for Windows or add bash.exe to PATH).',
        }
      }

      const bashOnPath = findExec('bash')
      if (bashOnPath) {
        return { ok: true, runtime, executable: bashOnPath, prefixArgs: [] }
      }
      return {
        ok: false,
        runtime,
        error: 'runtime unavailable: bash executable was not found on PATH.',
      }
    }

    case 'powershell': {
      const psPrefix = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']
      if (platform === 'win32') {
        let exe = findExec('pwsh.exe') ?? findExec('pwsh')
        if (!exe && !options.findExecutable) {
          const pf = getEnvCaseInsensitive(env, 'ProgramFiles')
          if (pf) {
            const pwsh7 = path.win32.join(pf, 'PowerShell', '7', 'pwsh.exe')
            if (fileIsExecutable(pwsh7, platform)) exe = pwsh7
          }
        }
        exe ??= findExec('powershell.exe') ?? findExec('powershell')
        if (!exe && !options.findExecutable) {
          const sysRoot = getEnvCaseInsensitive(env, 'SystemRoot')
          if (sysRoot) {
            const winPs = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
            if (fileIsExecutable(winPs, platform)) exe = winPs
          }
        }
        if (exe) {
          return { ok: true, runtime, executable: exe, prefixArgs: psPrefix }
        }
        return {
          ok: false,
          runtime,
          error: 'runtime unavailable: PowerShell (pwsh.exe or powershell.exe) was not found.',
        }
      }

      const exe = findExec('pwsh') ?? findExec('powershell')
      if (exe) {
        return { ok: true, runtime, executable: exe, prefixArgs: psPrefix }
      }
      return {
        ok: false,
        runtime,
        error: 'runtime unavailable: PowerShell (pwsh or powershell) was not found on PATH.',
      }
    }

    case 'python': {
      if (platform === 'win32') {
        const pyLauncher = findExec('py.exe') ?? findExec('py')
        if (pyLauncher && verifyPy3(pyLauncher, ['-3'])) {
          return { ok: true, runtime, executable: pyLauncher, prefixArgs: ['-3'] }
        }
        const py3 = findExec('python3.exe') ?? findExec('python3')
        if (py3 && verifyPy3(py3, [])) {
          return { ok: true, runtime, executable: py3, prefixArgs: [] }
        }
        const py = findExec('python.exe') ?? findExec('python')
        if (py && verifyPy3(py, [])) {
          return { ok: true, runtime, executable: py, prefixArgs: [] }
        }
        return {
          ok: false,
          runtime,
          error: 'runtime unavailable: Python 3 (py -3, python3, or python) was not found on PATH.',
        }
      }

      const py3 = findExec('python3')
      if (py3) {
        return { ok: true, runtime, executable: py3, prefixArgs: [] }
      }
      const py = findExec('python')
      if (py && verifyPy3(py, [])) {
        return { ok: true, runtime, executable: py, prefixArgs: [] }
      }
      return {
        ok: false,
        runtime,
        error: 'runtime unavailable: Python 3 (python3 or python) was not found on PATH.',
      }
    }

    case 'node': {
      const exe = platform === 'win32' ? (findExec('node.exe') ?? findExec('node')) : findExec('node')
      if (exe) {
        return { ok: true, runtime, executable: exe, prefixArgs: [] }
      }
      return {
        ok: false,
        runtime,
        error: 'runtime unavailable: Node.js (node) was not found on PATH.',
      }
    }
  }
}

/** Bounded per-stream UTF-8 capture keeping the leading `maxBytes` without splitting UTF-8 code points. */
class BoundedStreamCapture {
  private readonly maxBytes: number
  private readonly chunks: Buffer[] = []
  private keptBytes = 0
  totalBytes = 0
  truncated = false

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(64, Math.floor(maxBytes))
  }

  append(chunk: Buffer | string): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (buf.length === 0) return
    this.totalBytes += buf.length
    if (this.keptBytes >= this.maxBytes) {
      this.truncated = true
      return
    }
    const remaining = this.maxBytes - this.keptBytes
    if (buf.length <= remaining) {
      this.chunks.push(buf)
      this.keptBytes += buf.length
    } else {
      this.chunks.push(buf.subarray(0, remaining))
      this.keptBytes += remaining
      this.truncated = true
    }
  }

  finalize(): { text: string; totalBytes: number; truncated: boolean } {
    let combined = Buffer.concat(this.chunks)
    if (this.truncated && combined.length > 0) {
      // Trim an incomplete trailing UTF-8 multibyte sequence if the byte cap landed mid-character.
      let cut = combined.length
      let back = 0
      while (cut > 0 && back < 4 && (combined[cut - 1] & 0xc0) === 0x80) {
        cut--
        back++
      }
      if (cut > 0) {
        const lead = combined[cut - 1]
        const expectedLen =
          (lead & 0x80) === 0
            ? 1
            : (lead & 0xe0) === 0xc0
              ? 2
              : (lead & 0xf0) === 0xe0
                ? 3
                : (lead & 0xf8) === 0xf0
                  ? 4
                  : 1
        const actualLen = combined.length - (cut - 1)
        if (actualLen < expectedLen) {
          combined = combined.subarray(0, cut - 1)
        }
      }
    }
    const text = redact(sanitizeCommandOutput(combined.toString('utf8')))
    return { text, totalBytes: this.totalBytes, truncated: this.truncated }
  }
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
}

interface StageableAttachment {
  id: string
  /** Optional display/handle id (e.g. `libatt:<id>` for managed library attachments). */
  handle: string
  originalName: string
  storedPath: string
}

function formatAvailableScriptsHint(attachments: readonly StageableAttachment[]): string {
  const scripts = attachments
    .map((att) => ({ att, runtime: detectSkillScriptRuntime(att.originalName) }))
    .filter((entry): entry is { att: StageableAttachment; runtime: BotSkillScriptRuntime } => entry.runtime !== null)
  if (scripts.length === 0) {
    return 'This skill has no runnable script attachments.'
  }
  return `Available scripts: ${scripts
    .map((s) => `${s.att.originalName} (id: ${s.att.handle}, runtime: ${s.runtime})`)
    .join(', ')}.`
}

function resolveScriptAttachment(
  skillLabel: string,
  attachments: readonly StageableAttachment[],
  rawScript: string,
):
  | { ok: true; attachment: StageableAttachment; runtime: BotSkillScriptRuntime }
  | { ok: false; error: string; ambiguous?: boolean } {
  const availableHint = formatAvailableScriptsHint(attachments)
  const parsedLibAttId = parseLibraryAttachmentHandle(rawScript)

  // 1. Exact attachment ID or handle match.
  const byId = attachments.find(
    (att) => att.id === rawScript || att.handle === rawScript || (parsedLibAttId !== null && att.id === parsedLibAttId),
  )
  if (byId) {
    const runtime = detectSkillScriptRuntime(byId.originalName)
    if (!runtime) {
      return {
        ok: false,
        error: `Attachment "${byId.originalName}" (id: ${byId.handle}) in skill ${skillLabel} is not a supported script type. Supported extensions: ${BOT_SKILL_SCRIPT_EXTENSIONS.join(', ')}. ${availableHint}`,
      }
    }
    return { ok: true, attachment: byId, runtime }
  }

  // 2. Match by original filename (exact first, then case-insensitive).
  const exactMatches = attachments.filter((att) => att.originalName === rawScript)
  const matches =
    exactMatches.length > 0
      ? exactMatches
      : attachments.filter((att) => att.originalName.toLowerCase() === rawScript.toLowerCase())

  if (matches.length === 0) {
    return {
      ok: false,
      error: `Script "${rawScript}" was not found in skill ${skillLabel}. ${availableHint}`,
    }
  }
  if (matches.length > 1) {
    return {
      ok: false,
      ambiguous: true,
      error: `Ambiguous script name "${rawScript}" in skill ${skillLabel}: matches ${matches.length} attachments (${matches
        .map((a) => `${a.originalName} [id: ${a.handle}]`)
        .join(', ')}). Specify the attachment id instead. ${availableHint}`,
    }
  }

  const chosen = matches[0]
  const runtime = detectSkillScriptRuntime(chosen.originalName)
  if (!runtime) {
    return {
      ok: false,
      error: `Attachment "${chosen.originalName}" (id: ${chosen.handle}) in skill ${skillLabel} is not a supported script type. Supported extensions: ${BOT_SKILL_SCRIPT_EXTENSIONS.join(', ')}. ${availableHint}`,
    }
  }
  return { ok: true, attachment: chosen, runtime }
}

/**
 * Parse a shebang line (`#!/usr/bin/env <cmd> [arg]` or `#!/path/to/<interp> [arg]`)
 * and resolve its executable without invoking a shell.
 */
export function resolveShebangRuntime(
  shebangLine: string,
  options: { platform: NodeJS.Platform; env: Record<string, string | undefined>; findExecutable?: (name: string) => string | null },
): { ok: true; executable: string; prefixArgs: string[]; runtime: ExternalSkillRuntimeKind } | { ok: false; error: string } {
  const body = shebangLine.replace(/^#!/, '').trim()
  if (!body) return { ok: false, error: 'runtime unavailable: empty shebang line.' }
  const parts = body.split(/\s+/).filter(Boolean)
  if (parts.length === 0) return { ok: false, error: 'runtime unavailable: invalid shebang line.' }

  const findExec =
    options.findExecutable ?? ((name: string) => searchExecutableOnPath(name, options.env, options.platform))

  const head = parts[0]
  const baseHead = path.posix.basename(head.replace(/\\/g, '/'))
  if (baseHead === 'env') {
    const rest = parts.slice(1)
    // Skip optional `-S` flag if present
    const filtered = rest[0] === '-S' ? rest.slice(1) : rest
    const cmd = filtered[0]
    if (!cmd) return { ok: false, error: 'runtime unavailable: shebang env missing interpreter name.' }
    const exe = findExec(cmd)
    if (!exe) {
      return {
        ok: false,
        error: `runtime unavailable: interpreter "${cmd}" from shebang "${shebangLine}" was not found on PATH.`,
      }
    }
    return { ok: true, executable: exe, prefixArgs: filtered.slice(1), runtime: 'shebang' }
  }

  if (fileIsExecutable(head, options.platform)) {
    return { ok: true, executable: head, prefixArgs: parts.slice(1), runtime: 'shebang' }
  }
  const onPath = findExec(baseHead)
  if (onPath) {
    return { ok: true, executable: onPath, prefixArgs: parts.slice(1), runtime: 'shebang' }
  }
  return {
    ok: false,
    error: `runtime unavailable: interpreter "${head}" from shebang "${shebangLine}" was not found or is not executable.`,
  }
}

/**
 * Stage an entire external skill folder into `workspaceDir`, preserving nested
 * directory structure, file contents, and executable modes while rejecting
 * escaping symlinks, symlink loops, VCS dirs, case-insensitive duplicate paths,
 * and exceeding bounded count/depth/total-size limits (FR-21, TR-12).
 */
async function stageExternalSkillFolder(
  sourceFolder: string,
  workspaceDir: string,
  platform: NodeJS.Platform,
): Promise<{ ok: true; fileCount: number; totalBytes: number } | { ok: false; error: string }> {
  let rootReal: string
  try {
    rootReal = await fs.realpath(sourceFolder)
  } catch {
    return { ok: false, error: 'External skill folder is no longer accessible on disk.' }
  }

  let fileCount = 0
  let totalBytes = 0
  const visitedDirs = new Set<string>([rootReal])

  async function copyDir(srcDir: string, destDir: string, depth: number): Promise<{ ok: true } | { ok: false; error: string }> {
    if (depth > EXTERNAL_SKILL_MAX_DEPTH) {
      return {
        ok: false,
        error: `Cannot stage external skill folder: directory depth exceeds maximum (${EXTERNAL_SKILL_MAX_DEPTH}).`,
      }
    }
    const entries = await fs.readdir(srcDir, { withFileTypes: true })
    const seenLower = new Map<string, string>()

    for (const entry of entries) {
      if (EXTERNAL_SKILL_IGNORED_DIR_NAMES.has(entry.name)) continue
      const lowerKey = entry.name.toLowerCase()
      const existing = seenLower.get(lowerKey)
      if (existing) {
        return {
          ok: false,
          error: `Cannot stage external skill folder: duplicate case-insensitive path "${entry.name}" conflicts with "${existing}".`,
        }
      }
      seenLower.set(lowerKey, entry.name)

      const srcPath = path.join(srcDir, entry.name)
      const destPath = path.join(destDir, entry.name)
      if (!isRealPathInsideRoot(workspaceDir, destPath, false)) {
        return { ok: false, error: `Cannot stage path "${entry.name}": escapes temporary workspace.` }
      }

      let realPath: string
      let lstat
      let targetStat
      try {
        lstat = await fs.lstat(srcPath)
        realPath = await fs.realpath(srcPath)
        if (!isRealPathInsideRoot(rootReal, realPath, false)) {
          return {
            ok: false,
            error: `Cannot stage external skill folder: symlink "${entry.name}" resolves outside the skill folder and is blocked.`,
          }
        }
        targetStat = await fs.stat(realPath)
      } catch (err) {
        return {
          ok: false,
          error: `Cannot stage external skill entry "${entry.name}": ${err instanceof Error ? err.message : String(err)}`,
        }
      }

      if (targetStat.isDirectory()) {
        if (visitedDirs.has(realPath)) {
          return {
            ok: false,
            error: `Cannot stage external skill folder: symlink loop detected at "${entry.name}".`,
          }
        }
        visitedDirs.add(realPath)
        await fs.mkdir(destPath, { recursive: true })
        const childRes = await copyDir(lstat.isSymbolicLink() ? realPath : srcPath, destPath, depth + 1)
        if (!childRes.ok) return childRes
        continue
      }

      if (!targetStat.isFile()) continue
      fileCount++
      if (fileCount > EXTERNAL_SKILL_MAX_FILES) {
        return {
          ok: false,
          error: `Cannot stage external skill folder: exceeds maximum file count (${EXTERNAL_SKILL_MAX_FILES}).`,
        }
      }
      totalBytes += targetStat.size
      if (totalBytes > EXTERNAL_SKILL_MAX_STAGE_TOTAL_BYTES) {
        return {
          ok: false,
          error: `Cannot stage external skill folder: exceeds maximum staged size (${EXTERNAL_SKILL_MAX_STAGE_TOTAL_BYTES} bytes).`,
        }
      }

      await fs.copyFile(realPath, destPath)
      if (platform !== 'win32') {
        const mode = targetStat.mode & 0o777
        if (mode !== 0) {
          await fs.chmod(destPath, mode).catch(() => undefined)
        }
      }
    }

    return { ok: true }
  }

  const res = await copyDir(rootReal, workspaceDir, 0)
  if (!res.ok) return res
  return { ok: true, fileCount, totalBytes }
}

export interface CreateSkillScriptBotToolsOptions {
  getDb: () => BotsDb
  /** Base directory where unique temporary run workspaces are created (defaults to `os.tmpdir()`). */
  tempBaseDir?: string | (() => string)
  /** Optional platform override (defaults to `process.platform`). */
  platform?: NodeJS.Platform
  /** Optional source environment override (defaults to `process.env`). */
  getSourceEnv?: () => Record<string, string | undefined>
  /** Optional runtime resolver override for unit testing platform resolution. */
  resolveRuntime?: (runtime: BotSkillScriptRuntime) => SkillScriptRuntimeResolution
  /** Default execution timeout in ms (defaults to 30,000 ms). */
  defaultTimeoutMs?: number
  /** Maximum execution timeout in ms (defaults to 120,000 ms). */
  maxTimeoutMs?: number
  /** Maximum captured bytes per output stream (stdout and stderr each; defaults to 64 KiB). */
  maxOutputBytes?: number
  /** Maximum concurrent skill script executions per bot (defaults to 4). */
  maxConcurrentPerBot?: number
  /** Optional clock override (defaults to `Date.now`). */
  now?: () => number
}

/** Build the first-class `run_skill_script` sandbox bot tool. */
export function createSkillScriptBotTools(options: CreateSkillScriptBotToolsOptions): BotTool[] {
  const { getDb } = options
  const platform = options.platform ?? process.platform
  const defaultTimeoutMs = options.defaultTimeoutMs ?? BOT_SKILL_SCRIPT_DEFAULT_TIMEOUT_MS
  const maxTimeoutMs = options.maxTimeoutMs ?? BOT_SKILL_SCRIPT_MAX_TIMEOUT_MS
  const maxOutputBytes = options.maxOutputBytes ?? BOT_SKILL_SCRIPT_MAX_OUTPUT_BYTES
  const maxConcurrentPerBot = Math.max(1, options.maxConcurrentPerBot ?? BOT_SKILL_SCRIPT_MAX_CONCURRENCY)
  const nowFn = options.now ?? Date.now
  const activeRunsByBot = new Map<string, number>()

  const runSkillScriptTool: BotTool = {
    name: 'run_skill_script',
    label: 'Run skill script',
    category: 'sandbox',
    scope: 'bot',
    workflowEligible: false,
    botEligible: true,
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet:
      'Execute a script or executable belonging to a bot-local, included Skill Library, or included external skill in a staged temp workspace',
    description:
      `Execute a script or executable belonging to one of this bot’s effective skills (bot-local, included Skill Library, or included external folder skill) without constructing a shell command manually. ` +
      `Supported script extensions/runtimes: .sh/.bash (bash), .ps1 (PowerShell), .py (Python 3), and .js/.mjs/.cjs (Node); external folder skills additionally support shebang scripts and platform-executable binaries. ` +
      `Managed/local skills stage all attachments flat into a fresh temporary working directory; external folder skills stage the entire bundle preserving nested paths and executable bits while never modifying source files; arguments are passed directly as argv (shell: false, no shell interpolation). ` +
      `Scripts execute with the current user’s OS permissions (same trust boundary as sandbox shell tools, blocked in read-only mode) using a controlled environment without leaking OpenGit secrets. ` +
      `No dependency installation or virtualenv creation is performed: scripts needing external dependencies or binaries must be self-contained or fail clearly. ` +
      `Default timeout is ${Math.round(defaultTimeoutMs / 1000)}s (max ${Math.round(maxTimeoutMs / 1000)}s); stdout and stderr are each bounded to ${Math.round(maxOutputBytes / 1024)} KiB.`,
    parameters: {
      type: 'object',
      properties: {
        skill: {
          oneOf: [{ type: 'string' }, { type: 'integer' }],
          description: 'Skill slug name, unambiguous handle (local:<id>, library:<id>, external:<id>), or numeric local skill id.',
        },
        script: {
          type: 'string',
          description: 'Script attachment id, libatt:<id>, extfile:<skillId>:<relativePath>, filename, or relative entrypoint path within an external skill folder.',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional command-line arguments passed directly as literal argv entries (no shell expansion).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: BOT_SKILL_SCRIPT_MIN_TIMEOUT_MS,
          maximum: maxTimeoutMs,
          description: `Optional execution timeout in milliseconds (default ${defaultTimeoutMs}, max ${maxTimeoutMs}).`,
        },
      },
      required: ['skill', 'script'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('run_skill_script', args)
    },
    async handler(ctx: BotToolContext, rawArgs: unknown) {
      if (ctx.signal?.aborted) {
        return {
          text: 'Skill script execution cancelled before starting.',
          activityDetail: 'cancelled before start',
          activityError: 'Skill script execution cancelled before starting.',
          details: { ok: false, cancelled: true, timedOut: false, exitCode: null, signal: null, durationMs: 0 },
          isError: true,
        }
      }
      if (!ctx.botId || !ctx.botId.trim()) {
        return {
          text: 'run_skill_script is only available inside a bot session.',
          details: { ok: false, error: 'bot-context-required' },
          isError: true,
        }
      }

      const params = asRecord(rawArgs)
      const rawScript = typeof params.script === 'string' ? params.script.trim() : ''
      if (!rawScript) {
        return {
          text: 'Provide a non-empty script attachment id or filename.',
          details: { ok: false, error: 'missing-script' },
          isError: true,
        }
      }

      // Validate optional args array (literal strings only).
      let scriptArgs: string[] = []
      if (params.args !== undefined) {
        if (!Array.isArray(params.args) || params.args.some((entry) => typeof entry !== 'string')) {
          return {
            text: 'Invalid args: expected an array of strings.',
            details: { ok: false, error: 'invalid-args' },
            isError: true,
          }
        }
        scriptArgs = [...params.args]
      }

      // Validate optional timeoutMs.
      let timeoutMs = defaultTimeoutMs
      if (params.timeoutMs !== undefined) {
        if (
          typeof params.timeoutMs !== 'number' ||
          !Number.isInteger(params.timeoutMs) ||
          params.timeoutMs < BOT_SKILL_SCRIPT_MIN_TIMEOUT_MS ||
          params.timeoutMs > maxTimeoutMs
        ) {
          return {
            text: `Invalid timeoutMs: provide an integer between ${BOT_SKILL_SCRIPT_MIN_TIMEOUT_MS} and ${maxTimeoutMs} ms.`,
            details: { ok: false, error: 'invalid-timeout' },
            isError: true,
          }
        }
        timeoutMs = params.timeoutMs
      }

      const db = getDb()
      const rawSkill = params.skill
      if (
        typeof rawSkill !== 'number' &&
        (typeof rawSkill !== 'string' || !rawSkill.trim())
      ) {
        return {
          text: 'Provide a skill slug name, handle, or numeric skill id.',
          activityDetail: 'skill lookup failed (missing)',
          details: { ok: false, found: false },
          isError: true,
        }
      }
      if (typeof rawSkill === 'number' && (!Number.isInteger(rawSkill) || rawSkill <= 0)) {
        return {
          text: 'Invalid skill: provide a valid skill slug name, handle, or positive integer id.',
          activityDetail: 'skill lookup failed (invalid)',
          details: { ok: false, found: false },
          isError: true,
        }
      }

      const skillLookup = resolveSingleEffectiveSkill(
        db,
        ctx.botId,
        typeof rawSkill === 'number' ? { id: rawSkill, touch: true } : { name: rawSkill.trim(), touch: true },
      )
      if (!skillLookup.ok) {
        return {
          text: skillLookup.error,
          activityDetail: `skill lookup failed (${skillLookup.ambiguous ? 'ambiguous' : 'not found'})`,
          details: {
            ok: false,
            ...(skillLookup.ambiguous ? { ambiguous: true } : { found: false }),
            ...(skillLookup.skillSource ? { skillSource: skillLookup.skillSource } : {}),
            ...(skillLookup.skillRefId ? { skillRefId: skillLookup.skillRefId } : {}),
          },
          isError: true,
        }
      }

      const effectiveSkill = skillLookup.skill
      const skillName = effectiveSkill.name
      const skillLabel =
        effectiveSkill.source === 'local'
          ? `"${skillName}" (#${effectiveSkill.localId})`
          : `"${skillName}" (${effectiveSkill.handle})`
      const commonSkillDetails: Record<string, unknown> = {
        skillSource: effectiveSkill.source,
        skillHandle: effectiveSkill.handle,
        skillName,
        inclusionOrigin: effectiveSkill.inclusionOrigin,
        ...(effectiveSkill.source === 'local' ? { skillId: effectiveSkill.localId } : {}),
        ...(effectiveSkill.source === 'library' ? { skillRefId: String(effectiveSkill.libraryId) } : {}),
        ...(effectiveSkill.source === 'external'
          ? {
              skillRefId: effectiveSkill.externalId,
              sourceId: effectiveSkill.sourceId,
              sourceLabel: effectiveSkill.sourceLabel,
              relativePath: effectiveSkill.relativePath,
            }
          : {}),
      }

      const sourceEnv = options.getSourceEnv ? options.getSourceEnv() : process.env
      const controlledEnv = buildSkillScriptEnv(sourceEnv, platform)

      // Prepare execution plan: either flat managed/local staging OR folder-preserving external staging.
      let runtimeLabel: ExternalSkillRuntimeKind
      let scriptIdForDetails: string
      let scriptNameForDetails: string
      let executablePath: string | null = null
      let prefixArgs: string[] = []
      let directExecuteBinary = false
      let flatStagedPlan: Array<{ attachment: StageableAttachment; stagedName: string }> | null = null
      let targetFlatAttachmentId: string | null = null
      let externalEntryRelPath: string | null = null

      if (effectiveSkill.source === 'external') {
        let relEntry = rawScript
        if (rawScript.startsWith('extfile:')) {
          const parsedExtHandle = parseExternalFileHandle(rawScript)
          if (!parsedExtHandle) {
            return {
              text: `Invalid external file handle "${rawScript}".`,
              activityDetail: `skill ${skillLabel} · invalid external script handle`,
              details: { ok: false, ...commonSkillDetails },
              isError: true,
            }
          }
          if (parsedExtHandle.externalSkillId !== effectiveSkill.externalId) {
            return {
              text: `External file handle "${rawScript}" does not belong to skill ${skillLabel}.`,
              activityDetail: `skill ${skillLabel} · mismatched external script handle`,
              details: { ok: false, ...commonSkillDetails },
              isError: true,
            }
          }
          relEntry = parsedExtHandle.relativePath
        }

        const normalizedEntry = normalizeExternalRelativePath(relEntry)
        if (!normalizedEntry) {
          return {
            text: `Invalid script path "${rawScript}" for external skill ${skillLabel}: path must be relative inside the skill folder.`,
            activityDetail: `skill ${skillLabel} · invalid script path`,
            details: { ok: false, ...commonSkillDetails },
            isError: true,
          }
        }

        const contained = await resolveContainedExternalFile(effectiveSkill.folderPath, normalizedEntry)
        if (!contained.ok) {
          return {
            text: contained.error,
            activityDetail: `skill ${skillLabel} · script containment failed`,
            details: { ok: false, ...commonSkillDetails },
            isError: true,
          }
        }

        const entryStat = await fs.stat(contained.realPath).catch(() => null)
        if (!entryStat || !entryStat.isFile()) {
          return {
            text: `Script "${contained.relativePath}" in external skill ${skillLabel} was not found or is not a file.`,
            activityDetail: `skill ${skillLabel} · script missing`,
            details: { ok: false, ...commonSkillDetails },
            isError: true,
          }
        }

        externalEntryRelPath = contained.relativePath
        scriptIdForDetails = `extfile:${effectiveSkill.externalId}:${contained.relativePath}`
        scriptNameForDetails = contained.relativePath

        const extRuntime = detectSkillScriptRuntime(contained.relativePath)
        if (extRuntime) {
          const runtimeRes = options.resolveRuntime
            ? options.resolveRuntime(extRuntime)
            : resolveSkillScriptRuntime(extRuntime, { platform, env: controlledEnv })
          if (!runtimeRes.ok) {
            return {
              text: runtimeRes.error,
              activityDetail: `skill ${skillLabel} · script "${contained.relativePath}" · runtime=${extRuntime} · unavailable`,
              activityError: runtimeRes.error,
              details: {
                ok: false,
                runtimeUnavailable: true,
                ...commonSkillDetails,
                scriptId: scriptIdForDetails,
                scriptName: scriptNameForDetails,
                runtime: extRuntime,
                exitCode: null,
                signal: null,
                timedOut: false,
                cancelled: false,
                durationMs: 0,
                stdout: '',
                stderr: '',
                stdoutBytes: 0,
                stderrBytes: 0,
                stdoutTruncated: false,
                stderrTruncated: false,
                truncated: false,
              },
              isError: true,
            }
          }
          runtimeLabel = extRuntime
          executablePath = runtimeRes.executable
          prefixArgs = runtimeRes.prefixArgs
        } else {
          // Probe header for shebang or platform-executable binary (FR-21, TR-12).
          const fh = await fs.open(contained.realPath, 'r')
          let head: Buffer
          try {
            const buf = Buffer.alloc(512)
            const { bytesRead } = await fh.read(buf, 0, 512, 0)
            head = buf.subarray(0, bytesRead)
          } finally {
            await fh.close()
          }

          const shebang = extractShebangLine(head)
          if (shebang) {
            const shebangRes = resolveShebangRuntime(shebang, { platform, env: controlledEnv })
            if (!shebangRes.ok) {
              return {
                text: shebangRes.error,
                activityDetail: `skill ${skillLabel} · script "${contained.relativePath}" · shebang runtime unavailable`,
                activityError: shebangRes.error,
                details: {
                  ok: false,
                  runtimeUnavailable: true,
                  ...commonSkillDetails,
                  scriptId: scriptIdForDetails,
                  scriptName: scriptNameForDetails,
                  runtime: 'shebang',
                  exitCode: null,
                  signal: null,
                  timedOut: false,
                  cancelled: false,
                  durationMs: 0,
                  stdout: '',
                  stderr: '',
                  stdoutBytes: 0,
                  stderrBytes: 0,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  truncated: false,
                },
                isError: true,
              }
            }
            runtimeLabel = 'shebang'
            executablePath = shebangRes.executable
            prefixArgs = shebangRes.prefixArgs
          } else {
            const binInfo = inspectBinaryMagic(head, platform)
            const isExec =
              platform === 'win32'
                ? /\.(?:exe|cmd|bat|com)$/i.test(contained.relativePath)
                : (entryStat.mode & 0o111) !== 0
            if (binInfo.format === 'elf' || binInfo.format === 'macho' || binInfo.format === 'pe') {
              if (!binInfo.supportedOnPlatform) {
                const errMsg = binInfo.reason ?? `Unsupported binary format (${binInfo.format}) on ${platform}.`
                return {
                  text: errMsg,
                  activityDetail: `skill ${skillLabel} · script "${contained.relativePath}" · unsupported platform binary`,
                  activityError: errMsg,
                  details: {
                    ok: false,
                    runtimeUnavailable: true,
                    ...commonSkillDetails,
                    scriptId: scriptIdForDetails,
                    scriptName: scriptNameForDetails,
                    runtime: 'binary',
                    exitCode: null,
                    signal: null,
                    timedOut: false,
                    cancelled: false,
                    durationMs: 0,
                    stdout: '',
                    stderr: '',
                    stdoutBytes: 0,
                    stderrBytes: 0,
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    truncated: false,
                  },
                  isError: true,
                }
              }
              if (!isExec) {
                const errMsg = `Binary "${contained.relativePath}" in external skill ${skillLabel} is not marked executable.`
                return {
                  text: errMsg,
                  activityDetail: `skill ${skillLabel} · script "${contained.relativePath}" · not executable`,
                  activityError: errMsg,
                  details: {
                    ok: false,
                    ...commonSkillDetails,
                    scriptId: scriptIdForDetails,
                    scriptName: scriptNameForDetails,
                    runtime: 'binary',
                  },
                  isError: true,
                }
              }
              runtimeLabel = 'binary'
              directExecuteBinary = true
            } else {
              return {
                text: `File "${contained.relativePath}" in external skill ${skillLabel} is not a supported script (${BOT_SKILL_SCRIPT_EXTENSIONS.join(', ')}), shebang script, or platform-executable binary.`,
                activityDetail: `skill ${skillLabel} · unsupported entrypoint "${contained.relativePath}"`,
                details: {
                  ok: false,
                  ...commonSkillDetails,
                  scriptId: scriptIdForDetails,
                  scriptName: scriptNameForDetails,
                },
                isError: true,
              }
            }
          }
        }
      } else {
        // Local or Managed Skill Library skill: flat staging of all skill attachments.
        const attachments: StageableAttachment[] =
          effectiveSkill.source === 'local'
            ? db.listAttachmentsByKnowledge(ctx.botId, effectiveSkill.localId).map((att) => ({
                id: att.id,
                handle: att.id,
                originalName: att.originalName,
                storedPath: att.storedPath,
              }))
            : db.skillLibrary.listProfileAttachments(effectiveSkill.libraryId).map((att) => ({
                id: att.id,
                handle: formatLibraryAttachmentHandle(att.id),
                originalName: att.originalName,
                storedPath: att.storedPath,
              }))

        const scriptLookup = resolveScriptAttachment(skillLabel, attachments, rawScript)
        if (!scriptLookup.ok) {
          return {
            text: scriptLookup.error,
            activityDetail: `skill ${skillLabel} · script lookup failed (${rawScript})`,
            details: {
              ok: false,
              ...commonSkillDetails,
              ...(scriptLookup.ambiguous ? { ambiguous: true } : {}),
            },
            isError: true,
          }
        }

        const { attachment: targetAttachment, runtime } = scriptLookup
        runtimeLabel = runtime
        scriptIdForDetails = targetAttachment.handle
        scriptNameForDetails = targetAttachment.originalName
        targetFlatAttachmentId = targetAttachment.id

        // Validate sanitized staged filenames for ALL skill attachments (prevent duplicates/collisions/traversal).
        const stagedPlan: Array<{ attachment: StageableAttachment; stagedName: string }> = []
        const seenNamesLower = new Map<string, StageableAttachment[]>()
        for (const att of attachments) {
          const stagedName = sanitizeSkillStageFilename(att.originalName)
          if (!stagedName) {
            return {
              text: `Cannot stage attachment "${att.originalName}" (id: ${att.handle}) in skill ${skillLabel}: invalid filename.`,
              activityDetail: `skill ${skillLabel} · invalid attachment filename (${att.handle})`,
              details: {
                ok: false,
                ...commonSkillDetails,
                scriptId: scriptIdForDetails,
                scriptName: scriptNameForDetails,
                runtime,
              },
              isError: true,
            }
          }
          const key = stagedName.toLowerCase()
          const bucket = seenNamesLower.get(key) ?? []
          bucket.push(att)
          seenNamesLower.set(key, bucket)
          stagedPlan.push({ attachment: att, stagedName })
        }

        for (const [, bucket] of seenNamesLower) {
          if (bucket.length > 1) {
            const availableHint = formatAvailableScriptsHint(attachments)
            const stagedLabel = sanitizeSkillStageFilename(bucket[0].originalName) ?? bucket[0].originalName
            return {
              text: `Cannot stage skill ${skillLabel}: duplicate staged filename "${stagedLabel}" (${bucket
                .map((a) => `${a.originalName} [id: ${a.handle}]`)
                .join(', ')}). Remove duplicate attachments before running. ${availableHint}`,
              activityDetail: `skill ${skillLabel} · duplicate staged filename "${stagedLabel}"`,
              details: {
                ok: false,
                duplicateFilename: stagedLabel,
                ...commonSkillDetails,
                scriptId: scriptIdForDetails,
                scriptName: scriptNameForDetails,
                runtime,
              },
              isError: true,
            }
          }
        }

        // Resolve runtime executable BEFORE creating workspace or spawning.
        const runtimeResolution = options.resolveRuntime
          ? options.resolveRuntime(runtime)
          : resolveSkillScriptRuntime(runtime, { platform, env: controlledEnv })

        if (!runtimeResolution.ok) {
          return {
            text: runtimeResolution.error,
            activityDetail: `skill ${skillLabel} · script "${targetAttachment.originalName}" (${targetAttachment.handle}) · runtime=${runtime} · unavailable`,
            activityError: runtimeResolution.error,
            details: {
              ok: false,
              runtimeUnavailable: true,
              ...commonSkillDetails,
              scriptId: scriptIdForDetails,
              scriptName: scriptNameForDetails,
              runtime,
              exitCode: null,
              signal: null,
              timedOut: false,
              cancelled: false,
              durationMs: 0,
              stdout: '',
              stderr: '',
              stdoutBytes: 0,
              stderrBytes: 0,
              stdoutTruncated: false,
              stderrTruncated: false,
              truncated: false,
            },
            isError: true,
          }
        }

        // Verify all stored attachment files exist on disk before staging.
        for (const entry of stagedPlan) {
          const stat = await fs.stat(entry.attachment.storedPath).catch(() => null)
          if (!stat || !stat.isFile()) {
            return {
              text: `Stored file for skill attachment "${entry.attachment.originalName}" (id: ${entry.attachment.handle}) is missing on disk.`,
              activityDetail: `skill ${skillLabel} · missing stored file (${entry.attachment.handle})`,
              details: {
                ok: false,
                ...commonSkillDetails,
                scriptId: scriptIdForDetails,
                scriptName: scriptNameForDetails,
                runtime,
              },
              isError: true,
            }
          }
        }

        executablePath = runtimeResolution.executable
        prefixArgs = runtimeResolution.prefixArgs
        flatStagedPlan = stagedPlan
      }

      // Enforce per-bot concurrency cap.
      const currentActive = activeRunsByBot.get(ctx.botId) ?? 0
      if (currentActive >= maxConcurrentPerBot) {
        return {
          text: `Too many concurrent skill scripts running for this bot (max ${maxConcurrentPerBot}). Wait for an active script to finish before starting another.`,
          activityDetail: `skill ${skillLabel} · script "${scriptNameForDetails}" (${scriptIdForDetails}) · concurrency limit reached`,
          details: {
            ok: false,
            concurrencyLimited: true,
            ...commonSkillDetails,
            scriptId: scriptIdForDetails,
            scriptName: scriptNameForDetails,
            runtime: runtimeLabel,
          },
          isError: true,
        }
      }
      activeRunsByBot.set(ctx.botId, currentActive + 1)

      let workspaceDir: string | null = null
      try {
        const baseTmp =
          typeof options.tempBaseDir === 'function'
            ? options.tempBaseDir()
            : (options.tempBaseDir ?? os.tmpdir())
        await fs.mkdir(baseTmp, { recursive: true })
        workspaceDir = await fs.mkdtemp(path.join(baseTmp, 'opengit-skill-run-'))

        let stagedEntryPath = ''
        if (effectiveSkill.source === 'external' && externalEntryRelPath) {
          const staged = await stageExternalSkillFolder(effectiveSkill.folderPath, workspaceDir, platform)
          if (!staged.ok) {
            return {
              text: staged.error,
              activityDetail: `skill ${skillLabel} · external staging failed`,
              activityError: staged.error,
              details: {
                ok: false,
                ...commonSkillDetails,
                scriptId: scriptIdForDetails,
                scriptName: scriptNameForDetails,
                runtime: runtimeLabel,
              },
              isError: true,
            }
          }
          stagedEntryPath = path.join(workspaceDir, ...externalEntryRelPath.split('/'))
          if (platform !== 'win32' && (directExecuteBinary || runtimeLabel === 'bash')) {
            await fs.chmod(stagedEntryPath, 0o700).catch(() => undefined)
          }
        } else if (flatStagedPlan) {
          for (const entry of flatStagedPlan) {
            const destPath = path.join(workspaceDir, entry.stagedName)
            await fs.copyFile(entry.attachment.storedPath, destPath)
            if (platform !== 'win32' && detectSkillScriptRuntime(entry.stagedName) === 'bash') {
              await fs.chmod(destPath, 0o700).catch(() => undefined)
            }
            if (entry.attachment.id === targetFlatAttachmentId) {
              stagedEntryPath = destPath
            }
          }
        }

        const startedAt = nowFn()
        const stdoutCapture = new BoundedStreamCapture(maxOutputBytes)
        const stderrCapture = new BoundedStreamCapture(maxOutputBytes)
        const spawnCommand = directExecuteBinary ? stagedEntryPath : executablePath!
        const spawnArgs = directExecuteBinary ? [...scriptArgs] : [...prefixArgs, stagedEntryPath, ...scriptArgs]

        let timedOut = false
        let cancelled = false
        let spawnErr: Error | null = null
        let timeoutHandle: ReturnType<typeof setTimeout> | null = null

        const child = spawn(spawnCommand, spawnArgs, {
          cwd: workspaceDir,
          env: controlledEnv,
          shell: false,
          detached: platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })

        const onAbort = (): void => {
          cancelled = true
          if (child.pid) killBackgroundProcessTree(child.pid, platform)
        }

        if (ctx.signal?.aborted) {
          onAbort()
        } else {
          ctx.signal?.addEventListener('abort', onAbort, { once: true })
        }

        timeoutHandle = setTimeout(() => {
          timeoutHandle = null
          if (cancelled) return
          timedOut = true
          if (child.pid) killBackgroundProcessTree(child.pid, platform)
        }, timeoutMs)
        timeoutHandle.unref?.()

        child.stdout?.on('data', (chunk: Buffer) => stdoutCapture.append(chunk))
        child.stderr?.on('data', (chunk: Buffer) => stderrCapture.append(chunk))

        const outcome = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
          let settled = false
          const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
            if (settled) return
            settled = true
            resolve({ exitCode, signal })
          }
          child.once('error', (err) => {
            spawnErr = err
            finish(null, null)
          })
          child.once('close', (code, sig) => {
            finish(code, sig)
          })
        })

        if (timeoutHandle) {
          clearTimeout(timeoutHandle)
          timeoutHandle = null
        }
        ctx.signal?.removeEventListener('abort', onAbort)

        const durationMs = Math.max(0, nowFn() - startedAt)
        const out = stdoutCapture.finalize()
        const err = stderrCapture.finalize()
        const truncated = out.truncated || err.truncated
        const isError =
          spawnErr !== null || timedOut || cancelled || outcome.exitCode !== 0 || outcome.signal !== null

        const statusSummary = timedOut
          ? `timed out after ${timeoutMs}ms (duration: ${durationMs}ms)`
          : cancelled
            ? `cancelled (duration: ${durationMs}ms)`
            : spawnErr
              ? `failed to execute (${redact((spawnErr as Error).message)})`
              : outcome.signal
                ? `terminated by signal ${outcome.signal} (duration: ${durationMs}ms)`
                : `exit code ${outcome.exitCode} (duration: ${durationMs}ms)`

        const lines: string[] = [
          `Skill script "${scriptNameForDetails}" (skill: ${skillLabel}, source: ${effectiveSkill.source}, runtime: ${runtimeLabel})`,
          `Status: ${statusSummary}`,
        ]

        if (out.text || out.truncated) {
          const marker = out.truncated
            ? `\n...[stdout truncated at ${maxOutputBytes} bytes; ${out.totalBytes - maxOutputBytes} bytes omitted]`
            : ''
          lines.push(`stdout:\n${out.text}${marker}`)
        }
        if (err.text || err.truncated) {
          const marker = err.truncated
            ? `\n...[stderr truncated at ${maxOutputBytes} bytes; ${err.totalBytes - maxOutputBytes} bytes omitted]`
            : ''
          lines.push(`stderr:\n${err.text}${marker}`)
        }
        if (!out.text && !out.truncated && !err.text && !err.truncated) {
          lines.push('(no output)')
        }

        const statusToken = timedOut
          ? 'timed_out'
          : cancelled
            ? 'cancelled'
            : spawnErr
              ? 'spawn_error'
              : outcome.signal
                ? `signal=${outcome.signal}`
                : `exit=${outcome.exitCode}`
        const activityDetail = [
          `skill ${skillLabel}`,
          `source=${effectiveSkill.source}`,
          `script "${scriptNameForDetails}" (${scriptIdForDetails})`,
          `runtime=${runtimeLabel}`,
          statusToken,
          `${durationMs}ms`,
          ...(truncated ? ['truncated'] : []),
        ].join(' · ')
        const activityError = isError
          ? `Skill script "${scriptNameForDetails}" (${runtimeLabel}) failed: ${statusSummary}`
          : undefined

        return {
          text: lines.join('\n\n'),
          activityDetail,
          ...(activityError ? { activityError } : {}),
          ...(isError ? { isError: true } : {}),
          details: {
            ok: !isError,
            ...commonSkillDetails,
            scriptId: scriptIdForDetails,
            scriptName: scriptNameForDetails,
            runtime: runtimeLabel,
            exitCode: outcome.exitCode,
            signal: outcome.signal,
            timedOut,
            cancelled,
            durationMs,
            stdout: out.text,
            stderr: err.text,
            stdoutBytes: out.totalBytes,
            stderrBytes: err.totalBytes,
            stdoutTruncated: out.truncated,
            stderrTruncated: err.truncated,
            truncated,
          },
        }
      } finally {
        const remaining = (activeRunsByBot.get(ctx.botId) ?? 1) - 1
        if (remaining <= 0) activeRunsByBot.delete(ctx.botId)
        else activeRunsByBot.set(ctx.botId, remaining)
        if (workspaceDir) {
          await fs.rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined)
        }
      }
    },
  }

  return [runSkillScriptTool]
}

export function registerSkillScriptBotTools(
  registry: BotToolRegistry,
  options: CreateSkillScriptBotToolsOptions,
): void {
  registry.registerAll(createSkillScriptBotTools(options))
}
