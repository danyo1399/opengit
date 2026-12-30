/**
 * Queue/inbox-driven durable workflow engine backed by `opengit.sqlite`.
 *
 * - Workflows, revisions, actions, runs, and steps live in `opengit.sqlite` (schema v6).
 * - Every run transition arrives as a durable message on the #103 queue
 *   `workflow.inbox` (partitioned by `run:<runId>` for FIFO per-run ordering):
 *   `start`, `timer_fired`, `user.answer`, `event.match`, `pause`, `resume`, `cancel`.
 * - Each execution slice runs as a #105 `workflow.advance` background job with
 *   `mutexKey: workflow.run:<runId>` (at most one concurrent slice per run).
 * - `sleep` and `waitFor` timeouts schedule delayed `timer_fired` inbox messages
 *   via #103 `availableAt`; `waitFor` registers a durable subscription on the #104
 *   event bus (cursor-resumed across restarts) that enqueues `event.match`.
 * - Edits create new revisions; runs snapshot code + permissions + input at start.
 */
import {
  isValidEventPattern,
  type EventPattern,
  type EventTopic,
} from '../shared/events'
import { generateUuidV7 } from '../shared/uuid'
import type { JobCreatedBy } from '../shared/jobs'
import {
  isTerminalWorkflowRunStatus,
  isWorkflowAuthorKind,
  isWorkflowPlacement,
  isWorkflowRunStatus,
  normalizeWorkflowPermissions,
  resolveWorkflowOwnerDisplayName,
  WORKFLOW_ADVANCE_JOB_KIND,
  WORKFLOW_INBOX_QUEUE,
  WORKFLOW_RETENTION_MAX_AGE_MS,
  WORKFLOW_RETENTION_MAX_RUNS,
  type CreateWorkflowActionInput,
  type CreateWorkflowInput,
  type ListWorkflowRunsOptions,
  type ListWorkflowsOptions,
  type RunWorkflowOptions,
  type UpdateWorkflowActionInput,
  type UpdateWorkflowInput,
  type WorkflowActionRecord,
  type WorkflowAuthorKind,
  type WorkflowPlacement,
  type WorkflowRecord,
  type WorkflowRevisionRecord,
  type WorkflowRunDetail,
  type WorkflowRunRecord,
  type WorkflowRunStatus,
  type WorkflowStepKind,
  type WorkflowStepRecord,
  type WorkflowStepStatus,
  type WorkflowTrigger,
  type WorkflowWaitState,
  type WorkflowsApi,
  type WorkflowsChangedPayload,
} from '../shared/workflows'
import { recordActivityError } from './activity'
import type { SharedOpengitDb } from './db/opengitDb'
import { withTransaction, type SqliteDatabase } from './db/sqlite'
import type { DurableSubscription, EventBus } from './events'
import type { JobsService } from './jobs'
import { logger } from './log'
import { redact } from './logFile'
import type { QueuesService } from './queues'
import {
  defaultBotProfileIdentity,
  type BotProfileIdentity,
  type ToolAuditSink,
  type ToolCatalog,
} from './toolCatalog'
import {
  emptyWorkflowJournalMeta,
  executeWorkflowSlice,
  parseWorkflowJournalMeta,
  validateWorkflowCode,
  type WorkflowJournalMeta,
  type WorkflowSliceLimits,
} from './workflowSandbox'

const log = logger('workflows')

/** Safe, non-secret display metadata carried on `workflow.advance` background job payloads. */
export interface WorkflowAdvanceJobPayload {
  runId: string
  workflowId?: string
  workflowName?: string
  triggerKind?: WorkflowTrigger['kind']
  actionName?: string
  placement?: WorkflowPlacement
  repoSlug?: string
  issueRef?: string
}

/** Structured outcome returned by a `workflow.advance` background job slice. */
export interface WorkflowAdvanceJobResult {
  status: string
  skipped?: boolean
  error?: string
}

function sanitizeDisplayText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = redact(value).replace(/\s+/g, ' ').trim()
  if (!cleaned) return undefined
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, maxLen - 1)}…`
}

function extractInputDisplayContext(input: unknown): { repoSlug?: string; issueRef?: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const rec = input as Record<string, unknown>
  const repoSlug = sanitizeDisplayText(rec.repoSlug, 120)

  let issueRef: string | undefined
  if (rec.issue && typeof rec.issue === 'object' && !Array.isArray(rec.issue)) {
    const issue = rec.issue as Record<string, unknown>
    const key = sanitizeDisplayText(issue.key, 48)
    if (key) {
      issueRef = key
    } else if (typeof issue.number === 'number' && Number.isFinite(issue.number) && issue.number > 0) {
      issueRef = `#${Math.trunc(issue.number)}`
    } else {
      issueRef = sanitizeDisplayText(issue.id, 48)
    }
  } else if (typeof rec.issueRef === 'string') {
    issueRef = sanitizeDisplayText(rec.issueRef, 48)
  } else if (typeof rec.issueNumber === 'number' && Number.isFinite(rec.issueNumber) && rec.issueNumber > 0) {
    issueRef = `#${Math.trunc(rec.issueNumber)}`
  }

  return {
    ...(repoSlug ? { repoSlug } : {}),
    ...(issueRef ? { issueRef } : {}),
  }
}

/** Build safe, non-secret display metadata for a `workflow.advance` background job payload. */
export function buildWorkflowAdvancePayload(
  runId: string,
  run: WorkflowRunRecord | null,
): WorkflowAdvanceJobPayload {
  if (!run) return { runId }
  const workflowName = sanitizeDisplayText(run.workflowName, 120)
  const triggerKind = run.trigger?.kind
  const actionName = triggerKind === 'action' ? sanitizeDisplayText(run.trigger.actionName, 120) : undefined
  const placement = triggerKind === 'action' ? run.trigger.placement : undefined
  const { repoSlug, issueRef } = extractInputDisplayContext(run.input)
  return {
    runId,
    workflowId: run.workflowId,
    ...(workflowName ? { workflowName } : {}),
    ...(triggerKind ? { triggerKind } : {}),
    ...(actionName ? { actionName } : {}),
    ...(placement ? { placement } : {}),
    ...(repoSlug ? { repoSlug } : {}),
    ...(issueRef ? { issueRef } : {}),
  }
}

/** Format a unique short suffix for a workflow run ID (tail characters, never the shared UUIDv7 timestamp prefix). */
export function shortWorkflowRunSuffix(runId: string): string {
  const trimmed = runId.trim()
  if (!trimmed) return ''
  return trimmed.length > 8 ? `…${trimmed.slice(-8)}` : trimmed
}

function normalizeComparableTitle(text: string): string {
  return text.toLowerCase().replace(/(?:\.{3}|…)+$/g, '').replace(/\s+/g, ' ').trim()
}

/** Format a descriptive target string for a `workflow.advance` job (with graceful legacy fallback). */
export function formatWorkflowAdvanceTarget(
  payload: WorkflowAdvanceJobPayload | null | undefined,
  fallbackRun?: WorkflowRunRecord | null,
): string {
  const runId = typeof payload?.runId === 'string' ? payload.runId.trim() : ''
  const fallback = fallbackRun ? buildWorkflowAdvancePayload(runId || fallbackRun.id, fallbackRun) : null
  const workflowName = sanitizeDisplayText(payload?.workflowName, 120) ?? fallback?.workflowName
  const actionName = sanitizeDisplayText(payload?.actionName, 120) ?? fallback?.actionName
  const repoSlug = sanitizeDisplayText(payload?.repoSlug, 120) ?? fallback?.repoSlug
  const issueRef = sanitizeDisplayText(payload?.issueRef, 48) ?? fallback?.issueRef

  const primary = workflowName || 'Workflow run'
  const parts: string[] = [primary]

  if (actionName && normalizeComparableTitle(actionName) !== normalizeComparableTitle(primary)) {
    parts.push(actionName)
  }

  if (repoSlug && issueRef) {
    parts.push(issueRef.startsWith('#') ? `${repoSlug}${issueRef}` : `${repoSlug} · ${issueRef}`)
  } else if (repoSlug) {
    parts.push(repoSlug)
  } else if (issueRef) {
    parts.push(issueRef)
  }

  const suffix = shortWorkflowRunSuffix(runId)
  if (suffix) parts.push(suffix)

  return parts.join(' · ')
}

/**
 * Resolve `createdBy` attribution for a `workflow.advance` background job:
 * 1. `trigger.actorBotId` when present
 * 2. `run.runAsBotId` when present
 * 3. Bot workflow author (`workflow.authorKind === 'bot'` -> `workflow.authorBotId`)
 * 4. `user` for manual/action/rerun runs
 * 5. `system` fallback
 */
export function resolveWorkflowAdvanceCreatedBy(
  run: Pick<WorkflowRunRecord, 'trigger' | 'runAsBotId'> | null | undefined,
  workflow: Pick<WorkflowRecord, 'authorKind' | 'authorBotId'> & { ownerBotId?: string | null } | null | undefined,
  resolveBotName?: (botId: string) => string | null | undefined,
): JobCreatedBy {
  const toBotActor = (botId: string): JobCreatedBy => {
    const trimmedId = botId.trim()
    const rawName = resolveBotName?.(trimmedId)
    const botName = typeof rawName === 'string' && rawName.trim() ? sanitizeDisplayText(rawName, 120) : undefined
    return botName ? { kind: 'bot', botId: trimmedId, botName } : { kind: 'bot', botId: trimmedId }
  }

  const actorBotId = typeof run?.trigger?.actorBotId === 'string' ? run.trigger.actorBotId.trim() : ''
  if (actorBotId) return toBotActor(actorBotId)

  const runAsBotId = typeof run?.runAsBotId === 'string' ? run.runAsBotId.trim() : ''
  if (runAsBotId) return toBotActor(runAsBotId)

  const ownerBotId = typeof workflow?.ownerBotId === 'string' ? workflow.ownerBotId.trim() : ''
  if (ownerBotId) return toBotActor(ownerBotId)

  const authorBotId =
    workflow?.authorKind === 'bot' && typeof workflow.authorBotId === 'string' ? workflow.authorBotId.trim() : ''
  if (authorBotId) return toBotActor(authorBotId)

  const triggerKind = run?.trigger?.kind
  if (triggerKind === 'manual' || triggerKind === 'action' || triggerKind === 'rerun') {
    return { kind: 'user' }
  }

  return { kind: 'system' }
}

