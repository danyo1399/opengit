/**
 * Unified per-bot Tasks tools registered in the shared `ToolCatalog` / `BotToolRegistry`
 * under category `'agent-management'` (bot-only, workflow-ineligible, approval `'none'`,
 * scope `'bot'`, exposed to both Pi-backed and CLI-backed bots via the local MCP bridge):
 *
 * Read-only tools (`readOnlySafe: true`, `mutating: false`):
 * - `list_tasks`: inspect active and recent terminal tasks for this bot or an owned direct sub-bot.
 * - `get_task`: fetch safe task detail, timeline, outcome, and source references by `taskId`.
 *
 * Mutating audited tool (`readOnlySafe: false`, `mutating: true`, audited under `scope: 'bot'`):
 * - `cancel_task`: cancel a permitted non-terminal task, dispatching to its owning primitive
 *   with precision-scoped target cancellation for direct/channel waits and watch-only cancel
 *   for CLI watches (never stopping the CLI agent).
 */
import { toolSummary } from '../shared/agentChat'
import {
  BOT_TASK_KINDS,
  BOT_TASK_STATUSES,
  botTaskKindLabel,
  botTaskStatusLabel,
  DEFAULT_BOT_TASKS_LIMIT,
  formatTaskDurationMs,
  isActiveBotTaskStatus,
  isBotTaskKind,
  isBotTaskStatus,
  MAX_BOT_TASKS_LIMIT,
  parseBotTaskId,
  type BotTaskKind,
  type BotTaskStatus,
  type BotTaskSummary,
} from '../shared/botTasks'
import { resolveOwnedTargetBot, type BotParentageNode } from './botSubBots'
import type { BotTasksService } from './botTasks'
import type { BotTool, BotToolContext, BotToolRegistry } from './botToolRegistry'
import { redact } from './logFile'

export const BOT_TASK_READ_TOOL_NAMES = ['list_tasks', 'get_task'] as const
export const BOT_TASK_MUTATING_TOOL_NAMES = ['cancel_task'] as const
export const BOT_TASK_TOOL_NAMES = [
  ...BOT_TASK_READ_TOOL_NAMES,
  ...BOT_TASK_MUTATING_TOOL_NAMES,
] as const

export interface CreateBotTaskToolsOptions {
  getService: () => BotTasksService | null
  listBots: () => ReadonlyArray<BotParentageNode>
  now?: () => number
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
}

function formatIso(ts: number | null | undefined): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '—'
  try {
    return new Date(ts).toISOString()
  } catch {
    return String(ts)
  }
}

function formatTaskLine(task: BotTaskSummary, nowMs: number): string {
  const active = isActiveBotTaskStatus(task.status)
  const durationMs = active
    ? Math.max(0, nowMs - (task.startedAt ?? task.createdAt))
    : Math.max(0, (task.finishedAt ?? task.updatedAt) - (task.startedAt ?? task.createdAt))
  const parts = [
    `[${botTaskStatusLabel(task.status)}]`,
    botTaskKindLabel(task.kind),
    `(${task.taskId})`,
    `— ${task.title}`,
    `· target=${task.target.name}${task.target.deleted ? ' (deleted)' : ''}`,
    `· ${active ? 'elapsed' : 'duration'}=${formatTaskDurationMs(durationMs)}`,
  ]
  if (task.cancellable) parts.push('· cancellable')
  if (task.outcome && !active) parts.push(`· outcome=${task.outcome}`)
  if (task.error) parts.push(`· error="${task.error}"`)
  return `- ${parts.join(' ')}`
}

