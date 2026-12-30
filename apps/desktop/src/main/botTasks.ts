/**
 * Main-process unified Bot Tasks service and read model.
 *
 * Composes durable delegated wait records (`bot_wait_tasks` in `bots.sqlite`)
 * with thin, authoritative adapters over existing primitives:
 * - CLI agent watches (`cli_agent_watches`)
 * - Bot-owned non-internal background jobs (`jobs`, excluding internal `workflow.advance` and `routine.fire`)
 * - Bot-owned / run-as durable workflow runs (`workflow_runs`)
 *
 * Existing primitives remain the sole source of truth for execution/delivery;
 * cancellation dispatches directly to the owning primitive with precision scoping.
 */
import { findAgentById } from '../shared/agents'
import {
  activeTasksSummaryEqual,
  buildBotActiveTasksSummary,
  DEFAULT_BOT_TASKS_LIMIT,
  EMPTY_BOT_ACTIVE_TASKS_SUMMARY,
  formatBotTaskId,
  isActiveBotTaskStatus,
  isBotTaskKind,
  isBotTaskStatus,
  isTerminalBotTaskStatus,
  MAX_BOT_TASKS_LIMIT,
  parseBotTaskId,
  sanitizeBotTaskDisplayText,
  sortBotTasks,
  type BotActiveTasksSummary,
  type BotTaskCancelResult,
  type BotTaskKind,
  type BotTasksChangedPayload,
  type BotTasksListOptions,
  type BotTasksListResult,
  type BotTaskStatus,
  type BotTaskSummary,
  type BotWaitTaskRecord,
} from '../shared/botTasks'
import type { CliAgentWatchRecord } from '../shared/cliAgentWatches'
import { isTerminalJobState, type JobSummary, type JobWaitingReason } from '../shared/jobs'
import {
  isTerminalWorkflowRunStatus,
  WORKFLOW_ADVANCE_JOB_KIND,
  type WorkflowRunRecord,
  type WorkflowRunStatus,
} from '../shared/workflows'
import { BOT_COMMAND_JOB_KIND } from './botBackgroundJobs'
import type { BotRecord, BotsDb } from './botsDb'
import type { CliAgentRuntime } from './cliAgentRuntime'
import type { CliAgentsService } from './cliAgents'
import type { CliAgentWatchService } from './cliAgentWatches'
import type { EventBus } from './events'
import type { JobsService } from './jobs'
import { redact } from './logFile'
import type { WorkflowsService } from './workflows'

const ROUTINE_FIRE_JOB_KIND = 'routine.fire'

export interface BotTasksLiveTargetState {
  busy: boolean
  waitingApproval: boolean
  activeWaitTaskIds: ReadonlySet<string>
  activeTurnId: string | null
}

export interface BotTasksCancelWaitTargetResult {
  inboxRemoved: boolean
  targetTurnAborted: boolean
  targetTurnSkippedReason: string | null
  error?: string
}

export interface BotTasksCancelActor {
  kind: 'user' | 'bot' | 'system'
  botId?: string
}

export interface CreateBotTasksServiceOptions {
  getBotsDb: () => BotsDb | null
  getLiveTargetState?: (botId: string) => BotTasksLiveTargetState | null
  isInboxItemQueued?: (inboxId: string) => boolean
  cancelWaitTarget?: (input: {
    targetBotId: string
    waitTaskId: string
    targetInboxId: string | null
    targetTurnId: string | null
  }) => Promise<BotTasksCancelWaitTargetResult>
  onBotListIndicatorChanged?: () => void
  jobs?: Pick<JobsService, 'querySummaries' | 'getSummary' | 'get' | 'cancel' | 'onJobChange' | 'isInternalKind'> | null
  cliAgentWatches?: Pick<CliAgentWatchService, 'listWatches' | 'getWatch' | 'cancelWatch' | 'onWatchChange'> | null
  cliAgents?: Pick<CliAgentsService, 'cliAgentsApi'> | null
  cliAgentRuntime?: Pick<CliAgentRuntime, 'getSessionSnapshot' | 'onSessionChange'> | null
  workflows?: Pick<WorkflowsService, 'listRunsForBotSync' | 'getRunBotAttributionSync' | 'api'> | null
  eventBus?: Pick<EventBus, 'publish' | 'subscribe'> | null
  now?: () => number
}

export interface BotTasksService {
  /** Attach live source listeners (jobs, CLI watches, CLI runtime, workflows). */
  start(): void
  /** Detach all listeners cleanly on shutdown. */
  shutdown(): void
  /** List unified active and recent terminal tasks for `botId`. */
  listTasks(botId: string, options?: BotTasksListOptions): Promise<BotTasksListResult>
  /** Fetch one unified sanitized task summary by namespaced `taskId` scoped to `botId`. */
  getTask(botId: string, taskId: string): Promise<BotTaskSummary | null>
  /** Resolve all candidate owning/run-as bot IDs for a namespaced `taskId`. */
  resolveTaskOwnerBotIds(taskId: string): Promise<string[]>
  /** Resolve the primary owning bot ID for a namespaced `taskId`, or `null` if unknown. */
  resolveTaskOwnerBotId(taskId: string): Promise<string | null>
  /** Cancel a permitted non-terminal task owned by `botId`, dispatching to its owning primitive. */
  cancelTask(input: {
    botId: string
    taskId: string
    actor: BotTasksCancelActor
  }): Promise<BotTaskCancelResult>
  /** Synchronously compute lightweight active-task indicator summary for list/roster display. */
  getActiveTasksSummary(botId: string): BotActiveTasksSummary
  /** Broadcast a sanitized `bot.tasks` change event (and refresh bot list if indicator changed). */
  notifyBotTasksChanged(botId: string, reason: string): void
}

