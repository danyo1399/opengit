/**
 * SQLite persistence layer for profile-scoped Bot Templates, immutable template
 * revisions, and tri-state per-bot assignment overrides inside `bots.sqlite`
 * (schema v32+).
 */
import { createHash, randomBytes } from 'node:crypto'
import {
  isSupportedCliBotHarness,
  isValidBotBackend,
  type BotBackendKind,
  type BotCliHarnessId,
} from '../shared/bots'
import {
  canonicalBotTemplateDigestInput,
  isValidBotTemplateOverrideMode,
  type BotTemplateBotAssignmentState,
  type BotTemplateBotOverride,
  type BotTemplateBotOverrideMode,
  type BotTemplateLocalSkill,
  type BotTemplateRecord,
  type BotTemplateRevisionRecord,
  type BotTemplateRoutine,
  type ValidatedBotTemplateInput,
} from '../shared/botTemplates'
import { validReasoningEffort } from '../shared/settings'
import type { AiModelRef } from '../shared/types'
import { withTransaction, type SqliteDatabase } from './db/sqlite'

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function parseModelJson(raw: unknown): AiModelRef | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as { provider?: unknown; id?: unknown } | null
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.provider === 'string' &&
      typeof parsed.id === 'string' &&
      parsed.provider.trim() &&
      parsed.id.trim()
    ) {
      return { provider: parsed.provider.trim(), id: parsed.id.trim() }
    }
  } catch {
    // ignore malformed
  }
  return null
}

function parseLibrarySkillIds(raw: unknown): number[] {
  const arr = parseJsonArray<unknown>(raw)
  const out: number[] = []
  const seen = new Set<number>()
  for (const v of arr) {
    const n = typeof v === 'number' ? v : Number(v)
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n)
      out.push(n)
    }
  }
  return out
}

function parseMcpServers(raw: unknown): string[] {
  const arr = parseJsonArray<unknown>(raw)
  const out: string[] = []
  const seen = new Set<string>()
  for (const v of arr) {
    if (typeof v !== 'string') continue
    const trimmed = v.trim()
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out
}

function parseLocalSkills(raw: unknown): BotTemplateLocalSkill[] {
  const arr = parseJsonArray<unknown>(raw)
  const out: BotTemplateLocalSkill[] = []
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue
    const obj = item as { name?: unknown; description?: unknown; content?: unknown }
    if (typeof obj.name === 'string' && typeof obj.content === 'string') {
      out.push({
        name: obj.name,
        description: typeof obj.description === 'string' ? obj.description : '',
        content: obj.content,
      })
    }
  }
  return out
}

function parseRules(raw: unknown): string[] {
  const arr = parseJsonArray<unknown>(raw)
  const out: string[] = []
  for (const item of arr) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item)
    }
  }
  return out
}

function parseRoutines(raw: unknown): BotTemplateRoutine[] {
  const arr = parseJsonArray<unknown>(raw)
  const out: BotTemplateRoutine[] = []
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue
    const obj = item as {
      name?: unknown
      instructions?: unknown
      schedule?: { kind?: unknown; expression?: unknown }
      enabled?: unknown
    }
    if (
      typeof obj.name === 'string' &&
      typeof obj.instructions === 'string' &&
      obj.schedule &&
      obj.schedule.kind === 'cron' &&
      typeof obj.schedule.expression === 'string'
    ) {
      out.push({
        name: obj.name,
        instructions: obj.instructions,
        schedule: {
          kind: 'cron',
          expression: obj.schedule.expression,
        },
        enabled: obj.enabled !== false,
      })
    }
  }
  return out
}

