/**
 * Durable background jobs service (`jobs` table in per-profile `opengit.sqlite`).
 *
 * Built on the shared durable queue core (`queueCore.ts`) worker loop, lease
 * heartbeat, exponential backoff, error redaction, and event-driven wake-up
 * primitives. Supports two-phase startup (`register` before `start`), global
 * `uniqueKey` idempotency, sliding `schedulerKey` upserts (<=1 queued + <=1
 * running per key), `mutexKey` serialization (<=1 running per key), per-kind
 * and global concurrency caps, per-kind timeouts + shutdown AbortSignal,
 * `ctx.defer` without consuming attempts, `NonRetryableJobError`, lease-expiry
 * reclaim, startup recovery, graceful shutdown requeue, retention pruning,
 * `job.changed` event-bus emission, and live `jobs:changed` renderer summaries.
 */
import {
  DEFAULT_JOB_CONCURRENCY,
  DEFAULT_JOB_GLOBAL_CONCURRENCY,
  DEFAULT_JOB_LEASE_MS,
  DEFAULT_JOB_LIST_LIMIT,
  DEFAULT_JOB_MAX_ATTEMPTS,
  DEFAULT_JOB_RETENTION_MAX_AGE_MS,
  DEFAULT_JOB_RETENTION_MAX_PER_KIND,
  formatJobCreatedBy,
  isJobCreatedByKind,
  isJobSortField,
  isJobState,
  isTerminalJobState,
  NonRetryableJobError,
  normalizeJobCreatedBy,
  type JobChangeEvent,
  type JobCreatedBy,
  type JobEventType,
  type JobListOptions,
  type JobQueryOptions,
  type JobQueryResult,
  type JobRecord,
  type JobResultTone,
  type JobsApi,
  type JobsChangedPayload,
  type JobSortDirection,
  type JobSortField,
  type JobState,
  type JobSummary,
  type JobWaitingReason,
} from '../shared/jobs'
import { generateUuidV7 } from '../shared/uuid'
import { recordActivityError } from './activity'
import type { SharedOpengitDb } from './db/opengitDb'
import { withTransaction, type SqliteDatabase } from './db/sqlite'
import { logger } from './log'
import { redact } from './logFile'
import {
  computeBackoffDelayMs,
  createLeaseHeartbeat,
  createWorkerLoop,
  defaultQueueTimers,
  formatQueueError,
  type LeaseHeartbeat,
  type QueueTimerHandle,
  type QueueTimers,
  type RetryPolicy,
  type WorkerLoop,
} from './queueCore'

export { NonRetryableJobError }

const log = logger('jobs')

/** Periodic retention pruning cadence while the service is running (1 hour). */
export const DEFAULT_JOB_RETENTION_INTERVAL_MS = 60 * 60 * 1000

/**
 * Threshold above which `ctx.defer(runAtOrDelayMs)` is treated as an absolute
 * epoch millisecond timestamp (Sep 2001+) rather than a relative delay in ms.
 */
const EPOCH_TIMESTAMP_THRESHOLD_MS = 1_000_000_000_000

/** Execution context passed to a registered job handler. */
export interface JobHandlerContext {
  readonly jobId: string
  readonly kind: string
  /** 1-based execution attempt number (incremented at claim time). */
  readonly attempt: number
  /** Aborted on user cancellation, per-kind timeout, or graceful shutdown. */
  readonly signal: AbortSignal
  /**
   * Requeue the current job for a future time without consuming an attempt.
   * Values >= 1e12 are interpreted as absolute epoch ms timestamps; smaller
   * non-negative values are interpreted as relative delays in milliseconds.
   */
  defer(runAtOrDelayMs: number): void
}

/** Definition for a registered background job kind. */
export interface JobKindDefinition<TPayload = unknown, TResult = unknown> {
  /** Human-friendly label shown in the Background jobs view. */
  label: string
  /** Optional short description for the job kind. */
  description?: string
  /** Whether this job kind is an internal engine job hidden by default in Background jobs (default: false). */
  internal?: boolean
  /** Per-kind concurrency cap (default: 1). */
  concurrency?: number
  /** Optional per-key concurrency grouping (e.g. per-bot cap) allowing up to `concurrencyPerKey` running jobs per key. */
  concurrencyKey?: (payload: TPayload) => string | null | undefined
  /** Maximum concurrent running jobs per `concurrencyKey` (ignored unless `concurrencyKey` is set). */
  concurrencyPerKey?: number
  /** Optional per-attempt execution timeout in milliseconds. */
  timeoutMs?: number
  /** Default max attempts for jobs of this kind (default: 3). */
  maxAttempts?: number
  /** Visibility lease duration in milliseconds for jobs of this kind (default: 30000). */
  leaseMs?: number
  /** Optional default mutex key (static or derived from payload) used when callers omit `mutexKey`. */
  mutexKey?: string | ((payload: TPayload) => string | null | undefined)
  /** Optional helper deriving a concise target label from payload (e.g. "Bot Name · report.pdf"). */
  describeTarget?: (payload: TPayload) => string | null | undefined
  /** Optional helper formatting a short user-facing summary of `result`. */
  describeResult?: (result: TResult, payload: TPayload) => string | null | undefined
  /** Optional helper classifying the outcome tone of `result` (e.g. `'warning'` when a `done` job reports an inner failure). */
  describeResultTone?: (result: TResult, payload: TPayload) => JobResultTone | null | undefined
  /** Optional helper deriving legacy `createdBy` provenance from payload/domain records when creator columns are null. */
  resolveCreatedBy?: (payload: TPayload) => JobCreatedBy | null | undefined
  /** Handler executing one job attempt. Must be idempotent (at-least-once delivery). */
  handler: (payload: TPayload, ctx: JobHandlerContext) => TResult | Promise<TResult>
}

export interface JobEnqueueOptions {
  /** Globally unique idempotency key across all rows (including terminal). */
  uniqueKey?: string | null
  /** Serialization group allowing at most one `running` job per key. */
  mutexKey?: string | null
  /** Earliest epoch ms timestamp when the job may be claimed (default: `now()`). */
  runAt?: number
  /** Integer priority; higher values are claimed first (default: 0). */
  priority?: number
  /** Maximum attempts before failing (defaults to handler `maxAttempts` or 3). */
  maxAttempts?: number
  /** Actor that created this job (defaults to `{ kind: 'system' }`). */
  createdBy?: JobCreatedBy
}

export interface JobScheduleOptions {
  /** Sliding schedule slot allowing at most one `queued` and one `running` row per key. */
  schedulerKey: string
  /** Target epoch ms timestamp when the scheduled job becomes eligible. */
  runAt: number
  /** Optional serialization mutex key (falls back to handler default `mutexKey` if omitted). */
  mutexKey?: string | null
  /** Integer priority; higher values are claimed first (default: 0). */
  priority?: number
  /** Maximum attempts before failing (defaults to handler `maxAttempts` or 3). */
  maxAttempts?: number
  /** Actor that created/scheduled this job (defaults to `{ kind: 'system' }` on insert). */
  createdBy?: JobCreatedBy
}

export interface JobEnqueueResult<TPayload = unknown> {
  job: JobRecord<TPayload>
  created: boolean
}

export interface JobRecoveryResult {
  recovered: number
  failed: number
  superseded: number
  recoveredJobs: JobRecord[]
  failedJobs: JobRecord[]
}

export interface JobRetentionOptions {
  /** Maximum age of retained terminal jobs in milliseconds (default: 7 days). */
  maxAgeMs?: number
  /** Maximum retained terminal jobs per kind (default: 500). */
  maxPerKind?: number
}

export interface JobRetentionConfig extends JobRetentionOptions {
  /** Whether automatic startup + periodic retention pruning is enabled (default: true). */
  enabled?: boolean
  /** Periodic pruning interval in milliseconds (default: 1 hour). */
  intervalMs?: number
}

export interface JobPruneResult {
  deletedByAge: number
  deletedByCount: number
  totalDeleted: number
}

export interface JobLeaseReclaimResult {
  reclaimed: JobRecord[]
  failed: JobRecord[]
  superseded: JobRecord[]
}

/** Optional event-bus publisher hook for wiring #104 `job.changed` events. */
export interface JobsEventBusBridge {
  publish(topic: 'job.changed', payload: JobChangeEvent): void
}

export type JobChangeListener = (event: JobChangeEvent) => void

export interface CreateJobsServiceOptions {
  /** Direct SQLite connection (used in unit tests or standalone tools). */
  db?: SqliteDatabase
  /** Shared managed `opengit.sqlite` lifecycle holder (used in `startApi()`). */
  sharedDb?: SharedOpengitDb
  /** Injectable clock (epoch ms). Defaults to `Date.now`. */
  now?: () => number
  /** Injectable timers for deterministic unit tests. */
  timers?: QueueTimers
  /** Global concurrency cap across all job kinds (default: 4). */
  globalConcurrency?: number
  /** Default max attempts when neither handler nor caller specifies one (default: 3). */
  defaultMaxAttempts?: number
  /** Default visibility lease duration in ms (default: 30000). */
  defaultLeaseMs?: number
  /** Automatically renew active job leases via queue-core heartbeat (default: true). */
  autoExtendLease?: boolean
  /** Exponential backoff policy for retryable failures. */
  retryPolicy?: Partial<RetryPolicy>
  /** Retention pruning settings for terminal rows. */
  retention?: JobRetentionConfig
  /** When `true`, disables automatic wake-up timers so tests pump deterministically via `pump()`. */
  manual?: boolean
  /** Renderer broadcast callback receiving updated summaries on every job transition. */
  onChanged?: (payload: JobsChangedPayload) => void
  /** Optional listener for structured job change events. */
  onJobChange?: JobChangeListener
  /** Optional #104 event bus bridge receiving `job.changed` events. */
  eventBus?: JobsEventBusBridge
  /** Record job failures in the Application activity log (default: true). */
  recordFailureErrors?: boolean
  /** Activity error sink override for unit tests. */
  onActivityError?: (entry: { label: string; detail: string; error: unknown }) => void
  /** Optional live bot display name resolver used to enrich `createdBy` for bot-created jobs. */
  resolveBotName?: (botId: string) => string | null | undefined
}