function formatTaskDetail(task: BotTaskSummary, nowMs: number): string {
  const active = isActiveBotTaskStatus(task.status)
  const durationMs = active
    ? Math.max(0, nowMs - (task.startedAt ?? task.createdAt))
    : Math.max(0, (task.finishedAt ?? task.updatedAt) - (task.startedAt ?? task.createdAt))
  const lines = [
    `Task \`${task.taskId}\` (${botTaskKindLabel(task.kind)})`,
    `- Status: ${botTaskStatusLabel(task.status)} (${task.status})`,
    `- Summary: ${task.title}`,
    `- Owner bot: ${task.ownerBotId}`,
    `- Target: ${task.target.name} (${task.target.kind}:${task.target.id})${task.target.deleted ? ' [deleted]' : ''}`,
    `- Cancellable: ${task.cancellable ? 'yes' : `no${task.nonCancellableReason ? ` (${task.nonCancellableReason})` : ''}`}`,
    `- Created: ${formatIso(task.createdAt)}`,
    `- Updated: ${formatIso(task.updatedAt)}`,
  ]
  if (task.startedAt !== null) lines.push(`- Started: ${formatIso(task.startedAt)}`)
  if (task.finishedAt !== null) lines.push(`- Finished: ${formatIso(task.finishedAt)}`)
  lines.push(`- ${active ? 'Elapsed' : 'Duration'}: ${formatTaskDurationMs(durationMs)}`)
  if (task.outcome) lines.push(`- Outcome: ${task.outcome}`)
  if (task.error) lines.push(`- Error: ${task.error}`)
  if (task.cancelledBy) lines.push(`- Cancelled by: ${task.cancelledBy}`)
  if (task.metadata?.waitReason) lines.push(`- Wait reason: ${task.metadata.waitReason}`)
  if (task.metadata?.until) lines.push(`- Watch condition: ${task.metadata.until}`)
  if (task.metadata?.timeoutAt) lines.push(`- Watch timeout at: ${formatIso(task.metadata.timeoutAt)}`)
  const refParts: string[] = []
  if (task.refs.channelId && task.refs.channelSeq !== null && task.refs.channelSeq !== undefined) {
    refParts.push(`channel=${task.refs.channelId} seq=#${task.refs.channelSeq}`)
  }
  if (task.refs.outgoingMessageId) refParts.push(`outgoingMessage=#${task.refs.outgoingMessageId}`)
  if (task.refs.cliAgentId) refParts.push(`cliAgent=${task.refs.cliAgentId}`)
  if (task.refs.workflowId) refParts.push(`workflow=${task.refs.workflowId}`)
  if (task.refs.workflowRunId) refParts.push(`workflowRun=${task.refs.workflowRunId}`)
  if (task.refs.jobId) refParts.push(`job=${task.refs.jobId}`)
  if (task.refs.traceId) refParts.push(`trace=${task.refs.traceId}`)
  if (task.refs.chainId) refParts.push(`chain=${task.refs.chainId}`)
  if (refParts.length > 0) lines.push(`- Refs: ${refParts.join(', ')}`)
  return lines.join('\n')
}

function validateStringArrayFilter<T extends string>(
  raw: unknown,
  fieldName: string,
  allowed: readonly T[],
  guard: (v: unknown) => v is T,
): { ok: true; values?: T[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true }
  if (!Array.isArray(raw)) {
    return { ok: false, error: `Invalid "${fieldName}": expected an array of strings (${allowed.join(', ')}).` }
  }
  const out: T[] = []
  for (const entry of raw) {
    if (!guard(entry)) {
      return {
        ok: false,
        error: `Invalid entry in "${fieldName}": "${String(entry)}". Allowed values: ${allowed.join(', ')}.`,
      }
    }
    out.push(entry)
  }
  return { ok: true, values: out }
}

