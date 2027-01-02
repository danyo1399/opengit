/**
 * Notification types, filters, and completion-detection helpers shared between
 * the main process and the renderer. Must stay free of Node and DOM APIs.
 */
import type { AgentChatEvent, MessageOrigin } from './agentChat'
import type { AgentActivity, AgentStatus } from './agentStatus'
import type { CliAgentLaunchOrigin } from './cliAgents'

export type NotificationKind =
  | 'agent-complete'
  | 'agent-chat-complete'
  | 'bot-message'
  | 'bot-notification'
  | 'team-card-reminder'
  | 'database'

export type NotificationCategory =
  | 'user-initiated'
  | 'bot-notification'
  | 'team-card-reminder'
  | 'system-warning-error'
  | 'routine-success'
  | 'automated-completion'

/** Per-profile notification category preferences persisted in `settings.json`. */
export interface NotificationCategorySettings {
  userInitiated: boolean
  botNotifications: boolean
  cardReminders: boolean
  routineSuccess: boolean
  automatedCompletions: boolean
}

/** Default notification category policy: user-initiated replies, explicit bot notifications, and card due reminders on; routine/automated successes off. */
export const DEFAULT_NOTIFICATION_CATEGORY_SETTINGS: NotificationCategorySettings = {
  userInitiated: true,
  botNotifications: true,
  cardReminders: true,
  routineSuccess: false,
  automatedCompletions: false,
}

/** Normalize notification category settings field-by-field, falling back to `base` for missing or non-boolean fields. */
export function normalizeNotificationCategorySettings(
  raw: unknown,
  base: NotificationCategorySettings = DEFAULT_NOTIFICATION_CATEGORY_SETTINGS,
): NotificationCategorySettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...base }
  }
  const obj = raw as Record<string, unknown>
  return {
    userInitiated: typeof obj.userInitiated === 'boolean' ? obj.userInitiated : base.userInitiated,
    botNotifications: typeof obj.botNotifications === 'boolean' ? obj.botNotifications : base.botNotifications,
    cardReminders: typeof obj.cardReminders === 'boolean' ? obj.cardReminders : base.cardReminders,
    routineSuccess: typeof obj.routineSuccess === 'boolean' ? obj.routineSuccess : base.routineSuccess,
    automatedCompletions:
      typeof obj.automatedCompletions === 'boolean' ? obj.automatedCompletions : base.automatedCompletions,
  }
}

/** Whether notifications in `category` are eligible under `settings`. System warnings/errors are always enabled. */
export function isNotificationCategoryEnabled(
  category: NotificationCategory,
  settings?: Partial<NotificationCategorySettings> | null,
): boolean {
  if (category === 'system-warning-error') return true
  const effective = normalizeNotificationCategorySettings(settings)
  switch (category) {
    case 'user-initiated':
      return effective.userInitiated
    case 'bot-notification':
      return effective.botNotifications
    case 'team-card-reminder':
      return effective.cardReminders
    case 'routine-success':
      return effective.routineSuccess
    case 'automated-completion':
      return effective.automatedCompletions
  }
}

/** Classify a settled bot turn from its explicit `origin` metadata and failure state. */
export function classifyBotCompletionCategory(
  origin: MessageOrigin | undefined,
  failed: boolean,
): NotificationCategory {
  if (failed) return 'system-warning-error'
  if (!origin || origin.kind === 'user') return 'user-initiated'
  if (origin.kind === 'system' && origin.source === 'routine') {
    return origin.triggerKind === 'manual' ? 'user-initiated' : 'routine-success'
  }
  return 'automated-completion'
}

/** Classify a CLI agent terminal completion from its launch `origin` and failure state. */
export function classifyAgentTerminalCategory(
  origin: CliAgentLaunchOrigin | undefined,
  failed: boolean,
): NotificationCategory {
  if (failed) return 'system-warning-error'
  return origin === 'bot' ? 'automated-completion' : 'user-initiated'
}

/** Classify a built-in Agent Chat completion from its failure state. */
export function classifyAgentChatCategory(failed: boolean): NotificationCategory {
  return failed ? 'system-warning-error' : 'user-initiated'
}

