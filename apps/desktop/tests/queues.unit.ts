import { promises as fs, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { QueueMessageChangeEvent } from '../src/shared/queues'
import { clearActivity, activityLog } from '../src/main/activity'
import { clearDatabaseAlerts } from '../src/main/db/alerts'
import { migrateDatabase } from '../src/main/db/migrator'
import {
  createSharedOpengitDb,
  OPENGIT_MIGRATIONS,
  OPENGIT_SCHEMA_VERSION,
  openOpengitDb,
} from '../src/main/db/opengitDb'
import { configureSqliteConnection, getUserVersion, openSqliteConnection } from '../src/main/db/sqlite'
import {
  computeBackoffDelayMs,
  createLeaseHeartbeat,
  createQueueCore,
  createWakeupScheduler,
  createWorkerLoop,
  MAX_TIMER_DELAY_MS,
  type QueueTimerHandle,
  type QueueTimers,
} from '../src/main/queueCore'
import { createQueuesService } from '../src/main/queues'

const tempDirs: string[] = []
const closeables: Array<() => void> = []

async function makeTempDir(prefix = 'opengit-queues-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createFakeClock(initialMs = 1_700_000_000_000) {
  let current = initialMs
  let nextTimerId = 1
  const scheduled = new Map<number, { fireAt: number; fn: () => void }>()
  const microtasks: Array<() => void> = []
  let setTimeoutCalls = 0

  const timers: QueueTimers = {
    setTimeout(fn, delayMs): QueueTimerHandle {
      setTimeoutCalls += 1
      const id = nextTimerId++
      const safeDelay = Math.max(0, Math.floor(delayMs))
      scheduled.set(id, { fireAt: current + safeDelay, fn })
      return { unref: () => undefined, ...( { __id: id } as object) }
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
    getSetTimeoutCalls: () => setTimeoutCalls,
    resetSetTimeoutCalls: () => {
      setTimeoutCalls = 0
    },
  }
}

async function openTestDb(clock?: () => number) {
  const dir = await makeTempDir()
  const dbPath = path.join(dir, 'opengit.sqlite')
  const handle = openOpengitDb(dbPath, { now: clock })
  closeables.push(() => handle.close())
  return { dir, dbPath, handle, db: handle.rawDb }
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

describe('opengit.sqlite v2 -> v3 migration for queue_messages', () => {
  it('migrates an existing v2 opengit.sqlite to v3, preserves v2 data, and enforces queue_messages constraints and indexes', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')

    // Seed a real v2 database using migrations 1 and 2 only.
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'opengit', migrations: OPENGIT_MIGRATIONS.slice(0, 2) })
    expect(getUserVersion(raw)).toBe(2)
    raw.prepare('INSERT INTO event_streams (stream_id, kind, created_at) VALUES (?, ?, ?)').run('stream-v2', 'cli_agent', 1000)
    raw.close()

    // Reopen through openOpengitDb -> upgrades v2 -> latest schema (>= v3).
    const upgraded = openOpengitDb(dbPath)
    closeables.push(() => upgraded.close())
    expect(OPENGIT_SCHEMA_VERSION).toBeGreaterThanOrEqual(3)
    expect(upgraded.getSchemaVersion()).toBe(OPENGIT_SCHEMA_VERSION)
    expect(upgraded.getStream('stream-v2')).toEqual({ streamId: 'stream-v2', kind: 'cli_agent', createdAt: 1000 })

    const indexes = upgraded.rawDb
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'queue_messages' AND name LIKE 'idx_%' ORDER BY name ASC")
      .all()
      .map((row) => ({ name: String(row.name), sql: String(row.sql) }))
    expect(indexes.map((idx) => idx.name)).toEqual([
      'idx_queue_claim',
      'idx_queue_dedupe_active',
      'idx_queue_mutex_claimed',
      'idx_queue_partition',
    ])
    expect(indexes.find((i) => i.name === 'idx_queue_dedupe_active')?.sql).toMatch(/UNIQUE INDEX/i)
    expect(indexes.find((i) => i.name === 'idx_queue_mutex_claimed')?.sql).toMatch(/UNIQUE INDEX/i)

    // Invalid state violates CHECK constraint.
    expect(() =>
      upgraded.rawDb
        .prepare(
          `INSERT INTO queue_messages (id, queue, payload, priority, available_at, state, attempts, max_attempts, created_at, updated_at)
           VALUES ('bad-1', 'q', '{}', 0, 1000, 'invalid', 0, 5, 1000, 1000)`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/i)

    // Partial unique mutex index enforces at most one claimed message per (queue, mutex_key).
    upgraded.rawDb
      .prepare(
        `INSERT INTO queue_messages (id, queue, payload, mutex_key, priority, available_at, state, attempts, max_attempts, created_at, updated_at)
         VALUES ('m-1', 'q', '{}', 'lock-a', 0, 1000, 'claimed', 1, 5, 1000, 1000)`,
      )
      .run()
    expect(() =>
      upgraded.rawDb
        .prepare(
          `INSERT INTO queue_messages (id, queue, payload, mutex_key, priority, available_at, state, attempts, max_attempts, created_at, updated_at)
           VALUES ('m-2', 'q', '{}', 'lock-a', 0, 1000, 'claimed', 1, 5, 1000, 1000)`,
        )
        .run(),
    ).toThrow(/UNIQUE constraint failed/i)
  })
})

describe('queueCore reusable primitives (backoff, wakeup scheduler, heartbeat, worker loop)', () => {
  it('computes bounded exponential backoff with optional deterministic jitter', () => {
    expect(computeBackoffDelayMs(1, { baseDelayMs: 500, factor: 2, maxDelayMs: 10_000, jitterRatio: 0 })).toBe(500)
    expect(computeBackoffDelayMs(2, { baseDelayMs: 500, factor: 2, maxDelayMs: 10_000, jitterRatio: 0 })).toBe(1000)
    expect(computeBackoffDelayMs(3, { baseDelayMs: 500, factor: 2, maxDelayMs: 10_000, jitterRatio: 0 })).toBe(2000)
    expect(computeBackoffDelayMs(10, { baseDelayMs: 500, factor: 2, maxDelayMs: 10_000, jitterRatio: 0 })).toBe(10_000)

    // With jitterRatio=0.2, random=0 gives 0.8x and random=1 gives 1.2x.
    expect(computeBackoffDelayMs(1, { baseDelayMs: 1000, jitterRatio: 0.2, random: () => 0 })).toBe(800)
    expect(computeBackoffDelayMs(1, { baseDelayMs: 1000, jitterRatio: 0.2, random: () => 1 })).toBe(1200)
  })

  it('schedules single event-driven wake-ups without busy polling and clamps far-future delays', () => {
    const clock = createFakeClock(10_000)
    let wakes = 0
    const scheduler = createWakeupScheduler({
      now: clock.now,
      timers: clock.timers,
      onWake: () => {
        wakes += 1
      },
    })

    // Coalesces synchronous bursts of wakeNow() into a single wake.
    scheduler.wakeNow()
    scheduler.wakeNow()
    scheduler.wakeNow()
    clock.flushMicrotasks()
    expect(wakes).toBe(1)

    // Idle scheduleAt(null) arms zero timers.
    scheduler.scheduleAt(null)
    expect(clock.pendingTimers()).toHaveLength(0)
    expect(scheduler.getScheduledAt()).toBeNull()

    // Single timer armed for future timestamp.
    clock.resetSetTimeoutCalls()
    scheduler.scheduleAt(15_000)
    expect(clock.getSetTimeoutCalls()).toBe(1)
    expect(clock.pendingTimers()).toHaveLength(1)
    expect(scheduler.getScheduledAt()).toBe(15_000)

    // Redundant scheduleAt for the exact same timestamp does not re-arm.
    scheduler.scheduleAt(15_000)
    expect(clock.getSetTimeoutCalls()).toBe(1)

    clock.advanceBy(4_999)
    expect(wakes).toBe(1)
    clock.advanceBy(1)
    expect(wakes).toBe(2)
    expect(clock.pendingTimers()).toHaveLength(0)

    // Far-future timestamp (> MAX_TIMER_DELAY_MS) is clamped safely without busy spinning.
    const farFuture = clock.now() + MAX_TIMER_DELAY_MS + 5_000
    scheduler.scheduleAt(farFuture)
    expect(clock.pendingTimers()).toHaveLength(1)
    expect(clock.pendingTimers()[0].fireAt).toBe(clock.now() + MAX_TIMER_DELAY_MS)
    clock.advanceBy(MAX_TIMER_DELAY_MS)
    expect(wakes).toBe(2)
    expect(clock.pendingTimers()).toHaveLength(1)
    clock.advanceBy(5_000)
    expect(wakes).toBe(3)

    scheduler.stop()
  })

  it('renews leases periodically with createLeaseHeartbeat and reports lost leases', () => {
    const clock = createFakeClock(1_000)
    let extensions = 0
    let lost = 0
    const hb = createLeaseHeartbeat({
      leaseMs: 3_000,
      renewIntervalMs: 1_000,
      timers: clock.timers,
      extend: () => {
        extensions += 1
        return extensions < 3
      },
      onLost: () => {
        lost += 1
      },
    })

    clock.advanceBy(1_000)
    expect(extensions).toBe(1)
    expect(lost).toBe(0)
    expect(hb.isActive()).toBe(true)

    clock.advanceBy(1_000)
    expect(extensions).toBe(2)
    expect(lost).toBe(0)

    clock.advanceBy(1_000)
    expect(extensions).toBe(3)
    expect(lost).toBe(1)
    expect(hb.isActive()).toBe(false)

    // No further renewals after lease lost.
    clock.advanceBy(5_000)
    expect(extensions).toBe(3)
  })

  it('supports table-agnostic WorkerLoop reuse for non-queue_messages services (e.g. jobs)', async () => {
    const clock = createFakeClock(1_000)
    const pendingJobs = [
      { id: 'job-1', runAt: 1_000 },
      { id: 'job-2', runAt: 1_000 },
      { id: 'job-3', runAt: 5_000 },
    ]
    const completed: string[] = []
    let active = 0
    let maxActive = 0

    const loop = createWorkerLoop<{ id: string; runAt: number }>({
      concurrency: 2,
      now: clock.now,
      timers: clock.timers,
      claimBatch: (limit) => {
        const claimed: Array<{ id: string; runAt: number }> = []
        for (let i = 0; i < pendingJobs.length && claimed.length < limit; ) {
          if (pendingJobs[i].runAt <= clock.now()) {
            claimed.push(pendingJobs.splice(i, 1)[0])
          } else {
            i += 1
          }
        }
        return claimed
      },
      getNextWakeAt: () => (pendingJobs.length > 0 ? Math.min(...pendingJobs.map((j) => j.runAt)) : null),
      processItem: async (job) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await Promise.resolve()
        completed.push(job.id)
        active -= 1
      },
    })

    loop.start()
    clock.flushMicrotasks()
    await loop.waitForIdle()
    clock.flushMicrotasks()
    expect(completed).toEqual(['job-1', 'job-2'])
    expect(maxActive).toBe(2)
    expect(loop.getNextScheduledWakeAt()).toBe(5_000)

    clock.advanceBy(4_000)
    await loop.waitForIdle()
    expect(completed).toEqual(['job-1', 'job-2', 'job-3'])
    expect(loop.getNextScheduledWakeAt()).toBeNull()
    await loop.stop()
  })
})

