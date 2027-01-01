import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearActivity, activityLog } from '../src/main/activity'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb, type BotsDb } from '../src/main/botsDb'
import {
  buildRoutineTriggerPayload,
  createRoutineService,
  resolveEffectiveRoutineNextRunAt,
  ROUTINE_FIRE_JOB_KIND,
  routineSchedulerKey,
  type RoutineService,
  type RoutineTriggerDispatchInput,
} from '../src/main/botRoutines'
import { migrateDatabase } from '../src/main/db/migrator'
import { openOpengitDb } from '../src/main/db/opengitDb'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { createJobsService, type JobsService } from '../src/main/jobs'
import type { QueueTimerHandle, QueueTimers } from '../src/main/queueCore'
import {
  computeNextCronOccurrence,
  parseOneOffSchedule,
  previewCronOccurrences,
  validateCronExpression,
  validateRoutineSchedule,
} from '../src/main/routineSchedule'
import { BotToolRegistry, defaultBotProfileIdentity } from '../src/main/botToolRegistry'
import type { AgentChatEvent, AgentTranscript, AgentTranscriptItem, MessageOrigin } from '../src/shared/agentChat'
import {
  isRoutineTriggerItem,
  toolInput,
  toolSummary,
  visibleBotTranscriptItems,
} from '../src/shared/agentChat'
import { formatOriginPrompt, parseMessageOrigin } from '../src/shared/bots'
import { BotCompletionTracker } from '../src/shared/notifications'
import {
  sanitizeChatEventForWeb,
  sanitizeMessageOriginForWeb,
  sanitizeTranscriptForWeb,
} from '../src/shared/remoteWeb'
import {
  deriveRoutineStatus,
  formatCronScheduleHuman,
  formatRoutineSchedule,
  MAX_ROUTINES_PER_BOT,
  ROUTINE_MAX_ATTEMPTS,
  ROUTINE_RETRY_BACKOFF_MS,
  sortBotRoutines,
  type BotRoutine,
  type BotRoutineFailureNotification,
  type BotRoutinesChangedPayload,
  type RoutineScheduleKind,
} from '../src/shared/routines'
import type { AiBackend, AgentChatSessionHandle } from '../src/main/aiBackend'

function createFakeClock(initialMs: number) {
  let currentMs = initialMs
  let nextId = 1
  const scheduled = new Map<number, { at: number; fn: () => void }>()
  const timers: QueueTimers = {
    setTimeout(fn, delayMs) {
      const id = nextId++
      scheduled.set(id, { at: currentMs + Math.max(0, delayMs), fn })
      return id as unknown as QueueTimerHandle
    },
    clearTimeout(handle) {
      scheduled.delete(Number(handle))
    },
    queueMicrotask(fn) {
      queueMicrotask(fn)
    },
  }
  return {
    timers,
    now: () => currentMs,
    setNow(ms: number) {
      currentMs = ms
    },
    advanceBy(ms: number) {
      currentMs += ms
      const due = [...scheduled.entries()]
        .filter(([, entry]) => entry.at <= currentMs)
        .sort((a, b) => a[1].at - b[1].at)
      for (const [id, entry] of due) {
        scheduled.delete(id)
        entry.fn()
      }
    },
  }
}

function makeTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'opengit-routines-unit-'))
}

function seedBot(db: BotsDb, id = 'bot-aaa0001111', name = 'Alpha'): void {
  const now = 1_700_000_000_000
  db.insertBot({
    id,
    name,
    parentBotId: null,
    groupId: null,
    createdAt: now,
    updatedAt: now,
    about: 'Test bot',
    model: { provider: 'openai', id: 'gpt-4o' },
    reasoningEffort: null,
    settings: { showThinkingAndTools: false },
    mcpServers: [],
    piSessionFile: null,
    greeted: true,
    lastMessage: null,
    lastMessageAt: null,
    unread: 0,
    pinned: false,
    avatarKind: 'emoji',
    avatarColor: 'blue',
    avatarEmoji: '🤖',
    avatarImageVersion: null,
  })
}

describe('bots.sqlite v20 migration & schema constraints', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('migrates v19 database to v20 with constraints, indexes, unique occurrence key, cascade deletes, and run retention pruning', () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a v19 database first
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'bots',
      filePath: dbPath,
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 19),
      maxKnownVersion: 19,
    })
    raw.exec(`
      INSERT INTO bots (id, name, created_at, updated_at, about, settings, greeted, unread, pinned, avatar_kind, avatar_color, avatar_emoji)
      VALUES ('bot-1111111111', 'Migrated', 1000, 1000, 'About', '{}', 1, 0, 0, 'emoji', 'blue', '🤖');
    `)
    raw.close()

    // Reopen through openBotsDb -> upgrades to v20
    const db = openBotsDb(dbPath)
    try {
      expect(BOTS_SCHEMA_VERSION).toBe(39)
      expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
      expect(db.getBot('bot-1111111111')?.name).toBe('Migrated')

      // Create routine & run
      const routine = db.createRoutine({
        id: 'rtn-1',
        botId: 'bot-1111111111',
        name: 'Morning check',
        instructions: 'Check status',
        scheduleKind: 'cron',
        runAt: null,
        cronExpression: '0 9 * * *',
        enabled: true,
        nextRunAt: 2000,
        createdAt: 1000,
        updatedAt: 1000,
      })
      expect(routine.scheduleRevision).toBe(0)

      const run1 = db.createRoutineRun({
        id: 'run-1',
        routineId: 'rtn-1',
        scheduledFor: 2000,
        attempt: 1,
        maxAttempts: 3,
        status: 'running',
        triggerKind: 'scheduled',
        startedAt: 2000,
      })
      expect(run1.status).toBe('running')

      // Unique (routine_id, scheduled_for, attempt) constraint
      expect(() =>
        db.createRoutineRun({
          id: 'run-dup',
          routineId: 'rtn-1',
          scheduledFor: 2000,
          attempt: 1,
          maxAttempts: 3,
          status: 'running',
          triggerKind: 'scheduled',
          startedAt: 2001,
        }),
      ).toThrow()

      // Retention pruning: insert 105 finished runs + 1 old run + 1 running run
      const nowMs = 1_800_000_000_000
      db.updateRoutineRun('run-1', { status: 'succeeded', finishedAt: nowMs - 40 * 24 * 60 * 60 * 1000 })
      for (let i = 0; i < 105; i++) {
        db.createRoutineRun({
          id: `run-hist-${i}`,
          routineId: 'rtn-1',
          scheduledFor: nowMs - (105 - i) * 60_000,
          attempt: 1,
          maxAttempts: 3,
          status: 'succeeded',
          triggerKind: 'scheduled',
          startedAt: nowMs - (105 - i) * 60_000,
          finishedAt: nowMs - (105 - i) * 60_000 + 500,
        })
      }
      db.createRoutineRun({
        id: 'run-live',
        routineId: 'rtn-1',
        scheduledFor: nowMs,
        attempt: 1,
        maxAttempts: 3,
        status: 'running',
        triggerKind: 'scheduled',
        startedAt: nowMs,
      })

      const pruned = db.pruneRoutineRuns('rtn-1', { now: nowMs, maxPerRoutine: 100 })
      expect(pruned).toBe(6) // 1 older than 30d + 5 excess over 100
      const remaining = db.listRoutineRuns('rtn-1', 200)
      expect(remaining.length).toBe(101) // 100 finished + 1 running
      expect(remaining.some((r) => r.id === 'run-live')).toBe(true)

      // Cascade delete on routine delete
      db.deleteRoutine('rtn-1')
      expect(db.listRoutineRuns('rtn-1')).toEqual([])

      // Cascade delete on bot delete
      db.createRoutine({
        id: 'rtn-2',
        botId: 'bot-1111111111',
        name: 'Cascade test',
        instructions: 'Ping',
        scheduleKind: 'once',
        runAt: nowMs + 60_000,
        cronExpression: null,
        enabled: true,
        nextRunAt: nowMs + 60_000,
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      db.createRoutineRun({
        id: 'run-cascade',
        routineId: 'rtn-2',
        scheduledFor: nowMs + 60_000,
        attempt: 1,
        maxAttempts: 3,
        status: 'succeeded',
        triggerKind: 'scheduled',
        startedAt: nowMs,
        finishedAt: nowMs,
      })
      db.deleteBot('bot-1111111111')
      expect(db.getRoutine('rtn-2')).toBeNull()
      expect(db.getRoutineRun('run-cascade')).toBeNull()
    } finally {
      db.close()
    }

    // Verify CHECK constraints directly on SQLite
    const rawCheck = openSqliteConnection(dbPath)
    configureSqliteConnection(rawCheck)
    try {
      rawCheck.exec(`
        INSERT INTO bots (id, name, created_at, updated_at, about, settings, greeted, unread, pinned, avatar_kind, avatar_color, avatar_emoji)
        VALUES ('bot-chk', 'Check', 1000, 1000, '', '{}', 1, 0, 0, 'emoji', 'blue', '🤖');
      `)
      expect(() =>
        rawCheck.exec(`
          INSERT INTO bot_routines (id, bot_id, name, instructions, schedule_kind, created_at, updated_at)
          VALUES ('r-bad', 'bot-chk', 'Bad', 'Do', 'interval', 1000, 1000);
        `),
      ).toThrow()
      rawCheck.exec(`
        INSERT INTO bot_routines (id, bot_id, name, instructions, schedule_kind, created_at, updated_at)
        VALUES ('r-ok', 'bot-chk', 'Ok', 'Do', 'once', 1000, 1000);
      `)
      expect(() =>
        rawCheck.exec(`
          INSERT INTO bot_routine_runs (id, routine_id, scheduled_for, status, trigger_kind, started_at)
          VALUES ('run-bad', 'r-ok', 1000, 'bogus', 'scheduled', 1000);
        `),
      ).toThrow()
    } finally {
      rawCheck.close()
    }
  })
})