/** Defensive fallback category when a direct caller omits `category` on a notification input. */
export function defaultNotificationCategoryForKind(
  kind: NotificationKind,
  failed: boolean = false,
): NotificationCategory {
  if (failed || kind === 'database') return 'system-warning-error'
  if (kind === 'bot-notification') return 'bot-notification'
  if (kind === 'team-card-reminder') return 'team-card-reminder'
  return 'user-initiated'
}

export type NotificationSource =
  | { kind: 'agent-terminal'; repoPath: string; terminalId: string; cwd: string; agentName: string }
  | { kind: 'agent-chat'; repoPath: string; sessionId?: string }
  | { kind: 'bot'; botId: string; messageId?: string; notificationId?: string }
  | { kind: 'team-card'; teamId: string; boardId: string; cardId: string }
  | { kind: 'database'; database: string }

export type DatabaseAlertKind = 'restored' | 'newer-version' | 'degraded'
export type DatabaseAlertSeverity = 'warning' | 'error'

/** Alert emitted by the SQLite migration/recovery framework and cached in main. */
export interface DatabaseAlert {
  id: string
  database: string
  severity: DatabaseAlertSeverity
  kind: DatabaseAlertKind
  title: string
  body: string
  at: number
  currentVersion?: number
  maxKnownVersion?: number
  quarantinePath?: string
  restoredFrom?: string
}

export interface AppNotification {
  id: string
  kind: NotificationKind
  /** Provenance-based interest category assigned at creation. */
  category?: NotificationCategory
  title: string
  body: string
  context?: string
  source: NotificationSource
  createdAt: number
  read: boolean
}

export interface RecordAppNotificationInput {
  id?: string
  kind: NotificationKind
  category?: NotificationCategory
  title: string
  body: string
  context?: string
  source: NotificationSource
  createdAt?: number
  read?: boolean
}

export type NotificationsChangedEvent =
  | { action: 'upsert'; notification: AppNotification }
  | { action: 'read'; id: string; read: boolean }
  | { action: 'read-all' }
  | { action: 'remove'; id: string }
  | { action: 'clear' }

export interface SystemNotificationInput {
  id: string
  title: string
  body: string
  /** Optional origin metadata used by the main process to route OS notification clicks to the right window. */
  source?: NotificationSource
}

export const MAX_NOTIFICATIONS = 200

export const NOTIFICATION_TITLE_MAX_CHARS = 120
export const NOTIFICATION_BODY_MAX_CHARS = 4_000
export const NOTIFICATION_CONTEXT_MAX_CHARS = 240

/** Safe notification ID pattern (supports UUIDs, `notif_<hex>`, and colon-delimited `card-rem:...` IDs). */
export const NOTIFICATION_ID_PATTERN = /^[A-Za-z0-9_:-]{1,120}$/

const VALID_NOTIFICATION_KINDS: ReadonlySet<NotificationKind> = new Set<NotificationKind>([
  'agent-complete',
  'agent-chat-complete',
  'bot-message',
  'bot-notification',
  'team-card-reminder',
  'database',
])

const VALID_NOTIFICATION_CATEGORIES: ReadonlySet<NotificationCategory> = new Set<NotificationCategory>([
  'user-initiated',
  'bot-notification',
  'team-card-reminder',
  'system-warning-error',
  'routine-success',
  'automated-completion',
])

// Strip NUL and C0/C1 control characters (keeping newline/tab for multiline bodies).
const CONTROL_CHARS_SINGLE_LINE = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g
const CONTROL_CHARS_MULTILINE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g

export function isValidNotificationId(id: unknown): id is string {
  return typeof id === 'string' && NOTIFICATION_ID_PATTERN.test(id)
}

export function isValidNotificationKind(kind: unknown): kind is NotificationKind {
  return typeof kind === 'string' && VALID_NOTIFICATION_KINDS.has(kind as NotificationKind)
}

export function isValidNotificationCategory(category: unknown): category is NotificationCategory {
  return typeof category === 'string' && VALID_NOTIFICATION_CATEGORIES.has(category as NotificationCategory)
}

