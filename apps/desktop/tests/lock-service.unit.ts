import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createLockService,
  LockAbortedError,
  LockClosedError,
  LockError,
  lockKey,
  LockTimeoutError,
  LockValidationError,
  matchesLockNamespace,
  MAX_LOCK_LABEL_LENGTH,
  MAX_LOCK_TIMER_DELAY_MS,
  type LockServiceEvent,
  type LockTimerHandle,
  type LockTimers,
} from '../src/main/lockService'
import { createBotsApi } from '../src/main/bots'
import type { AiBackend, AgentChatSessionHandle } from '../src/main/aiBackend'
import type { AgentModelInfo } from '../src/shared/agentChat'
import type { AiSettings } from '../src/shared/types'

const tempDirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

async function makeTempDir(prefix = 'opengit-locks-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn()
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
  timers: LockTimers
  pendingTimerCount: () => number
  scheduledDelays: number[]
}

function createFakeClock(startMs = 1_700_000_000_000): FakeClock {
  let current = startMs
  let nextId = 1
  const scheduled = new Map<number, { due: number; fn: () => void }>()
  const scheduledDelays: number[] = []

  const timers: LockTimers = {
    setTimeout(fn, delayMs) {
      const id = nextId++
      const clamped = Math.max(0, delayMs)
      scheduledDelays.push(clamped)
      scheduled.set(id, { due: current + clamped, fn })
      return { id } as unknown as LockTimerHandle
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
    scheduledDelays,
  }
}

interface TrackedAbortController {
  controller: AbortController
  signal: AbortSignal
  activeListenerCount: () => number
  totalAdded: () => number
  totalRemoved: () => number
}

function createTrackedAbortController(): TrackedAbortController {
  const controller = new AbortController()
  const raw = controller.signal
  const active = new Set<EventListenerOrEventListenerObject>()
  let added = 0
  let removed = 0

  const wrapped = {
    get aborted() {
      return raw.aborted
    },
    get reason() {
      return raw.reason
    },
    addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) {
      if (type === 'abort') {
        active.add(listener)
        added++
      }
      if (typeof options === 'object' && options?.once && type === 'abort') {
        const original = listener
        const onceWrapper: EventListener = (event) => {
          active.delete(original)
          if (typeof original === 'function') {
            original.call(raw, event)
          } else {
            original.handleEvent(event)
          }
        }
        ;(original as unknown as { __onceWrapper?: EventListener }).__onceWrapper = onceWrapper
        raw.addEventListener(type, onceWrapper, options)
        return
      }
      raw.addEventListener(type, listener, options)
    },
    removeEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions,
    ) {
      if (type === 'abort') {
        if (active.delete(listener)) removed++
        const onceWrapper = (listener as unknown as { __onceWrapper?: EventListener }).__onceWrapper
        if (onceWrapper) {
          raw.removeEventListener(type, onceWrapper, options)
          return
        }
      }
      raw.removeEventListener(type, listener, options)
    },
    dispatchEvent: (event: Event) => raw.dispatchEvent(event),
    throwIfAborted: () => raw.throwIfAborted(),
    onabort: null,
  } as unknown as AbortSignal

  return {
    controller,
    signal: wrapped,
    activeListenerCount: () => active.size,
    totalAdded: () => added,
    totalRemoved: () => removed,
  }
}

function createDeferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function createStubAiBackend(): AiBackend {
  const models: AgentModelInfo[] = [
    {
      provider: 'stub',
      id: 'stub-model',
      name: 'Stub Model',
      images: false,
      reasoning: false,
    },
  ]
  return {
    listCatalogProviders: async () => [],
    listAvailableModels: async () => models,
    listChatModels: async () => models,
    resolveModel: async () => models[0]!,
    complete: async () => ({ text: 'stub', model: models[0]! }),
    runReadOnlyTask: async () => ({ text: 'stub', model: models[0]! }),
    syncSettings: async () => undefined,
    createChatSession: async (): Promise<AgentChatSessionHandle> => {
      throw new Error('Stub backend createChatSession should not be called in lock lifecycle tests')
    },
    shutdown: () => undefined,
  }
}

describe('lockKey and matchesLockNamespace', () => {
  it('builds canonical namespaced keys without delimiter or encoding collisions', () => {
    expect(lockKey('bots.create')).toBe('bots.create')
    expect(lockKey('bot.agents-md', 'bot-1234567890')).toBe('bot.agents-md:bot-1234567890')
    expect(lockKey('skill-source.scan', 'src-1')).toBe('skill-source.scan:src-1')
    expect(lockKey('issue', 188)).toBe('issue:188')

    // Colon in a single part must never collide with two separate parts.
    const singleWithColon = lockKey('skill-source.scan', 'a:b')
    const twoParts = lockKey('skill-source.scan', 'a', 'b')
    expect(singleWithColon).toBe('skill-source.scan:a%3Ab')
    expect(twoParts).toBe('skill-source.scan:a:b')
    expect(singleWithColon).not.toBe(twoParts)

    // Literal percent-encoded text must not collide with raw colon.
    const literalPercent = lockKey('skill-source.scan', 'a%3Ab')
    expect(literalPercent).toBe('skill-source.scan:a%253Ab')
    expect(literalPercent).not.toBe(singleWithColon)

    // Distinct arity with empty parts remains collision-free.
    const noParts = lockKey('ns')
    const oneEmpty = lockKey('ns', '')
    const twoEmpty = lockKey('ns', '', '')
    expect(new Set([noParts, oneEmpty, twoEmpty]).size).toBe(3)

    // Unicode and lone surrogates encode cleanly without throwing.
    const loneSurrogate = lockKey('ns', 'bad\uD800pair')
    expect(loneSurrogate).toContain('%uD800')
    expect(loneSurrogate).not.toBe(lockKey('ns', 'bad%uD800pair'))
  })

  it('rejects invalid namespaces and key parts with LockValidationError', () => {
    for (const invalidNs of ['', '   ', 'bots:create', 'bots create', '.leading', '-leading', 'ns\nline']) {
      expect(() => lockKey(invalidNs)).toThrow(LockValidationError)
    }
    expect(() => lockKey(null as unknown as string)).toThrow(LockValidationError)
    expect(() => lockKey('ns', Number.NaN)).toThrow(LockValidationError)
    expect(() => lockKey('ns', Number.POSITIVE_INFINITY)).toThrow(LockValidationError)
    expect(() => lockKey('ns', undefined as unknown as string)).toThrow(LockValidationError)
    expect(() => lockKey('ns', {} as unknown as string)).toThrow(LockValidationError)
  })

  it('matches exact, part-delimited, and dot-delimited namespaces without false prefixes', () => {
    expect(matchesLockNamespace('bots.create', 'bots.create')).toBe(true)
    expect(matchesLockNamespace('bots.create', 'bots')).toBe(true)
    expect(matchesLockNamespace('bot.agents-md:bot-1', 'bot.agents-md')).toBe(true)
    expect(matchesLockNamespace('bot.agents-md:bot-1', 'bot')).toBe(true)

    expect(matchesLockNamespace('bots.create', 'bot')).toBe(false)
    expect(matchesLockNamespace('botstore:1', 'bot')).toBe(false)
    expect(matchesLockNamespace('bot.agents-md2:bot-1', 'bot.agents-md')).toBe(false)
  })
})

