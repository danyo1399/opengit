/**
 * Bot background-job management tools registered under category `'jobs'`
 * (bot-only, workflow-ineligible, approval `'none'`, scope `'bot'`):
 *
 * Read-only tools (`readOnlySafe: true`, `mutating: false`):
 * - `list_jobs`: search, filter, sort, and paginate safe job summaries across the full matching dataset.
 * - `get_job`: inspect one safe `JobSummary` by ID (never exposing raw payloads or secrets).
 *
 * Mutating tools (`readOnlySafe: false`, `mutating: true`, audited under `scope: 'bot'`):
 * - `cancel_job`: cancel any non-internal queued or running job (rejecting internal `workflow.advance` jobs).
 * - `retry_job`: retry any non-internal terminal job (rejecting internal `workflow.advance` jobs).
 */
import { toolSummary } from '../shared/agentChat'
import {
  formatJobCreatedBy,
  isJobCreatedByKind,
  isJobSortField,
  isJobState,
  isTerminalJobState,
  JOB_CREATED_BY_KINDS,
  JOB_SORT_FIELDS,
  JOB_STATES,
  type JobCreatedBy,
  type JobCreatedByKind,
  type JobSortDirection,
  type JobSortField,
  type JobState,
  type JobSummary,
  type JobWaitingReason,
} from '../shared/jobs'
import { WORKFLOW_ADVANCE_JOB_KIND } from '../shared/workflows'
import type { BotTool, BotToolContext, BotToolRegistry } from './botToolRegistry'
import type { JobsService } from './jobs'
import { redact } from './logFile'

export const BOT_JOB_READ_TOOL_NAMES = ['list_jobs', 'get_job'] as const
export const BOT_JOB_MUTATING_TOOL_NAMES = ['cancel_job', 'retry_job'] as const
export const BOT_JOB_TOOL_NAMES = [...BOT_JOB_READ_TOOL_NAMES, ...BOT_JOB_MUTATING_TOOL_NAMES] as const

export const DEFAULT_LIST_JOBS_LIMIT = 20
export const MAX_LIST_JOBS_LIMIT = 100

const MAX_SUMMARY_FIELD_CHARS = 300
const MAX_ERROR_FIELD_CHARS = 400
const MAX_TARGET_FIELD_CHARS = 200

export interface CreateJobBotToolsOptions {
  jobs: JobsService
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
}