/** Format a readable outcome summary for a `workflow.advance` job result (redacting any failure text). */
export function formatWorkflowAdvanceResult(result: unknown, fallbackError?: string | null): string | null {
  if (!result || typeof result !== 'object') return null
  const rec = result as Partial<WorkflowAdvanceJobResult>
  const status = typeof rec.status === 'string' ? rec.status.trim() : ''

  if (rec.skipped === true) {
    switch (status) {
      case 'shutdown':
        return 'Skipped (shutting down)'
      case 'degraded':
        return 'Skipped (database unavailable)'
      case 'missing':
        return 'Skipped (run not found)'
      case 'invalid':
        return 'Skipped (invalid payload)'
      case 'paused':
        return 'Skipped (workflow paused)'
      case 'waiting':
        return 'Skipped (already waiting)'
      case 'succeeded':
        return 'Skipped (already succeeded)'
      case 'failed':
        return 'Skipped (already failed)'
      case 'cancelled':
        return 'Skipped (workflow cancelled)'
      default:
        return status ? `Skipped (${status})` : 'Skipped'
    }
  }

  switch (status) {
    case 'succeeded':
      return 'Workflow succeeded'
    case 'waiting':
      return 'Waiting to resume'
    case 'paused':
      return 'Workflow paused'
    case 'cancelled':
      return 'Workflow cancelled'
    case 'aborted':
      return 'Slice interrupted'
    case 'failed': {
      const rawError = typeof rec.error === 'string' && rec.error.trim() ? rec.error : fallbackError ?? null
      const safeError = rawError ? sanitizeDisplayText(rawError, 180) : undefined
      return safeError ? `Workflow failed: ${safeError}` : 'Workflow failed'
    }
    default:
      return status || null
  }
}

export type WorkflowInboxMessage =
  | { type: 'start'; runId: string }
  | { type: 'timer_fired'; runId: string; waitSeq: number; reason?: 'sleep' | 'timeout' }
  | { type: 'user.answer'; runId: string; waitSeq?: number; answer: unknown }
  | {
      type: 'event.match'
      runId: string
      waitSeq: number
      topic: string
      eventSeq: number | null
      payload: unknown
      at: number
    }
  | { type: 'pause'; runId: string }
  | { type: 'resume'; runId: string }
  | { type: 'cancel'; runId: string }

export interface SystemWorkflowSeed {
  workflow: {
    id: string
    name: string
    description: string
    code: string
    permissions: readonly string[]
  }
  action?: {
    id: string
    name: string
    description: string
    icon?: string | null
    placement: WorkflowPlacement
    order: number
  }
}

export interface WorkflowBotContextResolver {
  (botId: string): { botId: string; botName: string; homeDir: string } | null
}

export interface CreateWorkflowsServiceOptions {
  db?: SqliteDatabase
  sharedDb?: SharedOpengitDb
  queues: QueuesService
  jobs: JobsService
  events?: EventBus
  toolCatalog: ToolCatalog
  getProfileIdentity?: () => BotProfileIdentity
  resolveBotContext?: WorkflowBotContextResolver
  systemWorkflows?: readonly SystemWorkflowSeed[]
  now?: () => number
  random?: () => number
  limits?: WorkflowSliceLimits
  retention?: {
    maxAgeMs?: number
    maxRuns?: number
  }
  onChanged?: (payload: WorkflowsChangedPayload) => void
  auditSink?: ToolAuditSink
}

export interface WorkflowsService {
  /** Register inbox consumer and `workflow.advance` job handler (call before `queues.start()` / `jobs.start()`). */
  register(): void
  /** Phase 2 startup: seed system workflows, re-attach durable `waitFor` subscriptions, recover interrupted runs, prune retention. */
  start(): void
  /** Cleanly unsubscribe durable listeners and abort active slices on app shutdown. */
  shutdown(): void
  /** Prune old terminal runs/steps according to retention limits. */
  pruneRetention(options?: { maxAgeMs?: number; maxRuns?: number }): number
  /** Push a raw inbox message for a run (exposed primarily for tests/recovery). */
  pushInbox(message: WorkflowInboxMessage, options?: { availableAt?: number; delayMs?: number }): string
  /** Wait for all currently active in-memory slices to finish. */
  waitForIdle(): Promise<void>
  /** Handle bot deletion: clear `owner_bot_id` (and matching `run_as_bot_id`) and disable workflows owned by `botId` while preserving code/history/actions. */
  onBotDeleted(botId: string): number
  /** Return the number of workflows currently owned by `botId`. */
  countByOwner(botId: string): number
  /** Synchronously list workflow runs owned by or executed as `botId` (for unified Tasks projections). */
  listRunsForBotSync(botId: string, options?: { activeOnly?: boolean; limit?: number }): WorkflowRunRecord[]
  /** Synchronously resolve a workflow run's owning / run-as bot IDs (for task change routing). */
  getRunBotAttributionSync(runId: string): { ownerBotId: string | null; runAsBotId: string | null } | null
  /** Subscribe to status transitions for a single run ID (used for bounded waits). */
  subscribeRunChanged(runId: string, listener: (status: WorkflowRunStatus) => void): () => void
  readonly api: WorkflowsApi
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value)
}

