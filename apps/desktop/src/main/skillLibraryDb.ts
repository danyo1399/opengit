/**
 * SQLite persistence layer for the profile-level Skill Library, profile-owned
 * skill attachments, per-bot tri-state inclusion overrides, and external
 * user-level skill sources inside `bots.sqlite` (schema v27+).
 *
 * Maintains external-content FTS5 virtual tables (`profile_skills_fts`,
 * `profile_skill_attachments_fts`, and `profile_external_skills_fts`) directly
 * in application write paths without SQLite triggers.
 */
import {
  normalizeSkillNameKey,
  skillContentError,
  skillNameError,
  validateSkillDescription,
  type BotAttachmentExtractionStatus,
  type BotAttachmentKind,
} from '../shared/bots'
import {
  formatLibraryAttachmentHandle,
  isValidBotSkillInclusionMode,
  isValidSharedSkillSourceKind,
  validateBotSkillAmendmentContent,
  validateBotSkillAmendmentSummary,
  type BotSkillInclusionMode,
  type ExternalSkillFileEntry,
  type ExternalSkillStatus,
  type ProfileSkillAttachmentRecord,
  type SharedSkillSourceKind,
} from '../shared/skillLibrary'
import { withTransaction, type SqliteDatabase } from './db/sqlite'

export interface ProfileSkillRowRecord {
  id: number
  name: string
  nameKey: string
  description: string
  content: string
  includeInAllBots: boolean
  createdAt: number
  updatedAt: number
  lastUsedAt: number | null
}

export interface ProfileSkillSourceRowRecord {
  id: string
  rootPath: string
  label: string
  isDefault: boolean
  enabled: boolean
  lastScannedAt: number | null
  lastError: string | null
  createdAt: number
  updatedAt: number
}

export interface ProfileExternalSkillRowRecord {
  seq: number
  id: string
  sourceId: string
  relativePath: string
  folderPath: string
  skillMdPath: string
  name: string | null
  nameKey: string | null
  description: string | null
  content: string
  status: ExternalSkillStatus
  validationError: string | null
  contentHash: string | null
  manifest: ExternalSkillFileEntry[]
  fileCount: number
  scriptCount: number
  manifestTruncated: boolean
  includeInAllBots: boolean
  discoveredAt: number
  updatedAt: number
  lastSeenAt: number | null
}

export interface BotSkillInclusionRowRecord {
  botId: string
  skillSource: SharedSkillSourceKind
  skillRefId: string
  mode: BotSkillInclusionMode
  includedAt: number | null
  updatedAt: number
  lastUsedAt: number | null
}

export interface BotSkillAmendmentRowRecord {
  botId: string
  profileSkillId: number
  summary: string
  content: string
  createdAt: number
  updatedAt: number
}

export interface UpsertBotSkillAmendmentInput {
  botId: string
  profileSkillId: number
  summary?: string | null
  content: string
  now?: number
}

export interface UpsertBotSkillAmendmentResult {
  amendment: BotSkillAmendmentRowRecord
  updated: boolean
}

export interface UpsertProfileSkillInput {
  id?: number
  name: string
  description: string
  content: string
  includeInAllBots?: boolean
  removeAttachmentIds?: readonly string[]
  now?: number
  /** Reject creating a new skill when another library skill already uses the normalized name. */
  rejectDuplicateName?: boolean
}

export interface UpsertProfileSkillResult {
  skill: ProfileSkillRowRecord
  updated: boolean
  metadataChanged: boolean
  includeInAllBotsChanged: boolean
  removedAttachments: ProfileSkillAttachmentRecord[]
}

export interface UpsertExternalSkillInput {
  id: string
  sourceId: string
  relativePath: string
  folderPath: string
  skillMdPath: string
  name: string | null
  description: string | null
  content: string
  status: ExternalSkillStatus
  validationError: string | null
  contentHash: string | null
  manifest: ExternalSkillFileEntry[]
  fileCount: number
  scriptCount: number
  manifestTruncated: boolean
  now?: number
}

export interface UpsertExternalSkillResult {
  skill: ProfileExternalSkillRowRecord
  created: boolean
  metadataChanged: boolean
  availabilityChanged: boolean
  manifestChanged: boolean
}

export interface SkillLibraryDb {
  runInTransaction<T>(fn: () => T): T

  // Profile managed skills
  listProfileSkills(options?: { query?: string; limit?: number }): ProfileSkillRowRecord[]
  searchProfileSkillsWithRank(query: string, limit?: number): Array<{ skill: ProfileSkillRowRecord; rank: number }>
  getProfileSkill(id: number): ProfileSkillRowRecord | null
  getProfileSkillByName(name: string): ProfileSkillRowRecord | null
  upsertProfileSkill(input: UpsertProfileSkillInput): UpsertProfileSkillResult
  setProfileSkillIncludeInAllBots(skillId: number, includeInAllBots: boolean, now?: number): ProfileSkillRowRecord | null
  touchProfileSkill(skillId: number, now?: number): void
  deleteProfileSkill(skillId: number): {
    skill: ProfileSkillRowRecord
    removedAttachments: ProfileSkillAttachmentRecord[]
  } | null

  // Profile skill attachments
  nextProfileAttachmentSeq(): number
  insertProfileAttachment(input: Omit<ProfileSkillAttachmentRecord, 'handle'>): ProfileSkillAttachmentRecord
  getProfileAttachment(attachmentId: string): ProfileSkillAttachmentRecord | null
  listProfileAttachments(skillId: number): ProfileSkillAttachmentRecord[]
  listAllProfileAttachments(): ProfileSkillAttachmentRecord[]
  findProfileAttachmentByHash(contentHash: string): ProfileSkillAttachmentRecord | null
  findProfileAttachmentBySkillAndHash(skillId: number, contentHash: string): ProfileSkillAttachmentRecord | null
  countProfileAttachmentPathRefs(storedPath: string): number
  countProfileThumbnailPathRefs(thumbnailPath: string): number
  updateProfileAttachmentExtraction(
    attachmentId: string,
    patch: {
      extractionStatus: BotAttachmentExtractionStatus
      extractionError?: string | null
      extractedText?: string
      imageDescription?: string
    },
  ): ProfileSkillAttachmentRecord | null
  updateProfileAttachmentThumbnailAndMedia(
    attachmentId: string,
    patch: {
      thumbnailPath?: string | null
      mediaDurationMs?: number | null
      mediaWidth?: number | null
      mediaHeight?: number | null
    },
  ): ProfileSkillAttachmentRecord | null
  deleteProfileAttachment(attachmentId: string): ProfileSkillAttachmentRecord | null

  // External skill sources
  listSources(): ProfileSkillSourceRowRecord[]
  getSource(sourceId: string): ProfileSkillSourceRowRecord | null
  getSourceByPath(rootPath: string): ProfileSkillSourceRowRecord | null
  upsertSource(input: {
    id: string
    rootPath: string
    label: string
    isDefault?: boolean
    enabled?: boolean
    now?: number
  }): ProfileSkillSourceRowRecord
  setSourceEnabled(sourceId: string, enabled: boolean, now?: number): ProfileSkillSourceRowRecord | null
  updateSourceScanState(
    sourceId: string,
    patch: { lastScannedAt: number; lastError: string | null; now?: number },
  ): ProfileSkillSourceRowRecord | null
  deleteSource(sourceId: string): { source: ProfileSkillSourceRowRecord; removedExternalSkillIds: string[] } | null

