/**
 * Main-process owner for bot completion, `notify_user`, and routine-failure
 * notifications. Keeps OS notifications working even when the primary window
 * is closed, suppresses duplicate OS notifications only when the relevant bot
 * is actively visible in the focused Bots window, and forwards entries to the
 * primary window's Notification Bell without duplicate OS dispatch.
 */
import crypto from 'node:crypto'
import type { AgentChatEvent } from '../shared/agentChat'
import {
  isBotActivelyVisible,
  shouldSuppressBotSystemNotification,
  type BotsWindowPresenceState,
  type BotsWindowPresenceUpdate,
} from '../shared/botsWindow'
import {
  BotCompletionTracker,
  DEFAULT_NOTIFICATION_CATEGORY_SETTINGS,
  MAX_NOTIFICATIONS,
  classifyBotCompletionCategory,
  firstNonEmptyLine,
  formatSystemNotificationBody,
  isNotificationCategoryEnabled,
  isValidNotificationId,
  type AppNotification,
  type NotificationCategory,
  type NotificationCategorySettings,
  type SystemNotificationInput,
} from '../shared/notifications'
import {
  formatCardReminderOffsetLabel,
  type TeamCardOwnerReminderNotification,
} from '../shared/botCards'
import type { BotRoutineFailureNotification } from '../shared/routines'

export interface BotNotificationServiceDeps {
  getBotsPresence: () => BotsWindowPresenceState
  resolveBotName: (botId: string) => string | null
  isSystemNotificationsEnabled: () => Promise<boolean>
  getNotificationCategories?: () => NotificationCategorySettings
  showSystemNotification: (input: SystemNotificationInput) => Promise<void>
  deliverToPrimaryBell: (notification: AppNotification) => boolean
  /** Optional durable notification store recorder called before broadcast and OS dispatch. */
  persistNotification?: (notification: AppNotification) => void
  /**
   * Optional authoritative lookup in durable storage consulted before flushing
   * queued pending notifications to a newly ready primary window. Items that no
   * longer exist in durable storage (deleted/cleared/pruned) are dropped, and
   * surviving items use their latest persisted `read`/source state.
   */
  getPersistedNotification?: (id: string) => AppNotification | null
  now?: () => number
  randomId?: () => string
}

export interface BotNotificationService {
  handleBotEvent(botId: string, event: AgentChatEvent): void
  handleRoutineFailure(payload: BotRoutineFailureNotification): void
  handleTeamCardReminder(payload: TeamCardOwnerReminderNotification): void
  handlePresenceChanged(presence: BotsWindowPresenceState, update?: BotsWindowPresenceUpdate): void
  flushPendingToPrimary(): void
  getLastInteractionAt(botId: string): number | undefined
}

