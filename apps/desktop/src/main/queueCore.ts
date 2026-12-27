/**
 * SQLite-backed durable queue core and reusable worker/lease/backoff/wakeup
 * primitives for `opengit.sqlite`.
 *
 * Designed as the shared foundation layer for:
 * - Message Queues (`queues.ts`, over `queue_messages`),
 * - Background Jobs (over its own `jobs` table using the shared worker/lease/backoff/wakeup helpers),
 * - Workflows and future durable inboxes.
 *
 * Ordering guarantee for `queue_messages`:
 * - Unpartitioned messages (`partition_key IS NULL`) are claimed in
 *   `priority DESC, available_at ASC, id ASC` order, subject to `mutex_key` exclusion.
 * - Partitioned messages (`partition_key IS NOT NULL`) enforce strict single-in-flight
 *   serialization and ready-FIFO ordering per `(queue, partition_key)`: at most one
 *   message per partition may be `claimed` at a time, and among ready messages
 *   (`available_at <= now`) in the partition only the earliest by `(available_at ASC, id ASC)`
 *   is eligible. Future-delayed messages (`available_at > now`) in the same partition do not
 *   head-of-line block already-ready messages (so a delayed timer does not block an immediate
 *   control message). Across distinct partitions, eligible heads are ordered by
 *   `priority DESC, available_at ASC, id ASC`.
 */
import {
  DEFAULT_QUEUE_LEASE_MS,
  DEFAULT_QUEUE_MAX_ATTEMPTS,
  DEFAULT_QUEUE_RETENTION_MAX_AGE_MS,
  DEFAULT_QUEUE_RETENTION_MAX_PER_QUEUE,
  isQueueMessageState,
  type QueueMessage,
  type QueueMessageChangeEvent,
  type QueueMessageEventType,
  type QueueMessageState,
  type QueueNackOptions,
  type QueuePeekOptions,
  type QueuePushOptions,
  type QueueStats,
} from '../shared/queues'
import { generateUuidV7 } from '../shared/uuid'
import { withTransaction, type SqliteDatabase } from './db/sqlite'
import { logger } from './log'
import { redact } from './logFile'

const log = logger('queue-core')

/** Node/V8 `setTimeout` maximum delay (signed 32-bit integer ms, ~24.8 days). */
export const MAX_TIMER_DELAY_MS = 2_147_483_647

const SQL_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/

export interface QueueTimerHandle {
  unref?: () => void
}

/** Injectable timer surface for deterministic unit tests and production scheduling. */
export interface QueueTimers {
  setTimeout(fn: () => void, delayMs: number): QueueTimerHandle
  clearTimeout(handle: QueueTimerHandle): void
  queueMicrotask?(fn: () => void): void
}

export function defaultQueueTimers(): QueueTimers {
  return {
    setTimeout: (fn, delayMs) => setTimeout(fn, delayMs),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    queueMicrotask: (fn) => queueMicrotask(fn),
  }
}

/** Exponential backoff configuration shared across queue consumers and job workers. */
export interface RetryPolicy {
  /** Delay for attempt 1 in milliseconds (default: 1000). */
  baseDelayMs: number
  /** Exponential growth multiplier per attempt (default: 2). */
  factor: number
  /** Upper bound on computed delay in milliseconds (default: 60000). */
  maxDelayMs: number
  /** Fractional jitter amplitude in [0, 1] applied symmetrically around the delay (default: 0.1). */
  jitterRatio: number
  /** Injectable random source returning [0, 1) for deterministic tests. */
  random?: () => number
}

export const DEFAULT_RETRY_POLICY: Readonly<Omit<RetryPolicy, 'random'>> = {
  baseDelayMs: 1_000,
  factor: 2,
  maxDelayMs: 60_000,
  jitterRatio: 0.1,
}

/**
 * Compute bounded exponential backoff delay in milliseconds for a 1-based attempt number.
 */
export function computeBackoffDelayMs(attempt: number, policy: Partial<RetryPolicy> = {}): number {
  const safeAttempt = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1
  const baseDelayMs =
    policy.baseDelayMs !== undefined && Number.isFinite(policy.baseDelayMs) && policy.baseDelayMs >= 0
      ? policy.baseDelayMs
      : DEFAULT_RETRY_POLICY.baseDelayMs
  const factor =
    policy.factor !== undefined && Number.isFinite(policy.factor) && policy.factor >= 1
      ? policy.factor
      : DEFAULT_RETRY_POLICY.factor
  const maxDelayMs =
    policy.maxDelayMs !== undefined && Number.isFinite(policy.maxDelayMs) && policy.maxDelayMs >= 0
      ? policy.maxDelayMs
      : DEFAULT_RETRY_POLICY.maxDelayMs
  const jitterRatio =
    policy.jitterRatio !== undefined && Number.isFinite(policy.jitterRatio)
      ? Math.min(1, Math.max(0, policy.jitterRatio))
      : DEFAULT_RETRY_POLICY.jitterRatio

  const raw = Math.min(maxDelayMs, baseDelayMs * Math.pow(factor, safeAttempt - 1))
  if (jitterRatio === 0 || raw === 0) return Math.round(raw)

  const rand = (policy.random ?? Math.random)()
  const clampedRand = Number.isFinite(rand) ? Math.min(1, Math.max(0, rand)) : 0.5
  const jittered = raw * (1 + (clampedRand * 2 - 1) * jitterRatio)
  return Math.max(0, Math.min(maxDelayMs, Math.round(jittered)))
}

export interface WakeupSchedulerOptions {
  /** Invoked whenever an immediate wake or scheduled timestamp fires. */
  onWake: () => void
  /** Injectable clock (epoch ms). Defaults to `Date.now`. */
  now?: () => number
  /** Injectable timer implementation. */
  timers?: QueueTimers
}

export interface WakeupScheduler {
  /** Coalesced immediate wake-up (fires on next microtask / turn). */
  wakeNow(): void
  /**
   * Arm (or clear when `null`) a single wake-up timer for `timestampMs`.
   * Never busy-polls; clamps delays > `MAX_TIMER_DELAY_MS` and re-arms until reached.
   */
  scheduleAt(timestampMs: number | null): void
  /** Return the currently armed target timestamp (epoch ms), or `null` if idle. */
  getScheduledAt(): number | null
  /** Stop scheduling and cancel any pending timer. */
  stop(): void
}

/**
 * Event-driven wake-up scheduler with zero busy polling.
 * Coalesces synchronous `wakeNow()` bursts and tracks at most one future `setTimeout`.
 */
export function createWakeupScheduler(options: WakeupSchedulerOptions): WakeupScheduler {
  const now = options.now ?? Date.now
  const timers = options.timers ?? defaultQueueTimers()
  const scheduleMicrotask =
    timers.queueMicrotask ??
    ((fn: () => void) => {
      timers.setTimeout(fn, 0)
    })

  let stopped = false
  let immediatePending = false
  let timerHandle: QueueTimerHandle | null = null
  let scheduledAt: number | null = null

  function clearTimer(): void {
    if (timerHandle !== null) {
      timers.clearTimeout(timerHandle)
      timerHandle = null
    }
    scheduledAt = null
  }

  function fireWake(): void {
    if (stopped) return
    options.onWake()
  }

  function armTimer(targetMs: number): void {
    clearTimer()
    if (stopped) return
    const delay = targetMs - now()
    if (delay <= 0) {
      wakeNow()
      return
    }
    scheduledAt = targetMs
    const clampedDelay = Math.min(delay, MAX_TIMER_DELAY_MS)
    timerHandle = timers.setTimeout(() => {
      timerHandle = null
      const target = scheduledAt
      scheduledAt = null
      if (stopped) return
      if (target !== null && target - now() > 0) {
        armTimer(target)
        return
      }
      fireWake()
    }, clampedDelay)
  }

  function wakeNow(): void {
    if (stopped || immediatePending) return
    immediatePending = true
    scheduleMicrotask(() => {
      immediatePending = false
      if (stopped) return
      fireWake()
    })
  }

  function scheduleAt(timestampMs: number | null): void {
    if (stopped) return
    if (timestampMs === null || !Number.isFinite(timestampMs)) {
      clearTimer()
      return
    }
    const target = Math.floor(timestampMs)
    if (target <= now()) {
      clearTimer()
      wakeNow()
      return
    }
    if (scheduledAt !== null && scheduledAt === target && timerHandle !== null) {
      return
    }
    armTimer(target)
  }

  function stop(): void {
    stopped = true
    immediatePending = false
    clearTimer()
  }

  return {
    wakeNow,
    scheduleAt,
    getScheduledAt: () => scheduledAt,
    stop,
  }
}

