import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { JobChangeEvent, JobsChangedPayload } from '../src/shared/jobs'
import { activityLog, clearActivity } from '../src/main/activity'
import { clearDatabaseAlerts } from '../src/main/db/alerts'
import { migrateDatabase } from '../src/main/db/migrator'
import {
  createSharedOpengitDb,
  OPENGIT_MIGRATIONS,
  OPENGIT_SCHEMA_VERSION,
  openOpengitDb,
} from '../src/main/db/opengitDb'
import { configureSqliteConnection, getUserVersion, openSqliteConnection } from '../src/main/db/sqlite'
import type { QueueTimerHandle, QueueTimers } from '../src/main/queueCore'
import { createJobsService, NonRetryableJobError } from '../src/main/jobs'

const tempDirs: string[] = []
const closeables: Array<() => void> = []

async function makeTempDir(prefix = 'opengit-jobs-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createFakeClock(initialMs = 1_700_000_000_000) {
  let current = initialMs
  let nextTimerId = 1
  const scheduled = new Map<number, { fireAt: number; fn: () => void }>()
  const microtasks: Array<() => void> = []

  const timers: QueueTimers = {
    setTimeout(fn, delayMs): QueueTimerHandle {
      const id = nextTimerId++
      const safeDelay = Math.max(0, Math.floor(delayMs))
      scheduled.set(id, { fireAt: current + safeDelay, fn })
      return { unref: () => undefined, ...({ __id: id } as object) }
    },
    clearTimeout(handle): void {
      const id = (handle as { __id?: number }).__id
      if (id !== undefined) scheduled.delete(id)
    },
    queueMicrotask(fn): void {
      microtasks.push(fn)
    },
  }

  function flushMicrotasks(): void {
    let guard = 0
    while (microtasks.length > 0) {
      guard += 1
      if (guard > 1000) throw new Error('Infinite microtask loop detected in fake clock')
      const batch = microtasks.splice(0)
      for (const fn of batch) fn()
    }
  }

  function advanceBy(ms: number): void {
    const target = current + ms
    while (true) {
      flushMicrotasks()
      let nextId: number | null = null
      let nextFireAt = Infinity
      for (const [id, entry] of scheduled) {
        if (entry.fireAt <= target && entry.fireAt < nextFireAt) {
          nextFireAt = entry.fireAt
          nextId = id
        }
      }
      if (nextId === null) break
      const entry = scheduled.get(nextId)!
      scheduled.delete(nextId)
      current = Math.max(current, entry.fireAt)
      entry.fn()
    }
    current = target
    flushMicrotasks()
  }

  return {
    now: () => current,
    setNow: (ms: number) => {
      current = ms
    },
    advanceBy,
    flushMicrotasks,
    timers,
    pendingTimers: () => [...scheduled.values()].sort((a, b) => a.fireAt - b.fireAt),
  }
}

async function openTestDb(clock?: () => number) {
  const dir = await makeTempDir()
  const dbPath = path.join(dir, 'opengit.sqlite')
  const handle = openOpengitDb(dbPath, { now: clock })
  closeables.push(() => handle.close())
  return { dir, dbPath, handle, db: handle.rawDb }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    try {
      close()
    } catch {
      // Ignore cleanup errors.
    }
  }
  clearActivity('application')
  clearDatabaseAlerts()
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('opengit.sqlite v3 -> v4 migration for jobs', () => {
  it('migrates an existing v3 opengit.sqlite to v4, preserves v3 data, and enforces jobs constraints and indexes', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')

    // Seed a real v3 database using migrations 1..3 only.
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'opengit', migrations: OPENGIT_MIGRATIONS.slice(0, 3) })
    expect(getUserVersion(raw)).toBe(3)
    raw
      .prepare('INSERT INTO event_streams (stream_id, kind, created_at) VALUES (?, ?, ?)')
      .run('stream-v3', 'cli_agent', 1000)
    raw
      .prepare(`
        INSERT INTO queue_messages (
          id, queue, payload, priority, available_at, state, attempts, max_attempts, created_at, updated_at
        ) VALUES ('qm-1', 'q', '{}', 0, 1000, 'queued', 0, 5, 1000, 1000)
      `)
      .run()
    raw.close()

    // Reopen through openOpengitDb -> upgrades v3 -> v4.
    const upgraded = openOpengitDb(dbPath)
    closeables.push(() => upgraded.close())
    expect(OPENGIT_SCHEMA_VERSION).toBeGreaterThanOrEqual(4)
    expect(upgraded.getSchemaVersion()).toBe(OPENGIT_SCHEMA_VERSION)
    expect(upgraded.getStream('stream-v3')).toEqual({ streamId: 'stream-v3', kind: 'cli_agent', createdAt: 1000 })
    const qm = upgraded.rawDb.prepare('SELECT id FROM queue_messages WHERE id = ?').get('qm-1')
    expect(qm?.id).toBe('qm-1')

    const indexes = upgraded.rawDb
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs' AND name LIKE 'idx_%' ORDER BY name ASC")
      .all()
      .map((row) => ({ name: String(row.name), sql: String(row.sql) }))
    expect(indexes.map((idx) => idx.name)).toEqual([
      'idx_jobs_claim',
      'idx_jobs_created_by_bot',
      'idx_jobs_created_by_kind',
      'idx_jobs_mutex_running',
      'idx_jobs_scheduler_queued',
      'idx_jobs_scheduler_running',
    ])
    expect(indexes.find((i) => i.name === 'idx_jobs_scheduler_queued')?.sql).toMatch(/UNIQUE INDEX/i)
    expect(indexes.find((i) => i.name === 'idx_jobs_scheduler_running')?.sql).toMatch(/UNIQUE INDEX/i)
    expect(indexes.find((i) => i.name === 'idx_jobs_mutex_running')?.sql).toMatch(/UNIQUE INDEX/i)

    // Invalid state violates CHECK constraint.
    expect(() =>
      upgraded.rawDb
        .prepare(`
          INSERT INTO jobs (id, kind, payload, state, priority, attempts, max_attempts, run_at, created_at, updated_at)
          VALUES ('bad-state', 'k', '{}', 'invalid', 0, 0, 3, 1000, 1000, 1000)
        `)
        .run(),
    ).toThrow(/CHECK constraint failed/i)

    // unique_key is globally unique including terminal rows.
    upgraded.rawDb
      .prepare(`
        INSERT INTO jobs (id, kind, payload, unique_key, state, priority, attempts, max_attempts, run_at, created_at, updated_at)
        VALUES ('j-done', 'k', '{}', 'uk-1', 'done', 0, 1, 3, 1000, 1000, 1000)
      `)
      .run()
    expect(() =>
      upgraded.rawDb
        .prepare(`
          INSERT INTO jobs (id, kind, payload, unique_key, state, priority, attempts, max_attempts, run_at, created_at, updated_at)
          VALUES ('j-dup', 'k', '{}', 'uk-1', 'queued', 0, 0, 3, 1000, 1000, 1000)
        `)
        .run(),
    ).toThrow(/UNIQUE constraint failed/i)

    // Partial unique indexes enforce <=1 queued and <=1 running per scheduler_key, and <=1 running per mutex_key.
    upgraded.rawDb
      .prepare(`
        INSERT INTO jobs (id, kind, payload, scheduler_key, state, priority, attempts, max_attempts, run_at, created_at, updated_at)
        VALUES ('sched-q1', 'k', '{}', 'sk-1', 'queued', 0, 0, 3, 1000, 1000, 1000)
      `)
      .run()
    upgraded.rawDb
      .prepare(`
        INSERT INTO jobs (id, kind, payload, scheduler_key, state, priority, attempts, max_attempts, run_at, created_at, updated_at)
        VALUES ('sched-r1', 'k', '{}', 'sk-1', 'running', 0, 1, 3, 1000, 1000, 1000)
      `)
      .run()
    expect(() =>
      upgraded.rawDb
        .prepare(`
          INSERT INTO jobs (id, kind, payload, scheduler_key, state, priority, attempts, max_attempts, run_at, created_at, updated_at)
          VALUES ('sched-q2', 'k', '{}', 'sk-1', 'queued', 0, 0, 3, 1000, 1000, 1000)
        `)
        .run(),
    ).toThrow(/UNIQUE constraint failed/i)
    expect(() =>
      upgraded.rawDb
        .prepare(`
          INSERT INTO jobs (id, kind, payload, scheduler_key, state, priority, attempts, max_attempts, run_at, created_at, updated_at)
          VALUES ('sched-r2', 'k', '{}', 'sk-1', 'running', 0, 1, 3, 1000, 1000, 1000)
        `)
        .run(),
    ).toThrow(/UNIQUE constraint failed/i)

    upgraded.rawDb
      .prepare(`
        INSERT INTO jobs (id, kind, payload, mutex_key, state, priority, attempts, max_attempts, run_at, created_at, updated_at)
        VALUES ('m-r1', 'k', '{}', 'mk-1', 'running', 0, 1, 3, 1000, 1000, 1000)
      `)
      .run()
    expect(() =>
      upgraded.rawDb
        .prepare(`
          INSERT INTO jobs (id, kind, payload, mutex_key, state, priority, attempts, max_attempts, run_at, created_at, updated_at)
          VALUES ('m-r2', 'k', '{}', 'mk-1', 'running', 0, 1, 3, 1000, 1000, 1000)
        `)
        .run(),
    ).toThrow(/UNIQUE constraint failed/i)
  })
})