function clampCleanSingleLine(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return ''
  const cleaned = value.replace(/\r?\n/g, ' ').replace(CONTROL_CHARS_SINGLE_LINE, '').trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

function clampCleanMultiline(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return ''
  const cleaned = value.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS_MULTILINE, '').trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

function cleanSourceString(value: unknown, maxChars = 512): string {
  if (typeof value !== 'string') return ''
  return value.replace(CONTROL_CHARS_SINGLE_LINE, '').trim().slice(0, maxChars)
}

/** Validate and strip unknown fields from a `NotificationSource` payload. */
export function sanitizeNotificationSource(raw: unknown): NotificationSource | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  switch (obj.kind) {
    case 'bot': {
      const botId = cleanSourceString(obj.botId, 120)
      if (!botId) return null
      const messageId = cleanSourceString(obj.messageId, 120)
      const notificationId = cleanSourceString(obj.notificationId, 120)
      return {
        kind: 'bot',
        botId,
        ...(messageId ? { messageId } : {}),
        ...(notificationId && isValidNotificationId(notificationId) ? { notificationId } : {}),
      }
    }
    case 'team-card': {
      const teamId = cleanSourceString(obj.teamId, 120)
      const boardId = cleanSourceString(obj.boardId, 120)
      const cardId = cleanSourceString(obj.cardId, 120)
      if (!teamId || !boardId || !cardId) return null
      return { kind: 'team-card', teamId, boardId, cardId }
    }
    case 'agent-terminal': {
      const repoPath = cleanSourceString(obj.repoPath, 1024)
      const terminalId = cleanSourceString(obj.terminalId, 120)
      const cwd = cleanSourceString(obj.cwd, 1024) || repoPath
      const agentName = cleanSourceString(obj.agentName, 120) || 'Agent'
      if (!terminalId || !repoPath) return null
      return { kind: 'agent-terminal', repoPath, terminalId, cwd, agentName }
    }
    case 'agent-chat': {
      const repoPath = cleanSourceString(obj.repoPath, 1024)
      if (!repoPath) return null
      const sessionId = cleanSourceString(obj.sessionId, 120)
      return {
        kind: 'agent-chat',
        repoPath,
        ...(sessionId ? { sessionId } : {}),
      }
    }
    case 'database': {
      const database = cleanSourceString(obj.database, 120)
      if (!database) return null
      return { kind: 'database', database }
    }
    default:
      return null
  }
}

/** Normalize and bound an incoming notification record for durable storage and broadcast. */
export function sanitizeAppNotificationInput(
  input: RecordAppNotificationInput,
  fallbackId: string,
  now: number = Date.now(),
): AppNotification | null {
  if (!isValidNotificationKind(input.kind)) return null
  const source = sanitizeNotificationSource(input.source)
  if (!source) return null
  const id = isValidNotificationId(input.id) ? input.id : fallbackId
  if (!isValidNotificationId(id)) return null
  const category = isValidNotificationCategory(input.category)
    ? input.category
    : defaultNotificationCategoryForKind(input.kind)
  const title = clampCleanSingleLine(input.title, NOTIFICATION_TITLE_MAX_CHARS) || 'Notification'
  const body = clampCleanMultiline(input.body, NOTIFICATION_BODY_MAX_CHARS)
  const context = clampCleanSingleLine(input.context, NOTIFICATION_CONTEXT_MAX_CHARS)
  const createdAt =
    typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) ? Math.trunc(input.createdAt) : Math.trunc(now)
  return {
    id,
    kind: input.kind,
    category,
    title,
    body,
    ...(context ? { context } : {}),
    source,
    createdAt,
    read: Boolean(input.read),
  }
}

/** Deterministic comparator matching SQLite `(created_at DESC, id DESC)` ordering. */
export function compareNotificationsDesc(a: Pick<AppNotification, 'createdAt' | 'id'>, b: Pick<AppNotification, 'createdAt' | 'id'>): number {
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt
  return b.id < a.id ? -1 : b.id > a.id ? 1 : 0
}

/** Upsert a notification by `id`, maintaining `(createdAt DESC, id DESC)` order and capping length at `max`. */
export function upsertNotification(
  items: readonly AppNotification[],
  next: AppNotification,
  max: number = MAX_NOTIFICATIONS,
): AppNotification[] {
  if (max <= 0) return []
  const filtered = items.filter((item) => item.id !== next.id)
  filtered.push(next)
  filtered.sort(compareNotificationsDesc)
  return filtered.slice(0, max)
}

