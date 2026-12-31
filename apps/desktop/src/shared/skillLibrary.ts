/**
 * Profile-level Skill Library, Include-in-all-bots tri-state overrides, and
 * read-only External user-level skill sources (shared types, handle helpers,
 * and validation). Free of Node, Electron, and DOM APIs.
 */
import type { AgentAttachment, AgentAttachmentKind } from './agentChat'
import {
  BOT_MEDIA_PROTOCOL,
  BOT_SKILL_NAME_MAX_CHARS,
  BOT_SKILL_NAME_PATTERN,
  normalizeSkillDescription,
  type BotAttachmentExtractionStatus,
  type BotKnowledgeItem,
  type BotSkillScriptRuntime,
} from './bots'

export type SkillSourceKind = 'local' | 'library' | 'external'
export type SharedSkillSourceKind = Exclude<SkillSourceKind, 'local'>
export type BotSkillInclusionMode = 'inherit' | 'include' | 'exclude'
export type ExternalSkillStatus = 'valid' | 'invalid' | 'missing'
export type ExternalSkillRuntimeKind = BotSkillScriptRuntime | 'shebang' | 'binary'

export const SKILL_HANDLE_PREFIX_LOCAL = 'local:'
export const SKILL_HANDLE_PREFIX_LIBRARY = 'library:'
export const SKILL_HANDLE_PREFIX_EXTERNAL = 'external:'
export const LIBRARY_ATTACHMENT_HANDLE_PREFIX = 'libatt:'
export const EXTERNAL_FILE_HANDLE_PREFIX = 'extfile:'

/** Agent Skills standard upper bound for external third-party SKILL.md descriptions. */
export const EXTERNAL_SKILL_DESCRIPTION_MAX_CHARS = 1_024
/** Bounded external bundle manifest limits (FR-19, TR-10). */
export const EXTERNAL_SKILL_MAX_FILES = 500
export const EXTERNAL_SKILL_MAX_DEPTH = 10
export const EXTERNAL_SKILL_MAX_SKILL_MD_BYTES = 2 * 1024 * 1024
export const EXTERNAL_SKILL_MAX_STAGE_TOTAL_BYTES = 100 * 1024 * 1024
export const EXTERNAL_SKILL_MAX_INLINE_TEXT_BYTES = 512 * 1024
export const EXTERNAL_SKILL_MAX_SCAN_DEPTH = 4
export const EXTERNAL_SKILL_MAX_BUNDLES_PER_SOURCE = 500

/** Validation caps for removable per-bot Skill Library amendments. */
export const BOT_SKILL_AMENDMENT_CONTENT_MAX_CHARS = 65_536
export const BOT_SKILL_AMENDMENT_SUMMARY_MAX_CHARS = 240

export const EXTERNAL_SKILL_IGNORED_DIR_NAMES: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  '.DS_Store',
  '__pycache__',
])

// eslint-disable-next-line no-control-regex
const EXTERNAL_DESC_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/

export function isValidSkillSourceKind(value: unknown): value is SkillSourceKind {
  return value === 'local' || value === 'library' || value === 'external'
}

export function isValidSharedSkillSourceKind(value: unknown): value is SharedSkillSourceKind {
  return value === 'library' || value === 'external'
}

export function isValidBotSkillInclusionMode(value: unknown): value is BotSkillInclusionMode {
  return value === 'inherit' || value === 'include' || value === 'exclude'
}

/** Build canonical unambiguous handle for a skill across local/library/external namespaces. */
export function formatSkillHandle(source: SkillSourceKind, id: string | number): string {
  const clean = String(id).trim()
  if (source === 'local') return `${SKILL_HANDLE_PREFIX_LOCAL}${clean}`
  if (source === 'library') return `${SKILL_HANDLE_PREFIX_LIBRARY}${clean}`
  return `${SKILL_HANDLE_PREFIX_EXTERNAL}${clean}`
}

