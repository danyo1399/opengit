/**
 * Team-scoped Trello-style Cards / Boards app: shared types, semantic palette
 * tokens (strict-CSP, zero inline styles), validation & size bounds, relative
 * ordering rank allocator, actor/assignee attribution projection, and pure
 * deterministic `replayTeamCardEvents` state reducer.
 *
 * Pure module free of Node, Electron, and DOM APIs so it can be shared between
 * main-process services, Desktop renderer, Remote Web, and unit tests.
 */
import type { MessageChainMeta } from './agentChat'
import {
  projectTeamMessageText,
  resolveTeamMemberAttribution,
  type BotTeamMention,
  type ProjectedTeamMemberIdentity,
} from './botMentions'
import type { BotQueuedLineage } from './botMetrics'
import { formatLocalDateTimeWithZone, safeRoutineTimezone } from './routines'
import { formatLocalDateTimeInputValue } from './zonedSchedule'

/** All 22 canonical Team Cards bot tool names (verb-first). */
export const BOT_TEAM_CARD_TOOL_NAMES = [
  // Discovery / read (all team members)
  'list_team_boards',
  'get_team_board',
  'list_team_cards',
  'get_team_card',
  'get_team_card_history',
  // Board, column & label management (team leader only for bot callers; owner UI allowed)
  'create_team_board',
  'update_team_board',
  'set_team_board_archived',
  'create_team_column',
  'update_team_column',
  'move_team_column',
  'set_team_column_archived',
  'create_team_label',
  'update_team_label',
  'delete_team_label',
  // Card operations (all team members)
  'create_team_card',
  'update_team_card',
  'move_team_card',
  'set_team_card_archived',
  'add_team_card_comment',
  'watch_team_card',
  'unwatch_team_card',
] as const

export type BotTeamCardToolName = (typeof BOT_TEAM_CARD_TOOL_NAMES)[number]

/** Fixed semantic color palette tokens (mapped to CSS classes; never arbitrary hex). */
export const BOT_CARD_COLORS = [
  { id: 'slate', label: 'Slate' },
  { id: 'blue', label: 'Blue' },
  { id: 'teal', label: 'Teal' },
  { id: 'green', label: 'Green' },
  { id: 'amber', label: 'Amber' },
  { id: 'orange', label: 'Orange' },
  { id: 'red', label: 'Red' },
  { id: 'pink', label: 'Pink' },
  { id: 'purple', label: 'Purple' },
  { id: 'indigo', label: 'Indigo' },
] as const

export type BotCardColorToken = (typeof BOT_CARD_COLORS)[number]['id']

export const BOT_CARD_COLOR_TOKENS: readonly BotCardColorToken[] = BOT_CARD_COLORS.map((c) => c.id)

const BOT_CARD_COLOR_SET: ReadonlySet<string> = new Set(BOT_CARD_COLOR_TOKENS)

export function isValidBotCardColorToken(value: unknown): value is BotCardColorToken {
  return typeof value === 'string' && BOT_CARD_COLOR_SET.has(value)
}

/** Deterministic semantic palette token for any card label string (used by v40 migration; zero inline styles). */
export function getBotCardLabelColorToken(label: string): BotCardColorToken {
  const normalized = label.trim().toLowerCase()
  let hash = 0
  for (let i = 0; i < normalized.length; i++) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0
  }
  return BOT_CARD_COLOR_TOKENS[hash % BOT_CARD_COLOR_TOKENS.length]
}

/**
 * Pick the default color for a newly created board label when no explicit color
 * is provided: chooses the first unused palette token in `BOT_CARD_COLORS` order,
 * wrapping deterministically by active label count modulo 10 once all 10 are used.
 */
export function pickDefaultBoardLabelColor(
  existingColors: readonly BotCardColorToken[],
): BotCardColorToken {
  const used = new Set<BotCardColorToken>(existingColors)
  for (const token of BOT_CARD_COLOR_TOKENS) {
    if (!used.has(token)) return token
  }
  return BOT_CARD_COLOR_TOKENS[existingColors.length % BOT_CARD_COLOR_TOKENS.length]
}

/** Default editable columns created automatically for every new board. */
export const BOT_BOARD_DEFAULT_COLUMN_NAMES = ['To do', 'Doing', 'Done'] as const

/** Bounds and cardinality invariants. */
export const BOT_TEAM_MAX_BOARDS = 50
export const BOT_BOARD_MAX_COLUMNS = 30
export const BOT_BOARD_MAX_LABELS = 50
export const BOT_BOARD_NAME_MAX_CHARS = 200
export const BOT_BOARD_DESCRIPTION_MAX_BYTES = 4 * 1024
export const BOT_COLUMN_NAME_MAX_CHARS = 120
export const BOT_CARD_TITLE_MAX_CHARS = 200
export const BOT_CARD_DESCRIPTION_MAX_BYTES = 32 * 1024
export const BOT_CARD_MAX_LABELS = 20
export const BOT_CARD_LABEL_MAX_CHARS = 40
export const BOT_CARD_MAX_ASSIGNEES = 20
export const BOT_CARD_MAX_WATCHERS = 50
export const BOT_CARD_MAX_REMINDERS = 5
export const BOT_CARD_REMINDER_MIN_OFFSET_MINUTES = 0
export const BOT_CARD_REMINDER_MAX_OFFSET_MINUTES = 43_200
export const BOT_CARD_RECURRENCE_MIN_INTERVAL = 1
export const BOT_CARD_RECURRENCE_MAX_INTERVAL = 365
export const BOT_CARD_DUE_SOON_WINDOW_MS = 24 * 60 * 60 * 1_000
export const BOT_CARD_COMMENT_MAX_BYTES = 16 * 1024
export const BOT_CARD_LIST_DEFAULT_LIMIT = 50
export const BOT_CARD_LIST_MAX_LIMIT = 100
export const BOT_CARD_HISTORY_DEFAULT_LIMIT = 50
export const BOT_CARD_HISTORY_MAX_LIMIT = 100

/** Structured recurring due-date frequencies. */
export const BOT_CARD_RECURRENCE_FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'] as const
export type BotCardRecurrenceFrequency = (typeof BOT_CARD_RECURRENCE_FREQUENCIES)[number]

const BOT_CARD_RECURRENCE_FREQUENCY_SET: ReadonlySet<string> = new Set(
  BOT_CARD_RECURRENCE_FREQUENCIES,
)

export interface BotCardRecurrence {
  frequency: BotCardRecurrenceFrequency
  /** Positive integer cadence interval (`1..365`). */
  interval: number
}

/** Derived due-date status for cards with a non-null `dueAt`. */
export const BOT_CARD_DUE_STATUSES = ['future', 'due-soon', 'overdue', 'complete'] as const
export type BotCardDueStatus = (typeof BOT_CARD_DUE_STATUSES)[number]

/** Common reminder minute-offset presets offered by Desktop and Remote Web editors. */
export const BOT_CARD_REMINDER_PRESETS: ReadonlyArray<{ offsetMinutes: number; label: string }> = [
  { offsetMinutes: 0, label: 'At due time' },
  { offsetMinutes: 10, label: '10 minutes before' },
  { offsetMinutes: 30, label: '30 minutes before' },
  { offsetMinutes: 60, label: '1 hour before' },
  { offsetMinutes: 1_440, label: '1 day before' },
  { offsetMinutes: 2_880, label: '2 days before' },
  { offsetMinutes: 10_080, label: '1 week before' },
]

/** Origin `source` tag stamped on `MessageOrigin` for Team Card watcher wakes. */
export const TEAM_CARD_WATCH_ORIGIN_SOURCE = 'team-card-watch'

/** Origin `source` tag stamped on `MessageOrigin` for Team Card comment mention wakes. */
export const TEAM_CARD_MENTION_ORIGIN_SOURCE = 'team-card-mention'

/** Origin `source` tag stamped on `MessageOrigin` for Team Card scheduled reminder wakes. */
export const TEAM_CARD_REMINDER_ORIGIN_SOURCE = 'team-card-reminder'

/** Maximum total UTF-8 characters for one formatted Team Card watcher wake message. */
export const MAX_TEAM_CARD_WAKE_CHARS = 12_000

/** Default rank gap between adjacent ordered columns or cards. */
export const BOT_CARD_RANK_STEP = 1024

// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).byteLength
  }
  // Pure fallback if TextEncoder is ever unavailable.
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4
      i += 1
    } else bytes += 3
  }
  return bytes
}

export type BotCardValidationResult<T> = { ok: true; value: T } | { ok: false; error: string }

export function validateSingleLineBoundedText(
  raw: unknown,
  label: string,
  maxChars: number,
): BotCardValidationResult<string> {
  if (typeof raw !== 'string') {
    return { ok: false, error: `${label} must be a non-empty string.` }
  }
  if (DISALLOWED_CONTROL_CHARS_RE.test(raw)) {
    return { ok: false, error: `${label} cannot contain control characters.` }
  }
  const normalized = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!normalized) {
    return { ok: false, error: `${label} cannot be empty.` }
  }
  if (normalized.length > maxChars) {
    return {
      ok: false,
      error: `${label} is too long (${normalized.length} chars; maximum is ${maxChars}).`,
    }
  }
  return { ok: true, value: normalized }
}

export function validateMarkdownBoundedText(
  raw: unknown,
  label: string,
  maxBytes: number,
  options?: { required?: boolean },
): BotCardValidationResult<string> {
  if (raw === undefined || raw === null) {
    if (options?.required) {
      return { ok: false, error: `${label} is required.` }
    }
    return { ok: true, value: '' }
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `${label} must be a string.` }
  }
  if (DISALLOWED_CONTROL_CHARS_RE.test(raw)) {
    return { ok: false, error: `${label} cannot contain control characters.` }
  }
  const normalized = raw.replace(/\r\n?/g, '\n')
  const trimmed = options?.required ? normalized.trim() : normalized
  if (options?.required && !trimmed) {
    return { ok: false, error: `${label} cannot be empty.` }
  }
  const byteLen = utf8ByteLength(trimmed)
  if (byteLen > maxBytes) {
    return {
      ok: false,
      error: `${label} exceeds maximum size (${byteLen} bytes; maximum is ${maxBytes} bytes).`,
    }
  }
  return { ok: true, value: trimmed }
}

export function validateOptionalColorToken(
  raw: unknown,
  fieldLabel = 'Color',
): BotCardValidationResult<BotCardColorToken | null> {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: null }
  }
  if (typeof raw !== 'string') {
    return {
      ok: false,
      error: `${fieldLabel} must be one of: ${BOT_CARD_COLOR_TOKENS.join(', ')}.`,
    }
  }
  const lowered = raw.trim().toLowerCase()
  if (!lowered) return { ok: true, value: null }
  if (!isValidBotCardColorToken(lowered)) {
    return {
      ok: false,
      error: `Invalid ${fieldLabel.toLowerCase()} "${raw.trim()}". Allowed palette tokens: ${BOT_CARD_COLOR_TOKENS.join(', ')}.`,
    }
  }
  return { ok: true, value: lowered }
}

export function validateRequiredColorToken(
  raw: unknown,
  fieldLabel = 'Color',
): BotCardValidationResult<BotCardColorToken> {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      error: `${fieldLabel} must be one of: ${BOT_CARD_COLOR_TOKENS.join(', ')}.`,
    }
  }
  const lowered = raw.trim().toLowerCase()
  if (!lowered || !isValidBotCardColorToken(lowered)) {
    return {
      ok: false,
      error: `Invalid ${fieldLabel.toLowerCase()} "${raw.trim()}". Allowed palette tokens: ${BOT_CARD_COLOR_TOKENS.join(', ')}.`,
    }
  }
  return { ok: true, value: lowered }
}

export function validateCardLabelIds(raw: unknown): BotCardValidationResult<string[]> {
  if (raw === undefined) {
    return { ok: true, value: [] }
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'labelIds must be an array of strings.' }
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { ok: false, error: 'labelIds entries must be non-empty strings.' }
    }
    const trimmed = item.trim()
    if (!trimmed) {
      return { ok: false, error: 'labelIds entries cannot be empty.' }
    }
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length > BOT_CARD_MAX_LABELS) {
      return {
        ok: false,
        error: `A card may have at most ${BOT_CARD_MAX_LABELS} labels.`,
      }
    }
  }
  return { ok: true, value: out }
}

export function validateCardLabels(raw: unknown): BotCardValidationResult<string[]> {
  if (raw === undefined) {
    return { ok: true, value: [] }
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'Labels must be an array of strings.' }
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const check = validateSingleLineBoundedText(item, 'Label', BOT_CARD_LABEL_MAX_CHARS)
    if (!check.ok) return check
    const key = check.value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(check.value)
    if (out.length > BOT_CARD_MAX_LABELS) {
      return {
        ok: false,
        error: `A card may have at most ${BOT_CARD_MAX_LABELS} labels.`,
      }
    }
  }
  return { ok: true, value: out }
}

export function clampTeamCardsListLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return BOT_CARD_LIST_DEFAULT_LIMIT
  }
  const rounded = Math.floor(limit)
  if (rounded < 1) return 1
  if (rounded > BOT_CARD_LIST_MAX_LIMIT) return BOT_CARD_LIST_MAX_LIMIT
  return rounded
}

export function clampTeamCardsHistoryLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return BOT_CARD_HISTORY_DEFAULT_LIMIT
  }
  const rounded = Math.floor(limit)
  if (rounded < 1) return 1
  if (rounded > BOT_CARD_HISTORY_MAX_LIMIT) return BOT_CARD_HISTORY_MAX_LIMIT
  return rounded
}