function rowToWorkflowRecord(
  row: Record<string, unknown>,
  resolveBotContext?: WorkflowBotContextResolver,
  revisionRow?: Record<string, unknown>,
): WorkflowRecord {
  const authorKind: WorkflowAuthorKind = isWorkflowAuthorKind(row.author_kind) ? row.author_kind : 'user'
  const ownerBotId = nullableString(row.owner_bot_id)
  const resolvedOwnerName = ownerBotId ? resolveBotContext?.(ownerBotId)?.botName ?? null : null
  return {
    id: String(row.id),
    name: String(row.name),
    description: typeof row.description === 'string' ? row.description : '',
    enabled: Number(row.enabled) !== 0,
    authorKind,
    authorBotId: nullableString(row.author_bot_id),
    ownerBotId,
    ownerBotName: resolveWorkflowOwnerDisplayName(ownerBotId, resolvedOwnerName),
    runAsBotId: nullableString(row.run_as_bot_id),
    sourceMessageId: nullableNumber(row.source_message_id),
    currentRevision: Number(row.current_revision ?? 1),
    code: typeof revisionRow?.code === 'string' ? revisionRow.code : typeof row.code === 'string' ? row.code : '',
    permissions: parseJsonSafe<string[]>(revisionRow?.permissions ?? row.permissions, []),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

function rowToWorkflowRevision(row: Record<string, unknown>): WorkflowRevisionRecord {
  return {
    workflowId: String(row.workflow_id),
    revision: Number(row.revision),
    code: String(row.code),
    permissions: parseJsonSafe<string[]>(row.permissions, []),
    createdAt: Number(row.created_at),
  }
}

function rowToWorkflowAction(row: Record<string, unknown>): WorkflowActionRecord {
  const authorKind: WorkflowAuthorKind = isWorkflowAuthorKind(row.author_kind) ? row.author_kind : 'user'
  const placement: WorkflowPlacement = isWorkflowPlacement(row.placement) ? row.placement : 'issue.context-menu'
  return {
    id: String(row.id),
    name: String(row.name),
    description: typeof row.description === 'string' ? row.description : '',
    icon: nullableString(row.icon),
    placement,
    workflowId: String(row.workflow_id),
    enabled: Number(row.enabled) !== 0,
    order: Number(row.sort_order ?? 0),
    authorKind,
    authorBotId: nullableString(row.author_bot_id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

function rowToWorkflowRun(row: Record<string, unknown>): WorkflowRunRecord {
  const status: WorkflowRunStatus = isWorkflowRunStatus(row.status) ? row.status : 'queued'
  return {
    id: String(row.id),
    workflowId: String(row.workflow_id),
    ...(typeof row.workflow_name === 'string' ? { workflowName: row.workflow_name } : {}),
    revision: Number(row.revision),
    codeSnapshot: String(row.code_snapshot),
    permissionsSnapshot: parseJsonSafe<string[]>(row.permissions_snapshot, []),
    runAsBotId: nullableString(row.run_as_bot_id),
    status,
    input: parseJsonSafe<unknown>(row.input, {}),
    output: row.output === null || row.output === undefined ? null : parseJsonSafe<unknown>(row.output, null),
    error: nullableString(row.error),
    trigger: parseJsonSafe<WorkflowTrigger>(row.trigger, { kind: 'manual' }),
    waitState: row.wait_state === null || row.wait_state === undefined ? null : parseJsonSafe<WorkflowWaitState | null>(row.wait_state, null),
    createdAt: Number(row.created_at),
    startedAt: nullableNumber(row.started_at),
    finishedAt: nullableNumber(row.finished_at),
    updatedAt: Number(row.updated_at),
  }
}

function rowToWorkflowStep(row: Record<string, unknown>): WorkflowStepRecord {
  const kind = (row.kind === 'step' || row.kind === 'tool_call' || row.kind === 'wait' ? row.kind : 'step') as WorkflowStepKind
  const status = (
    row.status === 'running' ||
    row.status === 'succeeded' ||
    row.status === 'failed' ||
    row.status === 'waiting' ||
    row.status === 'cancelled'
      ? row.status
      : 'running'
  ) as WorkflowStepStatus
  return {
    runId: String(row.run_id),
    seq: Number(row.seq),
    name: String(row.name),
    kind,
    status,
    toolName: nullableString(row.tool_name),
    argsSummary: nullableString(row.args_summary),
    result: row.result === null || row.result === undefined ? null : parseJsonSafe<unknown>(row.result, null),
    error: nullableString(row.error),
    attempts: Number(row.attempts ?? 1),
    startedAt: Number(row.started_at),
    finishedAt: nullableNumber(row.finished_at),
  }
}

/**
 * Create the durable code-mode workflows service on top of #103 queues, #104
 * event bus, #105 background jobs, and the shared workspace `ToolCatalog`.
 */
export function createWorkflowsService(options: CreateWorkflowsServiceOptions): WorkflowsService {
  const now = options.now ?? Date.now
  const random = options.random ?? Math.random
  const getProfileIdentity = options.getProfileIdentity ?? defaultBotProfileIdentity
  const retentionMaxAgeMs = options.retention?.maxAgeMs ?? WORKFLOW_RETENTION_MAX_AGE_MS
  const retentionMaxRuns = options.retention?.maxRuns ?? WORKFLOW_RETENTION_MAX_RUNS

  let registered = false
  let started = false
  let shutDown = false

  /** Active in-memory slice abort controllers keyed by `runId`. */
  const activeSlices = new Map<string, { controller: AbortController; controlReason: 'pause' | 'cancel' | null; promise: Promise<void> }>()
  /** Active durable #104 event subscriptions keyed by `runId`. */
  const activeWaitSubscriptions = new Map<string, { subscriberId: string; subscription: DurableSubscription }>()
  /** In-memory listeners waiting on status updates for a specific `runId`. */
  const runChangeListeners = new Map<string, Set<(status: WorkflowRunStatus) => void>>()

  function lookupOwnerBotId(workflowId: string | undefined): string | null | undefined {
    if (!workflowId) return undefined
    const db = tryGetDb()
    if (!db) return undefined
    const row = db.prepare('SELECT owner_bot_id FROM workflows WHERE id = ?').get(workflowId)
    return row ? nullableString(row.owner_bot_id) : undefined
  }

  function tryGetDb(): SqliteDatabase | null {
    if (shutDown) return null
    return options.db ?? options.sharedDb?.getRawDb() ?? null
  }

  function requireDbForWrite(): SqliteDatabase {
    if (shutDown) {
      throw new Error('Workflows service has shut down.')
    }
    const db = tryGetDb()
    if (!db) {
      const degraded = options.sharedDb?.getDegraded()
      if (degraded) {
        throw new Error(`opengit database is unavailable (degraded mode, writes disabled): ${degraded.message}`)
      }
      throw new Error('Workflows database is unavailable.')
    }
    return db
  }

  function emitChange(payload: Omit<WorkflowsChangedPayload, 'at'>): void {
    const ownerBotId =
      payload.ownerBotId !== undefined ? payload.ownerBotId : lookupOwnerBotId(payload.workflowId)
    const full: WorkflowsChangedPayload = {
      ...payload,
      ...(ownerBotId !== undefined ? { ownerBotId } : {}),
      at: now(),
    }
    if (payload.kind === 'run' && payload.runId && payload.status) {
      const listeners = runChangeListeners.get(payload.runId)
      if (listeners) {
        for (const listener of [...listeners]) {
          try {
            listener(payload.status)
          } catch {
            // Ignore listener errors.
          }
        }
      }
    }
    try {
      options.onChanged?.(full)
    } catch (error) {
      log.warn('workflows onChanged listener failed', { error })
    }
    if (payload.kind === 'run' && payload.runId && options.events) {
      options.events.publish('workflow.run.changed', {
        runId: payload.runId,
        workflowId: payload.workflowId,
        state: payload.status ?? 'updated',
        at: full.at,
      })
    }
  }

  function unsubscribeWaitFor(runId: string): void {
    const entry = activeWaitSubscriptions.get(runId)
    if (!entry) return
    activeWaitSubscriptions.delete(runId)
    try {
      entry.subscription.unsubscribe()
    } catch (error) {
      log.warn('failed to unsubscribe workflow durable event wait', { runId, error })
    }
  }

  function attachWaitForSubscription(
    runId: string,
    waitState: Extract<WorkflowWaitState, { kind: 'waitFor' }>,
    isRecovery: boolean,
  ): void {
    if (!options.events) return
    const existing = activeWaitSubscriptions.get(runId)
    if (existing && existing.subscriberId === waitState.subscriberId) return
    unsubscribeWaitFor(runId)

    const pattern = waitState.event
    if (!isValidEventPattern(pattern)) return
    if (!pattern.includes('*')) {
      options.events.markDurable(pattern as EventTopic)
    }

    const subscription = options.events.subscribeDurable(
      waitState.subscriberId,
      pattern as EventPattern,
      (payload, envelope) => {
        if (shutDown) return
        try {
          pushInbox({
            type: 'event.match',
            runId,
            waitSeq: waitState.seq,
            topic: envelope.topic,
            eventSeq: envelope.seq,
            payload,
            at: envelope.at,
          })
        } catch (error) {
          log.warn('failed to enqueue event.match into workflow inbox', { runId, pattern, error })
        }
      },
      { fromSeq: isRecovery ? 0 : 'latest' },
    )

    activeWaitSubscriptions.set(runId, {
      subscriberId: waitState.subscriberId,
      subscription,
    })
  }

  function pushInbox(
    message: WorkflowInboxMessage,
    pushOptions?: { availableAt?: number; delayMs?: number },
  ): string {
    const isDelayed = pushOptions?.availableAt !== undefined || (pushOptions?.delayMs !== undefined && pushOptions.delayMs > 0)
    return options.queues.push(WORKFLOW_INBOX_QUEUE, message, {
      // Delayed timer messages use a separate partition key so future timers never head-of-line
      // block immediate control messages (`pause`, `resume`, `cancel`, `user.answer`) on `run:<id>`.
      partitionKey: isDelayed ? `timer:${message.runId}` : `run:${message.runId}`,
      ...(pushOptions?.availableAt !== undefined ? { availableAt: pushOptions.availableAt } : {}),
      ...(pushOptions?.delayMs !== undefined ? { delayMs: pushOptions.delayMs } : {}),
    })
  }

  function scheduleAdvanceJob(runId: string): void {
    if (shutDown) return
    try {
      const db = tryGetDb()
      const run = db ? loadRunRow(db, runId) : null
      const workflow = db && run ? loadWorkflowRow(db, run.workflowId) : null
      const payload = buildWorkflowAdvancePayload(runId, run)
      const createdBy = resolveWorkflowAdvanceCreatedBy(
        run,
        workflow,
        (botId) => options.resolveBotContext?.(botId)?.botName ?? null,
      )
      options.jobs.schedule(
        WORKFLOW_ADVANCE_JOB_KIND,
        payload,
        {
          schedulerKey: `workflow.advance:${runId}`,
          mutexKey: `workflow.run:${runId}`,
          runAt: now(),
          maxAttempts: 3,
          createdBy,
        },
      )
    } catch (error) {
      log.warn('failed to schedule workflow.advance job', { runId, error })
    }
  }

  function loadWorkflowRow(db: SqliteDatabase, id: string): WorkflowRecord | null {
    const row = db
      .prepare(`
        SELECT w.*, r.code, r.permissions
        FROM workflows w
        JOIN workflow_revisions r
          ON r.workflow_id = w.id AND r.revision = w.current_revision
        WHERE w.id = ?
      `)
      .get(id)
    return row ? rowToWorkflowRecord(row, options.resolveBotContext) : null
  }

  function loadRunRow(db: SqliteDatabase, runId: string): WorkflowRunRecord | null {
    const row = db
      .prepare(`
        SELECT r.*, w.name AS workflow_name
        FROM workflow_runs r
        LEFT JOIN workflows w ON w.id = r.workflow_id
        WHERE r.id = ?
      `)
      .get(runId)
    return row ? rowToWorkflowRun(row) : null
  }

  function loadRunSteps(db: SqliteDatabase, runId: string): WorkflowStepRecord[] {
    const rows = db
      .prepare('SELECT * FROM workflow_steps WHERE run_id = ? ORDER BY seq ASC')
      .all(runId)
    return rows.map((row) => rowToWorkflowStep(row))
  }

  function loadRunJournalMeta(db: SqliteDatabase, runId: string): WorkflowJournalMeta {
    const row = db.prepare('SELECT journal_meta FROM workflow_runs WHERE id = ?').get(runId)
    return parseWorkflowJournalMeta(row?.journal_meta)
  }

  function upsertStepRow(db: SqliteDatabase, step: WorkflowStepRecord): void {
    const resultJson = step.result === null || step.result === undefined ? null : JSON.stringify(step.result)
    withTransaction(
      db,
      () => {
        db.prepare(`
          INSERT INTO workflow_steps (
            run_id, seq, name, kind, status, tool_name, args_summary,
            result, error, attempts, started_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(run_id, seq) DO UPDATE SET
            name = excluded.name,
            kind = excluded.kind,
            status = excluded.status,
            tool_name = excluded.tool_name,
            args_summary = excluded.args_summary,
            result = excluded.result,
            error = excluded.error,
            attempts = excluded.attempts,
            started_at = excluded.started_at,
            finished_at = excluded.finished_at
        `).run(
          step.runId,
          step.seq,
          step.name,
          step.kind,
          step.status,
          step.toolName,
          step.argsSummary,
          resultJson,
          step.error ? redact(step.error) : null,
          step.attempts,
          step.startedAt,
          step.finishedAt,
        )
      },
      'IMMEDIATE',
    )
  }

  function saveJournalMeta(db: SqliteDatabase, runId: string, meta: WorkflowJournalMeta): void {
    withTransaction(
      db,
      () => {
        db.prepare('UPDATE workflow_runs SET journal_meta = ?, updated_at = ? WHERE id = ?').run(
          JSON.stringify(meta),
          now(),
          runId,
        )
      },
      'IMMEDIATE',
    )
  }

  function ensureSystemWorkflows(): void {
    const seeds = options.systemWorkflows
    if (!seeds || seeds.length === 0) return
    const db = tryGetDb()
    if (!db) return

    const ts = now()
    withTransaction(
      db,
      () => {
        for (const seed of seeds) {
          const wf = seed.workflow
          const permissionsJson = JSON.stringify(normalizeWorkflowPermissions(wf.permissions))
          const existing = db.prepare('SELECT id, current_revision FROM workflows WHERE id = ?').get(wf.id)
          if (!existing) {
            db.prepare(`
              INSERT INTO workflows (
                id, name, description, enabled, author_kind, author_bot_id,
                owner_bot_id, run_as_bot_id, source_message_id, current_revision, created_at, updated_at
              ) VALUES (?, ?, ?, 1, 'system', NULL, NULL, NULL, NULL, 1, ?, ?)
            `).run(wf.id, wf.name, wf.description, ts, ts)
            db.prepare(`
              INSERT INTO workflow_revisions (workflow_id, revision, code, permissions, created_at)
              VALUES (?, 1, ?, ?, ?)
            `).run(wf.id, wf.code, permissionsJson, ts)
          } else {
            const currentRev = Number(existing.current_revision ?? 1)
            const revRow = db
              .prepare('SELECT code, permissions FROM workflow_revisions WHERE workflow_id = ? AND revision = ?')
              .get(wf.id, currentRev)
            const codeChanged = !revRow || String(revRow.code) !== wf.code || String(revRow.permissions) !== permissionsJson
            if (codeChanged) {
              const nextRev = currentRev + 1
              db.prepare(`
                INSERT INTO workflow_revisions (workflow_id, revision, code, permissions, created_at)
                VALUES (?, ?, ?, ?, ?)
              `).run(wf.id, nextRev, wf.code, permissionsJson, ts)
              db.prepare(`
                UPDATE workflows
                SET name = ?, description = ?, current_revision = ?, updated_at = ?
                WHERE id = ?
              `).run(wf.name, wf.description, nextRev, ts, wf.id)
            } else {
              db.prepare('UPDATE workflows SET name = ?, description = ? WHERE id = ?').run(
                wf.name,
                wf.description,
                wf.id,
              )
            }
          }

          if (seed.action) {
            const act = seed.action
            const existingAction = db.prepare('SELECT id FROM workflow_actions WHERE id = ?').get(act.id)
            if (!existingAction) {
              db.prepare(`
                INSERT INTO workflow_actions (
                  id, name, description, icon, placement, workflow_id,
                  enabled, sort_order, author_kind, author_bot_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'system', NULL, ?, ?)
              `).run(act.id, act.name, act.description, act.icon ?? null, act.placement, wf.id, act.order, ts, ts)
            } else {
              db.prepare(`
                UPDATE workflow_actions
                SET name = ?, description = ?, icon = ?, placement = ?, workflow_id = ?, sort_order = ?
                WHERE id = ? AND author_kind = 'system'
              `).run(act.name, act.description, act.icon ?? null, act.placement, wf.id, act.order, act.id)
            }
          }
        }
      },
      'IMMEDIATE',
    )
  }

  /** Handle one durable inbox message for a run (partition FIFO order). */
  async function handleInboxMessage(rawMessage: { payload: WorkflowInboxMessage }): Promise<void> {
    if (shutDown) return
    const db = tryGetDb()
    if (!db) return

    const msg = rawMessage.payload
    if (!msg || typeof msg.runId !== 'string' || !msg.runId) return
    const run = loadRunRow(db, msg.runId)
    if (!run) return

    const ts = now()

    switch (msg.type) {
      case 'start': {
        if (isTerminalWorkflowRunStatus(run.status) || run.status === 'paused') return
        if (run.status === 'queued') {
          scheduleAdvanceJob(run.id)
        }
        return
      }

      case 'pause': {
        if (isTerminalWorkflowRunStatus(run.status) || run.status === 'paused') return
        const live = activeSlices.get(run.id)
        if (live) {
          live.controlReason = 'pause'
          live.controller.abort()
        }
        withTransaction(
          db,
          () => {
            db.prepare("UPDATE workflow_runs SET status = 'paused', updated_at = ? WHERE id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled')").run(
              ts,
              run.id,
            )
          },
          'IMMEDIATE',
        )
        try {
          options.jobs.cancelScheduled(`workflow.advance:${run.id}`)
        } catch {
          // Ignore if no scheduled advance job exists.
        }
        emitChange({ kind: 'run', workflowId: run.workflowId, runId: run.id, status: 'paused' })
        return
      }

      case 'resume': {
        if (run.status !== 'paused') return
        const ws = run.waitState
        let nextStatus: WorkflowRunStatus = 'queued'
        let nextWaitState: WorkflowWaitState | null = ws

        if (ws && !ws.resolved) {
          if (ws.kind === 'waitFor' && (ws.pendingEvent || ws.timedOut)) {
            nextStatus = 'queued'
          } else {
            nextStatus = 'waiting'
          }
        } else if (ws && ws.resolved) {
          nextWaitState = null
          nextStatus = 'queued'
        }

        withTransaction(
          db,
          () => {
            db.prepare('UPDATE workflow_runs SET status = ?, wait_state = ?, updated_at = ? WHERE id = ? AND status = \'paused\'').run(
              nextStatus,
              nextWaitState ? JSON.stringify(nextWaitState) : null,
              ts,
              run.id,
            )
          },
          'IMMEDIATE',
        )

        if (nextStatus === 'waiting' && nextWaitState?.kind === 'waitFor') {
          attachWaitForSubscription(run.id, nextWaitState, true)
        }
        emitChange({ kind: 'run', workflowId: run.workflowId, runId: run.id, status: nextStatus })
        if (nextStatus === 'queued') {
          scheduleAdvanceJob(run.id)
        }
        return
      }

      case 'cancel': {
        if (isTerminalWorkflowRunStatus(run.status)) return
        const live = activeSlices.get(run.id)
        if (live) {
          live.controlReason = 'cancel'
          live.controller.abort()
        }
        unsubscribeWaitFor(run.id)
        if (run.waitState) {
          const msgId =
            run.waitState.kind === 'sleep'
              ? run.waitState.inboxMessageId
              : run.waitState.kind === 'waitFor'
                ? run.waitState.timeoutMessageId
                : undefined
          if (msgId) {
            try {
              options.queues.cancel(WORKFLOW_INBOX_QUEUE, msgId)
            } catch {
              // Ignore if already claimed/acked.
            }
          }
        }
        try {
          options.jobs.cancelScheduled(`workflow.advance:${run.id}`, { includeRunning: true })
        } catch {
          // Ignore if no advance job exists.
        }
        withTransaction(
          db,
          () => {
            db.prepare(`
              UPDATE workflow_runs
              SET status = 'cancelled', wait_state = NULL, finished_at = ?, updated_at = ?
              WHERE id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled')
            `).run(ts, ts, run.id)
            db.prepare(`
              UPDATE workflow_steps
              SET status = 'cancelled', finished_at = COALESCE(finished_at, ?)
              WHERE run_id = ? AND status IN ('running', 'waiting')
            `).run(ts, run.id)
          },
          'IMMEDIATE',
        )
        emitChange({ kind: 'run', workflowId: run.workflowId, runId: run.id, status: 'cancelled' })
        return
      }

      case 'timer_fired': {
        if (isTerminalWorkflowRunStatus(run.status)) return
        const ws = run.waitState
        if (!ws || ws.seq !== msg.waitSeq) return // Stale or duplicate timer message — ignore idempotently.

        if (ws.kind === 'sleep') {
          const stepRow = db.prepare('SELECT * FROM workflow_steps WHERE run_id = ? AND seq = ?').get(run.id, ws.seq)
          if (stepRow && stepRow.status === 'succeeded') return // Duplicate delivery.

          const resultPayload = { firedAt: ts, resumeAt: ws.resumeAt }
          withTransaction(
            db,
            () => {
              db.prepare(`
                UPDATE workflow_steps
                SET status = 'succeeded', result = ?, finished_at = ?
                WHERE run_id = ? AND seq = ?
              `).run(JSON.stringify(resultPayload), ts, run.id, ws.seq)

              if (run.status === 'paused') {
                const updatedWs: WorkflowWaitState = { ...ws, resolved: true, resolvedValue: resultPayload }
                db.prepare('UPDATE workflow_runs SET wait_state = ?, updated_at = ? WHERE id = ?').run(
                  JSON.stringify(updatedWs),
                  ts,
                  run.id,
                )
              } else {
                db.prepare("UPDATE workflow_runs SET status = 'queued', wait_state = NULL, updated_at = ? WHERE id = ?").run(
                  ts,
                  run.id,
                )
              }
            },
            'IMMEDIATE',
          )
          if (run.status !== 'paused') {
            emitChange({ kind: 'run', workflowId: run.workflowId, runId: run.id, status: 'queued' })
            scheduleAdvanceJob(run.id)
          }
          return
        }

        if (ws.kind === 'waitFor' && msg.reason === 'timeout') {
          if (ws.timedOut || ws.resolved) return
          unsubscribeWaitFor(run.id)
          const updatedWs: Extract<WorkflowWaitState, { kind: 'waitFor' }> = {
            ...ws,
            timedOut: true,
          }
          withTransaction(
            db,
            () => {
              if (run.status === 'paused') {
                db.prepare('UPDATE workflow_runs SET wait_state = ?, updated_at = ? WHERE id = ?').run(
                  JSON.stringify(updatedWs),
                  ts,
                  run.id,
                )
              } else {
                db.prepare("UPDATE workflow_runs SET status = 'queued', wait_state = ?, updated_at = ? WHERE id = ?").run(
                  JSON.stringify(updatedWs),
                  ts,
                  run.id,
                )
              }
            },
            'IMMEDIATE',
          )
          if (run.status !== 'paused') {
            emitChange({ kind: 'run', workflowId: run.workflowId, runId: run.id, status: 'queued' })
            scheduleAdvanceJob(run.id)
          }
        }
        return
      }

      case 'user.answer': {
        if (isTerminalWorkflowRunStatus(run.status)) return
        const ws = run.waitState
        if (!ws || ws.kind !== 'askUser') return
        if (msg.waitSeq !== undefined && ws.seq !== msg.waitSeq) return
        if (ws.resolved) return

        const answerJson = JSON.stringify(msg.answer === undefined ? null : msg.answer)
        withTransaction(
          db,
          () => {
            db.prepare(`
              UPDATE workflow_steps
              SET status = 'succeeded', result = ?, finished_at = ?
              WHERE run_id = ? AND seq = ?
            `).run(answerJson, ts, run.id, ws.seq)

            if (run.status === 'paused') {
              const updatedWs: WorkflowWaitState = { ...ws, resolved: true, resolvedValue: msg.answer }
              db.prepare('UPDATE workflow_runs SET wait_state = ?, updated_at = ? WHERE id = ?').run(
                JSON.stringify(updatedWs),
                ts,
                run.id,
              )
            } else {
              db.prepare("UPDATE workflow_runs SET status = 'queued', wait_state = NULL, updated_at = ? WHERE id = ?").run(
                ts,
                run.id,
              )
            }
          },
          'IMMEDIATE',
        )
        if (run.status !== 'paused') {
          emitChange({ kind: 'run', workflowId: run.workflowId, runId: run.id, status: 'queued' })
          scheduleAdvanceJob(run.id)
        }
        return
      }

      case 'event.match': {
        if (isTerminalWorkflowRunStatus(run.status)) return
        const ws = run.waitState
        if (!ws || ws.kind !== 'waitFor' || ws.seq !== msg.waitSeq) return
        if (ws.resolved || ws.timedOut) return

        const updatedWs: Extract<WorkflowWaitState, { kind: 'waitFor' }> = {
          ...ws,
          pendingEvent: {
            topic: msg.topic,
            seq: msg.eventSeq,
            payload: msg.payload,
            at: msg.at,
          },
        }
        withTransaction(
          db,
          () => {
            if (run.status === 'paused') {
              db.prepare('UPDATE workflow_runs SET wait_state = ?, updated_at = ? WHERE id = ?').run(
                JSON.stringify(updatedWs),
                ts,
                run.id,
              )
            } else {
              db.prepare("UPDATE workflow_runs SET status = 'queued', wait_state = ?, updated_at = ? WHERE id = ?").run(
                JSON.stringify(updatedWs),
                ts,
                run.id,
              )
            }
          },
          'IMMEDIATE',
        )
        if (run.status !== 'paused') {
          emitChange({ kind: 'run', workflowId: run.workflowId, runId: run.id, status: 'queued' })
          scheduleAdvanceJob(run.id)
        }
        return
      }
    }
  }

  /** Execute one durable workflow advance slice inside #105 `workflow.advance`. */
  async function executeAdvanceJob(
    payload: WorkflowAdvanceJobPayload,
    jobSignal: AbortSignal,
  ): Promise<WorkflowAdvanceJobResult> {
    if (shutDown) return { status: 'shutdown', skipped: true }
    const db = tryGetDb()
    if (!db) return { status: 'degraded', skipped: true }

    const runId = payload?.runId
    if (!runId) return { status: 'invalid', skipped: true }

    const run = loadRunRow(db, runId)
    if (!run) return { status: 'missing', skipped: true }

    if (isTerminalWorkflowRunStatus(run.status) || run.status === 'paused') {
      return { status: run.status, skipped: true }
    }
    if (run.status === 'waiting') {
      const hasPendingWaitForEvent =
        run.waitState?.kind === 'waitFor' && (Boolean(run.waitState.pendingEvent) || Boolean(run.waitState.timedOut))
      if (!hasPendingWaitForEvent) {
        return { status: 'waiting', skipped: true }
      }
    }

    const workflow = loadWorkflowRow(db, run.workflowId)
    const startTs = now()
    const pendingEventCandidate =
      run.waitState?.kind === 'waitFor' && run.waitState.pendingEvent
        ? {
            waitSeq: run.waitState.seq,
            topic: run.waitState.pendingEvent.topic,
            eventSeq: run.waitState.pendingEvent.seq,
            payload: run.waitState.pendingEvent.payload,
            at: run.waitState.pendingEvent.at,
          }
        : null
    const waitForTimedOutSeq =
      run.waitState?.kind === 'waitFor' && run.waitState.timedOut ? run.waitState.seq : null
    const previousWaitState = run.waitState

    withTransaction(
      db,
      () => {
        db.prepare(`
          UPDATE workflow_runs
          SET status = 'running',
              started_at = COALESCE(started_at, ?),
              updated_at = ?
          WHERE id = ? AND status NOT IN ('paused', 'succeeded', 'failed', 'cancelled')
        `).run(startTs, startTs, run.id)
      },
      'IMMEDIATE',
    )
    emitChange({ kind: 'run', workflowId: run.workflowId, runId: run.id, status: 'running' })

    const stepsList = loadRunSteps(db, run.id)
    const stepsMap = new Map<number, WorkflowStepRecord>()
    for (const step of stepsList) stepsMap.set(step.seq, step)
    const journalMeta = loadRunJournalMeta(db, run.id)

    const resolvedBot = run.runAsBotId ? options.resolveBotContext?.(run.runAsBotId) ?? null : null
    const sliceController = new AbortController()
    const onJobAbort = () => sliceController.abort()
    jobSignal.addEventListener('abort', onJobAbort, { once: true })

    let resolveSliceDone!: () => void
    const slicePromise = new Promise<void>((res) => {
      resolveSliceDone = res
    })
    const activeEntry: { controller: AbortController; controlReason: 'pause' | 'cancel' | null; promise: Promise<void> } = {
      controller: sliceController,
      controlReason: null,
      promise: slicePromise,
    }
    activeSlices.set(run.id, activeEntry)

    try {
      const outcome = await executeWorkflowSlice({
        runId: run.id,
        workflowId: run.workflowId,
        workflowName: workflow?.name ?? run.workflowName ?? run.workflowId,
        revision: run.revision,
        code: run.codeSnapshot,
        input: run.input,
        permissions: run.permissionsSnapshot,
        toolCatalog: options.toolCatalog,
        actor: {
          kind: 'workflow',
          workflowId: run.workflowId,
          workflowName: workflow?.name ?? run.workflowName ?? run.workflowId,
          runId: run.id,
          authorKind: workflow?.authorKind ?? 'user',
          authorBotId: workflow?.authorBotId ?? null,
          runAsBotId: run.runAsBotId,
          triggerActorBotId:
            typeof run.trigger?.actorBotId === 'string' && run.trigger.actorBotId.trim()
              ? run.trigger.actorBotId.trim()
              : null,
        },
        botId: resolvedBot?.botId ?? run.runAsBotId ?? undefined,
        botName: resolvedBot?.botName,
        homeDir: resolvedBot?.homeDir,
        profileIdentity: getProfileIdentity(),
        auditSink: options.auditSink,
        journal: {
          steps: stepsMap,
          meta: journalMeta,
          upsertStep: (step) => {
            if (!shutDown) upsertStepRow(db, step)
          },
          saveMeta: (meta) => {
            if (!shutDown) saveJournalMeta(db, run.id, meta)
          },
        },
        pendingEventCandidate,
        waitForTimedOutSeq,
        now,
        random,
        limits: options.limits,
        signal: sliceController.signal,
      })

      // Re-check DB state in case pause/cancel landed concurrently.
      const latestRun = loadRunRow(db, run.id)
      if (!latestRun || latestRun.status === 'paused' || latestRun.status === 'cancelled' || activeEntry.controlReason !== null) {
        return { status: latestRun?.status ?? activeEntry.controlReason ?? 'aborted' }
      }

      // If we just resolved a waitFor event, clean up its subscription and timeout timer.
      if (
        previousWaitState?.kind === 'waitFor' &&
        (outcome.status !== 'suspended' || outcome.waitState.seq !== previousWaitState.seq)
      ) {
        unsubscribeWaitFor(run.id)
        if (previousWaitState.timeoutMessageId) {
          try {
            options.queues.cancel(WORKFLOW_INBOX_QUEUE, previousWaitState.timeoutMessageId)
          } catch {
            // Ignore.
          }
        }
      }

      const endTs = now()
      if (outcome.status === 'succeeded') {
        unsubscribeWaitFor(run.id)
        const outputJson = JSON.stringify(outcome.output === undefined ? null : outcome.output)
        withTransaction(
          db,
          () => {
            db.prepare(`
              UPDATE workflow_runs
              SET status = 'succeeded', output = ?, error = NULL, wait_state = NULL,
                  finished_at = ?, updated_at = ?
              WHERE id = ? AND status NOT IN ('paused', 'cancelled')
            `).run(outputJson, endTs, endTs, run.id)
          },
          'IMMEDIATE',
        )
        emitChange({ kind: 'run', workflowId: run.workflowId, runId: run.id, status: 'succeeded' })
        return { status: 'succeeded' }
      }

      if (outcome.status === 'suspended') {
        let nextWaitState: WorkflowWaitState = outcome.waitState
        if (outcome.keepExistingWait && previousWaitState?.kind === 'waitFor' && nextWaitState.kind === 'waitFor') {
          // Keep existing durable subscription & timeout message, just clear the rejected candidate event.
          nextWaitState = {
            ...previousWaitState,
            pendingEvent: null,
          }
        } else if (nextWaitState.kind === 'sleep') {
          const msgId = pushInbox(
            { type: 'timer_fired', runId: run.id, waitSeq: nextWaitState.seq, reason: 'sleep' },
            { availableAt: nextWaitState.resumeAt },
          )
          nextWaitState = { ...nextWaitState, inboxMessageId: msgId }
        } else if (nextWaitState.kind === 'waitFor') {
          let timeoutMessageId: string | undefined
          if (nextWaitState.timeoutAt !== null && nextWaitState.timeoutAt !== undefined) {
            timeoutMessageId = pushInbox(
              { type: 'timer_fired', runId: run.id, waitSeq: nextWaitState.seq, reason: 'timeout' },
              { availableAt: nextWaitState.timeoutAt },
            )
          }
          nextWaitState = { ...nextWaitState, ...(timeoutMessageId ? { timeoutMessageId } : {}) }
        }

        withTransaction(
          db,
          () => {
            db.prepare(`
              UPDATE workflow_runs
              SET status = 'waiting', wait_state = ?, updated_at = ?
              WHERE id = ? AND status NOT IN ('paused', 'cancelled')
            `).run(JSON.stringify(nextWaitState), endTs, run.id)
          },
          'IMMEDIATE',
        )

        if (nextWaitState.kind === 'waitFor' && !outcome.keepExistingWait) {
          attachWaitForSubscription(run.id, nextWaitState, false)
        }
        emitChange({ kind: 'run', workflowId: run.workflowId, runId: run.id, status: 'waiting' })
        return { status: 'waiting' }
      }

      if (outcome.status === 'aborted') {
        // Shutdown / external abort: leave queued so startup recovery resumes cleanly.
        if (!shutDown) {
          withTransaction(
            db,
            () => {
              db.prepare(`
                UPDATE workflow_runs
                SET status = 'queued', updated_at = ?
                WHERE id = ? AND status = 'running'
              `).run(endTs, run.id)
            },
            'IMMEDIATE',
          )
        }
        return { status: 'aborted' }
      }

      // Failed
      unsubscribeWaitFor(run.id)
      const safeError = redact(outcome.error)
      withTransaction(
        db,
        () => {
          db.prepare(`
            UPDATE workflow_runs
            SET status = 'failed', error = ?, wait_state = NULL, finished_at = ?, updated_at = ?
            WHERE id = ? AND status NOT IN ('paused', 'cancelled')
          `).run(safeError, endTs, endTs, run.id)
        },
        'IMMEDIATE',
      )
      recordActivityError({
        scope: 'application',
        repoPath: null,
        at: endTs,
        label: `Workflow failed: ${workflow?.name ?? run.workflowId}`,
        detail: `run:${run.id}`,
        error: new Error(safeError),
      })
      emitChange({ kind: 'run', workflowId: run.workflowId, runId: run.id, status: 'failed' })
      return { status: 'failed', error: safeError }
    } finally {
      if (!sliceController.signal.aborted) {
        sliceController.abort()
      }
      jobSignal.removeEventListener('abort', onJobAbort)
      activeSlices.delete(run.id)
      resolveSliceDone()
    }
  }

  function createRunInternal(
    workflow: WorkflowRecord,
    input: unknown,
    runOptions: RunWorkflowOptions = {},
  ): WorkflowRunRecord {
    const db = requireDbForWrite()
    const ts = now()
    const runId = generateUuidV7(ts)
    const inputJson = JSON.stringify(input === undefined ? {} : input)
    const trigger: WorkflowTrigger = runOptions.trigger ?? { kind: 'manual' }
    const triggerJson = JSON.stringify(trigger)
    const permissionsJson = JSON.stringify(workflow.permissions)
    let runAsBotId: string | null
    if (workflow.ownerBotId !== null) {
      if (
        runOptions.runAsBotId !== undefined &&
        runOptions.runAsBotId !== null &&
        runOptions.runAsBotId.trim() !== '' &&
        runOptions.runAsBotId.trim() !== workflow.ownerBotId
      ) {
        throw new Error('Bot-owned workflows always run as their owner bot; runAsBotId cannot differ from ownerBotId.')
      }
      runAsBotId = workflow.ownerBotId
    } else {
      runAsBotId = runOptions.runAsBotId !== undefined ? (runOptions.runAsBotId?.trim() || null) : workflow.runAsBotId
    }

    withTransaction(
      db,
      () => {
        db.prepare(`
          INSERT INTO workflow_runs (
            id, workflow_id, revision, code_snapshot, permissions_snapshot,
            run_as_bot_id, status, input, output, error, trigger, wait_state,
            journal_meta, created_at, started_at, finished_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, NULL, NULL, ?, NULL, ?, ?, NULL, NULL, ?)
        `).run(
          runId,
          workflow.id,
          workflow.currentRevision,
          workflow.code,
          permissionsJson,
          runAsBotId ?? null,
          inputJson,
          triggerJson,
          JSON.stringify(emptyWorkflowJournalMeta()),
          ts,
          ts,
        )
      },
      'IMMEDIATE',
    )

    const created = loadRunRow(db, runId)!
    emitChange({ kind: 'run', workflowId: workflow.id, runId, status: 'queued' })
    pushInbox({ type: 'start', runId })
    return created
  }

  const api: WorkflowsApi = {
    async list(listOptions?: ListWorkflowsOptions): Promise<WorkflowRecord[]> {
      const db = tryGetDb()
      if (!db) return []
      const clauses: string[] = []
      const params: unknown[] = []
      if (listOptions?.ownerBotId !== undefined) {
        if (listOptions.ownerBotId === null) {
          clauses.push('w.owner_bot_id IS NULL')
        } else {
          const ownerId = listOptions.ownerBotId.trim()
          if (!ownerId) return []
          clauses.push('w.owner_bot_id = ?')
          params.push(ownerId)
        }
      }
      if (typeof listOptions?.enabled === 'boolean') {
        clauses.push('w.enabled = ?')
        params.push(listOptions.enabled ? 1 : 0)
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const rows = db
        .prepare(`
          SELECT w.*, r.code, r.permissions
          FROM workflows w
          JOIN workflow_revisions r
            ON r.workflow_id = w.id AND r.revision = w.current_revision
          ${where}
          ORDER BY CASE WHEN w.author_kind = 'system' THEN 0 ELSE 1 END ASC, w.updated_at DESC
        `)
        .all(...params)
      let records = rows.map((row) => rowToWorkflowRecord(row, options.resolveBotContext))
      const q = typeof listOptions?.query === 'string' ? listOptions.query.trim().toLowerCase() : ''
      if (q) {
        records = records.filter(
          (wf) => wf.name.toLowerCase().includes(q) || wf.description.toLowerCase().includes(q),
        )
      }
      return records
    },

    async get(id: string): Promise<WorkflowRecord | null> {
      const db = tryGetDb()
      if (!db) return null
      return loadWorkflowRow(db, id)
    },

    async listRevisions(workflowId: string): Promise<WorkflowRevisionRecord[]> {
      const db = tryGetDb()
      if (!db) return []
      const rows = db
        .prepare('SELECT * FROM workflow_revisions WHERE workflow_id = ? ORDER BY revision DESC')
        .all(workflowId)
      return rows.map((row) => rowToWorkflowRevision(row))
    },

    async create(input: CreateWorkflowInput): Promise<WorkflowRecord> {
      const db = requireDbForWrite()
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      if (!name) throw new Error('Workflow name must be a non-empty string.')
      const description = typeof input.description === 'string' ? input.description.trim() : ''
      const validation = await validateWorkflowCode(input.code, { maxCodeBytes: options.limits?.codeMaxBytes })
      if (!validation.valid) {
        throw new Error(validation.error ?? 'Invalid workflow code.')
      }

      const authorKind: WorkflowAuthorKind = isWorkflowAuthorKind(input.authorKind) ? input.authorKind : 'user'
      if (authorKind === 'system') {
        throw new Error('Cannot create system workflows through the user API.')
      }
      const authorBotId = authorKind === 'bot' ? (input.authorBotId?.trim() || null) : null
      let ownerBotId: string | null
      if (authorKind === 'bot') {
        const explicitOwner = input.ownerBotId !== undefined ? (input.ownerBotId?.trim() || null) : undefined
        if (explicitOwner === null && authorBotId) {
          throw new Error('Bot-authored workflows must have an owning bot.')
        }
        ownerBotId = explicitOwner !== undefined ? explicitOwner : authorBotId
      } else {
        ownerBotId = input.ownerBotId?.trim() || null
      }

      if (ownerBotId !== null && !description) {
        throw new Error('Bot-owned workflows require a non-empty description.')
      }

      // Agent-authored workflows always start disabled/draft.
      const enabled = authorKind === 'bot' ? false : input.enabled !== false
      let runAsBotId: string | null
      if (ownerBotId !== null) {
        if (
          input.runAsBotId !== undefined &&
          input.runAsBotId !== null &&
          input.runAsBotId.trim() !== '' &&
          input.runAsBotId.trim() !== ownerBotId
        ) {
          throw new Error('Bot-owned workflows always run as their owner bot; runAsBotId cannot differ from ownerBotId.')
        }
        runAsBotId = ownerBotId
      } else {
        runAsBotId =
          input.runAsBotId !== undefined
            ? (input.runAsBotId?.trim() || null)
            : authorBotId
      }
      const permissions = normalizeWorkflowPermissions(input.permissions)
      const ts = now()
      const id = generateUuidV7(ts)

      withTransaction(
        db,
        () => {
          db.prepare(`
            INSERT INTO workflows (
              id, name, description, enabled, author_kind, author_bot_id,
              owner_bot_id, run_as_bot_id, source_message_id, current_revision, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
          `).run(
            id,
            name,
            description,
            enabled ? 1 : 0,
            authorKind,
            authorBotId,
            ownerBotId,
            runAsBotId,
            input.sourceMessageId ?? null,
            ts,
            ts,
          )
          db.prepare(`
            INSERT INTO workflow_revisions (workflow_id, revision, code, permissions, created_at)
            VALUES (?, 1, ?, ?, ?)
          `).run(id, input.code, JSON.stringify(permissions), ts)
        },
        'IMMEDIATE',
      )

      const record = loadWorkflowRow(db, id)!
      emitChange({ kind: 'workflows', workflowId: id, ownerBotId })
      return record
    },

    async update(id: string, patch: UpdateWorkflowInput): Promise<WorkflowRecord> {
      const db = requireDbForWrite()
      const existing = loadWorkflowRow(db, id)
      if (!existing) throw new Error(`Workflow "${id}" was not found.`)
      if (existing.authorKind === 'system') {
        throw new Error('System workflows are read-only and cannot be modified.')
      }

      const nextName = patch.name !== undefined ? patch.name.trim() : existing.name
      if (!nextName) throw new Error('Workflow name must be a non-empty string.')
      const nextDescription = patch.description !== undefined ? patch.description.trim() : existing.description
      const nextOwnerBotId =
        patch.ownerBotId !== undefined ? (patch.ownerBotId?.trim() || null) : existing.ownerBotId
      if (nextOwnerBotId !== null && !nextDescription) {
        throw new Error('Bot-owned workflows require a non-empty description.')
      }

      const nextCode = patch.code !== undefined ? patch.code : existing.code
      if (patch.code !== undefined) {
        const validation = await validateWorkflowCode(nextCode, { maxCodeBytes: options.limits?.codeMaxBytes })
        if (!validation.valid) {
          throw new Error(validation.error ?? 'Invalid workflow code.')
        }
      }
      const nextPermissions =
        patch.permissions !== undefined ? normalizeWorkflowPermissions(patch.permissions) : existing.permissions
      const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled
      let nextRunAsBotId: string | null
      if (nextOwnerBotId !== null) {
        if (
          patch.runAsBotId !== undefined &&
          patch.runAsBotId !== null &&
          patch.runAsBotId.trim() !== '' &&
          patch.runAsBotId.trim() !== nextOwnerBotId
        ) {
          throw new Error('Bot-owned workflows always run as their owner bot; runAsBotId cannot differ from ownerBotId.')
        }
        nextRunAsBotId = nextOwnerBotId
      } else if (patch.runAsBotId !== undefined) {
        nextRunAsBotId = patch.runAsBotId?.trim() || null
      } else if (existing.ownerBotId !== null) {
        // Clearing ownership also clears the previous owner's locked runAsBotId unless an explicit runAsBotId was supplied.
        nextRunAsBotId = null
      } else {
        nextRunAsBotId = existing.runAsBotId
      }

      const permissionsJson = JSON.stringify(nextPermissions)
      const prevPermissionsJson = JSON.stringify(existing.permissions)
      const needsNewRevision = nextCode !== existing.code || permissionsJson !== prevPermissionsJson
      const nextRevision = needsNewRevision ? existing.currentRevision + 1 : existing.currentRevision
      const ts = now()

      withTransaction(
        db,
        () => {
          if (needsNewRevision) {
            db.prepare(`
              INSERT INTO workflow_revisions (workflow_id, revision, code, permissions, created_at)
              VALUES (?, ?, ?, ?, ?)
            `).run(id, nextRevision, nextCode, permissionsJson, ts)
          }
          db.prepare(`
            UPDATE workflows
            SET name = ?, description = ?, enabled = ?, owner_bot_id = ?, run_as_bot_id = ?,
                current_revision = ?, updated_at = ?
            WHERE id = ?
          `).run(nextName, nextDescription, nextEnabled ? 1 : 0, nextOwnerBotId, nextRunAsBotId, nextRevision, ts, id)
        },
        'IMMEDIATE',
      )

      const updated = loadWorkflowRow(db, id)!
      emitChange({
        kind: 'workflows',
        workflowId: id,
        ownerBotId: nextOwnerBotId,
        ...(existing.ownerBotId !== nextOwnerBotId ? { previousOwnerBotId: existing.ownerBotId } : {}),
      })
      return updated
    },

    async delete(id: string): Promise<boolean> {
      const db = requireDbForWrite()
      const existing = loadWorkflowRow(db, id)
      if (!existing) return false
      if (existing.authorKind === 'system') {
        throw new Error('System workflows cannot be deleted.')
      }

      // Cancel active runs first.
      const activeRuns = db
        .prepare("SELECT id FROM workflow_runs WHERE workflow_id = ? AND status IN ('queued', 'running', 'waiting', 'paused')")
        .all(id)
      for (const row of activeRuns) {
        const runId = String(row.id)
        const live = activeSlices.get(runId)
        if (live) {
          live.controlReason = 'cancel'
          live.controller.abort()
        }
        unsubscribeWaitFor(runId)
      }

      withTransaction(
        db,
        () => {
          db.prepare('DELETE FROM workflows WHERE id = ?').run(id)
        },
        'IMMEDIATE',
      )
      emitChange({ kind: 'workflows', workflowId: id, ownerBotId: existing.ownerBotId })
      emitChange({ kind: 'actions', workflowId: id, ownerBotId: existing.ownerBotId })
      return true
    },

    async listActions(placement?: WorkflowPlacement): Promise<WorkflowActionRecord[]> {
      const db = tryGetDb()
      if (!db) return []
      const rows = placement
        ? db
            .prepare('SELECT * FROM workflow_actions WHERE placement = ? ORDER BY sort_order ASC, created_at ASC')
            .all(placement)
        : db.prepare('SELECT * FROM workflow_actions ORDER BY sort_order ASC, created_at ASC').all()
      return rows.map((row) => rowToWorkflowAction(row))
    },

    async createAction(input: CreateWorkflowActionInput): Promise<WorkflowActionRecord> {
      const db = requireDbForWrite()
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      if (!name) throw new Error('Workflow action name must be a non-empty string.')
      if (!isWorkflowPlacement(input.placement)) {
        throw new Error(`Unsupported workflow action placement "${String(input.placement)}".`)
      }
      const workflow = loadWorkflowRow(db, input.workflowId)
      if (!workflow) throw new Error(`Target workflow "${input.workflowId}" was not found.`)

      const authorKind: WorkflowAuthorKind = isWorkflowAuthorKind(input.authorKind) ? input.authorKind : 'user'
      if (authorKind === 'system') {
        throw new Error('Cannot create system actions through the user API.')
      }
      const authorBotId = authorKind === 'bot' ? (input.authorBotId?.trim() || null) : null
      // Agent-created actions start disabled/draft until the user enables them.
      const enabled = authorKind === 'bot' ? false : input.enabled !== false
      const order = typeof input.order === 'number' && Number.isFinite(input.order) ? Math.trunc(input.order) : 100
      const ts = now()
      const id = generateUuidV7(ts)

      withTransaction(
        db,
        () => {
          db.prepare(`
            INSERT INTO workflow_actions (
              id, name, description, icon, placement, workflow_id,
              enabled, sort_order, author_kind, author_bot_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            id,
            name,
            typeof input.description === 'string' ? input.description.trim() : '',
            input.icon?.trim() || null,
            input.placement,
            workflow.id,
            enabled ? 1 : 0,
            order,
            authorKind,
            authorBotId,
            ts,
            ts,
          )
        },
        'IMMEDIATE',
      )

      const row = db.prepare('SELECT * FROM workflow_actions WHERE id = ?').get(id)!
      emitChange({ kind: 'actions', actionId: id, workflowId: workflow.id })
      return rowToWorkflowAction(row)
    },

    async updateAction(id: string, patch: UpdateWorkflowActionInput): Promise<WorkflowActionRecord> {
      const db = requireDbForWrite()
      const row = db.prepare('SELECT * FROM workflow_actions WHERE id = ?').get(id)
      if (!row) throw new Error(`Workflow action "${id}" was not found.`)
      const existing = rowToWorkflowAction(row)

      if (existing.authorKind === 'system') {
        if (patch.workflowId !== undefined && patch.workflowId !== existing.workflowId) {
          throw new Error('System workflow actions cannot be rebound to another workflow.')
        }
        if (patch.placement !== undefined && patch.placement !== existing.placement) {
          throw new Error('System workflow action placement cannot be changed.')
        }
      }

      const nextName = patch.name !== undefined ? patch.name.trim() : existing.name
      if (!nextName) throw new Error('Workflow action name must be a non-empty string.')
      const nextPlacement = patch.placement !== undefined ? patch.placement : existing.placement
      if (!isWorkflowPlacement(nextPlacement)) {
        throw new Error(`Unsupported workflow action placement "${String(nextPlacement)}".`)
      }
      const nextWorkflowId = patch.workflowId !== undefined ? patch.workflowId : existing.workflowId
      if (!loadWorkflowRow(db, nextWorkflowId)) {
        throw new Error(`Target workflow "${nextWorkflowId}" was not found.`)
      }
      const nextDescription = patch.description !== undefined ? patch.description.trim() : existing.description
      const nextIcon = patch.icon !== undefined ? (patch.icon?.trim() || null) : existing.icon
      const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled
      const nextOrder =
        patch.order !== undefined && Number.isFinite(patch.order) ? Math.trunc(patch.order) : existing.order
      const ts = now()

      withTransaction(
        db,
        () => {
          db.prepare(`
            UPDATE workflow_actions
            SET name = ?, description = ?, icon = ?, placement = ?, workflow_id = ?,
                enabled = ?, sort_order = ?, updated_at = ?
            WHERE id = ?
          `).run(
            nextName,
            nextDescription,
            nextIcon,
            nextPlacement,
            nextWorkflowId,
            nextEnabled ? 1 : 0,
            nextOrder,
            ts,
            id,
          )
        },
        'IMMEDIATE',
      )

      const updatedRow = db.prepare('SELECT * FROM workflow_actions WHERE id = ?').get(id)!
      emitChange({ kind: 'actions', actionId: id, workflowId: nextWorkflowId })
      return rowToWorkflowAction(updatedRow)
    },

    async deleteAction(id: string): Promise<boolean> {
      const db = requireDbForWrite()
      const row = db.prepare('SELECT * FROM workflow_actions WHERE id = ?').get(id)
      if (!row) return false
      const existing = rowToWorkflowAction(row)
      if (existing.authorKind === 'system') {
        throw new Error('System workflow actions cannot be deleted.')
      }
      withTransaction(
        db,
        () => {
          db.prepare('DELETE FROM workflow_actions WHERE id = ?').run(id)
        },
        'IMMEDIATE',
      )
      emitChange({ kind: 'actions', actionId: id, workflowId: existing.workflowId })
      return true
    },

    async invokeAction(actionId: string, input: unknown): Promise<WorkflowRunRecord> {
      const db = requireDbForWrite()
      const row = db.prepare('SELECT * FROM workflow_actions WHERE id = ?').get(actionId)
      if (!row) throw new Error(`Workflow action "${actionId}" was not found.`)
      const action = rowToWorkflowAction(row)
      if (!action.enabled) {
        throw new Error(`Workflow action "${action.name}" is disabled.`)
      }
      const workflow = loadWorkflowRow(db, action.workflowId)
      if (!workflow) throw new Error(`Workflow "${action.workflowId}" bound to action "${action.name}" was not found.`)
      if (!workflow.enabled) {
        throw new Error(`Workflow "${workflow.name}" is disabled. Enable it before running "${action.name}".`)
      }
      return createRunInternal(workflow, input, {
        trigger: {
          kind: 'action',
          actionId: action.id,
          actionName: action.name,
          placement: action.placement,
        },
      })
    },

    async run(workflowId: string, input?: unknown, runOptions?: RunWorkflowOptions): Promise<WorkflowRunRecord> {
      const db = requireDbForWrite()
      const workflow = loadWorkflowRow(db, workflowId)
      if (!workflow) throw new Error(`Workflow "${workflowId}" was not found.`)
      const triggerKind = runOptions?.trigger?.kind ?? 'manual'
      if (!workflow.enabled && triggerKind !== 'manual' && triggerKind !== 'bot') {
        throw new Error(`Workflow "${workflow.name}" is disabled.`)
      }
      return createRunInternal(workflow, input ?? {}, runOptions)
    },

    async listRuns(listOptions: ListWorkflowRunsOptions = {}): Promise<WorkflowRunRecord[]> {
      const db = tryGetDb()
      if (!db) return []
      const clauses: string[] = []
      const params: unknown[] = []
      if (listOptions.workflowId) {
        clauses.push('r.workflow_id = ?')
        params.push(listOptions.workflowId)
      }
      if (listOptions.ownerBotId) {
        clauses.push('w.owner_bot_id = ?')
        params.push(listOptions.ownerBotId.trim())
      }
      if (listOptions.botId) {
        const trimmedBotId = listOptions.botId.trim()
        clauses.push('(w.owner_bot_id = ? OR r.run_as_bot_id = ?)')
        params.push(trimmedBotId, trimmedBotId)
      }
      if (listOptions.statuses && listOptions.statuses.length > 0) {
        const valid = listOptions.statuses.filter(isWorkflowRunStatus)
        if (valid.length === 0) return []
        clauses.push(`r.status IN (${valid.map(() => '?').join(', ')})`)
        params.push(...valid)
      }
      const limit =
        listOptions.limit !== undefined && Number.isFinite(listOptions.limit) && listOptions.limit >= 1
          ? Math.floor(listOptions.limit)
          : 100
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const rows = db
        .prepare(`
          SELECT r.*, w.name AS workflow_name
          FROM workflow_runs r
          LEFT JOIN workflows w ON w.id = r.workflow_id
          ${where}
          ORDER BY r.created_at DESC
          LIMIT ?
        `)
        .all(...params, limit)
      return rows.map((row) => rowToWorkflowRun(row))
    },

    async getRun(runId: string): Promise<WorkflowRunDetail | null> {
      const db = tryGetDb()
      if (!db) return null
      const run = loadRunRow(db, runId)
      if (!run) return null
      const steps = loadRunSteps(db, runId)
      const workflow = loadWorkflowRow(db, run.workflowId)
      return { run, steps, workflow }
    },

    async pauseRun(runId: string): Promise<WorkflowRunRecord | null> {
      const db = requireDbForWrite()
      const run = loadRunRow(db, runId)
      if (!run) return null
      if (isTerminalWorkflowRunStatus(run.status)) return run
      const live = activeSlices.get(runId)
      if (live) {
        live.controlReason = 'pause'
        live.controller.abort()
      }
      pushInbox({ type: 'pause', runId })
      return loadRunRow(db, runId)
    },

    async resumeRun(runId: string): Promise<WorkflowRunRecord | null> {
      const db = requireDbForWrite()
      const run = loadRunRow(db, runId)
      if (!run) return null
      if (run.status !== 'paused') return run
      pushInbox({ type: 'resume', runId })
      return loadRunRow(db, runId)
    },

    async cancelRun(runId: string): Promise<WorkflowRunRecord | null> {
      const db = requireDbForWrite()
      const run = loadRunRow(db, runId)
      if (!run) return null
      if (isTerminalWorkflowRunStatus(run.status)) return run
      const live = activeSlices.get(runId)
      if (live) {
        live.controlReason = 'cancel'
        live.controller.abort()
      }
      pushInbox({ type: 'cancel', runId })
      return loadRunRow(db, runId)
    },

    async retryRun(runId: string): Promise<WorkflowRunRecord> {
      const db = requireDbForWrite()
      const run = loadRunRow(db, runId)
      if (!run) throw new Error(`Workflow run "${runId}" was not found.`)
      if (run.status !== 'failed' && run.status !== 'cancelled') {
        throw new Error(`Only failed or cancelled workflow runs can be retried (current status: ${run.status}).`)
      }
      const ts = now()
      withTransaction(
        db,
        () => {
          // Preserve succeeded steps for deterministic replay; clear failed/cancelled/running/waiting steps so retry resumes from the failed step.
          db.prepare("DELETE FROM workflow_steps WHERE run_id = ? AND status != 'succeeded'").run(runId)
          db.prepare(`
            UPDATE workflow_runs
            SET status = 'queued', error = NULL, wait_state = NULL, finished_at = NULL, updated_at = ?
            WHERE id = ?
          `).run(ts, runId)
        },
        'IMMEDIATE',
      )
      emitChange({ kind: 'run', workflowId: run.workflowId, runId, status: 'queued' })
      pushInbox({ type: 'start', runId })
      return loadRunRow(db, runId)!
    },

    async rerun(runId: string): Promise<WorkflowRunRecord> {
      const db = requireDbForWrite()
      const prev = loadRunRow(db, runId)
      if (!prev) throw new Error(`Workflow run "${runId}" was not found.`)
      const workflow = loadWorkflowRow(db, prev.workflowId)
      if (!workflow) throw new Error(`Workflow "${prev.workflowId}" was not found.`)
      return createRunInternal(workflow, prev.input, {
        runAsBotId: prev.runAsBotId,
        trigger: { kind: 'rerun', parentRunId: prev.id },
      })
    },

    async answerWait(runId: string, answer: unknown): Promise<WorkflowRunRecord | null> {
      const db = requireDbForWrite()
      const run = loadRunRow(db, runId)
      if (!run) return null
      if (!run.waitState || run.waitState.kind !== 'askUser') {
        throw new Error(`Workflow run "${runId}" is not waiting for a user answer.`)
      }
      pushInbox({ type: 'user.answer', runId, waitSeq: run.waitState.seq, answer })
      return loadRunRow(db, runId)
    },

    async listTools() {
      return options.toolCatalog.listWorkflowTools()
    },
  }

  function pruneRetention(pruneOpts?: { maxAgeMs?: number; maxRuns?: number }): number {
    const db = tryGetDb()
    if (!db) return 0
    const maxAgeMs = pruneOpts?.maxAgeMs ?? retentionMaxAgeMs
    const maxRuns = pruneOpts?.maxRuns ?? retentionMaxRuns
    const cutoff = now() - maxAgeMs

    let totalDeleted = 0
    withTransaction(
      db,
      () => {
        const byAge = db
          .prepare(`
            DELETE FROM workflow_runs
            WHERE status IN ('succeeded', 'failed', 'cancelled')
              AND COALESCE(finished_at, updated_at) < ?
          `)
          .run(cutoff)
        totalDeleted += Number(byAge.changes)

        if (maxRuns >= 0) {
          const byCount = db
            .prepare(`
              DELETE FROM workflow_runs
              WHERE id IN (
                SELECT id FROM workflow_runs
                WHERE status IN ('succeeded', 'failed', 'cancelled')
                ORDER BY COALESCE(finished_at, updated_at) DESC
                LIMIT -1 OFFSET ?
              )
            `)
            .run(maxRuns)
          totalDeleted += Number(byCount.changes)
        }
      },
      'IMMEDIATE',
    )
    return totalDeleted
  }

  return {
    register(): void {
      if (registered) return
      registered = true

      options.queues.consume<WorkflowInboxMessage>(
        WORKFLOW_INBOX_QUEUE,
        async (message) => {
          await handleInboxMessage(message)
        },
        {
          concurrency: 4,
          leaseMs: 30_000,
          maxAttempts: 5,
          autoExtendLease: true,
        },
      )

      options.jobs.register<WorkflowAdvanceJobPayload, WorkflowAdvanceJobResult>(WORKFLOW_ADVANCE_JOB_KIND, {
        label: 'Workflow',
        description: 'Execute one durable workflow slice',
        internal: true,
        concurrency: 4,
        maxAttempts: 3,
        leaseMs: 60_000,
        mutexKey: (payload) => (payload?.runId ? `workflow.run:${payload.runId}` : null),
        describeTarget: (payload) => {
          const runId = typeof payload?.runId === 'string' ? payload.runId.trim() : ''
          const needsFallback = Boolean(runId) && !payload?.workflowName
          const fallbackRun = needsFallback
            ? (() => {
                const db = tryGetDb()
                return db ? loadRunRow(db, runId) : null
              })()
            : null
          return formatWorkflowAdvanceTarget(payload, fallbackRun)
        },
        describeResult: (result, payload) => {
          let fallbackError: string | null = null
          if (
            result &&
            typeof result === 'object' &&
            !result.skipped &&
            result.status === 'failed' &&
            !(typeof result.error === 'string' && result.error.trim()) &&
            typeof payload?.runId === 'string' &&
            payload.runId.trim()
          ) {
            const db = tryGetDb()
            fallbackError = db ? loadRunRow(db, payload.runId.trim())?.error ?? null : null
          }
          return formatWorkflowAdvanceResult(result, fallbackError)
        },
        describeResultTone: (result) => {
          if (result && typeof result === 'object' && !result.skipped && result.status === 'failed') {
            return 'warning'
          }
          return 'default'
        },
        resolveCreatedBy: (payload) => {
          const runId = typeof payload?.runId === 'string' ? payload.runId.trim() : ''
          if (!runId) return null
          const db = tryGetDb()
          if (!db) return null
          const run = loadRunRow(db, runId)
          if (!run) return null
          const workflow = loadWorkflowRow(db, run.workflowId)
          return resolveWorkflowAdvanceCreatedBy(
            run,
            workflow,
            (botId) => options.resolveBotContext?.(botId)?.botName ?? null,
          )
        },
        handler: async (payload, ctx) => executeAdvanceJob(payload, ctx.signal),
      })
    },

    start(): void {
      if (shutDown || started) return
      if (!registered) this.register()
      started = true

      const db = tryGetDb()
      if (!db) {
        log.warn('workflows service started in degraded mode (opengit.sqlite unavailable)')
        return
      }

      ensureSystemWorkflows()
      pruneRetention()

      // Recover any runs left in `running` from a prior crash.
      const ts = now()
      const interrupted = db.prepare("SELECT id FROM workflow_runs WHERE status = 'running'").all()
      if (interrupted.length > 0) {
        withTransaction(
          db,
          () => {
            db.prepare("UPDATE workflow_runs SET status = 'queued', updated_at = ? WHERE status = 'running'").run(ts)
          },
          'IMMEDIATE',
        )
        for (const row of interrupted) {
          scheduleAdvanceJob(String(row.id))
        }
      }

      // Ensure queued runs (e.g. created right before crash) have an advance job scheduled.
      const queued = db.prepare("SELECT id FROM workflow_runs WHERE status = 'queued'").all()
      for (const row of queued) {
        scheduleAdvanceJob(String(row.id))
      }

      // Re-attach durable #104 event subscriptions for runs waiting on `waitFor`.
      const waitingRows = db
        .prepare("SELECT id, wait_state FROM workflow_runs WHERE status IN ('waiting', 'paused') AND wait_state IS NOT NULL")
        .all()
      for (const row of waitingRows) {
        const ws = parseJsonSafe<WorkflowWaitState | null>(row.wait_state, null)
        if (ws && ws.kind === 'waitFor' && !ws.resolved && !ws.timedOut) {
          attachWaitForSubscription(String(row.id), ws, true)
        }
      }
    },

    shutdown(): void {
      if (shutDown) return
      shutDown = true
      for (const entry of activeSlices.values()) {
        entry.controller.abort()
      }
      activeSlices.clear()
      runChangeListeners.clear()
      for (const runId of [...activeWaitSubscriptions.keys()]) {
        unsubscribeWaitFor(runId)
      }
    },

    pruneRetention,
    pushInbox,

    async waitForIdle(): Promise<void> {
      const promises = [...activeSlices.values()].map((entry) => entry.promise)
      if (promises.length > 0) {
        await Promise.allSettled(promises)
      }
    },

    onBotDeleted(botId: string): number {
      const trimmed = typeof botId === 'string' ? botId.trim() : ''
      if (!trimmed) return 0
      const db = tryGetDb()
      if (!db) return 0
      const ts = now()
      let updatedCount = 0
      withTransaction(
        db,
        () => {
          const res = db
            .prepare(`
              UPDATE workflows
              SET owner_bot_id = NULL,
                  run_as_bot_id = CASE WHEN run_as_bot_id = ? THEN NULL ELSE run_as_bot_id END,
                  enabled = 0,
                  updated_at = ?
              WHERE owner_bot_id = ?
            `)
            .run(trimmed, ts, trimmed)
          updatedCount = Number(res.changes ?? 0)
        },
        'IMMEDIATE',
      )
      if (updatedCount > 0) {
        emitChange({ kind: 'workflows', ownerBotId: null, previousOwnerBotId: trimmed })
      }
      return updatedCount
    },

    countByOwner(botId: string): number {
      const trimmed = typeof botId === 'string' ? botId.trim() : ''
      if (!trimmed) return 0
      const db = tryGetDb()
      if (!db) return 0
      const row = db.prepare('SELECT COUNT(*) AS count FROM workflows WHERE owner_bot_id = ?').get(trimmed)
      return Number(row?.count ?? 0) || 0
    },

    listRunsForBotSync(
      botId: string,
      listOptions?: { activeOnly?: boolean; limit?: number },
    ): WorkflowRunRecord[] {
      const trimmed = typeof botId === 'string' ? botId.trim() : ''
      if (!trimmed) return []
      const db = tryGetDb()
      if (!db) return []
      const limit =
        listOptions?.limit !== undefined && Number.isFinite(listOptions.limit) && listOptions.limit >= 1
          ? Math.floor(listOptions.limit)
          : 100
      const activeClause = listOptions?.activeOnly
        ? "AND r.status IN ('queued', 'running', 'waiting', 'paused')"
        : ''
      const rows = db
        .prepare(`
          SELECT r.*, w.name AS workflow_name
          FROM workflow_runs r
          LEFT JOIN workflows w ON w.id = r.workflow_id
          WHERE (w.owner_bot_id = ? OR r.run_as_bot_id = ?)
          ${activeClause}
          ORDER BY
            CASE WHEN r.status IN ('queued', 'running', 'waiting', 'paused') THEN 0 ELSE 1 END ASC,
            COALESCE(r.finished_at, r.updated_at) DESC,
            r.created_at DESC
          LIMIT ?
        `)
        .all(trimmed, trimmed, limit)
      return rows.map((row) => rowToWorkflowRun(row))
    },

    getRunBotAttributionSync(
      runId: string,
    ): { ownerBotId: string | null; runAsBotId: string | null } | null {
      const trimmed = typeof runId === 'string' ? runId.trim() : ''
      if (!trimmed) return null
      const db = tryGetDb()
      if (!db) return null
      const row = db
        .prepare(`
          SELECT r.run_as_bot_id, w.owner_bot_id
          FROM workflow_runs r
          LEFT JOIN workflows w ON w.id = r.workflow_id
          WHERE r.id = ?
        `)
        .get(trimmed)
      if (!row) return null
      return {
        ownerBotId: nullableString(row.owner_bot_id),
        runAsBotId: nullableString(row.run_as_bot_id),
      }
    },

    subscribeRunChanged(runId: string, listener: (status: WorkflowRunStatus) => void): () => void {
      let set = runChangeListeners.get(runId)
      if (!set) {
        set = new Set()
        runChangeListeners.set(runId, set)
      }
      set.add(listener)
      return () => {
        const current = runChangeListeners.get(runId)
        if (!current) return
        current.delete(listener)
        if (current.size === 0) runChangeListeners.delete(runId)
      }
    },

    api,
  }
}
