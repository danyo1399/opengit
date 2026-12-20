/**
 * Bot tool platform: declarative tool registry, permission categories, default
 * policy evaluation, home-folder sandbox enforcement, shared execution context,
 * and mutating-action activity auditing.
 *
 * Every custom bot tool (and built-in sandbox tool descriptor) registers here
 * so `piBackend` builds bot sessions from the registry rather than hard-coded
 * lists, and `bots.ts` enforces approvals, sandbox confinement, and audit rules
 * uniformly across all categories.
 */
import { existsSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ActivityEntry } from '../shared/activity'
import { toolSummary, type AgentAccessMode, type AgentChatEvent } from '../shared/agentChat'
import { DEFAULT_PROFILE } from '../shared/profiles'
import { recordActivity } from './activity'
import type { AgentCustomTool, AgentCustomToolResult, AgentSessionToolSet } from './aiBackend'

export const BOT_TOOL_CATEGORIES = [
  'sandbox',
  'retrieval',
  'communication',
  'opengit-read',
  'opengit-action',
  'agent-management',
] as const

export type BotToolCategory = (typeof BOT_TOOL_CATEGORIES)[number]

export const BOT_TOOL_APPROVAL_POLICIES = ['none', 'once', 'always', 'required'] as const

export type BotToolApprovalPolicy = (typeof BOT_TOOL_APPROVAL_POLICIES)[number]

export type JSONSchema = Record<string, unknown>

/** Active profile's git identity exposed to bot tool handlers for attribution. */
export interface BotProfileIdentity {
  profileId: string
  profileName: string
  authorName: string
  email: string
  /** Path to the profile's generated `GIT_CONFIG_GLOBAL` file, when configured. */
  gitConfigGlobal?: string
}

export function defaultBotProfileIdentity(): BotProfileIdentity {
  return {
    profileId: DEFAULT_PROFILE.id,
    profileName: DEFAULT_PROFILE.name,
    authorName: DEFAULT_PROFILE.authorName,
    email: DEFAULT_PROFILE.email,
    ...(process.env.GIT_CONFIG_GLOBAL ? { gitConfigGlobal: process.env.GIT_CONFIG_GLOBAL } : {}),
  }
}

/** Shared execution context passed to every registered `BotTool` handler. */
export interface BotToolContext {
  botId: string
  botName?: string
  homeDir?: string
  profileIdentity: BotProfileIdentity
  emit: (event: AgentChatEvent) => void
  signal?: AbortSignal
}

/** Result returned by a `BotTool` handler. */
export interface BotToolResult extends AgentCustomToolResult {
  /** Optional repository path associated with this tool execution (for activity-log attribution). */
  repoPath?: string | null
  /** Optional concise detail line override for the activity log when mutating. */
  activityDetail?: string
}

export type ToolResult = BotToolResult

/** Formal bot tool declaration registered in `BotToolRegistry`. */
export interface BotTool {
  name: string
  /** Optional human-readable display label (defaults to `name`). */
  label?: string
  description: string
  /** Optional concise prompt snippet shown in pi's tool list. */
  promptSnippet?: string
  parameters: JSONSchema
  category: BotToolCategory
  handler: (ctx: BotToolContext, args: unknown) => Promise<ToolResult>
  /** Approval policy override; defaults from `category` when omitted. */
  approval?: BotToolApprovalPolicy
  /** Override whether this tool stays enabled in `readonly` access mode. */
  readOnlySafe?: boolean
  /** Override whether executing this tool is audited in `recordActivity` with `scope: 'bot'`. */
  mutating?: boolean
  /** Optional formatter for concise transcript chips and activity log details. */
  summarize?: (args: unknown) => string
}

export const SANDBOX_READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls'] as const
export const SANDBOX_MUTATING_TOOLS = ['edit', 'write', 'bash', 'powershell'] as const
export const SANDBOX_BUILTIN_TOOL_NAMES = [
  ...SANDBOX_READ_ONLY_TOOLS,
  ...SANDBOX_MUTATING_TOOLS,
] as const

export type SandboxBuiltinToolName = (typeof SANDBOX_BUILTIN_TOOL_NAMES)[number]

const SANDBOX_READ_ONLY_SET: ReadonlySet<string> = new Set(SANDBOX_READ_ONLY_TOOLS)
const SANDBOX_MUTATING_SET: ReadonlySet<string> = new Set(SANDBOX_MUTATING_TOOLS)
const SANDBOX_BUILTIN_SET: ReadonlySet<string> = new Set(SANDBOX_BUILTIN_TOOL_NAMES)
const SANDBOX_NORMAL_ACTIVE_SET: ReadonlySet<string> = new Set(['read', 'bash', 'edit', 'write'])

