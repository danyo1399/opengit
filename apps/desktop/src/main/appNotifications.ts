/**
 * Durable per-profile notification store backed by `opengit.sqlite`
 * (`app_notifications` table, migration v15) with deterministic newest-200
 * retention pruning, deduplication by canonical `id`, live event-bus broadcast,
 * and automatic degraded-DB fallback to in-memory storage.
 */
import crypto from 'node:crypto'
import type { NotificationsApi } from '../shared/api'
import {
  MAX_NOTIFICATIONS,
  compareNotificationsDesc,
  defaultNotificationCategoryForKind,
  formatSystemNotificationBody,
  isValidNotificationCategory,
  isValidNotificationId,
  isValidNotificationKind,
  sanitizeAppNotificationInput,
  sanitizeNotificationSource,
  type AppNotification,
  type DatabaseAlert,
  type NotificationsChangedEvent,
  type RecordAppNotificationInput,
  type SystemNotificationInput,
} from '../shared/notifications'
import type { SharedOpengitDb } from './db/opengitDb'
import { withTransaction, type SqliteDatabase } from './db/sqlite'
import type { EventPublisher } from './events'
import { logger } from './log'

const log = logger('app-notifications')

export interface CreateAppNotificationsServiceOptions {
  /** Direct SQLite connection (used in unit tests). */
  db?: SqliteDatabase
  /** Shared managed `opengit.sqlite` lifecycle holder (used in `startApi()`). */
  sharedDb?: SharedOpengitDb
  /** Optional main-process event bus to broadcast `notifications.changed`. */
  eventBus?: EventPublisher
  /** Maximum retained notifications per profile (defaults to `MAX_NOTIFICATIONS = 200`). */
  maxNotifications?: number
  /** Clock override (epoch ms). Defaults to `Date.now`. */
  now?: () => number
  /** ID generator override. Defaults to `crypto.randomUUID`. */
  randomId?: () => string
  /** Optional direct change listener (in addition to `eventBus`). */
  onChanged?: (event: NotificationsChangedEvent) => void
}

export interface RecordAppNotificationResult {
  notification: AppNotification
  created: boolean
  updated: boolean
}

export interface AppNotificationsService {
  /** List up to `maxNotifications` notifications ordered by `(createdAt DESC, id DESC)`. */
  list(): AppNotification[]
  /** Fetch a single notification by canonical `id`, or `null` when absent. */
  get(id: string): AppNotification | null
  /** Persist a notification idempotently by `id`, pruning oldest rows beyond `maxNotifications`. */
  record(input: RecordAppNotificationInput): RecordAppNotificationResult
  /** Mark a single notification as read. Returns true if state changed. */
  markRead(id: string): boolean
  /** Mark all unread notifications as read. Returns the count updated. */
  markAllRead(): number
  /** Delete a single notification by `id`. Returns true if removed. */
  remove(id: string): boolean
  /** Clear all notifications in the profile. Returns the count removed. */
  clear(): number
  /** Whether the store is currently operating in degraded in-memory fallback mode. */
  isDegraded(): boolean
  /** Typed IPC surface exposed as `api.notifications`. */
  api: NotificationsApi
}

function rowToAppNotification(row: Record<string, unknown>): AppNotification | null {
  const id = typeof row.id === 'string' ? row.id : ''
  const kind = row.kind
  if (!isValidNotificationId(id) || !isValidNotificationKind(kind)) return null
  let parsedSource: unknown = null
  if (typeof row.source_json === 'string' && row.source_json.trim()) {
    try {
      parsedSource = JSON.parse(row.source_json) as unknown
    } catch {
      return null
    }
  }
  const source = sanitizeNotificationSource(parsedSource)
  if (!source) return null
  const category = isValidNotificationCategory(row.category)
    ? row.category
    : defaultNotificationCategoryForKind(kind)
  const title = typeof row.title === 'string' && row.title.trim() ? row.title : 'Notification'
  const body = typeof row.body === 'string' ? row.body : ''
  const context = typeof row.context === 'string' && row.context.trim() ? row.context : undefined
  const createdAt = Number(row.created_at)
  const read = Number(row.read ?? 0) !== 0
  return {
    id,
    kind,
    category,
    title,
    body,
    ...(context ? { context } : {}),
    source,
    createdAt: Number.isFinite(createdAt) ? Math.trunc(createdAt) : 0,
    read,
  }
}