export interface JobsService {
  /** Whether the backing `opengit.sqlite` database is currently in degraded mode (writes unavailable). */
  isDegraded(): boolean
  /** Register a handler for `kind` before `start()`. */
  register<TPayload = unknown, TResult = unknown>(
    kind: string,
    definition: JobKindDefinition<TPayload, TResult>,
  ): void
  /** Phase 2 startup: recover orphaned running rows, prune retention, and start the worker loop. */
  start(): JobRecoveryResult
  /** Enqueue a durable job (idempotent when `uniqueKey` already exists). */
  enqueue<TPayload = unknown>(
    kind: string,
    payload: TPayload,
    options?: JobEnqueueOptions,
  ): JobEnqueueResult<TPayload>
  /** Upsert a queued job for `schedulerKey` (allows <=1 queued + <=1 running per key). */
  schedule<TPayload = unknown>(
    kind: string,
    payload: TPayload,
    options: JobScheduleOptions,
  ): JobEnqueueResult<TPayload>
  /** Reset a terminal job (`failed`/`cancelled`/`done`) back to `queued` with `attempts = 0`. */
  retry(id: string): JobRecord
  /** Cancel a `queued` job or abort & cancel a `running` job. */
  cancel(id: string): JobRecord | null
  /** Cancel the queued scheduled job for `schedulerKey` (optionally also any running one). */
  cancelScheduled(schedulerKey: string, options?: { includeRunning?: boolean }): JobRecord | null
  /** Cancel the job identified by `uniqueKey` if queued or running. */
  cancelByUniqueKey(uniqueKey: string): JobRecord | null
  /** List raw job records matching optional state/kind/limit filters. */
  list(options?: JobListOptions): JobRecord[]
  /** List renderer-safe job summaries (with labels, targets, result summaries, and waiting reasons). */
  listSummaries(options?: JobListOptions): JobSummary[]
  /** Query renderer-safe job summaries across the full matching dataset with search, filter, sort, and pagination. */
  querySummaries(options?: JobQueryOptions): JobQueryResult
  /** Look up a single job by ID. */
  get(id: string): JobRecord | null
  /** Look up a single renderer-safe job summary by ID. */
  getSummary(id: string): JobSummary | null
  /** Look up a single job by its globally unique key. */
  getByUniqueKey(uniqueKey: string): JobRecord | null
  /** Look up the currently queued job for `schedulerKey`, or `null`. */
  getScheduled(schedulerKey: string): JobRecord | null
  /** Whether a registered job kind is classified as internal. */
  isInternalKind(kind: string): boolean
  /** Reclaim any `running` rows whose visibility lease has expired. */
  reclaimExpiredLeases(): JobLeaseReclaimResult
  /** Prune retained terminal (`done`/`failed`/`cancelled`) rows by age and per-kind count. */
  pruneRetention(options?: JobRetentionOptions): JobPruneResult
  /** Manually claim and dispatch eligible jobs up to concurrency caps (for deterministic tests). */
  pump(): number
  /** Resolve once all currently in-flight job executions settle. */
  waitForIdle(): Promise<void>
  inFlightCount(): number
  getNextScheduledWakeAt(): number | null
  /** Subscribe to structured job state-change events. */
  onJobChange(listener: JobChangeListener): () => void
  isStarted(): boolean
  /** Graceful shutdown: abort running handlers, requeue in-flight rows, clear timers. */
  shutdown(): void
  /** Typed IPC surface exposed to the renderer (`jobs.list`, `jobs.cancel`, `jobs.retry`). */
  readonly api: JobsApi
}

interface NormalizedHandler {
  kind: string
  label: string
  description: string | null
  internal: boolean
  concurrency: number
  concurrencyKey?: (payload: unknown) => string | null | undefined
  concurrencyPerKey: number | null
  timeoutMs: number | null
  maxAttempts: number
  leaseMs: number
  mutexKey?: string | ((payload: unknown) => string | null | undefined)
  describeTarget?: (payload: unknown) => string | null | undefined
  describeResult?: (result: unknown, payload: unknown) => string | null | undefined
  describeResultTone?: (result: unknown, payload: unknown) => JobResultTone | null | undefined
  resolveCreatedBy?: (payload: unknown) => JobCreatedBy | null | undefined
  handler: (payload: unknown, ctx: JobHandlerContext) => unknown | Promise<unknown>
}

interface RunningExecution {
  jobId: string
  kind: string
  claimedBy: string
  mutexKey: string | null
  schedulerKey: string | null
  concurrencyKey: string | null
  execController: AbortController
  timeoutTimer: QueueTimerHandle | null
  heartbeat: LeaseHeartbeat | null
  cancelledByUser: boolean
  timedOut: boolean
}

let jobsServiceCounter = 0

function normalizeNonEmpty(value: unknown, label: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!trimmed) {
    throw new Error(`${label} must be a non-empty string.`)
  }
  return trimmed
}