const VALID_CATEGORY_SET: ReadonlySet<string> = new Set(BOT_TOOL_CATEGORIES)
const VALID_APPROVAL_SET: ReadonlySet<string> = new Set(BOT_TOOL_APPROVAL_POLICIES)

/** Default approval policy per permission category. */
export const DEFAULT_CATEGORY_APPROVAL: Readonly<Record<BotToolCategory, BotToolApprovalPolicy>> = {
  sandbox: 'none',
  retrieval: 'none',
  communication: 'none',
  'opengit-read': 'none',
  'opengit-action': 'required',
  'agent-management': 'required',
}

export function defaultApprovalForCategory(category: BotToolCategory): BotToolApprovalPolicy {
  return DEFAULT_CATEGORY_APPROVAL[category]
}

export function isSandboxToolName(toolName: string): toolName is SandboxBuiltinToolName {
  return SANDBOX_BUILTIN_SET.has(toolName)
}

export function isBotToolMutating(tool: Pick<BotTool, 'name' | 'category' | 'mutating'>): boolean {
  if (typeof tool.mutating === 'boolean') return tool.mutating
  switch (tool.category) {
    case 'opengit-action':
    case 'agent-management':
      return true
    case 'sandbox':
      return SANDBOX_MUTATING_SET.has(tool.name)
    case 'retrieval':
    case 'opengit-read':
    case 'communication':
      return false
  }
}

export function isBotToolReadOnlySafe(
  tool: Pick<BotTool, 'name' | 'category' | 'readOnlySafe' | 'mutating'>,
): boolean {
  if (typeof tool.readOnlySafe === 'boolean') return tool.readOnlySafe
  switch (tool.category) {
    case 'retrieval':
    case 'opengit-read':
      return true
    case 'communication':
      return !isBotToolMutating(tool)
    case 'sandbox':
      return !isBotToolMutating(tool)
    case 'opengit-action':
    case 'agent-management':
      return false
  }
}

export type RegisteredBotTool =
  | {
      kind: 'builtin'
      name: SandboxBuiltinToolName
      label: string
      category: 'sandbox'
      approval: BotToolApprovalPolicy
      readOnlySafe: boolean
      mutating: boolean
      activeInNormal: boolean
      activeInReadOnly: boolean
      summarize?: (args: unknown) => string
    }
  | {
      kind: 'custom'
      tool: BotTool
      name: string
      label: string
      category: BotToolCategory
      approval: BotToolApprovalPolicy
      readOnlySafe: boolean
      mutating: boolean
      activeInNormal: boolean
      activeInReadOnly: boolean
      summarize?: (args: unknown) => string
    }

export const DEFAULT_COMMUNICATION_MAX_DEPTH = 5

export interface CommunicationLimits {
  /** Current hop depth in a bot-to-bot message chain (0 for user-initiated runs). */
  depth?: number
  /** Maximum allowed hops before refusing further communication (defaults to 5). */
  maxDepth?: number
  /** Remaining call/token budget for the current window; <= 0 refuses communication. */
  budgetRemaining?: number
}

export interface BotToolPolicyBlock {
  reason: string
}

export interface EvaluateBotToolPolicyOptions {
  botId: string
  homeDir: string
  accessMode: AgentAccessMode
  /** Tool names permanently granted "always" approval for this bot. */
  alwaysAllowedTools?: ReadonlySet<string>
  /** Optional depth/budget limits applied to `communication` tools. */
  communicationLimits?: CommunicationLimits
  /** Optional custom communication guard callback (e.g. cycle detection / hourly budget from #62). */
  checkCommunicationPolicy?: (call: {
    botId: string
    toolName: string
    input: unknown
  }) => BotToolPolicyBlock | null
  /** Optional guard callback for `agent-management` tools (e.g. depth cap / descendant checks from #64). */
  checkAgentManagementPolicy?: (call: {
    botId: string
    toolName: string
    input: unknown
  }) => BotToolPolicyBlock | null
}