/** Remove a single notification by `id`. */
export function removeNotification(items: readonly AppNotification[], id: string): AppNotification[] {
  return items.filter((item) => item.id !== id)
}

/** Sliding quiet window after the user's last interaction during which OS notifications are suppressed. */
export const NOTIFICATION_QUIET_WINDOW_MS = 60_000

/** Filter notifications to all or unread-only, preserving order. */
export function filterNotifications(items: readonly AppNotification[], showAll: boolean): AppNotification[] {
  return showAll ? [...items] : items.filter((item) => !item.read)
}

/** Number of unread notifications. */
export function unreadNotificationCount(items: readonly AppNotification[]): number {
  let count = 0
  for (const item of items) {
    if (!item.read) count++
  }
  return count
}

/** Prepend a notification and cap the stored history at `max`. */
export function prependNotification(
  items: readonly AppNotification[],
  next: AppNotification,
  max: number = MAX_NOTIFICATIONS,
): AppNotification[] {
  if (max <= 0) return []
  return [next, ...items].slice(0, max)
}

/** Mark a single notification as read without modifying the others. */
export function markNotificationRead(items: readonly AppNotification[], id: string): AppNotification[] {
  return items.map((item) => (item.id === id && !item.read ? { ...item, read: true } : item))
}

/** Mark every notification as read. */
export function markAllNotificationsRead(items: readonly AppNotification[]): AppNotification[] {
  return items.map((item) => (item.read ? item : { ...item, read: true }))
}

