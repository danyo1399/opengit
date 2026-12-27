/**
 * Durable named message queues service (`queue_messages` table in `opengit.sqlite`).
 *
 * Provides competing consumers with two-phase startup (`consume` before `start`),
 * auto-ack on return, automatic retry/backoff on throw, explicit `ctx.extendLease`
 * and `ctx.nack`, per-partition FIFO ordering, `dedupeKey` coalescing, `mutexKey`
 * exclusion, startup recovery, graceful shutdown claim release, retention pruning,
 * and state-change observability (`queue.message` events + activity error logging).
 */
import {
  DEFAULT_QUEUE_LEASE_MS,
  DEFAULT_QUEUE_MAX_ATTEMPTS,
  DEFAULT_QUEUE_RETENTION_MAX_AGE_MS,
  DEFAULT_QUEUE_RETENTION_MAX_PER_QUEUE,
  type QueueMessage,
  type QueueMessageChangeEvent,
  type QueueMessageState,
  type QueueNackOptions,
  type QueuePeekOptions,
  type QueuePushOptions,
  type QueuesApi,
  type QueueStats,
} from '../shared/queues'
import { recordActivityError } from './activity'
import type { SharedOpengitDb } from './db/opengitDb'
import type { SqliteDatabase } from './db/sqlite'
import { logger } from './log'
import {
  createLeaseHeartbeat,
  createQueueCore,
  createWorkerLoop,
  defaultQueueTimers,
  type QueueChangeListener,
  type QueueCore,
  type QueuePruneResult,
  type QueueQueuedMessagePatch,
  type QueueRecoveryResult,
  type QueueReleaseSingleClaimOptions,
  type QueueRetentionOptions,
  type QueueTimerHandle,
  type QueueTimers,
  type RetryPolicy,
  type WorkerLoop,
} from './queueCore'

const log = logger('queues')

/** Periodic retention pruning cadence while the service is running (1 hour). */
export const DEFAULT_QUEUE_RETENTION_INTERVAL_MS = 60 * 60 * 1000

/** Context passed to each message consumer handler. */
export interface QueueConsumeContext {
  /** Aborted when the consumer stops or the service shuts down. */
  readonly signal: AbortSignal
  /** Unique fencing token identifying this claimed delivery. */
  readonly claimedBy: string
  /** Extend the current message's lease by `leaseMs` (defaults to consumer `leaseMs`). */
  extendLease(leaseMs?: number): boolean
  /** Explicitly nack the message (requeue with delay/backoff, or dead-letter). Suppresses auto-ack. */
  nack(options?: QueueNackOptions): void
  /** Explicitly ack the message early. Subsequent handler return will not double-ack. */
  ack(): boolean
  /** Release the claim back to `queued` (optionally without consuming an attempt or with updated payload). Suppresses auto-ack. */
  release<TNext = unknown>(options?: Omit<QueueReleaseSingleClaimOptions<TNext>, 'claimedBy'>): boolean
}

export type QueueConsumerHandler<TPayload = unknown> = (
  message: QueueMessage<TPayload>,
  ctx: QueueConsumeContext,
) => void | Promise<void>

export interface QueueConsumeOptions<TPayload = unknown> {
  /** Max concurrent in-flight messages for this consumer (default: 1). */
  concurrency?: number
  /** Visibility timeout / lease duration in milliseconds (default: 30000). */
  leaseMs?: number
  /** Default `maxAttempts` used when pushing to this queue without an explicit override (default: 5). */
  maxAttempts?: number
  /** Optional retry/backoff policy override for this consumer. */
  retryPolicy?: Partial<RetryPolicy>
  /** Opt-in automatic lease renewal heartbeat (`true` uses `leaseMs / 3`). */
  autoExtendLease?: boolean
  /** Explicit heartbeat interval in milliseconds (implies automatic lease renewal). */
  heartbeatMs?: number
  /** Optional dynamic provider of partition keys currently busy/blocked that must be skipped during claim. */
  getExcludedPartitions?: () => ReadonlySet<string> | readonly string[]
  /** Invoked when a message for this queue transitions to `dead`. */
  onDead?: (message: QueueMessage<TPayload>, error: unknown) => void | Promise<void>
}

export interface QueueConsumerStopOptions {
  /** Await currently in-flight handler promises before resolving (default: false). */
  waitForInFlight?: boolean
  /** Release in-flight claims back to `queued` when not waiting (default: true). */
  releaseInFlight?: boolean
}