export type BotToolPolicyResult =
  | {
      decision: 'allow'
      category: BotToolCategory
      effectiveApproval: BotToolApprovalPolicy
      mutating: boolean
      reason?: string
    }
  | {
      decision: 'ask'
      category: BotToolCategory
      effectiveApproval: BotToolApprovalPolicy
      mutating: boolean
      /** Whether answering "always" should persist for this tool on this bot. */
      persistAlways: boolean
      /** Whether switching the bot to `full` access mode may auto-allow this pending prompt. */
      bypassOnFullAccess: boolean
    }
  | {
      decision: 'block'
      category?: BotToolCategory
      reason: string
    }

export type SandboxCheckResult =
  | { ok: true; resolvedPath?: string }
  | { ok: false; reason: string }

function normalizeForCompare(target: string): string {
  const resolved = path.resolve(target)
  const stripped = resolved.length > 1 && resolved.endsWith(path.sep) ? resolved.slice(0, -1) : resolved
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped
}

function isPathInsideRoot(candidate: string, root: string): boolean {
  const normCandidate = normalizeForCompare(candidate)
  const normRoot = normalizeForCompare(root)
  if (normCandidate === normRoot) return true
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`
  return normCandidate.startsWith(prefix)
}

/**
 * Resolve `targetPath` to its canonical real path even when the leaf (or nested
 * subdirectories to be created by `write`) does not yet exist on disk.
 */
function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  try {
    return realpathSync(resolved)
  } catch {
    // Walk up until an existing ancestor is found, canonicalize it, and rejoin the tail.
    const tail: string[] = []
    let cursor = resolved
    while (true) {
      const parent = path.dirname(cursor)
      if (parent === cursor) return resolved
      tail.unshift(path.basename(cursor))
      cursor = parent
      try {
        const realAncestor = realpathSync(cursor)
        return path.join(realAncestor, ...tail)
      } catch {
        // Keep walking upward.
      }
    }
  }
}

/** Strip pi's optional leading `@` prefix and expand leading `~` when appropriate. */
function expandSandboxInputPath(rawPath: string): { ok: true; expanded: string } | { ok: false; reason: string } {
  if (rawPath.includes('\0')) {
    return { ok: false, reason: 'Access denied: path contains a NUL byte.' }
  }
  const trimmed = rawPath.trim()
  const withoutAt = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed
  if (!withoutAt) return { ok: true, expanded: '' }

  // Block `~username/...` expansion explicitly since it targets another user's home.
  if (/^~[^/\\]/.test(withoutAt)) {
    return {
      ok: false,
      reason: `Access denied: path "${rawPath}" escapes the bot home folder.`,
    }
  }
  if (withoutAt === '~') {
    return { ok: true, expanded: os.homedir() }
  }
  if (withoutAt.startsWith('~/') || withoutAt.startsWith('~\\')) {
    return { ok: true, expanded: path.join(os.homedir(), withoutAt.slice(2)) }
  }
  // On POSIX, explicitly reject Windows drive-letter or UNC paths so cross-platform tests behave uniformly.
  if (process.platform !== 'win32' && (/^[A-Za-z]:[\\/]/.test(withoutAt) || withoutAt.startsWith('\\\\'))) {
    return {
      ok: false,
      reason: `Access denied: path "${rawPath}" escapes the bot home folder.`,
    }
  }
  return { ok: true, expanded: withoutAt }
}

/**
 * Verify that `rawPath` resolves strictly inside `homeDir`, catching relative
 * `..` traversal, absolute paths, tilde paths, prefix collisions, and symlinks
 * pointing outside `homeDir` (including symlinks traversed before a `..` segment).
 */
export function validateSandboxPath(rawPath: string | undefined, homeDir: string): SandboxCheckResult {
  const resolvedHome = path.resolve(homeDir)
  const realHome = canonicalizePath(resolvedHome)

  if (rawPath === undefined || rawPath === '') {
    return { ok: true, resolvedPath: realHome }
  }

  const expandedResult = expandSandboxInputPath(rawPath)
  if (!expandedResult.ok) return expandedResult
  const expanded = expandedResult.expanded
  if (!expanded) {
    return { ok: true, resolvedPath: realHome }
  }

  // If the input contains `..`, check every existing prefix before lexical collapse so
  // `symlink-outside/../file` cannot hide a symlink jump through `..`.
  const segments = expanded.split(/[\\/]+/).filter(Boolean)
  if (segments.includes('..') && !path.isAbsolute(expanded)) {
    let walk = resolvedHome
    for (const seg of segments) {
      if (seg === '.' || seg === '..') {
        walk = path.resolve(walk, seg)
      } else {
        walk = path.join(walk, seg)
      }
      if (existsSync(walk)) {
        const canonicalStep = canonicalizePath(walk)
        if (!isPathInsideRoot(canonicalStep, realHome)) {
          return {
            ok: false,
            reason: `Access denied: path "${rawPath}" escapes the bot home folder.`,
          }
        }
      }
    }
  }

  const resolvedTarget = path.resolve(resolvedHome, expanded)
  const canonicalTarget = canonicalizePath(resolvedTarget)

  if (!isPathInsideRoot(canonicalTarget, realHome)) {
    return {
      ok: false,
      reason: `Access denied: path "${rawPath}" is outside the bot home folder.`,
    }
  }

  return { ok: true, resolvedPath: canonicalTarget }
}

/** Verify that a glob/find pattern cannot escape `homeDir` via `..`, `~`, or absolute prefixes. */
export function validateSandboxGlob(pattern: string | undefined, fieldName: string): SandboxCheckResult {
  if (!pattern) return { ok: true }
  if (pattern.includes('\0')) {
    return { ok: false, reason: `Access denied: ${fieldName} contains a NUL byte.` }
  }
  const trimmed = pattern.trim()
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    trimmed.startsWith('~') ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)
  ) {
    return {
      ok: false,
      reason: `Access denied: ${fieldName} "${pattern}" cannot target paths outside the bot home folder.`,
    }
  }
  return { ok: true }
}

interface ShellToken {
  value: string
  quoted: boolean
  isOperator: boolean
}

/** Lightweight shell command tokenizer splitting commands, operators, and quoted arguments. */
function tokenizeShellCommand(command: string): ShellToken[] {
  const tokens: ShellToken[] = []
  let current = ''
  let currentQuoted = false
  let quote: "'" | '"' | null = null

  const flush = () => {
    if (current.length > 0) {
      tokens.push({ value: current, quoted: currentQuoted, isOperator: false })
      current = ''
      currentQuoted = false
    }
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < command.length) {
        current += command[++i]!
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      current += ch
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      currentQuoted = true
      continue
    }

    if (ch === '\\' && i + 1 < command.length) {
      current += command[++i]!
      continue
    }

    if (/\s/.test(ch)) {
      flush()
      continue
    }

    // Two-character shell operators.
    const two = command.slice(i, i + 2)
    if (two === '&&' || two === '||' || two === ';;') {
      flush()
      tokens.push({ value: two, quoted: false, isOperator: true })
      i++
      continue
    }

    if (ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      flush()
      tokens.push({ value: ch, quoted: false, isOperator: true })
      continue
    }

    current += ch
  }
  flush()
  return tokens
}

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//
const ALLOWED_SYSTEM_PATHS: ReadonlySet<string> = new Set(['/dev/null'])
const REDIRECTION_PREFIX_RE = /^(?:\d+)?(?:>>?|<<?|<>|&>|&>>)(.*)$/
const ENV_HOME_ESCAPE_RE = /\$(?:HOME|OLDPWD)\b|\$\{(?:HOME|OLDPWD)\b/

function extractCandidatePathValues(rawToken: string): string[] {
  const candidates: string[] = []
  const cleaned = rawToken.replace(/^[`$(]+/, '').replace(/[)`]+$/, '')
  if (!cleaned) return candidates

  const redirMatch = REDIRECTION_PREFIX_RE.exec(cleaned)
  if (redirMatch) {
    const target = redirMatch[1]?.trim()
    if (target && !/^&\d+$/.test(target)) candidates.push(target)
    return candidates
  }

  candidates.push(cleaned)

  // Inspect values in `KEY=VALUE` and `--flag=VALUE`.
  const eqIdx = cleaned.indexOf('=')
  if (eqIdx > 0 && eqIdx < cleaned.length - 1) {
    candidates.push(cleaned.slice(eqIdx + 1))
  }

  // Inspect nested quoted path literals inside inline scripts (e.g. `node -e "read('/etc/passwd')"`).
  const nestedLiteralRe = /'([^']+)'|"([^"]+)"/g
  let match: RegExpExecArray | null
  while ((match = nestedLiteralRe.exec(cleaned)) !== null) {
    const inner = (match[1] ?? match[2] ?? '').trim()
    if (inner) candidates.push(inner)
  }

  return candidates
}

function looksLikePathEscapeCandidate(value: string): boolean {
  if (!value || ALLOWED_SYSTEM_PATHS.has(value)) return false
  if (URL_SCHEME_RE.test(value)) {
    return value.toLowerCase().startsWith('file://')
  }
  if (value.startsWith('/') || value.startsWith('~')) return true
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')) return true
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value)) return true
  return false
}

/**
 * Inspect a shell command (`bash` / `powershell`) and block attempts to access
 * paths outside `homeDir` (relative `..`, absolute paths, `~`, `$HOME`, `cd`
 * escapes, or symlinks inside `homeDir` pointing outside `homeDir`).
 */
export function validateSandboxCommand(command: string, homeDir: string): SandboxCheckResult {
  if (command.includes('\0')) {
    return { ok: false, reason: 'Access denied: command contains a NUL byte.' }
  }
  if (ENV_HOME_ESCAPE_RE.test(command)) {
    return {
      ok: false,
      reason: 'Access denied: shell commands cannot reference $HOME or $OLDPWD outside the bot home folder.',
    }
  }

  const tokens = tokenizeShellCommand(command)
  let segmentStart = true

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token.isOperator) {
      segmentStart = true
      continue
    }

    // Check `cd` / `pushd` / `Set-Location` directory changes explicitly.
    if (segmentStart) {
      segmentStart = false
      const lowerCmd = token.value.toLowerCase()
      if (lowerCmd === 'cd' || lowerCmd === 'pushd' || lowerCmd === 'set-location' || lowerCmd === 'sl') {
        const next = tokens[i + 1]
        if (!next || next.isOperator || next.value === '-' || next.value === '~') {
          return {
            ok: false,
            reason: 'Access denied: changing directory outside the bot home folder is not allowed.',
          }
        }
        const check = validateSandboxPath(next.value, homeDir)
        if (!check.ok) return check
      }
    }

    if ((token.value.includes('$') || token.value.includes('`')) && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(token.value)) {
      return {
        ok: false,
        reason: `Access denied: path "${token.value}" escapes the bot home folder.`,
      }
    }

    const candidates = extractCandidatePathValues(token.value)
    for (const candidate of candidates) {
      if (ALLOWED_SYSTEM_PATHS.has(candidate)) continue
      if (candidate.toLowerCase().startsWith('file://')) {
        return {
          ok: false,
          reason: `Access denied: URI "${candidate}" cannot target paths outside the bot home folder.`,
        }
      }
      if (candidate.includes('$') && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(candidate)) {
        return {
          ok: false,
          reason: `Access denied: path "${candidate}" escapes the bot home folder.`,
        }
      }
      if (looksLikePathEscapeCandidate(candidate)) {
        const check = validateSandboxPath(candidate, homeDir)
        if (!check.ok) return check
        continue
      }

      // Check relative tokens too so `cat linkdir/secret.txt` or `echo x > linkdir/out.txt`
      // cannot traverse a symlink inside homeDir that points outside homeDir.
      if (candidate && !candidate.startsWith('-') && !URL_SCHEME_RE.test(candidate)) {
        const check = validateSandboxPath(candidate, homeDir)
        if (!check.ok) return check
      }
    }
  }

  return { ok: true }
}