function rowToTemplateRecord(row: Record<string, unknown>): BotTemplateRecord {
  const backend: BotBackendKind = isValidBotBackend(row.backend) ? row.backend : 'pi'
  const cliHarnessId: BotCliHarnessId | null =
    backend === 'cli-agent' && isSupportedCliBotHarness(row.cli_harness_id) ? row.cli_harness_id : null
  return {
    id: String(row.id),
    name: String(row.name),
    normalizedName: String(row.normalized_name),
    about: String(row.about ?? ''),
    backend,
    cliHarnessId,
    cliModel:
      backend === 'cli-agent' && typeof row.cli_model === 'string' && row.cli_model.trim()
        ? row.cli_model.trim()
        : null,
    cliReasoningEffort:
      backend === 'cli-agent' && typeof row.cli_reasoning_effort === 'string' && row.cli_reasoning_effort.trim()
        ? row.cli_reasoning_effort.trim()
        : null,
    model: backend === 'pi' ? parseModelJson(row.model) : null,
    reasoningEffort: backend === 'pi' ? (validReasoningEffort(row.reasoning_effort) ?? null) : null,
    instructions: typeof row.instructions === 'string' && row.instructions.trim() ? row.instructions : null,
    mcpServers: backend === 'pi' ? parseMcpServers(row.mcp_servers) : [],
    librarySkillIds: parseLibrarySkillIds(row.library_skill_ids),
    localSkills: parseLocalSkills(row.local_skills_json),
    rules: parseRules(row.rules_json),
    routines: parseRoutines(row.routines_json),
    assignToAllBots: Number(row.assign_to_all_bots ?? 0) !== 0,
    currentRevision: Math.max(1, Number(row.current_revision ?? 1)),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    deletedAt: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
  }
}

function rowToRevisionRecord(row: Record<string, unknown>): BotTemplateRevisionRecord {
  const backend: BotBackendKind = isValidBotBackend(row.backend) ? row.backend : 'pi'
  const cliHarnessId: BotCliHarnessId | null =
    backend === 'cli-agent' && isSupportedCliBotHarness(row.cli_harness_id) ? row.cli_harness_id : null
  return {
    id: String(row.id),
    templateId: String(row.template_id),
    revision: Math.max(1, Number(row.revision ?? 1)),
    name: String(row.name),
    about: String(row.about ?? ''),
    backend,
    cliHarnessId,
    cliModel:
      backend === 'cli-agent' && typeof row.cli_model === 'string' && row.cli_model.trim()
        ? row.cli_model.trim()
        : null,
    cliReasoningEffort:
      backend === 'cli-agent' && typeof row.cli_reasoning_effort === 'string' && row.cli_reasoning_effort.trim()
        ? row.cli_reasoning_effort.trim()
        : null,
    model: backend === 'pi' ? parseModelJson(row.model) : null,
    reasoningEffort: backend === 'pi' ? (validReasoningEffort(row.reasoning_effort) ?? null) : null,
    instructions: typeof row.instructions === 'string' && row.instructions.trim() ? row.instructions : null,
    mcpServers: backend === 'pi' ? parseMcpServers(row.mcp_servers) : [],
    librarySkillIds: parseLibrarySkillIds(row.library_skill_ids),
    localSkills: parseLocalSkills(row.local_skills_json),
    rules: parseRules(row.rules_json),
    routines: parseRoutines(row.routines_json),
    snapshotDigest: String(row.snapshot_digest ?? ''),
    createdAt: Number(row.created_at),
  }
}