export interface LeaseHeartbeatOptions {
  /** Lease duration in milliseconds. */
  leaseMs: number
  /** Renewal cadence in milliseconds (defaults to `Math.max(100, Math.floor(leaseMs / 3))`). */
  renewIntervalMs?: number
  /** Callback that extends the lease; returning `false` indicates the lease was lost. */
  extend: () => boolean
  /** Invoked once when `extend()` returns `false`. */
  onLost?: () => void
  /** Invoked when `extend()` throws. */
  onError?: (error: unknown) => void
  timers?: QueueTimers
}

export interface LeaseHeartbeat {
  stop(): void
  isActive(): boolean
}

/**
 * Reusable periodic lease heartbeat helper for long-running message or job handlers.
 */
export function createLeaseHeartbeat(options: LeaseHeartbeatOptions): LeaseHeartbeat {
  const timers = options.timers ?? defaultQueueTimers()
  const safeLeaseMs = Math.max(1, Math.floor(options.leaseMs))
  const renewIntervalMs =
    options.renewIntervalMs !== undefined && Number.isFinite(options.renewIntervalMs) && options.renewIntervalMs > 0
      ? Math.floor(options.renewIntervalMs)
      : Math.max(100, Math.floor(safeLeaseMs / 3))

  let active = true
  let handle: QueueTimerHandle | null = null

  function scheduleNext(): void {
    if (!active) return
    handle = timers.setTimeout(() => {
      handle = null
      if (!active) return
      try {
        const ok = options.extend()
        if (!ok) {
          active = false
          options.onLost?.()
          return
        }
      } catch (error) {
        active = false
        options.onError?.(error)
        return
      }
      scheduleNext()
    }, renewIntervalMs)
  }

  scheduleNext()

  return {
    stop() {
      active = false
      if (handle !== null) {
        timers.clearTimeout(handle)
        handle = null
      }
    },
    isActive: () => active,
  }
}

export interface WorkerLoopOptions<TItem> {
  /** Maximum concurrent in-flight items (default: 1). */
  concurrency?: number
  /** Synchronously claim up to `limit` eligible items. */
  claimBatch: (limit: number) => TItem[]
  /** Return earliest future wake timestamp (available_at or lease_until), or `null`. */
  getNextWakeAt: () => number | null
  /** Execute one claimed item. */
  processItem: (item: TItem, signal: AbortSignal) => Promise<void>
  /** Optional error hook for unexpected claim/handler escapes. */
  onError?: (error: unknown) => void
  /** Injectable clock (epoch ms). */
  now?: () => number
  /** Injectable timers. */
  timers?: QueueTimers
  /** When `true`, disables automatic microtask/timer wake-ups so tests drive execution via `pump()`. */
  manual?: boolean
}

export interface WorkerLoopStopOptions {
  /** Abort in-flight handlers' AbortSignals immediately (default: true). */
  abortInFlight?: boolean
  /** Wait for currently in-flight handler promises to settle before resolving (default: false). */
  waitForInFlight?: boolean
}

export interface WorkerLoop {
  start(): void
  notify(): void
  /** Synchronously claim available items up to concurrency and reschedule the next wake timer. */
  pump(): number
  /** Resolve once all currently in-flight item promises settle. */
  waitForIdle(): Promise<void>
  inFlightCount(): number
  isRunning(): boolean
  getNextScheduledWakeAt(): number | null
  stop(options?: WorkerLoopStopOptions): Promise<void>
}

/**
 * Reusable concurrency-bounded, event-driven worker claim loop.
 * Parameterized over `claimBatch`, `getNextWakeAt`, and `processItem` so both
 * Message Queues (`queue_messages`) and Background Jobs (`jobs`) share the same
 * claim/wake/shutdown mechanics without busy polling.
 */
export function createWorkerLoop<TItem>(options: WorkerLoopOptions<TItem>): WorkerLoop {
  const concurrency =
    options.concurrency !== undefined && Number.isFinite(options.concurrency) && options.concurrency >= 1
      ? Math.floor(options.concurrency)
      : 1
  const manual = options.manual === true

  let running = false
  let pumping = false
  let pendingRepump = false
  const inFlight = new Set<{ promise: Promise<void>; controller: AbortController }>()

  const scheduler = createWakeupScheduler({
    now: options.now,
    timers: options.timers,
    onWake: () => {
      if (!running || manual) return
      pump()
    },
  })

  const now = options.now ?? Date.now

  function rescheduleWake(): void {
    if (!running) return
    if (inFlight.size >= concurrency) {
      if (!manual) scheduler.scheduleAt(null)
      return
    }
    try {
      const nextAt = options.getNextWakeAt()
      if (!manual) {
        if (nextAt !== null && nextAt <= now()) {
          // A claim pass just ran with spare capacity; avoid busy-spinning on a non-advancing timestamp.
          scheduler.scheduleAt(null)
        } else {
          scheduler.scheduleAt(nextAt)
        }
      }
    } catch (error) {
      options.onError?.(error)
    }
  }

  function pump(): number {
    if (!running) return 0
    if (pumping) {
      pendingRepump = true
      return 0
    }
    pumping = true
    let totalClaimed = 0
    try {
      do {
        pendingRepump = false
        const capacity = concurrency - inFlight.size
        if (capacity <= 0) break

        let batch: TItem[]
        try {
          batch = options.claimBatch(capacity)
        } catch (error) {
          options.onError?.(error)
          break
        }

        if (batch.length === 0) break
        totalClaimed += batch.length

        for (const item of batch) {
          const controller = new AbortController()
          const entry = {
            controller,
            promise: Promise.resolve(),
          }
          inFlight.add(entry)
          let runPromise: Promise<void>
          try {
            runPromise = Promise.resolve(options.processItem(item, controller.signal))
          } catch (error) {
            runPromise = Promise.reject(error)
          }
          entry.promise = runPromise
            .catch((error: unknown) => {
              options.onError?.(error)
            })
            .finally(() => {
              inFlight.delete(entry)
              if (running && !manual) {
                scheduler.wakeNow()
              }
            })
        }
      } while (running && pendingRepump && inFlight.size < concurrency)
    } finally {
      pumping = false
    }

    rescheduleWake()
    return totalClaimed
  }

  function start(): void {
    if (running) return
    running = true
    if (!manual) {
      scheduler.wakeNow()
    }
  }

  function notify(): void {
    if (!running || manual) return
    scheduler.wakeNow()
  }

  async function waitForIdle(): Promise<void> {
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight].map((entry) => entry.promise))
    }
  }

  async function stop(stopOptions: WorkerLoopStopOptions = {}): Promise<void> {
    running = false
    pendingRepump = false
    scheduler.stop()
    if (stopOptions.abortInFlight !== false) {
      for (const entry of inFlight) {
        entry.controller.abort()
      }
    }
    if (stopOptions.waitForInFlight) {
      await waitForIdle()
    }
  }

  return {
    start,
    notify,
    pump,
    waitForIdle,
    inFlightCount: () => inFlight.size,
    isRunning: () => running,
    getNextScheduledWakeAt: () => scheduler.getScheduledAt(),
    stop,
  }
}

/** Parameterized table/column mapping for SQLite queue core primitives. */
export interface QueueTableConfig {
  table: string
  columns: {
    id: string
    queue: string
    partitionKey: string
    payload: string
    dedupeKey: string
    mutexKey: string
    priority: string
    availableAt: string
    state: string
    attempts: string
    maxAttempts: string
    leaseUntil: string
    claimedBy: string
    lastError: string
    createdAt: string
    updatedAt: string
    ackedAt: string
  }
  states: {
    queued: QueueMessageState
    claimed: QueueMessageState
    acked: QueueMessageState
    dead: QueueMessageState
  }
}

export const QUEUE_MESSAGES_TABLE_CONFIG: Readonly<QueueTableConfig> = {
  table: 'queue_messages',
  columns: {
    id: 'id',
    queue: 'queue',
    partitionKey: 'partition_key',
    payload: 'payload',
    dedupeKey: 'dedupe_key',
    mutexKey: 'mutex_key',
    priority: 'priority',
    availableAt: 'available_at',
    state: 'state',
    attempts: 'attempts',
    maxAttempts: 'max_attempts',
    leaseUntil: 'lease_until',
    claimedBy: 'claimed_by',
    lastError: 'last_error',
    createdAt: 'created_at',
    updatedAt: 'updated_at',
    ackedAt: 'acked_at',
  },
  states: {
    queued: 'queued',
    claimed: 'claimed',
    acked: 'acked',
    dead: 'dead',
  },
}

