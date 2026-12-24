/**
 * Per-profile SQLite persistence for Bots (`bots.sqlite`).
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`) with WAL mode and
 * `PRAGMA foreign_keys = ON`, falling back to `better-sqlite3` if `node:sqlite`
 * is unavailable in the host runtime.
 *
 * Maintains external-content FTS5 indexes (`bot_messages_fts`, `bot_rules_fts`, and `bot_attachments_fts`)
 * directly in the application write paths without SQLite triggers.
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import {
  EMPTY_TRANSCRIPT,
  sanitizePersistedTranscript,
  type AgentApprovalState,
  type AgentAttachmentInfo,
  type AgentTranscript,
  type AgentTranscriptItem,
  type MessageChainMeta,
  type MessageOrigin,
  type MessageQuote,
} from '../shared/agentChat'
import {
  BOT_RULE_MAX_PER_BOT,
  parseBotSettingsJson,
  parseMessageChain,
  parseMessageOrigin,
  parseMessageQuote,
  serializeBotSettingsJson,
  type BotAttachmentExtractionStatus,
  type BotAttachmentKind,
  type BotAttachmentRecord,
  type BotAttachmentSearchHit,
  type BotRuleItem,
  type BotSettings,
} from '../shared/bots'
import { normalizeBotMcpServerNames } from '../shared/mcp'
import { validReasoningEffort } from '../shared/settings'
import type { AiModelRef, AiReasoningEffort } from '../shared/types'
import { migrateDatabase, type Migration, type MigratorOptions } from './db/migrator'
import {
  configureSqliteConnection,
  hasColumn,
  openSqliteConnection,
  withTransaction,
  type SqliteDatabase,
} from './db/sqlite'

export type BotMessageRole = 'user' | 'assistant' | 'system'
export type BotMessageKind = 'text' | 'thinking' | 'tool' | 'approval' | 'notice'

export interface BotRecord {
  id: string
  name: string
  parentBotId: string | null
  createdAt: number
  updatedAt: number
  profile: string
  model: AiModelRef | null
  reasoningEffort: AiReasoningEffort | null
  settings: BotSettings
  mcpServers: string[]
  piSessionFile: string | null
  greeted: boolean
  lastMessage: string | null
  lastMessageAt: number | null
  unread: number
  pinned: boolean
}

export interface BotMessageRow {
  id: number
  botId: string
  role: BotMessageRole
  kind: BotMessageKind
  payload: string
  searchText: string
  at: number
}

export interface BotMessageSearchHit {
  id: number
  role: BotMessageRole
  kind: BotMessageKind
  at: number
  excerpt: string
  rank: number
}

export interface BotReadableMessage {
  id: number
  role: BotMessageRole
  kind: BotMessageKind
  at: number
  text: string
  error?: string
  quote?: MessageQuote
  origin?: MessageOrigin
  chain?: MessageChainMeta
  attachments?: string[]
  tool?: {
    name: string
    summary: string
    status: 'running' | 'done' | 'error'
    output: string
    durationMs?: number
  }
}

export interface AddRuleInput {
  content: string
  sourceMessageId?: number | null
  now?: number
  maxRules?: number
}

export interface AddRuleResult {
  rule: BotRuleItem
  updated: boolean
  pruned: number
}

export interface BotToolApprovalRecord {
  botId: string
  toolName: string
  policy: 'always'
  updatedAt: number
}

export const BOTS_SCHEMA_VERSION = 11

function parseModelJson(raw: unknown): AiModelRef | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as { provider?: unknown; id?: unknown }
    const provider = typeof parsed.provider === 'string' ? parsed.provider.trim() : ''
    const id = typeof parsed.id === 'string' ? parsed.id.trim() : ''
    return provider && id ? { provider, id } : null
  } catch {
    return null
  }
}

function serializeModelJson(model: AiModelRef | null): string | null {
  if (!model || !model.provider.trim() || !model.id.trim()) return null
  return JSON.stringify({ provider: model.provider.trim(), id: model.id.trim() })
}

function parseMcpServersJson(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return normalizeBotMcpServerNames(Array.isArray(parsed) ? parsed : [])
  } catch {
    return []
  }
}

function serializeMcpServersJson(names: readonly string[] | null | undefined): string | null {
  if (names === null || names === undefined) return null
  return JSON.stringify(normalizeBotMcpServerNames(names))
}

function rowToBotRecord(row: Record<string, unknown>): BotRecord {
  const reasoning = validReasoningEffort(row.reasoning_effort) ?? null
  return {
    id: String(row.id),
    name: String(row.name),
    parentBotId:
      typeof row.parent_bot_id === 'string' && row.parent_bot_id.trim() ? row.parent_bot_id.trim() : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    profile: String(row.profile ?? ''),
    model: parseModelJson(row.model),
    reasoningEffort: reasoning,
    settings: parseBotSettingsJson(row.settings),
    mcpServers: parseMcpServersJson(row.mcp_servers),
    piSessionFile: typeof row.pi_session_file === 'string' && row.pi_session_file.trim() ? row.pi_session_file.trim() : null,
    greeted: Number(row.greeted ?? 0) !== 0,
    lastMessage: typeof row.last_message === 'string' ? row.last_message : null,
    lastMessageAt: row.last_message_at === null || row.last_message_at === undefined ? null : Number(row.last_message_at),
    unread: Math.max(0, Number(row.unread ?? 0) || 0),
    pinned: Number(row.pinned ?? 0) !== 0,
  }
}

function rowToMessageRow(row: Record<string, unknown>): BotMessageRow {
  return {
    id: Number(row.id),
    botId: String(row.bot_id),
    role: (row.role === 'user' || row.role === 'assistant' || row.role === 'system' ? row.role : 'system') as BotMessageRole,
    kind: (row.kind === 'text' || row.kind === 'thinking' || row.kind === 'tool' || row.kind === 'approval' || row.kind === 'notice'
      ? row.kind
      : 'notice') as BotMessageKind,
    payload: String(row.payload ?? '{}'),
    searchText: typeof row.search_text === 'string' ? row.search_text : '',
    at: Number(row.at),
  }
}

function rowToRuleItem(row: Record<string, unknown>): BotRuleItem {
  return {
    id: Number(row.id),
    botId: String(row.bot_id),
    content: String(row.content ?? ''),
    sourceMessageId:
      row.source_message_id === null || row.source_message_id === undefined ? null : Number(row.source_message_id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastUsedAt: row.last_used_at === null || row.last_used_at === undefined ? null : Number(row.last_used_at),
  }
}

function rowToToolApprovalRecord(row: Record<string, unknown>): BotToolApprovalRecord {
  return {
    botId: String(row.bot_id),
    toolName: String(row.tool_name),
    policy: 'always',
    updatedAt: Number(row.updated_at),
  }
}

function validAttachmentKind(value: unknown): BotAttachmentKind {
  if (
    value === 'image' ||
    value === 'video' ||
    value === 'audio' ||
    value === 'document' ||
    value === 'text' ||
    value === 'file'
  ) {
    return value
  }
  return 'file'
}

function validExtractionStatus(value: unknown): BotAttachmentExtractionStatus {
  if (
    value === 'pending' ||
    value === 'extracting' ||
    value === 'done' ||
    value === 'failed' ||
    value === 'skipped' ||
    value === 'unavailable'
  ) {
    return value
  }
  return 'pending'
}

function rowToAttachmentRecord(row: Record<string, unknown>): BotAttachmentRecord {
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    messageId: row.message_id === null || row.message_id === undefined ? null : Number(row.message_id),
    storedName: String(row.stored_name ?? ''),
    storedPath: String(row.stored_path ?? ''),
    originalPath: typeof row.original_path === 'string' && row.original_path.trim() ? row.original_path : null,
    originalName: String(row.original_name ?? ''),
    mimeType: String(row.mime_type ?? 'application/octet-stream'),
    sizeBytes: Math.max(0, Number(row.size_bytes ?? 0) || 0),
    kind: validAttachmentKind(row.kind),
    extractionStatus: validExtractionStatus(row.extraction_status),
    extractionError: typeof row.extraction_error === 'string' && row.extraction_error.trim() ? row.extraction_error : null,
    extractedText: typeof row.extracted_text === 'string' ? row.extracted_text : '',
    imageDescription: typeof row.image_description === 'string' ? row.image_description : '',
    createdAt: Number(row.created_at ?? 0),
  }
}

/** Map a transcript item to its SQLite `bot_messages` `(role, kind)` columns. */
export function classifyTranscriptItem(item: AgentTranscriptItem): { role: BotMessageRole; kind: BotMessageKind } {
  switch (item.kind) {
    case 'user':
      return { role: item.origin?.kind === 'system' ? 'system' : 'user', kind: 'text' }
    case 'assistant':
      return { role: 'assistant', kind: item.thinking && !item.text && !item.error ? 'thinking' : 'text' }
    case 'tool':
      return { role: 'assistant', kind: 'tool' }
    case 'approval':
      return { role: 'system', kind: 'approval' }
    case 'notice':
      return { role: 'system', kind: 'notice' }
  }
}