/** Validate a sandbox tool call's arguments against the bot's `homeDir`. */
export function validateSandboxToolCall(toolName: string, input: unknown, homeDir: string): SandboxCheckResult {
  const args = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}

  if (toolName === 'bash' || toolName === 'powershell') {
    const command = typeof args.command === 'string' ? args.command : ''
    return validateSandboxCommand(command, homeDir)
  }

  if (
    toolName === 'read' ||
    toolName === 'write' ||
    toolName === 'edit' ||
    toolName === 'ls' ||
    toolName === 'grep' ||
    toolName === 'find'
  ) {
    if (typeof args.path === 'string') {
      const check = validateSandboxPath(args.path, homeDir)
      if (!check.ok) return check
    }
    if (typeof args.file_path === 'string') {
      const check = validateSandboxPath(args.file_path, homeDir)
      if (!check.ok) return check
    }
    if (toolName === 'grep' && typeof args.glob === 'string') {
      const check = validateSandboxGlob(args.glob, 'glob')
      if (!check.ok) return check
    }
    if (toolName === 'find' && typeof args.pattern === 'string') {
      const check = validateSandboxGlob(args.pattern, 'pattern')
      if (!check.ok) return check
    }
  }

  return { ok: true }
}

export interface BotToolAuditInput {
  botId: string
  botName?: string
  toolName: string
  toolLabel?: string
  category: BotToolCategory
  detail: string
  repoPath?: string | null
  at: number
  durationMs: number
  ok: boolean
  error?: string
}

