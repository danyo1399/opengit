/**
 * Typed main-process publish/subscribe event bus with optional SQLite-backed
 * durable topics and a single explicit whitelist bridge to renderer `AppEvents`.
 *
 * - Ephemeral by default (in-memory async fan-out, zero SQLite overhead).
 * - Opt-in durability at publish time (`{ durable: true }`), bus configuration
 *   time (`durableTopics`), or subscribe time (`subscribeDurable`), persisting
 *   to `opengit.sqlite`'s `event_streams`/`events` spine (`kind = 'bus'`) plus
 *   `event_cursors` for restart-safe at-least-once consumption.
 * - `publish()` is synchronous, never throws to producers, and fans out
 *   asynchronously via an injectable scheduler with per-topic sequential
 *   ordering per subscriber and per-subscriber error isolation.
 */
import {
  DEFAULT_EVENT_RECENT_RING_LIMIT,
  DEFAULT_EVENT_RETENTION_MAX_AGE_MS,
  DEFAULT_EVENT_RETENTION_MAX_PER_TOPIC,
  EVENT_BUS_STREAM_KIND,
  durableStreamIdForTopic,
  isValidEventPattern,
  matchesEventPattern,
  topicFromDurableStreamId,
  type CursorBehindInfo,
  type EventEnvelope,
  type EventMap,
  type EventPattern,
  type EventTopic,
  type PatternEventEnvelope,
  type PatternPayload,
} from '../shared/events'
import type { AppEvents } from '../shared/types'
import { recordActivityError } from './activity'
import type { SharedOpengitDb } from './db/opengitDb'
import { withTransaction, type SqliteDatabase } from './db/sqlite'
import { logger, type LogLevel } from './log'
import { redact } from './logFile'

const defaultLog = logger('events')

/** Periodic retention pruning cadence while the bus is running (1 hour). */
export const DEFAULT_EVENT_RETENTION_INTERVAL_MS = 60 * 60 * 1000

/** Page size used when catching up durable events from SQLite. */
const DURABLE_CATCHUP_PAGE_SIZE = 500

/** Default number of recent events returned by `recent()`. */
const DEFAULT_RECENT_LIMIT = 50

export class EventWaitTimeoutError extends Error {
  override readonly name = 'EventWaitTimeoutError'
  readonly pattern: string
  readonly timeoutMs: number