describe('queueCore SQLite durable primitives', () => {
  it('runs the full enqueue -> claim -> extendLease -> ack/nack -> dead lifecycle with fencing tokens and redacted errors', async () => {
    const clock = createFakeClock(100_000)
    const { db } = await openTestDb(clock.now)
    const events: QueueMessageChangeEvent[] = []
    const core = createQueueCore({
      db,
      now: clock.now,
      retryPolicy: { baseDelayMs: 1_000, factor: 2, maxDelayMs: 10_000, jitterRatio: 0 },
      onMessageChange: (ev) => events.push(ev),
    })

    const enq = core.enqueue({ queue: 'work.items', payload: { step: 1 }, maxAttempts: 3 })
    expect(enq.deduped).toBe(false)
    expect(enq.message.state).toBe('queued')
    expect(enq.message.attempts).toBe(0)
    expect(enq.message.maxAttempts).toBe(3)

    // Claim #1
    const [claimed1] = core.claim({ queue: 'work.items', leaseMs: 5_000, workerId: 'w1' })
    expect(claimed1.id).toBe(enq.id)
    expect(claimed1.state).toBe('claimed')
    expect(claimed1.attempts).toBe(1)
    expect(claimed1.leaseUntil).toBe(105_000)
    expect(claimed1.claimedBy).toMatch(/^w1:/)

    // Extend lease with wrong fencing token fails; right token succeeds.
    clock.advanceBy(2_000)
    expect(core.extendLease(enq.id, 5_000, { claimedBy: 'wrong-worker' })).toBe(false)
    expect(core.extendLease(enq.id, 5_000, { claimedBy: claimed1.claimedBy! })).toBe(true)
    expect(core.getMessage(enq.id)?.leaseUntil).toBe(107_000)

    // Nack attempt 1 with secret-bearing error -> requeued with attempt-1 backoff (1000ms) and redacted last_error.
    const nacked1 = core.nack(enq.id, {
      claimedBy: claimed1.claimedBy!,
      error: new Error('Bearer super-secret-token-1234567890 failed'),
    })
    expect(nacked1?.state).toBe('queued')
    expect(nacked1?.availableAt).toBe(103_000)
    expect(nacked1?.lastError).not.toContain('super-secret-token-1234567890')
    expect(nacked1?.claimedBy).toBeNull()
    expect(nacked1?.leaseUntil).toBeNull()

    // Not claimable before backoff expires.
    expect(core.claim({ queue: 'work.items', leaseMs: 5_000, workerId: 'w1' })).toEqual([])

    // Claim #2 after backoff expires.
    clock.advanceBy(1_000)
    const [claimed2] = core.claim({ queue: 'work.items', leaseMs: 5_000, workerId: 'w1' })
    expect(claimed2.attempts).toBe(2)

    // Stale claim token from attempt 1 cannot ack attempt 2!
    expect(core.ack(enq.id, { claimedBy: claimed1.claimedBy! })).toBeNull()

    // Nack attempt 2 -> requeued with attempt-2 backoff (2000ms).
    const nacked2 = core.nack(enq.id, { claimedBy: claimed2.claimedBy!, error: 'boom-2' })
    expect(nacked2?.state).toBe('queued')
    expect(nacked2?.availableAt).toBe(105_000)

    // Claim #3 -> nack hits maxAttempts (3) -> dead.
    clock.advanceBy(2_000)
    const [claimed3] = core.claim({ queue: 'work.items', leaseMs: 5_000, workerId: 'w1' })
    expect(claimed3.attempts).toBe(3)
    const dead = core.nack(enq.id, { claimedBy: claimed3.claimedBy!, error: 'final-boom' })
    expect(dead?.state).toBe('dead')
    expect(dead?.lastError).toBe('final-boom')
    expect(core.claim({ queue: 'work.items', leaseMs: 5_000, workerId: 'w1' })).toEqual([])

    // Separate message acked cleanly.
    const enq2 = core.enqueue({ queue: 'work.items', payload: { ok: true } })
    const [c] = core.claim({ queue: 'work.items', leaseMs: 5_000, workerId: 'w1' })
    const acked = core.ack(c.id, { claimedBy: c.claimedBy! })
    expect(acked?.state).toBe('acked')
    expect(acked?.ackedAt).toBe(clock.now())
    expect(enq2.id).toBe(c.id)

    expect(events.map((e) => e.type)).toEqual([
      'enqueued',
      'claimed',
      'lease_extended',
      'requeued',
      'claimed',
      'requeued',
      'claimed',
      'dead',
      'enqueued',
      'claimed',
      'acked',
    ])
  })

  it('reclaims expired leases on next claim and dead-letters expired leases that reached maxAttempts', async () => {
    const clock = createFakeClock(50_000)
    const { db } = await openTestDb(clock.now)
    const core = createQueueCore({ db, now: clock.now })

    const { id } = core.enqueue({ queue: 'q', payload: 'work', maxAttempts: 2 })

    // Attempt 1 claimed with 5s lease.
    const [c1] = core.claim({ queue: 'q', leaseMs: 5_000, workerId: 'w1' })
    expect(c1.attempts).toBe(1)

    // Before expiry, cannot be reclaimed.
    clock.advanceBy(4_999)
    expect(core.claim({ queue: 'q', leaseMs: 5_000, workerId: 'w2' })).toEqual([])

    // At expiry, reclaimed and claimed as attempt 2.
    clock.advanceBy(1)
    const [c2] = core.claim({ queue: 'q', leaseMs: 5_000, workerId: 'w2' })
    expect(c2.id).toBe(id)
    expect(c2.attempts).toBe(2)
    expect(c2.claimedBy).not.toBe(c1.claimedBy)

    // Stale worker w1 cannot ack after reclaim.
    expect(core.ack(id, { claimedBy: c1.claimedBy! })).toBeNull()

    // Lease expires again at attempts === maxAttempts (2) -> dead-lettered, not reclaimed a 3rd time.
    clock.advanceBy(5_000)
    expect(core.claim({ queue: 'q', leaseMs: 5_000, workerId: 'w3' })).toEqual([])
    const msg = core.getMessage(id)
    expect(msg?.state).toBe('dead')
    expect(msg?.lastError).toMatch(/lease expired/i)
  })

  it('enforces priority DESC, available_at ASC, id ASC and strict per-partition ready-FIFO ordering', async () => {
    const clock = createFakeClock(10_000)
    const { db } = await openTestDb(clock.now)
    const core = createQueueCore({ db, now: clock.now })

    // Unpartitioned priority & delayed available_at ordering.
    const low = core.enqueue({ queue: 'p', payload: 'low', priority: 1 })
    const high = core.enqueue({ queue: 'p', payload: 'high', priority: 10 })
    const delayedHigh = core.enqueue({ queue: 'p', payload: 'delayed-high', priority: 100, delayMs: 5_000 })
    const mid1 = core.enqueue({ queue: 'p', payload: 'mid-1', priority: 5 })
    const mid2 = core.enqueue({ queue: 'p', payload: 'mid-2', priority: 5 })

    const batch = core.claim({ queue: 'p', limit: 10, leaseMs: 10_000 })
    expect(batch.map((m) => m.id)).toEqual([high.id, mid1.id, mid2.id, low.id])
    for (const m of batch) core.ack(m.id)

    // Delayed high-priority becomes claimable once clock reaches availableAt.
    clock.advanceBy(5_000)
    const [delayedClaimed] = core.claim({ queue: 'p', limit: 10, leaseMs: 10_000 })
    expect(delayedClaimed.id).toBe(delayedHigh.id)
    core.ack(delayedClaimed.id)

    // Partitioned FIFO ordering:
    // Partition A has A1 (low priority), A2 (higher priority, later), and A_timer (future delayed).
    // Partition B has B1 (higher priority than A1).
    const a1 = core.enqueue({ queue: 'part', payload: 'a1', partitionKey: 'A', priority: 0 })
    const a2 = core.enqueue({ queue: 'part', payload: 'a2', partitionKey: 'A', priority: 50 })
    const aTimer = core.enqueue({ queue: 'part', payload: 'a-timer', partitionKey: 'A', delayMs: 20_000 })
    const b1 = core.enqueue({ queue: 'part', payload: 'b1', partitionKey: 'B', priority: 10 })

    // Claim up to 4: only 1 per partition is claimed! B1 first (higher priority across partitions), then A1 (FIFO head of A, NOT A2!).
    const pBatch = core.claim({ queue: 'part', limit: 4, leaseMs: 10_000 })
    expect(pBatch.map((m) => m.id)).toEqual([b1.id, a1.id])

    // While A1 is claimed, A2 cannot be claimed.
    expect(core.claim({ queue: 'part', limit: 4, leaseMs: 10_000 })).toEqual([])

    // Ack A1 -> A2 becomes claimable (not blocked by future aTimer!).
    core.ack(a1.id)
    const [nextA] = core.claim({ queue: 'part', limit: 4, leaseMs: 10_000 })
    expect(nextA.id).toBe(a2.id)
    core.ack(a2.id)
    core.ack(b1.id)

    // Future aTimer still not ready until 20s pass.
    expect(core.claim({ queue: 'part', limit: 4, leaseMs: 10_000 })).toEqual([])
    clock.advanceBy(20_000)
    const [timerClaimed] = core.claim({ queue: 'part', limit: 4, leaseMs: 10_000 })
    expect(timerClaimed.id).toBe(aTimer.id)
  })

  it('coalesces active dedupeKey duplicates and allows reuse after acked, dead, or cancelled', async () => {
    const clock = createFakeClock(10_000)
    const { db } = await openTestDb(clock.now)
    const core = createQueueCore({ db, now: clock.now })

    const first = core.enqueue({ queue: 'd', payload: { v: 1 }, dedupeKey: 'k1', maxAttempts: 1 })
    const dupQueued = core.enqueue({ queue: 'd', payload: { v: 2 }, dedupeKey: 'k1' })
    expect(dupQueued.deduped).toBe(true)
    expect(dupQueued.id).toBe(first.id)
    expect(dupQueued.message.payload).toEqual({ v: 1 })

    // Different queue can use the same dedupeKey independently.
    const otherQueue = core.enqueue({ queue: 'd2', payload: { v: 9 }, dedupeKey: 'k1' })
    expect(otherQueue.deduped).toBe(false)
    expect(otherQueue.id).not.toBe(first.id)

    // While claimed, dedupeKey is still active and coalesces.
    const [claimed] = core.claim({ queue: 'd', leaseMs: 5_000 })
    const dupClaimed = core.enqueue({ queue: 'd', payload: { v: 3 }, dedupeKey: 'k1' })
    expect(dupClaimed.deduped).toBe(true)
    expect(dupClaimed.id).toBe(first.id)

    // Once acked, dedupeKey can be reused.
    core.ack(claimed.id)
    const afterAck = core.enqueue({ queue: 'd', payload: { v: 4 }, dedupeKey: 'k1', maxAttempts: 1 })
    expect(afterAck.deduped).toBe(false)
    expect(afterAck.id).not.toBe(first.id)

    // Once dead, dedupeKey can be reused.
    const [claimed2] = core.claim({ queue: 'd', leaseMs: 5_000 })
    core.nack(claimed2.id, { error: 'fatal' })
    const afterDead = core.enqueue({ queue: 'd', payload: { v: 5 }, dedupeKey: 'k1' })
    expect(afterDead.deduped).toBe(false)
    expect(afterDead.id).not.toBe(afterAck.id)

    // Once cancelled (queued), dedupeKey can be reused.
    expect(core.cancel('d', afterDead.id)).toBe(true)
    const afterCancel = core.enqueue({ queue: 'd', payload: { v: 6 }, dedupeKey: 'k1' })
    expect(afterCancel.deduped).toBe(false)
    expect(afterCancel.id).not.toBe(afterDead.id)
  })

  it('enforces mutexKey exclusion across concurrent claims and releases on ack/nack', async () => {
    const clock = createFakeClock(10_000)
    const { db } = await openTestDb(clock.now)
    const core = createQueueCore({ db, now: clock.now })

    const m1 = core.enqueue({ queue: 'mx', payload: 1, mutexKey: 'repo:1' })
    const m2 = core.enqueue({ queue: 'mx', payload: 2, mutexKey: 'repo:1' })
    const m3 = core.enqueue({ queue: 'mx', payload: 3, mutexKey: 'repo:2' })
    const m4 = core.enqueue({ queue: 'mx', payload: 4 })

    const batch = core.claim({ queue: 'mx', limit: 10, leaseMs: 5_000 })
    expect(batch.map((m) => m.id)).toEqual([m1.id, m3.id, m4.id])
    expect(core.claim({ queue: 'mx', limit: 10, leaseMs: 5_000 })).toEqual([])

    // Acking m1 unblocks m2.
    core.ack(m1.id)
    const [next] = core.claim({ queue: 'mx', limit: 10, leaseMs: 5_000 })
    expect(next.id).toBe(m2.id)
  })

  it('recovers claimed messages on startup, dead-letters crash-looping ones, and releases claims on graceful shutdown', async () => {
    const clock = createFakeClock(20_000)
    const { db } = await openTestDb(clock.now)
    const core = createQueueCore({ db, now: clock.now })

    const recoverable = core.enqueue({ queue: 'r', payload: 'ok', maxAttempts: 3 })
    const crashLoop = core.enqueue({ queue: 'r', payload: 'crash', maxAttempts: 1 })
    const stillQueued = core.enqueue({ queue: 'r', payload: 'queued', maxAttempts: 3 })

    core.claim({ queue: 'r', limit: 2, leaseMs: 60_000, workerId: 'old-proc' })

    // Simulate process restart before lease expiry: recoverOnStartup() recovers ALL claimed rows.
    const rec = core.recoverOnStartup()
    expect(rec.recovered).toBe(1)
    expect(rec.dead).toBe(1)
    expect(rec.recoveredMessages.map((m) => m.id)).toEqual([recoverable.id])
    expect(rec.deadMessages.map((m) => m.id)).toEqual([crashLoop.id])

    expect(core.getMessage(recoverable.id)?.state).toBe('queued')
    expect(core.getMessage(recoverable.id)?.attempts).toBe(1)
    expect(core.getMessage(crashLoop.id)?.state).toBe('dead')
    expect(core.getMessage(stillQueued.id)?.state).toBe('queued')

    // Claim again under new worker and test releaseClaims() for graceful shutdown.
    const claimed = core.claim({ queue: 'r', limit: 2, leaseMs: 60_000, workerId: 'proc2:c1' })
    expect(claimed).toHaveLength(2)
    const released = core.releaseClaims({ claimedByPrefix: 'proc2:' })
    expect(released).toHaveLength(2)
    for (const msg of released) {
      expect(msg.state).toBe('queued')
      expect(msg.claimedBy).toBeNull()
      expect(msg.leaseUntil).toBeNull()
    }
  })

  it('prunes terminal messages by age and per-queue count while never pruning active messages', async () => {
    const clock = createFakeClock(100_000)
    const { db } = await openTestDb(clock.now)
    const core = createQueueCore({ db, now: clock.now })

    // Create old acked, old dead, old queued, and old claimed messages.
    const oldAcked = core.enqueue({ queue: 'ret', payload: 'old-acked' })
    const oldDead = core.enqueue({ queue: 'ret', payload: 'old-dead', maxAttempts: 1 })
    const oldClaimed = core.enqueue({ queue: 'ret', payload: 'old-claimed' })
    const oldQueued = core.enqueue({ queue: 'ret', payload: 'old-queued' })

    const [cAck] = core.claim({ queue: 'ret', limit: 1, leaseMs: 1_000_000 })
    core.ack(cAck.id)
    const [cDead] = core.claim({ queue: 'ret', limit: 1, leaseMs: 1_000_000 })
    core.nack(cDead.id, { error: 'err' })
    core.claim({ queue: 'ret', limit: 1, leaseMs: 1_000_000 }) // claims oldClaimed

    // Advance 8 days and create 5 newer acked messages.
    clock.advanceBy(8 * 24 * 60 * 60 * 1000)
    const newerIds: string[] = []
    for (let i = 0; i < 5; i++) {
      clock.advanceBy(10)
      const enq = core.enqueue({ queue: 'ret', payload: `new-${i}` })
      // Claim and ack only the newly pushed ones (oldQueued is also queued, so push in a second queue or ack via direct order).
      newerIds.push(enq.id)
    }
    // Ack all 6 queued messages? No, keep oldQueued queued by using a separate queue for count pruning test!
    // First test age pruning on 'ret': oldAcked and oldDead should be pruned; oldClaimed and oldQueued MUST survive!
    const agePrune = core.pruneRetention({ maxAgeMs: 7 * 24 * 60 * 60 * 1000, maxPerQueue: 500 })
    expect(agePrune.deletedByAge).toBe(2)
    expect(core.getMessage(oldAcked.id)).toBeNull()
    expect(core.getMessage(oldDead.id)).toBeNull()
    expect(core.getMessage(oldClaimed.id)?.state).toBe('claimed')
    expect(core.getMessage(oldQueued.id)?.state).toBe('queued')

    // Now test count cap pruning keeping the newest 2 terminal messages in queue 'cap'.
    const capIds: string[] = []
    for (let i = 0; i < 5; i++) {
      clock.advanceBy(100)
      const { id } = core.enqueue({ queue: 'cap', payload: i })
      const [c] = core.claim({ queue: 'cap', limit: 1 })
      core.ack(c.id)
      capIds.push(id)
    }
    const activeInCap = core.enqueue({ queue: 'cap', payload: 'still-queued' })
    const countPrune = core.pruneRetention({ maxAgeMs: 7 * 24 * 60 * 60 * 1000, maxPerQueue: 2 })
    expect(countPrune.deletedByCount).toBe(3)
    expect(core.getMessage(capIds[0])).toBeNull()
    expect(core.getMessage(capIds[1])).toBeNull()
    expect(core.getMessage(capIds[2])).toBeNull()
    expect(core.getMessage(capIds[3])?.state).toBe('acked')
    expect(core.getMessage(capIds[4])?.state).toBe('acked')
    expect(core.getMessage(activeInCap.id)?.state).toBe('queued')
  })

  it('supports stats, peek, cancel (queued only), purge, and listQueues', async () => {
    const clock = createFakeClock(10_000)
    const { db } = await openTestDb(clock.now)
    const core = createQueueCore({ db, now: clock.now })

    const m1 = core.enqueue({ queue: 'alpha', payload: 'ready-1', priority: 1 })
    const m2 = core.enqueue({ queue: 'alpha', payload: 'delayed-1', delayMs: 5_000 })
    const m3 = core.enqueue({ queue: 'alpha', payload: 'to-claim', priority: 10 })
    core.enqueue({ queue: 'beta', payload: 'other' })

    const [claimed] = core.claim({ queue: 'alpha', limit: 1, leaseMs: 5_000 })
    expect(claimed.id).toBe(m3.id)

    const stats = core.stats('alpha')
    expect(stats).toEqual({
      queue: 'alpha',
      queued: 2,
      ready: 1,
      delayed: 1,
      claimed: 1,
      acked: 0,
      dead: 0,
      oldestQueuedAt: 10_000,
      nextAvailableAt: 10_000,
    })

    expect(core.listQueues()).toEqual(['alpha', 'beta'])
    expect(core.peek('alpha', { state: 'claimed' }).map((m) => m.id)).toEqual([m3.id])
    expect(core.peek('alpha', { state: 'queued', limit: 1 }).map((m) => m.id)).toEqual([m1.id])

    // Cancel works only for queued messages.
    expect(core.cancel('alpha', m3.id)).toBe(false)
    expect(core.cancel('alpha', m2.id)).toBe(true)
    expect(core.cancel('alpha', m2.id)).toBe(false)

    // Purge by state leaves other states intact.
    core.ack(m3.id)
    expect(core.purge('alpha', 'acked')).toBe(1)
    expect(core.stats('alpha').acked).toBe(0)
    expect(core.stats('alpha').queued).toBe(1)
    expect(core.purge('alpha')).toBe(1)
    expect(core.stats('alpha').queued).toBe(0)
  })
})

