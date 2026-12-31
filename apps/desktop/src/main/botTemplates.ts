/**
 * Profile-scoped Bot Templates service (issue #219).
 *
 * Owner-only CRUD, validation against Skill Library / MCP / cron schedules,
 * tri-state per-bot assignment overrides (`inherit` | `include` | `exclude`)
 * with profile-wide `assignToAllBots`, hard-blocked deletion with explicit
 * `unassignFirst`, Skill Library & MCP delete-impact queries, and sanitized
 * bot-facing discovery summaries.
 */
import { normalizeSkillNameKey } from '../shared/bots'
import {
  evaluateEffectiveBotTemplateAssignment,
  isValidBotTemplateAssignmentState,
  validateBotTemplateInput,
  type BotAssignedBotTemplateSummary,
  type BotTemplateAssignmentItem,
  type BotTemplateEffectiveBotRef,
  type BotTemplateExcludedBotRef,
  type BotTemplateOverrideInput,
  type BotTemplateRecord,
  type BotTemplateReferenceInfo,
  type BotTemplateRevisionRecord,
  type BotTemplateSummary,
  type DeleteBotTemplateOptions,
  type DeleteBotTemplateResult,
  type SaveBotTemplateInput,
} from '../shared/botTemplates'
import type { BotTemplatesApi, BotTemplateCronPreviewResult } from '../shared/api'
import { utf8ByteLength } from '../shared/cliAgentTemplates'
import type { McpServerRecord } from '../shared/mcp'
import { safeRoutineTimezone } from '../shared/routines'
import { recordActivity } from './activity'
import type { BotsDb } from './botsDb'
import type { EventPublisher } from './events'
import { validateCronExpression } from './routineSchedule'

export interface CreateBotTemplatesServiceOptions {
  getDb: () => BotsDb | null
  isDegraded?: () => boolean
  listMcpServers?: () => Promise<{ servers: McpServerRecord[] }>
  getTimezone: () => string
  eventBus?: EventPublisher
  onBotAssignmentsChanged?: () => void
  now?: () => number
}

export interface BotTemplatesMutationOptions {
  /** Skip recording the owner `application`/`User:` activity entry when invoked by an audited admin bot tool. */
  skipActivityLog?: boolean
}

export interface BotTemplatesService {
  readonly api: BotTemplatesApi
  createTemplate(input: SaveBotTemplateInput, opts?: BotTemplatesMutationOptions): Promise<BotTemplateSummary>
  updateTemplate(id: string, input: SaveBotTemplateInput, opts?: BotTemplatesMutationOptions): Promise<BotTemplateSummary>
  setAssignToAllBots(id: string, assignToAllBots: boolean, opts?: BotTemplatesMutationOptions): Promise<BotTemplateSummary>
  deleteTemplate(
    id: string,
    deleteOptions?: DeleteBotTemplateOptions,
    opts?: BotTemplatesMutationOptions,
  ): Promise<DeleteBotTemplateResult>
  setBotOverrides(
    botId: string,
    overrides: BotTemplateOverrideInput[],
    opts?: BotTemplatesMutationOptions,
  ): Promise<BotTemplateAssignmentItem[]>
  /** Return sanitized summaries of templates currently effectively assigned to `botId`. Throws if DB is degraded/unavailable. */
  listEffectiveTemplatesForBotSync(botId: string): BotAssignedBotTemplateSummary[]
  /** Return full active template records currently effectively assigned to `botId`. Throws if DB is degraded/unavailable. */
  listEffectiveTemplateRecordsForBot(botId: string): BotTemplateRecord[]
  getTemplateRecord(id: string, options?: { includeDeleted?: boolean }): BotTemplateRecord | null
  getTemplateRevision(templateId: string, revision: number): BotTemplateRevisionRecord | null
  findTemplatesUsingLibrarySkill(skillId: number): BotTemplateReferenceInfo[]
  findTemplatesUsingMcpServer(serverName: string): BotTemplateReferenceInfo[]
  onBotCreated(botId: string): void
  onBotDeleted(botId: string): void
}