  // Discovered external skills
  listExternalSkills(options?: {
    sourceId?: string
    query?: string
    limit?: number
  }): ProfileExternalSkillRowRecord[]
  searchExternalSkillsWithRank(
    query: string,
    limit?: number,
  ): Array<{ skill: ProfileExternalSkillRowRecord; rank: number }>
  getExternalSkill(id: string): ProfileExternalSkillRowRecord | null
  getExternalSkillBySourceRelPath(sourceId: string, relativePath: string): ProfileExternalSkillRowRecord | null
  upsertExternalSkill(input: UpsertExternalSkillInput): UpsertExternalSkillResult
  markExternalSkillsMissingExcept(
    sourceId: string,
    presentRelPaths: ReadonlySet<string>,
    reason: string,
    now?: number,
  ): ProfileExternalSkillRowRecord[]
  setExternalSkillIncludeInAllBots(
    externalSkillId: string,
    includeInAllBots: boolean,
    now?: number,
  ): ProfileExternalSkillRowRecord | null

  // Per-bot tri-state inclusions
  listAllInclusions(): BotSkillInclusionRowRecord[]
  listInclusionsForBot(botId: string): BotSkillInclusionRowRecord[]
  listInclusionsForSkill(skillSource: SharedSkillSourceKind, skillRefId: string): BotSkillInclusionRowRecord[]
  getInclusion(
    botId: string,
    skillSource: SharedSkillSourceKind,
    skillRefId: string,
  ): BotSkillInclusionRowRecord | null
  setInclusionMode(
    botId: string,
    skillSource: SharedSkillSourceKind,
    skillRefId: string,
    mode: BotSkillInclusionMode,
    now?: number,
  ): BotSkillInclusionRowRecord
  touchInclusionLastUsed(
    botId: string,
    skillSource: SharedSkillSourceKind,
    skillRefId: string,
    now?: number,
  ): void
  deleteInclusionsForSkill(skillSource: SharedSkillSourceKind, skillRefId: string): number

  // Per-bot Skill Library amendments (schema v37+)
  getAmendment(botId: string, profileSkillId: number): BotSkillAmendmentRowRecord | null
  listAmendmentsForBot(botId: string): BotSkillAmendmentRowRecord[]
  listAmendmentsForSkill(profileSkillId: number): BotSkillAmendmentRowRecord[]
  listAllAmendments(): BotSkillAmendmentRowRecord[]
  upsertAmendment(input: UpsertBotSkillAmendmentInput): UpsertBotSkillAmendmentResult
  deleteAmendment(botId: string, profileSkillId: number): BotSkillAmendmentRowRecord | null

  // Profile UI state flag helpers
  getUiFlag(key: string): string | null
  setUiFlag(key: string, value: string, now?: number): void
}

function buildFtsQueries(raw: string): { strict: string; fallback: string | null } | null {
  const terms: string[] = []
  const tokenPattern = /"([^"]+)"|(\S+)/g
  let match: RegExpExecArray | null
  while ((match = tokenPattern.exec(raw)) !== null) {
    const rawTerm = (match[1] ?? match[2] ?? '').trim()
    if (!rawTerm || !/[\p{L}\p{N}]/u.test(rawTerm)) continue
    const escaped = rawTerm.replace(/"/g, '""')
    terms.push(`"${escaped}"`)
  }
  if (terms.length === 0) return null
  return {
    strict: terms.join(' '),
    fallback: terms.length > 1 ? terms.join(' OR ') : null,
  }
}

function rowToProfileSkill(row: Record<string, unknown>): ProfileSkillRowRecord {
  return {
    id: Number(row.id),
    name: String(row.name ?? ''),
    nameKey: String(row.name_key ?? ''),
    description: String(row.description ?? ''),
    content: String(row.content ?? ''),
    includeInAllBots: Number(row.include_in_all_bots ?? 0) === 1,
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    lastUsedAt: row.last_used_at === null || row.last_used_at === undefined ? null : Number(row.last_used_at),
  }
}

function rowToProfileAttachment(row: Record<string, unknown>): ProfileSkillAttachmentRecord {
  const id = String(row.id)
  const extractedText = String(row.extracted_text ?? '')
  const imageDescription = String(row.image_description ?? '')
  return {
    id,
    handle: formatLibraryAttachmentHandle(id),
    skillId: Number(row.skill_id),
    storedName: String(row.stored_name ?? ''),
    storedPath: String(row.stored_path ?? ''),
    originalPath: row.original_path === null || row.original_path === undefined ? null : String(row.original_path),
    originalName: String(row.original_name ?? ''),
    mimeType: String(row.mime_type ?? 'application/octet-stream'),
    sizeBytes: Number(row.size_bytes ?? 0),
    kind: (String(row.kind ?? 'file') as BotAttachmentKind) || 'file',
    extractionStatus: (String(row.extraction_status ?? 'pending') as BotAttachmentExtractionStatus) || 'pending',
    extractionError:
      row.extraction_error === null || row.extraction_error === undefined ? null : String(row.extraction_error),
    extractedText,
    imageDescription,
    contentHash: row.content_hash === null || row.content_hash === undefined ? null : String(row.content_hash),
    thumbnailPath: row.thumbnail_path === null || row.thumbnail_path === undefined ? null : String(row.thumbnail_path),
    mediaDurationMs:
      row.media_duration_ms === null || row.media_duration_ms === undefined ? null : Number(row.media_duration_ms),
    mediaWidth: row.media_width === null || row.media_width === undefined ? null : Number(row.media_width),
    mediaHeight: row.media_height === null || row.media_height === undefined ? null : Number(row.media_height),
    hasExtractedText: extractedText.trim().length > 0,
    hasImageDescription: imageDescription.trim().length > 0,
    createdAt: Number(row.created_at ?? 0),
  }
}

function rowToSource(row: Record<string, unknown>): ProfileSkillSourceRowRecord {
  return {
    id: String(row.id),
    rootPath: String(row.root_path ?? ''),
    label: String(row.label ?? ''),
    isDefault: Number(row.is_default ?? 0) === 1,
    enabled: Number(row.enabled ?? 1) === 1,
    lastScannedAt:
      row.last_scanned_at === null || row.last_scanned_at === undefined ? null : Number(row.last_scanned_at),
    lastError: row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  }
}

function parseManifestJson(raw: unknown): ExternalSkillFileEntry[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as ExternalSkillFileEntry[]) : []
  } catch {
    return []
  }
}