describe('createLockService core exclusion, fairness, and handle semantics', () => {
  it('enforces mutual exclusion across many concurrent tasks on the same key', async () => {
    const locks = createLockService()
    const key = lockKey('bots.create')
    let active = 0
    let maxActive = 0
    let completed = 0

    const tasks = Array.from({ length: 40 }, (_, idx) =>
      locks.withLock(key, async () => {
        active++
        maxActive = Math.max(maxActive, active)
        // Interleave microtasks and macrotasks to expose any exclusion race.
        await Promise.resolve()
        if (idx % 5 === 0) {
          await new Promise((resolve) => setTimeout(resolve, 1))
        }
        completed++
        active--
        return idx
      }),
    )

    const results = await Promise.all(tasks)
    expect(maxActive).toBe(1)
    expect(active).toBe(0)
    expect(completed).toBe(40)
    expect(results).toEqual(Array.from({ length: 40 }, (_, i) => i))
    expect(locks.getDiagnostics().activeKeyCount).toBe(0)
  })

  it('allows distinct keys to execute concurrently without blocking each other', async () => {
    const locks = createLockService()
    const gateA = createDeferred<void>()
    const enteredA = createDeferred<void>()
    let bFinishedWhileAHeld = false
    let aReleased = false

    const taskA = locks.withLock(lockKey('bot.agents-md', 'bot-a'), async () => {
      enteredA.resolve()
      await gateA.promise
      aReleased = true
      return 'A'
    })

    await enteredA.promise

    const resultB = await locks.withLock(lockKey('bot.agents-md', 'bot-b'), async () => {
      bFinishedWhileAHeld = !aReleased
      return 'B'
    })

    expect(resultB).toBe('B')
    expect(bFinishedWhileAHeld).toBe(true)

    gateA.resolve()
    expect(await taskA).toBe('A')
  })

  it('serves waiters strictly FIFO and prevents barging via synchronous handoff', async () => {
    const locks = createLockService()
    const key = lockKey('fifo.test', 'k1')
    const order: string[] = []

    const handleA = await locks.acquire(key, { label: 'A' })
    order.push('A-acquired')

    const promiseB = locks.acquire(key, { label: 'B' }).then((handleB) => {
      order.push('B-acquired')
      return handleB
    })
    const promiseC = locks.acquire(key, { label: 'C' }).then((handleC) => {
      order.push('C-acquired')
      return handleC
    })

    // Release A synchronously: ownership MUST transfer synchronously to B.
    handleA.release()

    // Immediate synchronous tryAcquire MUST fail (no barging between release and B's microtask!).
    expect(locks.tryAcquire(key, { label: 'barger-try' })).toBeNull()

    // Immediate synchronous acquire MUST queue behind C (not jump ahead of B or C!).
    const promiseD = locks.acquire(key, { label: 'D' }).then((handleD) => {
      order.push('D-acquired')
      return handleD
    })

    // Diagnostics immediately reflect B as holder with C and D waiting.
    const diagAfterHandoff = locks.getDiagnostics()
    expect(diagAfterHandoff.activeKeyCount).toBe(1)
    expect(diagAfterHandoff.keys[0]?.label).toBe('B')
    expect(diagAfterHandoff.keys[0]?.waitingCount).toBe(2)

    const handleB = await promiseB
    expect(handleB.active).toBe(true)
    handleB.release()

    const handleC = await promiseC
    handleC.release()

    const handleD = await promiseD
    handleD.release()

    expect(order).toEqual(['A-acquired', 'B-acquired', 'C-acquired', 'D-acquired'])
    expect(locks.getDiagnostics().activeKeyCount).toBe(0)
  })

  it('propagates withLock sync return, async resolve, sync throw, async rejection, and non-Error throws while always releasing', async () => {
    const locks = createLockService()
    const key = lockKey('with-lock.prop')

    // Sync return
    expect(await locks.withLock(key, () => 42)).toBe(42)
    // Async return
    expect(await locks.withLock(key, async () => 'async-ok')).toBe('async-ok')

    // Sync throw propagates exact error object and releases lock
    const syncErr = new Error('sync boom')
    await expect(
      locks.withLock(key, () => {
        throw syncErr
      }),
    ).rejects.toBe(syncErr)
    expect(locks.getDiagnostics().activeKeyCount).toBe(0)

    // Async rejection propagates exact error object and hands off to queued waiter
    const asyncErr = new Error('async boom')
    const gate = createDeferred<void>()
    const first = locks.withLock(key, async () => {
      await gate.promise
      throw asyncErr
    })
    const second = locks.withLock(key, () => 'recovered')
    gate.resolve()

    await expect(first).rejects.toBe(asyncErr)
    expect(await second).toBe('recovered')

    // Non-Error rejection also releases cleanly
    const customPayload = { reason: 'custom' }
    await expect(
      locks.withLock(key, () => Promise.reject(customPayload)),
    ).rejects.toBe(customPayload)

    // Lock is still usable afterwards
    const h = locks.tryAcquire(key)
    expect(h).not.toBeNull()
    h!.release()
  })

  it('enforces idempotent handle-scoped release that cannot release another holder', async () => {
    const locks = createLockService()
    const key = lockKey('handle.scope')

    const h1 = await locks.acquire(key, { label: 'h1' })
    expect(h1.active).toBe(true)
    expect(h1.key).toBe(key)
    expect(h1.label).toBe('h1')

    const h2Promise = locks.acquire(key, { label: 'h2' })

    h1.release()
    expect(h1.active).toBe(false)

    const h2 = await h2Promise
    expect(h2.active).toBe(true)

    // Repeated release calls on h1 must be safe no-ops and MUST NOT release h2.
    h1.release()
    h1.release()
    expect(h2.active).toBe(true)
    expect(locks.tryAcquire(key)).toBeNull()
    expect(locks.getDiagnostics().keys[0]?.label).toBe('h2')

    h2.release()
    expect(h2.active).toBe(false)
    h2.release()
    expect(locks.getDiagnostics().activeKeyCount).toBe(0)
  })

  it('handles tryAcquire when free vs held and never queues', async () => {
    const locks = createLockService()
    const key = lockKey('try.acquire')

    const h1 = locks.tryAcquire(key, { label: 'fast' })
    expect(h1).not.toBeNull()
    expect(h1!.active).toBe(true)
    expect(h1!.label).toBe('fast')

    // While held, tryAcquire returns null without queueing.
    expect(locks.tryAcquire(key)).toBeNull()
    expect(locks.getDiagnostics().keys[0]?.waitingCount).toBe(0)

    h1!.release()

    const h2 = locks.tryAcquire(key)
    expect(h2).not.toBeNull()
    h2!.release()

    const counters = locks.getDiagnostics().counters
    expect(counters.tryAcquires).toBe(2)
    expect(counters.tryAcquireMisses).toBe(1)
    expect(counters.acquires).toBe(2)
    expect(counters.releases).toBe(2)
  })

  it('enforces non-reentrant ownership without stealing an active holder', async () => {
    const clock = createFakeClock()
    const locks = createLockService({ now: clock.now, timers: clock.timers })
    const key = lockKey('non.reentrant')

    const result = await locks.withLock(key, async () => {
      const nested = locks.acquire(key, { timeoutMs: 50, label: 'nested' })
      clock.advance(50)
      await expect(nested).rejects.toBeInstanceOf(LockTimeoutError)
      // Original holder still exclusively owns the key.
      expect(locks.tryAcquire(key)).toBeNull()
      return 'outer-completed'
    })

    expect(result).toBe('outer-completed')
    expect(locks.getDiagnostics().activeKeyCount).toBe(0)
  })
})