export function isValidBotCardRecurrenceFrequency(
  value: unknown,
): value is BotCardRecurrenceFrequency {
  return typeof value === 'string' && BOT_CARD_RECURRENCE_FREQUENCY_SET.has(value)
}

/** Validate a structured nullable recurrence rule `{ frequency, interval }` (interval 1..365). */
export function validateCardRecurrence(raw: unknown): BotCardValidationResult<BotCardRecurrence | null> {
  if (raw === null) {
    return { ok: true, value: null }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      error: `recurrence must be null or an object { frequency: ${BOT_CARD_RECURRENCE_FREQUENCIES.join(' | ')}, interval: 1..${BOT_CARD_RECURRENCE_MAX_INTERVAL} }.`,
    }
  }
  const rec = raw as Record<string, unknown>
  for (const key of Object.keys(rec)) {
    if (key !== 'frequency' && key !== 'interval') {
      return {
        ok: false,
        error: `Unexpected field "${key}" in recurrence; only "frequency" and "interval" are allowed.`,
      }
    }
  }
  if (!isValidBotCardRecurrenceFrequency(rec.frequency)) {
    return {
      ok: false,
      error: `Invalid recurrence frequency "${String(rec.frequency)}". Expected one of: ${BOT_CARD_RECURRENCE_FREQUENCIES.join(', ')}.`,
    }
  }
  const interval = rec.interval
  if (
    typeof interval !== 'number' ||
    !Number.isFinite(interval) ||
    !Number.isInteger(interval) ||
    interval < BOT_CARD_RECURRENCE_MIN_INTERVAL ||
    interval > BOT_CARD_RECURRENCE_MAX_INTERVAL
  ) {
    return {
      ok: false,
      error: `recurrence.interval must be an integer between ${BOT_CARD_RECURRENCE_MIN_INTERVAL} and ${BOT_CARD_RECURRENCE_MAX_INTERVAL}.`,
    }
  }
  return { ok: true, value: { frequency: rec.frequency, interval } }
}

/**
 * Validate a reminder offset array: rejects `null`, non-arrays, non-integers,
 * negative or `> 43200` minute offsets, and `> BOT_CARD_MAX_REMINDERS` (5)
 * unique offsets. Deduplicates and sorts ascending.
 */
export function validateCardReminders(raw: unknown): BotCardValidationResult<number[]> {
  if (raw === undefined) {
    return { ok: true, value: [] }
  }
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      error: `reminders must be an array of up to ${BOT_CARD_MAX_REMINDERS} integer minute offsets (${BOT_CARD_REMINDER_MIN_OFFSET_MINUTES}..${BOT_CARD_REMINDER_MAX_OFFSET_MINUTES}).`,
    }
  }
  const seen = new Set<number>()
  const out: number[] = []
  for (const entry of raw) {
    if (
      typeof entry !== 'number' ||
      !Number.isFinite(entry) ||
      !Number.isInteger(entry) ||
      entry < BOT_CARD_REMINDER_MIN_OFFSET_MINUTES ||
      entry > BOT_CARD_REMINDER_MAX_OFFSET_MINUTES
    ) {
      return {
        ok: false,
        error: `Each reminder offset must be an integer between ${BOT_CARD_REMINDER_MIN_OFFSET_MINUTES} and ${BOT_CARD_REMINDER_MAX_OFFSET_MINUTES} minutes.`,
      }
    }
    if (seen.has(entry)) continue
    seen.add(entry)
    out.push(entry)
    if (out.length > BOT_CARD_MAX_REMINDERS) {
      return {
        ok: false,
        error: `A card may have at most ${BOT_CARD_MAX_REMINDERS} reminders.`,
      }
    }
  }
  out.sort((a, b) => a - b)
  return { ok: true, value: out }
}

export function areCardRecurrencesEqual(
  a: BotCardRecurrence | null | undefined,
  b: BotCardRecurrence | null | undefined,
): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return a.frequency === b.frequency && a.interval === b.interval
}

export function areCardRemindersEqual(
  a: readonly number[] | undefined,
  b: readonly number[] | undefined,
): boolean {
  const listA = a ?? []
  const listB = b ?? []
  if (listA.length !== listB.length) return false
  for (let i = 0; i < listA.length; i++) {
    if (listA[i] !== listB[i]) return false
  }
  return true
}

/**
 * Derive display badge status for a card's due date:
 * - `null` when `dueAt === null`
 * - `'complete'` when `dueComplete === true`
 * - `'overdue'` when `dueAt < nowMs` while incomplete
 * - `'due-soon'` when `dueAt - nowMs <= 24h` while incomplete
 * - `'future'` otherwise
 */
export function deriveCardDueStatus(
  dueAt: number | null,
  dueComplete: boolean,
  nowMs = Date.now(),
): BotCardDueStatus | null {
  if (dueAt === null || !Number.isFinite(dueAt)) return null
  if (dueComplete) return 'complete'
  if (dueAt < nowMs) return 'overdue'
  if (dueAt - nowMs <= BOT_CARD_DUE_SOON_WINDOW_MS) return 'due-soon'
  return 'future'
}

/** Format a structured recurrence rule into concise human-readable text. */
export function formatCardRecurrenceLabel(recurrence: BotCardRecurrence | null | undefined): string {
  if (!recurrence) return 'Does not repeat'
  const { frequency, interval } = recurrence
  if (interval === 1) {
    switch (frequency) {
      case 'daily':
        return 'Daily'
      case 'weekly':
        return 'Weekly'
      case 'monthly':
        return 'Monthly'
      case 'yearly':
        return 'Yearly'
    }
  }
  const unit =
    frequency === 'daily'
      ? 'days'
      : frequency === 'weekly'
        ? 'weeks'
        : frequency === 'monthly'
          ? 'months'
          : 'years'
  return `Every ${interval} ${unit}`
}

/** Format a minute offset into a concise human-readable reminder label. */
export function formatCardReminderOffsetLabel(offsetMinutes: number): string {
  if (offsetMinutes === 0) return 'At due time'
  if (offsetMinutes % 10_080 === 0) {
    const weeks = offsetMinutes / 10_080
    return weeks === 1 ? '1 week before' : `${weeks} weeks before`
  }
  if (offsetMinutes % 1_440 === 0) {
    const days = offsetMinutes / 1_440
    return days === 1 ? '1 day before' : `${days} days before`
  }
  if (offsetMinutes % 60 === 0) {
    const hours = offsetMinutes / 60
    return hours === 1 ? '1 hour before' : `${hours} hours before`
  }
  return offsetMinutes === 1 ? '1 minute before' : `${offsetMinutes} minutes before`
}

/** Immutable append-only event types persisted in `bot_team_card_events`. */
export const BOT_TEAM_CARD_EVENT_TYPES = [
  'board.created',
  'board.updated',
  'board.archived',
  'board.restored',
  'column.created',
  'column.updated',
  'column.moved',
  'column.archived',
  'column.restored',
  'label.created',
  'label.updated',
  'label.deleted',
  'board.labels_migrated',
  'card.created',
  'card.updated',
  'card.moved',
  'card.archived',
  'card.restored',
  'card.watch_added',
  'card.watch_removed',
  'comment.added',
] as const

export type BotTeamCardEventType = (typeof BOT_TEAM_CARD_EVENT_TYPES)[number]

const BOT_TEAM_CARD_EVENT_TYPE_SET: ReadonlySet<string> = new Set(BOT_TEAM_CARD_EVENT_TYPES)

export function isValidBotTeamCardEventType(value: unknown): value is BotTeamCardEventType {
  return typeof value === 'string' && BOT_TEAM_CARD_EVENT_TYPE_SET.has(value)
}

export type BotTeamCardActorKind = 'bot' | 'user'

export interface BotTeamCardActor {
  actorKind: BotTeamCardActorKind
  actorBotId: string | null
  actorNameAtEvent: string
}

/** Projected actor/assignee identity combining canonical ID, snapshot, and live `@<slug>` display. */
export interface ProjectedTeamCardActor {
  kind: BotTeamCardActorKind
  botId: string | null
  displayName: string
  slug: string | null
  mention: string | null
  deleted: boolean
}

export interface ProjectedTeamCardAssignee {
  botId: string
  nameAtAssign: string
  displayName: string
  slug: string | null
  mention: string
  deleted: boolean
}

export interface ProjectedTeamCardWatcher {
  botId: string
  displayName: string
  slug: string | null
  mention: string
  deleted: boolean
}

export interface ProjectedTeamCardMention {
  botId: string
  nameAtSend: string
  displayName: string
  slug: string | null
  mention: string
  deleted: boolean
}

export function projectTeamCardActor(
  actor: BotTeamCardActor,
  currentNameById: ReadonlyMap<string, string>,
): ProjectedTeamCardActor {
  if (actor.actorKind === 'user' || !actor.actorBotId) {
    return {
      kind: 'user',
      botId: null,
      displayName: actor.actorNameAtEvent?.trim() || 'You',
      slug: null,
      mention: null,
      deleted: false,
    }
  }
  const attr: ProjectedTeamMemberIdentity = resolveTeamMemberAttribution(
    actor.actorBotId,
    actor.actorNameAtEvent,
    currentNameById,
  )
  return {
    kind: 'bot',
    botId: actor.actorBotId,
    displayName: attr.displayName,
    slug: attr.slug,
    mention: attr.mention,
    deleted: attr.deleted,
  }
}

export function projectTeamCardAssignee(
  botId: string,
  nameAtAssign: string,
  currentNameById: ReadonlyMap<string, string>,
): ProjectedTeamCardAssignee {
  const attr = resolveTeamMemberAttribution(botId, nameAtAssign, currentNameById)
  return {
    botId,
    nameAtAssign,
    displayName: attr.displayName,
    slug: attr.slug,
    mention: attr.mention,
    deleted: attr.deleted,
  }
}

export function projectTeamCardWatcher(
  botId: string,
  nameAtWatch: string,
  currentNameById: ReadonlyMap<string, string>,
): ProjectedTeamCardWatcher {
  const attr = resolveTeamMemberAttribution(botId, nameAtWatch, currentNameById)
  return {
    botId,
    displayName: attr.displayName,
    slug: attr.slug,
    mention: attr.mention,
    deleted: attr.deleted,
  }
}

export function projectTeamCardMention(
  mention: BotTeamMention,
  currentNameById: ReadonlyMap<string, string>,
): ProjectedTeamCardMention {
  const attr = resolveTeamMemberAttribution(mention.botId, mention.nameAtSend, currentNameById)
  return {
    botId: mention.botId,
    nameAtSend: mention.nameAtSend,
    displayName: attr.displayName,
    slug: attr.slug,
    mention: attr.mention,
    deleted: attr.deleted,
  }
}

/** Relative ordering anchor accepted by column and card move/create mutations. */
export interface BotCardMoveAnchor {
  beforeId?: string | null
  afterId?: string | null
  position?: 'start' | 'end' | null
}

/** Stored field change diff inside event payloads. */
export interface BotCardFieldDiff<T> {
  old: T
  new: T
}

export interface StoredCardAssigneeSnapshot {
  botId: string
  nameAtAssign: string
}

/** Resolved board-defined label snapshot used in card read DTOs and immutable event payloads. */
export interface BotTeamCardLabelSnapshot {
  id: string
  name: string
  color: BotCardColorToken
}

export function isBotTeamCardLabelSnapshot(value: unknown): value is BotTeamCardLabelSnapshot {
  if (!value || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.id === 'string' &&
    rec.id.length > 0 &&
    typeof rec.name === 'string' &&
    isValidBotCardColorToken(rec.color)
  )
}

export interface LabelCreatedPayload {
  labelId: string
  name: string
  color: BotCardColorToken
  /** True when emitted by schema v40 forward-only migration (preserves board.updatedAt). */
  migrated?: boolean
}

export interface LabelUpdatedPayload {
  labelId: string
  changes: {
    name?: BotCardFieldDiff<string>
    color?: BotCardFieldDiff<BotCardColorToken>
  }
}

export interface LabelDeletedPayload {
  labelId: string
  label: BotTeamCardLabelSnapshot
  affectedCardIds: string[]
}

export interface BoardLabelsMigratedPayload {
  /** Deterministic mapping of `cardId -> ordered labelIds` produced by schema v40 migration. */
  cardLabelIds: Record<string, string[]>
}

export interface InitialBoardColumnSpec {
  id: string
  name: string
  rank: number
  color: BotCardColorToken | null
}

export interface BoardCreatedPayload {
  name: string
  description: string
  color: BotCardColorToken | null
  columns: InitialBoardColumnSpec[]
}

export interface BoardUpdatedPayload {
  changes: {
    name?: BotCardFieldDiff<string>
    description?: BotCardFieldDiff<string>
    color?: BotCardFieldDiff<BotCardColorToken | null>
  }
}

export interface BoardArchivedPayload {
  name: string
}

export interface BoardRestoredPayload {
  name: string
}

export interface ColumnCreatedPayload {
  name: string
  color: BotCardColorToken | null
  rank: number
  anchor?: BotCardMoveAnchor
  rebalancedRanks?: Record<string, number>
}

export interface ColumnUpdatedPayload {
  changes: {
    name?: BotCardFieldDiff<string>
    color?: BotCardFieldDiff<BotCardColorToken | null>
  }
}

export interface ColumnMovedPayload {
  fromRank: number
  toRank: number
  anchor: BotCardMoveAnchor
  rebalancedRanks?: Record<string, number>
}

export interface ColumnArchivedPayload {
  name: string
}

export interface ColumnRestoredPayload {
  name: string
  rank: number
  rebalancedRanks?: Record<string, number>
}

