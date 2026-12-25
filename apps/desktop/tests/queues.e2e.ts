import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import type { QueueMessage, QueueStats } from '../src/shared/queues'
import { generateUuidV7 } from '../src/shared/uuid'
import { OPENGIT_SCHEMA_VERSION } from '../src/main/db/opengitDb'
import { getUserVersion, openSqliteConnection } from '../src/main/db/sqlite'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface ConsumedEntry {
  id: string
  queue: string
  partitionKey: string | null
  payload: Record<string, unknown>
  attempts: number
  maxAttempts: number
  at: number
}

async function readConsumedEntries(filePath: string): Promise<ConsumedEntry[]> {
  const raw = await fs.readFile(filePath, 'utf8').catch(() => '')
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ConsumedEntry)
}

describe('durable queue core and message queues E2E', () => {
  test('recovers claimed messages, preserves queued messages, dead-letters exhausted claims, and requeues in-flight claims across app restarts', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-queues-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    const dbPath = path.join(userDataDir, 'opengit.sqlite')
    const consumerLogPath = path.join(userDataDir, 'queue-consumer.jsonl')

    // Launch 1: fresh profile initializes opengit.sqlite at v3 with queue_messages and normal app UI works.
    app = await launchApp({ userDataDir })
    await app.page.getByTestId('welcome-view').waitFor()
    await waitFor(() => existsSync(dbPath), (ok) => ok, 'opengit.sqlite to be created on startup')

    const initialStats = await app.page.evaluate(() =>
      window.opengit.invoke<QueueStats>('queues.stats', ['test.e2e']),
    )
    expect(initialStats.ok).toBe(true)
    if (initialStats.ok) {
      expect(initialStats.value.queued).toBe(0)
      expect(initialStats.value.claimed).toBe(0)
      expect(initialStats.value.acked).toBe(0)
      expect(initialStats.value.dead).toBe(0)
    }

    await app.close()
    app = null

    // Seed opengit.sqlite while stopped to simulate:
    // 1. A claimed message left behind by a crashed process (attempts=1 < max_attempts=3) -> recovered & delivered on Launch 2
    // 2. A queued message persisted before restart (attempts=0) -> survives restart & delivered on Launch 2
    // 3. A claimed message already at attempts=3 === max_attempts=3 -> dead-lettered on startup recovery without crash loop
    const now = Date.now()
    const recoveredId = generateUuidV7(now - 300)
    const queuedId = generateUuidV7(now - 200)
    const exhaustedId = generateUuidV7(now - 100)

    const seed = openSqliteConnection(dbPath)
    try {
      expect(getUserVersion(seed)).toBe(OPENGIT_SCHEMA_VERSION)
      const insert = seed.prepare(`
        INSERT INTO queue_messages (
          id, queue, partition_key, payload, dedupe_key, mutex_key,
          priority, available_at, state, attempts, max_attempts,
          lease_until, claimed_by, last_error, created_at, updated_at, acked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `)
      insert.run(
        recoveredId,
        'test.e2e',
        'run-1',
        JSON.stringify({ kind: 'recovered-from-crash' }),
        null,
        null,
        10,
        now - 300,
        'claimed',
        1,
        3,
        now + 60_000,
        'crashed-worker:1',
        null,
        now - 300,
        now - 300,
      )
      insert.run(
        queuedId,
        'test.e2e',
        'run-1',
        JSON.stringify({ kind: 'survived-restart' }),
        'dedupe-queued',
        null,
        5,
        now - 200,
        'queued',
        0,
        3,
        null,
        null,
        null,
        now - 200,
        now - 200,
      )
      insert.run(
        exhaustedId,
        'test.e2e',
        null,
        JSON.stringify({ kind: 'exhausted-crash-loop' }),
        null,
        null,
        0,
        now - 100,
        'claimed',
        3,
        3,
        now + 60_000,
        'crashed-worker:2',
        'prior crash',
        now - 100,
        now - 100,
      )
      seed.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } finally {
      seed.close()
    }

    // Launch 2: consumer registers before queues.start(), recovers crashed claim, processes queued message, dead-letters exhausted claim.
    app = await launchApp({
      userDataDir,
      env: {
        OPENGIT_TEST_QUEUE_CONSUMER_LOG: consumerLogPath,
        OPENGIT_TEST_QUEUE_NAME: 'test.e2e',
      },
    })
    await app.page.getByTestId('welcome-view').waitFor()

    const entries = await waitFor(
      () => readConsumedEntries(consumerLogPath),
      (list) => list.length === 2,
      'two queue messages to be recovered/processed after restart',
      15_000,
    )

    // Same partition ('run-1') must be processed in strict FIFO order: recoveredId first, then queuedId.
    expect(entries.map((e) => e.id)).toEqual([recoveredId, queuedId])
    expect(entries[0].attempts).toBe(2)
    expect(entries[0].payload).toEqual({ kind: 'recovered-from-crash' })
    expect(entries[1].attempts).toBe(1)
    expect(entries[1].payload).toEqual({ kind: 'survived-restart' })

    const statsAfter = await app.page.evaluate(() =>
      window.opengit.invoke<QueueStats>('queues.stats', ['test.e2e']),
    )
    expect(statsAfter.ok).toBe(true)
    if (statsAfter.ok) {
      expect(statsAfter.value.acked).toBe(2)
      expect(statsAfter.value.dead).toBe(1)
      expect(statsAfter.value.queued).toBe(0)
      expect(statsAfter.value.claimed).toBe(0)
    }

    const deadPeek = await app.page.evaluate(() =>
      window.opengit.invoke<QueueMessage[]>('queues.peek', ['test.e2e', { state: 'dead' }]),
    )
    expect(deadPeek.ok).toBe(true)
    if (deadPeek.ok) {
      expect(deadPeek.value).toHaveLength(1)
      expect(deadPeek.value[0].id).toBe(exhaustedId)
      expect(deadPeek.value[0].lastError).toBe('prior crash')
    }

    const activityEntries = await app.page.evaluate(() =>
      window.opengit.invoke<Array<{ label: string; detail: string; ok: boolean }>>('app.activityLog', ['application']),
    )
    expect(activityEntries.ok).toBe(true)
    if (activityEntries.ok) {
      expect(
        activityEntries.value.some(
          (entry) => entry.label === 'Queue message dead-lettered' && entry.detail.includes(exhaustedId),
        ),
      ).toBe(true)
    }

    await app.close()
    app = null

    // Seed a long-running in-flight message to verify graceful shutdown releases claimed messages back to queued.
    const inFlightId = generateUuidV7(Date.now())
    const seedHold = openSqliteConnection(dbPath)
    try {
      const t = Date.now()
      seedHold
        .prepare(`
          INSERT INTO queue_messages (
            id, queue, partition_key, payload, dedupe_key, mutex_key,
            priority, available_at, state, attempts, max_attempts,
            lease_until, claimed_by, last_error, created_at, updated_at, acked_at
          ) VALUES (?, 'test.e2e', NULL, ?, NULL, NULL, 0, ?, 'queued', 0, 3, NULL, NULL, NULL, ?, ?, NULL)
        `)
        .run(inFlightId, JSON.stringify({ kind: 'hold-until-shutdown', holdMs: 60_000 }), t, t, t)
      seedHold.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } finally {
      seedHold.close()
    }

    // Launch 3: claims the holding message, then shuts down cleanly -> must release it back to queued.
    app = await launchApp({
      userDataDir,
      env: {
        OPENGIT_TEST_QUEUE_CONSUMER_LOG: consumerLogPath,
        OPENGIT_TEST_QUEUE_NAME: 'test.e2e',
      },
    })
    await app.page.getByTestId('welcome-view').waitFor()

    await waitFor(
      async () => {
        const res = await app!.page.evaluate(() =>
          window.opengit.invoke<QueueStats>('queues.stats', ['test.e2e']),
        )
        return res.ok ? res.value.claimed : 0
      },
      (claimed) => claimed === 1,
      'in-flight message to be claimed before graceful shutdown',
      15_000,
    )

    // Trigger clean app quit (before-quit -> ApiHandle.shutdown -> queues.shutdown).
    await app.close()
    app = null

    const verifyReleased = openSqliteConnection(dbPath)
    try {
      const row = verifyReleased
        .prepare('SELECT state, claimed_by, lease_until, attempts FROM queue_messages WHERE id = ?')
        .get(inFlightId) as { state: string; claimed_by: string | null; lease_until: number | null; attempts: number } | undefined
      expect(row).toEqual({
        state: 'queued',
        claimed_by: null,
        lease_until: null,
        attempts: 1,
      })
    } finally {
      verifyReleased.close()
    }
  })
})
