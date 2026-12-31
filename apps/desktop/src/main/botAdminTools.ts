/**
 * Admin-only profile management tools (`admin_*` namespace, category `'admin'`).
 *
 * Security & privilege invariants:
 * - Every tool carries `scope: 'bot'`, `category: 'admin'`, `botEligible: true`,
 *   `workflowEligible: false`, and `approval: 'none'`.
 * - Every invocation checks live `adminAccess === true` server-side BEFORE any
 *   read/write side effect and rejects workflow actors (defense-in-depth).
 * - In-flight calls register a best-effort `AbortController` so revoking
 *   `adminAccess` aborts active admin tool calls where supported.
 * - Destructive deletes require `confirm: true`; omitting it returns impact/preflight
 *   details without mutating state.
 * - Managed Skill Library mutations/inclusions and template skill references enforce
 *   the v1 text-only trust scope: external skills and managed skills with executable
 *   script attachments are rejected, and attachment/script uploads are rejected.
 * - MCP server saves reject raw secret literals and `!command`/non-placeholder values
 *   in sensitive fields (`env`, `headers`, `oauth.clientSecret`), requiring `${secret:NAME}`
 *   placeholders referencing existing managed secrets; all tool outputs and errors are
 *   redacted via `secrets.redactSecrets()`.
 * - OAuth browser sign-in/sign-out remain strictly owner-UI-driven; admin tools never
 *   launch interactive OAuth flows.
 * - General bot CRUD and `adminAccess` mutations are strictly excluded.
 */
import {
  ADMIN_URL_KEY_RE,
  isSafeSecretPlaceholderValue,
  isSensitiveAdminKey,
  redactInlineSecretLiterals,
  redactUrlSecrets,
  redactUrlsInFreeText,
} from '../shared/agentChat'
import { isSkillScriptFilename, type BotBackendKind, type BotSummary } from '../shared/bots'
import type {
  BotTemplateAssignmentItem,
  BotTemplateOverrideInput,
  SaveBotTemplateInput,
} from '../shared/botTemplates'
import type {
  BotCliAgentTemplateAssignmentItem,
  BotCliAgentTemplateOverrideInput,
  SaveCliAgentTemplateInput,
} from '../shared/cliAgentTemplates'
import {
  collectMcpServerSecretReferences,
  isHttpMcpServerConfig,
  isStdioMcpServerConfig,
  sanitizeMcpServerConfigForPi,
  type McpServerConfig,
  type McpServerRecord,
} from '../shared/mcp'
import { extractSecretPlaceholders, findInvalidSecretPlaceholders } from '../shared/secrets'
import {
  isValidBotSkillInclusionMode,
  isValidSharedSkillSourceKind,
  type BotSkillInclusionMode,
  type SharedSkillSourceKind,
  type SkillLibraryListOptions,
} from '../shared/skillLibrary'
import type { BotTemplatesService } from './botTemplates'
import type { BotTool, BotToolContext, BotToolRegistry, BotToolResult } from './botToolRegistry'
import type { CliAgentTemplatesService } from './cliAgentTemplates'
import type { McpService } from './mcp'
import type { SecretsStore } from './secrets'
import type { SkillLibraryService } from './skillLibraryService'

export interface AdminBotSummaryInfo {
  id: string
  name: string
  backend: BotBackendKind
  parentBotId: string | null
  mcpServers: string[]
}

export interface AdminBotToolsDeps {
  /** Live server-side check of the persisted `bots.admin_access` flag. */
  isAdminBot: (botId: string) => boolean
  /** Optional hook to register/unregister an AbortController for best-effort abort on revocation. */
  trackInFlightAdminCall?: (botId: string, controller: AbortController) => () => void
  /** Bot Templates service (null/undefined if unavailable). */
  getBotTemplatesService: () => BotTemplatesService | null
  /** CLI Agent Templates service (null/undefined if unavailable). */
  getCliAgentTemplatesService: () => CliAgentTemplatesService | null
  /** Profile Skill Library service (null/undefined if unavailable). */
  getSkillLibraryService: () => SkillLibraryService | null
  /** Profile MCP service (null/undefined if unavailable). */
  getMcpService: () => McpService | null
  /** Profile Secrets store for metadata listing, placeholder verification, and output redaction. */
  getSecretsStore: () => SecretsStore | null
  /** Lookup minimal non-sensitive bot info (for Pi MCP assignments & impact checks). */
  getBotInfo: (botId: string) => AdminBotSummaryInfo | null
  /** List all bots (for MCP delete impact preflight). */
  listBotsInfo: () => AdminBotSummaryInfo[]
  /** Admin-safe Pi-only per-bot MCP server assignment helper (never mutates general bot fields or adminAccess). */
  setBotMcpServers: (botId: string, mcpServers: string[]) => Promise<BotSummary>
}

const ADMIN_DENIED_REASON =
  'Permission denied: this tool requires user-granted Admin access. Only the human user can grant or revoke Admin access in the Edit bot dialog.'

const FORBIDDEN_SKILL_ATTACHMENT_KEYS = [
  'addAttachments',
  'attachmentIds',
  'removeAttachmentIds',
  'attachments',
  'scripts',
  'files',
] as const

const RAW_SECRET_IN_TEXT_RE =
  /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|https?:\/\/[^/\s@]+@|\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|ogk_[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{20,})\b|\b(?:Bearer|Basic|Token)\s+(?!\$\{secret:[A-Za-z][A-Za-z0-9_]*\})[A-Za-z0-9._~+/=-]{8,})/i

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function asPositiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim())
    return Number.isInteger(n) && n > 0 ? n : null
  }
  return null
}

function parsePositiveIntArray(value: unknown, fieldName: string): number[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new Error(`"${fieldName}" must be an array of positive integer skill IDs.`)
  }
  const out: number[] = []
  for (const item of value) {
    const id = asPositiveInt(item)
    if (id === null) {
      throw new Error(`"${fieldName}" entries must be positive integer skill IDs.`)
    }
    if (!out.includes(id)) out.push(id)
  }
  return out
}

function parseStringArray(value: unknown, fieldName: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new Error(`"${fieldName}" must be an array of strings.`)
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new Error(`"${fieldName}" entries must be strings.`)
    }
    out.push(item)
  }
  return out
}

function containsRawSecretInFreeText(value: unknown): boolean {
  if (typeof value === 'string') {
    return RAW_SECRET_IN_TEXT_RE.test(value) || redactUrlsInFreeText(value) !== value
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsRawSecretInFreeText(item))
  }
  if (isPlainObject(value)) {
    return Object.values(value).some((v) => containsRawSecretInFreeText(v))
  }
  return false
}

/**
 * Validate MCP server config fields for admin tool saves:
 * - Rejects raw secret literals, `!command`, `${ENV_VAR}`, or any non-placeholder value
 *   in sensitive maps (`env`, `headers`, `oauth.clientSecret`, OAuth secret fields, and any
 *   extra sensitive top-level/nested keys preserved by `sanitizeMcpServerConfigForPi`).
 * - Requires every `${secret:NAME}` placeholder to reference an existing managed secret.
 * - Rejects embedded URL credentials or sensitive raw query parameters.
 * - Rejects obvious raw secret literals in `command`, `args`, `description`, `cwd`, and extra keys.
 */