export type BotToolAuditSink = (entry: BotToolAuditInput) => void

/** Record a mutating bot tool action in the application activity log under `scope: 'bot'`. */
export function recordBotToolActivity(input: BotToolAuditInput): ActivityEntry {
  const actor = input.botName?.trim() || input.botId
  const action = input.toolLabel?.trim() || input.toolName
  return recordActivity({
    scope: 'bot',
    botId: input.botId,
    repoPath: input.repoPath ?? null,
    at: input.at,
    label: `Bot (${actor}): ${action}`,
    detail: input.detail,
    durationMs: Math.max(0, input.durationMs),
    ok: input.ok,
    error: input.ok ? '' : (input.error ?? 'Tool execution failed.'),
  })
}

export interface BuildSessionToolSetOptions {
  botId: string
  botName?: string | (() => string)
  homeDir: string
  getProfileIdentity?: () => BotProfileIdentity
  emit?: (event: AgentChatEvent) => void
  /** Optional audit sink override; defaults to `recordBotToolActivity` (`recordActivity` with `scope: 'bot'`). */
  recordAudit?: BotToolAuditSink
}

/** Evaluate permission and approval policy for one registered tool entry. */
export function evaluateRegisteredBotToolPolicy(
  entry: RegisteredBotTool | undefined,
  toolName: string,
  input: unknown,
  options: EvaluateBotToolPolicyOptions,
): BotToolPolicyResult {
  if (!entry) {
    return {
      decision: 'block',
      reason: `Tool "${toolName}" is not registered in the bot tool registry.`,
    }
  }

  if (entry.category === 'sandbox') {
    const sandboxCheck = validateSandboxToolCall(entry.name, input, options.homeDir)
    if (!sandboxCheck.ok) {
      return {
        decision: 'block',
        category: 'sandbox',
        reason: sandboxCheck.reason,
      }
    }
  }

  if (options.accessMode === 'readonly' && !entry.readOnlySafe) {
    return {
      decision: 'block',
      category: entry.category,
      reason: `Tool "${entry.name}" is not available in read-only mode.`,
    }
  }

  if (entry.category === 'communication') {
    const limits = options.communicationLimits
    if (limits) {
      const maxDepth = limits.maxDepth ?? DEFAULT_COMMUNICATION_MAX_DEPTH
      if (typeof limits.depth === 'number' && limits.depth >= maxDepth) {
        return {
          decision: 'block',
          category: 'communication',
          reason: `Communication depth limit (${maxDepth}) reached.`,
        }
      }
      if (typeof limits.budgetRemaining === 'number' && limits.budgetRemaining <= 0) {
        return {
          decision: 'block',
          category: 'communication',
          reason: 'Communication budget exhausted.',
        }
      }
    }
    const guardBlock = options.checkCommunicationPolicy?.({
      botId: options.botId,
      toolName: entry.name,
      input,
    })
    if (guardBlock) {
      return {
        decision: 'block',
        category: 'communication',
        reason: guardBlock.reason,
      }
    }
  }

  if (entry.category === 'agent-management') {
    const guardBlock = options.checkAgentManagementPolicy?.({
      botId: options.botId,
      toolName: entry.name,
      input,
    })
    if (guardBlock) {
      return {
        decision: 'block',
        category: 'agent-management',
        reason: guardBlock.reason,
      }
    }
  }

  const effectiveApproval = entry.approval
  if (effectiveApproval === 'once') {
    return {
      decision: 'ask',
      category: entry.category,
      effectiveApproval,
      mutating: entry.mutating,
      persistAlways: false,
      bypassOnFullAccess: false,
    }
  }

  if (effectiveApproval === 'required') {
    if (options.alwaysAllowedTools?.has(entry.name)) {
      return {
        decision: 'allow',
        category: entry.category,
        effectiveApproval,
        mutating: entry.mutating,
        reason: 'persisted-always',
      }
    }
    return {
      decision: 'ask',
      category: entry.category,
      effectiveApproval,
      mutating: entry.mutating,
      persistAlways: true,
      bypassOnFullAccess: false,
    }
  }

  if (effectiveApproval === 'always') {
    return {
      decision: 'allow',
      category: entry.category,
      effectiveApproval,
      mutating: entry.mutating,
    }
  }

  // `effectiveApproval === 'none'`: mutating sandbox tools still honor the bot's `ask` access mode.
  if (entry.category === 'sandbox' && entry.mutating && options.accessMode === 'ask') {
    if (options.alwaysAllowedTools?.has(entry.name)) {
      return {
        decision: 'allow',
        category: entry.category,
        effectiveApproval,
        mutating: true,
        reason: 'persisted-always',
      }
    }
    return {
      decision: 'ask',
      category: entry.category,
      effectiveApproval,
      mutating: true,
      persistAlways: true,
      bypassOnFullAccess: true,
    }
  }

  return {
    decision: 'allow',
    category: entry.category,
    effectiveApproval,
    mutating: entry.mutating,
  }
}