export interface QueueConsumerHandle {
  readonly queue: string
  readonly workerId: string
  /** Stop claiming new messages and unregister this consumer. */
  stop(options?: QueueConsumerStopOptions): Promise<void>
  /** Manually claim and dispatch ready messages up to concurrency (for deterministic tests). */
  pump(): number
  /** Resolve when all currently in-flight deliveries for this consumer settle. */
  waitForIdle(): Promise<void>
  inFlightCount(): number
  getNextScheduledWakeAt(): number | null
}

/** Optional event-bus publisher hook for wiring #104 `queue.message` events. */
export interface QueueEventBusBridge {
  publish(topic: 'queue.message', payload: QueueMessageChangeEvent): void
}

export interface QueueRetentionConfig extends QueueRetentionOptions {
  /** Whether automatic startup + periodic retention pruning is enabled (default: true). */
  enabled?: boolean
  /** Periodic pruning interval in milliseconds (default: 1 hour). */
  intervalMs?: number
}

export interface CreateQueuesServiceOptions {
  /** Direct SQLite connection (used in unit tests or standalone tools). */
  db?: SqliteDatabase
  /** Shared managed `opengit.sqlite` lifecycle holder (used in `startApi()`). */
  sharedDb?: SharedOpengitDb
  /** Pre-built `QueueCore` instance (optional). */
  core?: QueueCore
  /** Injectable clock (epoch ms). Defaults to `Date.now`. */
  now?: () => number
  /** Injectable timers for deterministic tests. */
  timers?: QueueTimers
  /** Default retry/backoff policy across queues. */
  retryPolicy?: Partial<RetryPolicy>
  /** Default `maxAttempts` when neither push nor consumer specifies one (default: 5). */
  defaultMaxAttempts?: number
  /** Default lease duration in ms when consumer does not specify one (default: 30000). */
  defaultLeaseMs?: number
  /** Retention pruning configuration. */
  retention?: QueueRetentionConfig
  /** Disable automatic wake-up timers/microtasks so tests pump manually via `pump()`. */
  manual?: boolean
  /** Optional listener for all queue state transitions. */
  onMessageChange?: QueueChangeListener
  /** Optional #104 event bus bridge receiving `queue.message` state-change events. */
  eventBus?: QueueEventBusBridge
  /** Record dead-lettered messages in the Application activity log (default: true). */
  recordDeadLetterErrors?: boolean
  /** Activity error sink override for unit tests. */
  onActivityError?: (entry: { label: string; detail: string; error: unknown }) => void
}