/** Parse a prefixed skill handle (`local:<id>`, `library:<id>`, `external:<id>`), or return `null`. */
export function parseSkillHandle(raw: string): { source: SkillSourceKind; id: string } | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith(SKILL_HANDLE_PREFIX_LOCAL)) {
    const id = trimmed.slice(SKILL_HANDLE_PREFIX_LOCAL.length).trim()
    return /^\d+$/.test(id) && Number(id) > 0 ? { source: 'local', id } : null
  }
  if (trimmed.startsWith(SKILL_HANDLE_PREFIX_LIBRARY)) {
    const id = trimmed.slice(SKILL_HANDLE_PREFIX_LIBRARY.length).trim()
    return /^\d+$/.test(id) && Number(id) > 0 ? { source: 'library', id } : null
  }
  if (trimmed.startsWith(SKILL_HANDLE_PREFIX_EXTERNAL)) {
    const id = trimmed.slice(SKILL_HANDLE_PREFIX_EXTERNAL.length).trim()
    return id && !/[\s/\\]/.test(id) ? { source: 'external', id } : null
  }
  return null
}

/** Canonical unambiguous attachment handle for a profile Skill Library attachment. */
export function formatLibraryAttachmentHandle(attachmentId: string): string {
  return `${LIBRARY_ATTACHMENT_HANDLE_PREFIX}${attachmentId.trim()}`
}

/** Parse a `libatt:<id>` handle, returning the underlying attachment ID or `null`. */
export function parseLibraryAttachmentHandle(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith(LIBRARY_ATTACHMENT_HANDLE_PREFIX)) return null
  const id = trimmed.slice(LIBRARY_ATTACHMENT_HANDLE_PREFIX.length).trim()
  return id && !id.includes('/') && !id.includes('\\') && !id.includes('..') ? id : null
}

/**
 * Validate and normalize a POSIX relative path inside an external skill bundle.
 * Rejects absolute paths, Windows drive letters, traversal (`..`), NUL/control
 * characters, and VCS metadata segments (`.git`, `.hg`, `.svn`).
 */
export function normalizeExternalRelativePath(raw: string): string | null {
  if (typeof raw !== 'string') return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(raw)) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return null
  if (/^[a-zA-Z]:/.test(trimmed)) return null
  const posix = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '')
  if (!posix || posix.startsWith('/') || posix.endsWith('/')) return null
  const parts = posix.split('/')
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return null
    if (part === '.git' || part === '.hg' || part === '.svn') return null
  }
  return parts.join('/')
}

/** Canonical unambiguous file handle for a file inside an external skill bundle. */
export function formatExternalFileHandle(externalSkillId: string, relativePath: string): string {
  const cleanRel = normalizeExternalRelativePath(relativePath) ?? relativePath.trim()
  return `${EXTERNAL_FILE_HANDLE_PREFIX}${externalSkillId.trim()}:${cleanRel}`
}

/** Parse an `extfile:<externalSkillId>:<relativePath>` handle, returning validated parts or `null`. */
export function parseExternalFileHandle(
  raw: string,
): { externalSkillId: string; relativePath: string } | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith(EXTERNAL_FILE_HANDLE_PREFIX)) return null
  const rest = trimmed.slice(EXTERNAL_FILE_HANDLE_PREFIX.length)
  const sep = rest.indexOf(':')
  if (sep <= 0) return null
  const externalSkillId = rest.slice(0, sep).trim()
  const rawRel = rest.slice(sep + 1)
  if (!externalSkillId || /[\s/\\]/.test(externalSkillId)) return null
  const relativePath = normalizeExternalRelativePath(rawRel)
  if (!relativePath) return null
  return { externalSkillId, relativePath }
}

/** Validate an external Agent Skills `SKILL.md` description (single-line normalized, <= 1024 chars). */
export function validateExternalSkillDescription(
  description: unknown,
): { ok: true; description: string } | { ok: false; error: string; normalized: string } {
  if (typeof description !== 'string') {
    return { ok: false, error: 'External skill description is required in SKILL.md frontmatter.', normalized: '' }
  }
  const normalized = normalizeSkillDescription(description)
  if (EXTERNAL_DESC_CONTROL_RE.test(description)) {
    return { ok: false, error: 'External skill description cannot contain control characters.', normalized }
  }
  if (!normalized) {
    return { ok: false, error: 'External skill description is required in SKILL.md frontmatter.', normalized: '' }
  }
  if (normalized.length > EXTERNAL_SKILL_DESCRIPTION_MAX_CHARS) {
    return {
      ok: false,
      error: `External skill description exceeds ${EXTERNAL_SKILL_DESCRIPTION_MAX_CHARS} characters (${normalized.length}/${EXTERNAL_SKILL_DESCRIPTION_MAX_CHARS}).`,
      normalized,
    }
  }
  return { ok: true, description: normalized }
}