describe('Schedule math, IANA timezones, DST & human formatting', () => {
  it('parses local one-off timestamps in IANA timezone and ISO timestamps with explicit offsets', () => {
    const now = Date.UTC(2026, 11, 26, 10, 0, 0) // 2026-12-26 10:00Z
    const localLondon = parseOneOffSchedule('2026-12-31T14:00', 'Europe/London', now)
    expect(localLondon.ok).toBe(true)
    if (localLondon.ok) {
      expect(localLondon.epochMs).toBe(Date.UTC(2026, 11, 31, 14, 0, 0))
    }

    const localNy = parseOneOffSchedule('2026-12-31T14:00:30', 'America/New_York', now)
    expect(localNy.ok).toBe(true)
    if (localNy.ok) {
      // Dec is EST (UTC-5) -> 14:00:30 EST == 19:00:30 UTC
      expect(localNy.epochMs).toBe(Date.UTC(2026, 11, 31, 19, 0, 30))
    }

    const withOffset = parseOneOffSchedule('2026-12-31T16:00:00+02:00', 'Europe/London', now)
    expect(withOffset.ok).toBe(true)
    if (withOffset.ok) {
      expect(withOffset.epochMs).toBe(Date.UTC(2026, 11, 31, 14, 0, 0))
    }
  })

  it('rejects past one-off times and spring-forward DST gaps; picks earlier instant on fall-back overlap', () => {
    const pastCheck = parseOneOffSchedule('2026-12-26T09:00', 'UTC', Date.UTC(2026, 11, 26, 10, 0, 0))
    expect(pastCheck.ok).toBe(false)
    if (!pastCheck.ok) {
      expect(pastCheck.error).toContain('in the past')
      expect(pastCheck.error).toContain('UTC')
    }

    // Spring-forward gap in America/New_York: 2026-03-08 02:00 -> 03:00 (02:30 does not exist)
    const dstGap = parseOneOffSchedule('2026-03-08T02:30', 'America/New_York', Date.UTC(2026, 2, 1, 0, 0, 0))
    expect(dstGap.ok).toBe(false)
    if (!dstGap.ok) {
      expect(dstGap.error).toContain('spring-forward')
      expect(dstGap.error).toContain('America/New_York')
    }

    // Fall-back ambiguity in America/New_York: 2026-11-01 01:30 occurs at 05:30Z (EDT) and 06:30Z (EST)
    const dstFallBack = parseOneOffSchedule('2026-11-01T01:30', 'America/New_York', Date.UTC(2026, 9, 1, 0, 0, 0))
    expect(dstFallBack.ok).toBe(true)
    if (dstFallBack.ok) {
      expect(dstFallBack.epochMs).toBe(Date.UTC(2026, 10, 1, 5, 30, 0))
    }
  })

  it('validates 5-field cron expressions and enforces DST skip on spring-forward and single run on fall-back', () => {
    const now = Date.UTC(2026, 2, 8, 5, 0, 0) // 2026-03-08 00:00 EST

    // Reject non-5-field and macros
    expect(validateCronExpression('0 0 9 * * *', 'UTC', now).ok).toBe(false)
    expect(validateCronExpression('@daily', 'UTC', now).ok).toBe(false)
    expect(validateCronExpression('bad cron', 'UTC', now).ok).toBe(false)

    // Spring-forward nonexistent 02:30 in America/New_York on 2026-03-08 MUST BE SKIPPED (next is 2026-03-09 02:30 EDT = 06:30Z)
    const springNext = computeNextCronOccurrence('30 2 * * *', 'America/New_York', now)
    expect(new Date(springNext).toISOString()).toBe('2026-03-09T06:30:00.000Z')

    // Fall-back ambiguous 01:30 in America/New_York on 2026-11-01 runs ONCE (05:30Z EDT, then 2026-11-02 06:30Z EST)
    const fallStart = Date.UTC(2026, 10, 1, 4, 0, 0) // 00:00 EDT
    const fallRuns = previewCronOccurrences('30 1 * * *', 'America/New_York', fallStart, 2)
    expect(fallRuns.map((ms) => new Date(ms).toISOString())).toEqual([
      '2026-11-01T05:30:00.000Z',
      '2026-11-02T06:30:00.000Z',
    ])

    // Hourly across fall-back does NOT run 01:30 twice (05:30Z EDT then skips 06:30Z EST -> 07:30Z = 02:30 EST)
    const hourlyRuns = previewCronOccurrences('30 * * * *', 'America/New_York', Date.UTC(2026, 10, 1, 4, 31, 0), 2)
    expect(hourlyRuns.map((ms) => new Date(ms).toISOString())).toEqual([
      '2026-11-01T05:30:00.000Z',
      '2026-11-01T07:30:00.000Z',
    ])
  })

  it('formats human-readable schedules with explicit timezone labels', () => {
    expect(formatCronScheduleHuman('0 9 * * *', 'Europe/London')).toBe('Every day at 09:00 (Europe/London)')
    expect(formatCronScheduleHuman('0 * * * *', 'America/New_York')).toBe('Every hour (America/New_York)')
    const once = formatRoutineSchedule(
      { scheduleKind: 'once', runAt: Date.UTC(2026, 11, 31, 14, 0, 0), cronExpression: null },
      'Europe/London',
    )
    expect(once).toBe('Once on 31 Dec 2026, 14:00 (Europe/London)')
  })
})