/**
 * Registry of tools available to a bot session.
 *
 * Holds both built-in sandbox tool descriptors (`read`, `grep`, `find`, `ls`,
 * `edit`, `write`, `bash`, `powershell`) and custom `BotTool` definitions across
 * all permission categories.
 */
export class BotToolRegistry {
  private readonly entries = new Map<string, RegisteredBotTool>()

  /** Register a custom `BotTool` with validated metadata. */
  register(tool: BotTool, options?: { replace?: boolean }): void {
    const name = typeof tool.name === 'string' ? tool.name.trim() : ''
    if (!name) throw new Error('Bot tool name must be a non-empty string.')
    if (!VALID_CATEGORY_SET.has(tool.category)) {
      throw new Error(`Invalid bot tool category "${String(tool.category)}" for tool "${name}".`)
    }
    if (tool.approval !== undefined && !VALID_APPROVAL_SET.has(tool.approval)) {
      throw new Error(`Invalid bot tool approval policy "${String(tool.approval)}" for tool "${name}".`)
    }
    if (!tool.parameters || typeof tool.parameters !== 'object' || Array.isArray(tool.parameters)) {
      throw new Error(`Bot tool "${name}" must declare a JSON-schema object for parameters.`)
    }
    if (typeof tool.handler !== 'function') {
      throw new Error(`Bot tool "${name}" must provide a handler function.`)
    }
    if (!options?.replace && this.entries.has(name)) {
      throw new Error(`Bot tool "${name}" is already registered.`)
    }

    const approval = tool.approval ?? defaultApprovalForCategory(tool.category)
    const mutating = isBotToolMutating(tool)
    const readOnlySafe = isBotToolReadOnlySafe(tool)

    this.entries.set(name, {
      kind: 'custom',
      tool: { ...tool, name },
      name,
      label: tool.label?.trim() || name,
      category: tool.category,
      approval,
      readOnlySafe,
      mutating,
      activeInNormal: true,
      activeInReadOnly: readOnlySafe,
      summarize: tool.summarize,
    })
  }

