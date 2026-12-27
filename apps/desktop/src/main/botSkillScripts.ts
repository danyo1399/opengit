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
  detectSkillScriptRuntime,
  type BotAttachmentRecord,
  type BotKnowledgeItem,
  type BotSkillScriptRuntime,
} from '../shared/bots'
import { killBackgroundProcessTree, sanitizeCommandOutput } from './botBackgroundJobs'
import type { BotsDb } from './botsDb'
import type { BotTool, BotToolContext, BotToolRegistry } from './botToolRegistry'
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

function resolveSkillLookup(
  db: BotsDb,
  botId: string,
  rawSkill: unknown,
): { ok: true; skill: BotKnowledgeItem } | { ok: false; error: string; ambiguous?: boolean } {
  if (typeof rawSkill === 'number') {
    if (!Number.isInteger(rawSkill) || rawSkill <= 0) {
      return { ok: false, error: 'Invalid skill: provide a valid skill slug name or positive integer id.' }
    }
    const byId = db.getKnowledge(botId, { id: rawSkill, kind: 'skill', touch: true })
    if (!byId) {
      return { ok: false, error: `Skill #${rawSkill} was not found for this bot.` }
    }
    return { ok: true, skill: byId }
  }

  if (typeof rawSkill !== 'string' || !rawSkill.trim()) {
    return { ok: false, error: 'Provide a skill slug name or numeric skill id.' }
  }

  const trimmed = rawSkill.trim()
  const byName = db.getKnowledge(botId, { name: trimmed, kind: 'skill', touch: false })
  const numericId = /^\d+$/.test(trimmed) ? Number(trimmed) : null
  const byId =
    numericId !== null && Number.isSafeInteger(numericId) && numericId > 0
      ? db.getKnowledge(botId, { id: numericId, kind: 'skill', touch: false })
      : null

  if (byName && byId && byName.id !== byId.id) {
    return {
      ok: false,
      ambiguous: true,
      error: `Ambiguous skill lookup "${trimmed}": matches both skill #${byId.id} ("${byId.name}") and skill "${byName.name}" (#${byName.id}).`,
    }
  }

  const matched = byName ?? byId
  if (!matched) {
    return { ok: false, error: `Skill "${trimmed}" was not found for this bot.` }
  }
  const touched = db.getKnowledge(botId, { id: matched.id, kind: 'skill', touch: true }) ?? matched
  return { ok: true, skill: touched }
}

function formatAvailableScriptsHint(attachments: readonly BotAttachmentRecord[]): string {
  const scripts = attachments
    .map((att) => ({ att, runtime: detectSkillScriptRuntime(att.originalName) }))
    .filter((entry): entry is { att: BotAttachmentRecord; runtime: BotSkillScriptRuntime } => entry.runtime !== null)
  if (scripts.length === 0) {
    return 'This skill has no runnable script attachments.'
  }
  return `Available scripts: ${scripts
    .map((s) => `${s.att.originalName} (id: ${s.att.id}, runtime: ${s.runtime})`)
    .join(', ')}.`
}