describe('queues service (consumers, concurrency, two-phase startup, wake-ups, shutdown, dead-letter)', () => {
  it('supports two-phase startup, auto-ack, retry on throw, explicit ctx.nack/extendLease, onDead, activity errors, and event bus bridge', async () => {
    const clock = createFakeClock(50_000)
    const { db } = await openTestDb(clock.now)
    const busEvents: Array<{ topic: string; payload: QueueMessageChangeEvent }> = []
    const deadEvents: Array<{ id: string; error: unknown }> = []

    const queues = createQueuesService({
      db,
      now: clock.now,
      timers: clock.timers,
      manual: true,
      retryPolicy: { baseDelayMs: 1_000, factor: 2, maxDelayMs: 10_000, jitterRatio: 0 },
      eventBus: {
        publish(topic, payload) {
          busEvents.push({ topic, payload })
        },
      },
    })
    closeables.push(() => queues.shutdown())

    const processed: string[] = []
    let failCount = 0

    // Phase 1: register consumer BEFORE start().
    queues.consume<{ kind: string }>(
      'workflow.inbox',
      async (msg, ctx) => {
        if (msg.payload.kind === 'ok') {
          expect(ctx.extendLease(10_000)).toBe(true)
          processed.push(`ok:${msg.id}`)
          return
        }
        if (msg.payload.kind === 'flaky') {
          failCount += 1
          if (failCount === 1) throw new Error('transient error')
          processed.push(`flaky-recovered:${msg.attempts}`)
          return
        }
        if (msg.payload.kind === 'nack-explicit') {
          ctx.nack({ delayMs: 2_500, error: 'rate limited' })
          return
        }
        if (msg.payload.kind === 'always-fail') {
          throw new Error('permanent failure')
        }
      },
      {
        concurrency: 2,
        leaseMs: 5_000,
        maxAttempts: 2,
        onDead: (msg, err) => {
          deadEvents.push({ id: msg.id, error: err })
        },
      },
    )

    // Pushing before start() persists rows without claiming them yet.
    const okId = queues.push('workflow.inbox', { kind: 'ok' })
    const flakyId = queues.push('workflow.inbox', { kind: 'flaky' })
    expect(queues.stats('workflow.inbox').queued).toBe(2)
    expect(processed).toEqual([])

    // Phase 2: start() enables claiming.
    queues.start()
    expect(queues.pump('workflow.inbox')).toBe(2)
    await queues.waitForIdle('workflow.inbox')

    expect(processed).toEqual([`ok:${okId}`])
    expect(queues.stats('workflow.inbox').acked).toBe(1)
    expect(queues.stats('workflow.inbox').queued).toBe(1) // flaky requeued with 1000ms backoff

    // Advance clock past backoff -> flaky succeeds on attempt 2.
    clock.advanceBy(1_000)
    expect(queues.pump('workflow.inbox')).toBe(1)
    await queues.waitForIdle('workflow.inbox')
    expect(processed).toEqual([`ok:${okId}`, 'flaky-recovered:2'])
    expect(queues.stats('workflow.inbox').acked).toBe(2)
    expect(flakyId).toBeTruthy()

    // Explicit ctx.nack with custom delayMs.
    const nackId = queues.push('workflow.inbox', { kind: 'nack-explicit' })
    expect(queues.pump('workflow.inbox')).toBe(1)
    await queues.waitForIdle('workflow.inbox')
    const nackedMsg = queues.getCore()?.getMessage(nackId)
    expect(nackedMsg?.state).toBe('queued')
    expect(nackedMsg?.availableAt).toBe(clock.now() + 2_500)
    expect(nackedMsg?.lastError).toBe('rate limited')
    queues.cancel('workflow.inbox', nackId)

    // Permanent failure exhausts maxAttempts (2) -> dead, calls onDead, records activity error.
    const failId = queues.push('workflow.inbox', { kind: 'always-fail' })
    queues.pump('workflow.inbox')
    await queues.waitForIdle('workflow.inbox')
    clock.advanceBy(1_000)
    queues.pump('workflow.inbox')
    await queues.waitForIdle('workflow.inbox')

    expect(queues.stats('workflow.inbox').dead).toBe(1)
    expect(deadEvents).toHaveLength(1)
    expect(deadEvents[0].id).toBe(failId)
    expect(activityLog('application').some((e) => e.label === 'Queue message dead-lettered' && e.detail.includes(failId))).toBe(true)
    expect(busEvents.some((e) => e.topic === 'queue.message' && e.payload.type === 'dead' && e.payload.id === failId)).toBe(true)
  })

  it('wakes consumers automatically on enqueue, completion, delayed available_at, and lease expiry without busy polling', async () => {
    const clock = createFakeClock(100_000)
    const { db } = await openTestDb(clock.now)
    const queues = createQueuesService({
      db,
      now: clock.now,
      timers: clock.timers,
      retention: { enabled: false },
    })
    closeables.push(() => queues.shutdown())

    const seen: Array<{ payload: string; attempts: number }> = []
    let releaseStall: () => void = () => undefined

    const consumer = queues.consume<string>(
      'auto.q',
      async (msg) => {
        seen.push({ payload: msg.payload, attempts: msg.attempts })
        if (msg.payload === 'stall-once' && msg.attempts === 1) {
          await new Promise<void>((resolve) => {
            releaseStall = resolve
          })
        }
      },
      { concurrency: 1, leaseMs: 4_000, maxAttempts: 3 },
    )

    queues.start()
    clock.flushMicrotasks()
    // Idle queue has zero pending timers!
    expect(clock.pendingTimers()).toHaveLength(0)

    // Delayed push arms exactly one timer at available_at.
    queues.push('auto.q', 'delayed', { delayMs: 5_000 })
    clock.flushMicrotasks()
    expect(seen).toEqual([])
    expect(consumer.getNextScheduledWakeAt()).toBe(105_000)
    expect(clock.pendingTimers()).toHaveLength(1)

    // Advance to 105_000 -> fires and processes 'delayed'.
    clock.advanceBy(5_000)
    await queues.waitForIdle('auto.q')
    clock.flushMicrotasks()
    expect(seen).toEqual([{ payload: 'delayed', attempts: 1 }])
    expect(clock.pendingTimers()).toHaveLength(0)

    // Push a message whose first attempt stalls past leaseMs (4000ms) -> lease expiry timer wakes and reclaims it!
    queues.push('auto.q', 'stall-once')
    clock.flushMicrotasks()
    expect(seen).toEqual([
      { payload: 'delayed', attempts: 1 },
      { payload: 'stall-once', attempts: 1 },
    ])
    // Stop consumer #1's concurrency block by starting a competing consumer OR letting lease expire with concurrency 2:
    // Here consumer #1 still has its stalled promise occupying its single slot; register a 2nd competing consumer to test automatic lease-expiry wakeup!
    const consumer2 = queues.consume<string>(
      'auto.q',
      async (msg) => {
        seen.push({ payload: `c2:${msg.payload}`, attempts: msg.attempts })
      },
      { concurrency: 1, leaseMs: 4_000, maxAttempts: 3 },
    )
    clock.flushMicrotasks()
    expect(consumer2.getNextScheduledWakeAt()).toBe(109_000)

    clock.advanceBy(4_000)
    await consumer2.waitForIdle()
    clock.flushMicrotasks()
    expect(seen).toEqual([
      { payload: 'delayed', attempts: 1 },
      { payload: 'stall-once', attempts: 1 },
      { payload: 'c2:stall-once', attempts: 2 },
    ])
    expect(queues.stats('auto.q').acked).toBe(2)

    // Clean up stalled promise from attempt 1 (its late return must NOT disturb acked row).
    releaseStall()
    await consumer.waitForIdle()
    expect(queues.stats('auto.q').acked).toBe(2)
  })

  it('respects concurrency limits across competing consumers without duplicate claims', async () => {
    const clock = createFakeClock(10_000)
    const { db } = await openTestDb(clock.now)
    const queues = createQueuesService({
      db,
      now: clock.now,
      timers: clock.timers,
      manual: true,
    })
    closeables.push(() => queues.shutdown())

    const resolvers: Array<() => void> = []
    const deliveredIds: string[] = []
    let active1 = 0
    let maxActive1 = 0
    let active2 = 0
    let maxActive2 = 0

    const h1 = queues.consume<number>(
      'shared.q',
      async (msg) => {
        active1 += 1
        maxActive1 = Math.max(maxActive1, active1)
        deliveredIds.push(msg.id)
        await new Promise<void>((resolve) => resolvers.push(resolve))
        active1 -= 1
      },
      { concurrency: 2 },
    )
    const h2 = queues.consume<number>(
      'shared.q',
      async (msg) => {
        active2 += 1
        maxActive2 = Math.max(maxActive2, active2)
        deliveredIds.push(msg.id)
        await new Promise<void>((resolve) => resolvers.push(resolve))
        active2 -= 1
      },
      { concurrency: 1 },
    )

    for (let i = 0; i < 5; i++) queues.push('shared.q', i)
    queues.start()

    // Total capacity across h1 (2) + h2 (1) is 3.
    expect(queues.pump('shared.q')).toBe(3)
    expect(h1.inFlightCount()).toBe(2)
    expect(h2.inFlightCount()).toBe(1)
    expect(new Set(deliveredIds).size).toBe(3)
    expect(queues.stats('shared.q').claimed).toBe(3)
    expect(queues.stats('shared.q').queued).toBe(2)

    // Release all 3 -> pump remaining 2.
    for (const resolve of resolvers.splice(0)) resolve()
    await queues.waitForIdle('shared.q')
    expect(queues.pump('shared.q')).toBe(2)
    for (const resolve of resolvers.splice(0)) resolve()
    await queues.waitForIdle('shared.q')

    expect(maxActive1).toBeLessThanOrEqual(2)
    expect(maxActive2).toBeLessThanOrEqual(1)
    expect(new Set(deliveredIds).size).toBe(5)
    expect(queues.stats('shared.q').acked).toBe(5)
  })

  it('releases in-flight claims back to queued on graceful shutdown and aborts handler signals', async () => {
    const clock = createFakeClock(10_000)
    const { db } = await openTestDb(clock.now)
    const queues = createQueuesService({
      db,
      now: clock.now,
      timers: clock.timers,
      manual: true,
    })

    let aborted = false
    let releaseHandler: () => void = () => undefined
    queues.consume<string>('shut.q', async (_msg, ctx) => {
      ctx.signal.addEventListener('abort', () => {
        aborted = true
      })
      await new Promise<void>((resolve) => {
        releaseHandler = resolve
      })
    })

    const id = queues.push('shut.q', 'in-flight')
    queues.start()
    expect(queues.pump('shut.q')).toBe(1)
    expect(queues.stats('shut.q').claimed).toBe(1)

    // Graceful shutdown releases the in-flight claim immediately and aborts the handler signal.
    queues.shutdown()
    expect(aborted).toBe(true)

    // Verify directly in SQLite that the message returned to queued with no owner/lease.
    const coreCheck = createQueueCore({ db, now: clock.now })
    const row = coreCheck.getMessage(id)
    expect(row?.state).toBe('queued')
    expect(row?.claimedBy).toBeNull()
    expect(row?.leaseUntil).toBeNull()

    // Even if the old handler resolves afterwards, it must not ack the released row.
    releaseHandler()
    await Promise.resolve()
    expect(coreCheck.getMessage(id)?.state).toBe('queued')
  })

  it('handles degraded opengit.sqlite safely without crashing startup or reads', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    writeFileSync(dbPath, 'corrupt sqlite bytes')

    const sharedDb = createSharedOpengitDb({
      filePath: () => dbPath,
      onAlert: vi.fn(),
    })
    closeables.push(() => sharedDb.close())

    const queues = createQueuesService({ sharedDb })
    closeables.push(() => queues.shutdown())

    expect(queues.start()).toEqual({ recovered: 0, dead: 0, recoveredMessages: [], deadMessages: [] })
    expect(queues.stats('any.q').queued).toBe(0)
    expect(queues.peek('any.q')).toEqual([])
    expect(queues.listQueues()).toEqual([])
    expect(() => queues.push('any.q', { hello: 'world' })).toThrow(/degraded mode/i)
  })
})