export function validateAdminMcpServerConfigSecrets(
  config: McpServerConfig,
  knownSecretNames: ReadonlySet<string>,
): { ok: true } | { ok: false; error: string } {
  const checkSensitiveValue = (fieldPath: string, value: unknown): string | null => {
    if (typeof value !== 'string') {
      return `"${fieldPath}" must be a string referencing a managed secret placeholder (\${secret:NAME}).`
    }
    const trimmed = value.trim()
    if (trimmed.startsWith('!')) {
      return `"${fieldPath}" cannot use Pi !command syntax via admin tools. Store the value in Preferences › Secrets and reference it as \${secret:NAME}.`
    }
    const invalidRefs = findInvalidSecretPlaceholders(trimmed)
    if (invalidRefs.length > 0) {
      return `"${fieldPath}" contains invalid secret placeholder syntax (${invalidRefs.join(', ')}). Use \${secret:NAME} with letters, digits, and underscores.`
    }
    if (!isSafeSecretPlaceholderValue(trimmed)) {
      return `"${fieldPath}" cannot contain raw secret literals or non-placeholder values. Store the value in Preferences › Secrets and reference it as \${secret:NAME} (use admin_list_secrets to list valid names).`
    }
    const names = extractSecretPlaceholders(trimmed)
    if (names.length === 0) {
      return `"${fieldPath}" must reference an existing managed secret via \${secret:NAME}.`
    }
    const missing = names.filter((name) => !knownSecretNames.has(name))
    if (missing.length > 0) {
      return `"${fieldPath}" references unknown managed secret${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}. Use admin_list_secrets to list configured secrets.`
    }
    return null
  }

  const checkSensitiveContainer = (fieldPath: string, value: unknown, depth: number): string | null => {
    if (depth > 16) return `"${fieldPath}" exceeds maximum nesting depth.`
    if (typeof value === 'string') return checkSensitiveValue(fieldPath, value)
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const err = checkSensitiveContainer(`${fieldPath}[${i}]`, value[i], depth + 1)
        if (err) return err
      }
      return null
    }
    if (isPlainObject(value)) {
      for (const [k, v] of Object.entries(value)) {
        const err = checkSensitiveContainer(`${fieldPath}.${k}`, v, depth + 1)
        if (err) return err
      }
      return null
    }
    return checkSensitiveValue(fieldPath, value)
  }

  const checkExtraValue = (
    fieldPath: string,
    value: unknown,
    key: string,
    insideOAuth: boolean,
    depth: number,
  ): string | null => {
    if (depth > 16) return `"${fieldPath}" exceeds maximum nesting depth.`
    if (value === null || value === undefined) return null
    if (isSensitiveAdminKey(key, insideOAuth)) {
      return checkSensitiveContainer(fieldPath, value, depth + 1)
    }
    if (typeof value === 'string') {
      if (ADMIN_URL_KEY_RE.test(key) && redactUrlSecrets(value) !== value) {
        return `"${fieldPath}" cannot contain embedded credentials or raw secret query parameters.`
      }
      if (containsRawSecretInFreeText(value)) {
        return `"${fieldPath}" cannot contain raw secret literals or embedded credentials. Store secrets in Preferences › Secrets and reference them as \${secret:NAME}.`
      }
      const invalidRefs = findInvalidSecretPlaceholders(value)
      if (invalidRefs.length > 0) {
        return `"${fieldPath}" contains invalid secret placeholder syntax (${invalidRefs.join(', ')}).`
      }
      const names = extractSecretPlaceholders(value)
      const missing = names.filter((name) => !knownSecretNames.has(name))
      if (missing.length > 0) {
        return `"${fieldPath}" references unknown managed secret${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}. Use admin_list_secrets to list configured secrets.`
      }
      return null
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const err = checkExtraValue(`${fieldPath}[${i}]`, value[i], '', insideOAuth, depth + 1)
        if (err) return err
      }
      return null
    }
    if (isPlainObject(value)) {
      for (const [k, v] of Object.entries(value)) {
        const err = checkExtraValue(`${fieldPath}.${k}`, v, k, insideOAuth, depth + 1)
        if (err) return err
      }
      return null
    }
    return null
  }

  if (isStdioMcpServerConfig(config)) {
    if (containsRawSecretInFreeText(config.command) || containsRawSecretInFreeText(config.args)) {
      return {
        ok: false,
        error:
          'MCP stdio command/args cannot contain raw secret literals or embedded credentials. Pass secrets via env using ${secret:NAME} placeholders.',
      }
    }
    if (config.env) {
      for (const [k, v] of Object.entries(config.env)) {
        const err = checkSensitiveValue(`env.${k}`, v)
        if (err) return { ok: false, error: err }
      }
    }
  }

  if (isHttpMcpServerConfig(config)) {
    if (redactUrlSecrets(config.url) !== config.url) {
      return {
        ok: false,
        error:
          'MCP server URL cannot contain embedded credentials or raw secret query parameters. Use headers with ${secret:NAME} placeholders or OAuth instead.',
      }
    }
    if (config.headers) {
      for (const [k, v] of Object.entries(config.headers)) {
        const err = checkSensitiveValue(`headers.${k}`, v)
        if (err) return { ok: false, error: err }
      }
    }
    if (config.oauth) {
      if (config.oauth.callbackUrl && redactUrlSecrets(config.oauth.callbackUrl) !== config.oauth.callbackUrl) {
        return {
          ok: false,
          error: 'MCP oauth.callbackUrl cannot contain embedded credentials or raw secret query parameters.',
        }
      }
      if (config.oauth.clientSecret !== undefined) {
        const err = checkSensitiveValue('oauth.clientSecret', config.oauth.clientSecret)
        if (err) return { ok: false, error: err }
      }
      for (const [k, v] of Object.entries(config.oauth)) {
        if (k === 'clientSecret' || k === 'callbackUrl') continue
        const err = checkExtraValue(`oauth.${k}`, v, k, true, 1)
        if (err) return { ok: false, error: err }
      }
    }
  }

  // Validate all remaining preserved top-level keys (description, cwd, and any extra Pi-compatible keys).
  const ALREADY_CHECKED_TOP_KEYS = new Set(['command', 'args', 'env', 'url', 'headers', 'oauth'])
  for (const [k, v] of Object.entries(config as Record<string, unknown>)) {
    if (ALREADY_CHECKED_TOP_KEYS.has(k) || v === undefined) continue
    const err = checkExtraValue(k, v, k, false, 1)
    if (err) return { ok: false, error: err }
  }

  // Final sweep over any collected secret references.
  const refs = collectMcpServerSecretReferences(config)
  if (refs.invalid.length > 0) {
    return {
      ok: false,
      error: `Invalid secret placeholder syntax: ${refs.invalid.join(', ')}.`,
    }
  }
  const missing = refs.names.filter((name) => !knownSecretNames.has(name))
  if (missing.length > 0) {
    return {
      ok: false,
      error: `Unknown managed secret${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}. Use admin_list_secrets to see available secret names.`,
    }
  }

  return { ok: true }
}

function sanitizeSensitiveContainerForAdminOutput(value: unknown, depth: number): unknown {
  if (depth > 16) return '[REDACTED]'
  if (typeof value === 'string') {
    return isSafeSecretPlaceholderValue(value) ? value : '[REDACTED]'
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSensitiveContainerForAdminOutput(item, depth + 1))
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeSensitiveContainerForAdminOutput(v, depth + 1)
    }
    return out
  }
  return '[REDACTED]'
}

function sanitizeExtraValueForAdminOutput(
  value: unknown,
  key: string,
  insideOAuth: boolean,
  depth: number,
): unknown {
  if (depth > 16) return '[REDACTED]'
  if (value === null || value === undefined) return value
  if (isSensitiveAdminKey(key, insideOAuth)) {
    return sanitizeSensitiveContainerForAdminOutput(value, depth + 1)
  }
  if (typeof value === 'string') {
    if (ADMIN_URL_KEY_RE.test(key)) {
      return redactUrlSecrets(value)
    }
    return redactInlineSecretLiterals(redactUrlsInFreeText(value))
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeExtraValueForAdminOutput(item, '', insideOAuth, depth + 1))
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeExtraValueForAdminOutput(v, k, insideOAuth, depth + 1)
    }
    return out
  }
  return value
}

/**
 * Redact any legacy raw secret literals inside a stored MCP server config before
 * returning it to an admin bot, while retaining `${secret:NAME}` placeholders.
 * Walks all preserved top-level and nested keys (`description`, `cwd`, and extra Pi keys).
 */
export function sanitizeMcpServerConfigForAdminOutput(config: McpServerConfig): McpServerConfig {
  const copy: McpServerConfig = structuredClone(config)
  if (isStdioMcpServerConfig(copy)) {
    copy.command = redactInlineSecretLiterals(redactUrlsInFreeText(copy.command))
    if (copy.args) {
      copy.args = copy.args.map((arg) => redactInlineSecretLiterals(redactUrlsInFreeText(arg)))
    }
    if (copy.env) {
      const safeEnv: Record<string, string> = {}
      for (const [k, v] of Object.entries(copy.env)) {
        safeEnv[k] = isSafeSecretPlaceholderValue(v) ? v : '[REDACTED]'
      }
      copy.env = safeEnv
    }
  }
  if (isHttpMcpServerConfig(copy)) {
    copy.url = redactUrlSecrets(copy.url)
    if (copy.headers) {
      const safeHeaders: Record<string, string> = {}
      for (const [k, v] of Object.entries(copy.headers)) {
        safeHeaders[k] = isSafeSecretPlaceholderValue(v) ? v : '[REDACTED]'
      }
      copy.headers = safeHeaders
    }
    if (copy.oauth) {
      const safeOAuth: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(copy.oauth)) {
        if (k === 'callbackUrl' && typeof v === 'string') {
          safeOAuth[k] = redactUrlSecrets(v)
        } else if (k === 'clientSecret' || isSensitiveAdminKey(k, true)) {
          safeOAuth[k] = sanitizeSensitiveContainerForAdminOutput(v, 1)
        } else {
          safeOAuth[k] = sanitizeExtraValueForAdminOutput(v, k, true, 1)
        }
      }
      copy.oauth = safeOAuth as McpServerConfig & { oauth?: unknown } extends never ? never : typeof copy.oauth
    }
  }
  const HANDLED_TOP_KEYS = new Set(['command', 'args', 'env', 'url', 'headers', 'oauth'])
  const record = copy as Record<string, unknown>
  for (const [k, v] of Object.entries(record)) {
    if (HANDLED_TOP_KEYS.has(k) || v === undefined) continue
    record[k] = sanitizeExtraValueForAdminOutput(v, k, false, 1)
  }
  return copy
}

function summarizeMcpRecordForList(rec: McpServerRecord): Record<string, unknown> {
  return {
    name: rec.name,
    transport: rec.transport,
    enabled: rec.enabled,
    defaultForNewBots: rec.defaultForNewBots,
    usesOAuth: rec.usesOAuth,
    ...(rec.hasOAuthCredentials !== undefined ? { hasOAuthCredentials: rec.hasOAuthCredentials } : {}),
    status: rec.status,
    ...(rec.missingSecrets?.length ? { missingSecrets: rec.missingSecrets } : {}),
    ...(rec.invalidSecretReferences?.length ? { invalidSecretReferences: rec.invalidSecretReferences } : {}),
    description: rec.config.description
      ? redactInlineSecretLiterals(redactUrlsInFreeText(rec.config.description))
      : null,
    target: isHttpMcpServerConfig(rec.config)
      ? redactUrlSecrets(rec.config.url)
      : redactInlineSecretLiterals(redactUrlsInFreeText([rec.config.command, ...(rec.config.args ?? [])].join(' '))),
  }
}

export const ADMIN_BOT_TOOL_NAMES = [
  // Bot Templates
  'admin_list_bot_templates',
  'admin_get_bot_template',
  'admin_create_bot_template',
  'admin_update_bot_template',
  'admin_set_bot_template_assign_all',
  'admin_list_bot_template_assignments',
  'admin_set_bot_template_overrides',
  'admin_delete_bot_template',
  'admin_get_bot_template_impact',
  // CLI Agent Templates
  'admin_list_cli_agent_templates',
  'admin_get_cli_agent_template',
  'admin_create_cli_agent_template',
  'admin_update_cli_agent_template',
  'admin_set_cli_agent_template_assign_all',
  'admin_list_cli_agent_template_assignments',
  'admin_set_cli_agent_template_overrides',
  'admin_delete_cli_agent_template',
  'admin_get_cli_agent_template_impact',
  // Profile Skills (v1 text-only managed + read-only external)
  'admin_list_skill_library',
  'admin_get_library_skill',
  'admin_create_library_skill',
  'admin_update_library_skill',
  'admin_delete_library_skill',
  'admin_set_library_skill_include_all',
  'admin_list_bot_skill_inclusions',
  'admin_set_bot_skill_inclusion',
  'admin_rescan_external_skill_sources',
  // Profile MCP Servers & Managed Secrets Metadata
  'admin_list_mcp_servers',
  'admin_get_mcp_server',
  'admin_save_mcp_server',
  'admin_delete_mcp_server',
  'admin_set_mcp_server_default',
  'admin_test_mcp_server',
  'admin_list_bot_mcp_servers',
  'admin_set_bot_mcp_servers',
  'admin_list_secrets',
] as const

