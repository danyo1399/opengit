/**
 * Per-profile SQLite persistence for Bots (`bots.sqlite`).
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`) with WAL mode and
 * `PRAGMA foreign_keys = ON`, falling back to `better-sqlite3` if `node:sqlite`
 * is unavailable in the host runtime.
 */
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import {
  EMPTY_TRANSCRIPT,
  sanitizePersistedTranscript,
  validAgentAccess,
  type AgentAccessMode,
  type AgentApprovalState,
  type AgentAttachmentInfo,
  type AgentTranscript,
  type AgentTranscriptItem,
} from '../shared/agentChat'
import { parseMessageQuote } from '../shared/bots'
import { validReasoningEffort } from '../shared/settings'
import type { AiModelRef, AiReasoningEffort } from '../shared/types'

export type BotMessageRole = 'user' | 'assistant' | 'system'
export type BotMessageKind = 'text' | 'thinking' | 'tool' | 'approval' | 'notice'

export interface BotRecord {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  instructions: string
  model: AiModelRef | null
  reasoningEffort: AiReasoningEffort | null
  accessMode: AgentAccessMode
  piSessionFile: string | null
  greeted: boolean
  lastMessage: string | null
  lastMessageAt: number | null
  unread: number
}

export interface BotMessageRow {
  id: number
  botId: string
  role: BotMessageRole
  kind: BotMessageKind
  payload: string
  at: number
}

interface SqliteRunResult {
  changes: number | bigint
  lastInsertRowid: number | bigint
}

interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult
  get(...params: unknown[]): Record<string, unknown> | undefined
  all(...params: unknown[]): Record<string, unknown>[]
}

interface SqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  close(): void
}

const require = createRequire(import.meta.url)

function openSqliteConnection(filePath: string): SqliteDatabase {
  try {
    const sqlite = require('node:sqlite') as { DatabaseSync?: new (filename: string) => SqliteDatabase }
    if (typeof sqlite.DatabaseSync === 'function') {
      return new sqlite.DatabaseSync(filePath)
    }
  } catch {
    // Fall through to better-sqlite3 fallback when node:sqlite is unavailable.
  }

  try {
    const BetterSqlite3 = require('better-sqlite3') as new (filename: string) => SqliteDatabase
    return new BetterSqlite3(filePath)
  } catch (error) {
    throw new Error(`No SQLite runtime available (node:sqlite and better-sqlite3 both failed): ${error instanceof Error ? error.message : String(error)}`)
  }
}

export const BOTS_SCHEMA_VERSION = 1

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

function rowToBotRecord(row: Record<string, unknown>): BotRecord {
  const reasoning = validReasoningEffort(row.reasoning_effort) ?? null
  return {
    id: String(row.id),
    name: String(row.name),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    instructions: String(row.instructions ?? ''),
    model: parseModelJson(row.model),
    reasoningEffort: reasoning,
    accessMode: validAgentAccess(row.access_mode),
    piSessionFile: typeof row.pi_session_file === 'string' && row.pi_session_file.trim() ? row.pi_session_file.trim() : null,
    greeted: Number(row.greeted ?? 0) !== 0,
    lastMessage: typeof row.last_message === 'string' ? row.last_message : null,
    lastMessageAt: row.last_message_at === null || row.last_message_at === undefined ? null : Number(row.last_message_at),
    unread: Math.max(0, Number(row.unread ?? 0) || 0),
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
    at: Number(row.at),
  }
}