function assertSqlIdentifier(identifier: string, label: string): string {
  if (!SQL_IDENTIFIER_RE.test(identifier)) {
    throw new Error(`Invalid SQL identifier for ${label}: "${identifier}"`)
  }
  return identifier
}

function validateTableConfig(config: QueueTableConfig): void {
  assertSqlIdentifier(config.table, 'table')
  for (const [key, col] of Object.entries(config.columns)) {
    assertSqlIdentifier(col, `columns.${key}`)
  }
}

/** Safely stringify and redact an error before storing in `last_error`. */
export function formatQueueError(error: unknown): string {
  let raw: string
  if (error instanceof Error) {
    raw = error.message ? `${error.name}: ${error.message}` : error.name
  } else if (typeof error === 'string') {
    raw = error
  } else {
    try {
      raw = JSON.stringify(error) ?? String(error)
    } catch {
      raw = String(error)
    }
  }
  return redact(raw)
}

function normalizeQueueName(queue: string): string {
  const trimmed = typeof queue === 'string' ? queue.trim() : ''
  if (!trimmed) {
    throw new Error('Queue name must be a non-empty string.')
  }
  return trimmed
}

function normalizeOptionalKey(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    throw new Error('Queue key must be a string, null, or undefined.')
  }
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function serializePayload(payload: unknown): string {
  const value = payload === undefined ? null : payload
  const json = JSON.stringify(value)
  if (json === undefined) {
    throw new Error('Queue payload must be JSON-serializable.')
  }
  return json
}

function parsePayload(raw: unknown): unknown {
  if (typeof raw !== 'string') return null
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return raw
  }
}

export type QueueChangeListener = (event: QueueMessageChangeEvent) => void

export interface QueueEnqueueInput<TPayload = unknown> extends QueuePushOptions {
  queue: string
  payload: TPayload
}

export interface QueueEnqueueResult<TPayload = unknown> {
  id: string
  deduped: boolean
  message: QueueMessage<TPayload>
}

export interface QueueClaimOptions {
  queue: string
  /** Maximum messages to claim in this transaction (default: 1). */
  limit?: number
  /** Visibility timeout in milliseconds (default: 30000). */
  leaseMs?: number
  /** Worker identifier prefix stored in `claimed_by`. */
  workerId?: string
  /** Optional partition keys currently busy/blocked that must be skipped during claim. */
  excludePartitions?: readonly string[]
}

export interface QueueClaimByIdOptions {
  /** Visibility timeout in milliseconds (default: 30000). */
  leaseMs?: number
  /** Worker identifier prefix stored in `claimed_by`. */
  workerId?: string
}

export interface QueueReleaseSingleClaimOptions<TPayload = unknown> {
  /** Optional fencing token matching `claimed_by`. */
  claimedBy?: string
  /** When true, decrements `attempts` back by 1 (floored at 0) so non-failure releases do not consume retries. */
  decrementAttempt?: boolean
  /** Optional override for `available_at` (e.g. front-of-partition promotion). Defaults to preserving current `available_at`. */
  availableAt?: number
  /** Optional updated JSON-serializable payload to persist alongside the release. */
  payload?: TPayload
}

export interface QueueQueuedMessagePatch<TPayload = unknown> {
  payload?: TPayload
  priority?: number
  availableAt?: number
}

export interface QueueCoreNackOptions extends QueueNackOptions {
  /** Fencing token matching `claimed_by`; prevents stale workers from nacking reclaimed messages. */
  claimedBy?: string
  /** Optional retry policy override for automatic backoff calculation. */
  retryPolicy?: Partial<RetryPolicy>
}

export interface QueueRecoveryResult {
  recovered: number
  dead: number
  recoveredMessages: QueueMessage[]
  deadMessages: QueueMessage[]
}

export interface QueueRetentionOptions {
  /** Delete terminal (`acked`/`dead`) messages older than this age in ms (default: 7 days). */
  maxAgeMs?: number
  /** Keep at most this many newest terminal (`acked`/`dead`) messages per queue (default: 500). */
  maxPerQueue?: number
}

export interface QueuePruneResult {
  deletedByAge: number
  deletedByCount: number
  totalDeleted: number
}

export interface QueueReleaseClaimsOptions {
  /** Specific `claimed_by` tokens to release. */
  claimedBy?: readonly string[]
  /** Prefix match on `claimed_by` (e.g. worker instance id). */
  claimedByPrefix?: string
  /** Optional queue name filter. */
  queue?: string
}

export interface CreateQueueCoreOptions {
  /** SQLite database connection containing `queue_messages`. */
  db: SqliteDatabase
  /** Injectable clock (epoch ms). Defaults to `Date.now`. */
  now?: () => number
  /** Default retry/backoff policy when `nack` does not pass explicit `delayMs`. */
  retryPolicy?: Partial<RetryPolicy>
  /** Default max attempts when `enqueue` does not pass `maxAttempts` (default: 5). */
  defaultMaxAttempts?: number
  /** Default lease duration in ms when `claim` does not pass `leaseMs` (default: 30000). */
  defaultLeaseMs?: number
  /** Optional custom table/column mapping (defaults to `queue_messages`). */
  tableConfig?: QueueTableConfig
  /** Optional initial state-change listener. */
  onMessageChange?: QueueChangeListener
}

export interface QueueCore {
  enqueue<TPayload = unknown>(input: QueueEnqueueInput<TPayload>): QueueEnqueueResult<TPayload>
  claim<TPayload = unknown>(options: QueueClaimOptions): QueueMessage<TPayload>[]
  claimById<TPayload = unknown>(queue: string, id: string, options?: QueueClaimByIdOptions): QueueMessage<TPayload> | null
  extendLease(id: string, leaseMs: number, options?: { claimedBy?: string }): boolean
  ack<TPayload = unknown>(id: string, options?: { claimedBy?: string }): QueueMessage<TPayload> | null
  nack<TPayload = unknown>(id: string, options?: QueueCoreNackOptions): QueueMessage<TPayload> | null
  releaseClaim<TPayload = unknown>(
    id: string,
    options?: QueueReleaseSingleClaimOptions<TPayload>,
  ): QueueMessage<TPayload> | null
  updateQueuedMessage<TPayload = unknown>(
    queue: string,
    id: string,
    updater: (current: QueueMessage<TPayload>) => QueueQueuedMessagePatch<TPayload> | null,
  ): QueueMessage<TPayload> | null
  cancel(queue: string, id: string): boolean
  purge(queue: string, state?: QueueMessageState | readonly QueueMessageState[]): number
  purgePartition<TPayload = unknown>(
    queue: string,
    partitionKey: string,
    state?: QueueMessageState | readonly QueueMessageState[],
  ): QueueMessage<TPayload>[]
  countByPartition(queue: string, state?: QueueMessageState | readonly QueueMessageState[]): Map<string, number>
  reclaimExpired(queue?: string): QueueRecoveryResult
  recoverOnStartup(queue?: string): QueueRecoveryResult
  releaseClaims(options?: QueueReleaseClaimsOptions): QueueMessage[]
  getNextWakeAt(queue: string): number | null
  stats(queue: string): QueueStats
  peek<TPayload = unknown>(queue: string, options?: QueuePeekOptions): QueueMessage<TPayload>[]
  listQueues(): string[]
  getMessage<TPayload = unknown>(id: string): QueueMessage<TPayload> | null
  pruneRetention(options?: QueueRetentionOptions): QueuePruneResult
  subscribe(listener: QueueChangeListener): () => void
}

/**
 * Create the SQLite-backed durable queue core operating on `opengit.sqlite`.
 */