describe('validation errors', () => {
  it('validates keys, options, callbacks, factory options, and diagnostics filters before touching state', async () => {
    const locks = createLockService()

    // Invalid keys
    for (const badKey of ['', '   ', '\t\n', null as unknown as string, 123 as unknown as string]) {
      await expect(locks.acquire(badKey)).rejects.toBeInstanceOf(LockValidationError)
      await expect(locks.withLock(badKey, () => 1)).rejects.toBeInstanceOf(LockValidationError)
      expect(() => locks.tryAcquire(badKey)).toThrow(LockValidationError)
    }

    // Invalid options
    await expect(locks.acquire('k', { timeoutMs: -1 })).rejects.toBeInstanceOf(LockValidationError)
    await expect(locks.acquire('k', { timeoutMs: Number.NaN })).rejects.toBeInstanceOf(LockValidationError)
    await expect(locks.acquire('k', { timeoutMs: Number.POSITIVE_INFINITY })).rejects.toBeInstanceOf(LockValidationError)
    await expect(locks.acquire('k', { timeoutMs: '10' as unknown as number })).rejects.toBeInstanceOf(LockValidationError)
    await expect(locks.acquire('k', { signal: {} as AbortSignal })).rejects.toBeInstanceOf(LockValidationError)
    await expect(locks.acquire('k', { label: 42 as unknown as string })).rejects.toBeInstanceOf(LockValidationError)
    await expect(locks.acquire('k', null as unknown as Record<string, never>)).rejects.toBeInstanceOf(LockValidationError)
    await expect(locks.acquire('k', [] as unknown as Record<string, never>)).rejects.toBeInstanceOf(LockValidationError)
    expect(() => locks.tryAcquire('k', { label: 99 as unknown as string })).toThrow(LockValidationError)

    // Invalid callback in withLock must not acquire lock
    await expect(
      locks.withLock('k', 'not-a-fn' as unknown as () => void),
    ).rejects.toBeInstanceOf(LockValidationError)

    // Invalid diagnostics filter
    expect(() => locks.getDiagnostics(null as unknown as { namespace?: string })).toThrow(LockValidationError)
    expect(() => locks.getDiagnostics({ namespace: 123 as unknown as string })).toThrow(LockValidationError)

    // Invalid factory options
    expect(() => createLockService({ now: 'bad' as unknown as () => number })).toThrow(LockValidationError)
    expect(() => createLockService({ timers: {} as unknown as LockTimers })).toThrow(LockValidationError)
    expect(() => createLockService({ onEvent: 1 as unknown as (e: LockServiceEvent) => void })).toThrow(LockValidationError)
    expect(() => createLockService({ onLog: 1 as unknown as () => void })).toThrow(LockValidationError)

    // Lock state & counters remained completely untouched
    const diag = locks.getDiagnostics()
    expect(diag.activeKeyCount).toBe(0)
    expect(diag.counters.acquires).toBe(0)
    expect(diag.counters.waits).toBe(0)
    expect(diag.counters.aborts).toBe(0)
    expect(diag.counters.timeouts).toBe(0)
  })
})