/** Build the unified bot task inspection and cancellation tools (`list_tasks`, `get_task`, `cancel_task`). */
export function createBotTaskTools(options: CreateBotTaskToolsOptions): BotTool[] {
  const now = options.now ?? (() => Date.now())

  const listTasksTool: BotTool = {
    name: 'list_tasks',
    label: 'List tasks',
    category: 'agent-management',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    description:
      'List active and recent terminal async tasks for this bot (or an owned direct sub-bot via optional botId): direct bot-to-bot message waits, channel mention waits, CLI agent watches, bot-owned background jobs, and bot workflow runs. Use list_tasks/get_task to inspect what this bot or a direct sub-bot is waiting on instead of guessing from bot_status. Source-specific tools (list_jobs, list_cli_agent_watches, list_durable_workflow_runs) remain compatible. Never exposes secrets, raw payloads, command lines, or private paths.',
    promptSnippet: 'Inspect active and recent async waits, watches, jobs, and workflow runs for self or direct sub-bot',
    parameters: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description:
            'Optional target bot (`@<id>`, `@<name-slug>`, or bare ID/slug). Omit to list your own tasks. Top-level bots may also pass a direct sub-bot; sub-bots can only target themselves.',
        },
        activeOnly: {
          type: 'boolean',
          description: 'When true, return only active (non-terminal) tasks. Defaults to false (active first, then bounded recent terminal).',
        },
        includeTerminal: {
          type: 'boolean',
          description: 'When false, exclude terminal tasks (defaults to true unless activeOnly is true).',
        },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: [...BOT_TASK_KINDS] },
          description: 'Optional filter by task kind: direct_wait, channel_wait, cli_watch, background_job, workflow_run.',
        },
        statuses: {
          type: 'array',
          items: { type: 'string', enum: [...BOT_TASK_STATUSES] },
          description: 'Optional filter by canonical status: queued, waiting, running, waiting_approval, paused, completed, failed, cancelled, timed_out.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_BOT_TASKS_LIMIT,
          description: `Maximum number of tasks to return (default ${DEFAULT_BOT_TASKS_LIMIT}, max ${MAX_BOT_TASKS_LIMIT}).`,
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Pagination offset into the sorted matching list (default 0).',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('list_tasks', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      const service = options.getService()
      if (!service) {
        return {
          text: 'Bot tasks service is currently unavailable.',
          isError: true,
          details: { code: 'degraded' },
        }
      }
      const input = asRecord(args)
      const bots = options.listBots()
      const targetAuth = resolveOwnedTargetBot(ctx.botId, input.botId, bots)
      if (!targetAuth.allowed) {
        return {
          text: targetAuth.reason,
          isError: true,
          details: { code: targetAuth.code },
        }
      }

      if (input.activeOnly !== undefined && typeof input.activeOnly !== 'boolean') {
        return { text: 'Invalid "activeOnly": expected a boolean.', isError: true, details: { code: 'invalid_input' } }
      }
      if (input.includeTerminal !== undefined && typeof input.includeTerminal !== 'boolean') {
        return {
          text: 'Invalid "includeTerminal": expected a boolean.',
          isError: true,
          details: { code: 'invalid_input' },
        }
      }
      const kindsCheck = validateStringArrayFilter<BotTaskKind>(input.kinds, 'kinds', BOT_TASK_KINDS, isBotTaskKind)
      if (!kindsCheck.ok) {
        return { text: kindsCheck.error, isError: true, details: { code: 'invalid_input' } }
      }
      const statusesCheck = validateStringArrayFilter<BotTaskStatus>(
        input.statuses,
        'statuses',
        BOT_TASK_STATUSES,
        isBotTaskStatus,
      )
      if (!statusesCheck.ok) {
        return { text: statusesCheck.error, isError: true, details: { code: 'invalid_input' } }
      }
      if (
        input.limit !== undefined &&
        (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_BOT_TASKS_LIMIT)
      ) {
        return {
          text: `Invalid "limit": expected an integer between 1 and ${MAX_BOT_TASKS_LIMIT}.`,
          isError: true,
          details: { code: 'invalid_input' },
        }
      }
      if (
        input.offset !== undefined &&
        (typeof input.offset !== 'number' || !Number.isInteger(input.offset) || input.offset < 0)
      ) {
        return {
          text: 'Invalid "offset": expected a non-negative integer.',
          isError: true,
          details: { code: 'invalid_input' },
        }
      }

      try {
        const result = await service.listTasks(targetAuth.targetBotId, {
          activeOnly: input.activeOnly as boolean | undefined,
          includeTerminal: input.includeTerminal as boolean | undefined,
          kinds: kindsCheck.values,
          statuses: statusesCheck.values,
          limit: input.limit as number | undefined,
          offset: input.offset as number | undefined,
        })
        const nowMs = now()
        const targetLabel = targetAuth.isSelf
          ? 'this bot'
          : `"${targetAuth.target.name || targetAuth.targetBotId}" (${targetAuth.targetBotId})`
        if (result.tasks.length === 0) {
          return {
            text: `No matching tasks for ${targetLabel} (${result.activeCount} active).`,
            details: result,
          }
        }
        const header = `Tasks for ${targetLabel}: ${result.activeCount} active, showing ${result.tasks.length} of ${result.totalCount}${result.hasMore ? ' (more available)' : ''}:`
        const lines = result.tasks.map((t) => formatTaskLine(t, nowMs))
        return {
          text: `${header}\n${lines.join('\n')}`,
          details: result,
        }
      } catch (err) {
        return {
          text: redact(err instanceof Error ? err.message : String(err)),
          isError: true,
          details: { code: 'list_failed' },
        }
      }
    },
  }

  const getTaskTool: BotTool = {
    name: 'get_task',
    label: 'Get task',
    category: 'agent-management',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    description:
      'Inspect full safe status, timeline, outcome, and source references for one task by namespaced taskId (wait:<id>, job:<id>, watch:<id>, workflow-run:<id>). Defaults to your own tasks or an owned direct sub-bot; optional botId scopes to a specific permitted bot. Never exposes secrets, raw payloads, command lines, or private paths.',
    promptSnippet: 'Inspect detailed status, timeline, and outcome of one task by taskId',
    parameters: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'Opaque namespaced taskId returned by list_tasks (e.g. wait:<id>, job:<id>, watch:<id>, workflow-run:<id>).',
        },
        botId: {
          type: 'string',
          description:
            'Optional target bot (`@<id>`, `@<name-slug>`, or bare ID/slug; self or owned direct sub-bot).',
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('get_task', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      const service = options.getService()
      if (!service) {
        return { text: 'Bot tasks service is currently unavailable.', isError: true, details: { code: 'degraded' } }
      }
      const input = asRecord(args)
      const rawTaskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
      if (!rawTaskId || !parseBotTaskId(rawTaskId)) {
        return {
          text: 'Invalid "taskId": expected a namespaced task ID (wait:<id>, job:<id>, watch:<id>, or workflow-run:<id>).',
          isError: true,
          details: { code: 'invalid_input' },
        }
      }

      const bots = options.listBots()
      let resolvedOwnerId: string
      if (input.botId !== undefined && input.botId !== null) {
        const targetAuth = resolveOwnedTargetBot(ctx.botId, input.botId, bots)
        if (!targetAuth.allowed) {
          return { text: targetAuth.reason, isError: true, details: { code: targetAuth.code } }
        }
        resolvedOwnerId = targetAuth.targetBotId
      } else {
        const candidateOwnerIds = await service.resolveTaskOwnerBotIds(rawTaskId)
        if (candidateOwnerIds.length === 0) {
          return { text: `Task "${rawTaskId}" was not found.`, isError: true, details: { code: 'not_found' } }
        }
        const orderedCandidates = candidateOwnerIds.includes(ctx.botId)
          ? [ctx.botId, ...candidateOwnerIds.filter((id) => id !== ctx.botId)]
          : candidateOwnerIds
        let authorizedTargetId: string | null = null
        for (const candidateId of orderedCandidates) {
          const ownerAuth = resolveOwnedTargetBot(ctx.botId, candidateId, bots)
          if (ownerAuth.allowed && ownerAuth.targetBotId === candidateId) {
            authorizedTargetId = ownerAuth.targetBotId
            break
          }
        }
        if (!authorizedTargetId) {
          return {
            text: `Access denied: you are not authorized to inspect task "${rawTaskId}".`,
            isError: true,
            details: { code: 'access_denied' },
          }
        }
        resolvedOwnerId = authorizedTargetId
      }

      const task = await service.getTask(resolvedOwnerId, rawTaskId)
      if (!task) {
        return {
          text: `Task "${rawTaskId}" was not found for bot "${resolvedOwnerId}".`,
          isError: true,
          details: { code: 'not_found' },
        }
      }
      return {
        text: formatTaskDetail(task, now()),
        details: { task },
      }
    },
  }

  const cancelTaskTool: BotTool = {
    name: 'cancel_task',
    label: 'Cancel task',
    category: 'agent-management',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    description:
      'Cancel a permitted non-terminal task owned by this bot (or an owned direct sub-bot via optional botId), dispatching to its owning primitive. Cancelling a CLI watch cancels only the watch and does NOT stop the CLI agent (use stop_cli_agent separately to stop a CLI agent). Cancelling a direct or channel wait removes the unstarted queued target prompt and stops ONLY the matching active target turn if still running, without cancelling unrelated target work. Already-terminal tasks return an idempotent already_terminal result with no side effects.',
    promptSnippet: 'Cancel an active wait, CLI watch (without stopping agent), background job, or workflow run',
    parameters: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'Opaque namespaced taskId returned by list_tasks (wait:<id>, job:<id>, watch:<id>, workflow-run:<id>).',
        },
        botId: {
          type: 'string',
          description:
            'Optional target bot (`@<id>`, `@<name-slug>`, or bare ID/slug; self or owned direct sub-bot).',
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('cancel_task', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      const service = options.getService()
      if (!service) {
        return {
          text: 'Bot tasks service is currently unavailable.',
          isError: true,
          details: { code: 'degraded' },
        }
      }
      const input = asRecord(args)
      const rawTaskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
      if (!rawTaskId || !parseBotTaskId(rawTaskId)) {
        return {
          text: 'Invalid "taskId": expected a namespaced task ID (wait:<id>, job:<id>, watch:<id>, or workflow-run:<id>).',
          isError: true,
          details: { code: 'invalid_input' },
        }
      }

      const bots = options.listBots()
      let resolvedOwnerId: string
      let targetIsSelf = true
      let targetBotName = ctx.botName || ctx.botId
      if (input.botId !== undefined && input.botId !== null) {
        const targetAuth = resolveOwnedTargetBot(ctx.botId, input.botId, bots)
        if (!targetAuth.allowed) {
          return { text: targetAuth.reason, isError: true, details: { code: targetAuth.code } }
        }
        resolvedOwnerId = targetAuth.targetBotId
        targetIsSelf = targetAuth.isSelf
        targetBotName = targetAuth.target.name || targetAuth.targetBotId
      } else {
        const candidateOwnerIds = await service.resolveTaskOwnerBotIds(rawTaskId)
        if (candidateOwnerIds.length === 0) {
          // Delegate to cancelTask with caller's botId so internal-job/not-found errors remain actionable.
          resolvedOwnerId = ctx.botId
        } else {
          const orderedCandidates = candidateOwnerIds.includes(ctx.botId)
            ? [ctx.botId, ...candidateOwnerIds.filter((id) => id !== ctx.botId)]
            : candidateOwnerIds
          let matchedAuth: Extract<ReturnType<typeof resolveOwnedTargetBot>, { allowed: true }> | null = null
          for (const candidateId of orderedCandidates) {
            const ownerAuth = resolveOwnedTargetBot(ctx.botId, candidateId, bots)
            if (ownerAuth.allowed && ownerAuth.targetBotId === candidateId) {
              matchedAuth = ownerAuth
              break
            }
          }
          if (!matchedAuth) {
            return {
              text: `Access denied: you are not authorized to cancel task "${rawTaskId}".`,
              isError: true,
              details: { code: 'access_denied' },
            }
          }
          resolvedOwnerId = matchedAuth.targetBotId
          targetIsSelf = matchedAuth.isSelf
          targetBotName = matchedAuth.target.name || matchedAuth.targetBotId
        }
      }

      const result = await service.cancelTask({
        botId: resolvedOwnerId,
        taskId: rawTaskId,
        actor: { kind: 'bot', botId: ctx.botId },
      })

      const auditTarget = targetIsSelf ? '' : ` targetBot=${targetBotName} (${resolvedOwnerId})`
      if (!result.ok) {
        const errMsg = redact(result.error || `Failed to cancel task "${rawTaskId}".`)
        return {
          text: errMsg,
          isError: true,
          activityDetail: redact(`cancel_task ${rawTaskId}${auditTarget} -> failed`),
          activityError: errMsg,
          details: result,
        }
      }

      let summaryText: string
      if (result.outcome === 'already_terminal') {
        summaryText = `Task \`${rawTaskId}\` is already terminal (${result.status ?? 'finished'}); no action taken.`
      } else if (result.outcome === 'partial') {
        summaryText = `Task \`${rawTaskId}\` was marked cancelled, with partial target cleanup issues: ${(result.partialErrors ?? []).join('; ')}.`
      } else if (result.kind === 'cli_watch') {
        summaryText = `Cancelled CLI watch \`${rawTaskId}\`. The CLI agent session itself was NOT stopped (use stop_cli_agent separately if needed).`
      } else if (result.kind === 'direct_wait' || result.kind === 'channel_wait') {
        const effectParts: string[] = []
        if (result.effect?.inboxRemoved) effectParts.push('removed queued prompt on target')
        if (result.effect?.targetTurnAborted) effectParts.push('aborted matching active target turn')
        else if (result.effect?.targetTurnSkippedReason === 'target_running_unrelated_turn') {
          effectParts.push('left unrelated active target turn untouched')
        }
        const suffix = effectParts.length > 0 ? ` (${effectParts.join(', ')})` : ''
        summaryText = `Cancelled ${botTaskKindLabel(result.kind).toLowerCase()} \`${rawTaskId}\`${suffix}.`
      } else {
        summaryText = `Cancelled task \`${rawTaskId}\` (${result.status ?? 'cancelled'}).`
      }

      return {
        text: summaryText,
        activityDetail: redact(`cancel_task ${rawTaskId}${result.kind ? ` (${result.kind})` : ''}${auditTarget} -> ${result.outcome}`),
        details: result,
      }
    },
  }

  return [listTasksTool, getTaskTool, cancelTaskTool]
}

/** Register `list_tasks`, `get_task`, and `cancel_task` into a `BotToolRegistry` / `ToolCatalog`. */
export function registerBotTaskTools(registry: BotToolRegistry, options: CreateBotTaskToolsOptions): void {
  registry.registerAll(createBotTaskTools(options))
}