export function createQueueCore(options: CreateQueueCoreOptions): QueueCore {
  const { db } = options
  const now = options.now ?? Date.now
  const defaultRetryPolicy = options.retryPolicy ?? {}
  const defaultMaxAttempts = Math.max(1, Math.floor(options.defaultMaxAttempts ?? DEFAULT_QUEUE_MAX_ATTEMPTS))
  const defaultLeaseMs = Math.max(1, Math.floor(options.defaultLeaseMs ?? DEFAULT_QUEUE_LEASE_MS))
  const cfg = options.tableConfig ?? QUEUE_MESSAGES_TABLE_CONFIG
  validateTableConfig(cfg)

  const T = cfg.table
  const C = cfg.columns
  const S = cfg.states

  let claimSeq = 0
  const listeners = new Set<QueueChangeListener>()
  if (options.onMessageChange) listeners.add(options.onMessageChange)

  function nullableString(value: unknown): string | null {
    return typeof value === 'string' ? value : null
  }

  function rowToMessage<TPayload = unknown>(row: Record<string, unknown>): QueueMessage<TPayload> {
    const rawState = row[C.state]
    const state: QueueMessageState = isQueueMessageState(rawState) ? rawState : S.queued
    return {
      id: String(row[C.id]),
      queue: String(row[C.queue]),
      partitionKey: nullableString(row[C.partitionKey]),
      payload: parsePayload(row[C.payload]) as TPayload,
      dedupeKey: nullableString(row[C.dedupeKey]),
      mutexKey: nullableString(row[C.mutexKey]),
      priority: Number(row[C.priority] ?? 0),
      availableAt: Number(row[C.availableAt]),
      state,
      attempts: Number(row[C.attempts] ?? 0),
      maxAttempts: Number(row[C.maxAttempts] ?? defaultMaxAttempts),
      leaseUntil: row[C.leaseUntil] === null || row[C.leaseUntil] === undefined ? null : Number(row[C.leaseUntil]),
      claimedBy: nullableString(row[C.claimedBy]),
      lastError: nullableString(row[C.lastError]),
      createdAt: Number(row[C.createdAt]),
      updatedAt: Number(row[C.updatedAt]),
      ackedAt: row[C.ackedAt] === null || row[C.ackedAt] === undefined ? null : Number(row[C.ackedAt]),
    }
  }

  function makeEvent(
    type: QueueMessageEventType,
    msg: QueueMessage,
    previousState: QueueMessageState | null,
    at: number,
  ): QueueMessageChangeEvent {
    return {
      type,
      queue: msg.queue,
      id: msg.id,
      state: msg.state,
      previousState,
      partitionKey: msg.partitionKey,
      dedupeKey: msg.dedupeKey,
      mutexKey: msg.mutexKey,
      priority: msg.priority,
      attempts: msg.attempts,
      maxAttempts: msg.maxAttempts,
      availableAt: msg.availableAt,
      leaseUntil: msg.leaseUntil,
      claimedBy: msg.claimedBy,
      lastError: msg.lastError,
      at,
    }
  }

  function emitEvents(events: readonly QueueMessageChangeEvent[]): void {
    if (events.length === 0 || listeners.size === 0) return
    const snapshot = [...listeners]
    for (const event of events) {
      for (const listener of snapshot) {
        try {
          listener(event)
        } catch (error) {
          log.warn('queue change listener threw', { type: event.type, queue: event.queue, id: event.id, error })
        }
      }
    }
  }

  const stmtFindActiveDedupe = db.prepare(`
    SELECT * FROM ${T}
    WHERE ${C.queue} = ? AND ${C.dedupeKey} = ? AND ${C.state} IN (?, ?)
    LIMIT 1
  `)

  const stmtInsertMessage = db.prepare(`
    INSERT INTO ${T} (
      ${C.id}, ${C.queue}, ${C.partitionKey}, ${C.payload}, ${C.dedupeKey}, ${C.mutexKey},
      ${C.priority}, ${C.availableAt}, ${C.state}, ${C.attempts}, ${C.maxAttempts},
      ${C.leaseUntil}, ${C.claimedBy}, ${C.lastError}, ${C.createdAt}, ${C.updatedAt}, ${C.ackedAt}
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL, NULL, ?, ?, NULL)
  `)

  const stmtSelectById = db.prepare(`SELECT * FROM ${T} WHERE ${C.id} = ? LIMIT 1`)

  const stmtSelectExpiredForQueue = db.prepare(`
    SELECT * FROM ${T}
    WHERE ${C.queue} = ? AND ${C.state} = ? AND ${C.leaseUntil} IS NOT NULL AND ${C.leaseUntil} <= ?
    ORDER BY ${C.id} ASC
  `)

  const stmtSelectExpiredAll = db.prepare(`
    SELECT * FROM ${T}
    WHERE ${C.state} = ? AND ${C.leaseUntil} IS NOT NULL AND ${C.leaseUntil} <= ?
    ORDER BY ${C.id} ASC
  `)

  const stmtSelectClaimedForQueue = db.prepare(`
    SELECT * FROM ${T}
    WHERE ${C.queue} = ? AND ${C.state} = ?
    ORDER BY ${C.id} ASC
  `)

  const stmtSelectClaimedAll = db.prepare(`
    SELECT * FROM ${T}
    WHERE ${C.state} = ?
    ORDER BY ${C.id} ASC
  `)

  const stmtRequeueClaimed = db.prepare(`
    UPDATE ${T}
    SET ${C.state} = ?,
        ${C.availableAt} = CASE WHEN ${C.availableAt} < ? THEN ${C.availableAt} ELSE ? END,
        ${C.leaseUntil} = NULL,
        ${C.claimedBy} = NULL,
        ${C.updatedAt} = ?
    WHERE ${C.id} = ? AND ${C.state} = ?
  `)

  const stmtDeadLetterClaimed = db.prepare(`
    UPDATE ${T}
    SET ${C.state} = ?,
        ${C.leaseUntil} = NULL,
        ${C.claimedBy} = NULL,
        ${C.lastError} = COALESCE(${C.lastError}, ?),
        ${C.updatedAt} = ?
    WHERE ${C.id} = ? AND ${C.state} = ?
  `)

  const stmtSelectNextClaimable = db.prepare(`
    SELECT m.*
    FROM ${T} m
    WHERE m.${C.queue} = ?
      AND m.${C.state} = ?
      AND m.${C.availableAt} <= ?
      AND (
        m.${C.mutexKey} IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM ${T} c
          WHERE c.${C.queue} = m.${C.queue}
            AND c.${C.mutexKey} = m.${C.mutexKey}
            AND c.${C.state} = ?
        )
      )
      AND (
        m.${C.partitionKey} IS NULL
        OR (
          NOT EXISTS (
            SELECT 1 FROM ${T} pc
            WHERE pc.${C.queue} = m.${C.queue}
              AND pc.${C.partitionKey} = m.${C.partitionKey}
              AND pc.${C.state} = ?
          )
          AND NOT EXISTS (
            SELECT 1 FROM ${T} pe
            WHERE pe.${C.queue} = m.${C.queue}
              AND pe.${C.partitionKey} = m.${C.partitionKey}
              AND pe.${C.state} = ?
              AND pe.${C.availableAt} <= ?
              AND (
                pe.${C.availableAt} < m.${C.availableAt}
                OR (pe.${C.availableAt} = m.${C.availableAt} AND pe.${C.id} < m.${C.id})
              )
          )
        )
      )
    ORDER BY m.${C.priority} DESC, m.${C.availableAt} ASC, m.${C.id} ASC
    LIMIT 1
  `)

  const stmtMarkClaimed = db.prepare(`
    UPDATE ${T}
    SET ${C.state} = ?,
        ${C.attempts} = ${C.attempts} + 1,
        ${C.leaseUntil} = ?,
        ${C.claimedBy} = ?,
        ${C.updatedAt} = ?
    WHERE ${C.id} = ? AND ${C.state} = ?
  `)

  const stmtExtendLeaseAny = db.prepare(`
    UPDATE ${T}
    SET ${C.leaseUntil} = ?, ${C.updatedAt} = ?
    WHERE ${C.id} = ? AND ${C.state} = ?
  `)

  const stmtExtendLeaseOwned = db.prepare(`
    UPDATE ${T}
    SET ${C.leaseUntil} = ?, ${C.updatedAt} = ?
    WHERE ${C.id} = ? AND ${C.state} = ? AND ${C.claimedBy} = ?
  `)

  const stmtAckAny = db.prepare(`
    UPDATE ${T}
    SET ${C.state} = ?, ${C.leaseUntil} = NULL, ${C.claimedBy} = NULL, ${C.ackedAt} = ?, ${C.updatedAt} = ?
    WHERE ${C.id} = ? AND ${C.state} = ?
  `)

  const stmtAckOwned = db.prepare(`
    UPDATE ${T}
    SET ${C.state} = ?, ${C.leaseUntil} = NULL, ${C.claimedBy} = NULL, ${C.ackedAt} = ?, ${C.updatedAt} = ?
    WHERE ${C.id} = ? AND ${C.state} = ? AND ${C.claimedBy} = ?
  `)

  const stmtNackRequeue = db.prepare(`
    UPDATE ${T}
    SET ${C.state} = ?,
        ${C.availableAt} = ?,
        ${C.leaseUntil} = NULL,
        ${C.claimedBy} = NULL,
        ${C.lastError} = ?,
        ${C.updatedAt} = ?
    WHERE ${C.id} = ? AND ${C.state} = ?
  `)

  const stmtNackDead = db.prepare(`
    UPDATE ${T}
    SET ${C.state} = ?,
        ${C.leaseUntil} = NULL,
        ${C.claimedBy} = NULL,
        ${C.lastError} = ?,
        ${C.updatedAt} = ?
    WHERE ${C.id} = ? AND ${C.state} = ?
  `)

  const stmtSelectQueuedForCancel = db.prepare(`
    SELECT * FROM ${T} WHERE ${C.queue} = ? AND ${C.id} = ? AND ${C.state} = ? LIMIT 1
  `)

  const stmtDeleteQueuedById = db.prepare(`
    DELETE FROM ${T} WHERE ${C.queue} = ? AND ${C.id} = ? AND ${C.state} = ?
  `)

  const stmtNextFutureAvailable = db.prepare(`
    SELECT MIN(${C.availableAt}) AS next_at
    FROM ${T}
    WHERE ${C.queue} = ? AND ${C.state} = ? AND ${C.availableAt} > ?
  `)

  const stmtNextLeaseExpiry = db.prepare(`
    SELECT MIN(${C.leaseUntil}) AS next_at
    FROM ${T}
    WHERE ${C.queue} = ? AND ${C.state} = ? AND ${C.leaseUntil} IS NOT NULL
  `)

  const stmtStats = db.prepare(`
    SELECT
      SUM(CASE WHEN ${C.state} = ? THEN 1 ELSE 0 END) AS queued,
      SUM(CASE WHEN ${C.state} = ? AND ${C.availableAt} <= ? THEN 1 ELSE 0 END) AS ready,
      SUM(CASE WHEN ${C.state} = ? AND ${C.availableAt} > ? THEN 1 ELSE 0 END) AS delayed,
      SUM(CASE WHEN ${C.state} = ? THEN 1 ELSE 0 END) AS claimed,
      SUM(CASE WHEN ${C.state} = ? THEN 1 ELSE 0 END) AS acked,
      SUM(CASE WHEN ${C.state} = ? THEN 1 ELSE 0 END) AS dead,
      MIN(CASE WHEN ${C.state} = ? THEN ${C.createdAt} END) AS oldest_queued_at,
      MIN(CASE WHEN ${C.state} = ? THEN ${C.availableAt} END) AS next_available_at
    FROM ${T}
    WHERE ${C.queue} = ?
  `)

  const stmtListQueues = db.prepare(`SELECT DISTINCT ${C.queue} AS queue FROM ${T} ORDER BY ${C.queue} ASC`)

  function recoverRowsInTx(
    rows: readonly Record<string, unknown>[],
    at: number,
    requeueEventType: 'reclaimed' | 'recovered',
    deadReason: string,
    events: QueueMessageChangeEvent[],
  ): QueueRecoveryResult {
    const recoveredMessages: QueueMessage[] = []
    const deadMessages: QueueMessage[] = []

    for (const row of rows) {
      const current = rowToMessage(row)
      if (current.attempts >= current.maxAttempts) {
        const res = stmtDeadLetterClaimed.run(S.dead, deadReason, at, current.id, S.claimed)
        if (Number(res.changes) > 0) {
          const updatedRow = stmtSelectById.get(current.id)
          if (updatedRow) {
            const updated = rowToMessage(updatedRow)
            deadMessages.push(updated)
            events.push(makeEvent('dead', updated, S.claimed, at))
          }
        }
      } else {
        const res = stmtRequeueClaimed.run(S.queued, at, at, at, current.id, S.claimed)
        if (Number(res.changes) > 0) {
          const updatedRow = stmtSelectById.get(current.id)
          if (updatedRow) {
            const updated = rowToMessage(updatedRow)
            recoveredMessages.push(updated)
            events.push(makeEvent(requeueEventType, updated, S.claimed, at))
          }
        }
      }
    }

    return {
      recovered: recoveredMessages.length,
      dead: deadMessages.length,
      recoveredMessages,
      deadMessages,
    }
  }

  return {
    enqueue<TPayload = unknown>(input: QueueEnqueueInput<TPayload>): QueueEnqueueResult<TPayload> {
      const queue = normalizeQueueName(input.queue)
      const payloadJson = serializePayload(input.payload)
      const partitionKey = normalizeOptionalKey(input.partitionKey)
      const dedupeKey = normalizeOptionalKey(input.dedupeKey)
      const mutexKey = normalizeOptionalKey(input.mutexKey)
      const priority =
        input.priority !== undefined && Number.isFinite(input.priority) ? Math.trunc(input.priority) : 0
      const maxAttempts =
        input.maxAttempts !== undefined && Number.isFinite(input.maxAttempts) && input.maxAttempts >= 1
          ? Math.floor(input.maxAttempts)
          : defaultMaxAttempts

      const at = now()
      let availableAt: number
      if (input.availableAt !== undefined && Number.isFinite(input.availableAt)) {
        availableAt = Math.floor(input.availableAt)
      } else if (input.delayMs !== undefined && Number.isFinite(input.delayMs)) {
        availableAt = at + Math.max(0, Math.floor(input.delayMs))
      } else {
        availableAt = at
      }

      const events: QueueMessageChangeEvent[] = []
      const result = withTransaction(
        db,
        (): QueueEnqueueResult<TPayload> => {
          if (dedupeKey !== null) {
            const existingRow = stmtFindActiveDedupe.get(queue, dedupeKey, S.queued, S.claimed)
            if (existingRow) {
              const existing = rowToMessage<TPayload>(existingRow)
              events.push(makeEvent('deduped', existing, existing.state, at))
              return { id: existing.id, deduped: true, message: existing }
            }
          }

          const id = generateUuidV7(at)
          stmtInsertMessage.run(
            id,
            queue,
            partitionKey,
            payloadJson,
            dedupeKey,
            mutexKey,
            priority,
            availableAt,
            S.queued,
            maxAttempts,
            at,
            at,
          )
          const inserted = rowToMessage<TPayload>(stmtSelectById.get(id)!)
          events.push(makeEvent('enqueued', inserted, null, at))
          return { id, deduped: false, message: inserted }
        },
        'IMMEDIATE',
      )

      emitEvents(events)
      return result
    },

    claim<TPayload = unknown>(claimOptions: QueueClaimOptions): QueueMessage<TPayload>[] {
      const queue = normalizeQueueName(claimOptions.queue)
      const limit =
        claimOptions.limit !== undefined && Number.isFinite(claimOptions.limit) && claimOptions.limit >= 1
          ? Math.floor(claimOptions.limit)
          : 1
      const leaseMs =
        claimOptions.leaseMs !== undefined && Number.isFinite(claimOptions.leaseMs) && claimOptions.leaseMs >= 1
          ? Math.floor(claimOptions.leaseMs)
          : defaultLeaseMs
      const workerPrefix = claimOptions.workerId?.trim() || 'worker'
      const at = now()

      const events: QueueMessageChangeEvent[] = []
      const claimed = withTransaction(
        db,
        (): QueueMessage<TPayload>[] => {
          // 1. Reclaim any expired leases in this queue first (or dead-letter if attempts exhausted).
          const expiredRows = stmtSelectExpiredForQueue.all(queue, S.claimed, at)
          if (expiredRows.length > 0) {
            recoverRowsInTx(expiredRows, at, 'reclaimed', 'Lease expired after maximum attempts', events)
          }

          // 2. Claim up to `limit` eligible messages respecting priority, partition FIFO, and mutex exclusion.
          const excluded =
            claimOptions.excludePartitions && claimOptions.excludePartitions.length > 0
              ? [...new Set(claimOptions.excludePartitions.map((k) => k.trim()).filter(Boolean))]
              : []
          const selectExcludedStmt =
            excluded.length > 0
              ? db.prepare(`
                SELECT m.*
                FROM ${T} m
                WHERE m.${C.queue} = ?
                  AND m.${C.state} = ?
                  AND m.${C.availableAt} <= ?
                  AND (m.${C.partitionKey} IS NULL OR m.${C.partitionKey} NOT IN (${excluded.map(() => '?').join(', ')}))
                  AND (
                    m.${C.mutexKey} IS NULL
                    OR NOT EXISTS (
                      SELECT 1 FROM ${T} c
                      WHERE c.${C.queue} = m.${C.queue}
                        AND c.${C.mutexKey} = m.${C.mutexKey}
                        AND c.${C.state} = ?
                    )
                  )
                  AND (
                    m.${C.partitionKey} IS NULL
                    OR (
                      NOT EXISTS (
                        SELECT 1 FROM ${T} pc
                        WHERE pc.${C.queue} = m.${C.queue}
                          AND pc.${C.partitionKey} = m.${C.partitionKey}
                          AND pc.${C.state} = ?
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM ${T} pe
                        WHERE pe.${C.queue} = m.${C.queue}
                          AND pe.${C.partitionKey} = m.${C.partitionKey}
                          AND pe.${C.state} = ?
                          AND pe.${C.availableAt} <= ?
                          AND (
                            pe.${C.availableAt} < m.${C.availableAt}
                            OR (pe.${C.availableAt} = m.${C.availableAt} AND pe.${C.id} < m.${C.id})
                          )
                      )
                    )
                  )
                ORDER BY m.${C.priority} DESC, m.${C.availableAt} ASC, m.${C.id} ASC
                LIMIT 1
              `)
              : null

          const batch: QueueMessage<TPayload>[] = []
          for (let i = 0; i < limit; i++) {
            const candidate = selectExcludedStmt
              ? selectExcludedStmt.get(queue, S.queued, at, ...excluded, S.claimed, S.claimed, S.queued, at)
              : stmtSelectNextClaimable.get(queue, S.queued, at, S.claimed, S.claimed, S.queued, at)
            if (!candidate) break

            const candidateId = String(candidate[C.id])
            claimSeq += 1
            const claimToken = `${workerPrefix}:${claimSeq}`
            const leaseUntil = at + leaseMs
            const res = stmtMarkClaimed.run(S.claimed, leaseUntil, claimToken, at, candidateId, S.queued)
            if (Number(res.changes) === 0) continue

            const updatedRow = stmtSelectById.get(candidateId)
            if (!updatedRow) continue
            const msg = rowToMessage<TPayload>(updatedRow)
            batch.push(msg)
            events.push(makeEvent('claimed', msg, S.queued, at))
          }
          return batch
        },
        'IMMEDIATE',
      )

      emitEvents(events)
      return claimed
    },

    claimById<TPayload = unknown>(
      queue: string,
      id: string,
      claimByIdOptions: QueueClaimByIdOptions = {},
    ): QueueMessage<TPayload> | null {
      const safeQueue = normalizeQueueName(queue)
      const leaseMs =
        claimByIdOptions.leaseMs !== undefined && Number.isFinite(claimByIdOptions.leaseMs) && claimByIdOptions.leaseMs >= 1
          ? Math.floor(claimByIdOptions.leaseMs)
          : defaultLeaseMs
      const workerPrefix = claimByIdOptions.workerId?.trim() || 'worker'
      const at = now()
      const events: QueueMessageChangeEvent[] = []

      const claimed = withTransaction(
        db,
        (): QueueMessage<TPayload> | null => {
          const existing = stmtSelectQueuedForCancel.get(safeQueue, id, S.queued)
          if (!existing) return null
          claimSeq += 1
          const claimToken = `${workerPrefix}:${claimSeq}`
          const leaseUntil = at + leaseMs
          const res = stmtMarkClaimed.run(S.claimed, leaseUntil, claimToken, at, id, S.queued)
          if (Number(res.changes) === 0) return null
          const updatedRow = stmtSelectById.get(id)
          if (!updatedRow) return null
          const msg = rowToMessage<TPayload>(updatedRow)
          events.push(makeEvent('claimed', msg, S.queued, at))
          return msg
        },
        'IMMEDIATE',
      )

      emitEvents(events)
      return claimed
    },

    extendLease(id: string, leaseMs: number, extendOptions: { claimedBy?: string } = {}): boolean {
      const safeLeaseMs = Number.isFinite(leaseMs) && leaseMs >= 1 ? Math.floor(leaseMs) : defaultLeaseMs
      const at = now()
      const nextLeaseUntil = at + safeLeaseMs
      const events: QueueMessageChangeEvent[] = []

      const updated = withTransaction(
        db,
        () => {
          const res =
            extendOptions.claimedBy !== undefined
              ? stmtExtendLeaseOwned.run(nextLeaseUntil, at, id, S.claimed, extendOptions.claimedBy)
              : stmtExtendLeaseAny.run(nextLeaseUntil, at, id, S.claimed)
          if (Number(res.changes) === 0) return false
          const row = stmtSelectById.get(id)
          if (row) {
            events.push(makeEvent('lease_extended', rowToMessage(row), S.claimed, at))
          }
          return true
        },
        'IMMEDIATE',
      )

      emitEvents(events)
      return updated
    },

    ack<TPayload = unknown>(id: string, ackOptions: { claimedBy?: string } = {}): QueueMessage<TPayload> | null {
      const at = now()
      const events: QueueMessageChangeEvent[] = []

      const message = withTransaction(
        db,
        (): QueueMessage<TPayload> | null => {
          const res =
            ackOptions.claimedBy !== undefined
              ? stmtAckOwned.run(S.acked, at, at, id, S.claimed, ackOptions.claimedBy)
              : stmtAckAny.run(S.acked, at, at, id, S.claimed)
          if (Number(res.changes) === 0) return null
          const row = stmtSelectById.get(id)
          if (!row) return null
          const msg = rowToMessage<TPayload>(row)
          events.push(makeEvent('acked', msg, S.claimed, at))
          return msg
        },
        'IMMEDIATE',
      )

      emitEvents(events)
      return message
    },

    nack<TPayload = unknown>(id: string, nackOptions: QueueCoreNackOptions = {}): QueueMessage<TPayload> | null {
      const at = now()
      const events: QueueMessageChangeEvent[] = []

      const message = withTransaction(
        db,
        (): QueueMessage<TPayload> | null => {
          const row = stmtSelectById.get(id)
          if (!row) return null
          const current = rowToMessage<TPayload>(row)
          if (current.state !== S.claimed) return null
          if (nackOptions.claimedBy !== undefined && current.claimedBy !== nackOptions.claimedBy) {
            return null
          }

          const lastError = nackOptions.error !== undefined ? formatQueueError(nackOptions.error) : current.lastError
          const exhausted = nackOptions.dead === true || current.attempts >= current.maxAttempts

          if (exhausted) {
            const res = stmtNackDead.run(S.dead, lastError, at, id, S.claimed)
            if (Number(res.changes) === 0) return null
            const updatedRow = stmtSelectById.get(id)
            if (!updatedRow) return null
            const updated = rowToMessage<TPayload>(updatedRow)
            events.push(makeEvent('dead', updated, S.claimed, at))
            return updated
          }

          const delayMs =
            nackOptions.delayMs !== undefined && Number.isFinite(nackOptions.delayMs)
              ? Math.max(0, Math.floor(nackOptions.delayMs))
              : computeBackoffDelayMs(current.attempts, { ...defaultRetryPolicy, ...nackOptions.retryPolicy })
          const nextAvailableAt = at + delayMs
          const res = stmtNackRequeue.run(S.queued, nextAvailableAt, lastError, at, id, S.claimed)
          if (Number(res.changes) === 0) return null
          const updatedRow = stmtSelectById.get(id)
          if (!updatedRow) return null
          const updated = rowToMessage<TPayload>(updatedRow)
          events.push(makeEvent('requeued', updated, S.claimed, at))
          return updated
        },
        'IMMEDIATE',
      )

      emitEvents(events)
      return message
    },

    releaseClaim<TPayload = unknown>(
      id: string,
      releaseOptions: QueueReleaseSingleClaimOptions<TPayload> = {},
    ): QueueMessage<TPayload> | null {
      const at = now()
      const events: QueueMessageChangeEvent[] = []

      const released = withTransaction(
        db,
        (): QueueMessage<TPayload> | null => {
          const row = stmtSelectById.get(id)
          if (!row) return null
          const current = rowToMessage<TPayload>(row)
          if (current.state !== S.claimed) return null
          if (releaseOptions.claimedBy !== undefined && current.claimedBy !== releaseOptions.claimedBy) {
            return null
          }

          const nextAttempts = releaseOptions.decrementAttempt
            ? Math.max(0, current.attempts - 1)
            : current.attempts
          const nextAvailableAt =
            releaseOptions.availableAt !== undefined && Number.isFinite(releaseOptions.availableAt)
              ? Math.floor(releaseOptions.availableAt)
              : current.availableAt
          const nextPayloadJson =
            'payload' in releaseOptions && releaseOptions.payload !== undefined
              ? serializePayload(releaseOptions.payload)
              : String(row[C.payload])

          const res = db
            .prepare(`
              UPDATE ${T}
              SET ${C.state} = ?,
                  ${C.attempts} = ?,
                  ${C.availableAt} = ?,
                  ${C.payload} = ?,
                  ${C.leaseUntil} = NULL,
                  ${C.claimedBy} = NULL,
                  ${C.updatedAt} = ?
              WHERE ${C.id} = ? AND ${C.state} = ?
            `)
            .run(S.queued, nextAttempts, nextAvailableAt, nextPayloadJson, at, id, S.claimed)
          if (Number(res.changes) === 0) return null
          const updatedRow = stmtSelectById.get(id)
          if (!updatedRow) return null
          const msg = rowToMessage<TPayload>(updatedRow)
          events.push(makeEvent('released', msg, S.claimed, at))
          return msg
        },
        'IMMEDIATE',
      )

      emitEvents(events)
      return released
    },

    updateQueuedMessage<TPayload = unknown>(
      queue: string,
      id: string,
      updater: (current: QueueMessage<TPayload>) => QueueQueuedMessagePatch<TPayload> | null,
    ): QueueMessage<TPayload> | null {
      const safeQueue = normalizeQueueName(queue)
      const at = now()

      return withTransaction(
        db,
        (): QueueMessage<TPayload> | null => {
          const row = stmtSelectQueuedForCancel.get(safeQueue, id, S.queued)
          if (!row) return null
          const current = rowToMessage<TPayload>(row)
          const patch = updater(current)
          if (!patch) return null

          const nextPayloadJson =
            'payload' in patch && patch.payload !== undefined
              ? serializePayload(patch.payload)
              : String(row[C.payload])
          const nextPriority =
            patch.priority !== undefined && Number.isFinite(patch.priority)
              ? Math.trunc(patch.priority)
              : current.priority
          const nextAvailableAt =
            patch.availableAt !== undefined && Number.isFinite(patch.availableAt)
              ? Math.floor(patch.availableAt)
              : current.availableAt

          const res = db
            .prepare(`
              UPDATE ${T}
              SET ${C.payload} = ?,
                  ${C.priority} = ?,
                  ${C.availableAt} = ?,
                  ${C.updatedAt} = ?
              WHERE ${C.queue} = ? AND ${C.id} = ? AND ${C.state} = ?
            `)
            .run(nextPayloadJson, nextPriority, nextAvailableAt, at, safeQueue, id, S.queued)
          if (Number(res.changes) === 0) return null
          const updatedRow = stmtSelectById.get(id)
          return updatedRow ? rowToMessage<TPayload>(updatedRow) : null
        },
        'IMMEDIATE',
      )
    },

    cancel(queue: string, id: string): boolean {
      const safeQueue = normalizeQueueName(queue)
      const at = now()
      const events: QueueMessageChangeEvent[] = []

      const cancelled = withTransaction(
        db,
        () => {
          const existing = stmtSelectQueuedForCancel.get(safeQueue, id, S.queued)
          if (!existing) return false
          const snapshot = rowToMessage(existing)
          const res = stmtDeleteQueuedById.run(safeQueue, id, S.queued)
          if (Number(res.changes) === 0) return false
          events.push(makeEvent('cancelled', snapshot, S.queued, at))
          return true
        },
        'IMMEDIATE',
      )

      emitEvents(events)
      return cancelled
    },

    purge(queue: string, state?: QueueMessageState | readonly QueueMessageState[]): number {
      const safeQueue = normalizeQueueName(queue)
      return withTransaction(
        db,
        () => {
          if (state === undefined) {
            const res = db.prepare(`DELETE FROM ${T} WHERE ${C.queue} = ?`).run(safeQueue)
            return Number(res.changes)
          }
          const states = (Array.isArray(state) ? state : [state]).filter(isQueueMessageState)
          if (states.length === 0) return 0
          const placeholders = states.map(() => '?').join(', ')
          const res = db
            .prepare(`DELETE FROM ${T} WHERE ${C.queue} = ? AND ${C.state} IN (${placeholders})`)
            .run(safeQueue, ...states)
          return Number(res.changes)
        },
        'IMMEDIATE',
      )
    },

    purgePartition<TPayload = unknown>(
      queue: string,
      partitionKey: string,
      state?: QueueMessageState | readonly QueueMessageState[],
    ): QueueMessage<TPayload>[] {
      const safeQueue = normalizeQueueName(queue)
      const safePartition = normalizeOptionalKey(partitionKey)
      if (!safePartition) return []
      const at = now()
      const events: QueueMessageChangeEvent[] = []

      const deleted = withTransaction(
        db,
        (): QueueMessage<TPayload>[] => {
          let rows: Record<string, unknown>[]
          if (state === undefined) {
            rows = db
              .prepare(`SELECT * FROM ${T} WHERE ${C.queue} = ? AND ${C.partitionKey} = ? ORDER BY ${C.availableAt} ASC, ${C.id} ASC`)
              .all(safeQueue, safePartition)
            if (rows.length === 0) return []
            db.prepare(`DELETE FROM ${T} WHERE ${C.queue} = ? AND ${C.partitionKey} = ?`).run(safeQueue, safePartition)
          } else {
            const states = (Array.isArray(state) ? state : [state]).filter(isQueueMessageState)
            if (states.length === 0) return []
            const placeholders = states.map(() => '?').join(', ')
            rows = db
              .prepare(
                `SELECT * FROM ${T} WHERE ${C.queue} = ? AND ${C.partitionKey} = ? AND ${C.state} IN (${placeholders}) ORDER BY ${C.availableAt} ASC, ${C.id} ASC`,
              )
              .all(safeQueue, safePartition, ...states)
            if (rows.length === 0) return []
            db.prepare(
              `DELETE FROM ${T} WHERE ${C.queue} = ? AND ${C.partitionKey} = ? AND ${C.state} IN (${placeholders})`,
            ).run(safeQueue, safePartition, ...states)
          }

          const out = rows.map((row) => rowToMessage<TPayload>(row))
          for (const msg of out) {
            if (msg.state === S.queued) {
              events.push(makeEvent('cancelled', msg, S.queued, at))
            }
          }
          return out
        },
        'IMMEDIATE',
      )

      emitEvents(events)
      return deleted
    },

    countByPartition(
      queue: string,
      state?: QueueMessageState | readonly QueueMessageState[],
    ): Map<string, number> {
      const safeQueue = normalizeQueueName(queue)
      const counts = new Map<string, number>()
      let rows: Record<string, unknown>[]
      if (state === undefined) {
        rows = db
          .prepare(`
            SELECT ${C.partitionKey} AS partition_key, COUNT(*) AS cnt
            FROM ${T}
            WHERE ${C.queue} = ? AND ${C.partitionKey} IS NOT NULL
            GROUP BY ${C.partitionKey}
          `)
          .all(safeQueue)
      } else {
        const states = (Array.isArray(state) ? state : [state]).filter(isQueueMessageState)
        if (states.length === 0) return counts
        const placeholders = states.map(() => '?').join(', ')
        rows = db
          .prepare(`
            SELECT ${C.partitionKey} AS partition_key, COUNT(*) AS cnt
            FROM ${T}
            WHERE ${C.queue} = ? AND ${C.partitionKey} IS NOT NULL AND ${C.state} IN (${placeholders})
            GROUP BY ${C.partitionKey}
          `)
          .all(safeQueue, ...states)
      }
      for (const row of rows) {
        const key = nullableString(row.partition_key)
        if (key) counts.set(key, Number(row.cnt ?? 0))
      }
      return counts
    },

    reclaimExpired(queue?: string): QueueRecoveryResult {
      const safeQueue = queue !== undefined ? normalizeQueueName(queue) : undefined
      const at = now()
      const events: QueueMessageChangeEvent[] = []

      const result = withTransaction(
        db,
        () => {
          const rows =
            safeQueue !== undefined
              ? stmtSelectExpiredForQueue.all(safeQueue, S.claimed, at)
              : stmtSelectExpiredAll.all(S.claimed, at)
          return recoverRowsInTx(rows, at, 'reclaimed', 'Lease expired after maximum attempts', events)
        },
        'IMMEDIATE',
      )

      emitEvents(events)
      return result
    },

    recoverOnStartup(queue?: string): QueueRecoveryResult {
      const safeQueue = queue !== undefined ? normalizeQueueName(queue) : undefined
      const at = now()
      const events: QueueMessageChangeEvent[] = []

      const result = withTransaction(
        db,
        () => {
          const rows =
            safeQueue !== undefined
              ? stmtSelectClaimedForQueue.all(safeQueue, S.claimed)
              : stmtSelectClaimedAll.all(S.claimed)
          return recoverRowsInTx(rows, at, 'recovered', 'Exceeded max attempts after process restart', events)
        },
        'IMMEDIATE',
      )

      emitEvents(events)
      return result
    },

    releaseClaims(releaseOptions: QueueReleaseClaimsOptions = {}): QueueMessage[] {
      const at = now()
      const events: QueueMessageChangeEvent[] = []

      const released = withTransaction(
        db,
        (): QueueMessage[] => {
          const conditions: string[] = [`${C.state} = ?`]
          const params: unknown[] = [S.claimed]

          if (releaseOptions.queue !== undefined) {
            conditions.push(`${C.queue} = ?`)
            params.push(normalizeQueueName(releaseOptions.queue))
          }
          if (releaseOptions.claimedBy !== undefined) {
            if (releaseOptions.claimedBy.length === 0) return []
            const placeholders = releaseOptions.claimedBy.map(() => '?').join(', ')
            conditions.push(`${C.claimedBy} IN (${placeholders})`)
            params.push(...releaseOptions.claimedBy)
          }
          if (releaseOptions.claimedByPrefix !== undefined) {
            conditions.push(`SUBSTR(${C.claimedBy}, 1, LENGTH(?)) = ?`)
            params.push(releaseOptions.claimedByPrefix, releaseOptions.claimedByPrefix)
          }

          const rows = db
            .prepare(`SELECT * FROM ${T} WHERE ${conditions.join(' AND ')} ORDER BY ${C.id} ASC`)
            .all(...params)

          const out: QueueMessage[] = []
          for (const row of rows) {
            const id = String(row[C.id])
            const res = stmtRequeueClaimed.run(S.queued, at, at, at, id, S.claimed)
            if (Number(res.changes) === 0) continue
            const updatedRow = stmtSelectById.get(id)
            if (!updatedRow) continue
            const msg = rowToMessage(updatedRow)
            out.push(msg)
            events.push(makeEvent('released', msg, S.claimed, at))
          }
          return out
        },
        'IMMEDIATE',
      )

      emitEvents(events)
      return released
    },

    getNextWakeAt(queue: string): number | null {
      const safeQueue = normalizeQueueName(queue)
      const at = now()
      const futureRow = stmtNextFutureAvailable.get(safeQueue, S.queued, at)
      const leaseRow = stmtNextLeaseExpiry.get(safeQueue, S.claimed)
      const futureAt =
        futureRow?.next_at !== null && futureRow?.next_at !== undefined ? Number(futureRow.next_at) : null
      const leaseAt = leaseRow?.next_at !== null && leaseRow?.next_at !== undefined ? Number(leaseRow.next_at) : null
      if (futureAt === null) return leaseAt
      if (leaseAt === null) return futureAt
      return Math.min(futureAt, leaseAt)
    },

    stats(queue: string): QueueStats {
      const safeQueue = normalizeQueueName(queue)
      const at = now()
      const row = stmtStats.get(
        S.queued,
        S.queued,
        at,
        S.queued,
        at,
        S.claimed,
        S.acked,
        S.dead,
        S.queued,
        S.queued,
        safeQueue,
      )
      return {
        queue: safeQueue,
        queued: Number(row?.queued ?? 0),
        ready: Number(row?.ready ?? 0),
        delayed: Number(row?.delayed ?? 0),
        claimed: Number(row?.claimed ?? 0),
        acked: Number(row?.acked ?? 0),
        dead: Number(row?.dead ?? 0),
        oldestQueuedAt:
          row?.oldest_queued_at !== null && row?.oldest_queued_at !== undefined ? Number(row.oldest_queued_at) : null,
        nextAvailableAt:
          row?.next_available_at !== null && row?.next_available_at !== undefined
            ? Number(row.next_available_at)
            : null,
      }
    },

    peek<TPayload = unknown>(queue: string, peekOptions: QueuePeekOptions = {}): QueueMessage<TPayload>[] {
      const safeQueue = normalizeQueueName(queue)
      const limit =
        peekOptions.limit !== undefined && Number.isFinite(peekOptions.limit) && peekOptions.limit >= 1
          ? Math.floor(peekOptions.limit)
          : 50
      const states =
        peekOptions.state !== undefined
          ? (Array.isArray(peekOptions.state) ? peekOptions.state : [peekOptions.state]).filter(isQueueMessageState)
          : null
      if (states !== null && states.length === 0) return []
      const partitionKey = normalizeOptionalKey(peekOptions.partitionKey)

      const whereClauses: string[] = [`${C.queue} = ?`]
      const params: unknown[] = [safeQueue]
      if (partitionKey !== null) {
        whereClauses.push(`${C.partitionKey} = ?`)
        params.push(partitionKey)
      }
      if (states !== null) {
        whereClauses.push(`${C.state} IN (${states.map(() => '?').join(', ')})`)
        params.push(...states)
      }
      params.push(limit)

      const orderBy =
        partitionKey !== null
          ? `
            CASE ${C.state}
              WHEN '${S.claimed}' THEN 0
              WHEN '${S.queued}' THEN 1
              ELSE 2
            END ASC,
            ${C.availableAt} ASC,
            ${C.id} ASC
          `
          : `
            CASE ${C.state}
              WHEN '${S.claimed}' THEN 0
              WHEN '${S.queued}' THEN 1
              ELSE 2
            END ASC,
            ${C.priority} DESC,
            ${C.availableAt} ASC,
            ${C.id} ASC
          `

      const rows = db
        .prepare(`
          SELECT * FROM ${T}
          WHERE ${whereClauses.join(' AND ')}
          ORDER BY ${orderBy}
          LIMIT ?
        `)
        .all(...params)
      return rows.map((row) => rowToMessage<TPayload>(row))
    },

    listQueues(): string[] {
      return stmtListQueues.all().map((row) => String(row.queue))
    },

    getMessage<TPayload = unknown>(id: string): QueueMessage<TPayload> | null {
      const row = stmtSelectById.get(id)
      return row ? rowToMessage<TPayload>(row) : null
    },

    pruneRetention(pruneOptions: QueueRetentionOptions = {}): QueuePruneResult {
      const maxAgeMs =
        pruneOptions.maxAgeMs !== undefined && Number.isFinite(pruneOptions.maxAgeMs) && pruneOptions.maxAgeMs >= 0
          ? Math.floor(pruneOptions.maxAgeMs)
          : DEFAULT_QUEUE_RETENTION_MAX_AGE_MS
      const maxPerQueue =
        pruneOptions.maxPerQueue !== undefined &&
        Number.isFinite(pruneOptions.maxPerQueue) &&
        pruneOptions.maxPerQueue >= 0
          ? Math.floor(pruneOptions.maxPerQueue)
          : DEFAULT_QUEUE_RETENTION_MAX_PER_QUEUE

      const cutoff = now() - maxAgeMs

      return withTransaction(
        db,
        () => {
          // 1. Prune terminal messages older than cutoff. Active (`queued`, `claimed`) are never touched.
          const ageRes = db
            .prepare(`
              DELETE FROM ${T}
              WHERE ${C.state} IN (?, ?)
                AND COALESCE(${C.ackedAt}, ${C.updatedAt}) < ?
            `)
            .run(S.acked, S.dead, cutoff)
          const deletedByAge = Number(ageRes.changes)

          // 2. Enforce per-queue terminal count cap, retaining the newest `maxPerQueue` terminal messages.
          const overCapQueues = db
            .prepare(`
              SELECT ${C.queue} AS queue
              FROM ${T}
              WHERE ${C.state} IN (?, ?)
              GROUP BY ${C.queue}
              HAVING COUNT(*) > ?
            `)
            .all(S.acked, S.dead, maxPerQueue)

          let deletedByCount = 0
          const stmtDeleteExcess = db.prepare(`
            DELETE FROM ${T}
            WHERE ${C.id} IN (
              SELECT ${C.id}
              FROM ${T}
              WHERE ${C.queue} = ? AND ${C.state} IN (?, ?)
              ORDER BY COALESCE(${C.ackedAt}, ${C.updatedAt}) DESC, ${C.id} DESC
              LIMIT -1 OFFSET ?
            )
          `)
          for (const row of overCapQueues) {
            const res = stmtDeleteExcess.run(String(row.queue), S.acked, S.dead, maxPerQueue)
            deletedByCount += Number(res.changes)
          }

          return {
            deletedByAge,
            deletedByCount,
            totalDeleted: deletedByAge + deletedByCount,
          }
        },
        'IMMEDIATE',
      )
    },

    subscribe(listener: QueueChangeListener): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