function safeText(raw: string | null | undefined, maxLen = 200): string {
  if (typeof raw !== 'string') return ''
  return sanitizeBotTaskDisplayText(redact(raw), maxLen)
}

function safeNullableText(raw: string | null | undefined, maxLen = 240): string | null {
  const cleaned = safeText(raw, maxLen)
  return cleaned.length > 0 ? cleaned : null
}

function formatJobWaitingReasonSafe(reason: JobWaitingReason | null): string | null {
  if (!reason) return null
  switch (reason.type) {
    case 'scheduled':
      return 'Scheduled'
    case 'mutex':
      return 'Waiting on exclusive lock'
    case 'scheduler':
      return 'Waiting on prior run'
    case 'concurrency':
      return `Waiting on concurrency limit (${reason.limit} running)`
    case 'unknown-kind':
      return 'Waiting for handler'
  }
}

function mapJobStatus(job: JobSummary): BotTaskStatus {
  switch (job.state) {
    case 'queued':
      return 'queued'
    case 'running':
      return 'running'
    case 'done':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
  }
}

function mapWorkflowRunStatus(run: WorkflowRunRecord): BotTaskStatus {
  switch (run.status as WorkflowRunStatus) {
    case 'queued':
      return 'queued'
    case 'running':
      return 'running'
    case 'waiting':
      return run.waitState?.kind === 'askUser' ? 'waiting_approval' : 'waiting'
    case 'paused':
      return 'paused'
    case 'succeeded':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
  }
}

function mapWatchStatus(
  watch: CliAgentWatchRecord,
  liveActivity?: string | null,
): { status: BotTaskStatus; outcome: string | null; error: string | null } {
  if (watch.status === 'active') {
    const act = (liveActivity ?? watch.lastObservedActivity ?? '').toLowerCase()
    if (act === 'waiting') {
      return { status: 'waiting_approval', outcome: null, error: null }
    }
    return { status: 'waiting', outcome: null, error: null }
  }
  if (watch.status === 'timed-out') {
    return {
      status: 'timed_out',
      outcome: 'timed_out',
      error: safeNullableText(watch.fireReason) ?? 'Watch timed out before condition matched.',
    }
  }
  if (watch.status === 'cancelled') {
    return {
      status: 'cancelled',
      outcome: safeNullableText(watch.fireReason, 80) ?? 'cancelled',
      error: null,
    }
  }
  // watch.status === 'fired'
  const reason = safeNullableText(watch.fireReason, 240)
  const lower = (reason ?? '').toLowerCase()
  if (lower.includes('fail') || lower.includes('error')) {
    return { status: 'failed', outcome: 'failed', error: reason ?? 'CLI agent turn failed.' }
  }
  return { status: 'completed', outcome: reason ?? 'completed', error: null }
}

function formatWatchUntilLabel(until: CliAgentWatchRecord['until']): string {
  switch (until) {
    case 'attention':
      return 'attention'
    case 'turn_complete':
      return 'turn complete'
    case 'waiting':
      return 'waiting for input'
    case 'ended':
      return 'session exit'
    case 'status_change':
      return 'status change'
  }
}

function isIncludedBackgroundJob(job: JobSummary, botId: string): boolean {
  if (job.internal) return false
  if (job.kind === WORKFLOW_ADVANCE_JOB_KIND || job.kind === ROUTINE_FIRE_JOB_KIND) return false
  return job.createdBy.kind === 'bot' && job.createdBy.botId === botId
}

