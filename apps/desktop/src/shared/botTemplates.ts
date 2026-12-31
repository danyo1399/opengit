/**
 * Shared types, pure validators, normalizers, tri-state assignment helpers,
 * and deterministic template selector resolution for profile-scoped Bot Templates
 * (issue #219).
 *
 * Must stay free of Node, Electron, and DOM APIs.
 */
import {
  BOT_BACKEND_KINDS,
  BOT_RULE_MAX_PER_BOT,
  SUPPORTED_CLI_BOT_HARNESSES,
  isSupportedCliBotHarness,
  isValidBotBackend,
  normalizeSkillNameKey,
  skillContentError,
  skillNameError,
  validateCliBotModel,
  validateCliBotReasoningEffort,
  validateSkillDescription,
  type BotBackendKind,
  type BotCliHarnessId,
} from './bots'
import {
  BOT_FORBIDDEN_TEMPLATE_MUTATION_KEYS,
  utf8ByteLength,
} from './cliAgentTemplates'
import { validateMcpServerName } from './mcp'
import {
  MAX_ROUTINES_PER_BOT,
  normalizeRoutineInstructions,
  normalizeRoutineName,
} from './routines'
import { validReasoningEffort } from './settings'
import type { AiModelRef, AiReasoningEffort } from './types'

export const MAX_BOT_TEMPLATE_NAME_LENGTH = 80
export const MAX_BOT_TEMPLATE_ABOUT_LENGTH = 2_000
/** Maximum UTF-8 byte length for bot/template behavior instructions (32 KiB). */
export const MAX_BOT_INSTRUCTIONS_BYTES = 32 * 1024

/** Per-bot explicit override mode persisted in `bot_template_assignments` (absence = inherit). */
export type BotTemplateBotOverrideMode = 'include' | 'exclude'

/** Tri-state per-bot assignment mode used in owner UI and IPC updates. */
export type BotTemplateBotAssignmentState = 'inherit' | 'include' | 'exclude'

/** Text-only template-authored bot-local skill definition (v1). */
export interface BotTemplateLocalSkill {
  name: string
  description: string
  content: string
}

/** Cron-only template-authored routine definition (v1). */
export interface BotTemplateRoutine {
  name: string
  instructions: string
  schedule: {
    kind: 'cron'
    expression: string
  }
  enabled: boolean
}

/** Read-only provenance metadata stored on bots created from a bot template. */
export interface BotTemplateProvenance {
  templateId: string
  templateName: string
  templateRevision: number
  templateInstantiatedAt: number
  snapshotDigest: string
}