describe('cancellation, timeouts, cleanup, and deterministic races', () => {
  it('rejects already-aborted signals immediately without queueing or holding state even when free', async () => {
    const clock = createFakeClock()
    const locks = createLockService({ now: clock.now, timers: clock.timers })
    const tracked = createTrackedAbortController()
    const abortReason = new Error('cancelled before start')
    tracked.controller.abort(abortReason)

    const key = lockKey('abort.pre')
    const err = await locks.acquire(key, { signal: tracked.signal, timeoutMs: 100 }).catch((e) => e)
    expect(err).toBeInstanceOf(LockAbortedError)
    expect(err).toBeInstanceOf(LockError)
    expect(err.code).toBe('LOCK_ABORTED')
    expect(err.key).toBe(key)
    expect(err.reason).toBe(abortReason)
    expect(err.cause).toBe(abortReason)

    expect(clock.pendingTimerCount()).toBe(0)
    expect(tracked.totalAdded()).toBe(0)
    expect(locks.getDiagnostics().activeKeyCount).toBe(0)
    expect(locks.getDiagnostics().counters.acquires).toBe(0)
    expect(locks.getDiagnostics().counters.aborts).toBe(1)

    // Key remains immediately acquirable
    const h = locks.tryAcquire(key)
    expect(h).not.toBeNull()
    h!.release()
  })

  it('aborts a queued waiter, cleans up timers and listeners, and hands off cleanly to remaining waiters', async () => {
    const clock = createFakeClock()
    const locks = createLockService({ now: clock.now, timers: clock.timers })
    const key = lockKey('abort.queued')

    const h1 = await locks.acquire(key)
    const trackedB = createTrackedAbortController()
    const waitB = locks.acquire(key, { signal: trackedB.signal, timeoutMs: 5_000, label: 'B' })
    const waitC = locks.acquire(key, { label: 'C' })

    expect(clock.pendingTimerCount()).toBe(1)
    expect(trackedB.activeListenerCount()).toBe(1)
    expect(locks.getDiagnostics().keys[0]?.waitingCount).toBe(2)

    clock.advance(250)
    trackedB.controller.abort('user cancelled')

    const err = await waitB.catch((e) => e)
    expect(err).toBeInstanceOf(LockAbortedError)
    expect(err.code).toBe('LOCK_ABORTED')
    expect(err.reason).toBe('user cancelled')

    // Timer and abort listener must be cleaned up immediately.
    expect(clock.pendingTimerCount()).toBe(0)
    expect(trackedB.activeListenerCount()).toBe(0)
    expect(locks.getDiagnostics().keys[0]?.waitingCount).toBe(1)

    h1.release()
    const hC = await waitC
    expect(hC.label).toBe('C')
    hC.release()

    expect(locks.getDiagnostics().activeKeyCount).toBe(0)
  })

  it('times out a queued waiter, cleans up abort listeners, and supports timeoutMs=0 and >32-bit delays', async () => {
    const clock = createFakeClock()
    const locks = createLockService({ now: clock.now, timers: clock.timers })
    const key = lockKey('timeout.test')

    // timeoutMs=0 succeeds immediately when free
    const hFree = await locks.acquire(key, { timeoutMs: 0 })
    expect(hFree.active).toBe(true)

    // timeoutMs=0 rejects immediately when held without queueing or arming timers
    const zeroErr = await locks.acquire(key, { timeoutMs: 0 }).catch((e) => e)
    expect(zeroErr).toBeInstanceOf(LockTimeoutError)
    expect(zeroErr.code).toBe('LOCK_TIMEOUT')
    expect(zeroErr.timeoutMs).toBe(0)
    expect(clock.pendingTimerCount()).toBe(0)
    expect(locks.getDiagnostics().keys[0]?.waitingCount).toBe(0)

    // Queued waiter with timeout + abort signal cleans up abort listener on timeout
    const tracked = createTrackedAbortController()
    const waitTimed = locks.acquire(key, { timeoutMs: 1_000, signal: tracked.signal })
    expect(clock.pendingTimerCount()).toBe(1)
    expect(tracked.activeListenerCount()).toBe(1)

    clock.advance(999)
    expect(locks.getDiagnostics().keys[0]?.waitingCount).toBe(1)
    clock.advance(1)

    const timeoutErr = await waitTimed.catch((e) => e)
    expect(timeoutErr).toBeInstanceOf(LockTimeoutError)
    expect(timeoutErr.code).toBe('LOCK_TIMEOUT')
    expect(timeoutErr.key).toBe(key)
    expect(timeoutErr.timeoutMs).toBe(1_000)
    expect(clock.pendingTimerCount()).toBe(0)
    expect(tracked.activeListenerCount()).toBe(0)

    // Far-future timeout (> 2^31-1 ms) clamps chunk delays and fires at total timeout
    const hugeTimeout = MAX_LOCK_TIMER_DELAY_MS + 5_000
    const waitHuge = locks.acquire(key, { timeoutMs: hugeTimeout })
    expect(clock.scheduledDelays[clock.scheduledDelays.length - 1]).toBe(MAX_LOCK_TIMER_DELAY_MS)
    clock.advance(MAX_LOCK_TIMER_DELAY_MS)
    expect(clock.pendingTimerCount()).toBe(1)
    expect(clock.scheduledDelays[clock.scheduledDelays.length - 1]).toBe(5_000)
    clock.advance(5_000)
    await expect(waitHuge).rejects.toBeInstanceOf(LockTimeoutError)
    expect(clock.pendingTimerCount()).toBe(0)

    hFree.release()
    expect(locks.getDiagnostics().activeKeyCount).toBe(0)
  })

  it('resolves abort-vs-handoff races deterministically in all orderings', async () => {
    const clock = createFakeClock()
    const locks = createLockService({ now: clock.now, timers: clock.timers })
    const key = lockKey('race.abort')

    // Case 1: release() grants B synchronously, THEN abort fires before microtasks flush.
    // B MUST receive the lock (never rejected) and lock MUST NOT leak.
    {
      const hA = await locks.acquire(key)
      const trackedB = createTrackedAbortController()
      const waitB = locks.acquire(key, { signal: trackedB.signal, timeoutMs: 500, label: 'B' })

      hA.release()
      // Abort fires synchronously right after handoff, before waitB's .then runs.
      trackedB.controller.abort('late abort')

      const hB = await waitB
      expect(hB.active).toBe(true)
      expect(hB.label).toBe('B')
      expect(clock.pendingTimerCount()).toBe(0)
      expect(trackedB.activeListenerCount()).toBe(0)
      hB.release()
      expect(locks.getDiagnostics().activeKeyCount).toBe(0)
    }

    // Case 2: abort fires first, THEN release() runs.
    // B MUST reject and NEVER receive the lock; C receives the lock.
    {
      const hA = await locks.acquire(key)
      const trackedB = createTrackedAbortController()
      const waitB = locks.acquire(key, { signal: trackedB.signal, label: 'B' })
      const waitC = locks.acquire(key, { label: 'C' })

      trackedB.controller.abort('first abort')
      hA.release()

      await expect(waitB).rejects.toBeInstanceOf(LockAbortedError)
      const hC = await waitC
      expect(hC.label).toBe('C')
      hC.release()
    }

    // Case 3: Earlier listener on the SAME AbortSignal calls hA.release() synchronously
    // during controller.abort() before lockService's own abort listener runs.
    // Because signal.aborted is already true, B MUST be rejected and skipped, and C gets the lock.
    {
      const hA = await locks.acquire(key)
      const controller = new AbortController()
      controller.signal.addEventListener('abort', () => {
        hA.release()
      })
      const waitB = locks.acquire(key, { signal: controller.signal, label: 'B' })
      const waitC = locks.acquire(key, { label: 'C' })

      controller.abort('same-tick listener race')

      await expect(waitB).rejects.toBeInstanceOf(LockAbortedError)
      const hC = await waitC
      expect(hC.label).toBe('C')
      expect(hC.active).toBe(true)
      hC.release()
      expect(locks.getDiagnostics().activeKeyCount).toBe(0)
    }
  })

  it('resolves timeout-vs-release races deterministically without double-settlement or stray locks', async () => {
    const key = lockKey('race.timeout')

    // Case 1: release() wins before timeout, even if a stale timer callback fires anyway.
    {
      const staleCallbacks: Array<() => void> = []
      let cleared = 0
      const timers: LockTimers = {
        setTimeout(fn) {
          staleCallbacks.push(fn)
          return {}
        },
        clearTimeout() {
          cleared++
        },
      }
      const locks = createLockService({ timers })
      const hA = await locks.acquire(key)
      const waitB = locks.acquire(key, { timeoutMs: 100, label: 'B' })

      hA.release()
      expect(cleared).toBe(1)
      // Simulate a timer callback that still executes despite clearTimeout.
      for (const cb of staleCallbacks) cb()

      const hB = await waitB
      expect(hB.active).toBe(true)
      expect(hB.label).toBe('B')
      hB.release()
      expect(locks.getDiagnostics().activeKeyCount).toBe(0)
    }

    // Case 2: timeout wins right before release().
    {
      const clock = createFakeClock()
      const locks = createLockService({ now: clock.now, timers: clock.timers })
      const hA = await locks.acquire(key)
      const waitB = locks.acquire(key, { timeoutMs: 100, label: 'B' })
      const waitC = locks.acquire(key, { label: 'C' })

      clock.advance(100)
      hA.release()

      await expect(waitB).rejects.toBeInstanceOf(LockTimeoutError)
      const hC = await waitC
      expect(hC.label).toBe('C')
      hC.release()
      expect(locks.getDiagnostics().activeKeyCount).toBe(0)
    }
  })

  it('removes selected head, middle, and tail waiters cleanly while preserving remaining FIFO order', async () => {
    const clock = createFakeClock()
    const locks = createLockService({ now: clock.now, timers: clock.timers })
    const key = lockKey('multi.waiters')

    const h0 = await locks.acquire(key, { label: 'H0' })

    const c1 = createTrackedAbortController()
    const c2 = createTrackedAbortController()
    const c5 = createTrackedAbortController()

    clock.advance(10)
    const w1 = locks.acquire(key, { signal: c1.signal, label: 'W1' })
    clock.advance(10)
    const w2 = locks.acquire(key, { signal: c2.signal, label: 'W2' })
    clock.advance(10)
    const w3 = locks.acquire(key, { label: 'W3' })
    clock.advance(10)
    const w4 = locks.acquire(key, { timeoutMs: 50, label: 'W4' })
    clock.advance(10)
    const w5 = locks.acquire(key, { signal: c5.signal, label: 'W5' })
    clock.advance(10)
    const w6 = locks.acquire(key, { label: 'W6' })

    expect(locks.getDiagnostics().keys[0]?.waitingCount).toBe(6)
    expect(locks.getDiagnostics().keys[0]?.oldestWaitAgeMs).toBe(50)

    // Remove middle (W2)
    c2.controller.abort('middle')
    await expect(w2).rejects.toBeInstanceOf(LockAbortedError)
    expect(locks.getDiagnostics().keys[0]?.waitingCount).toBe(5)

    // Remove head (W1) -> oldest wait should advance to W3
    c1.controller.abort('head')
    await expect(w1).rejects.toBeInstanceOf(LockAbortedError)
    expect(locks.getDiagnostics().keys[0]?.waitingCount).toBe(4)
    expect(locks.getDiagnostics().keys[0]?.oldestWaitAgeMs).toBe(30)

    // Timeout W4 (advance 30ms: W4 was enqueued at t+40, current is t+60, timeout is 50ms -> due at t+90)
    clock.advance(30)
    await expect(w4).rejects.toBeInstanceOf(LockTimeoutError)
    expect(locks.getDiagnostics().keys[0]?.waitingCount).toBe(3)

    // Remove near-tail (W5)
    c5.controller.abort('tail-ish')
    await expect(w5).rejects.toBeInstanceOf(LockAbortedError)
    expect(locks.getDiagnostics().keys[0]?.waitingCount).toBe(2)

    // Remaining waiters W3 and W6 must execute in strict FIFO order
    h0.release()
    const h3 = await w3
    expect(h3.label).toBe('W3')
    h3.release()

    const h6 = await w6
    expect(h6.label).toBe('W6')
    h6.release()

    expect(clock.pendingTimerCount()).toBe(0)
    expect(c1.activeListenerCount()).toBe(0)
    expect(c2.activeListenerCount()).toBe(0)
    expect(c5.activeListenerCount()).toBe(0)
    expect(locks.getDiagnostics().activeKeyCount).toBe(0)
  })
})