function normalizeOptionalKey(value: string | null | undefined, label: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string, null, or undefined.`)
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizePriority(priority: number | undefined): number {
  if (priority === undefined) return 0
  if (!Number.isFinite(priority)) {
    throw new Error('Job priority must be a finite integer.')
  }
  return Math.trunc(priority)
}

function normalizeMaxAttempts(value: number | undefined, fallback: number): number {
  const raw = value ?? fallback
  if (!Number.isFinite(raw) || raw < 1) {
    throw new Error('Job maxAttempts must be a positive integer.')
  }
  return Math.floor(raw)
}

function normalizeRunAt(runAt: number | undefined, fallback: number): number {
  const raw = runAt ?? fallback
  if (!Number.isFinite(raw)) {
    throw new Error('Job runAt must be a finite epoch millisecond timestamp.')
  }
  return Math.floor(raw)
}

function serializeJson(value: unknown, label: string): string {
  const encoded = JSON.stringify(value === undefined ? null : value)
  if (typeof encoded !== 'string') {
    throw new Error(`Job ${label} must be JSON-serializable.`)
  }
  return encoded
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return null
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return raw
  }
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value)
}

function serializeCreatedBy(createdBy?: JobCreatedBy): {
  kind: 'bot' | 'user' | 'system'
  botId: string | null
  name: string | null
} {
  const actor = normalizeJobCreatedBy(createdBy)
  if (actor.kind === 'bot') {
    const safeName = actor.botName ? redact(actor.botName).trim() : ''
    return { kind: 'bot', botId: actor.botId, name: safeName || null }
  }
  if (actor.kind === 'user') {
    return { kind: 'user', botId: null, name: null }
  }
  const safeSource = actor.source ? redact(actor.source).trim() : ''
  return { kind: 'system', botId: null, name: safeSource || null }
}

function sanitizeOptionalActorLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = redact(value).replace(/\s+/g, ' ').trim()
  return cleaned || undefined
}

function deriveLegacyWorkflowCreatedBy(
  db: SqliteDatabase,
  runId: string,
  resolveBotName?: (botId: string) => string | null | undefined,
): JobCreatedBy | null {
  try {
    const row = db
      .prepare(`
        SELECT r.trigger, r.run_as_bot_id, w.author_kind, w.author_bot_id
        FROM workflow_runs r
        LEFT JOIN workflows w ON w.id = r.workflow_id
        WHERE r.id = ?
      `)
      .get(runId)
    if (!row) return null

    let triggerKind: string | undefined
    let actorBotId: string | undefined
    if (typeof row.trigger === 'string' && row.trigger.trim()) {
      try {
        const parsed = JSON.parse(row.trigger) as Record<string, unknown>
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.kind === 'string') triggerKind = parsed.kind
          if (typeof parsed.actorBotId === 'string' && parsed.actorBotId.trim()) {
            actorBotId = parsed.actorBotId.trim()
          }
        }
      } catch {
        // Ignore malformed legacy trigger JSON.
      }
    }

    const withBotName = (botId: string): JobCreatedBy => {
      const resolvedName = sanitizeOptionalActorLabel(resolveBotName?.(botId))
      return resolvedName ? { kind: 'bot', botId, botName: resolvedName } : { kind: 'bot', botId }
    }

    if (actorBotId) return withBotName(actorBotId)
    const runAsBotId = typeof row.run_as_bot_id === 'string' ? row.run_as_bot_id.trim() : ''
    if (runAsBotId) return withBotName(runAsBotId)
    const authorKind = typeof row.author_kind === 'string' ? row.author_kind.trim() : ''
    const authorBotId = typeof row.author_bot_id === 'string' ? row.author_bot_id.trim() : ''
    if (authorKind === 'bot' && authorBotId) return withBotName(authorBotId)
    if (triggerKind === 'manual' || triggerKind === 'action' || triggerKind === 'rerun') {
      return { kind: 'user' }
    }
    return { kind: 'system' }
  } catch {
    return null
  }
}

function matchesSummarySearch(summary: JobSummary, needle: string): boolean {
  const fields: Array<string | null | undefined> = [
    summary.id,
    summary.kind,
    summary.label,
    summary.description,
    summary.target,
    summary.resultSummary,
    summary.lastError,
    summary.uniqueKey,
    summary.schedulerKey,
    summary.mutexKey,
    summary.createdBy.kind,
    summary.createdBy.kind === 'bot' ? summary.createdBy.botId : undefined,
    summary.createdBy.kind === 'bot' ? summary.createdBy.botName : undefined,
    summary.createdBy.kind === 'system' ? summary.createdBy.source : undefined,
    formatJobCreatedBy(summary.createdBy),
  ]
  for (const field of fields) {
    if (typeof field === 'string' && field.toLowerCase().includes(needle)) {
      return true
    }
  }
  return false
}

function compareNullableNumber(a: number | null, b: number | null, dir: number): number {
  if (a === null && b === null) return 0
  if (a === null) return 1
  if (b === null) return -1
  return (a - b) * dir
}

function compareJobSummaries(a: JobSummary, b: JobSummary, sortBy: JobSortField, sortDir: JobSortDirection): number {
  const dir = sortDir === 'asc' ? 1 : -1
  let cmp = 0
  switch (sortBy) {
    case 'createdAt':
      cmp = (a.createdAt - b.createdAt) * dir
      break
    case 'updatedAt':
      cmp = (a.updatedAt - b.updatedAt) * dir
      break
    case 'startedAt':
      cmp = compareNullableNumber(a.startedAt, b.startedAt, dir)
      break
    case 'finishedAt':
      cmp = compareNullableNumber(a.finishedAt, b.finishedAt, dir)
      break
    case 'runAt':
      cmp = (a.runAt - b.runAt) * dir
      break
    case 'priority':
      cmp = (a.priority - b.priority) * dir
      break
    case 'attempts':
      cmp = (a.attempts - b.attempts) * dir
      break
    case 'state':
      cmp = a.state.localeCompare(b.state) * dir
      break
    case 'kind':
      cmp = a.kind.localeCompare(b.kind) * dir
      break
  }
  if (cmp !== 0) return cmp
  return a.id.localeCompare(b.id)
}

function rawRowToJobRecord<TPayload = unknown, TResult = unknown>(
  row: Record<string, unknown>,
  resolveCreatedBy: (row: Record<string, unknown>, kind: string, payload: unknown) => JobCreatedBy,
): JobRecord<TPayload, TResult> {
  const state: JobState = isJobState(row.state) ? row.state : 'queued'
  const kind = String(row.kind)
  const payload = parseJson(row.payload) as TPayload
  return {
    id: String(row.id),
    kind,
    payload,
    uniqueKey: nullableString(row.unique_key),
    schedulerKey: nullableString(row.scheduler_key),
    mutexKey: nullableString(row.mutex_key),
    state,
    priority: Number(row.priority ?? 0),
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? DEFAULT_JOB_MAX_ATTEMPTS),
    runAt: Number(row.run_at),
    startedAt: nullableNumber(row.started_at),
    finishedAt: nullableNumber(row.finished_at),
    lastError: nullableString(row.last_error),
    result: row.result === null || row.result === undefined ? null : (parseJson(row.result) as TResult),
    leaseUntil: nullableNumber(row.lease_until),
    claimedBy: nullableString(row.claimed_by),
    createdBy: resolveCreatedBy(row, kind, payload),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

function truncateText(text: string, maxLen = 200): string {
  const trimmed = text.trim().replace(/\s+/g, ' ')
  if (trimmed.length <= maxLen) return trimmed
  return `${trimmed.slice(0, maxLen - 1)}…`
}

function deriveFallbackTarget(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const rec = payload as Record<string, unknown>

  const botName = typeof rec.botName === 'string' && rec.botName.trim() ? rec.botName.trim() : null
  const fileName =
    typeof rec.filename === 'string' && rec.filename.trim()
      ? rec.filename.trim()
      : typeof rec.fileName === 'string' && rec.fileName.trim()
        ? rec.fileName.trim()
        : null
  if (botName && fileName) return truncateText(`${botName} · ${fileName}`)

  for (const key of ['target', 'label', 'title', 'name', 'repoName', 'filename', 'fileName', 'botName', 'sessionName', 'workflowName']) {
    const val = rec[key]
    if (typeof val === 'string' && val.trim()) return truncateText(val)
  }
  return null
}

function deriveFallbackResultSummary(result: unknown): string | null {
  if (result === null || result === undefined) return null
  if (typeof result === 'string') return result.trim() ? truncateText(result) : null
  if (typeof result === 'number' || typeof result === 'boolean') return String(result)
  if (typeof result === 'object' && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>
    if (rec.skipped === true) {
      const reason = typeof rec.reason === 'string' && rec.reason.trim() ? rec.reason.trim() : null
      return reason ? truncateText(`Skipped: ${reason}`) : 'Skipped'
    }
    if (typeof rec.summary === 'string' && rec.summary.trim()) return truncateText(rec.summary)
    if (typeof rec.message === 'string' && rec.message.trim()) return truncateText(rec.message)
  }
  try {
    return truncateText(JSON.stringify(result))
  } catch {
    return null
  }
}

function emptyRecoveryResult(): JobRecoveryResult {
  return {
    recovered: 0,
    failed: 0,
    superseded: 0,
    recoveredJobs: [],
    failedJobs: [],
  }
}

function isUniqueConstraintError(error: unknown, columnHint?: string): boolean {
  if (!(error instanceof Error)) return false
  const msg = error.message
  if (!/UNIQUE constraint failed/i.test(msg)) return false
  return columnHint ? msg.includes(columnHint) : true
}

/**
 * Create the durable Background Jobs service backed by `jobs` in `opengit.sqlite`.
 */
export function createJobsService(options: CreateJobsServiceOptions): JobsService {
  const now = options.now ?? Date.now
  const timers = options.timers ?? defaultQueueTimers()
  const manual = options.manual === true
  const globalConcurrency =
    options.globalConcurrency !== undefined &&
    Number.isFinite(options.globalConcurrency) &&
    options.globalConcurrency >= 1
      ? Math.floor(options.globalConcurrency)
      : DEFAULT_JOB_GLOBAL_CONCURRENCY
  const defaultMaxAttempts = normalizeMaxAttempts(options.defaultMaxAttempts, DEFAULT_JOB_MAX_ATTEMPTS)
  const defaultLeaseMs =
    options.defaultLeaseMs !== undefined &&
    Number.isFinite(options.defaultLeaseMs) &&
    options.defaultLeaseMs >= 1
      ? Math.floor(options.defaultLeaseMs)
      : DEFAULT_JOB_LEASE_MS
  const autoExtendLease = options.autoExtendLease !== false
  const retentionEnabled = options.retention?.enabled !== false
  const retentionMaxAgeMs = options.retention?.maxAgeMs ?? DEFAULT_JOB_RETENTION_MAX_AGE_MS
  const retentionMaxPerKind = options.retention?.maxPerKind ?? DEFAULT_JOB_RETENTION_MAX_PER_KIND
  const retentionIntervalMs =
    options.retention?.intervalMs !== undefined &&
    Number.isFinite(options.retention.intervalMs) &&
    options.retention.intervalMs > 0
      ? Math.floor(options.retention.intervalMs)
      : DEFAULT_JOB_RETENTION_INTERVAL_MS
  const recordFailureErrors = options.recordFailureErrors !== false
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

  jobsServiceCounter += 1
  const instancePrefix = `jobsvc${jobsServiceCounter}`
  let claimSeq = 0

  const handlers = new Map<string, NormalizedHandler>()
  const warnedUnknownKinds = new Set<string>()
  const runningExecutions = new Map<string, RunningExecution>()
  const externalListeners = new Set<JobChangeListener>()
  if (options.onJobChange) externalListeners.add(options.onJobChange)

  let started = false
  let shutDown = false
  let retentionTimer: QueueTimerHandle | null = null

  function tryGetDb(): SqliteDatabase | null {
    if (shutDown) return null
    return options.db ?? options.sharedDb?.getRawDb() ?? null
  }

  function enrichCreatedBy(actor: JobCreatedBy): JobCreatedBy {
    const normalized = normalizeJobCreatedBy(actor)
    if (normalized.kind === 'bot') {
      const liveName = sanitizeOptionalActorLabel(options.resolveBotName?.(normalized.botId))
      const storedName = sanitizeOptionalActorLabel(normalized.botName)
      const effectiveName = liveName ?? storedName
      return effectiveName
        ? { kind: 'bot', botId: normalized.botId, botName: effectiveName }
        : { kind: 'bot', botId: normalized.botId }
    }
    if (normalized.kind === 'system') {
      const safeSource = sanitizeOptionalActorLabel(normalized.source)
      return safeSource ? { kind: 'system', source: safeSource } : { kind: 'system' }
    }
    return normalized
  }

  function resolveCreatedByFromRow(row: Record<string, unknown>, kind: string, payload: unknown): JobCreatedBy {
    const rawKind = row.created_by_kind
    if (isJobCreatedByKind(rawKind)) {
      if (rawKind === 'bot') {
        const botId = nullableString(row.created_by_bot_id)?.trim() ?? ''
        if (botId) {
          const storedName = sanitizeOptionalActorLabel(row.created_by_name)
          return enrichCreatedBy(storedName ? { kind: 'bot', botId, botName: storedName } : { kind: 'bot', botId })
        }
      } else if (rawKind === 'user') {
        return { kind: 'user' }
      } else if (rawKind === 'system') {
        const source = sanitizeOptionalActorLabel(row.created_by_name)
        return source ? { kind: 'system', source } : { kind: 'system' }
      }
    }

    // Legacy row (NULL creator columns): best-effort derivation from registered handler or payload/workflow records.
    const def = handlers.get(kind)
    if (def?.resolveCreatedBy) {
      try {
        const derived = def.resolveCreatedBy(payload)
        if (derived) return enrichCreatedBy(derived)
      } catch {
        // Fall through to generic legacy derivation.
      }
    }

    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const rec = payload as Record<string, unknown>
      if (kind === 'workflow.advance' && typeof rec.runId === 'string' && rec.runId.trim()) {
        const db = tryGetDb()
        if (db) {
          const derived = deriveLegacyWorkflowCreatedBy(db, rec.runId.trim(), options.resolveBotName)
          if (derived) return enrichCreatedBy(derived)
        }
      }
      if (typeof rec.botId === 'string' && rec.botId.trim()) {
        const botId = rec.botId.trim()
        const payloadBotName = sanitizeOptionalActorLabel(rec.botName)
        return enrichCreatedBy(
          payloadBotName ? { kind: 'bot', botId, botName: payloadBotName } : { kind: 'bot', botId },
        )
      }
    }

    return { kind: 'system' }
  }

  function rowToJobRecord<TPayload = unknown, TResult = unknown>(
    row: Record<string, unknown>,
  ): JobRecord<TPayload, TResult> {
    return rawRowToJobRecord<TPayload, TResult>(row, resolveCreatedByFromRow)
  }

  function requireDbForWrite(): SqliteDatabase {
    if (shutDown) {
      throw new Error('Background jobs service has shut down.')
    }
    const db = tryGetDb()
    if (!db) {
      const degraded = options.sharedDb?.getDegraded()
      if (degraded) {
        throw new Error(`opengit database is unavailable (degraded mode, writes disabled): ${degraded.message}`)
      }
      throw new Error('Background jobs database is unavailable.')
    }
    return db
  }

  function resolveHandlerMutexKey(kind: string, payload: unknown, explicitMutexKey: string | null | undefined): string | null {
    if (explicitMutexKey !== undefined) {
      return normalizeOptionalKey(explicitMutexKey, 'mutexKey')
    }
    const def = handlers.get(kind)
    if (!def?.mutexKey) return null
    if (typeof def.mutexKey === 'function') {
      return normalizeOptionalKey(def.mutexKey(payload), 'mutexKey')
    }
    return normalizeOptionalKey(def.mutexKey, 'mutexKey')
  }

  function resolveHandlerConcurrencyKey(def: NormalizedHandler | undefined, payload: unknown): string | null {
    if (!def?.concurrencyKey || def.concurrencyPerKey === null) return null
    try {
      const raw = def.concurrencyKey(payload)
      if (typeof raw !== 'string') return null
      const trimmed = raw.trim()
      return trimmed.length > 0 ? trimmed : null
    } catch {
      return null
    }
  }

  function getRunningCoordinationKeys(db: SqliteDatabase): {
    mutexKeys: Set<string>
    schedulerKeys: Set<string>
    concurrencyCounts: Map<string, number>
  } {
    const mutexKeys = new Set<string>()
    const schedulerKeys = new Set<string>()
    const concurrencyCounts = new Map<string, number>()
    const countedIds = new Set<string>()
    const rows = db
      .prepare("SELECT id, kind, payload, mutex_key, scheduler_key FROM jobs WHERE state = 'running'")
      .all()
    for (const row of rows) {
      const id = String(row.id)
      const kind = String(row.kind)
      countedIds.add(id)
      if (typeof row.mutex_key === 'string' && row.mutex_key) mutexKeys.add(row.mutex_key)
      if (typeof row.scheduler_key === 'string' && row.scheduler_key) schedulerKeys.add(row.scheduler_key)
      const def = handlers.get(kind)
      const cKey = resolveHandlerConcurrencyKey(def, parseJson(row.payload))
      if (cKey) {
        const scoped = `${kind}\0${cKey}`
        concurrencyCounts.set(scoped, (concurrencyCounts.get(scoped) ?? 0) + 1)
      }
    }
    for (const exec of runningExecutions.values()) {
      if (exec.mutexKey) mutexKeys.add(exec.mutexKey)
      if (exec.schedulerKey) schedulerKeys.add(exec.schedulerKey)
      if (!countedIds.has(exec.jobId) && exec.concurrencyKey) {
        const scoped = `${exec.kind}\0${exec.concurrencyKey}`
        concurrencyCounts.set(scoped, (concurrencyCounts.get(scoped) ?? 0) + 1)
      }
    }
    return { mutexKeys, schedulerKeys, concurrencyCounts }
  }

  function toJobSummary(
    job: JobRecord,
    runningKeys: { mutexKeys: Set<string>; schedulerKeys: Set<string>; concurrencyCounts: Map<string, number> },
    currentNow: number,
  ): JobSummary {
    const def = handlers.get(job.kind)
    let target: string | null = null
    if (def?.describeTarget) {
      try {
        const described = def.describeTarget(job.payload)
        target = typeof described === 'string' && described.trim() ? truncateText(described) : null
      } catch {
        target = deriveFallbackTarget(job.payload)
      }
    } else {
      target = deriveFallbackTarget(job.payload)
    }

    let resultSummary: string | null = null
    let resultTone: JobResultTone = 'default'
    if (job.result !== null && job.result !== undefined) {
      if (def?.describeResult) {
        try {
          const described = def.describeResult(job.result, job.payload)
          resultSummary = typeof described === 'string' && described.trim() ? truncateText(described) : null
        } catch {
          resultSummary = deriveFallbackResultSummary(job.result)
        }
      } else {
        resultSummary = deriveFallbackResultSummary(job.result)
      }
      if (def?.describeResultTone) {
        try {
          const tone = def.describeResultTone(job.result, job.payload)
          if (tone === 'warning' || tone === 'danger' || tone === 'default') {
            resultTone = tone
          }
        } catch {
          resultTone = 'default'
        }
      }
    }

    let waitingReason: JobWaitingReason | null = null
    if (job.state === 'queued') {
      if (!def) {
        waitingReason = { type: 'unknown-kind', kind: job.kind }
      } else if (job.runAt > currentNow) {
        waitingReason = { type: 'scheduled', runAt: job.runAt }
      } else if (job.mutexKey && runningKeys.mutexKeys.has(job.mutexKey)) {
        waitingReason = { type: 'mutex', mutexKey: job.mutexKey }
      } else if (job.schedulerKey && runningKeys.schedulerKeys.has(job.schedulerKey)) {
        waitingReason = { type: 'scheduler', schedulerKey: job.schedulerKey }
      } else if (def.concurrencyPerKey !== null) {
        const cKey = resolveHandlerConcurrencyKey(def, job.payload)
        if (cKey) {
          const activeCount = runningKeys.concurrencyCounts.get(`${job.kind}\0${cKey}`) ?? 0
          if (activeCount >= def.concurrencyPerKey) {
            waitingReason = { type: 'concurrency', key: cKey, limit: def.concurrencyPerKey }
          }
        }
      }
    }

    return {
      id: job.id,
      kind: job.kind,
      label: def?.label ?? job.kind,
      description: def?.description ?? null,
      internal: def?.internal === true,
      target,
      uniqueKey: job.uniqueKey,
      schedulerKey: job.schedulerKey,
      mutexKey: job.mutexKey,
      state: job.state,
      priority: job.priority,
      attempts: job.attempts,
      maxAttempts: job.maxAttempts,
      runAt: job.runAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      lastError: job.lastError,
      resultSummary,
      resultTone,
      waitingReason,
      createdBy: job.createdBy,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    }
  }

  function buildFilterClauses(filter: {
    states?: readonly JobState[]
    kinds?: readonly string[]
    includeInternal?: boolean
    createdByKind?: JobCreatedBy['kind']
    createdByBotId?: string
  }): { clauses: string[]; params: unknown[]; empty: boolean } {
    const clauses: string[] = []
    const params: unknown[] = []

    if (filter.states && filter.states.length > 0) {
      const validStates = filter.states.filter(isJobState)
      if (validStates.length === 0) return { clauses, params, empty: true }
      clauses.push(`state IN (${validStates.map(() => '?').join(', ')})`)
      params.push(...validStates)
    }

    if (filter.kinds && filter.kinds.length > 0) {
      const validKinds = filter.kinds.map((k) => k.trim()).filter(Boolean)
      if (validKinds.length === 0) return { clauses, params, empty: true }
      clauses.push(`kind IN (${validKinds.map(() => '?').join(', ')})`)
      params.push(...validKinds)
    }

    if (filter.includeInternal === false) {
      const internalKinds: string[] = []
      for (const def of handlers.values()) {
        if (def.internal) internalKinds.push(def.kind)
      }
      if (internalKinds.length > 0) {
        clauses.push(`kind NOT IN (${internalKinds.map(() => '?').join(', ')})`)
        params.push(...internalKinds)
      }
    }

    // Use indexed created_by_* columns while keeping legacy rows (created_by_kind IS NULL) eligible for derived matching.
    if (filter.createdByKind && isJobCreatedByKind(filter.createdByKind)) {
      clauses.push('(created_by_kind = ? OR created_by_kind IS NULL)')
      params.push(filter.createdByKind)
    }
    if (filter.createdByBotId && filter.createdByBotId.trim()) {
      clauses.push('(created_by_bot_id = ? OR created_by_kind IS NULL)')
      params.push(filter.createdByBotId.trim())
    }

    return { clauses, params, empty: false }
  }

  function matchesCreatedByFilter(
    createdBy: JobCreatedBy,
    filter: { createdByKind?: JobCreatedBy['kind']; createdByBotId?: string },
  ): boolean {
    if (filter.createdByKind && createdBy.kind !== filter.createdByKind) return false
    const targetBotId = filter.createdByBotId?.trim()
    if (targetBotId) {
      if (createdBy.kind !== 'bot' || createdBy.botId !== targetBotId) return false
    }
    return true
  }

  function queryJobs(db: SqliteDatabase, listOptions: JobListOptions = {}): JobRecord[] {
    const built = buildFilterClauses(listOptions)
    if (built.empty) return []

    const limit =
      listOptions.limit !== undefined && Number.isFinite(listOptions.limit) && listOptions.limit >= 1
        ? Math.floor(listOptions.limit)
        : DEFAULT_JOB_LIST_LIMIT

    const needsCreatedByPostFilter = Boolean(listOptions.createdByKind || listOptions.createdByBotId?.trim())
    const where = built.clauses.length > 0 ? `WHERE ${built.clauses.join(' AND ')}` : ''
    const sqlLimit = needsCreatedByPostFilter ? '' : 'LIMIT ?'
    const queryParams = needsCreatedByPostFilter ? built.params : [...built.params, limit]
    const rows = db
      .prepare(`
        SELECT *
        FROM jobs
        ${where}
        ORDER BY
          CASE state
            WHEN 'running' THEN 0
            WHEN 'queued' THEN 1
            ELSE 2
          END ASC,
          CASE WHEN state = 'running' THEN COALESCE(started_at, created_at) END ASC,
          CASE WHEN state = 'queued' THEN -priority END ASC,
          CASE WHEN state = 'queued' THEN run_at END ASC,
          CASE WHEN state = 'queued' THEN created_at END ASC,
          CASE WHEN state NOT IN ('running', 'queued') THEN -COALESCE(finished_at, updated_at) END ASC,
          id ASC
        ${sqlLimit}
      `)
      .all(...queryParams)
    const records = rows.map((row) => rowToJobRecord(row))
    if (!needsCreatedByPostFilter) return records
    return records.filter((rec) => matchesCreatedByFilter(rec.createdBy, listOptions)).slice(0, limit)
  }

  function buildSummaries(db: SqliteDatabase, listOptions?: JobListOptions): JobSummary[] {
    const currentNow = now()
    const runningKeys = getRunningCoordinationKeys(db)
    const records = queryJobs(db, listOptions)
    return records.map((job) => toJobSummary(job, runningKeys, currentNow))
  }

  function runQuerySummaries(db: SqliteDatabase, queryOptions: JobQueryOptions = {}): JobQueryResult {
    const limit =
      queryOptions.limit !== undefined && Number.isFinite(queryOptions.limit)
        ? Math.max(1, Math.min(100, Math.floor(queryOptions.limit)))
        : 20
    const offset =
      queryOptions.offset !== undefined && Number.isFinite(queryOptions.offset)
        ? Math.max(0, Math.floor(queryOptions.offset))
        : 0
    const sortBy: JobSortField =
      queryOptions.sortBy && isJobSortField(queryOptions.sortBy) ? queryOptions.sortBy : 'updatedAt'
    const sortDir: JobSortDirection = queryOptions.sortDir === 'asc' ? 'asc' : 'desc'

    const built = buildFilterClauses({
      states: queryOptions.states,
      kinds: queryOptions.kinds,
      includeInternal: queryOptions.includeInternal ?? false,
      createdByKind: queryOptions.createdByKind,
      createdByBotId: queryOptions.createdByBotId,
    })
    if (built.empty) {
      return { jobs: [], total: 0, limit, offset, hasMore: false }
    }

    const where = built.clauses.length > 0 ? `WHERE ${built.clauses.join(' AND ')}` : ''
    const rows = db.prepare(`SELECT * FROM jobs ${where}`).all(...built.params)
    const currentNow = now()
    const runningKeys = getRunningCoordinationKeys(db)
    const needle = typeof queryOptions.search === 'string' ? queryOptions.search.trim().toLowerCase() : ''

    const matched: JobSummary[] = []
    for (const row of rows) {
      const record = rowToJobRecord(row)
      if (!matchesCreatedByFilter(record.createdBy, queryOptions)) continue
      const summary = toJobSummary(record, runningKeys, currentNow)
      if (needle && !matchesSummarySearch(summary, needle)) continue
      matched.push(summary)
    }

    matched.sort((a, b) => compareJobSummaries(a, b, sortBy, sortDir))
    const total = matched.length
    const page = matched.slice(offset, offset + limit)
    return {
      jobs: page,
      total,
      limit,
      offset,
      hasMore: offset + page.length < total,
    }
  }

  function logJobFailureToActivity(job: JobRecord, error: unknown): void {
    if (!recordFailureErrors) return
    const def = handlers.get(job.kind)
    const label = def?.label ?? job.kind
    let target: string | null = null
    try {
      const described = def?.describeTarget?.(job.payload)
      target = typeof described === 'string' && described.trim() ? truncateText(described) : deriveFallbackTarget(job.payload)
    } catch {
      target = deriveFallbackTarget(job.payload)
    }
    const detail = target ? `${target} (${job.id})` : `${job.kind} (${job.id})`
    const err = error ?? new Error(job.lastError || `Background job ${job.kind} failed`)
    try {
      reportActivityError({
        label: `Background job failed: ${label}`,
        detail,
        error: err,
      })
    } catch (activityErr) {
      log.warn('failed to record background job activity error', { id: job.id, kind: job.kind, error: activityErr })
    }
  }

  function emitTransitions(
    db: SqliteDatabase | null,
    transitions: ReadonlyArray<{ type: JobEventType; job: JobRecord; previousState: JobState | null }>,
    forceBroadcast = false,
  ): void {
    if (transitions.length === 0 && !forceBroadcast) return

    const currentNow = now()
    const runningKeys = db
      ? getRunningCoordinationKeys(db)
      : { mutexKeys: new Set<string>(), schedulerKeys: new Set<string>(), concurrencyCounts: new Map<string, number>() }
    let lastEvent: JobChangeEvent | undefined

    for (const item of transitions) {
      const summary = toJobSummary(item.job, runningKeys, currentNow)
      const event: JobChangeEvent = {
        type: item.type,
        job: summary,
        previousState: item.previousState,
        at: currentNow,
      }
      lastEvent = event

      if (options.eventBus) {
        try {
          options.eventBus.publish('job.changed', event)
        } catch (error) {
          log.warn('job event bus bridge publish failed', { type: event.type, id: item.job.id, error })
        }
      }

      if (externalListeners.size > 0) {
        for (const listener of [...externalListeners]) {
          try {
            listener(event)
          } catch (error) {
            log.warn('job change listener threw', { type: event.type, id: item.job.id, error })
          }
        }
      }
    }

    if (options.onChanged && db && !shutDown) {
      try {
        const summaries = buildSummaries(db)
        options.onChanged({
          jobs: summaries,
          ...(lastEvent ? { event: lastEvent } : {}),
        })
      } catch (error) {
        log.warn('jobs onChanged broadcast failed', { error })
      }
    }
  }

  /**
   * Requeue a `running` row back to `queued`, or supersede it as `cancelled` if
   * another `queued` job already occupies its `scheduler_key` slot.
   * Must be called inside an active `BEGIN IMMEDIATE` transaction.
   */
  function requeueRunningRowTx(
    db: SqliteDatabase,
    row: JobRecord,
    params: {
      runAt: number
      decrementAttempt?: boolean
      clearStartedAt?: boolean
      lastError?: string | null
      keepExistingError?: boolean
      supersededReason: string
      currentNow: number
      requireClaimedBy?: string
    },
  ): { job: JobRecord; superseded: boolean } | null {
    const whereClause = params.requireClaimedBy
      ? "WHERE id = ? AND state = 'running' AND claimed_by = ?"
      : "WHERE id = ? AND state = 'running'"
    const whereArgs = params.requireClaimedBy ? [row.id, params.requireClaimedBy] : [row.id]

    if (row.schedulerKey) {
      const existingQueued = db
        .prepare("SELECT id, run_at FROM jobs WHERE scheduler_key = ? AND state = 'queued' AND id != ?")
        .get(row.schedulerKey, row.id)
      if (existingQueued) {
        const res = db
          .prepare(`
            UPDATE jobs
            SET state = 'cancelled',
                finished_at = ?,
                last_error = COALESCE(?, last_error),
                lease_until = NULL,
                claimed_by = NULL,
                updated_at = ?
            ${whereClause}
          `)
          .run(params.currentNow, params.supersededReason, params.currentNow, ...whereArgs)
        if (res.changes === 0) return null
        const updated = db.prepare('SELECT * FROM jobs WHERE id = ?').get(row.id)
        return updated ? { job: rowToJobRecord(updated), superseded: true } : null
      }
    }

    const attemptsExpr = params.decrementAttempt ? 'MAX(0, attempts - 1)' : 'attempts'
    const startedExpr = params.clearStartedAt ? 'NULL' : 'started_at'
    const errorExpr = params.keepExistingError ? 'COALESCE(NULLIF(last_error, \'\'), ?)' : '?'
    const res = db
      .prepare(`
        UPDATE jobs
        SET state = 'queued',
            attempts = ${attemptsExpr},
            run_at = ?,
            started_at = ${startedExpr},
            finished_at = NULL,
            last_error = ${errorExpr},
            lease_until = NULL,
            claimed_by = NULL,
            updated_at = ?
        ${whereClause}
      `)
      .run(params.runAt, params.lastError ?? null, params.currentNow, ...whereArgs)
    if (res.changes === 0) return null
    const updated = db.prepare('SELECT * FROM jobs WHERE id = ?').get(row.id)
    return updated ? { job: rowToJobRecord(updated), superseded: false } : null
  }

  /**
   * Reclaim any `running` jobs whose visibility lease has expired (`lease_until <= currentNow`).
   * Must be called inside an active `BEGIN IMMEDIATE` transaction.
   */
  function reclaimExpiredLeasesTx(
    db: SqliteDatabase,
    currentNow: number,
  ): {
    result: JobLeaseReclaimResult
    transitions: Array<{ type: JobEventType; job: JobRecord; previousState: JobState | null }>
    abortedIds: string[]
  } {
    const expiredRows = db
      .prepare(`
        SELECT *
        FROM jobs
        WHERE state = 'running' AND lease_until IS NOT NULL AND lease_until <= ?
        ORDER BY lease_until ASC, id ASC
      `)
      .all(currentNow)
      .map((row) => rowToJobRecord(row))

    const reclaimed: JobRecord[] = []
    const failed: JobRecord[] = []
    const superseded: JobRecord[] = []
    const transitions: Array<{ type: JobEventType; job: JobRecord; previousState: JobState | null }> = []
    const abortedIds: string[] = []

    for (const row of expiredRows) {
      abortedIds.push(row.id)
      if (row.attempts >= row.maxAttempts) {
        const res = db
          .prepare(`
            UPDATE jobs
            SET state = 'failed',
                finished_at = ?,
                last_error = COALESCE(NULLIF(last_error, ''), 'Job lease expired'),
                lease_until = NULL,
                claimed_by = NULL,
                updated_at = ?
            WHERE id = ? AND state = 'running'
          `)
          .run(currentNow, currentNow, row.id)
        if (res.changes > 0) {
          const updated = rowToJobRecord(db.prepare('SELECT * FROM jobs WHERE id = ?').get(row.id)!)
          failed.push(updated)
          transitions.push({ type: 'failed', job: updated, previousState: 'running' })
        }
      } else {
        const outcome = requeueRunningRowTx(db, row, {
          runAt: currentNow,
          lastError: 'Job lease expired',
          keepExistingError: true,
          supersededReason: 'Job lease expired (superseded by queued run)',
          currentNow,
        })
        if (outcome) {
          if (outcome.superseded) {
            superseded.push(outcome.job)
            transitions.push({ type: 'cancelled', job: outcome.job, previousState: 'running' })
          } else {
            reclaimed.push(outcome.job)
            transitions.push({ type: 'reclaimed', job: outcome.job, previousState: 'running' })
          }
        }
      }
    }

    return {
      result: { reclaimed, failed, superseded },
      transitions,
      abortedIds,
    }
  }

  function abortStaleExecutions(jobIds: readonly string[], reason: string): void {
    for (const id of jobIds) {
      const exec = runningExecutions.get(id)
      if (!exec) continue
      exec.heartbeat?.stop()
      exec.heartbeat = null
      if (exec.timeoutTimer !== null) {
        timers.clearTimeout(exec.timeoutTimer)
        exec.timeoutTimer = null
      }
      if (!exec.execController.signal.aborted) {
        exec.execController.abort(new Error(reason))
      }
    }
  }

  function extendJobLease(jobId: string, claimedBy: string, leaseMs: number): boolean {
    const db = tryGetDb()
    if (!db) return false
    const currentNow = now()
    const nextLeaseUntil = currentNow + Math.max(1, Math.floor(leaseMs))
    const res = withTransaction(db, () =>
      db
        .prepare(`
          UPDATE jobs
          SET lease_until = ?, updated_at = ?
          WHERE id = ? AND state = 'running' AND claimed_by = ?
        `)
        .run(nextLeaseUntil, currentNow, jobId, claimedBy),
    )
    return res.changes > 0
  }

  function claimBatch(limit: number): JobRecord[] {
    const db = tryGetDb()
    if (!db || shutDown || limit <= 0) return []

    const currentNow = now()
    const newlyWarnedKinds: string[] = []

    const txOutcome = withTransaction(db, () => {
      const reclaim = reclaimExpiredLeasesTx(db, currentNow)
      const transitions = [...reclaim.transitions]

      // Count currently running jobs by kind and collect active coordination keys.
      const runningByKind = new Map<string, number>()
      const runningByConcurrencyKey = new Map<string, number>()
      const runningMutexKeys = new Set<string>()
      const runningSchedulerKeys = new Set<string>()
      const countedRunningIds = new Set<string>()

      const runningRows = db
        .prepare("SELECT id, kind, payload, mutex_key, scheduler_key FROM jobs WHERE state = 'running'")
        .all()
      for (const row of runningRows) {
        const id = String(row.id)
        const kind = String(row.kind)
        countedRunningIds.add(id)
        runningByKind.set(kind, (runningByKind.get(kind) ?? 0) + 1)
        if (typeof row.mutex_key === 'string' && row.mutex_key) runningMutexKeys.add(row.mutex_key)
        if (typeof row.scheduler_key === 'string' && row.scheduler_key) runningSchedulerKeys.add(row.scheduler_key)
        const def = handlers.get(kind)
        const cKey = resolveHandlerConcurrencyKey(def, parseJson(row.payload))
        if (cKey) {
          const scoped = `${kind}\0${cKey}`
          runningByConcurrencyKey.set(scoped, (runningByConcurrencyKey.get(scoped) ?? 0) + 1)
        }
      }
      // Also honor in-memory executions still winding down after cancellation.
      for (const exec of runningExecutions.values()) {
        if (exec.mutexKey) runningMutexKeys.add(exec.mutexKey)
        if (exec.schedulerKey) runningSchedulerKeys.add(exec.schedulerKey)
        if (!countedRunningIds.has(exec.jobId) && exec.concurrencyKey) {
          const scoped = `${exec.kind}\0${exec.concurrencyKey}`
          runningByConcurrencyKey.set(scoped, (runningByConcurrencyKey.get(scoped) ?? 0) + 1)
        }
      }

      const candidates = db
        .prepare(`
          SELECT *
          FROM jobs
          WHERE state = 'queued' AND run_at <= ?
          ORDER BY priority DESC, run_at ASC, created_at ASC, id ASC
        `)
        .all(currentNow)
        .map((row) => rowToJobRecord(row))

      const claimed: JobRecord[] = []

      for (const candidate of candidates) {
        if (claimed.length >= limit) break

        const def = handlers.get(candidate.kind)
        if (!def) {
          if (!warnedUnknownKinds.has(candidate.kind)) {
            warnedUnknownKinds.add(candidate.kind)
            newlyWarnedKinds.push(candidate.kind)
          }
          continue
        }

        const activeForKind = runningByKind.get(candidate.kind) ?? 0
        if (activeForKind >= def.concurrency) continue

        if (candidate.mutexKey && runningMutexKeys.has(candidate.mutexKey)) continue
        if (candidate.schedulerKey && runningSchedulerKeys.has(candidate.schedulerKey)) continue

        const candidateConcurrencyKey = resolveHandlerConcurrencyKey(def, candidate.payload)
        const scopedConcurrencyKey = candidateConcurrencyKey ? `${candidate.kind}\0${candidateConcurrencyKey}` : null
        if (scopedConcurrencyKey && def.concurrencyPerKey !== null) {
          const activeForKey = runningByConcurrencyKey.get(scopedConcurrencyKey) ?? 0
          if (activeForKey >= def.concurrencyPerKey) continue
        }

        claimSeq += 1
        const claimedBy = `${instancePrefix}:${claimSeq}`
        const leaseUntil = currentNow + def.leaseMs

        const res = db
          .prepare(`
            UPDATE jobs
            SET state = 'running',
                attempts = attempts + 1,
                started_at = ?,
                finished_at = NULL,
                lease_until = ?,
                claimed_by = ?,
                updated_at = ?
            WHERE id = ? AND state = 'queued'
          `)
          .run(currentNow, leaseUntil, claimedBy, currentNow, candidate.id)
        if (res.changes === 0) continue

        const updated = rowToJobRecord(db.prepare('SELECT * FROM jobs WHERE id = ?').get(candidate.id)!)
        claimed.push(updated)
        transitions.push({ type: 'claimed', job: updated, previousState: 'queued' })

        runningByKind.set(candidate.kind, activeForKind + 1)
        if (scopedConcurrencyKey) {
          runningByConcurrencyKey.set(scopedConcurrencyKey, (runningByConcurrencyKey.get(scopedConcurrencyKey) ?? 0) + 1)
        }
        if (candidate.mutexKey) runningMutexKeys.add(candidate.mutexKey)
        if (candidate.schedulerKey) runningSchedulerKeys.add(candidate.schedulerKey)
      }

      return {
        claimed,
        transitions,
        failedFromReclaim: reclaim.result.failed,
        abortedIds: reclaim.abortedIds,
      }
    })

    for (const unknownKind of newlyWarnedKinds) {
      log.warn('skipping queued background job with unregistered kind', { kind: unknownKind })
    }
    if (txOutcome.abortedIds.length > 0) {
      abortStaleExecutions(txOutcome.abortedIds, 'Job lease expired')
    }
    for (const failedJob of txOutcome.failedFromReclaim) {
      logJobFailureToActivity(failedJob, new Error(failedJob.lastError || 'Job lease expired'))
    }
    emitTransitions(db, txOutcome.transitions)
    return txOutcome.claimed
  }

  function getNextWakeAt(): number | null {
    const db = tryGetDb()
    if (!db || shutDown) return null

    const currentNow = now()
    let earliest: number | null = null

    if (handlers.size > 0) {
      const registeredKinds = [...handlers.keys()]
      const placeholders = registeredKinds.map(() => '?').join(', ')
      const futureQueued = db
        .prepare(`
          SELECT MIN(run_at) AS next_at
          FROM jobs
          WHERE state = 'queued' AND run_at > ? AND kind IN (${placeholders})
        `)
        .get(currentNow, ...registeredKinds)
      if (futureQueued?.next_at !== null && futureQueued?.next_at !== undefined) {
        earliest = Number(futureQueued.next_at)
      }
    }

    const runningLease = db
      .prepare(`
        SELECT MIN(lease_until) AS next_lease
        FROM jobs
        WHERE state = 'running' AND lease_until IS NOT NULL
      `)
      .get()
    if (runningLease?.next_lease !== null && runningLease?.next_lease !== undefined) {
      const leaseAt = Number(runningLease.next_lease)
      earliest = earliest === null ? leaseAt : Math.min(earliest, leaseAt)
    }

    return earliest
  }

  async function processClaimedJob(job: JobRecord, loopSignal: AbortSignal): Promise<void> {
    const def = handlers.get(job.kind)
    const claimedBy = job.claimedBy ?? instancePrefix
    if (!def) {
      // Defensive fallback if handler disappeared between claim and dispatch.
      const db = tryGetDb()
      if (db) {
        const currentNow = now()
        const outcome = withTransaction(db, () =>
          requeueRunningRowTx(db, job, {
            runAt: currentNow,
            decrementAttempt: true,
            clearStartedAt: true,
            lastError: job.lastError,
            supersededReason: 'Requeued (superseded by queued run)',
            currentNow,
            requireClaimedBy: claimedBy,
          }),
        )
        if (outcome) {
          emitTransitions(db, [{ type: outcome.superseded ? 'cancelled' : 'requeued', job: outcome.job, previousState: 'running' }])
        }
      }
      return
    }

    const execController = new AbortController()
    const onLoopAbort = (): void => {
      if (!execController.signal.aborted) {
        execController.abort(loopSignal.reason ?? new Error('Background jobs service shutting down'))
      }
    }
    if (loopSignal.aborted) {
      onLoopAbort()
    } else {
      loopSignal.addEventListener('abort', onLoopAbort, { once: true })
    }

    const exec: RunningExecution = {
      jobId: job.id,
      kind: job.kind,
      claimedBy,
      mutexKey: job.mutexKey,
      schedulerKey: job.schedulerKey,
      concurrencyKey: resolveHandlerConcurrencyKey(def, job.payload),
      execController,
      timeoutTimer: null,
      heartbeat: null,
      cancelledByUser: false,
      timedOut: false,
    }
    runningExecutions.set(job.id, exec)

    if (autoExtendLease && !manual) {
      exec.heartbeat = createLeaseHeartbeat({
        leaseMs: def.leaseMs,
        timers,
        extend: () => {
          if (shutDown || exec.cancelledByUser || exec.timedOut) return false
          return extendJobLease(job.id, claimedBy, def.leaseMs)
        },
        onError: (err) => {
          log.warn('job lease heartbeat failed', { id: job.id, kind: job.kind, error: err })
        },
      })
    }

    let deferredRunAt: number | null = null
    const ctx: JobHandlerContext = {
      jobId: job.id,
      kind: job.kind,
      attempt: job.attempts,
      signal: execController.signal,
      defer(runAtOrDelayMs: number): void {
        if (!Number.isFinite(runAtOrDelayMs)) {
          throw new Error('ctx.defer(runAtOrDelayMs) requires a finite number.')
        }
        deferredRunAt =
          runAtOrDelayMs >= EPOCH_TIMESTAMP_THRESHOLD_MS
            ? Math.floor(runAtOrDelayMs)
            : now() + Math.max(0, Math.floor(runAtOrDelayMs))
      },
    }

    let timeoutReject: ((err: Error) => void) | null = null
    const timeoutMs = def.timeoutMs
    const timeoutPromise =
      timeoutMs !== null
        ? new Promise<never>((_resolve, reject) => {
            timeoutReject = reject
            exec.timeoutTimer = timers.setTimeout(() => {
              exec.timeoutTimer = null
              if (exec.cancelledByUser || shutDown) return
              exec.timedOut = true
              const err = new Error(`Job "${job.kind}" timed out after ${timeoutMs}ms`)
              if (!execController.signal.aborted) {
                execController.abort(err)
              }
              timeoutReject?.(err)
            }, timeoutMs)
          })
        : null

    try {
      const handlerPromise = Promise.resolve(def.handler(job.payload, ctx))
      if (timeoutPromise) {
        // Prevent unhandled rejection if timeout settles before handler rejects.
        handlerPromise.catch(() => undefined)
      }
      const result = timeoutPromise ? await Promise.race([handlerPromise, timeoutPromise]) : await handlerPromise

      if (exec.cancelledByUser || shutDown || loopSignal.aborted) return

      const db = tryGetDb()
      if (!db) return

      const currentNow = now()

      if (deferredRunAt !== null) {
        const outcome = withTransaction(db, () =>
          requeueRunningRowTx(db, job, {
            runAt: deferredRunAt!,
            decrementAttempt: true,
            clearStartedAt: true,
            lastError: job.lastError,
            supersededReason: 'Deferred (superseded by newer scheduled run)',
            currentNow,
            requireClaimedBy: claimedBy,
          }),
        )
        if (outcome) {
          emitTransitions(db, [
            {
              type: outcome.superseded ? 'cancelled' : 'deferred',
              job: outcome.job,
              previousState: 'running',
            },
          ])
        }
        return
      }

      const serializedResult = result === undefined ? null : serializeJson(result, 'result')
      const doneJob = withTransaction(db, () => {
        const res = db
          .prepare(`
            UPDATE jobs
            SET state = 'done',
                finished_at = ?,
                result = ?,
                last_error = NULL,
                lease_until = NULL,
                claimed_by = NULL,
                updated_at = ?
            WHERE id = ? AND state = 'running' AND claimed_by = ?
          `)
          .run(currentNow, serializedResult, currentNow, job.id, claimedBy)
        if (res.changes === 0) return null
        const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id)
        return row ? rowToJobRecord(row) : null
      })

      if (doneJob) {
        emitTransitions(db, [{ type: 'done', job: doneJob, previousState: 'running' }])
      }
    } catch (error) {
      if (exec.cancelledByUser || shutDown || (loopSignal.aborted && !exec.timedOut)) return

      const db = tryGetDb()
      if (!db) return

      const currentNow = now()
      const nonRetryable = error instanceof NonRetryableJobError
      const formattedError = formatQueueError(error)
      const exhausted = nonRetryable || job.attempts >= job.maxAttempts

      log.warn('background job handler failed', {
        id: job.id,
        kind: job.kind,
        attempt: job.attempts,
        maxAttempts: job.maxAttempts,
        nonRetryable,
        timedOut: exec.timedOut,
        error,
      })

      if (exhausted) {
        const serializedFailureResult =
          error instanceof NonRetryableJobError && error.result !== undefined
            ? serializeJson(error.result, 'result')
            : null
        const failedJob = withTransaction(db, () => {
          const res = db
            .prepare(`
              UPDATE jobs
              SET state = 'failed',
                  finished_at = ?,
                  last_error = ?,
                  result = COALESCE(?, result),
                  lease_until = NULL,
                  claimed_by = NULL,
                  updated_at = ?
              WHERE id = ? AND state = 'running' AND claimed_by = ?
            `)
            .run(currentNow, formattedError, serializedFailureResult, currentNow, job.id, claimedBy)
          if (res.changes === 0) return null
          const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id)
          return row ? rowToJobRecord(row) : null
        })

        if (failedJob) {
          logJobFailureToActivity(failedJob, error)
          emitTransitions(db, [{ type: 'failed', job: failedJob, previousState: 'running' }])
        }
      } else {
        const backoffMs = computeBackoffDelayMs(job.attempts, options.retryPolicy)
        const nextRunAt = currentNow + backoffMs
        const outcome = withTransaction(db, () =>
          requeueRunningRowTx(db, job, {
            runAt: nextRunAt,
            lastError: formattedError,
            supersededReason: `${formattedError} (superseded by queued run)`,
            currentNow,
            requireClaimedBy: claimedBy,
          }),
        )
        if (outcome) {
          emitTransitions(db, [
            {
              type: outcome.superseded ? 'cancelled' : 'requeued',
              job: outcome.job,
              previousState: 'running',
            },
          ])
        }
      }
    } finally {
      loopSignal.removeEventListener('abort', onLoopAbort)
      if (exec.timeoutTimer !== null) {
        timers.clearTimeout(exec.timeoutTimer)
        exec.timeoutTimer = null
      }
      exec.heartbeat?.stop()
      exec.heartbeat = null
      runningExecutions.delete(job.id)
      // Wake the loop so jobs waiting on this kind's concurrency, mutexKey, or schedulerKey can run.
      if (started && !shutDown && !manual) {
        workerLoop.notify()
      }
    }
  }

  const workerLoop: WorkerLoop = createWorkerLoop<JobRecord>({
    concurrency: globalConcurrency,
    now,
    timers,
    manual,
    claimBatch,
    getNextWakeAt,
    processItem: processClaimedJob,
    onError: (error) => {
      log.error('unexpected background jobs worker loop error', { error })
    },
  })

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
        const res = runPruneRetention({
          maxAgeMs: retentionMaxAgeMs,
          maxPerKind: retentionMaxPerKind,
        })
        if (res.totalDeleted > 0) {
          log.debug('pruned retained terminal background jobs', res)
        }
      } catch (error) {
        log.warn('periodic background job retention pruning failed', { error })
      }
      scheduleRetentionTimer()
    }, retentionIntervalMs)
    retentionTimer.unref?.()
  }

  function runPruneRetention(pruneOptions?: JobRetentionOptions): JobPruneResult {
    const db = requireDbForWrite()
    const maxAgeMs =
      pruneOptions?.maxAgeMs !== undefined && Number.isFinite(pruneOptions.maxAgeMs) && pruneOptions.maxAgeMs >= 0
        ? Math.floor(pruneOptions.maxAgeMs)
        : retentionMaxAgeMs
    const maxPerKind =
      pruneOptions?.maxPerKind !== undefined && Number.isFinite(pruneOptions.maxPerKind) && pruneOptions.maxPerKind >= 0
        ? Math.floor(pruneOptions.maxPerKind)
        : retentionMaxPerKind
    const cutoff = now() - maxAgeMs

    const result = withTransaction(db, () => {
      const ageRes = db
        .prepare(`
          DELETE FROM jobs
          WHERE state IN ('done', 'failed', 'cancelled')
            AND COALESCE(finished_at, updated_at) < ?
        `)
        .run(cutoff)
      const deletedByAge = Number(ageRes.changes ?? 0)

      let deletedByCount = 0
      const kinds = db
        .prepare(`
          SELECT kind
          FROM jobs
          WHERE state IN ('done', 'failed', 'cancelled')
          GROUP BY kind
          HAVING COUNT(*) > ?
        `)
        .all(maxPerKind)
        .map((row) => String(row.kind))

      for (const kind of kinds) {
        const excessRows = db
          .prepare(`
            SELECT id
            FROM jobs
            WHERE kind = ? AND state IN ('done', 'failed', 'cancelled')
            ORDER BY COALESCE(finished_at, updated_at) DESC, id DESC
            LIMIT -1 OFFSET ?
          `)
          .all(kind, maxPerKind)
          .map((row) => String(row.id))

        if (excessRows.length > 0) {
          const placeholders = excessRows.map(() => '?').join(', ')
          const delRes = db.prepare(`DELETE FROM jobs WHERE id IN (${placeholders})`).run(...excessRows)
          deletedByCount += Number(delRes.changes ?? 0)
        }
      }

      return {
        deletedByAge,
        deletedByCount,
        totalDeleted: deletedByAge + deletedByCount,
      }
    })

    if (result.totalDeleted > 0) {
      emitTransitions(db, [], true)
    }
    return result
  }

  function cancelJobById(id: string): JobRecord | null {
    const db = requireDbForWrite()
    const normalizedId = normalizeNonEmpty(id, 'Job id')

    // Abort in-flight execution first so synchronous signal listeners observe cancellation
    // before the row transitions to `cancelled`.
    const exec = runningExecutions.get(normalizedId)
    if (exec) {
      exec.cancelledByUser = true
      if (exec.timeoutTimer !== null) {
        timers.clearTimeout(exec.timeoutTimer)
        exec.timeoutTimer = null
      }
      exec.heartbeat?.stop()
      exec.heartbeat = null
      if (!exec.execController.signal.aborted) {
        exec.execController.abort(new Error('Job cancelled'))
      }
    }

    const currentNow = now()
    const outcome = withTransaction(db, () => {
      const existingRow = db.prepare('SELECT * FROM jobs WHERE id = ?').get(normalizedId)
      if (!existingRow) return null
      const existing = rowToJobRecord(existingRow)
      if (isTerminalJobState(existing.state)) {
        return { job: existing, changed: false, previousState: existing.state }
      }
      db.prepare(`
        UPDATE jobs
        SET state = 'cancelled',
            finished_at = ?,
            lease_until = NULL,
            claimed_by = NULL,
            updated_at = ?
        WHERE id = ?
      `).run(currentNow, currentNow, normalizedId)
      const updated = rowToJobRecord(db.prepare('SELECT * FROM jobs WHERE id = ?').get(normalizedId)!)
      return { job: updated, changed: true, previousState: existing.state }
    })

    if (!outcome) return null
    if (outcome.changed) {
      emitTransitions(db, [{ type: 'cancelled', job: outcome.job, previousState: outcome.previousState }])
      if (started && !shutDown && !manual) {
        workerLoop.notify()
      }
    }
    return outcome.job
  }

  const service: JobsService = {
    isDegraded(): boolean {
      return Boolean(options.sharedDb?.getDegraded())
    },
    register<TPayload = unknown, TResult = unknown>(
      kind: string,
      definition: JobKindDefinition<TPayload, TResult>,
    ): void {
      const normalizedKind = normalizeNonEmpty(kind, 'Job kind')
      if (handlers.has(normalizedKind)) {
        throw new Error(`Background job kind "${normalizedKind}" is already registered.`)
      }
      const label = normalizeNonEmpty(definition.label, 'Job label')
      if (typeof definition.handler !== 'function') {
        throw new Error(`Background job kind "${normalizedKind}" requires a handler function.`)
      }
      const concurrency =
        definition.concurrency !== undefined
          ? Math.max(1, Math.floor(definition.concurrency))
          : DEFAULT_JOB_CONCURRENCY
      const concurrencyPerKey =
        definition.concurrencyKey &&
        definition.concurrencyPerKey !== undefined &&
        Number.isFinite(definition.concurrencyPerKey) &&
        definition.concurrencyPerKey >= 1
          ? Math.floor(definition.concurrencyPerKey)
          : null
      const timeoutMs =
        definition.timeoutMs !== undefined && Number.isFinite(definition.timeoutMs) && definition.timeoutMs > 0
          ? Math.floor(definition.timeoutMs)
          : null
      const maxAttempts = normalizeMaxAttempts(definition.maxAttempts, defaultMaxAttempts)
      const leaseMs =
        definition.leaseMs !== undefined && Number.isFinite(definition.leaseMs) && definition.leaseMs >= 1
          ? Math.floor(definition.leaseMs)
          : defaultLeaseMs

      handlers.set(normalizedKind, {
        kind: normalizedKind,
        label,
        description: definition.description?.trim() ? definition.description.trim() : null,
        internal: definition.internal === true,
        concurrency,
        concurrencyKey: definition.concurrencyKey as NormalizedHandler['concurrencyKey'],
        concurrencyPerKey,
        timeoutMs,
        maxAttempts,
        leaseMs,
        mutexKey: definition.mutexKey as NormalizedHandler['mutexKey'],
        describeTarget: definition.describeTarget as NormalizedHandler['describeTarget'],
        describeResult: definition.describeResult as NormalizedHandler['describeResult'],
        describeResultTone: definition.describeResultTone as NormalizedHandler['describeResultTone'],
        resolveCreatedBy: definition.resolveCreatedBy as NormalizedHandler['resolveCreatedBy'],
        handler: definition.handler as NormalizedHandler['handler'],
      })

      warnedUnknownKinds.delete(normalizedKind)
      if (started && !shutDown && !manual) {
        workerLoop.notify()
      }
    },

    start(): JobRecoveryResult {
      if (shutDown || started) return emptyRecoveryResult()

      const db = tryGetDb()
      if (!db) {
        log.warn('background jobs service started in degraded mode (opengit.sqlite unavailable)')
        return emptyRecoveryResult()
      }

      started = true
      const currentNow = now()
      let recovery = emptyRecoveryResult()
      let recoveryTransitions: Array<{ type: JobEventType; job: JobRecord; previousState: JobState | null }> = []

      try {
        const outcome = withTransaction(db, () => {
          const runningRows = db
            .prepare("SELECT * FROM jobs WHERE state = 'running' ORDER BY created_at ASC, id ASC")
            .all()
            .map((row) => rowToJobRecord(row))

          const recoveredJobs: JobRecord[] = []
          const failedJobs: JobRecord[] = []
          let superseded = 0
          const transitions: Array<{ type: JobEventType; job: JobRecord; previousState: JobState | null }> = []

          for (const row of runningRows) {
            if (row.attempts >= row.maxAttempts) {
              const res = db
                .prepare(`
                  UPDATE jobs
                  SET state = 'failed',
                      finished_at = ?,
                      last_error = COALESCE(NULLIF(last_error, ''), 'Interrupted'),
                      lease_until = NULL,
                      claimed_by = NULL,
                      updated_at = ?
                  WHERE id = ? AND state = 'running'
                `)
                .run(currentNow, currentNow, row.id)
              if (res.changes > 0) {
                const updated = rowToJobRecord(db.prepare('SELECT * FROM jobs WHERE id = ?').get(row.id)!)
                failedJobs.push(updated)
                transitions.push({ type: 'failed', job: updated, previousState: 'running' })
              }
            } else {
              const req = requeueRunningRowTx(db, row, {
                runAt: currentNow,
                lastError: row.lastError,
                supersededReason: 'Interrupted (superseded by queued run)',
                currentNow,
              })
              if (req) {
                if (req.superseded) {
                  superseded += 1
                  transitions.push({ type: 'cancelled', job: req.job, previousState: 'running' })
                } else {
                  recoveredJobs.push(req.job)
                  transitions.push({ type: 'recovered', job: req.job, previousState: 'running' })
                }
              }
            }
          }

          return {
            recovery: {
              recovered: recoveredJobs.length,
              failed: failedJobs.length,
              superseded,
              recoveredJobs,
              failedJobs,
            },
            transitions,
          }
        })
        recovery = outcome.recovery
        recoveryTransitions = outcome.transitions
        if (recovery.recovered > 0 || recovery.failed > 0 || recovery.superseded > 0) {
          log.info('recovered orphaned background jobs on startup', {
            recovered: recovery.recovered,
            failed: recovery.failed,
            superseded: recovery.superseded,
          })
        }
      } catch (error) {
        log.error('background jobs startup recovery failed', { error })
      }

      for (const failedJob of recovery.failedJobs) {
        logJobFailureToActivity(failedJob, new Error(failedJob.lastError || 'Interrupted'))
      }
      emitTransitions(db, recoveryTransitions)

      if (retentionEnabled) {
        try {
          const pruned = runPruneRetention({
            maxAgeMs: retentionMaxAgeMs,
            maxPerKind: retentionMaxPerKind,
          })
          if (pruned.totalDeleted > 0) {
            log.debug('pruned terminal background jobs on startup', pruned)
          }
        } catch (error) {
          log.warn('startup background job retention pruning failed', { error })
        }
      }

      workerLoop.start()
      scheduleRetentionTimer()
      return recovery
    },

    enqueue<TPayload = unknown>(
      kind: string,
      payload: TPayload,
      enqueueOptions: JobEnqueueOptions = {},
    ): JobEnqueueResult<TPayload> {
      const db = requireDbForWrite()
      const normalizedKind = normalizeNonEmpty(kind, 'Job kind')
      const serializedPayload = serializeJson(payload, 'payload')
      const uniqueKey = normalizeOptionalKey(enqueueOptions.uniqueKey, 'uniqueKey')
      const mutexKey = resolveHandlerMutexKey(normalizedKind, payload, enqueueOptions.mutexKey)
      const priority = normalizePriority(enqueueOptions.priority)
      const currentNow = now()
      const runAt = normalizeRunAt(enqueueOptions.runAt, currentNow)
      const def = handlers.get(normalizedKind)
      const maxAttempts = normalizeMaxAttempts(enqueueOptions.maxAttempts, def?.maxAttempts ?? defaultMaxAttempts)
      const createdByCols = serializeCreatedBy(enqueueOptions.createdBy)

      const outcome = withTransaction(db, () => {
        if (uniqueKey !== null) {
          const existingRow = db.prepare('SELECT * FROM jobs WHERE unique_key = ?').get(uniqueKey)
          if (existingRow) {
            const existing = rowToJobRecord<TPayload>(existingRow)
            if (existing.kind !== normalizedKind) {
              throw new Error(
                `Job uniqueKey "${uniqueKey}" already exists with kind "${existing.kind}", cannot enqueue as "${normalizedKind}".`,
              )
            }
            return { job: existing, created: false }
          }
        }

        const id = generateUuidV7(currentNow)
        try {
          db.prepare(`
            INSERT INTO jobs (
              id, kind, payload, unique_key, scheduler_key, mutex_key,
              state, priority, attempts, max_attempts, run_at,
              started_at, finished_at, last_error, result,
              lease_until, claimed_by,
              created_by_kind, created_by_bot_id, created_by_name,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, NULL, ?, 'queued', ?, 0, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?)
          `).run(
            id,
            normalizedKind,
            serializedPayload,
            uniqueKey,
            mutexKey,
            priority,
            maxAttempts,
            runAt,
            createdByCols.kind,
            createdByCols.botId,
            createdByCols.name,
            currentNow,
            currentNow,
          )
        } catch (error) {
          if (uniqueKey !== null && isUniqueConstraintError(error, 'unique_key')) {
            const existingRow = db.prepare('SELECT * FROM jobs WHERE unique_key = ?').get(uniqueKey)
            if (existingRow) {
              const existing = rowToJobRecord<TPayload>(existingRow)
              if (existing.kind !== normalizedKind) {
                throw new Error(
                  `Job uniqueKey "${uniqueKey}" already exists with kind "${existing.kind}", cannot enqueue as "${normalizedKind}".`,
                )
              }
              return { job: existing, created: false }
            }
          }
          throw error
        }

        const inserted = rowToJobRecord<TPayload>(db.prepare('SELECT * FROM jobs WHERE id = ?').get(id)!)
        return { job: inserted, created: true }
      })

      if (outcome.created) {
        emitTransitions(db, [{ type: 'enqueued', job: outcome.job, previousState: null }])
        if (started && !shutDown && !manual) {
          workerLoop.notify()
        }
      }
      return outcome
    },

    schedule<TPayload = unknown>(
      kind: string,
      payload: TPayload,
      scheduleOptions: JobScheduleOptions,
    ): JobEnqueueResult<TPayload> {
      const db = requireDbForWrite()
      const normalizedKind = normalizeNonEmpty(kind, 'Job kind')
      const schedulerKey = normalizeNonEmpty(scheduleOptions.schedulerKey, 'schedulerKey')
      const serializedPayload = serializeJson(payload, 'payload')
      const mutexKey = resolveHandlerMutexKey(normalizedKind, payload, scheduleOptions.mutexKey)
      const priority = normalizePriority(scheduleOptions.priority)
      const currentNow = now()
      const runAt = normalizeRunAt(scheduleOptions.runAt, currentNow)
      const def = handlers.get(normalizedKind)
      const maxAttempts = normalizeMaxAttempts(scheduleOptions.maxAttempts, def?.maxAttempts ?? defaultMaxAttempts)
      const hasExplicitCreatedBy = scheduleOptions.createdBy !== undefined
      const createdByCols = serializeCreatedBy(scheduleOptions.createdBy)

      const outcome = withTransaction(db, () => {
        const runningSameKey = db
          .prepare("SELECT kind FROM jobs WHERE scheduler_key = ? AND state = 'running'")
          .get(schedulerKey)
        if (runningSameKey && String(runningSameKey.kind) !== normalizedKind) {
          throw new Error(
            `Job schedulerKey "${schedulerKey}" is already running with kind "${String(runningSameKey.kind)}", cannot schedule as "${normalizedKind}".`,
          )
        }

        const existingQueuedRow = db
          .prepare("SELECT * FROM jobs WHERE scheduler_key = ? AND state = 'queued'")
          .get(schedulerKey)

        if (existingQueuedRow) {
          const existing = rowToJobRecord<TPayload>(existingQueuedRow)
          if (existing.kind !== normalizedKind) {
            throw new Error(
              `Job schedulerKey "${schedulerKey}" is already queued with kind "${existing.kind}", cannot schedule as "${normalizedKind}".`,
            )
          }
          if (hasExplicitCreatedBy) {
            db.prepare(`
              UPDATE jobs
              SET payload = ?,
                  mutex_key = ?,
                  priority = ?,
                  max_attempts = ?,
                  run_at = ?,
                  created_by_kind = ?,
                  created_by_bot_id = ?,
                  created_by_name = ?,
                  updated_at = ?
              WHERE id = ? AND state = 'queued'
            `).run(
              serializedPayload,
              mutexKey,
              priority,
              maxAttempts,
              runAt,
              createdByCols.kind,
              createdByCols.botId,
              createdByCols.name,
              currentNow,
              existing.id,
            )
          } else {
            db.prepare(`
              UPDATE jobs
              SET payload = ?,
                  mutex_key = ?,
                  priority = ?,
                  max_attempts = ?,
                  run_at = ?,
                  updated_at = ?
              WHERE id = ? AND state = 'queued'
            `).run(serializedPayload, mutexKey, priority, maxAttempts, runAt, currentNow, existing.id)
          }
          const updated = rowToJobRecord<TPayload>(db.prepare('SELECT * FROM jobs WHERE id = ?').get(existing.id)!)
          return { job: updated, created: false, previousState: 'queued' as JobState }
        }

        const id = generateUuidV7(currentNow)
        db.prepare(`
          INSERT INTO jobs (
            id, kind, payload, unique_key, scheduler_key, mutex_key,
            state, priority, attempts, max_attempts, run_at,
            started_at, finished_at, last_error, result,
            lease_until, claimed_by,
            created_by_kind, created_by_bot_id, created_by_name,
            created_at, updated_at
          ) VALUES (?, ?, ?, NULL, ?, ?, 'queued', ?, 0, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?)
        `).run(
          id,
          normalizedKind,
          serializedPayload,
          schedulerKey,
          mutexKey,
          priority,
          maxAttempts,
          runAt,
          createdByCols.kind,
          createdByCols.botId,
          createdByCols.name,
          currentNow,
          currentNow,
        )
        const inserted = rowToJobRecord<TPayload>(db.prepare('SELECT * FROM jobs WHERE id = ?').get(id)!)
        return { job: inserted, created: true, previousState: null as JobState | null }
      })

      emitTransitions(db, [{ type: 'scheduled', job: outcome.job, previousState: outcome.previousState }])
      if (started && !shutDown && !manual) {
        workerLoop.notify()
      }
      return { job: outcome.job, created: outcome.created }
    },

    retry(id: string): JobRecord {
      const db = requireDbForWrite()
      const normalizedId = normalizeNonEmpty(id, 'Job id')
      const currentNow = now()

      const outcome = withTransaction(db, () => {
        const existingRow = db.prepare('SELECT * FROM jobs WHERE id = ?').get(normalizedId)
        if (!existingRow) {
          throw new Error(`Background job not found: ${normalizedId}`)
        }
        const existing = rowToJobRecord(existingRow)
        if (!isTerminalJobState(existing.state)) {
          throw new Error(`Cannot retry job "${normalizedId}" while it is ${existing.state}.`)
        }
        if (existing.schedulerKey) {
          const conflicting = db
            .prepare("SELECT id FROM jobs WHERE scheduler_key = ? AND state = 'queued' AND id != ?")
            .get(existing.schedulerKey, existing.id)
          if (conflicting) {
            throw new Error(
              `Cannot retry scheduled job "${normalizedId}": another queued job already holds schedulerKey "${existing.schedulerKey}".`,
            )
          }
        }

        db.prepare(`
          UPDATE jobs
          SET state = 'queued',
              attempts = 0,
              run_at = ?,
              started_at = NULL,
              finished_at = NULL,
              last_error = NULL,
              result = NULL,
              lease_until = NULL,
              claimed_by = NULL,
              updated_at = ?
          WHERE id = ?
        `).run(currentNow, currentNow, normalizedId)

        const updated = rowToJobRecord(db.prepare('SELECT * FROM jobs WHERE id = ?').get(normalizedId)!)
        return { job: updated, previousState: existing.state }
      })

      emitTransitions(db, [{ type: 'retried', job: outcome.job, previousState: outcome.previousState }])
      if (started && !shutDown && !manual) {
        workerLoop.notify()
      }
      return outcome.job
    },

    cancel(id: string): JobRecord | null {
      return cancelJobById(id)
    },

    cancelScheduled(schedulerKey: string, cancelOptions: { includeRunning?: boolean } = {}): JobRecord | null {
      const db = requireDbForWrite()
      const normalizedKey = normalizeNonEmpty(schedulerKey, 'schedulerKey')
      const queuedRow = db
        .prepare("SELECT id FROM jobs WHERE scheduler_key = ? AND state = 'queued'")
        .get(normalizedKey)
      let cancelled: JobRecord | null = null
      if (queuedRow) {
        cancelled = cancelJobById(String(queuedRow.id))
      }
      if (cancelOptions.includeRunning) {
        const runningRow = db
          .prepare("SELECT id FROM jobs WHERE scheduler_key = ? AND state = 'running'")
          .get(normalizedKey)
        if (runningRow) {
          const cancelledRunning = cancelJobById(String(runningRow.id))
          cancelled = cancelledRunning ?? cancelled
        }
      }
      return cancelled
    },

    cancelByUniqueKey(uniqueKey: string): JobRecord | null {
      const db = requireDbForWrite()
      const normalizedKey = normalizeNonEmpty(uniqueKey, 'uniqueKey')
      const row = db.prepare('SELECT id FROM jobs WHERE unique_key = ?').get(normalizedKey)
      if (!row) return null
      return cancelJobById(String(row.id))
    },

    list(listOptions?: JobListOptions): JobRecord[] {
      const db = tryGetDb()
      if (!db) return []
      return queryJobs(db, listOptions)
    },

    listSummaries(listOptions?: JobListOptions): JobSummary[] {
      const db = tryGetDb()
      if (!db) return []
      return buildSummaries(db, listOptions)
    },

    querySummaries(queryOptions?: JobQueryOptions): JobQueryResult {
      const db = tryGetDb()
      if (!db) {
        const limit =
          queryOptions?.limit !== undefined && Number.isFinite(queryOptions.limit)
            ? Math.max(1, Math.min(100, Math.floor(queryOptions.limit)))
            : 20
        const offset =
          queryOptions?.offset !== undefined && Number.isFinite(queryOptions.offset)
            ? Math.max(0, Math.floor(queryOptions.offset))
            : 0
        return { jobs: [], total: 0, limit, offset, hasMore: false }
      }
      return runQuerySummaries(db, queryOptions)
    },

    get(id: string): JobRecord | null {
      const db = tryGetDb()
      if (!db) return null
      const normalizedId = typeof id === 'string' ? id.trim() : ''
      if (!normalizedId) return null
      const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(normalizedId)
      return row ? rowToJobRecord(row) : null
    },

    getSummary(id: string): JobSummary | null {
      const db = tryGetDb()
      if (!db) return null
      const normalizedId = typeof id === 'string' ? id.trim() : ''
      if (!normalizedId) return null
      const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(normalizedId)
      if (!row) return null
      const record = rowToJobRecord(row)
      return toJobSummary(record, getRunningCoordinationKeys(db), now())
    },

    isInternalKind(kind: string): boolean {
      const normalized = typeof kind === 'string' ? kind.trim() : ''
      if (!normalized) return false
      return handlers.get(normalized)?.internal === true
    },

    getByUniqueKey(uniqueKey: string): JobRecord | null {
      const db = tryGetDb()
      if (!db) return null
      const normalizedKey = typeof uniqueKey === 'string' ? uniqueKey.trim() : ''
      if (!normalizedKey) return null
      const row = db.prepare('SELECT * FROM jobs WHERE unique_key = ?').get(normalizedKey)
      return row ? rowToJobRecord(row) : null
    },

    getScheduled(schedulerKey: string): JobRecord | null {
      const db = tryGetDb()
      if (!db) return null
      const normalizedKey = typeof schedulerKey === 'string' ? schedulerKey.trim() : ''
      if (!normalizedKey) return null
      const row = db
        .prepare("SELECT * FROM jobs WHERE scheduler_key = ? AND state = 'queued'")
        .get(normalizedKey)
      return row ? rowToJobRecord(row) : null
    },

    reclaimExpiredLeases(): JobLeaseReclaimResult {
      const db = requireDbForWrite()
      const currentNow = now()
      const outcome = withTransaction(db, () => reclaimExpiredLeasesTx(db, currentNow))
      if (outcome.abortedIds.length > 0) {
        abortStaleExecutions(outcome.abortedIds, 'Job lease expired')
      }
      for (const failedJob of outcome.result.failed) {
        logJobFailureToActivity(failedJob, new Error(failedJob.lastError || 'Job lease expired'))
      }
      emitTransitions(db, outcome.transitions)
      if (outcome.result.reclaimed.length > 0 && started && !shutDown && !manual) {
        workerLoop.notify()
      }
      return outcome.result
    },

    pruneRetention(pruneOptions?: JobRetentionOptions): JobPruneResult {
      return runPruneRetention(pruneOptions)
    },

    pump(): number {
      if (!started || shutDown) return 0
      return workerLoop.pump()
    },

    waitForIdle(): Promise<void> {
      return workerLoop.waitForIdle()
    },

    inFlightCount(): number {
      return workerLoop.inFlightCount()
    },

    getNextScheduledWakeAt(): number | null {
      return workerLoop.getNextScheduledWakeAt()
    },

    onJobChange(listener: JobChangeListener): () => void {
      externalListeners.add(listener)
      return () => {
        externalListeners.delete(listener)
      }
    },

    isStarted(): boolean {
      return started
    },

    shutdown(): void {
      if (shutDown) return
      const db = tryGetDb()
      shutDown = true
      started = false
      clearRetentionTimer()

      void workerLoop.stop({ abortInFlight: true, waitForInFlight: false })

      for (const exec of runningExecutions.values()) {
        if (exec.timeoutTimer !== null) {
          timers.clearTimeout(exec.timeoutTimer)
          exec.timeoutTimer = null
        }
        exec.heartbeat?.stop()
        exec.heartbeat = null
        if (!exec.execController.signal.aborted) {
          exec.execController.abort(new Error('Background jobs service shutting down'))
        }
      }

      if (db) {
        const currentNow = now()
        try {
          const transitions = withTransaction(db, () => {
            const ownedRunning = db
              .prepare("SELECT * FROM jobs WHERE state = 'running' AND claimed_by LIKE ?")
              .all(`${instancePrefix}:%`)
              .map((row) => rowToJobRecord(row))
            const results: Array<{ type: JobEventType; job: JobRecord; previousState: JobState | null }> = []
            for (const row of ownedRunning) {
              const req = requeueRunningRowTx(db, row, {
                runAt: currentNow,
                lastError: row.lastError,
                supersededReason: 'Shutdown (superseded by queued run)',
                currentNow,
              })
              if (req) {
                results.push({
                  type: req.superseded ? 'cancelled' : 'released',
                  job: req.job,
                  previousState: 'running',
                })
              }
            }
            return results
          })
          if (transitions.length > 0) {
            log.info('requeued in-flight background jobs on shutdown', { count: transitions.length })
            emitTransitions(null, transitions)
          }
        } catch (error) {
          log.warn('failed to requeue in-flight background jobs on shutdown', { error })
        }
      }

      runningExecutions.clear()
    },

    api: {
      async list(listOptions?: JobListOptions): Promise<JobSummary[]> {
        return service.listSummaries(listOptions)
      },
      async cancel(id: string): Promise<JobSummary | null> {
        const cancelled = service.cancel(id)
        if (!cancelled) return null
        const db = tryGetDb()
        const runningKeys = db
          ? getRunningCoordinationKeys(db)
          : { mutexKeys: new Set<string>(), schedulerKeys: new Set<string>(), concurrencyCounts: new Map<string, number>() }
        return toJobSummary(cancelled, runningKeys, now())
      },
      async retry(id: string): Promise<JobSummary> {
        const retried = service.retry(id)
        const db = tryGetDb()
        const runningKeys = db
          ? getRunningCoordinationKeys(db)
          : { mutexKeys: new Set<string>(), schedulerKeys: new Set<string>(), concurrencyCounts: new Map<string, number>() }
        return toJobSummary(retried, runningKeys, now())
      },
    },
  }

  return service
}