export interface BotTemplateRecord {
  id: string
  name: string
  normalizedName: string
  about: string
  backend: BotBackendKind
  cliHarnessId: BotCliHarnessId | null
  cliModel: string | null
  cliReasoningEffort: string | null
  model: AiModelRef | null
  reasoningEffort: AiReasoningEffort | null
  instructions: string | null
  mcpServers: string[]
  librarySkillIds: number[]
  localSkills: BotTemplateLocalSkill[]
  rules: string[]
  routines: BotTemplateRoutine[]
  assignToAllBots: boolean
  currentRevision: number
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface BotTemplateRevisionRecord {
  id: string
  templateId: string
  revision: number
  name: string
  about: string
  backend: BotBackendKind
  cliHarnessId: BotCliHarnessId | null
  cliModel: string | null
  cliReasoningEffort: string | null
  model: AiModelRef | null
  reasoningEffort: AiReasoningEffort | null
  instructions: string | null
  mcpServers: string[]
  librarySkillIds: number[]
  localSkills: BotTemplateLocalSkill[]
  rules: string[]
  routines: BotTemplateRoutine[]
  snapshotDigest: string
  createdAt: number
}

export interface BotTemplateBotOverride {
  botId: string
  templateId: string
  mode: BotTemplateBotOverrideMode
  createdAt: number
  updatedAt: number
}

export interface BotTemplateEffectiveBotRef {
  id: string
  name: string
  via: 'explicit' | 'global'
}

export interface BotTemplateExcludedBotRef {
  id: string
  name: string
}

/** Owner-facing template list/detail summary shown in Preferences › Bot Templates and owner New bot prefill. */
export interface BotTemplateSummary {
  id: string
  name: string
  about: string
  backend: BotBackendKind
  cliHarnessId: BotCliHarnessId | null
  cliModel: string | null
  cliReasoningEffort: string | null
  model: AiModelRef | null
  reasoningEffort: AiReasoningEffort | null
  instructions: string | null
  instructionsBytes: number
  mcpServers: string[]
  librarySkillIds: number[]
  localSkills: BotTemplateLocalSkill[]
  rules: string[]
  routines: BotTemplateRoutine[]
  assignToAllBots: boolean
  currentRevision: number
  effectiveBotCount: number
  explicitIncludeCount: number
  explicitExcludeCount: number
  effectiveBots: BotTemplateEffectiveBotRef[]
  excludedBots: BotTemplateExcludedBotRef[]
  createdAt: number
  updatedAt: number
}

/**
 * Sanitized bot-facing and Remote-Web-safe summary of one effectively assigned Bot Template.
 * Never exposes template instructions text, rule/skill contents, MCP server configs/secrets,
 * local filesystem paths, or internal override internals.
 */
export interface BotAssignedBotTemplateSummary {
  id: string
  name: string
  about: string
  backend: BotBackendKind
  cliHarnessId: BotCliHarnessId | null
  model: AiModelRef | null
  cliModel: string | null
  reasoningEffort: AiReasoningEffort | null
  cliReasoningEffort: string | null
  hasInstructions: boolean
  librarySkillCount: number
  localSkillCount: number
  ruleCount: number
  routineCount: number
  mcpServerCount: number
}

/** Owner-facing per-bot tri-state bot template assignment item shown in Create/Edit Bot dialogs. */
export interface BotTemplateAssignmentItem {
  templateId: string
  name: string
  about: string
  backend: BotBackendKind
  cliHarnessId: BotCliHarnessId | null
  model: AiModelRef | null
  cliModel: string | null
  reasoningEffort: AiReasoningEffort | null
  cliReasoningEffort: string | null
  assignToAllBots: boolean
  mode: BotTemplateBotAssignmentState
  effectiveAssigned: boolean
  assignedViaGlobal: boolean
  hasInstructions: boolean
  librarySkillCount: number
  localSkillCount: number
  ruleCount: number
  routineCount: number
  mcpServerCount: number
}

export interface SaveBotTemplateInput {
  name: string
  about?: string
  backend: BotBackendKind
  cliHarnessId?: BotCliHarnessId | string | null
  cliModel?: string | null
  cliReasoningEffort?: string | null
  model?: AiModelRef | null
  reasoningEffort?: AiReasoningEffort | string | null
  instructions?: string | null
  mcpServers?: string[]
  librarySkillIds?: number[]
  localSkills?: BotTemplateLocalSkill[]
  rules?: string[]
  routines?: Array<{
    name: string
    instructions: string
    schedule: { kind: string; expression?: string; at?: string }
    enabled?: boolean
  }>
  assignToAllBots?: boolean
}

export interface DeleteBotTemplateOptions {
  /** Explicit owner confirmation to disable `assignToAllBots` and clear all overrides before deleting. */
  unassignFirst?: boolean
}

export interface DeleteBotTemplateResult {
  deleted: boolean
  blocked?: boolean
  reason?: string
  assignToAllBots?: boolean
  assignedBots?: BotTemplateEffectiveBotRef[]
}

export interface BotTemplateOverrideInput {
  templateId: string
  mode: BotTemplateBotAssignmentState
}

export interface BotTemplateReferenceInfo {
  id: string
  name: string
}

export interface BotTemplatesChangedEvent {
  reason: string
  at: number
  templateId?: string
  affectedBotIds?: string[]
}

// eslint-disable-next-line no-control-regex
const BOT_TEMPLATE_NAME_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/g

export function normalizeBotTemplateName(raw: string): string {
  return raw
    .replace(BOT_TEMPLATE_NAME_CONTROL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function botTemplateNameKey(raw: string): string {
  return normalizeBotTemplateName(raw).toLowerCase()
}

export function isValidBotTemplateAssignmentState(value: unknown): value is BotTemplateBotAssignmentState {
  return value === 'inherit' || value === 'include' || value === 'exclude'
}

export function isValidBotTemplateOverrideMode(value: unknown): value is BotTemplateBotOverrideMode {
  return value === 'include' || value === 'exclude'
}

/**
 * Compute effective bot template assignment for a bot using the tri-state override model:
 * `effectiveAssigned = (override === 'include') || (assignToAllBots && override !== 'exclude')`.
 */
export function evaluateEffectiveBotTemplateAssignment(
  assignToAllBots: boolean,
  overrideMode: BotTemplateBotOverrideMode | BotTemplateBotAssignmentState | null | undefined,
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

/** Normalize rule text for duplicate detection (mirrors `botsDb.ts` `normalizeRuleKey`). */
export function normalizeBotTemplateRuleKey(content: string): string {
  return content
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[.!?]+$/g, '')
    .toLowerCase()
}

/** Validate and normalize editable bot/template `instructions` (UTF-8, max 32 KiB, no NUL bytes). */
export function validateBotInstructions(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null }
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Instructions must be a string.' }
  }
  if (raw.includes('\0')) {
    return { ok: false, error: 'Instructions must not contain NUL bytes.' }
  }
  const normalized = raw.replace(/\r\n/g, '\n')
  if (normalized.trim().length === 0) {
    return { ok: true, value: null }
  }
  const bytes = utf8ByteLength(normalized)
  if (bytes > MAX_BOT_INSTRUCTIONS_BYTES) {
    return {
      ok: false,
      error: `Instructions exceed the 32 KiB limit (${bytes.toLocaleString()} / ${MAX_BOT_INSTRUCTIONS_BYTES.toLocaleString()} bytes).`,
    }
  }
  return { ok: true, value: normalized }
}

/** Pure 5-field cron format check usable in shared/renderer code without Node APIs. */
export function validateFiveFieldCronSyntax(
  expression: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof expression !== 'string') {
    return {
      ok: false,
      error: 'Cron expression must be a standard 5-field string (minute hour day-of-month month day-of-week), e.g. "0 9 * * *".',
    }
  }
  const normalized = expression.trim().replace(/\s+/g, ' ')
  if (!normalized) {
    return {
      ok: false,
      error: 'Cron expression cannot be empty. Provide a 5-field cron expression (e.g. "0 9 * * *").',
    }
  }
  if (normalized.startsWith('@')) {
    return {
      ok: false,
      error: `Cron preset "${normalized}" is not supported. Provide a standard 5-field cron expression (minute hour day-of-month month day-of-week), e.g. "0 9 * * *".`,
    }
  }
  const fields = normalized.split(' ')
  if (fields.length !== 5) {
    return {
      ok: false,
      error: `Cron expression "${normalized}" must have exactly 5 fields (minute hour day-of-month month day-of-week); got ${fields.length}.`,
    }
  }
  return { ok: true, value: normalized }
}