describe('RoutineService scheduler, completion/retry state machine & bot tools', () => {
  let tempDir: string
  let botsDb: BotsDb
  let jobs: JobsService
  let opengitDb: ReturnType<typeof openOpengitDb>
  let clock: ReturnType<typeof createFakeClock>
  let timezone: string
  let deliveries: RoutineTriggerDispatchInput[]
  let queuedRoutineIds: Set<string>
  let deliveryOverride: ((input: RoutineTriggerDispatchInput) => 'dispatched' | 'queued' | 'no_model') | null
  let failures: BotRoutineFailureNotification[]
  let routineEvents: BotRoutinesChangedPayload[]
  let service: RoutineService
  let catalog: BotToolRegistry

  const pumpJobs = async () => {
    for (let i = 0; i < 6; i++) {
      jobs.pump()
      await jobs.waitForIdle()
    }
  }

  beforeEach(() => {
    clearActivity('bot')
    tempDir = makeTempDir()
    clock = createFakeClock(Date.UTC(2026, 11, 26, 10, 0, 0)) // 2026-12-26 10:00Z
    timezone = 'UTC'
    botsDb = openBotsDb(path.join(tempDir, 'bots.sqlite'))
    seedBot(botsDb, 'bot-1', 'Alpha')
    seedBot(botsDb, 'bot-2', 'Beta')
    opengitDb = openOpengitDb(path.join(tempDir, 'opengit.sqlite'))
    const eventBus = createEventBus({ db: opengitDb.rawDb })
    deliveries = []
    queuedRoutineIds = new Set()
    deliveryOverride = null
    failures = []
    routineEvents = []
    eventBus.subscribe('bot.routines', (payload) => {
      routineEvents.push(payload)
    })
    eventBus.subscribe('bot.routineFailure', (payload) => {
      failures.push(payload)
    })

    jobs = createJobsService({
      db: opengitDb.rawDb,
      now: clock.now,
      timers: clock.timers,
      manual: true,
      retryPolicy: { jitterRatio: 0 },
    })

    service = createRoutineService({
      getDb: () => botsDb,
      jobs,
      bots: {
        deliverRoutineTrigger: async (input) => {
          const mode = deliveryOverride?.(input) ?? 'dispatched'
          if (mode === 'no_model') {
            return { status: 'dropped_no_model', reason: 'Bot has no AI model configured.' }
          }
          deliveries.push(input)
          return { status: mode }
        },
        hasQueuedRoutinePrompt: (botId, routineId) => queuedRoutineIds.has(`${botId}:${routineId}`),
        getBotName: (botId) => botsDb.getBot(botId)?.name ?? null,
      },
      getTimezone: () => timezone,
      eventBus,
      now: clock.now,
    })

    catalog = new BotToolRegistry()
    service.registerTools(catalog)
    jobs.start()
  })

  afterEach(() => {
    jobs.shutdown()
    botsDb.close()
    opengitDb.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('upserts/cancels jobs on create/update/disable/enable/delete and validates name, instructions, and max 50 cap', () => {
    const { routine } = service.createRoutine(
      'bot-1',
      {
        name: 'Daily standup',
        instructions: 'Summarize open PRs.',
        schedule: { kind: 'cron', expression: '0 11 * * *' },
      },
      'user',
    )
    expect(routine.nextRunAt).toBe(Date.UTC(2026, 11, 26, 11, 0, 0))
    const job = jobs.getScheduled(routineSchedulerKey(routine.id))
    expect(job?.kind).toBe(ROUTINE_FIRE_JOB_KIND)
    expect(job?.runAt).toBe(Date.UTC(2026, 11, 26, 11, 0, 0))

    // Pause cancels pending job
    const paused = service.setRoutineEnabled('bot-1', routine.id, false, 'user')
    expect(paused.status).toBe('paused')
    expect(paused.nextRunAt).toBeNull()
    expect(jobs.getScheduled(routineSchedulerKey(routine.id))).toBeNull()

    // Re-enable reschedules next future occurrence
    const resumed = service.setRoutineEnabled('bot-1', routine.id, true, 'user')
    expect(resumed.status).toBe('active')
    expect(resumed.nextRunAt).toBe(Date.UTC(2026, 11, 26, 11, 0, 0))
    expect(jobs.getScheduled(routineSchedulerKey(routine.id))?.runAt).toBe(Date.UTC(2026, 11, 26, 11, 0, 0))

    // Update schedule increments scheduleRevision and updates job
    const { routine: updated } = service.updateRoutine(
      'bot-1',
      routine.id,
      { schedule: { kind: 'cron', expression: '30 12 * * *' } },
      'user',
    )
    expect(updated.scheduleRevision).toBe(1)
    expect(updated.nextRunAt).toBe(Date.UTC(2026, 11, 26, 12, 30, 0))
    expect(jobs.getScheduled(routineSchedulerKey(routine.id))?.runAt).toBe(Date.UTC(2026, 11, 26, 12, 30, 0))

    // Delete removes row and cancels job
    service.deleteRoutine('bot-1', routine.id, 'user')
    expect(service.getRoutine('bot-1', routine.id)).toBeNull()
    expect(jobs.getScheduled(routineSchedulerKey(routine.id))).toBeNull()

    // Validation errors
    expect(() =>
      service.createRoutine('bot-1', {
        name: '   ',
        instructions: 'Hi',
        schedule: { kind: 'cron', expression: '0 11 * * *' },
      }),
    ).toThrow(/empty/i)
    expect(() =>
      service.createRoutine('bot-1', {
        name: 'x'.repeat(81),
        instructions: 'Hi',
        schedule: { kind: 'cron', expression: '0 11 * * *' },
      }),
    ).toThrow(/80/)
    expect(() =>
      service.createRoutine('bot-1', {
        name: 'Too long body',
        instructions: 'x'.repeat(20_001),
        schedule: { kind: 'cron', expression: '0 11 * * *' },
      }),
    ).toThrow(/20000|20,000/)

    // Max 50 routines per bot cap
    for (let i = 0; i < MAX_ROUTINES_PER_BOT; i++) {
      service.createRoutine('bot-1', {
        name: `Routine ${i}`,
        instructions: 'Run check',
        schedule: { kind: 'cron', expression: '0 11 * * *' },
      })
    }
    expect(() =>
      service.createRoutine('bot-1', {
        name: 'Routine 51',
        instructions: 'Run check',
        schedule: { kind: 'cron', expression: '0 11 * * *' },
      }),
    ).toThrow(/50/)
  })

  it('fires on schedule, enforces idempotency (no double-fire), skips when already queued, and completes one-off & cron routines', async () => {
    const { routine: onceRoutine } = service.createRoutine('bot-1', {
      name: 'Release reminder',
      instructions: 'Remind team to tag v2.',
      schedule: { kind: 'once', at: '2026-12-26T10:05:00' },
    })

    clock.setNow(Date.UTC(2026, 11, 26, 10, 5, 0))
    await pumpJobs()
    expect(deliveries).toHaveLength(1)
    const trigger = deliveries[0]!
    expect(trigger.origin.source).toBe('routine')
    expect(trigger.origin.routineId).toBe(onceRoutine.id)
    expect(trigger.origin.attempt).toBe(1)
    expect(trigger.origin.maxAttempts).toBe(3)
    expect(trigger.text).toContain(`Routine: Release reminder (id: ${onceRoutine.id})`)
    expect(trigger.text).toContain(`Run: ${trigger.runId} (attempt 1 of 3)`)
    expect(trigger.text).toContain('one-off routine')
    expect(trigger.text).toContain('complete_routine')

    // Re-scheduling the exact same occurrence must NOT double-fire
    jobs.schedule(
      ROUTINE_FIRE_JOB_KIND,
      {
        routineId: onceRoutine.id,
        botId: 'bot-1',
        scheduledFor: Date.UTC(2026, 11, 26, 10, 5, 0),
        attempt: 1,
        triggerKind: 'scheduled',
        scheduleRevision: 0,
      },
      { schedulerKey: routineSchedulerKey(onceRoutine.id), runAt: clock.now() },
    )
    await pumpJobs()
    expect(deliveries).toHaveLength(1)

    // Explicit complete_routine success -> idempotent on repeat, rejects conflict
    const done1 = service.completeRoutine('bot-1', {
      routineId: onceRoutine.id,
      runId: trigger.runId,
      outcome: 'success',
      summary: 'Reminded team.',
    })
    expect(done1.idempotent).toBe(false)
    const done2 = service.completeRoutine('bot-1', {
      routineId: onceRoutine.id,
      runId: trigger.runId,
      outcome: 'success',
      summary: 'Reminded team.',
    })
    expect(done2.idempotent).toBe(true)
    expect(() =>
      service.completeRoutine('bot-1', {
        routineId: onceRoutine.id,
        runId: trigger.runId,
        outcome: 'failed',
        error: 'oops',
      }),
    ).toThrow(/Conflicting completion/)

    // Finalize on turn settle
    service.onRoutineTurnSettled(trigger.runId, { aborted: false, manualAbort: false })
    const afterDone = service.getRoutine('bot-1', onceRoutine.id)!
    expect(afterDone.status).toBe('completed')
    expect(afterDone.completedAt).not.toBeNull()
    expect(afterDone.nextRunAt).toBeNull()
    expect(afterDone.lastRunStatus).toBe('succeeded')
    expect(afterDone.lastRunSummary).toBe('Reminded team.')

    // Cannot toggle on completed one-off without updating schedule
    expect(() => service.setRoutineEnabled('bot-1', onceRoutine.id, true)).toThrow(/completed/i)

    // Re-arming via updateRoutine clears completedAt and schedules new fire
    const { routine: rearmed } = service.updateRoutine('bot-1', onceRoutine.id, {
      schedule: { kind: 'once', at: '2026-12-26T12:00:00' },
    })
    expect(rearmed.status).toBe('active')
    expect(rearmed.completedAt).toBeNull()
    expect(rearmed.nextRunAt).toBe(Date.UTC(2026, 11, 26, 12, 0, 0))

    // Busy-bot overlap: skip newer occurrence when routine already has a queued prompt
    const { routine: cronRoutine } = service.createRoutine('bot-1', {
      name: 'Hourly pulse',
      instructions: 'Pulse check.',
      schedule: { kind: 'cron', expression: '0 * * * *' },
    })
    queuedRoutineIds.add(`bot-1:${cronRoutine.id}`)
    clock.setNow(Date.UTC(2026, 11, 26, 11, 0, 0))
    await pumpJobs()
    const cronRuns = service.listRoutineRuns('bot-1', cronRoutine.id)
    expect(cronRuns[0]?.status).toBe('skipped')
    expect(service.getRoutine('bot-1', cronRoutine.id)?.nextRunAt).toBe(Date.UTC(2026, 11, 26, 12, 0, 0))
  })

  it('retries failures with 1m then 5m backoff (max 3 attempts), includes retry context, notifies once on exhaustion, and keeps cron enabled', async () => {
    const { routine } = service.createRoutine('bot-1', {
      name: 'Flaky sync',
      instructions: 'Sync metrics.',
      schedule: { kind: 'cron', expression: '0 * * * *' },
    })

    // Attempt 1 at 11:00 -> fails due to missing complete_routine (completion_not_reported)
    clock.setNow(Date.UTC(2026, 11, 26, 11, 0, 0))
    await pumpJobs()
    expect(deliveries).toHaveLength(1)
    const run1 = deliveries[0]!
    service.onRoutineTurnSettled(run1.runId, { aborted: false, manualAbort: false })

    expect(failures).toHaveLength(0) // No notification on intermediate attempt 1
    const after1 = service.getRoutine('bot-1', routine.id)!
    expect(after1.status).toBe('retrying')
    expect(after1.pendingRetryAttempt).toBe(2)
    expect(after1.nextRunAt).toBe(Date.UTC(2026, 11, 26, 11, 0, 0) + ROUTINE_RETRY_BACKOFF_MS[0]!)
    expect(after1.lastRunError).toBe('completion_not_reported')

    // Attempt 2 at 11:01 -> explicit failed with error + summary
    clock.setNow(after1.nextRunAt!)
    await pumpJobs()
    expect(deliveries).toHaveLength(2)
    const run2 = deliveries[1]!
    expect(run2.origin.attempt).toBe(2)
    expect(run2.text).toContain('attempt 2 of 3')
    expect(run2.text).toContain('completion_not_reported')
    expect(run2.text).toContain('non-idempotent')
    service.completeRoutine('bot-1', {
      routineId: routine.id,
      runId: run2.runId,
      outcome: 'failed',
      error: 'Upstream 503',
      summary: 'Fetched partial page 1',
    })
    service.onRoutineTurnSettled(run2.runId, { aborted: false, manualAbort: false })

    expect(failures).toHaveLength(0) // Still no notification before final exhaustion
    const after2 = service.getRoutine('bot-1', routine.id)!
    expect(after2.status).toBe('retrying')
    expect(after2.pendingRetryAttempt).toBe(3)
    expect(after2.nextRunAt).toBe(Date.UTC(2026, 11, 26, 11, 1, 0) + ROUTINE_RETRY_BACKOFF_MS[1]!)

    // Attempt 3 at 11:06 -> model error -> retries exhausted!
    clock.setNow(after2.nextRunAt!)
    await pumpJobs()
    expect(deliveries).toHaveLength(3)
    const run3 = deliveries[2]!
    expect(run3.origin.attempt).toBe(3)
    expect(run3.text).toContain('Upstream 503')
    expect(run3.text).toContain('Fetched partial page 1')
    service.onRoutineTurnSettled(run3.runId, { aborted: false, manualAbort: false, turnError: 'Rate limited' })
    await Promise.resolve()

    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({
      botId: 'bot-1',
      routineId: routine.id,
      routineName: 'Flaky sync',
      attempt: 3,
      maxAttempts: ROUTINE_MAX_ATTEMPTS,
    })
    expect(failures[0]!.error).toContain('Rate limited')

    // Recurring routine stays enabled for its next normal cron occurrence (12:00)
    const after3 = service.getRoutine('bot-1', routine.id)!
    expect(after3.enabled).toBe(true)
    expect(after3.status).toBe('active')
    expect(after3.nextRunAt).toBe(Date.UTC(2026, 11, 26, 12, 0, 0))
  })

  it('honors retryable: false, manual user abort (cancelled/no retry), bot mid-turn schedule update, explicit user pause, and run_routine_now isolation', async () => {
    // 1. retryable: false on one-off -> fails immediately without retry, emits notification, stays visible/failed
    const { routine: rNoRetry } = service.createRoutine('bot-1', {
      name: 'Non-retryable once',
      instructions: 'Do once.',
      schedule: { kind: 'once', at: '2026-12-26T10:10:00' },
    })
    clock.setNow(Date.UTC(2026, 11, 26, 10, 10, 0))
    await pumpJobs()
    const d1 = deliveries.at(-1)!
    service.completeRoutine('bot-1', {
      routineId: rNoRetry.id,
      runId: d1.runId,
      outcome: 'failed',
      error: 'Invalid credentials',
      retryable: false,
    })
    service.onRoutineTurnSettled(d1.runId, { aborted: false, manualAbort: false })
    await Promise.resolve()
    expect(failures).toHaveLength(1)
    const failedOnce = service.getRoutine('bot-1', rNoRetry.id)!
    expect(failedOnce.status).toBe('failed')
    expect(failedOnce.failedAt).not.toBeNull()
    expect(failedOnce.nextRunAt).toBeNull()

    // Explicit user pause on failed one-off is respected even when schedule is updated later
    service.setRoutineEnabled('bot-1', rNoRetry.id, false)
    const { routine: updatedWhilePaused } = service.updateRoutine('bot-1', rNoRetry.id, {
      schedule: { kind: 'once', at: '2026-12-26T15:00:00' },
    })
    expect(updatedWhilePaused.enabled).toBe(false)
    expect(updatedWhilePaused.status).toBe('paused')
    expect(updatedWhilePaused.failedAt).toBeNull()
    expect(updatedWhilePaused.nextRunAt).toBeNull()

    // 2. Manual user abort -> cancelled, no retry, recurring advances
    const { routine: rAbort } = service.createRoutine('bot-1', {
      name: 'Abortable cron',
      instructions: 'Check.',
      schedule: { kind: 'cron', expression: '0 * * * *' },
    })
    clock.setNow(Date.UTC(2026, 11, 26, 11, 0, 0))
    await pumpJobs()
    const dAbort = deliveries.at(-1)!
    service.onRoutineTurnSettled(dAbort.runId, { aborted: true, manualAbort: true })
    const afterAbort = service.getRoutine('bot-1', rAbort.id)!
    expect(afterAbort.lastRunStatus).toBe('cancelled')
    expect(afterAbort.nextRunAt).toBe(Date.UTC(2026, 11, 26, 12, 0, 0))
    expect(failures).toHaveLength(1) // no new failure notification

    // 3. Bot updates one-off schedule during turn -> bot schedule update wins over completion/retry
    const { routine: rDynamic } = service.createRoutine('bot-1', {
      name: 'Dynamic poller',
      instructions: 'Poll and reschedule.',
      schedule: { kind: 'once', at: '2026-12-26T11:30:00' },
    })
    clock.setNow(Date.UTC(2026, 11, 26, 11, 30, 0))
    await pumpJobs()
    const dDyn = deliveries.at(-1)!
    service.updateRoutine('bot-1', rDynamic.id, {
      schedule: { kind: 'once', at: '2026-12-26T13:00:00' },
    })
    service.completeRoutine('bot-1', { routineId: rDynamic.id, runId: dDyn.runId, outcome: 'success', summary: 'Rescheduled' })
    service.onRoutineTurnSettled(dDyn.runId, { aborted: false, manualAbort: false })
    const afterDyn = service.getRoutine('bot-1', rDynamic.id)!
    expect(afterDyn.status).toBe('active')
    expect(afterDyn.completedAt).toBeNull()
    expect(afterDyn.nextRunAt).toBe(Date.UTC(2026, 11, 26, 13, 0, 0))

    // 4. run_routine_now -> manual run does NOT shift next_run_at or trigger auto-retry on failure
    const beforeNext = afterDyn.nextRunAt
    const { run: manualRun } = await service.runRoutineNow('bot-1', rDynamic.id, 'user')
    expect(manualRun.triggerKind).toBe('manual')
    service.onRoutineTurnSettled(manualRun.id, { aborted: false, manualAbort: false }) // missing completion
    const afterManual = service.getRoutine('bot-1', rDynamic.id)!
    expect(afterManual.nextRunAt).toBe(beforeNext)
    expect(afterManual.status).toBe('active')
    expect(jobs.getScheduled(routineSchedulerKey(rDynamic.id))?.runAt).toBe(beforeNext)
  })

  it('reconciles startup: catches up overdue once/cron once (no backlog burst) and recovers interrupted running runs with retry context', async () => {
    // Seed overdue one-off, overdue recurring, and an interrupted running run directly in DB
    const pastOneOffAt = Date.UTC(2026, 11, 26, 8, 0, 0)
    botsDb.createRoutine({
      id: 'rtn-overdue-once',
      botId: 'bot-1',
      name: 'Overdue once',
      instructions: 'Catch up once.',
      scheduleKind: 'once',
      runAt: pastOneOffAt,
      cronExpression: null,
      enabled: true,
      nextRunAt: pastOneOffAt,
      createdAt: pastOneOffAt - 60_000,
      updatedAt: pastOneOffAt - 60_000,
    })

    const pastCronAt = Date.UTC(2026, 11, 26, 6, 0, 0) // 4 hours overdue!
    botsDb.createRoutine({
      id: 'rtn-overdue-cron',
      botId: 'bot-1',
      name: 'Overdue hourly',
      instructions: 'Catch up hourly.',
      scheduleKind: 'cron',
      runAt: null,
      cronExpression: '0 * * * *',
      enabled: true,
      nextRunAt: pastCronAt,
      createdAt: pastCronAt - 60_000,
      updatedAt: pastCronAt - 60_000,
    })

    botsDb.createRoutine({
      id: 'rtn-interrupted',
      botId: 'bot-1',
      name: 'Interrupted task',
      instructions: 'Resume work.',
      scheduleKind: 'cron',
      runAt: null,
      cronExpression: '0 9 * * *',
      enabled: true,
      nextRunAt: Date.UTC(2026, 11, 27, 9, 0, 0),
      createdAt: pastCronAt,
      updatedAt: pastCronAt,
    })
    botsDb.createRoutineRun({
      id: 'run-crashed',
      routineId: 'rtn-interrupted',
      scheduledFor: Date.UTC(2026, 11, 26, 9, 0, 0),
      attempt: 1,
      maxAttempts: 3,
      status: 'running',
      triggerKind: 'scheduled',
      startedAt: Date.UTC(2026, 11, 26, 9, 0, 0),
    })

    service.reconcileOnStartup()

    // Interrupted run marked failed('interrupted') and retry attempt 2 scheduled at now + 1m
    const recoveredRun = botsDb.getRoutineRun('run-crashed')!
    expect(recoveredRun.status).toBe('failed')
    expect(recoveredRun.error).toBe('interrupted')
    const interruptedRoutine = service.getRoutine('bot-1', 'rtn-interrupted')!
    expect(interruptedRoutine.status).toBe('retrying')
    expect(interruptedRoutine.pendingRetryAttempt).toBe(2)
    expect(interruptedRoutine.nextRunAt).toBe(clock.now() + ROUTINE_RETRY_BACKOFF_MS[0]!)

    // Pump overdue catch-ups at 10:00 -> fires once each, flagged catch-up
    await pumpJobs()
    expect(deliveries).toHaveLength(2)
    const onceCatchUp = deliveries.find((d) => d.routineId === 'rtn-overdue-once')!
    const cronCatchUp = deliveries.find((d) => d.routineId === 'rtn-overdue-cron')!
    expect(onceCatchUp.origin.triggerKind).toBe('catch-up')
    expect(onceCatchUp.text).toContain('catch-up')
    expect(cronCatchUp.origin.triggerKind).toBe('catch-up')

    // Settling overdue cron jumps directly to next future occurrence (11:00), NO backlog burst for 07:00/08:00/09:00!
    service.completeRoutine('bot-1', { routineId: 'rtn-overdue-cron', runId: cronCatchUp.runId, outcome: 'success' })
    service.onRoutineTurnSettled(cronCatchUp.runId, { aborted: false, manualAbort: false })
    expect(service.getRoutine('bot-1', 'rtn-overdue-cron')?.nextRunAt).toBe(Date.UTC(2026, 11, 26, 11, 0, 0))

    // Advance 1m to fire recovered retry attempt 2
    clock.advanceBy(ROUTINE_RETRY_BACKOFF_MS[0]!)
    await pumpJobs()
    const retryDelivery = deliveries.find((d) => d.routineId === 'rtn-interrupted')!
    expect(retryDelivery.origin.attempt).toBe(2)
    expect(retryDelivery.text).toContain('interrupted')
  })

  it('reschedules recurring routines on profile timezone change while keeping one-off UTC instant unchanged', async () => {
    timezone = 'UTC'
    const { routine: daily } = service.createRoutine('bot-1', {
      name: 'Morning brief',
      instructions: 'Brief me.',
      schedule: { kind: 'cron', expression: '0 12 * * *' },
    })
    const { routine: oneOff } = service.createRoutine('bot-1', {
      name: 'Exact instant',
      instructions: 'Ping.',
      schedule: { kind: 'once', at: '2026-12-26T14:00:00' },
    })
    expect(daily.nextRunAt).toBe(Date.UTC(2026, 11, 26, 12, 0, 0))
    const oneOffUtc = oneOff.runAt!
    expect(oneOffUtc).toBe(Date.UTC(2026, 11, 26, 14, 0, 0))

    // Switch profile timezone to America/New_York (UTC-5 in Dec): 12:00 EST is 17:00 UTC!
    timezone = 'America/New_York'
    routineEvents.length = 0
    service.onTimezoneChanged('America/New_York')
    await Promise.resolve()

    const updatedDaily = service.getRoutine('bot-1', daily.id)!
    const updatedOneOff = service.getRoutine('bot-1', oneOff.id)!
    expect(updatedDaily.nextRunAt).toBe(Date.UTC(2026, 11, 26, 17, 0, 0))
    expect(updatedDaily.humanSchedule).toContain('(America/New_York)')
    expect(jobs.getScheduled(routineSchedulerKey(daily.id))?.runAt).toBe(Date.UTC(2026, 11, 26, 17, 0, 0))

    // One-off keeps absolute UTC instant and formats in new timezone
    expect(updatedOneOff.runAt).toBe(oneOffUtc)
    expect(updatedOneOff.nextRunAt).toBe(oneOffUtc)
    expect(updatedOneOff.humanSchedule).toContain('09:00')
    expect(updatedOneOff.humanSchedule).toContain('(America/New_York)')
    expect(routineEvents.some((ev) => ev.botId === 'bot-1' && ev.timezone === 'America/New_York')).toBe(true)
  })

  it('executes all 8 routines tools scoped strictly to ctx.botId, records bot-scoped audit entries, and formats tool summaries', async () => {
    const tools = catalog.list({ category: 'routines' })
    expect(tools.map((t) => t.name).sort()).toEqual([
      'complete_routine',
      'create_routine',
      'delete_routine',
      'get_routine',
      'list_routines',
      'run_routine_now',
      'set_routine_enabled',
      'update_routine',
    ])
    for (const tool of tools) {
      expect(tool.scope).toBe('bot')
      expect(tool.approval).toBe('none')
      expect(tool.workflowEligible).toBe(false)
      expect(tool.botEligible).toBe(true)
    }
    expect(catalog.get('list_routines')?.readOnlySafe).toBe(true)
    expect(catalog.get('get_routine')?.readOnlySafe).toBe(true)
    expect(catalog.get('create_routine')?.mutating).toBe(true)

    const bot1Ctx = {
      actor: { kind: 'bot' as const, botId: 'bot-1', botName: 'Alpha' },
      botId: 'bot-1',
      botName: 'Alpha',
      profileIdentity: defaultBotProfileIdentity(),
    }
    const bot2Ctx = {
      actor: { kind: 'bot' as const, botId: 'bot-2', botName: 'Beta' },
      botId: 'bot-2',
      botName: 'Beta',
      profileIdentity: defaultBotProfileIdentity(),
    }

    const createRes = await catalog.executeCatalogTool(
      'create_routine',
      {
        name: 'PR Sweep',
        instructions: 'Check stale PRs.',
        schedule: { kind: 'cron', expression: '0 15 * * *' },
      },
      bot1Ctx,
    )
    expect(createRes.isError).toBeFalsy()
    expect(createRes.text).toContain('PR Sweep')
    expect(createRes.text).toContain('Upcoming runs:')
    const routineId = (createRes.details as { routine: { id: string } }).routine.id

    // list_routines includes Now: grounding
    const listRes = await catalog.executeCatalogTool('list_routines', {}, bot1Ctx)
    expect(listRes.isError).toBeFalsy()
    expect(listRes.text).toContain('Now: 2026-12-26T10:00:00')
    expect(listRes.text).toContain(routineId)

    // Cross-bot isolation: bot-2 cannot see/modify/delete/run bot-1's routine
    const crossGet = await catalog.executeCatalogTool('get_routine', { routineId }, bot2Ctx)
    expect(crossGet.isError).toBe(true)
    const crossUpdate = await catalog.executeCatalogTool('update_routine', { routineId, name: 'Hijack' }, bot2Ctx)
    expect(crossUpdate.isError).toBe(true)
    const crossToggle = await catalog.executeCatalogTool('set_routine_enabled', { routineId, enabled: false }, bot2Ctx)
    expect(crossToggle.isError).toBe(true)
    const crossDelete = await catalog.executeCatalogTool('delete_routine', { routineId }, bot2Ctx)
    expect(crossDelete.isError).toBe(true)
    const crossRun = await catalog.executeCatalogTool('run_routine_now', { routineId }, bot2Ctx)
    expect(crossRun.isError).toBe(true)

    // Activity log recorded mutating bot tool under scope: 'bot'
    const botEntries = activityLog('bot', 'bot-1')
    expect(botEntries.some((entry) => entry.label.includes('Create routine') && entry.ok)).toBe(true)

    // Tool summary & input formatting
    expect(toolSummary('create_routine', { name: 'PR Sweep', schedule: { kind: 'cron', expression: '0 15 * * *' } })).toBe(
      'PR Sweep · cron 0 15 * * *',
    )
    expect(toolSummary('set_routine_enabled', { routineId, enabled: false })).toBe(`${routineId} · disable`)
    expect(toolInput('create_routine', { name: 'PR Sweep', instructions: 'Check stale PRs.', schedule: { kind: 'cron', expression: '0 15 * * *' } })).toContain('Check stale PRs.')
  })

  it('cancels pending fire jobs when a bot is deleted and skips orphaned jobs cleanly', async () => {
    const { routine } = service.createRoutine('bot-1', {
      name: 'Soon orphaned',
      instructions: 'Ping.',
      schedule: { kind: 'once', at: '2026-12-26T11:00:00' },
    })
    service.onBotDeleted('bot-1')
    botsDb.deleteBot('bot-1')
    expect(jobs.getScheduled(routineSchedulerKey(routine.id))).toBeNull()

    // Even if an orphaned job is manually enqueued, handler skips without throwing
    jobs.schedule(
      ROUTINE_FIRE_JOB_KIND,
      {
        routineId: routine.id,
        botId: 'bot-1',
        scheduledFor: Date.UTC(2026, 11, 26, 11, 0, 0),
        attempt: 1,
        triggerKind: 'scheduled',
        scheduleRevision: 0,
      },
      { schedulerKey: routineSchedulerKey(routine.id), runAt: clock.now() },
    )
    await pumpJobs()
    expect(deliveries).toHaveLength(0)
  })

  it('includes Current time, Cron, provisional Next scheduled run, and provisional Note across daily, catch-up, retry, manual, paused, one-off, and DST triggers', async () => {
    timezone = 'Europe/London'
    clock.setNow(Date.UTC(2026, 11, 26, 8, 0, 0)) // 26 Dec 2026, 08:00 Europe/London

    // 1. Daily recurring cron -> Next scheduled run is one day ahead (provisional)
    const { routine: daily } = service.createRoutine('bot-1', {
      name: 'Daily brief',
      instructions: 'Summarize status.',
      schedule: { kind: 'cron', expression: '0 9 * * *' },
    })
    clock.setNow(Date.UTC(2026, 11, 26, 9, 0, 0))
    await pumpJobs()
    const dailyTrigger = deliveries.at(-1)!
    expect(dailyTrigger.text.split('\n')[0]).toBe(`Routine: Daily brief (id: ${daily.id})`)
    expect(dailyTrigger.text.split('\n')[1]).toBe(`Run: ${dailyTrigger.runId} (attempt 1 of 3)`)
    expect(dailyTrigger.text).toContain('Current time: 26 Dec 2026, 09:00 (Europe/London)')
    expect(dailyTrigger.text).toContain('Schedule: Every day at 09:00 (Europe/London)')
    expect(dailyTrigger.text).toContain('Cron: 0 9 * * *')
    expect(dailyTrigger.text).toContain('Scheduled for: 26 Dec 2026, 09:00 (Europe/London)')
    expect(dailyTrigger.text).toContain('Next scheduled run: 27 Dec 2026, 09:00 (Europe/London) (provisional)')
    expect(dailyTrigger.text).toContain('Note: Next scheduled run is provisional')
    expect(dailyTrigger.text).toContain('`update_routine` or `create_routine` before `complete_routine`')
    expect(dailyTrigger.origin).toMatchObject({
      triggeredAt: Date.UTC(2026, 11, 26, 9, 0, 0),
      nextScheduledFor: Date.UTC(2026, 11, 27, 9, 0, 0),
      cronExpression: '0 9 * * *',
      timezone: 'Europe/London',
    })

    // 2. While daily cron is actively running, SQLite next_run_at stays at scheduledFor,
    //    but DTO, get_routine, and list_routines report the effective future next run (provisional) + Cron + Active run!
    expect(botsDb.getRoutine(daily.id)?.nextRunAt).toBe(Date.UTC(2026, 11, 26, 9, 0, 0))
    const activeDto = service.getRoutine('bot-1', daily.id)!
    expect(activeDto.status).toBe('running')
    expect(activeDto.nextRunAt).toBe(Date.UTC(2026, 11, 27, 9, 0, 0))

    const bot1Ctx = {
      actor: { kind: 'bot' as const, botId: 'bot-1', botName: 'Alpha' },
      botId: 'bot-1',
      botName: 'Alpha',
      profileIdentity: defaultBotProfileIdentity(),
    }
    const getActiveRes = await catalog.executeCatalogTool('get_routine', { routineId: daily.id }, bot1Ctx)
    expect(getActiveRes.text).toContain('Cron: 0 9 * * *')
    expect(getActiveRes.text).toContain('Next run: 27 Dec 2026, 09:00 (Europe/London) (provisional)')
    expect(getActiveRes.text).toContain(`Active run: ${dailyTrigger.runId}`)
    expect(getActiveRes.text).not.toContain('Next run: 26 Dec 2026, 09:00')

    const listActiveRes = await catalog.executeCatalogTool('list_routines', {}, bot1Ctx)
    expect(listActiveRes.text).toContain('Cron: 0 9 * * *')
    expect(listActiveRes.text).toContain('Next run: 27 Dec 2026, 09:00 (Europe/London) (provisional)')
    expect(listActiveRes.text).toContain(`Active run: ${dailyTrigger.runId}`)

    // 3. Failed attempt 1 -> pending retry preserves retry backoff instant (NOT provisional);
    //    active retry attempt 2 reports normal future cron slot (27 Dec 09:00) without shifting schedule!
    service.onRoutineTurnSettled(dailyTrigger.runId, { aborted: false, manualAbort: false })
    const retryingDto = service.getRoutine('bot-1', daily.id)!
    expect(retryingDto.status).toBe('retrying')
    expect(retryingDto.activeRun).toBeNull()
    expect(retryingDto.pendingRetryAttempt).toBe(2)
    expect(retryingDto.nextRunAt).toBe(Date.UTC(2026, 11, 26, 9, 1, 0))
    const getRetryingRes = await catalog.executeCatalogTool('get_routine', { routineId: daily.id }, bot1Ctx)
    expect(getRetryingRes.text).toContain('Next run: 26 Dec 2026, 09:01 (Europe/London)')
    expect(getRetryingRes.text).not.toContain('(provisional)')

    clock.setNow(Date.UTC(2026, 11, 26, 9, 1, 0))
    await pumpJobs()
    const retryTrigger = deliveries.at(-1)!
    expect(retryTrigger.origin.attempt).toBe(2)
    expect(retryTrigger.text).toContain('Current time: 26 Dec 2026, 09:01 (Europe/London)')
    expect(retryTrigger.text).toContain('Cron: 0 9 * * *')
    expect(retryTrigger.text).toContain('Next scheduled run: 27 Dec 2026, 09:00 (Europe/London) (provisional)')
    expect(retryTrigger.origin.nextScheduledFor).toBe(Date.UTC(2026, 11, 27, 9, 0, 0))
    expect(service.getRoutine('bot-1', daily.id)?.nextRunAt).toBe(Date.UTC(2026, 11, 27, 9, 0, 0))
    service.completeRoutine('bot-1', { routineId: daily.id, runId: retryTrigger.runId, outcome: 'success' })
    service.onRoutineTurnSettled(retryTrigger.runId, { aborted: false, manualAbort: false })

    // 4. Manual run of enabled cron preserves upcoming slot; manual run of paused cron reports none (paused)
    const { run: manualEnabledCron } = await service.runRoutineNow('bot-1', daily.id, 'user')
    const manualEnabledTrigger = deliveries.at(-1)!
    expect(manualEnabledTrigger.text).toContain('Current time: 26 Dec 2026, 09:01 (Europe/London)')
    expect(manualEnabledTrigger.text).toContain('Cron: 0 9 * * *')
    expect(manualEnabledTrigger.text).toContain('Next scheduled run: 27 Dec 2026, 09:00 (Europe/London) (provisional)')
    expect(manualEnabledTrigger.origin.nextScheduledFor).toBe(Date.UTC(2026, 11, 27, 9, 0, 0))
    service.completeRoutine('bot-1', { routineId: daily.id, runId: manualEnabledCron.id, outcome: 'success' })
    service.onRoutineTurnSettled(manualEnabledCron.id, { aborted: false, manualAbort: false })

    service.setRoutineEnabled('bot-1', daily.id, false, 'user')
    const { run: manualPausedCron } = await service.runRoutineNow('bot-1', daily.id, 'user')
    const manualPausedTrigger = deliveries.at(-1)!
    expect(manualPausedTrigger.text).toContain('Cron: 0 9 * * *')
    expect(manualPausedTrigger.text).toContain('Next scheduled run: none (paused)')
    expect(manualPausedTrigger.origin.nextScheduledFor).toBeNull()
    expect(manualPausedTrigger.origin.cronExpression).toBe('0 9 * * *')
    service.completeRoutine('bot-1', { routineId: daily.id, runId: manualPausedCron.id, outcome: 'success' })
    service.onRoutineTurnSettled(manualPausedCron.id, { aborted: false, manualAbort: false })

    // 5. Catch-up overdue cron: Next scheduled run is strictly after execution nowMs (never past)
    const overdueCronAt = Date.UTC(2026, 11, 26, 5, 0, 0)
    botsDb.createRoutine({
      id: 'rtn-catchup-cron',
      botId: 'bot-1',
      name: 'Hourly catch-up',
      instructions: 'Catch up hourly.',
      scheduleKind: 'cron',
      runAt: null,
      cronExpression: '0 * * * *',
      enabled: true,
      nextRunAt: overdueCronAt,
      createdAt: overdueCronAt - 60_000,
      updatedAt: overdueCronAt - 60_000,
    })
    service.reconcileOnStartup()
    await pumpJobs()
    const catchUpTrigger = deliveries.find((d) => d.routineId === 'rtn-catchup-cron')!
    expect(catchUpTrigger.origin.triggerKind).toBe('catch-up')
    expect(catchUpTrigger.text).toContain('Current time: 26 Dec 2026, 09:01 (Europe/London)')
    expect(catchUpTrigger.text).toContain('Scheduled for: 26 Dec 2026, 05:00 (Europe/London) [catch-up — overdue occurrence]')
    expect(catchUpTrigger.text).toContain('Next scheduled run: 26 Dec 2026, 10:00 (Europe/London) (provisional)')
    expect(catchUpTrigger.origin.nextScheduledFor).toBe(Date.UTC(2026, 11, 26, 10, 0, 0))
    expect(service.getRoutine('bot-1', 'rtn-catchup-cron')?.nextRunAt).toBe(Date.UTC(2026, 11, 26, 10, 0, 0))
    service.completeRoutine('bot-1', { routineId: 'rtn-catchup-cron', runId: catchUpTrigger.runId, outcome: 'success' })
    service.onRoutineTurnSettled(catchUpTrigger.runId, { aborted: false, manualAbort: false })

    // 6. One-off routines: manual run on future one-off reports upcoming runAt (one-off, provisional),
    //    scheduled active one-off reports none (one-off) and DTO nextRunAt === null UNLESS rescheduled mid-turn!
    const { routine: oneOff } = service.createRoutine('bot-1', {
      name: 'Release check',
      instructions: 'Verify release tag.',
      schedule: { kind: 'once', at: '2026-12-26T14:00:00' },
    })
    const { run: manualOneOff } = await service.runRoutineNow('bot-1', oneOff.id, 'user')
    const manualOneOffTrigger = deliveries.at(-1)!
    expect(manualOneOffTrigger.text).not.toContain('\nCron:')
    expect(manualOneOffTrigger.text).toContain('Next scheduled run: 26 Dec 2026, 14:00 (Europe/London) (one-off, provisional)')
    expect(manualOneOffTrigger.origin.nextScheduledFor).toBe(Date.UTC(2026, 11, 26, 14, 0, 0))
    expect(manualOneOffTrigger.origin.cronExpression).toBeUndefined()
    expect(service.getRoutine('bot-1', oneOff.id)?.nextRunAt).toBe(Date.UTC(2026, 11, 26, 14, 0, 0))
    service.completeRoutine('bot-1', { routineId: oneOff.id, runId: manualOneOff.id, outcome: 'success' })
    service.onRoutineTurnSettled(manualOneOff.id, { aborted: false, manualAbort: false })

    clock.setNow(Date.UTC(2026, 11, 26, 14, 0, 0))
    await pumpJobs()
    const schedOneOffTrigger = deliveries.at(-1)!
    expect(schedOneOffTrigger.text).not.toContain('\nCron:')
    expect(schedOneOffTrigger.text).toContain('Next scheduled run: none (one-off)')
    expect(schedOneOffTrigger.origin.nextScheduledFor).toBeNull()
    expect(service.getRoutine('bot-1', oneOff.id)?.nextRunAt).toBeNull()
    expect(botsDb.getRoutine(oneOff.id)?.nextRunAt).toBe(Date.UTC(2026, 11, 26, 14, 0, 0)) // SQLite untouched!
    const getActiveOnceRes = await catalog.executeCatalogTool('get_routine', { routineId: oneOff.id }, bot1Ctx)
    expect(getActiveOnceRes.text).toContain('Next run: none')
    expect(getActiveOnceRes.text).not.toContain('Cron:')

    // Mid-turn update_routine reschedules active one-off -> DTO preserves the new future nextRunAt!
    service.updateRoutine('bot-1', oneOff.id, { schedule: { kind: 'once', at: '2026-12-26T16:30:00' } }, 'bot')
    expect(service.getRoutine('bot-1', oneOff.id)?.nextRunAt).toBe(Date.UTC(2026, 11, 26, 16, 30, 0))
    service.completeRoutine('bot-1', { routineId: oneOff.id, runId: schedOneOffTrigger.runId, outcome: 'success' })
    service.onRoutineTurnSettled(schedOneOffTrigger.runId, { aborted: false, manualAbort: false })

    // 7. DST transitions & forward-compatible non-cron scheduleKind safety in resolveEffectiveRoutineNextRunAt
    const dstSpringRecord = {
      id: 'rtn-dst-spring',
      botId: 'bot-1',
      name: 'DST Spring',
      instructions: 'Check DST.',
      scheduleKind: 'cron' as const,
      runAt: null,
      cronExpression: '30 2 * * *',
      enabled: true,
      nextRunAt: Date.UTC(2026, 2, 7, 7, 30, 0), // 2026-03-07 02:30 EST
      completedAt: null,
      failedAt: null,
      lastRunAt: null,
      lastRunStatus: null,
      lastRunError: null,
      lastRunSummary: null,
      scheduleRevision: 0,
      createdAt: 0,
      updatedAt: 0,
    }
    const springPayload = buildRoutineTriggerPayload({
      routine: dstSpringRecord,
      run: {
        id: 'run-dst-spring',
        routineId: dstSpringRecord.id,
        scheduledFor: Date.UTC(2026, 2, 7, 7, 30, 0),
        attempt: 1,
        maxAttempts: 3,
        status: 'running',
        triggerKind: 'scheduled',
        retryable: null,
        summary: null,
        error: null,
        startedAt: Date.UTC(2026, 2, 7, 7, 30, 0),
        finishedAt: null,
      },
      timezone: 'America/New_York',
      triggeredAt: Date.UTC(2026, 2, 7, 7, 30, 0),
    })
    // Skips nonexistent 2026-03-08 02:30 and jumps to 2026-03-09 02:30 EDT (06:30Z)
    expect(springPayload.nextScheduledFor).toBe(Date.UTC(2026, 2, 9, 6, 30, 0))
    expect(springPayload.text).toContain('Next scheduled run: 9 Mar 2026, 02:30 (America/New_York) (provisional)')

    // Fall-back: 2026-11-01 01:30 EDT (05:30Z) -> next is 2026-11-02 01:30 EST (06:30Z), NOT the repeated 01:30!
    const dstFallNext = resolveEffectiveRoutineNextRunAt(
      { ...dstSpringRecord, cronExpression: '30 1 * * *', nextRunAt: Date.UTC(2026, 10, 1, 5, 30, 0) },
      {
        activeRun: { status: 'running', scheduledFor: Date.UTC(2026, 10, 1, 5, 30, 0), triggerKind: 'scheduled' },
        pendingRetryAttempt: null,
        timezone: 'America/New_York',
        nowMs: Date.UTC(2026, 10, 1, 5, 30, 0),
      },
    )
    expect(dstFallNext).toBe(Date.UTC(2026, 10, 2, 6, 30, 0))

    // Future manual schedule kind (#230 forward-compatibility): never runs cron math, returns null
    const unknownKindNext = resolveEffectiveRoutineNextRunAt(
      {
        ...dstSpringRecord,
        scheduleKind: 'manual' as unknown as RoutineScheduleKind,
        cronExpression: 'not-valid-cron',
        nextRunAt: null,
      },
      {
        activeRun: null,
        pendingRetryAttempt: null,
        timezone: 'UTC',
        nowMs: Date.UTC(2026, 11, 26, 10, 0, 0),
      },
    )
    expect(unknownKindNext).toBeNull()
  })
})

describe('BotsManager integration: no bot-to-bot budget consumption & bot-list preview', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('delivers routine triggers bypassing bot-to-bot budget and keeps bot-list preview on the assistant reply', async () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const model = { provider: 'openai', id: 'gpt-4o', name: 'GPT-4o', reasoning: false, images: false }
    let listener: ((event: AgentChatEvent) => void) | null = null
    let settledCount = 0

    const fakeBackend: AiBackend = {
      listCatalogProviders: async () => [],
      listAvailableModels: async () => [model],
      listChatModels: async () => [model],
      resolveModel: async () => model,
      complete: async () => ({ text: '', model }),
      runReadOnlyTask: async () => ({ text: '', model }),
      syncSettings: async () => undefined,
      shutdown: () => undefined,
      createChatSession: async () => {
        const handle: AgentChatSessionHandle = {
          model,
          reasoningEffort: 'medium',
          isStreaming: false,
          sessionFile: path.join(dir, 'session.jsonl'),
          subscribe: (fn) => {
            listener = fn
            return () => {
              listener = null
            }
          },
          prepareAttachments: async () => ({ text: '', images: [], shown: [] }),
          prompt: async () => {
            listener?.({ type: 'text', delta: 'Routine result: all checks green!' })
            listener?.({ type: 'message_end' })
            settledCount++
            listener?.({ type: 'settled', aborted: false })
          },
          steer: async () => undefined,
          abort: async () => undefined,
          setModel: async () => model,
          syncModel: async () => undefined,
          setReasoningEffort: () => 'medium',
          dispose: () => undefined,
        }
        return handle
      },
    }

    const opengitDb = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    const clock = createFakeClock(Date.UTC(2026, 11, 26, 10, 0, 0))
    const jobs = createJobsService({ db: opengitDb.rawDb, now: clock.now, timers: clock.timers, manual: true })
    let routineRef: RoutineService | null = null

    const bots = createBotsApi({
      backend: fakeBackend,
      dataDir: () => dir,
      now: clock.now,
      emitEvent: () => undefined,
      communicationGuard: { maxCallsPerHour: 1, maxTokensPerHour: 10 }, // tiny budget!
      getRoutineService: () => routineRef,
    })

    const routineService = createRoutineService({
      getDb: () => bots.getDb(),
      jobs,
      bots: {
        deliverRoutineTrigger: (input) => bots.deliverRoutineTrigger(input),
        hasQueuedRoutinePrompt: (botId, routineId) => bots.hasQueuedRoutinePrompt(botId, routineId),
        getBotName: (botId) => bots.getBotContext(botId)?.botName ?? null,
      },
      getTimezone: () => bots.getUserContext().timezone,
      now: clock.now,
    })
    routineRef = routineService
    jobs.start()

    try {
      const bot = await bots.api.create({ name: 'Watcher', about: 'Runs routines' })
      const { routine } = routineService.createRoutine(bot.id, {
        name: 'Quick check',
        instructions: 'Run check.',
        schedule: { kind: 'cron', expression: '0 * * * *' },
      })

      // Fire 3 times back-to-back despite maxOutboundCallsPerHour: 1 & maxTokensPerHour: 10
      for (let i = 0; i < 3; i++) {
        await routineService.runRoutineNow(bot.id, routine.id, 'user')
      }
      expect(settledCount).toBe(3)

      // Bot-list preview shows the assistant reply, NOT the raw routine prompt
      const list = await bots.api.list()
      const summary = list.bots.find((b) => b.id === bot.id)!
      expect(summary.lastMessage).toBe('Routine result: all checks green!')

      // Scheduled routine.fire jobs persist createdBy pointing to the routine's owning bot.
      const routineJobs = jobs.listSummaries({ kinds: ['routine.fire'] })
      expect(routineJobs.length).toBeGreaterThan(0)
      expect(routineJobs[0].createdBy).toEqual({
        kind: 'bot',
        botId: bot.id,
        botName: 'Watcher',
      })

      // Legacy routine.fire row with NULL created_by_* columns derives owning bot.
      opengitDb.rawDb
        .prepare(`
          INSERT INTO jobs (
            id, kind, payload, state, priority, attempts, max_attempts, run_at,
            created_by_kind, created_by_bot_id, created_by_name, created_at, updated_at
          ) VALUES ('legacy-routine-fire', 'routine.fire', ?, 'done', 0, 1, 3, 1000, NULL, NULL, NULL, 1000, 1000)
        `)
        .run(JSON.stringify({ routineId: routine.id, botId: bot.id, scheduledFor: 1000, attempt: 1 }))

      expect(jobs.getSummary('legacy-routine-fire')?.createdBy).toEqual({
        kind: 'bot',
        botId: bot.id,
        botName: 'Watcher',
      })
    } finally {
      bots.shutdown()
      jobs.shutdown()
      opengitDb.close()
    }
  })
})