/** Validate an external Agent Skills `name` field per Agent Skills conventions. */
export function validateExternalSkillName(
  name: unknown,
): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof name !== 'string') {
    return { ok: false, error: 'External skill name is required in SKILL.md frontmatter.' }
  }
  const trimmed = name.trim()
  if (!trimmed) {
    return { ok: false, error: 'External skill name is required in SKILL.md frontmatter.' }
  }
  if (trimmed.length > BOT_SKILL_NAME_MAX_CHARS) {
    return { ok: false, error: `External skill name must be ${BOT_SKILL_NAME_MAX_CHARS} characters or fewer.` }
  }
  if (!BOT_SKILL_NAME_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error:
        'External skill name must use lowercase letters, digits, and single hyphens (no leading, trailing, or consecutive hyphens).',
    }
  }
  return { ok: true, name: trimmed }
}

// eslint-disable-next-line no-control-regex
const AMENDMENT_CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g

/**
 * Validate required Markdown content for a per-bot Skill Library amendment
 * (non-empty trimmed Markdown, <= `BOT_SKILL_AMENDMENT_CONTENT_MAX_CHARS` = 65,536 chars).
 */
export function validateBotSkillAmendmentContent(
  content: unknown,
): { ok: true; content: string } | { ok: false; error: string } {
  if (typeof content !== 'string') {
    return { ok: false, error: 'Amendment content is required.' }
  }
  const trimmed = content.trim()
  if (!trimmed) {
    return { ok: false, error: 'Amendment content is required.' }
  }
  if (trimmed.length > BOT_SKILL_AMENDMENT_CONTENT_MAX_CHARS) {
    return {
      ok: false,
      error: `Amendment content must be ${BOT_SKILL_AMENDMENT_CONTENT_MAX_CHARS} characters or fewer (${trimmed.length}/${BOT_SKILL_AMENDMENT_CONTENT_MAX_CHARS}).`,
    }
  }
  return { ok: true, content: trimmed }
}

/**
 * Validate and normalize an optional single-line summary for a per-bot Skill Library amendment
 * (control characters stripped, line breaks/tabs collapsed to single spaces, trimmed, <= 240 chars).
 */
export function validateBotSkillAmendmentSummary(
  summary: unknown,
): { ok: true; summary: string } | { ok: false; error: string } {
  if (summary === undefined || summary === null) {
    return { ok: true, summary: '' }
  }
  if (typeof summary !== 'string') {
    return { ok: false, error: 'Amendment summary must be a string.' }
  }
  const stripped = summary.replace(AMENDMENT_CONTROL_CHARS_RE, '')
  const normalized = normalizeSkillDescription(stripped)
  if (normalized.length > BOT_SKILL_AMENDMENT_SUMMARY_MAX_CHARS) {
    return {
      ok: false,
      error: `Amendment summary must be ${BOT_SKILL_AMENDMENT_SUMMARY_MAX_CHARS} characters or fewer (${normalized.length}/${BOT_SKILL_AMENDMENT_SUMMARY_MAX_CHARS}).`,
    }
  }
  return { ok: true, summary: normalized }
}

/** Build the opaque local Electron media URL for a profile Skill Library attachment. */
export function libraryAttachmentMediaUrl(attachmentId: string): string {
  return `${BOT_MEDIA_PROTOCOL}://library-attachment/${encodeURIComponent(attachmentId)}`
}

/** Build the opaque local Electron media URL for a profile Skill Library attachment thumbnail. */
export function libraryAttachmentThumbnailUrl(attachmentId: string): string {
  return `${BOT_MEDIA_PROTOCOL}://library-thumbnail/${encodeURIComponent(attachmentId)}`
}

/** Profile-owned durable attachment belonging to a managed Skill Library entry. */
export interface ProfileSkillAttachmentRecord {
  id: string
  /** Canonical handle `libatt:<id>`. */
  handle: string
  skillId: number
  storedName: string
  storedPath: string
  originalPath: string | null
  originalName: string
  mimeType: string
  sizeBytes: number
  kind: AgentAttachmentKind
  extractionStatus: BotAttachmentExtractionStatus
  extractionError: string | null
  extractedText: string
  imageDescription: string
  contentHash?: string | null
  thumbnailPath?: string | null
  mediaDurationMs?: number | null
  mediaWidth?: number | null
  mediaHeight?: number | null
  hasExtractedText?: boolean
  hasImageDescription?: boolean
  createdAt: number
}

