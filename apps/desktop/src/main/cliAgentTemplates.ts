/**
 * Profile-scoped CLI Agent Templates service backed by `opengit.sqlite` (v14).
 *
 * Manages:
 * - Owner-only CRUD for `cli_agent_templates` and immutable `cli_agent_template_revisions`
 * - Profile-wide `assignToAllBots` toggle + per-bot tri-state overrides (`include` | `exclude`; absence = `inherit`)
 * - Effective bot template resolution, sanitized summaries, and revocation detection
 * - Delete-blocker checks and Skill Library / MCP server reference impact lookups
 * - Fail-closed behavior when `opengit.sqlite` (or `bots.sqlite` for skill-bearing templates) is degraded
 * - `onBotDeleted(botId)` cleanup hook (no cross-DB foreign keys)
 */
import { createHash } from 'node:crypto'
import { findAgentById } from '../shared/agents'
import type { CliAgentTemplatesApi } from '../shared/api'
import {
  canonicalTemplateRevisionHashInput,
  checkMcpServerTemplateCompatibility,
  evaluateEffectiveTemplateAssignment,
  isValidCliAgentTemplateAssignmentState,
  isValidCliAgentTemplateOverrideMode,
  normalizeTemplateMcpServerNames,
  normalizeTemplateSkillIds,
  utf8ByteLength,
  validateCliAgentTemplateInput,
  type BotAssignedCliAgentTemplateSummary,
  type BotCliAgentTemplateAssignmentItem,
  type BotCliAgentTemplateOverrideInput,
  type CliAgentTemplateBotAssignmentState,
  type CliAgentTemplateBotOverrideMode,
  type CliAgentTemplateEffectiveBotRef,
  type CliAgentTemplateExcludedBotRef,
  type CliAgentTemplateRecord,
  type CliAgentTemplateReferenceInfo,
  type CliAgentTemplateRevisionRecord,
  type CliAgentTemplateSummary,
  type DeleteCliAgentTemplateOptions,
  type DeleteCliAgentTemplateResult,
  type SaveCliAgentTemplateInput,
} from '../shared/cliAgentTemplates'
import type { McpListResult } from '../shared/mcp'
import type { AgentInfo } from '../shared/types'
import { generateUuidV7 } from '../shared/uuid'
import type { SharedOpengitDb } from './db/opengitDb'
import { withTransaction, type SqliteDatabase } from './db/sqlite'
import type { EventPublisher } from './events'
import { logger } from './log'

const log = logger('cli-agent-templates')

export interface TemplateBotRef {
  id: string
  name: string
}

export interface TemplateAssignmentRevocation {
  botId: string
  templateId: string
}

export interface CliAgentTemplatesServiceOptions {
  sharedDb: SharedOpengitDb
  /** List all existing bots (top-level + sub-bots) in the active profile. */
  listBots: () => TemplateBotRef[]
  /** Probe installed CLI harnesses. */
  listAvailableAgents: () => Promise<AgentInfo[]>
  /** Optional managed Skill Library existence check (returns `null` if missing; throws if `bots.sqlite` degraded). */
  getManagedLibrarySkill?: (skillId: number) => { id: number; name: string } | null
  /** Whether `bots.sqlite` is currently degraded (fail-closed for templates with skills). */
  isBotsDbDegraded?: () => boolean
  /** Optional profile MCP service list for validating OAuth / `!command` / server compatibility on save. */
  listMcpServers?: () => Promise<McpListResult>
  /** Called synchronously or asynchronously whenever effective template assignments are revoked for `(botId, templateId)` pairs. */
  onAssignmentsRevoked?: (revocations: readonly TemplateAssignmentRevocation[]) => number | void
  /** Event bus for broadcasting `cliAgentTemplates.changed`. */
  eventBus?: EventPublisher
  /** Optional callback to refresh bot list broadcasts when effective assignments change. */
  onBotAssignmentsChanged?: (affectedBotIds: readonly string[]) => void
  /** Injectable clock (defaults to `Date.now`). */
  now?: () => number
}

export interface CliAgentTemplatesService {
  api: CliAgentTemplatesApi
  /** Check whether `opengit.sqlite` is healthy and ready for template lookups/writes. */
  isDegraded(): boolean
  /** Fetch a live (non-deleted) template record by ID. */
  getLiveTemplateRecord(id: string): CliAgentTemplateRecord | null
  /** Fetch any template record by ID, including soft-deleted rows (for historical provenance). */
  getTemplateRecord(id: string): CliAgentTemplateRecord | null
  /** Fetch an immutable revision row by revision ID (preserved even after template deletion). */
  getRevisionById(revisionId: string): CliAgentTemplateRevisionRecord | null
  /** Fetch the latest immutable revision row for a template ID. */
  getCurrentRevision(templateId: string): CliAgentTemplateRevisionRecord | null
  /** Return the set of live template IDs effectively assigned to `botId` (fail-closed when DB degraded). */
  listEffectiveTemplateIdsForBot(botId: string): Set<string>
  /** Check whether `templateId` is currently live and effectively assigned to `botId`. */
  isTemplateAssignedToBot(botId: string, templateId: string): boolean
  /** Return sanitized bot-facing summaries for templates effectively assigned to `botId`. */
  listEffectiveTemplatesForBot(
    botId: string,
    options?: { availableAgents?: readonly AgentInfo[] },
  ): Promise<BotAssignedCliAgentTemplateSummary[]>
  /** Synchronously return sanitized summaries using cached/assumed availability (for BotSummary projection). */
  listEffectiveTemplatesForBotSync(
    botId: string,
    availableAgentIds?: ReadonlySet<string>,
  ): BotAssignedCliAgentTemplateSummary[]
  /** Remove all per-bot override rows when a bot is deleted (`onBotDeleted` hook). */
  onBotDeleted(botId: string): number
  /** Return live templates referencing a managed Skill Library ID (for delete-impact warnings). */
  findTemplatesUsingLibrarySkill(skillId: number): CliAgentTemplateReferenceInfo[]
  /** Return live templates referencing a profile MCP server name (for delete/disable/update warnings). */
  findTemplatesUsingMcpServer(serverName: string): CliAgentTemplateReferenceInfo[]
  /** Toggle profile-wide `assignToAllBots` preserving all other fields and handling watch revocations. */
  setAssignToAllBots(id: string, assignToAllBots: boolean): Promise<CliAgentTemplateSummary>
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function parseJsonIntArray(raw: unknown): number[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    return normalizeTemplateSkillIds(JSON.parse(raw) as unknown[])
  } catch {
    return []
  }
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    return normalizeTemplateMcpServerNames(JSON.parse(raw) as unknown[])
  } catch {
    return []
  }
}