describe('dispose, diagnostics, clock, and defensive hooks', () => {
  it('dispose rejects queued waiters, blocks new acquisitions, safely no-ops in-flight releases, and updates diagnostics', async () => {
    const clock = createFakeClock()
    const locks = createLockService({ now: clock.now, timers: clock.timers })
    const key1 = lockKey('bots.create')
    const key2 = lockKey('bot.agents-md', 'bot-1')

    const h1 = await locks.acquire(key1, { label: 'in-flight-1' })
    const h2 = await locks.acquire(key2, { label: 'in-flight-2' })

    const tracked = createTrackedAbortController()
    const w1 = locks.acquire(key1, { signal: tracked.signal, timeoutMs: 5_000 })
    const w2 = locks.withLock(key2, () => 'should-not-run', { timeoutMs: 5_000 })

    expect(locks.isDisposed()).toBe(false)
    expect(clock.pendingTimerCount()).toBe(2)
    expect(tracked.activeListenerCount()).toBe(1)

    locks.dispose()
    // Idempotent second dispose
    locks.dispose()

    expect(locks.isDisposed()).toBe(true)
    expect(h1.active).toBe(false)
    expect(h2.active).toBe(false)
    expect(clock.pendingTimerCount()).toBe(0)
    expect(tracked.activeListenerCount()).toBe(0)

    const e1 = await w1.catch((e) => e)
    const e2 = await w2.catch((e) => e)
    expect(e1).toBeInstanceOf(LockClosedError)
    expect(e1.code).toBe('LOCK_CLOSED')
    expect(e1.key).toBe(key1)
    expect(e2).toBeInstanceOf(LockClosedError)
    expect(e2.code).toBe('LOCK_CLOSED')

    // Subsequent attempts reject/throw LockClosedError
    await expect(locks.acquire(key1)).rejects.toBeInstanceOf(LockClosedError)
    await expect(locks.withLock(key1, () => 1)).rejects.toBeInstanceOf(LockClosedError)
    expect(() => locks.tryAcquire(key1)).toThrow(LockClosedError)

    // In-flight and already-released handles releasing after dispose safely no-op
    expect(() => h1.release()).not.toThrow()
    expect(() => h1.release()).not.toThrow()
    expect(() => h2.release()).not.toThrow()

    const diag = locks.getDiagnostics()
    expect(diag.disposed).toBe(true)
    expect(diag.activeKeyCount).toBe(0)
    expect(diag.totalWaiting).toBe(0)
    expect(diag.keys).toEqual([])
    expect(diag.counters.closedRejections).toBe(5)
  })

  it('reports bounded diagnostics with namespace filtering, deterministic timings, and zero state leak across many keys', async () => {
    const clock = createFakeClock(10_000)
    const locks = createLockService({ now: clock.now, timers: clock.timers })

    // Create and release 2,000 distinct keys — none should remain in memory.
    for (let i = 0; i < 2_000; i++) {
      await locks.withLock(lockKey('ephemeral.work', i), () => undefined)
    }
    expect(locks.getDiagnostics().activeKeyCount).toBe(0)
    expect(locks.getDiagnostics().counters.acquires).toBe(2_000)
    expect(locks.getDiagnostics().counters.releases).toBe(2_000)

    const longLabel = `  line1\nline2\t${'x'.repeat(200)}  `
    const hBots = await locks.acquire(lockKey('bots.create'), { label: longLabel })
    clock.advance(40)
    const wBots = locks.acquire(lockKey('bots.create'), { label: 'second' })
    clock.advance(60)
    const hSkill = await locks.acquire(lockKey('skill-source.scan', 'src-1'), { label: 'scan' })
    clock.advance(25)

    const all = locks.getDiagnostics()
    expect(all.disposed).toBe(false)
    expect(all.capturedAt).toBe(10_125)
    expect(all.activeKeyCount).toBe(2)
    expect(all.totalWaiting).toBe(1)

    const botsEntry = all.keys.find((k) => k.key === 'bots.create')!
    expect(botsEntry.held).toBe(true)
    expect(botsEntry.heldSince).toBe(10_000)
    expect(botsEntry.heldDurationMs).toBe(125)
    expect(botsEntry.waitingCount).toBe(1)
    expect(botsEntry.oldestWaitSince).toBe(10_040)
    expect(botsEntry.oldestWaitAgeMs).toBe(85)
    expect(botsEntry.label!.length).toBe(MAX_LOCK_LABEL_LENGTH)
    expect(botsEntry.label).not.toContain('\n')
    expect(botsEntry.label).not.toContain('\t')

    // Namespace filter matches exact and sub-namespaces only
    const botsOnly = locks.getDiagnostics({ namespace: 'bots' })
    expect(botsOnly.activeKeyCount).toBe(1)
    expect(botsOnly.totalWaiting).toBe(1)
    expect(botsOnly.keys[0]?.key).toBe('bots.create')

    const skillOnly = locks.getDiagnostics({ namespace: 'skill-source.scan' })
    expect(skillOnly.activeKeyCount).toBe(1)
    expect(skillOnly.totalWaiting).toBe(0)
    expect(skillOnly.keys[0]?.key).toBe('skill-source.scan:src-1')
    expect(skillOnly.keys[0]?.heldDurationMs).toBe(25)

    const none = locks.getDiagnostics({ namespace: 'bot' })
    expect(none.activeKeyCount).toBe(0)
    expect(none.totalWaiting).toBe(0)

    // Mutating returned snapshot cannot affect internal state
    ;(all.keys as unknown[]).pop()
    expect(locks.getDiagnostics().activeKeyCount).toBe(2)

    hBots.release()
    const hBots2 = await wBots
    hBots2.release()
    hSkill.release()
    expect(locks.getDiagnostics().activeKeyCount).toBe(0)
  })

  it('isolates throwing event/logger hooks and blocks barging from re-entrant hooks', async () => {
    const clock = createFakeClock(500)
    const events: LockServiceEvent[] = []
    let bargingTryResult: unknown = 'not-run'

    const locks = createLockService({
      now: clock.now,
      timers: clock.timers,
      onEvent(event) {
        events.push(event)
        if (event.type === 'release' && event.handedOff) {
          // Attempt to barge synchronously from inside the release hook while a waiter was handed off.
          bargingTryResult = locks.tryAcquire(event.key)
        }
        throw new Error('event hook exploded')
      },
      onLog() {
        throw new Error('logger exploded')
      },
    })

    const key = lockKey('hook.safety')
    const h1 = await locks.acquire(key, { label: 'h1' })
    const w2 = locks.acquire(key, { label: 'h2' })
    clock.advance(15)

    // Must not throw and must still hand off synchronously to h2
    expect(() => h1.release()).not.toThrow()
    expect(bargingTryResult).toBeNull()

    const h2 = await w2
    expect(h2.active).toBe(true)
    expect(h2.label).toBe('h2')
    h2.release()

    locks.dispose()

    expect(events.map((e) => e.type)).toEqual([
      'acquire',
      'wait',
      'release',
      'acquire',
      'release',
      'dispose',
    ])
    const releaseEvt = events.find((e) => e.type === 'release')
    expect(releaseEvt && releaseEvt.type === 'release' ? releaseEvt.heldMs : -1).toBe(15)
    expect(releaseEvt && releaseEvt.type === 'release' ? releaseEvt.handedOff : false).toBe(true)
  })
})