export interface QueuesService {
  /** Phase 2 of two-phase startup: recover prior claims, prune retention, and start registered consumers. */
  start(): QueueRecoveryResult
  /** Enqueue a durable message and wake consumers for `queue`. Returns the message ID. */
  push<TPayload = unknown>(queue: string, payload: TPayload, options?: QueuePushOptions): string
  /** Register a competing consumer for `queue`. Safe to call before or after `start()`. */
  consume<TPayload = unknown>(
    queue: string,
    handler: QueueConsumerHandler<TPayload>,
    options?: QueueConsumeOptions<TPayload>,
  ): QueueConsumerHandle
  /** Aggregate state counts and scheduling watermarks for `queue`. */
  stats(queue: string): QueueStats
  /** Inspect messages in `queue`, optionally filtered by state(s). */
  peek<TPayload = unknown>(queue: string, options?: QueuePeekOptions): QueueMessage<TPayload>[]
  /** List all distinct queue names currently present in storage. */
  listQueues(): string[]
  /** Cancel a single `queued` message. Returns `false` if absent or already claimed/terminal. */
  cancel(queue: string, id: string): boolean
  /** Delete messages in `queue` (all states or only the given state(s)). Returns deleted count. */
  purge(queue: string, state?: QueueMessageState | readonly QueueMessageState[]): number
  /** Delete messages in `(queue, partitionKey)` and return the deleted records. */
  purgePartition<TPayload = unknown>(
    queue: string,
    partitionKey: string,
    state?: QueueMessageState | readonly QueueMessageState[],
  ): QueueMessage<TPayload>[]
  /** Count messages per `partitionKey` in `queue` (degrades safely to an empty map). */
  countByPartition(queue: string, state?: QueueMessageState | readonly QueueMessageState[]): Map<string, number>
  /** Atomically update a `queued` message's payload/priority/availableAt inside a transaction. */
  updateQueuedMessage<TPayload = unknown>(
    queue: string,
    id: string,
    updater: (current: QueueMessage<TPayload>) => QueueQueuedMessagePatch<TPayload> | null,
  ): QueueMessage<TPayload> | null
  /** Claim a specific `queued` message by ID using a service-owned claim token (released automatically on shutdown). */
  claimById<TPayload = unknown>(
    queue: string,
    id: string,
    options?: { leaseMs?: number; workerId?: string },
  ): QueueMessage<TPayload> | null
  /** Acknowledge a claimed message by ID and wake waiting consumers for its queue. */
  ack<TPayload = unknown>(id: string, options?: { claimedBy?: string }): QueueMessage<TPayload> | null
  /** Release a single claimed message back to `queued` and wake waiting consumers for its queue. */
  releaseClaim<TPayload = unknown>(
    id: string,
    options?: QueueReleaseSingleClaimOptions<TPayload>,
  ): QueueMessage<TPayload> | null
  /** Wake registered consumers for `queue` (e.g. after a busy partition becomes idle). */
  notify(queue: string): void
  /** Run retention pruning for terminal (`acked`/`dead`) messages immediately. */
  pruneRetention(options?: QueueRetentionOptions): QueuePruneResult
  /** Manually pump consumers for a specific queue or all registered queues. */
  pump(queue?: string): number
  /** Wait for all currently in-flight consumer deliveries to finish. */
  waitForIdle(queue?: string): Promise<void>
  /** Subscribe to queue message state-change events. */
  onMessageChange(listener: QueueChangeListener): () => void
  /** Return the underlying `QueueCore`, or `null` if the database is degraded/closed. */
  getCore(): QueueCore | null
  isStarted(): boolean
  /** Graceful shutdown: stop claiming, abort in-flight signals, release in-flight claims, clear timers. */
  shutdown(): void
  /** Read-only IPC surface for future UI / diagnostics. */
  readonly api: QueuesApi
}

interface RegisteredConsumer {
  queue: string
  workerId: string
  leaseMs: number
  maxAttempts: number
  retryPolicy?: Partial<RetryPolicy>
  onDead?: (message: QueueMessage, error: unknown) => void | Promise<void>
  loop: WorkerLoop
  activeClaimTokens: Set<string>
}

let serviceInstanceCounter = 0

function emptyStats(queue: string): QueueStats {
  return {
    queue,
    queued: 0,
    ready: 0,
    delayed: 0,
    claimed: 0,
    acked: 0,
    dead: 0,
    oldestQueuedAt: null,
    nextAvailableAt: null,
  }
}

function emptyRecoveryResult(): QueueRecoveryResult {
  return {
    recovered: 0,
    dead: 0,
    recoveredMessages: [],
    deadMessages: [],
  }
}

/**
 * Create the durable Message Queues service backed by `queue_messages` in `opengit.sqlite`.
 */
