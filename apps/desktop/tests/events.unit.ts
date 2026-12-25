import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  durableStreamIdForTopic,
  isValidEventPattern,
  matchesEventPattern,
  type CursorBehindInfo,
  type EventEnvelope,
  type EventTopic,
} from '../src/shared/events'
import { CLI_AGENT_STREAM_KIND } from '../src/shared/cliAgents'
import type { AppEvents } from '../src/shared/types'
import {
  attachRendererBridge,
  createEventBus,
  EventBusDisposedError,
  EventWaitTimeoutError,
  RENDERER_EVENT_BRIDGE,
  type EventBusScheduler,
  type EventBusTimerHandle,
  type EventBusTimers,
} from '../src/main/events'
import {
  OPENGIT_MIGRATIONS,
  OPENGIT_SCHEMA_VERSION,
  openOpengitDb,
  type SharedOpengitDb,
} from '../src/main/db/opengitDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, getUserVersion, openSqliteConnection } from '../src/main/db/sqlite'
import { createCliAgentsService } from '../src/main/cliAgents'
import { createBotsApi } from '../src/main/bots'
import { createQueuesService } from '../src/main/queues'
import { createJobsService } from '../src/main/jobs'
import type { AiBackend, AgentChatSessionHandle, AgentChatSessionEvent } from '../src/main/aiBackend'
import type { AgentModelInfo } from '../src/shared/agentChat'
import type { AiSettings } from '../src/shared/types'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