/** Merge optional source enrichments (e.g. `messageId` or `notificationId` on `bot` source) without overwriting read state. */
function mergeBotSourceMetadata(existing: AppNotification, incoming: AppNotification): AppNotification | null {
  if (existing.source.kind !== 'bot' || incoming.source.kind !== 'bot') return null
  if (existing.source.botId !== incoming.source.botId) return null
  const nextMessageId = existing.source.messageId ?? incoming.source.messageId
  const nextNotificationId = existing.source.notificationId ?? incoming.source.notificationId
  if (
    nextMessageId === existing.source.messageId &&
    nextNotificationId === existing.source.notificationId
  ) {
    return null
  }
  return {
    ...existing,
    source: {
      ...existing.source,
      ...(nextMessageId ? { messageId: nextMessageId } : {}),
      ...(nextNotificationId ? { notificationId: nextNotificationId } : {}),
    },
  }
}

export function createAppNotificationsService(
  options: CreateAppNotificationsServiceOptions = {},
): AppNotificationsService {
  const now = options.now ?? Date.now
  const randomId = options.randomId ?? (() => crypto.randomUUID())
  const maxNotifications =
    options.maxNotifications !== undefined && Number.isFinite(options.maxNotifications) && options.maxNotifications > 0
      ? Math.floor(options.maxNotifications)
      : MAX_NOTIFICATIONS

  // Degraded-DB fallback store (never throws or blocks alerts when opengit.sqlite is unavailable).
  const memoryItems = new Map<string, AppNotification>()

  const emitChanged = (event: NotificationsChangedEvent): void => {
    try {
      options.onChanged?.(event)
    } catch {
      // Never allow listener errors to disrupt persistence.
    }
    try {
      options.eventBus?.publish('notifications.changed', event)
    } catch {
      // Event bus publish is best-effort.
    }
  }

  function tryGetDb(): SqliteDatabase | null {
    if (options.db) return options.db
    try {
      return options.sharedDb?.getRawDb() ?? null
    } catch {
      return null
    }
  }

  function pruneMemory(): void {
    if (memoryItems.size <= maxNotifications) return
    const sorted = [...memoryItems.values()].sort(compareNotificationsDesc)
    const keep = new Set(sorted.slice(0, maxNotifications).map((item) => item.id))
    for (const id of memoryItems.keys()) {
      if (!keep.has(id)) memoryItems.delete(id)
    }
  }

  function listFromMemory(): AppNotification[] {
    return [...memoryItems.values()].sort(compareNotificationsDesc).slice(0, maxNotifications)
  }

  function recordInMemory(sanitized: AppNotification): RecordAppNotificationResult {
    const existing = memoryItems.get(sanitized.id)
    if (existing) {
      const merged = mergeBotSourceMetadata(existing, sanitized)
      if (merged) {
        memoryItems.set(merged.id, merged)
        emitChanged({ action: 'upsert', notification: merged })
        return { notification: merged, created: false, updated: true }
      }
      return { notification: existing, created: false, updated: false }
    }
    memoryItems.set(sanitized.id, sanitized)
    pruneMemory()
    if (memoryItems.has(sanitized.id)) {
      emitChanged({ action: 'upsert', notification: sanitized })
      return { notification: sanitized, created: true, updated: false }
    }
    return { notification: sanitized, created: false, updated: false }
  }

  const service: AppNotificationsService = {
    isDegraded() {
      return tryGetDb() === null
    },

    list() {
      const db = tryGetDb()
      if (!db) return listFromMemory()
      try {
        const rows = db
          .prepare(
            `SELECT id, kind, category, title, body, context, source_json, created_at, read
             FROM app_notifications
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(maxNotifications)
        const result: AppNotification[] = []
        for (const row of rows) {
          const item = rowToAppNotification(row)
          if (item) result.push(item)
        }
        return result
      } catch (error) {
        log.warn('failed to list app_notifications from sqlite; falling back to memory', { error })
        return listFromMemory()
      }
    },

    get(id) {
      if (!isValidNotificationId(id)) return null
      const db = tryGetDb()
      if (!db) return memoryItems.get(id) ?? null
      try {
        const row = db
          .prepare(
            `SELECT id, kind, category, title, body, context, source_json, created_at, read
             FROM app_notifications
             WHERE id = ?`,
          )
          .get(id)
        return row ? rowToAppNotification(row) : null
      } catch (error) {
        log.warn('failed to get app_notification from sqlite; falling back to memory', { id, error })
        return memoryItems.get(id) ?? null
      }
    },

    record(input) {
      const sanitized = sanitizeAppNotificationInput(input, randomId(), now())
      if (!sanitized) {
        throw new Error('Invalid notification payload.')
      }
      const db = tryGetDb()
      if (!db) {
        return recordInMemory(sanitized)
      }
      try {
        const outcome = withTransaction(
          db,
          (): RecordAppNotificationResult => {
            const existingRow = db
              .prepare(
                `SELECT id, kind, category, title, body, context, source_json, created_at, read
                 FROM app_notifications
                 WHERE id = ?`,
              )
              .get(sanitized.id)
            if (existingRow) {
              const existing = rowToAppNotification(existingRow)
              if (existing) {
                const merged = mergeBotSourceMetadata(existing, sanitized)
                if (merged) {
                  db.prepare('UPDATE app_notifications SET source_json = ? WHERE id = ?').run(
                    JSON.stringify(merged.source),
                    merged.id,
                  )
                  return { notification: merged, created: false, updated: true }
                }
                return { notification: existing, created: false, updated: false }
              }
            }

            db.prepare(
              `INSERT OR REPLACE INTO app_notifications (
                 id, kind, category, title, body, context, source_json, created_at, read
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              sanitized.id,
              sanitized.kind,
              sanitized.category ?? defaultNotificationCategoryForKind(sanitized.kind),
              sanitized.title,
              sanitized.body,
              sanitized.context ?? null,
              JSON.stringify(sanitized.source),
              sanitized.createdAt,
              sanitized.read ? 1 : 0,
            )

            // Deterministically prune oldest rows beyond newest `maxNotifications` by (created_at DESC, id DESC).
            db.prepare(
              `DELETE FROM app_notifications
               WHERE id NOT IN (
                 SELECT id FROM app_notifications
                 ORDER BY created_at DESC, id DESC
                 LIMIT ?
               )`,
            ).run(maxNotifications)

            const kept = db.prepare('SELECT id FROM app_notifications WHERE id = ?').get(sanitized.id)
            return {
              notification: sanitized,
              created: Boolean(kept),
              updated: false,
            }
          },
          'IMMEDIATE',
        )

        if (outcome.created || outcome.updated) {
          emitChanged({ action: 'upsert', notification: outcome.notification })
        }
        return outcome
      } catch (error) {
        log.warn('failed to persist app_notification to sqlite; falling back to memory', {
          id: sanitized.id,
          error,
        })
        return recordInMemory(sanitized)
      }
    },

    markRead(id) {
      if (!isValidNotificationId(id)) return false
      const db = tryGetDb()
      if (!db) {
        const existing = memoryItems.get(id)
        if (!existing || existing.read) return false
        memoryItems.set(id, { ...existing, read: true })
        emitChanged({ action: 'read', id, read: true })
        return true
      }
      try {
        const res = db.prepare('UPDATE app_notifications SET read = 1 WHERE id = ? AND read = 0').run(id)
        const changed = Number(res.changes ?? 0) > 0
        if (changed) {
          emitChanged({ action: 'read', id, read: true })
        }
        return changed
      } catch (error) {
        log.warn('failed to mark app_notification read in sqlite; falling back to memory', { id, error })
        const existing = memoryItems.get(id)
        if (!existing || existing.read) return false
        memoryItems.set(id, { ...existing, read: true })
        emitChanged({ action: 'read', id, read: true })
        return true
      }
    },

    markAllRead() {
      const db = tryGetDb()
      if (!db) {
        let count = 0
        for (const [id, item] of memoryItems.entries()) {
          if (!item.read) {
            memoryItems.set(id, { ...item, read: true })
            count++
          }
        }
        if (count > 0) emitChanged({ action: 'read-all' })
        return count
      }
      try {
        const res = db.prepare('UPDATE app_notifications SET read = 1 WHERE read = 0').run()
        const count = Number(res.changes ?? 0)
        if (count > 0) {
          emitChanged({ action: 'read-all' })
        }
        return count
      } catch (error) {
        log.warn('failed to mark all app_notifications read in sqlite', { error })
        let count = 0
        for (const [id, item] of memoryItems.entries()) {
          if (!item.read) {
            memoryItems.set(id, { ...item, read: true })
            count++
          }
        }
        if (count > 0) emitChanged({ action: 'read-all' })
        return count
      }
    },

    remove(id) {
      if (!isValidNotificationId(id)) return false
      const db = tryGetDb()
      if (!db) {
        const existed = memoryItems.delete(id)
        if (existed) emitChanged({ action: 'remove', id })
        return existed
      }
      try {
        const res = db.prepare('DELETE FROM app_notifications WHERE id = ?').run(id)
        const removed = Number(res.changes ?? 0) > 0
        if (removed) {
          emitChanged({ action: 'remove', id })
        }
        return removed
      } catch (error) {
        log.warn('failed to remove app_notification from sqlite', { id, error })
        const existed = memoryItems.delete(id)
        if (existed) emitChanged({ action: 'remove', id })
        return existed
      }
    },

    clear() {
      const db = tryGetDb()
      if (!db) {
        const count = memoryItems.size
        if (count > 0) {
          memoryItems.clear()
          emitChanged({ action: 'clear' })
        }
        return count
      }
      try {
        const res = db.prepare('DELETE FROM app_notifications').run()
        const count = Number(res.changes ?? 0)
        if (count > 0) {
          emitChanged({ action: 'clear' })
        }
        return count
      } catch (error) {
        log.warn('failed to clear app_notifications from sqlite', { error })
        const count = memoryItems.size
        if (count > 0) {
          memoryItems.clear()
          emitChanged({ action: 'clear' })
        }
        return count
      }
    },

    api: {
      list: async () => service.list(),
      get: async (id) => service.get(id),
      record: async (input) => service.record(input).notification,
      markRead: async (id) => service.markRead(id),
      markAllRead: async () => service.markAllRead(),
      remove: async (id) => service.remove(id),
      clear: async () => service.clear(),
    },
  }

  return service
}