  constructor(pattern: string, timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms waiting for event "${pattern}".`)
    this.pattern = pattern
    this.timeoutMs = timeoutMs
  }
}

export class EventBusDisposedError extends Error {
  override readonly name = 'EventBusDisposedError'

  constructor(pattern?: string) {
    super(pattern ? `Event bus was disposed while waiting for "${pattern}".` : 'Event bus was disposed.')
  }
}

export type Unsubscribe = () => void

export type EventHandler<P extends EventPattern> = (
  payload: PatternPayload<P>,
  envelope: PatternEventEnvelope<P>,
) => void | Promise<void>

export type EventPredicate<P extends EventPattern> = (
  payload: PatternPayload<P>,
  envelope: PatternEventEnvelope<P>,
) => boolean

export interface PublishOptions {
  /**
   * Explicitly control durability for this publish:
   * - `true`: always persist to `opengit.sqlite` (even without an active durable subscriber)
   * - `false`: force ephemeral in-memory delivery only
   * - omitted: persist if the topic is marked durable or has an active durable subscriber
   */
  durable?: boolean
}

export interface SubscribeOptions {
  /**
   * Deliver events for the same topic sequentially in publish order for this
   * subscriber (default: `true`). Different topics may still interleave.
   */
  ordered?: boolean
}

export interface DurableSubscribeOptions {
  /**
   * Starting sequence used ONLY when no stored cursor exists for `(subscriberId, pattern)`:
   * - number (default `0`): replay retained durable events with `seq > fromSeq`
   * - `'latest'`: start at the current global watermark (live events only)
   */
  fromSeq?: number | 'latest'
  /** Optional callback invoked if the subscriber's cursor fell behind retention pruning. */
  onCursorBehind?: (info: CursorBehindInfo) => void
}

/** Callable unsubscribe handle returned by `subscribeDurable`. */
export interface DurableSubscription {
  (): void
  unsubscribe(): void
  /** Resolves once the initial startup catch-up pass finishes. */
  readonly ready: Promise<void>
  /** Current durable cursor sequence tracked for this subscriber. */
  getCursor(): number
}

export interface WaitForOptions {
  /** Reject with `EventWaitTimeoutError` if no matching event arrives within `timeoutMs` ms. */
  timeoutMs?: number
  /** Reject if aborted before a matching event arrives. */
  signal?: AbortSignal
  /**
   * When specified, backs `waitFor` with `subscribeDurable(subscriberId, ...)`
   * so durable events published before restart or before calling `waitFor` can match.
   */
  subscriberId?: string
  /** Initial starting sequence for a durable `waitFor` when no cursor exists yet. */
  fromSeq?: number | 'latest'
  /** Optional callback invoked if a durable `waitFor` cursor fell behind retention pruning. */
  onCursorBehind?: (info: CursorBehindInfo) => void
}

export interface EventBusScheduler {
  schedule(task: () => void): void
}

export interface EventBusTimerHandle {
  unref?: () => void
}

export interface EventBusTimers {
  setTimeout(fn: () => void, ms: number): EventBusTimerHandle
  clearTimeout(handle: EventBusTimerHandle): void
}

export interface EventRetentionOptions {
  /** Maximum age of durable bus events in milliseconds (default: 7 days). */
  maxAgeMs?: number
  /** Maximum retained durable bus events per topic stream (default: 1,000). */
  maxPerTopic?: number
}

export interface EventRetentionConfig extends EventRetentionOptions {
  /** Whether automatic startup + periodic retention pruning is enabled (default: true). */
  enabled?: boolean
  /** Periodic pruning interval in milliseconds (default: 1 hour). */
  intervalMs?: number
}

export interface EventPruneResult {
  deletedByAge: number
  deletedByCount: number
  totalDeleted: number
  cursorsBehind: CursorBehindInfo[]
}

export interface CreateEventBusOptions {
  /** Direct SQLite connection (used in unit tests or standalone tools). */
  db?: SqliteDatabase
  /** Shared managed `opengit.sqlite` lifecycle holder (used in `startApi()`). */
  sharedDb?: SharedOpengitDb
  /** Injectable clock (epoch ms). Defaults to `Date.now`. */
  now?: () => number
  /** Injectable async dispatch scheduler. Defaults to `queueMicrotask`. */
  scheduler?: EventBusScheduler
  /** Injectable timer implementation for `waitFor` timeouts and periodic retention. */
  timers?: EventBusTimers
  /** Topics automatically persisted as durable even when `publish()` omits `{ durable: true }`. */
  durableTopics?: readonly EventTopic[]
  /** Bounded in-memory ring size for `recent()` (default: 200). */
  recentRingLimit?: number
  /** Durable event retention pruning configuration. */
  retention?: EventRetentionConfig
  /** Activity error sink override for unit tests. */
  onActivityError?: (entry: { label: string; detail: string; error: unknown }) => void
  /** Diagnostic log sink override for unit tests. */
  onLog?: (level: LogLevel, message: string, context?: unknown) => void
  /** Validate topics and payloads in dev/test mode (default: `process.env.NODE_ENV !== 'production'`). */
  validatePayloads?: boolean
}

export interface EventBus {
  /** Run startup durable retention pruning and arm periodic pruning timer. */
  start(): EventPruneResult
  /** Publish a typed domain fact synchronously; fans out asynchronously and never throws. */
  publish<K extends EventTopic>(topic: K, payload: EventMap[K], options?: PublishOptions): EventEnvelope<K> | null
  /** Subscribe to an exact topic, prefix wildcard (`repo.*`), or global wildcard (`*`). */
  subscribe<P extends EventPattern>(pattern: P, handler: EventHandler<P>, options?: SubscribeOptions): Unsubscribe
  /** Subscribe for at most one matching event, unsubscribing automatically before invoking `handler`. */
  once<P extends EventPattern>(pattern: P, handler: EventHandler<P>, options?: SubscribeOptions): Unsubscribe
  /** Wait for the first matching event satisfying `predicate`, with optional timeout, AbortSignal, or durability. */
  waitFor<P extends EventPattern>(
    pattern: P,
    predicateOrOptions?: EventPredicate<P> | WaitForOptions,
    maybeOptions?: WaitForOptions,
  ): Promise<PatternPayload<P>>
  /**
   * Register a restart-safe durable subscription backed by `opengit.sqlite`
   * `event_streams`/`events` + `event_cursors`. Catches up pending events,
   * advances the cursor after handler success (at-least-once), then continues live.
   */
  subscribeDurable<P extends EventPattern>(
    subscriberId: string,
    pattern: P,
    handler: EventHandler<P>,
    options?: DurableSubscribeOptions,
  ): DurableSubscription
  /** Mark a topic as durable so subsequent publishes persist automatically. */
  markDurable(topic: EventTopic): void
  /** Read the stored cursor sequence for `(subscriberId, pattern)`, or `null` if absent. */
  getCursor(subscriberId: string, pattern: EventPattern): number | null
  /** Reset or set a stored cursor sequence for `(subscriberId, pattern)`. */
  resetCursor(subscriberId: string, pattern: EventPattern, seq?: number): void
  /** Read recent events (merging in-memory ephemeral ring and durable SQLite log) in chronological order. */
  recent<P extends EventPattern = '*'>(topicOrPattern?: P, limit?: number): EventEnvelope[]
  /** Prune expired and excess durable bus events while preserving non-bus streams and checking cursors. */
  pruneRetention(options?: EventRetentionOptions): EventPruneResult
  /** Return active subscriber count (ephemeral + durable), optionally filtered by pattern. */
  subscriberCount(pattern?: EventPattern): number
  /** Whether the bus has been disposed. */
  isDisposed(): boolean
  /** Clear all subscriptions, cancel timers, reject pending `waitFor` waiters, and stop dispatching. */
  dispose(): void
}

/** Narrow publisher-only surface convenient for service options. */
export type EventPublisher = Pick<EventBus, 'publish'>

interface EphemeralSubscription {
  id: number
  pattern: EventPattern
  handler: (payload: unknown, envelope: EventEnvelope) => void | Promise<void>
  once: boolean
  ordered: boolean
  active: boolean
  queues: Map<string, EventEnvelope[]>
  draining: Set<string>
}

interface DurableSubscriberState {
  id: number
  subscriberId: string
  pattern: EventPattern
  streamId: string
  handler: (payload: unknown, envelope: EventEnvelope) => void | Promise<void>
  active: boolean
  catchingUp: boolean
  draining: boolean
  cursorSeq: number
  lastDeliveredSeq: number
  blockedByFailureSeq: number | null
  liveQueue: EventEnvelope[]
  resolveReady: () => void
  readySettled: boolean
}

interface PendingWaiter {
  cancelOnDispose: () => void
}

function defaultScheduler(): EventBusScheduler {
  return {
    schedule(task) {
      queueMicrotask(task)
    },
  }
}

function defaultTimers(): EventBusTimers {
  return {
    setTimeout(fn, ms) {
      return setTimeout(fn, ms)
    },
    clearTimeout(handle) {
      clearTimeout(handle as ReturnType<typeof setTimeout>)
    },
  }
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  const message = typeof signal.reason === 'string' && signal.reason.trim() ? signal.reason : 'Event wait aborted.'
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function redactErrorForLog(error: unknown): Error {
  if (error instanceof Error) {
    const redacted = new Error(redact(error.message || error.name))
    redacted.name = error.name
    if (error.stack) redacted.stack = redact(error.stack)
    return redacted
  }
  const text = typeof error === 'string' ? error : (() => {
    try {
      return JSON.stringify(error) ?? String(error)
    } catch {
      return String(error)
    }
  })()
  return new Error(redact(text))
}

function rowToBusEnvelope(row: Record<string, unknown>): EventEnvelope {
  let payload: unknown = undefined
  if (typeof row.payload === 'string' && row.payload.trim()) {
    try {
      payload = JSON.parse(row.payload) as unknown
    } catch {
      payload = row.payload
    }
  }
  return {
    topic: String(row.type) as EventTopic,
    payload: payload as EventMap[EventTopic],
    at: Number(row.at),
    durable: true,
    seq: Number(row.seq),
  }
}

function emptyPruneResult(): EventPruneResult {
  return {
    deletedByAge: 0,
    deletedByCount: 0,
    totalDeleted: 0,
    cursorsBehind: [],
  }
}

/**
 * Create a typed main-process event bus instance.
 */
export function createEventBus(options: CreateEventBusOptions = {}): EventBus {
  const now = options.now ?? Date.now
  const scheduler = options.scheduler ?? defaultScheduler()
  const timers = options.timers ?? defaultTimers()
  const recentRingLimit =
    options.recentRingLimit !== undefined && Number.isFinite(options.recentRingLimit) && options.recentRingLimit >= 0
      ? Math.floor(options.recentRingLimit)
      : DEFAULT_EVENT_RECENT_RING_LIMIT
  const retentionEnabled = options.retention?.enabled !== false
  const retentionMaxAgeMs =
    options.retention?.maxAgeMs !== undefined && Number.isFinite(options.retention.maxAgeMs) && options.retention.maxAgeMs >= 0
      ? Math.floor(options.retention.maxAgeMs)
      : DEFAULT_EVENT_RETENTION_MAX_AGE_MS
  const retentionMaxPerTopic =
    options.retention?.maxPerTopic !== undefined &&
    Number.isFinite(options.retention.maxPerTopic) &&
    options.retention.maxPerTopic >= 0
      ? Math.floor(options.retention.maxPerTopic)
      : DEFAULT_EVENT_RETENTION_MAX_PER_TOPIC
  const retentionIntervalMs =
    options.retention?.intervalMs !== undefined &&
    Number.isFinite(options.retention.intervalMs) &&
    options.retention.intervalMs > 0
      ? Math.floor(options.retention.intervalMs)
      : DEFAULT_EVENT_RETENTION_INTERVAL_MS
  const validatePayloads = options.validatePayloads ?? process.env.NODE_ENV !== 'production'

  const emitLog = (level: LogLevel, message: string, context?: unknown): void => {
    if (options.onLog) {
      try {
        options.onLog(level, redact(message), context)
      } catch {
        // Never allow log hooks to throw.
      }
      return
    }
    defaultLog[level](message, context)
  }

  const reportActivityError = (entry: { label: string; detail: string; error: unknown }): void => {
    const safeError = redactErrorForLog(entry.error)
    const safeDetail = redact(entry.detail)
    if (options.onActivityError) {
      try {
        options.onActivityError({ label: entry.label, detail: safeDetail, error: safeError })
      } catch {
        // Never allow activity error hooks to throw.
      }
      return
    }
    try {
      recordActivityError({
        scope: 'application',
        repoPath: null,
        at: now(),
        label: entry.label,
        detail: safeDetail,
        error: safeError,
      })
    } catch {
      // Never allow activity recording to throw.
    }
  }

  const durableTopics = new Set<string>(options.durableTopics ?? [])
  const ephemeralSubs = new Set<EphemeralSubscription>()
  const durableSubs = new Set<DurableSubscriberState>()
  const pendingWaiters = new Set<PendingWaiter>()
  const recentRing: EventEnvelope[] = []

  let nextSubId = 1
  let started = false
  let disposed = false
  let retentionTimer: EventBusTimerHandle | null = null

  function tryGetDb(): SqliteDatabase | null {
    if (disposed) return null
    if (options.db) return options.db
    try {
      return options.sharedDb?.getRawDb() ?? null
    } catch {
      return null
    }
  }

  function hasDurableSubscriptionFor(topic: string): boolean {
    for (const sub of durableSubs) {
      if (sub.active && matchesEventPattern(sub.pattern, topic)) return true
    }
    return false
  }

  function recordRecent(envelope: EventEnvelope): void {
    if (recentRingLimit <= 0) return
    recentRing.push(envelope)
    if (recentRing.length > recentRingLimit) {
      recentRing.splice(0, recentRing.length - recentRingLimit)
    }
  }

  function isolateSubscriberError(context: { label: string; topic: string; subscriberId?: string }, error: unknown): void {
    const safeError = redactErrorForLog(error)
    const detail = context.subscriberId ? `${context.topic} (${context.subscriberId})` : context.topic
    emitLog('error', `event subscriber failed on "${context.topic}"`, {
      topic: context.topic,
      ...(context.subscriberId ? { subscriberId: context.subscriberId } : {}),
      error: safeError,
    })
    reportActivityError({
      label: context.label,
      detail,
      error: safeError,
    })
  }

  function persistDurableEvent(topic: EventTopic, payload: unknown, at: number): { seq: number } | null {
    const db = tryGetDb()
    if (!db) {
      const degraded = options.sharedDb?.getDegraded()
      if (degraded) {
        emitLog('warn', `durable event "${topic}" degraded to in-memory delivery (opengit.sqlite unavailable)`, {
          topic,
          reason: degraded.message,
        })
      }
      return null
    }

    let serialized: string
    try {
      serialized = JSON.stringify(payload === undefined ? null : payload)
    } catch (error) {
      const safeError = redactErrorForLog(error)
      emitLog('error', `durable event "${topic}" payload is not JSON-serializable`, { topic, error: safeError })
      reportActivityError({
        label: 'Event bus serialization error',
        detail: topic,
        error: safeError,
      })
      return null
    }

    const streamId = durableStreamIdForTopic(topic)
    try {
      return withTransaction(
        db,
        () => {
          const existing = db.prepare('SELECT kind FROM event_streams WHERE stream_id = ?').get(streamId)
          if (!existing) {
            db.prepare('INSERT INTO event_streams (stream_id, kind, created_at) VALUES (?, ?, ?)').run(
              streamId,
              EVENT_BUS_STREAM_KIND,
              at,
            )
          }
          const tailRow = db
            .prepare('SELECT COALESCE(MAX(seq_in_stream), 0) AS tail FROM events WHERE stream_id = ?')
            .get(streamId)
          const nextSeqInStream = Number(tailRow?.tail ?? 0) + 1
          const res = db
            .prepare('INSERT INTO events (stream_id, seq_in_stream, type, payload, at) VALUES (?, ?, ?, ?, ?)')
            .run(streamId, nextSeqInStream, topic, serialized, at)
          return { seq: Number(res.lastInsertRowid) }
        },
        'IMMEDIATE',
      )
    } catch (error) {
      const safeError = redactErrorForLog(error)
      emitLog('error', `failed to persist durable event "${topic}"`, { topic, error: safeError })
      reportActivityError({
        label: 'Event bus persistence error',
        detail: topic,
        error: safeError,
      })
      return null
    }
  }

  function queryDurableEvents(
    db: SqliteDatabase,
    pattern: EventPattern,
    afterSeq: number,
    limit: number,
  ): EventEnvelope[] {
    const safeAfter = Number.isFinite(afterSeq) ? Math.max(0, Math.floor(afterSeq)) : 0
    const safeLimit = Math.max(1, Math.floor(limit))

    let rows: Record<string, unknown>[]
    if (pattern === '*') {
      rows = db
        .prepare(`
          SELECT e.seq, e.type, e.payload, e.at
          FROM events e
          JOIN event_streams s ON s.stream_id = e.stream_id
          WHERE s.kind = ? AND e.seq > ?
          ORDER BY e.seq ASC
          LIMIT ?
        `)
        .all(EVENT_BUS_STREAM_KIND, safeAfter, safeLimit)
    } else if (pattern.endsWith('.*')) {
      const prefix = pattern.slice(0, -1) // e.g. 'bot.'
      const upper = `${pattern.slice(0, -2)}/` // ASCII '.' + 1 === '/'
      rows = db
        .prepare(`
          SELECT e.seq, e.type, e.payload, e.at
          FROM events e
          JOIN event_streams s ON s.stream_id = e.stream_id
          WHERE s.kind = ? AND e.seq > ? AND e.type > ? AND e.type < ?
          ORDER BY e.seq ASC
          LIMIT ?
        `)
        .all(EVENT_BUS_STREAM_KIND, safeAfter, prefix, upper, safeLimit)
    } else {
      const streamId = durableStreamIdForTopic(pattern)
      rows = db
        .prepare(`
          SELECT seq, type, payload, at
          FROM events
          WHERE stream_id = ? AND seq > ?
          ORDER BY seq ASC
          LIMIT ?
        `)
        .all(streamId, safeAfter, safeLimit)
    }

    const out: EventEnvelope[] = []
    for (const row of rows) {
      const env = rowToBusEnvelope(row)
      if (matchesEventPattern(pattern, env.topic)) out.push(env)
    }
    return out
  }

  function queryPrunedThroughSeq(db: SqliteDatabase, pattern: EventPattern): number {
    if (pattern === '*') {
      const row = db
        .prepare('SELECT COALESCE(MAX(pruned_through_seq), 0) AS max_pruned FROM event_streams WHERE kind = ?')
        .get(EVENT_BUS_STREAM_KIND)
      return Number(row?.max_pruned ?? 0)
    }
    if (pattern.endsWith('.*')) {
      const rows = db
        .prepare('SELECT stream_id, pruned_through_seq FROM event_streams WHERE kind = ? AND pruned_through_seq > 0')
        .all(EVENT_BUS_STREAM_KIND)
      let maxPruned = 0
      for (const row of rows) {
        const topic = topicFromDurableStreamId(String(row.stream_id))
        if (topic && matchesEventPattern(pattern, topic)) {
          const val = Number(row.pruned_through_seq ?? 0)
          if (val > maxPruned) maxPruned = val
        }
      }
      return maxPruned
    }
    const streamId = durableStreamIdForTopic(pattern)
    const row = db
      .prepare('SELECT pruned_through_seq FROM event_streams WHERE stream_id = ?')
      .get(streamId)
    return Number(row?.pruned_through_seq ?? 0)
  }

  function readCursorSeq(db: SqliteDatabase, subscriberId: string, streamId: string): number | null {
    const row = db
      .prepare('SELECT last_seq FROM event_cursors WHERE subscriber_id = ? AND stream_id = ?')
      .get(subscriberId, streamId)
    return row ? Number(row.last_seq) : null
  }

  function upsertCursorSeq(db: SqliteDatabase, subscriberId: string, streamId: string, seq: number, at: number): void {
    withTransaction(
      db,
      () => {
        db.prepare(`
          INSERT INTO event_cursors (subscriber_id, stream_id, last_seq, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(subscriber_id, stream_id) DO UPDATE SET
            last_seq = MAX(event_cursors.last_seq, excluded.last_seq),
            updated_at = excluded.updated_at
        `).run(subscriberId, streamId, seq, at)
      },
      'IMMEDIATE',
    )
  }

  function setCursorSeqExact(db: SqliteDatabase, subscriberId: string, streamId: string, seq: number, at: number): void {
    withTransaction(
      db,
      () => {
        db.prepare(`
          INSERT INTO event_cursors (subscriber_id, stream_id, last_seq, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(subscriber_id, stream_id) DO UPDATE SET
            last_seq = excluded.last_seq,
            updated_at = excluded.updated_at
        `).run(subscriberId, streamId, seq, at)
      },
      'IMMEDIATE',
    )
  }

  async function drainEphemeralTopic(sub: EphemeralSubscription, topic: string): Promise<void> {
    try {
      for (;;) {
        if (!sub.active || disposed) break
        const queue = sub.queues.get(topic)
        if (!queue || queue.length === 0) break
        const envelope = queue.shift()!
        if (sub.once) {
          sub.active = false
          ephemeralSubs.delete(sub)
          sub.queues.clear()
        }
        try {
          const result = sub.handler(envelope.payload, envelope)
          if (result && typeof (result as PromiseLike<void>).then === 'function') {
            await result
          }
        } catch (error) {
          isolateSubscriberError({ label: 'Event subscriber error', topic: envelope.topic }, error)
        }
        if (sub.once) break
      }
    } finally {
      sub.draining.delete(topic)
      const queue = sub.queues.get(topic)
      if (!queue || queue.length === 0 || !sub.active || disposed) {
        sub.queues.delete(topic)
      }
    }
  }

  function dispatchToEphemeral(sub: EphemeralSubscription, envelope: EventEnvelope): void {
    if (!sub.active || disposed) return
    if (!sub.ordered) {
      scheduler.schedule(() => {
        if (!sub.active || disposed) return
        if (sub.once) {
          sub.active = false
          ephemeralSubs.delete(sub)
        }
        Promise.resolve()
          .then(() => sub.handler(envelope.payload, envelope))
          .catch((error: unknown) => {
            isolateSubscriberError({ label: 'Event subscriber error', topic: envelope.topic }, error)
          })
      })
      return
    }

    let queue = sub.queues.get(envelope.topic)
    if (!queue) {
      queue = []
      sub.queues.set(envelope.topic, queue)
    }
    queue.push(envelope)
    if (!sub.draining.has(envelope.topic)) {
      sub.draining.add(envelope.topic)
      scheduler.schedule(() => {
        void drainEphemeralTopic(sub, envelope.topic)
      })
    }
  }

  async function deliverDurableEnvelope(sub: DurableSubscriberState, envelope: EventEnvelope): Promise<void> {
    if (!sub.active || disposed) return
    if (envelope.seq !== null && envelope.seq <= sub.lastDeliveredSeq) return
    try {
      const result = sub.handler(envelope.payload, envelope)
      if (result && typeof (result as PromiseLike<void>).then === 'function') {
        await result
      }
      if (envelope.seq !== null) {
        sub.lastDeliveredSeq = Math.max(sub.lastDeliveredSeq, envelope.seq)
        // Advance durable cursor strictly after handler success, without leapfrogging an earlier failure.
        if (sub.blockedByFailureSeq === null) {
          sub.cursorSeq = Math.max(sub.cursorSeq, envelope.seq)
          const db = tryGetDb()
          if (db) {
            try {
              upsertCursorSeq(db, sub.subscriberId, sub.streamId, sub.cursorSeq, now())
            } catch (cursorErr) {
              emitLog('warn', `failed to advance durable event cursor for "${sub.subscriberId}"`, {
                subscriberId: sub.subscriberId,
                streamId: sub.streamId,
                seq: sub.cursorSeq,
                error: redactErrorForLog(cursorErr),
              })
            }
          }
        }
      }
    } catch (error) {
      if (envelope.seq !== null) {
        sub.lastDeliveredSeq = Math.max(sub.lastDeliveredSeq, envelope.seq)
        if (sub.blockedByFailureSeq === null) {
          sub.blockedByFailureSeq = envelope.seq
        }
      }
      isolateSubscriberError(
        { label: 'Durable event subscriber error', topic: envelope.topic, subscriberId: sub.subscriberId },
        error,
      )
    }
  }

  function settleDurableReady(sub: DurableSubscriberState): void {
    if (sub.readySettled) return
    sub.readySettled = true
    sub.resolveReady()
  }

  async function drainDurableLive(sub: DurableSubscriberState): Promise<void> {
    if (sub.draining || sub.catchingUp) return
    sub.draining = true
    try {
      while (sub.active && !disposed && sub.liveQueue.length > 0) {
        const next = sub.liveQueue.shift()!
        await deliverDurableEnvelope(sub, next)
      }
    } finally {
      sub.draining = false
      if (sub.active && !disposed && !sub.catchingUp && sub.liveQueue.length > 0) {
        scheduler.schedule(() => {
          void drainDurableLive(sub)
        })
      }
    }
  }

  async function runDurableCatchUp(sub: DurableSubscriberState): Promise<void> {
    try {
      const db = tryGetDb()
      if (db && sub.active && !disposed) {
        let queryAfter = sub.cursorSeq
        for (;;) {
          if (!sub.active || disposed) break
          let page: EventEnvelope[]
          try {
            page = queryDurableEvents(db, sub.pattern, queryAfter, DURABLE_CATCHUP_PAGE_SIZE)
          } catch (error) {
            emitLog('warn', `durable catch-up query failed for "${sub.subscriberId}"`, {
              subscriberId: sub.subscriberId,
              pattern: sub.pattern,
              error: redactErrorForLog(error),
            })
            break
          }
          if (page.length === 0) break
          for (const envelope of page) {
            if (!sub.active || disposed) break
            await deliverDurableEnvelope(sub, envelope)
            if (envelope.seq !== null && envelope.seq > queryAfter) {
              queryAfter = envelope.seq
            }
          }
          if (page.length < DURABLE_CATCHUP_PAGE_SIZE) break
        }
      }
    } finally {
      sub.catchingUp = false
      settleDurableReady(sub)
      if (sub.active && !disposed && sub.liveQueue.length > 0) {
        void drainDurableLive(sub)
      }
    }
  }

  function dispatchToDurable(sub: DurableSubscriberState, envelope: EventEnvelope): void {
    if (!sub.active || disposed) return
    sub.liveQueue.push(envelope)
    if (!sub.catchingUp && !sub.draining) {
      scheduler.schedule(() => {
        void drainDurableLive(sub)
      })
    }
  }

  function clearRetentionTimer(): void {
    if (retentionTimer !== null) {
      timers.clearTimeout(retentionTimer)
      retentionTimer = null
    }
  }

  function scheduleRetentionTimer(): void {
    clearRetentionTimer()
    if (!started || disposed || !retentionEnabled) return
    retentionTimer = timers.setTimeout(() => {
      retentionTimer = null
      if (!started || disposed) return
      try {
        const res = bus.pruneRetention()
        if (res.totalDeleted > 0) {
          emitLog('debug', 'pruned retained durable bus events', res)
        }
      } catch (error) {
        emitLog('warn', 'periodic durable event retention pruning failed', { error: redactErrorForLog(error) })
      }
      scheduleRetentionTimer()
    }, retentionIntervalMs)
    retentionTimer.unref?.()
  }

  const bus: EventBus = {
    start(): EventPruneResult {
      if (disposed || started) return emptyPruneResult()
      started = true
      let result = emptyPruneResult()
      if (retentionEnabled) {
        try {
          result = bus.pruneRetention()
          if (result.totalDeleted > 0) {
            emitLog('debug', 'pruned retained durable bus events on startup', result)
          }
        } catch (error) {
          emitLog('warn', 'startup durable event retention pruning failed', { error: redactErrorForLog(error) })
        }
      }
      scheduleRetentionTimer()
      return result
    },

    publish<K extends EventTopic>(topic: K, payload: EventMap[K], publishOptions?: PublishOptions): EventEnvelope<K> | null {
      if (disposed) return null
      try {
        if (validatePayloads) {
          if (typeof topic !== 'string' || !topic.trim() || !isValidEventPattern(topic) || topic.includes('*')) {
            emitLog('warn', `invalid event topic published: "${String(topic)}"`)
            return null
          }
          if (payload === undefined) {
            emitLog('warn', `event "${topic}" published with undefined payload`, { topic })
          }
        }

        const at = now()
        const shouldPersist =
          publishOptions?.durable === true ||
          (publishOptions?.durable !== false && (durableTopics.has(topic) || hasDurableSubscriptionFor(topic)))

        let seq: number | null = null
        let persisted = false
        if (shouldPersist) {
          const saved = persistDurableEvent(topic, payload, at)
          if (saved) {
            seq = saved.seq
            persisted = true
          }
        }

        const envelope: EventEnvelope<K> = {
          topic,
          payload,
          at,
          durable: persisted,
          seq,
        }

        recordRecent(envelope)

        // Snapshot matching subscribers so mutations during delivery cannot perturb this publish.
        const matchingEphemeral: EphemeralSubscription[] = []
        for (const sub of ephemeralSubs) {
          if (sub.active && matchesEventPattern(sub.pattern, topic)) {
            matchingEphemeral.push(sub)
          }
        }
        const matchingDurable: DurableSubscriberState[] = []
        for (const sub of durableSubs) {
          if (sub.active && matchesEventPattern(sub.pattern, topic)) {
            matchingDurable.push(sub)
          }
        }

        for (const sub of matchingEphemeral) {
          dispatchToEphemeral(sub, envelope)
        }
        for (const sub of matchingDurable) {
          dispatchToDurable(sub, envelope)
        }

        return envelope
      } catch (error) {
        // `publish` must never throw to producers.
        const safeError = redactErrorForLog(error)
        emitLog('error', `unexpected error publishing event "${String(topic)}"`, { topic, error: safeError })
        reportActivityError({
          label: 'Event bus publish error',
          detail: String(topic),
          error: safeError,
        })
        return null
      }
    },

    subscribe<P extends EventPattern>(
      pattern: P,
      handler: EventHandler<P>,
      subscribeOptions: SubscribeOptions = {},
    ): Unsubscribe {
      if (!isValidEventPattern(pattern)) {
        throw new Error(`Invalid event subscription pattern: "${String(pattern)}".`)
      }
      if (disposed) return () => undefined

      const sub: EphemeralSubscription = {
        id: nextSubId++,
        pattern,
        handler: handler as (payload: unknown, envelope: EventEnvelope) => void | Promise<void>,
        once: false,
        ordered: subscribeOptions.ordered !== false,
        active: true,
        queues: new Map(),
        draining: new Set(),
      }
      ephemeralSubs.add(sub)

      return () => {
        if (!sub.active) return
        sub.active = false
        ephemeralSubs.delete(sub)
        sub.queues.clear()
        sub.draining.clear()
      }
    },

    once<P extends EventPattern>(
      pattern: P,
      handler: EventHandler<P>,
      subscribeOptions: SubscribeOptions = {},
    ): Unsubscribe {
      if (!isValidEventPattern(pattern)) {
        throw new Error(`Invalid event subscription pattern: "${String(pattern)}".`)
      }
      if (disposed) return () => undefined

      const sub: EphemeralSubscription = {
        id: nextSubId++,
        pattern,
        handler: handler as (payload: unknown, envelope: EventEnvelope) => void | Promise<void>,
        once: true,
        ordered: subscribeOptions.ordered !== false,
        active: true,
        queues: new Map(),
        draining: new Set(),
      }
      ephemeralSubs.add(sub)

      return () => {
        if (!sub.active) return
        sub.active = false
        ephemeralSubs.delete(sub)
        sub.queues.clear()
        sub.draining.clear()
      }
    },

    waitFor<P extends EventPattern>(
      pattern: P,
      predicateOrOptions?: EventPredicate<P> | WaitForOptions,
      maybeOptions?: WaitForOptions,
    ): Promise<PatternPayload<P>> {
      if (!isValidEventPattern(pattern)) {
        return Promise.reject(new Error(`Invalid event waitFor pattern: "${String(pattern)}".`))
      }

      const predicate = typeof predicateOrOptions === 'function' ? predicateOrOptions : undefined
      const waitOptions: WaitForOptions =
        typeof predicateOrOptions === 'function' ? (maybeOptions ?? {}) : (predicateOrOptions ?? {})

      if (disposed) {
        return Promise.reject(new EventBusDisposedError(pattern))
      }
      if (waitOptions.signal?.aborted) {
        return Promise.reject(createAbortError(waitOptions.signal))
      }

      return new Promise<PatternPayload<P>>((resolve, reject) => {
        let settled = false
        let timeoutHandle: EventBusTimerHandle | null = null
        let unsubscribe: Unsubscribe = () => undefined

        const cleanup = (): void => {
          if (timeoutHandle !== null) {
            timers.clearTimeout(timeoutHandle)
            timeoutHandle = null
          }
          waitOptions.signal?.removeEventListener('abort', onAbort)
          pendingWaiters.delete(waiter)
          unsubscribe()
        }

        const finishResolve = (value: PatternPayload<P>): void => {
          if (settled) return
          settled = true
          cleanup()
          resolve(value)
        }

        const finishReject = (error: unknown): void => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        }

        const onAbort = (): void => {
          finishReject(createAbortError(waitOptions.signal!))
        }

        const waiter: PendingWaiter = {
          cancelOnDispose: () => finishReject(new EventBusDisposedError(pattern)),
        }
        pendingWaiters.add(waiter)

        if (waitOptions.signal) {
          waitOptions.signal.addEventListener('abort', onAbort, { once: true })
        }

        if (waitOptions.timeoutMs !== undefined && Number.isFinite(waitOptions.timeoutMs)) {
          const ms = Math.max(0, Math.floor(waitOptions.timeoutMs))
          timeoutHandle = timers.setTimeout(() => {
            timeoutHandle = null
            finishReject(new EventWaitTimeoutError(pattern, ms))
          }, ms)
        }

        const handler: EventHandler<P> = (payload, envelope) => {
          if (settled) return
          if (predicate) {
            let matched = false
            try {
              matched = Boolean(predicate(payload, envelope))
            } catch (error) {
              finishReject(error)
              return
            }
            if (!matched) return
          }
          finishResolve(payload)
        }

        if (waitOptions.subscriberId) {
          unsubscribe = bus.subscribeDurable(waitOptions.subscriberId, pattern, handler, {
            fromSeq: waitOptions.fromSeq,
            onCursorBehind: waitOptions.onCursorBehind,
          })
        } else {
          unsubscribe = bus.subscribe(pattern, handler)
        }
      })
    },

    subscribeDurable<P extends EventPattern>(
      subscriberId: string,
      pattern: P,
      handler: EventHandler<P>,
      durableOptions: DurableSubscribeOptions = {},
    ): DurableSubscription {
      const normalizedId = typeof subscriberId === 'string' ? subscriberId.trim() : ''
      if (!normalizedId) {
        throw new Error('Durable subscriberId must be a non-empty string.')
      }
      if (!isValidEventPattern(pattern)) {
        throw new Error(`Invalid durable event subscription pattern: "${String(pattern)}".`)
      }

      let resolveReady!: () => void
      const ready = new Promise<void>((res) => {
        resolveReady = res
      })

      if (disposed) {
        resolveReady()
        const noop = Object.assign(() => undefined, {
          unsubscribe: () => undefined,
          ready,
          getCursor: () => 0,
        })
        return noop
      }

      const streamId = durableStreamIdForTopic(pattern)
      const db = tryGetDb()
      let cursorSeq = 0
      let behindInfo: CursorBehindInfo | null = null

      if (db) {
        try {
          const existingCursor = readCursorSeq(db, normalizedId, streamId)
          const prunedThroughSeq = queryPrunedThroughSeq(db, pattern)

          if (existingCursor !== null) {
            cursorSeq = existingCursor
            if (cursorSeq < prunedThroughSeq) {
              behindInfo = {
                subscriberId: normalizedId,
                streamId,
                pattern,
                cursorSeq,
                prunedThroughSeq,
              }
              cursorSeq = prunedThroughSeq
              upsertCursorSeq(db, normalizedId, streamId, cursorSeq, now())
            }
          } else {
            if (durableOptions.fromSeq === 'latest') {
              const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS watermark FROM events').get()
              cursorSeq = Number(row?.watermark ?? 0)
            } else if (typeof durableOptions.fromSeq === 'number' && Number.isFinite(durableOptions.fromSeq)) {
              cursorSeq = Math.max(0, Math.floor(durableOptions.fromSeq))
              if (cursorSeq > 0 && cursorSeq < prunedThroughSeq) {
                behindInfo = {
                  subscriberId: normalizedId,
                  streamId,
                  pattern,
                  cursorSeq,
                  prunedThroughSeq,
                }
                cursorSeq = prunedThroughSeq
              }
            } else {
              cursorSeq = 0
            }
            upsertCursorSeq(db, normalizedId, streamId, cursorSeq, now())
          }
        } catch (error) {
          emitLog('warn', `failed to initialize durable cursor for "${normalizedId}"`, {
            subscriberId: normalizedId,
            streamId,
            error: redactErrorForLog(error),
          })
        }
      } else {
        emitLog('warn', `durable subscription "${normalizedId}" (${pattern}) running in memory only (opengit.sqlite unavailable)`, {
          subscriberId: normalizedId,
          pattern,
        })
      }

      if (behindInfo) {
        emitLog('warn', `durable subscriber "${normalizedId}" cursor fell behind retention pruning; advancing cursor`, behindInfo)
        try {
          durableOptions.onCursorBehind?.(behindInfo)
        } catch (error) {
          emitLog('warn', `onCursorBehind callback failed for "${normalizedId}"`, {
            subscriberId: normalizedId,
            error: redactErrorForLog(error),
          })
        }
      }

      const sub: DurableSubscriberState = {
        id: nextSubId++,
        subscriberId: normalizedId,
        pattern,
        streamId,
        handler: handler as (payload: unknown, envelope: EventEnvelope) => void | Promise<void>,
        active: true,
        catchingUp: Boolean(db),
        draining: false,
        cursorSeq,
        lastDeliveredSeq: cursorSeq,
        blockedByFailureSeq: null,
        liveQueue: [],
        resolveReady,
        readySettled: false,
      }
      durableSubs.add(sub)

      if (db) {
        scheduler.schedule(() => {
          void runDurableCatchUp(sub)
        })
      } else {
        settleDurableReady(sub)
      }

      const unsubscribe = (): void => {
        if (!sub.active) return
        sub.active = false
        durableSubs.delete(sub)
        sub.liveQueue.length = 0
        settleDurableReady(sub)
      }

      return Object.assign(unsubscribe, {
        unsubscribe,
        ready,
        getCursor: () => sub.cursorSeq,
      })
    },

    markDurable(topic: EventTopic): void {
      if (!isValidEventPattern(topic) || topic.includes('*')) {
        throw new Error(`Invalid durable topic name: "${String(topic)}".`)
      }
      durableTopics.add(topic)
    },

    getCursor(subscriberId: string, pattern: EventPattern): number | null {
      const db = tryGetDb()
      if (!db) return null
      return readCursorSeq(db, subscriberId.trim(), durableStreamIdForTopic(pattern))
    },

    resetCursor(subscriberId: string, pattern: EventPattern, seq = 0): void {
      const db = tryGetDb()
      if (!db) return
      const safeSeq = Number.isFinite(seq) ? Math.max(0, Math.floor(seq)) : 0
      setCursorSeqExact(db, subscriberId.trim(), durableStreamIdForTopic(pattern), safeSeq, now())
    },

    recent<P extends EventPattern = '*'>(topicOrPattern?: P, limit = DEFAULT_RECENT_LIMIT): EventEnvelope[] {
      const pattern = (topicOrPattern ?? '*') as EventPattern
      if (!isValidEventPattern(pattern)) {
        throw new Error(`Invalid recent() topic/pattern: "${String(pattern)}".`)
      }
      const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_RECENT_LIMIT

      const merged: EventEnvelope[] = []
      const seenSeq = new Set<number>()

      // Include recent durable events from SQLite if available.
      const db = tryGetDb()
      if (db) {
        try {
          let rows: Record<string, unknown>[]
          if (pattern === '*') {
            rows = db
              .prepare(`
                SELECT e.seq, e.type, e.payload, e.at
                FROM events e
                JOIN event_streams s ON s.stream_id = e.stream_id
                WHERE s.kind = ?
                ORDER BY e.seq DESC
                LIMIT ?
              `)
              .all(EVENT_BUS_STREAM_KIND, safeLimit)
          } else if (pattern.endsWith('.*')) {
            const prefix = pattern.slice(0, -1)
            const upper = `${pattern.slice(0, -2)}/`
            rows = db
              .prepare(`
                SELECT e.seq, e.type, e.payload, e.at
                FROM events e
                JOIN event_streams s ON s.stream_id = e.stream_id
                WHERE s.kind = ? AND e.type > ? AND e.type < ?
                ORDER BY e.seq DESC
                LIMIT ?
              `)
              .all(EVENT_BUS_STREAM_KIND, prefix, upper, safeLimit)
          } else {
            rows = db
              .prepare(`
                SELECT seq, type, payload, at
                FROM events
                WHERE stream_id = ?
                ORDER BY seq DESC
                LIMIT ?
              `)
              .all(durableStreamIdForTopic(pattern), safeLimit)
          }
          for (const row of rows.reverse()) {
            const env = rowToBusEnvelope(row)
            if (!matchesEventPattern(pattern, env.topic)) continue
            if (env.seq !== null) seenSeq.add(env.seq)
            merged.push(env)
          }
        } catch {
          // Ignore DB read issues for debug recent() and fall back to ring buffer.
        }
      }

      // Include ephemeral (and un-deduped) events from the in-memory ring buffer.
      for (const env of recentRing) {
        if (!matchesEventPattern(pattern, env.topic)) continue
        if (env.seq !== null && seenSeq.has(env.seq)) continue
        merged.push(env)
      }

      merged.sort((a, b) => {
        if (a.at !== b.at) return a.at - b.at
        if (a.seq !== null && b.seq !== null) return a.seq - b.seq
        return 0
      })

      return merged.length > safeLimit ? merged.slice(merged.length - safeLimit) : merged
    },

    pruneRetention(pruneOptions: EventRetentionOptions = {}): EventPruneResult {
      const db = tryGetDb()
      if (!db) return emptyPruneResult()

      const maxAgeMs =
        pruneOptions.maxAgeMs !== undefined && Number.isFinite(pruneOptions.maxAgeMs) && pruneOptions.maxAgeMs >= 0
          ? Math.floor(pruneOptions.maxAgeMs)
          : retentionMaxAgeMs
      const maxPerTopic =
        pruneOptions.maxPerTopic !== undefined && Number.isFinite(pruneOptions.maxPerTopic) && pruneOptions.maxPerTopic >= 0
          ? Math.floor(pruneOptions.maxPerTopic)
          : retentionMaxPerTopic
      const cutoff = now() - maxAgeMs

      const result = withTransaction(
        db,
        () => {
          const streams = db
            .prepare('SELECT stream_id FROM event_streams WHERE kind = ?')
            .all(EVENT_BUS_STREAM_KIND)
            .map((row) => String(row.stream_id))

          let deletedByAge = 0
          let deletedByCount = 0
          const prunedStreams: Array<{ streamId: string; topic: string; maxPrunedSeq: number }> = []

          for (const streamId of streams) {
            let maxDeletedSeq = 0

            // 1. Prune by age
            const ageRow = db
              .prepare('SELECT COUNT(*) AS cnt, MAX(seq) AS max_seq FROM events WHERE stream_id = ? AND at < ?')
              .get(streamId, cutoff)
            const ageCount = Number(ageRow?.cnt ?? 0)
            if (ageCount > 0) {
              maxDeletedSeq = Math.max(maxDeletedSeq, Number(ageRow?.max_seq ?? 0))
              db.prepare('DELETE FROM events WHERE stream_id = ? AND at < ?').run(streamId, cutoff)
              deletedByAge += ageCount
            }

            // 2. Prune by per-topic count cap (retain newest `maxPerTopic` rows)
            const countRow = db
              .prepare('SELECT COUNT(*) AS cnt FROM events WHERE stream_id = ?')
              .get(streamId)
            const remaining = Number(countRow?.cnt ?? 0)
            if (remaining > maxPerTopic) {
              const excess = remaining - maxPerTopic
              const victims = db
                .prepare('SELECT seq FROM events WHERE stream_id = ? ORDER BY seq ASC LIMIT ?')
                .all(streamId, excess)
              if (victims.length > 0) {
                const maxVictimSeq = Number(victims[victims.length - 1].seq)
                maxDeletedSeq = Math.max(maxDeletedSeq, maxVictimSeq)
                db.prepare('DELETE FROM events WHERE stream_id = ? AND seq <= ?').run(streamId, maxVictimSeq)
                deletedByCount += victims.length
              }
            }

            if (maxDeletedSeq > 0) {
              db.prepare(
                'UPDATE event_streams SET pruned_through_seq = MAX(pruned_through_seq, ?) WHERE stream_id = ?',
              ).run(maxDeletedSeq, streamId)
              const topic = topicFromDurableStreamId(streamId)
              if (topic) {
                prunedStreams.push({ streamId, topic, maxPrunedSeq: maxDeletedSeq })
              }
            }
          }

          const cursorsBehind: CursorBehindInfo[] = []
          if (prunedStreams.length > 0) {
            const cursors = db
              .prepare('SELECT subscriber_id, stream_id, last_seq FROM event_cursors')
              .all()
              .map((row) => ({
                subscriberId: String(row.subscriber_id),
                streamId: String(row.stream_id),
                lastSeq: Number(row.last_seq),
              }))

            for (const cursor of cursors) {
              const pattern = topicFromDurableStreamId(cursor.streamId)
              if (!pattern || !isValidEventPattern(pattern)) continue
              let highestPruned = 0
              for (const pruned of prunedStreams) {
                if (matchesEventPattern(pattern, pruned.topic) && pruned.maxPrunedSeq > highestPruned) {
                  highestPruned = pruned.maxPrunedSeq
                }
              }
              if (highestPruned > 0 && cursor.lastSeq < highestPruned) {
                cursorsBehind.push({
                  subscriberId: cursor.subscriberId,
                  streamId: cursor.streamId,
                  pattern: pattern as EventPattern,
                  cursorSeq: cursor.lastSeq,
                  prunedThroughSeq: highestPruned,
                })
              }
            }
          }

          return {
            deletedByAge,
            deletedByCount,
            totalDeleted: deletedByAge + deletedByCount,
            cursorsBehind,
          }
        },
        'IMMEDIATE',
      )

      for (const info of result.cursorsBehind) {
        emitLog('warn', `durable subscriber "${info.subscriberId}" cursor fell behind retention pruning`, info)
      }

      return result
    },

    subscriberCount(pattern?: EventPattern): number {
      if (pattern === undefined) {
        return ephemeralSubs.size + durableSubs.size
      }
      let count = 0
      for (const sub of ephemeralSubs) {
        if (sub.active && sub.pattern === pattern) count++
      }
      for (const sub of durableSubs) {
        if (sub.active && sub.pattern === pattern) count++
      }
      return count
    },

    isDisposed: () => disposed,

    dispose(): void {
      if (disposed) return
      disposed = true
      started = false
      clearRetentionTimer()

      for (const sub of ephemeralSubs) {
        sub.active = false
        sub.queues.clear()
        sub.draining.clear()
      }
      ephemeralSubs.clear()

      for (const sub of durableSubs) {
        sub.active = false
        sub.liveQueue.length = 0
        settleDurableReady(sub)
      }
      durableSubs.clear()

      for (const waiter of [...pendingWaiters]) {
        waiter.cancelOnDispose()
      }
      pendingWaiters.clear()
    },
  }

  return bus
}

// ---------------------------------------------------------------------------
// Explicit Main-Process -> Renderer Event Bridge
// ---------------------------------------------------------------------------

/** Explicit whitelist mapping bus topics to existing renderer `AppEvents` names. */
export const RENDERER_EVENT_BRIDGE = {
  'repo.changed': 'repo:changed',
  'repo.pins': 'repo:pins',
  'git.checkouts': 'git:checkouts',
  'git.status': 'git:status',
  'git.progress': 'git:progress',
  'activity.entry': 'activity:entry',
  'database.alert': 'app:database-alert',
  'notifications.changed': 'notifications:changed',
  'settings.changed': 'settings:changed',
  'prompts.changed': 'prompts:changed',
  'secrets.changed': 'secrets:changed',
  'mcp.changed': 'mcp:changed',
  'liveServer.changed': 'liveServer:changed',
  'remoteWeb.status': 'remoteWeb:status',
  'remoteWeb.pushDevices': 'remoteWeb:pushDevices',
  'update.state': 'update:state',
  'agent.status': 'agent:status',
  'cliAgent.events': 'events:batch',
  'cliAgent.launched': 'cli_agent:launched',
  'cliAgentTemplates.changed': 'cli_agent_templates:changed',
  'botTemplates.changed': 'bot_templates:changed',
  'savedAgentSessions.changed': 'agent:savedSessions',
  'worktree.removed': 'worktree:removed',
  'ai.catalog': 'ai:catalog',
  'chat.event': 'chat:event',
  'chat.sessions': 'chat:sessions',
  'chat.defaultModel': 'chat:defaultModel',
  'bot.event': 'bots:event',
  'bot.conversationCleared': 'bots:conversation-cleared',
  'bot.cliTerminalData': 'bots:cli-terminal-data',
  'bot.cliTerminalState': 'bots:cli-terminal-state',
  'bot.team': 'bots:team',
  'bot.teamCards': 'bots:team-cards',
  'bot.list': 'bots:list',
  'bot.attachments': 'bots:attachments',
  'bot.knowledge': 'bots:knowledge',
  'bot.skillLibrary': 'bots:skill-library',
  'bot.pins': 'bots:pins',
  'bot.routines': 'bots:routines',
  'bot.routineFailure': 'bots:routine-failed',
  'bot.tasks': 'bots:tasks',
  'bot.metrics': 'bots:metrics',
  'github.hosts': 'github:hosts',
  'github.issueFilters': 'github:issueFilters',
  'issue.createProgress': 'issue:createProgress',
  'jira.account': 'jira:account',
  'job.list': 'jobs:changed',
  'workflows.changed': 'workflows:changed',
  'workflow.hostAction': 'workflow:host-action',
} as const satisfies Partial<Record<EventTopic, keyof AppEvents>>

export type BridgedEventTopic = keyof typeof RENDERER_EVENT_BRIDGE

export type RendererBroadcastFn = <K extends keyof AppEvents>(event: K, payload: AppEvents[K]) => void

/**
 * Subscribe the single explicit renderer bridge to all whitelisted topics in
 * `RENDERER_EVENT_BRIDGE` and forward them to `emit` (typically `broadcast` in
 * `rpc.ts`). Non-whitelisted internal topics (such as `bot.settled`,
 * `bot.message`, `attachment.added`, `rule.changed`, `queue.message`,
 * `job.changed`, `issue.changed`, `workflow.run.changed`) are never forwarded.
 */
export function attachRendererBridge(bus: EventBus, emit: RendererBroadcastFn): Unsubscribe {
  const unsubscribes: Unsubscribe[] = []
  for (const [topic, appEvent] of Object.entries(RENDERER_EVENT_BRIDGE) as Array<
    [BridgedEventTopic, (typeof RENDERER_EVENT_BRIDGE)[BridgedEventTopic]]
  >) {
    unsubscribes.push(
      bus.subscribe(topic, (payload) => {
        emit(appEvent, payload as AppEvents[typeof appEvent])
      }),
    )
  }

  let detached = false
  return () => {
    if (detached) return
    detached = true
    for (const unsub of unsubscribes) unsub()
  }
}
