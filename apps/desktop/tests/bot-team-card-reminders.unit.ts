import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentModelInfo, MessageOrigin } from '../src/shared/agentChat'
import {
  BOT_CARD_DUE_SOON_WINDOW_MS,
  BOT_CARD_MAX_REMINDERS,
  BOT_TEAM_CARD_TOOL_NAMES,
  BotTeamCardError,
  MAX_TEAM_CARD_WAKE_CHARS,
  TEAM_CARD_REMINDER_ORIGIN_SOURCE,
  cardDetailToEditDraft,
  deriveCardDueStatus,
  formatTeamCardWakeMessage,
  formatTeamCardWakeOriginLabel,
  getHighestCardNotificationReason,
  reconcileCardDetailRefresh,
  replayTeamCardEvents,
  resolveTeamCardWakeMeta,
  validateCardRecurrence,
  validateCardReminders,
  type BotTeamCardWakeItem,
  type TeamCardOwnerReminderNotification,
} from '../src/shared/botCards'
import {
  BOT_INBOX_PAYLOAD_VERSION,
  formatQueuedOriginLabel,
  inboxPromptKindFromOrigin,
  isBotInboxItem,
  type BotInboxItem,
} from '../src/shared/botInbox'
import {
  BOT_ROOT_TRIGGER_KINDS,
  BOT_TURN_CAUSE_KINDS,
  formatCauseKindLabel,
  formatTriggerKindLabel,
} from '../src/shared/botMetrics'
import { parseExchangeForInspector } from '../src/shared/botAiExchanges'
import {
  renderBotAgentsMd,
  renderBotTurnInstructions,
  resetsIdleCompactionAnchor,
  type BotCompactionResult,
} from '../src/shared/bots'
import {
  DEFAULT_NOTIFICATION_CATEGORY_SETTINGS,
  classifyBotCompletionCategory,
  defaultNotificationCategoryForKind,
  isNotificationCategoryEnabled,
  normalizeNotificationCategorySettings,
  type AppNotification,
  type NotificationCategorySettings,
} from '../src/shared/notifications'
import {
  computeNextRecurringDueAt,
  getZonedWallClock,
  parseZonedDateTimeInput,
  resolveLocalWallClockForRecurrence,
} from '../src/shared/zonedSchedule'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AgentSessionContextStats,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotNotificationService } from '../src/main/botNotifications'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb, type BotsDb } from '../src/main/botsDb'
import { createBotTeamCardRemindersService } from '../src/main/botTeamCardReminders'
import { createBotTeamCardsService } from '../src/main/botTeamCards'
import { registerTeamCardBotTools } from '../src/main/botTeamCardTools'
import { BotToolRegistry, defaultBotProfileIdentity } from '../src/main/botToolRegistry'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import {
  buildTeamCardReminderPushPayload,
  createWebPushService,
} from '../src/main/webPush'
import {
  handlePushNotification,
  parsePushEventPayload,
} from '../src/remote-web/src/swPush'

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-card-reminders-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    await close()
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  images: false,
  reasoning: false,
}

function seedBot(
  store: BotsDb,
  opts: {
    id: string
    name: string
    parentBotId?: string | null
    model?: { provider: string; id: string } | null
  },
) {
  const ts = Date.now()
  store.insertBot({
    id: opts.id,
    name: opts.name,
    parentBotId: opts.parentBotId ?? null,
    createdAt: ts,
    updatedAt: ts,
    about: `${opts.name} role`,
    model: opts.model !== undefined ? opts.model : { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
    reasoningEffort: 'medium',
    settings: { showThinkingAndTools: false },
    piSessionFile: null,
    greeted: false,
    lastMessage: '',
    lastMessageAt: null,
    unread: 0,
  })
}

function createFakeAiBackend(opts?: {
  onSend?: (
    botId: string,
    text: string,
    emit: (ev: AgentChatSessionEvent) => void,
  ) => Promise<void> | void
}) {
  const sentPrompts: Array<{ botId: string; text: string }> = []
  const models = [TEST_MODEL]
  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return models
    },
    async listChatModels() {
      return models
    },
    async resolveModel(preferred) {
      if (preferred) {
        return models.find((m) => m.provider === preferred.provider && m.id === preferred.id) ?? null
      }
      return models[0] ?? null
    },
    async complete() {
      throw new Error('not implemented')
    },
    async runReadOnlyTask() {
      throw new Error('not implemented')
    },
    async syncSettings() {},
    shutdown() {},
    async createChatSession(createOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      const botId = createOpts.sessionId ?? 'unknown'
      const listeners = new Set<(ev: AgentChatSessionEvent) => void>()
      let streaming = false
      let currentModel: AgentModelInfo | null = TEST_MODEL
      const emit = (ev: AgentChatSessionEvent) => {
        for (const fn of listeners) fn(ev)
      }
      return {
        get model() {
          return currentModel
        },
        get reasoningEffort() {
          return createOpts.reasoningEffort ?? 'medium'
        },
        get isStreaming() {
          return streaming
        },
        get sessionFile() {
          return createOpts.sessionFile
        },
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        async syncModel(preferred) {
          if (preferred) {
            currentModel =
              models.find((m) => m.provider === preferred.provider && m.id === preferred.id) ??
              currentModel
          }
        },
        async setModel() {
          return currentModel ?? TEST_MODEL
        },
        setReasoningEffort() {
          return createOpts.reasoningEffort ?? 'medium'
        },
        getContextStats(): AgentSessionContextStats {
          return {
            estimatedTokens: 100,
            alreadyCompacted: false,
            hasHistory: Boolean(createOpts.sessionFile && existsSync(createOpts.sessionFile)),
          }
        },
        async compact(): Promise<BotCompactionResult> {
          return { summary: 'ok', tokensBefore: 100 }
        },
        async prompt(text) {
          sentPrompts.push({ botId, text })
          streaming = true
          try {
            if (opts?.onSend) {
              await opts.onSend(botId, text, emit)
            } else {
              emit({ type: 'text', delta: `Handled by ${botId}` })
              emit({ type: 'message_end' })
            }
          } finally {
            streaming = false
            emit({ type: 'settled', aborted: false })
          }
        },
        async steer(text) {
          sentPrompts.push({ botId, text: `[steer] ${text}` })
          emit({ type: 'steer_delivered' })
        },
        clearQueue() {},
        async abort() {
          streaming = false
          emit({ type: 'settled', aborted: true })
        },
        dispose() {
          listeners.clear()
        },
      }
    },
  }
  return { backend, sentPrompts }
}

