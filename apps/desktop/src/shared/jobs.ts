/**
 * Shared types and IPC contracts for the durable background jobs service
 * (`opengit.sqlite` `jobs` table) and the Background jobs view.
 *
 * Pure module free of Node and Electron imports; all payloads and records
 * exposed over IPC are JSON-serializable.
 */

export const JOB_STATES = ['queued', 'running', 'done', 'failed', 'cancelled'] as const

export type JobState = (typeof JOB_STATES)[number]

export const TERMINAL_JOB_STATES = ['done', 'failed', 'cancelled'] as const

export type TerminalJobState = (typeof TERMINAL_JOB_STATES)[number]

/** Default maximum execution attempts before a job transitions to `failed`. */
export const DEFAULT_JOB_MAX_ATTEMPTS = 3

/** Default claim lease / visibility timeout in milliseconds (30 seconds). */
export const DEFAULT_JOB_LEASE_MS = 30_000

/** Default per-kind concurrency cap when a handler omits `concurrency`. */
export const DEFAULT_JOB_CONCURRENCY = 1

/** Default global concurrency cap across all background job kinds. */
export const DEFAULT_JOB_GLOBAL_CONCURRENCY = 4

/** Default retention window for terminal (`done` / `failed` / `cancelled`) jobs (7 days). */
export const DEFAULT_JOB_RETENTION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** Default maximum retained terminal (`done` / `failed` / `cancelled`) jobs per kind. */
export const DEFAULT_JOB_RETENTION_MAX_PER_KIND = 500

/** Default upper bound when listing background jobs without an explicit limit. */
export const DEFAULT_JOB_LIST_LIMIT = 200

/** Semantic tone for a completed job's result (`warning`/`danger` when an inner task failed). */
export type JobResultTone = 'default' | 'warning' | 'danger'

export function isJobState(value: unknown): value is JobState {
  return value === 'queued' || value === 'running' || value === 'done' || value === 'failed' || value === 'cancelled'
}

export function isTerminalJobState(state: JobState): state is TerminalJobState {
  return state === 'done' || state === 'failed' || state === 'cancelled'
}

/**
 * Error thrown by a job handler when a failure must not be retried.
 * Immediately transitions the job to `failed` regardless of remaining attempts.
 */
export class NonRetryableJobError extends Error {
  override readonly name = 'NonRetryableJobError'
  /** Optional small structured result persisted alongside `last_error` when the job transitions to `failed`. */
  readonly result?: unknown

  constructor(message: string, options?: ErrorOptions & { result?: unknown }) {
    super(message, options)
    this.result = options?.result
  }
}

/** Optional structured skip return value that finishes a job as `done` without retry. */
export interface JobSkipResult {
  skipped: true
  reason?: string
}

/** Full durable job record stored in `jobs` (main-process representation). */
export interface JobRecord<TPayload = unknown, TResult = unknown> {
  id: string
  kind: string
  payload: TPayload
  uniqueKey: string | null
  schedulerKey: string | null
  mutexKey: string | null
  state: JobState
  priority: number
  attempts: number
  maxAttempts: number
  runAt: number
  startedAt: number | null
  finishedAt: number | null
  lastError: string | null
  result: TResult | null
  leaseUntil: number | null
  claimedBy: string | null
  createdAt: number
  updatedAt: number
}

/** Explanation shown for a `queued` job that is not running immediately. */
export type JobWaitingReason =
  | { type: 'scheduled'; runAt: number }
  | { type: 'mutex'; mutexKey: string }
  | { type: 'scheduler'; schedulerKey: string }
  | { type: 'concurrency'; key: string; limit: number }
  | { type: 'unknown-kind'; kind: string }

/** Renderer-safe summary of a background job (never exposes raw payloads or secrets). */
export interface JobSummary {
  id: string
  kind: string
  label: string
  description: string | null
  /** Whether this job kind is an internal engine job hidden by default in Background jobs. */
  internal: boolean
  target: string | null
  uniqueKey: string | null
  schedulerKey: string | null
  mutexKey: string | null
  state: JobState
  priority: number
  attempts: number
  maxAttempts: number
  runAt: number
  startedAt: number | null
  finishedAt: number | null
  lastError: string | null
  resultSummary: string | null
  /** Semantic tone for `resultSummary` (`warning`/`danger` when the job completed but its inner task failed). */
  resultTone: JobResultTone
  waitingReason: JobWaitingReason | null
  createdAt: number
  updatedAt: number
}

/** Options for listing background jobs. */
export interface JobListOptions {
  states?: readonly JobState[]
  kinds?: readonly string[]
  /** Whether to include internal job kinds (default `true` for backward compatibility). */
  includeInternal?: boolean
  limit?: number
}

/** Lifecycle transition types emitted by the background jobs service. */
export type JobEventType =
  | 'enqueued'
  | 'scheduled'
  | 'claimed'
  | 'done'
  | 'requeued'
  | 'deferred'
  | 'failed'
  | 'cancelled'
  | 'retried'
  | 'recovered'
  | 'released'
  | 'reclaimed'

/** Structured job state-change event (bridged to event bus topic `job.changed`). */
export interface JobChangeEvent {
  type: JobEventType
  job: JobSummary
  previousState: JobState | null
  at: number
}

/** Payload broadcast to renderers on `jobs:changed`. */
export interface JobsChangedPayload {
  jobs: JobSummary[]
  event?: JobChangeEvent
}

/** Main-to-renderer IPC contract for the Background jobs view. */
export interface JobsApi {
  list(options?: JobListOptions): Promise<JobSummary[]>
  cancel(id: string): Promise<JobSummary | null>
  retry(id: string): Promise<JobSummary>
}