describe('jobs service: uniqueKey, schedule, mutexKey, priority, concurrency', () => {
  it('enforces global uniqueKey idempotency (including terminal rows), rejects kind collisions, and allows reuse after pruning', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const jobs = createJobsService({ db, now: clock.now, timers: clock.timers, manual: true })
    closeables.push(() => jobs.shutdown())

    jobs.register('attachment.extract', {
      label: 'Extract attachment',
      handler: async () => ({ pages: 3 }),
    })
    jobs.register('attachment.describe', {
      label: 'Describe attachment',
      handler: async () => ({ summary: 'ok' }),
    })
    jobs.start()

    const first = jobs.enqueue('attachment.extract', { id: 'a1' }, { uniqueKey: 'extract:a1', priority: 1 })
    expect(first.created).toBe(true)
    expect(first.job.uniqueKey).toBe('extract:a1')

    // Re-enqueue with same key while queued returns existing row without mutating payload/priority.
    const dupQueued = jobs.enqueue('attachment.extract', { id: 'mutated' }, { uniqueKey: 'extract:a1', priority: 99 })
    expect(dupQueued.created).toBe(false)
    expect(dupQueued.job.id).toBe(first.job.id)
    expect(dupQueued.job.payload).toEqual({ id: 'a1' })
    expect(dupQueued.job.priority).toBe(1)

    // Kind mismatch on same uniqueKey is a validation error.
    expect(() =>
      jobs.enqueue('attachment.describe', { id: 'a1' }, { uniqueKey: 'extract:a1' }),
    ).toThrow(/already exists with kind/i)

    // Run to terminal `done`: uniqueKey STILL returns { created: false } without mutating.
    expect(jobs.pump()).toBe(1)
    await jobs.waitForIdle()
    expect(jobs.getByUniqueKey('extract:a1')?.state).toBe('done')

    const dupDone = jobs.enqueue('attachment.extract', { id: 'again' }, { uniqueKey: 'extract:a1' })
    expect(dupDone.created).toBe(false)
    expect(dupDone.job.id).toBe(first.job.id)
    expect(dupDone.job.state).toBe('done')

    // Prune after 7+ days -> uniqueKey becomes reusable.
    clock.advanceBy(8 * 24 * 60 * 60 * 1000)
    const pruned = jobs.pruneRetention()
    expect(pruned.deletedByAge).toBe(1)
    expect(jobs.getByUniqueKey('extract:a1')).toBeNull()

    const reused = jobs.enqueue('attachment.extract', { id: 'a1-fresh' }, { uniqueKey: 'extract:a1' })
    expect(reused.created).toBe(true)
    expect(reused.job.id).not.toBe(first.job.id)
  })

  it('upserts queued jobs via schedule() and enforces <=1 queued + <=1 running per schedulerKey', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const jobs = createJobsService({ db, now: clock.now, timers: clock.timers, manual: true })
    closeables.push(() => jobs.shutdown())

    const firstGate = deferred<void>()
    const runs: Array<{ seq: number; attempt: number }> = []
    jobs.register<{ seq: number; botId: string }>('session.compact', {
      label: 'Compact session',
      concurrency: 4,
      mutexKey: (p) => `bot:${p.botId}`,
      handler: async (payload, ctx) => {
        runs.push({ seq: payload.seq, attempt: ctx.attempt })
        if (payload.seq === 2) {
          await firstGate.promise
        }
        return { compacted: payload.seq }
      },
    })
    jobs.start()

    // Initial schedule creates a queued job with handler-derived mutexKey.
    const s1 = jobs.schedule('session.compact', { seq: 1, botId: 'b1' }, {
      schedulerKey: 'compact:b1',
      runAt: clock.now() + 10_000,
    })
    expect(s1.created).toBe(true)
    expect(s1.job.mutexKey).toBe('bot:b1')
    expect(jobs.getScheduled('compact:b1')?.id).toBe(s1.job.id)

    // Sliding upsert updates the existing queued job in-place.
    const s2 = jobs.schedule('session.compact', { seq: 2, botId: 'b1' }, {
      schedulerKey: 'compact:b1',
      runAt: clock.now() + 5_000,
    })
    expect(s2.created).toBe(false)
    expect(s2.job.id).toBe(s1.job.id)
    expect(s2.job.payload).toEqual({ seq: 2, botId: 'b1' })
    expect(s2.job.runAt).toBe(clock.now() + 5_000)

    // Not eligible yet before runAt.
    expect(jobs.pump()).toBe(0)
    const scheduledSummary = jobs.listSummaries()[0]
    expect(scheduledSummary.waitingReason).toEqual({ type: 'scheduled', runAt: clock.now() + 5_000 })

    // Advance to runAt and claim -> running.
    clock.advanceBy(5_000)
    expect(jobs.pump()).toBe(1)
    expect(jobs.get(s2.job.id)?.state).toBe('running')
    expect(jobs.getScheduled('compact:b1')).toBeNull()

    // Schedule again while first run is in-flight -> creates a queued follow-up (<=1 running + <=1 queued).
    const s3 = jobs.schedule('session.compact', { seq: 3, botId: 'b1' }, {
      schedulerKey: 'compact:b1',
      runAt: clock.now(),
    })
    expect(s3.created).toBe(true)
    expect(s3.job.id).not.toBe(s2.job.id)
    expect(jobs.getScheduled('compact:b1')?.id).toBe(s3.job.id)

    // Another schedule while running updates that queued follow-up rather than inserting a third row.
    const s4 = jobs.schedule('session.compact', { seq: 4, botId: 'b1' }, {
      schedulerKey: 'compact:b1',
      runAt: clock.now(),
    })
    expect(s4.created).toBe(false)
    expect(s4.job.id).toBe(s3.job.id)

    // Pumping while the first run is active must NOT start the follow-up concurrently.
    expect(jobs.pump()).toBe(0)
    expect(runs).toEqual([{ seq: 2, attempt: 1 }])

    // Release first run -> now follow-up can run.
    firstGate.resolve()
    await jobs.waitForIdle()
    expect(jobs.pump()).toBe(1)
    await jobs.waitForIdle()
    expect(runs).toEqual([
      { seq: 2, attempt: 1 },
      { seq: 4, attempt: 1 },
    ])
  })

  it('serializes jobs sharing a mutexKey FIFO and reports waiting-on-mutex reason in summaries', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const jobs = createJobsService({ db, now: clock.now, timers: clock.timers, manual: true })
    closeables.push(() => jobs.shutdown())

    const gate1 = deferred<void>()
    const order: string[] = []
    jobs.register<{ name: string }>('repo.index', {
      label: 'Index repository',
      concurrency: 4,
      describeTarget: (p) => p.name,
      handler: async (p) => {
        order.push(`start:${p.name}`)
        if (p.name === 'first') await gate1.promise
        order.push(`end:${p.name}`)
      },
    })
    jobs.start()

    const j1 = jobs.enqueue('repo.index', { name: 'first' }, { mutexKey: 'repo:/tmp/a' }).job
    clock.advanceBy(10)
    const j2 = jobs.enqueue('repo.index', { name: 'second' }, { mutexKey: 'repo:/tmp/a' }).job
    clock.advanceBy(10)
    const j3 = jobs.enqueue('repo.index', { name: 'other-repo' }, { mutexKey: 'repo:/tmp/b' }).job

    // Claiming starts j1 and j3 concurrently, skipping j2 due to mutex conflict.
    expect(jobs.pump()).toBe(2)
    expect(jobs.get(j1.id)?.state).toBe('running')
    expect(jobs.get(j2.id)?.state).toBe('queued')
    expect(jobs.get(j3.id)?.state).toBe('running')

    const summaries = jobs.listSummaries({ states: ['queued'] })
    expect(summaries).toHaveLength(1)
    expect(summaries[0].id).toBe(j2.id)
    expect(summaries[0].waitingReason).toEqual({ type: 'mutex', mutexKey: 'repo:/tmp/a' })

    gate1.resolve()
    await jobs.waitForIdle()
    expect(jobs.pump()).toBe(1)
    await jobs.waitForIdle()

    expect(order).toEqual(['start:first', 'start:other-repo', 'end:other-repo', 'end:first', 'start:second', 'end:second'])
    expect(jobs.get(j2.id)?.state).toBe('done')
  })

  it('claims by priority DESC, run_at ASC, created_at ASC and enforces per-kind and global concurrency caps', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const jobs = createJobsService({
      db,
      now: clock.now,
      timers: clock.timers,
      globalConcurrency: 3,
      manual: true,
    })
    closeables.push(() => jobs.shutdown())

    const gates = new Map<string, ReturnType<typeof deferred<void>>>()
    const startedOrder: string[] = []

    const makeHandler = (name: string) => ({
      label: name,
      concurrency: 2,
      handler: async (p: { tag: string }) => {
        startedOrder.push(p.tag)
        const g = gates.get(p.tag)
        if (g) await g.promise
      },
    })

    jobs.register('kind.a', makeHandler('Kind A'))
    jobs.register('kind.b', makeHandler('Kind B'))
    jobs.start()

    for (const tag of ['a-low', 'a-hi-late', 'a-hi-early', 'a-third', 'b-1', 'b-2']) {
      gates.set(tag, deferred<void>())
    }

    const base = clock.now()
    jobs.enqueue('kind.a', { tag: 'a-low' }, { priority: 0, runAt: base })
    clock.advanceBy(1)
    jobs.enqueue('kind.a', { tag: 'a-hi-late' }, { priority: 10, runAt: base + 5 })
    clock.advanceBy(1)
    jobs.enqueue('kind.a', { tag: 'a-hi-early' }, { priority: 10, runAt: base })
    clock.advanceBy(1)
    jobs.enqueue('kind.a', { tag: 'a-third' }, { priority: 9, runAt: base })
    clock.advanceBy(1)
    jobs.enqueue('kind.b', { tag: 'b-1' }, { priority: 5, runAt: base })
    clock.advanceBy(1)
    jobs.enqueue('kind.b', { tag: 'b-2' }, { priority: 4, runAt: base })

    clock.setNow(base + 10)
    // Global cap is 3, per-kind cap is 2:
    // Order among ready: a-hi-early (10, base), a-hi-late (10, base+5), a-third (9 -> blocked by kind.a cap 2!), b-1 (5), b-2 (4 -> blocked by global cap 3!).
    expect(jobs.pump()).toBe(3)
    expect(startedOrder).toEqual(['a-hi-early', 'a-hi-late', 'b-1'])
    expect(jobs.inFlightCount()).toBe(3)
    expect(jobs.pump()).toBe(0)

    // Complete one kind.a job -> a-third starts (now global 3: a-hi-late, b-1, a-third).
    gates.get('a-hi-early')!.resolve()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(jobs.pump()).toBe(1)
    expect(startedOrder).toEqual(['a-hi-early', 'a-hi-late', 'b-1', 'a-third'])

    // Release all remaining.
    for (const g of gates.values()) g.resolve()
    await jobs.waitForIdle()
    expect(jobs.pump()).toBe(2)
    await jobs.waitForIdle()
    expect(startedOrder).toEqual(['a-hi-early', 'a-hi-late', 'b-1', 'a-third', 'b-2', 'a-low'])
  })
})