describe('Team Cards due dates, recurring cadences, and durable reminders (#248)', () => {
  it('validates dueAt, recurrence, reminders, and coupling/clearing invariants atomically', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    seedBot(db, { id: 'leader', name: 'Leader' })
    seedBot(db, { id: 'worker', name: 'Worker', parentBotId: 'leader' })

    let clock = Date.UTC(2027, 0, 10, 12, 0, 0)
    const service = createBotTeamCardsService({
      getDb: () => db,
      getTimezone: () => 'America/New_York',
      now: () => clock,
    })
    const caller = { kind: 'bot' as const, callerBotId: 'leader' }
    const board = service.createBoard(caller, { name: 'Schedule Board' })
    const todoCol = board.columns[0]!

    // Pure validators
    expect(validateCardRecurrence(null)).toEqual({ ok: true, value: null })
    expect(validateCardRecurrence({ frequency: 'monthly', interval: 1 })).toEqual({
      ok: true,
      value: { frequency: 'monthly', interval: 1 },
    })
    expect(validateCardRecurrence({ frequency: 'hourly', interval: 1 }).ok).toBe(false)
    expect(validateCardRecurrence({ frequency: 'daily', interval: 0 }).ok).toBe(false)
    expect(validateCardRecurrence({ frequency: 'daily', interval: 366 }).ok).toBe(false)
    expect(validateCardRecurrence({ frequency: 'daily', interval: 1.5 }).ok).toBe(false)
    expect(validateCardRecurrence({ frequency: 'daily', interval: 1, extra: true }).ok).toBe(false)

    expect(validateCardReminders([60, 0, 60, 15])).toEqual({ ok: true, value: [0, 15, 60] })
    expect(validateCardReminders([])).toEqual({ ok: true, value: [] })
    expect(validateCardReminders(null).ok).toBe(false)
    expect(validateCardReminders('10').ok).toBe(false)
    expect(validateCardReminders([-1]).ok).toBe(false)
    expect(validateCardReminders([43201]).ok).toBe(false)
    expect(validateCardReminders([1.5]).ok).toBe(false)
    expect(validateCardReminders([0, 10, 20, 30, 40, 50]).ok).toBe(false)
    expect(BOT_CARD_MAX_REMINDERS).toBe(5)

    // Invalid creation combinations rejected atomically with invalid_input
    expect(() =>
      service.createCard(caller, {
        boardId: board.board.id,
        columnId: todoCol.id,
        title: 'Bad complete without due',
        dueComplete: true,
      }),
    ).toThrow(BotTeamCardError)

    expect(() =>
      service.createCard(caller, {
        boardId: board.board.id,
        columnId: todoCol.id,
        title: 'Bad recurrence without due',
        recurrence: { frequency: 'daily', interval: 1 },
      }),
    ).toThrow(BotTeamCardError)

    expect(() =>
      service.createCard(caller, {
        boardId: board.board.id,
        columnId: todoCol.id,
        title: 'Bad reminders without due',
        reminders: [10],
      }),
    ).toThrow(BotTeamCardError)

    expect(() =>
      service.createCard(caller, {
        boardId: board.board.id,
        columnId: todoCol.id,
        title: 'Bad null reminders',
        dueAt: '2027-01-12T10:00:00Z',
        reminders: null as unknown as number[],
      }),
    ).toThrow(BotTeamCardError)

    // Manual nonexistent spring-forward DST gap time rejected (America/New_York 2027-03-14 02:30)
    expect(parseZonedDateTimeInput('2027-03-14T02:30', 'America/New_York').ok).toBe(false)
    expect(() =>
      service.createCard(caller, {
        boardId: board.board.id,
        columnId: todoCol.id,
        title: 'Spring forward gap',
        dueAt: '2027-03-14T02:30',
      }),
    ).toThrow(BotTeamCardError)

    // Ambiguous fall-back time resolves deterministically to earlier instant (America/New_York 2027-11-07 01:30 -> EDT -04:00 = 05:30Z)
    const fallBack = parseZonedDateTimeInput('2027-11-07T01:30', 'America/New_York')
    expect(fallBack.ok).toBe(true)
    if (fallBack.ok) {
      expect(fallBack.epochMs).toBe(Date.UTC(2027, 10, 7, 5, 30, 0))
    }

    // Valid creation with profile-local timestamp, recurrence, and deduplicated unsorted reminders
    const created = service.createCard(caller, {
      boardId: board.board.id,
      columnId: todoCol.id,
      title: 'Scheduled card',
      dueAt: '2027-01-12T09:00', // EST (-05:00) -> 14:00Z
      recurrence: { frequency: 'weekly', interval: 2 },
      reminders: [60, 0, 60, 15],
    })
    expect(created.dueAt).toBe(Date.UTC(2027, 0, 12, 14, 0, 0))
    expect(created.dueComplete).toBe(false)
    expect(created.dueStatus).toBe('future')
    expect(created.recurrence).toEqual({ frequency: 'weekly', interval: 2 })
    expect(created.reminders).toEqual([0, 15, 60])
    expect(created.nextReminderAt).toBe(Date.UTC(2027, 0, 12, 13, 0, 0))

    // Conflicting clear + set rejected atomically
    for (const badPatch of [
      { dueAt: null, dueComplete: true },
      { dueAt: null, recurrence: { frequency: 'daily' as const, interval: 1 } },
      { dueAt: null, reminders: [10] },
    ]) {
      try {
        service.updateCard(caller, created.id, badPatch)
        expect.unreachable('Should have rejected conflicting dueAt: null patch')
      } catch (err) {
        expect(err).toBeInstanceOf(BotTeamCardError)
        expect((err as BotTeamCardError).code).toBe('invalid_input')
      }
    }

    // Clearing dueAt: null atomically clears dueComplete, recurrence, reminders, and cancels pending reminders
    const cleared = service.updateCard(caller, created.id, { dueAt: null })
    expect(cleared.dueAt).toBeNull()
    expect(cleared.dueComplete).toBe(false)
    expect(cleared.dueStatus).toBeNull()
    expect(cleared.recurrence).toBeNull()
    expect(cleared.reminders).toEqual([])
    expect(cleared.nextReminderAt).toBeNull()
    expect(
      db.teamCards.listCardReminders('leader', created.id).every((r) => r.status === 'cancelled'),
    ).toBe(true)

    // Derived due status boundaries: future, due-soon (<= 24h), overdue (< now), complete
    const baseNow = Date.UTC(2027, 0, 10, 12, 0, 0)
    expect(deriveCardDueStatus(null, false, baseNow)).toBeNull()
    expect(deriveCardDueStatus(baseNow + BOT_CARD_DUE_SOON_WINDOW_MS + 1, false, baseNow)).toBe('future')
    expect(deriveCardDueStatus(baseNow + BOT_CARD_DUE_SOON_WINDOW_MS, false, baseNow)).toBe('due-soon')
    expect(deriveCardDueStatus(baseNow, false, baseNow)).toBe('due-soon')
    expect(deriveCardDueStatus(baseNow - 1, false, baseNow)).toBe('overdue')
    expect(deriveCardDueStatus(baseNow - 1, true, baseNow)).toBe('complete')

    // Replay parity check
    const events = db.teamCards.listAllEvents('leader')
    const replayed = replayTeamCardEvents(events)
    const snapshot = db.teamCards.readProjectionSnapshot('leader')
    expect(replayed).toEqual(snapshot)
  })

  it('handles non-recurring completion/uncompletion and recurring month-end anchor + DST advancement', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    seedBot(db, { id: 'leader', name: 'Leader' })

    // 1. Month-end anchor preservation: Jan 31 -> Feb 28 -> Mar 31 (no drift!)
    const jan31 = Date.UTC(2027, 0, 31, 14, 0, 0) // 09:00 EST in America/New_York
    const feb28 = computeNextRecurringDueAt({
      currentDueAt: jan31,
      anchorAt: jan31,
      recurrence: { frequency: 'monthly', interval: 1 },
      timezone: 'America/New_York',
      completedAt: jan31,
    })
    expect(getZonedWallClock(feb28, 'America/New_York')).toEqual({
      year: 2027,
      month: 2,
      day: 28,
      hour: 9,
      minute: 0,
      second: 0,
    })
    const mar31 = computeNextRecurringDueAt({
      currentDueAt: feb28,
      anchorAt: jan31,
      recurrence: { frequency: 'monthly', interval: 1 },
      timezone: 'America/New_York',
      completedAt: feb28,
    })
    expect(getZonedWallClock(mar31, 'America/New_York')).toEqual({
      year: 2027,
      month: 3,
      day: 31,
      hour: 9,
      minute: 0,
      second: 0,
    })

    // Leap year yearly preservation: 2024-02-29 -> 2025-02-28 -> 2028-02-29
    const leapAnchor = Date.UTC(2024, 1, 29, 10, 0, 0)
    const y2025 = computeNextRecurringDueAt({
      currentDueAt: leapAnchor,
      anchorAt: leapAnchor,
      recurrence: { frequency: 'yearly', interval: 1 },
      timezone: 'UTC',
      completedAt: leapAnchor,
    })
    expect(getZonedWallClock(y2025, 'UTC')).toMatchObject({ year: 2025, month: 2, day: 28, hour: 10, minute: 0 })
    const y2028 = computeNextRecurringDueAt({
      currentDueAt: y2025,
      anchorAt: leapAnchor,
      recurrence: { frequency: 'yearly', interval: 1 },
      timezone: 'UTC',
      completedAt: Date.UTC(2027, 6, 1, 0, 0, 0), // skipped 2026 & 2027
    })
    expect(getZonedWallClock(y2028, 'UTC')).toMatchObject({ year: 2028, month: 2, day: 29, hour: 10, minute: 0 })

    // 2. DST spring-forward automated recurrence: 2027-03-13 02:30 EST -> 2027-03-14 03:00 EDT (first valid instant after gap) -> 2027-03-15 02:30 EDT!
    const mar13 = parseZonedDateTimeInput('2027-03-13T02:30', 'America/New_York')
    expect(mar13.ok).toBe(true)
    const mar13Ms = (mar13 as { ok: true; epochMs: number }).epochMs
    const mar14Ms = computeNextRecurringDueAt({
      currentDueAt: mar13Ms,
      anchorAt: mar13Ms,
      recurrence: { frequency: 'daily', interval: 1 },
      timezone: 'America/New_York',
      completedAt: mar13Ms,
    })
    expect(getZonedWallClock(mar14Ms, 'America/New_York')).toEqual({
      year: 2027,
      month: 3,
      day: 14,
      hour: 3,
      minute: 0,
      second: 0,
    })
    const mar15Ms = computeNextRecurringDueAt({
      currentDueAt: mar14Ms,
      anchorAt: mar13Ms,
      recurrence: { frequency: 'daily', interval: 1 },
      timezone: 'America/New_York',
      completedAt: mar14Ms,
    })
    expect(getZonedWallClock(mar15Ms, 'America/New_York')).toEqual({
      year: 2027,
      month: 3,
      day: 15,
      hour: 2,
      minute: 30,
      second: 0,
    })

    // Direct helper check for gap resolution
    const resolvedGap = resolveLocalWallClockForRecurrence(
      { year: 2027, month: 3, day: 14, hour: 2, minute: 45, second: 0 },
      'America/New_York',
    )
    expect(getZonedWallClock(resolvedGap, 'America/New_York')).toMatchObject({ hour: 3, minute: 0, second: 0 })

    // 3. End-to-end service test: non-recurring complete/uncomplete & recurring overdue advancement
    let clock = Date.UTC(2027, 0, 10, 10, 0, 0)
    const service = createBotTeamCardsService({
      getDb: () => db,
      getTimezone: () => 'UTC',
      now: () => clock,
    })
    const caller = { kind: 'bot' as const, callerBotId: 'leader' }
    const board = service.createBoard(caller, { name: 'Ops' })
    const col = board.columns[0]!

    // Non-recurring card due at 12:00 with reminders at 60m (11:00) and 10m (11:50)
    const nonRec = service.createCard(caller, {
      boardId: board.board.id,
      columnId: col.id,
      title: 'One-off',
      dueAt: Date.UTC(2027, 0, 10, 12, 0, 0),
      reminders: [10, 60],
    })
    expect(nonRec.nextReminderAt).toBe(Date.UTC(2027, 0, 10, 11, 0, 0))

    // Complete at 10:30 -> cancels all pending reminders
    clock = Date.UTC(2027, 0, 10, 10, 30, 0)
    const completedNonRec = service.updateCard(caller, nonRec.id, { dueComplete: true })
    expect(completedNonRec.dueComplete).toBe(true)
    expect(completedNonRec.dueStatus).toBe('complete')
    expect(completedNonRec.nextReminderAt).toBeNull()

    // Uncomplete at 11:15 -> ONLY strictly future reminder (11:50) re-arms; elapsed 11:00 stays cancelled!
    clock = Date.UTC(2027, 0, 10, 11, 15, 0)
    const uncompleted = service.updateCard(caller, nonRec.id, { dueComplete: false })
    expect(uncompleted.dueComplete).toBe(false)
    expect(uncompleted.nextReminderAt).toBe(Date.UTC(2027, 0, 10, 11, 50, 0))
    const remsAfterUncomplete = db.teamCards.listCardReminders('leader', nonRec.id)
    expect(remsAfterUncomplete.find((r) => r.offsetMinutes === 60)?.status).toBe('cancelled')
    expect(remsAfterUncomplete.find((r) => r.offsetMinutes === 10)?.status).toBe('pending')

    // Overdue recurring card stays overdue until completed, then skips missed occurrences past completedAt
    clock = Date.UTC(2027, 0, 10, 10, 0, 0)
    const recCard = service.createCard(caller, {
      boardId: board.board.id,
      columnId: col.id,
      title: 'Daily standup',
      dueAt: Date.UTC(2027, 0, 10, 11, 0, 0),
      recurrence: { frequency: 'daily', interval: 1 },
      reminders: [15],
    })
    // Advance clock 3 days past due without completing -> still overdue!
    clock = Date.UTC(2027, 0, 13, 12, 30, 0)
    const stillOverdue = service.getCard(caller, recCard.id)
    expect(stillOverdue.dueStatus).toBe('overdue')
    expect(stillOverdue.dueAt).toBe(Date.UTC(2027, 0, 10, 11, 0, 0))

    // Mark complete at Jan 13 12:30 -> advances strictly after max(Jan 10 11:00, Jan 13 12:30) => Jan 14 11:00, resets dueComplete=false!
    const advanced = service.updateCard(caller, recCard.id, { dueComplete: true })
    expect(advanced.dueComplete).toBe(false)
    expect(advanced.dueAt).toBe(Date.UTC(2027, 0, 14, 11, 0, 0))
    expect(advanced.dueStatus).toBe('due-soon')
    expect(advanced.nextReminderAt).toBe(Date.UTC(2027, 0, 14, 10, 45, 0))

    // History records completed occurrence and new dueAt
    const history = service.getCardHistory(caller, recCard.id)
    expect(history.events.at(-1)!.summary).toContain('completed recurring due')

    // Deterministic replay + rebuild parity
    const replayed = replayTeamCardEvents(db.teamCards.listAllEvents('leader'))
    const snapshot = db.teamCards.readProjectionSnapshot('leader')
    expect(replayed).toEqual(snapshot)
    const rebuilt = db.teamCards.rebuildProjectionsFromEvents('leader')
    expect(rebuilt).toEqual(replayed)
  })

  it('reconciles offline missed reminders once, suppresses archived cards/boards, re-arms future only on restore, dedupes recipients, and aligns SQL/JS null-last ordering', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    seedBot(db, { id: 'leader', name: 'Leader' })
    seedBot(db, { id: 'worker-a', name: 'Worker A', parentBotId: 'leader' })
    seedBot(db, { id: 'worker-b', name: 'Worker B', parentBotId: 'leader' })

    let clock = Date.UTC(2027, 1, 1, 10, 0, 0)
    let activeTz = 'UTC'
    const ownerNotifs: TeamCardOwnerReminderNotification[] = []
    const enqueuedBots: string[] = []

    const remindersSvc = createBotTeamCardRemindersService({
      getDb: () => db,
      getTimezone: () => activeTz,
      now: () => clock,
      onBotNotificationsEnqueued: (ids) => enqueuedBots.push(...ids),
      onOwnerReminderNotification: (n) => ownerNotifs.push(n),
    })
    closeables.push(() => remindersSvc.stop())

    const cardsSvc = createBotTeamCardsService({
      getDb: () => db,
      getTimezone: () => activeTz,
      now: () => clock,
      onScheduleChanged: () => remindersSvc.refreshSchedule(),
    })

    const leaderCaller = { kind: 'bot' as const, callerBotId: 'leader' }
    const workerACaller = { kind: 'bot' as const, callerBotId: 'worker-a' }
    const board = cardsSvc.createBoard(leaderCaller, { name: 'Delivery Board' })
    const col = board.columns[0]!
    const labelUrgent = cardsSvc.createLabel(leaderCaller, board.board.id, {
      name: 'Urgent',
      color: 'red',
    })

    // Card 1: Worker A is BOTH assignee AND watcher; Worker B is watcher only -> Worker A deduped!
    const card1 = cardsSvc.createCard(leaderCaller, {
      boardId: board.board.id,
      columnId: col.id,
      title: 'Release cut',
      labelIds: [labelUrgent.id],
      assigneeBotIds: ['worker-a'],
      dueAt: Date.UTC(2027, 1, 1, 12, 0, 0),
      reminders: [60, 10], // fires at 11:00 and 11:50
    })
    cardsSvc.watchCard(workerACaller, card1.id)
    cardsSvc.watchCard({ kind: 'bot', callerBotId: 'worker-b' }, card1.id)

    // Card 2: Archived before reminder time -> suppressed!
    const card2 = cardsSvc.createCard(leaderCaller, {
      boardId: board.board.id,
      columnId: col.id,
      title: 'Archived card',
      assigneeBotIds: ['worker-a'],
      dueAt: Date.UTC(2027, 1, 1, 12, 0, 0),
      reminders: [60, 10], // 11:00 & 11:50
    })
    cardsSvc.setCardArchived(leaderCaller, card2.id, { archived: true })

    // Simulate app offline until 11:20 -> Card 1's 11:00 reminder is missed; Card 2 suppressed
    clock = Date.UTC(2027, 1, 1, 11, 20, 0)
    const startupRes = remindersSvc.reconcileOnStartup()
    expect(startupRes.firedCount).toBe(1)
    expect(ownerNotifs).toHaveLength(1)
    expect(ownerNotifs[0]!.cardId).toBe(card1.id)
    expect(ownerNotifs[0]!.missed).toBe(true)
    expect(ownerNotifs[0]!.offsetMinutes).toBe(60)
    expect(enqueuedBots).toEqual(['worker-a', 'worker-b'])

    // Exact-once delivery check: re-running reconciliation delivers ZERO duplicates
    const secondRun = remindersSvc.reconcileOnStartup()
    expect(secondRun.firedCount).toBe(0)
    expect(ownerNotifs).toHaveLength(1)
    const deliveries = db.teamCards.listCardReminderDeliveries('leader', card1.id)
    expect(deliveries).toHaveLength(3) // worker-a, worker-b, owner

    // Check resolved #245 label snapshot inside outbox reminder payload
    const pendingForA = db.teamCards.listPendingNotificationsForRecipient('worker-a')
    expect(pendingForA).toHaveLength(1)
    expect(pendingForA[0]!.teamEventSeq).toBeNull()
    expect(pendingForA[0]!.eventType).toBe('card.reminder')
    expect(pendingForA[0]!.reasons).toEqual(['reminder'])
    expect(pendingForA[0]!.payload.card.labels).toEqual([
      { id: labelUrgent.id, name: 'Urgent', color: 'red' },
    ])
    expect(pendingForA[0]!.payload.change.reminder?.missed).toBe(true)

    // Verify SQL/JS null-last ordering when an event-backed notification is inserted AFTER a reminder (team_event_seq = NULL)!
    cardsSvc.updateCard(leaderCaller, card1.id, { title: 'Release cut v2' })
    const orderedPendingForA = db.teamCards.listPendingNotificationsForRecipient('worker-a')
    expect(orderedPendingForA).toHaveLength(2)
    // Event-backed notification (non-null team_event_seq) MUST come before reminder (team_event_seq = NULL)!
    expect(orderedPendingForA[0]!.teamEventSeq).not.toBeNull()
    expect(orderedPendingForA[1]!.teamEventSeq).toBeNull()
    const teamNotifs = db.teamCards.listNotificationsForTeam('leader', { recipientBotId: 'worker-a' })
    expect(teamNotifs[0]!.teamEventSeq).not.toBeNull()
    expect(teamNotifs[1]!.teamEventSeq).toBeNull()

    // Restore Card 2 at 11:25 -> 11:00 elapsed while archived is NEVER replayed; only future 11:50 is armed!
    clock = Date.UTC(2027, 1, 1, 11, 25, 0)
    const restoredCard2 = cardsSvc.setCardArchived(leaderCaller, card2.id, { archived: false })
    expect(restoredCard2.nextReminderAt).toBe(Date.UTC(2027, 1, 1, 11, 50, 0))
    expect(remindersSvc.reconcileNow().firedCount).toBe(0)

    // Profile timezone shift updates formatted reminders cleanly
    activeTz = 'Pacific/Auckland'
    clock = Date.UTC(2027, 1, 1, 11, 50, 0)
    remindersSvc.onTimezoneChanged('Pacific/Auckland')
    const card2OwnerNotif = ownerNotifs.find((n) => n.cardId === card2.id)
    expect(card2OwnerNotif).toBeDefined()
    expect(card2OwnerNotif?.missed).toBe(false)
    expect(card2OwnerNotif?.timezone).toBe('Pacific/Auckland')
    expect(card2OwnerNotif?.dueFormatted).toContain('Pacific/Auckland')

    // Archived board suppresses reminders
    const board2 = cardsSvc.createBoard(leaderCaller, { name: 'Board 2' })
    const b2Card = cardsSvc.createCard(leaderCaller, {
      boardId: board2.board.id,
      columnId: board2.columns[0]!.id,
      title: 'Board archived card',
      dueAt: Date.UTC(2027, 1, 1, 13, 0, 0),
      reminders: [10],
    })
    expect(b2Card.nextReminderAt).toBe(Date.UTC(2027, 1, 1, 12, 50, 0))
    cardsSvc.setBoardArchived(leaderCaller, board2.board.id, { archived: true })
    expect(cardsSvc.getCard(leaderCaller, b2Card.id).nextReminderAt).toBeNull()
    clock = Date.UTC(2027, 1, 1, 12, 55, 0)
    expect(remindersSvc.reconcileNow().firedCount).toBe(0)
  })

  it('delivers durable reminder wakes through bot.inbox with mention > reminder > watch coalescing, zero budget charge, idle anchor preservation, AI inspector prefix precedence, and metrics', async () => {
    const dir = await makeTempDir()
    const opengitDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    const queues = createQueuesService({ sharedDb: opengitDb })
    const eventBus = createEventBus()
    const { backend, sentPrompts } = createFakeAiBackend()
    let clock = Date.UTC(2027, 2, 1, 10, 0, 0)
    const ownerReminders: TeamCardOwnerReminderNotification[] = []
    const pushDispatched: TeamCardOwnerReminderNotification[] = []

    const botsApi = createBotsApi({
      backend,
      dataDir: () => dir,
      queues,
      eventBus,
      now: () => clock,
      initialUserContext: { name: 'Owner', timezone: 'UTC', aboutMe: '' },
      initialNotificationCategories: { ...DEFAULT_NOTIFICATION_CATEGORY_SETTINGS, cardReminders: true },
      onTeamCardReminderOwnerNotification: (n) => ownerReminders.push(n),
      dispatchTeamCardReminderPush: async (n) => {
        pushDispatched.push(n)
        return { attempted: 1, delivered: 1, failed: 0, removed: 0 }
      },
    })
    closeables.push(async () => {
      await botsApi.shutdown()
      queues.shutdown()
      opengitDb.close()
    })

    await botsApi.ready
    const leader = await botsApi.api.create({
      name: 'Team Leader',
      about: 'Leads the team',
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
    })
    const worker = await botsApi.api.create({
      name: 'Card Worker',
      about: 'Works on cards',
      parentBotId: leader.id,
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
    })

    const store = botsApi.getDb()!
    const initialAnchor = clock - 30 * 60_000
    store.updateBot(worker.id, { idleCompactionAnchorAt: initialAnchor, updatedAt: clock })

    const board = await botsApi.api.createTeamBoard(leader.id, { name: 'Sprint' })
    const labelP1 = await botsApi.api.createTeamLabel(leader.id, board.board.id, {
      name: 'P1',
      color: 'orange',
    })
    const card = await botsApi.api.createTeamCard(leader.id, {
      boardId: board.board.id,
      columnId: board.columns[0]!.id,
      title: 'Fix routine background job',
      labelIds: [labelP1.id],
      assigneeBotIds: [worker.id],
      dueAt: clock + 30 * 60_000,
      reminders: [10], // fires at clock + 20m
    })

    // Fire reminder at clock + 20m
    const teamSeqBefore = store.getTeamLatestSeq(leader.id)
    clock += 20 * 60_000
    const fireRes = botsApi.reconcileTeamCardReminders({ startup: false })
    expect(fireRes.firedCount).toBe(1)
    expect(ownerReminders).toHaveLength(1)
    expect(pushDispatched).toHaveLength(1)

    await botsApi.reconcileTeamCardNotifications()
    await vi.waitFor(() => {
      expect(sentPrompts.some((p) => p.botId === worker.id)).toBe(true)
    })

    const wakePrompt = sentPrompts.find((p) => p.botId === worker.id)!.text
    expect(wakePrompt).toContain('Scheduled card reminder')
    expect(wakePrompt).toContain('Fix routine background job')
    expect(wakePrompt).toContain('P1 (orange)')
    expect(wakePrompt.length).toBeLessThanOrEqual(MAX_TEAM_CARD_WAKE_CHARS)

    // Zero bot_team_events rows emitted by reminder firing or wake delivery
    expect(store.getTeamLatestSeq(leader.id)).toBe(teamSeqBefore)

    // Wait for worker turn to settle, then verify metrics turn recorded `team_card_reminder`
    await vi.waitFor(async () => {
      const { bots } = await botsApi.api.list()
      const w = bots.find((b) => b.id === worker.id)
      return Boolean(w && !w.busy)
    })
    const rawMetrics = openSqliteConnection(path.join(dir, 'bots.sqlite'))
    try {
      const turnRows = rawMetrics
        .prepare('SELECT cause_kind, trigger_kind FROM bot_turns WHERE bot_id = ? ORDER BY started_at DESC')
        .all(worker.id) as Array<{ cause_kind: string; trigger_kind: string }>
      expect(
        turnRows.some(
          (r) => r.cause_kind === 'team_card_reminder' && r.trigger_kind === 'team_card_reminder',
        ),
      ).toBe(true)
    } finally {
      rawMetrics.close()
    }

    // Deleted bot & no-model bot reminder outbox rows are cleanly dropped without stalling other bots
    const noModelBot = await botsApi.api.create({
      name: 'No Model Bot',
      about: 'Has no model',
      parentBotId: leader.id,
    })
    store.updateBot(noModelBot.id, { model: null, updatedAt: clock })
    const deletedBot = await botsApi.api.create({
      name: 'Ephemeral Bot',
      about: 'Deleted before delivery',
      parentBotId: leader.id,
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
    })
    const dropCard = await botsApi.api.createTeamCard(leader.id, {
      boardId: board.board.id,
      columnId: board.columns[0]!.id,
      title: 'Clean drop reminder card',
      assigneeBotIds: [noModelBot.id, deletedBot.id],
      dueAt: clock + 20 * 60_000,
      reminders: [5],
    })
    clock += 15 * 60_000
    expect(botsApi.reconcileTeamCardReminders({ startup: false }).firedCount).toBe(1)
    // Delete deletedBot before outbox drain
    await botsApi.api.delete(deletedBot.id)
    await botsApi.reconcileTeamCardNotifications()
    expect(store.teamCards.listPendingNotificationsForRecipient(noModelBot.id, 10)).toHaveLength(0)
    expect(store.teamCards.listPendingNotificationsForRecipient(deletedBot.id, 10)).toHaveLength(0)
    expect(dropCard.id).toMatch(/^crd-/)

    // Idle compaction anchor NOT reset by reminder wake
    expect(store.getBot(worker.id)?.idleCompactionAnchorAt).toBe(initialAnchor)
    expect(
      resetsIdleCompactionAnchor({ kind: 'system', source: TEAM_CARD_REMINDER_ORIGIN_SOURCE }),
    ).toBe(false)

    // Verify 3-tier salience precedence: team-card-mention > team-card-reminder > team-card-watch
    expect(getHighestCardNotificationReason([{ reasons: ['watch'] }])).toBe('watch')
    expect(getHighestCardNotificationReason([{ reasons: ['watch'] }, { reasons: ['reminder'] }])).toBe('reminder')
    expect(
      getHighestCardNotificationReason([
        { reasons: ['watch'] },
        { reasons: ['reminder'] },
        { reasons: ['mention'] },
      ]),
    ).toBe('mention')

    expect(resolveTeamCardWakeMeta([{ reasons: ['reminder'] }])).toEqual({
      highestReason: 'reminder',
      inboxKind: 'team-card-reminder',
      originSource: TEAM_CARD_REMINDER_ORIGIN_SOURCE,
      causeKind: 'team_card_reminder',
      triggerKind: 'team_card_reminder',
    })
    expect(resolveTeamCardWakeMeta([{ reasons: ['watch'] }, { reasons: ['reminder'] }]).inboxKind).toBe(
      'team-card-reminder',
    )
    expect(
      resolveTeamCardWakeMeta([{ reasons: ['reminder'] }, { reasons: ['mention'] }]).inboxKind,
    ).toBe('team-card-mention')

    // Inbox helpers & dedicated active-turn guidance
    const remOrigin: MessageOrigin = {
      kind: 'system',
      source: TEAM_CARD_REMINDER_ORIGIN_SOURCE,
      label: 'Card reminder: Fix routine background job',
    }
    expect(inboxPromptKindFromOrigin(remOrigin)).toBe('team-card-reminder')
    expect(formatQueuedOriginLabel(remOrigin)).toBe('Card reminder: Fix routine background job')
    expect(classifyBotCompletionCategory(remOrigin, false)).toBe('automated-completion')
    const sampleInboxItem: BotInboxItem = {
      version: BOT_INBOX_PAYLOAD_VERSION,
      botId: worker.id,
      kind: 'team-card-reminder',
      text: 'Reminder text',
      origin: remOrigin,
      createdAt: clock,
    }
    expect(isBotInboxItem(sampleInboxItem)).toBe(true)

    const turnGuidance = renderBotTurnInstructions({
      activeSystemOrigin: { source: TEAM_CARD_REMINDER_ORIGIN_SOURCE },
    })
    expect(turnGuidance).toContain('team card due reminder (informational)')
    expect(turnGuidance).toContain('NO `respond_to_team_message` obligation')

    // Metrics cause/trigger kinds & labels
    expect(BOT_TURN_CAUSE_KINDS).toContain('team_card_reminder')
    expect(BOT_ROOT_TRIGGER_KINDS).toContain('team_card_reminder')
    expect(formatCauseKindLabel('team_card_reminder')).toBe('Team card reminder')
    expect(formatTriggerKindLabel('team_card_reminder')).toBe('Team card reminder')

    // AI Request Inspector prefix-anchored origin precedence:
    // Even though the card title contains "routine" and "background job", prefix "Card reminder" wins!
    const parsedInspector = parseExchangeForInspector({
      id: 'ex-rem-1',
      botId: worker.id,
      botName: worker.name,
      sessionId: null,
      source: 'chat',
      provider: 'standin',
      model: 'stand-in',
      api: 'openai-completions',
      reasoningLevel: null,
      status: 'ok',
      createdAt: clock,
      completedAt: clock + 50,
      durationMs: 50,
      httpStatuses: [],
      error: null,
      messageCount: 1,
      toolCount: 0,
      requestChars: 100,
      responseChars: 50,
      requestEstTokens: 25,
      responseEstTokens: 12,
      canonicalContext: {
        systemPrompt: 'sys',
        messages: [
          {
            role: 'user',
            content: `[System message (Card reminder: Fix routine background job):]\n${wakePrompt}`,
          },
        ],
      },
      providerPayload: null,
      response: { text: 'Checked', stopReason: 'stop' },
    })
    expect(parsedInspector.trigger.originKind).toBe('team-card-reminder')
    expect(parsedInspector.trigger.label).toBe('Card reminder wake')

    // Coalescing mixed items retains per-item reasons & bounded ≤ 12,000 chars with pointer
    const baseItem: BotTeamCardWakeItem = {
      sourceKey: 'evt:5',
      teamId: leader.id,
      boardId: board.board.id,
      boardName: 'Sprint',
      columnId: board.columns[0]!.id,
      columnName: 'To do',
      cardId: card.id,
      cardTitle: 'Fix routine background job',
      teamEventSeq: 5,
      eventType: 'card.updated',
      reasons: ['watch'],
      at: clock,
      actor: { kind: 'user', botId: null, displayName: 'Owner', mention: null, deleted: false },
      card: {
        cardId: card.id,
        title: 'Fix routine background job',
        boardId: board.board.id,
        boardName: 'Sprint',
        columnId: board.columns[0]!.id,
        columnName: 'To do',
        labels: [{ id: labelP1.id, name: 'P1', color: 'orange' }],
        assignees: [],
        archived: false,
        version: 2,
      },
      change: { summary: 'Updated description' },
    }
    const remItem: BotTeamCardWakeItem = {
      ...baseItem,
      sourceKey: `rem:${card.id}:${clock + 10 * 60_000}:10`,
      teamEventSeq: null,
      eventType: 'card.reminder',
      reasons: ['reminder'],
      change: {
        summary: 'Reminder (10 minutes before)',
        reminder: {
          occurrenceDueAt: clock + 10 * 60_000,
          offsetMinutes: 10,
          fireAt: clock,
          missed: false,
          dueFormatted: '01 Mar 2027, 10:30 (UTC)',
          timezone: 'UTC',
          recurrence: null,
        },
      },
    }
    expect(formatTeamCardWakeOriginLabel([baseItem, remItem])).toContain('Card reminder:')
    const mixedMsg = formatTeamCardWakeMessage([remItem, baseItem])
    expect(mixedMsg).toContain('reason: watch')
    expect(mixedMsg).toContain('reason: reminder')
    expect(mixedMsg.indexOf('evt:5')).toBeLessThan(mixedMsg.indexOf('rem:'))
  })

  it('governs owner Notification Bell, OS notification, Web Push payload/SW, and CSRF-protected Remote Web /api/push/preferences by cardReminders', async () => {
    // 1. NotificationCategorySettings.cardReminders defaults to true and gates botNotifications
    expect(DEFAULT_NOTIFICATION_CATEGORY_SETTINGS.cardReminders).toBe(true)
    expect(defaultNotificationCategoryForKind('team-card-reminder')).toBe('team-card-reminder')
    expect(isNotificationCategoryEnabled('team-card-reminder', { cardReminders: true })).toBe(true)
    expect(isNotificationCategoryEnabled('team-card-reminder', { cardReminders: false })).toBe(false)
    expect(normalizeNotificationCategorySettings({}).cardReminders).toBe(true)

    let categories: NotificationCategorySettings = { ...DEFAULT_NOTIFICATION_CATEGORY_SETTINGS }
    const bellItems: AppNotification[] = []
    const osNotifs: Array<{ title: string; body: string }> = []
    const notifSvc = createBotNotificationService({
      getBotsPresence: () => ({
        open: false,
        focused: false,
        activeBotId: null,
        subView: null,
        skillLibraryOpen: false,
      }),
      resolveBotName: () => 'Team Leader',
      isSystemNotificationsEnabled: async () => true,
      getNotificationCategories: () => categories,
      showSystemNotification: async (input) => {
        osNotifs.push({ title: input.title, body: input.body })
      },
      deliverToPrimaryBell: (n) => {
        bellItems.push(n)
        return true
      },
    })

    const samplePayload: TeamCardOwnerReminderNotification = {
      notificationId: 'card-rem:crd-1:1798761600000:10',
      teamId: 'leader-1',
      teamName: 'Core Team',
      boardId: 'brd-1',
      boardName: 'Roadmap',
      columnId: 'col-1',
      columnName: 'Doing',
      cardId: 'crd-1',
      cardTitle: 'Ship v2',
      occurrenceDueAt: 1798761600000,
      offsetMinutes: 10,
      fireAt: 1798761000000,
      firedAt: 1798761000000,
      missed: false,
      dueFormatted: '01 Jan 2027, 00:00 (UTC)',
      timezone: 'UTC',
      recurrence: null,
    }

    notifSvc.handleTeamCardReminder(samplePayload)
    await new Promise((r) => setTimeout(r, 20))
    expect(bellItems).toHaveLength(1)
    expect(bellItems[0]!.id).toBe(samplePayload.notificationId)
    expect(bellItems[0]!.kind).toBe('team-card-reminder')
    expect(bellItems[0]!.category).toBe('team-card-reminder')
    expect(bellItems[0]!.source).toEqual({
      kind: 'team-card',
      teamId: 'leader-1',
      boardId: 'brd-1',
      cardId: 'crd-1',
    })
    expect(osNotifs).toHaveLength(1)

    // Muted when cardReminders is false
    categories = { ...categories, cardReminders: false }
    notifSvc.handleTeamCardReminder({ ...samplePayload, notificationId: 'card-rem:crd-1:2' })
    await new Promise((r) => setTimeout(r, 20))
    expect(bellItems).toHaveLength(1)
    expect(osNotifs).toHaveLength(1)

    // 2. Web Push payload & Service Worker parsing/display
    const pushPayload = buildTeamCardReminderPushPayload({ ...samplePayload, missed: true })
    expect(pushPayload.type).toBe('team_card_reminder')
    expect(pushPayload.title).toContain('Missed reminder')
    expect(pushPayload.url).toBe(`/notifications/${encodeURIComponent(samplePayload.notificationId)}`)
    expect(pushPayload.cardId).toBe('crd-1')

    const parsedSw = parsePushEventPayload(JSON.stringify(pushPayload), 'https://remote.example')
    expect(parsedSw.type).toBe('team_card_reminder')
    expect(parsedSw.url).toBe(`/notifications/${encodeURIComponent(samplePayload.notificationId)}`)
    expect(parsedSw.cardId).toBe('crd-1')

    const shownNotifications: Array<{ title: string; options?: Record<string, unknown> }> = []
    const swResult = await handlePushNotification(
      {
        location: { origin: 'https://remote.example' },
        registration: {
          async showNotification(title, options) {
            shownNotifications.push({ title, options })
          },
        },
        clients: {
          async matchAll() {
            return []
          },
          async openWindow() {},
        },
      },
      JSON.stringify(pushPayload),
    )
    expect(swResult.shown).toBe(true)
    expect(shownNotifications).toHaveLength(1)

    // 3. Authenticated CSRF-protected Remote Web /api/push/preferences synced live
    const dir = await makeTempDir('opengit-rw-card-rem-')
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    const webPush = createWebPushService({
      dataDir: () => dir,
      sharedDb,
    })
    const { backend } = createFakeAiBackend()
    const bots = createBotsApi({ backend, dataDir: () => dir })
    await bots.ready

    let storedCategories: NotificationCategorySettings = { ...DEFAULT_NOTIFICATION_CATEGORY_SETTINGS }
    const rw = createRemoteWebServer({
      dataDir: () => dir,
      bots: bots.api,
      webPush,
      allowEphemeralPort: true,
      initialSettings: { enabled: true, port: 0 },
      getNotificationCategories: () => storedCategories,
      updateNotificationCategories: async (patch) => {
        storedCategories = normalizeNotificationCategorySettings(patch, storedCategories)
        return storedCategories
      },
    })
    closeables.push(async () => {
      await rw.close()
      await bots.shutdown()
      sharedDb.close()
    })

    const { apiKey } = await rw.api.generateApiKey()
    const status = await rw.start()
    const baseUrl = status.url!

    // Unauthenticated request rejected with 401
    const unauth = await fetch(`${baseUrl}/api/push/preferences`)
    expect(unauth.status).toBe(401)

    // Login
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ apiKey }),
    })
    expect(loginRes.status).toBe(200)
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!

    // GET /api/push/preferences
    const getPref = await fetch(`${baseUrl}/api/push/preferences`, {
      headers: { Cookie: cookie },
    })
    expect(getPref.status).toBe(200)
    expect(await getPref.json()).toEqual({ cardReminders: true })

    // Cross-origin CSRF attempt rejected (403)
    const csrfBad = await fetch(`${baseUrl}/api/push/preferences`, {
      method: 'PATCH',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ cardReminders: false }),
    })
    expect(csrfBad.status).toBe(403)
    expect(storedCategories.cardReminders).toBe(true)

    // Valid same-origin PATCH updates profile preference live
    const patchOk = await fetch(`${baseUrl}/api/push/preferences`, {
      method: 'PATCH',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        Origin: baseUrl,
      },
      body: JSON.stringify({ cardReminders: false }),
    })
    expect(patchOk.status).toBe(200)
    expect(await patchOk.json()).toEqual({ cardReminders: false })
    expect(storedCategories.cardReminders).toBe(false)

    // Invalid body rejected with 400
    const patchBad = await fetch(`${baseUrl}/api/push/preferences`, {
      method: 'PATCH',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        Origin: baseUrl,
      },
      body: JSON.stringify({ cardReminders: 'no' }),
    })
    expect(patchBad.status).toBe(400)
  })

  it('registers 22 Team Cards bot tools with scheduling validation, preserves edit drafts across live refreshes, and migrates v42->v43 cleanly', async () => {
    expect(BOT_TEAM_CARD_TOOL_NAMES).toHaveLength(22)

    const dir = await makeTempDir('opengit-mig-v43-')
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a real v42 database with an existing card
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'bots',
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 42),
    })
    const ts = Date.UTC(2027, 0, 1, 0, 0, 0)
    raw
      .prepare(
        `INSERT INTO bots (id, name, created_at, updated_at, about, settings)
         VALUES ('leader', 'Leader', ?, ?, '', '{}')`,
      )
      .run(ts, ts)
    raw
      .prepare(
        `INSERT INTO bot_team_boards (id, team_id, name, description, color, archived, version, created_at, updated_at, archived_at)
         VALUES ('brd-1', 'leader', 'Legacy Board', '', NULL, 0, 1, ?, ?, NULL)`,
      )
      .run(ts, ts)
    raw
      .prepare(
        `INSERT INTO bot_team_board_columns (id, team_id, board_id, name, rank, color, archived, version, created_at, updated_at, archived_at)
         VALUES ('col-1', 'leader', 'brd-1', 'To do', 1024, NULL, 0, 1, ?, ?, NULL)`,
      )
      .run(ts, ts)
    raw
      .prepare(
        `INSERT INTO bot_team_cards (id, team_id, board_id, column_id, rank, title, description, archived, version, created_at, updated_at, archived_at)
         VALUES ('crd-legacy', 'leader', 'brd-1', 'col-1', 1024, 'Legacy Card', 'Old text', 0, 1, ?, ?, NULL)`,
      )
      .run(ts, ts)
    raw.close()

    // Upgrade v42 -> v43 via openBotsDb
    expect(BOTS_SCHEMA_VERSION).toBe(44)
    const upgraded = openBotsDb(dbPath)
    closeables.push(() => upgraded.close())
    expect(upgraded.getSchemaVersion()).toBe(44)
    expect(existsSync(dbPath)).toBe(true)

    const legacyCard = upgraded.teamCards.getCard('leader', 'crd-legacy')
    expect(legacyCard).not.toBeNull()
    expect(legacyCard?.dueAt).toBeNull()
    expect(legacyCard?.dueComplete).toBe(false)
    expect(legacyCard?.recurrence).toBeNull()
    expect(legacyCard?.reminders).toEqual([])

    // Also verify clean v1 -> v43 full migration path
    const v1Dir = await makeTempDir('opengit-mig-v1-v43-')
    const v1Path = path.join(v1Dir, 'bots.sqlite')
    const rawV1 = openSqliteConnection(v1Path)
    configureSqliteConnection(rawV1)
    migrateDatabase(rawV1, {
      name: 'bots',
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 1),
    })
    rawV1.close()
    const fromV1 = openBotsDb(v1Path)
    closeables.push(() => fromV1.close())
    expect(fromV1.getSchemaVersion()).toBe(44)

    // Bot tools create_team_card & update_team_card scheduling via BotToolRegistry
    const service = createBotTeamCardsService({
      getDb: () => upgraded,
      getTimezone: () => 'UTC',
      now: () => Date.UTC(2027, 0, 5, 10, 0, 0),
    })
    const registry = new BotToolRegistry()
    registerTeamCardBotTools(registry, { teamCards: service })
    for (const name of BOT_TEAM_CARD_TOOL_NAMES) {
      expect(registry.get(name)?.kind).toBe('custom')
    }
    const createTool = registry.get('create_team_card')
    const updateTool = registry.get('update_team_card')
    expect(createTool?.kind).toBe('custom')
    expect(updateTool?.kind).toBe('custom')
    if (createTool?.kind !== 'custom' || updateTool?.kind !== 'custom') {
      throw new Error('Expected custom team card tools')
    }
    expect(createTool.tool.workflowEligible).toBe(false)
    expect(updateTool.tool.workflowEligible).toBe(false)

    const ctx = {
      actor: { kind: 'bot' as const, botId: 'leader' },
      botId: 'leader',
      profileIdentity: defaultBotProfileIdentity(),
      emit: () => {},
    }
    const createdToolRes = await createTool.tool.handler(ctx, {
      boardId: 'brd-1',
      columnId: 'col-1',
      title: 'Tool scheduled card',
      dueAt: '2027-01-06T12:00:00Z',
      recurrence: { frequency: 'daily', interval: 1 },
      reminders: [30, 0],
    })
    expect(createdToolRes.isError).toBeFalsy()
    expect(createdToolRes.text).toContain('Due: 2027-01-06T12:00:00.000Z')
    expect(createdToolRes.text).toContain('Recurrence: Daily')
    const createdId = (createdToolRes.details as { id: string }).id

    const updatedToolRes = await updateTool.tool.handler(ctx, {
      cardId: createdId,
      dueComplete: true,
    })
    expect(updatedToolRes.isError).toBeFalsy()
    expect(updatedToolRes.text).toContain('Due: 2027-01-07T12:00:00.000Z')

    // Reject unknown parameters (additionalProperties: false)
    const badParamRes = await updateTool.tool.handler(ctx, {
      cardId: createdId,
      unknownField: 123,
    })
    expect(badParamRes.isError).toBe(true)

    // Verify AGENTS.md word-cap non-regression (Pi <= 275, CLI <= 295)
    const piAgentsMd = renderBotAgentsMd({
      id: 'leader',
      name: 'Leader',
      about: 'Leads team',
      createdAt: ts,
      backend: 'pi',
      parentBotId: null,
      instructions: '',
    })
    const cliAgentsMd = renderBotAgentsMd({
      id: 'leader-cli',
      name: 'Leader',
      about: 'Leads team',
      createdAt: ts,
      backend: 'cli-agent',
      cliHarnessId: 'codex',
      parentBotId: null,
      instructions: '',
    })
    const countWords = (md: string) => {
      const start = md.indexOf('## Conversation history and rules')
      expect(start).toBeGreaterThan(-1)
      return md.slice(start).trim().split(/\s+/).filter(Boolean).length
    }
    expect(countWords(piAgentsMd)).toBeLessThanOrEqual(275)
    expect(countWords(cliAgentsMd)).toBeLessThanOrEqual(295)

    // CardDetailEditDraft preserves scheduling edits across live refreshes
    const cardDetail = service.getCard({ kind: 'bot', callerBotId: 'leader' }, createdId)
    const draft = cardDetailToEditDraft(cardDetail, 'UTC')
    expect(draft.dueLocalInput).toBe('2027-01-07T12:00')
    expect(draft.recurrenceFrequency).toBe('daily')
    expect(draft.reminders).toEqual([0, 30])

    const modifiedDraft = {
      ...draft,
      dueLocalInput: '2027-01-10T15:45',
      recurrenceInterval: '3',
      reminders: [15],
    }
    const remoteUpdated = service.updateCard(
      { kind: 'bot', callerBotId: 'leader' },
      createdId,
      { title: 'Renamed remotely' },
    )
    const reconciled = reconcileCardDetailRefresh({
      incoming: remoteUpdated,
      editing: true,
      currentDraft: modifiedDraft,
      editBaseVersion: cardDetail.version,
      timezone: 'UTC',
    })
    expect(reconciled.remoteChangedWhileEditing).toBe(true)
    expect(reconciled.draft.dueLocalInput).toBe('2027-01-10T15:45')
    expect(reconciled.draft.recurrenceInterval).toBe('3')
    expect(reconciled.draft.reminders).toEqual([15])

    // Degraded DB guard
    const degradedSvc = createBotTeamCardsService({
      getDb: () => null,
      getTimezone: () => 'UTC',
    })
    expect(() =>
      degradedSvc.createCard(
        { kind: 'user', teamId: 'leader' },
        {
          boardId: 'brd-1',
          columnId: 'col-1',
          title: 'Blocked',
          dueAt: '2027-01-06T12:00:00Z',
        },
      ),
    ).toThrow(BotTeamCardError)
  })
})