export function normalizeBotTemplateLibrarySkillIds(raw: readonly unknown[] | null | undefined): number[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<number>()
  const out: number[] = []
  for (const entry of raw) {
    const num =
      typeof entry === 'number'
        ? entry
        : typeof entry === 'string' && /^\d+$/.test(entry.trim())
          ? Number(entry.trim())
          : NaN
    if (!Number.isInteger(num) || num <= 0 || seen.has(num)) continue
    seen.add(num)
    out.push(num)
  }
  return out
}

export function normalizeBotTemplateMcpServerNames(raw: readonly unknown[] | null | undefined): string[] {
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

export interface ValidatedBotTemplateInput {
  name: string
  normalizedName: string
  about: string
  backend: BotBackendKind
  cliHarnessId: BotCliHarnessId | null
  cliModel: string | null
  cliReasoningEffort: string | null
  model: AiModelRef | null
  reasoningEffort: AiReasoningEffort | null
  instructions: string | null
  mcpServers: string[]
  librarySkillIds: number[]
  localSkills: BotTemplateLocalSkill[]
  rules: string[]
  routines: BotTemplateRoutine[]
  assignToAllBots: boolean
}

export interface BotTemplateFieldErrors {
  name?: string
  about?: string
  backend?: string
  cliHarnessId?: string
  cliModel?: string
  cliReasoningEffort?: string
  model?: string
  reasoningEffort?: string
  instructions?: string
  mcpServers?: string
  librarySkillIds?: string
  localSkills?: string
  rules?: string
  routines?: string
}

export function validateBotTemplateInput(
  raw: SaveBotTemplateInput,
): { ok: true; value: ValidatedBotTemplateInput } | { ok: false; error: string; fieldErrors: BotTemplateFieldErrors } {
  const fieldErrors: BotTemplateFieldErrors = {}

  const name = typeof raw.name === 'string' ? normalizeBotTemplateName(raw.name) : ''
  if (!name) {
    fieldErrors.name = 'Enter a template name.'
  } else if (name.length > MAX_BOT_TEMPLATE_NAME_LENGTH) {
    fieldErrors.name = `Template name must be ${MAX_BOT_TEMPLATE_NAME_LENGTH} characters or fewer.`
  }

  const aboutRaw = typeof raw.about === 'string' ? raw.about.trim() : ''
  if (aboutRaw.includes('\0')) {
    fieldErrors.about = 'Guidance text must not contain NUL bytes.'
  } else if (aboutRaw.length > MAX_BOT_TEMPLATE_ABOUT_LENGTH) {
    fieldErrors.about = `Guidance must be ${MAX_BOT_TEMPLATE_ABOUT_LENGTH} characters or fewer.`
  }

  const rawBackend = raw.backend
  if (!isValidBotBackend(rawBackend)) {
    fieldErrors.backend = `Unsupported bot backend "${String(rawBackend)}". Allowed values: ${BOT_BACKEND_KINDS.join(', ')}.`
  }
  const backend: BotBackendKind = isValidBotBackend(rawBackend) ? rawBackend : 'pi'

  let cliHarnessId: BotCliHarnessId | null = null
  let cliModel: string | null = null
  let cliReasoningEffort: string | null = null
  let model: AiModelRef | null = null
  let reasoningEffort: AiReasoningEffort | null = null

  if (backend === 'pi') {
    if (raw.cliHarnessId !== undefined && raw.cliHarnessId !== null && raw.cliHarnessId !== '') {
      fieldErrors.cliHarnessId = 'CLI harness is only supported when backend is "cli-agent".'
    }
    if (raw.cliModel !== undefined && raw.cliModel !== null && raw.cliModel !== '') {
      fieldErrors.cliModel = 'CLI model is only supported when backend is "cli-agent".'
    }
    if (raw.cliReasoningEffort !== undefined && raw.cliReasoningEffort !== null && raw.cliReasoningEffort !== '') {
      fieldErrors.cliReasoningEffort = 'CLI reasoning effort is only supported when backend is "cli-agent".'
    }
    if (!raw.model || typeof raw.model !== 'object') {
      fieldErrors.model = 'Select a required Pi model (provider and model ID) for this template.'
    } else {
      const provider = typeof raw.model.provider === 'string' ? raw.model.provider.trim() : ''
      const id = typeof raw.model.id === 'string' ? raw.model.id.trim() : ''
      if (!provider || !id) {
        fieldErrors.model = 'Pi model must include both non-empty provider and model ID.'
      } else if (/[\0\r\n]/.test(provider) || /[\0\r\n]/.test(id)) {
        fieldErrors.model = 'Pi model provider and ID must not contain control characters.'
      } else {
        model = { provider, id }
      }
    }
    if (raw.reasoningEffort !== undefined && raw.reasoningEffort !== null && raw.reasoningEffort !== '') {
      const valid = validReasoningEffort(raw.reasoningEffort)
      if (!valid) {
        fieldErrors.reasoningEffort = `Invalid Pi reasoning effort "${String(raw.reasoningEffort)}".`
      } else {
        reasoningEffort = valid
      }
    }
  } else {
    if (raw.model !== undefined && raw.model !== null) {
      fieldErrors.model = 'Pi model is not supported for CLI-agent bot templates; configure cliModel instead.'
    }
    if (raw.reasoningEffort !== undefined && raw.reasoningEffort !== null && raw.reasoningEffort !== '') {
      fieldErrors.reasoningEffort = 'Pi reasoning effort is not supported for CLI-agent bot templates; configure cliReasoningEffort instead.'
    }
    const rawHarness = typeof raw.cliHarnessId === 'string' ? raw.cliHarnessId.trim().toLowerCase() : ''
    if (!rawHarness) {
      fieldErrors.cliHarnessId = `Select a CLI harness. Supported harnesses: ${SUPPORTED_CLI_BOT_HARNESSES.join(', ')}.`
    } else if (!isSupportedCliBotHarness(rawHarness)) {
      fieldErrors.cliHarnessId = `Unsupported CLI harness "${rawHarness}". Supported harnesses: ${SUPPORTED_CLI_BOT_HARNESSES.join(', ')}.`
    } else {
      cliHarnessId = rawHarness
    }
    const cliModelCheck = validateCliBotModel(raw.cliModel)
    if (!cliModelCheck.ok) {
      fieldErrors.cliModel = cliModelCheck.error
    } else if (!cliModelCheck.value) {
      fieldErrors.cliModel = 'Enter a required CLI model identifier for this template.'
    } else {
      cliModel = cliModelCheck.value
    }
    const effortCheck = validateCliBotReasoningEffort(raw.cliReasoningEffort, cliHarnessId ?? 'antigravity')
    if (!effortCheck.ok) {
      fieldErrors.cliReasoningEffort = effortCheck.error
    } else {
      cliReasoningEffort = effortCheck.value
    }
  }

  const instrCheck = validateBotInstructions(raw.instructions)
  let instructions: string | null = null
  if (!instrCheck.ok) {
    fieldErrors.instructions = instrCheck.error
  } else {
    instructions = instrCheck.value
  }

  let mcpServers: string[] = []
  if (raw.mcpServers !== undefined && raw.mcpServers !== null) {
    if (!Array.isArray(raw.mcpServers)) {
      fieldErrors.mcpServers = 'mcpServers must be an array of profile MCP server names.'
    } else {
      for (const entry of raw.mcpServers) {
        if (typeof entry !== 'string') {
          fieldErrors.mcpServers = 'Every MCP server name must be a string.'
          break
        }
        const nameErr = validateMcpServerName(entry)
        if (nameErr) {
          fieldErrors.mcpServers = `Invalid MCP server name "${entry}": ${nameErr}`
          break
        }
      }
      if (!fieldErrors.mcpServers) {
        mcpServers = normalizeBotTemplateMcpServerNames(raw.mcpServers)
        if (backend === 'cli-agent' && mcpServers.length > 0) {
          fieldErrors.mcpServers = 'Per-bot MCP server assignment is only supported for Pi bot templates in v1.'
        }
      }
    }
  }

  let librarySkillIds: number[] = []
  if (raw.librarySkillIds !== undefined && raw.librarySkillIds !== null) {
    if (!Array.isArray(raw.librarySkillIds)) {
      fieldErrors.librarySkillIds = 'librarySkillIds must be an array of managed Skill Library IDs.'
    } else {
      for (const entry of raw.librarySkillIds) {
        if (typeof entry !== 'number' || !Number.isInteger(entry) || entry <= 0) {
          fieldErrors.librarySkillIds = 'Every selected Skill Library skill ID must be a positive integer.'
          break
        }
      }
      if (!fieldErrors.librarySkillIds) {
        librarySkillIds = normalizeBotTemplateLibrarySkillIds(raw.librarySkillIds)
      }
    }
  }

  const localSkills: BotTemplateLocalSkill[] = []
  if (raw.localSkills !== undefined && raw.localSkills !== null) {
    if (!Array.isArray(raw.localSkills)) {
      fieldErrors.localSkills = 'localSkills must be an array of template-authored skills.'
    } else {
      const seenSkillKeys = new Map<string, string>()
      for (let i = 0; i < raw.localSkills.length; i++) {
        const entry = raw.localSkills[i] as unknown as Record<string, unknown> | null
        if (!entry || typeof entry !== 'object') {
          fieldErrors.localSkills = `Local skill #${i + 1} must be an object with name, description, and content.`
          break
        }
        if ('attachments' in entry && entry.attachments !== undefined && (!Array.isArray(entry.attachments) || entry.attachments.length > 0)) {
          fieldErrors.localSkills = `Local skill #${i + 1}: attachments/scripts are not supported on template-local skills in v1. Use managed Skill Library skills instead.`
          break
        }
        if ('scripts' in entry && entry.scripts !== undefined && (!Array.isArray(entry.scripts) || entry.scripts.length > 0)) {
          fieldErrors.localSkills = `Local skill #${i + 1}: attachments/scripts are not supported on template-local skills in v1. Use managed Skill Library skills instead.`
          break
        }
        const rawName = typeof entry.name === 'string' ? entry.name : ''
        const nameErr = skillNameError(rawName)
        if (nameErr) {
          fieldErrors.localSkills = `Local skill #${i + 1}: ${nameErr}`
          break
        }
        const descCheck = validateSkillDescription(entry.description)
        if (!descCheck.ok) {
          fieldErrors.localSkills = `Local skill "${rawName.trim()}": ${descCheck.error}`
          break
        }
        const rawContent = typeof entry.content === 'string' ? entry.content : ''
        if (rawContent.includes('\0')) {
          fieldErrors.localSkills = `Local skill "${rawName.trim()}": skill instructions must not contain NUL bytes.`
          break
        }
        const contentErr = skillContentError(rawContent)
        if (contentErr) {
          fieldErrors.localSkills = `Local skill "${rawName.trim()}": ${contentErr}`
          break
        }
        const trimmedName = rawName.trim()
        const key = normalizeSkillNameKey(trimmedName)
        const existing = seenSkillKeys.get(key)
        if (existing) {
          fieldErrors.localSkills = `Duplicate template-local skill name "${trimmedName}" (conflicts with "${existing}").`
          break
        }
        seenSkillKeys.set(key, trimmedName)
        localSkills.push({
          name: trimmedName,
          description: descCheck.description,
          content: rawContent.replace(/\r\n/g, '\n').trim(),
        })
      }
    }
  }

  const rules: string[] = []
  if (raw.rules !== undefined && raw.rules !== null) {
    if (!Array.isArray(raw.rules)) {
      fieldErrors.rules = 'rules must be an array of rule strings.'
    } else if (raw.rules.length > BOT_RULE_MAX_PER_BOT) {
      fieldErrors.rules = `Templates support at most ${BOT_RULE_MAX_PER_BOT} rules (got ${raw.rules.length}).`
    } else {
      const seenRuleKeys = new Set<string>()
      for (let i = 0; i < raw.rules.length; i++) {
        const entry = raw.rules[i]
        if (typeof entry !== 'string') {
          fieldErrors.rules = `Rule #${i + 1} must be a non-empty string.`
          break
        }
        if (entry.includes('\0')) {
          fieldErrors.rules = `Rule #${i + 1} must not contain NUL bytes.`
          break
        }
        const trimmed = entry.replace(/\r\n/g, '\n').trim()
        if (!trimmed) {
          fieldErrors.rules = `Rule #${i + 1} cannot be empty.`
          break
        }
        const key = normalizeBotTemplateRuleKey(trimmed)
        if (!seenRuleKeys.has(key)) {
          seenRuleKeys.add(key)
          rules.push(trimmed)
        }
      }
      if (!fieldErrors.rules && rules.length > BOT_RULE_MAX_PER_BOT) {
        fieldErrors.rules = `Templates support at most ${BOT_RULE_MAX_PER_BOT} rules.`
      }
    }
  }

  const routines: BotTemplateRoutine[] = []
  if (raw.routines !== undefined && raw.routines !== null) {
    if (!Array.isArray(raw.routines)) {
      fieldErrors.routines = 'routines must be an array of cron routine definitions.'
    } else if (raw.routines.length > MAX_ROUTINES_PER_BOT) {
      fieldErrors.routines = `Templates support at most ${MAX_ROUTINES_PER_BOT} routines (got ${raw.routines.length}).`
    } else {
      for (let i = 0; i < raw.routines.length; i++) {
        const entry = raw.routines[i]
        if (!entry || typeof entry !== 'object') {
          fieldErrors.routines = `Routine #${i + 1} must be an object.`
          break
        }
        const nameRes = normalizeRoutineName(entry.name)
        if (!nameRes.ok) {
          fieldErrors.routines = `Routine #${i + 1}: ${nameRes.error}`
          break
        }
        const instrRes = normalizeRoutineInstructions(entry.instructions)
        if (!instrRes.ok) {
          fieldErrors.routines = `Routine "${nameRes.value}": ${instrRes.error}`
          break
        }
        if (instrRes.value.includes('\0')) {
          fieldErrors.routines = `Routine "${nameRes.value}": instructions must not contain NUL bytes.`
          break
        }
        const sched = entry.schedule
        if (!sched || typeof sched !== 'object') {
          fieldErrors.routines = `Routine "${nameRes.value}": schedule is required.`
          break
        }
        if (sched.kind === 'once') {
          fieldErrors.routines = `Routine "${nameRes.value}": one-off ("once") routines are not supported in bot templates in v1; use a recurring 5-field "cron" schedule instead.`
          break
        }
        if (sched.kind === 'manual') {
          fieldErrors.routines = `Routine "${nameRes.value}": manual ("manual") routines are not supported in bot templates; use a recurring 5-field "cron" schedule instead.`
          break
        }
        if (sched.kind !== 'cron') {
          fieldErrors.routines = `Routine "${nameRes.value}": unsupported schedule kind "${String(sched.kind)}". Bot templates support recurring "cron" schedules only.`
          break
        }
        const cronCheck = validateFiveFieldCronSyntax(sched.expression)
        if (!cronCheck.ok) {
          fieldErrors.routines = `Routine "${nameRes.value}": ${cronCheck.error}`
          break
        }
        if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
          fieldErrors.routines = `Routine "${nameRes.value}": enabled must be a boolean.`
          break
        }
        routines.push({
          name: nameRes.value,
          instructions: instrRes.value,
          schedule: {
            kind: 'cron',
            expression: cronCheck.value,
          },
          enabled: entry.enabled !== false,
        })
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
      normalizedName: botTemplateNameKey(name),
      about: aboutRaw,
      backend,
      cliHarnessId,
      cliModel,
      cliReasoningEffort,
      model,
      reasoningEffort,
      instructions,
      mcpServers,
      librarySkillIds,
      localSkills,
      rules,
      routines,
      assignToAllBots: Boolean(raw.assignToAllBots),
    },
  }
}

export type ResolveBotCreationTemplateSelectorResult =
  | { ok: true; template: BotAssignedBotTemplateSummary }
  | {
      ok: false
      code: 'no_templates_assigned' | 'template_not_found' | 'template_ambiguous'
      message: string
      candidates?: Array<{ id: string; name: string }>
    }

/**
 * Deterministic bot template selector resolution (FR-3, TR-2):
 * 1. Exact immutable template ID match first.
 * 2. Trimmed case-insensitive unique name match second.
 * Unknown, unassigned, or ambiguous selectors fail cleanly with actionable errors.
 */
export function resolveBotCreationTemplateSelector(
  rawSelector: string,
  assignedTemplates: readonly BotAssignedBotTemplateSummary[],
): ResolveBotCreationTemplateSelectorResult {
  const selector = typeof rawSelector === 'string' ? rawSelector.trim() : ''
  if (assignedTemplates.length === 0) {
    return {
      ok: false,
      code: 'no_templates_assigned',
      message:
        'This bot has no Bot Templates assigned. Ask the owner to create a template in Preferences › Bot Templates and assign it in Edit bot (or enable "Assign to all bots").',
    }
  }
  if (!selector) {
    return {
      ok: false,
      code: 'template_not_found',
      message: 'A template ID or name is required. Call list_bot_templates to see your assigned templates.',
    }
  }

  const exactId = assignedTemplates.find((t) => t.id === selector)
  if (exactId) {
    return { ok: true, template: exactId }
  }

  const key = botTemplateNameKey(selector)
  const nameMatches = assignedTemplates.filter((t) => botTemplateNameKey(t.name) === key)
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
    message: `Template "${selector}" is not assigned to this bot (or does not exist). Call list_bot_templates to view your assigned templates.`,
  }
}