describe('jobs service: retries, defer, timeout, non-retryable, skip, and retry()', () => {
  it('retries with exponential backoff until maxAttempts -> failed, logs activity error, and supports manual retry()', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const jobs = createJobsService({
      db,
      now: clock.now,
      timers: clock.timers,
      retryPolicy: { baseDelayMs: 1_000, factor: 2, maxDelayMs: 10_000, jitterRatio: 0 },
      manual: true,
    })
    closeables.push(() => jobs.shutdown())

    let shouldFail = true
    const attemptsSeen: number[] = []
    jobs.register<{ botName: string; filename: string }>('attachment.extract', {
      label: 'Extract attachment',
      maxAttempts: 3,
      handler: async (_payload, ctx) => {
        attemptsSeen.push(ctx.attempt)
        if (shouldFail) {
          throw new Error('extract failed with token ghp_1234567890abcdefghijklmnop')
        }
        return { summary: 'Extracted 12 KB' }
      },
    })
    jobs.start()

    const { job } = jobs.enqueue('attachment.extract', { botName: 'Ops', filename: 'spec.pdf' })

    // Attempt 1 fails -> requeued with 1000ms backoff.
    expect(jobs.pump()).toBe(1)
    await jobs.waitForIdle()
    const after1 = jobs.get(job.id)!
    expect(after1.state).toBe('queued')
    expect(after1.attempts).toBe(1)
    expect(after1.runAt).toBe(clock.now() + 1_000)
    expect(after1.lastError).not.toContain('ghp_1234567890abcdefghijklmnop')

    // Too early -> not claimed.
    clock.advanceBy(999)
    expect(jobs.pump()).toBe(0)

    // Attempt 2 fails -> requeued with 2000ms backoff.
    clock.advanceBy(1)
    expect(jobs.pump()).toBe(1)
    await jobs.waitForIdle()
    const after2 = jobs.get(job.id)!
    expect(after2.state).toBe('queued')
    expect(after2.attempts).toBe(2)
    expect(after2.runAt).toBe(clock.now() + 2_000)

    // Attempt 3 fails -> terminal failed + recorded in application activity log.
    clock.advanceBy(2_000)
    expect(jobs.pump()).toBe(1)
    await jobs.waitForIdle()
    const after3 = jobs.get(job.id)!
    expect(after3.state).toBe('failed')
    expect(after3.attempts).toBe(3)
    expect(after3.finishedAt).toBe(clock.now())
    expect(attemptsSeen).toEqual([1, 2, 3])

    const appActivity = activityLog('application')
    expect(
      appActivity.some(
        (entry) =>
          !entry.ok &&
          entry.label === 'Background job failed: Extract attachment' &&
          entry.detail.includes('Ops · spec.pdf') &&
          !entry.error.includes('ghp_1234567890abcdefghijklmnop'),
      ),
    ).toBe(true)

    // Manual retry resets attempts to 0 on the same row and re-runs cleanly.
    shouldFail = false
    const retried = jobs.retry(job.id)
    expect(retried.id).toBe(job.id)
    expect(retried.state).toBe('queued')
    expect(retried.attempts).toBe(0)
    expect(retried.lastError).toBeNull()

    // Retrying while queued is rejected.
    expect(() => jobs.retry(job.id)).toThrow(/cannot retry job/i)

    expect(jobs.pump()).toBe(1)
    await jobs.waitForIdle()
    const finalJob = jobs.get(job.id)!
    expect(finalJob.state).toBe('done')
    expect(finalJob.attempts).toBe(1)
    expect(finalJob.result).toEqual({ summary: 'Extracted 12 KB' })

    // Done jobs can also be manually retried.
    const retriedDone = jobs.retry(job.id)
    expect(retriedDone.state).toBe('queued')
    expect(retriedDone.attempts).toBe(0)
    expect(retriedDone.result).toBeNull()
  })

  it('requeues via ctx.defer without consuming an attempt (supporting both delayMs and epoch runAt)', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const jobs = createJobsService({ db, now: clock.now, timers: clock.timers, manual: true })
    closeables.push(() => jobs.shutdown())

    let calls = 0
    const attemptsSeen: number[] = []
    jobs.register('defer.test', {
      label: 'Deferrable job',
      maxAttempts: 2,
      handler: async (_payload, ctx) => {
        calls += 1
        attemptsSeen.push(ctx.attempt)
        if (calls === 1) {
          ctx.defer(5_000)
          return
        }
        if (calls === 2) {
          ctx.defer(clock.now() + 8_000)
          return
        }
        return { doneOnCall: calls }
      },
    })
    jobs.start()

    const { job } = jobs.enqueue('defer.test', {})

    // Call 1 defers by 5000ms -> attempts returns to 0.
    expect(jobs.pump()).toBe(1)
    await jobs.waitForIdle()
    expect(jobs.get(job.id)?.state).toBe('queued')
    expect(jobs.get(job.id)?.attempts).toBe(0)
    expect(jobs.get(job.id)?.runAt).toBe(clock.now() + 5_000)

    // Call 2 defers by absolute epoch timestamp -> attempts still 0.
    clock.advanceBy(5_000)
    expect(jobs.pump()).toBe(1)
    await jobs.waitForIdle()
    expect(jobs.get(job.id)?.state).toBe('queued')
    expect(jobs.get(job.id)?.attempts).toBe(0)
    expect(jobs.get(job.id)?.runAt).toBe(clock.now() + 8_000)

    // Call 3 succeeds on attempt 1!
    clock.advanceBy(8_000)
    expect(jobs.pump()).toBe(1)
    await jobs.waitForIdle()
    expect(jobs.get(job.id)?.state).toBe('done')
    expect(jobs.get(job.id)?.attempts).toBe(1)
    expect(attemptsSeen).toEqual([1, 1, 1])
  })

  it('aborts handlers exceeding timeoutMs and retries or fails', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const jobs = createJobsService({
      db,
      now: clock.now,
      timers: clock.timers,
      retryPolicy: { baseDelayMs: 500, factor: 2, maxDelayMs: 5_000, jitterRatio: 0 },
      manual: true,
    })
    closeables.push(() => jobs.shutdown())

    let observedAbort = false
    jobs.register('slow.job', {
      label: 'Slow job',
      timeoutMs: 1_000,
      maxAttempts: 2,
      handler: async (_payload, ctx) => {
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              observedAbort = true
              resolve()
            },
            { once: true },
          )
        })
      },
    })
    jobs.start()

    const { job } = jobs.enqueue('slow.job', {})
    expect(jobs.pump()).toBe(1)
    expect(jobs.get(job.id)?.state).toBe('running')

    clock.advanceBy(1_000)
    await jobs.waitForIdle()

    expect(observedAbort).toBe(true)
    const afterTimeout = jobs.get(job.id)!
    expect(afterTimeout.state).toBe('queued')
    expect(afterTimeout.attempts).toBe(1)
    expect(afterTimeout.lastError).toMatch(/timed out/i)
    expect(afterTimeout.runAt).toBe(clock.now() + 500)
  })

  it('fails immediately on NonRetryableJobError and finishes cleanly on skip result', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const jobs = createJobsService({ db, now: clock.now, timers: clock.timers, manual: true })
    closeables.push(() => jobs.shutdown())

    let nonRetryCalls = 0
    jobs.register<{ mode: 'non-retryable' | 'skip' }>('edge.job', {
      label: 'Edge job',
      maxAttempts: 5,
      handler: async (payload) => {
        if (payload.mode === 'non-retryable') {
          nonRetryCalls += 1
          throw new NonRetryableJobError('Unsupported file format')
        }
        return { skipped: true as const, reason: 'Target attachment deleted' }
      },
    })
    jobs.start()

    const bad = jobs.enqueue('edge.job', { mode: 'non-retryable' }).job
    const skipped = jobs.enqueue('edge.job', { mode: 'skip' }).job

    expect(jobs.pump()).toBe(1) // concurrency=1
    await jobs.waitForIdle()
    expect(jobs.pump()).toBe(1)
    await jobs.waitForIdle()

    expect(nonRetryCalls).toBe(1)
    expect(jobs.get(bad.id)?.state).toBe('failed')
    expect(jobs.get(bad.id)?.attempts).toBe(1)
    expect(jobs.get(bad.id)?.lastError).toContain('Unsupported file format')

    expect(jobs.get(skipped.id)?.state).toBe('done')
    const summaries = jobs.listSummaries()
    expect(summaries.find((s) => s.id === skipped.id)?.resultSummary).toBe('Skipped: Target attachment deleted')
  })
})