  /** Register multiple custom `BotTool`s in order. */
  registerAll(tools: readonly BotTool[], options?: { replace?: boolean }): void {
    for (const tool of tools) this.register(tool, options)
  }

  /** Register pi's built-in file and shell tools under the `sandbox` category. */
  registerBuiltinSandboxTools(names: readonly SandboxBuiltinToolName[] = SANDBOX_BUILTIN_TOOL_NAMES): void {
    for (const name of names) {
      if (!SANDBOX_BUILTIN_SET.has(name)) {
        throw new Error(`Unknown built-in sandbox tool "${String(name)}".`)
      }
      const readOnlySafe = SANDBOX_READ_ONLY_SET.has(name)
      const mutating = SANDBOX_MUTATING_SET.has(name)
      this.entries.set(name, {
        kind: 'builtin',
        name,
        label: name,
        category: 'sandbox',
        approval: defaultApprovalForCategory('sandbox'),
        readOnlySafe,
        mutating,
        activeInNormal: SANDBOX_NORMAL_ACTIVE_SET.has(name),
        activeInReadOnly: readOnlySafe,
      })
    }
  }

  unregister(name: string): boolean {
    return this.entries.delete(name)
  }

  has(name: string): boolean {
    return this.entries.has(name)
  }

  get(name: string): RegisteredBotTool | undefined {
    return this.entries.get(name)
  }

  list(filter?: { category?: BotToolCategory; kind?: 'builtin' | 'custom' }): RegisteredBotTool[] {
    const all = [...this.entries.values()]
    return all.filter((entry) => {
      if (filter?.category && entry.category !== filter.category) return false
      if (filter?.kind && entry.kind !== filter.kind) return false
      return true
    })
  }

  names(filter?: { category?: BotToolCategory; kind?: 'builtin' | 'custom' }): string[] {
    return this.list(filter).map((entry) => entry.name)
  }

  /** Format a concise summary for a tool call using the registered formatter or shared fallback. */
  summarizeTool(toolName: string, args: unknown): string {
    const entry = this.entries.get(toolName)
    const customSummary = entry?.summarize?.(args)
    return customSummary !== undefined ? customSummary : toolSummary(toolName, args)
  }

