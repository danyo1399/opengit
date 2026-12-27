/**
 * Shared types and read-only IPC contracts for the durable message queues
 * service (`opengit.sqlite` `queue_messages` table).
 *
 * Pure module free of Node and Electron imports; all payloads and records
 * exposed over IPC are JSON-serializable.
 */

export const QUEUE_MESSAGE_STATES = ['queued', 'claimed', 'acked', 'dead'] as const

export type QueueMessageState = (typeof QUEUE_MESSAGE_STATES)[number]

/** Default maximum delivery attempts before a message transitions to `dead`. */
export const DEFAULT_QUEUE_MAX_ATTEMPTS = 5

/** Default claim lease / visibility timeout in milliseconds (30 seconds). */
export const DEFAULT_QUEUE_LEASE_MS = 30_000

/** Default retention window for terminal (`acked` / `dead`) messages (7 days). */
export const DEFAULT_QUEUE_RETENTION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** Default maximum retained terminal (`acked` / `dead`) messages per queue. */
export const DEFAULT_QUEUE_RETENTION_MAX_PER_QUEUE = 500

export function isQueueMessageState(value: unknown): value is QueueMessageState {
  return value === 'queued' || value === 'claimed' || value === 'acked' || value === 'dead'
}

/** Durable message record stored in `queue_messages`. */
export interface QueueMessage<TPayload = unknown> {
  id: string
  queue: string
  partitionKey: string | null
  payload: TPayload
  dedupeKey: string | null
  mutexKey: string | null
  priority: number
  availableAt: number
  state: QueueMessageState
  attempts: number
  maxAttempts: number
  leaseUntil: number | null
  claimedBy: string | null
  lastError: string | null
  createdAt: number
  updatedAt: number
  ackedAt: number | null
}

/** Options for pushing/enqueuing a message into a named queue. */
export interface QueuePushOptions {
  /** Optional FIFO partition key. Messages with the same key are processed one at a time in FIFO order. */
  partitionKey?: string | null
  /** Optional idempotency key among active (`queued` / `claimed`) messages in the same queue. */
  dedupeKey?: string | null
  /** Optional mutex key ensuring at most one `claimed` message per `(queue, mutexKey)` at a time. */
  mutexKey?: string | null
  /** Integer priority; higher values are claimed first (default: `0`). */
  priority?: number
  /** Relative delay in milliseconds before the message becomes claimable. */
  delayMs?: number
  /** Absolute epoch ms timestamp when the message becomes claimable (takes precedence over `delayMs` if both set). */
  availableAt?: number
  /** Maximum delivery attempts before dead-lettering (default: `5`). */
  maxAttempts?: number
}

/** Options for nacking a claimed message. */
export interface QueueNackOptions {
  /** Explicit delay in milliseconds before retry; defaults to exponential backoff. */
  delayMs?: number
  /** Failure reason persisted to `last_error` (redacted before storage). */
  error?: unknown
  /** Skip remaining retries and transition directly to `dead`. */
  dead?: boolean
}

/** Aggregate counts and timing summary for a single named queue. */
export interface QueueStats {
  queue: string
  /** Total messages in `queued` state (both ready and delayed). */
  queued: number
  /** Messages in `queued` state whose `availableAt <= now`. */
  ready: number
  /** Messages in `queued` state whose `availableAt > now`. */
  delayed: number
  claimed: number
  acked: number
  dead: number
  /** Earliest `createdAt` among currently `queued` messages, or `null`. */
  oldestQueuedAt: number | null
  /** Earliest `availableAt` among currently `queued` messages, or `null`. */
  nextAvailableAt: number | null
}

/** Filter options for inspecting messages in a queue. */
export interface QueuePeekOptions {
  state?: QueueMessageState | readonly QueueMessageState[]
  partitionKey?: string | null
  limit?: number
}

/** State-change event kinds emitted by the queue core (bridged to event bus topic `queue.message`). */
export type QueueMessageEventType =
  | 'enqueued'
  | 'deduped'
  | 'claimed'
  | 'lease_extended'
  | 'acked'
  | 'requeued'
  | 'dead'
  | 'cancelled'
  | 'recovered'
  | 'released'
  | 'reclaimed'

/** Structured transition payload emitted whenever a queue message changes state. */
export interface QueueMessageChangeEvent {
  type: QueueMessageEventType
  queue: string
  id: string
  state: QueueMessageState
  previousState: QueueMessageState | null
  partitionKey: string | null
  dedupeKey: string | null
  mutexKey: string | null
  priority: number
  attempts: number
  maxAttempts: number
  availableAt: number
  leaseUntil: number | null
  claimedBy: string | null
  lastError: string | null
  at: number
}

/** Read-only IPC contract exposed for future queue diagnostics / UI. */
export interface QueuesApi {
  stats(queue: string): Promise<QueueStats>
  listQueues(): Promise<string[]>
  peek(queue: string, options?: QueuePeekOptions): Promise<QueueMessage[]>
}