describe('jobs service: recovery, shutdown, cancellation, retention, unknown kinds, events, leases, degraded mode', () => {
  it('recovers orphaned running rows on startup and marks exhausted rows as failed (Interrupted)', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)

    const t = clock.now() - 10_000
    db.prepare(`
      INSERT INTO jobs (id, kind, payload, state, priority, attempts, max_attempts, run_at, started_at, lease_until, claimed_by, created_at, updated_at)
      VALUES
        ('orphan-recover', 'work', '{}', 'running', 0, 1, 3, ?, ?, ?, 'dead-proc:1', ?, ?),
        ('orphan-exhausted', 'work', '{}', 'running', 0, 3, 3, ?, ?, ?, 'dead-proc:2', ?, ?)
    `).run(t, t, t + 30_000, t, t, t, t, t + 30_000, t, t)

    const ran: string[] = []
    const jobs = createJobsService({ db, now: clock.now, timers: clock.timers, manual: true })
    closeables.push(() => jobs.shutdown())
    jobs.register('work', {
      label: 'Work',
      handler: async (_p, ctx) => {
        ran.push(`${ctx.jobId}:${ctx.attempt}`)
      },
    })

    const recovery = jobs.start()
    expect(recovery.recovered).toBe(1)
    expect(recovery.failed).toBe(1)
    expect(jobs.get('orphan-recover')?.state).toBe('queued')
    expect(jobs.get('orphan-recover')?.claimedBy).toBeNull()
    expect(jobs.get('orphan-exhausted')?.state).toBe('failed')
    expect(jobs.get('orphan-exhausted')?.lastError).toBe('Interrupted')
    expect(activityLog('application').some((e) => !e.ok && e.detail.includes('orphan-exhausted'))).toBe(true)

    expect(jobs.pump()).toBe(1)
    await jobs.waitForIdle()
    expect(ran).toEqual(['orphan-recover:2'])
    expect(jobs.get('orphan-recover')?.state).toBe('done')
  })

  it('aborts running handlers and requeues in-flight jobs on graceful shutdown preserving attempts', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const jobs = createJobsService({ db, now: clock.now, timers: clock.timers, manual: true })

    let aborted = false
    jobs.register('long.task', {
      label: 'Long task',
      handler: async (_p, ctx) => {
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              aborted = true
              resolve()
            },
            { once: true },
          )
        })
      },
    })
    jobs.start()

    const { job } = jobs.enqueue('long.task', {})
    expect(jobs.pump()).toBe(1)
    expect(jobs.get(job.id)?.state).toBe('running')
    expect(jobs.get(job.id)?.attempts).toBe(1)

    jobs.shutdown()
    expect(aborted).toBe(true)

    // Verify directly in SQLite that the row was requeued with attempts still 1 and cleared lease/claimed_by.
    const row = db
      .prepare('SELECT state, attempts, claimed_by, lease_until FROM jobs WHERE id = ?')
      .get(job.id) as { state: string; attempts: number; claimed_by: string | null; lease_until: number | null }
    expect(row).toEqual({
      state: 'queued',
      attempts: 1,
      claimed_by: null,
      lease_until: null,
    })
  })

  it('cancels queued, running (aborting signal first), scheduled, and uniqueKey jobs', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const jobs = createJobsService({ db, now: clock.now, timers: clock.timers, manual: true })
    closeables.push(() => jobs.shutdown())

    const runGate = deferred<void>()
    let signalAbortedOnCancel = false
    jobs.register('cancel.work', {
      label: 'Cancellable work',
      handler: async (_p, ctx) => {
        ctx.signal.addEventListener('abort', () => {
          signalAbortedOnCancel = true
        })
        await runGate.promise
        return { shouldNotOverwrite: true }
      },
    })
    jobs.start()

    const runningJob = jobs.enqueue('cancel.work', {}, { mutexKey: 'm-cancel' }).job
    const queuedJob = jobs.enqueue('cancel.work', {}, { mutexKey: 'm-cancel' }).job
    const uniqueJob = jobs.enqueue('cancel.work', {}, { uniqueKey: 'u-cancel', runAt: clock.now() + 60_000 }).job
    const scheduledJob = jobs.schedule('cancel.work', {}, { schedulerKey: 's-cancel', runAt: clock.now() + 60_000 }).job

    expect(jobs.pump()).toBe(1)
    expect(jobs.get(runningJob.id)?.state).toBe('running')

    // Cancel running job -> aborts signal and transitions row to cancelled.
    const cancelledRunning = jobs.cancel(runningJob.id)
    expect(signalAbortedOnCancel).toBe(true)
    expect(cancelledRunning?.state).toBe('cancelled')

    // Even when handler resolves afterward, fencing keeps state 'cancelled'.
    runGate.resolve()
    await jobs.waitForIdle()
    expect(jobs.get(runningJob.id)?.state).toBe('cancelled')
    expect(jobs.get(runningJob.id)?.result).toBeNull()

    // Cancel queued, scheduled, and uniqueKey jobs.
    expect(jobs.cancel(queuedJob.id)?.state).toBe('cancelled')
    expect(jobs.cancelScheduled('s-cancel')?.id).toBe(scheduledJob.id)
    expect(jobs.get(scheduledJob.id)?.state).toBe('cancelled')
    expect(jobs.getScheduled('s-cancel')).toBeNull()
    expect(jobs.cancelByUniqueKey('u-cancel')?.id).toBe(uniqueJob.id)
    expect(jobs.get(uniqueJob.id)?.state).toBe('cancelled')
  })

  it('prunes terminal rows by age and per-kind cap while preserving queued and running jobs', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const jobs = createJobsService({
      db,
      now: clock.now,
      timers: clock.timers,
      retention: { enabled: false },
      manual: true,
    })
    closeables.push(() => jobs.shutdown())

    const runGate = deferred<void>()
    jobs.register<{ hold?: boolean }>('prune.kind', {
      label: 'Prune kind',
      handler: async (p) => {
        if (p.hold) await runGate.promise
      },
    })
    jobs.start()

    // Create 5 terminal jobs at different times.
    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const { job } = jobs.enqueue('prune.kind', {})
      ids.push(job.id)
      expect(jobs.pump()).toBe(1)
      await jobs.waitForIdle()
      clock.advanceBy(1_000)
    }

    // Create 1 running and 1 queued job (both old timestamps won't be pruned).
    const activeRunning = jobs.enqueue('prune.kind', { hold: true }).job
    expect(jobs.pump()).toBe(1)
    const activeQueued = jobs.enqueue('prune.kind', {}).job

    // Prune keeping at most 2 per kind -> deletes the 3 oldest terminal rows only.
    const countPrune = jobs.pruneRetention({ maxAgeMs: 365 * 24 * 60 * 60 * 1000, maxPerKind: 2 })
    expect(countPrune.deletedByCount).toBe(3)
    expect(jobs.get(ids[0])).toBeNull()
    expect(jobs.get(ids[1])).toBeNull()
    expect(jobs.get(ids[2])).toBeNull()
    expect(jobs.get(ids[3])?.state).toBe('done')
    expect(jobs.get(ids[4])?.state).toBe('done')
    expect(jobs.get(activeRunning.id)?.state).toBe('running')
    expect(jobs.get(activeQueued.id)?.state).toBe('queued')

    // Advance 8 days -> age pruning removes remaining 2 terminal rows, still preserving running + queued.
    clock.advanceBy(8 * 24 * 60 * 60 * 1000)
    const agePrune = jobs.pruneRetention({ maxAgeMs: 7 * 24 * 60 * 60 * 1000, maxPerKind: 500 })
    expect(agePrune.deletedByAge).toBe(2)
    expect(jobs.get(ids[3])).toBeNull()
    expect(jobs.get(ids[4])).toBeNull()
    expect(jobs.get(activeRunning.id)?.state).toBe('running')
    expect(jobs.get(activeQueued.id)?.state).toBe('queued')

    runGate.resolve()
    await jobs.waitForIdle()
  })

  it('keeps unknown job kinds queued without failing and runs them once registered', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const jobs = createJobsService({ db, now: clock.now, timers: clock.timers, manual: true })
    closeables.push(() => jobs.shutdown())

    jobs.start()
    const { job } = jobs.enqueue('future.kind', { target: 'item-1' })

    expect(jobs.pump()).toBe(0)
    expect(jobs.get(job.id)?.state).toBe('queued')
    expect(jobs.listSummaries()[0].waitingReason).toEqual({ type: 'unknown-kind', kind: 'future.kind' })
    // Idle timer should not spin on unknown kinds.
    expect(jobs.getNextScheduledWakeAt()).toBeNull()

    // Registering handler later lets the queued job execute cleanly.
    jobs.register('future.kind', {
      label: 'Future kind',
      handler: async () => ({ summary: 'ran' }),
    })
    expect(jobs.pump()).toBe(1)
    await jobs.waitForIdle()
    expect(jobs.get(job.id)?.state).toBe('done')
  })

  it('emits jobs:changed broadcasts and job.changed event-bus notifications with listener error isolation', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const broadcasts: JobsChangedPayload[] = []
    const busEvents: Array<{ topic: string; event: JobChangeEvent }> = []

    const jobs = createJobsService({
      db,
      now: clock.now,
      timers: clock.timers,
      manual: true,
      onChanged: (payload) => broadcasts.push(payload),
      eventBus: {
        publish(topic, event) {
          busEvents.push({ topic, event })
        },
      },
    })
    closeables.push(() => jobs.shutdown())

    jobs.onJobChange(() => {
      throw new Error('listener boom')
    })

    jobs.register('notify.kind', {
      label: 'Notify job',
      handler: async () => ({ summary: 'ok' }),
    })
    jobs.start()

    jobs.enqueue('notify.kind', { target: 'doc.md' })
    expect(jobs.pump()).toBe(1)
    await jobs.waitForIdle()

    expect(busEvents.map((e) => `${e.topic}:${e.event.type}`)).toEqual([
      'job.changed:enqueued',
      'job.changed:claimed',
      'job.changed:done',
    ])
    expect(broadcasts.length).toBeGreaterThanOrEqual(3)
    expect(broadcasts.at(-1)?.jobs[0]?.state).toBe('done')
    expect(broadcasts.at(-1)?.jobs[0]?.target).toBe('doc.md')
  })

  it('integrates with queue-core leases: reclaims expired leases automatically via wake-up timer and renews healthy leases via heartbeat', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)

    // Part 1: lease expiry reclaim (with autoExtendLease disabled so the first attempt lets its lease expire).
    let attemptCount = 0
    const hangFirst = deferred<void>()
    const jobs = createJobsService({
      db,
      now: clock.now,
      timers: clock.timers,
      defaultLeaseMs: 1_000,
      autoExtendLease: false,
      retention: { enabled: false },
    })
    closeables.push(() => jobs.shutdown())

    jobs.register('lease.reclaim', {
      label: 'Lease reclaim test',
      concurrency: 2,
      maxAttempts: 3,
      handler: async (_p, ctx) => {
        attemptCount += 1
        if (ctx.attempt === 1) {
          await hangFirst.promise
          return { stale: true }
        }
        return { reclaimed: true }
      },
    })
    jobs.start()

    const { job } = jobs.enqueue('lease.reclaim', {})
    clock.flushMicrotasks()
    expect(jobs.get(job.id)?.state).toBe('running')
    expect(jobs.get(job.id)?.attempts).toBe(1)

    // Advance past lease expiry (1000ms): wake-up timer fires, reclaims expired lease, and claims attempt 2!
    clock.advanceBy(1_000)
    // Flush microtasks for attempt 2 (attempt 1 is still deliberately hung on hangFirst).
    await Promise.resolve()
    await Promise.resolve()
    expect(attemptCount).toBe(2)
    expect(jobs.get(job.id)?.state).toBe('done')
    expect(jobs.get(job.id)?.result).toEqual({ reclaimed: true })

    // Resolving the stale attempt 1 promise must not overwrite the completed result.
    hangFirst.resolve()
    await jobs.waitForIdle()
    expect(jobs.get(job.id)?.state).toBe('done')
    expect(jobs.get(job.id)?.result).toEqual({ reclaimed: true })

    // Part 2: automatic lease heartbeat keeps a long-running job from expiring past defaultLeaseMs.
    const { db: db2 } = await openTestDb(clock.now)
    const hbGate = deferred<void>()
    const jobsHb = createJobsService({
      db: db2,
      now: clock.now,
      timers: clock.timers,
      defaultLeaseMs: 900,
      autoExtendLease: true,
      retention: { enabled: false },
    })
    closeables.push(() => jobsHb.shutdown())

    jobsHb.register('lease.heartbeat', {
      label: 'Heartbeat job',
      handler: async () => {
        await hbGate.promise
        return { alive: true }
      },
    })
    jobsHb.start()

    const hbJob = jobsHb.enqueue('lease.heartbeat', {}).job
    clock.flushMicrotasks()
    const initialLease = jobsHb.get(hbJob.id)?.leaseUntil ?? 0

    // Advance well past initial 900ms lease in steps so heartbeats renew every 300ms.
    clock.advanceBy(300)
    clock.advanceBy(300)
    clock.advanceBy(300)
    clock.advanceBy(300)
    const renewed = jobsHb.get(hbJob.id)!
    expect(renewed.state).toBe('running')
    expect(renewed.attempts).toBe(1)
    expect(renewed.leaseUntil).toBeGreaterThan(initialLease)

    hbGate.resolve()
    await jobsHb.waitForIdle()
    expect(jobsHb.get(hbJob.id)?.state).toBe('done')
  })

  it('handles degraded opengit.sqlite safely without crashing on reads and rejects writes clearly', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    // Seed a newer-version database so openManagedDatabase enters degraded mode.
    const futureDb = openSqliteConnection(dbPath)
    futureDb.exec(`PRAGMA user_version = ${OPENGIT_SCHEMA_VERSION + 10};`)
    futureDb.close()

    const sharedDb = createSharedOpengitDb({ filePath: () => dbPath })
    closeables.push(() => sharedDb.close())
    expect(sharedDb.open()).toBeNull()
    expect(sharedDb.getDegraded()).not.toBeNull()

    const jobs = createJobsService({ sharedDb })
    closeables.push(() => jobs.shutdown())
    const recovery = jobs.start()
    expect(recovery.recovered).toBe(0)
    expect(jobs.list()).toEqual([])
    expect(jobs.listSummaries()).toEqual([])
    expect(jobs.get('missing')).toBeNull()
    expect(jobs.getByUniqueKey('k')).toBeNull()
    expect(jobs.getScheduled('s')).toBeNull()
    expect(() => jobs.enqueue('any.kind', {})).toThrow(/degraded mode/i)
    expect(() => jobs.schedule('any.kind', {}, { schedulerKey: 's', runAt: Date.now() })).toThrow(/degraded mode/i)
  })

  it('enforces per-key concurrency limits with waiting reasons and persists structured results on NonRetryableJobError', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const jobs = createJobsService({
      db,
      now: clock.now,
      timers: clock.timers,
      globalConcurrency: 5,
      retention: { enabled: false },
    })
    closeables.push(() => jobs.shutdown())

    const gates = new Map<string, ReturnType<typeof deferred<void>>>()
    jobs.register<{ group: string; id: string; failWithResult?: boolean }>('grouped.work', {
      label: 'Grouped work',
      concurrency: 5,
      concurrencyKey: (payload) => `grp:${payload.group}`,
      concurrencyPerKey: 2,
      describeResult: (res) => (res && typeof res === 'object' ? String((res as { summary?: string }).summary ?? '') : null),
      handler: async (payload) => {
        if (payload.failWithResult) {
          throw new NonRetryableJobError('Non-zero exit', { result: { exitCode: 7, summary: 'Exit 7' } })
        }
        const gate = deferred<void>()
        gates.set(payload.id, gate)
        await gate.promise
        return { summary: `ok:${payload.id}` }
      },
    })
    jobs.start()

    const a1 = jobs.enqueue('grouped.work', { group: 'A', id: 'a1' }).job
    const a2 = jobs.enqueue('grouped.work', { group: 'A', id: 'a2' }).job
    const a3 = jobs.enqueue('grouped.work', { group: 'A', id: 'a3' }).job
    const b1 = jobs.enqueue('grouped.work', { group: 'B', id: 'b1' }).job
    clock.flushMicrotasks()

    expect(jobs.get(a1.id)?.state).toBe('running')
    expect(jobs.get(a2.id)?.state).toBe('running')
    expect(jobs.get(a3.id)?.state).toBe('queued')
    expect(jobs.get(b1.id)?.state).toBe('running')

    const a3Summary = jobs.listSummaries().find((item) => item.id === a3.id)
    expect(a3Summary?.waitingReason).toEqual({ type: 'concurrency', key: 'grp:A', limit: 2 })

    gates.get('a1')!.resolve()
    await new Promise((r) => setImmediate(r))
    clock.flushMicrotasks()
    expect(jobs.get(a1.id)?.state).toBe('done')
    expect(jobs.get(a3.id)?.state).toBe('running')

    gates.get('a2')!.resolve()
    gates.get('a3')!.resolve()
    gates.get('b1')!.resolve()
    await jobs.waitForIdle()

    const failed = jobs.enqueue('grouped.work', { group: 'A', id: 'f1', failWithResult: true }).job
    clock.flushMicrotasks()
    await jobs.waitForIdle()
    const failedRec = jobs.get(failed.id)!
    expect(failedRec.state).toBe('failed')
    expect(failedRec.attempts).toBe(1)
    expect(failedRec.lastError).toContain('Non-zero exit')
    expect(failedRec.result).toEqual({ exitCode: 7, summary: 'Exit 7' })
    const failedSummary = jobs.listSummaries().find((item) => item.id === failed.id)
    expect(failedSummary?.resultSummary).toBe('Exit 7')
  })

  it('supports internal kind metadata, includeInternal filtering without limit crowding, unknown non-internal kinds, and resultTone', async () => {
    const clock = createFakeClock()
    const { db } = await openTestDb(clock.now)
    const jobs = createJobsService({
      db,
      now: clock.now,
      timers: clock.timers,
      manual: true,
      retention: { enabled: false },
    })
    closeables.push(() => jobs.shutdown())

    jobs.register<{ name: string }, { ok: boolean }>('user.task', {
      label: 'User task',
      description: 'User-facing background task',
      describeTarget: (p) => p.name,
      describeResult: () => 'All good',
      handler: async () => ({ ok: true }),
    })

    jobs.register<{ id: string; innerFail?: boolean }, { status: string; error?: string }>('engine.internal', {
      label: 'Internal engine job',
      description: 'Internal work slice',
      internal: true,
      describeTarget: (p) => `slice:${p.id}`,
      describeResult: (res, payload) => (res.status === 'failed' ? `Inner failed (${payload.id}): ${res.error}` : 'Slice ok'),
      describeResultTone: (res) => (res.status === 'failed' ? 'warning' : 'default'),
      handler: async (payload) =>
        payload.innerFail ? { status: 'failed', error: 'timed out' } : { status: 'succeeded' },
    })

    jobs.start()

    // Enqueue 3 user-facing jobs, 1 unknown/unregistered job, and 8 higher-priority internal jobs.
    const user1 = jobs.enqueue('user.task', { name: 'Alpha' }, { priority: 1 }).job
    const user2 = jobs.enqueue('user.task', { name: 'Beta' }, { priority: 1 }).job
    const unknown = jobs.enqueue('future.unregistered', { target: 'Future item' }, { priority: 1 }).job
    const internalIds: string[] = []
    for (let i = 0; i < 8; i++) {
      const rec = jobs.enqueue('engine.internal', { id: `s${i}`, innerFail: i === 0 }, { priority: 50 }).job
      internalIds.push(rec.id)
    }

    // Default includeInternal is true (backward compatible).
    const allDefault = jobs.listSummaries()
    expect(allDefault).toHaveLength(11)
    expect(allDefault.find((j) => j.id === user1.id)?.internal).toBe(false)
    expect(allDefault.find((j) => j.id === unknown.id)?.internal).toBe(false)
    expect(allDefault.find((j) => j.id === internalIds[0])?.internal).toBe(true)

    // includeInternal: false excludes internal kinds while keeping user and unknown kinds,
    // and applies BEFORE LIMIT so higher-priority internal jobs cannot crowd out user jobs.
    const visibleLimited = jobs.listSummaries({ includeInternal: false, limit: 5 })
    expect(visibleLimited.map((j) => j.id).sort()).toEqual([user1.id, user2.id, unknown.id].sort())
    expect(visibleLimited.every((j) => !j.internal)).toBe(true)

    const visibleRawLimited = jobs.list({ includeInternal: false, limit: 5 })
    expect(visibleRawLimited.map((j) => j.id).sort()).toEqual([user1.id, user2.id, unknown.id].sort())

    // Explicit internal kind with includeInternal: false yields empty.
    expect(jobs.listSummaries({ kinds: ['engine.internal'], includeInternal: false })).toEqual([])

    // API surface forwards includeInternal cleanly.
    const apiVisible = await jobs.api.list({ includeInternal: false, limit: 5 })
    expect(apiVisible.map((j) => j.id).sort()).toEqual([user1.id, user2.id, unknown.id].sort())
    const apiAll = await jobs.api.list({ includeInternal: true })
    expect(apiAll).toHaveLength(11)

    // Execute jobs and verify describeResult(result, payload) + describeResultTone.
    while (jobs.pump() > 0) {
      await jobs.waitForIdle()
    }
    const postAll = jobs.listSummaries({ includeInternal: true })
    const failedSlice = postAll.find((j) => j.id === internalIds[0])!
    const okSlice = postAll.find((j) => j.id === internalIds[1])!
    const okUser = postAll.find((j) => j.id === user1.id)!

    expect(failedSlice.state).toBe('done')
    expect(failedSlice.resultSummary).toBe('Inner failed (s0): timed out')
    expect(failedSlice.resultTone).toBe('warning')
    expect(okSlice.state).toBe('done')
    expect(okSlice.resultSummary).toBe('Slice ok')
    expect(okSlice.resultTone).toBe('default')
    expect(okUser.resultTone).toBe('default')
  })

  it('persists createdBy provenance on enqueue/schedule, derives legacy rows, enriches bot names, and filters/searches summaries', async () => {
    const clock = createFakeClock(10_000)
    const { db } = await openTestDb(clock.now)
    const liveBotNames = new Map<string, string>([
      ['bot-live', 'Live Ops Bot'],
      ['bot-renamed', 'Renamed Bot'],
    ])

    const jobs = createJobsService({
      db,
      now: clock.now,
      timers: clock.timers,
      manual: true,
      retention: { enabled: false },
      resolveBotName: (botId) => liveBotNames.get(botId) ?? null,
    })
    closeables.push(() => jobs.shutdown())

    jobs.register<{ secret?: string; target?: string; botId?: string }, { ok: boolean }>('demo.work', {
      label: 'Demo work',
      description: 'General work item',
      describeTarget: (p) => p.target ?? null,
      handler: async () => ({ ok: true }),
    })
    jobs.register<{ ownerBotId?: string }, { ok: boolean }>('custom.legacy', {
      label: 'Custom legacy',
      resolveCreatedBy: (p) => (p.ownerBotId ? { kind: 'bot', botId: p.ownerBotId } : null),
      handler: async () => ({ ok: true }),
    })
    jobs.start()

    // 1. Default createdBy is { kind: 'system' }
    const defaultJob = jobs.enqueue('demo.work', { target: 'Default item', secret: 'ghp_superSecretToken12345678901234567890' }).job
    expect(defaultJob.createdBy).toEqual({ kind: 'system' })

    // 2. Explicit system with source, user, and bot creators persist cleanly.
    const systemSourceJob = jobs.enqueue(
      'demo.work',
      { target: 'Startup check' },
      { createdBy: { kind: 'system', source: 'startup' } },
    ).job
    expect(systemSourceJob.createdBy).toEqual({ kind: 'system', source: 'startup' })

    const userJob = jobs.enqueue('demo.work', { target: 'Manual job' }, { createdBy: { kind: 'user' } }).job
    expect(userJob.createdBy).toEqual({ kind: 'user' })

    const botJob = jobs.enqueue(
      'demo.work',
      { target: 'Bot task' },
      { createdBy: { kind: 'bot', botId: 'bot-renamed', botName: 'Old Bot Name' } },
    ).job
    // Live resolveBotName enriches renamed bot name while deleted bots keep stored botName.
    expect(botJob.createdBy).toEqual({ kind: 'bot', botId: 'bot-renamed', botName: 'Renamed Bot' })

    const deletedBotJob = jobs.enqueue(
      'demo.work',
      { target: 'Deleted bot task' },
      { createdBy: { kind: 'bot', botId: 'bot-deleted', botName: 'Former Bot' } },
    ).job
    expect(deletedBotJob.createdBy).toEqual({ kind: 'bot', botId: 'bot-deleted', botName: 'Former Bot' })

    const deletedBotNoNameJob = jobs.enqueue(
      'demo.work',
      { target: 'Nameless deleted bot task' },
      { createdBy: { kind: 'bot', botId: 'bot-nameless' } },
    ).job
    expect(deletedBotNoNameJob.createdBy).toEqual({ kind: 'bot', botId: 'bot-nameless' })

    // 3. schedule() persists createdBy on insert, preserves it on update when omitted, and updates when provided.
    const sched1 = jobs.schedule(
      'demo.work',
      { target: 'Scheduled v1' },
      { schedulerKey: 'sched:1', runAt: clock.now() + 1_000, createdBy: { kind: 'bot', botId: 'bot-live' } },
    ).job
    expect(sched1.createdBy).toEqual({ kind: 'bot', botId: 'bot-live', botName: 'Live Ops Bot' })

    const sched2 = jobs.schedule(
      'demo.work',
      { target: 'Scheduled v2' },
      { schedulerKey: 'sched:1', runAt: clock.now() + 2_000 },
    ).job
    expect(sched2.id).toBe(sched1.id)
    expect(sched2.createdBy).toEqual({ kind: 'bot', botId: 'bot-live', botName: 'Live Ops Bot' })

    const sched3 = jobs.schedule(
      'demo.work',
      { target: 'Scheduled v3' },
      { schedulerKey: 'sched:1', runAt: clock.now() + 3_000, createdBy: { kind: 'user' } },
    ).job
    expect(sched3.createdBy).toEqual({ kind: 'user' })

    // 4. Legacy rows (NULL created_by_* columns):
    //    - custom handler resolveCreatedBy
    //    - generic payload.botId / payload.botName derivation
    //    - fallback to { kind: 'system' }
    db.prepare(`
      INSERT INTO jobs (
        id, kind, payload, state, priority, attempts, max_attempts, run_at,
        created_by_kind, created_by_bot_id, created_by_name, created_at, updated_at
      ) VALUES (?, ?, ?, 'done', 0, 1, 3, 1000, NULL, NULL, NULL, 1000, 1000)
    `).run('legacy-custom', 'custom.legacy', JSON.stringify({ ownerBotId: 'bot-live' }))

    db.prepare(`
      INSERT INTO jobs (
        id, kind, payload, state, priority, attempts, max_attempts, run_at,
        created_by_kind, created_by_bot_id, created_by_name, created_at, updated_at
      ) VALUES (?, ?, ?, 'done', 0, 1, 3, 1000, NULL, NULL, NULL, 1000, 1000)
    `).run('legacy-payload-bot', 'demo.work', JSON.stringify({ botId: 'bot-gone', botName: 'Legacy Helper', target: 'Legacy bot job' }))

    db.prepare(`
      INSERT INTO jobs (
        id, kind, payload, state, priority, attempts, max_attempts, run_at,
        created_by_kind, created_by_bot_id, created_by_name, created_at, updated_at
      ) VALUES (?, ?, ?, 'done', 0, 1, 3, 1000, NULL, NULL, NULL, 1000, 1000)
    `).run('legacy-system', 'demo.work', JSON.stringify({ target: 'Legacy system job' }))

    expect(jobs.getSummary('legacy-custom')?.createdBy).toEqual({
      kind: 'bot',
      botId: 'bot-live',
      botName: 'Live Ops Bot',
    })
    expect(jobs.getSummary('legacy-payload-bot')?.createdBy).toEqual({
      kind: 'bot',
      botId: 'bot-gone',
      botName: 'Legacy Helper',
    })
    expect(jobs.getSummary('legacy-system')?.createdBy).toEqual({ kind: 'system' })

    // 5. Filtering by createdByKind / createdByBotId matches both persisted AND legacy rows.
    const liveBotResults = jobs.querySummaries({ createdByBotId: 'bot-live', includeInternal: true })
    expect(liveBotResults.jobs.map((j) => j.id)).toEqual(['legacy-custom'])

    const userResults = jobs.querySummaries({ createdByKind: 'user', includeInternal: true })
    expect(userResults.jobs.map((j) => j.id).sort()).toEqual([sched3.id, userJob.id].sort())

    // 6. Safe search matches creator botName/botId and NEVER searches raw payload secrets.
    const searchByCreator = jobs.querySummaries({ search: 'Renamed Bot', includeInternal: true })
    expect(searchByCreator.jobs.map((j) => j.id)).toEqual([botJob.id])

    const searchByBotId = jobs.querySummaries({ search: 'bot-nameless', includeInternal: true })
    expect(searchByBotId.jobs.map((j) => j.id)).toEqual([deletedBotNoNameJob.id])

    const searchSecret = jobs.querySummaries({ search: 'ghp_superSecretToken', includeInternal: true })
    expect(searchSecret.total).toBe(0)
  })
})