/** One file entry inside a read-only external Agent Skills folder bundle. */
export interface ExternalSkillFileEntry {
  relativePath: string
  /** Canonical handle `extfile:<externalSkillId>:<relativePath>`. */
  handle: string
  sizeBytes: number
  mimeType: string
  kind: AgentAttachmentKind | 'binary'
  executable: boolean
  runtime: ExternalSkillRuntimeKind | null
  shebang?: string | null
  isScript: boolean
}

/** Configured profile-scoped external skill source folder. */
export interface ExternalSkillSourceRecord {
  id: string
  rootPath: string
  label: string
  isDefault: boolean
  enabled: boolean
  lastScannedAt: number | null
  lastError: string | null
  skillCount: number
  validCount: number
  invalidCount: number
  missingCount: number
  createdAt: number
  updatedAt: number
}

/** Name conflict surfaced on Skill Library entries. */
export interface SkillConflictInfo {
  kind: 'managed_duplicate' | 'external_duplicate' | 'bot_collision'
  message: string
  otherSource?: SkillSourceKind
  otherId?: string
  otherLabel?: string
  botId?: string
  botName?: string
}

/** Per-bot inclusion state summary shown in Skill Library detail. */
export interface ProfileSkillBotRef {
  botId: string
  botName: string
  parentBotId: string | null
  mode: BotSkillInclusionMode
  effective: boolean
  includedViaAllBots: boolean
}

/** Per-bot text amendment attached to a managed Skill Library skill (shown on Skill Library detail). */
export interface ProfileSkillAmendmentDetail {
  botId: string
  botName: string
  parentBotId: string | null
  profileSkillId: number
  summary: string
  content: string
  active: boolean
  createdAt: number
  updatedAt: number
}

/** Per-bot amendment metadata attached to a Bot Knowledge inclusion item. */
export interface BotSkillInclusionAmendment {
  summary: string
  content: string
  active: boolean
  createdAt: number
  updatedAt: number
}

/** Result returned when removing a bot's amendment from a managed Skill Library skill. */
export interface RemoveBotSkillAmendmentResult {
  removed: boolean
  botId: string
  profileSkillId: number
}

/** Managed profile-level Skill Library entry summary. */
export interface ProfileSkillSummary {
  source: 'library'
  id: number
  handle: string
  name: string
  description: string
  content: string
  includeInAllBots: boolean
  attachmentCount: number
  scriptCount: number
  effectiveBotCount: number
  explicitIncludeCount: number
  optedOutBotCount: number
  amendmentCount: number
  conflicts: SkillConflictInfo[]
  createdAt: number
  updatedAt: number
  lastUsedAt: number | null
}

/** Discovered read-only external Agent Skills folder bundle summary. */
export interface ExternalSkillSummary {
  source: 'external'
  id: string
  handle: string
  sourceId: string
  sourceLabel: string
  sourceEnabled: boolean
  relativePath: string
  folderPath: string
  skillMdPath: string
  name: string | null
  description: string | null
  status: ExternalSkillStatus
  validationError: string | null
  fileCount: number
  scriptCount: number
  manifestTruncated: boolean
  includeInAllBots: boolean
  effectiveBotCount: number
  explicitIncludeCount: number
  optedOutBotCount: number
  conflicts: SkillConflictInfo[]
  discoveredAt: number
  updatedAt: number
  lastSeenAt: number | null
}

export interface ProfileSkillDetail {
  source: 'library'
  skill: ProfileSkillSummary
  attachments: ProfileSkillAttachmentRecord[]
  bots: ProfileSkillBotRef[]
  amendments: ProfileSkillAmendmentDetail[]
}

export interface ExternalSkillDetail {
  source: 'external'
  skill: ExternalSkillSummary
  content: string
  files: ExternalSkillFileEntry[]
  scripts: ExternalSkillFileEntry[]
  sourceInfo: ExternalSkillSourceRecord
  bots: ProfileSkillBotRef[]
}

export type SkillLibraryDetailResult = ProfileSkillDetail | ExternalSkillDetail