export function createBotTasksService(options: CreateBotTasksServiceOptions): BotTasksService {
  const now = options.now ?? (() => Date.now())
  const unsubscribes: Array<() => void> = []
  const lastActiveSummaryByBot = new Map<string, BotActiveTasksSummary>()
  let started = false
  let shutDown = false

  function resolveWaitLiveStatus(wait: BotWaitTaskRecord): BotTaskStatus {
    if (isTerminalBotTaskStatus(wait.status)) return wait.status
    const live = options.getLiveTargetState?.(wait.targetBotId) ?? null
    if (live) {
      const matchesTurn =
        live.activeWaitTaskIds.has(wait.id) ||
        (wait.targetTurnId !== null && live.activeTurnId === wait.targetTurnId)
      if (matchesTurn) {
        if (live.waitingApproval) return 'waiting_approval'
        if (live.busy) return 'running'
        return 'waiting'
      }
    }
    if (wait.targetInboxId && options.isInboxItemQueued?.(wait.targetInboxId)) {
      return 'queued'
    }
    if (wait.status === 'queued' || wait.status === 'running' || wait.status === 'waiting_approval') {
      // If inbox item was already dispatched or no longer queued and live session isn't actively streaming,
      // wait is in delivered/waiting state awaiting reply or settle.
      if (wait.targetInboxId && options.isInboxItemQueued && !options.isInboxItemQueued(wait.targetInboxId)) {
        return wait.status === 'waiting_approval' ? 'waiting_approval' : 'waiting'
      }
      return wait.status
    }
    return 'waiting'
  }

  function projectWaitTask(
    wait: BotWaitTaskRecord,
    botsById: ReadonlyMap<string, BotRecord>,
  ): BotTaskSummary {
    const targetBot = botsById.get(wait.targetBotId)
    const status = resolveWaitLiveStatus(wait)
    const terminal = isTerminalBotTaskStatus(status)
    const targetName = targetBot?.name || wait.targetBotName || wait.targetBotId
    const fallbackTitle =
      wait.kind === 'channel_wait'
        ? `Channel mention to ${targetName}`
        : `Waiting on reply from ${targetName}`
    const safeTitle = safeText(wait.summary, 160) || fallbackTitle
    return {
      taskId: formatBotTaskId('wait', wait.id),
      kind: wait.kind,
      status,
      ownerBotId: wait.ownerBotId,
      title: safeTitle,
      target: {
        kind: 'bot',
        id: wait.targetBotId,
        name: targetName,
        ...(wait.kind === 'channel_wait' && wait.channelSeq !== null
          ? { secondaryLabel: `Channel #${wait.channelSeq}` }
          : {}),
        ...(targetBot
          ? {
              avatarKind: targetBot.avatarKind,
              avatarColor: targetBot.avatarColor,
              avatarEmoji: targetBot.avatarEmoji,
              avatarImageVersion: targetBot.avatarImageVersion,
              deleted: false,
            }
          : { deleted: true }),
      },
      createdAt: wait.createdAt,
      updatedAt: wait.updatedAt,
      startedAt: wait.startedAt,
      finishedAt: wait.finishedAt,
      cancellable: !terminal,
      nonCancellableReason: terminal ? 'Task has already finished.' : null,
      outcome: wait.outcome,
      error: safeNullableText(wait.failureReason, 240),
      cancelledBy: wait.cancelledBy,
      refs: {
        sourceId: wait.id,
        targetBotId: wait.targetBotId,
        channelId: wait.channelId,
        channelSeq: wait.channelSeq,
        responseChannelSeq: wait.responseChannelSeq,
        outgoingMessageId: wait.sourceMessageId,
        traceId: wait.traceId,
        parentTurnId: wait.parentTurnId,
        targetTurnId: wait.targetTurnId,
        chainId: wait.chainId,
      },
    }
  }

  function projectBackgroundJob(job: JobSummary, botId: string): BotTaskSummary {
    const status = mapJobStatus(job)
    const terminal = isTerminalJobState(job.state)
    const label = safeText(job.label, 120) || (job.kind === BOT_COMMAND_JOB_KIND ? 'Background command' : 'Background job')
    // Never include raw shell command lines, payloads, or local filesystem paths in task titles/targets (FR-5).
    const safeTitle =
      job.kind === BOT_COMMAND_JOB_KIND
        ? 'Background command'
        : safeText(job.description || job.label, 140) || label
    const safeResult =
      job.state === 'done'
        ? job.resultTone === 'warning'
          ? 'completed_with_warning'
          : 'done'
        : job.state === 'failed'
          ? 'failed'
          : job.state === 'cancelled'
            ? 'cancelled'
            : null
    const safeError =
      job.state === 'failed'
        ? safeNullableText(job.lastError || job.resultSummary, 240)
        : job.resultTone === 'warning'
          ? safeNullableText(job.resultSummary, 240)
          : null

    let traceId: string | null = null
    let parentTurnId: string | null = null
    try {
      const rawJob = options.jobs?.get(job.id)
      const payload = rawJob?.payload as { lineage?: { traceId?: unknown; parentTurnId?: unknown } } | null
      if (payload && typeof payload === 'object' && payload.lineage) {
        if (typeof payload.lineage.traceId === 'string') traceId = payload.lineage.traceId
        if (typeof payload.lineage.parentTurnId === 'string') parentTurnId = payload.lineage.parentTurnId
      }
    } catch {
      // Best-effort lineage lookup.
    }

    return {
      taskId: formatBotTaskId('job', job.id),
      kind: 'background_job',
      status,
      ownerBotId: botId,
      title: safeTitle,
      target: {
        kind: 'job',
        id: job.id,
        name: label,
        secondaryLabel: job.kind,
      },
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      cancellable: !terminal && !job.internal,
      nonCancellableReason: job.internal
        ? 'Internal engine jobs cannot be cancelled directly.'
        : terminal
          ? 'Job has already finished.'
          : null,
      outcome: safeResult,
      error: safeError,
      cancelledBy: job.state === 'cancelled' ? 'cancelled' : null,
      refs: {
        sourceId: job.id,
        jobId: job.id,
        traceId,
        parentTurnId,
      },
      metadata: {
        waitReason: job.state === 'queued' ? formatJobWaitingReasonSafe(job.waitingReason) : null,
        ...(job.resultTone === 'warning' ? { resultTone: 'warning' } : {}),
      },
    }
  }

  function projectWatchSync(
    watch: CliAgentWatchRecord,
    agentMeta?: { name: string; harnessLabel: string | null; liveActivity?: string | null; deleted?: boolean },
  ): BotTaskSummary {
    const mapped = mapWatchStatus(watch, agentMeta?.liveActivity)
    const terminal = isTerminalBotTaskStatus(mapped.status)
    const targetName = agentMeta?.name || watch.cliAgentId
    const untilLabel = formatWatchUntilLabel(watch.until)
    return {
      taskId: formatBotTaskId('watch', watch.id),
      kind: 'cli_watch',
      status: mapped.status,
      ownerBotId: watch.botId,
      title: `Watch ${targetName} (${untilLabel})`,
      target: {
        kind: 'cli_agent',
        id: watch.cliAgentId,
        name: targetName,
        secondaryLabel: agentMeta?.harnessLabel ?? null,
        ...(agentMeta?.deleted ? { deleted: true } : {}),
      },
      createdAt: watch.createdAt,
      updatedAt: watch.updatedAt,
      startedAt: watch.createdAt,
      finishedAt: terminal ? (watch.firedAt ?? watch.updatedAt) : null,
      cancellable: watch.status === 'active',
      nonCancellableReason: watch.status === 'active' ? null : 'Watch has already finished.',
      outcome: mapped.outcome,
      error: mapped.error,
      cancelledBy: watch.status === 'cancelled' ? (watch.fireReason || 'cancelled') : null,
      refs: {
        sourceId: watch.id,
        cliAgentId: watch.cliAgentId,
        traceId: watch.baseline?.lineage?.traceId ?? null,
        parentTurnId: watch.baseline?.lineage?.parentTurnId ?? null,
      },
      metadata: {
        until: watch.until,
        timeoutAt: watch.timeoutAt || null,
      },
    }
  }

  async function resolveCliAgentMeta(
    cliAgentId: string,
  ): Promise<{ name: string; harnessLabel: string | null; liveActivity?: string | null; deleted?: boolean }> {
    try {
      const snap = options.cliAgentRuntime ? await options.cliAgentRuntime.getSessionSnapshot(cliAgentId) : null
      if (snap) {
        const harness = findAgentById(snap.record.harnessId)
        const harnessLabel = harness?.name ?? (snap.record.harnessId || null)
        const displayName =
          safeText(snap.record.sessionName, 100) ||
          safeText(snap.record.task, 100) ||
          harnessLabel ||
          cliAgentId
        return {
          name: displayName,
          harnessLabel,
          liveActivity: snap.liveActivity ?? snap.activity,
          deleted: false,
        }
      }
      const rec = options.cliAgents ? await options.cliAgents.cliAgentsApi.get(cliAgentId) : null
      if (rec) {
        const harness = findAgentById(rec.harnessId)
        const harnessLabel = harness?.name ?? (rec.harnessId || null)
        const displayName =
          safeText(rec.sessionName, 100) ||
          safeText(rec.task, 100) ||
          harnessLabel ||
          cliAgentId
        return { name: displayName, harnessLabel, deleted: false }
      }
    } catch {
      // Fallback to ID if CLI agents DB is unavailable.
    }
    return { name: cliAgentId, harnessLabel: null, deleted: true }
  }

  function projectWorkflowRun(run: WorkflowRunRecord, botId: string): BotTaskSummary {
    const status = mapWorkflowRunStatus(run)
    const terminal = isTerminalWorkflowRunStatus(run.status)
    const workflowName = safeText(run.workflowName, 120) || run.workflowId
    const waitReason =
      run.status === 'waiting' && run.waitState
        ? run.waitState.kind === 'askUser'
          ? 'Waiting for user input'
          : run.waitState.kind === 'sleep'
            ? 'Sleeping until scheduled resume'
            : run.waitState.kind === 'waitFor'
              ? `Waiting for event (${safeText(run.waitState.event, 80)})`
              : 'Waiting'
        : run.status === 'paused'
          ? 'Paused'
          : null
    return {
      taskId: formatBotTaskId('workflow-run', run.id),
      kind: 'workflow_run',
      status,
      ownerBotId: botId,
      title: `Workflow: ${workflowName}`,
      target: {
        kind: 'workflow',
        id: run.workflowId,
        name: workflowName,
        secondaryLabel: `Run ${run.id.slice(0, 8)}`,
      },
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      cancellable: !terminal,
      nonCancellableReason: terminal ? 'Workflow run has already finished.' : null,
      outcome: terminal ? run.status : null,
      error: safeNullableText(run.error, 240),
      cancelledBy: run.status === 'cancelled' ? 'cancelled' : null,
      refs: {
        sourceId: run.id,
        workflowId: run.workflowId,
        workflowRunId: run.id,
      },
      metadata: {
        waitReason,
      },
    }
  }

  function collectActiveTasksSync(botId: string): BotTaskSummary[] {
    const byTaskId = new Map<string, BotTaskSummary>()
    const botsDb = options.getBotsDb()
    const botsById = new Map((botsDb?.listBots() ?? []).map((b) => [b.id, b]))

    // 1. Durable wait tasks
    if (botsDb) {
      try {
        for (const wait of botsDb.listWaitTasksForOwner(botId, { activeOnly: true, limit: 100 })) {
          const item = projectWaitTask(wait, botsById)
          if (isActiveBotTaskStatus(item.status)) byTaskId.set(item.taskId, item)
        }
      } catch {
        // Ignore degraded DB read errors for indicator computation.
      }
    }

    // 2. CLI agent watches (active only)
    if (options.cliAgentWatches) {
      try {
        for (const watch of options.cliAgentWatches.listWatches({ botId, includeExpired: false, limit: 100 })) {
          const item = projectWatchSync(watch)
          if (isActiveBotTaskStatus(item.status)) byTaskId.set(item.taskId, item)
        }
      } catch {
        // Ignore degraded DB read errors.
      }
    }

    // 3. Bot-owned non-internal background jobs (queued/running)
    if (options.jobs) {
      try {
        const res = options.jobs.querySummaries({
          createdByKind: 'bot',
          createdByBotId: botId,
          states: ['queued', 'running'],
          includeInternal: false,
          limit: 100,
        })
        for (const job of res.jobs) {
          if (!isIncludedBackgroundJob(job, botId)) continue
          const item = projectBackgroundJob(job, botId)
          if (isActiveBotTaskStatus(item.status)) byTaskId.set(item.taskId, item)
        }
      } catch {
        // Ignore degraded DB read errors.
      }
    }

    // 4. Bot-owned / run-as active workflow runs
    if (options.workflows) {
      try {
        const runs = options.workflows.listRunsForBotSync(botId, { activeOnly: true, limit: 100 })
        for (const run of runs) {
          const item = projectWorkflowRun(run, botId)
          if (isActiveBotTaskStatus(item.status)) byTaskId.set(item.taskId, item)
        }
      } catch {
        // Ignore degraded DB read errors.
      }
    }

    return sortBotTasks([...byTaskId.values()])
  }

  function getActiveTasksSummary(botId: string): BotActiveTasksSummary {
    const trimmed = botId.trim()
    if (!trimmed) return EMPTY_BOT_ACTIVE_TASKS_SUMMARY
    return buildBotActiveTasksSummary(collectActiveTasksSync(trimmed))
  }

  function notifyBotTasksChanged(botId: string, reason: string): void {
    const trimmed = botId.trim()
    if (!trimmed || shutDown) return
    const activeSummary = getActiveTasksSummary(trimmed)
    const prevSummary = lastActiveSummaryByBot.get(trimmed)
    const indicatorChanged = !activeTasksSummaryEqual(prevSummary, activeSummary)
    if (activeSummary.activeCount === 0) {
      lastActiveSummaryByBot.delete(trimmed)
    } else {
      lastActiveSummaryByBot.set(trimmed, activeSummary)
    }
    const payload: BotTasksChangedPayload = {
      botId: trimmed,
      activeSummary,
      reason,
      at: now(),
    }
    options.eventBus?.publish('bot.tasks', payload)
    if (indicatorChanged) {
      options.onBotListIndicatorChanged?.()
    }
  }

  async function collectAllTasksForBot(
    botId: string,
    includeTerminal: boolean,
  ): Promise<BotTaskSummary[]> {
    const byTaskId = new Map<string, BotTaskSummary>()
    const botsDb = options.getBotsDb()
    const botsById = new Map((botsDb?.listBots() ?? []).map((b) => [b.id, b]))

    // 1. Direct & channel waits
    if (botsDb) {
      const waits = botsDb.listWaitTasksForOwner(botId, {
        activeOnly: !includeTerminal,
        limit: 150,
      })
      for (const wait of waits) {
        const item = projectWaitTask(wait, botsById)
        byTaskId.set(item.taskId, item)
      }
    }

    // 2. CLI agent watches (with enriched session/harness display names)
    if (options.cliAgentWatches) {
      const watches = options.cliAgentWatches.listWatches({
        botId,
        includeExpired: includeTerminal,
        limit: 100,
      })
      const agentMetaCache = new Map<
        string,
        { name: string; harnessLabel: string | null; liveActivity?: string | null; deleted?: boolean }
      >()
      for (const watch of watches) {
        let meta = agentMetaCache.get(watch.cliAgentId)
        if (!meta) {
          meta = await resolveCliAgentMeta(watch.cliAgentId)
          agentMetaCache.set(watch.cliAgentId, meta)
        }
        const item = projectWatchSync(watch, meta)
        byTaskId.set(item.taskId, item)
      }
    }

    // 3. Bot-owned non-internal background jobs (excluding workflow.advance and routine.fire)
    if (options.jobs) {
      const res = options.jobs.querySummaries({
        createdByKind: 'bot',
        createdByBotId: botId,
        ...(includeTerminal ? {} : { states: ['queued', 'running'] }),
        includeInternal: false,
        limit: 100,
      })
      for (const job of res.jobs) {
        if (!isIncludedBackgroundJob(job, botId)) continue
        const item = projectBackgroundJob(job, botId)
        byTaskId.set(item.taskId, item)
      }
    }

    // 4. Bot-owned / run-as workflow runs
    if (options.workflows) {
      const runs = options.workflows.listRunsForBotSync(botId, {
        activeOnly: !includeTerminal,
        limit: 100,
      })
      for (const run of runs) {
        const item = projectWorkflowRun(run, botId)
        byTaskId.set(item.taskId, item)
      }
    }

    return sortBotTasks([...byTaskId.values()])
  }

  async function listTasks(botId: string, listOptions: BotTasksListOptions = {}): Promise<BotTasksListResult> {
    const trimmed = typeof botId === 'string' ? botId.trim() : ''
    if (!trimmed) throw new Error('Bot ID is required.')
    const botsDb = options.getBotsDb()
    if (!botsDb) {
      throw new Error('Bots database is unavailable (degraded mode).')
    }
    if (!botsDb.getBot(trimmed)) {
      throw new Error('That bot no longer exists.')
    }

    const activeOnly = Boolean(listOptions.activeOnly)
    const includeTerminal = activeOnly ? false : (listOptions.includeTerminal ?? true)
    const kindFilter =
      listOptions.kinds && listOptions.kinds.length > 0
        ? new Set<BotTaskKind>(listOptions.kinds.filter(isBotTaskKind))
        : null
    const statusFilter =
      listOptions.statuses && listOptions.statuses.length > 0
        ? new Set<BotTaskStatus>(listOptions.statuses.filter(isBotTaskStatus))
        : null
    const limit =
      listOptions.limit !== undefined && Number.isFinite(listOptions.limit)
        ? Math.max(1, Math.min(MAX_BOT_TASKS_LIMIT, Math.floor(listOptions.limit)))
        : DEFAULT_BOT_TASKS_LIMIT
    const offset =
      listOptions.offset !== undefined && Number.isFinite(listOptions.offset) && listOptions.offset >= 0
        ? Math.floor(listOptions.offset)
        : 0

    const all = await collectAllTasksForBot(trimmed, includeTerminal)
    const activeCount = all.filter((t) => isActiveBotTaskStatus(t.status)).length
    const filtered = all.filter((task) => {
      if (activeOnly && !isActiveBotTaskStatus(task.status)) return false
      if (kindFilter && !kindFilter.has(task.kind)) return false
      if (statusFilter && !statusFilter.has(task.status)) return false
      return true
    })
    const sliced = filtered.slice(offset, offset + limit)
    return {
      botId: trimmed,
      tasks: sliced,
      activeCount,
      totalCount: filtered.length,
      hasMore: offset + sliced.length < filtered.length,
      updatedAt: now(),
    }
  }

  async function getTask(botId: string, taskId: string): Promise<BotTaskSummary | null> {
    const trimmedBot = typeof botId === 'string' ? botId.trim() : ''
    const parsed = parseBotTaskId(taskId)
    if (!trimmedBot || !parsed) return null

    const botsDb = options.getBotsDb()
    if (!botsDb || !botsDb.getBot(trimmedBot)) return null
    const botsById = new Map(botsDb.listBots().map((b) => [b.id, b]))

    switch (parsed.source) {
      case 'wait': {
        const wait = botsDb.getWaitTask(parsed.sourceId)
        if (!wait || wait.ownerBotId !== trimmedBot) return null
        return projectWaitTask(wait, botsById)
      }
      case 'watch': {
        const watch = options.cliAgentWatches?.getWatch(parsed.sourceId) ?? null
        if (!watch || watch.botId !== trimmedBot) return null
        const meta = await resolveCliAgentMeta(watch.cliAgentId)
        return projectWatchSync(watch, meta)
      }
      case 'job': {
        const job = options.jobs?.getSummary(parsed.sourceId) ?? null
        if (!job || !isIncludedBackgroundJob(job, trimmedBot)) return null
        return projectBackgroundJob(job, trimmedBot)
      }
      case 'workflow-run': {
        const detail = options.workflows ? await options.workflows.api.getRun(parsed.sourceId) : null
        if (!detail) return null
        const run = detail.run
        const ownsRun = detail.workflow?.ownerBotId === trimmedBot || run.runAsBotId === trimmedBot
        if (!ownsRun) return null
        return projectWorkflowRun(run, trimmedBot)
      }
    }
  }

  async function resolveTaskOwnerBotIds(taskId: string): Promise<string[]> {
    const parsed = parseBotTaskId(taskId)
    if (!parsed) return []
    switch (parsed.source) {
      case 'wait': {
        const owner = options.getBotsDb()?.getWaitTask(parsed.sourceId)?.ownerBotId ?? null
        return owner ? [owner] : []
      }
      case 'watch': {
        const owner = options.cliAgentWatches?.getWatch(parsed.sourceId)?.botId ?? null
        return owner ? [owner] : []
      }
      case 'job': {
        const job = options.jobs?.getSummary(parsed.sourceId) ?? null
        if (!job || job.internal || job.kind === WORKFLOW_ADVANCE_JOB_KIND || job.kind === ROUTINE_FIRE_JOB_KIND) {
          return []
        }
        return job.createdBy.kind === 'bot' ? [job.createdBy.botId] : []
      }
      case 'workflow-run': {
        const attr = options.workflows?.getRunBotAttributionSync(parsed.sourceId) ?? null
        if (!attr) return []
        const out: string[] = []
        if (attr.ownerBotId) out.push(attr.ownerBotId)
        if (attr.runAsBotId && !out.includes(attr.runAsBotId)) out.push(attr.runAsBotId)
        return out
      }
    }
  }

  async function resolveTaskOwnerBotId(taskId: string): Promise<string | null> {
    const owners = await resolveTaskOwnerBotIds(taskId)
    return owners[0] ?? null
  }

  async function cancelTask(input: {
    botId: string
    taskId: string
    actor: BotTasksCancelActor
  }): Promise<BotTaskCancelResult> {
    const trimmedBot = typeof input.botId === 'string' ? input.botId.trim() : ''
    const rawTaskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
    const parsed = parseBotTaskId(rawTaskId)
    if (!trimmedBot || !parsed) {
      return {
        ok: false,
        taskId: rawTaskId,
        outcome: 'failed',
        code: 'invalid_input',
        error: 'Invalid taskId format. Expected wait:<id>, job:<id>, watch:<id>, or workflow-run:<id>.',
      }
    }

    const botsDb = options.getBotsDb()
    if (!botsDb) {
      return {
        ok: false,
        taskId: rawTaskId,
        outcome: 'failed',
        code: 'degraded',
        error: 'Bots database is unavailable (degraded mode, writes disabled).',
      }
    }
    if (!botsDb.getBot(trimmedBot)) {
      return {
        ok: false,
        taskId: rawTaskId,
        outcome: 'failed',
        code: 'not_found',
        error: `Bot "${trimmedBot}" does not exist.`,
      }
    }

    const cancelledByLabel =
      input.actor.kind === 'bot' && input.actor.botId
        ? `bot:${input.actor.botId}`
        : input.actor.kind

    switch (parsed.source) {
      case 'wait': {
        const existing = botsDb.getWaitTask(parsed.sourceId)
        if (!existing) {
          return {
            ok: false,
            taskId: rawTaskId,
            outcome: 'failed',
            code: 'not_found',
            error: `Task "${rawTaskId}" was not found.`,
          }
        }
        if (existing.ownerBotId !== trimmedBot) {
          return {
            ok: false,
            taskId: rawTaskId,
            kind: existing.kind,
            outcome: 'failed',
            code: 'access_denied',
            error: `Access denied: task "${rawTaskId}" belongs to another bot.`,
          }
        }
        const botsById = new Map(botsDb.listBots().map((b) => [b.id, b]))
        if (isTerminalBotTaskStatus(existing.status)) {
          const projected = projectWaitTask(existing, botsById)
          return {
            ok: true,
            taskId: rawTaskId,
            kind: existing.kind,
            status: projected.status,
            outcome: 'already_terminal',
            task: projected,
            effect: { waitCancelled: false },
          }
        }

        const cancelled = botsDb.cancelWaitTask(existing.id, {
          cancelledBy: cancelledByLabel,
          finishedAt: now(),
        })
        const updatedRecord = cancelled.record ?? existing
        const projected = projectWaitTask(updatedRecord, botsById)
        if (!cancelled.transitioned) {
          // Concurrent completion or cancel won the atomic DB race.
          return {
            ok: true,
            taskId: rawTaskId,
            kind: updatedRecord.kind,
            status: projected.status,
            outcome: 'already_terminal',
            task: projected,
            effect: { waitCancelled: false },
          }
        }

        const partialErrors: string[] = []
        let targetEffect: BotTasksCancelWaitTargetResult = {
          inboxRemoved: false,
          targetTurnAborted: false,
          targetTurnSkippedReason: null,
        }
        if (options.cancelWaitTarget) {
          try {
            targetEffect = await options.cancelWaitTarget({
              targetBotId: updatedRecord.targetBotId,
              waitTaskId: updatedRecord.id,
              targetInboxId: updatedRecord.targetInboxId,
              targetTurnId: updatedRecord.targetTurnId,
            })
            if (targetEffect.error) {
              partialErrors.push(targetEffect.error)
            }
          } catch (err) {
            partialErrors.push(
              safeText(err instanceof Error ? err.message : String(err), 200) ||
                'Failed to confirm target cancellation.',
            )
          }
        }

        notifyBotTasksChanged(trimmedBot, 'task_cancelled')
        return {
          ok: true,
          taskId: rawTaskId,
          kind: updatedRecord.kind,
          status: projected.status,
          outcome: partialErrors.length > 0 ? 'partial' : 'cancelled',
          task: projected,
          effect: {
            waitCancelled: true,
            inboxRemoved: targetEffect.inboxRemoved,
            targetTurnAborted: targetEffect.targetTurnAborted,
            targetTurnSkippedReason: targetEffect.targetTurnSkippedReason,
          },
          ...(partialErrors.length > 0 ? { partialErrors } : {}),
        }
      }

      case 'job': {
        if (!options.jobs) {
          return {
            ok: false,
            taskId: rawTaskId,
            kind: 'background_job',
            outcome: 'failed',
            code: 'degraded',
            error: 'Background jobs service is unavailable.',
          }
        }
        const job = options.jobs.getSummary(parsed.sourceId)
        if (!job) {
          return {
            ok: false,
            taskId: rawTaskId,
            kind: 'background_job',
            outcome: 'failed',
            code: 'not_found',
            error: `Background job task "${rawTaskId}" was not found.`,
          }
        }
        if (job.internal || job.kind === WORKFLOW_ADVANCE_JOB_KIND) {
          return {
            ok: false,
            taskId: rawTaskId,
            kind: 'background_job',
            outcome: 'failed',
            code: 'not_cancellable',
            error:
              'Internal engine jobs cannot be cancelled directly via cancel_task. Cancel the owning workflow run instead.',
          }
        }
        if (job.kind === ROUTINE_FIRE_JOB_KIND || job.createdBy.kind !== 'bot' || job.createdBy.botId !== trimmedBot) {
          return {
            ok: false,
            taskId: rawTaskId,
            kind: 'background_job',
            outcome: 'failed',
            code: 'access_denied',
            error: `Access denied: background job task "${rawTaskId}" does not belong to this bot.`,
          }
        }
        if (isTerminalJobState(job.state)) {
          const projected = projectBackgroundJob(job, trimmedBot)
          return {
            ok: true,
            taskId: rawTaskId,
            kind: 'background_job',
            status: projected.status,
            outcome: 'already_terminal',
            task: projected,
            effect: { sourceCancelled: false },
          }
        }
        try {
          options.jobs.cancel(job.id)
          const after = options.jobs.getSummary(job.id) ?? job
          const projected = projectBackgroundJob(after, trimmedBot)
          notifyBotTasksChanged(trimmedBot, 'task_cancelled')
          return {
            ok: true,
            taskId: rawTaskId,
            kind: 'background_job',
            status: projected.status,
            outcome: 'cancelled',
            task: projected,
            effect: { sourceCancelled: true },
          }
        } catch (err) {
          return {
            ok: false,
            taskId: rawTaskId,
            kind: 'background_job',
            outcome: 'failed',
            code: 'cancel_failed',
            error: safeText(err instanceof Error ? err.message : String(err), 240) || 'Failed to cancel job.',
          }
        }
      }

      case 'watch': {
        if (!options.cliAgentWatches) {
          return {
            ok: false,
            taskId: rawTaskId,
            kind: 'cli_watch',
            outcome: 'failed',
            code: 'degraded',
            error: 'CLI agent watches service is unavailable.',
          }
        }
        const cancelRes = options.cliAgentWatches.cancelWatch({
          botId: trimmedBot,
          watchId: parsed.sourceId,
        })
        if (!cancelRes.ok) {
          return {
            ok: false,
            taskId: rawTaskId,
            kind: 'cli_watch',
            outcome: 'failed',
            code:
              cancelRes.code === 'access_denied'
                ? 'access_denied'
                : cancelRes.code === 'not_found'
                  ? 'not_found'
                  : cancelRes.code === 'degraded'
                    ? 'degraded'
                    : 'invalid_input',
            error: safeText(cancelRes.message, 240),
          }
        }
        const meta = await resolveCliAgentMeta(cancelRes.watch.cliAgentId)
        const projected = projectWatchSync(cancelRes.watch, meta)
        if (cancelRes.alreadyTerminal) {
          return {
            ok: true,
            taskId: rawTaskId,
            kind: 'cli_watch',
            status: projected.status,
            outcome: 'already_terminal',
            task: projected,
            effect: { sourceCancelled: false, cliAgentStillRunning: true },
          }
        }
        notifyBotTasksChanged(trimmedBot, 'task_cancelled')
        return {
          ok: true,
          taskId: rawTaskId,
          kind: 'cli_watch',
          status: projected.status,
          outcome: 'cancelled',
          task: projected,
          effect: { sourceCancelled: true, cliAgentStillRunning: true },
        }
      }

      case 'workflow-run': {
        if (!options.workflows) {
          return {
            ok: false,
            taskId: rawTaskId,
            kind: 'workflow_run',
            outcome: 'failed',
            code: 'degraded',
            error: 'Workflows service is unavailable.',
          }
        }
        const detail = await options.workflows.api.getRun(parsed.sourceId)
        if (!detail) {
          return {
            ok: false,
            taskId: rawTaskId,
            kind: 'workflow_run',
            outcome: 'failed',
            code: 'not_found',
            error: `Workflow run task "${rawTaskId}" was not found.`,
          }
        }
        const ownsRun = detail.workflow?.ownerBotId === trimmedBot || detail.run.runAsBotId === trimmedBot
        if (!ownsRun) {
          return {
            ok: false,
            taskId: rawTaskId,
            kind: 'workflow_run',
            outcome: 'failed',
            code: 'access_denied',
            error: `Access denied: workflow run task "${rawTaskId}" does not belong to this bot.`,
          }
        }
        if (isTerminalWorkflowRunStatus(detail.run.status)) {
          const projected = projectWorkflowRun(detail.run, trimmedBot)
          return {
            ok: true,
            taskId: rawTaskId,
            kind: 'workflow_run',
            status: projected.status,
            outcome: 'already_terminal',
            task: projected,
            effect: { sourceCancelled: false },
          }
        }
        try {
          const updated = await options.workflows.api.cancelRun(detail.run.id)
          const effectiveRun: WorkflowRunRecord = updated ?? { ...detail.run, status: 'cancelled', updatedAt: now() }
          const projected = projectWorkflowRun(effectiveRun, trimmedBot)
          notifyBotTasksChanged(trimmedBot, 'task_cancelled')
          return {
            ok: true,
            taskId: rawTaskId,
            kind: 'workflow_run',
            status: projected.status,
            outcome: 'cancelled',
            task: projected,
            effect: { sourceCancelled: true },
          }
        } catch (err) {
          return {
            ok: false,
            taskId: rawTaskId,
            kind: 'workflow_run',
            outcome: 'failed',
            code: 'cancel_failed',
            error: safeText(err instanceof Error ? err.message : String(err), 240) || 'Failed to cancel workflow run.',
          }
        }
      }
    }
  }

  function start(): void {
    if (started || shutDown) return
    started = true

    if (options.jobs) {
      unsubscribes.push(
        options.jobs.onJobChange((ev) => {
          const summary = options.jobs?.getSummary(ev.job.id)
          if (!summary || summary.internal) return
          if (summary.kind === WORKFLOW_ADVANCE_JOB_KIND || summary.kind === ROUTINE_FIRE_JOB_KIND) return
          if (summary.createdBy.kind === 'bot' && summary.createdBy.botId) {
            notifyBotTasksChanged(summary.createdBy.botId, `job_${ev.type}`)
          }
        }),
      )
    }

    if (options.cliAgentWatches) {
      unsubscribes.push(
        options.cliAgentWatches.onWatchChange((botId) => {
          notifyBotTasksChanged(botId, 'watch_changed')
        }),
      )
    }

    if (options.cliAgentRuntime && options.cliAgentWatches) {
      unsubscribes.push(
        options.cliAgentRuntime.onSessionChange((event) => {
          const cliAgentId = event.agentId
          const botsDb = options.getBotsDb()
          if (!botsDb) return
          for (const bot of botsDb.listBots()) {
            const activeWatches = options.cliAgentWatches!.listWatches({
              botId: bot.id,
              cliAgentId,
              includeExpired: false,
              limit: 5,
            })
            if (activeWatches.length > 0) {
              notifyBotTasksChanged(bot.id, 'cli_agent_status_changed')
            }
          }
        }),
      )
    }

    if (options.eventBus) {
      unsubscribes.push(
        options.eventBus.subscribe('workflows.changed', (payload) => {
          const affected = new Set<string>()
          if (typeof payload.ownerBotId === 'string' && payload.ownerBotId.trim()) {
            affected.add(payload.ownerBotId.trim())
          }
          if (typeof payload.previousOwnerBotId === 'string' && payload.previousOwnerBotId.trim()) {
            affected.add(payload.previousOwnerBotId.trim())
          }
          if (payload.runId && options.workflows) {
            const attr = options.workflows.getRunBotAttributionSync(payload.runId)
            if (attr?.ownerBotId) affected.add(attr.ownerBotId)
            if (attr?.runAsBotId) affected.add(attr.runAsBotId)
          }
          for (const botId of affected) {
            notifyBotTasksChanged(botId, 'workflow_changed')
          }
        }),
      )
    }
  }

  function shutdown(): void {
    if (shutDown) return
    shutDown = true
    while (unsubscribes.length > 0) {
      try {
        unsubscribes.pop()?.()
      } catch {
        // Ignore unsubscribe errors.
      }
    }
    lastActiveSummaryByBot.clear()
  }

  return {
    start,
    shutdown,
    listTasks,
    getTask,
    resolveTaskOwnerBotIds,
    resolveTaskOwnerBotId,
    cancelTask,
    getActiveTasksSummary,
    notifyBotTasksChanged,
  }
}