export function createBotNotificationService(deps: BotNotificationServiceDeps): BotNotificationService {
  const now = deps.now ?? Date.now
  const randomId = deps.randomId ?? (() => crypto.randomUUID())
  const tracker = new BotCompletionTracker()
  const lastInteractionAt = new Map<string, number>()
  const pendingForPrimary: AppNotification[] = []

  const emitNotification = (
    input: Omit<AppNotification, 'id' | 'createdAt' | 'read'> & {
      id?: string
      createdAt?: number
      category: NotificationCategory
    },
    options: { failed: boolean; botId: string; systemBody?: string },
  ): void => {
    const categories = deps.getNotificationCategories?.() ?? DEFAULT_NOTIFICATION_CATEGORY_SETTINGS
    if (!isNotificationCategoryEnabled(input.category, categories)) {
      return
    }
    const timestamp =
      typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) ? Math.trunc(input.createdAt) : now()
    const canonicalId = isValidNotificationId(input.id) ? input.id : randomId()
    const { id: _ignoredId, createdAt: _ignoredCreatedAt, ...rest } = input
    const notification: AppNotification = {
      ...rest,
      id: canonicalId,
      createdAt: timestamp,
      read: false,
    }
    deps.persistNotification?.(notification)

    const delivered = deps.deliverToPrimaryBell(notification)
    if (!delivered) {
      pendingForPrimary.push(notification)
      if (pendingForPrimary.length > MAX_NOTIFICATIONS) {
        pendingForPrimary.splice(0, pendingForPrimary.length - MAX_NOTIFICATIONS)
      }
    }

    const presence = deps.getBotsPresence()
    const suppressed = shouldSuppressBotSystemNotification({
      presence,
      botId: options.botId,
      failed: options.failed,
      lastInteractionAt: lastInteractionAt.get(options.botId),
      now: timestamp,
    })
    if (suppressed) return

    const systemNotificationBody = formatSystemNotificationBody({
      context: notification.context,
      body: options.systemBody ?? notification.body,
    })
    void deps
      .isSystemNotificationsEnabled()
      .then((enabled) => {
        if (!enabled) return
        return deps.showSystemNotification({
          id: notification.id,
          title: notification.title,
          body: systemNotificationBody,
          source: notification.source,
        })
      })
      .catch(() => undefined)
  }

  return {
    handlePresenceChanged(presence, update) {
      const currentVisibleBotId =
        presence.open && presence.focused && !presence.skillLibraryOpen ? presence.activeBotId : null
      if (currentVisibleBotId && update?.interacted) {
        lastInteractionAt.set(currentVisibleBotId, now())
      }
    },

    handleBotEvent(botId, event) {
      if (event.type === 'user' && (!event.origin || event.origin.kind === 'user')) {
        lastInteractionAt.set(botId, now())
      }
      if (event.type === 'notification') {
        tracker.observe(botId, event)
        const botName = deps.resolveBotName(botId) ?? event.botName ?? botId
        const trimmedTitle = event.title?.trim() ?? ''
        const title = trimmedTitle || botName
        const context = trimmedTitle ? botName : 'Bot notification'
        const fullBody = event.message.trim()
        const conciseBody = firstNonEmptyLine(event.message, 240) || fullBody
        const canonicalId = isValidNotificationId(event.notificationId) ? event.notificationId : undefined
        const messageId =
          typeof event.messageId === 'string' && event.messageId.trim() ? event.messageId.trim() : undefined
        emitNotification(
          {
            ...(canonicalId ? { id: canonicalId } : {}),
            ...(typeof event.at === 'number' && Number.isFinite(event.at) ? { createdAt: event.at } : {}),
            kind: 'bot-notification',
            category: 'bot-notification',
            title,
            body: fullBody || conciseBody,
            context,
            source: {
              kind: 'bot',
              botId,
              ...(messageId ? { messageId } : {}),
              ...(canonicalId ? { notificationId: canonicalId } : {}),
            },
          },
          { failed: false, botId, systemBody: conciseBody },
        )
        return
      }

      const completion = tracker.observe(botId, event)
      if (!completion) return

      const presence = deps.getBotsPresence()
      const visible = isBotActivelyVisible(presence, botId)
      if (visible && !completion.failed) return

      const origin = completion.origin
      if (
        origin?.kind === 'system' &&
        origin.source === 'routine' &&
        origin.triggerKind !== 'manual' &&
        completion.failed
      ) {
        // Scheduled/retry/catch-up routine failure notifications are emitted authoritatively on final failure.
        return
      }
      const category = classifyBotCompletionCategory(origin, completion.failed)
      const botName = deps.resolveBotName(botId) ?? botId
      const senderLabel =
        origin?.kind === 'bot'
          ? `from ${deps.resolveBotName(origin.botId) ?? origin.botName ?? origin.botId}`
          : origin?.kind === 'system'
            ? origin.label || 'System'
            : 'Bot'
      emitNotification(
        {
          kind: 'bot-message',
          category,
          title: completion.failed ? `${botName} failed` : `${botName} replied`,
          body: completion.body,
          context: senderLabel,
          source: {
            kind: 'bot',
            botId,
            ...(completion.messageId ? { messageId: completion.messageId } : {}),
          },
        },
        { failed: completion.failed, botId },
      )
    },

    handleRoutineFailure(payload) {
      emitNotification(
        {
          kind: 'bot-message',
          category: 'system-warning-error',
          title: `${payload.botName} — Routine failed`,
          body:
            payload.error ||
            `Routine "${payload.routineName}" failed after ${payload.attempt} of ${payload.maxAttempts} attempt(s).`,
          context: `Routine: ${payload.routineName}`,
          source: { kind: 'bot', botId: payload.botId },
        },
        { failed: true, botId: payload.botId },
      )
    },

    handleTeamCardReminder(payload) {
      const offsetLabel = formatCardReminderOffsetLabel(payload.offsetMinutes)
      const missedPrefix = payload.missed ? 'Missed reminder · ' : ''
      const title = `${missedPrefix}${payload.cardTitle}`
      const context = `${payload.teamName} · ${payload.boardName} › ${payload.columnName}`
      const body = payload.missed
        ? `Late reminder (${offsetLabel}) — was due ${payload.dueFormatted}`
        : `Reminder (${offsetLabel}) — due ${payload.dueFormatted}`
      emitNotification(
        {
          id: payload.notificationId,
          createdAt: payload.firedAt,
          kind: 'team-card-reminder',
          category: 'team-card-reminder',
          title,
          body,
          context,
          source: {
            kind: 'team-card',
            teamId: payload.teamId,
            boardId: payload.boardId,
            cardId: payload.cardId,
          },
        },
        { failed: false, botId: payload.teamId },
      )
    },

    flushPendingToPrimary() {
      if (pendingForPrimary.length === 0) return
      const queued = pendingForPrimary.splice(0)
      for (const item of queued) {
        let toDeliver = item
        if (deps.getPersistedNotification) {
          const authoritative = deps.getPersistedNotification(item.id)
          if (!authoritative) {
            // Notification was deleted, cleared, or pruned while primary was closed: never resurrect it.
            continue
          }
          toDeliver = authoritative
        }
        if (!deps.deliverToPrimaryBell(toDeliver)) {
          pendingForPrimary.push(toDeliver)
        }
      }
    },

    getLastInteractionAt(botId) {
      return lastInteractionAt.get(botId)
    },
  }
}
