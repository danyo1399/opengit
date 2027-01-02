/**
 * Durable reminder scheduler and reconciler for Team Cards (`bots.sqlite` schema v43+).
 *
 * Maintains a single lightweight timer targeting the earliest pending occurrence in
 * `bot_team_card_reminders`, survives restarts and profile timezone changes,
 * suppresses archived cards/boards and completed cards, delivers offline missed
 * reminders once with an explicit missed/late marker, and fans out deduplicated
 * deliveries to:
 * - active bot watchers + assignees via the durable `bot_team_card_notifications` outbox, and
 * - the profile owner via OpenGit Notification Bell, OS notification, and Remote Web Push.
 */
import type { TeamCardOwnerReminderNotification } from '../shared/botCards'
import { safeRoutineTimezone } from '../shared/routines'
import type { BotsDb } from './botsDb'
import type { FireDueTeamCardRemindersResult } from './botTeamCardsDb'

export const TEAM_CARD_REMINDER_MISSED_GRACE_MS = 60_000
const MAX_TIMER_DELAY_MS = 2_147_483_647
const FIRE_BATCH_LIMIT = 100

export interface BotTeamCardRemindersServiceOptions {
  getDb: () => BotsDb | null
  getTimezone: () => string
  now?: () => number
  missedGraceMs?: number
  onBotNotificationsEnqueued?: (recipientBotIds: readonly string[]) => void
  onOwnerReminderNotification?: (notification: TeamCardOwnerReminderNotification) => void
  onLog?: (message: string, meta?: Record<string, unknown>) => void
}

export interface BotTeamCardRemindersService {
  start(): void
  reconcileOnStartup(): FireDueTeamCardRemindersResult
  reconcileNow(options?: { startup?: boolean }): FireDueTeamCardRemindersResult
  refreshSchedule(): void
  onTimezoneChanged(nextTimezone?: string): void
  stop(): void
}

export function createBotTeamCardRemindersService(
  options: BotTeamCardRemindersServiceOptions,
): BotTeamCardRemindersService {
  const now = options.now ?? (() => Date.now())
  const missedGraceMs = options.missedGraceMs ?? TEAM_CARD_REMINDER_MISSED_GRACE_MS
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  let reconciling = false
  let latestTimezoneOverride: string | null = null

  function activeTimezone(): string {
    return safeRoutineTimezone(latestTimezoneOverride ?? options.getTimezone())
  }

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function armNextTimer(): void {
    clearTimer()
    if (stopped) return
    const db = options.getDb()
    if (!db) return
    let nextFireAt: number | null = null
    try {
      nextFireAt = db.teamCards.getNextPendingReminderFireAt()
    } catch (error) {
      options.onLog?.('failed to query next pending team card reminder', { error })
      return
    }
    if (nextFireAt === null) return
    const delayMs = Math.max(0, Math.min(MAX_TIMER_DELAY_MS, nextFireAt - now()))
    timer = setTimeout(() => {
      timer = null
      if (stopped) return
      reconcileNow({ startup: false })
    }, delayMs)
    timer.unref?.()
  }

  function reconcileNow(reconcileOptions?: { startup?: boolean }): FireDueTeamCardRemindersResult {
    const empty: FireDueTeamCardRemindersResult = {
      firedCount: 0,
      cancelledCount: 0,
      enqueuedRecipientBotIds: [],
      ownerNotifications: [],
    }
    if (stopped || reconciling) return empty
    const db = options.getDb()
    if (!db) return empty

    reconciling = true
    const totalBots = new Set<string>()
    const allOwnerNotifications: TeamCardOwnerReminderNotification[] = []
    let totalFired = 0
    let totalCancelled = 0
    const tz = activeTimezone()
    const startup = Boolean(reconcileOptions?.startup)

    try {
      // Drain due batches (guard against runaway loops if clock is static).
      for (let pass = 0; pass < 50; pass++) {
        const res = db.teamCards.fireDueReminders({
          nowMs: now(),
          timezone: tz,
          missedGraceMs,
          startup,
          limit: FIRE_BATCH_LIMIT,
        })
        totalFired += res.firedCount
        totalCancelled += res.cancelledCount
        for (const botId of res.enqueuedRecipientBotIds) {
          totalBots.add(botId)
        }
        for (const notif of res.ownerNotifications) {
          allOwnerNotifications.push(notif)
        }
        if (res.firedCount + res.cancelledCount < FIRE_BATCH_LIMIT) {
          break
        }
      }
    } catch (error) {
      options.onLog?.('failed to reconcile due team card reminders', { error })
    } finally {
      reconciling = false
    }

    const enqueuedRecipientBotIds = [...totalBots]
    if (enqueuedRecipientBotIds.length > 0) {
      try {
        options.onBotNotificationsEnqueued?.(enqueuedRecipientBotIds)
      } catch (error) {
        options.onLog?.('failed to trigger outbox drain for card reminders', { error })
      }
    }

    for (const notif of allOwnerNotifications) {
      try {
        options.onOwnerReminderNotification?.(notif)
      } catch (error) {
        options.onLog?.('failed to deliver owner card reminder notification', {
          cardId: notif.cardId,
          error,
        })
      }
    }

    armNextTimer()
    return {
      firedCount: totalFired,
      cancelledCount: totalCancelled,
      enqueuedRecipientBotIds,
      ownerNotifications: allOwnerNotifications,
    }
  }

  return {
    start() {
      stopped = false
      reconcileNow({ startup: true })
    },
    reconcileOnStartup() {
      stopped = false
      return reconcileNow({ startup: true })
    },
    reconcileNow,
    refreshSchedule() {
      if (stopped) return
      armNextTimer()
    },
    onTimezoneChanged(nextTimezone) {
      if (typeof nextTimezone === 'string' && nextTimezone.trim()) {
        latestTimezoneOverride = safeRoutineTimezone(nextTimezone)
      } else {
        latestTimezoneOverride = null
      }
      if (stopped) return
      reconcileNow({ startup: false })
    },
    stop() {
      stopped = true
      clearTimer()
    },
  }
}