export interface DefaultExternalSourceHint {
  rootPath: string
  exists: boolean
  registered: boolean
}

export interface SkillLibraryListOptions {
  query?: string
  kind?: 'all' | 'managed' | 'external'
  sourceId?: string
}

export interface SkillLibraryListResult {
  managed: ProfileSkillSummary[]
  external: ExternalSkillSummary[]
  sources: ExternalSkillSourceRecord[]
  defaultSourceHint?: DefaultExternalSourceHint | null
  degraded?: boolean
  degradedMessage?: string | null
}

/** Per-bot view of one library or external skill (used by Bot Knowledge panel & inclusion picker). */
export interface BotSkillInclusionItem {
  source: SharedSkillSourceKind
  id: string
  handle: string
  name: string | null
  description: string | null
  includeInAllBots: boolean
  mode: BotSkillInclusionMode
  effective: boolean
  includedViaAllBots: boolean
  conflicted: boolean
  conflictReason: string | null
  status: 'valid' | ExternalSkillStatus
  validationError: string | null
  attachmentCount: number
  scriptCount: number
  sourceId?: string
  sourceLabel?: string
  relativePath?: string
  amendment?: BotSkillInclusionAmendment | null
  updatedAt: number
  lastUsedAt: number | null
}

export interface SaveLibrarySkillInput {
  id?: number
  name: string
  description: string
  content: string
  includeInAllBots?: boolean
  addAttachments?: AgentAttachment[]
  removeAttachmentIds?: string[]
}

export interface SaveLibrarySkillResult {
  skill: ProfileSkillSummary
  affectedBotIds: string[]
  affectedBotNames: string[]
}

export interface LibrarySkillDeleteImpact {
  skillId: number
  skillName: string
  effectiveBotCount: number
  effectiveBots: Array<{ id: string; name: string; via: 'explicit' | 'inherited' }>
  attachmentCount: number
  /** Per-bot text amendments that will be cascade-deleted with this managed library skill. */
  amendmentCount: number
  amendedBotNames: string[]
  /** Active CLI Agent Templates referencing this managed library skill (fail preflight if deleted). */
  cliAgentTemplateCount?: number
  cliAgentTemplateNames?: string[]
  /** Active Bot Templates referencing this managed library skill (fail preflight if deleted). */
  botTemplateCount?: number
  botTemplateNames?: string[]
}

export interface DeleteLibrarySkillResult {
  deleted: boolean
  detachedBotIds: string[]
  detachedBotNames: string[]
}

export interface SetSkillIncludeAllResult {
  source: SharedSkillSourceKind
  id: string
  includeInAllBots: boolean
  affectedBotIds: string[]
  affectedBotNames: string[]
}

export interface CopyBotSkillToLibraryResult {
  skill: ProfileSkillSummary
  copiedAttachments: number
}

export interface DuplicateLibrarySkillToBotResult {
  skill: BotKnowledgeItem
  unlinkedLibrary: boolean
  copiedAttachments: number
}

export interface ExternalSkillSourceRescanResult {
  sourcesScanned: number
  added: number
  updated: number
  missing: number
  metadataChangedBotIds: string[]
}

export interface SkillLibraryChangedEvent {
  reason: string
  at: number
  affectedBotIds?: string[]
}

/** Effective inclusion evaluation helper (pure, shared across backend and UI). */
export function evaluateEffectiveSkillInclusion(
  includeInAllBots: boolean,
  mode: BotSkillInclusionMode,
): { effective: boolean; includedViaAllBots: boolean } {
  if (mode === 'include') return { effective: true, includedViaAllBots: false }
  if (mode === 'exclude') return { effective: false, includedViaAllBots: false }
  return { effective: includeInAllBots, includedViaAllBots: includeInAllBots }
}

/** Concise trust warning displayed before enabling an external third-party skill or source (FR-17, FR-23). */
export const EXTERNAL_SKILL_TRUST_WARNING =
  'Third-party external skills can contain instructions, scripts, and binaries that execute with your OS user permissions. Only include external skills from folders you trust.'

/** Re-export managed description cap for UI consistency (live re-export avoids circular init TDZ/undefined). */
export { BOT_SKILL_DESCRIPTION_MAX_CHARS as LIBRARY_SKILL_DESCRIPTION_MAX_CHARS } from './bots'