function rowToTemplateRecord(row: Record<string, unknown>): CliAgentTemplateRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    normalizedName: String(row.normalized_name),
    about: typeof row.about === 'string' ? row.about : '',
    harnessId: String(row.harness_id),
    model: String(row.model),
    reasoningEffort: typeof row.reasoning_effort === 'string' && row.reasoning_effort.trim() ? row.reasoning_effort.trim() : null,
    systemPromptAddition:
      typeof row.system_prompt_addition === 'string' && row.system_prompt_addition.length > 0
        ? row.system_prompt_addition
        : null,
    skillIds: parseJsonIntArray(row.skill_ids_json),
    mcpServerNames: parseJsonStringArray(row.mcp_server_names_json),
    assignToAllBots: Number(row.assign_to_all_bots ?? 0) === 1,
    currentRevision: Number(row.current_revision ?? 1),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    deletedAt: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
  }
}

function rowToRevisionRecord(row: Record<string, unknown>): CliAgentTemplateRevisionRecord {
  return {
    id: String(row.id),
    templateId: String(row.template_id),
    revision: Number(row.revision ?? 1),
    name: String(row.name),
    about: typeof row.about === 'string' ? row.about : '',
    harnessId: String(row.harness_id),
    model: String(row.model),
    reasoningEffort: typeof row.reasoning_effort === 'string' && row.reasoning_effort.trim() ? row.reasoning_effort.trim() : null,
    systemPromptAddition:
      typeof row.system_prompt_addition === 'string' && row.system_prompt_addition.length > 0
        ? row.system_prompt_addition
        : null,
    skillIds: parseJsonIntArray(row.skill_ids_json),
    mcpServerNames: parseJsonStringArray(row.mcp_server_names_json),
    effectiveConfigHash: String(row.effective_config_hash ?? ''),
    createdAt: Number(row.created_at ?? 0),
  }
}