/** Return the first non-empty trimmed line of `text`, truncated with an ellipsis if longer than `max`. */
export function firstNonEmptyLine(text: string, max = 120): string {
  const line = text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0)
  if (!line) return ''
  if (max <= 0) return ''
  if (line.length <= max) return line
  return `${line.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

/** Build the single-string body shown by operating system notifications. */
export function formatSystemNotificationBody(notification: Pick<AppNotification, 'body' | 'context'>): string {
  const { body, context } = notification
  if (context && body) return `${context}: ${body}`
  return body || context || ''
}

/**
 * True when an agent status update transitions into `done` or `failed`.
 * Repeated reports of the same terminal activity are ignored.
 */
export function shouldNotifyAgentStatus(previousActivity: AgentActivity | undefined, nextStatus: AgentStatus | undefined): boolean {
  if (!nextStatus) return false
  if (nextStatus.activity === 'done') return previousActivity !== 'done'
  if (nextStatus.activity === 'failed') return previousActivity !== 'failed'
  return false
}

/**
 * True when an agent terminal exits while still active or without hooks having
 * already reported `done`, `failed`, or `ended` (or `ready` before any task ran).
 */
export function shouldNotifyAgentExit(hadAgent: boolean, previousActivity: AgentActivity | undefined): boolean {
  if (!hadAgent) return false
  return previousActivity === undefined || previousActivity === 'working' || previousActivity === 'waiting'
}

export interface SystemNotificationSuppressionInput {
  /** Timestamp (epoch ms) of the user's most recent interaction with this source, if any. */
  lastInteractionAt?: number
  /** Current timestamp (epoch ms). */
  now: number
  /** Whether the notification's source is currently visible to the user. */
  visible: boolean
  /** Whether the notification reports a failure (failures are never suppressed). */
  failed: boolean
  /** Quiet window duration in ms; defaults to `NOTIFICATION_QUIET_WINDOW_MS`. */
  quietWindowMs?: number
}

/**
 * True when an operating system notification should be skipped because the user
 * is actively engaged with its source (currently viewing it, or interacted
 * within the sliding quiet window). Failures are never suppressed.
 */
export function shouldSuppressSystemNotification(input: SystemNotificationSuppressionInput): boolean {
  if (input.failed) return false
  if (input.visible) return true
  if (input.lastInteractionAt === undefined) return false
  const quietWindowMs = input.quietWindowMs ?? NOTIFICATION_QUIET_WINDOW_MS
  return input.now - input.lastInteractionAt < quietWindowMs
}

export interface ChatCompletionSummary {
  title: string
  body: string
  failed: boolean
}

interface ChatTrackerState {
  running: boolean
  currentText: string
  lastText: string
  lastError: string
}

/**
 * Tracks built-in agent chat streams per checkout and produces a notification
 * summary when a non-aborted run settles.
 */
export class ChatCompletionTracker {
  private readonly sessions = new Map<string, ChatTrackerState>()

  observe(cwd: string, event: AgentChatEvent): ChatCompletionSummary | null {
    switch (event.type) {
      case 'user':
        this.sessions.set(cwd, { running: true, currentText: '', lastText: '', lastError: '' })
        return null
      case 'text': {
        const state = this.sessions.get(cwd)
        if (state) state.currentText += event.delta
        return null
      }
      case 'message_end': {
        const state = this.sessions.get(cwd)
        if (!state) return null
        if (state.currentText.trim()) state.lastText = state.currentText
        state.currentText = ''
        if (event.error) state.lastError = event.error
        return null
      }
      case 'notice': {
        const state = this.sessions.get(cwd)
        if (state && event.tone === 'error') state.lastError = event.text
        return null
      }
      case 'settled': {
        const state = this.sessions.get(cwd)
        this.sessions.delete(cwd)
        if (!state?.running || event.aborted) return null
        const failed = Boolean(state.lastError && !state.currentText.trim() && !state.lastText.trim())
        const title = failed ? 'Agent chat failed' : 'Agent chat completed'
        const body =
          firstNonEmptyLine(state.currentText || state.lastText || state.lastError) ||
          (failed ? 'The run failed' : 'Response ready')
        return { title, body, failed }
      }
      default:
        return null
    }
  }
}

export interface BotCompletionSummary {
  body: string
  failed: boolean
  origin?: MessageOrigin
  messageId?: string
}

interface BotTrackerState {
  running: boolean
  origin?: MessageOrigin
  currentText: string
  lastText: string
  lastError: string
  lastMessageId?: string
  notifiedUser: boolean
}

/**
 * Tracks bot conversation streams per `botId` and produces a notification
 * summary when a non-aborted run settles.
 */
export class BotCompletionTracker {
  private readonly bots = new Map<string, BotTrackerState>()

  observe(botId: string, event: AgentChatEvent): BotCompletionSummary | null {
    switch (event.type) {
      case 'user':
        this.bots.set(botId, {
          running: true,
          origin: event.origin,
          currentText: '',
          lastText: '',
          lastError: '',
          notifiedUser: false,
        })
        return null
      case 'notification': {
        const state = this.bots.get(botId)
        if (state) state.notifiedUser = true
        return null
      }
      case 'text': {
        const state = this.bots.get(botId)
        if (state) state.currentText += event.delta
        return null
      }
      case 'message_end': {
        const state = this.bots.get(botId)
        if (!state) return null
        if (state.currentText.trim()) state.lastText = state.currentText
        state.currentText = ''
        if (event.error) state.lastError = event.error
        if (typeof event.messageId === 'string' && event.messageId.trim()) {
          state.lastMessageId = event.messageId.trim()
        }
        return null
      }
      case 'notice': {
        const state = this.bots.get(botId)
        if (state && event.tone === 'error') state.lastError = event.text
        return null
      }
      case 'settled': {
        const state = this.bots.get(botId)
        this.bots.delete(botId)
        if (!state?.running || event.aborted) return null
        const hasText = Boolean(state.currentText.trim() || state.lastText.trim())
        const failed = Boolean(state.lastError && !hasText)
        // If this turn only sent explicit user notification(s) with no assistant reply or error,
        // skip emitting a redundant generic "Response ready" settle notification.
        if (state.notifiedUser && !hasText && !failed) return null
        const body =
          firstNonEmptyLine(state.currentText || state.lastText || state.lastError) ||
          (failed ? 'The run failed' : 'Response ready')
        return {
          body,
          failed,
          ...(state.origin ? { origin: state.origin } : {}),
          ...(state.lastMessageId ? { messageId: state.lastMessageId } : {}),
        }
      }
      default:
        return null
    }
  }
}