export interface DatabaseAlertNotificationHandlerDeps {
  recordNotification: (input: RecordAppNotificationInput) => RecordAppNotificationResult
  isSystemNotificationsEnabled: () => Promise<boolean>
  showSystemNotification: (input: SystemNotificationInput) => Promise<void>
  onError?: (id: string, error: unknown) => void
}

/**
 * Main-process handler that durably records database alerts once by `alert.id`
 * and emits an OS notification when newly created and `systemNotifications` is enabled.
 * Always-on under `system-warning-error`, works even when the primary window is closed,
 * and never emits duplicate OS notifications on replay or restart.
 */
export function createDatabaseAlertNotificationHandler(
  deps: DatabaseAlertNotificationHandlerDeps,
): (alert: DatabaseAlert) => void {
  return (alert) => {
    let result: RecordAppNotificationResult
    try {
      result = deps.recordNotification({
        id: alert.id,
        kind: 'database',
        category: 'system-warning-error',
        title: alert.title,
        body: alert.body,
        context: `Database · ${alert.database}`,
        source: { kind: 'database', database: alert.database },
        createdAt: alert.at,
        read: false,
      })
    } catch (error) {
      deps.onError?.(alert.id, error)
      return
    }
    if (!result.created) return
    const notification = result.notification
    void deps
      .isSystemNotificationsEnabled()
      .then((enabled) => {
        if (!enabled) return
        return deps.showSystemNotification({
          id: notification.id,
          title: notification.title,
          body: formatSystemNotificationBody(notification),
          source: notification.source,
        })
      })
      .catch(() => undefined)
  }
}
