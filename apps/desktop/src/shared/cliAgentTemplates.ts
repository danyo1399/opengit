/**
 * Shared types, pure validators, normalizers, tri-state assignment helpers,
 * and deterministic template selector resolution for profile-scoped CLI Agent
 * Templates (issue #218).
 *
 * Must stay free of Node, Electron, and DOM APIs.
 */
import {
  AGENTS,
  CUSTOM_AGENT,
  findAgentById,
  MAX_AGENT_MODEL_LENGTH,
  type AgentTemplateCapabilities,
} from './agents'
import { resolveOpenCodeModelSelector } from './opencodeConfig'
import {
  isHttpMcpServerConfig,
  isStdioMcpServerConfig,
  serverUsesOAuth,
  validateMcpServerName,
  type McpServerConfig,
} from './mcp'

export const MAX_CLI_AGENT_TEMPLATE_NAME_LENGTH = 80
export const MAX_CLI_AGENT_TEMPLATE_ABOUT_LENGTH = 2_000
export const MAX_CLI_AGENT_TEMPLATE_MODEL_LENGTH = MAX_AGENT_MODEL_LENGTH
/** Maximum UTF-8 byte length for a template system-prompt addition (32 KiB). */
export const MAX_CLI_AGENT_TEMPLATE_SYSTEM_PROMPT_BYTES = 32 * 1024

/** Per-bot explicit override mode persisted in `bot_cli_agent_templates` (absence = inherit). */
export type CliAgentTemplateBotOverrideMode = 'include' | 'exclude'

/** Tri-state per-bot assignment mode used in owner UI and IPC updates. */
export type CliAgentTemplateBotAssignmentState = 'inherit' | 'include' | 'exclude'