/**
 * Canonical JSON string used to compute a deterministic SHA-256 `snapshotDigest`
 * for an immutable bot template revision and created-bot provenance.
 */
export function canonicalBotTemplateDigestInput(input: {
  backend: BotBackendKind
  cliHarnessId: BotCliHarnessId | null
  cliModel: string | null
  cliReasoningEffort: string | null
  model: AiModelRef | null
  reasoningEffort: AiReasoningEffort | null
  instructions: string | null
  mcpServers: readonly string[]
  librarySkillIds: readonly number[]
  localSkills: readonly BotTemplateLocalSkill[]
  rules: readonly string[]
  routines: readonly BotTemplateRoutine[]
}): string {
  return JSON.stringify({
    backend: input.backend,
    cliHarnessId: input.cliHarnessId ?? null,
    cliModel: input.cliModel ?? null,
    cliReasoningEffort: input.cliReasoningEffort ?? null,
    model: input.model ? { provider: input.model.provider, id: input.model.id } : null,
    reasoningEffort: input.reasoningEffort ?? null,
    instructions: input.instructions ?? null,
    mcpServers: [...input.mcpServers].sort((a, b) => a.localeCompare(b)),
    librarySkillIds: [...input.librarySkillIds].sort((a, b) => a - b),
    localSkills: [...input.localSkills]
      .map((s) => ({ name: s.name, description: s.description, content: s.content }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    rules: [...input.rules],
    routines: input.routines.map((r) => ({
      name: r.name,
      instructions: r.instructions,
      schedule: { kind: 'cron' as const, expression: r.schedule.expression },
      enabled: Boolean(r.enabled),
    })),
  })
}

/** Forbidden raw config / override / assignment / provenance keys rejected on bot-origin `create_bot`. */
export const BOT_CREATE_FORBIDDEN_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  ...BOT_FORBIDDEN_TEMPLATE_MUTATION_KEYS,
  'backend',
  'harnessId',
  'cliHarnessId',
  'model',
  'cliModel',
  'reasoningEffort',
  'cliReasoningEffort',
  'mcpServers',
  'instructions',
  'skills',
  'librarySkillIds',
  'localSkills',
  'rules',
  'routines',
  'botTemplates',
  'botTemplateIds',
  'botTemplateOverrides',
  'templateId',
  'templateName',
  'templateRevision',
  'templateInstantiatedAt',
  'templateSnapshotDigest',
  'templateProvenance',
  'provenance',
])

/** Forbidden bot template assignment & provenance keys rejected on bot-origin `update_bot`. */
export const BOT_UPDATE_FORBIDDEN_TEMPLATE_KEYS: ReadonlySet<string> = new Set([
  ...BOT_FORBIDDEN_TEMPLATE_MUTATION_KEYS,
  'botTemplates',
  'botTemplateIds',
  'botTemplateOverrides',
  'template',
  'templateId',
  'templateName',
  'templateRevision',
  'templateInstantiatedAt',
  'templateSnapshotDigest',
  'templateProvenance',
  'provenance',
])