describe('Transcript projection, Remote Web sanitization & notifications', () => {
  const routineOrigin: MessageOrigin = {
    kind: 'system',
    source: 'routine',
    label: 'Routine: Daily check',
    routineId: 'rtn-abc',
    routineName: 'Daily check',
    runId: 'run-123',
    attempt: 1,
    maxAttempts: 3,
    scheduleLabel: 'Every day at 09:00 (Europe/London)',
    scheduledFor: Date.UTC(2026, 11, 26, 9, 0, 0),
    triggeredAt: Date.UTC(2026, 11, 26, 9, 0, 5),
    nextScheduledFor: Date.UTC(2026, 11, 27, 9, 0, 0),
    cronExpression: '0 9 * * *',
    timezone: 'Europe/London',
    triggerKind: 'scheduled',
  }

  it('hides routine triggers in simplified view (counted in hiddenCount) while keeping non-routine system messages and assistant responses visible', () => {
    const items: AgentTranscriptItem[] = [
      {
        kind: 'user',
        id: '1',
        text: 'Routine: Daily check ...',
        origin: routineOrigin,
        at: 1000,
      },
      {
        kind: 'assistant',
        id: '2',
        thinking: 'Checking PRs...',
        text: 'Everything looks good today.',
        streaming: false,
        at: 2000,
      },
      {
        kind: 'user',
        id: '3',
        text: 'Background command finished.',
        origin: { kind: 'system', source: 'background-job', label: 'Background job' },
        at: 3000,
      },
    ]

    expect(isRoutineTriggerItem(items[0]!)).toBe(true)
    expect(isRoutineTriggerItem(items[2]!)).toBe(false)

    const itemIdOf = (item: AgentTranscriptItem): string | undefined =>
      item.kind === 'user' || item.kind === 'assistant' || item.kind === 'tool' ? item.id : undefined

    // Simplified view (showThinkingAndTools = false)
    const simplified = visibleBotTranscriptItems(items, false)
    expect(simplified.hiddenCount).toBe(2) // 1 routine trigger + 1 assistant thinking trace
    expect(simplified.entries.map((e) => itemIdOf(e.item))).toEqual(['2', '3'])
    expect(simplified.entries[0]!.showThinking).toBe(false)

    // Revealed view (showThinkingAndTools = true)
    const revealed = visibleBotTranscriptItems(items, true)
    expect(revealed.hiddenCount).toBe(0)
    expect(revealed.entries.map((e) => itemIdOf(e.item))).toEqual(['1', '2', '3'])
    expect(revealed.entries[1]!.showThinking).toBe(true)
  })

  it('preserves routine origin metadata in Remote Web transcript and SSE sanitization while stripping local paths', () => {
    const dirtyOrigin: MessageOrigin = {
      ...routineOrigin,
      label: 'Routine: Check /Users/alice/secret/repo',
    }
    const transcript: AgentTranscript = {
      busy: false,
      items: [
        {
          kind: 'user',
          id: '1',
          text: 'Routine: Check',
          origin: dirtyOrigin,
          at: 1000,
        },
      ],
    }

    const sanitized = sanitizeTranscriptForWeb(transcript, 'bot-1')
    const item = sanitized.items[0] as Extract<AgentTranscriptItem, { kind: 'user' }>
    expect(item.origin).toMatchObject({
      kind: 'system',
      source: 'routine',
      routineId: 'rtn-abc',
      routineName: 'Daily check',
      runId: 'run-123',
      attempt: 1,
      maxAttempts: 3,
      timezone: 'Europe/London',
      triggerKind: 'scheduled',
    })
    if (item.origin?.kind === 'system') {
      expect(item.origin.label).not.toContain('/Users/alice')
    }

    const sseEvent = sanitizeChatEventForWeb(
      { type: 'user', text: 'Routine: Check', origin: dirtyOrigin },
      'bot-1',
    )
    expect(sseEvent.type).toBe('user')
    if (sseEvent.type === 'user' && sseEvent.origin?.kind === 'system') {
      expect(sseEvent.origin.source).toBe('routine')
      expect(sseEvent.origin.routineId).toBe('rtn-abc')
      expect(sseEvent.origin.label).not.toContain('/Users/alice')
      expect(sseEvent.origin.triggeredAt).toBe(Date.UTC(2026, 11, 26, 9, 0, 5))
      expect(sseEvent.origin.nextScheduledFor).toBe(Date.UTC(2026, 11, 27, 9, 0, 0))
      expect(sseEvent.origin.cronExpression).toBe('0 9 * * *')
    }

    // parseMessageOrigin & sanitizeMessageOriginForWeb preserve step-syntax cron, null vs undefined nextScheduledFor,
    // strip control chars/local paths, and keep formatOriginPrompt pass-through unchanged.
    const parsedNew = parseMessageOrigin({
      ...routineOrigin,
      cronExpression: '*/15 * * * *\u0007',
    })
    expect(parsedNew).toMatchObject({
      kind: 'system',
      source: 'routine',
      triggeredAt: Date.UTC(2026, 11, 26, 9, 0, 5),
      nextScheduledFor: Date.UTC(2026, 11, 27, 9, 0, 0),
      cronExpression: '*/15 * * * *',
    })

    const parsedNullNext = parseMessageOrigin({
      kind: 'system',
      source: 'routine',
      routineId: 'rtn-once',
      nextScheduledFor: null,
    })
    expect(parsedNullNext?.kind === 'system' && parsedNullNext.nextScheduledFor).toBeNull()

    const parsedLegacy = parseMessageOrigin({
      kind: 'system',
      source: 'routine',
      routineId: 'rtn-legacy',
      timezone: 'UTC',
    })
    expect(parsedLegacy?.kind === 'system' && 'nextScheduledFor' in parsedLegacy).toBe(false)
    expect(parsedLegacy?.kind === 'system' && 'triggeredAt' in parsedLegacy).toBe(false)
    expect(parsedLegacy?.kind === 'system' && 'cronExpression' in parsedLegacy).toBe(false)

    const sanitizedStepCron = sanitizeMessageOriginForWeb({
      ...routineOrigin,
      cronExpression: '*/15 * * * *\x00 /Users/alice/secret',
    })
    expect(sanitizedStepCron?.kind === 'system' && sanitizedStepCron.cronExpression).toBe('*/15 * * * * [local path]')
    const sanitizedNullNext = sanitizeMessageOriginForWeb({
      ...routineOrigin,
      nextScheduledFor: null,
      cronExpression: undefined,
    })
    expect(sanitizedNullNext?.kind === 'system' && sanitizedNullNext.nextScheduledFor).toBeNull()

    // formatOriginPrompt passes routine prompts through verbatim
    expect(formatOriginPrompt('Routine: Daily check (id: rtn-abc)\nRun: run-1', routineOrigin)).toBe(
      'Routine: Daily check (id: rtn-abc)\nRun: run-1',
    )
  })

  it('tracks routine completion notifications with Routine: <name> context', () => {
    const tracker = new BotCompletionTracker()
    tracker.observe('bot-1', { type: 'user', text: 'Routine prompt', origin: routineOrigin })
    tracker.observe('bot-1', { type: 'text', delta: 'Daily summary: 3 PRs merged.' })
    tracker.observe('bot-1', { type: 'message_end' })
    const summary = tracker.observe('bot-1', { type: 'settled', aborted: false })
    expect(summary).toEqual({
      body: 'Daily summary: 3 PRs merged.',
      failed: false,
      origin: routineOrigin,
    })
  })
})