export function toBotAssignedSummary(record: BotTemplateRecord): BotAssignedBotTemplateSummary {
  return {
    id: record.id,
    name: record.name,
    about: record.about,
    backend: record.backend,
    cliHarnessId: record.cliHarnessId,
    model: record.model ? { provider: record.model.provider, id: record.model.id } : null,
    cliModel: record.cliModel,
    reasoningEffort: record.reasoningEffort,
    cliReasoningEffort: record.cliReasoningEffort,
    hasInstructions: Boolean(record.instructions && record.instructions.trim()),
    librarySkillCount: record.librarySkillIds.length,
    localSkillCount: record.localSkills.length,
    ruleCount: record.rules.length,
    routineCount: record.routines.length,
    mcpServerCount: record.mcpServers.length,
  }
}

export function createBotTemplatesService(options: CreateBotTemplatesServiceOptions): BotTemplatesService {
  const now = options.now ?? (() => Date.now())

  function requireDb(): BotsDb {
    if (options.isDegraded?.()) {
      throw new Error('Bots database is unavailable (degraded mode, writes disabled).')
    }
    const db = options.getDb()
    if (!db) {
      throw new Error('Bots database is unavailable.')
    }
    return db
  }

  function tryDb(): BotsDb | null {
    if (options.isDegraded?.()) return null
    return options.getDb()
  }

  function publishChanged(reason: string, templateId?: string, affectedBotIds?: string[]): void {
    options.eventBus?.publish('botTemplates.changed', {
      reason,
      at: now(),
      ...(templateId ? { templateId } : {}),
      ...(affectedBotIds ? { affectedBotIds } : {}),
    })
  }

  function buildTemplateSummary(
    db: BotsDb,
    record: BotTemplateRecord,
    allBots?: ReadonlyArray<{ id: string; name: string }>,
    overridesForTemplate?: ReturnType<BotsDb['botTemplates']['listOverridesForTemplate']>,
  ): BotTemplateSummary {
    const bots = allBots ?? db.listBots().map((b) => ({ id: b.id, name: b.name }))
    const overrides = overridesForTemplate ?? db.botTemplates.listOverridesForTemplate(record.id)
    const overrideByBotId = new Map(overrides.map((o) => [o.botId, o.mode]))

    const effectiveBots: BotTemplateEffectiveBotRef[] = []
    const excludedBots: BotTemplateExcludedBotRef[] = []
    let explicitIncludeCount = 0
    let explicitExcludeCount = 0

    for (const bot of bots) {
      const mode = overrideByBotId.get(bot.id) ?? 'inherit'
      if (mode === 'include') explicitIncludeCount++
      if (mode === 'exclude') {
        explicitExcludeCount++
        excludedBots.push({ id: bot.id, name: bot.name })
      }
      const { effectiveAssigned, assignedViaGlobal } = evaluateEffectiveBotTemplateAssignment(
        record.assignToAllBots,
        mode,
      )
      if (effectiveAssigned) {
        effectiveBots.push({
          id: bot.id,
          name: bot.name,
          via: assignedViaGlobal ? 'global' : 'explicit',
        })
      }
    }

    return {
      id: record.id,
      name: record.name,
      about: record.about,
      backend: record.backend,
      cliHarnessId: record.cliHarnessId,
      cliModel: record.cliModel,
      cliReasoningEffort: record.cliReasoningEffort,
      model: record.model ? { provider: record.model.provider, id: record.model.id } : null,
      reasoningEffort: record.reasoningEffort,
      instructions: record.instructions,
      instructionsBytes: record.instructions ? utf8ByteLength(record.instructions) : 0,
      mcpServers: [...record.mcpServers],
      librarySkillIds: [...record.librarySkillIds],
      localSkills: record.localSkills.map((s) => ({ ...s })),
      rules: [...record.rules],
      routines: record.routines.map((r) => ({
        name: r.name,
        instructions: r.instructions,
        schedule: { kind: 'cron', expression: r.schedule.expression },
        enabled: r.enabled,
      })),
      assignToAllBots: record.assignToAllBots,
      currentRevision: record.currentRevision,
      effectiveBotCount: effectiveBots.length,
      explicitIncludeCount,
      explicitExcludeCount,
      effectiveBots,
      excludedBots,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }
  }

  async function validateReferencesOnSave(
    db: BotsDb,
    input: SaveBotTemplateInput,
  ): Promise<ReturnType<typeof validateBotTemplateInput>> {
    const base = validateBotTemplateInput(input)
    if (!base.ok) return base

    const validated = base.value
    const timezone = safeRoutineTimezone(options.getTimezone())
    const nowMs = now()

    // 1. Validate cron schedules with full IANA timezone / DST parser.
    for (const routine of validated.routines) {
      const cronRes = validateCronExpression(routine.schedule.expression, timezone, nowMs)
      if (!cronRes.ok) {
        return {
          ok: false,
          error: `Routine "${routine.name}": ${cronRes.error}`,
          fieldErrors: { routines: `Routine "${routine.name}": ${cronRes.error}` },
        }
      }
      routine.schedule.expression = cronRes.normalized
    }

    // 2. Validate managed Skill Library references & skill-name collisions.
    const selectedLibByKey = new Map<string, string>()
    for (const skillId of validated.librarySkillIds) {
      const skill = db.skillLibrary.getProfileSkill(skillId)
      if (!skill) {
        const msg = `Selected Skill Library skill #${skillId} does not exist.`
        return { ok: false, error: msg, fieldErrors: { librarySkillIds: msg } }
      }
      const key = skill.nameKey || normalizeSkillNameKey(skill.name)
      const existing = selectedLibByKey.get(key)
      if (existing) {
        const msg = `Selected Skill Library skills "${existing}" and "${skill.name}" collide on normalized name "${key}".`
        return { ok: false, error: msg, fieldErrors: { librarySkillIds: msg } }
      }
      selectedLibByKey.set(key, skill.name)
    }

    const globalLibByKey = new Map<string, string>()
    for (const skill of db.skillLibrary.listProfileSkills()) {
      if (!skill.includeInAllBots) continue
      const key = skill.nameKey || normalizeSkillNameKey(skill.name)
      if (key && !globalLibByKey.has(key)) {
        globalLibByKey.set(key, skill.name)
      }
    }

    for (const local of validated.localSkills) {
      const key = normalizeSkillNameKey(local.name)
      const selectedConflict = selectedLibByKey.get(key)
      if (selectedConflict) {
        const msg = `Template-local skill "${local.name}" collides with selected Skill Library skill "${selectedConflict}".`
        return { ok: false, error: msg, fieldErrors: { localSkills: msg } }
      }
      const globalConflict = globalLibByKey.get(key)
      if (globalConflict) {
        const msg = `Template-local skill "${local.name}" collides with profile "Include in all bots" Skill Library skill "${globalConflict}".`
        return { ok: false, error: msg, fieldErrors: { localSkills: msg } }
      }
    }

    // 3. Validate MCP server selections for Pi templates (existence + enabled).
    if (validated.backend === 'pi' && validated.mcpServers.length > 0 && options.listMcpServers) {
      const listed = await options.listMcpServers()
      const byName = new Map(listed.servers.map((s) => [s.name, s]))
      for (const serverName of validated.mcpServers) {
        const server = byName.get(serverName)
        if (!server) {
          const msg = `MCP server "${serverName}" does not exist in Preferences › MCP.`
          return { ok: false, error: msg, fieldErrors: { mcpServers: msg } }
        }
        if (server.enabled === false) {
          const msg = `MCP server "${serverName}" is disabled in Preferences › MCP.`
          return { ok: false, error: msg, fieldErrors: { mcpServers: msg } }
        }
      }
    }

    return base
  }

  function listEffectiveTemplateRecordsForBot(botId: string): BotTemplateRecord[] {
    const db = requireDb()
    const templates = db.botTemplates.listActiveTemplates()
    if (templates.length === 0) return []
    const overrides = db.botTemplates.listOverridesForBot(botId)
    const modeByTemplateId = new Map(overrides.map((o) => [o.templateId, o.mode]))
    return templates.filter((tpl) => {
      const mode = modeByTemplateId.get(tpl.id) ?? 'inherit'
      return evaluateEffectiveBotTemplateAssignment(tpl.assignToAllBots, mode).effectiveAssigned
    })
  }

  function listEffectiveTemplatesForBotSync(botId: string): BotAssignedBotTemplateSummary[] {
    return listEffectiveTemplateRecordsForBot(botId).map(toBotAssignedSummary)
  }

  function findTemplatesUsingLibrarySkill(skillId: number): BotTemplateReferenceInfo[] {
    const db = tryDb()
    if (!db) return []
    return db.botTemplates
      .listActiveTemplates()
      .filter((tpl) => tpl.librarySkillIds.includes(skillId))
      .map((tpl) => ({ id: tpl.id, name: tpl.name }))
  }

  function findTemplatesUsingMcpServer(serverName: string): BotTemplateReferenceInfo[] {
    const db = tryDb()
    if (!db) return []
    const trimmed = serverName.trim()
    if (!trimmed) return []
    return db.botTemplates
      .listActiveTemplates()
      .filter((tpl) => tpl.mcpServers.includes(trimmed))
      .map((tpl) => ({ id: tpl.id, name: tpl.name }))
  }

  async function createTemplateInternal(
    input: SaveBotTemplateInput,
    opts?: BotTemplatesMutationOptions,
  ): Promise<BotTemplateSummary> {
    const db = requireDb()
    const startedAt = now()
    const check = await validateReferencesOnSave(db, input)
    if (!check.ok) {
      throw new Error(check.error)
    }
    const { template } = db.botTemplates.createTemplate(check.value, { now: startedAt })
    const summary = buildTemplateSummary(db, template)
    if (!opts?.skipActivityLog) {
      recordActivity({
        scope: 'application',
        repoPath: null,
        at: startedAt,
        label: 'Bot Templates: Create template',
        detail: `Created bot template "${template.name}" (${template.id}, backend: ${template.backend}${template.assignToAllBots ? ', assignToAllBots: true' : ''})`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
    }
    publishChanged('created', template.id)
    if (template.assignToAllBots) {
      options.onBotAssignmentsChanged?.()
    }
    return summary
  }

  async function updateTemplateInternal(
    id: string,
    input: SaveBotTemplateInput,
    opts?: BotTemplatesMutationOptions,
  ): Promise<BotTemplateSummary> {
    const db = requireDb()
    const startedAt = now()
    const trimmed = typeof id === 'string' ? id.trim() : ''
    if (!trimmed) throw new Error('Template ID is required.')
    const existing = db.botTemplates.getTemplate(trimmed)
    if (!existing) throw new Error(`Bot template "${trimmed}" was not found.`)

    const check = await validateReferencesOnSave(db, input)
    if (!check.ok) {
      throw new Error(check.error)
    }
    const result = db.botTemplates.updateTemplate(trimmed, check.value, { now: startedAt })
    if (!result) throw new Error(`Bot template "${trimmed}" was not found.`)

    const summary = buildTemplateSummary(db, result.template)
    if (!opts?.skipActivityLog) {
      recordActivity({
        scope: 'application',
        repoPath: null,
        at: startedAt,
        label: 'Bot Templates: Update template',
        detail: `Updated bot template "${result.template.name}" (${result.template.id}, rev ${result.template.currentRevision})`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
    }
    publishChanged('updated', result.template.id)
    options.onBotAssignmentsChanged?.()
    return summary
  }

  async function setAssignToAllBotsInternal(
    id: string,
    assignToAllBots: boolean,
    opts?: BotTemplatesMutationOptions,
  ): Promise<BotTemplateSummary> {
    const db = requireDb()
    const startedAt = now()
    const trimmed = typeof id === 'string' ? id.trim() : ''
    if (!trimmed) throw new Error('Template ID is required.')
    if (typeof assignToAllBots !== 'boolean') {
      throw new Error('assignToAllBots must be a boolean.')
    }
    const existing = db.botTemplates.getTemplate(trimmed)
    if (!existing) throw new Error(`Bot template "${trimmed}" was not found.`)

    const updated = db.botTemplates.setAssignToAllBots(trimmed, assignToAllBots, { now: startedAt })
    if (!updated) throw new Error(`Bot template "${trimmed}" was not found.`)

    const summary = buildTemplateSummary(db, updated)
    if (!opts?.skipActivityLog) {
      recordActivity({
        scope: 'application',
        repoPath: null,
        at: startedAt,
        label: assignToAllBots ? 'Bot Templates: Assign to all bots' : 'Bot Templates: Unassign from all bots',
        detail: `${assignToAllBots ? 'Enabled' : 'Disabled'} "Assign to all bots" for "${updated.name}" (${updated.id})`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
    }
    publishChanged('assign-all-updated', updated.id)
    options.onBotAssignmentsChanged?.()
    return summary
  }

  async function deleteTemplateInternal(
    id: string,
    deleteOptions?: DeleteBotTemplateOptions,
    opts?: BotTemplatesMutationOptions,
  ): Promise<DeleteBotTemplateResult> {
    const db = requireDb()
    const startedAt = now()
    const trimmed = typeof id === 'string' ? id.trim() : ''
    if (!trimmed) return { deleted: false }
    const existing = db.botTemplates.getTemplate(trimmed)
    if (!existing) return { deleted: false }

    const summary = buildTemplateSummary(db, existing)
    const hasExplicitIncludes = summary.explicitIncludeCount > 0
    const blocked = existing.assignToAllBots || hasExplicitIncludes || summary.effectiveBotCount > 0
    if (blocked && !deleteOptions?.unassignFirst) {
      const parts: string[] = []
      if (existing.assignToAllBots) {
        parts.push('"Assign to all bots" is enabled')
      }
      if (summary.effectiveBots.length > 0) {
        parts.push(
          `assigned to ${summary.effectiveBots.length} ${summary.effectiveBots.length === 1 ? 'bot' : 'bots'} (${summary.effectiveBots.map((b) => b.name).join(', ')})`,
        )
      } else if (hasExplicitIncludes) {
        parts.push(`has ${summary.explicitIncludeCount} explicit bot assignment(s)`)
      }
      return {
        deleted: false,
        blocked: true,
        reason: `Cannot delete bot template "${existing.name}" because ${parts.join(' and ')}. Disable "Assign to all bots" and remove assignments first, or confirm unassign-and-delete.`,
        assignToAllBots: existing.assignToAllBots,
        assignedBots: summary.effectiveBots,
      }
    }

    const res = db.botTemplates.softDeleteTemplate(trimmed, { now: startedAt })
    if (!res.deleted) return { deleted: false }

    if (!opts?.skipActivityLog) {
      recordActivity({
        scope: 'application',
        repoPath: null,
        at: startedAt,
        label: 'Bot Templates: Delete template',
        detail: `Deleted bot template "${existing.name}" (${existing.id})${deleteOptions?.unassignFirst ? ' after unassigning bots' : ''}`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
    }
    publishChanged('deleted', existing.id, summary.effectiveBots.map((b) => b.id))
    options.onBotAssignmentsChanged?.()
    return { deleted: true }
  }

  async function setBotOverridesInternal(
    botId: string,
    overrides: BotTemplateOverrideInput[],
    opts?: BotTemplatesMutationOptions,
  ): Promise<BotTemplateAssignmentItem[]> {
    const db = requireDb()
    const startedAt = now()
    const trimmedBotId = typeof botId === 'string' ? botId.trim() : ''
    if (!trimmedBotId) throw new Error('Bot ID is required.')
    const bot = db.getBot(trimmedBotId)
    if (!bot) throw new Error(`Bot "${trimmedBotId}" was not found.`)
    if (!Array.isArray(overrides)) throw new Error('overrides must be an array.')

    const normalized: BotTemplateOverrideInput[] = []
    const seen = new Set<string>()
    for (const entry of overrides) {
      if (!entry || typeof entry !== 'object') {
        throw new Error('Every override entry must be an object with templateId and mode.')
      }
      const tplId = typeof entry.templateId === 'string' ? entry.templateId.trim() : ''
      if (!tplId) throw new Error('Every override entry must include a non-empty templateId.')
      if (!isValidBotTemplateAssignmentState(entry.mode)) {
        throw new Error(`Invalid template assignment mode "${String(entry.mode)}". Expected "inherit", "include", or "exclude".`)
      }
      const tpl = db.botTemplates.getTemplate(tplId)
      if (!tpl) {
        throw new Error(`Bot template "${tplId}" does not exist.`)
      }
      if (!seen.has(tplId)) {
        seen.add(tplId)
        normalized.push({ templateId: tplId, mode: entry.mode })
      }
    }

    db.botTemplates.setBotOverrides(trimmedBotId, normalized, { now: startedAt })
    if (!opts?.skipActivityLog) {
      recordActivity({
        scope: 'bot',
        botId: trimmedBotId,
        repoPath: null,
        at: startedAt,
        label: 'User: Update bot template assignments',
        detail: `Updated ${normalized.length} bot template override(s) for ${bot.name}`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
    }
    publishChanged('bot-overrides-updated', undefined, [trimmedBotId])
    options.onBotAssignmentsChanged?.()
    return api.listBotAssignments(trimmedBotId)
  }

  const api: BotTemplatesApi = {
    async list(): Promise<BotTemplateSummary[]> {
      const db = requireDb()
      const templates = db.botTemplates.listActiveTemplates()
      const allBots = db.listBots().map((b) => ({ id: b.id, name: b.name }))
      const allOverrides = db.botTemplates.listAllOverrides()
      const overridesByTpl = new Map<string, typeof allOverrides>()
      for (const ov of allOverrides) {
        let bucket = overridesByTpl.get(ov.templateId)
        if (!bucket) {
          bucket = []
          overridesByTpl.set(ov.templateId, bucket)
        }
        bucket.push(ov)
      }
      return templates.map((tpl) => buildTemplateSummary(db, tpl, allBots, overridesByTpl.get(tpl.id) ?? []))
    },

    async get(id: string): Promise<BotTemplateSummary | null> {
      const db = requireDb()
      const trimmed = typeof id === 'string' ? id.trim() : ''
      if (!trimmed) return null
      const tpl = db.botTemplates.getTemplate(trimmed)
      if (!tpl) return null
      return buildTemplateSummary(db, tpl)
    },

    async create(input: SaveBotTemplateInput): Promise<BotTemplateSummary> {
      return createTemplateInternal(input)
    },

    async update(id: string, input: SaveBotTemplateInput): Promise<BotTemplateSummary> {
      return updateTemplateInternal(id, input)
    },

    async setAssignToAllBots(id: string, assignToAllBots: boolean): Promise<BotTemplateSummary> {
      return setAssignToAllBotsInternal(id, assignToAllBots)
    },

    async delete(id: string, deleteOptions?: DeleteBotTemplateOptions): Promise<DeleteBotTemplateResult> {
      return deleteTemplateInternal(id, deleteOptions)
    },

    async listBotAssignments(botId?: string | null): Promise<BotTemplateAssignmentItem[]> {
      const db = requireDb()
      const templates = db.botTemplates.listActiveTemplates()
      const trimmedBotId = typeof botId === 'string' && botId.trim() ? botId.trim() : null
      const overrides = trimmedBotId ? db.botTemplates.listOverridesForBot(trimmedBotId) : []
      const modeByTpl = new Map(overrides.map((o) => [o.templateId, o.mode]))

      return templates.map((tpl) => {
        const mode = modeByTpl.get(tpl.id) ?? 'inherit'
        const { effectiveAssigned, assignedViaGlobal } = evaluateEffectiveBotTemplateAssignment(
          tpl.assignToAllBots,
          mode,
        )
        return {
          templateId: tpl.id,
          name: tpl.name,
          about: tpl.about,
          backend: tpl.backend,
          cliHarnessId: tpl.cliHarnessId,
          model: tpl.model ? { provider: tpl.model.provider, id: tpl.model.id } : null,
          cliModel: tpl.cliModel,
          reasoningEffort: tpl.reasoningEffort,
          cliReasoningEffort: tpl.cliReasoningEffort,
          assignToAllBots: tpl.assignToAllBots,
          mode,
          effectiveAssigned,
          assignedViaGlobal,
          hasInstructions: Boolean(tpl.instructions && tpl.instructions.trim()),
          librarySkillCount: tpl.librarySkillIds.length,
          localSkillCount: tpl.localSkills.length,
          ruleCount: tpl.rules.length,
          routineCount: tpl.routines.length,
          mcpServerCount: tpl.mcpServers.length,
        }
      })
    },

    async setBotOverrides(
      botId: string,
      overrides: BotTemplateOverrideInput[],
    ): Promise<BotTemplateAssignmentItem[]> {
      return setBotOverridesInternal(botId, overrides)
    },

    async getMcpServerImpact(serverName: string): Promise<BotTemplateReferenceInfo[]> {
      return findTemplatesUsingMcpServer(serverName)
    },

    async getSkillImpact(skillId: number): Promise<BotTemplateReferenceInfo[]> {
      return findTemplatesUsingLibrarySkill(skillId)
    },

    async previewCron(expression: string): Promise<BotTemplateCronPreviewResult> {
      const timezone = safeRoutineTimezone(options.getTimezone())
      const res = validateCronExpression(expression, timezone, now())
      if (!res.ok) {
        return { ok: false, error: res.error }
      }
      return {
        ok: true,
        humanSchedule: res.humanSchedule,
        timezone,
        nextRuns: res.previewRuns,
      }
    },
  }

  return {
    api,
    createTemplate: createTemplateInternal,
    updateTemplate: updateTemplateInternal,
    setAssignToAllBots: setAssignToAllBotsInternal,
    deleteTemplate: deleteTemplateInternal,
    setBotOverrides: setBotOverridesInternal,
    listEffectiveTemplatesForBotSync,
    listEffectiveTemplateRecordsForBot,
    getTemplateRecord: (id, opts) => tryDb()?.botTemplates.getTemplate(id, opts) ?? null,
    getTemplateRevision: (templateId, revision) => tryDb()?.botTemplates.getTemplateRevision(templateId, revision) ?? null,
    findTemplatesUsingLibrarySkill,
    findTemplatesUsingMcpServer,
    onBotCreated: (botId) => {
      try {
        const db = tryDb()
        if (!db) return
        const hasGlobal = db.botTemplates.listActiveTemplates().some((tpl) => tpl.assignToAllBots)
        if (hasGlobal) {
          publishChanged('bot-created', undefined, [botId])
        }
      } catch {
        // Best-effort notification.
      }
    },
    onBotDeleted: (botId) => {
      try {
        const db = tryDb()
        if (!db) return
        const removed = db.botTemplates.deleteOverridesForBot(botId)
        const hasActiveTemplates = removed > 0 || db.botTemplates.listActiveTemplates().length > 0
        if (hasActiveTemplates) {
          publishChanged('bot-deleted', undefined, [botId])
        }
      } catch {
        // Best-effort cleanup; FK cascade handles DB deletes.
      }
    },
  }
}