describe('randomized stress and fuzz invariants', () => {
  it('preserves max concurrency = 1, FIFO order, and zero leaks across randomized concurrent operations', async () => {
    const rand = createMulberry32(0x5eed188)
    const locks = createLockService()
    const keyPool = Array.from({ length: 8 }, (_, i) => lockKey('stress.key', `slot:${i}`))

    const activeByKey = new Map<string, number>()
    const maxConcurrencyByKey = new Map<string, number>()
    const enqueueOrderByKey = new Map<string, number[]>()
    const grantedOrderByKey = new Map<string, number[]>()
    const controllers: TrackedAbortController[] = []

    const TOTAL_OPS = 450
    let seq = 0
    const pending: Array<Promise<void>> = []

    for (let i = 0; i < TOTAL_OPS; i++) {
      const opId = ++seq
      const key = keyPool[Math.floor(rand() * keyPool.length)]!
      const mode = rand()

      if (mode < 0.15) {
        // Non-blocking tryAcquire
        const handle = locks.tryAcquire(key, { label: `try-${opId}` })
        if (handle) {
          const cur = (activeByKey.get(key) ?? 0) + 1
          activeByKey.set(key, cur)
          maxConcurrencyByKey.set(key, Math.max(maxConcurrencyByKey.get(key) ?? 0, cur))
          const holdMs = Math.floor(rand() * 3)
          pending.push(
            new Promise<void>((resolve) => {
              setTimeout(() => {
                activeByKey.set(key, (activeByKey.get(key) ?? 1) - 1)
                handle.release()
                // Exercise idempotent double release occasionally
                if (rand() < 0.3) handle.release()
                resolve()
              }, holdMs)
            }),
          )
        }
        continue
      }

      const tracked = rand() < 0.3 ? createTrackedAbortController() : null
      if (tracked) controllers.push(tracked)
      const timeoutMs = rand() < 0.25 ? Math.floor(rand() * 4) : undefined
      const shouldPreAbort = tracked && rand() < 0.2
      if (shouldPreAbort) tracked.controller.abort('pre-abort')

      if (!enqueueOrderByKey.has(key)) enqueueOrderByKey.set(key, [])
      if (!grantedOrderByKey.has(key)) grantedOrderByKey.set(key, [])
      const enqueuedList = enqueueOrderByKey.get(key)!
      const grantedList = grantedOrderByKey.get(key)!

      const expectedFifo = !shouldPreAbort
      if (expectedFifo) enqueuedList.push(opId)

      const useWithLock = rand() < 0.65
      const shouldThrow = rand() < 0.2
      const holdMs = Math.floor(rand() * 3)

      let opPromise: Promise<void>
      if (useWithLock) {
        opPromise = locks
          .withLock(
            key,
            async () => {
              const cur = (activeByKey.get(key) ?? 0) + 1
              activeByKey.set(key, cur)
              maxConcurrencyByKey.set(key, Math.max(maxConcurrencyByKey.get(key) ?? 0, cur))
              if (expectedFifo) grantedList.push(opId)
              if (holdMs > 0) {
                await new Promise((resolve) => setTimeout(resolve, holdMs))
              } else {
                await Promise.resolve()
              }
              activeByKey.set(key, (activeByKey.get(key) ?? 1) - 1)
              if (shouldThrow) throw new Error(`simulated-${opId}`)
            },
            {
              ...(tracked ? { signal: tracked.signal } : {}),
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              label: `wl-${opId}`,
            },
          )
          .catch((error) => {
            if (
              error instanceof LockAbortedError ||
              error instanceof LockTimeoutError ||
              (error instanceof Error && error.message === `simulated-${opId}`)
            ) {
              return
            }
            throw error
          })
      } else {
        opPromise = locks
          .acquire(key, {
            ...(tracked ? { signal: tracked.signal } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            label: `acq-${opId}`,
          })
          .then(async (handle) => {
            try {
              const cur = (activeByKey.get(key) ?? 0) + 1
              activeByKey.set(key, cur)
              maxConcurrencyByKey.set(key, Math.max(maxConcurrencyByKey.get(key) ?? 0, cur))
              if (expectedFifo) grantedList.push(opId)
              if (holdMs > 0) {
                await new Promise((resolve) => setTimeout(resolve, holdMs))
              } else {
                await Promise.resolve()
              }
              activeByKey.set(key, (activeByKey.get(key) ?? 1) - 1)
            } finally {
              handle.release()
              if (rand() < 0.25) handle.release()
            }
          })
          .catch((error) => {
            if (error instanceof LockAbortedError || error instanceof LockTimeoutError) {
              return
            }
            throw error
          })
      }

      // Randomly abort some queued operations mid-flight
      if (tracked && !shouldPreAbort && rand() < 0.45) {
        const abortDelay = Math.floor(rand() * 3)
        setTimeout(() => {
          tracked.controller.abort('mid-flight')
        }, abortDelay)
      }

      pending.push(opPromise)
    }

    await Promise.all(pending)

    // 1. Strict per-key mutual exclusion: max concurrency never exceeded 1.
    for (const key of keyPool) {
      expect(maxConcurrencyByKey.get(key) ?? 0).toBeLessThanOrEqual(1)
      expect(activeByKey.get(key) ?? 0).toBe(0)

      // 2. Fair FIFO ordering: granted operations for each key are a strictly increasing
      // subsequence of their enqueue order (cancelled/timed-out ops simply drop out).
      const granted = grantedOrderByKey.get(key) ?? []
      const enqueued = enqueueOrderByKey.get(key) ?? []
      const indexById = new Map(enqueued.map((id, idx) => [id, idx]))
      let lastIdx = -1
      for (const id of granted) {
        const idx = indexById.get(id)
        expect(idx).toBeDefined()
        expect(idx!).toBeGreaterThan(lastIdx)
        lastIdx = idx!
      }
    }

    // 3. Zero leaked key state and zero leaked abort listeners.
    const diag = locks.getDiagnostics()
    expect(diag.activeKeyCount).toBe(0)
    expect(diag.totalWaiting).toBe(0)
    expect(diag.counters.acquires).toBe(diag.counters.releases)
    for (const tracked of controllers) {
      expect(tracked.activeListenerCount()).toBe(0)
    }
  })
})

describe('per-profile isolation and bots service DI wiring', () => {
  it('isolates locks across independent profile instances', async () => {
    const profileALocks = createLockService()
    const profileBLocks = createLockService()
    const key = lockKey('bots.create')

    const hA = await profileALocks.acquire(key, { label: 'profile-a' })
    const hB = profileBLocks.tryAcquire(key, { label: 'profile-b' })
    expect(hB).not.toBeNull()

    profileALocks.dispose()
    expect(profileALocks.isDisposed()).toBe(true)
    expect(profileBLocks.isDisposed()).toBe(false)
    expect(hB!.active).toBe(true)

    hA.release()
    hB!.release()
    profileBLocks.dispose()
  })

  it('wires injected profile locks into createBotsApi without disposing caller-owned locks on bots shutdown', async () => {
    const dir = await makeTempDir('opengit-bots-locks-injected-')
    const sharedLocks = createLockService()
    cleanups.push(() => sharedLocks.dispose())

    const bots = createBotsApi({
      backend: createStubAiBackend(),
      dataDir: () => dir,
      initialSettings: {} as AiSettings,
      locks: sharedLocks,
      emitEvent: () => undefined,
      emitSkillLibraryEvent: () => undefined,
      emitTasksEvent: () => undefined,
      defaultExternalSkillsDir: null,
      enableExternalSkillWatching: false,
    })

    expect(bots.locks).toBe(sharedLocks)
    await bots.ready

    // Existing bot creation works without regressions.
    const created = await bots.api.create({ name: 'Lock Test Bot', about: 'Verifies DI wiring' })
    expect(created.name).toBe('Lock Test Bot')

    await bots.shutdown()
    // Caller-owned profile lock service remains open until profile teardown disposes it.
    expect(sharedLocks.isDisposed()).toBe(false)
    const handle = sharedLocks.tryAcquire(lockKey('bots.create'))
    expect(handle).not.toBeNull()
    handle!.release()
  })

  it('provides an isolated fallback LockService when createBotsApi omits locks and disposes it on shutdown', async () => {
    const dirA = await makeTempDir('opengit-bots-locks-fallback-a-')
    const dirB = await makeTempDir('opengit-bots-locks-fallback-b-')

    const botsA = createBotsApi({
      backend: createStubAiBackend(),
      dataDir: () => dirA,
      initialSettings: {} as AiSettings,
      emitEvent: () => undefined,
      emitSkillLibraryEvent: () => undefined,
      emitTasksEvent: () => undefined,
      defaultExternalSkillsDir: null,
      enableExternalSkillWatching: false,
    })
    const botsB = createBotsApi({
      backend: createStubAiBackend(),
      dataDir: () => dirB,
      initialSettings: {} as AiSettings,
      emitEvent: () => undefined,
      emitSkillLibraryEvent: () => undefined,
      emitTasksEvent: () => undefined,
      defaultExternalSkillsDir: null,
      enableExternalSkillWatching: false,
    })
    cleanups.push(async () => {
      await botsA.shutdown()
      await botsB.shutdown()
    })

    expect(botsA.locks).not.toBe(botsB.locks)
    expect(botsA.locks.isDisposed()).toBe(false)
    expect(botsB.locks.isDisposed()).toBe(false)

    // Independent fallback instances do not contend on each other.
    const hA = botsA.locks.tryAcquire(lockKey('bots.create'))
    const hB = botsB.locks.tryAcquire(lockKey('bots.create'))
    expect(hA).not.toBeNull()
    expect(hB).not.toBeNull()
    hA!.release()
    hB!.release()

    await botsA.shutdown()
    expect(botsA.locks.isDisposed()).toBe(true)
    expect(botsB.locks.isDisposed()).toBe(false)

    await botsB.shutdown()
    expect(botsB.locks.isDisposed()).toBe(true)
  })
})