  /** Evaluate permission category, sandbox, read-only, communication, and approval policy for one call. */
  evaluatePolicy(toolName: string, input: unknown, options: EvaluateBotToolPolicyOptions): BotToolPolicyResult {
    return evaluateRegisteredBotToolPolicy(this.entries.get(toolName), toolName, input, options)
  }

  /**
   * Execute a registered custom `BotTool` with the shared `BotToolContext` and
   * automatically emit a `scope: 'bot'` activity record for mutating actions.
   */
  async executeTool(
    name: string,
    args: unknown,
    ctx: BotToolContext,
    options?: { recordAudit?: BotToolAuditSink },
  ): Promise<BotToolResult> {
    const entry = this.entries.get(name)
    if (!entry || entry.kind !== 'custom') {
      throw new Error(`Custom bot tool "${name}" is not registered.`)
    }
    const auditSink = options?.recordAudit ?? recordBotToolActivity
    const startedAt = Date.now()
    const summary = this.summarizeTool(entry.name, args)

    try {
      const result = await entry.tool.handler(ctx, args)
      if (entry.mutating) {
        auditSink({
          botId: ctx.botId,
          botName: ctx.botName,
          toolName: entry.name,
          toolLabel: entry.label,
          category: entry.category,
          detail: result.activityDetail ?? summary,
          repoPath: result.repoPath ?? null,
          at: startedAt,
          durationMs: Date.now() - startedAt,
          ok: !result.isError,
          error: result.isError ? result.text : '',
        })
      }
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (entry.mutating) {
        const argRepoPath =
          args && typeof args === 'object' && typeof (args as { repoPath?: unknown }).repoPath === 'string'
            ? (args as { repoPath: string }).repoPath
            : null
        auditSink({
          botId: ctx.botId,
          botName: ctx.botName,
          toolName: entry.name,
          toolLabel: entry.label,
          category: entry.category,
          detail: summary,
          repoPath: argRepoPath,
          at: startedAt,
          durationMs: Date.now() - startedAt,
          ok: false,
          error: message,
        })
      }
      return {
        text: message,
        details: { error: true },
        isError: true,
      }
    }
  }

  /**
   * Compile this registry into an `AgentSessionToolSet` that `piBackend` uses
   * directly to configure a bot session's active tools, read-only tools, custom
   * tool handlers, tool summaries, and home-folder sandbox root.
   */
  buildSessionToolSet(options: BuildSessionToolSetOptions): AgentSessionToolSet {
    const activeTools: string[] = []
    const readOnlyTools: string[] = []
    const customTools: AgentCustomTool[] = []

    const getProfileIdentity = options.getProfileIdentity ?? defaultBotProfileIdentity
    const resolveBotName = () =>
      typeof options.botName === 'function' ? options.botName() : options.botName
    const emit = options.emit ?? (() => undefined)

    for (const entry of this.entries.values()) {
      if (entry.activeInNormal) activeTools.push(entry.name)
      if (entry.activeInReadOnly) readOnlyTools.push(entry.name)

      if (entry.kind === 'custom') {
        const tool = entry.tool
        customTools.push({
          name: entry.name,
          label: entry.label,
          description: tool.description,
          ...(tool.promptSnippet ? { promptSnippet: tool.promptSnippet } : {}),
          parameters: tool.parameters,
          readOnlySafe: entry.readOnlySafe,
          execute: (params, signal) =>
            this.executeTool(
              entry.name,
              params,
              {
                botId: options.botId,
                botName: resolveBotName(),
                homeDir: options.homeDir,
                profileIdentity: getProfileIdentity(),
                emit,
                signal,
              },
              { recordAudit: options.recordAudit },
            ),
        })
      }
    }

    const readOnlyPrompt =
      readOnlyTools.length > 0
        ? `Read-only mode is active. You only have read-only tools (${readOnlyTools.join(', ')}) and cannot modify files, run shell commands, or perform mutating actions. Answer questions, inspect your home folder or history, or outline plans without attempting mutating operations.`
        : 'Read-only mode is active. No mutating tools are available.'

    return {
      customTools,
      activeTools,
      readOnlyTools,
      readOnlyPrompt,
      sandboxRoot: options.homeDir,
      summarizeTool: (toolName, args) => {
        const entry = this.entries.get(toolName)
        return entry?.summarize?.(args)
      },
    }
  }
}