export interface CliAgentTemplateRecord {
  id: string
  name: string
  normalizedName: string
  about: string
  harnessId: string
  model: string
  reasoningEffort: string | null
  systemPromptAddition: string | null
  skillIds: number[]
  mcpServerNames: string[]
  assignToAllBots: boolean
  currentRevision: number
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface CliAgentTemplateRevisionRecord {
  id: string
  templateId: string
  revision: number
  name: string
  about: string
  harnessId: string
  model: string
  reasoningEffort: string | null
  systemPromptAddition: string | null
  skillIds: number[]
  mcpServerNames: string[]
  effectiveConfigHash: string
  createdAt: number
}

export interface CliAgentTemplateBotOverride {
  botId: string
  templateId: string
  mode: CliAgentTemplateBotOverrideMode
  createdAt: number
  updatedAt: number
}

export interface CliAgentTemplateEffectiveBotRef {
  id: string
  name: string
  via: 'explicit' | 'global'
}

export interface CliAgentTemplateExcludedBotRef {
  id: string
  name: string
}

/** Owner-facing template list/detail summary shown in Preferences › CLI Agent Templates. */
export interface CliAgentTemplateSummary {
  id: string
  name: string
  about: string
  harnessId: string
  harnessName: string
  harnessAvailable: boolean
  model: string
  reasoningEffort: string | null
  systemPromptAddition: string | null
  systemPromptBytes: number
  skillIds: number[]
  mcpServerNames: string[]
  assignToAllBots: boolean
  currentRevision: number
  effectiveBotCount: number
  explicitIncludeCount: number
  explicitExcludeCount: number
  effectiveBots: CliAgentTemplateEffectiveBotRef[]
  excludedBots: CliAgentTemplateExcludedBotRef[]
  capabilities: AgentTemplateCapabilities | null
  createdAt: number
  updatedAt: number
}

/**
 * Sanitized bot-facing and Remote-Web-safe summary of one assigned CLI Agent Template.
 * Never exposes prompt text, skill instructions/attachments, MCP configs/secrets,
 * local filesystem paths, or internal override metadata.
 */
export interface BotAssignedCliAgentTemplateSummary {
  id: string
  name: string
  about: string
  harnessId: string
  harnessName: string
  harnessAvailable: boolean
  model: string
  reasoningEffort: string | null
  hasSystemPromptAddition: boolean
  skillCount: number
  mcpServerCount: number
}

/** Owner-facing per-bot tri-state template assignment item shown in Create/Edit Bot dialogs. */
export interface BotCliAgentTemplateAssignmentItem {
  templateId: string
  name: string
  about: string
  harnessId: string
  harnessName: string
  harnessAvailable: boolean
  model: string
  reasoningEffort: string | null
  assignToAllBots: boolean
  mode: CliAgentTemplateBotAssignmentState
  effectiveAssigned: boolean
  assignedViaGlobal: boolean
  hasSystemPromptAddition: boolean
  skillCount: number
  mcpServerCount: number
}

export interface CliAgentTemplateProvenanceSkill {
  id: number
  name: string
  fingerprint: string
}

/**
 * Immutable redacted template provenance stored on `cli_agents.config_json` (`config.template`).
 * Never contains prompt text, skill bodies, or resolved MCP credentials.
 */
export interface CliAgentTemplateProvenance {
  templateId: string
  templateName: string
  revisionId: string
  revision: number
  effectiveConfigHash: string
  harnessId: string
  model: string
  reasoningEffort: string | null
  systemPromptHash: string | null
  systemPromptBytes: number
  skills: CliAgentTemplateProvenanceSkill[]
  mcpServerNames: string[]
}

export interface SaveCliAgentTemplateInput {
  name: string
  about?: string
  harnessId: string
  model: string
  reasoningEffort?: string | null
  systemPromptAddition?: string | null
  skillIds?: number[]
  mcpServerNames?: string[]
  assignToAllBots?: boolean
}

export interface DeleteCliAgentTemplateOptions {
  /** Explicit owner confirmation to disable `assignToAllBots` and clear all assignments before deleting. */
  unassignFirst?: boolean
}

export interface DeleteCliAgentTemplateResult {
  deleted: boolean
  blocked?: boolean
  reason?: string
  assignToAllBots?: boolean
  assignedBots?: CliAgentTemplateEffectiveBotRef[]
  cancelledWatchCount?: number
}

export interface BotCliAgentTemplateOverrideInput {
  templateId: string
  mode: CliAgentTemplateBotAssignmentState
}

export interface CliAgentTemplateReferenceInfo {
  id: string
  name: string
}

export interface CliAgentTemplatesChangedEvent {
  reason: string
  at: number
  templateId?: string
  affectedBotIds?: string[]
}

// eslint-disable-next-line no-control-regex
const TEMPLATE_NAME_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/g

/** Compute UTF-8 byte length without relying on Node `Buffer`. */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
        continue
      }
      bytes += 3
    } else {
      bytes += 3
    }
  }
  return bytes
}