function rowToOverride(row: Record<string, unknown>): BotTemplateBotOverride {
  const mode: BotTemplateBotOverrideMode = isValidBotTemplateOverrideMode(row.mode) ? row.mode : 'include'
  return {
    botId: String(row.bot_id),
    templateId: String(row.template_id),
    mode,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

export function computeBotTemplateSnapshotDigest(input: ValidatedBotTemplateInput): string {
  const canonical = canonicalBotTemplateDigestInput({
    backend: input.backend,
    cliHarnessId: input.cliHarnessId,
    cliModel: input.cliModel,
    cliReasoningEffort: input.cliReasoningEffort,
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    instructions: input.instructions,
    mcpServers: input.mcpServers,
    librarySkillIds: input.librarySkillIds,
    localSkills: input.localSkills,
    rules: input.rules,
    routines: input.routines,
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

export interface BotTemplatesDb {
  listActiveTemplates(): BotTemplateRecord[]
  getTemplate(id: string, options?: { includeDeleted?: boolean }): BotTemplateRecord | null
  findActiveTemplateByNormalizedName(normalizedName: string): BotTemplateRecord | null
  getTemplateRevision(templateId: string, revision: number): BotTemplateRevisionRecord | null
  getLatestRevision(templateId: string): BotTemplateRevisionRecord | null
  listRevisions(templateId: string): BotTemplateRevisionRecord[]
  createTemplate(
    input: ValidatedBotTemplateInput,
    options?: { id?: string; now?: number },
  ): { template: BotTemplateRecord; revision: BotTemplateRevisionRecord }
  updateTemplate(
    id: string,
    input: ValidatedBotTemplateInput,
    options?: { now?: number },
  ): { template: BotTemplateRecord; revision: BotTemplateRevisionRecord } | null
  setAssignToAllBots(
    id: string,
    assignToAllBots: boolean,
    options?: { now?: number },
  ): BotTemplateRecord | null
  softDeleteTemplate(
    id: string,
    options?: { now?: number },
  ): { deleted: boolean; clearedOverrideCount: number }
  listOverridesForTemplate(templateId: string): BotTemplateBotOverride[]
  listOverridesForBot(botId: string): BotTemplateBotOverride[]
  listAllOverrides(): BotTemplateBotOverride[]
  setBotOverrides(
    botId: string,
    overrides: ReadonlyArray<{ templateId: string; mode: BotTemplateBotAssignmentState }>,
    options?: { now?: number },
  ): void
  deleteOverridesForBot(botId: string): number
}

export function createBotTemplatesDb(db: SqliteDatabase): BotTemplatesDb {
  const stmtListActive = db.prepare(
    'SELECT * FROM bot_templates WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE ASC, created_at ASC',
  )
  const stmtGetById = db.prepare('SELECT * FROM bot_templates WHERE id = ?')
  const stmtGetActiveById = db.prepare('SELECT * FROM bot_templates WHERE id = ? AND deleted_at IS NULL')
  const stmtFindActiveByNormName = db.prepare(
    'SELECT * FROM bot_templates WHERE normalized_name = ? AND deleted_at IS NULL LIMIT 1',
  )

  const stmtInsertTemplate = db.prepare(`
    INSERT INTO bot_templates (
      id, name, normalized_name, about,
      backend, cli_harness_id, cli_model, cli_reasoning_effort,
      model, reasoning_effort, instructions,
      mcp_servers, library_skill_ids, local_skills_json, rules_json, routines_json,
      assign_to_all_bots, current_revision, created_at, updated_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `)

  const stmtUpdateTemplate = db.prepare(`
    UPDATE bot_templates SET
      name = ?,
      normalized_name = ?,
      about = ?,
      backend = ?,
      cli_harness_id = ?,
      cli_model = ?,
      cli_reasoning_effort = ?,
      model = ?,
      reasoning_effort = ?,
      instructions = ?,
      mcp_servers = ?,
      library_skill_ids = ?,
      local_skills_json = ?,
      rules_json = ?,
      routines_json = ?,
      assign_to_all_bots = ?,
      current_revision = ?,
      updated_at = ?
    WHERE id = ? AND deleted_at IS NULL
  `)

  const stmtUpdateAssignToAll = db.prepare(`
    UPDATE bot_templates SET assign_to_all_bots = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL
  `)

  const stmtSoftDeleteTemplate = db.prepare(`
    UPDATE bot_templates SET assign_to_all_bots = 0, deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL
  `)

  const stmtInsertRevision = db.prepare(`
    INSERT INTO bot_template_revisions (
      id, template_id, revision, name, about,
      backend, cli_harness_id, cli_model, cli_reasoning_effort,
      model, reasoning_effort, instructions,
      mcp_servers, library_skill_ids, local_skills_json, rules_json, routines_json,
      snapshot_digest, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const stmtGetRevision = db.prepare(
    'SELECT * FROM bot_template_revisions WHERE template_id = ? AND revision = ? LIMIT 1',
  )
  const stmtGetLatestRevision = db.prepare(
    'SELECT * FROM bot_template_revisions WHERE template_id = ? ORDER BY revision DESC LIMIT 1',
  )
  const stmtListRevisions = db.prepare(
    'SELECT * FROM bot_template_revisions WHERE template_id = ? ORDER BY revision DESC',
  )

  const stmtListOverridesForTemplate = db.prepare(
    'SELECT * FROM bot_template_assignments WHERE template_id = ? ORDER BY bot_id ASC',
  )
  const stmtListOverridesForBot = db.prepare(
    'SELECT * FROM bot_template_assignments WHERE bot_id = ? ORDER BY template_id ASC',
  )
  const stmtListAllOverrides = db.prepare(
    'SELECT * FROM bot_template_assignments ORDER BY template_id ASC, bot_id ASC',
  )
  const stmtUpsertOverride = db.prepare(`
    INSERT INTO bot_template_assignments (bot_id, template_id, mode, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(bot_id, template_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at
  `)
  const stmtDeleteOverride = db.prepare(
    'DELETE FROM bot_template_assignments WHERE bot_id = ? AND template_id = ?',
  )
  const stmtDeleteOverridesForTemplate = db.prepare(
    'DELETE FROM bot_template_assignments WHERE template_id = ?',
  )
  const stmtDeleteOverridesForBot = db.prepare(
    'DELETE FROM bot_template_assignments WHERE bot_id = ?',
  )

  function mintTemplateId(): string {
    return `bot-tpl-${randomBytes(6).toString('hex')}`
  }

  function mintRevisionId(): string {
    return `bot-tpl-rev-${randomBytes(6).toString('hex')}`
  }

  return {
    listActiveTemplates() {
      return stmtListActive.all().map(rowToTemplateRecord)
    },
    getTemplate(id, options) {
      const row = options?.includeDeleted ? stmtGetById.get(id) : stmtGetActiveById.get(id)
      return row ? rowToTemplateRecord(row) : null
    },
    findActiveTemplateByNormalizedName(normalizedName) {
      const row = stmtFindActiveByNormName.get(normalizedName)
      return row ? rowToTemplateRecord(row) : null
    },
    getTemplateRevision(templateId, revision) {
      const row = stmtGetRevision.get(templateId, revision)
      return row ? rowToRevisionRecord(row) : null
    },
    getLatestRevision(templateId) {
      const row = stmtGetLatestRevision.get(templateId)
      return row ? rowToRevisionRecord(row) : null
    },
    listRevisions(templateId) {
      return stmtListRevisions.all(templateId).map(rowToRevisionRecord)
    },
    createTemplate(input, options) {
      const ts = Math.floor(options?.now ?? Date.now())
      const id = options?.id?.trim() || mintTemplateId()
      const revId = mintRevisionId()
      const snapshotDigest = computeBotTemplateSnapshotDigest(input)
      const modelJson = input.model ? JSON.stringify(input.model) : null
      const mcpJson = JSON.stringify(input.mcpServers)
      const libSkillsJson = JSON.stringify(input.librarySkillIds)
      const localSkillsJson = JSON.stringify(input.localSkills)
      const rulesJson = JSON.stringify(input.rules)
      const routinesJson = JSON.stringify(input.routines)

      return withTransaction(
        db,
        () => {
          const dup = stmtFindActiveByNormName.get(input.normalizedName)
          if (dup) {
            throw new Error(`A bot template named "${String(dup.name)}" already exists.`)
          }
          stmtInsertTemplate.run(
            id,
            input.name,
            input.normalizedName,
            input.about,
            input.backend,
            input.cliHarnessId,
            input.cliModel,
            input.cliReasoningEffort,
            modelJson,
            input.reasoningEffort,
            input.instructions,
            mcpJson,
            libSkillsJson,
            localSkillsJson,
            rulesJson,
            routinesJson,
            input.assignToAllBots ? 1 : 0,
            1,
            ts,
            ts,
          )
          stmtInsertRevision.run(
            revId,
            id,
            1,
            input.name,
            input.about,
            input.backend,
            input.cliHarnessId,
            input.cliModel,
            input.cliReasoningEffort,
            modelJson,
            input.reasoningEffort,
            input.instructions,
            mcpJson,
            libSkillsJson,
            localSkillsJson,
            rulesJson,
            routinesJson,
            snapshotDigest,
            ts,
          )
          const template = rowToTemplateRecord(stmtGetById.get(id)!)
          const revision = rowToRevisionRecord(stmtGetRevision.get(id, 1)!)
          return { template, revision }
        },
        'IMMEDIATE',
      )
    },
    updateTemplate(id, input, options) {
      const ts = Math.floor(options?.now ?? Date.now())
      const snapshotDigest = computeBotTemplateSnapshotDigest(input)
      const modelJson = input.model ? JSON.stringify(input.model) : null
      const mcpJson = JSON.stringify(input.mcpServers)
      const libSkillsJson = JSON.stringify(input.librarySkillIds)
      const localSkillsJson = JSON.stringify(input.localSkills)
      const rulesJson = JSON.stringify(input.rules)
      const routinesJson = JSON.stringify(input.routines)

      return withTransaction(
        db,
        () => {
          const existingRow = stmtGetActiveById.get(id)
          if (!existingRow) return null
          const existing = rowToTemplateRecord(existingRow)
          const dup = stmtFindActiveByNormName.get(input.normalizedName)
          if (dup && String(dup.id) !== id) {
            throw new Error(`A bot template named "${String(dup.name)}" already exists.`)
          }
          const nextRevision = existing.currentRevision + 1
          const revId = mintRevisionId()

          stmtUpdateTemplate.run(
            input.name,
            input.normalizedName,
            input.about,
            input.backend,
            input.cliHarnessId,
            input.cliModel,
            input.cliReasoningEffort,
            modelJson,
            input.reasoningEffort,
            input.instructions,
            mcpJson,
            libSkillsJson,
            localSkillsJson,
            rulesJson,
            routinesJson,
            input.assignToAllBots ? 1 : 0,
            nextRevision,
            ts,
            id,
          )
          stmtInsertRevision.run(
            revId,
            id,
            nextRevision,
            input.name,
            input.about,
            input.backend,
            input.cliHarnessId,
            input.cliModel,
            input.cliReasoningEffort,
            modelJson,
            input.reasoningEffort,
            input.instructions,
            mcpJson,
            libSkillsJson,
            localSkillsJson,
            rulesJson,
            routinesJson,
            snapshotDigest,
            ts,
          )
          const template = rowToTemplateRecord(stmtGetById.get(id)!)
          const revision = rowToRevisionRecord(stmtGetRevision.get(id, nextRevision)!)
          return { template, revision }
        },
        'IMMEDIATE',
      )
    },
    setAssignToAllBots(id, assignToAllBots, options) {
      const ts = Math.floor(options?.now ?? Date.now())
      return withTransaction(
        db,
        () => {
          const existingRow = stmtGetActiveById.get(id)
          if (!existingRow) return null
          stmtUpdateAssignToAll.run(assignToAllBots ? 1 : 0, ts, id)
          const updatedRow = stmtGetActiveById.get(id)
          return updatedRow ? rowToTemplateRecord(updatedRow) : null
        },
        'IMMEDIATE',
      )
    },
    softDeleteTemplate(id, options) {
      const ts = Math.floor(options?.now ?? Date.now())
      return withTransaction(
        db,
        () => {
          const existingRow = stmtGetActiveById.get(id)
          if (!existingRow) {
            return { deleted: false, clearedOverrideCount: 0 }
          }
          const cleared = stmtDeleteOverridesForTemplate.run(id)
          const res = stmtSoftDeleteTemplate.run(ts, ts, id)
          return {
            deleted: Number(res.changes ?? 0) > 0,
            clearedOverrideCount: Number(cleared.changes ?? 0),
          }
        },
        'IMMEDIATE',
      )
    },
    listOverridesForTemplate(templateId) {
      return stmtListOverridesForTemplate.all(templateId).map(rowToOverride)
    },
    listOverridesForBot(botId) {
      return stmtListOverridesForBot.all(botId).map(rowToOverride)
    },
    listAllOverrides() {
      return stmtListAllOverrides.all().map(rowToOverride)
    },
    setBotOverrides(botId, overrides, options) {
      const ts = Math.floor(options?.now ?? Date.now())
      withTransaction(
        db,
        () => {
          for (const entry of overrides) {
            if (entry.mode === 'inherit') {
              stmtDeleteOverride.run(botId, entry.templateId)
            } else {
              stmtUpsertOverride.run(botId, entry.templateId, entry.mode, ts, ts)
            }
          }
        },
        'IMMEDIATE',
      )
    },
    deleteOverridesForBot(botId) {
      const res = stmtDeleteOverridesForBot.run(botId)
      return Number(res.changes ?? 0)
    },
  }
}