export interface CardCreatedPayload {
  title: string
  description: string
  /** Post-v40 canonical board label IDs (absent on pre-v40 legacy events). */
  labelIds?: string[]
  /** Resolved `{ id, name, color }` snapshots on post-v40 events, or legacy free-form strings on pre-v40 events. */
  labels: Array<BotTeamCardLabelSnapshot | string>
  assignees: StoredCardAssigneeSnapshot[]
  /** Post-v43 optional UTC due timestamp (absent/null on pre-v43 legacy events). */
  dueAt?: number | null
  /** Post-v43 optional completion flag (defaults to false). */
  dueComplete?: boolean
  /** Post-v43 optional structured recurrence rule (defaults to null). */
  recurrence?: BotCardRecurrence | null
  /** Post-v43 optional wall-clock anchor epoch ms for recurring advancement. */
  dueAnchorAt?: number | null
  /** Post-v43 optional sorted unique reminder minute offsets (defaults to []). */
  reminders?: number[]
  rank: number
  anchor?: BotCardMoveAnchor
  rebalancedRanks?: Record<string, number>
}

export type CardUpdatedLabelsChange =
  | {
      added: BotTeamCardLabelSnapshot[]
      removed: BotTeamCardLabelSnapshot[]
      old: BotTeamCardLabelSnapshot[]
      new: BotTeamCardLabelSnapshot[]
      oldLabelIds?: string[]
      newLabelIds?: string[]
    }
  | {
      added: string[]
      removed: string[]
      old: string[]
      new: string[]
    }

export interface CardRecurrenceCompletedInfo {
  completedDueAt: number
  nextDueAt: number
  recurrence: BotCardRecurrence
}

export interface CardUpdatedPayload {
  changes: {
    title?: BotCardFieldDiff<string>
    description?: BotCardFieldDiff<string>
    labels?: CardUpdatedLabelsChange
    assignees?: {
      added: StoredCardAssigneeSnapshot[]
      removed: StoredCardAssigneeSnapshot[]
    }
    dueAt?: BotCardFieldDiff<number | null>
    dueComplete?: BotCardFieldDiff<boolean>
    recurrence?: BotCardFieldDiff<BotCardRecurrence | null>
    dueAnchorAt?: BotCardFieldDiff<number | null>
    reminders?: BotCardFieldDiff<number[]>
    recurrenceCompleted?: CardRecurrenceCompletedInfo
  }
}

export interface CardMovedPayload {
  fromColumnId: string
  toColumnId: string
  fromRank: number
  toRank: number
  anchor: BotCardMoveAnchor
  rebalancedRanks?: Record<string, number>
}

export interface CardArchivedPayload {
  title: string
  columnId: string
}

export interface CardRestoredPayload {
  title: string
  fromColumnId: string
  toColumnId: string
  rank: number
  rebalancedRanks?: Record<string, number>
}

export interface CardWatchAddedPayload {
  botId: string
  nameAtWatch: string
}

export interface CardWatchRemovedPayload {
  botId: string
  nameAtWatch: string
  reason?: 'unwatched' | 'bot_deleted'
}

export interface CommentAddedPayload {
  commentId: string
  body: string
  /** Canonical deduplicated mentions resolved at send time (absent on legacy pre-v42 events). */
  mentions?: BotTeamMention[]
  /** True when this comment used the reserved `@all` broadcast token. */
  mentionAll?: boolean
}

export interface BotTeamCardPayloadMap {
  'board.created': BoardCreatedPayload
  'board.updated': BoardUpdatedPayload
  'board.archived': BoardArchivedPayload
  'board.restored': BoardRestoredPayload
  'column.created': ColumnCreatedPayload
  'column.updated': ColumnUpdatedPayload
  'column.moved': ColumnMovedPayload
  'column.archived': ColumnArchivedPayload
  'column.restored': ColumnRestoredPayload
  'label.created': LabelCreatedPayload
  'label.updated': LabelUpdatedPayload
  'label.deleted': LabelDeletedPayload
  'board.labels_migrated': BoardLabelsMigratedPayload
  'card.created': CardCreatedPayload
  'card.updated': CardUpdatedPayload
  'card.moved': CardMovedPayload
  'card.archived': CardArchivedPayload
  'card.restored': CardRestoredPayload
  'card.watch_added': CardWatchAddedPayload
  'card.watch_removed': CardWatchRemovedPayload
  'comment.added': CommentAddedPayload
}

export type BotTeamCardEventPayload = BotTeamCardPayloadMap[BotTeamCardEventType]

export type BotTeamCardEvent<T extends BotTeamCardEventType = BotTeamCardEventType> = {
  [K in T]: {
    teamId: string
    seq: number
    type: K
    actorKind: BotTeamCardActorKind
    actorBotId: string | null
    actorNameAtEvent: string
    boardId: string | null
    columnId: string | null
    cardId: string | null
    payload: BotTeamCardPayloadMap[K]
    at: number
  }
}[T]

/** Minimal sanitized live invalidation payload broadcast over `bot.teamCards` / `bots:team-cards`. */
export interface BotTeamCardsLiveEventPayload {
  teamId: string
  seq: number
  type: BotTeamCardEventType
  boardId: string | null
  cardId: string | null
  at: number
}