export function normalizeCliAgentTemplateName(raw: string): string {
  return raw
    .replace(TEMPLATE_NAME_CONTROL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function cliAgentTemplateNameKey(raw: string): string {
  return normalizeCliAgentTemplateName(raw).toLowerCase()
}

export function isValidCliAgentTemplateAssignmentState(value: unknown): value is CliAgentTemplateBotAssignmentState {
  return value === 'inherit' || value === 'include' || value === 'exclude'
}

export function isValidCliAgentTemplateOverrideMode(value: unknown): value is CliAgentTemplateBotOverrideMode {
  return value === 'include' || value === 'exclude'
}

/**
 * Compute effective template assignment for a bot using the tri-state override model:
 * `effectiveAssigned = (override === 'include') || (assignToAllBots && override !== 'exclude')`.
 */
export function evaluateEffectiveTemplateAssignment(
  assignToAllBots: boolean,
  overrideMode: CliAgentTemplateBotOverrideMode | CliAgentTemplateBotAssignmentState | null | undefined,
): { effectiveAssigned: boolean; assignedViaGlobal: boolean } {
  if (overrideMode === 'include') {
    return { effectiveAssigned: true, assignedViaGlobal: false }
  }
  if (overrideMode === 'exclude') {
    return { effectiveAssigned: false, assignedViaGlobal: false }
  }
  return {
    effectiveAssigned: Boolean(assignToAllBots),
    assignedViaGlobal: Boolean(assignToAllBots),
  }
}

export function normalizeTemplateSkillIds(raw: readonly unknown[] | null | undefined): number[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<number>()
  const out: number[] = []
  for (const entry of raw) {
    const num = typeof entry === 'number' ? entry : typeof entry === 'string' && /^\d+$/.test(entry.trim()) ? Number(entry.trim()) : NaN
    if (!Number.isInteger(num) || num <= 0 || seen.has(num)) continue
    seen.add(num)
    out.push(num)
  }
  return out
}

export function normalizeTemplateMcpServerNames(raw: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/**
 * Detect Pi-specific `!command` dynamic value syntax in MCP server configs.
 * Rejected for CLI Agent Templates in v1 (Resolved Decision #4).
 */
export function findPiCommandSyntaxInMcpConfig(config: McpServerConfig): string[] {
  const fields: string[] = []
  const checkValue = (label: string, value: unknown) => {
    if (typeof value === 'string' && value.trimStart().startsWith('!')) {
      fields.push(label)
    }
  }
  if (isStdioMcpServerConfig(config) && config.env) {
    for (const [k, v] of Object.entries(config.env)) {
      checkValue(`env.${k}`, v)
    }
  }
  if (isHttpMcpServerConfig(config)) {
    if (config.headers) {
      for (const [k, v] of Object.entries(config.headers)) {
        checkValue(`headers.${k}`, v)
      }
    }
    if (config.oauth?.clientSecret) {
      checkValue('oauth.clientSecret', config.oauth.clientSecret)
    }
  }
  return fields
}

/** Check whether a profile MCP server config is compatible with a CLI Agent Template harness in v1. */
export function checkMcpServerTemplateCompatibility(
  name: string,
  config: McpServerConfig,
  harnessId: string,
): { ok: true } | { ok: false; code: 'mcp_disabled' | 'mcp_oauth_unsupported' | 'mcp_pi_command_unsupported' | 'mcp_transport_unsupported' | 'mcp_harness_unsupported'; reason: string } {
  const agent = findAgentById(harnessId)
  const cap = agent?.templateCapabilities.mcp
  if (!cap?.supported || !cap.strictIsolation) {
    return {
      ok: false,
      code: 'mcp_harness_unsupported',
      reason: cap?.reason ?? `Harness "${harnessId}" does not support strict per-session MCP configuration.`,
    }
  }
  if (config.enabled === false) {
    return {
      ok: false,
      code: 'mcp_disabled',
      reason: `MCP server "${name}" is disabled in Preferences › MCP.`,
    }
  }
  if (isHttpMcpServerConfig(config) && (serverUsesOAuth(config) || Boolean(config.oauth))) {
    return {
      ok: false,
      code: 'mcp_oauth_unsupported',
      reason: `MCP server "${name}" uses OAuth authentication, which is not supported in CLI Agent Templates in v1. Configure an explicit Authorization header or use a stdio MCP server instead.`,
    }
  }
  const piCmdFields = findPiCommandSyntaxInMcpConfig(config)
  if (piCmdFields.length > 0) {
    return {
      ok: false,
      code: 'mcp_pi_command_unsupported',
      reason: `MCP server "${name}" uses Pi-specific "!command" value syntax (${piCmdFields.join(', ')}), which is not supported in CLI Agent Templates in v1. Use static values or \${secret:NAME} placeholders instead.`,
    }
  }
  const transport = isHttpMcpServerConfig(config) ? 'http' : 'stdio'
  if (cap.supportedTransports && !cap.supportedTransports.includes(transport)) {
    return {
      ok: false,
      code: 'mcp_transport_unsupported',
      reason: `MCP server "${name}" uses transport "${transport}", which is not supported by ${agent?.name ?? harnessId}.`,
    }
  }
  return { ok: true }
}

export interface ValidatedCliAgentTemplateInput {
  name: string
  normalizedName: string
  about: string
  harnessId: string
  model: string
  reasoningEffort: string | null
  systemPromptAddition: string | null
  skillIds: number[]
  mcpServerNames: string[]
  assignToAllBots: boolean
}

export interface TemplateFieldErrors {
  name?: string
  about?: string
  harnessId?: string
  model?: string
  reasoningEffort?: string
  systemPromptAddition?: string
  skillIds?: string
  mcpServerNames?: string
}

export function validateCliAgentTemplateInput(
  raw: SaveCliAgentTemplateInput,
): { ok: true; value: ValidatedCliAgentTemplateInput } | { ok: false; error: string; fieldErrors: TemplateFieldErrors } {
  const fieldErrors: TemplateFieldErrors = {}

  const name = typeof raw.name === 'string' ? normalizeCliAgentTemplateName(raw.name) : ''
  if (!name) {
    fieldErrors.name = 'Enter a template name.'
  } else if (name.length > MAX_CLI_AGENT_TEMPLATE_NAME_LENGTH) {
    fieldErrors.name = `Template name must be ${MAX_CLI_AGENT_TEMPLATE_NAME_LENGTH} characters or fewer.`
  }

  const aboutRaw = typeof raw.about === 'string' ? raw.about.trim() : ''
  if (aboutRaw.includes('\0')) {
    fieldErrors.about = 'Guidance text must not contain NUL bytes.'
  } else if (aboutRaw.length > MAX_CLI_AGENT_TEMPLATE_ABOUT_LENGTH) {
    fieldErrors.about = `Guidance must be ${MAX_CLI_AGENT_TEMPLATE_ABOUT_LENGTH} characters or fewer.`
  }

  const harnessId = typeof raw.harnessId === 'string' ? raw.harnessId.trim() : ''
  if (!harnessId) {
    fieldErrors.harnessId = 'Select a CLI harness.'
  } else if (harnessId === CUSTOM_AGENT) {
    fieldErrors.harnessId = 'Custom commands are not supported in CLI Agent Templates.'
  }
  const agent = harnessId && harnessId !== CUSTOM_AGENT ? findAgentById(harnessId) : undefined
  if (harnessId && harnessId !== CUSTOM_AGENT && !agent) {
    fieldErrors.harnessId = `Unknown CLI harness "${harnessId}". Expected one of: ${AGENTS.map((a) => a.id).join(', ')}.`
  }

  let model = typeof raw.model === 'string' ? raw.model.trim() : ''
  const caps = agent?.templateCapabilities ?? null
  const isModelSuffixEffort = caps?.reasoningEffort.mechanism === 'model-suffix'

  if (!model) {
    fieldErrors.model = 'Enter a required model identifier for this template.'
  } else if (/[\0-\x1f\x7f]/.test(model)) {
    fieldErrors.model = 'Model identifier must be a single line without control characters.'
  } else if (!isModelSuffixEffort && model.length > MAX_CLI_AGENT_TEMPLATE_MODEL_LENGTH) {
    fieldErrors.model = `Model identifier must be ${MAX_CLI_AGENT_TEMPLATE_MODEL_LENGTH} characters or fewer.`
  }

  let reasoningEffort: string | null = null
  if (raw.reasoningEffort !== undefined && raw.reasoningEffort !== null && raw.reasoningEffort !== '') {
    if (typeof raw.reasoningEffort !== 'string') {
      fieldErrors.reasoningEffort = 'Reasoning effort must be a string.'
    } else if (!isModelSuffixEffort) {
      const trimmedEffort = raw.reasoningEffort.trim()
      if (trimmedEffort) {
        if (caps && !caps.reasoningEffort.supported) {
          fieldErrors.reasoningEffort =
            caps.reasoningEffort.reason ?? `${agent!.name} does not support reasoning effort configuration.`
        } else if (caps?.reasoningEffort.values && !caps.reasoningEffort.values.includes(trimmedEffort)) {
          fieldErrors.reasoningEffort = `Invalid reasoning effort "${trimmedEffort}" for ${agent!.name}. Expected one of: ${caps.reasoningEffort.values.join(', ')}.`
        } else {
          reasoningEffort = trimmedEffort
        }
      }
    }
  }

  if (isModelSuffixEffort && !fieldErrors.model && !fieldErrors.reasoningEffort) {
    const rawEffort = typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort : ''
    const resolved = resolveOpenCodeModelSelector(model, rawEffort, {
      maxLength: MAX_CLI_AGENT_TEMPLATE_MODEL_LENGTH,
    })
    if (!resolved.ok) {
      fieldErrors[resolved.field] = resolved.error
    } else if (!resolved.value.baseModel) {
      fieldErrors.model = 'Enter a required model identifier for this template.'
    } else {
      model = resolved.value.baseModel
      reasoningEffort = resolved.value.variant
    }
  }

  let systemPromptAddition: string | null = null
  if (raw.systemPromptAddition !== undefined && raw.systemPromptAddition !== null) {
    if (typeof raw.systemPromptAddition !== 'string') {
      fieldErrors.systemPromptAddition = 'System prompt addition must be a string.'
    } else if (raw.systemPromptAddition.includes('\0')) {
      fieldErrors.systemPromptAddition = 'System prompt addition must not contain NUL bytes.'
    } else if (raw.systemPromptAddition.trim().length > 0) {
      const byteLen = utf8ByteLength(raw.systemPromptAddition)
      if (byteLen > MAX_CLI_AGENT_TEMPLATE_SYSTEM_PROMPT_BYTES) {
        fieldErrors.systemPromptAddition = `System prompt addition exceeds the 32 KiB limit (${byteLen.toLocaleString()} / ${MAX_CLI_AGENT_TEMPLATE_SYSTEM_PROMPT_BYTES.toLocaleString()} bytes).`
      } else if (caps && !caps.systemPromptAddition.supported) {
        fieldErrors.systemPromptAddition =
          caps.systemPromptAddition.reason ?? `${agent!.name} does not support native system prompt additions.`
      } else {
        systemPromptAddition = raw.systemPromptAddition
      }
    }
  }

  let skillIds: number[] = []
  if (raw.skillIds !== undefined && raw.skillIds !== null) {
    if (!Array.isArray(raw.skillIds)) {
      fieldErrors.skillIds = 'skillIds must be an array of Skill Library IDs.'
    } else {
      for (const entry of raw.skillIds) {
        if (typeof entry !== 'number' || !Number.isInteger(entry) || entry <= 0) {
          fieldErrors.skillIds = 'Every selected skill ID must be a positive integer.'
          break
        }
      }
      if (!fieldErrors.skillIds) {
        skillIds = normalizeTemplateSkillIds(raw.skillIds)
        if (skillIds.length > 0 && caps && !caps.skills.supported) {
          fieldErrors.skillIds =
            caps.skills.reason ?? `${agent!.name} does not support native per-session managed skills.`
        }
      }
    }
  }

  let mcpServerNames: string[] = []
  if (raw.mcpServerNames !== undefined && raw.mcpServerNames !== null) {
    if (!Array.isArray(raw.mcpServerNames)) {
      fieldErrors.mcpServerNames = 'mcpServerNames must be an array of MCP server names.'
    } else {
      for (const entry of raw.mcpServerNames) {
        if (typeof entry !== 'string') {
          fieldErrors.mcpServerNames = 'Every MCP server name must be a string.'
          break
        }
        const nameErr = validateMcpServerName(entry)
        if (nameErr) {
          fieldErrors.mcpServerNames = `Invalid MCP server name "${entry}": ${nameErr}`
          break
        }
      }
      if (!fieldErrors.mcpServerNames) {
        mcpServerNames = normalizeTemplateMcpServerNames(raw.mcpServerNames)
        if (mcpServerNames.length > 0 && caps && (!caps.mcp.supported || !caps.mcp.strictIsolation)) {
          fieldErrors.mcpServerNames =
            caps.mcp.reason ?? `${agent!.name} does not support strict per-session MCP configuration.`
        }
      }
    }
  }

  const firstError = Object.values(fieldErrors).find((msg): msg is string => Boolean(msg))
  if (firstError) {
    return { ok: false, error: firstError, fieldErrors }
  }

  return {
    ok: true,
    value: {
      name,
      normalizedName: cliAgentTemplateNameKey(name),
      about: aboutRaw,
      harnessId,
      model,
      reasoningEffort,
      systemPromptAddition,
      skillIds,
      mcpServerNames,
      assignToAllBots: Boolean(raw.assignToAllBots),
    },
  }
}

export type ResolveBotTemplateSelectorResult =
  | { ok: true; template: BotAssignedCliAgentTemplateSummary }
  | {
      ok: false
      code: 'no_templates_assigned' | 'template_not_found' | 'template_ambiguous'
      message: string
      candidates?: Array<{ id: string; name: string }>
    }

/**
 * Deterministic bot template selector resolution (FR-2, TR-2):
 * 1. Exact immutable template ID match first.
 * 2. Trimmed case-insensitive unique name match second.
 * Unknown, unassigned, or ambiguous selectors fail cleanly.
 */
export function resolveBotTemplateSelector(
  rawSelector: string,
  assignedTemplates: readonly BotAssignedCliAgentTemplateSummary[],
): ResolveBotTemplateSelectorResult {
  const selector = typeof rawSelector === 'string' ? rawSelector.trim() : ''
  if (assignedTemplates.length === 0) {
    return {
      ok: false,
      code: 'no_templates_assigned',
      message:
        'This bot has no CLI Agent Templates assigned. Ask the owner to create a template in Preferences › CLI Agent Templates and assign it in Edit bot (or enable "Assign to all bots").',
    }
  }
  if (!selector) {
    return {
      ok: false,
      code: 'template_not_found',
      message: 'A template ID or name is required. Call list_cli_agent_templates to see assigned templates.',
    }
  }

  const exactId = assignedTemplates.find((t) => t.id === selector)
  if (exactId) {
    return { ok: true, template: exactId }
  }

  const key = cliAgentTemplateNameKey(selector)
  const nameMatches = assignedTemplates.filter((t) => cliAgentTemplateNameKey(t.name) === key)
  if (nameMatches.length === 1) {
    return { ok: true, template: nameMatches[0]! }
  }
  if (nameMatches.length > 1) {
    return {
      ok: false,
      code: 'template_ambiguous',
      message: `Template selector "${selector}" matched multiple assigned templates. Use an exact template ID instead: ${nameMatches.map((t) => `${t.name} (${t.id})`).join(', ')}.`,
      candidates: nameMatches.map((t) => ({ id: t.id, name: t.name })),
    }
  }

  return {
    ok: false,
    code: 'template_not_found',
    message: `Template "${selector}" is not assigned to this bot (or does not exist). Call list_cli_agent_templates to view your assigned templates.`,
  }
}

/**
 * Canonical JSON payload string used to compute a deterministic SHA-256 `effectiveConfigHash`
 * for an immutable template revision.
 */
export function canonicalTemplateRevisionHashInput(input: {
  harnessId: string
  model: string
  reasoningEffort: string | null
  systemPromptAddition: string | null
  skillIds: readonly number[]
  mcpServerNames: readonly string[]
}): string {
  return JSON.stringify({
    harnessId: input.harnessId,
    model: input.model,
    reasoningEffort: input.reasoningEffort ?? null,
    systemPromptAddition: input.systemPromptAddition ?? null,
    skillIds: [...input.skillIds].sort((a, b) => a - b),
    mcpServerNames: [...input.mcpServerNames].sort((a, b) => a.localeCompare(b)),
  })
}

/** Forbidden template/assignment keys that bots must never supply on `create_bot` or `update_bot`. */
export const BOT_FORBIDDEN_TEMPLATE_MUTATION_KEYS: ReadonlySet<string> = new Set([
  'cliAgentTemplates',
  'cliAgentTemplateIds',
  'cliAgentTemplateOverrides',
  'assignedTemplates',
  'templateIds',
  'templates',
  'assignToAllBots',
])