function resolveScriptAttachment(
  skill: BotKnowledgeItem,
  attachments: readonly BotAttachmentRecord[],
  rawScript: string,
):
  | { ok: true; attachment: BotAttachmentRecord; runtime: BotSkillScriptRuntime }
  | { ok: false; error: string; ambiguous?: boolean } {
  const availableHint = formatAvailableScriptsHint(attachments)
  const skillLabel = skill.name ? `"${skill.name}" (#${skill.id})` : `#${skill.id}`

  // 1. Exact attachment ID match.
  const byId = attachments.find((att) => att.id === rawScript)
  if (byId) {
    const runtime = detectSkillScriptRuntime(byId.originalName)
    if (!runtime) {
      return {
        ok: false,
        error: `Attachment "${byId.originalName}" (id: ${byId.id}) in skill ${skillLabel} is not a supported script type. Supported extensions: ${BOT_SKILL_SCRIPT_EXTENSIONS.join(', ')}. ${availableHint}`,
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
        .map((a) => `${a.originalName} [id: ${a.id}]`)
        .join(', ')}). Specify the attachment id instead. ${availableHint}`,
    }
  }

  const chosen = matches[0]
  const runtime = detectSkillScriptRuntime(chosen.originalName)
  if (!runtime) {
    return {
      ok: false,
      error: `Attachment "${chosen.originalName}" (id: ${chosen.id}) in skill ${skillLabel} is not a supported script type. Supported extensions: ${BOT_SKILL_SCRIPT_EXTENSIONS.join(', ')}. ${availableHint}`,
    }
  }
  return { ok: true, attachment: chosen, runtime }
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
      'Execute a skill-owned script (.sh/.bash, .ps1, .py, .js/.mjs/.cjs) in a staged temp workspace with literal argv arguments',
    description:
      `Execute a script attached to one of this bot’s saved skills without constructing a shell command manually. ` +
      `Supported script extensions/runtimes: .sh/.bash (bash), .ps1 (PowerShell), .py (Python 3), and .js/.mjs/.cjs (Node). ` +
      `All attachments of the skill are copied into a fresh temporary working directory using their original filenames so relative helper files resolve cleanly while live stored attachments remain untouched; arguments are passed directly as argv (shell: false, no shell interpolation). ` +
      `Scripts execute with the current user’s OS permissions (same trust boundary as sandbox shell tools, blocked in read-only mode) using a controlled environment without leaking OpenGit secrets. ` +
      `No dependency installation or virtualenv creation is performed in v1: scripts needing external dependencies or binaries must be self-contained or fail clearly. ` +
      `Default timeout is ${Math.round(defaultTimeoutMs / 1000)}s (max ${Math.round(maxTimeoutMs / 1000)}s); stdout and stderr are each bounded to ${Math.round(maxOutputBytes / 1024)} KiB.`,
    parameters: {
      type: 'object',
      properties: {
        skill: {
          oneOf: [{ type: 'string' }, { type: 'integer' }],
          description: 'Skill slug name or numeric skill id belonging to this bot.',
        },
        script: {
          type: 'string',
          description: 'Script attachment id or original filename within the skill.',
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
      const skillLookup = resolveSkillLookup(db, ctx.botId, params.skill)
      if (!skillLookup.ok) {
        return {
          text: skillLookup.error,
          activityDetail: `skill lookup failed (${skillLookup.ambiguous ? 'ambiguous' : 'not found'})`,
          details: { ok: false, ...(skillLookup.ambiguous ? { ambiguous: true } : { found: false }) },
          isError: true,
        }
      }
      const skill = skillLookup.skill
      const skillName = skill.name ?? `skill-${skill.id}`
      const attachments = db.listAttachmentsByKnowledge(ctx.botId, skill.id)

      const scriptLookup = resolveScriptAttachment(skill, attachments, rawScript)
      if (!scriptLookup.ok) {
        return {
          text: scriptLookup.error,
          activityDetail: `skill "${skillName}" (#${skill.id}) · script lookup failed (${rawScript})`,
          details: {
            ok: false,
            skillId: skill.id,
            skillName,
            ...(scriptLookup.ambiguous ? { ambiguous: true } : {}),
          },
          isError: true,
        }
      }

      const { attachment: targetAttachment, runtime } = scriptLookup

      // Validate sanitized staged filenames for ALL skill attachments (prevent duplicates/collisions/traversal).
      const stagedPlan: Array<{ attachment: BotAttachmentRecord; stagedName: string }> = []
      const seenNamesLower = new Map<string, BotAttachmentRecord[]>()
      for (const att of attachments) {
        const stagedName = sanitizeSkillStageFilename(att.originalName)
        if (!stagedName) {
          return {
            text: `Cannot stage attachment "${att.originalName}" (id: ${att.id}) in skill "${skillName}" (#${skill.id}): invalid filename.`,
            activityDetail: `skill "${skillName}" (#${skill.id}) · invalid attachment filename (${att.id})`,
            details: { ok: false, skillId: skill.id, skillName, scriptId: targetAttachment.id, scriptName: targetAttachment.originalName, runtime },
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
            text: `Cannot stage skill "${skillName}" (#${skill.id}): duplicate staged filename "${stagedLabel}" (${bucket
              .map((a) => `${a.originalName} [id: ${a.id}]`)
              .join(', ')}). Remove duplicate attachments before running. ${availableHint}`,
            activityDetail: `skill "${skillName}" (#${skill.id}) · duplicate staged filename "${stagedLabel}"`,
            details: {
              ok: false,
              duplicateFilename: stagedLabel,
              skillId: skill.id,
              skillName,
              scriptId: targetAttachment.id,
              scriptName: targetAttachment.originalName,
              runtime,
            },
            isError: true,
          }
        }
      }

      // Resolve runtime executable BEFORE creating workspace or spawning.
      const sourceEnv = options.getSourceEnv ? options.getSourceEnv() : process.env
      const controlledEnv = buildSkillScriptEnv(sourceEnv, platform)
      const runtimeResolution = options.resolveRuntime
        ? options.resolveRuntime(runtime)
        : resolveSkillScriptRuntime(runtime, { platform, env: controlledEnv })

      if (!runtimeResolution.ok) {
        return {
          text: runtimeResolution.error,
          activityDetail: `skill "${skillName}" (#${skill.id}) · script "${targetAttachment.originalName}" (${targetAttachment.id}) · runtime=${runtime} · unavailable`,
          activityError: runtimeResolution.error,
          details: {
            ok: false,
            runtimeUnavailable: true,
            skillId: skill.id,
            skillName,
            scriptId: targetAttachment.id,
            scriptName: targetAttachment.originalName,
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
            text: `Stored file for skill attachment "${entry.attachment.originalName}" (id: ${entry.attachment.id}) is missing on disk.`,
            activityDetail: `skill "${skillName}" (#${skill.id}) · missing stored file (${entry.attachment.id})`,
            details: {
              ok: false,
              skillId: skill.id,
              skillName,
              scriptId: targetAttachment.id,
              scriptName: targetAttachment.originalName,
              runtime,
            },
            isError: true,
          }
        }
      }

      // Enforce per-bot concurrency cap.
      const currentActive = activeRunsByBot.get(ctx.botId) ?? 0
      if (currentActive >= maxConcurrentPerBot) {
        return {
          text: `Too many concurrent skill scripts running for this bot (max ${maxConcurrentPerBot}). Wait for an active script to finish before starting another.`,
          activityDetail: `skill "${skillName}" (#${skill.id}) · script "${targetAttachment.originalName}" (${targetAttachment.id}) · concurrency limit reached`,
          details: {
            ok: false,
            concurrencyLimited: true,
            skillId: skill.id,
            skillName,
            scriptId: targetAttachment.id,
            scriptName: targetAttachment.originalName,
            runtime,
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
        for (const entry of stagedPlan) {
          const destPath = path.join(workspaceDir, entry.stagedName)
          await fs.copyFile(entry.attachment.storedPath, destPath)
          if (platform !== 'win32' && detectSkillScriptRuntime(entry.stagedName) === 'bash') {
            await fs.chmod(destPath, 0o700).catch(() => undefined)
          }
          if (entry.attachment.id === targetAttachment.id) {
            stagedEntryPath = destPath
          }
        }

        const startedAt = nowFn()
        const stdoutCapture = new BoundedStreamCapture(maxOutputBytes)
        const stderrCapture = new BoundedStreamCapture(maxOutputBytes)
        const spawnArgs = [...runtimeResolution.prefixArgs, stagedEntryPath, ...scriptArgs]

        let timedOut = false
        let cancelled = false
        let spawnErr: Error | null = null
        let timeoutHandle: ReturnType<typeof setTimeout> | null = null

        const child = spawn(runtimeResolution.executable, spawnArgs, {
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
          `Skill script "${targetAttachment.originalName}" (skill: "${skillName}" #${skill.id}, runtime: ${runtime})`,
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
          `skill "${skillName}" (#${skill.id})`,
          `script "${targetAttachment.originalName}" (${targetAttachment.id})`,
          `runtime=${runtime}`,
          statusToken,
          `${durationMs}ms`,
          ...(truncated ? ['truncated'] : []),
        ].join(' · ')
        const activityError = isError
          ? `Skill script "${targetAttachment.originalName}" (${runtime}) failed: ${statusSummary}`
          : undefined

        return {
          text: lines.join('\n\n'),
          activityDetail,
          ...(activityError ? { activityError } : {}),
          ...(isError ? { isError: true } : {}),
          details: {
            ok: !isError,
            skillId: skill.id,
            skillName,
            scriptId: targetAttachment.id,
            scriptName: targetAttachment.originalName,
            runtime,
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