export type AdminBotToolName = (typeof ADMIN_BOT_TOOL_NAMES)[number]

/** Build all profile-administration tools (`admin_*` namespace, `category: 'admin'`, `workflowEligible: false`). */
export function buildAdminBotTools(deps: AdminBotToolsDeps): BotTool[] {
  async function redactOutput(text: string): Promise<string> {
    const secrets = deps.getSecretsStore()
    if (!secrets) return redactInlineSecretLiterals(text)
    try {
      return redactInlineSecretLiterals(await secrets.redactSecrets(text))
    } catch {
      return redactInlineSecretLiterals(text)
    }
  }

  async function safeOk(payload: unknown, options?: { activityDetail?: string }): Promise<BotToolResult> {
    const rawText = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
    const text = await redactOutput(rawText)
    const activityDetail = options?.activityDetail ? await redactOutput(options.activityDetail) : undefined
    return {
      text,
      details: typeof payload === 'object' && payload !== null ? payload : { ok: true },
      ...(activityDetail ? { activityDetail } : {}),
    }
  }

  async function safeError(
    message: string,
    details?: Record<string, unknown>,
  ): Promise<BotToolResult> {
    const text = await redactOutput(message)
    return {
      text,
      details: { error: true, ...(details ?? {}) },
      isError: true,
      activityError: text,
    }
  }

  /**
   * Shared server-side guard wrapping every `admin_*` tool:
   * - Denies workflow actors unconditionally.
   * - Checks live `adminAccess === true` before any read/write side effect.
   * - Links an `AbortController` for best-effort revocation abort while in-flight.
   * - Redacts any error string before returning.
   */
  async function runAsAdmin(
    ctx: BotToolContext,
    fn: (signal: AbortSignal) => Promise<BotToolResult>,
  ): Promise<BotToolResult> {
    if (ctx.actor?.kind === 'workflow') {
      return safeError('Admin tools are not available in workflows.', {
        denied: true,
        reason: 'admin-excluded',
      })
    }
    const botId = typeof ctx.botId === 'string' ? ctx.botId.trim() : ''
    if (!botId || !deps.isAdminBot(botId)) {
      return safeError(ADMIN_DENIED_REASON, {
        denied: true,
        reason: 'admin-access-required',
      })
    }

    const controller = new AbortController()
    const onParentAbort = () => controller.abort(ctx.signal?.reason ?? new Error('Operation aborted.'))
    if (ctx.signal) {
      if (ctx.signal.aborted) {
        return safeError('Operation aborted.', { aborted: true })
      }
      ctx.signal.addEventListener('abort', onParentAbort, { once: true })
    }
    const untrack = deps.trackInFlightAdminCall?.(botId, controller)
    try {
      const result = await fn(controller.signal)
      if (controller.signal.aborted && !result.isError) {
        return safeError('Admin operation aborted because Admin access was revoked or the turn was cancelled.', {
          aborted: true,
        })
      }
      return result
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return safeError(msg)
    } finally {
      untrack?.()
      ctx.signal?.removeEventListener('abort', onParentAbort)
    }
  }

  function requireBotTemplates(): BotTemplatesService {
    const svc = deps.getBotTemplatesService()
    if (!svc) throw new Error('Bot Templates service is unavailable.')
    return svc
  }

  function requireCliAgentTemplates(): CliAgentTemplatesService {
    const svc = deps.getCliAgentTemplatesService()
    if (!svc) throw new Error('CLI Agent Templates service is unavailable.')
    return svc
  }

  function requireSkillLibrary(): SkillLibraryService {
    const svc = deps.getSkillLibraryService()
    if (!svc) throw new Error('Profile Skill Library service is unavailable.')
    return svc
  }

  function requireMcp(): McpService {
    const svc = deps.getMcpService()
    if (!svc) throw new Error('Profile MCP service is unavailable.')
    return svc
  }

  /**
   * Shared v1 trust-boundary guard: verify a managed Skill Library skill has zero
   * executable/script attachments (`!attachments.some(a => isSkillScriptFilename(a.originalName))`).
   * Used across both Skill Library tools and Bot/CLI Agent Template reference validation.
   */
  async function assertManagedSkillIsTextOnly(skillId: number, actionLabel: string): Promise<void> {
    const lib = requireSkillLibrary()
    const detail = await lib.getLibrarySkillDetail({ source: 'library', id: String(skillId) })
    if (!detail || detail.source !== 'library') {
      throw new Error(`Managed Skill Library skill #${skillId} was not found.`)
    }
    const hasScript =
      detail.skill.scriptCount > 0 ||
      detail.attachments.some((att) => isSkillScriptFilename(att.originalName))
    if (hasScript) {
      throw new Error(
        `Scope denied: cannot ${actionLabel} managed skill "${detail.skill.name}" (#${skillId}) because it has executable/script attachments. Admin tools are restricted to text-only managed skills in v1.`,
      )
    }
  }

  async function assertTemplateSkillIdsAreTextOnly(skillIds: readonly number[] | undefined, context: string): Promise<void> {
    if (!skillIds || skillIds.length === 0) return
    for (const skillId of skillIds) {
      await assertManagedSkillIsTextOnly(skillId, `reference in ${context}`)
    }
  }

  function rejectForbiddenAttachmentArgs(input: Record<string, unknown>): void {
    for (const key of FORBIDDEN_SKILL_ATTACHMENT_KEYS) {
      if (input[key] !== undefined) {
        throw new Error(
          `Scope denied: "${key}" is not supported by admin skill tools in v1. Only text-only managed skills (name, description, content) can be created or updated.`,
        )
      }
    }
  }

  function rejectRawSecretsInTemplatePayload(input: Record<string, unknown>, label: string): void {
    if (containsRawSecretInFreeText(input)) {
      throw new Error(
        `Rejected ${label}: raw secret literals or embedded credentials are not allowed in template fields. Store secrets in Preferences › Secrets and reference them via MCP server \${secret:NAME} placeholders instead.`,
      )
    }
  }

  function parseBotTemplateInput(raw: Record<string, unknown>): SaveBotTemplateInput {
    rejectRawSecretsInTemplatePayload(raw, 'bot template')
    const librarySkillIds = parsePositiveIntArray(raw.librarySkillIds, 'librarySkillIds')
    const mcpServers = parseStringArray(raw.mcpServers, 'mcpServers')
    const rules = parseStringArray(raw.rules, 'rules')
    const localSkills = Array.isArray(raw.localSkills)
      ? raw.localSkills.map((item, idx) => {
          if (!isPlainObject(item)) {
            throw new Error(`localSkills[${idx}] must be an object with name, description, and content.`)
          }
          return {
            name: typeof item.name === 'string' ? item.name : '',
            description: typeof item.description === 'string' ? item.description : '',
            content: typeof item.content === 'string' ? item.content : '',
          }
        })
      : undefined
    const routines = Array.isArray(raw.routines)
      ? raw.routines.map((item, idx) => {
          if (!isPlainObject(item)) {
            throw new Error(`routines[${idx}] must be an object with name, instructions, and cron schedule.`)
          }
          const sched = isPlainObject(item.schedule) ? item.schedule : {}
          return {
            name: typeof item.name === 'string' ? item.name : '',
            instructions: typeof item.instructions === 'string' ? item.instructions : '',
            schedule: {
              kind: 'cron' as const,
              expression:
                typeof sched.expression === 'string'
                  ? sched.expression
                  : typeof item.cronExpression === 'string'
                    ? item.cronExpression
                    : '',
            },
            enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
          }
        })
      : undefined
    const model =
      raw.model === null
        ? null
        : isPlainObject(raw.model) && typeof raw.model.provider === 'string' && typeof raw.model.id === 'string'
          ? { provider: raw.model.provider, id: raw.model.id }
          : undefined

    return {
      name: typeof raw.name === 'string' ? raw.name : '',
      about: typeof raw.about === 'string' ? raw.about : '',
      backend: (raw.backend === 'cli-agent' ? 'cli-agent' : 'pi') as BotBackendKind,
      ...(raw.cliHarnessId !== undefined ? { cliHarnessId: raw.cliHarnessId as 'antigravity' | null } : {}),
      ...(raw.cliModel !== undefined ? { cliModel: raw.cliModel as string | null } : {}),
      ...(raw.cliReasoningEffort !== undefined
        ? { cliReasoningEffort: raw.cliReasoningEffort as string | null }
        : {}),
      ...(model !== undefined ? { model } : {}),
      ...(raw.reasoningEffort !== undefined ? { reasoningEffort: raw.reasoningEffort as SaveBotTemplateInput['reasoningEffort'] } : {}),
      ...(raw.instructions !== undefined ? { instructions: raw.instructions as string | null } : {}),
      ...(mcpServers !== undefined ? { mcpServers } : {}),
      ...(librarySkillIds !== undefined ? { librarySkillIds } : {}),
      ...(localSkills !== undefined ? { localSkills } : {}),
      ...(rules !== undefined ? { rules } : {}),
      ...(routines !== undefined ? { routines } : {}),
      ...(raw.assignToAllBots !== undefined ? { assignToAllBots: Boolean(raw.assignToAllBots) } : {}),
    }
  }

  function parseCliAgentTemplateInput(raw: Record<string, unknown>): SaveCliAgentTemplateInput {
    rejectRawSecretsInTemplatePayload(raw, 'CLI Agent template')
    const skillIds = parsePositiveIntArray(raw.skillIds, 'skillIds')
    const mcpServerNames = parseStringArray(raw.mcpServerNames, 'mcpServerNames')
    return {
      name: typeof raw.name === 'string' ? raw.name : '',
      about: typeof raw.about === 'string' ? raw.about : '',
      harnessId: typeof raw.harnessId === 'string' ? raw.harnessId : '',
      model: typeof raw.model === 'string' ? raw.model : '',
      ...(raw.reasoningEffort !== undefined ? { reasoningEffort: raw.reasoningEffort as string | null } : {}),
      ...(raw.systemPromptAddition !== undefined
        ? { systemPromptAddition: raw.systemPromptAddition as string | null }
        : {}),
      ...(skillIds !== undefined ? { skillIds } : {}),
      ...(mcpServerNames !== undefined ? { mcpServerNames } : {}),
      ...(raw.assignToAllBots !== undefined ? { assignToAllBots: Boolean(raw.assignToAllBots) } : {}),
    }
  }

  const tools: BotTool[] = [
    // =========================================================================
    // 1. BOT TEMPLATES
    // =========================================================================
    {
      name: 'admin_list_bot_templates',
      label: 'Admin: List bot templates',
      description: 'List all active profile Bot Templates with effective bot assignment counts and summaries.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: {
        type: 'object',
        properties: {},
      },
      summarize: () => 'list bot templates',
      handler: (ctx) =>
        runAsAdmin(ctx, async () => {
          const templates = await requireBotTemplates().api.list()
          return safeOk({ templates, count: templates.length })
        }),
    },
    {
      name: 'admin_get_bot_template',
      label: 'Admin: Get bot template',
      description: 'Get full detail for a single profile Bot Template by ID.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: {
        type: 'object',
        properties: {
          templateId: { type: 'string', description: 'Bot Template ID.' },
        },
        required: ['templateId'],
      },
      summarize: (args) => asTrimmedString((args as { templateId?: unknown })?.templateId) || 'get bot template',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const templateId = asTrimmedString(input.templateId)
          if (!templateId) return safeError('templateId is required.')
          const template = await requireBotTemplates().api.get(templateId)
          if (!template) return safeError(`Bot template "${templateId}" was not found.`, { notFound: true })
          return safeOk({ template })
        }),
    },
    {
      name: 'admin_create_bot_template',
      label: 'Admin: Create bot template',
      description:
        'Create a new profile Bot Template (about, instructions, local skills, rules, cron routines, text-only managed library skills, MCP servers, assignToAllBots). Rejects script-bearing managed skills.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          about: { type: 'string' },
          backend: { type: 'string', enum: ['pi', 'cli-agent'] },
          cliHarnessId: { type: 'string', nullable: true },
          cliModel: { type: 'string', nullable: true },
          cliReasoningEffort: { type: 'string', nullable: true },
          model: {
            type: 'object',
            nullable: true,
            properties: { provider: { type: 'string' }, id: { type: 'string' } },
          },
          reasoningEffort: { type: 'string', nullable: true },
          instructions: { type: 'string', nullable: true },
          mcpServers: { type: 'array', items: { type: 'string' } },
          librarySkillIds: { type: 'array', items: { type: 'integer' } },
          localSkills: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                description: { type: 'string' },
                content: { type: 'string' },
              },
              required: ['name', 'description', 'content'],
            },
          },
          rules: { type: 'array', items: { type: 'string' } },
          routines: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                instructions: { type: 'string' },
                schedule: {
                  type: 'object',
                  properties: { kind: { type: 'string', enum: ['cron'] }, expression: { type: 'string' } },
                  required: ['expression'],
                },
                enabled: { type: 'boolean' },
              },
              required: ['name', 'instructions', 'schedule'],
            },
          },
          assignToAllBots: { type: 'boolean' },
        },
        required: ['name', 'about'],
      },
      summarize: (args) => asTrimmedString((args as { name?: unknown })?.name) || 'create bot template',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const parsed = parseBotTemplateInput(input)
          await assertTemplateSkillIdsAreTextOnly(parsed.librarySkillIds, 'bot template')
          const created = await requireBotTemplates().createTemplate(parsed, { skipActivityLog: true })
          return safeOk(
            { template: created },
            { activityDetail: `Created bot template "${created.name}" (${created.id})` },
          )
        }),
    },
    {
      name: 'admin_update_bot_template',
      label: 'Admin: Update bot template',
      description:
        'Update an existing profile Bot Template by ID (creates a new immutable revision). Rejects script-bearing managed skills.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          templateId: { type: 'string', description: 'Bot Template ID to update.' },
          name: { type: 'string' },
          about: { type: 'string' },
          backend: { type: 'string', enum: ['pi', 'cli-agent'] },
          cliHarnessId: { type: 'string', nullable: true },
          cliModel: { type: 'string', nullable: true },
          cliReasoningEffort: { type: 'string', nullable: true },
          model: {
            type: 'object',
            nullable: true,
            properties: { provider: { type: 'string' }, id: { type: 'string' } },
          },
          reasoningEffort: { type: 'string', nullable: true },
          instructions: { type: 'string', nullable: true },
          mcpServers: { type: 'array', items: { type: 'string' } },
          librarySkillIds: { type: 'array', items: { type: 'integer' } },
          localSkills: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                description: { type: 'string' },
                content: { type: 'string' },
              },
              required: ['name', 'description', 'content'],
            },
          },
          rules: { type: 'array', items: { type: 'string' } },
          routines: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                instructions: { type: 'string' },
                schedule: {
                  type: 'object',
                  properties: { kind: { type: 'string', enum: ['cron'] }, expression: { type: 'string' } },
                  required: ['expression'],
                },
                enabled: { type: 'boolean' },
              },
              required: ['name', 'instructions', 'schedule'],
            },
          },
          assignToAllBots: { type: 'boolean' },
        },
        required: ['templateId', 'name', 'about'],
      },
      summarize: (args) => {
        const rec = (args ?? {}) as { templateId?: unknown; name?: unknown }
        return asTrimmedString(rec.name) || asTrimmedString(rec.templateId) || 'update bot template'
      },
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const templateId = asTrimmedString(input.templateId)
          if (!templateId) return safeError('templateId is required.')
          const parsed = parseBotTemplateInput(input)
          await assertTemplateSkillIdsAreTextOnly(parsed.librarySkillIds, 'bot template')
          const updated = await requireBotTemplates().updateTemplate(templateId, parsed, { skipActivityLog: true })
          return safeOk(
            { template: updated },
            { activityDetail: `Updated bot template "${updated.name}" (${updated.id}, rev ${updated.currentRevision})` },
          )
        }),
    },
    {
      name: 'admin_set_bot_template_assign_all',
      label: 'Admin: Set bot template assign-to-all',
      description: 'Toggle profile-wide assignToAllBots on a Bot Template without bumping its content revision.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          templateId: { type: 'string' },
          assignToAllBots: { type: 'boolean' },
        },
        required: ['templateId', 'assignToAllBots'],
      },
      summarize: (args) => {
        const rec = (args ?? {}) as { templateId?: unknown; assignToAllBots?: unknown }
        return `${asTrimmedString(rec.templateId)} -> ${String(Boolean(rec.assignToAllBots))}`
      },
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const templateId = asTrimmedString(input.templateId)
          if (!templateId) return safeError('templateId is required.')
          if (typeof input.assignToAllBots !== 'boolean') {
            return safeError('assignToAllBots must be a boolean.')
          }
          if (input.assignToAllBots) {
            const existing = await requireBotTemplates().api.get(templateId)
            if (!existing) {
              return safeError(`Bot template "${templateId}" was not found.`, { notFound: true })
            }
            await assertTemplateSkillIdsAreTextOnly(
              existing.librarySkillIds,
              `bot template "${existing.name}"`,
            )
          }
          const updated = await requireBotTemplates().setAssignToAllBots(templateId, input.assignToAllBots, {
            skipActivityLog: true,
          })
          return safeOk(
            { template: updated },
            {
              activityDetail: `${input.assignToAllBots ? 'Enabled' : 'Disabled'} assignToAllBots for bot template "${updated.name}" (${updated.id})`,
            },
          )
        }),
    },
    {
      name: 'admin_list_bot_template_assignments',
      label: 'Admin: List bot template assignments',
      description: 'List Bot Template tri-state overrides and effective assignments for a bot (or default inherit state when botId is omitted).',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: {
        type: 'object',
        properties: {
          botId: { type: 'string', description: 'Optional target bot ID.' },
        },
      },
      summarize: (args) => asTrimmedString((args as { botId?: unknown })?.botId) || 'default',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const botId = asTrimmedString(input.botId) || null
          if (botId && !deps.getBotInfo(botId)) {
            return safeError(`Bot "${botId}" was not found.`, { notFound: true })
          }
          const assignments: BotTemplateAssignmentItem[] = await requireBotTemplates().api.listBotAssignments(botId)
          return safeOk({ botId, assignments })
        }),
    },
    {
      name: 'admin_set_bot_template_overrides',
      label: 'Admin: Set bot template overrides',
      description: 'Set per-bot tri-state Bot Template assignment overrides (inherit | include | exclude).',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          botId: { type: 'string' },
          overrides: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                templateId: { type: 'string' },
                mode: { type: 'string', enum: ['inherit', 'include', 'exclude'] },
              },
              required: ['templateId', 'mode'],
            },
          },
        },
        required: ['botId', 'overrides'],
      },
      summarize: (args) => asTrimmedString((args as { botId?: unknown })?.botId) || 'set bot template overrides',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const botId = asTrimmedString(input.botId)
          if (!botId) return safeError('botId is required.')
          if (!Array.isArray(input.overrides)) return safeError('overrides must be an array.')
          const botTemplates = requireBotTemplates()
          const checkedTemplates = new Map<string, Awaited<ReturnType<typeof botTemplates.api.get>>>()
          for (const rawEntry of input.overrides) {
            if (!isPlainObject(rawEntry)) continue
            const entryTemplateId = asTrimmedString(rawEntry.templateId)
            const entryMode = rawEntry.mode
            if (!entryTemplateId || (entryMode !== 'include' && entryMode !== 'inherit')) continue
            let tpl = checkedTemplates.get(entryTemplateId)
            if (tpl === undefined) {
              tpl = await botTemplates.api.get(entryTemplateId)
              checkedTemplates.set(entryTemplateId, tpl)
            }
            if (tpl && (entryMode === 'include' || (entryMode === 'inherit' && tpl.assignToAllBots))) {
              await assertTemplateSkillIdsAreTextOnly(
                tpl.librarySkillIds,
                `bot template "${tpl.name}"`,
              )
            }
          }
          const assignments = await botTemplates.setBotOverrides(
            botId,
            input.overrides as BotTemplateOverrideInput[],
            { skipActivityLog: true },
          )
          return safeOk(
            { botId, assignments },
            { activityDetail: `Updated ${input.overrides.length} bot template override(s) for bot "${botId}"` },
          )
        }),
    },
    {
      name: 'admin_delete_bot_template',
      label: 'Admin: Delete bot template',
      description:
        'Delete a Bot Template. Requires confirm: true; without confirm: true (or without unassignFirst: true when assigned), returns preflight impact details without deleting.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          templateId: { type: 'string' },
          confirm: { type: 'boolean', description: 'Must be true to execute deletion.' },
          unassignFirst: {
            type: 'boolean',
            description: 'Required when assignToAllBots is enabled or bots are explicitly assigned.',
          },
        },
        required: ['templateId'],
      },
      summarize: (args) => asTrimmedString((args as { templateId?: unknown })?.templateId) || 'delete bot template',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const templateId = asTrimmedString(input.templateId)
          if (!templateId) return safeError('templateId is required.')
          const svc = requireBotTemplates()
          const existing = await svc.api.get(templateId)
          if (!existing) return safeError(`Bot template "${templateId}" was not found.`, { notFound: true })

          if (input.confirm !== true) {
            return safeOk({
              deleted: false,
              requiresConfirmation: true,
              message: `Pass confirm: true${existing.assignToAllBots || existing.effectiveBotCount > 0 || existing.explicitIncludeCount > 0 ? ' (and unassignFirst: true to unassign active bots)' : ''} to permanently delete bot template "${existing.name}".`,
              impact: {
                templateId: existing.id,
                name: existing.name,
                assignToAllBots: existing.assignToAllBots,
                effectiveBotCount: existing.effectiveBotCount,
                explicitIncludeCount: existing.explicitIncludeCount,
                effectiveBots: existing.effectiveBots,
              },
            })
          }

          const res = await svc.deleteTemplate(
            templateId,
            { unassignFirst: input.unassignFirst === true },
            { skipActivityLog: true },
          )
          if (res.blocked) {
            return safeOk({ ...res, requiresUnassignFirst: true })
          }
          return safeOk(res, {
            activityDetail: `Deleted bot template "${existing.name}" (${existing.id})${input.unassignFirst === true ? ' with unassignFirst' : ''}`,
          })
        }),
    },
    {
      name: 'admin_get_bot_template_impact',
      label: 'Admin: Get bot template resource impact',
      description: 'Find active Bot Templates referencing a managed Skill Library skillId and/or profile MCP server name.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: {
        type: 'object',
        properties: {
          skillId: { type: 'integer', description: 'Optional managed Skill Library skill ID.' },
          mcpServerName: { type: 'string', description: 'Optional profile MCP server name.' },
        },
      },
      summarize: (args) => {
        const rec = (args ?? {}) as { skillId?: unknown; mcpServerName?: unknown }
        const parts: string[] = []
        if (rec.skillId !== undefined) parts.push(`skill:${String(rec.skillId)}`)
        if (typeof rec.mcpServerName === 'string' && rec.mcpServerName.trim()) {
          parts.push(`mcp:${rec.mcpServerName.trim()}`)
        }
        return parts.join(' ') || 'impact'
      },
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const skillId = input.skillId !== undefined ? asPositiveInt(input.skillId) : null
          const mcpServerName = asTrimmedString(input.mcpServerName)
          if (skillId === null && !mcpServerName) {
            return safeError('Provide at least one of skillId or mcpServerName.')
          }
          const svc = requireBotTemplates()
          const bySkill = skillId !== null ? await svc.api.getSkillImpact(skillId) : undefined
          const byMcpServer = mcpServerName ? await svc.api.getMcpServerImpact(mcpServerName) : undefined
          return safeOk({
            ...(bySkill !== undefined ? { skillId, templatesUsingSkill: bySkill } : {}),
            ...(byMcpServer !== undefined ? { mcpServerName, templatesUsingMcpServer: byMcpServer } : {}),
          })
        }),
    },

    // =========================================================================
    // 2. CLI AGENT TEMPLATES
    // =========================================================================
    {
      name: 'admin_list_cli_agent_templates',
      label: 'Admin: List CLI agent templates',
      description: 'List all active profile CLI Agent Templates with harness availability and assignment counts.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: { type: 'object', properties: {} },
      summarize: () => 'list CLI agent templates',
      handler: (ctx) =>
        runAsAdmin(ctx, async () => {
          const templates = await requireCliAgentTemplates().api.list()
          return safeOk({ templates, count: templates.length })
        }),
    },
    {
      name: 'admin_get_cli_agent_template',
      label: 'Admin: Get CLI agent template',
      description: 'Get full detail for a single profile CLI Agent Template by ID.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: {
        type: 'object',
        properties: {
          templateId: { type: 'string', description: 'CLI Agent Template ID.' },
        },
        required: ['templateId'],
      },
      summarize: (args) => asTrimmedString((args as { templateId?: unknown })?.templateId) || 'get CLI agent template',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const templateId = asTrimmedString(input.templateId)
          if (!templateId) return safeError('templateId is required.')
          const template = await requireCliAgentTemplates().api.get(templateId)
          if (!template) return safeError(`CLI Agent Template "${templateId}" was not found.`, { notFound: true })
          return safeOk({ template })
        }),
    },
    {
      name: 'admin_create_cli_agent_template',
      label: 'Admin: Create CLI agent template',
      description:
        'Create a new profile CLI Agent Template with existing validation and immutable revision semantics. Rejects script-bearing managed skills in skillIds.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          about: { type: 'string' },
          harnessId: { type: 'string' },
          model: { type: 'string' },
          reasoningEffort: { type: 'string', nullable: true },
          systemPromptAddition: { type: 'string', nullable: true },
          skillIds: { type: 'array', items: { type: 'integer' } },
          mcpServerNames: { type: 'array', items: { type: 'string' } },
          assignToAllBots: { type: 'boolean' },
        },
        required: ['name', 'about', 'harnessId', 'model'],
      },
      summarize: (args) => asTrimmedString((args as { name?: unknown })?.name) || 'create CLI agent template',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const parsed = parseCliAgentTemplateInput(input)
          await assertTemplateSkillIdsAreTextOnly(parsed.skillIds, 'CLI Agent template')
          const created = await requireCliAgentTemplates().api.create(parsed)
          return safeOk(
            { template: created },
            { activityDetail: `Created CLI Agent template "${created.name}" (${created.id})` },
          )
        }),
    },
    {
      name: 'admin_update_cli_agent_template',
      label: 'Admin: Update CLI agent template',
      description:
        'Update an existing profile CLI Agent Template by ID (creates a new immutable revision). Rejects script-bearing managed skills in skillIds.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          templateId: { type: 'string' },
          name: { type: 'string' },
          about: { type: 'string' },
          harnessId: { type: 'string' },
          model: { type: 'string' },
          reasoningEffort: { type: 'string', nullable: true },
          systemPromptAddition: { type: 'string', nullable: true },
          skillIds: { type: 'array', items: { type: 'integer' } },
          mcpServerNames: { type: 'array', items: { type: 'string' } },
          assignToAllBots: { type: 'boolean' },
        },
        required: ['templateId', 'name', 'about', 'harnessId', 'model'],
      },
      summarize: (args) => {
        const rec = (args ?? {}) as { templateId?: unknown; name?: unknown }
        return asTrimmedString(rec.name) || asTrimmedString(rec.templateId) || 'update CLI agent template'
      },
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const templateId = asTrimmedString(input.templateId)
          if (!templateId) return safeError('templateId is required.')
          const parsed = parseCliAgentTemplateInput(input)
          await assertTemplateSkillIdsAreTextOnly(parsed.skillIds, 'CLI Agent template')
          const updated = await requireCliAgentTemplates().api.update(templateId, parsed)
          return safeOk(
            { template: updated },
            {
              activityDetail: `Updated CLI Agent template "${updated.name}" (${updated.id}, rev ${updated.currentRevision})`,
            },
          )
        }),
    },
    {
      name: 'admin_set_cli_agent_template_assign_all',
      label: 'Admin: Set CLI agent template assign-to-all',
      description: 'Toggle profile-wide assignToAllBots on a CLI Agent Template while preserving all other fields.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          templateId: { type: 'string' },
          assignToAllBots: { type: 'boolean' },
        },
        required: ['templateId', 'assignToAllBots'],
      },
      summarize: (args) => {
        const rec = (args ?? {}) as { templateId?: unknown; assignToAllBots?: unknown }
        return `${asTrimmedString(rec.templateId)} -> ${String(Boolean(rec.assignToAllBots))}`
      },
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const templateId = asTrimmedString(input.templateId)
          if (!templateId) return safeError('templateId is required.')
          if (typeof input.assignToAllBots !== 'boolean') {
            return safeError('assignToAllBots must be a boolean.')
          }
          if (input.assignToAllBots) {
            const existing = await requireCliAgentTemplates().api.get(templateId)
            if (!existing) {
              return safeError(`CLI Agent template "${templateId}" was not found.`, { notFound: true })
            }
            await assertTemplateSkillIdsAreTextOnly(
              existing.skillIds,
              `CLI Agent template "${existing.name}"`,
            )
          }
          const updated = await requireCliAgentTemplates().setAssignToAllBots(templateId, input.assignToAllBots)
          return safeOk(
            { template: updated },
            {
              activityDetail: `${input.assignToAllBots ? 'Enabled' : 'Disabled'} assignToAllBots for CLI Agent template "${updated.name}" (${updated.id})`,
            },
          )
        }),
    },
    {
      name: 'admin_list_cli_agent_template_assignments',
      label: 'Admin: List CLI agent template assignments',
      description: 'List CLI Agent Template tri-state overrides and effective assignments for a bot.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: {
        type: 'object',
        properties: {
          botId: { type: 'string', description: 'Optional target bot ID.' },
        },
      },
      summarize: (args) => asTrimmedString((args as { botId?: unknown })?.botId) || 'default',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const botId = asTrimmedString(input.botId) || null
          if (botId && !deps.getBotInfo(botId)) {
            return safeError(`Bot "${botId}" was not found.`, { notFound: true })
          }
          const assignments: BotCliAgentTemplateAssignmentItem[] =
            await requireCliAgentTemplates().api.listBotAssignments(botId)
          return safeOk({ botId, assignments })
        }),
    },
    {
      name: 'admin_set_cli_agent_template_overrides',
      label: 'Admin: Set CLI agent template overrides',
      description: 'Set per-bot tri-state CLI Agent Template assignment overrides (inherit | include | exclude).',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          botId: { type: 'string' },
          overrides: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                templateId: { type: 'string' },
                mode: { type: 'string', enum: ['inherit', 'include', 'exclude'] },
              },
              required: ['templateId', 'mode'],
            },
          },
        },
        required: ['botId', 'overrides'],
      },
      summarize: (args) => asTrimmedString((args as { botId?: unknown })?.botId) || 'set CLI agent template overrides',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const botId = asTrimmedString(input.botId)
          if (!botId) return safeError('botId is required.')
          if (!deps.getBotInfo(botId)) {
            return safeError(`Bot "${botId}" was not found.`, { notFound: true })
          }
          if (!Array.isArray(input.overrides)) return safeError('overrides must be an array.')
          const cliTemplates = requireCliAgentTemplates()
          const checkedTemplates = new Map<string, Awaited<ReturnType<typeof cliTemplates.api.get>>>()
          for (const rawEntry of input.overrides) {
            if (!isPlainObject(rawEntry)) continue
            const entryTemplateId = asTrimmedString(rawEntry.templateId)
            const entryMode = rawEntry.mode
            if (!entryTemplateId || (entryMode !== 'include' && entryMode !== 'inherit')) continue
            let tpl = checkedTemplates.get(entryTemplateId)
            if (tpl === undefined) {
              tpl = await cliTemplates.api.get(entryTemplateId)
              checkedTemplates.set(entryTemplateId, tpl)
            }
            if (tpl && (entryMode === 'include' || (entryMode === 'inherit' && tpl.assignToAllBots))) {
              await assertTemplateSkillIdsAreTextOnly(
                tpl.skillIds,
                `CLI Agent template "${tpl.name}"`,
              )
            }
          }
          const assignments = await cliTemplates.api.setBotOverrides(
            botId,
            input.overrides as BotCliAgentTemplateOverrideInput[],
          )
          return safeOk(
            { botId, assignments },
            { activityDetail: `Updated ${input.overrides.length} CLI Agent template override(s) for bot "${botId}"` },
          )
        }),
    },
    {
      name: 'admin_delete_cli_agent_template',
      label: 'Admin: Delete CLI agent template',
      description:
        'Delete a CLI Agent Template. Requires confirm: true; without confirm: true (or without unassignFirst: true when assigned), returns preflight impact details without deleting.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          templateId: { type: 'string' },
          confirm: { type: 'boolean', description: 'Must be true to execute deletion.' },
          unassignFirst: {
            type: 'boolean',
            description: 'Required when assignToAllBots is enabled or bots are explicitly assigned.',
          },
        },
        required: ['templateId'],
      },
      summarize: (args) => asTrimmedString((args as { templateId?: unknown })?.templateId) || 'delete CLI agent template',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const templateId = asTrimmedString(input.templateId)
          if (!templateId) return safeError('templateId is required.')
          const svc = requireCliAgentTemplates()
          const existing = await svc.api.get(templateId)
          if (!existing) return safeError(`CLI Agent Template "${templateId}" was not found.`, { notFound: true })

          if (input.confirm !== true) {
            return safeOk({
              deleted: false,
              requiresConfirmation: true,
              message: `Pass confirm: true${existing.assignToAllBots || existing.effectiveBotCount > 0 || existing.explicitIncludeCount > 0 ? ' (and unassignFirst: true to unassign active bots)' : ''} to permanently delete CLI Agent template "${existing.name}".`,
              impact: {
                templateId: existing.id,
                name: existing.name,
                assignToAllBots: existing.assignToAllBots,
                effectiveBotCount: existing.effectiveBotCount,
                explicitIncludeCount: existing.explicitIncludeCount,
                effectiveBots: existing.effectiveBots,
              },
            })
          }

          const res = await svc.api.delete(templateId, { unassignFirst: input.unassignFirst === true })
          if (res.blocked) {
            return safeOk({ ...res, requiresUnassignFirst: true })
          }
          return safeOk(res, {
            activityDetail: `Deleted CLI Agent template "${existing.name}" (${existing.id})${input.unassignFirst === true ? ' with unassignFirst' : ''}`,
          })
        }),
    },
    {
      name: 'admin_get_cli_agent_template_impact',
      label: 'Admin: Get CLI agent template resource impact',
      description: 'Find active CLI Agent Templates referencing a managed Skill Library skillId and/or profile MCP server name.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: {
        type: 'object',
        properties: {
          skillId: { type: 'integer', description: 'Optional managed Skill Library skill ID.' },
          mcpServerName: { type: 'string', description: 'Optional profile MCP server name.' },
        },
      },
      summarize: (args) => {
        const rec = (args ?? {}) as { skillId?: unknown; mcpServerName?: unknown }
        const parts: string[] = []
        if (rec.skillId !== undefined) parts.push(`skill:${String(rec.skillId)}`)
        if (typeof rec.mcpServerName === 'string' && rec.mcpServerName.trim()) {
          parts.push(`mcp:${rec.mcpServerName.trim()}`)
        }
        return parts.join(' ') || 'impact'
      },
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const skillId = input.skillId !== undefined ? asPositiveInt(input.skillId) : null
          const mcpServerName = asTrimmedString(input.mcpServerName)
          if (skillId === null && !mcpServerName) {
            return safeError('Provide at least one of skillId or mcpServerName.')
          }
          const svc = requireCliAgentTemplates()
          const bySkill = skillId !== null ? await svc.api.getSkillImpact(skillId) : undefined
          const byMcpServer = mcpServerName ? await svc.api.getMcpServerImpact(mcpServerName) : undefined
          return safeOk({
            ...(bySkill !== undefined ? { skillId, templatesUsingSkill: bySkill } : {}),
            ...(byMcpServer !== undefined ? { mcpServerName, templatesUsingMcpServer: byMcpServer } : {}),
          })
        }),
    },

    // =========================================================================
    // 3. PROFILE SKILL LIBRARY (v1 text-only managed + read-only external)
    // =========================================================================
    {
      name: 'admin_list_skill_library',
      label: 'Admin: List skill library',
      description:
        'List profile Skill Library managed skills, read-only external skills, and configured external sources with optional query/kind/sourceId filters.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          kind: { type: 'string', enum: ['all', 'managed', 'external'] },
          sourceId: { type: 'string' },
        },
      },
      summarize: (args) => {
        const rec = (args ?? {}) as { query?: unknown; kind?: unknown }
        const parts: string[] = []
        if (typeof rec.kind === 'string' && rec.kind.trim()) parts.push(rec.kind.trim())
        if (typeof rec.query === 'string' && rec.query.trim()) parts.push(`"${rec.query.trim()}"`)
        return parts.join(' ') || 'all'
      },
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const opts: SkillLibraryListOptions = {}
          if (typeof input.query === 'string' && input.query.trim()) opts.query = input.query.trim()
          if (input.kind === 'all' || input.kind === 'managed' || input.kind === 'external') {
            opts.kind = input.kind
          }
          if (typeof input.sourceId === 'string' && input.sourceId.trim()) opts.sourceId = input.sourceId.trim()
          const result = await requireSkillLibrary().listSkillLibrary(opts)
          return safeOk(result)
        }),
    },
    {
      name: 'admin_get_library_skill',
      label: 'Admin: Get library skill',
      description: 'Get full detail (instructions, attachments/files, bot inclusions) for one managed or read-only external skill.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', enum: ['library', 'external'], description: 'Defaults to "library".' },
          id: { type: ['string', 'integer'], description: 'Managed numeric skill ID or external skill ID.' },
        },
        required: ['id'],
      },
      summarize: (args) => {
        const rec = (args ?? {}) as { source?: unknown; id?: unknown }
        return `${asTrimmedString(rec.source) || 'library'}:${String(rec.id ?? '')}`
      },
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const source = (asTrimmedString(input.source) || 'library') as SharedSkillSourceKind
          if (!isValidSharedSkillSourceKind(source)) {
            return safeError(`Invalid source "${String(input.source)}". Expected "library" or "external".`)
          }
          const id = input.id !== undefined && input.id !== null ? String(input.id).trim() : ''
          if (!id) return safeError('id is required.')
          const detail = await requireSkillLibrary().getLibrarySkillDetail({ source, id })
          if (!detail) return safeError(`Skill ${source}:${id} was not found.`, { notFound: true })
          return safeOk(detail)
        }),
    },
    {
      name: 'admin_create_library_skill',
      label: 'Admin: Create library skill',
      description:
        'Create a text-only managed Skill Library skill (name, description, content, optional includeInAllBots). Attachment/script uploads are disallowed in v1.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          content: { type: 'string' },
          includeInAllBots: { type: 'boolean' },
        },
        required: ['name', 'description', 'content'],
      },
      summarize: (args) => asTrimmedString((args as { name?: unknown })?.name) || 'create library skill',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          rejectForbiddenAttachmentArgs(input)
          if (containsRawSecretInFreeText(input)) {
            return safeError('Raw secret literals are not allowed in Skill Library content or metadata.')
          }
          const result = await requireSkillLibrary().saveLibrarySkill(
            {
              name: typeof input.name === 'string' ? input.name : '',
              description: typeof input.description === 'string' ? input.description : '',
              content: typeof input.content === 'string' ? input.content : '',
              ...(input.includeInAllBots !== undefined ? { includeInAllBots: Boolean(input.includeInAllBots) } : {}),
            },
            { skipActivityLog: true },
          )
          return safeOk(result, {
            activityDetail: `Created library skill "${result.skill.name}" (library:${result.skill.id})`,
          })
        }),
    },
    {
      name: 'admin_update_library_skill',
      label: 'Admin: Update library skill',
      description:
        'Update a text-only managed Skill Library skill by skillId. Rejects script-bearing managed skills and attachment/script uploads in v1.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          skillId: { type: 'integer' },
          name: { type: 'string' },
          description: { type: 'string' },
          content: { type: 'string' },
          includeInAllBots: { type: 'boolean' },
        },
        required: ['skillId', 'name', 'description', 'content'],
      },
      summarize: (args) => {
        const rec = (args ?? {}) as { skillId?: unknown; name?: unknown }
        return asTrimmedString(rec.name) || `library:${String(rec.skillId ?? '')}`
      },
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          if (input.source === 'external') {
            return safeError('Scope denied: external skills are read-only and cannot be mutated via admin tools.', {
              scopeDenied: true,
            })
          }
          rejectForbiddenAttachmentArgs(input)
          const skillId = asPositiveInt(input.skillId)
          if (skillId === null) return safeError('skillId must be a positive integer.')
          await assertManagedSkillIsTextOnly(skillId, 'update')
          if (containsRawSecretInFreeText(input)) {
            return safeError('Raw secret literals are not allowed in Skill Library content or metadata.')
          }
          const result = await requireSkillLibrary().saveLibrarySkill(
            {
              id: skillId,
              name: typeof input.name === 'string' ? input.name : '',
              description: typeof input.description === 'string' ? input.description : '',
              content: typeof input.content === 'string' ? input.content : '',
              ...(input.includeInAllBots !== undefined ? { includeInAllBots: Boolean(input.includeInAllBots) } : {}),
            },
            { skipActivityLog: true },
          )
          return safeOk(result, {
            activityDetail: `Updated library skill "${result.skill.name}" (library:${result.skill.id})`,
          })
        }),
    },
    {
      name: 'admin_delete_library_skill',
      label: 'Admin: Delete library skill',
      description:
        'Delete a text-only managed Skill Library skill by skillId. Requires confirm: true; without confirm: true, returns deletion impact details without deleting. Rejects external or script-bearing skills.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          skillId: { type: 'integer' },
          confirm: { type: 'boolean', description: 'Must be true to execute deletion.' },
        },
        required: ['skillId'],
      },
      summarize: (args) => `library:${String((args as { skillId?: unknown })?.skillId ?? '')}`,
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          if (input.source === 'external') {
            return safeError('Scope denied: external skills are read-only and cannot be deleted via admin tools.', {
              scopeDenied: true,
            })
          }
          const skillId = asPositiveInt(input.skillId)
          if (skillId === null) return safeError('skillId must be a positive integer.')
          await assertManagedSkillIsTextOnly(skillId, 'delete')
          const lib = requireSkillLibrary()
          const impact = await lib.getLibrarySkillDeleteImpact(skillId)
          if (!impact) return safeError(`Managed Skill Library skill #${skillId} was not found.`, { notFound: true })

          if (input.confirm !== true) {
            return safeOk({
              deleted: false,
              requiresConfirmation: true,
              message: `Pass confirm: true to permanently delete managed library skill "${impact.skillName}" (#${skillId}).`,
              impact,
            })
          }

          const res = await lib.deleteLibrarySkill(skillId, { skipActivityLog: true })
          return safeOk(res, {
            activityDetail: `Deleted library skill "${impact.skillName}" (library:${skillId}); detached ${res.detachedBotIds.length} bot(s)`,
          })
        }),
    },
    {
      name: 'admin_set_library_skill_include_all',
      label: 'Admin: Set library skill include-in-all-bots',
      description:
        'Toggle includeInAllBots on a text-only managed Skill Library skill. Rejects external skills and script-bearing managed skills.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          skillId: { type: 'integer' },
          includeInAllBots: { type: 'boolean' },
          source: { type: 'string', enum: ['library'], description: 'Only "library" (text-only managed) is permitted in v1.' },
        },
        required: ['skillId', 'includeInAllBots'],
      },
      summarize: (args) => {
        const rec = (args ?? {}) as { skillId?: unknown; includeInAllBots?: unknown }
        return `library:${String(rec.skillId ?? '')} -> ${String(Boolean(rec.includeInAllBots))}`
      },
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          if (input.source !== undefined && input.source !== 'library') {
            return safeError(
              'Scope denied: admin tools cannot toggle Include in all bots for external skills in v1. Only text-only managed skills are permitted.',
              { scopeDenied: true },
            )
          }
          const skillId = asPositiveInt(input.skillId)
          if (skillId === null) return safeError('skillId must be a positive integer.')
          if (typeof input.includeInAllBots !== 'boolean') {
            return safeError('includeInAllBots must be a boolean.')
          }
          await assertManagedSkillIsTextOnly(skillId, 'change Include in all bots on')
          const res = await requireSkillLibrary().setLibrarySkillIncludeInAllBots(
            { source: 'library', id: String(skillId) },
            input.includeInAllBots,
            { skipActivityLog: true },
          )
          return safeOk(res, {
            activityDetail: `${input.includeInAllBots ? 'Enabled' : 'Disabled'} includeInAllBots for library:${skillId}`,
          })
        }),
    },
    {
      name: 'admin_list_bot_skill_inclusions',
      label: 'Admin: List bot skill inclusions',
      description: 'List all profile Skill Library & external skills along with a bot’s tri-state inclusion and effective status.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: {
        type: 'object',
        properties: {
          botId: { type: 'string' },
        },
        required: ['botId'],
      },
      summarize: (args) => asTrimmedString((args as { botId?: unknown })?.botId) || 'list bot skill inclusions',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const botId = asTrimmedString(input.botId)
          if (!botId) return safeError('botId is required.')
          const items = await requireSkillLibrary().listBotSkillInclusions(botId)
          return safeOk({ botId, items })
        }),
    },
    {
      name: 'admin_set_bot_skill_inclusion',
      label: 'Admin: Set bot skill inclusion',
      description:
        'Set a bot’s tri-state inclusion override (inherit | include | exclude) for a text-only managed Skill Library skill. Rejects external skills and script-bearing managed skills.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          botId: { type: 'string' },
          skillId: { type: 'integer' },
          mode: { type: 'string', enum: ['inherit', 'include', 'exclude'] },
          source: { type: 'string', enum: ['library'], description: 'Only "library" (text-only managed) is permitted in v1.' },
        },
        required: ['botId', 'skillId', 'mode'],
      },
      summarize: (args) => {
        const rec = (args ?? {}) as { botId?: unknown; skillId?: unknown; mode?: unknown }
        return `[${asTrimmedString(rec.botId)}] library:${String(rec.skillId ?? '')} -> ${asTrimmedString(rec.mode)}`
      },
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          if (input.source !== undefined && input.source !== 'library') {
            return safeError(
              'Scope denied: admin tools cannot include or modify external skill inclusions in v1. Only text-only managed skills are permitted.',
              { scopeDenied: true },
            )
          }
          const botId = asTrimmedString(input.botId)
          if (!botId) return safeError('botId is required.')
          const skillId = asPositiveInt(input.skillId)
          if (skillId === null) return safeError('skillId must be a positive integer.')
          if (!isValidBotSkillInclusionMode(input.mode)) {
            return safeError(`Invalid mode "${String(input.mode)}". Expected "inherit", "include", or "exclude".`)
          }
          await assertManagedSkillIsTextOnly(skillId, 'change per-bot inclusion for')
          const items = await requireSkillLibrary().setBotSkillInclusion(
            botId,
            { source: 'library', id: String(skillId) },
            input.mode as BotSkillInclusionMode,
            { skipActivityLog: true },
          )
          return safeOk(
            { botId, skillId, mode: input.mode, items },
            { activityDetail: `Set library:${skillId} inclusion to "${input.mode}" for bot "${botId}"` },
          )
        }),
    },
    {
      name: 'admin_rescan_external_skill_sources',
      label: 'Admin: Rescan external skill sources',
      description: 'Read-only rescan of one or all configured external skill source folders.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: {
        type: 'object',
        properties: {
          sourceId: { type: 'string', description: 'Optional external source ID to rescan (omit to rescan all enabled sources).' },
        },
      },
      summarize: (args) => asTrimmedString((args as { sourceId?: unknown })?.sourceId) || 'all sources',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const sourceId = asTrimmedString(input.sourceId) || undefined
          const result = await requireSkillLibrary().rescanExternalSkillSources(sourceId)
          return safeOk(result)
        }),
    },

    // =========================================================================
    // 4. PROFILE MCP SERVERS, PI BOT ASSIGNMENTS & MANAGED SECRETS METADATA
    // =========================================================================
    {
      name: 'admin_list_mcp_servers',
      label: 'Admin: List MCP servers',
      description:
        'List profile MCP servers with safe metadata and status (defaultForNewBots, usesOAuth, hasOAuthCredentials, missingSecrets, invalidSecretReferences). Never returns resolved secret values.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: { type: 'object', properties: {} },
      summarize: () => 'list MCP servers',
      handler: (ctx) =>
        runAsAdmin(ctx, async () => {
          const list = await requireMcp().list({ probe: false })
          return safeOk({
            servers: list.servers.map(summarizeMcpRecordForList),
            errors: list.errors,
            cliAvailable: list.cliAvailable,
          })
        }),
    },
    {
      name: 'admin_get_mcp_server',
      label: 'Admin: Get MCP server',
      description:
        'Get one profile MCP server configuration with sensitive values redacted and ${secret:NAME} placeholders retained.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
        },
        required: ['name'],
      },
      summarize: (args) => asTrimmedString((args as { name?: unknown })?.name) || 'get MCP server',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const name = asTrimmedString(input.name)
          if (!name) return safeError('name is required.')
          const list = await requireMcp().list({ probe: false })
          const rec = list.servers.find((s) => s.name === name)
          if (!rec) return safeError(`MCP server "${name}" was not found.`, { notFound: true })
          return safeOk({
            server: {
              ...summarizeMcpRecordForList(rec),
              config: sanitizeMcpServerConfigForAdminOutput(rec.config),
            },
          })
        }),
    },
    {
      name: 'admin_save_mcp_server',
      label: 'Admin: Save MCP server',
      description:
        'Create, update, or rename (previousName) a profile MCP server (stdio or http). Sensitive values in env, headers, and oauth.clientSecret must use ${secret:NAME} placeholders referencing existing managed secrets (raw literals and !command are rejected). Never launches interactive OAuth.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          previousName: { type: 'string', description: 'Previous server name when renaming.' },
          config: {
            type: 'object',
            description:
              'Pi-compatible stdio ({ command, args?, env?, cwd?, enabled?, description?, timeout? }) or http ({ url, headers?, oauth?, enabled?, description?, timeout? }) server config.',
          },
          defaultForNewBots: { type: 'boolean' },
        },
        required: ['name', 'config'],
      },
      summarize: (args) => {
        const rec = (args ?? {}) as { name?: unknown; previousName?: unknown }
        const prev = asTrimmedString(rec.previousName)
        const name = asTrimmedString(rec.name)
        return prev && prev !== name ? `${prev} -> ${name}` : name || 'save MCP server'
      },
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const name = asTrimmedString(input.name)
          const previousName = asTrimmedString(input.previousName) || undefined
          if (!name) return safeError('name is required.')
          if (!isPlainObject(input.config)) return safeError('config must be an object.')

          // Sanitize & validate Pi config shape before checking secret policy.
          const sanitized = sanitizeMcpServerConfigForPi(input.config)
          const secretsStore = deps.getSecretsStore()
          const secretsList = secretsStore ? await secretsStore.list() : { secrets: [] }
          const knownNames = new Set(secretsList.secrets.map((s) => s.name))
          const secretCheck = validateAdminMcpServerConfigSecrets(sanitized, knownNames)
          if (!secretCheck.ok) {
            return safeError(secretCheck.error, { secretPolicyRejected: true })
          }

          const saved = await requireMcp().api.saveServer({
            name,
            ...(previousName ? { previousName } : {}),
            config: input.config,
            ...(input.defaultForNewBots !== undefined
              ? { defaultForNewBots: Boolean(input.defaultForNewBots) }
              : {}),
          })
          const needsAuth = saved.usesOAuth && !saved.hasOAuthCredentials
          return safeOk(
            {
              server: {
                ...summarizeMcpRecordForList(saved),
                config: sanitizeMcpServerConfigForAdminOutput(saved.config),
              },
              ...(needsAuth
                ? {
                    oauthNotice:
                      'This HTTP MCP server uses OAuth and currently requires interactive sign-in by the human user in Preferences › MCP.',
                    status: { ...saved.status, state: saved.enabled ? 'needs-auth' : 'disabled' },
                  }
                : {}),
            },
            {
              activityDetail:
                previousName && previousName !== saved.name
                  ? `Renamed and saved MCP server "${previousName}" -> "${saved.name}" (${saved.transport})`
                  : `Saved MCP server "${saved.name}" (${saved.transport})`,
            },
          )
        }),
    },
    {
      name: 'admin_delete_mcp_server',
      label: 'Admin: Delete MCP server',
      description:
        'Delete a profile MCP server by name. Requires confirm: true; without confirm: true, returns assigned bots and template references without deleting.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          confirm: { type: 'boolean', description: 'Must be true to execute deletion.' },
        },
        required: ['name'],
      },
      summarize: (args) => asTrimmedString((args as { name?: unknown })?.name) || 'delete MCP server',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const name = asTrimmedString(input.name)
          if (!name) return safeError('name is required.')
          const mcp = requireMcp()
          const list = await mcp.list({ probe: false })
          const existing = list.servers.find((s) => s.name === name)
          if (!existing) return safeError(`MCP server "${name}" was not found.`, { notFound: true })

          const assignedBots = deps
            .listBotsInfo()
            .filter((b) => b.mcpServers.includes(name))
            .map((b) => ({ id: b.id, name: b.name }))
          const botTemplates = deps.getBotTemplatesService()?.findTemplatesUsingMcpServer(name) ?? []
          const cliAgentTemplates = deps.getCliAgentTemplatesService()?.findTemplatesUsingMcpServer(name) ?? []

          if (input.confirm !== true) {
            return safeOk({
              deleted: false,
              requiresConfirmation: true,
              message: `Pass confirm: true to permanently delete profile MCP server "${name}".`,
              impact: {
                name,
                assignedBots,
                botTemplates,
                cliAgentTemplates,
              },
            })
          }

          await mcp.api.deleteServer(name)
          return safeOk(
            { deleted: true, name, impact: { assignedBots, botTemplates, cliAgentTemplates } },
            { activityDetail: `Deleted MCP server "${name}"` },
          )
        }),
    },
    {
      name: 'admin_set_mcp_server_default',
      label: 'Admin: Set MCP server defaultForNewBots',
      description: 'Toggle whether newly created bots include a profile MCP server by default.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          defaultForNewBots: { type: 'boolean' },
        },
        required: ['name', 'defaultForNewBots'],
      },
      summarize: (args) => {
        const rec = (args ?? {}) as { name?: unknown; defaultForNewBots?: unknown }
        return `${asTrimmedString(rec.name)} -> ${String(Boolean(rec.defaultForNewBots))}`
      },
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const name = asTrimmedString(input.name)
          if (!name) return safeError('name is required.')
          if (typeof input.defaultForNewBots !== 'boolean') {
            return safeError('defaultForNewBots must be a boolean.')
          }
          const updated = await requireMcp().api.setDefaultForNewBots(name, input.defaultForNewBots)
          return safeOk(
            { server: summarizeMcpRecordForList(updated) },
            {
              activityDetail: `${input.defaultForNewBots ? 'Enabled' : 'Disabled'} defaultForNewBots for MCP server "${updated.name}"`,
            },
          )
        }),
    },
    {
      name: 'admin_test_mcp_server',
      label: 'Admin: Test MCP server connection',
      description:
        'Test connectivity to a configured profile MCP server and return discovered tools or a secret-redacted status/error (reports needs-auth without launching OAuth).',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
        },
        required: ['name'],
      },
      summarize: (args) => asTrimmedString((args as { name?: unknown })?.name) || 'test MCP server',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const name = asTrimmedString(input.name)
          if (!name) return safeError('name is required.')
          const mcp = requireMcp()
          const result = await mcp.api.testConnection(name)
          const redactedError = result.status.error ? await redactOutput(result.status.error) : undefined
          return safeOk({
            name: result.name,
            ok: result.ok,
            status: {
              ...result.status,
              ...(redactedError !== undefined ? { error: redactedError } : {}),
            },
            ...(result.status.state === 'needs-auth'
              ? {
                  oauthNotice:
                    'OAuth sign-in is user-driven. Ask the user to sign in to this MCP server in Preferences › MCP.',
                }
              : {}),
          })
        }),
    },
    {
      name: 'admin_list_bot_mcp_servers',
      label: 'Admin: List bot MCP server assignments',
      description: 'List profile MCP servers currently assigned to a bot (and whether the bot is Pi-backed or CLI-backed).',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: {
        type: 'object',
        properties: {
          botId: { type: 'string' },
        },
        required: ['botId'],
      },
      summarize: (args) => asTrimmedString((args as { botId?: unknown })?.botId) || 'list bot MCP servers',
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const botId = asTrimmedString(input.botId)
          if (!botId) return safeError('botId is required.')
          const bot = deps.getBotInfo(botId)
          if (!bot) return safeError(`Bot "${botId}" was not found.`, { notFound: true })
          return safeOk({
            botId: bot.id,
            botName: bot.name,
            backend: bot.backend,
            mcpServers: [...bot.mcpServers],
          })
        }),
    },
    {
      name: 'admin_set_bot_mcp_servers',
      label: 'Admin: Set Pi bot MCP server assignments',
      description:
        'Set profile MCP server assignments for a Pi-backed bot. Rejects CLI-backed bots and unknown server names; never modifies general bot fields or adminAccess.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
      parameters: {
        type: 'object',
        properties: {
          botId: { type: 'string' },
          mcpServers: { type: 'array', items: { type: 'string' } },
        },
        required: ['botId', 'mcpServers'],
      },
      summarize: (args) => {
        const rec = (args ?? {}) as { botId?: unknown; mcpServers?: unknown }
        const count = Array.isArray(rec.mcpServers) ? rec.mcpServers.length : 0
        return `[${asTrimmedString(rec.botId)}] ${count} server(s)`
      },
      handler: (ctx, rawArgs) =>
        runAsAdmin(ctx, async () => {
          const input = isPlainObject(rawArgs) ? rawArgs : {}
          const botId = asTrimmedString(input.botId)
          if (!botId) return safeError('botId is required.')
          const bot = deps.getBotInfo(botId)
          if (!bot) return safeError(`Bot "${botId}" was not found.`, { notFound: true })
          if (bot.backend !== 'pi') {
            return safeError(
              `Bot "${bot.name}" (${bot.id}) uses backend "${bot.backend}". Per-bot MCP server assignments are only supported for Pi-backed bots.`,
              { unsupportedBackend: true },
            )
          }
          const serverNames = parseStringArray(input.mcpServers, 'mcpServers')
          if (!serverNames) return safeError('mcpServers must be an array of MCP server names.')

          // Verify every requested MCP server exists in the profile.
          const mcp = deps.getMcpService()
          if (mcp && serverNames.length > 0) {
            const listed = await mcp.list({ probe: false })
            const existingNames = new Set(listed.servers.map((s) => s.name))
            const unknown = serverNames.filter((name) => !existingNames.has(name.trim()))
            if (unknown.length > 0) {
              return safeError(`Unknown profile MCP server(s): ${unknown.join(', ')}.`)
            }
          }

          const updated = await deps.setBotMcpServers(botId, serverNames)
          return safeOk(
            {
              botId: updated.id,
              botName: updated.name,
              backend: updated.backend ?? 'pi',
              mcpServers: [...updated.mcpServers],
            },
            {
              activityDetail: `Set MCP servers for Pi bot "${updated.name}" (${updated.id}): ${updated.mcpServers.join(', ') || '(none)'}`,
            },
          )
        }),
    },
    {
      name: 'admin_list_secrets',
      label: 'Admin: List managed secret names',
      description:
        'List managed secret names and metadata only (never values) so admin bots can reference valid ${secret:NAME} placeholders in MCP server configurations.',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
      parameters: { type: 'object', properties: {} },
      summarize: () => 'list managed secret names',
      handler: (ctx) =>
        runAsAdmin(ctx, async () => {
          const store = deps.getSecretsStore()
          if (!store) return safeError('Managed secrets store is unavailable.')
          const res = await store.list()
          return safeOk({
            secrets: res.secrets.map((s) => ({
              name: s.name,
              description: s.description,
              createdAt: s.createdAt,
              updatedAt: s.updatedAt,
              encrypted: s.encrypted,
              references: s.references,
            })),
            encryptionAvailable: res.encryptionAvailable,
            hasPlaintextFallback: res.hasPlaintextFallback,
          })
        }),
    },
  ]

  return tools
}

/** Register all `admin_*` profile management tools into a `BotToolRegistry` / `ToolCatalog`. */
export function registerAdminBotTools(
  registry: BotToolRegistry,
  deps: AdminBotToolsDeps,
  options?: { replace?: boolean },
): void {
  registry.registerAll(buildAdminBotTools(deps), options)
}