/** Raw SQLite/replay projection row types. */
export interface BotTeamBoardRecord {
  id: string
  teamId: string
  name: string
  description: string
  color: BotCardColorToken | null
  archived: boolean
  version: number
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export interface BotTeamBoardColumnRecord {
  id: string
  teamId: string
  boardId: string
  name: string
  rank: number
  color: BotCardColorToken | null
  archived: boolean
  version: number
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export interface BotTeamBoardLabelRecord {
  id: string
  teamId: string
  boardId: string
  name: string
  color: BotCardColorToken
  version: number
  createdAt: number
  updatedAt: number
}

export interface BotTeamCardRecord {
  id: string
  teamId: string
  boardId: string
  columnId: string
  rank: number
  title: string
  description: string
  dueAt: number | null
  dueComplete: boolean
  recurrence: BotCardRecurrence | null
  dueAnchorAt: number | null
  reminders: number[]
  archived: boolean
  version: number
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export interface BotTeamCardAssigneeRecord {
  teamId: string
  cardId: string
  botId: string
  nameAtAssign: string
  assignedAt: number
}

export interface BotTeamCardWatcherRecord {
  teamId: string
  cardId: string
  botId: string
  nameAtWatch: string
  watchedAt: number
}

export interface BotTeamCardCommentRecord {
  id: string
  teamId: string
  boardId: string
  cardId: string
  authorKind: BotTeamCardActorKind
  authorBotId: string | null
  authorNameAtEvent: string
  body: string
  mentions: BotTeamMention[]
  mentionAll: boolean
  createdAt: number
}

/** Deterministic replayed projection state for a single team. */
export interface ReplayedTeamCardsState {
  teamId: string | null
  latestSeq: number
  boards: Record<string, BotTeamBoardRecord>
  columns: Record<string, BotTeamBoardColumnRecord>
  labels: Record<string, BotTeamBoardLabelRecord>
  cards: Record<string, BotTeamCardRecord>
  /** Keyed by `cardId` -> label IDs sorted by board label creation order (`createdAt ASC, id ASC`). */
  cardLabels: Record<string, string[]>
  /** Keyed by `cardId` -> ordered assignees sorted by `assignedAt ASC, botId ASC`. */
  assignees: Record<string, BotTeamCardAssigneeRecord[]>
  /** Keyed by `cardId` -> ordered watchers sorted by `watchedAt ASC, botId ASC`. */
  watchers: Record<string, BotTeamCardWatcherRecord[]>
  /** Keyed by `cardId` -> chronological comments sorted by `createdAt ASC, id ASC`. */
  comments: Record<string, BotTeamCardCommentRecord[]>
}

export function compareBinaryString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function sortBoardLabelIds(
  ids: readonly string[],
  labelsById: Record<string, BotTeamBoardLabelRecord>,
): string[] {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (!labelsById[id] || seen.has(id)) continue
    seen.add(id)
    unique.push(id)
  }
  unique.sort((a, b) => {
    const la = labelsById[a]
    const lb = labelsById[b]
    return la.createdAt - lb.createdAt || compareBinaryString(la.id, lb.id)
  })
  return unique
}

function extractPostV40CreatedLabelIds(payload: CardCreatedPayload): string[] | null {
  if (Array.isArray(payload.labelIds)) {
    return payload.labelIds.filter((x): x is string => typeof x === 'string')
  }
  if (Array.isArray(payload.labels) && payload.labels.length > 0) {
    if (payload.labels.every(isBotTeamCardLabelSnapshot)) {
      return payload.labels.map((l) => l.id)
    }
  }
  return null
}

function extractPostV40UpdatedLabelIds(change: CardUpdatedLabelsChange): string[] | null {
  if ('newLabelIds' in change && Array.isArray(change.newLabelIds)) {
    return change.newLabelIds.filter((x): x is string => typeof x === 'string')
  }
  const hasAnySnapshot =
    change.new.some(isBotTeamCardLabelSnapshot) ||
    change.old.some(isBotTeamCardLabelSnapshot) ||
    change.added.some(isBotTeamCardLabelSnapshot) ||
    change.removed.some(isBotTeamCardLabelSnapshot)
  if (hasAnySnapshot) {
    return change.new.filter(isBotTeamCardLabelSnapshot).map((l) => l.id)
  }
  return null
}

/**
 * Pure deterministic event reducer: replays an ordered stream of
 * `bot_team_card_events` for a team and reproduces the exact projection tables
 * (`bot_team_boards`, `bot_team_board_columns`, `bot_team_board_labels`,
 * `bot_team_cards`, `bot_team_card_labels`, `bot_team_card_assignees`,
 * `bot_team_card_comments`).
 */
export function replayTeamCardEvents(events: readonly BotTeamCardEvent[]): ReplayedTeamCardsState {
  const ordered = [...events].sort((a, b) => a.seq - b.seq)
  const state: ReplayedTeamCardsState = {
    teamId: ordered[0]?.teamId ?? null,
    latestSeq: 0,
    boards: {},
    columns: {},
    labels: {},
    cards: {},
    cardLabels: {},
    assignees: {},
    watchers: {},
    comments: {},
  }

  for (const ev of ordered) {
    if (!state.teamId) state.teamId = ev.teamId
    if (ev.seq > state.latestSeq) state.latestSeq = ev.seq

    switch (ev.type) {
      case 'board.created': {
        const boardId = ev.boardId
        if (!boardId) break
        state.boards[boardId] = {
          id: boardId,
          teamId: ev.teamId,
          name: ev.payload.name,
          description: ev.payload.description,
          color: ev.payload.color ?? null,
          archived: false,
          version: 1,
          createdAt: ev.at,
          updatedAt: ev.at,
          archivedAt: null,
        }
        for (const col of ev.payload.columns) {
          state.columns[col.id] = {
            id: col.id,
            teamId: ev.teamId,
            boardId,
            name: col.name,
            rank: col.rank,
            color: col.color ?? null,
            archived: false,
            version: 1,
            createdAt: ev.at,
            updatedAt: ev.at,
            archivedAt: null,
          }
        }
        break
      }

      case 'board.updated': {
        const board = ev.boardId ? state.boards[ev.boardId] : undefined
        if (!board) break
        if (ev.payload.changes.name) board.name = ev.payload.changes.name.new
        if (ev.payload.changes.description) board.description = ev.payload.changes.description.new
        if (ev.payload.changes.color) board.color = ev.payload.changes.color.new
        board.version += 1
        board.updatedAt = ev.at
        break
      }

      case 'board.archived': {
        const board = ev.boardId ? state.boards[ev.boardId] : undefined
        if (!board) break
        board.archived = true
        board.archivedAt = ev.at
        board.version += 1
        board.updatedAt = ev.at
        break
      }

      case 'board.restored': {
        const board = ev.boardId ? state.boards[ev.boardId] : undefined
        if (!board) break
        board.archived = false
        board.archivedAt = null
        board.version += 1
        board.updatedAt = ev.at
        break
      }

      case 'column.created': {
        const boardId = ev.boardId
        const columnId = ev.columnId
        if (!boardId || !columnId) break
        if (ev.payload.rebalancedRanks) {
          for (const [id, newRank] of Object.entries(ev.payload.rebalancedRanks)) {
            if (state.columns[id]) state.columns[id].rank = newRank
          }
        }
        state.columns[columnId] = {
          id: columnId,
          teamId: ev.teamId,
          boardId,
          name: ev.payload.name,
          rank: ev.payload.rank,
          color: ev.payload.color ?? null,
          archived: false,
          version: 1,
          createdAt: ev.at,
          updatedAt: ev.at,
          archivedAt: null,
        }
        const board = state.boards[boardId]
        if (board) {
          board.version += 1
          board.updatedAt = ev.at
        }
        break
      }

      case 'column.updated': {
        const col = ev.columnId ? state.columns[ev.columnId] : undefined
        if (!col) break
        if (ev.payload.changes.name) col.name = ev.payload.changes.name.new
        if (ev.payload.changes.color) col.color = ev.payload.changes.color.new
        col.version += 1
        col.updatedAt = ev.at
        const board = state.boards[col.boardId]
        if (board) board.updatedAt = ev.at
        break
      }

      case 'column.moved': {
        const col = ev.columnId ? state.columns[ev.columnId] : undefined
        if (!col) break
        if (ev.payload.rebalancedRanks) {
          for (const [id, newRank] of Object.entries(ev.payload.rebalancedRanks)) {
            if (state.columns[id]) state.columns[id].rank = newRank
          }
        }
        col.rank = ev.payload.toRank
        col.version += 1
        col.updatedAt = ev.at
        const board = state.boards[col.boardId]
        if (board) {
          board.version += 1
          board.updatedAt = ev.at
        }
        break
      }

      case 'column.archived': {
        const col = ev.columnId ? state.columns[ev.columnId] : undefined
        if (!col) break
        col.archived = true
        col.archivedAt = ev.at
        col.version += 1
        col.updatedAt = ev.at
        const board = state.boards[col.boardId]
        if (board) {
          board.version += 1
          board.updatedAt = ev.at
        }
        break
      }

      case 'column.restored': {
        const col = ev.columnId ? state.columns[ev.columnId] : undefined
        if (!col) break
        if (ev.payload.rebalancedRanks) {
          for (const [id, newRank] of Object.entries(ev.payload.rebalancedRanks)) {
            if (state.columns[id]) state.columns[id].rank = newRank
          }
        }
        col.archived = false
        col.archivedAt = null
        col.rank = ev.payload.rank
        col.version += 1
        col.updatedAt = ev.at
        const board = state.boards[col.boardId]
        if (board) {
          board.version += 1
          board.updatedAt = ev.at
        }
        break
      }

      case 'label.created': {
        const boardId = ev.boardId
        const labelId = ev.payload.labelId
        if (!boardId || !labelId) break
        state.labels[labelId] = {
          id: labelId,
          teamId: ev.teamId,
          boardId,
          name: ev.payload.name,
          color: ev.payload.color,
          version: 1,
          createdAt: ev.at,
          updatedAt: ev.at,
        }
        if (ev.payload.migrated !== true) {
          const board = state.boards[boardId]
          if (board) board.updatedAt = ev.at
        }
        break
      }

      case 'label.updated': {
        const label = state.labels[ev.payload.labelId]
        if (!label) break
        if (ev.payload.changes.name) label.name = ev.payload.changes.name.new
        if (ev.payload.changes.color) label.color = ev.payload.changes.color.new
        label.version += 1
        label.updatedAt = ev.at
        const board = state.boards[label.boardId]
        if (board) board.updatedAt = ev.at
        break
      }

      case 'label.deleted': {
        const labelId = ev.payload.labelId
        const label = state.labels[labelId]
        const boardId = ev.boardId ?? label?.boardId ?? null
        delete state.labels[labelId]
        for (const [cid, list] of Object.entries(state.cardLabels)) {
          if (list.includes(labelId)) {
            state.cardLabels[cid] = list.filter((id) => id !== labelId)
          }
        }
        if (boardId) {
          const board = state.boards[boardId]
          if (board) board.updatedAt = ev.at
        }
        break
      }

      case 'board.labels_migrated': {
        const mapping = ev.payload.cardLabelIds ?? {}
        for (const [cardId, labelIds] of Object.entries(mapping)) {
          if (!state.cards[cardId]) continue
          state.cardLabels[cardId] = sortBoardLabelIds(labelIds, state.labels)
        }
        break
      }

      case 'card.created': {
        const boardId = ev.boardId
        const columnId = ev.columnId
        const cardId = ev.cardId
        if (!boardId || !columnId || !cardId) break
        if (ev.payload.rebalancedRanks) {
          for (const [id, newRank] of Object.entries(ev.payload.rebalancedRanks)) {
            if (state.cards[id]) state.cards[id].rank = newRank
          }
        }
        const createdDueAt =
          typeof ev.payload.dueAt === 'number' && Number.isFinite(ev.payload.dueAt)
            ? ev.payload.dueAt
            : null
        const createdRecurrenceCheck =
          ev.payload.recurrence !== undefined
            ? validateCardRecurrence(ev.payload.recurrence)
            : { ok: true as const, value: null }
        const createdRemindersCheck =
          ev.payload.reminders !== undefined
            ? validateCardReminders(ev.payload.reminders)
            : { ok: true as const, value: [] }
        const createdAnchorAt =
          typeof ev.payload.dueAnchorAt === 'number' && Number.isFinite(ev.payload.dueAnchorAt)
            ? ev.payload.dueAnchorAt
            : createdDueAt
        state.cards[cardId] = {
          id: cardId,
          teamId: ev.teamId,
          boardId,
          columnId,
          rank: ev.payload.rank,
          title: ev.payload.title,
          description: ev.payload.description,
          dueAt: createdDueAt,
          dueComplete: ev.payload.dueComplete === true && createdDueAt !== null,
          recurrence: createdDueAt !== null && createdRecurrenceCheck.ok ? createdRecurrenceCheck.value : null,
          dueAnchorAt: createdDueAt !== null ? createdAnchorAt : null,
          reminders: createdDueAt !== null && createdRemindersCheck.ok ? createdRemindersCheck.value : [],
          archived: false,
          version: 1,
          createdAt: ev.at,
          updatedAt: ev.at,
          archivedAt: null,
        }
        const postV40LabelIds = extractPostV40CreatedLabelIds(ev.payload)
        state.cardLabels[cardId] = postV40LabelIds
          ? sortBoardLabelIds(postV40LabelIds, state.labels)
          : []
        state.assignees[cardId] = ev.payload.assignees
          .map((a) => ({
            teamId: ev.teamId,
            cardId,
            botId: a.botId,
            nameAtAssign: a.nameAtAssign,
            assignedAt: ev.at,
          }))
          .sort((a, b) => a.assignedAt - b.assignedAt || compareBinaryString(a.botId, b.botId))
        state.watchers[cardId] = []
        state.comments[cardId] = []
        const col = state.columns[columnId]
        if (col) {
          col.version += 1
          col.updatedAt = ev.at
        }
        const board = state.boards[boardId]
        if (board) board.updatedAt = ev.at
        break
      }

      case 'card.updated': {
        const card = ev.cardId ? state.cards[ev.cardId] : undefined
        if (!card) break
        if (ev.payload.changes.title) card.title = ev.payload.changes.title.new
        if (ev.payload.changes.description) card.description = ev.payload.changes.description.new
        if (ev.payload.changes.labels) {
          const nextIds = extractPostV40UpdatedLabelIds(ev.payload.changes.labels)
          if (nextIds !== null) {
            state.cardLabels[card.id] = sortBoardLabelIds(nextIds, state.labels)
          }
        }
        if (ev.payload.changes.assignees) {
          const existing = [...(state.assignees[card.id] ?? [])]
          const removedSet = new Set(ev.payload.changes.assignees.removed.map((a) => a.botId))
          const kept = existing.filter((a) => !removedSet.has(a.botId))
          const keptIds = new Set(kept.map((a) => a.botId))
          for (const added of ev.payload.changes.assignees.added) {
            if (!keptIds.has(added.botId)) {
              kept.push({
                teamId: ev.teamId,
                cardId: card.id,
                botId: added.botId,
                nameAtAssign: added.nameAtAssign,
                assignedAt: ev.at,
              })
              keptIds.add(added.botId)
            }
          }
          kept.sort((a, b) => a.assignedAt - b.assignedAt || compareBinaryString(a.botId, b.botId))
          state.assignees[card.id] = kept
        }
        if (ev.payload.changes.dueAt !== undefined) {
          card.dueAt =
            typeof ev.payload.changes.dueAt.new === 'number' &&
            Number.isFinite(ev.payload.changes.dueAt.new)
              ? ev.payload.changes.dueAt.new
              : null
        }
        if (ev.payload.changes.dueComplete !== undefined) {
          card.dueComplete = ev.payload.changes.dueComplete.new === true
        }
        if (ev.payload.changes.recurrence !== undefined) {
          const recCheck = validateCardRecurrence(ev.payload.changes.recurrence.new)
          card.recurrence = recCheck.ok ? recCheck.value : null
        }
        if (ev.payload.changes.dueAnchorAt !== undefined) {
          card.dueAnchorAt =
            typeof ev.payload.changes.dueAnchorAt.new === 'number' &&
            Number.isFinite(ev.payload.changes.dueAnchorAt.new)
              ? ev.payload.changes.dueAnchorAt.new
              : null
        } else if (ev.payload.changes.dueAt !== undefined && !ev.payload.changes.recurrenceCompleted) {
          card.dueAnchorAt = card.dueAt
        }
        if (ev.payload.changes.reminders !== undefined) {
          const remCheck = validateCardReminders(ev.payload.changes.reminders.new)
          card.reminders = remCheck.ok ? remCheck.value : []
        }
        if (card.dueAt === null) {
          card.dueComplete = false
          card.recurrence = null
          card.dueAnchorAt = null
          card.reminders = []
        }
        card.version += 1
        card.updatedAt = ev.at
        const board = state.boards[card.boardId]
        if (board) board.updatedAt = ev.at
        break
      }

      case 'card.moved': {
        const card = ev.cardId ? state.cards[ev.cardId] : undefined
        if (!card) break
        if (ev.payload.rebalancedRanks) {
          for (const [id, newRank] of Object.entries(ev.payload.rebalancedRanks)) {
            if (state.cards[id]) state.cards[id].rank = newRank
          }
        }
        const fromCol = state.columns[ev.payload.fromColumnId]
        const toCol = state.columns[ev.payload.toColumnId]
        card.columnId = ev.payload.toColumnId
        card.rank = ev.payload.toRank
        card.version += 1
        card.updatedAt = ev.at
        if (fromCol) {
          fromCol.version += 1
          fromCol.updatedAt = ev.at
        }
        if (toCol && toCol.id !== fromCol?.id) {
          toCol.version += 1
          toCol.updatedAt = ev.at
        }
        const board = state.boards[card.boardId]
        if (board) board.updatedAt = ev.at
        break
      }

      case 'card.archived': {
        const card = ev.cardId ? state.cards[ev.cardId] : undefined
        if (!card) break
        card.archived = true
        card.archivedAt = ev.at
        card.version += 1
        card.updatedAt = ev.at
        const col = state.columns[card.columnId]
        if (col) {
          col.version += 1
          col.updatedAt = ev.at
        }
        const board = state.boards[card.boardId]
        if (board) board.updatedAt = ev.at
        break
      }

      case 'card.restored': {
        const card = ev.cardId ? state.cards[ev.cardId] : undefined
        if (!card) break
        if (ev.payload.rebalancedRanks) {
          for (const [id, newRank] of Object.entries(ev.payload.rebalancedRanks)) {
            if (state.cards[id]) state.cards[id].rank = newRank
          }
        }
        card.archived = false
        card.archivedAt = null
        card.columnId = ev.payload.toColumnId
        card.rank = ev.payload.rank
        card.version += 1
        card.updatedAt = ev.at
        const col = state.columns[ev.payload.toColumnId]
        if (col) {
          col.version += 1
          col.updatedAt = ev.at
        }
        const board = state.boards[card.boardId]
        if (board) board.updatedAt = ev.at
        break
      }

      case 'card.watch_added': {
        const card = ev.cardId ? state.cards[ev.cardId] : undefined
        if (!card) break
        const existing = [...(state.watchers[card.id] ?? [])]
        if (!existing.some((w) => w.botId === ev.payload.botId)) {
          existing.push({
            teamId: ev.teamId,
            cardId: card.id,
            botId: ev.payload.botId,
            nameAtWatch: ev.payload.nameAtWatch,
            watchedAt: ev.at,
          })
          existing.sort((a, b) => a.watchedAt - b.watchedAt || compareBinaryString(a.botId, b.botId))
          state.watchers[card.id] = existing
        }
        break
      }

      case 'card.watch_removed': {
        const card = ev.cardId ? state.cards[ev.cardId] : undefined
        if (!card) break
        const existing = state.watchers[card.id] ?? []
        state.watchers[card.id] = existing.filter((w) => w.botId !== ev.payload.botId)
        break
      }

      case 'comment.added': {
        const boardId = ev.boardId
        const cardId = ev.cardId
        if (!boardId || !cardId) break
        const mentions: BotTeamMention[] = Array.isArray(ev.payload.mentions)
          ? ev.payload.mentions
              .filter(
                (m): m is BotTeamMention =>
                  Boolean(m && typeof m.botId === 'string' && m.botId.trim()),
              )
              .map((m) => ({
                botId: m.botId.trim(),
                nameAtSend:
                  typeof m.nameAtSend === 'string' && m.nameAtSend.trim()
                    ? m.nameAtSend
                    : m.botId.trim(),
              }))
          : []
        const mentionAll = ev.payload.mentionAll === true
        const list = state.comments[cardId] ?? (state.comments[cardId] = [])
        list.push({
          id: ev.payload.commentId,
          teamId: ev.teamId,
          boardId,
          cardId,
          authorKind: ev.actorKind,
          authorBotId: ev.actorBotId,
          authorNameAtEvent: ev.actorNameAtEvent,
          body: ev.payload.body,
          mentions,
          mentionAll,
          createdAt: ev.at,
        })
        list.sort((a, b) => a.createdAt - b.createdAt || compareBinaryString(a.id, b.id))
        const card = state.cards[cardId]
        if (card) {
          card.updatedAt = ev.at
        }
        const board = state.boards[boardId]
        if (board) board.updatedAt = ev.at
        break
      }
    }
  }

  return state
}

export interface OrderedRankItem {
  id: string
  rank: number
}

export type RankPlacementResult =
  | {
      ok: true
      rank: number
      resolvedAnchor: BotCardMoveAnchor
      rebalancedRanks?: Record<string, number>
    }
  | {
      ok: false
      code: 'invalid_input' | 'not_found'
      error: string
    }

/**
 * Pure relative-order rank allocator with gap-spaced integer ranks and
 * deterministic rebalancing whenever the gap between neighbors narrows to <= 1.
 *
 * `siblings` must contain all currently active items in the target container
 * (board for columns; column for cards), optionally including `movingId` (which
 * is automatically excluded before computing the insertion slot).
 */
export function computeRelativeRank(input: {
  siblings: readonly OrderedRankItem[]
  movingId?: string | null
  anchor?: BotCardMoveAnchor | null
  defaultToEnd?: boolean
}): RankPlacementResult {
  const anchor = input.anchor ?? {}
  if (anchor.beforeId !== undefined && anchor.beforeId !== null) {
    if (typeof anchor.beforeId !== 'string' || !anchor.beforeId.trim()) {
      return {
        ok: false,
        code: 'invalid_input',
        error: 'Invalid beforeId: expected a non-empty string.',
      }
    }
  }
  if (anchor.afterId !== undefined && anchor.afterId !== null) {
    if (typeof anchor.afterId !== 'string' || !anchor.afterId.trim()) {
      return {
        ok: false,
        code: 'invalid_input',
        error: 'Invalid afterId: expected a non-empty string.',
      }
    }
  }
  const beforeId = typeof anchor.beforeId === 'string' ? anchor.beforeId.trim() : null
  const afterId = typeof anchor.afterId === 'string' ? anchor.afterId.trim() : null
  const position =
    anchor.position === 'start' || anchor.position === 'end' ? anchor.position : null

  if (
    anchor.position !== undefined &&
    anchor.position !== null &&
    anchor.position !== 'start' &&
    anchor.position !== 'end'
  ) {
    return {
      ok: false,
      code: 'invalid_input',
      error: 'Invalid position: expected "start" or "end".',
    }
  }

  const specifiedCount = (beforeId ? 1 : 0) + (afterId ? 1 : 0) + (position ? 1 : 0)
  if (specifiedCount > 1) {
    return {
      ok: false,
      code: 'invalid_input',
      error: 'Conflicting move anchors: specify at most one of beforeId, afterId, or position.',
    }
  }

  if (input.movingId && (beforeId === input.movingId || afterId === input.movingId)) {
    return {
      ok: false,
      code: 'invalid_input',
      error: 'Cannot anchor an item relative to itself.',
    }
  }

  if (specifiedCount === 0 && !input.defaultToEnd) {
    return {
      ok: false,
      code: 'invalid_input',
      error: 'Provide beforeId, afterId, or position ("start" | "end") to reorder.',
    }
  }

  const sortedOthers = input.siblings
    .filter((item) => item.id !== input.movingId)
    .sort((a, b) => a.rank - b.rank || compareBinaryString(a.id, b.id))

  const effectivePosition: 'start' | 'end' | null =
    specifiedCount === 0 ? 'end' : position

  let insertIndex = sortedOthers.length
  let resolvedAnchor: BotCardMoveAnchor = {}

  if (effectivePosition === 'start') {
    insertIndex = 0
    resolvedAnchor = { position: 'start' }
  } else if (effectivePosition === 'end') {
    insertIndex = sortedOthers.length
    resolvedAnchor = { position: 'end' }
  } else if (beforeId) {
    const idx = sortedOthers.findIndex((item) => item.id === beforeId)
    if (idx < 0) {
      return {
        ok: false,
        code: 'not_found',
        error: `Anchor beforeId "${beforeId}" was not found among active items in the target container.`,
      }
    }
    insertIndex = idx
    resolvedAnchor = { beforeId }
  } else if (afterId) {
    const idx = sortedOthers.findIndex((item) => item.id === afterId)
    if (idx < 0) {
      return {
        ok: false,
        code: 'not_found',
        error: `Anchor afterId "${afterId}" was not found among active items in the target container.`,
      }
    }
    insertIndex = idx + 1
    resolvedAnchor = { afterId }
  }

  const rebalanceAll = (): RankPlacementResult => {
    const rebalancedRanks: Record<string, number> = {}
    let nextRank = BOT_CARD_RANK_STEP
    let assignedRank = BOT_CARD_RANK_STEP
    for (let i = 0; i <= sortedOthers.length; i++) {
      if (i === insertIndex) {
        assignedRank = nextRank
        nextRank += BOT_CARD_RANK_STEP
      }
      if (i < sortedOthers.length) {
        rebalancedRanks[sortedOthers[i].id] = nextRank
        nextRank += BOT_CARD_RANK_STEP
      }
    }
    return {
      ok: true,
      rank: assignedRank,
      resolvedAnchor,
      rebalancedRanks,
    }
  }

  if (sortedOthers.length === 0) {
    return { ok: true, rank: BOT_CARD_RANK_STEP, resolvedAnchor }
  }

  if (insertIndex === 0) {
    const firstRank = sortedOthers[0].rank
    if (firstRank <= 1) {
      return rebalanceAll()
    }
    return {
      ok: true,
      rank: Math.floor(firstRank / 2),
      resolvedAnchor,
    }
  }

  if (insertIndex === sortedOthers.length) {
    const lastRank = sortedOthers[sortedOthers.length - 1].rank
    if (lastRank > Number.MAX_SAFE_INTEGER - BOT_CARD_RANK_STEP * 2) {
      return rebalanceAll()
    }
    return {
      ok: true,
      rank: lastRank + BOT_CARD_RANK_STEP,
      resolvedAnchor,
    }
  }

  const prevRank = sortedOthers[insertIndex - 1].rank
  const nextRank = sortedOthers[insertIndex].rank
  if (nextRank - prevRank <= 1) {
    return rebalanceAll()
  }
  return {
    ok: true,
    rank: prevRank + Math.floor((nextRank - prevRank) / 2),
    resolvedAnchor,
  }
}

/* ========================================================================== *
 * Projected read DTOs returned by main-process service, IPC, REST, and tools *
 * ========================================================================== */

export interface BotTeamBoardSummary {
  id: string
  teamId: string
  name: string
  description: string
  color: BotCardColorToken | null
  archived: boolean
  version: number
  columnCount: number
  activeColumnCount: number
  cardCount: number
  activeCardCount: number
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export type BotTeamBoardLabelView = BotTeamBoardLabelRecord

/** Compact card summary used inside `get_team_board` and `list_team_cards` (omits full Markdown description). */
export interface BotTeamCardSummary {
  id: string
  teamId: string
  boardId: string
  columnId: string
  rank: number
  title: string
  hasDescription: boolean
  labels: BotTeamCardLabelSnapshot[]
  assignees: ProjectedTeamCardAssignee[]
  watchers: ProjectedTeamCardWatcher[]
  isWatching: boolean
  dueAt: number | null
  dueComplete: boolean
  dueStatus: BotCardDueStatus | null
  recurrence: BotCardRecurrence | null
  reminders: number[]
  nextReminderAt: number | null
  commentCount: number
  archived: boolean
  version: number
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export interface BotTeamBoardColumnView {
  id: string
  teamId: string
  boardId: string
  name: string
  rank: number
  color: BotCardColorToken | null
  archived: boolean
  version: number
  cardCount: number
  activeCardCount: number
  cards: BotTeamCardSummary[]
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export interface BotTeamBoardDetail {
  board: BotTeamBoardSummary
  labels: BotTeamBoardLabelView[]
  columns: BotTeamBoardColumnView[]
  archivedColumns: BotTeamBoardColumnView[]
  archivedCards: BotTeamCardSummary[]
  latestSeq: number
}

export interface BotTeamCardCommentView {
  id: string
  teamId: string
  boardId: string
  cardId: string
  author: ProjectedTeamCardActor
  /** Immutable raw Markdown body as originally submitted. */
  body: string
  /** Rename-safe projected Markdown body (preserving code spans/fences). */
  projectedBody: string
  /** Resolved canonical mentions with live `@<slug>` attribution and deleted-member fallback. */
  mentions: ProjectedTeamCardMention[]
  /** True when the comment included the `@all` team broadcast token. */
  mentionAll: boolean
  createdAt: number
}

export interface BotTeamCardDetail {
  id: string
  teamId: string
  boardId: string
  columnId: string
  columnName: string
  columnArchived: boolean
  rank: number
  title: string
  description: string
  labels: BotTeamCardLabelSnapshot[]
  assignees: ProjectedTeamCardAssignee[]
  watchers: ProjectedTeamCardWatcher[]
  isWatching: boolean
  dueAt: number | null
  dueComplete: boolean
  dueStatus: BotCardDueStatus | null
  recurrence: BotCardRecurrence | null
  reminders: number[]
  nextReminderAt: number | null
  comments: BotTeamCardCommentView[]
  commentCount: number
  archived: boolean
  version: number
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export interface BotTeamCardHistoryItem {
  teamId: string
  seq: number
  type: BotTeamCardEventType
  actor: ProjectedTeamCardActor
  boardId: string | null
  columnId: string | null
  cardId: string | null
  payload: BotTeamCardEventPayload
  summary: string
  at: number
}

export interface BotTeamCardHistoryPage {
  teamId: string
  cardId: string
  events: BotTeamCardHistoryItem[]
  hasMore: boolean
  nextBeforeSeq: number | null
  totalEvents: number
}

export interface BotTeamCardsListPage {
  teamId: string
  cards: BotTeamCardSummary[]
  total: number
  hasMore: boolean
  offset: number
  limit: number
}

export interface BotTeamBoardsListResult {
  teamId: string
  boards: BotTeamBoardSummary[]
  latestSeq: number
  degraded?: boolean
}

export interface ListTeamBoardsOptions {
  includeArchived?: boolean
}

export interface GetTeamBoardOptions {
  includeArchived?: boolean
}

export interface ListTeamCardsOptions {
  boardId?: string
  columnId?: string
  assigneeBotId?: string
  /** Canonical board label ID filter (cannot be combined with `label`). */
  labelId?: string
  /** Legacy case-insensitive label name filter (cannot be combined with `labelId`). */
  label?: string
  archived?: 'active' | 'archived' | 'all'
  query?: string
  limit?: number
  offset?: number
}

export interface GetTeamCardHistoryOptions {
  beforeSeq?: number
  limit?: number
}

export interface CreateTeamBoardInput {
  name: string
  description?: string
  color?: BotCardColorToken | null
}

export interface UpdateTeamBoardInput {
  name?: string
  description?: string
  color?: BotCardColorToken | null
  expectedVersion?: number
}

export interface SetTeamBoardArchivedInput {
  archived: boolean
  expectedVersion?: number
}

export interface CreateTeamColumnInput {
  name: string
  color?: BotCardColorToken | null
  beforeId?: string | null
  afterId?: string | null
  position?: 'start' | 'end' | null
  expectedVersion?: number
}

export interface UpdateTeamColumnInput {
  name?: string
  color?: BotCardColorToken | null
  expectedVersion?: number
}

export interface MoveTeamColumnInput {
  beforeId?: string | null
  afterId?: string | null
  position?: 'start' | 'end' | null
  expectedVersion?: number
  expectedColumnVersion?: number
  includeArchived?: boolean
}

export interface SetTeamColumnArchivedInput {
  archived: boolean
  expectedVersion?: number
}

export interface CreateTeamLabelInput {
  name: string
  /** Optional semantic palette color token; defaults to the first unused token in `BOT_CARD_COLORS` order (wrapping mod 10). */
  color?: BotCardColorToken
}

export interface UpdateTeamLabelInput {
  name?: string
  color?: BotCardColorToken
  expectedVersion?: number
}

export interface DeleteTeamLabelInput {
  expectedVersion?: number
}

export interface DeleteTeamLabelResult {
  deletedLabel: BotTeamBoardLabelView
  affectedCardIds: string[]
}

export interface CreateTeamCardInput {
  boardId: string
  columnId: string
  title: string
  description?: string
  /** Canonical board label IDs on the target board (cannot be combined with `labels`). */
  labelIds?: string[]
  /** Legacy compatibility alias: case-insensitive board label names (never auto-created; cannot be combined with `labelIds`). */
  labels?: string[]
  /** Canonical bot IDs or `@handles` (resolved to active team member canonical IDs). */
  assigneeBotIds?: string[]
  /** Optional due timestamp: UTC epoch ms, ISO-8601 with offset/`Z`, profile-local `YYYY-MM-DDTHH:mm(:ss)`, or `null`. */
  dueAt?: string | number | null
  /** Optional completion flag (requires non-null `dueAt`). */
  dueComplete?: boolean
  /** Optional structured recurrence rule (requires non-null `dueAt`). */
  recurrence?: BotCardRecurrence | null
  /** Optional up to 5 reminder minute offsets `0..43200` (requires non-null `dueAt`). */
  reminders?: number[]
  beforeId?: string | null
  afterId?: string | null
  position?: 'start' | 'end' | null
  expectedVersion?: number
}

export interface UpdateTeamCardInput {
  title?: string
  description?: string
  /** Canonical replacement board label IDs (cannot be combined with `labels`). */
  labelIds?: string[]
  /** Legacy compatibility alias: replacement case-insensitive board label names (cannot be combined with `labelIds`). */
  labels?: string[]
  /** Replaces the full assignee list when provided. */
  assigneeBotIds?: string[]
  addAssigneeBotIds?: string[]
  removeAssigneeBotIds?: string[]
  /** Set due timestamp (ISO-8601, profile-local `YYYY-MM-DDTHH:mm(:ss)`, or UTC epoch ms), or `null` to clear all scheduling fields. */
  dueAt?: string | number | null
  /** Toggle completion; setting `true` on a recurring card atomically advances `dueAt` and resets `dueComplete: false`. */
  dueComplete?: boolean
  /** Set or clear (`null`) structured recurrence rule (requires non-null `dueAt`). */
  recurrence?: BotCardRecurrence | null
  /** Replacement array of up to 5 reminder minute offsets `0..43200` (`[]` clears; `undefined` leaves untouched; requires non-null `dueAt`). */
  reminders?: number[]
  expectedVersion?: number
}

export interface MoveTeamCardInput {
  columnId: string
  beforeId?: string | null
  afterId?: string | null
  position?: 'start' | 'end' | null
  expectedVersion?: number
  expectedColumnVersion?: number
}

export interface SetTeamCardArchivedInput {
  archived: boolean
  /** Optional target active column override when restoring a card whose original column is archived. */
  columnId?: string
  expectedVersion?: number
}

export interface AddTeamCardCommentInput {
  body: string
  expectedVersion?: number
}

export type BotTeamCardErrorCode =
  | 'degraded'
  | 'not_found'
  | 'forbidden'
  | 'invalid_input'
  | 'version_conflict'
  | 'label_name_conflict'
  | 'column_not_empty'
  | 'last_active_column'
  | 'column_archived'
  | 'card_archived'
  | 'board_archived'
  | 'limit_exceeded'

export interface BotTeamCardConflictInfo {
  entityType: 'board' | 'column' | 'card' | 'label'
  entityId: string
  expectedVersion: number
  currentVersion: number
  currentState: Record<string, unknown>
}

/** Structured error thrown by Team Cards service mutations and reads. */
export class BotTeamCardError extends Error {
  readonly code: BotTeamCardErrorCode
  readonly conflict?: BotTeamCardConflictInfo

  constructor(code: BotTeamCardErrorCode, message: string, conflict?: BotTeamCardConflictInfo) {
    super(message)
    this.name = 'BotTeamCardError'
    this.code = code
    if (conflict) this.conflict = conflict
  }
}

/** Format a concise human-readable summary of a single Team Card history event. */
export function formatTeamCardEventSummary(
  ev: BotTeamCardEvent,
  options?: {
    columnNameById?: ReadonlyMap<string, string>
    currentNameById?: ReadonlyMap<string, string>
    timezone?: string
  },
): string {
  const colLabel = (id: string | null | undefined): string => {
    if (!id) return 'column'
    return options?.columnNameById?.get(id) || id
  }
  const memberLabel = (botId: string, snapshot: string): string => {
    const map = options?.currentNameById ?? new Map<string, string>()
    const proj = projectTeamCardAssignee(botId, snapshot, map)
    return proj.deleted ? `${proj.displayName} (deleted)` : proj.mention
  }
  const formatDueTs = (ts: number | null | undefined): string => {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return 'none'
    return options?.timezone
      ? formatLocalDateTimeWithZone(ts, safeRoutineTimezone(options.timezone))
      : new Date(ts).toISOString()
  }

  switch (ev.type) {
    case 'board.created':
      return `Created board "${ev.payload.name}"`
    case 'board.updated': {
      const parts: string[] = []
      if (ev.payload.changes.name) {
        parts.push(`renamed board from "${ev.payload.changes.name.old}" to "${ev.payload.changes.name.new}"`)
      }
      if (ev.payload.changes.description) parts.push('updated board description')
      if (ev.payload.changes.color) {
        parts.push(`changed board color to ${ev.payload.changes.color.new ?? 'default'}`)
      }
      return parts.length > 0 ? parts.join('; ') : 'Updated board'
    }
    case 'board.archived':
      return `Archived board "${ev.payload.name}"`
    case 'board.restored':
      return `Restored board "${ev.payload.name}"`
    case 'column.created':
      return `Created column "${ev.payload.name}"`
    case 'column.updated': {
      const parts: string[] = []
      if (ev.payload.changes.name) {
        parts.push(`renamed column from "${ev.payload.changes.name.old}" to "${ev.payload.changes.name.new}"`)
      }
      if (ev.payload.changes.color) {
        parts.push(`changed column color to ${ev.payload.changes.color.new ?? 'default'}`)
      }
      return parts.length > 0 ? parts.join('; ') : 'Updated column'
    }
    case 'column.moved':
      return 'Reordered column'
    case 'column.archived':
      return `Archived column "${ev.payload.name}"`
    case 'column.restored':
      return `Restored column "${ev.payload.name}"`
    case 'label.created':
      return ev.payload.migrated
        ? `Migrated label "${ev.payload.name}" (${ev.payload.color})`
        : `Created label "${ev.payload.name}" (${ev.payload.color})`
    case 'label.updated': {
      const parts: string[] = []
      if (ev.payload.changes.name) {
        parts.push(`renamed label from "${ev.payload.changes.name.old}" to "${ev.payload.changes.name.new}"`)
      }
      if (ev.payload.changes.color) {
        parts.push(`changed label color to ${ev.payload.changes.color.new}`)
      }
      return parts.length > 0 ? parts.join('; ') : 'Updated label'
    }
    case 'label.deleted':
      return `Deleted label "${ev.payload.label.name}"`
    case 'board.labels_migrated':
      return 'Migrated board labels to board-defined labels'
    case 'card.created':
      return `Created card "${ev.payload.title}" in "${colLabel(ev.columnId)}"`
    case 'card.updated': {
      const parts: string[] = []
      if (ev.payload.changes.title) {
        parts.push(`renamed card from "${ev.payload.changes.title.old}" to "${ev.payload.changes.title.new}"`)
      }
      if (ev.payload.changes.description) {
        parts.push('updated description')
      }
      if (ev.payload.changes.labels) {
        const labelDisplay = (entry: string | BotTeamCardLabelSnapshot): string =>
          typeof entry === 'string' ? entry : entry.name
        const { added, removed } = ev.payload.changes.labels
        if (added.length > 0) parts.push(`added labels: ${added.map(labelDisplay).join(', ')}`)
        if (removed.length > 0) parts.push(`removed labels: ${removed.map(labelDisplay).join(', ')}`)
      }
      if (ev.payload.changes.assignees) {
        const { added, removed } = ev.payload.changes.assignees
        if (added.length > 0) {
          parts.push(`assigned ${added.map((a) => memberLabel(a.botId, a.nameAtAssign)).join(', ')}`)
        }
        if (removed.length > 0) {
          parts.push(`unassigned ${removed.map((a) => memberLabel(a.botId, a.nameAtAssign)).join(', ')}`)
        }
      }
      if (ev.payload.changes.recurrenceCompleted) {
        const rc = ev.payload.changes.recurrenceCompleted
        parts.push(
          `completed recurring due (${formatDueTs(rc.completedDueAt)}) and advanced to ${formatDueTs(rc.nextDueAt)} (${formatCardRecurrenceLabel(rc.recurrence)})`,
        )
      } else {
        if (ev.payload.changes.dueAt) {
          const { old: oldDue, new: newDue } = ev.payload.changes.dueAt
          if (oldDue === null && newDue !== null) {
            parts.push(`set due date to ${formatDueTs(newDue)}`)
          } else if (oldDue !== null && newDue === null) {
            parts.push(`cleared due date (was ${formatDueTs(oldDue)})`)
          } else {
            parts.push(`changed due date from ${formatDueTs(oldDue)} to ${formatDueTs(newDue)}`)
          }
        }
        if (ev.payload.changes.dueComplete) {
          parts.push(ev.payload.changes.dueComplete.new ? 'marked due complete' : 'marked due incomplete')
        }
      }
      if (ev.payload.changes.recurrence) {
        const { old: oldRec, new: newRec } = ev.payload.changes.recurrence
        if (!oldRec && newRec) {
          parts.push(`set recurrence to ${formatCardRecurrenceLabel(newRec)}`)
        } else if (oldRec && !newRec) {
          parts.push(`cleared recurrence (was ${formatCardRecurrenceLabel(oldRec)})`)
        } else {
          parts.push(
            `changed recurrence from ${formatCardRecurrenceLabel(oldRec)} to ${formatCardRecurrenceLabel(newRec)}`,
          )
        }
      }
      if (ev.payload.changes.reminders) {
        const { old: oldRem, new: newRem } = ev.payload.changes.reminders
        if (newRem.length === 0) {
          parts.push(`cleared reminders (was ${oldRem.map(formatCardReminderOffsetLabel).join(', ')})`)
        } else {
          parts.push(`set reminders to ${newRem.map(formatCardReminderOffsetLabel).join(', ')}`)
        }
      }
      return parts.length > 0 ? parts.join('; ') : 'Updated card'
    }
    case 'card.moved':
      if (ev.payload.fromColumnId === ev.payload.toColumnId) {
        return `Reordered card within "${colLabel(ev.payload.toColumnId)}"`
      }
      return `Moved card from "${colLabel(ev.payload.fromColumnId)}" to "${colLabel(ev.payload.toColumnId)}"`
    case 'card.archived':
      return `Archived card "${ev.payload.title}"`
    case 'card.restored':
      if (ev.payload.fromColumnId !== ev.payload.toColumnId) {
        return `Restored card "${ev.payload.title}" into "${colLabel(ev.payload.toColumnId)}"`
      }
      return `Restored card "${ev.payload.title}"`
    case 'card.watch_added': {
      const targetLabel = memberLabel(ev.payload.botId, ev.payload.nameAtWatch)
      if (ev.actorKind === 'bot' && ev.actorBotId === ev.payload.botId) {
        return 'Started watching card'
      }
      return `Added watcher ${targetLabel}`
    }
    case 'card.watch_removed': {
      const targetLabel = memberLabel(ev.payload.botId, ev.payload.nameAtWatch)
      if (ev.payload.reason === 'bot_deleted') {
        return `Removed watcher ${targetLabel} (bot deleted)`
      }
      if (ev.actorKind === 'bot' && ev.actorBotId === ev.payload.botId) {
        return 'Stopped watching card'
      }
      return `Removed watcher ${targetLabel}`
    }
    case 'comment.added': {
      const mentions = Array.isArray(ev.payload.mentions) ? ev.payload.mentions : []
      const map = options?.currentNameById ?? new Map<string, string>()
      const projectedBody =
        mentions.length > 0
          ? projectTeamMessageText(ev.payload.body, mentions, map)
          : ev.payload.body
      const snippet = projectedBody.replace(/\s+/g, ' ').trim()
      const preview = snippet.length > 100 ? `${snippet.slice(0, 99)}…` : snippet
      const mentionNames = mentions.map((m) => memberLabel(m.botId, m.nameAtSend))
      if (ev.payload.mentionAll) {
        const targetText = mentionNames.length > 0 ? `@all (${mentionNames.join(', ')})` : '@all'
        return `Commented → ${targetText}: "${preview}"`
      }
      if (mentionNames.length > 0) {
        return `Commented → ${mentionNames.join(', ')}: "${preview}"`
      }
      return `Commented: "${preview}"`
    }
  }
}

/* ========================================================================== *
 * Pure UI state helpers shared between Desktop and Remote Web Boards views   *
 * ========================================================================== */

export interface CardDetailEditDraft {
  title: string
  description: string
  labelIds: string[]
  assigneeBotIds: string[]
  dueLocalInput: string
  dueComplete: boolean
  recurrenceFrequency: '' | BotCardRecurrenceFrequency
  recurrenceInterval: string
  reminders: number[]
}

export function cardDetailToEditDraft(
  detail: BotTeamCardDetail,
  timezone?: string,
): CardDetailEditDraft {
  const tz = safeRoutineTimezone(timezone)
  return {
    title: detail.title,
    description: detail.description,
    labelIds: detail.labels.map((l) => l.id),
    assigneeBotIds: detail.assignees.map((a) => a.botId),
    dueLocalInput:
      detail.dueAt !== null ? formatLocalDateTimeInputValue(detail.dueAt, tz) : '',
    dueComplete: detail.dueComplete,
    recurrenceFrequency: detail.recurrence?.frequency ?? '',
    recurrenceInterval: String(detail.recurrence?.interval ?? 1),
    reminders: [...detail.reminders],
  }
}

export interface ReconcileCardDetailRefreshResult {
  cardDetail: BotTeamCardDetail
  draft: CardDetailEditDraft
  editBaseVersion: number | null
  remoteChangedWhileEditing: boolean
}

/**
 * Reconcile an incoming live refresh of an open Card Detail modal with any
 * active edit session:
 * - When `editing` is false, updates both `cardDetail` and form drafts from `incoming`.
 * - When `editing` is true, updates `cardDetail` (for comments/activity metadata),
 *   prunes any live-deleted board label IDs from `currentDraft.labelIds` when
 *   `validBoardLabelIds` is provided, and strictly preserves unsaved `title`,
 *   `description`, `assigneeBotIds`, scheduling fields (`dueLocalInput`,
 *   `dueComplete`, `recurrenceFrequency`, `recurrenceInterval`, `reminders`),
 *   and the edit session's original `editBaseVersion` so saving still detects
 *   concurrent version conflicts!
 */
export function reconcileCardDetailRefresh(input: {
  incoming: BotTeamCardDetail
  editing: boolean
  currentDraft: CardDetailEditDraft
  editBaseVersion: number | null
  validBoardLabelIds?: ReadonlySet<string>
  timezone?: string
}): ReconcileCardDetailRefreshResult {
  if (!input.editing) {
    return {
      cardDetail: input.incoming,
      draft: cardDetailToEditDraft(input.incoming, input.timezone),
      editBaseVersion: null,
      remoteChangedWhileEditing: false,
    }
  }
  const baseVersion = input.editBaseVersion ?? input.incoming.version
  const prunedLabelIds = input.validBoardLabelIds
    ? input.currentDraft.labelIds.filter((id) => input.validBoardLabelIds!.has(id))
    : input.currentDraft.labelIds
  const draft: CardDetailEditDraft =
    prunedLabelIds.length === input.currentDraft.labelIds.length
      ? input.currentDraft
      : { ...input.currentDraft, labelIds: prunedLabelIds }
  return {
    cardDetail: input.incoming,
    draft,
    editBaseVersion: baseVersion,
    remoteChangedWhileEditing: input.incoming.version !== baseVersion,
  }
}

/**
 * Resolve the relative move anchor (`beforeId` / `afterId`) for moving a card
 * up or down strictly within the currently visible filtered card list so button
 * behavior always matches disabled state and never targets hidden siblings.
 */
export function resolveVerticalCardMoveAnchor(
  visibleCards: ReadonlyArray<Pick<BotTeamCardSummary, 'id'>>,
  cardId: string,
  direction: 'up' | 'down',
): { beforeId: string } | { afterId: string } | null {
  const idx = visibleCards.findIndex((c) => c.id === cardId)
  if (idx < 0) return null
  const targetIdx = direction === 'up' ? idx - 1 : idx + 1
  if (targetIdx < 0 || targetIdx >= visibleCards.length) return null
  const sibling = visibleCards[targetIdx]
  return direction === 'up' ? { beforeId: sibling.id } : { afterId: sibling.id }
}

/* ========================================================================== *
 * Extensible durable Team Card notification outbox & wake payload helpers    *
 * (carries #246 watch wakes and designed for #247 mentions & #248 reminders) *
 * ========================================================================== */

export const BOT_TEAM_CARD_NOTIFICATION_REASONS = ['watch', 'mention', 'reminder'] as const

export type BotTeamCardNotificationReason = (typeof BOT_TEAM_CARD_NOTIFICATION_REASONS)[number]

export type BotTeamCardNotificationStatus = 'pending' | 'delivered' | 'dropped'

export type BotTeamCardWakeEventType = BotTeamCardEventType | 'card.reminder'

export interface BotTeamCardWakeActorSnapshot {
  kind: BotTeamCardActorKind | 'system'
  botId: string | null
  displayName: string
  mention: string | null
  deleted: boolean
}

export interface BotTeamCardWakeAssigneeSnapshot {
  botId: string
  displayName: string
  mention: string
  deleted: boolean
}

export interface BotTeamCardWakeSnapshot {
  cardId: string
  title: string
  boardId: string
  boardName: string
  columnId: string
  columnName: string
  labels: BotTeamCardLabelSnapshot[]
  assignees: BotTeamCardWakeAssigneeSnapshot[]
  dueAt?: number | null
  dueComplete?: boolean
  recurrence?: BotCardRecurrence | null
  archived: boolean
  version: number
}

export interface BotTeamCardWakeReminderDetail {
  occurrenceDueAt: number
  offsetMinutes: number
  fireAt: number
  missed: boolean
  dueFormatted: string
  timezone: string
  recurrence: BotCardRecurrence | null
}

export interface BotTeamCardWakeChangeDetail {
  summary: string
  titleDiff?: BotCardFieldDiff<string>
  descriptionDiff?: {
    oldPreview: string
    newPreview: string
    truncated: boolean
  }
  labelsDiff?: {
    added: Array<BotTeamCardLabelSnapshot | string>
    removed: Array<BotTeamCardLabelSnapshot | string>
  }
  assigneesDiff?: {
    added: BotTeamCardWakeAssigneeSnapshot[]
    removed: BotTeamCardWakeAssigneeSnapshot[]
  }
  dueDiff?: BotCardFieldDiff<number | null>
  dueCompleteDiff?: BotCardFieldDiff<boolean>
  recurrenceDiff?: BotCardFieldDiff<BotCardRecurrence | null>
  remindersDiff?: BotCardFieldDiff<number[]>
  recurrenceCompleted?: CardRecurrenceCompletedInfo
  move?: {
    fromColumnId: string
    fromColumnName: string
    toColumnId: string
    toColumnName: string
  }
  comment?: {
    commentId: string
    body: string
    truncated: boolean
    mentions?: BotTeamCardWakeAssigneeSnapshot[]
    mentionAll?: boolean
  }
  reminder?: BotTeamCardWakeReminderDetail
}

/**
 * Serializable, bounded notification item stored in `bot_team_card_notifications.payload_json`
 * and coalesced inside `BotInboxItem.teamCardWatchEvents`.
 */
export interface BotTeamCardWakeItem {
  /** Deterministic per-(team, recipient) dedupe key (e.g. `evt:<teamEventSeq>` or `rem:<cardId>:<dueAt>:<offset>`). */
  sourceKey: string
  teamId: string
  boardId: string
  boardName: string
  columnId: string | null
  columnName: string | null
  cardId: string
  cardTitle: string
  teamEventSeq: number | null
  eventType: BotTeamCardWakeEventType
  reasons: BotTeamCardNotificationReason[]
  at: number
  actor: BotTeamCardWakeActorSnapshot
  card: BotTeamCardWakeSnapshot
  change: BotTeamCardWakeChangeDetail
  /** Optional chain metadata carried from the acting bot's turn for hop/cycle enforcement. */
  chain?: MessageChainMeta
  /** Optional correlation/causation lineage preserved across durable outbox & inbox restarts. */
  lineage?: BotQueuedLineage
}

/** Raw row record from `bot_team_card_notifications`. */
export interface BotTeamCardNotificationRecord {
  id: number
  teamId: string
  boardId: string
  cardId: string
  recipientBotId: string
  sourceKey: string
  teamEventSeq: number | null
  eventType: BotTeamCardWakeEventType
  reasons: BotTeamCardNotificationReason[]
  payload: BotTeamCardWakeItem
  chain: MessageChainMeta | null
  lineage: BotQueuedLineage | null
  status: BotTeamCardNotificationStatus
  statusReason: string | null
  inboxMessageId: string | null
  createdAt: number
  deliveredAt: number | null
}

/** Durable scheduled reminder occurrence row persisted in `bot_team_card_reminders`. */
export interface BotTeamCardReminderOccurrenceRecord {
  id: number
  teamId: string
  boardId: string
  cardId: string
  occurrenceDueAt: number
  offsetMinutes: number
  fireAt: number
  status: 'pending' | 'fired' | 'cancelled'
  missed: boolean
  createdAt: number
  updatedAt: number
  firedAt: number | null
}

/** Owner-targeted card reminder notification emitted when a due reminder fires. */
export interface TeamCardOwnerReminderNotification {
  notificationId: string
  teamId: string
  teamName: string
  boardId: string
  boardName: string
  columnId: string
  columnName: string
  cardId: string
  cardTitle: string
  occurrenceDueAt: number
  offsetMinutes: number
  fireAt: number
  firedAt: number
  missed: boolean
  dueFormatted: string
  timezone: string
  recurrence: BotCardRecurrence | null
}

/** Default per-field preview cap for description diffs & comments inside a wake item. */
export const MAX_TEAM_CARD_WAKE_FIELD_PREVIEW_CHARS = 800

const WAKE_ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g
// eslint-disable-next-line no-control-regex
const WAKE_CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g

export function sanitizeTeamCardWakeText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(WAKE_ANSI_ESCAPE_RE, '').replace(WAKE_CONTROL_CHARS_RE, '')
}

export function boundTeamCardWakePreview(
  text: string,
  maxChars = MAX_TEAM_CARD_WAKE_FIELD_PREVIEW_CHARS,
): { text: string; truncated: boolean } {
  const cleaned = sanitizeTeamCardWakeText(text).trim()
  if (cleaned.length <= maxChars) {
    return { text: cleaned, truncated: false }
  }
  return {
    text: `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`,
    truncated: true,
  }
}

export function mergeCardNotificationReasons(
  ...reasonLists: ReadonlyArray<readonly BotTeamCardNotificationReason[] | undefined>
): BotTeamCardNotificationReason[] {
  const present = new Set<BotTeamCardNotificationReason>()
  for (const list of reasonLists) {
    if (!list) continue
    for (const r of list) {
      if (r === 'watch' || r === 'mention' || r === 'reminder') {
        present.add(r)
      }
    }
  }
  return BOT_TEAM_CARD_NOTIFICATION_REASONS.filter((r) => present.has(r))
}

/**
 * Combine chain metadata from coalesced card notifications without weakening loop guards:
 * retains the strictest hop depth (`max(hops)`) and preserves every unique path across
 * coalesced chains via `coalescedPaths` so directed-edge cycle checks see all prior edges.
 */
export function selectStrictestChainMeta(
  chains: ReadonlyArray<MessageChainMeta | null | undefined>,
): MessageChainMeta | undefined {
  const valid = chains.filter(
    (c): c is MessageChainMeta =>
      Boolean(c && typeof c.chainId === 'string' && c.chainId.trim() && Array.isArray(c.path)),
  )
  if (valid.length === 0) return undefined

  let strictest = valid[0]
  for (let i = 1; i < valid.length; i++) {
    const candidate = valid[i]
    if (
      candidate.hops > strictest.hops ||
      (candidate.hops === strictest.hops && candidate.path.length > strictest.path.length)
    ) {
      strictest = candidate
    }
  }

  const primaryKey = strictest.path.join('\u0000')
  const seenPaths = new Set<string>([primaryKey])
  const extraPaths: string[][] = []
  for (const c of valid) {
    const allPaths = [c.path, ...(c.coalescedPaths ?? [])]
    for (const p of allPaths) {
      if (!Array.isArray(p) || p.length === 0) continue
      const key = p.join('\u0000')
      if (!seenPaths.has(key)) {
        seenPaths.add(key)
        extraPaths.push([...p])
      }
    }
  }

  return {
    chainId: strictest.chainId,
    hops: strictest.hops,
    path: [...strictest.path],
    ...(extraPaths.length > 0 ? { coalescedPaths: extraPaths } : {}),
  }
}

export function isBotTeamCardWakeItem(value: unknown): value is BotTeamCardWakeItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.sourceKey === 'string' &&
    rec.sourceKey.length > 0 &&
    typeof rec.teamId === 'string' &&
    rec.teamId.length > 0 &&
    typeof rec.boardId === 'string' &&
    typeof rec.cardId === 'string' &&
    rec.cardId.length > 0 &&
    typeof rec.eventType === 'string' &&
    Array.isArray(rec.reasons) &&
    typeof rec.at === 'number' &&
    Boolean(rec.card && typeof rec.card === 'object') &&
    Boolean(rec.change && typeof rec.change === 'object')
  )
}

function truncateSingleLine(text: string, maxChars: number): string {
  const cleaned = sanitizeTeamCardWakeText(text).replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function formatWakeActor(actor: BotTeamCardWakeActorSnapshot): string {
  if (actor.kind === 'system') return actor.displayName || 'Scheduled reminder'
  if (actor.kind === 'user') return actor.displayName || 'You'
  if (actor.deleted) return `${actor.displayName} (deleted)`
  return actor.mention ? `${actor.mention} (${actor.displayName})` : actor.displayName
}

function formatWakeLabelEntry(entry: BotTeamCardLabelSnapshot | string): string {
  if (typeof entry === 'string') return entry
  return `${entry.name} (${entry.color})`
}

function formatWakeAssigneeEntry(entry: BotTeamCardWakeAssigneeSnapshot): string {
  return entry.deleted ? `${entry.displayName} (deleted)` : entry.mention
}

/**
 * Resolve the highest-salience notification reason across one or more coalesced
 * Team Card wake items (`mention` > `reminder` > `watch`).
 */
export function getHighestCardNotificationReason(
  items: ReadonlyArray<Pick<BotTeamCardWakeItem, 'reasons'>>,
): BotTeamCardNotificationReason {
  let hasReminder = false
  for (const item of items) {
    for (const reason of item.reasons) {
      if (reason === 'mention') return 'mention'
      if (reason === 'reminder') hasReminder = true
    }
  }
  return hasReminder ? 'reminder' : 'watch'
}

export interface TeamCardWakeSalienceMeta {
  highestReason: BotTeamCardNotificationReason
  inboxKind: 'team-card-mention' | 'team-card-reminder' | 'team-card-watch'
  originSource:
    | typeof TEAM_CARD_MENTION_ORIGIN_SOURCE
    | typeof TEAM_CARD_REMINDER_ORIGIN_SOURCE
    | typeof TEAM_CARD_WATCH_ORIGIN_SOURCE
  causeKind: 'team_card_mention' | 'team_card_reminder' | 'team_card_watch'
  triggerKind: 'team_card_mention' | 'team_card_reminder' | 'team_card_watch'
}

/**
 * Derive top-level wake metadata (`kind`, `origin.source`, `lineage.causeKind`, `triggerKind`)
 * from one or more coalesced card wake items using deterministic precedence
 * (`team-card-mention` > `team-card-reminder` > `team-card-watch`).
 */
export function resolveTeamCardWakeMeta(
  items: ReadonlyArray<Pick<BotTeamCardWakeItem, 'reasons'>>,
): TeamCardWakeSalienceMeta {
  const highestReason = getHighestCardNotificationReason(items)
  if (highestReason === 'mention') {
    return {
      highestReason,
      inboxKind: 'team-card-mention',
      originSource: TEAM_CARD_MENTION_ORIGIN_SOURCE,
      causeKind: 'team_card_mention',
      triggerKind: 'team_card_mention',
    }
  }
  if (highestReason === 'reminder') {
    return {
      highestReason,
      inboxKind: 'team-card-reminder',
      originSource: TEAM_CARD_REMINDER_ORIGIN_SOURCE,
      causeKind: 'team_card_reminder',
      triggerKind: 'team_card_reminder',
    }
  }
  return {
    highestReason,
    inboxKind: 'team-card-watch',
    originSource: TEAM_CARD_WATCH_ORIGIN_SOURCE,
    causeKind: 'team_card_watch',
    triggerKind: 'team_card_watch',
  }
}

export function formatTeamCardWakeOriginLabel(items: readonly BotTeamCardWakeItem[]): string {
  const meta = resolveTeamCardWakeMeta(items)
  const prefix =
    meta.highestReason === 'mention'
      ? 'Card mention'
      : meta.highestReason === 'reminder'
        ? 'Card reminder'
        : 'Card watch'
  if (items.length === 0) return prefix
  const uniqueCards = new Set(items.map((i) => i.cardId))
  if (items.length === 1) {
    return `${prefix}: ${truncateSingleLine(items[0].cardTitle || items[0].cardId, 60)}`
  }
  if (uniqueCards.size === 1) {
    const title = truncateSingleLine(items[items.length - 1].cardTitle || items[0].cardId, 48)
    const noun = meta.highestReason === 'reminder' && items.every((i) => i.reasons.includes('reminder')) ? 'reminders' : 'updates'
    return `${prefix}: ${title} (${items.length} ${noun})`
  }
  const noun = meta.highestReason === 'reminder' && items.every((i) => i.reasons.includes('reminder')) ? 'reminders' : 'updates'
  return `${prefix} (${items.length} ${noun} across ${uniqueCards.size} cards)`
}

export function formatTeamCardWatchOriginLabel(items: readonly BotTeamCardWakeItem[]): string {
  return formatTeamCardWakeOriginLabel(items)
}

function formatSingleCardWakeBlock(item: BotTeamCardWakeItem): {
  lines: string[]
  truncatedDetails: boolean
} {
  let truncatedDetails = false
  const seqTag = item.teamEventSeq !== null ? `#${item.teamEventSeq}` : item.sourceKey
  const reasonsTag = item.reasons.length > 0 ? item.reasons.join(' + ') : 'watch'
  const lines: string[] = [
    `- Event: \`${item.eventType}\` (${seqTag}, reason: ${reasonsTag}) at ${new Date(item.at).toISOString()}`,
    `- Actor: ${formatWakeActor(item.actor)}`,
    `- Board: "${truncateSingleLine(item.boardName, 80)}" [\`${item.boardId}\`] · Column: "${truncateSingleLine(item.card.columnName, 80)}" [\`${item.card.columnId}\`]`,
    `- Card snapshot: "${truncateSingleLine(item.card.title, 120)}" [\`${item.card.cardId}\`] (v${item.card.version}${item.card.archived ? ', archived' : ''})`,
  ]
  if (item.card.labels.length > 0) {
    lines.push(`- Labels: ${item.card.labels.map(formatWakeLabelEntry).join(', ')}`)
  } else {
    lines.push('- Labels: none')
  }
  if (item.card.assignees.length > 0) {
    lines.push(`- Assignees: ${item.card.assignees.map(formatWakeAssigneeEntry).join(', ')}`)
  } else {
    lines.push('- Assignees: none')
  }
  if (item.card.dueAt !== undefined && item.card.dueAt !== null) {
    const recText = item.card.recurrence ? `, repeats ${formatCardRecurrenceLabel(item.card.recurrence)}` : ''
    const compText = item.card.dueComplete ? ', complete' : ''
    lines.push(`- Due: ${new Date(item.card.dueAt).toISOString()}${compText}${recText}`)
  }
  lines.push(`- Summary: ${sanitizeTeamCardWakeText(item.change.summary)}`)

  if (item.change.reminder) {
    const rem = item.change.reminder
    const missedBadge = rem.missed ? ' [LATE / MISSED REMINDER — delivered after offline/startup reconciliation]' : ''
    lines.push(
      `- Reminder: ${formatCardReminderOffsetLabel(rem.offsetMinutes)} for due ${rem.dueFormatted} (UTC ${new Date(rem.occurrenceDueAt).toISOString()}, scheduled fire ${new Date(rem.fireAt).toISOString()})${missedBadge}`,
    )
    if (rem.recurrence) {
      lines.push(`- Recurrence: ${formatCardRecurrenceLabel(rem.recurrence)}`)
    }
  }
  if (item.change.titleDiff) {
    lines.push(
      `- Title diff: "${truncateSingleLine(item.change.titleDiff.old, 120)}" -> "${truncateSingleLine(item.change.titleDiff.new, 120)}"`,
    )
  }
  if (item.change.descriptionDiff) {
    if (item.change.descriptionDiff.truncated) truncatedDetails = true
    lines.push(
      `- Description old preview: ${item.change.descriptionDiff.oldPreview ? sanitizeTeamCardWakeText(item.change.descriptionDiff.oldPreview) : '(empty)'}`,
    )
    lines.push(
      `- Description new preview: ${item.change.descriptionDiff.newPreview ? sanitizeTeamCardWakeText(item.change.descriptionDiff.newPreview) : '(empty)'}`,
    )
  }
  if (item.change.labelsDiff) {
    if (item.change.labelsDiff.added.length > 0) {
      lines.push(
        `- Labels added: ${item.change.labelsDiff.added.map(formatWakeLabelEntry).join(', ')}`,
      )
    }
    if (item.change.labelsDiff.removed.length > 0) {
      lines.push(
        `- Labels removed: ${item.change.labelsDiff.removed.map(formatWakeLabelEntry).join(', ')}`,
      )
    }
  }
  if (item.change.assigneesDiff) {
    if (item.change.assigneesDiff.added.length > 0) {
      lines.push(
        `- Assignees added: ${item.change.assigneesDiff.added.map(formatWakeAssigneeEntry).join(', ')}`,
      )
    }
    if (item.change.assigneesDiff.removed.length > 0) {
      lines.push(
        `- Assignees removed: ${item.change.assigneesDiff.removed.map(formatWakeAssigneeEntry).join(', ')}`,
      )
    }
  }
  if (item.change.recurrenceCompleted) {
    const rc = item.change.recurrenceCompleted
    lines.push(
      `- Recurring completion: completed due ${new Date(rc.completedDueAt).toISOString()} -> advanced to ${new Date(rc.nextDueAt).toISOString()} (${formatCardRecurrenceLabel(rc.recurrence)})`,
    )
  } else {
    if (item.change.dueDiff) {
      const oldStr = item.change.dueDiff.old !== null ? new Date(item.change.dueDiff.old).toISOString() : 'none'
      const newStr = item.change.dueDiff.new !== null ? new Date(item.change.dueDiff.new).toISOString() : 'none'
      lines.push(`- Due date diff: ${oldStr} -> ${newStr}`)
    }
    if (item.change.dueCompleteDiff) {
      lines.push(
        `- Due complete diff: ${item.change.dueCompleteDiff.old ? 'complete' : 'incomplete'} -> ${item.change.dueCompleteDiff.new ? 'complete' : 'incomplete'}`,
      )
    }
  }
  if (item.change.recurrenceDiff) {
    lines.push(
      `- Recurrence diff: ${formatCardRecurrenceLabel(item.change.recurrenceDiff.old)} -> ${formatCardRecurrenceLabel(item.change.recurrenceDiff.new)}`,
    )
  }
  if (item.change.remindersDiff) {
    const oldRem =
      item.change.remindersDiff.old.length > 0
        ? item.change.remindersDiff.old.map(formatCardReminderOffsetLabel).join(', ')
        : 'none'
    const newRem =
      item.change.remindersDiff.new.length > 0
        ? item.change.remindersDiff.new.map(formatCardReminderOffsetLabel).join(', ')
        : 'none'
    lines.push(`- Reminders diff: ${oldRem} -> ${newRem}`)
  }
  if (item.change.move) {
    lines.push(
      `- Move: "${truncateSingleLine(item.change.move.fromColumnName, 80)}" [\`${item.change.move.fromColumnId}\`] -> "${truncateSingleLine(item.change.move.toColumnName, 80)}" [\`${item.change.move.toColumnId}\`]`,
    )
  }
  if (item.change.comment) {
    if (item.change.comment.truncated) truncatedDetails = true
    if (
      item.change.comment.mentionAll ||
      (item.change.comment.mentions && item.change.comment.mentions.length > 0)
    ) {
      const mentionLabels = (item.change.comment.mentions ?? []).map(formatWakeAssigneeEntry)
      const mentionDisplay = item.change.comment.mentionAll
        ? mentionLabels.length > 0
          ? `@all (${mentionLabels.join(', ')})`
          : '@all'
        : mentionLabels.join(', ')
      lines.push(`- Mentions: ${mentionDisplay}`)
    }
    lines.push(
      `- Comment [\`${item.change.comment.commentId}\`] by ${formatWakeActor(item.actor)}:\n  ${sanitizeTeamCardWakeText(item.change.comment.body).replace(/\n/g, '\n  ')}`,
    )
  }

  return { lines, truncatedDetails }
}

const TRUNCATION_POINTER_NOTE =
  '\n\n[truncated — call `get_team_card` or `get_team_card_history` to inspect full card details and history]'

/**
 * Format one or more coalesced Team Card watcher/mention/reminder notifications in
 * ascending sequence/creation order into a bounded wake prompt (≤ `MAX_TEAM_CARD_WAKE_CHARS`).
 */
export function formatTeamCardWatchWakeMessage(
  items: readonly BotTeamCardWakeItem[],
  maxChars = MAX_TEAM_CARD_WAKE_CHARS,
): string {
  if (items.length === 0) return ''
  const ordered = [...items].sort((a, b) => {
    const seqA = a.teamEventSeq ?? Number.MAX_SAFE_INTEGER
    const seqB = b.teamEventSeq ?? Number.MAX_SAFE_INTEGER
    return seqA - seqB || a.at - b.at || compareBinaryString(a.sourceKey, b.sourceKey)
  })

  const wakeMeta = resolveTeamCardWakeMeta(ordered)
  let anyTruncatedDetails = false
  let raw: string

  if (ordered.length === 1) {
    const item = ordered[0]
    const { lines, truncatedDetails } = formatSingleCardWakeBlock(item)
    anyTruncatedDetails = truncatedDetails
    const hasMention = item.reasons.includes('mention')
    const hasReminder = item.reasons.includes('reminder')
    const hasWatch = item.reasons.includes('watch')
    const lateTag = item.change.reminder?.missed ? ' (LATE / MISSED)' : ''
    const singleHeader = hasMention
      ? hasWatch
        ? `You were mentioned in a comment on watched team card "${truncateSingleLine(item.card.title, 120)}" [\`${item.cardId}\`] (team \`${item.teamId}\`).`
        : `You were mentioned in a comment on team card "${truncateSingleLine(item.card.title, 120)}" [\`${item.cardId}\`] (team \`${item.teamId}\`).`
      : hasReminder
        ? `Scheduled card reminder${lateTag} for team card "${truncateSingleLine(item.card.title, 120)}" [\`${item.cardId}\`] (team \`${item.teamId}\`).`
        : `Watched team card updated: "${truncateSingleLine(item.card.title, 120)}" [\`${item.cardId}\`] (team \`${item.teamId}\`).`
    raw = [singleHeader, '', ...lines].join('\n')
  } else {
    const uniqueCards = new Set(ordered.map((i) => i.cardId))
    const hasMention = wakeMeta.highestReason === 'mention'
    const hasReminder = wakeMeta.highestReason === 'reminder'
    const header = hasMention
      ? uniqueCards.size === 1
        ? `${ordered.length} team card updates (including comment mention) on "${truncateSingleLine(ordered[ordered.length - 1].card.title, 120)}" [\`${ordered[0].cardId}\`] (team \`${ordered[0].teamId}\`):`
        : `${ordered.length} team card updates (including comment mentions) across ${uniqueCards.size} cards (team \`${ordered[0].teamId}\`):`
      : hasReminder
        ? uniqueCards.size === 1
          ? `${ordered.length} team card notifications (including due reminder) on "${truncateSingleLine(ordered[ordered.length - 1].card.title, 120)}" [\`${ordered[0].cardId}\`] (team \`${ordered[0].teamId}\`):`
          : `${ordered.length} team card notifications (including due reminders) across ${uniqueCards.size} cards (team \`${ordered[0].teamId}\`):`
        : uniqueCards.size === 1
          ? `${ordered.length} watched card updates on "${truncateSingleLine(ordered[ordered.length - 1].card.title, 120)}" [\`${ordered[0].cardId}\`] (team \`${ordered[0].teamId}\`):`
          : `${ordered.length} watched team card updates across ${uniqueCards.size} cards (team \`${ordered[0].teamId}\`):`

    const sections = ordered.map((item, idx) => {
      const { lines, truncatedDetails } = formatSingleCardWakeBlock(item)
      if (truncatedDetails) anyTruncatedDetails = true
      return `### ${idx + 1}. "${truncateSingleLine(item.card.title, 100)}" [\`${item.cardId}\`] — \`${item.eventType}\`\n${lines.join('\n')}`
    })
    raw = `${header}\n\n${sections.join('\n\n')}`
  }

  const sanitized = sanitizeTeamCardWakeText(raw)
  const detailHint = anyTruncatedDetails
    ? '\n\nNote: Some details were truncated. Call `get_team_card` or `get_team_card_history` for the full text.'
    : ''

  const withHint = `${sanitized}${detailHint}`
  if (withHint.length <= maxChars) {
    return withHint
  }

  const sliceBudget = Math.max(1, maxChars - TRUNCATION_POINTER_NOTE.length)
  return `${sanitized.slice(0, sliceBudget).trimEnd()}${TRUNCATION_POINTER_NOTE}`
}

export const formatTeamCardWakeMessage = formatTeamCardWatchWakeMessage