function sanitizeAndTruncate(value: string | null | undefined, maxLen: number): string | null {
  if (typeof value !== 'string') return null
  const cleaned = redact(value).replace(/\s+/g, ' ').trim()
  if (!cleaned) return null
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

function sanitizeCreatedBy(createdBy: JobCreatedBy): JobCreatedBy {
  if (createdBy.kind === 'bot') {
    const botName = sanitizeAndTruncate(createdBy.botName, 120)
    return botName ? { kind: 'bot', botId: createdBy.botId, botName } : { kind: 'bot', botId: createdBy.botId }
  }
  if (createdBy.kind === 'system') {
    const source = sanitizeAndTruncate(createdBy.source, 120)
    return source ? { kind: 'system', source } : { kind: 'system' }
  }
  return { kind: 'user' }
}

/** Return a bounded, credential-redacted copy of a `JobSummary` safe for bot tool responses. */
export function sanitizeJobSummaryForTool(summary: JobSummary): JobSummary {
  return {
    ...summary,
    label: sanitizeAndTruncate(summary.label, 120) ?? summary.kind,
    description: sanitizeAndTruncate(summary.description, MAX_SUMMARY_FIELD_CHARS),
    target: sanitizeAndTruncate(summary.target, MAX_TARGET_FIELD_CHARS),
    resultSummary: sanitizeAndTruncate(summary.resultSummary, MAX_SUMMARY_FIELD_CHARS),
    lastError: sanitizeAndTruncate(summary.lastError, MAX_ERROR_FIELD_CHARS),
    createdBy: sanitizeCreatedBy(summary.createdBy),
  }
}

function formatIsoTime(ts: number | null): string {
  if (ts === null || !Number.isFinite(ts)) return '—'
  try {
    return new Date(ts).toISOString()
  } catch {
    return String(ts)
  }
}

function formatWaitingReasonText(reason: JobWaitingReason | null): string | null {
  if (!reason) return null
  switch (reason.type) {
    case 'scheduled':
      return `scheduled for ${formatIsoTime(reason.runAt)}`
    case 'mutex':
      return `waiting on mutex ${reason.mutexKey}`
    case 'scheduler':
      return `waiting on scheduler ${reason.schedulerKey}`
    case 'concurrency':
      return `waiting on ${reason.key} (${reason.limit} running)`
    case 'unknown-kind':
      return `unregistered kind (${reason.kind})`
  }
}

function formatCreatedByAudit(createdBy: JobCreatedBy): string {
  if (createdBy.kind === 'bot') {
    return createdBy.botName ? `bot:${createdBy.botName} (${createdBy.botId})` : `bot:${createdBy.botId}`
  }
  if (createdBy.kind === 'user') return 'user'
  return createdBy.source ? `system:${createdBy.source}` : 'system'
}

function buildAuditDetail(action: 'cancel' | 'retry', summary: JobSummary, note?: string): string {
  const parts = [
    `${action} ${summary.kind} ${summary.id}`,
    `createdBy=${formatCreatedByAudit(summary.createdBy)}`,
  ]
  if (summary.target) parts.push(`target=${summary.target}`)
  if (note) parts.push(note)
  return redact(parts.join(' · '))
}

function formatJobListLine(summary: JobSummary): string {
  const head = [
    `[${summary.state}]`,
    summary.label,
    `(${summary.kind})`,
    `id=${summary.id}`,
  ]
  if (summary.internal) head.push('[internal]')
  const meta: string[] = [
    formatJobCreatedBy(summary.createdBy),
    `attempts=${summary.attempts}/${summary.maxAttempts}`,
    `updated=${formatIsoTime(summary.updatedAt)}`,
  ]
  if (summary.target) meta.unshift(`target="${summary.target}"`)
  const waiting = summary.state === 'queued' ? formatWaitingReasonText(summary.waitingReason) : null
  if (waiting) meta.push(waiting)
  if (summary.resultSummary) meta.push(`result="${summary.resultSummary}"`)
  if (summary.lastError) meta.push(`error="${summary.lastError}"`)
  return `- ${head.join(' ')} — ${meta.join(' · ')}`
}

function formatJobDetailBlock(summary: JobSummary): string {
  const lines = [
    `Job \`${summary.id}\` (${summary.label} / ${summary.kind})`,
    `- State: ${summary.state}${summary.internal ? ' (internal)' : ''}`,
    `- Created by: ${formatJobCreatedBy(summary.createdBy)}${summary.createdBy.kind === 'bot' ? ` (botId: ${summary.createdBy.botId})` : ''}`,
    `- Attempts: ${summary.attempts}/${summary.maxAttempts} (priority: ${summary.priority})`,
  ]
  if (summary.description) lines.push(`- Description: ${summary.description}`)
  if (summary.target) lines.push(`- Target: ${summary.target}`)
  if (summary.uniqueKey) lines.push(`- Unique key: ${summary.uniqueKey}`)
  if (summary.schedulerKey) lines.push(`- Scheduler key: ${summary.schedulerKey}`)
  if (summary.mutexKey) lines.push(`- Mutex key: ${summary.mutexKey}`)
  const waiting = summary.state === 'queued' ? formatWaitingReasonText(summary.waitingReason) : null
  if (waiting) lines.push(`- Waiting: ${waiting}`)
  lines.push(`- Created at: ${formatIsoTime(summary.createdAt)}`)
  lines.push(`- Run at: ${formatIsoTime(summary.runAt)}`)
  if (summary.startedAt !== null) lines.push(`- Started at: ${formatIsoTime(summary.startedAt)}`)
  if (summary.finishedAt !== null) lines.push(`- Finished at: ${formatIsoTime(summary.finishedAt)}`)
  lines.push(`- Updated at: ${formatIsoTime(summary.updatedAt)}`)
  if (summary.resultSummary) {
    lines.push(`- Result${summary.resultTone !== 'default' ? ` (${summary.resultTone})` : ''}: ${summary.resultSummary}`)
  }
  if (summary.lastError) {
    lines.push(`- Last error: ${summary.lastError}`)
  }
  return lines.join('\n')
}

function extractWorkflowRunId(jobs: JobsService, jobId: string): string | null {
  const record = jobs.get(jobId)
  if (!record || !record.payload || typeof record.payload !== 'object' || Array.isArray(record.payload)) {
    return null
  }
  const raw = (record.payload as Record<string, unknown>).runId
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

function isProtectedInternalJob(summary: JobSummary): boolean {
  return summary.internal || summary.kind === WORKFLOW_ADVANCE_JOB_KIND
}

/** Create the 4 bot-only background job management tools under category `'jobs'`. */
export function createJobBotTools(options: CreateJobBotToolsOptions): BotTool[] {
  const { jobs } = options

  const listJobsTool: BotTool = {
    name: 'list_jobs',
    label: 'List background jobs',
    category: 'jobs',
    scope: 'bot',
    workflowEligible: false,
    botEligible: true,
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Search, filter, sort, and paginate durable background jobs across this profile',
    description:
      'Inspect durable background jobs in this OpenGit profile with optional substring search over safe summary fields (never raw payloads or secrets), filters by state/kind/creator/mineOnly/includeInternal, sorting, and pagination over the full matching dataset. Internal workflow engine jobs (`workflow.advance`) are excluded by default unless `includeInternal: true`.',
    parameters: {
      type: 'object',
      properties: {
        search: {
          type: 'string',
          description:
            'Optional case-insensitive substring search across safe summary fields (id, kind, label, description, target, resultSummary, lastError, keys, and creator bot name/id).',
        },
        states: {
          type: 'array',
          items: { type: 'string', enum: [...JOB_STATES] },
          description: 'Optional list of job states to match (queued, running, done, failed, cancelled).',
        },
        kinds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional exact job kinds to match (e.g. bot.command, routine.fire, workflow.advance).',
        },
        includeInternal: {
          type: 'boolean',
          description: 'Include internal engine jobs such as workflow.advance (default false).',
        },
        mineOnly: {
          type: 'boolean',
          description: 'Only include jobs created by this bot (default false).',
        },
        createdByKind: {
          type: 'string',
          enum: [...JOB_CREATED_BY_KINDS],
          description: 'Optional creator actor kind filter (bot, user, or system).',
        },
        createdByBotId: {
          type: 'string',
          description: 'Optional creator bot ID filter.',
        },
        sortBy: {
          type: 'string',
          enum: [...JOB_SORT_FIELDS],
          description:
            'Field to sort by (createdAt, updatedAt, startedAt, finishedAt, runAt, priority, attempts, state, kind). Default: updatedAt.',
        },
        sortDir: {
          type: 'string',
          enum: ['asc', 'desc'],
          description: 'Sort direction (asc or desc). Default: desc.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LIST_JOBS_LIMIT,
          description: `Maximum jobs per page (1–${MAX_LIST_JOBS_LIMIT}, default ${DEFAULT_LIST_JOBS_LIMIT}).`,
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Number of matching jobs to skip for pagination (default 0).',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('list_jobs', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { aborted: true }, isError: true }
      }
      if (!ctx.botId || !ctx.botId.trim()) {
        return { text: 'list_jobs is only available inside a bot session.', details: { error: true }, isError: true }
      }

      const p = asRecord(args)

      let search: string | undefined
      if (p.search !== undefined) {
        if (typeof p.search !== 'string') {
          return { text: 'Invalid search: provide a string.', details: { error: true }, isError: true }
        }
        search = p.search.trim() || undefined
      }

      let states: JobState[] | undefined
      if (p.states !== undefined) {
        if (!Array.isArray(p.states)) {
          return {
            text: `Invalid states: provide an array of valid states (${JOB_STATES.join(', ')}).`,
            details: { error: true },
            isError: true,
          }
        }
        const invalidStates: string[] = []
        const validStates: JobState[] = []
        for (const item of p.states) {
          if (typeof item === 'string' && isJobState(item)) {
            if (!validStates.includes(item)) validStates.push(item)
          } else {
            invalidStates.push(String(item))
          }
        }
        if (invalidStates.length > 0) {
          return {
            text: `Invalid state(s): ${invalidStates.join(', ')}. Valid states are: ${JOB_STATES.join(', ')}.`,
            details: { error: true },
            isError: true,
          }
        }
        if (validStates.length > 0) states = validStates
      }

      let kinds: string[] | undefined
      if (p.kinds !== undefined) {
        if (!Array.isArray(p.kinds)) {
          return {
            text: 'Invalid kinds: provide an array of non-empty job kind strings (e.g. ["bot.command", "routine.fire"]).',
            details: { error: true },
            isError: true,
          }
        }
        const parsedKinds: string[] = []
        for (const item of p.kinds) {
          if (typeof item !== 'string' || !item.trim()) {
            return {
              text: 'Invalid kinds: every job kind must be a non-empty string.',
              details: { error: true },
              isError: true,
            }
          }
          const trimmed = item.trim()
          if (!parsedKinds.includes(trimmed)) parsedKinds.push(trimmed)
        }
        if (parsedKinds.length > 0) kinds = parsedKinds
      }

      let includeInternal = false
      if (p.includeInternal !== undefined) {
        if (typeof p.includeInternal !== 'boolean') {
          return { text: 'Invalid includeInternal: provide a boolean.', details: { error: true }, isError: true }
        }
        includeInternal = p.includeInternal
      }

      let mineOnly = false
      if (p.mineOnly !== undefined) {
        if (typeof p.mineOnly !== 'boolean') {
          return { text: 'Invalid mineOnly: provide a boolean.', details: { error: true }, isError: true }
        }
        mineOnly = p.mineOnly
      }

      let createdByKind: JobCreatedByKind | undefined
      if (p.createdByKind !== undefined) {
        if (typeof p.createdByKind !== 'string' || !isJobCreatedByKind(p.createdByKind)) {
          return {
            text: `Invalid createdByKind "${String(p.createdByKind)}". Valid values are: ${JOB_CREATED_BY_KINDS.join(', ')}.`,
            details: { error: true },
            isError: true,
          }
        }
        createdByKind = p.createdByKind
      }

      let createdByBotId: string | undefined
      if (p.createdByBotId !== undefined) {
        if (typeof p.createdByBotId !== 'string' || !p.createdByBotId.trim()) {
          return {
            text: 'Invalid createdByBotId: provide a non-empty bot ID string.',
            details: { error: true },
            isError: true,
          }
        }
        createdByBotId = p.createdByBotId.trim()
      }

      let sortBy: JobSortField = 'updatedAt'
      if (p.sortBy !== undefined) {
        if (typeof p.sortBy !== 'string' || !isJobSortField(p.sortBy)) {
          return {
            text: `Invalid sortBy "${String(p.sortBy)}". Valid sort fields are: ${JOB_SORT_FIELDS.join(', ')}.`,
            details: { error: true },
            isError: true,
          }
        }
        sortBy = p.sortBy
      }

      let sortDir: JobSortDirection = 'desc'
      if (p.sortDir !== undefined) {
        if (p.sortDir !== 'asc' && p.sortDir !== 'desc') {
          return {
            text: `Invalid sortDir "${String(p.sortDir)}". Valid values are: asc, desc.`,
            details: { error: true },
            isError: true,
          }
        }
        sortDir = p.sortDir
      }

      let limit = DEFAULT_LIST_JOBS_LIMIT
      if (p.limit !== undefined) {
        if (typeof p.limit !== 'number' || !Number.isFinite(p.limit)) {
          return {
            text: `Invalid limit: provide a finite integer between 1 and ${MAX_LIST_JOBS_LIMIT}.`,
            details: { error: true },
            isError: true,
          }
        }
        limit = Math.max(1, Math.min(MAX_LIST_JOBS_LIMIT, Math.floor(p.limit)))
      }

      let offset = 0
      if (p.offset !== undefined) {
        if (typeof p.offset !== 'number' || !Number.isFinite(p.offset) || p.offset < 0) {
          return {
            text: 'Invalid offset: provide a non-negative finite integer.',
            details: { error: true },
            isError: true,
          }
        }
        offset = Math.floor(p.offset)
      }

      // Resolve mineOnly intersection with explicit createdByKind / createdByBotId.
      const callerBotId = ctx.botId.trim()
      let effectiveCreatedByKind = createdByKind
      let effectiveCreatedByBotId = createdByBotId
      if (mineOnly) {
        if (
          (effectiveCreatedByKind && effectiveCreatedByKind !== 'bot') ||
          (effectiveCreatedByBotId && effectiveCreatedByBotId !== callerBotId)
        ) {
          return {
            text: 'No background jobs matched the requested filters (0 total).',
            details: { jobs: [], total: 0, limit, offset, hasMore: false },
          }
        }
        effectiveCreatedByKind = 'bot'
        effectiveCreatedByBotId = callerBotId
      }

      try {
        const result = jobs.querySummaries({
          search,
          states,
          kinds,
          includeInternal,
          createdByKind: effectiveCreatedByKind,
          createdByBotId: effectiveCreatedByBotId,
          sortBy,
          sortDir,
          limit,
          offset,
        })
        const safeJobs = result.jobs.map(sanitizeJobSummaryForTool)
        const details = {
          jobs: safeJobs,
          total: result.total,
          limit: result.limit,
          offset: result.offset,
          hasMore: result.hasMore,
        }
        if (safeJobs.length === 0) {
          const hint =
            !includeInternal && result.total === 0
              ? ' (Internal workflow jobs are excluded unless includeInternal: true.)'
              : ''
          return {
            text: `No background jobs matched (${result.total} total, offset ${result.offset}).${hint}`,
            details,
          }
        }
        const header = `Background jobs (${safeJobs.length} shown of ${result.total} total, offset ${result.offset}, sort ${sortBy} ${sortDir}${result.hasMore ? ', hasMore=true' : ''}):`
        return {
          text: `${header}\n${safeJobs.map(formatJobListLine).join('\n')}`,
          details,
        }
      } catch (error) {
        const message = redact(error instanceof Error ? error.message : String(error))
        return {
          text: `Failed to list background jobs: ${message}`,
          details: { error: true, message },
          isError: true,
        }
      }
    },
  }

  const getJobTool: BotTool = {
    name: 'get_job',
    label: 'Get background job',
    category: 'jobs',
    scope: 'bot',
    workflowEligible: false,
    botEligible: true,
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Inspect detailed safe summary metadata for a single background job by jobId',
    description:
      'Retrieve the safe summary for a single background job by ID (including creator provenance, label, description, target, state, attempts, timestamps, waiting reason, result summary, and last error) without exposing raw payloads or secrets.',
    parameters: {
      type: 'object',
      properties: {
        jobId: {
          type: 'string',
          description: 'The background job ID to inspect.',
        },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('get_job', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { aborted: true }, isError: true }
      }
      if (!ctx.botId || !ctx.botId.trim()) {
        return { text: 'get_job is only available inside a bot session.', details: { found: false }, isError: true }
      }
      const p = asRecord(args)
      const jobId = typeof p.jobId === 'string' ? p.jobId.trim() : ''
      if (!jobId) {
        return { text: 'Provide a non-empty jobId to inspect.', details: { found: false }, isError: true }
      }

      try {
        const summary = jobs.getSummary(jobId)
        if (!summary) {
          return {
            text: `Background job "${jobId}" was not found.`,
            details: { found: false, jobId },
            isError: true,
          }
        }
        const safe = sanitizeJobSummaryForTool(summary)
        return {
          text: formatJobDetailBlock(safe),
          details: { found: true, job: safe },
        }
      } catch (error) {
        const message = redact(error instanceof Error ? error.message : String(error))
        return {
          text: `Failed to inspect background job "${jobId}": ${message}`,
          details: { found: false, jobId, error: message },
          isError: true,
        }
      }
    },
  }

  const cancelJobTool: BotTool = {
    name: 'cancel_job',
    label: 'Cancel background job',
    category: 'jobs',
    scope: 'bot',
    workflowEligible: false,
    botEligible: true,
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Cancel any non-internal queued or running background job by jobId (audited)',
    description:
      'Cancel a queued or running non-internal background job by jobId via the durable jobs service (audited). Already-terminal jobs return an idempotent status. Internal workflow engine jobs (`workflow.advance`) cannot be cancelled here — use `cancel_workflow_run` or the Workflows view instead.',
    parameters: {
      type: 'object',
      properties: {
        jobId: {
          type: 'string',
          description: 'The background job ID to cancel.',
        },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('cancel_job', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { cancelled: false, aborted: true }, isError: true }
      }
      if (!ctx.botId || !ctx.botId.trim()) {
        return { text: 'cancel_job is only available inside a bot session.', details: { cancelled: false }, isError: true }
      }
      const p = asRecord(args)
      const jobId = typeof p.jobId === 'string' ? p.jobId.trim() : ''
      if (!jobId) {
        return { text: 'Provide a non-empty jobId to cancel.', details: { cancelled: false }, isError: true }
      }

      const existing = jobs.getSummary(jobId)
      if (!existing) {
        return {
          text: `Background job "${jobId}" was not found.`,
          activityDetail: `cancel unknown job ${jobId}`,
          details: { cancelled: false, found: false, jobId },
          isError: true,
        }
      }

      const safeExisting = sanitizeJobSummaryForTool(existing)
      if (isProtectedInternalJob(safeExisting)) {
        const runId = extractWorkflowRunId(jobs, jobId)
        const runHint = runId ? ` (workflow runId: ${runId})` : ''
        return {
          text: `Cannot cancel internal workflow job "${jobId}" (${safeExisting.kind})${runHint} via cancel_job. Use cancel_workflow_run or cancel the run from the Workflows view instead.`,
          activityDetail: buildAuditDetail('cancel', safeExisting, 'rejected: internal workflow job'),
          details: {
            cancelled: false,
            rejectedInternal: true,
            jobId,
            kind: safeExisting.kind,
            ...(runId ? { workflowRunId: runId } : {}),
            job: safeExisting,
          },
          isError: true,
        }
      }

      if (isTerminalJobState(safeExisting.state)) {
        return {
          text: `Background job \`${safeExisting.id}\` (${safeExisting.kind}) is already ${safeExisting.state}.`,
          activityDetail: buildAuditDetail('cancel', safeExisting, `already ${safeExisting.state}`),
          details: {
            cancelled: false,
            alreadyTerminal: true,
            job: safeExisting,
          },
        }
      }

      try {
        const cancelled = jobs.cancel(jobId)
        if (!cancelled) {
          return {
            text: `Background job "${jobId}" was not found.`,
            activityDetail: buildAuditDetail('cancel', safeExisting, 'not found'),
            details: { cancelled: false, found: false, jobId },
            isError: true,
          }
        }
        const updated = sanitizeJobSummaryForTool(jobs.getSummary(jobId) ?? safeExisting)
        return {
          text: `Cancelled background job \`${updated.id}\` (${updated.label} / ${updated.kind}, ${formatJobCreatedBy(updated.createdBy)}).`,
          activityDetail: buildAuditDetail('cancel', updated),
          details: {
            cancelled: true,
            alreadyTerminal: false,
            job: updated,
          },
        }
      } catch (error) {
        const message = redact(error instanceof Error ? error.message : String(error))
        return {
          text: `Failed to cancel background job "${jobId}": ${message}`,
          activityDetail: buildAuditDetail('cancel', safeExisting, `error=${message}`),
          details: { cancelled: false, jobId, error: message },
          isError: true,
        }
      }
    },
  }

  const retryJobTool: BotTool = {
    name: 'retry_job',
    label: 'Retry background job',
    category: 'jobs',
    scope: 'bot',
    workflowEligible: false,
    botEligible: true,
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Retry a terminal non-internal background job (resets attempts to 0 and requeues, audited)',
    description:
      'Retry a terminal (`done`, `failed`, or `cancelled`) non-internal background job by jobId via the durable jobs service, resetting attempts to 0 and requeuing it (audited). Rejects non-terminal jobs (`queued`/`running`). Internal workflow engine jobs (`workflow.advance`) cannot be retried here — use workflow controls in the Workflows view instead.',
    parameters: {
      type: 'object',
      properties: {
        jobId: {
          type: 'string',
          description: 'The terminal background job ID to retry.',
        },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('retry_job', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) {
        return { text: 'Aborted.', details: { retried: false, aborted: true }, isError: true }
      }
      if (!ctx.botId || !ctx.botId.trim()) {
        return { text: 'retry_job is only available inside a bot session.', details: { retried: false }, isError: true }
      }
      const p = asRecord(args)
      const jobId = typeof p.jobId === 'string' ? p.jobId.trim() : ''
      if (!jobId) {
        return { text: 'Provide a non-empty jobId to retry.', details: { retried: false }, isError: true }
      }

      const existing = jobs.getSummary(jobId)
      if (!existing) {
        return {
          text: `Background job "${jobId}" was not found.`,
          activityDetail: `retry unknown job ${jobId}`,
          details: { retried: false, found: false, jobId },
          isError: true,
        }
      }

      const safeExisting = sanitizeJobSummaryForTool(existing)
      if (isProtectedInternalJob(safeExisting)) {
        const runId = extractWorkflowRunId(jobs, jobId)
        const runHint = runId ? ` (workflow runId: ${runId})` : ''
        return {
          text: `Cannot retry internal workflow job "${jobId}" (${safeExisting.kind})${runHint} via retry_job. Use workflow controls in the Workflows view (or start a new run via run_workflow) instead of retrying engine slices.`,
          activityDetail: buildAuditDetail('retry', safeExisting, 'rejected: internal workflow job'),
          details: {
            retried: false,
            rejectedInternal: true,
            jobId,
            kind: safeExisting.kind,
            ...(runId ? { workflowRunId: runId } : {}),
            job: safeExisting,
          },
          isError: true,
        }
      }

      try {
        jobs.retry(jobId)
        const updated = sanitizeJobSummaryForTool(jobs.getSummary(jobId) ?? safeExisting)
        return {
          text: `Requeued background job \`${updated.id}\` (${updated.label} / ${updated.kind}, attempts reset to ${updated.attempts}/${updated.maxAttempts}, ${formatJobCreatedBy(updated.createdBy)}).`,
          activityDetail: buildAuditDetail('retry', updated),
          details: {
            retried: true,
            job: updated,
          },
        }
      } catch (error) {
        const message = redact(error instanceof Error ? error.message : String(error))
        return {
          text: `Failed to retry background job "${jobId}": ${message}`,
          activityDetail: buildAuditDetail('retry', safeExisting, `error=${message}`),
          details: { retried: false, jobId, error: message },
          isError: true,
        }
      }
    },
  }

  return [listJobsTool, getJobTool, cancelJobTool, retryJobTool]
}

/** Register `list_jobs`, `get_job`, `cancel_job`, and `retry_job` into a `BotToolRegistry` / `ToolCatalog`. */
export function registerJobBotTools(registry: BotToolRegistry, options: CreateJobBotToolsOptions): void {
  registry.registerAll(createJobBotTools(options))
}