export function createCliAgentTemplatesService(
  options: CliAgentTemplatesServiceOptions,
): CliAgentTemplatesService {
  const now = options.now ?? Date.now

  function requireHealthyDb(): SqliteDatabase {
    const degraded = options.sharedDb.getDegraded()
    if (degraded) {
      throw new Error(`CLI Agent Templates are unavailable because opengit.sqlite is degraded: ${degraded.message}`)
    }
    const db = options.sharedDb.getRawDb()
    if (!db) {
      throw new Error('CLI Agent Templates are unavailable because opengit.sqlite is not open.')
    }
    return db
  }

  function getHealthyDbOrNull(): SqliteDatabase | null {
    if (options.sharedDb.getDegraded()) return null
    return options.sharedDb.getRawDb()
  }

  function listAllLiveTemplatesFromDb(db: SqliteDatabase): CliAgentTemplateRecord[] {
    const rows = db
      .prepare('SELECT * FROM cli_agent_templates WHERE deleted_at IS NULL ORDER BY LOWER(name) ASC, created_at ASC')
      .all()
    return rows.map(rowToTemplateRecord)
  }

  function getOverridesForTemplate(
    db: SqliteDatabase,
    templateId: string,
  ): Map<string, CliAgentTemplateBotOverrideMode> {
    const rows = db
      .prepare('SELECT bot_id, mode FROM bot_cli_agent_templates WHERE template_id = ?')
      .all(templateId)
    const map = new Map<string, CliAgentTemplateBotOverrideMode>()
    for (const row of rows) {
      const mode = row.mode
      if (isValidCliAgentTemplateOverrideMode(mode)) {
        map.set(String(row.bot_id), mode)
      }
    }
    return map
  }

  function getOverridesForBot(
    db: SqliteDatabase,
    botId: string,
  ): Map<string, CliAgentTemplateBotOverrideMode> {
    const rows = db
      .prepare('SELECT template_id, mode FROM bot_cli_agent_templates WHERE bot_id = ?')
      .all(botId)
    const map = new Map<string, CliAgentTemplateBotOverrideMode>()
    for (const row of rows) {
      const mode = row.mode
      if (isValidCliAgentTemplateOverrideMode(mode)) {
        map.set(String(row.template_id), mode)
      }
    }
    return map
  }

  function buildTemplateSummary(
    db: SqliteDatabase,
    record: CliAgentTemplateRecord,
    bots: readonly TemplateBotRef[],
    availableAgentIds: ReadonlySet<string>,
  ): CliAgentTemplateSummary {
    const agent = findAgentById(record.harnessId)
    const overrides = getOverridesForTemplate(db, record.id)
    const botsById = new Map(bots.map((b) => [b.id, b]))
    const effectiveBots: CliAgentTemplateEffectiveBotRef[] = []
    const excludedBots: CliAgentTemplateExcludedBotRef[] = []
    let explicitIncludeCount = 0
    let explicitExcludeCount = 0

    for (const bot of bots) {
      const mode = overrides.get(bot.id)
      if (mode === 'include') explicitIncludeCount++
      if (mode === 'exclude') {
        explicitExcludeCount++
        excludedBots.push({ id: bot.id, name: bot.name })
      }
      const { effectiveAssigned, assignedViaGlobal } = evaluateEffectiveTemplateAssignment(
        record.assignToAllBots,
        mode ?? 'inherit',
      )
      if (effectiveAssigned) {
        effectiveBots.push({
          id: bot.id,
          name: bot.name,
          via: assignedViaGlobal ? 'global' : 'explicit',
        })
      }
    }

    // Also count any explicit include rows referencing bot IDs not yet returned (defensive).
    for (const [botId, mode] of overrides.entries()) {
      if (botsById.has(botId)) continue
      if (mode === 'include') {
        explicitIncludeCount++
        effectiveBots.push({ id: botId, name: botId, via: 'explicit' })
      } else if (mode === 'exclude') {
        explicitExcludeCount++
        excludedBots.push({ id: botId, name: botId })
      }
    }

    return {
      id: record.id,
      name: record.name,
      about: record.about,
      harnessId: record.harnessId,
      harnessName: agent?.name ?? record.harnessId,
      harnessAvailable: availableAgentIds.has(record.harnessId),
      model: record.model,
      reasoningEffort: record.reasoningEffort,
      systemPromptAddition: record.systemPromptAddition,
      systemPromptBytes: record.systemPromptAddition ? utf8ByteLength(record.systemPromptAddition) : 0,
      skillIds: [...record.skillIds],
      mcpServerNames: [...record.mcpServerNames],
      assignToAllBots: record.assignToAllBots,
      currentRevision: record.currentRevision,
      effectiveBotCount: effectiveBots.length,
      explicitIncludeCount,
      explicitExcludeCount,
      effectiveBots,
      excludedBots,
      capabilities: agent?.templateCapabilities ?? null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }
  }

  function toBotAssignedSummary(
    record: CliAgentTemplateRecord,
    availableAgentIds?: ReadonlySet<string>,
  ): BotAssignedCliAgentTemplateSummary {
    const agent = findAgentById(record.harnessId)
    return {
      id: record.id,
      name: record.name,
      about: record.about,
      harnessId: record.harnessId,
      harnessName: agent?.name ?? record.harnessId,
      harnessAvailable: availableAgentIds ? availableAgentIds.has(record.harnessId) : true,
      model: record.model,
      reasoningEffort: record.reasoningEffort,
      hasSystemPromptAddition: Boolean(record.systemPromptAddition && record.systemPromptAddition.trim()),
      skillCount: record.skillIds.length,
      mcpServerCount: record.mcpServerNames.length,
    }
  }

  async function availableAgentIdSet(override?: readonly AgentInfo[]): Promise<Set<string>> {
    const list = override ?? (await options.listAvailableAgents().catch(() => [] as AgentInfo[]))
    return new Set(list.filter((a) => a.available).map((a) => a.id))
  }

  async function validateExternalReferencesOnSave(validated: {
    harnessId: string
    skillIds: readonly number[]
    mcpServerNames: readonly string[]
  }): Promise<void> {
    if (validated.skillIds.length > 0) {
      if (options.isBotsDbDegraded?.()) {
        throw new Error('Cannot save a template referencing Skill Library skills while bots.sqlite is degraded.')
      }
      if (options.getManagedLibrarySkill) {
        for (const skillId of validated.skillIds) {
          const found = options.getManagedLibrarySkill(skillId)
          if (!found) {
            throw new Error(`Managed Skill Library skill #${skillId} was not found.`)
          }
        }
      }
    }

    if (validated.mcpServerNames.length > 0 && options.listMcpServers) {
      const mcpList = await options.listMcpServers()
      const byName = new Map(mcpList.servers.map((s) => [s.name, s]))
      for (const serverName of validated.mcpServerNames) {
        const server = byName.get(serverName)
        if (!server) {
          throw new Error(`Profile MCP server "${serverName}" was not found in Preferences › MCP.`)
        }
        const compat = checkMcpServerTemplateCompatibility(server.name, server.config, validated.harnessId)
        if (!compat.ok) {
          throw new Error(compat.reason)
        }
      }
    }
  }

  /**
   * Collect the authoritative set of bot IDs that could be affected by an assignment
   * change on `templateId`. Combines `options.listBots()` with persisted records in
   * `opengit.sqlite` (`bot_cli_agent_templates`, active `cli_agent_watches`, and live
   * `cli_agents`) so revocation still detects and cancels every globally-inherited
   * bot's active watches even when `bots.sqlite` is degraded or unavailable.
   */
  function collectAuthoritativeBotIdsForTemplate(
    db: SqliteDatabase,
    templateId: string,
    bots: readonly TemplateBotRef[],
  ): Set<string> {
    const ids = new Set<string>()
    for (const bot of bots) {
      const id = bot.id.trim()
      if (id) ids.add(id)
    }
    const overrideRows = db
      .prepare('SELECT DISTINCT bot_id FROM bot_cli_agent_templates WHERE template_id = ?')
      .all(templateId)
    for (const row of overrideRows) {
      const id = typeof row.bot_id === 'string' ? row.bot_id.trim() : ''
      if (id) ids.add(id)
    }
    const activeWatchRows = db
      .prepare("SELECT DISTINCT bot_id FROM cli_agent_watches WHERE status = 'active'")
      .all()
    for (const row of activeWatchRows) {
      const id = typeof row.bot_id === 'string' ? row.bot_id.trim() : ''
      if (id) ids.add(id)
    }
    const liveAgentRows = db
      .prepare('SELECT config_json FROM cli_agents WHERE ended_at IS NULL AND config_json IS NOT NULL')
      .all()
    for (const row of liveAgentRows) {
      if (typeof row.config_json !== 'string' || !row.config_json.trim()) continue
      try {
        const parsed = JSON.parse(row.config_json) as {
          launchedByBotId?: unknown
          template?: { templateId?: unknown }
        }
        if (
          parsed?.template?.templateId === templateId &&
          typeof parsed.launchedByBotId === 'string' &&
          parsed.launchedByBotId.trim()
        ) {
          ids.add(parsed.launchedByBotId.trim())
        }
      } catch {
        // Ignore malformed JSON.
      }
    }
    return ids
  }

  function computeEffectiveBotIdSetForTemplate(
    db: SqliteDatabase,
    templateId: string,
    assignToAllBots: boolean,
    bots: readonly TemplateBotRef[],
  ): Set<string> {
    const overrides = getOverridesForTemplate(db, templateId)
    const candidateBotIds = collectAuthoritativeBotIdsForTemplate(db, templateId, bots)
    const effective = new Set<string>()
    for (const botId of candidateBotIds) {
      const mode = overrides.get(botId)
      if (evaluateEffectiveTemplateAssignment(assignToAllBots, mode ?? 'inherit').effectiveAssigned) {
        effective.add(botId)
      }
    }
    return effective
  }

  function emitChanged(reason: string, templateId?: string, affectedBotIds?: readonly string[]): void {
    const uniqueBots = affectedBotIds ? [...new Set(affectedBotIds)] : undefined
    options.eventBus?.publish('cliAgentTemplates.changed', {
      reason,
      at: now(),
      ...(templateId ? { templateId } : {}),
      ...(uniqueBots ? { affectedBotIds: uniqueBots } : {}),
    })
    if (uniqueBots && uniqueBots.length > 0) {
      options.onBotAssignmentsChanged?.(uniqueBots)
    }
  }

  const api: CliAgentTemplatesApi = {
    async list(): Promise<CliAgentTemplateSummary[]> {
      const db = requireHealthyDb()
      const [avail, bots] = await Promise.all([availableAgentIdSet(), Promise.resolve(options.listBots())])
      return listAllLiveTemplatesFromDb(db).map((rec) => buildTemplateSummary(db, rec, bots, avail))
    },

    async get(id: string): Promise<CliAgentTemplateSummary | null> {
      const trimmed = typeof id === 'string' ? id.trim() : ''
      if (!trimmed) return null
      const db = requireHealthyDb()
      const row = db
        .prepare('SELECT * FROM cli_agent_templates WHERE id = ? AND deleted_at IS NULL')
        .get(trimmed)
      if (!row) return null
      const [avail, bots] = await Promise.all([availableAgentIdSet(), Promise.resolve(options.listBots())])
      return buildTemplateSummary(db, rowToTemplateRecord(row), bots, avail)
    },

    async create(input: SaveCliAgentTemplateInput): Promise<CliAgentTemplateSummary> {
      const db = requireHealthyDb()
      const validated = validateCliAgentTemplateInput(input)
      if (!validated.ok) {
        throw new Error(validated.error)
      }
      await validateExternalReferencesOnSave(validated.value)

      const ts = now()
      const templateId = generateUuidV7(ts)
      const revisionId = generateUuidV7(ts)
      const effectiveConfigHash = sha256Hex(canonicalTemplateRevisionHashInput(validated.value))

      const created = withTransaction(
        db,
        () => {
          const dup = db
            .prepare('SELECT id, name FROM cli_agent_templates WHERE normalized_name = ? AND deleted_at IS NULL')
            .get(validated.value.normalizedName)
          if (dup) {
            throw new Error(`A CLI Agent Template named "${String(dup.name)}" already exists. Choose a unique name.`)
          }

          db.prepare(`
            INSERT INTO cli_agent_templates (
              id, name, normalized_name, about, harness_id, model, reasoning_effort,
              system_prompt_addition, skill_ids_json, mcp_server_names_json,
              assign_to_all_bots, current_revision, created_at, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)
          `).run(
            templateId,
            validated.value.name,
            validated.value.normalizedName,
            validated.value.about,
            validated.value.harnessId,
            validated.value.model,
            validated.value.reasoningEffort,
            validated.value.systemPromptAddition,
            JSON.stringify(validated.value.skillIds),
            JSON.stringify(validated.value.mcpServerNames),
            validated.value.assignToAllBots ? 1 : 0,
            ts,
            ts,
          )

          db.prepare(`
            INSERT INTO cli_agent_template_revisions (
              id, template_id, revision, name, about, harness_id, model, reasoning_effort,
              system_prompt_addition, skill_ids_json, mcp_server_names_json,
              effective_config_hash, created_at
            ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            revisionId,
            templateId,
            validated.value.name,
            validated.value.about,
            validated.value.harnessId,
            validated.value.model,
            validated.value.reasoningEffort,
            validated.value.systemPromptAddition,
            JSON.stringify(validated.value.skillIds),
            JSON.stringify(validated.value.mcpServerNames),
            effectiveConfigHash,
            ts,
          )

          const row = db.prepare('SELECT * FROM cli_agent_templates WHERE id = ?').get(templateId)!
          return rowToTemplateRecord(row)
        },
        'IMMEDIATE',
      )

      const bots = options.listBots()
      const affectedBots = created.assignToAllBots ? bots.map((b) => b.id) : []
      emitChanged('created', created.id, affectedBots)
      const avail = await availableAgentIdSet()
      return buildTemplateSummary(db, created, bots, avail)
    },

    async update(id: string, input: SaveCliAgentTemplateInput): Promise<CliAgentTemplateSummary> {
      const trimmedId = typeof id === 'string' ? id.trim() : ''
      if (!trimmedId) throw new Error('Template ID is required.')
      const db = requireHealthyDb()
      const validated = validateCliAgentTemplateInput(input)
      if (!validated.ok) {
        throw new Error(validated.error)
      }
      await validateExternalReferencesOnSave(validated.value)

      const bots = options.listBots()
      const ts = now()
      const revisionId = generateUuidV7(ts)
      const effectiveConfigHash = sha256Hex(canonicalTemplateRevisionHashInput(validated.value))

      const { updated, revocations, affectedBotIds } = withTransaction(
        db,
        () => {
          const existingRow = db
            .prepare('SELECT * FROM cli_agent_templates WHERE id = ? AND deleted_at IS NULL')
            .get(trimmedId)
          if (!existingRow) {
            throw new Error(`CLI Agent Template "${trimmedId}" was not found.`)
          }
          const existing = rowToTemplateRecord(existingRow)

          const dup = db
            .prepare(
              'SELECT id, name FROM cli_agent_templates WHERE normalized_name = ? AND deleted_at IS NULL AND id != ?',
            )
            .get(validated.value.normalizedName, trimmedId)
          if (dup) {
            throw new Error(`A CLI Agent Template named "${String(dup.name)}" already exists. Choose a unique name.`)
          }

          const beforeEffective = computeEffectiveBotIdSetForTemplate(db, trimmedId, existing.assignToAllBots, bots)
          const nextRevision = existing.currentRevision + 1

          db.prepare(`
            UPDATE cli_agent_templates
            SET name = ?,
                normalized_name = ?,
                about = ?,
                harness_id = ?,
                model = ?,
                reasoning_effort = ?,
                system_prompt_addition = ?,
                skill_ids_json = ?,
                mcp_server_names_json = ?,
                assign_to_all_bots = ?,
                current_revision = ?,
                updated_at = ?
            WHERE id = ?
          `).run(
            validated.value.name,
            validated.value.normalizedName,
            validated.value.about,
            validated.value.harnessId,
            validated.value.model,
            validated.value.reasoningEffort,
            validated.value.systemPromptAddition,
            JSON.stringify(validated.value.skillIds),
            JSON.stringify(validated.value.mcpServerNames),
            validated.value.assignToAllBots ? 1 : 0,
            nextRevision,
            ts,
            trimmedId,
          )

          db.prepare(`
            INSERT INTO cli_agent_template_revisions (
              id, template_id, revision, name, about, harness_id, model, reasoning_effort,
              system_prompt_addition, skill_ids_json, mcp_server_names_json,
              effective_config_hash, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            revisionId,
            trimmedId,
            nextRevision,
            validated.value.name,
            validated.value.about,
            validated.value.harnessId,
            validated.value.model,
            validated.value.reasoningEffort,
            validated.value.systemPromptAddition,
            JSON.stringify(validated.value.skillIds),
            JSON.stringify(validated.value.mcpServerNames),
            effectiveConfigHash,
            ts,
          )

          const afterEffective = computeEffectiveBotIdSetForTemplate(
            db,
            trimmedId,
            validated.value.assignToAllBots,
            bots,
          )
          const revoked: TemplateAssignmentRevocation[] = []
          for (const botId of beforeEffective) {
            if (!afterEffective.has(botId)) {
              revoked.push({ botId, templateId: trimmedId })
            }
          }
          const unionBots = [...new Set([...beforeEffective, ...afterEffective])]
          const row = db.prepare('SELECT * FROM cli_agent_templates WHERE id = ?').get(trimmedId)!
          return {
            updated: rowToTemplateRecord(row),
            revocations: revoked,
            affectedBotIds: unionBots,
          }
        },
        'IMMEDIATE',
      )

      if (revocations.length > 0) {
        try {
          options.onAssignmentsRevoked?.(revocations)
        } catch (error) {
          log.error('failed to process template assignment revocations on update', { templateId: trimmedId, error })
          throw new Error(
            `Template "${updated.name}" was updated, but active watch revocation failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        }
      }

      emitChanged('updated', updated.id, affectedBotIds)
      const avail = await availableAgentIdSet()
      return buildTemplateSummary(db, updated, bots, avail)
    },

    async delete(id: string, deleteOptions?: DeleteCliAgentTemplateOptions): Promise<DeleteCliAgentTemplateResult> {
      const trimmedId = typeof id === 'string' ? id.trim() : ''
      if (!trimmedId) throw new Error('Template ID is required.')
      const db = requireHealthyDb()
      const bots = options.listBots()
      const unassignFirst = Boolean(deleteOptions?.unassignFirst)
      const ts = now()

      const outcome = withTransaction(
        db,
        (): {
          result: DeleteCliAgentTemplateResult
          revocations: TemplateAssignmentRevocation[]
          affectedBotIds: string[]
        } => {
          const existingRow = db
            .prepare('SELECT * FROM cli_agent_templates WHERE id = ? AND deleted_at IS NULL')
            .get(trimmedId)
          if (!existingRow) {
            throw new Error(`CLI Agent Template "${trimmedId}" was not found.`)
          }
          const existing = rowToTemplateRecord(existingRow)
          const overrides = getOverridesForTemplate(db, trimmedId)
          const botsById = new Map(bots.map((b) => [b.id, b]))
          const assignedBots: CliAgentTemplateEffectiveBotRef[] = []

          for (const bot of bots) {
            const mode = overrides.get(bot.id)
            const { effectiveAssigned, assignedViaGlobal } = evaluateEffectiveTemplateAssignment(
              existing.assignToAllBots,
              mode ?? 'inherit',
            )
            if (effectiveAssigned) {
              assignedBots.push({ id: bot.id, name: bot.name, via: assignedViaGlobal ? 'global' : 'explicit' })
            }
          }
          for (const [botId, mode] of overrides.entries()) {
            if (!botsById.has(botId) && mode === 'include') {
              assignedBots.push({ id: botId, name: botId, via: 'explicit' })
            }
          }

          const hasExplicitInclude = [...overrides.values()].some((m) => m === 'include')
          const isBlocked = existing.assignToAllBots || hasExplicitInclude

          if (isBlocked && !unassignFirst) {
            const reasonParts: string[] = []
            if (existing.assignToAllBots) {
              reasonParts.push('"Assign to all bots" is enabled')
            }
            if (assignedBots.length > 0) {
              const names = assignedBots.slice(0, 5).map((b) => b.name).join(', ')
              const more = assignedBots.length > 5 ? ` and ${assignedBots.length - 5} more` : ''
              reasonParts.push(`effectively assigned to ${assignedBots.length} bot${assignedBots.length === 1 ? '' : 's'} (${names}${more})`)
            }
            return {
              result: {
                deleted: false,
                blocked: true,
                reason: `Cannot delete template "${existing.name}" because ${reasonParts.join(' and ')}. Unassign it first before deleting.`,
                assignToAllBots: existing.assignToAllBots,
                assignedBots,
              },
              revocations: [],
              affectedBotIds: [],
            }
          }

          const revocations: TemplateAssignmentRevocation[] = []
          const effectiveBeforeDelete = computeEffectiveBotIdSetForTemplate(
            db,
            trimmedId,
            existing.assignToAllBots,
            bots,
          )
          for (const botId of effectiveBeforeDelete) {
            revocations.push({ botId, templateId: trimmedId })
          }

          // Remove all bot override rows and soft-delete the live template while retaining revision rows for historical sessions.
          db.prepare('DELETE FROM bot_cli_agent_templates WHERE template_id = ?').run(trimmedId)
          db.prepare(
            'UPDATE cli_agent_templates SET assign_to_all_bots = 0, deleted_at = ?, updated_at = ? WHERE id = ?',
          ).run(ts, ts, trimmedId)

          return {
            result: {
              deleted: true,
              assignedBots,
            },
            revocations,
            affectedBotIds: [...effectiveBeforeDelete],
          }
        },
        'IMMEDIATE',
      )

      if (outcome.result.deleted) {
        let cancelledWatchCount = 0
        if (outcome.revocations.length > 0) {
          try {
            cancelledWatchCount = Number(options.onAssignmentsRevoked?.(outcome.revocations) ?? 0)
          } catch (error) {
            log.error('failed to cancel watches after template deletion', { templateId: trimmedId, error })
            throw new Error(
              `Template "${trimmedId}" was deleted, but active watch revocation failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            )
          }
        }
        emitChanged('deleted', trimmedId, outcome.affectedBotIds)
        return {
          ...outcome.result,
          ...(cancelledWatchCount > 0 ? { cancelledWatchCount } : {}),
        }
      }

      return outcome.result
    },

    async listBotAssignments(botId?: string | null): Promise<BotCliAgentTemplateAssignmentItem[]> {
      const db = requireHealthyDb()
      const trimmedBotId = typeof botId === 'string' && botId.trim() ? botId.trim() : null
      const overrides = trimmedBotId ? getOverridesForBot(db, trimmedBotId) : new Map<string, CliAgentTemplateBotOverrideMode>()
      const avail = await availableAgentIdSet()
      return listAllLiveTemplatesFromDb(db).map((rec) => {
        const agent = findAgentById(rec.harnessId)
        const mode: CliAgentTemplateBotAssignmentState = overrides.get(rec.id) ?? 'inherit'
        const { effectiveAssigned, assignedViaGlobal } = evaluateEffectiveTemplateAssignment(
          rec.assignToAllBots,
          mode,
        )
        return {
          templateId: rec.id,
          name: rec.name,
          about: rec.about,
          harnessId: rec.harnessId,
          harnessName: agent?.name ?? rec.harnessId,
          harnessAvailable: avail.has(rec.harnessId),
          model: rec.model,
          reasoningEffort: rec.reasoningEffort,
          assignToAllBots: rec.assignToAllBots,
          mode,
          effectiveAssigned,
          assignedViaGlobal,
          hasSystemPromptAddition: Boolean(rec.systemPromptAddition && rec.systemPromptAddition.trim()),
          skillCount: rec.skillIds.length,
          mcpServerCount: rec.mcpServerNames.length,
        }
      })
    },

    async setBotOverrides(
      botId: string,
      overridesInput: BotCliAgentTemplateOverrideInput[],
    ): Promise<BotCliAgentTemplateAssignmentItem[]> {
      const trimmedBotId = typeof botId === 'string' ? botId.trim() : ''
      if (!trimmedBotId) throw new Error('botId is required.')
      if (!Array.isArray(overridesInput)) {
        throw new Error('overrides must be an array.')
      }
      for (const entry of overridesInput) {
        if (!entry || typeof entry !== 'object') {
          throw new Error('Each override entry must be an object.')
        }
        if (typeof entry.templateId !== 'string' || !entry.templateId.trim()) {
          throw new Error('Each override entry must specify a templateId.')
        }
        if (!isValidCliAgentTemplateAssignmentState(entry.mode)) {
          throw new Error(`Invalid override mode "${String(entry.mode)}". Expected "inherit", "include", or "exclude".`)
        }
      }

      const db = requireHealthyDb()
      const ts = now()

      const revocations = withTransaction(
        db,
        (): TemplateAssignmentRevocation[] => {
          const liveTemplates = listAllLiveTemplatesFromDb(db)
          const liveById = new Map(liveTemplates.map((t) => [t.id, t]))
          const beforeOverrides = getOverridesForBot(db, trimmedBotId)

          for (const entry of overridesInput) {
            const tid = entry.templateId.trim()
            if (!liveById.has(tid)) {
              throw new Error(`CLI Agent Template "${tid}" was not found.`)
            }
          }

          const revoked: TemplateAssignmentRevocation[] = []
          for (const entry of overridesInput) {
            const tid = entry.templateId.trim()
            const template = liveById.get(tid)!
            const prevMode = beforeOverrides.get(tid) ?? 'inherit'
            const wasEffective = evaluateEffectiveTemplateAssignment(
              template.assignToAllBots,
              prevMode,
            ).effectiveAssigned
            const nextEffective = evaluateEffectiveTemplateAssignment(
              template.assignToAllBots,
              entry.mode,
            ).effectiveAssigned

            if (entry.mode === 'inherit') {
              db.prepare('DELETE FROM bot_cli_agent_templates WHERE bot_id = ? AND template_id = ?').run(
                trimmedBotId,
                tid,
              )
            } else {
              db.prepare(`
                INSERT INTO bot_cli_agent_templates (bot_id, template_id, mode, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(bot_id, template_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at
              `).run(trimmedBotId, tid, entry.mode, ts, ts)
            }

            if (wasEffective && !nextEffective) {
              revoked.push({ botId: trimmedBotId, templateId: tid })
            }
          }
          return revoked
        },
        'IMMEDIATE',
      )

      if (revocations.length > 0) {
        try {
          options.onAssignmentsRevoked?.(revocations)
        } catch (error) {
          log.error('failed to process template assignment revocations on setBotOverrides', { botId: trimmedBotId, error })
          throw new Error(
            `Bot template overrides were updated, but active watch revocation failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        }
      }

      emitChanged('bot-overrides-updated', undefined, [trimmedBotId])
      return api.listBotAssignments(trimmedBotId)
    },

    async getMcpServerImpact(serverName: string): Promise<CliAgentTemplateReferenceInfo[]> {
      return findTemplatesUsingMcpServer(serverName)
    },

    async getSkillImpact(skillId: number): Promise<CliAgentTemplateReferenceInfo[]> {
      return findTemplatesUsingLibrarySkill(skillId)
    },
  }

  function getLiveTemplateRecord(id: string): CliAgentTemplateRecord | null {
    const trimmed = typeof id === 'string' ? id.trim() : ''
    if (!trimmed) return null
    const db = getHealthyDbOrNull()
    if (!db) return null
    const row = db
      .prepare('SELECT * FROM cli_agent_templates WHERE id = ? AND deleted_at IS NULL')
      .get(trimmed)
    return row ? rowToTemplateRecord(row) : null
  }

  function getTemplateRecord(id: string): CliAgentTemplateRecord | null {
    const trimmed = typeof id === 'string' ? id.trim() : ''
    if (!trimmed) return null
    const db = getHealthyDbOrNull()
    if (!db) return null
    const row = db.prepare('SELECT * FROM cli_agent_templates WHERE id = ?').get(trimmed)
    return row ? rowToTemplateRecord(row) : null
  }

  function getRevisionById(revisionId: string): CliAgentTemplateRevisionRecord | null {
    const trimmed = typeof revisionId === 'string' ? revisionId.trim() : ''
    if (!trimmed) return null
    const db = getHealthyDbOrNull()
    if (!db) return null
    const row = db.prepare('SELECT * FROM cli_agent_template_revisions WHERE id = ?').get(trimmed)
    return row ? rowToRevisionRecord(row) : null
  }

  function getCurrentRevision(templateId: string): CliAgentTemplateRevisionRecord | null {
    const trimmed = typeof templateId === 'string' ? templateId.trim() : ''
    if (!trimmed) return null
    const db = getHealthyDbOrNull()
    if (!db) return null
    const row = db
      .prepare(
        `SELECT r.* FROM cli_agent_template_revisions r
         JOIN cli_agent_templates t ON t.id = r.template_id AND t.current_revision = r.revision
         WHERE t.id = ? AND t.deleted_at IS NULL`,
      )
      .get(trimmed)
    return row ? rowToRevisionRecord(row) : null
  }

  function listEffectiveTemplateIdsForBot(botId: string): Set<string> {
    const db = requireHealthyDb()
    const trimmed = typeof botId === 'string' ? botId.trim() : ''
    const out = new Set<string>()
    if (!trimmed) return out
    const templates = listAllLiveTemplatesFromDb(db)
    const overrides = getOverridesForBot(db, trimmed)
    for (const rec of templates) {
      const mode = overrides.get(rec.id)
      if (evaluateEffectiveTemplateAssignment(rec.assignToAllBots, mode ?? 'inherit').effectiveAssigned) {
        out.add(rec.id)
      }
    }
    return out
  }

  function isTemplateAssignedToBot(botId: string, templateId: string): boolean {
    const trimmedBot = typeof botId === 'string' ? botId.trim() : ''
    const trimmedTpl = typeof templateId === 'string' ? templateId.trim() : ''
    if (!trimmedBot || !trimmedTpl) return false
    const db = getHealthyDbOrNull()
    if (!db) return false
    const row = db
      .prepare('SELECT assign_to_all_bots FROM cli_agent_templates WHERE id = ? AND deleted_at IS NULL')
      .get(trimmedTpl)
    if (!row) return false
    const assignToAllBots = Number(row.assign_to_all_bots ?? 0) === 1
    const ov = db
      .prepare('SELECT mode FROM bot_cli_agent_templates WHERE bot_id = ? AND template_id = ?')
      .get(trimmedBot, trimmedTpl)
    const mode = ov && isValidCliAgentTemplateOverrideMode(ov.mode) ? ov.mode : 'inherit'
    return evaluateEffectiveTemplateAssignment(assignToAllBots, mode).effectiveAssigned
  }

  function listEffectiveTemplatesForBotSync(
    botId: string,
    availableAgentIds?: ReadonlySet<string>,
  ): BotAssignedCliAgentTemplateSummary[] {
    const trimmed = typeof botId === 'string' ? botId.trim() : ''
    if (!trimmed) return []
    const db = getHealthyDbOrNull()
    if (!db) return []
    const templates = listAllLiveTemplatesFromDb(db)
    const overrides = getOverridesForBot(db, trimmed)
    const out: BotAssignedCliAgentTemplateSummary[] = []
    for (const rec of templates) {
      const mode = overrides.get(rec.id)
      if (evaluateEffectiveTemplateAssignment(rec.assignToAllBots, mode ?? 'inherit').effectiveAssigned) {
        out.push(toBotAssignedSummary(rec, availableAgentIds))
      }
    }
    return out
  }

  async function listEffectiveTemplatesForBot(
    botId: string,
    opts?: { availableAgents?: readonly AgentInfo[] },
  ): Promise<BotAssignedCliAgentTemplateSummary[]> {
    const db = requireHealthyDb()
    const trimmed = typeof botId === 'string' ? botId.trim() : ''
    if (!trimmed) return []
    const avail = await availableAgentIdSet(opts?.availableAgents)
    const templates = listAllLiveTemplatesFromDb(db)
    const overrides = getOverridesForBot(db, trimmed)
    const out: BotAssignedCliAgentTemplateSummary[] = []
    for (const rec of templates) {
      const mode = overrides.get(rec.id)
      if (evaluateEffectiveTemplateAssignment(rec.assignToAllBots, mode ?? 'inherit').effectiveAssigned) {
        out.push(toBotAssignedSummary(rec, avail))
      }
    }
    return out
  }

  function onBotDeleted(botId: string): number {
    const trimmed = typeof botId === 'string' ? botId.trim() : ''
    if (!trimmed) return 0
    const db = getHealthyDbOrNull()
    if (!db) return 0
    try {
      const res = db.prepare('DELETE FROM bot_cli_agent_templates WHERE bot_id = ?').run(trimmed)
      const removed = Number(res.changes ?? 0)
      if (removed > 0) {
        emitChanged('bot-deleted', undefined, [trimmed])
      }
      return removed
    } catch (error) {
      log.warn('failed to clean up bot template overrides on bot delete', { botId: trimmed, error })
      return 0
    }
  }

  function findTemplatesUsingLibrarySkill(skillId: number): CliAgentTemplateReferenceInfo[] {
    if (!Number.isInteger(skillId) || skillId <= 0) return []
    const db = getHealthyDbOrNull()
    if (!db) return []
    const templates = listAllLiveTemplatesFromDb(db)
    return templates
      .filter((t) => t.skillIds.includes(skillId))
      .map((t) => ({ id: t.id, name: t.name }))
  }

  function findTemplatesUsingMcpServer(serverName: string): CliAgentTemplateReferenceInfo[] {
    const trimmed = typeof serverName === 'string' ? serverName.trim() : ''
    if (!trimmed) return []
    const db = getHealthyDbOrNull()
    if (!db) return []
    const templates = listAllLiveTemplatesFromDb(db)
    return templates
      .filter((t) => t.mcpServerNames.includes(trimmed))
      .map((t) => ({ id: t.id, name: t.name }))
  }

  async function setAssignToAllBots(id: string, assignToAllBots: boolean): Promise<CliAgentTemplateSummary> {
    const trimmedId = typeof id === 'string' ? id.trim() : ''
    if (!trimmedId) throw new Error('Template ID is required.')
    if (typeof assignToAllBots !== 'boolean') {
      throw new Error('assignToAllBots must be a boolean.')
    }
    const db = requireHealthyDb()
    const bots = options.listBots()
    const ts = now()

    const { updated, revocations, affectedBotIds } = withTransaction(
      db,
      () => {
        const existingRow = db
          .prepare('SELECT * FROM cli_agent_templates WHERE id = ? AND deleted_at IS NULL')
          .get(trimmedId)
        if (!existingRow) {
          throw new Error(`CLI Agent Template "${trimmedId}" was not found.`)
        }
        const existing = rowToTemplateRecord(existingRow)
        const beforeEffective = computeEffectiveBotIdSetForTemplate(db, trimmedId, existing.assignToAllBots, bots)

        db.prepare('UPDATE cli_agent_templates SET assign_to_all_bots = ?, updated_at = ? WHERE id = ?').run(
          assignToAllBots ? 1 : 0,
          ts,
          trimmedId,
        )

        const afterEffective = computeEffectiveBotIdSetForTemplate(db, trimmedId, assignToAllBots, bots)
        const revoked: TemplateAssignmentRevocation[] = []
        for (const botId of beforeEffective) {
          if (!afterEffective.has(botId)) {
            revoked.push({ botId, templateId: trimmedId })
          }
        }
        const unionBots = [...new Set([...beforeEffective, ...afterEffective])]
        const row = db.prepare('SELECT * FROM cli_agent_templates WHERE id = ?').get(trimmedId)!
        return {
          updated: rowToTemplateRecord(row),
          revocations: revoked,
          affectedBotIds: unionBots,
        }
      },
      'IMMEDIATE',
    )

    if (revocations.length > 0) {
      try {
        options.onAssignmentsRevoked?.(revocations)
      } catch (error) {
        log.error('failed to process template assignment revocations on setAssignToAllBots', {
          templateId: trimmedId,
          error,
        })
        throw new Error(
          `Template "${updated.name}" assignToAllBots was updated, but active watch revocation failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
    }

    emitChanged('assign-all-updated', updated.id, affectedBotIds)
    const avail = await availableAgentIdSet()
    return buildTemplateSummary(db, updated, bots, avail)
  }

  return {
    api,
    isDegraded: () => Boolean(options.sharedDb.getDegraded()) || !options.sharedDb.getRawDb(),
    getLiveTemplateRecord,
    getTemplateRecord,
    getRevisionById,
    getCurrentRevision,
    listEffectiveTemplateIdsForBot,
    isTemplateAssignedToBot,
    listEffectiveTemplatesForBot,
    listEffectiveTemplatesForBotSync,
    onBotDeleted,
    findTemplatesUsingLibrarySkill,
    findTemplatesUsingMcpServer,
    setAssignToAllBots,
  }
}