/**
 * Extract plain searchable text for FTS5 indexing from a transcript item.
 * Indexes user text, assistant text (excluding thinking), and tool summaries —
 * never raw JSON payloads, thinking text, or compaction/system notices.
 */
export function extractMessageSearchText(item: AgentTranscriptItem): string {
  switch (item.kind) {
    case 'user': {
      const text = item.text.trim()
      if (text) return text
      const names = (item.attachments ?? []).map((att) => att.name.trim()).filter(Boolean)
      return names.join(' ')
    }
    case 'assistant': {
      const text = item.text.trim()
      if (text) return text
      return item.error?.trim() ?? ''
    }
    case 'tool': {
      const name = item.name.trim()
      const summary = item.summary.trim()
      if (name && summary) return `${name}: ${summary}`
      return name || summary
    }
    case 'approval':
    case 'notice':
      return ''
  }
}

/** Normalize rule text for duplicate detection (case-, whitespace-, and trailing-punctuation-insensitive). */
export function normalizeRuleKey(content: string): string {
  return content
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[.!?]+$/g, '')
    .toLowerCase()
}

/**
 * Build safe FTS5 MATCH query strings from arbitrary user/LLM text.
 * Quotes tokens so punctuation like hyphens (`ORION-9942`) or colons (`err: 42`)
 * never trigger FTS5 syntax errors or unintended column/NOT operators.
 */