/** Map a transcript item to its SQLite `bot_messages` `(role, kind)` columns. */
export function classifyTranscriptItem(item: AgentTranscriptItem): { role: BotMessageRole; kind: BotMessageKind } {
  switch (item.kind) {
    case 'user':
      return { role: 'user', kind: 'text' }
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

function parsePersistedItem(row: BotMessageRow): AgentTranscriptItem | null {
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
    const attachments = Array.isArray(obj.attachments) ? (obj.attachments as AgentAttachmentInfo[]) : undefined
    return {
      kind: 'user',
      text: typeof obj.text === 'string' ? obj.text : '',
      id: String(row.id),
      at: row.at,
      ...(attachments?.length ? { attachments } : {}),
      ...(quote ? { quote } : {}),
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
    const approvalRaw = obj.approval as { requestId?: unknown; answer?: unknown } | undefined
    const approval =
      approvalRaw &&
      typeof approvalRaw.requestId === 'string' &&
      (approvalRaw.answer === 'pending' || approvalRaw.answer === 'allowed' || approvalRaw.answer === 'denied')
        ? { requestId: approvalRaw.requestId, answer: approvalRaw.answer as AgentApprovalState }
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
  getBot(id: string): BotRecord | null
  insertBot(bot: BotRecord): void
  updateBot(
    id: string,
    patch: {
      name?: string
      instructions?: string
      model?: AiModelRef | null
      reasoningEffort?: AiReasoningEffort | null
      accessMode?: AgentAccessMode
      piSessionFile?: string | null
      greeted?: boolean
      lastMessage?: string | null
      lastMessageAt?: number | null
      unread?: number
      updatedAt: number
    },
  ): BotRecord | null
  incrementUnread(id: string, updatedAt: number): void
  clearUnread(id: string): boolean
  deleteBot(id: string): boolean
  insertMessage(botId: string, item: AgentTranscriptItem, at: number): number
  updateMessage(messageId: number, item: AgentTranscriptItem, at: number): void
  listMessages(botId: string): BotMessageRow[]
  hydrateTranscript(botId: string): { transcript: AgentTranscript; rowIds: Map<number, number> }
  close(): void
}

function migrate(db: SqliteDatabase): void {
  const versionRow = db.prepare('PRAGMA user_version').get()
  const currentVersion = Number(versionRow?.user_version ?? 0)
  if (currentVersion >= BOTS_SCHEMA_VERSION) return

  db.exec('BEGIN;')
  try {
    if (currentVersion < 1) {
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
    }
    db.exec(`PRAGMA user_version = ${BOTS_SCHEMA_VERSION};`)
    db.exec('COMMIT;')
  } catch (error) {
    db.exec('ROLLBACK;')
    throw error
  }
}

export function openBotsDb(filePath: string): BotsDb {
  if (filePath !== ':memory:') {
    mkdirSync(path.dirname(filePath), { recursive: true })
  }
  const db = openSqliteConnection(filePath)
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec('PRAGMA busy_timeout = 5000;')
  migrate(db)

  const stmtListBots = db.prepare(
    'SELECT * FROM bots ORDER BY COALESCE(last_message_at, created_at) DESC, updated_at DESC, created_at DESC',
  )
  const stmtGetBot = db.prepare('SELECT * FROM bots WHERE id = ?')
  const stmtInsertBot = db.prepare(`
    INSERT INTO bots (
      id, name, created_at, updated_at, instructions, model, reasoning_effort,
      access_mode, pi_session_file, greeted, last_message, last_message_at, unread
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtDeleteBot = db.prepare('DELETE FROM bots WHERE id = ?')
  const stmtIncrementUnread = db.prepare('UPDATE bots SET unread = unread + 1, updated_at = ? WHERE id = ?')
  const stmtClearUnread = db.prepare('UPDATE bots SET unread = 0 WHERE id = ? AND unread > 0')
  const stmtInsertMessage = db.prepare(
    'INSERT INTO bot_messages (bot_id, role, kind, payload, at) VALUES (?, ?, ?, ?, ?)',
  )
  const stmtUpdateMessage = db.prepare(
    'UPDATE bot_messages SET role = ?, kind = ?, payload = ?, at = ? WHERE id = ?',
  )
  const stmtListMessages = db.prepare('SELECT id, bot_id, role, kind, payload, at FROM bot_messages WHERE bot_id = ? ORDER BY id ASC')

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
    getBot(id) {
      const row = stmtGetBot.get(id)
      return row ? rowToBotRecord(row) : null
    },
    insertBot(bot) {
      stmtInsertBot.run(
        bot.id,
        bot.name,
        bot.createdAt,
        bot.updatedAt,
        bot.instructions,
        serializeModelJson(bot.model),
        bot.reasoningEffort,
        bot.accessMode,
        bot.piSessionFile,
        bot.greeted ? 1 : 0,
        bot.lastMessage,
        bot.lastMessageAt,
        bot.unread,
      )
    },
    updateBot(id, patch) {
      const existing = stmtGetBot.get(id)
      if (!existing) return null
      const current = rowToBotRecord(existing)
      const next: BotRecord = {
        ...current,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.instructions !== undefined ? { instructions: patch.instructions } : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.reasoningEffort !== undefined ? { reasoningEffort: patch.reasoningEffort } : {}),
        ...(patch.accessMode !== undefined ? { accessMode: patch.accessMode } : {}),
        ...(patch.piSessionFile !== undefined ? { piSessionFile: patch.piSessionFile } : {}),
        ...(patch.greeted !== undefined ? { greeted: patch.greeted } : {}),
        ...(patch.lastMessage !== undefined ? { lastMessage: patch.lastMessage } : {}),
        ...(patch.lastMessageAt !== undefined ? { lastMessageAt: patch.lastMessageAt } : {}),
        ...(patch.unread !== undefined ? { unread: patch.unread } : {}),
        updatedAt: patch.updatedAt,
      }
      db.prepare(`
        UPDATE bots SET
          name = ?,
          updated_at = ?,
          instructions = ?,
          model = ?,
          reasoning_effort = ?,
          access_mode = ?,
          pi_session_file = ?,
          greeted = ?,
          last_message = ?,
          last_message_at = ?,
          unread = ?
        WHERE id = ?
      `).run(
        next.name,
        next.updatedAt,
        next.instructions,
        serializeModelJson(next.model),
        next.reasoningEffort,
        next.accessMode,
        next.piSessionFile,
        next.greeted ? 1 : 0,
        next.lastMessage,
        next.lastMessageAt,
        next.unread,
        id,
      )
      return next
    },
    incrementUnread(id, updatedAt) {
      stmtIncrementUnread.run(updatedAt, id)
    },
    clearUnread(id) {
      const res = stmtClearUnread.run(id)
      return Number(res.changes) > 0
    },
    deleteBot(id) {
      const res = stmtDeleteBot.run(id)
      return Number(res.changes) > 0
    },
    insertMessage(botId, item, at) {
      const { role, kind } = classifyTranscriptItem(item)
      const res = stmtInsertMessage.run(botId, role, kind, JSON.stringify(item), at)
      return Number(res.lastInsertRowid)
    },
    updateMessage(messageId, item, at) {
      const { role, kind } = classifyTranscriptItem(item)
      stmtUpdateMessage.run(role, kind, JSON.stringify(item), at, messageId)
    },
    listMessages(botId) {
      return stmtListMessages.all(botId).map(rowToMessageRow)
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