function rowToExternalSkill(row: Record<string, unknown>): ProfileExternalSkillRowRecord {
  const rawStatus = String(row.status ?? 'valid')
  const status: ExternalSkillStatus =
    rawStatus === 'invalid' || rawStatus === 'missing' ? rawStatus : 'valid'
  return {
    seq: Number(row.seq),
    id: String(row.id),
    sourceId: String(row.source_id),
    relativePath: String(row.relative_path ?? ''),
    folderPath: String(row.folder_path ?? ''),
    skillMdPath: String(row.skill_md_path ?? ''),
    name: row.name === null || row.name === undefined ? null : String(row.name),
    nameKey: row.name_key === null || row.name_key === undefined ? null : String(row.name_key),
    description: row.description === null || row.description === undefined ? null : String(row.description),
    content: String(row.content ?? ''),
    status,
    validationError:
      row.validation_error === null || row.validation_error === undefined ? null : String(row.validation_error),
    contentHash: row.content_hash === null || row.content_hash === undefined ? null : String(row.content_hash),
    manifest: parseManifestJson(row.manifest_json),
    fileCount: Number(row.file_count ?? 0),
    scriptCount: Number(row.script_count ?? 0),
    manifestTruncated: Number(row.manifest_truncated ?? 0) === 1,
    includeInAllBots: Number(row.include_in_all_bots ?? 0) === 1,
    discoveredAt: Number(row.discovered_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    lastSeenAt: row.last_seen_at === null || row.last_seen_at === undefined ? null : Number(row.last_seen_at),
  }
}

function rowToInclusion(row: Record<string, unknown>): BotSkillInclusionRowRecord {
  const rawSource = String(row.skill_source ?? 'library')
  const skillSource: SharedSkillSourceKind = rawSource === 'external' ? 'external' : 'library'
  const rawMode = String(row.mode ?? 'inherit')
  const mode: BotSkillInclusionMode = isValidBotSkillInclusionMode(rawMode) ? rawMode : 'inherit'
  return {
    botId: String(row.bot_id),
    skillSource,
    skillRefId: String(row.skill_ref_id),
    mode,
    includedAt: row.included_at === null || row.included_at === undefined ? null : Number(row.included_at),
    updatedAt: Number(row.updated_at ?? 0),
    lastUsedAt: row.last_used_at === null || row.last_used_at === undefined ? null : Number(row.last_used_at),
  }
}

function rowToAmendment(row: Record<string, unknown>): BotSkillAmendmentRowRecord {
  return {
    botId: String(row.bot_id),
    profileSkillId: Number(row.profile_skill_id),
    summary: String(row.summary ?? ''),
    content: String(row.content ?? ''),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  }
}

export function createSkillLibraryDb(db: SqliteDatabase): SkillLibraryDb {
  // Profile skills statements
  const stmtListProfileSkills = db.prepare(
    'SELECT * FROM profile_skills ORDER BY updated_at DESC, id DESC',
  )
  const stmtListProfileSkillsLimit = db.prepare(
    'SELECT * FROM profile_skills ORDER BY updated_at DESC, id DESC LIMIT ?',
  )
  const stmtGetProfileSkill = db.prepare('SELECT * FROM profile_skills WHERE id = ?')
  const stmtGetProfileSkillByKey = db.prepare('SELECT * FROM profile_skills WHERE name_key = ?')
  const stmtInsertProfileSkill = db.prepare(`
    INSERT INTO profile_skills (name, name_key, description, content, include_in_all_bots, created_at, updated_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtUpdateProfileSkill = db.prepare(`
    UPDATE profile_skills
    SET name = ?, name_key = ?, description = ?, content = ?, include_in_all_bots = ?, updated_at = ?
    WHERE id = ?
  `)
  const stmtSetProfileSkillIncludeAll = db.prepare(
    'UPDATE profile_skills SET include_in_all_bots = ?, updated_at = ? WHERE id = ?',
  )
  const stmtTouchProfileSkill = db.prepare('UPDATE profile_skills SET last_used_at = ? WHERE id = ?')
  const stmtDeleteProfileSkill = db.prepare('DELETE FROM profile_skills WHERE id = ?')
  const stmtFtsInsertProfileSkill = db.prepare(
    'INSERT INTO profile_skills_fts(rowid, content, name, description) VALUES (?, ?, ?, ?)',
  )
  const stmtFtsDeleteProfileSkill = db.prepare(
    "INSERT INTO profile_skills_fts(profile_skills_fts, rowid, content, name, description) VALUES('delete', ?, ?, ?, ?)",
  )

  // Profile skill attachments statements
  const stmtMaxProfileAttSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM profile_skill_attachments')
  const stmtInsertProfileAtt = db.prepare(`
    INSERT INTO profile_skill_attachments (
      id, skill_id, stored_name, stored_path, original_path, original_name,
      mime_type, size_bytes, kind, extraction_status, extraction_error,
      extracted_text, image_description, content_hash, thumbnail_path,
      media_duration_ms, media_width, media_height, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtGetProfileAtt = db.prepare('SELECT * FROM profile_skill_attachments WHERE id = ?')
  const stmtListProfileAttsBySkill = db.prepare(
    'SELECT * FROM profile_skill_attachments WHERE skill_id = ? ORDER BY created_at ASC, seq ASC',
  )
  const stmtListAllProfileAtts = db.prepare(
    'SELECT * FROM profile_skill_attachments ORDER BY created_at ASC, seq ASC',
  )
  const stmtFindProfileAttByHash = db.prepare(
    'SELECT * FROM profile_skill_attachments WHERE content_hash = ? ORDER BY seq ASC LIMIT 1',
  )
  const stmtFindProfileAttBySkillAndHash = db.prepare(
    'SELECT * FROM profile_skill_attachments WHERE skill_id = ? AND content_hash = ? ORDER BY seq ASC LIMIT 1',
  )
  const stmtCountProfileAttPathRefs = db.prepare(
    'SELECT COUNT(*) AS count FROM profile_skill_attachments WHERE stored_path = ?',
  )
  const stmtCountProfileThumbPathRefs = db.prepare(
    'SELECT COUNT(*) AS count FROM profile_skill_attachments WHERE thumbnail_path = ?',
  )
  const stmtUpdateProfileAttExtraction = db.prepare(`
    UPDATE profile_skill_attachments
    SET extraction_status = ?, extraction_error = ?, extracted_text = ?, image_description = ?
    WHERE id = ?
  `)
  const stmtUpdateProfileAttThumbMedia = db.prepare(`
    UPDATE profile_skill_attachments
    SET thumbnail_path = ?, media_duration_ms = ?, media_width = ?, media_height = ?
    WHERE id = ?
  `)
  const stmtDeleteProfileAtt = db.prepare('DELETE FROM profile_skill_attachments WHERE id = ?')
  const stmtFtsInsertProfileAtt = db.prepare(
    'INSERT INTO profile_skill_attachments_fts(rowid, original_name, extracted_text, image_description) VALUES (?, ?, ?, ?)',
  )
  const stmtFtsDeleteProfileAtt = db.prepare(
    "INSERT INTO profile_skill_attachments_fts(profile_skill_attachments_fts, rowid, original_name, extracted_text, image_description) VALUES('delete', ?, ?, ?, ?)",
  )

  // External skill sources statements
  const stmtListSources = db.prepare('SELECT * FROM profile_skill_sources ORDER BY is_default DESC, created_at ASC')
  const stmtGetSource = db.prepare('SELECT * FROM profile_skill_sources WHERE id = ?')
  const stmtGetSourceByPath = db.prepare('SELECT * FROM profile_skill_sources WHERE root_path = ?')
  const stmtUpsertSource = db.prepare(`
    INSERT INTO profile_skill_sources (id, root_path, label, is_default, enabled, last_scanned_at, last_error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)
    ON CONFLICT(root_path) DO UPDATE SET
      label = excluded.label,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `)
  const stmtSetSourceEnabled = db.prepare(
    'UPDATE profile_skill_sources SET enabled = ?, updated_at = ? WHERE id = ?',
  )
  const stmtUpdateSourceScan = db.prepare(
    'UPDATE profile_skill_sources SET last_scanned_at = ?, last_error = ?, updated_at = ? WHERE id = ?',
  )
  const stmtDeleteSource = db.prepare('DELETE FROM profile_skill_sources WHERE id = ?')

  // External skills statements
  const stmtListExternalSkills = db.prepare(
    'SELECT * FROM profile_external_skills ORDER BY updated_at DESC, seq DESC',
  )
  const stmtListExternalSkillsBySource = db.prepare(
    'SELECT * FROM profile_external_skills WHERE source_id = ? ORDER BY relative_path ASC, seq ASC',
  )
  const stmtGetExternalSkill = db.prepare('SELECT * FROM profile_external_skills WHERE id = ?')
  const stmtGetExternalSkillBySourceRel = db.prepare(
    'SELECT * FROM profile_external_skills WHERE source_id = ? AND relative_path = ?',
  )
  const stmtInsertExternalSkill = db.prepare(`
    INSERT INTO profile_external_skills (
      id, source_id, relative_path, folder_path, skill_md_path,
      name, name_key, description, content, status, validation_error,
      content_hash, manifest_json, file_count, script_count, manifest_truncated,
      include_in_all_bots, discovered_at, updated_at, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
  `)
  const stmtUpdateExternalSkill = db.prepare(`
    UPDATE profile_external_skills
    SET folder_path = ?, skill_md_path = ?, name = ?, name_key = ?, description = ?,
        content = ?, status = ?, validation_error = ?, content_hash = ?,
        manifest_json = ?, file_count = ?, script_count = ?, manifest_truncated = ?,
        updated_at = ?, last_seen_at = ?
    WHERE id = ?
  `)
  const stmtMarkExternalSkillMissing = db.prepare(`
    UPDATE profile_external_skills
    SET status = 'missing', validation_error = ?, updated_at = ?
    WHERE id = ?
  `)
  const stmtSetExternalSkillIncludeAll = db.prepare(
    'UPDATE profile_external_skills SET include_in_all_bots = ?, updated_at = ? WHERE id = ?',
  )
  const stmtFtsInsertExternalSkill = db.prepare(
    'INSERT INTO profile_external_skills_fts(rowid, content, name, description, relative_path) VALUES (?, ?, ?, ?, ?)',
  )
  const stmtFtsDeleteExternalSkill = db.prepare(
    "INSERT INTO profile_external_skills_fts(profile_external_skills_fts, rowid, content, name, description, relative_path) VALUES('delete', ?, ?, ?, ?, ?)",
  )

  // Per-bot inclusions statements
  const stmtListAllInclusions = db.prepare('SELECT * FROM bot_skill_inclusions')
  const stmtListInclusionsForBot = db.prepare('SELECT * FROM bot_skill_inclusions WHERE bot_id = ?')
  const stmtListInclusionsForSkill = db.prepare(
    'SELECT * FROM bot_skill_inclusions WHERE skill_source = ? AND skill_ref_id = ?',
  )
  const stmtGetInclusion = db.prepare(
    'SELECT * FROM bot_skill_inclusions WHERE bot_id = ? AND skill_source = ? AND skill_ref_id = ?',
  )
  const stmtUpsertInclusionMode = db.prepare(`
    INSERT INTO bot_skill_inclusions (bot_id, skill_source, skill_ref_id, mode, included_at, updated_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(bot_id, skill_source, skill_ref_id) DO UPDATE SET
      mode = excluded.mode,
      included_at = CASE
        WHEN excluded.mode = 'include' THEN COALESCE(bot_skill_inclusions.included_at, excluded.included_at)
        ELSE NULL
      END,
      updated_at = excluded.updated_at
  `)
  const stmtTouchInclusionLastUsed = db.prepare(`
    INSERT INTO bot_skill_inclusions (bot_id, skill_source, skill_ref_id, mode, included_at, updated_at, last_used_at)
    VALUES (?, ?, ?, 'inherit', NULL, ?, ?)
    ON CONFLICT(bot_id, skill_source, skill_ref_id) DO UPDATE SET
      last_used_at = excluded.last_used_at
  `)
  const stmtDeleteInclusionsForSkill = db.prepare(
    'DELETE FROM bot_skill_inclusions WHERE skill_source = ? AND skill_ref_id = ?',
  )

  // Per-bot Skill Library amendments statements
  const stmtGetAmendment = db.prepare(
    'SELECT * FROM bot_skill_amendments WHERE bot_id = ? AND profile_skill_id = ?',
  )
  const stmtListAmendmentsForBot = db.prepare(
    'SELECT * FROM bot_skill_amendments WHERE bot_id = ? ORDER BY updated_at DESC, profile_skill_id ASC',
  )
  const stmtListAmendmentsForSkill = db.prepare(
    'SELECT * FROM bot_skill_amendments WHERE profile_skill_id = ? ORDER BY updated_at DESC, bot_id ASC',
  )
  const stmtListAllAmendments = db.prepare(
    'SELECT * FROM bot_skill_amendments ORDER BY updated_at DESC, profile_skill_id ASC, bot_id ASC',
  )
  const stmtUpsertAmendment = db.prepare(`
    INSERT INTO bot_skill_amendments (bot_id, profile_skill_id, summary, content, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(bot_id, profile_skill_id) DO UPDATE SET
      summary = excluded.summary,
      content = excluded.content,
      updated_at = excluded.updated_at
  `)
  const stmtDeleteAmendment = db.prepare(
    'DELETE FROM bot_skill_amendments WHERE bot_id = ? AND profile_skill_id = ?',
  )

  // UI state statements (reusing existing bot_ui_state table)
  const stmtGetUiState = db.prepare('SELECT value FROM bot_ui_state WHERE key = ?')
  const stmtSetUiState = db.prepare(`
    INSERT INTO bot_ui_state (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `)

  function queryProfileSkillsFts(
    query: string,
    limit?: number,
  ): Array<{ skill: ProfileSkillRowRecord; rank: number }> {
    const queries = buildFtsQueries(query)
    if (!queries) return []
    const limitClause = limit !== undefined ? 'LIMIT ?' : ''
    const sql = `
      SELECT s.*, bm25(profile_skills_fts) AS rank
      FROM profile_skills_fts
      JOIN profile_skills s ON s.id = profile_skills_fts.rowid
      WHERE profile_skills_fts MATCH ?
      ORDER BY rank ASC, s.updated_at DESC, s.id DESC
      ${limitClause}
    `
    const run = (ftsExpr: string) => {
      const params: unknown[] = limit !== undefined ? [ftsExpr, limit] : [ftsExpr]
      try {
        return db.prepare(sql).all(...params) as Array<Record<string, unknown>>
      } catch {
        return []
      }
    }
    let rows = run(queries.strict)
    if (rows.length === 0 && queries.fallback) {
      rows = run(queries.fallback)
    }
    return rows.map((row) => ({
      skill: rowToProfileSkill(row),
      rank: Number(row.rank ?? 0),
    }))
  }

  function queryExternalSkillsFts(
    query: string,
    sourceId?: string,
    limit?: number,
  ): Array<{ skill: ProfileExternalSkillRowRecord; rank: number }> {
    const queries = buildFtsQueries(query)
    if (!queries) return []
    const whereParts = ['profile_external_skills_fts MATCH ?']
    if (sourceId) whereParts.push('e.source_id = ?')
    const limitClause = limit !== undefined ? 'LIMIT ?' : ''
    const sql = `
      SELECT e.*, bm25(profile_external_skills_fts) AS rank
      FROM profile_external_skills_fts
      JOIN profile_external_skills e ON e.seq = profile_external_skills_fts.rowid
      WHERE ${whereParts.join(' AND ')}
      ORDER BY rank ASC, e.updated_at DESC, e.seq DESC
      ${limitClause}
    `
    const run = (ftsExpr: string) => {
      const params: unknown[] = [ftsExpr]
      if (sourceId) params.push(sourceId)
      if (limit !== undefined) params.push(limit)
      try {
        return db.prepare(sql).all(...params) as Array<Record<string, unknown>>
      } catch {
        return []
      }
    }
    let rows = run(queries.strict)
    if (rows.length === 0 && queries.fallback) {
      rows = run(queries.fallback)
    }
    return rows.map((row) => ({
      skill: rowToExternalSkill(row),
      rank: Number(row.rank ?? 0),
    }))
  }

  let txDepth = 0
  let savepointCounter = 0
  function runTx<T>(fn: () => T, mode: 'DEFERRED' | 'IMMEDIATE' = 'DEFERRED'): T {
    if (txDepth > 0) {
      const sp = `sp_skilllib_${++savepointCounter}`
      db.exec(`SAVEPOINT ${sp};`)
      txDepth++
      try {
        const result = fn()
        db.exec(`RELEASE SAVEPOINT ${sp};`)
        return result
      } catch (error) {
        try {
          db.exec(`ROLLBACK TO SAVEPOINT ${sp};`)
          db.exec(`RELEASE SAVEPOINT ${sp};`)
        } catch {
          // Ignore rollback failure if outer transaction already aborted.
        }
        throw error
      } finally {
        txDepth--
      }
    }
    txDepth++
    try {
      return withTransaction(db, fn, mode)
    } finally {
      txDepth--
    }
  }

  return {
    runInTransaction<T>(fn: () => T): T {
      return runTx(fn, 'IMMEDIATE')
    },

    listProfileSkills(options = {}) {
      const query = options.query?.trim() ?? ''
      const limit =
        options.limit !== undefined && Number.isFinite(options.limit)
          ? Math.max(1, Math.min(500, Math.floor(options.limit)))
          : undefined
      if (query) {
        return queryProfileSkillsFts(query, limit).map((entry) => entry.skill)
      }
      const rows = limit !== undefined ? stmtListProfileSkillsLimit.all(limit) : stmtListProfileSkills.all()
      return rows.map(rowToProfileSkill)
    },

    searchProfileSkillsWithRank(query, limit) {
      const trimmed = query.trim()
      if (!trimmed) return []
      return queryProfileSkillsFts(trimmed, limit)
    },

    getProfileSkill(id) {
      if (!Number.isInteger(id) || id <= 0) return null
      const row = stmtGetProfileSkill.get(id)
      return row ? rowToProfileSkill(row) : null
    },

    getProfileSkillByName(name) {
      const key = normalizeSkillNameKey(name)
      if (!key) return null
      const row = stmtGetProfileSkillByKey.get(key)
      return row ? rowToProfileSkill(row) : null
    },

    upsertProfileSkill(input) {
      const nameErr = skillNameError(input.name ?? '')
      if (nameErr) throw new Error(nameErr)
      const descResult = validateSkillDescription(input.description ?? '')
      if (!descResult.ok) throw new Error(descResult.error)
      const contentErr = skillContentError(input.content)
      if (contentErr) throw new Error(contentErr)

      const now = input.now ?? Date.now()
      const name = input.name.trim()
      const nameKey = normalizeSkillNameKey(name)
      const description = descResult.description
      const content = input.content.trim()

      const removeIds: string[] = []
      if (input.removeAttachmentIds) {
        const seen = new Set<string>()
        for (const rawId of input.removeAttachmentIds) {
          const clean = typeof rawId === 'string' ? rawId.trim() : ''
          if (!clean) throw new Error('Invalid removeAttachmentIds: every attachment ID must be a non-empty string.')
          if (!seen.has(clean)) {
            seen.add(clean)
            removeIds.push(clean)
          }
        }
      }

      return runTx(() => {
        let existing: ProfileSkillRowRecord | null = null
        if (input.id !== undefined) {
          const targetId = Math.floor(input.id)
          const row = stmtGetProfileSkill.get(targetId)
          if (!row) throw new Error(`Library skill #${targetId} was not found.`)
          existing = rowToProfileSkill(row)
          const byKey = stmtGetProfileSkillByKey.get(nameKey)
          if (byKey && Number(byKey.id) !== existing.id) {
            throw new Error(`A library skill named "${name}" already exists.`)
          }
        } else {
          const byKey = stmtGetProfileSkillByKey.get(nameKey)
          if (byKey) {
            if (input.rejectDuplicateName) {
              throw new Error(`A library skill named "${name}" already exists.`)
            }
            existing = rowToProfileSkill(byKey)
          }
        }

        // Validate all removeAttachmentIds belong to this skill before mutating anything.
        const toRemove: Array<{ row: Record<string, unknown>; record: ProfileSkillAttachmentRecord }> = []
        for (const attId of removeIds) {
          const row = stmtGetProfileAtt.get(attId)
          if (!row) throw new Error(`Library attachment "${attId}" was not found.`)
          if (!existing || Number(row.skill_id) !== existing.id) {
            throw new Error(`Library attachment "${attId}" does not belong to library skill "${name}".`)
          }
          toRemove.push({ row, record: rowToProfileAttachment(row) })
        }

        let skill: ProfileSkillRowRecord
        let updated: boolean
        let metadataChanged: boolean
        let includeInAllBotsChanged: boolean

        if (existing) {
          updated = true
          const nextIncludeAll =
            input.includeInAllBots !== undefined ? Boolean(input.includeInAllBots) : existing.includeInAllBots
          includeInAllBotsChanged = nextIncludeAll !== existing.includeInAllBots
          metadataChanged =
            existing.name !== name || existing.description !== description || existing.content !== content
          const nextUpdatedAt = metadataChanged || includeInAllBotsChanged ? now : existing.updatedAt
          if (metadataChanged || includeInAllBotsChanged) {
            stmtFtsDeleteProfileSkill.run(existing.id, existing.content, existing.name, existing.description)
            stmtUpdateProfileSkill.run(
              name,
              nameKey,
              description,
              content,
              nextIncludeAll ? 1 : 0,
              nextUpdatedAt,
              existing.id,
            )
            stmtFtsInsertProfileSkill.run(existing.id, content, name, description)
          }
          skill = {
            ...existing,
            name,
            nameKey,
            description,
            content,
            includeInAllBots: nextIncludeAll,
            updatedAt: nextUpdatedAt,
          }
        } else {
          updated = false
          metadataChanged = true
          const includeInAllBots = Boolean(input.includeInAllBots)
          includeInAllBotsChanged = includeInAllBots
          const res = stmtInsertProfileSkill.run(
            name,
            nameKey,
            description,
            content,
            includeInAllBots ? 1 : 0,
            now,
            now,
            null,
          )
          const id = Number(res.lastInsertRowid)
          stmtFtsInsertProfileSkill.run(id, content, name, description)
          skill = {
            id,
            name,
            nameKey,
            description,
            content,
            includeInAllBots,
            createdAt: now,
            updatedAt: now,
            lastUsedAt: null,
          }
        }

        const removedAttachments: ProfileSkillAttachmentRecord[] = []
        for (const entry of toRemove) {
          stmtFtsDeleteProfileAtt.run(
            Number(entry.row.seq),
            String(entry.row.original_name ?? ''),
            String(entry.row.extracted_text ?? ''),
            String(entry.row.image_description ?? ''),
          )
          stmtDeleteProfileAtt.run(entry.record.id)
          removedAttachments.push(entry.record)
        }

        return {
          skill,
          updated,
          metadataChanged,
          includeInAllBotsChanged,
          removedAttachments,
        }
      }, 'IMMEDIATE')
    },

    setProfileSkillIncludeInAllBots(skillId, includeInAllBots, now = Date.now()) {
      return runTx(() => {
        const row = stmtGetProfileSkill.get(skillId)
        if (!row) return null
        const current = rowToProfileSkill(row)
        stmtSetProfileSkillIncludeAll.run(includeInAllBots ? 1 : 0, now, skillId)
        return { ...current, includeInAllBots, updatedAt: now }
      }, 'IMMEDIATE')
    },

    touchProfileSkill(skillId, now = Date.now()) {
      stmtTouchProfileSkill.run(now, skillId)
    },

    deleteProfileSkill(skillId) {
      if (!Number.isInteger(skillId) || skillId <= 0) return null
      return runTx(() => {
        const row = stmtGetProfileSkill.get(skillId)
        if (!row) return null
        const skill = rowToProfileSkill(row)
        const attRows = stmtListProfileAttsBySkill.all(skillId)
        const removedAttachments: ProfileSkillAttachmentRecord[] = []
        for (const attRow of attRows) {
          stmtFtsDeleteProfileAtt.run(
            Number(attRow.seq),
            String(attRow.original_name ?? ''),
            String(attRow.extracted_text ?? ''),
            String(attRow.image_description ?? ''),
          )
          removedAttachments.push(rowToProfileAttachment(attRow))
        }
        stmtDeleteInclusionsForSkill.run('library', String(skillId))
        stmtFtsDeleteProfileSkill.run(skill.id, skill.content, skill.name, skill.description)
        stmtDeleteProfileSkill.run(skillId)
        return { skill, removedAttachments }
      }, 'IMMEDIATE')
    },

    nextProfileAttachmentSeq() {
      const row = stmtMaxProfileAttSeq.get()
      return Number(row?.max_seq ?? 0) + 1
    },

    insertProfileAttachment(input) {
      return runTx(() => {
        const res = stmtInsertProfileAtt.run(
          input.id,
          input.skillId,
          input.storedName,
          input.storedPath,
          input.originalPath,
          input.originalName,
          input.mimeType,
          input.sizeBytes,
          input.kind,
          input.extractionStatus,
          input.extractionError,
          input.extractedText,
          input.imageDescription,
          input.contentHash ?? null,
          input.thumbnailPath ?? null,
          input.mediaDurationMs ?? null,
          input.mediaWidth ?? null,
          input.mediaHeight ?? null,
          input.createdAt,
        )
        const seq = Number(res.lastInsertRowid)
        stmtFtsInsertProfileAtt.run(seq, input.originalName, input.extractedText, input.imageDescription)
        return {
          ...input,
          handle: formatLibraryAttachmentHandle(input.id),
          hasExtractedText: input.extractedText.trim().length > 0,
          hasImageDescription: input.imageDescription.trim().length > 0,
        }
      }, 'IMMEDIATE')
    },

    getProfileAttachment(attachmentId) {
      const row = stmtGetProfileAtt.get(attachmentId)
      return row ? rowToProfileAttachment(row) : null
    },

    listProfileAttachments(skillId) {
      return stmtListProfileAttsBySkill.all(skillId).map(rowToProfileAttachment)
    },

    listAllProfileAttachments() {
      return stmtListAllProfileAtts.all().map(rowToProfileAttachment)
    },

    findProfileAttachmentByHash(contentHash) {
      const row = stmtFindProfileAttByHash.get(contentHash)
      return row ? rowToProfileAttachment(row) : null
    },

    findProfileAttachmentBySkillAndHash(skillId, contentHash) {
      const row = stmtFindProfileAttBySkillAndHash.get(skillId, contentHash)
      return row ? rowToProfileAttachment(row) : null
    },

    countProfileAttachmentPathRefs(storedPath) {
      const row = stmtCountProfileAttPathRefs.get(storedPath)
      return Number(row?.count ?? 0)
    },

    countProfileThumbnailPathRefs(thumbnailPath) {
      const row = stmtCountProfileThumbPathRefs.get(thumbnailPath)
      return Number(row?.count ?? 0)
    },

    updateProfileAttachmentExtraction(attachmentId, patch) {
      return runTx(() => {
        const existing = stmtGetProfileAtt.get(attachmentId)
        if (!existing) return null
        const seq = Number(existing.seq)
        const originalName = String(existing.original_name ?? '')
        const oldText = String(existing.extracted_text ?? '')
        const oldDesc = String(existing.image_description ?? '')
        const nextText = patch.extractedText !== undefined ? patch.extractedText : oldText
        const nextDesc = patch.imageDescription !== undefined ? patch.imageDescription : oldDesc
        const nextError =
          patch.extractionError !== undefined
            ? patch.extractionError
            : existing.extraction_error === null
              ? null
              : String(existing.extraction_error)

        stmtFtsDeleteProfileAtt.run(seq, originalName, oldText, oldDesc)
        stmtUpdateProfileAttExtraction.run(patch.extractionStatus, nextError, nextText, nextDesc, attachmentId)
        stmtFtsInsertProfileAtt.run(seq, originalName, nextText, nextDesc)
        const updated = stmtGetProfileAtt.get(attachmentId)
        return updated ? rowToProfileAttachment(updated) : null
      }, 'IMMEDIATE')
    },

    updateProfileAttachmentThumbnailAndMedia(attachmentId, patch) {
      return runTx(() => {
        const existing = stmtGetProfileAtt.get(attachmentId)
        if (!existing) return null
        const nextThumb =
          patch.thumbnailPath !== undefined
            ? patch.thumbnailPath
            : existing.thumbnail_path === null
              ? null
              : String(existing.thumbnail_path)
        const nextDur =
          patch.mediaDurationMs !== undefined
            ? patch.mediaDurationMs
            : existing.media_duration_ms === null
              ? null
              : Number(existing.media_duration_ms)
        const nextW =
          patch.mediaWidth !== undefined
            ? patch.mediaWidth
            : existing.media_width === null
              ? null
              : Number(existing.media_width)
        const nextH =
          patch.mediaHeight !== undefined
            ? patch.mediaHeight
            : existing.media_height === null
              ? null
              : Number(existing.media_height)
        stmtUpdateProfileAttThumbMedia.run(nextThumb, nextDur, nextW, nextH, attachmentId)
        const updated = stmtGetProfileAtt.get(attachmentId)
        return updated ? rowToProfileAttachment(updated) : null
      }, 'IMMEDIATE')
    },

    deleteProfileAttachment(attachmentId) {
      return runTx(() => {
        const existing = stmtGetProfileAtt.get(attachmentId)
        if (!existing) return null
        stmtFtsDeleteProfileAtt.run(
          Number(existing.seq),
          String(existing.original_name ?? ''),
          String(existing.extracted_text ?? ''),
          String(existing.image_description ?? ''),
        )
        stmtDeleteProfileAtt.run(attachmentId)
        return rowToProfileAttachment(existing)
      }, 'IMMEDIATE')
    },

    // External skill sources
    listSources() {
      return stmtListSources.all().map(rowToSource)
    },

    getSource(sourceId) {
      const row = stmtGetSource.get(sourceId)
      return row ? rowToSource(row) : null
    },

    getSourceByPath(rootPath) {
      const row = stmtGetSourceByPath.get(rootPath)
      return row ? rowToSource(row) : null
    },

    upsertSource(input) {
      const now = input.now ?? Date.now()
      return runTx(() => {
        stmtUpsertSource.run(
          input.id,
          input.rootPath,
          input.label,
          input.isDefault ? 1 : 0,
          input.enabled !== false ? 1 : 0,
          now,
          now,
        )
        const row = stmtGetSourceByPath.get(input.rootPath)
        if (!row) throw new Error('Failed to persist external skill source.')
        return rowToSource(row)
      }, 'IMMEDIATE')
    },

    setSourceEnabled(sourceId, enabled, now = Date.now()) {
      return runTx(() => {
        const existing = stmtGetSource.get(sourceId)
        if (!existing) return null
        stmtSetSourceEnabled.run(enabled ? 1 : 0, now, sourceId)
        const updated = stmtGetSource.get(sourceId)
        return updated ? rowToSource(updated) : null
      }, 'IMMEDIATE')
    },

    updateSourceScanState(sourceId, patch) {
      return runTx(() => {
        const existing = stmtGetSource.get(sourceId)
        if (!existing) return null
        stmtUpdateSourceScan.run(patch.lastScannedAt, patch.lastError, patch.now ?? patch.lastScannedAt, sourceId)
        const updated = stmtGetSource.get(sourceId)
        return updated ? rowToSource(updated) : null
      }, 'IMMEDIATE')
    },

    deleteSource(sourceId) {
      return runTx(() => {
        const existing = stmtGetSource.get(sourceId)
        if (!existing) return null
        const source = rowToSource(existing)
        const skillRows = stmtListExternalSkillsBySource.all(sourceId)
        const removedExternalSkillIds: string[] = []
        for (const skillRow of skillRows) {
          const extId = String(skillRow.id)
          removedExternalSkillIds.push(extId)
          stmtFtsDeleteExternalSkill.run(
            Number(skillRow.seq),
            String(skillRow.content ?? ''),
            skillRow.name === null || skillRow.name === undefined ? null : String(skillRow.name),
            skillRow.description === null || skillRow.description === undefined ? null : String(skillRow.description),
            String(skillRow.relative_path ?? ''),
          )
          stmtDeleteInclusionsForSkill.run('external', extId)
        }
        stmtDeleteSource.run(sourceId)
        return { source, removedExternalSkillIds }
      }, 'IMMEDIATE')
    },

    // External skills
    listExternalSkills(options = {}) {
      const query = options.query?.trim() ?? ''
      const limit =
        options.limit !== undefined && Number.isFinite(options.limit)
          ? Math.max(1, Math.min(500, Math.floor(options.limit)))
          : undefined
      if (query) {
        return queryExternalSkillsFts(query, options.sourceId, limit).map((e) => e.skill)
      }
      const rows = options.sourceId
        ? stmtListExternalSkillsBySource.all(options.sourceId)
        : stmtListExternalSkills.all()
      const mapped = rows.map(rowToExternalSkill)
      return limit !== undefined ? mapped.slice(0, limit) : mapped
    },

    searchExternalSkillsWithRank(query, limit) {
      const trimmed = query.trim()
      if (!trimmed) return []
      return queryExternalSkillsFts(trimmed, undefined, limit)
    },

    getExternalSkill(id) {
      const row = stmtGetExternalSkill.get(id)
      return row ? rowToExternalSkill(row) : null
    },

    getExternalSkillBySourceRelPath(sourceId, relativePath) {
      const row = stmtGetExternalSkillBySourceRel.get(sourceId, relativePath)
      return row ? rowToExternalSkill(row) : null
    },

    upsertExternalSkill(input) {
      const now = input.now ?? Date.now()
      const nameKey = input.name ? normalizeSkillNameKey(input.name) : null
      const manifestJson = JSON.stringify(input.manifest)
      return runTx(() => {
        const existingRow = stmtGetExternalSkillBySourceRel.get(input.sourceId, input.relativePath)
        if (!existingRow) {
          const res = stmtInsertExternalSkill.run(
            input.id,
            input.sourceId,
            input.relativePath,
            input.folderPath,
            input.skillMdPath,
            input.name,
            nameKey,
            input.description,
            input.content,
            input.status,
            input.validationError,
            input.contentHash,
            manifestJson,
            input.fileCount,
            input.scriptCount,
            input.manifestTruncated ? 1 : 0,
            now,
            now,
            now,
          )
          const seq = Number(res.lastInsertRowid)
          stmtFtsInsertExternalSkill.run(seq, input.content, input.name, input.description, input.relativePath)
          const created = stmtGetExternalSkill.get(input.id)
          return {
            skill: rowToExternalSkill(created!),
            created: true,
            metadataChanged: true,
            availabilityChanged: input.status === 'valid',
            manifestChanged: true,
          }
        }

        const existing = rowToExternalSkill(existingRow)
        const metadataChanged =
          existing.name !== input.name ||
          existing.description !== input.description ||
          existing.content !== input.content
        const availabilityChanged = existing.status !== input.status
        const oldManifestJson = String(existingRow.manifest_json ?? '[]')
        const manifestChanged =
          oldManifestJson !== manifestJson ||
          existing.fileCount !== input.fileCount ||
          existing.scriptCount !== input.scriptCount ||
          existing.manifestTruncated !== input.manifestTruncated
        const validationChanged = existing.validationError !== input.validationError
        const contentHashChanged = existing.contentHash !== input.contentHash
        const pathChanged =
          existing.folderPath !== input.folderPath || existing.skillMdPath !== input.skillMdPath
        const nextUpdatedAt = metadataChanged || availabilityChanged ? now : existing.updatedAt

        if (
          metadataChanged ||
          availabilityChanged ||
          manifestChanged ||
          validationChanged ||
          contentHashChanged ||
          pathChanged
        ) {
          stmtFtsDeleteExternalSkill.run(
            existing.seq,
            existing.content,
            existing.name,
            existing.description,
            existing.relativePath,
          )
          stmtUpdateExternalSkill.run(
            input.folderPath,
            input.skillMdPath,
            input.name,
            nameKey,
            input.description,
            input.content,
            input.status,
            input.validationError,
            input.contentHash,
            manifestJson,
            input.fileCount,
            input.scriptCount,
            input.manifestTruncated ? 1 : 0,
            nextUpdatedAt,
            now,
            existing.id,
          )
          stmtFtsInsertExternalSkill.run(
            existing.seq,
            input.content,
            input.name,
            input.description,
            existing.relativePath,
          )
        } else {
          // Only bump last_seen_at without touching updated_at or FTS
          db.prepare('UPDATE profile_external_skills SET last_seen_at = ? WHERE id = ?').run(now, existing.id)
        }

        const updatedRow = stmtGetExternalSkill.get(existing.id)
        return {
          skill: rowToExternalSkill(updatedRow!),
          created: false,
          metadataChanged,
          availabilityChanged,
          manifestChanged,
        }
      }, 'IMMEDIATE')
    },

    markExternalSkillsMissingExcept(sourceId, presentRelPaths, reason, now = Date.now()) {
      return runTx(() => {
        const rows = stmtListExternalSkillsBySource.all(sourceId).map(rowToExternalSkill)
        const newlyMissing: ProfileExternalSkillRowRecord[] = []
        for (const skill of rows) {
          if (presentRelPaths.has(skill.relativePath)) continue
          if (skill.status === 'missing' && skill.validationError === reason) continue
          const wasValid = skill.status === 'valid'
          stmtMarkExternalSkillMissing.run(reason, now, skill.id)
          const updated: ProfileExternalSkillRowRecord = {
            ...skill,
            status: 'missing',
            validationError: reason,
            updatedAt: now,
          }
          if (wasValid || skill.status !== 'missing') {
            newlyMissing.push(updated)
          }
        }
        return newlyMissing
      }, 'IMMEDIATE')
    },

    setExternalSkillIncludeInAllBots(externalSkillId, includeInAllBots, now = Date.now()) {
      return runTx(() => {
        const existing = stmtGetExternalSkill.get(externalSkillId)
        if (!existing) return null
        stmtSetExternalSkillIncludeAll.run(includeInAllBots ? 1 : 0, now, externalSkillId)
        const updated = stmtGetExternalSkill.get(externalSkillId)
        return updated ? rowToExternalSkill(updated) : null
      }, 'IMMEDIATE')
    },

    // Inclusions
    listAllInclusions() {
      return stmtListAllInclusions.all().map(rowToInclusion)
    },

    listInclusionsForBot(botId) {
      return stmtListInclusionsForBot.all(botId).map(rowToInclusion)
    },

    listInclusionsForSkill(skillSource, skillRefId) {
      return stmtListInclusionsForSkill.all(skillSource, skillRefId).map(rowToInclusion)
    },

    getInclusion(botId, skillSource, skillRefId) {
      const row = stmtGetInclusion.get(botId, skillSource, skillRefId)
      return row ? rowToInclusion(row) : null
    },

    setInclusionMode(botId, skillSource, skillRefId, mode, now = Date.now()) {
      if (!isValidSharedSkillSourceKind(skillSource)) {
        throw new Error(`Invalid skill source: ${String(skillSource)}`)
      }
      if (!isValidBotSkillInclusionMode(mode)) {
        throw new Error(`Invalid inclusion mode: ${String(mode)}`)
      }
      return runTx(() => {
        const includedAt = mode === 'include' ? now : null
        stmtUpsertInclusionMode.run(botId, skillSource, skillRefId, mode, includedAt, now)
        const row = stmtGetInclusion.get(botId, skillSource, skillRefId)
        return rowToInclusion(row!)
      }, 'IMMEDIATE')
    },

    touchInclusionLastUsed(botId, skillSource, skillRefId, now = Date.now()) {
      if (!isValidSharedSkillSourceKind(skillSource)) return
      stmtTouchInclusionLastUsed.run(botId, skillSource, skillRefId, now, now)
    },

    deleteInclusionsForSkill(skillSource, skillRefId) {
      const res = stmtDeleteInclusionsForSkill.run(skillSource, skillRefId)
      return Number(res.changes)
    },

    // Per-bot Skill Library amendments
    getAmendment(botId, profileSkillId) {
      if (!botId || !Number.isInteger(profileSkillId) || profileSkillId <= 0) return null
      const row = stmtGetAmendment.get(botId, profileSkillId)
      return row ? rowToAmendment(row) : null
    },

    listAmendmentsForBot(botId) {
      if (!botId) return []
      return stmtListAmendmentsForBot.all(botId).map(rowToAmendment)
    },

    listAmendmentsForSkill(profileSkillId) {
      if (!Number.isInteger(profileSkillId) || profileSkillId <= 0) return []
      return stmtListAmendmentsForSkill.all(profileSkillId).map(rowToAmendment)
    },

    listAllAmendments() {
      return stmtListAllAmendments.all().map(rowToAmendment)
    },

    upsertAmendment(input) {
      if (!input.botId || !input.botId.trim()) {
        throw new Error('botId is required for skill amendment.')
      }
      if (!Number.isInteger(input.profileSkillId) || input.profileSkillId <= 0) {
        throw new Error('profileSkillId must be a positive integer.')
      }
      const contentCheck = validateBotSkillAmendmentContent(input.content)
      if (!contentCheck.ok) throw new Error(contentCheck.error)
      const summaryCheck = validateBotSkillAmendmentSummary(input.summary)
      if (!summaryCheck.ok) throw new Error(summaryCheck.error)
      const now = input.now ?? Date.now()
      return runTx(() => {
        const existing = stmtGetAmendment.get(input.botId, input.profileSkillId)
        stmtUpsertAmendment.run(
          input.botId,
          input.profileSkillId,
          summaryCheck.summary,
          contentCheck.content,
          now,
          now,
        )
        const saved = stmtGetAmendment.get(input.botId, input.profileSkillId)
        return {
          amendment: rowToAmendment(saved!),
          updated: Boolean(existing),
        }
      }, 'IMMEDIATE')
    },

    deleteAmendment(botId, profileSkillId) {
      if (!botId || !Number.isInteger(profileSkillId) || profileSkillId <= 0) return null
      return runTx(() => {
        const existing = stmtGetAmendment.get(botId, profileSkillId)
        if (!existing) return null
        stmtDeleteAmendment.run(botId, profileSkillId)
        return rowToAmendment(existing)
      }, 'IMMEDIATE')
    },

    getUiFlag(key) {
      const row = stmtGetUiState.get(key)
      return row && typeof row.value === 'string' ? row.value : null
    },

    setUiFlag(key, value, now = Date.now()) {
      stmtSetUiState.run(key, value, now)
    },
  }
}