export function buildFtsQueries(raw: string): { strict: string; fallback: string | null } | null {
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

function parsePersistedItem(row: Pick<BotMessageRow, 'id' | 'payload' | 'at'>): AgentTranscriptItem | null {
  let raw: unknown
  try {
    raw = JSON.parse(row.payload)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const kind = obj.kind
  if (kind === 'user') {
    const quote = parseMessageQuote(obj.quote)
    const origin = parseMessageOrigin(obj.origin)
    const chain = parseMessageChain(obj.chain)
    const attachments = Array.isArray(obj.attachments) ? (obj.attachments as AgentAttachmentInfo[]) : undefined
    return {
      kind: 'user',
      text: typeof obj.text === 'string' ? obj.text : '',
      id: String(row.id),
      at: row.at,
      ...(attachments?.length ? { attachments } : {}),
      ...(quote ? { quote } : {}),
      ...(origin ? { origin } : {}),
      ...(chain ? { chain } : {}),
    }
  }
  if (kind === 'assistant') {
    return {
      kind: 'assistant',
      text: typeof obj.text === 'string' ? obj.text : '',
      thinking: typeof obj.thinking === 'string' ? obj.thinking : '',
      ...(typeof obj.error === 'string' && obj.error ? { error: obj.error } : {}),
      streaming: false,
      id: String(row.id),
      at: row.at,
      ...(typeof obj.thinkingDurationMs === 'number' && Number.isFinite(obj.thinkingDurationMs)
        ? { thinkingDurationMs: obj.thinkingDurationMs }
        : {}),
    }
  }
  if (kind === 'tool') {
    const status = obj.status === 'running' || obj.status === 'done' || obj.status === 'error' ? obj.status : 'done'
    const approvalRaw = obj.approval as { requestId?: unknown; answer?: unknown; allowAlways?: unknown } | undefined
    const approval =
      approvalRaw &&
      typeof approvalRaw.requestId === 'string' &&
      (approvalRaw.answer === 'pending' || approvalRaw.answer === 'allowed' || approvalRaw.answer === 'denied')
        ? {
            requestId: approvalRaw.requestId,
            answer: approvalRaw.answer as AgentApprovalState,
            ...(approvalRaw.allowAlways === false ? { allowAlways: false } : {}),
          }
        : undefined
    return {
      kind: 'tool',
      id: typeof obj.id === 'string' ? obj.id : String(row.id),
      name: typeof obj.name === 'string' ? obj.name : 'tool',
      summary: typeof obj.summary === 'string' ? obj.summary : '',
      status,
      output: typeof obj.output === 'string' ? obj.output : '',
      at: row.at,
      ...(typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs) ? { durationMs: obj.durationMs } : {}),
      ...(approval ? { approval } : {}),
    }
  }
  if (kind === 'approval') {
    const answer = obj.answer === 'pending' || obj.answer === 'allowed' || obj.answer === 'denied' ? obj.answer : 'denied'
    return {
      kind: 'approval',
      requestId: typeof obj.requestId === 'string' ? obj.requestId : String(row.id),
      tool: typeof obj.tool === 'string' ? obj.tool : 'tool',
      summary: typeof obj.summary === 'string' ? obj.summary : '',
      answer,
      ...(obj.allowAlways === false ? { allowAlways: false } : {}),
      at: row.at,
    }
  }
  if (kind === 'notice') {
    const tone = obj.tone === 'error' ? 'error' : 'info'
    return {
      kind: 'notice',
      text: typeof obj.text === 'string' ? obj.text : '',
      tone,
      at: row.at,
    }
  }
  return null
}

export interface BotsDb {
  readonly filePath: string
  getJournalMode(): string
  getSchemaVersion(): number
  listBots(): BotRecord[]
  listChildBots(parentBotId: string): BotRecord[]
  getBot(id: string): BotRecord | null
  insertBot(
    bot: Omit<BotRecord, 'parentBotId' | 'pinned' | 'mcpServers'> & {
      parentBotId?: string | null
      pinned?: boolean
      mcpServers?: string[]
    },
  ): void
  updateBot(
    id: string,
    patch: {
      name?: string
      profile?: string
      model?: AiModelRef | null
      reasoningEffort?: AiReasoningEffort | null
      settings?: BotSettings
      mcpServers?: string[]
      piSessionFile?: string | null
      greeted?: boolean
      lastMessage?: string | null
      lastMessageAt?: number | null
      unread?: number
      updatedAt: number
    },
  ): BotRecord | null
  setBotPinned(id: string, pinned: boolean, now?: number): BotRecord | null
  incrementUnread(id: string, updatedAt: number): void
  clearUnread(id: string): boolean
  deleteBot(id: string): boolean
  insertMessage(botId: string, item: AgentTranscriptItem, at: number): number
  updateMessage(messageId: number, item: AgentTranscriptItem, at: number): void
  listMessages(botId: string): BotMessageRow[]
  searchMessages(
    botId: string,
    options: { query: string; limit?: number; beforeMessageId?: number; afterMessageId?: number },
  ): BotMessageSearchHit[]
  readMessage(botId: string, messageId: number): BotReadableMessage | null
  addRule(botId: string, input: AddRuleInput): AddRuleResult
  searchRules(
    botId: string,
    options?: { query?: string; limit?: number; now?: number },
  ): BotRuleItem[]
  listRulesForAgentsMd(botId: string): BotRuleItem[]
  listRules(botId: string): BotRuleItem[]
  deleteRule(botId: string, ruleId: number): BotRuleItem | null
  pruneRules(botId: string, maxRules?: number): number
  getAlwaysAllowedTools(botId: string): Set<string>
  listToolApprovals(botId: string): BotToolApprovalRecord[]
  setToolApproval(botId: string, toolName: string, policy: 'always', updatedAt?: number): void
  deleteToolApproval(botId: string, toolName: string): boolean
  clearToolApprovals(botId: string): number
  nextAttachmentSeq(botId: string): number
  insertAttachment(input: BotAttachmentRecord): BotAttachmentRecord
  linkAttachmentsToMessage(botId: string, attachmentIds: readonly string[], messageId: number): void
  updateAttachmentExtraction(
    botId: string,
    attachmentId: string,
    patch: {
      extractionStatus: BotAttachmentExtractionStatus
      extractionError?: string | null
      extractedText?: string
      imageDescription?: string
    },
  ): BotAttachmentRecord | null
  getAttachment(botId: string, attachmentId: string): BotAttachmentRecord | null
  listAttachments(botId: string): BotAttachmentRecord[]
  deleteAttachment(botId: string, attachmentId: string): BotAttachmentRecord | null
  searchAttachments(botId: string, options: { query: string; limit?: number }): BotAttachmentSearchHit[]
  verifyFtsIntegrity(): void
  hydrateTranscript(botId: string): { transcript: AgentTranscript; rowIds: Map<number, number> }
  close(): void
}

/**
 * Forward-only schema migrations for `bots.sqlite`.
 *
 * Each entry runs inside its own `BEGIN IMMEDIATE` transaction along with its
 * `PRAGMA user_version` bump via `migrateDatabase()`.
 */
export const BOTS_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: 'Create bots and bot_messages tables',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bots (
          id               TEXT PRIMARY KEY,
          name             TEXT NOT NULL,
          created_at       INTEGER NOT NULL,
          updated_at       INTEGER NOT NULL,
          instructions     TEXT NOT NULL,
          model            TEXT,
          reasoning_effort TEXT,
          access_mode      TEXT NOT NULL DEFAULT 'ask',
          pi_session_file  TEXT,
          greeted          INTEGER NOT NULL DEFAULT 0,
          last_message     TEXT,
          last_message_at  INTEGER,
          unread           INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS bot_messages (
          id      INTEGER PRIMARY KEY AUTOINCREMENT,
          bot_id  TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          role    TEXT NOT NULL,
          kind    TEXT NOT NULL,
          payload TEXT NOT NULL,
          at      INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bot_messages_bot_id_id ON bot_messages(bot_id, id);
      `)
    },
  },
  {
    version: 2,
    description: 'Add bot settings, message search_text backfill, FTS5 indexes, and bot_memory',
    up({ db }) {
      if (!hasColumn(db, 'bots', 'settings')) {
        db.exec(`ALTER TABLE bots ADD COLUMN settings TEXT NOT NULL DEFAULT '{}';`)
      }
      if (!hasColumn(db, 'bot_messages', 'search_text')) {
        db.exec(`ALTER TABLE bot_messages ADD COLUMN search_text TEXT NOT NULL DEFAULT '';`)
      }

      // Backfill plain-text search column for any existing v1 messages before building the FTS5 index.
      const existingMessages = db.prepare('SELECT id, payload, at FROM bot_messages').all()
      if (existingMessages.length > 0) {
        const updateSearch = db.prepare('UPDATE bot_messages SET search_text = ? WHERE id = ?')
        for (const row of existingMessages) {
          const parsed = parsePersistedItem({
            id: Number(row.id),
            payload: String(row.payload ?? '{}'),
            at: Number(row.at ?? 0),
          })
          const text = parsed ? extractMessageSearchText(parsed) : ''
          updateSearch.run(text, Number(row.id))
        }
      }

      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS bot_messages_fts USING fts5(
          search_text,
          content='bot_messages',
          content_rowid='id',
          tokenize='unicode61'
        );
        INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('rebuild');

        CREATE TABLE IF NOT EXISTS bot_memory (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          bot_id            TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          kind              TEXT NOT NULL DEFAULT 'fact',
          content           TEXT NOT NULL,
          source_message_id INTEGER,
          created_at        INTEGER NOT NULL,
          updated_at        INTEGER NOT NULL,
          last_used_at      INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_bot_memory_bot ON bot_memory(bot_id, kind);
        CREATE VIRTUAL TABLE IF NOT EXISTS bot_memory_fts USING fts5(
          content,
          kind,
          content='bot_memory',
          content_rowid='id',
          tokenize='unicode61'
        );
        INSERT INTO bot_memory_fts(bot_memory_fts) VALUES('rebuild');
      `)
    },
  },
  {
    version: 3,
    description: 'Add bot_tool_approvals table',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_tool_approvals (
          bot_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          tool_name  TEXT NOT NULL,
          policy     TEXT NOT NULL DEFAULT 'always',
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (bot_id, tool_name)
        );
      `)
    },
  },
  {
    version: 4,
    description: 'Add parent_bot_id column and index for sub-bot parentage',
    up({ db }) {
      if (!hasColumn(db, 'bots', 'parent_bot_id')) {
        db.exec(`ALTER TABLE bots ADD COLUMN parent_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL;`)
      }
      db.exec(`CREATE INDEX IF NOT EXISTS idx_bots_parent_bot_id ON bots(parent_bot_id);`)
    },
  },
  {
    version: 5,
    description: 'Migrate legacy default bot compaction settings to near-full and 1h/100k idle defaults',
    up({ db }) {
      const rows = db.prepare('SELECT id, settings FROM bots').all()
      if (rows.length === 0) return
      const updateSettings = db.prepare('UPDATE bots SET settings = ? WHERE id = ?')
      for (const row of rows) {
        const raw = typeof row.settings === 'string' ? row.settings.trim() : ''
        if (!raw || raw === '{}') continue
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch {
          continue
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        const obj = parsed as Record<string, unknown>
        let changed = false

        const compactionRaw = obj.compaction
        if (compactionRaw && typeof compactionRaw === 'object' && !Array.isArray(compactionRaw)) {
          const compaction = compactionRaw as Record<string, unknown>
          if (compaction.keepRecentTokens === 8_000) {
            compaction.keepRecentTokens = 20_000
            changed = true
          }
        }
        if (obj.resumeCompactIdleMs === 1_800_000) {
          obj.resumeCompactIdleMs = 3_600_000
          changed = true
        }
        if (obj.resumeCompactMinTokens === 20_000) {
          obj.resumeCompactMinTokens = 100_000
          changed = true
        }

        if (changed) {
          updateSettings.run(JSON.stringify(obj), String(row.id))
        }
      }
    },
  },
  {
    version: 6,
    description: 'Drop per-bot access_mode column from bots',
    destructive: true,
    up({ db }) {
      if (hasColumn(db, 'bots', 'access_mode')) {
        db.exec('ALTER TABLE bots DROP COLUMN access_mode;')
      }
    },
  },
  {
    version: 7,
    description: 'Rename bots.instructions column to profile',
    up({ db }) {
      if (hasColumn(db, 'bots', 'instructions') && !hasColumn(db, 'bots', 'profile')) {
        db.exec('ALTER TABLE bots RENAME COLUMN instructions TO profile;')
      }
    },
  },
  {
    version: 8,
    description: 'Add bot_attachments table and FTS5 index for durable attachment storage and search',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_attachments (
          seq               INTEGER PRIMARY KEY AUTOINCREMENT,
          id                TEXT NOT NULL UNIQUE,
          bot_id            TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          message_id        INTEGER REFERENCES bot_messages(id) ON DELETE SET NULL,
          stored_name       TEXT NOT NULL,
          stored_path       TEXT NOT NULL,
          original_path     TEXT,
          original_name     TEXT NOT NULL,
          mime_type         TEXT NOT NULL,
          size_bytes        INTEGER NOT NULL,
          kind              TEXT NOT NULL,
          extraction_status TEXT NOT NULL DEFAULT 'pending',
          extraction_error  TEXT,
          extracted_text    TEXT NOT NULL DEFAULT '',
          image_description TEXT NOT NULL DEFAULT '',
          created_at        INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bot_attachments_bot_id_created ON bot_attachments(bot_id, created_at DESC, seq DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_attachments_message_id ON bot_attachments(message_id);
        CREATE VIRTUAL TABLE IF NOT EXISTS bot_attachments_fts USING fts5(
          original_name,
          extracted_text,
          image_description,
          content='bot_attachments',
          content_rowid='seq',
          tokenize='unicode61'
        );
        INSERT INTO bot_attachments_fts(bot_attachments_fts) VALUES('rebuild');
      `)
    },
  },
  {
    version: 9,
    description: 'Rename bot_memory to bot_rules, drop kind column, and rebuild content-only bot_rules_fts',
    destructive: true,
    up({ db }) {
      db.exec('DROP TABLE IF EXISTS bot_memory_fts;')
      db.exec('DROP INDEX IF EXISTS idx_bot_memory_bot;')
      const hasOldTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_memory'").get(),
      )
      const hasNewTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_rules'").get(),
      )
      if (hasOldTable && !hasNewTable) {
        db.exec('ALTER TABLE bot_memory RENAME TO bot_rules;')
      }
      if (hasColumn(db, 'bot_rules', 'kind')) {
        db.exec('ALTER TABLE bot_rules DROP COLUMN kind;')
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_bot_rules_bot ON bot_rules(bot_id);
        CREATE VIRTUAL TABLE IF NOT EXISTS bot_rules_fts USING fts5(
          content,
          content='bot_rules',
          content_rowid='id',
          tokenize='unicode61'
        );
        INSERT INTO bot_rules_fts(bot_rules_fts) VALUES('rebuild');
      `)
    },
  },
  {
    version: 10,
    description: 'Add pinned column to bots for pinning top-level bots to the top of the list',
    up({ db }) {
      if (!hasColumn(db, 'bots', 'pinned')) {
        db.exec('ALTER TABLE bots ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;')
      }
    },
  },
  {
    version: 11,
    description: 'Add nullable mcp_servers JSON array column to bots for per-bot MCP server selection',
    up({ db }) {
      if (!hasColumn(db, 'bots', 'mcp_servers')) {
        db.exec('ALTER TABLE bots ADD COLUMN mcp_servers TEXT;')
      }
    },
  },
]

/** Verify external-content FTS5 indexes are internally consistent. */
export function verifyBotsFtsIntegrity(db: SqliteDatabase): void {
  db.exec("INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('integrity-check');")
  const hasRulesFts = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_rules_fts'")
    .get()
  if (hasRulesFts) {
    db.exec("INSERT INTO bot_rules_fts(bot_rules_fts) VALUES('integrity-check');")
  } else {
    const hasMemoryFts = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_memory_fts'")
      .get()
    if (hasMemoryFts) {
      db.exec("INSERT INTO bot_memory_fts(bot_memory_fts) VALUES('integrity-check');")
    }
  }
  const hasAttachmentsFts = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_attachments_fts'")
    .get()
  if (hasAttachmentsFts) {
    db.exec("INSERT INTO bot_attachments_fts(bot_attachments_fts) VALUES('integrity-check');")
  }
}

export interface OpenBotsDbOptions {
  /** Optional hook invoked after each applied migration commits. */
  afterMigrate?: MigratorOptions['afterMigrate']
  /** Optional pre-migration backup options (defaults to `'destructive-only'`). */
  backup?: MigratorOptions['backup']
  /** Optional log sink for migration and snapshot messages. */
  log?: MigratorOptions['log']
  /** Optional injectable clock (epoch ms) for deterministic tests. */
  now?: MigratorOptions['now']
}

/** Wrap an already configured and migrated `SqliteDatabase` into a `BotsDb` handle. */
export function createBotsDbHandle(db: SqliteDatabase, filePath: string): BotsDb {

  const stmtListBots = db.prepare(
    'SELECT * FROM bots ORDER BY COALESCE(last_message_at, created_at) DESC, updated_at DESC, created_at DESC',
  )
  const stmtListChildBots = db.prepare(
    'SELECT * FROM bots WHERE parent_bot_id = ? ORDER BY COALESCE(last_message_at, created_at) DESC, updated_at DESC, created_at DESC',
  )
  const stmtGetBot = db.prepare('SELECT * FROM bots WHERE id = ?')
  const stmtInsertBot = db.prepare(`
    INSERT INTO bots (
      id, name, parent_bot_id, created_at, updated_at, profile, model, reasoning_effort,
      settings, mcp_servers, pi_session_file, greeted, last_message, last_message_at, unread, pinned
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtUpdateBot = db.prepare(`
    UPDATE bots SET
      name = ?,
      updated_at = ?,
      profile = ?,
      model = ?,
      reasoning_effort = ?,
      settings = ?,
      mcp_servers = ?,
      pi_session_file = ?,
      greeted = ?,
      last_message = ?,
      last_message_at = ?,
      unread = ?
    WHERE id = ?
  `)
  const stmtSetBotPinned = db.prepare('UPDATE bots SET pinned = ? WHERE id = ?')
  const stmtDeleteBot = db.prepare('DELETE FROM bots WHERE id = ?')
  const stmtIncrementUnread = db.prepare('UPDATE bots SET unread = unread + 1, updated_at = ? WHERE id = ?')
  const stmtClearUnread = db.prepare('UPDATE bots SET unread = 0 WHERE id = ? AND unread > 0')

  const stmtInsertMessage = db.prepare(
    'INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at) VALUES (?, ?, ?, ?, ?, ?)',
  )
  const stmtGetMessageSearchText = db.prepare('SELECT search_text FROM bot_messages WHERE id = ?')
  const stmtUpdateMessage = db.prepare(
    'UPDATE bot_messages SET role = ?, kind = ?, payload = ?, search_text = ?, at = ? WHERE id = ?',
  )
  const stmtListMessages = db.prepare(
    'SELECT id, bot_id, role, kind, payload, search_text, at FROM bot_messages WHERE bot_id = ? ORDER BY id ASC',
  )
  const stmtListMessagesForDelete = db.prepare('SELECT id, search_text FROM bot_messages WHERE bot_id = ?')
  const stmtGetMessageForBot = db.prepare(
    'SELECT id, bot_id, role, kind, payload, search_text, at FROM bot_messages WHERE id = ? AND bot_id = ?',
  )
  const stmtFtsInsertMessage = db.prepare('INSERT INTO bot_messages_fts(rowid, search_text) VALUES (?, ?)')
  const stmtFtsDeleteMessage = db.prepare(
    "INSERT INTO bot_messages_fts(bot_messages_fts, rowid, search_text) VALUES ('delete', ?, ?)",
  )

  const stmtListRules = db.prepare(
    'SELECT id, bot_id, content, source_message_id, created_at, updated_at, last_used_at FROM bot_rules WHERE bot_id = ? ORDER BY COALESCE(last_used_at, updated_at) DESC, updated_at DESC, id DESC',
  )
  const stmtListRecentRules = db.prepare(
    'SELECT id, bot_id, content, source_message_id, created_at, updated_at, last_used_at FROM bot_rules WHERE bot_id = ? ORDER BY COALESCE(last_used_at, updated_at) DESC, updated_at DESC, id DESC LIMIT ?',
  )
  const stmtListRulesForAgentsMd = db.prepare(
    'SELECT id, bot_id, content, source_message_id, created_at, updated_at, last_used_at FROM bot_rules WHERE bot_id = ? ORDER BY updated_at DESC, id DESC',
  )
  const stmtGetRuleForBot = db.prepare(
    'SELECT id, bot_id, content, source_message_id, created_at, updated_at, last_used_at FROM bot_rules WHERE id = ? AND bot_id = ?',
  )
  const stmtInsertRule = db.prepare(`
    INSERT INTO bot_rules (bot_id, content, source_message_id, created_at, updated_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  const stmtUpdateRule = db.prepare(`
    UPDATE bot_rules
    SET content = ?, source_message_id = ?, updated_at = ?, last_used_at = ?
    WHERE id = ?
  `)
  const stmtTouchRule = db.prepare('UPDATE bot_rules SET last_used_at = ? WHERE id = ?')
  const stmtCountRules = db.prepare('SELECT COUNT(*) AS count FROM bot_rules WHERE bot_id = ?')
  const stmtOldestRules = db.prepare(
    'SELECT id, content FROM bot_rules WHERE bot_id = ? ORDER BY COALESCE(last_used_at, created_at) ASC, updated_at ASC, id ASC LIMIT ?',
  )
  const stmtDeleteRuleById = db.prepare('DELETE FROM bot_rules WHERE id = ?')
  const stmtListRulesForDelete = db.prepare('SELECT id, content FROM bot_rules WHERE bot_id = ?')
  const stmtFtsInsertRule = db.prepare('INSERT INTO bot_rules_fts(rowid, content) VALUES (?, ?)')
  const stmtFtsDeleteRule = db.prepare(
    "INSERT INTO bot_rules_fts(bot_rules_fts, rowid, content) VALUES ('delete', ?, ?)",
  )

  const stmtListToolApprovals = db.prepare(
    'SELECT bot_id, tool_name, policy, updated_at FROM bot_tool_approvals WHERE bot_id = ? ORDER BY tool_name ASC',
  )
  const stmtUpsertToolApproval = db.prepare(`
    INSERT INTO bot_tool_approvals (bot_id, tool_name, policy, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(bot_id, tool_name) DO UPDATE SET
      policy = excluded.policy,
      updated_at = excluded.updated_at
  `)
  const stmtDeleteToolApproval = db.prepare('DELETE FROM bot_tool_approvals WHERE bot_id = ? AND tool_name = ?')
  const stmtClearToolApprovals = db.prepare('DELETE FROM bot_tool_approvals WHERE bot_id = ?')

  const stmtNextAttachmentSeq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'bot_attachments'")
  const stmtMaxAttachmentSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM bot_attachments')
  const stmtInsertAttachment = db.prepare(`
    INSERT INTO bot_attachments (
      id, bot_id, message_id, stored_name, stored_path, original_path, original_name,
      mime_type, size_bytes, kind, extraction_status, extraction_error, extracted_text,
      image_description, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtGetAttachment = db.prepare('SELECT * FROM bot_attachments WHERE bot_id = ? AND id = ?')
  const stmtListAttachments = db.prepare(
    'SELECT * FROM bot_attachments WHERE bot_id = ? ORDER BY created_at DESC, seq DESC',
  )
  const stmtListAttachmentsForDelete = db.prepare(
    'SELECT seq, original_name, extracted_text, image_description FROM bot_attachments WHERE bot_id = ?',
  )
  const stmtLinkAttachmentMessage = db.prepare(
    'UPDATE bot_attachments SET message_id = ? WHERE bot_id = ? AND id = ?',
  )
  const stmtUpdateAttachmentExtraction = db.prepare(`
    UPDATE bot_attachments SET
      extraction_status = ?,
      extraction_error = ?,
      extracted_text = ?,
      image_description = ?
    WHERE bot_id = ? AND id = ?
  `)
  const stmtDeleteAttachment = db.prepare('DELETE FROM bot_attachments WHERE bot_id = ? AND id = ?')
  const stmtFtsInsertAttachment = db.prepare(
    'INSERT INTO bot_attachments_fts(rowid, original_name, extracted_text, image_description) VALUES (?, ?, ?, ?)',
  )
  const stmtFtsDeleteAttachment = db.prepare(
    "INSERT INTO bot_attachments_fts(bot_attachments_fts, rowid, original_name, extracted_text, image_description) VALUES ('delete', ?, ?, ?, ?)",
  )

  function pruneRulesInTx(botId: string, maxRules: number): number {
    const cap = Math.max(0, Math.floor(maxRules))
    const countRow = stmtCountRules.get(botId)
    const total = Number(countRow?.count ?? 0)
    const excess = total - cap
    if (excess <= 0) return 0
    const victims = stmtOldestRules.all(botId, excess)
    for (const victim of victims) {
      const id = Number(victim.id)
      stmtFtsDeleteRule.run(id, String(victim.content ?? ''))
      stmtDeleteRuleById.run(id)
    }
    return victims.length
  }

  return {
    filePath,
    getJournalMode() {
      const row = db.prepare('PRAGMA journal_mode').get()
      return String(row?.journal_mode ?? '').toLowerCase()
    },
    getSchemaVersion() {
      const row = db.prepare('PRAGMA user_version').get()
      return Number(row?.user_version ?? 0)
    },
    listBots() {
      return stmtListBots.all().map(rowToBotRecord)
    },
    listChildBots(parentBotId) {
      return stmtListChildBots.all(parentBotId).map(rowToBotRecord)
    },
    getBot(id) {
      const row = stmtGetBot.get(id)
      return row ? rowToBotRecord(row) : null
    },
    insertBot(bot) {
      stmtInsertBot.run(
        bot.id,
        bot.name,
        bot.parentBotId ?? null,
        bot.createdAt,
        bot.updatedAt,
        bot.profile,
        serializeModelJson(bot.model),
        bot.reasoningEffort,
        serializeBotSettingsJson(bot.settings),
        serializeMcpServersJson(bot.mcpServers ?? []),
        bot.piSessionFile,
        bot.greeted ? 1 : 0,
        bot.lastMessage,
        bot.lastMessageAt,
        bot.unread,
        bot.pinned ? 1 : 0,
      )
    },
    updateBot(id, patch) {
      const existing = stmtGetBot.get(id)
      if (!existing) return null
      const current = rowToBotRecord(existing)
      const next: BotRecord = {
        ...current,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.profile !== undefined ? { profile: patch.profile } : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.reasoningEffort !== undefined ? { reasoningEffort: patch.reasoningEffort } : {}),
        ...(patch.settings !== undefined ? { settings: patch.settings } : {}),
        ...(patch.mcpServers !== undefined ? { mcpServers: normalizeBotMcpServerNames(patch.mcpServers) } : {}),
        ...(patch.piSessionFile !== undefined ? { piSessionFile: patch.piSessionFile } : {}),
        ...(patch.greeted !== undefined ? { greeted: patch.greeted } : {}),
        ...(patch.lastMessage !== undefined ? { lastMessage: patch.lastMessage } : {}),
        ...(patch.lastMessageAt !== undefined ? { lastMessageAt: patch.lastMessageAt } : {}),
        ...(patch.unread !== undefined ? { unread: patch.unread } : {}),
        updatedAt: patch.updatedAt,
      }
      const nextMcpServersJson =
        patch.mcpServers !== undefined
          ? serializeMcpServersJson(next.mcpServers)
          : (existing.mcp_servers as string | null)
      stmtUpdateBot.run(
        next.name,
        next.updatedAt,
        next.profile,
        serializeModelJson(next.model),
        next.reasoningEffort,
        serializeBotSettingsJson(next.settings),
        nextMcpServersJson,
        next.piSessionFile,
        next.greeted ? 1 : 0,
        next.lastMessage,
        next.lastMessageAt,
        next.unread,
        id,
      )
      return next
    },
    setBotPinned(id, pinned, _now) {
      const existing = stmtGetBot.get(id)
      if (!existing) return null
      stmtSetBotPinned.run(pinned ? 1 : 0, id)
      const updated = stmtGetBot.get(id)
      return updated ? rowToBotRecord(updated) : null
    },
    incrementUnread(id, updatedAt) {
      stmtIncrementUnread.run(updatedAt, id)
    },
    clearUnread(id) {
      const res = stmtClearUnread.run(id)
      return Number(res.changes) > 0
    },
    deleteBot(id) {
      return withTransaction(db, () => {
        const msgRows = stmtListMessagesForDelete.all(id)
        for (const row of msgRows) {
          stmtFtsDeleteMessage.run(Number(row.id), String(row.search_text ?? ''))
        }
        const ruleRows = stmtListRulesForDelete.all(id)
        for (const row of ruleRows) {
          stmtFtsDeleteRule.run(Number(row.id), String(row.content ?? ''))
        }
        const attRows = stmtListAttachmentsForDelete.all(id)
        for (const row of attRows) {
          stmtFtsDeleteAttachment.run(
            Number(row.seq),
            String(row.original_name ?? ''),
            String(row.extracted_text ?? ''),
            String(row.image_description ?? ''),
          )
        }
        const res = stmtDeleteBot.run(id)
        return Number(res.changes) > 0
      })
    },
    insertMessage(botId, item, at) {
      const { role, kind } = classifyTranscriptItem(item)
      const searchText = extractMessageSearchText(item)
      return withTransaction(db, () => {
        const res = stmtInsertMessage.run(botId, role, kind, JSON.stringify(item), searchText, at)
        const rowId = Number(res.lastInsertRowid)
        stmtFtsInsertMessage.run(rowId, searchText)
        return rowId
      })
    },
    updateMessage(messageId, item, at) {
      const { role, kind } = classifyTranscriptItem(item)
      const nextSearchText = extractMessageSearchText(item)
      withTransaction(db, () => {
        const existing = stmtGetMessageSearchText.get(messageId)
        if (!existing) return
        const prevSearchText = String(existing.search_text ?? '')
        if (prevSearchText !== nextSearchText) {
          stmtFtsDeleteMessage.run(messageId, prevSearchText)
        }
        stmtUpdateMessage.run(role, kind, JSON.stringify(item), nextSearchText, at, messageId)
        if (prevSearchText !== nextSearchText) {
          stmtFtsInsertMessage.run(messageId, nextSearchText)
        }
      })
    },
    listMessages(botId) {
      return stmtListMessages.all(botId).map(rowToMessageRow)
    },
    searchMessages(botId, options) {
      const queries = buildFtsQueries(options.query)
      if (!queries) return []
      const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 10)))

      const clauses = ['bot_messages_fts MATCH ?', 'm.bot_id = ?']
      const extraParams: unknown[] = []
      if (typeof options.beforeMessageId === 'number' && Number.isFinite(options.beforeMessageId)) {
        clauses.push('m.id < ?')
        extraParams.push(Math.floor(options.beforeMessageId))
      }
      if (typeof options.afterMessageId === 'number' && Number.isFinite(options.afterMessageId)) {
        clauses.push('m.id > ?')
        extraParams.push(Math.floor(options.afterMessageId))
      }

      const sql = `
        SELECT
          m.id,
          m.role,
          m.kind,
          m.at,
          m.search_text,
          bm25(bot_messages_fts) AS rank,
          snippet(bot_messages_fts, 0, '[', ']', '…', 24) AS excerpt
        FROM bot_messages_fts
        JOIN bot_messages m ON m.id = bot_messages_fts.rowid
        WHERE ${clauses.join(' AND ')}
        ORDER BY rank ASC, m.id DESC
        LIMIT ?
      `
      const stmt = db.prepare(sql)
      let rows = stmt.all(queries.strict, botId, ...extraParams, limit)
      if (rows.length === 0 && queries.fallback) {
        rows = stmt.all(queries.fallback, botId, ...extraParams, limit)
      }

      return rows.map((row) => {
        const excerptRaw = typeof row.excerpt === 'string' && row.excerpt.trim() ? row.excerpt : String(row.search_text ?? '')
        const excerpt = excerptRaw.length > 400 ? `${excerptRaw.slice(0, 399).trimEnd()}…` : excerptRaw
        return {
          id: Number(row.id),
          role: (row.role === 'user' || row.role === 'assistant' || row.role === 'system' ? row.role : 'system') as BotMessageRole,
          kind: (row.kind === 'text' || row.kind === 'thinking' || row.kind === 'tool' || row.kind === 'approval' || row.kind === 'notice'
            ? row.kind
            : 'notice') as BotMessageKind,
          at: Number(row.at),
          excerpt,
          rank: Number(row.rank ?? 0),
        }
      })
    },
    readMessage(botId, messageId) {
      if (!Number.isFinite(messageId)) return null
      const raw = stmtGetMessageForBot.get(Math.floor(messageId), botId)
      if (!raw) return null
      const row = rowToMessageRow(raw)
      const item = parsePersistedItem(row)
      if (!item) return null

      switch (item.kind) {
        case 'user':
          return {
            id: row.id,
            role: row.role,
            kind: row.kind,
            at: row.at,
            text: item.text,
            ...(item.quote ? { quote: item.quote } : {}),
            ...(item.origin ? { origin: item.origin } : {}),
            ...(item.chain ? { chain: item.chain } : {}),
            ...(item.attachments?.length ? { attachments: item.attachments.map((att) => att.name) } : {}),
          }
        case 'assistant':
          // Explicitly excludes model thinking text.
          return {
            id: row.id,
            role: row.role,
            kind: row.kind,
            at: row.at,
            text: item.text,
            ...(item.error ? { error: item.error } : {}),
          }
        case 'tool':
          return {
            id: row.id,
            role: row.role,
            kind: row.kind,
            at: row.at,
            text: item.summary,
            tool: {
              name: item.name,
              summary: item.summary,
              status: item.status,
              output: item.output,
              ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
            },
          }
        case 'approval':
          return {
            id: row.id,
            role: row.role,
            kind: row.kind,
            at: row.at,
            text: `${item.tool}: ${item.summary} (${item.answer})`,
          }
        case 'notice':
          return {
            id: row.id,
            role: row.role,
            kind: row.kind,
            at: row.at,
            text: item.text,
          }
      }
    },
    addRule(botId, input) {
      const content = input.content.trim()
      if (!content) {
        throw new Error('Rule content must not be empty.')
      }
      const now = input.now ?? Date.now()
      const maxRules = input.maxRules ?? BOT_RULE_MAX_PER_BOT
      const sourceMessageId =
        typeof input.sourceMessageId === 'number' && Number.isFinite(input.sourceMessageId)
          ? Math.floor(input.sourceMessageId)
          : null
      const normalizedKey = normalizeRuleKey(content)

      return withTransaction(db, () => {
        const existingRows = stmtListRules.all(botId).map(rowToRuleItem)
        const duplicate = existingRows.find((row) => normalizeRuleKey(row.content) === normalizedKey)

        if (duplicate) {
          const nextSourceId = sourceMessageId ?? duplicate.sourceMessageId
          stmtFtsDeleteRule.run(duplicate.id, duplicate.content)
          stmtUpdateRule.run(content, nextSourceId, now, now, duplicate.id)
          stmtFtsInsertRule.run(duplicate.id, content)
          const pruned = pruneRulesInTx(botId, maxRules)
          return {
            rule: {
              ...duplicate,
              content,
              sourceMessageId: nextSourceId,
              updatedAt: now,
              lastUsedAt: now,
            },
            updated: true,
            pruned,
          }
        }

        const res = stmtInsertRule.run(botId, content, sourceMessageId, now, now, now)
        const id = Number(res.lastInsertRowid)
        stmtFtsInsertRule.run(id, content)
        const pruned = pruneRulesInTx(botId, maxRules)
        return {
          rule: {
            id,
            botId,
            content,
            sourceMessageId,
            createdAt: now,
            updatedAt: now,
            lastUsedAt: now,
          },
          updated: false,
          pruned,
        }
      })
    },
    searchRules(botId, options = {}) {
      const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20)))
      const now = options.now ?? Date.now()
      const query = options.query?.trim() ?? ''

      let results: BotRuleItem[]
      if (query) {
        const queries = buildFtsQueries(query)
        if (!queries) return []
        const sql = `
          SELECT
            r.id, r.bot_id, r.content, r.source_message_id,
            r.created_at, r.updated_at, r.last_used_at,
            bm25(bot_rules_fts) AS rank
          FROM bot_rules_fts
          JOIN bot_rules r ON r.id = bot_rules_fts.rowid
          WHERE bot_rules_fts MATCH ? AND r.bot_id = ?
          ORDER BY rank ASC, COALESCE(r.last_used_at, r.updated_at) DESC, r.id DESC
          LIMIT ?
        `
        const stmt = db.prepare(sql)
        let rows = stmt.all(queries.strict, botId, limit)
        if (rows.length === 0 && queries.fallback) {
          rows = stmt.all(queries.fallback, botId, limit)
        }
        results = rows.map(rowToRuleItem)
      } else {
        results = stmtListRecentRules.all(botId, limit).map(rowToRuleItem)
      }

      if (results.length > 0) {
        withTransaction(db, () => {
          for (const item of results) {
            stmtTouchRule.run(now, item.id)
          }
        })
        results = results.map((item) => ({ ...item, lastUsedAt: now }))
      }
      return results
    },
    listRulesForAgentsMd(botId) {
      return stmtListRulesForAgentsMd.all(botId).map(rowToRuleItem)
    },
    listRules(botId) {
      return stmtListRules.all(botId).map(rowToRuleItem)
    },
    deleteRule(botId, ruleId) {
      if (!Number.isFinite(ruleId)) return null
      const id = Math.floor(ruleId)
      if (id <= 0) return null
      return withTransaction(db, () => {
        const existing = stmtGetRuleForBot.get(id, botId)
        if (!existing) return null
        stmtFtsDeleteRule.run(id, String(existing.content ?? ''))
        stmtDeleteRuleById.run(id)
        return rowToRuleItem(existing)
      })
    },
    pruneRules(botId, maxRules = BOT_RULE_MAX_PER_BOT) {
      return withTransaction(db, () => pruneRulesInTx(botId, maxRules))
    },
    getAlwaysAllowedTools(botId) {
      const rows = stmtListToolApprovals.all(botId)
      const allowed = new Set<string>()
      for (const row of rows) {
        if (String(row.policy ?? '') === 'always') {
          const toolName = String(row.tool_name ?? '').trim()
          if (toolName) allowed.add(toolName)
        }
      }
      return allowed
    },
    listToolApprovals(botId) {
      return stmtListToolApprovals.all(botId).map(rowToToolApprovalRecord)
    },
    setToolApproval(botId, toolName, policy, updatedAt = Date.now()) {
      const normalized = toolName.trim()
      if (!normalized) throw new Error('Tool name must not be empty.')
      stmtUpsertToolApproval.run(botId, normalized, policy, updatedAt)
    },
    deleteToolApproval(botId, toolName) {
      const res = stmtDeleteToolApproval.run(botId, toolName.trim())
      return Number(res.changes) > 0
    },
    clearToolApprovals(botId) {
      const res = stmtClearToolApprovals.run(botId)
      return Number(res.changes)
    },
    nextAttachmentSeq(_botId) {
      const seqRow = stmtNextAttachmentSeq.get()
      if (seqRow && seqRow.seq !== undefined && seqRow.seq !== null) {
        return Number(seqRow.seq) + 1
      }
      const maxRow = stmtMaxAttachmentSeq.get()
      return Number(maxRow?.max_seq ?? 0) + 1
    },
    insertAttachment(input) {
      return withTransaction(db, () => {
        const res = stmtInsertAttachment.run(
          input.id,
          input.botId,
          input.messageId ?? null,
          input.storedName,
          input.storedPath,
          input.originalPath ?? null,
          input.originalName,
          input.mimeType,
          Math.max(0, Math.floor(input.sizeBytes)),
          validAttachmentKind(input.kind),
          validExtractionStatus(input.extractionStatus),
          input.extractionError ?? null,
          input.extractedText ?? '',
          input.imageDescription ?? '',
          input.createdAt,
        )
        const seq = Number(res.lastInsertRowid)
        stmtFtsInsertAttachment.run(
          seq,
          input.originalName,
          input.extractedText ?? '',
          input.imageDescription ?? '',
        )
        return {
          ...input,
          messageId: input.messageId ?? null,
          originalPath: input.originalPath ?? null,
          extractionError: input.extractionError ?? null,
          extractedText: input.extractedText ?? '',
          imageDescription: input.imageDescription ?? '',
        }
      })
    },
    linkAttachmentsToMessage(botId, attachmentIds, messageId) {
      if (attachmentIds.length === 0) return
      withTransaction(db, () => {
        for (const attachmentId of attachmentIds) {
          stmtLinkAttachmentMessage.run(messageId, botId, attachmentId)
        }
      })
    },
    updateAttachmentExtraction(botId, attachmentId, patch) {
      return withTransaction(db, () => {
        const existing = stmtGetAttachment.get(botId, attachmentId)
        if (!existing) return null
        const seq = Number(existing.seq)
        const prevOriginalName = String(existing.original_name ?? '')
        const prevExtracted = String(existing.extracted_text ?? '')
        const prevDescription = String(existing.image_description ?? '')
        const nextStatus = validExtractionStatus(patch.extractionStatus)
        const nextError = patch.extractionError !== undefined ? patch.extractionError : (existing.extraction_error as string | null)
        const nextExtracted = patch.extractedText !== undefined ? patch.extractedText : prevExtracted
        const nextDescription = patch.imageDescription !== undefined ? patch.imageDescription : prevDescription
        const ftsChanged = nextExtracted !== prevExtracted || nextDescription !== prevDescription
        if (ftsChanged) {
          stmtFtsDeleteAttachment.run(seq, prevOriginalName, prevExtracted, prevDescription)
        }
        stmtUpdateAttachmentExtraction.run(
          nextStatus,
          nextError ?? null,
          nextExtracted,
          nextDescription,
          botId,
          attachmentId,
        )
        if (ftsChanged) {
          stmtFtsInsertAttachment.run(seq, prevOriginalName, nextExtracted, nextDescription)
        }
        const updated = stmtGetAttachment.get(botId, attachmentId)
        return updated ? rowToAttachmentRecord(updated) : null
      })
    },
    getAttachment(botId, attachmentId) {
      const row = stmtGetAttachment.get(botId, attachmentId)
      return row ? rowToAttachmentRecord(row) : null
    },
    listAttachments(botId) {
      return stmtListAttachments.all(botId).map(rowToAttachmentRecord)
    },
    deleteAttachment(botId, attachmentId) {
      return withTransaction(db, () => {
        const existing = stmtGetAttachment.get(botId, attachmentId)
        if (!existing) return null
        const seq = Number(existing.seq)
        stmtFtsDeleteAttachment.run(
          seq,
          String(existing.original_name ?? ''),
          String(existing.extracted_text ?? ''),
          String(existing.image_description ?? ''),
        )
        stmtDeleteAttachment.run(botId, attachmentId)
        return rowToAttachmentRecord(existing)
      })
    },
    searchAttachments(botId, options) {
      const queries = buildFtsQueries(options.query)
      if (!queries) return []
      const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 10)))
      const sql = `
        SELECT
          a.id,
          a.original_name,
          a.stored_name,
          a.kind,
          a.mime_type,
          a.message_id,
          a.extracted_text,
          a.image_description,
          bm25(bot_attachments_fts) AS rank,
          snippet(bot_attachments_fts, -1, '[', ']', '…', 24) AS excerpt
        FROM bot_attachments_fts
        JOIN bot_attachments a ON a.seq = bot_attachments_fts.rowid
        WHERE bot_attachments_fts MATCH ? AND a.bot_id = ?
        ORDER BY rank ASC, a.seq DESC
        LIMIT ?
      `
      const stmt = db.prepare(sql)
      let rows = stmt.all(queries.strict, botId, limit)
      if (rows.length === 0 && queries.fallback) {
        rows = stmt.all(queries.fallback, botId, limit)
      }
      return rows.map((row) => {
        const snippetRaw = typeof row.excerpt === 'string' && row.excerpt.trim() ? row.excerpt : ''
        const fallback =
          String(row.image_description ?? '').trim() ||
          String(row.extracted_text ?? '').trim() ||
          String(row.original_name ?? '')
        const excerptRaw = snippetRaw || fallback
        const excerpt = excerptRaw.length > 400 ? `${excerptRaw.slice(0, 399).trimEnd()}…` : excerptRaw
        return {
          attachmentId: String(row.id),
          name: String(row.original_name ?? ''),
          storedName: String(row.stored_name ?? ''),
          kind: validAttachmentKind(row.kind),
          mimeType: String(row.mime_type ?? 'application/octet-stream'),
          messageId: row.message_id === null || row.message_id === undefined ? null : Number(row.message_id),
          excerpt,
          rank: Number(row.rank ?? 0),
        }
      })
    },
    verifyFtsIntegrity() {
      verifyBotsFtsIntegrity(db)
    },
    hydrateTranscript(botId) {
      const rows = stmtListMessages.all(botId).map(rowToMessageRow)
      if (rows.length === 0) return { transcript: EMPTY_TRANSCRIPT, rowIds: new Map() }
      const items: AgentTranscriptItem[] = []
      const rowIds = new Map<number, number>()
      for (const row of rows) {
        const parsed = parsePersistedItem(row)
        if (!parsed) continue
        rowIds.set(items.length, row.id)
        items.push(parsed)
      }
      return {
        transcript: sanitizePersistedTranscript({ items, busy: false }),
        rowIds,
      }
    },
    close() {
      db.close()
    },
  }
}

/**
 * Open, configure, migrate, and return a `BotsDb` handle.
 * Closes the underlying SQLite connection if migration fails.
 */
export function openBotsDb(filePath: string, options: OpenBotsDbOptions = {}): BotsDb {
  if (filePath !== ':memory:') {
    mkdirSync(path.dirname(filePath), { recursive: true })
  }
  const db = openSqliteConnection(filePath)
  try {
    configureSqliteConnection(db)
    migrateDatabase(db, {
      name: 'bots',
      filePath,
      migrations: BOTS_MIGRATIONS,
      maxKnownVersion: BOTS_SCHEMA_VERSION,
      backup: options.backup,
      log: options.log,
      now: options.now,
      afterMigrate: (from, to, ctx) => {
        if (to >= 2) verifyBotsFtsIntegrity(ctx.db)
        options.afterMigrate?.(from, to, ctx)
      },
    })
    return createBotsDbHandle(db, filePath)
  } catch (error) {
    try {
      db.close()
    } catch {
      // Ignore close failures after a migration error.
    }
    throw error
  }
}