describe('Manual (on-demand) routines (issue #230)', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('migrates v33 database to v34 preserving existing routines, bot_routine_runs (with trace/lineage), indexes, FK cascades, and allowing manual schedule_kind', () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const dbPath = path.join(dir, 'bots.sqlite')

    // 1. Seed a real v33 database with once/cron routines + runs carrying trace_id & lineage_json
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'bots',
      filePath: dbPath,
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 33),
      maxKnownVersion: 33,
    })
    raw.exec(`
      INSERT INTO bots (id, name, created_at, updated_at, about, settings, greeted, unread, pinned, avatar_kind, avatar_color, avatar_emoji)
      VALUES ('bot-v33', 'Legacy Ops', 1000, 1000, 'Ops', '{}', 1, 0, 0, 'emoji', 'blue', '🤖');

      INSERT INTO bot_routines (
        id, bot_id, name, instructions, schedule_kind, run_at, cron_expression,
        enabled, next_run_at, completed_at, failed_at,
        last_run_at, last_run_status, last_run_error, last_run_summary,
        schedule_revision, created_at, updated_at
      ) VALUES
        ('rtn-cron-v33', 'bot-v33', 'Daily check', 'Check CI', 'cron', NULL, '0 9 * * *', 1, 5000, NULL, NULL, 4000, 'succeeded', NULL, 'Green', 2, 1000, 4000),
        ('rtn-once-v33', 'bot-v33', 'One shot', 'Ping', 'once', 9000, NULL, 1, 9000, NULL, NULL, NULL, NULL, NULL, NULL, 1, 1000, 1000);

      INSERT INTO bot_routine_runs (
        id, routine_id, scheduled_for, attempt, max_attempts, status, trigger_kind,
        retryable, summary, error, started_at, finished_at, trace_id, lineage_json
      ) VALUES (
        'run-v33-1', 'rtn-cron-v33', 4000, 1, 3, 'succeeded', 'scheduled',
        NULL, 'Green', NULL, 4000, 4500, 'trace-v33', '{"traceId":"trace-v33","parentTurnId":null,"causeKind":"routine","triggerKind":"routine","delegationDepth":0}'
      );
    `)
    // Confirm v33 rejected 'manual' before migration
    expect(() =>
      raw.exec(`
        INSERT INTO bot_routines (id, bot_id, name, instructions, schedule_kind, created_at, updated_at)
        VALUES ('rtn-manual-pre', 'bot-v33', 'Pre', 'Do', 'manual', 1000, 1000);
      `),
    ).toThrow()
    raw.close()

    // 2. Open with latest openBotsDb -> upgrades v33 -> v34 cleanly
    const db = openBotsDb(dbPath)
    try {
      expect(db.getSchemaVersion()).toBe(39)

      const cronRow = db.getRoutine('rtn-cron-v33')
      expect(cronRow).toMatchObject({
        id: 'rtn-cron-v33',
        scheduleKind: 'cron',
        cronExpression: '0 9 * * *',
        lastRunSummary: 'Green',
        scheduleRevision: 2,
      })
      const onceRow = db.getRoutine('rtn-once-v33')
      expect(onceRow).toMatchObject({
        id: 'rtn-once-v33',
        scheduleKind: 'once',
        runAt: 9000,
      })

      // Existing bot_routine_runs survived intact (no ON DELETE CASCADE data loss!)
      const existingRun = db.getRoutineRun('run-v33-1')
      expect(existingRun).toMatchObject({
        id: 'run-v33-1',
        routineId: 'rtn-cron-v33',
        status: 'succeeded',
        summary: 'Green',
        traceId: 'trace-v33',
      })
      expect(existingRun?.lineage?.traceId).toBe('trace-v33')

      // Manual routine row can now be inserted and mapped back as 'manual' (not coerced to 'once')
      const manualRow = db.createRoutine({
        id: 'rtn-manual-v34',
        botId: 'bot-v33',
        name: 'Release checklist',
        instructions: 'Run pre-release checks.',
        scheduleKind: 'manual',
        runAt: null,
        cronExpression: null,
        enabled: true,
        nextRunAt: null,
        createdAt: 6000,
        updatedAt: 6000,
      })
      expect(manualRow.scheduleKind).toBe('manual')
      expect(manualRow.runAt).toBeNull()
      expect(manualRow.cronExpression).toBeNull()
      expect(manualRow.nextRunAt).toBeNull()
      expect(manualRow.enabled).toBe(true)

      // Active scheduled query excludes manual routines
      const enabledScheduled = db.listEnabledRoutines()
      expect(enabledScheduled.map((r) => r.id).sort()).toEqual(['rtn-cron-v33', 'rtn-once-v33'])

      // FK cascade still works after table rebuild
      db.createRoutineRun({
        id: 'run-manual-1',
        routineId: 'rtn-manual-v34',
        scheduledFor: 6000,
        attempt: 1,
        maxAttempts: 1,
        status: 'succeeded',
        triggerKind: 'manual',
        startedAt: 6000,
        finishedAt: 6100,
      })
      db.deleteRoutine('rtn-manual-v34')
      expect(db.getRoutineRun('run-manual-1')).toBeNull()
    } finally {
      db.close()
    }

    // 3. Verify indexes and CHECK constraints on the migrated DB
    const check = openSqliteConnection(dbPath)
    configureSqliteConnection(check)
    try {
      const idxNames = (
        check.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(idxNames).toContain('idx_bot_routines_bot_enabled_next')
      expect(idxNames).toContain('idx_bot_routines_bot_updated')
      expect(idxNames).toContain('idx_bot_routine_runs_routine_started')
      expect(check.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(() =>
        check.exec(`
          INSERT INTO bot_routines (id, bot_id, name, instructions, schedule_kind, created_at, updated_at)
          VALUES ('rtn-bad-kind', 'bot-v33', 'Bad', 'Do', 'weekly', 1000, 1000);
        `),
      ).toThrow()
    } finally {
      check.close()
    }

    // 4. Fresh DB schema also allows 'manual'
    const freshPath = path.join(dir, 'fresh.sqlite')
    const freshDb = openBotsDb(freshPath)
    try {
      seedBot(freshDb, 'bot-fresh', 'Fresh')
      const m = freshDb.createRoutine({
        id: 'rtn-fresh-manual',
        botId: 'bot-fresh',
        name: 'Deploy check',
        instructions: 'Verify staging.',
        scheduleKind: 'manual',
        runAt: null,
        cronExpression: null,
        enabled: true,
        nextRunAt: null,
        createdAt: 1000,
        updatedAt: 1000,
      })
      expect(m.scheduleKind).toBe('manual')
    } finally {
      freshDb.close()
    }
  })

  it('validates manual schedule, formats labels, derives active/running status, and preserves sortBotRoutines ordering', () => {
    const nowMs = Date.UTC(2026, 11, 26, 10, 0, 0)
    const validated = validateRoutineSchedule({ kind: 'manual' }, 'Europe/London', nowMs)
    expect(validated).toEqual({
      ok: true,
      scheduleKind: 'manual',
      runAt: null,
      cronExpression: null,
      nextRunAt: null,
      previewRuns: [],
      humanSchedule: 'Manual (run on demand)',
    })

    expect(
      formatRoutineSchedule({ scheduleKind: 'manual', runAt: null, cronExpression: null }, 'Europe/London'),
    ).toBe('Manual (run on demand)')

    // Tool summary and full tool input formatting for manual schedule
    expect(toolSummary('create_routine', { name: 'On-demand audit', schedule: { kind: 'manual' } })).toBe(
      'On-demand audit · manual',
    )
    expect(
      toolSummary('update_routine', { routineId: 'rtn-1', schedule: { kind: 'manual' } }),
    ).toBe('rtn-1 · manual')
    expect(
      toolInput('create_routine', {
        name: 'On-demand audit',
        instructions: 'Audit deps.',
        schedule: { kind: 'manual' },
      }),
    ).toContain('Schedule: manual')

    // deriveRoutineStatus: manual is only 'running' (when activeRun running) or 'active' otherwise
    expect(
      deriveRoutineStatus(
        { scheduleKind: 'manual', enabled: false, completedAt: 123, failedAt: 456 },
        { activeRun: null, pendingRetryAttempt: 2 },
      ),
    ).toBe('active')
    expect(
      deriveRoutineStatus(
        { scheduleKind: 'manual', enabled: true, completedAt: null, failedAt: null },
        {
          activeRun: {
            id: 'run-1',
            routineId: 'rtn-1',
            scheduledFor: nowMs,
            attempt: 1,
            maxAttempts: 1,
            status: 'running',
            triggerKind: 'manual',
            retryable: null,
            summary: null,
            error: null,
            startedAt: nowMs,
            finishedAt: null,
          },
          pendingRetryAttempt: null,
        },
      ),
    ).toBe('running')

    // sortBotRoutines: dated active/running/retrying -> running manual -> active manual (updatedAt desc, name asc) -> paused/failed/completed
    const makeRow = (overrides: Partial<BotRoutine>): BotRoutine => ({
      id: 'rtn-x',
      botId: 'bot-1',
      name: 'Default',
      instructions: 'Do work',
      scheduleKind: 'cron',
      runAt: null,
      cronExpression: '0 9 * * *',
      enabled: true,
      nextRunAt: null,
      completedAt: null,
      failedAt: null,
      lastRunAt: null,
      lastRunStatus: null,
      lastRunError: null,
      lastRunSummary: null,
      scheduleRevision: 0,
      createdAt: 1000,
      updatedAt: 1000,
      status: 'active',
      humanSchedule: 'Every day at 09:00 (UTC)',
      timezone: 'UTC',
      activeRun: null,
      pendingRetryAttempt: null,
      maxAttempts: 3,
      ...overrides,
    })

    const sorted = sortBotRoutines([
      makeRow({ id: 'paused', name: 'Paused', enabled: false, status: 'paused', nextRunAt: null, updatedAt: 9000 }),
      makeRow({ id: 'completed', name: 'Completed', scheduleKind: 'once', enabled: false, completedAt: 8000, status: 'completed', updatedAt: 8000 }),
      makeRow({ id: 'failed', name: 'Failed', scheduleKind: 'once', enabled: false, failedAt: 7000, status: 'failed', updatedAt: 7000 }),
      makeRow({ id: 'manual-b', name: 'Beta manual', scheduleKind: 'manual', cronExpression: null, status: 'active', nextRunAt: null, updatedAt: 3000, maxAttempts: 1 }),
      makeRow({ id: 'manual-a', name: 'Alpha manual', scheduleKind: 'manual', cronExpression: null, status: 'active', nextRunAt: null, updatedAt: 3000, maxAttempts: 1 }),
      makeRow({ id: 'manual-newer', name: 'Newer manual', scheduleKind: 'manual', cronExpression: null, status: 'active', nextRunAt: null, updatedAt: 5000, maxAttempts: 1 }),
      makeRow({ id: 'manual-running', name: 'Running manual', scheduleKind: 'manual', cronExpression: null, status: 'running', nextRunAt: null, updatedAt: 2000, maxAttempts: 1 }),
      makeRow({ id: 'dated-retrying', name: 'Retrying cron', status: 'retrying', nextRunAt: nowMs + 60_000, pendingRetryAttempt: 2 }),
      makeRow({ id: 'dated-active', name: 'Active cron', status: 'active', nextRunAt: nowMs + 30_000 }),
    ])
    expect(sorted.map((r) => r.id)).toEqual([
      'dated-active',
      'dated-retrying',
      'manual-running',
      'manual-newer',
      'manual-a',
      'manual-b',
      'paused',
      'failed',
      'completed',
    ])
  })

  it('creates, runs repeatedly without retry, formats prompts/summaries, rejects set_routine_enabled, isolates scheduler, and supports bidirectional schedule conversions', async () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const clock = createFakeClock(Date.UTC(2026, 11, 26, 10, 0, 0))
    const sharedDb = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    const botsDb = openBotsDb(path.join(dir, 'bots.sqlite'))
    seedBot(botsDb, 'bot-ops', 'Ops')
    const eventBus = createEventBus()
    const jobs = createJobsService({
      db: sharedDb.rawDb,
      now: clock.now,
      timers: clock.timers,
      manual: true,
      retryPolicy: { jitterRatio: 0 },
    })

    const delivered: RoutineTriggerDispatchInput[] = []
    const queuedPrompts = new Map<string, Array<{ runId: string; triggerKind: RoutineTriggerDispatchInput['triggerKind'] }>>()
    const failureAlerts: BotRoutineFailureNotification[] = []
    const broadcasts: BotRoutinesChangedPayload[] = []
    eventBus.subscribe('bot.routines', (payload) => {
      broadcasts.push(payload)
    })

    const service = createRoutineService({
      getDb: () => botsDb,
      jobs,
      bots: {
        deliverRoutineTrigger: async (input) => {
          delivered.push(input)
          return { status: 'dispatched' }
        },
        hasQueuedRoutinePrompt: (botId, routineId) => (queuedPrompts.get(`${botId}:${routineId}`)?.length ?? 0) > 0,
        cancelQueuedRoutinePrompts: (botId, routineId, opts) => {
          const key = `${botId}:${routineId}`
          const list = queuedPrompts.get(key) ?? []
          const kept: typeof list = []
          const cancelledRunIds: string[] = []
          for (const item of list) {
            if (opts?.excludeManual && item.triggerKind === 'manual') {
              kept.push(item)
            } else {
              cancelledRunIds.push(item.runId)
            }
          }
          queuedPrompts.set(key, kept)
          return cancelledRunIds
        },
        getBotName: () => 'Ops',
      },
      getTimezone: () => 'Europe/London',
      eventBus,
      now: clock.now,
      onFailureNotification: (n) => failureAlerts.push(n),
    })

    const registry = new BotToolRegistry()
    service.registerTools(registry)
    const botCtx = { botId: 'bot-ops', profileIdentity: defaultBotProfileIdentity(), emit: () => undefined }
    const runTool = (name: string, args: Record<string, unknown>) =>
      registry.executeCatalogTool(name, args, botCtx)

    try {
      // 1. Create manual routine via create_routine tool
      const createRes = await runTool('create_routine', {
        name: 'Release preflight',
        instructions: 'Verify changelog, tag, and smoke checks.',
        schedule: { kind: 'manual' },
      })
      expect(createRes.isError).toBeFalsy()
      expect(createRes.text).toContain('Schedule: Manual (run on demand)')
      expect(createRes.text).toContain('Next run: none (manual)')
      const manualId = (createRes.details as { routine: BotRoutine }).routine.id
      const created = service.getRoutine('bot-ops', manualId)!
      expect(created).toMatchObject({
        scheduleKind: 'manual',
        runAt: null,
        cronExpression: null,
        nextRunAt: null,
        enabled: true,
        status: 'active',
        humanSchedule: 'Manual (run on demand)',
        maxAttempts: 1,
      })
      expect(jobs.getScheduled(routineSchedulerKey(manualId))).toBeNull()
      expect(resolveEffectiveRoutineNextRunAt(created, { timezone: 'Europe/London', nowMs: clock.now() })).toBeNull()

      // 2. get_routine and list_routines format manual routine accurately
      const listRes = await runTool('list_routines', {})
      expect(listRes.text).toContain('Schedule: Manual (run on demand)')
      expect(listRes.text).toContain('Next run: none (manual)')
      const getRes = await runTool('get_routine', { routineId: manualId })
      expect(getRes.text).toContain('Schedule: Manual (run on demand)')
      expect(getRes.text).toContain('Next run: none (manual)')
      expect(getRes.text).not.toContain('Cron:')

      // 3. set_routine_enabled / setRoutineEnabled rejects manual routines without mutation
      const disableToolRes = await runTool('set_routine_enabled', { routineId: manualId, enabled: false })
      expect(disableToolRes.isError).toBe(true)
      expect(disableToolRes.text).toMatch(/manual/i)
      expect(() => service.setRoutineEnabled('bot-ops', manualId, true)).toThrow(/manual/i)
      expect(botsDb.getRoutine(manualId)?.enabled).toBe(true)

      // 4. Run manual routine #1: fails with retryable: true -> NO retry scheduled or advertised, routine stays active!
      const run1Res = await runTool('run_routine_now', { routineId: manualId })
      expect(run1Res.isError).toBeFalsy()
      const trigger1 = delivered.at(-1)!
      expect(trigger1.attempt).toBe(1)
      expect(trigger1.maxAttempts).toBe(1)
      expect(trigger1.triggerKind).toBe('manual')
      expect(trigger1.text).toContain('Run: ' + trigger1.runId + ' (attempt 1 of 1)')
      expect(trigger1.text).toContain('Schedule: Manual (run on demand)')
      expect(trigger1.text).toContain('Next scheduled run: none (manual)')
      expect(trigger1.text).toContain('Trigger: manual run requested (on-demand routine; single attempt, no automatic retry).')
      expect(trigger1.text).not.toContain('does not shift the regular schedule')
      expect(trigger1.text).not.toContain('Note:')
      expect(trigger1.origin.nextScheduledFor).toBeNull()
      expect(trigger1.origin.scheduleLabel).toBe('Manual (run on demand)')

      // While running, status is 'running'
      expect(service.getRoutine('bot-ops', manualId)?.status).toBe('running')

      const failCompleteRes = await runTool('complete_routine', {
        routineId: manualId,
        runId: trigger1.runId,
        outcome: 'failed',
        error: 'Staging server unreachable',
        summary: 'Checked changelog; staging check failed',
        retryable: true,
      })
      expect(failCompleteRes.isError).toBeFalsy()
      expect(failCompleteRes.text).not.toMatch(/Retries follow fixed backoff/i)
      expect(failCompleteRes.text).toMatch(/No automatic retry/i)

      service.onRoutineTurnSettled(trigger1.runId, { aborted: false, manualAbort: false })
      const afterFail = service.getRoutine('bot-ops', manualId)!
      expect(afterFail.status).toBe('active')
      expect(afterFail.enabled).toBe(true)
      expect(afterFail.failedAt).toBeNull()
      expect(afterFail.completedAt).toBeNull()
      expect(afterFail.nextRunAt).toBeNull()
      expect(afterFail.lastRunStatus).toBe('failed')
      expect(afterFail.lastRunError).toBe('Staging server unreachable')
      expect(afterFail.lastRunSummary).toBe('Checked changelog; staging check failed')
      expect(botsDb.getRoutineRun(trigger1.runId)?.retryable).toBe(false)
      expect(jobs.getScheduled(routineSchedulerKey(manualId))).toBeNull()
      expect(failureAlerts).toEqual([])

      // 5. Run manual routine #2: succeeds -> stays active and runnable again
      clock.advanceBy(5_000)
      const run2 = await service.runRoutineNow('bot-ops', manualId, 'user')
      expect(run2.run.attempt).toBe(1)
      expect(run2.run.maxAttempts).toBe(1)
      const okCompleteRes = await runTool('complete_routine', {
        routineId: manualId,
        runId: run2.run.id,
        outcome: 'success',
        summary: 'All preflight checks green',
      })
      expect(okCompleteRes.isError).toBeFalsy()
      service.onRoutineTurnSettled(run2.run.id, { aborted: false, manualAbort: false })
      const afterOk = service.getRoutine('bot-ops', manualId)!
      expect(afterOk.status).toBe('active')
      expect(afterOk.completedAt).toBeNull()
      expect(afterOk.lastRunStatus).toBe('succeeded')
      expect(afterOk.lastRunSummary).toBe('All preflight checks green')
      expect(jobs.getScheduled(routineSchedulerKey(manualId))).toBeNull()

      // 6. Scheduler isolation: reconcileOnStartup, onTimezoneChanged, scheduleBootstrappedRoutines never schedule manual routines
      service.reconcileOnStartup()
      service.onTimezoneChanged('America/New_York')
      service.scheduleBootstrappedRoutines('bot-ops', [botsDb.getRoutine(manualId)!])
      expect(jobs.getScheduled(routineSchedulerKey(manualId))).toBeNull()
      expect(service.getRoutine('bot-ops', manualId)?.nextRunAt).toBeNull()

      // 7. Convert manual -> cron via update_routine: validates, enables, increments revision, schedules fire job
      const toCronRes = await runTool('update_routine', {
        routineId: manualId,
        schedule: { kind: 'cron', expression: '0 9 * * *' },
      })
      expect(toCronRes.isError).toBeFalsy()
      const asCron = service.getRoutine('bot-ops', manualId)!
      expect(asCron.scheduleKind).toBe('cron')
      expect(asCron.cronExpression).toBe('0 9 * * *')
      expect(asCron.enabled).toBe(true)
      expect(asCron.nextRunAt).not.toBeNull()
      expect(asCron.scheduleRevision).toBe(1)
      expect(jobs.getScheduled(routineSchedulerKey(manualId))).not.toBeNull()

      // 8. Pause the cron routine, then convert paused cron -> manual: forces enabled = true, cancels fire job,
      //    cancels queued non-manual runs while preserving active dispatched runs and queued manual Run now runs!
      service.setRoutineEnabled('bot-ops', manualId, false, 'user')
      expect(service.getRoutine('bot-ops', manualId)?.status).toBe('paused')

      // Simulate: 1 active dispatched run, 1 queued scheduled run, 1 queued manual Run now run
      const activeRun = botsDb.createRoutineRun({
        id: 'run-active-dispatched',
        routineId: manualId,
        scheduledFor: clock.now() + 100,
        attempt: 1,
        maxAttempts: 3,
        status: 'running',
        triggerKind: 'scheduled',
        startedAt: clock.now() + 100,
      })
      const queuedSchedRun = botsDb.createRoutineRun({
        id: 'run-queued-scheduled',
        routineId: manualId,
        scheduledFor: clock.now() + 200,
        attempt: 1,
        maxAttempts: 3,
        status: 'running',
        triggerKind: 'scheduled',
        startedAt: clock.now() + 200,
      })
      const queuedManualRun = botsDb.createRoutineRun({
        id: 'run-queued-manual',
        routineId: manualId,
        scheduledFor: clock.now() + 300,
        attempt: 1,
        maxAttempts: 1,
        status: 'running',
        triggerKind: 'manual',
        startedAt: clock.now() + 300,
      })
      queuedPrompts.set(`bot-ops:${manualId}`, [
        { runId: queuedSchedRun.id, triggerKind: 'scheduled' },
        { runId: queuedManualRun.id, triggerKind: 'manual' },
      ])

      const toManualRes = await runTool('update_routine', {
        routineId: manualId,
        schedule: { kind: 'manual' },
      })
      expect(toManualRes.isError).toBeFalsy()
      expect(toManualRes.text).toContain('Schedule: Manual (run on demand)')
      expect(toManualRes.text).toContain('Next run: none (manual)')

      const backToManual = service.getRoutine('bot-ops', manualId)!
      expect(backToManual.scheduleKind).toBe('manual')
      expect(backToManual.enabled).toBe(true)
      expect(backToManual.runAt).toBeNull()
      expect(backToManual.cronExpression).toBeNull()
      expect(backToManual.nextRunAt).toBeNull()
      expect(backToManual.completedAt).toBeNull()
      expect(backToManual.failedAt).toBeNull()
      expect(backToManual.scheduleRevision).toBe(2)
      expect(jobs.getScheduled(routineSchedulerKey(manualId))).toBeNull()

      // Queued scheduled run was cancelled without retry; active dispatched & queued manual runs untouched!
      expect(botsDb.getRoutineRun(queuedSchedRun.id)?.status).toBe('cancelled')
      expect(botsDb.getRoutineRun(queuedSchedRun.id)?.retryable).toBe(false)
      expect(botsDb.getRoutineRun(activeRun.id)?.status).toBe('running')
      expect(botsDb.getRoutineRun(queuedManualRun.id)?.status).toBe('running')
      expect(queuedPrompts.get(`bot-ops:${manualId}`)).toEqual([
        { runId: queuedManualRun.id, triggerKind: 'manual' },
      ])

      // Active run settles cleanly without scheduling any cron/retry fire job
      service.onRoutineTurnSettled(activeRun.id, { aborted: false, manualAbort: false })
      expect(botsDb.getRoutineRun(activeRun.id)?.status).toBe('failed') // completion_not_reported
      expect(jobs.getScheduled(routineSchedulerKey(manualId))).toBeNull()
      expect(service.getRoutine('bot-ops', manualId)?.nextRunAt).toBeNull()

      // 9. Convert manual -> once: validates future instant, enables, increments revision, schedules fire job
      const futureAt = new Date(clock.now() + 3600_000).toISOString()
      const { routine: asOnce } = service.updateRoutine(
        'bot-ops',
        manualId,
        { schedule: { kind: 'once', at: futureAt } },
        'user',
      )
      expect(asOnce.scheduleKind).toBe('once')
      expect(asOnce.enabled).toBe(true)
      expect(asOnce.nextRunAt).toBe(Date.parse(futureAt))
      expect(asOnce.scheduleRevision).toBe(3)
      expect(jobs.getScheduled(routineSchedulerKey(manualId))).not.toBeNull()
    } finally {
      jobs.shutdown()
      botsDb.close()
      sharedDb.close()
    }
  })
})