async function makeTempDir(prefix = 'opengit-events-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      fn()
    } catch {
      // Ignore cleanup errors.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

interface FakeClock {
  now: () => number
  advance: (ms: number) => void
  timers: EventBusTimers
  pendingTimerCount: () => number
}

function createFakeClock(startMs = 1_700_000_000_000): FakeClock {
  let current = startMs
  let nextId = 1
  const scheduled = new Map<number, { due: number; fn: () => void }>()

  const timers: EventBusTimers = {
    setTimeout(fn, ms) {
      const id = nextId++
      scheduled.set(id, { due: current + Math.max(0, ms), fn })
      return { id } as unknown as EventBusTimerHandle
    },
    clearTimeout(handle) {
      const id = (handle as unknown as { id?: number })?.id
      if (typeof id === 'number') scheduled.delete(id)
    },
  }

  return {
    now: () => current,
    advance(ms: number) {
      const target = current + ms
      for (;;) {
        let earliestId: number | null = null
        let earliestDue = Infinity
        for (const [id, item] of scheduled.entries()) {
          if (item.due <= target && item.due < earliestDue) {
            earliestDue = item.due
            earliestId = id
          }
        }
        if (earliestId === null) break
        const item = scheduled.get(earliestId)!
        scheduled.delete(earliestId)
        current = item.due
        item.fn()
      }
      current = target
    },
    timers,
    pendingTimerCount: () => scheduled.size,
  }
}

function createManualScheduler(): { scheduler: EventBusScheduler; flush: () => Promise<void>; pendingCount: () => number } {
  const tasks: Array<() => void> = []
  return {
    scheduler: {
      schedule(task) {
        tasks.push(task)
      },
    },
    async flush() {
      while (tasks.length > 0) {
        const batch = tasks.splice(0)
        for (const task of batch) task()
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    },
    pendingCount: () => tasks.length,
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

describe('shared/events wildcard pattern matching', () => {
  it('validates and matches exact topics, prefix wildcards, and global wildcard', () => {
    expect(isValidEventPattern('*')).toBe(true)
    expect(isValidEventPattern('repo.changed')).toBe(true)
    expect(isValidEventPattern('repo.*')).toBe(true)
    expect(isValidEventPattern('workflow.run.*')).toBe(true)
    expect(isValidEventPattern('')).toBe(false)
    expect(isValidEventPattern(' repo.changed')).toBe(false)
    expect(isValidEventPattern('.repo')).toBe(false)
    expect(isValidEventPattern('repo.')).toBe(false)
    expect(isValidEventPattern('repo..changed')).toBe(false)
    expect(isValidEventPattern('repo.*.changed')).toBe(false)
    expect(isValidEventPattern('**')).toBe(false)

    expect(matchesEventPattern('*', 'repo.changed')).toBe(true)
    expect(matchesEventPattern('repo.changed', 'repo.changed')).toBe(true)
    expect(matchesEventPattern('repo.changed', 'repo.other')).toBe(false)
    expect(matchesEventPattern('repo.*', 'repo.changed')).toBe(true)
    expect(matchesEventPattern('repo.*', 'repo')).toBe(false)
    expect(matchesEventPattern('repo.*', 'repository.changed')).toBe(false)
    expect(matchesEventPattern('workflow.*', 'workflow.run.changed')).toBe(true)
    expect(matchesEventPattern('workflow.run.*', 'workflow.run.changed')).toBe(true)
  })
})

describe('main/events pub/sub core', () => {
  it('fans out asynchronously without re-entering producer and respects unsubscribe', async () => {
    const manual = createManualScheduler()
    const bus = createEventBus({ scheduler: manual.scheduler })
    cleanups.push(() => bus.dispose())

    const received: Array<{ repoPath: string; reason: string; topic: string }> = []
    const unsub = bus.subscribe('repo.changed', (payload, env) => {
      received.push({ repoPath: payload.repoPath, reason: payload.reason, topic: env.topic })
    })

    // Publish is synchronous and does NOT invoke subscribers synchronously.
    bus.publish('repo.changed', { repoPath: '/repo/a', reason: 'head' })
    expect(received).toEqual([])
    expect(manual.pendingCount()).toBe(1)

    await manual.flush()
    expect(received).toEqual([{ repoPath: '/repo/a', reason: 'head', topic: 'repo.changed' }])

    unsub()
    expect(bus.subscriberCount()).toBe(0)

    bus.publish('repo.changed', { repoPath: '/repo/b', reason: 'refs' })
    await manual.flush()
    expect(received).toHaveLength(1)
  })

  it('supports prefix wildcards, global wildcard, and once() semantics', async () => {
    const bus = createEventBus()
    cleanups.push(() => bus.dispose())

    const botEvents: string[] = []
    const allTopics: string[] = []
    const onceEvents: string[] = []

    bus.subscribe('bot.*', (_payload, env) => {
      botEvents.push(env.topic)
    })
    bus.subscribe('*', (_payload, env) => {
      allTopics.push(env.topic)
    })
    bus.once('bot.settled', (payload) => {
      onceEvents.push(payload.botId)
    })

    // Publish twice before microtasks flush: once() must still fire only once.
    bus.publish('bot.settled', { botId: 'bot-1', aborted: false, at: 100 })
    bus.publish('bot.settled', { botId: 'bot-2', aborted: false, at: 200 })
    bus.publish('bot.message', { botId: 'bot-1', role: 'assistant', text: 'hi', at: 300 })
    bus.publish('repo.changed', { repoPath: '/r', reason: 'worktree' })

    await flushMicrotasks()

    expect(botEvents).toEqual(['bot.settled', 'bot.settled', 'bot.message'])
    expect(allTopics).toEqual(['bot.settled', 'bot.settled', 'bot.message', 'repo.changed'])
    expect(onceEvents).toEqual(['bot-1'])
    expect(bus.subscriberCount('bot.settled')).toBe(0)
  })

  it('isolates synchronous and async subscriber errors and redacts secrets in activity/log output', async () => {
    const activityErrors: Array<{ label: string; detail: string; error: unknown }> = []
    const logs: Array<{ level: string; message: string; context?: unknown }> = []
    const bus = createEventBus({
      onActivityError: (entry) => activityErrors.push(entry),
      onLog: (level, message, context) => logs.push({ level, message, context }),
    })
    cleanups.push(() => bus.dispose())

    const healthy: string[] = []
    bus.subscribe('repo.changed', () => {
      throw new Error('sync boom with token ghp_1234567890abcdefghijklmnop123456')
    })
    bus.subscribe('repo.changed', async () => {
      await Promise.resolve()
      throw new Error('async boom Authorization: Bearer supersecretvalue12345')
    })
    bus.subscribe('repo.changed', (payload) => {
      healthy.push(payload.repoPath)
    })

    // Producer never sees an exception.
    expect(() => bus.publish('repo.changed', { repoPath: '/repo/1', reason: 'head' })).not.toThrow()
    expect(() => bus.publish('repo.changed', { repoPath: '/repo/2', reason: 'refs' })).not.toThrow()

    await flushMicrotasks()

    expect(healthy).toEqual(['/repo/1', '/repo/2'])
    expect(activityErrors.length).toBe(4)

    for (const entry of activityErrors) {
      const msg = entry.error instanceof Error ? entry.error.message : String(entry.error)
      expect(msg).not.toContain('ghp_1234567890')
      expect(msg).not.toContain('supersecretvalue12345')
      expect(msg).toContain('[redacted]')
    }
    expect(logs.some((l) => l.level === 'error')).toBe(true)
  })

  it('enforces per-topic sequential delivery while allowing different topics and subscribers to interleave', async () => {
    const bus = createEventBus()
    cleanups.push(() => bus.dispose())

    let releaseFirstRepo!: () => void
    const firstRepoGate = new Promise<void>((res) => {
      releaseFirstRepo = res
    })

    const timeline: string[] = []
    bus.subscribe('*', async (payload, env) => {
      if (env.topic === 'repo.changed') {
        const repoPath = (payload as AppEvents['repo:changed']).repoPath
        timeline.push(`sub1:start:${repoPath}`)
        if (repoPath === '/repo/1') await firstRepoGate
        timeline.push(`sub1:end:${repoPath}`)
      } else if (env.topic === 'git.status') {
        timeline.push('sub1:git.status')
      }
    })

    // Second subscriber on the same topic must not be blocked by subscriber 1.
    bus.subscribe('repo.changed', (payload) => {
      timeline.push(`sub2:${payload.repoPath}`)
    })

    bus.publish('repo.changed', { repoPath: '/repo/1', reason: 'head' })
    bus.publish('repo.changed', { repoPath: '/repo/2', reason: 'refs' })
    bus.publish('git.status', { status: 'ok', path: '/usr/bin/git', version: '2.45.0', minVersion: '2.31.0' })

    await flushMicrotasks()

    // While /repo/1 is still awaited in sub1:
    // - /repo/2 has NOT started in sub1 (strict per-topic sequential order)
    // - git.status HAS interleaved in sub1
    // - sub2 has ALREADY finished both /repo/1 and /repo/2
    expect(timeline).toContain('sub1:start:/repo/1')
    expect(timeline).not.toContain('sub1:start:/repo/2')
    expect(timeline).toContain('sub1:git.status')
    expect(timeline).toContain('sub2:/repo/1')
    expect(timeline).toContain('sub2:/repo/2')

    releaseFirstRepo()
    await flushMicrotasks()

    expect(timeline.indexOf('sub1:end:/repo/1')).toBeLessThan(timeline.indexOf('sub1:start:/repo/2'))
    expect(timeline.indexOf('sub1:start:/repo/2')).toBeLessThan(timeline.indexOf('sub1:end:/repo/2'))
  })

  it('handles waitFor resolve with predicate, timeout, abort, predicate error, and dispose without leaking listeners or timers', async () => {
    const clock = createFakeClock()
    const bus = createEventBus({ now: clock.now, timers: clock.timers })
    cleanups.push(() => bus.dispose())

    // 1. Resolve with predicate
    const matchedPromise = bus.waitFor('bot.settled', (p) => p.botId === 'target', { timeoutMs: 5_000 })
    expect(bus.subscriberCount('bot.settled')).toBe(1)
    expect(clock.pendingTimerCount()).toBe(1)

    bus.publish('bot.settled', { botId: 'other', aborted: false, at: clock.now() })
    bus.publish('bot.settled', { botId: 'target', aborted: false, at: clock.now() })
    const matched = await matchedPromise
    expect(matched.botId).toBe('target')
    expect(bus.subscriberCount()).toBe(0)
    expect(clock.pendingTimerCount()).toBe(0)

    // 2. Timeout rejection via injectable fake timers
    const timeoutPromise = bus.waitFor('repo.changed', { timeoutMs: 2_000 })
    expect(bus.subscriberCount('repo.changed')).toBe(1)
    expect(clock.pendingTimerCount()).toBe(1)
    clock.advance(2_000)
    await expect(timeoutPromise).rejects.toBeInstanceOf(EventWaitTimeoutError)
    expect(bus.subscriberCount()).toBe(0)
    expect(clock.pendingTimerCount()).toBe(0)

    // 3. AbortSignal cancellation
    const controller = new AbortController()
    const abortPromise = bus.waitFor('repo.changed', { signal: controller.signal, timeoutMs: 10_000 })
    expect(bus.subscriberCount('repo.changed')).toBe(1)
    controller.abort()
    await expect(abortPromise).rejects.toMatchObject({ name: 'AbortError' })
    expect(bus.subscriberCount()).toBe(0)
    expect(clock.pendingTimerCount()).toBe(0)

    // 4. Already-aborted signal rejects immediately without subscribing
    const preAborted = new AbortController()
    preAborted.abort(new Error('cancelled-early'))
    await expect(bus.waitFor('repo.changed', { signal: preAborted.signal })).rejects.toThrow('cancelled-early')
    expect(bus.subscriberCount()).toBe(0)

    // 5. Predicate throw rejects cleanly and removes listener
    const badPredPromise = bus.waitFor('repo.changed', () => {
      throw new Error('predicate failed')
    })
    bus.publish('repo.changed', { repoPath: '/r', reason: 'head' })
    await expect(badPredPromise).rejects.toThrow('predicate failed')
    expect(bus.subscriberCount()).toBe(0)

    // 6. Disposal rejects pending waitFor and clears all listeners
    const disposeWait = bus.waitFor('repo.changed', { timeoutMs: 30_000 })
    bus.subscribe('bot.*', () => undefined)
    expect(bus.subscriberCount()).toBe(2)
    bus.dispose()
    await expect(disposeWait).rejects.toBeInstanceOf(EventBusDisposedError)
    expect(bus.subscriberCount()).toBe(0)
    expect(clock.pendingTimerCount()).toBe(0)
    expect(bus.isDisposed()).toBe(true)
    expect(bus.publish('repo.changed', { repoPath: '/after', reason: 'head' })).toBeNull()
  })

  it('validates invalid topics/unserializable durable payloads in dev mode without throwing', async () => {
    const logs: Array<{ level: string; message: string }> = []
    const dir = await makeTempDir()
    const db = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    cleanups.push(() => db.close())

    const bus = createEventBus({
      db: db.rawDb,
      validatePayloads: true,
      onLog: (level, message) => logs.push({ level, message }),
      onActivityError: () => undefined,
    })
    cleanups.push(() => bus.dispose())

    // Invalid wildcard topic in publish must not throw
    expect(() => bus.publish('repo.*' as EventTopic, { repoPath: '/r', reason: 'head' } as never)).not.toThrow()
    expect(logs.some((l) => l.level === 'warn' && l.message.includes('invalid event topic'))).toBe(true)

    // Circular payload on durable publish logs error and falls back to ephemeral without throwing
    const circular: Record<string, unknown> = { botId: 'b1', aborted: false, at: 1 }
    circular.self = circular
    const delivered: unknown[] = []
    bus.subscribe('bot.settled', (p) => {
      delivered.push(p)
    })
    expect(() => bus.publish('bot.settled', circular as never, { durable: true })).not.toThrow()
    await flushMicrotasks()
    expect(delivered).toHaveLength(1)
    expect(logs.some((l) => l.level === 'error' && l.message.includes('not JSON-serializable'))).toBe(true)
  })
})

describe('main/events durable topics, migration v5, cursors, and retention', () => {
  it('migrates a real v4 opengit.sqlite to v5 preserving existing rows and creating event_cursors', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')

    // Build a real v4 database using migrations 1..4 only.
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'opengit', migrations: OPENGIT_MIGRATIONS.slice(0, 4) })
    expect(getUserVersion(raw)).toBe(4)

    raw
      .prepare('INSERT INTO event_streams (stream_id, kind, created_at) VALUES (?, ?, ?)')
      .run('cli-stream-1', CLI_AGENT_STREAM_KIND, 1_000)
    raw
      .prepare('INSERT INTO events (stream_id, seq_in_stream, type, payload, at) VALUES (?, 1, ?, ?, ?)')
      .run('cli-stream-1', 'agent_created', JSON.stringify({ harnessId: 'claude', repoPath: '/r', cwd: '/r', status: 'idle' }), 1_000)
    raw.close()

    // Reopen via openOpengitDb -> upgrades v4 -> v5.
    const upgraded = openOpengitDb(dbPath)
    cleanups.push(() => upgraded.close())

    expect(OPENGIT_SCHEMA_VERSION).toBeGreaterThanOrEqual(5)
    expect(upgraded.getSchemaVersion()).toBe(OPENGIT_SCHEMA_VERSION)
    expect(upgraded.getStream('cli-stream-1')).toEqual({
      streamId: 'cli-stream-1',
      kind: CLI_AGENT_STREAM_KIND,
      createdAt: 1_000,
    })

    // event_cursors table and pruned_through_seq column exist with expected defaults.
    const cursorCols = upgraded.rawDb
      .prepare('PRAGMA table_info(event_cursors)')
      .all()
      .map((r) => String(r.name))
    expect(cursorCols).toEqual(['subscriber_id', 'stream_id', 'last_seq', 'updated_at'])

    const streamRow = upgraded.rawDb
      .prepare('SELECT pruned_through_seq FROM event_streams WHERE stream_id = ?')
      .get('cli-stream-1')
    expect(Number(streamRow?.pruned_through_seq)).toBe(0)
  })

  it('keeps ephemeral topics in-memory while persisting opt-in durable events and resuming cursors across simulated restarts', async () => {
    const clock = createFakeClock(10_000)
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')

    // Launch 1
    const db1 = openOpengitDb(dbPath, { now: clock.now })
    const bus1 = createEventBus({ db: db1.rawDb, now: clock.now, timers: clock.timers })

    // Ephemeral publish does NOT touch SQLite.
    const ephEnv = bus1.publish('git.progress', {
      repoPath: '/r',
      progress: { phase: 'fetch', percent: 50, text: 'Receiving objects: 50%' },
    })
    expect(ephEnv?.durable).toBe(false)
    expect(ephEnv?.seq).toBeNull()
    expect(db1.rawDb.prepare('SELECT COUNT(*) AS c FROM events').get()?.c).toBe(0)

    // Durable publish persists synchronously before publish() returns.
    const env1 = bus1.publish('bot.settled', { botId: 'bot-1', aborted: false, at: clock.now() }, { durable: true })
    expect(env1?.durable).toBe(true)
    expect(env1?.seq).toBeGreaterThan(0)

    const seenLaunch1: number[] = []
    const sub1 = bus1.subscribeDurable('wf-subscriber', 'bot.settled', (_p, env) => {
      if (env.seq !== null) seenLaunch1.push(env.seq)
    })
    await sub1.ready
    expect(seenLaunch1).toEqual([env1!.seq!])
    expect(bus1.getCursor('wf-subscriber', 'bot.settled')).toBe(env1!.seq!)

    // While sub1 is active, a plain publish on the topic opts in to durability at subscribe time!
    clock.advance(1_000)
    const env2 = bus1.publish('bot.settled', { botId: 'bot-2', aborted: false, at: clock.now() })
    expect(env2?.durable).toBe(true)
    await flushMicrotasks()
    expect(seenLaunch1).toEqual([env1!.seq!, env2!.seq!])
    expect(bus1.getCursor('wf-subscriber', 'bot.settled')).toBe(env2!.seq!)

    // Shut down subscriber 1 & simulate offline durable events before restart.
    sub1.unsubscribe()
    clock.advance(1_000)
    const env3 = bus1.publish('bot.settled', { botId: 'bot-3', aborted: false, at: clock.now() }, { durable: true })
    clock.advance(1_000)
    const env4 = bus1.publish('bot.settled', { botId: 'bot-4', aborted: true, at: clock.now() }, { durable: true })

    bus1.dispose()
    db1.close()

    // Launch 2 (simulated restart on same SQLite file)
    const db2 = openOpengitDb(dbPath, { now: clock.now })
    cleanups.push(() => db2.close())
    const bus2 = createEventBus({ db: db2.rawDb, now: clock.now, timers: clock.timers })
    cleanups.push(() => bus2.dispose())

    const seenLaunch2: Array<{ botId: string; seq: number | null }> = []
    const sub2 = bus2.subscribeDurable('wf-subscriber', 'bot.settled', (payload, env) => {
      seenLaunch2.push({ botId: payload.botId, seq: env.seq })
    })

    // Publish a live event while catch-up is still scheduled/in-flight -> must be ordered and not duplicated!
    clock.advance(1_000)
    const env5 = bus2.publish('bot.settled', { botId: 'bot-5', aborted: false, at: clock.now() }, { durable: true })

    await sub2.ready
    await flushMicrotasks()

    expect(seenLaunch2).toEqual([
      { botId: 'bot-3', seq: env3!.seq! },
      { botId: 'bot-4', seq: env4!.seq! },
      { botId: 'bot-5', seq: env5!.seq! },
    ])
    expect(bus2.getCursor('wf-subscriber', 'bot.settled')).toBe(env5!.seq!)
  })

  it('enforces at-least-once cursor advancement (failed handler redelivered after restart) and supports durable waitFor', async () => {
    const clock = createFakeClock(50_000)
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')

    // Launch 1: handler succeeds on seq 1, fails on seq 2, succeeds on seq 3 -> cursor MUST stay at seq 1!
    const db1 = openOpengitDb(dbPath, { now: clock.now })
    const bus1 = createEventBus({
      db: db1.rawDb,
      now: clock.now,
      timers: clock.timers,
      onActivityError: () => undefined,
      onLog: () => undefined,
    })

    const e1 = bus1.publish('bot.settled', { botId: 'ok-1', aborted: false, at: clock.now() }, { durable: true })!
    const e2 = bus1.publish('bot.settled', { botId: 'fail-once', aborted: false, at: clock.now() }, { durable: true })!
    const e3 = bus1.publish('bot.settled', { botId: 'ok-3', aborted: false, at: clock.now() }, { durable: true })!

    const launch1Handled: string[] = []
    const sub1 = bus1.subscribeDurable('at-least-once', 'bot.settled', (payload) => {
      launch1Handled.push(payload.botId)
      if (payload.botId === 'fail-once') {
        throw new Error('transient crash')
      }
    })
    await sub1.ready
    expect(launch1Handled).toEqual(['ok-1', 'fail-once', 'ok-3'])
    // Cursor did NOT leapfrog past failed e2.
    expect(bus1.getCursor('at-least-once', 'bot.settled')).toBe(e1.seq)

    bus1.dispose()
    db1.close()

    // Launch 2: idempotent handler succeeds on replay of e2 and e3 -> cursor advances to e3.
    const db2 = openOpengitDb(dbPath, { now: clock.now })
    cleanups.push(() => db2.close())
    const bus2 = createEventBus({ db: db2.rawDb, now: clock.now, timers: clock.timers })
    cleanups.push(() => bus2.dispose())

    const replayed: string[] = []
    const sub2 = bus2.subscribeDurable('at-least-once', 'bot.settled', (payload) => {
      replayed.push(payload.botId)
    })
    await sub2.ready
    expect(replayed).toEqual(['fail-once', 'ok-3'])
    expect(bus2.getCursor('at-least-once', 'bot.settled')).toBe(e3.seq)
    sub2.unsubscribe()

    // Durable waitFor matches an already-persisted durable event and persists its cursor!
    const waiterResult = await bus2.waitFor(
      'bot.settled',
      (p) => p.botId === 'fail-once',
      { subscriberId: 'wf-waiter-1', timeoutMs: 5_000 },
    )
    expect(waiterResult.botId).toBe('fail-once')
    expect(bus2.getCursor('wf-waiter-1', 'bot.settled')).toBe(e2.seq)
  })

  it('supports wildcard durable subscriptions and fromSeq: "latest"', async () => {
    const clock = createFakeClock(100_000)
    const dir = await makeTempDir()
    const db = openOpengitDb(path.join(dir, 'opengit.sqlite'), { now: clock.now })
    cleanups.push(() => db.close())

    const bus = createEventBus({ db: db.rawDb, now: clock.now, timers: clock.timers })
    cleanups.push(() => bus.dispose())

    bus.publish('bot.message', { botId: 'b1', role: 'user', text: 'before', at: clock.now() }, { durable: true })
    bus.publish('bot.settled', { botId: 'b1', aborted: false, at: clock.now() }, { durable: true })
    bus.publish('repo.changed', { repoPath: '/r', reason: 'head' }, { durable: true })

    // Wildcard subscriber catches up all matching bot.* events in seq order
    const wildSeen: string[] = []
    const wildSub = bus.subscribeDurable('wild-bot', 'bot.*', (_p, env) => {
      wildSeen.push(env.topic)
    })
    await wildSub.ready
    expect(wildSeen).toEqual(['bot.message', 'bot.settled'])

    // Latest-only durable subscriber skips prior history and only receives new live events
    const liveOnly: string[] = []
    const latestSub = bus.subscribeDurable(
      'live-bot',
      'bot.*',
      (_p, env) => {
        liveOnly.push(env.topic)
      },
      { fromSeq: 'latest' },
    )
    await latestSub.ready
    expect(liveOnly).toEqual([])

    bus.publish('bot.message', { botId: 'b1', role: 'assistant', text: 'after', at: clock.now() }, { durable: true })
    await flushMicrotasks()
    expect(liveOnly).toEqual(['bot.message'])
    expect(wildSeen).toEqual(['bot.message', 'bot.settled', 'bot.message'])
  })

  it('prunes old and excess durable bus events while preserving cli_agent streams and notifying cursors that fell behind', async () => {
    const clock = createFakeClock(1_000_000)
    const dir = await makeTempDir()
    const db = openOpengitDb(path.join(dir, 'opengit.sqlite'), { now: clock.now })
    cleanups.push(() => db.close())

    // Seed a cli_agent event that is very old -> must NEVER be pruned by event bus retention!
    db.appendEvents({
      streamId: 'cli-agent-old',
      kind: CLI_AGENT_STREAM_KIND,
      createdAt: 1,
      events: [
        {
          type: 'agent_created',
          at: 1,
          payload: { harnessId: 'claude', repoPath: '/r', cwd: '/r', status: 'idle' },
        },
      ],
    })

    const logs: Array<{ level: string; message: string; context?: unknown }> = []
    const bus = createEventBus({
      db: db.rawDb,
      now: clock.now,
      timers: clock.timers,
      onLog: (level, message, context) => logs.push({ level, message, context }),
      retention: {
        maxAgeMs: 7 * 24 * 60 * 60 * 1000,
        maxPerTopic: 2,
      },
    })
    cleanups.push(() => bus.dispose())

    // Subscriber processes event 1, then goes offline.
    const e1 = bus.publish('bot.settled', { botId: 'b1', aborted: false, at: clock.now() }, { durable: true })!
    const sub = bus.subscribeDurable('offline-sub', 'bot.settled', () => undefined)
    await sub.ready
    expect(bus.getCursor('offline-sub', 'bot.settled')).toBe(e1.seq)
    sub.unsubscribe()

    // Publish an old event (day 0) and 3 fresh events (day 10) -> age + count pruning will remove e1, e2, and e3.
    const e2 = bus.publish('bot.settled', { botId: 'b2', aborted: false, at: clock.now() }, { durable: true })!
    clock.advance(10 * 24 * 60 * 60 * 1000) // +10 days
    const e3 = bus.publish('bot.settled', { botId: 'b3', aborted: false, at: clock.now() }, { durable: true })!
    bus.publish('bot.settled', { botId: 'b4', aborted: false, at: clock.now() }, { durable: true })
    const e5 = bus.publish('bot.settled', { botId: 'b5', aborted: false, at: clock.now() }, { durable: true })!

    const pruned = bus.pruneRetention()
    expect(pruned.deletedByAge).toBe(2) // e1, e2 older than 7 days
    expect(pruned.deletedByCount).toBe(1) // e3 pruned to keep maxPerTopic = 2 (e4, e5)
    expect(pruned.totalDeleted).toBe(3)
    expect(pruned.cursorsBehind).toEqual([
      {
        subscriberId: 'offline-sub',
        streamId: durableStreamIdForTopic('bot.settled'),
        pattern: 'bot.settled',
        cursorSeq: e1.seq,
        prunedThroughSeq: e3.seq,
      },
    ])
    expect(logs.some((l) => l.level === 'warn' && l.message.includes('fell behind retention pruning'))).toBe(true)

    // Verify cli_agent stream event was NOT touched!
    expect(db.streamEvents('cli-agent-old')).toHaveLength(1)
    expect(e2.seq).toBeGreaterThan(e1.seq!)

    // When offline-sub resumes, it gets notified via onCursorBehind, skips pruned gap, and receives e4 + e5.
    const behindNotifications: CursorBehindInfo[] = []
    const resumedIds: string[] = []
    const resumed = bus.subscribeDurable(
      'offline-sub',
      'bot.settled',
      (payload) => {
        resumedIds.push(payload.botId)
      },
      { onCursorBehind: (info) => behindNotifications.push(info) },
    )
    await resumed.ready

    expect(behindNotifications).toEqual([
      {
        subscriberId: 'offline-sub',
        streamId: durableStreamIdForTopic('bot.settled'),
        pattern: 'bot.settled',
        cursorSeq: e1.seq,
        prunedThroughSeq: e3.seq,
      },
    ])
    expect(resumedIds).toEqual(['b4', 'b5'])
    expect(bus.getCursor('offline-sub', 'bot.settled')).toBe(e5.seq)
  })

  it('merges recent() across ephemeral ring buffer and durable SQLite log without duplicates', async () => {
    const clock = createFakeClock(10_000)
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')

    const db1 = openOpengitDb(dbPath, { now: clock.now })
    const bus1 = createEventBus({ db: db1.rawDb, now: clock.now, recentRingLimit: 3 })

    bus1.publish('bot.settled', { botId: 'd1', aborted: false, at: clock.now() }, { durable: true })
    clock.advance(10)
    bus1.publish('repo.changed', { repoPath: '/r1', reason: 'head' })
    clock.advance(10)
    bus1.publish('repo.changed', { repoPath: '/r2', reason: 'refs' })
    clock.advance(10)
    bus1.publish('bot.settled', { botId: 'd2', aborted: true, at: clock.now() }, { durable: true })

    // Deduplicated across ring and SQLite: d1, r1, r2, d2 (ring kept last 3: r1, r2, d2; SQLite has d1, d2)
    const allRecent = bus1.recent('*', 10)
    expect(allRecent.map((e) => e.topic)).toEqual(['bot.settled', 'repo.changed', 'repo.changed', 'bot.settled'])

    const botRecent = bus1.recent('bot.*', 1)
    expect(botRecent).toHaveLength(1)
    expect((botRecent[0].payload as { botId: string }).botId).toBe('d2')

    bus1.dispose()
    db1.close()

    // After restart, ring is empty but recent() still returns durable events from SQLite.
    const db2 = openOpengitDb(dbPath, { now: clock.now })
    cleanups.push(() => db2.close())
    const bus2 = createEventBus({ db: db2.rawDb, now: clock.now })
    cleanups.push(() => bus2.dispose())

    const afterRestart = bus2.recent('bot.settled', 10)
    expect(afterRestart.map((e) => (e.payload as { botId: string }).botId)).toEqual(['d1', 'd2'])
  })

  it('degrades safely without throwing when opengit.sqlite is unavailable or in degraded mode', async () => {
    const logs: Array<{ level: string; message: string }> = []
    const degradedSharedDb: SharedOpengitDb = {
      open: () => null,
      get: () => null,
      getRawDb: () => null,
      getDegraded: () => ({
        status: 'degraded',
        reason: 'newer-version',
        message: 'Schema newer than supported',
        currentVersion: 99,
        maxKnownVersion: OPENGIT_SCHEMA_VERSION,
        alert: {
          id: 'alert-1',
          database: 'opengit',
          kind: 'newer-version',
          severity: 'error',
          title: 'Database newer than app',
          body: 'Schema newer than supported',
          at: 1000,
        },
      }),
      isClosed: () => false,
      close: () => undefined,
    }

    const bus = createEventBus({
      sharedDb: degradedSharedDb,
      onLog: (level, message) => logs.push({ level, message }),
    })
    cleanups.push(() => bus.dispose())

    const received: EventEnvelope[] = []
    const sub = bus.subscribeDurable('degraded-sub', 'bot.settled', (_p, env) => {
      received.push(env)
    })
    await sub.ready

    const env = bus.publish('bot.settled', { botId: 'b1', aborted: false, at: 100 }, { durable: true })
    expect(env?.durable).toBe(false)
    expect(env?.seq).toBeNull()
    await flushMicrotasks()

    expect(received).toHaveLength(1)
    expect((received[0].payload as { botId: string }).botId).toBe('b1')
    expect(bus.pruneRetention().totalDeleted).toBe(0)
    expect(logs.some((l) => l.level === 'warn')).toBe(true)
  })
})

describe('main/events renderer bridge and migrated producers', () => {
  it('forwards only whitelisted topics to matching AppEvents names and preserves payload shapes', async () => {
    const bus = createEventBus()
    cleanups.push(() => bus.dispose())

    const emitted: Array<{ event: keyof AppEvents; payload: unknown }> = []
    const detach = attachRendererBridge(bus, (event, payload) => {
      emitted.push({ event, payload })
    })

    expect(bus.subscriberCount()).toBe(Object.keys(RENDERER_EVENT_BRIDGE).length)

    // Whitelisted topics forward with exact payload shapes
    const repoPayload = { repoPath: '/repo/a', reason: 'head' as const, commonDir: '/repo/a/.git' }
    const progressPayload = { repoPath: '/repo/a', progress: { phase: 'fetch', percent: 42, text: 'Fetching 42%' } }
    const agentStatusPayload = { id: 'term-1', agent: 'Claude Code', sessionId: 'sess-1' }

    bus.publish('repo.changed', repoPayload)
    bus.publish('git.progress', progressPayload)
    bus.publish('agent.status', agentStatusPayload)

    // Non-whitelisted internal domain topics MUST NOT be forwarded to the renderer!
    bus.publish('bot.settled', { botId: 'bot-1', aborted: false, at: 100 })
    bus.publish('bot.message', { botId: 'bot-1', role: 'assistant', text: 'done', at: 100 })
    bus.publish('rule.changed', { botId: 'bot-1', items: [] })
    bus.publish('queue.message', {
      type: 'enqueued',
      queue: 'test',
      id: 'm1',
      state: 'queued',
      previousState: null,
      partitionKey: null,
      dedupeKey: null,
      mutexKey: null,
      priority: 0,
      attempts: 0,
      maxAttempts: 5,
      availableAt: 100,
      leaseUntil: null,
      claimedBy: null,
      lastError: null,
      at: 100,
    })
    bus.publish('workflow.run.changed', { runId: 'run-1', state: 'running', at: 100 })
    bus.publish('issue.changed', { provider: 'github', issueId: 104, action: 'updated', at: 100 })

    await flushMicrotasks()

    expect(emitted).toEqual([
      { event: 'repo:changed', payload: repoPayload },
      { event: 'git:progress', payload: progressPayload },
      { event: 'agent:status', payload: agentStatusPayload },
    ])

    detach()
    expect(bus.subscriberCount()).toBe(0)

    bus.publish('repo.changed', { repoPath: '/repo/b', reason: 'refs' })
    await flushMicrotasks()
    expect(emitted).toHaveLength(3)
  })

  it('migrated cliAgents, queues, jobs, and bots producers emit domain facts onto the bus and preserve bridged renderer payloads', async () => {
    const dir = await makeTempDir()
    const db = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    cleanups.push(() => db.close())

    const bus = createEventBus({ db: db.rawDb })
    cleanups.push(() => bus.dispose())

    const bridged: Array<{ event: keyof AppEvents; payload: unknown }> = []
    const detach = attachRendererBridge(bus, (event, payload) => {
      bridged.push({ event, payload })
    })
    cleanups.push(detach)

    // 1. CLI Agents -> publishes cliAgent.events -> bridged to events:batch
    const cliAgents = createCliAgentsService({
      dataDir: () => dir,
      eventBus: bus,
    })
    cleanups.push(() => cliAgents.shutdown())
    cliAgents.open()

    const cliEventsReceived: unknown[] = []
    bus.subscribe('cliAgent.events', (batch) => {
      cliEventsReceived.push(batch)
    })

    cliAgents.terminalHooks.createFromTerminal('term-1', {
      cwd: '/repo/demo',
      repoPath: '/repo/demo',
      worktreePath: null,
      branch: 'main',
      harnessId: 'claude',
      task: 'Investigate bug',
    })
    await flushMicrotasks()

    expect(cliEventsReceived).toHaveLength(1)
    const batchBroadcast = bridged.find((b) => b.event === 'events:batch')
    expect(batchBroadcast).toBeDefined()
    expect((batchBroadcast!.payload as AppEvents['events:batch']).events[0]?.type).toBe('agent_created')

    // 2. Queues -> publishes queue.message (not bridged to renderer)
    const queueEvents: string[] = []
    bus.subscribe('queue.message', (ev) => {
      queueEvents.push(`${ev.queue}:${ev.type}`)
    })
    const queues = createQueuesService({ db: db.rawDb, manual: true, eventBus: bus })
    cleanups.push(() => queues.shutdown())
    queues.start()
    queues.push('demo.q', { hello: 'world' })
    await flushMicrotasks()
    expect(queueEvents).toEqual(['demo.q:enqueued'])

    // 3. Jobs -> publishes job.changed (domain fact) + job.list (bridged to jobs:changed)
    const jobDomainEvents: string[] = []
    bus.subscribe('job.changed', (ev) => {
      jobDomainEvents.push(`${ev.job.kind}:${ev.type}`)
    })
    const jobs = createJobsService({
      db: db.rawDb,
      manual: true,
      eventBus: bus,
      onChanged: (payload) => bus.publish('job.list', payload),
    })
    cleanups.push(() => jobs.shutdown())
    jobs.register('demo.job', { label: 'Demo', handler: async () => ({ ok: true }) })
    jobs.start()
    jobs.enqueue('demo.job', { target: 'a' })
    await flushMicrotasks()
    expect(jobDomainEvents).toEqual(['demo.job:enqueued'])
    expect(bridged.some((b) => b.event === 'jobs:changed')).toBe(true)

    // 4. Bots -> publishes bot.list, bot.event, bot.message, bot.settled, rule.changed
    const botDomainTopics: string[] = []
    bus.subscribe('bot.*', (_p, env) => {
      botDomainTopics.push(env.topic)
    })
    const ruleChanged: string[] = []
    bus.subscribe('rule.changed', (p) => {
      ruleChanged.push(p.botId)
    })

    const testModel: AgentModelInfo = {
      provider: 'openai',
      id: 'gpt-4o',
      name: 'GPT-4o',
      reasoning: false,
      images: false,
    }
    const fakeBackend: AiBackend = {
      listCatalogProviders: async () => [],
      listAvailableModels: async () => [testModel],
      listChatModels: async () => [testModel],
      resolveModel: async () => testModel,
      complete: async () => ({ text: 'ok', model: testModel }),
      runReadOnlyTask: async () => ({ text: 'ok', model: testModel }),
      createChatSession: async (sessionOpts) => {
        const listeners = new Set<(event: AgentChatSessionEvent) => void>()
        const handle: AgentChatSessionHandle = {
          get model() {
            return testModel
          },
          get reasoningEffort() {
            return 'off' as const
          },
          isStreaming: false,
          sessionFile: sessionOpts.sessionFile ?? path.join(sessionOpts.sessionDir ?? dir, 'session.jsonl'),
          subscribe: (fn) => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
          prompt: async () => {
            for (const fn of listeners) fn({ type: 'text', delta: 'Hello from bot' })
            for (const fn of listeners) fn({ type: 'message_end' })
            for (const fn of listeners) fn({ type: 'settled', aborted: false })
          },
          steer: async () => undefined,
          abort: async () => undefined,
          setModel: async () => testModel,
          syncModel: async () => undefined,
          setReasoningEffort: () => 'off',
          prepareAttachments: async () => ({ text: '', images: [], shown: [] }),
          dispose: () => undefined,
        }
        return handle
      },
      syncSettings: async () => undefined,
      shutdown: () => undefined,
    }

    const aiSettings: AiSettings = {
      providers: [{ id: 'openai', name: 'OpenAI', kind: 'builtin', enabled: true, apiKey: 'test', models: [] }],
      defaultModel: { provider: 'openai', id: 'gpt-4o' },
      chatModel: null,
    }
    const bots = createBotsApi({
      backend: fakeBackend,
      dataDir: () => dir,
      initialSettings: aiSettings,
      eventBus: bus,
    })
    cleanups.push(() => bots.shutdown())
    await bots.ready

    const created = await bots.api.create({ name: 'Event Bot', profile: 'Test bot for event bus verification' })
    await bots.api.saveSkill(created.id, { name: 'always-test', description: 'Testing checklist', content: 'Write tests' })
    await bots.api.prompt(created.id, 'Say hi')
    await flushMicrotasks()

    expect(botDomainTopics).toContain('bot.list')
    expect(botDomainTopics).toContain('bot.event')
    expect(botDomainTopics).toContain('bot.message')
    expect(botDomainTopics).toContain('bot.settled')
    expect(ruleChanged).toEqual([created.id])

    // Renderer bridge received bots:list, bots:event, bots:knowledge, and did NOT receive bot.settled/bot.message/rule.changed
    expect(bridged.some((b) => b.event === 'bots:list')).toBe(true)
    expect(bridged.some((b) => b.event === 'bots:event')).toBe(true)
    expect(bridged.some((b) => b.event === 'bots:knowledge')).toBe(true)
    expect((bridged as Array<{ event: string }>).some((b) => b.event === 'bot.settled' || b.event === 'bot.message')).toBe(false)
  })
})