export function createQueuesService(options: CreateQueuesServiceOptions): QueuesService {
  const now = options.now ?? Date.now
  const timers = options.timers ?? defaultQueueTimers()
  const manual = options.manual === true
  const defaultMaxAttempts = Math.max(1, Math.floor(options.defaultMaxAttempts ?? DEFAULT_QUEUE_MAX_ATTEMPTS))
  const defaultLeaseMs = Math.max(1, Math.floor(options.defaultLeaseMs ?? DEFAULT_QUEUE_LEASE_MS))
  const retentionEnabled = options.retention?.enabled !== false
  const retentionMaxAgeMs = options.retention?.maxAgeMs ?? DEFAULT_QUEUE_RETENTION_MAX_AGE_MS
  const retentionMaxPerQueue = options.retention?.maxPerQueue ?? DEFAULT_QUEUE_RETENTION_MAX_PER_QUEUE
  const retentionIntervalMs =
    options.retention?.intervalMs !== undefined &&
    Number.isFinite(options.retention.intervalMs) &&
    options.retention.intervalMs > 0
      ? Math.floor(options.retention.intervalMs)
      : DEFAULT_QUEUE_RETENTION_INTERVAL_MS
  const recordDeadLetterErrors = options.recordDeadLetterErrors !== false
  const reportActivityError =
    options.onActivityError ??
    ((entry: { label: string; detail: string; error: unknown }) => {
      recordActivityError({
        scope: 'application',
        repoPath: null,
        at: now(),
        label: entry.label,
        detail: entry.detail,
        error: entry.error,
      })
    })

  serviceInstanceCounter += 1
  const instancePrefix = `qsvc${serviceInstanceCounter}`
  let consumerCounter = 0

  let core: QueueCore | null = options.core ?? null
  let coreUnsubscribe: (() => void) | null = null
  let started = false
  let shutDown = false
  let retentionTimer: QueueTimerHandle | null = null
  let suppressDeadNotificationId: string | null = null

  const externalListeners = new Set<QueueChangeListener>()
  if (options.onMessageChange) externalListeners.add(options.onMessageChange)
  const consumersByQueue = new Map<string, Set<RegisteredConsumer>>()

  function notifyDeadMessage(message: QueueMessage, error: unknown, primaryConsumer?: RegisteredConsumer): void {
    const err = error ?? new Error(message.lastError || `Queue message ${message.id} moved to dead-letter state`)
    if (recordDeadLetterErrors) {
      try {
        reportActivityError({
          label: 'Queue message dead-lettered',
          detail: `${message.queue} (${message.id})`,
          error: err,
        })
      } catch (activityErr) {
        log.warn('failed to record queue dead-letter activity error', { queue: message.queue, id: message.id, error: activityErr })
      }
    }

    const callbacks: Array<(msg: QueueMessage, e: unknown) => void | Promise<void>> = []
    if (primaryConsumer?.onDead) {
      callbacks.push(primaryConsumer.onDead)
    } else {
      const registered = consumersByQueue.get(message.queue)
      if (registered) {
        for (const consumer of registered) {
          if (consumer.onDead) callbacks.push(consumer.onDead)
        }
      }
    }

    for (const cb of callbacks) {
      Promise.resolve()
        .then(() => cb(message, err))
        .catch((cbErr: unknown) => {
          log.warn('queue consumer onDead callback failed', { queue: message.queue, id: message.id, error: cbErr })
        })
    }
  }

  function handleCoreEvent(event: QueueMessageChangeEvent): void {
    if (options.eventBus) {
      try {
        options.eventBus.publish('queue.message', event)
      } catch (error) {
        log.warn('queue event bus bridge publish failed', { type: event.type, queue: event.queue, id: event.id, error })
      }
    }

    if (externalListeners.size > 0) {
      for (const listener of [...externalListeners]) {
        try {
          listener(event)
        } catch (error) {
          log.warn('queue message change listener threw', { type: event.type, queue: event.queue, id: event.id, error })
        }
      }
    }

    // Handle dead transitions that occurred outside a consumer's direct nack path
    // (e.g., startup recovery or lease expiry reclaim at max_attempts).
    if (event.type === 'dead' && event.id !== suppressDeadNotificationId) {
      const activeCore = tryGetCore()
      const msg = activeCore?.getMessage(event.id)
      if (msg) {
        notifyDeadMessage(msg, new Error(msg.lastError || 'Queue message exceeded maximum attempts'))
      }
    }
  }

  function bindCore(nextCore: QueueCore): QueueCore {
    core = nextCore
    coreUnsubscribe?.()
    coreUnsubscribe = nextCore.subscribe(handleCoreEvent)
    return nextCore
  }

  if (core) {
    bindCore(core)
  }

  function tryGetCore(): QueueCore | null {
    if (shutDown) return null
    if (core) return core
    const rawDb = options.db ?? options.sharedDb?.getRawDb() ?? null
    if (!rawDb) return null
    return bindCore(
      createQueueCore({
        db: rawDb,
        now,
        retryPolicy: options.retryPolicy,
        defaultMaxAttempts,
        defaultLeaseMs,
      }),
    )
  }

  function requireCoreForWrite(): QueueCore {
    if (shutDown) {
      throw new Error('Queues service has shut down.')
    }
    const activeCore = tryGetCore()
    if (!activeCore) {
      const degraded = options.sharedDb?.getDegraded()
      if (degraded) {
        throw new Error(`opengit database is unavailable (degraded mode, writes disabled): ${degraded.message}`)
      }
      throw new Error('Queue storage database is unavailable.')
    }
    return activeCore
  }

  function notifyQueue(queue: string): void {
    if (!started || shutDown) return
    const consumers = consumersByQueue.get(queue)
    if (!consumers) return
    for (const consumer of consumers) {
      consumer.loop.notify()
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
    if (!started || shutDown || manual || !retentionEnabled) return
    retentionTimer = timers.setTimeout(() => {
      retentionTimer = null
      if (!started || shutDown) return
      try {
        const activeCore = tryGetCore()
        const res = activeCore?.pruneRetention({
          maxAgeMs: retentionMaxAgeMs,
          maxPerQueue: retentionMaxPerQueue,
        })
        if (res && res.totalDeleted > 0) {
          log.debug('pruned retained terminal queue messages', res)
        }
      } catch (error) {
        log.warn('periodic queue retention pruning failed', { error })
      }
      scheduleRetentionTimer()
    }, retentionIntervalMs)
    retentionTimer.unref?.()
  }

  function defaultMaxAttemptsForQueue(queue: string): number {
    const consumers = consumersByQueue.get(queue)
    if (consumers) {
      for (const consumer of consumers) {
        return consumer.maxAttempts
      }
    }
    return defaultMaxAttempts
  }

  const service: QueuesService = {
    start(): QueueRecoveryResult {
      if (shutDown) return emptyRecoveryResult()
      if (started) return emptyRecoveryResult()

      const activeCore = tryGetCore()
      if (!activeCore) {
        log.warn('queues service started in degraded mode (opengit.sqlite unavailable)')
        return emptyRecoveryResult()
      }

      started = true
      let recovery = emptyRecoveryResult()
      try {
        recovery = activeCore.recoverOnStartup()
        if (recovery.recovered > 0 || recovery.dead > 0) {
          log.info('recovered durable queue claims on startup', {
            recovered: recovery.recovered,
            dead: recovery.dead,
          })
        }
      } catch (error) {
        log.error('durable queue startup recovery failed', { error })
      }

      if (retentionEnabled) {
        try {
          const pruned = activeCore.pruneRetention({
            maxAgeMs: retentionMaxAgeMs,
            maxPerQueue: retentionMaxPerQueue,
          })
          if (pruned.totalDeleted > 0) {
            log.debug('pruned terminal queue messages on startup', pruned)
          }
        } catch (error) {
          log.warn('startup queue retention pruning failed', { error })
        }
      }

      for (const consumers of consumersByQueue.values()) {
        for (const consumer of consumers) {
          consumer.loop.start()
        }
      }

      scheduleRetentionTimer()
      return recovery
    },

    push<TPayload = unknown>(queue: string, payload: TPayload, pushOptions: QueuePushOptions = {}): string {
      const activeCore = requireCoreForWrite()
      const normalizedQueue = queue.trim()
      const maxAttempts = pushOptions.maxAttempts ?? defaultMaxAttemptsForQueue(normalizedQueue)
      const result = activeCore.enqueue({
        queue: normalizedQueue,
        payload,
        ...pushOptions,
        maxAttempts,
      })
      notifyQueue(normalizedQueue)
      return result.id
    },

    consume<TPayload = unknown>(
      queue: string,
      handler: QueueConsumerHandler<TPayload>,
      consumeOptions: QueueConsumeOptions<TPayload> = {},
    ): QueueConsumerHandle {
      const normalizedQueue = typeof queue === 'string' ? queue.trim() : ''
      if (!normalizedQueue) {
        throw new Error('Queue name must be a non-empty string.')
      }

      consumerCounter += 1
      const workerId = `${instancePrefix}:c${consumerCounter}`
      const concurrency =
        consumeOptions.concurrency !== undefined &&
        Number.isFinite(consumeOptions.concurrency) &&
        consumeOptions.concurrency >= 1
          ? Math.floor(consumeOptions.concurrency)
          : 1
      const leaseMs =
        consumeOptions.leaseMs !== undefined && Number.isFinite(consumeOptions.leaseMs) && consumeOptions.leaseMs >= 1
          ? Math.floor(consumeOptions.leaseMs)
          : defaultLeaseMs
      const maxAttempts =
        consumeOptions.maxAttempts !== undefined &&
        Number.isFinite(consumeOptions.maxAttempts) &&
        consumeOptions.maxAttempts >= 1
          ? Math.floor(consumeOptions.maxAttempts)
          : defaultMaxAttempts
      const enableHeartbeat =
        consumeOptions.autoExtendLease === true ||
        (consumeOptions.heartbeatMs !== undefined && Number.isFinite(consumeOptions.heartbeatMs) && consumeOptions.heartbeatMs > 0)

      const activeClaimTokens = new Set<string>()
      const consumerRecord: RegisteredConsumer = {
        queue: normalizedQueue,
        workerId,
        leaseMs,
        maxAttempts,
        retryPolicy: consumeOptions.retryPolicy,
        onDead: consumeOptions.onDead as ((message: QueueMessage, error: unknown) => void | Promise<void>) | undefined,
        loop: null as unknown as WorkerLoop,
        activeClaimTokens,
      }

      const loop = createWorkerLoop<QueueMessage<TPayload>>({
        concurrency,
        now,
        timers,
        manual,
        claimBatch: (limit) => {
          const activeCore = tryGetCore()
          if (!activeCore || shutDown) return []
          const rawExcluded = consumeOptions.getExcludedPartitions?.()
          const excludePartitions =
            rawExcluded === undefined
              ? undefined
              : Array.isArray(rawExcluded)
                ? rawExcluded
                : [...rawExcluded]
          const claimed = activeCore.claim<TPayload>({
            queue: normalizedQueue,
            limit,
            leaseMs,
            workerId,
            ...(excludePartitions && excludePartitions.length > 0 ? { excludePartitions } : {}),
          })
          for (const msg of claimed) {
            if (msg.claimedBy) activeClaimTokens.add(msg.claimedBy)
          }
          return claimed
        },
        getNextWakeAt: () => {
          const activeCore = tryGetCore()
          if (!activeCore || shutDown) return null
          return activeCore.getNextWakeAt(normalizedQueue)
        },
        processItem: async (message, signal) => {
          const claimedBy = message.claimedBy ?? workerId
          let settled = false

          const heartbeat = enableHeartbeat
            ? createLeaseHeartbeat({
                leaseMs,
                renewIntervalMs: consumeOptions.heartbeatMs,
                timers,
                extend: () => {
                  const activeCore = tryGetCore()
                  if (!activeCore || shutDown || settled) return false
                  return activeCore.extendLease(message.id, leaseMs, { claimedBy })
                },
                onError: (err) => {
                  log.warn('queue lease heartbeat failed', { queue: normalizedQueue, id: message.id, error: err })
                },
              })
            : null

          const ctx: QueueConsumeContext = {
            signal,
            claimedBy,
            extendLease(nextLeaseMs?: number): boolean {
              const activeCore = tryGetCore()
              if (!activeCore || shutDown || settled) return false
              return activeCore.extendLease(message.id, nextLeaseMs ?? leaseMs, { claimedBy })
            },
            nack(nackOptions?: QueueNackOptions): void {
              if (settled) return
              settled = true
              const activeCore = tryGetCore()
              if (!activeCore || shutDown) return
              let result: QueueMessage | null = null
              suppressDeadNotificationId = message.id
              try {
                result = activeCore.nack(message.id, {
                  ...nackOptions,
                  claimedBy,
                  retryPolicy: consumeOptions.retryPolicy,
                })
              } finally {
                suppressDeadNotificationId = null
              }
              if (result?.state === 'dead') {
                notifyDeadMessage(result, nackOptions?.error, consumerRecord)
              }
            },
            ack(): boolean {
              if (settled) return false
              settled = true
              const activeCore = tryGetCore()
              if (!activeCore || shutDown) return false
              return activeCore.ack(message.id, { claimedBy }) !== null
            },
            release<TNext = unknown>(releaseOptions?: Omit<QueueReleaseSingleClaimOptions<TNext>, 'claimedBy'>): boolean {
              if (settled) return false
              settled = true
              const activeCore = tryGetCore()
              if (!activeCore || shutDown) return false
              return activeCore.releaseClaim<TNext>(message.id, { ...releaseOptions, claimedBy }) !== null
            },
          }

          try {
            await handler(message, ctx)
            if (!settled && !shutDown && !signal.aborted) {
              settled = true
              const activeCore = tryGetCore()
              activeCore?.ack(message.id, { claimedBy })
            }
          } catch (error) {
            if (!settled && !shutDown) {
              settled = true
              log.warn('queue consumer handler threw', {
                queue: normalizedQueue,
                id: message.id,
                attempts: message.attempts,
                maxAttempts: message.maxAttempts,
                error,
              })
              const activeCore = tryGetCore()
              if (activeCore) {
                let result: QueueMessage | null = null
                suppressDeadNotificationId = message.id
                try {
                  result = activeCore.nack(message.id, {
                    error,
                    claimedBy,
                    retryPolicy: consumeOptions.retryPolicy,
                  })
                } finally {
                  suppressDeadNotificationId = null
                }
                if (result?.state === 'dead') {
                  notifyDeadMessage(result, error, consumerRecord)
                }
              }
            }
          } finally {
            heartbeat?.stop()
            activeClaimTokens.delete(claimedBy)
            // Wake any competing consumers (or this consumer) that may have been waiting
            // on this message's partition_key or mutex_key.
            notifyQueue(normalizedQueue)
          }
        },
        onError: (error) => {
          log.error('unexpected queue worker loop error', { queue: normalizedQueue, workerId, error })
        },
      })

      consumerRecord.loop = loop

      let set = consumersByQueue.get(normalizedQueue)
      if (!set) {
        set = new Set()
        consumersByQueue.set(normalizedQueue, set)
      }
      set.add(consumerRecord)

      if (started && !shutDown) {
        loop.start()
      }

      return {
        queue: normalizedQueue,
        workerId,
        async stop(stopOptions: QueueConsumerStopOptions = {}): Promise<void> {
          const queueSet = consumersByQueue.get(normalizedQueue)
          queueSet?.delete(consumerRecord)
          if (queueSet && queueSet.size === 0) {
            consumersByQueue.delete(normalizedQueue)
          }

          const waitForInFlight = stopOptions.waitForInFlight === true
          await loop.stop({
            abortInFlight: !waitForInFlight,
            waitForInFlight,
          })

          if (!waitForInFlight && stopOptions.releaseInFlight !== false && activeClaimTokens.size > 0) {
            const tokens = [...activeClaimTokens]
            activeClaimTokens.clear()
            try {
              tryGetCore()?.releaseClaims({ queue: normalizedQueue, claimedBy: tokens })
            } catch (error) {
              log.warn('failed to release claims while stopping queue consumer', {
                queue: normalizedQueue,
                workerId,
                error,
              })
            }
            notifyQueue(normalizedQueue)
          }
        },
        pump: () => loop.pump(),
        waitForIdle: () => loop.waitForIdle(),
        inFlightCount: () => loop.inFlightCount(),
        getNextScheduledWakeAt: () => loop.getNextScheduledWakeAt(),
      }
    },

    stats(queue: string): QueueStats {
      const normalizedQueue = queue.trim()
      if (!normalizedQueue) {
        throw new Error('Queue name must be a non-empty string.')
      }
      const activeCore = tryGetCore()
      if (!activeCore) return emptyStats(normalizedQueue)
      return activeCore.stats(normalizedQueue)
    },

    peek<TPayload = unknown>(queue: string, peekOptions?: QueuePeekOptions): QueueMessage<TPayload>[] {
      const normalizedQueue = queue.trim()
      if (!normalizedQueue) {
        throw new Error('Queue name must be a non-empty string.')
      }
      const activeCore = tryGetCore()
      if (!activeCore) return []
      return activeCore.peek<TPayload>(normalizedQueue, peekOptions)
    },

    listQueues(): string[] {
      const activeCore = tryGetCore()
      if (!activeCore) return []
      return activeCore.listQueues()
    },

    cancel(queue: string, id: string): boolean {
      const activeCore = requireCoreForWrite()
      return activeCore.cancel(queue, id)
    },

    purge(queue: string, state?: QueueMessageState | readonly QueueMessageState[]): number {
      const activeCore = requireCoreForWrite()
      return activeCore.purge(queue, state)
    },

    purgePartition<TPayload = unknown>(
      queue: string,
      partitionKey: string,
      state?: QueueMessageState | readonly QueueMessageState[],
    ): QueueMessage<TPayload>[] {
      const activeCore = requireCoreForWrite()
      return activeCore.purgePartition<TPayload>(queue, partitionKey, state)
    },

    countByPartition(
      queue: string,
      state?: QueueMessageState | readonly QueueMessageState[],
    ): Map<string, number> {
      const normalizedQueue = queue.trim()
      if (!normalizedQueue) return new Map()
      const activeCore = tryGetCore()
      if (!activeCore) return new Map()
      return activeCore.countByPartition(normalizedQueue, state)
    },

    updateQueuedMessage<TPayload = unknown>(
      queue: string,
      id: string,
      updater: (current: QueueMessage<TPayload>) => QueueQueuedMessagePatch<TPayload> | null,
    ): QueueMessage<TPayload> | null {
      const activeCore = requireCoreForWrite()
      const updated = activeCore.updateQueuedMessage<TPayload>(queue, id, updater)
      if (updated) notifyQueue(updated.queue)
      return updated
    },

    claimById<TPayload = unknown>(
      queue: string,
      id: string,
      claimOptions?: { leaseMs?: number; workerId?: string },
    ): QueueMessage<TPayload> | null {
      const activeCore = requireCoreForWrite()
      const suffix = claimOptions?.workerId?.trim() || 'direct'
      return activeCore.claimById<TPayload>(queue, id, {
        leaseMs: claimOptions?.leaseMs ?? defaultLeaseMs,
        workerId: `${instancePrefix}:${suffix}`,
      })
    },

    ack<TPayload = unknown>(id: string, ackOptions?: { claimedBy?: string }): QueueMessage<TPayload> | null {
      const activeCore = requireCoreForWrite()
      const acked = activeCore.ack<TPayload>(id, ackOptions)
      if (acked) notifyQueue(acked.queue)
      return acked
    },

    releaseClaim<TPayload = unknown>(
      id: string,
      releaseOptions?: QueueReleaseSingleClaimOptions<TPayload>,
    ): QueueMessage<TPayload> | null {
      const activeCore = requireCoreForWrite()
      const released = activeCore.releaseClaim<TPayload>(id, releaseOptions)
      if (released) notifyQueue(released.queue)
      return released
    },

    notify(queue: string): void {
      const normalized = queue.trim()
      if (normalized) notifyQueue(normalized)
    },

    pruneRetention(pruneOptions?: QueueRetentionOptions): QueuePruneResult {
      const activeCore = requireCoreForWrite()
      return activeCore.pruneRetention({
        maxAgeMs: pruneOptions?.maxAgeMs ?? retentionMaxAgeMs,
        maxPerQueue: pruneOptions?.maxPerQueue ?? retentionMaxPerQueue,
      })
    },

    pump(queue?: string): number {
      if (!started || shutDown) return 0
      let claimed = 0
      if (queue !== undefined) {
        const consumers = consumersByQueue.get(queue.trim())
        if (!consumers) return 0
        for (const consumer of consumers) {
          claimed += consumer.loop.pump()
        }
        return claimed
      }
      for (const consumers of consumersByQueue.values()) {
        for (const consumer of consumers) {
          claimed += consumer.loop.pump()
        }
      }
      return claimed
    },

    async waitForIdle(queue?: string): Promise<void> {
      const targets: RegisteredConsumer[] = []
      if (queue !== undefined) {
        const consumers = consumersByQueue.get(queue.trim())
        if (consumers) targets.push(...consumers)
      } else {
        for (const consumers of consumersByQueue.values()) {
          targets.push(...consumers)
        }
      }
      await Promise.all(targets.map((consumer) => consumer.loop.waitForIdle()))
    },

    onMessageChange(listener: QueueChangeListener): () => void {
      externalListeners.add(listener)
      return () => {
        externalListeners.delete(listener)
      }
    },

    getCore: () => tryGetCore(),

    isStarted: () => started,

    shutdown(): void {
      if (shutDown) return
      const activeCore = tryGetCore()
      shutDown = true
      started = false
      clearRetentionTimer()

      for (const consumers of consumersByQueue.values()) {
        for (const consumer of consumers) {
          void consumer.loop.stop({ abortInFlight: true, waitForInFlight: false })
          consumer.activeClaimTokens.clear()
        }
      }
      consumersByQueue.clear()

      if (activeCore) {
        try {
          const released = activeCore.releaseClaims({ claimedByPrefix: `${instancePrefix}:` })
          if (released.length > 0) {
            log.info('released in-flight durable queue claims on shutdown', { count: released.length })
          }
        } catch (error) {
          log.warn('failed to release in-flight queue claims on shutdown', { error })
        }
      }

      coreUnsubscribe?.()
      coreUnsubscribe = null
    },

    api: {
      async stats(queue: string): Promise<QueueStats> {
        return service.stats(queue)
      },
      async listQueues(): Promise<string[]> {
        return service.listQueues()
      },
      async peek(queue: string, peekOptions?: QueuePeekOptions): Promise<QueueMessage[]> {
        return service.peek(queue, peekOptions)
      },
    },
  }

  return service
}
