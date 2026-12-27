/**
 * Bot authoring, discovery, testing, and run-inspection tools for code-mode
 * durable workflows and custom UI actions, registered once in the shared
 * workspace `ToolCatalog` under `category: 'retrieval'`, `approval: 'none'`:
 * - `list_workflows` (ownership-scoped for bots; supports mineOnly, query, enabled, ownerBotId)
 * - `get_workflow` (ownership-scoped; returns full description/code/permissions/owner/recent runs)
 * - `create_workflow` (requires name + description; sets ownerBotId = runAsBotId = caller; starts disabled draft)
 * - `update_workflow` (ownership-scoped; owner locked; validates non-empty name/description; resets to draft)
 * - `delete_workflow` (owned-workflow deletion with system/other-owner guards)
 * - `run_workflow` (ownership-scoped; supports testing disabled drafts and optional bounded `wait`/`timeoutMs`)
 * - `list_durable_workflow_runs` (ownership-scoped bounded run list; distinct name from GitHub Actions `list_workflow_runs`)
 * - `get_workflow_run` (ownership-scoped bounded run status/output/error/step timeline)
 * - `wait_for_workflow_run` (ownership-scoped bounded wait settling on terminal, waiting, paused, timeout, or abort)
 * - `cancel_workflow_run` (ownership-scoped)
 * - `list_workflow_actions` (ownership-scoped)
 * - `create_workflow_action` (ownership-scoped; starts disabled draft)
 */
import {
  isTerminalWorkflowRunStatus,
  isWorkflowPlacement,
  isWorkflowRunStatus,
  WORKFLOW_PLACEMENTS,
  WORKFLOW_RUN_STATUSES,
  type WorkflowPlacement,
  type WorkflowRecord,
  type WorkflowRunDetail,
  type WorkflowRunRecord,
  type WorkflowRunStatus,
  type WorkflowStepRecord,
} from '../shared/workflows'
import { redact } from './logFile'
import type { CatalogTool, ToolCatalog, ToolContext } from './toolCatalog'
import type { WorkflowsService } from './workflows'

export const WORKFLOW_BOT_TOOL_NAMES: readonly string[] = [
  'list_workflows',
  'get_workflow',
  'create_workflow',
  'update_workflow',
  'delete_workflow',
  'run_workflow',
  'list_durable_workflow_runs',
  'get_workflow_run',
  'wait_for_workflow_run',
  'cancel_workflow_run',
  'list_workflow_actions',
  'create_workflow_action',
]

const DEFAULT_WAIT_TIMEOUT_MS = 15_000
const MIN_WAIT_TIMEOUT_MS = 50
const MAX_WAIT_TIMEOUT_MS = 60_000
const DEFAULT_RUN_LIST_LIMIT = 20
const MAX_RUN_LIST_LIMIT = 50
const MAX_STEP_TIMELINE_ITEMS = 100
const MAX_OUTPUT_PREVIEW_CHARS = 8_000
const MAX_STEP_RESULT_PREVIEW_CHARS = 2_000

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
}

function stringParam(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function stringArrayParam(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((s) => s.trim())
    .filter(Boolean)
}

function resolveCaller(ctx: ToolContext): { isBot: boolean; callerBotId: string | null } {
  const callerBotId = ctx.botId?.trim() || null
  const isBot = ctx.actor?.kind === 'bot' || Boolean(callerBotId)
  return { isBot, callerBotId }
}

/**
 * Bots can discover/read/run workflows they own, plus legacy unowned workspace
 * workflows explicitly configured with `runAsBotId = callerBotId`.
 */
function canBotAccessWorkflow(wf: Pick<WorkflowRecord, 'ownerBotId' | 'runAsBotId'>, callerBotId: string): boolean {
  return wf.ownerBotId === callerBotId || (wf.ownerBotId === null && wf.runAsBotId === callerBotId)
}

function formatOwnerTag(wf: Pick<WorkflowRecord, 'authorKind' | 'ownerBotId' | 'ownerBotName'>): string {
  if (wf.authorKind === 'system') return 'system'
  if (wf.ownerBotId) {
    return wf.ownerBotName ? `${wf.ownerBotName} (${wf.ownerBotId})` : wf.ownerBotId
  }
  return 'workspace (unowned)'
}

function truncatePreview(value: string, maxChars: number): { text: string; truncated: boolean } {
  const safe = redact(value)
  if (safe.length <= maxChars) return { text: safe, truncated: false }
  return { text: `${safe.slice(0, Math.max(0, maxChars - 1))}…`, truncated: true }
}

function serializeBoundedJson(value: unknown, maxChars: number): { text: string; truncated: boolean } {
  if (value === null || value === undefined) return { text: '', truncated: false }
  let serialized: string
  try {
    serialized = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  } catch {
    serialized = String(value)
  }
  return truncatePreview(serialized, maxChars)
}

function clampWaitTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_WAIT_TIMEOUT_MS
  return Math.max(MIN_WAIT_TIMEOUT_MS, Math.min(MAX_WAIT_TIMEOUT_MS, Math.trunc(raw)))
}

function isWaitSettledStatus(status: WorkflowRunStatus): boolean {
  return isTerminalWorkflowRunStatus(status) || status === 'waiting' || status === 'paused'
}

function formatBoundedRunSummary(run: WorkflowRunRecord): Record<string, unknown> {
  const outputPreview =
    run.output !== null && run.output !== undefined
      ? serializeBoundedJson(run.output, 500)
      : { text: '', truncated: false }
  return {
    id: run.id,
    workflowId: run.workflowId,
    workflowName: run.workflowName ?? null,
    revision: run.revision,
    status: run.status,
    trigger: run.trigger,
    runAsBotId: run.runAsBotId,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    updatedAt: run.updatedAt,
    error: run.error ? truncatePreview(run.error, 500).text : null,
    ...(run.waitState ? { waitKind: run.waitState.kind } : {}),
    ...(outputPreview.text ? { outputPreview: outputPreview.text, outputTruncated: outputPreview.truncated } : {}),
  }
}

function formatBoundedStep(step: WorkflowStepRecord): Record<string, unknown> {
  const resultPreview =
    step.result !== null && step.result !== undefined
      ? serializeBoundedJson(step.result, MAX_STEP_RESULT_PREVIEW_CHARS)
      : { text: '', truncated: false }
  return {
    seq: step.seq,
    name: step.name,
    kind: step.kind,
    status: step.status,
    toolName: step.toolName,
    argsSummary: step.argsSummary ? truncatePreview(step.argsSummary, 400).text : null,
    error: step.error ? truncatePreview(step.error, 800).text : null,
    attempts: step.attempts,
    startedAt: step.startedAt,
    finishedAt: step.finishedAt,
    ...(resultPreview.text ? { resultPreview: resultPreview.text, resultTruncated: resultPreview.truncated } : {}),
  }
}

function formatRunDetailTextAndPayload(
  detail: WorkflowRunDetail,
  options: { includeSteps?: boolean; timedOut?: boolean } = {},
): { text: string; details: Record<string, unknown> } {
  const { run, steps } = detail
  const includeSteps = options.includeSteps !== false
  const outputBound =
    run.output !== null && run.output !== undefined
      ? serializeBoundedJson(run.output, MAX_OUTPUT_PREVIEW_CHARS)
      : { text: '', truncated: false }
  const safeError = run.error ? truncatePreview(run.error, 2_000).text : null
  const boundedSteps = includeSteps ? steps.slice(0, MAX_STEP_TIMELINE_ITEMS).map(formatBoundedStep) : undefined
  const stepsTruncated = includeSteps && steps.length > MAX_STEP_TIMELINE_ITEMS

  const lines = [
    `Workflow run ${run.id} for "${run.workflowName ?? run.workflowId}" (rev ${run.revision}, status: ${run.status}${options.timedOut ? ', wait timed out' : ''})`,
  ]
  if (run.waitState) {
    lines.push(
      run.waitState.kind === 'askUser'
        ? `Waiting on user input: ${run.waitState.prompt}`
        : run.waitState.kind === 'sleep'
          ? `Waiting on timer (resumeAt: ${new Date(run.waitState.resumeAt).toISOString()})`
          : `Waiting on event "${run.waitState.event}"`,
    )
  }
  if (safeError) {
    lines.push(`Error: ${safeError}`)
  }
  if (outputBound.text) {
    lines.push(`Output${outputBound.truncated ? ' (truncated)' : ''}:\n${outputBound.text}`)
  }
  if (includeSteps) {
    lines.push(`Steps (${steps.length}${stepsTruncated ? `, showing first ${MAX_STEP_TIMELINE_ITEMS}` : ''}):`)
    for (const s of boundedSteps ?? []) {
      const label = (s.toolName as string | null) ?? String(s.name)
      const errSuffix = s.error ? ` — error: ${String(s.error)}` : ''
      lines.push(`  #${String(s.seq)} [${String(s.kind)}] ${label} (${String(s.status)})${errSuffix}`)
    }
  }

  return {
    text: lines.join('\n'),
    details: {
      found: true,
      ...(options.timedOut !== undefined ? { timedOut: options.timedOut } : {}),
      run: {
        ...formatBoundedRunSummary(run),
        waitState: run.waitState,
        ...(outputBound.text ? { output: outputBound.text, outputTruncated: outputBound.truncated } : { output: null }),
      },
      ...(includeSteps
        ? {
            stepCount: steps.length,
            stepsTruncated,
            steps: boundedSteps,
          }
        : {}),
    },
  }
}

async function waitForWorkflowRunToSettle(
  svc: WorkflowsService,
  runId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ detail: WorkflowRunDetail | null; timedOut: boolean; aborted: boolean }> {
  if (signal?.aborted) {
    return { detail: await svc.api.getRun(runId), timedOut: false, aborted: true }
  }
  const initial = await svc.api.getRun(runId)
  if (!initial) return { detail: null, timedOut: false, aborted: false }
  if (isWaitSettledStatus(initial.run.status)) {
    return { detail: initial, timedOut: false, aborted: false }
  }

  let timedOut = false
  let aborted = false
  await new Promise<void>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let unsub: (() => void) | null = null

    const finish = () => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      unsub?.()
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }

    const onAbort = () => {
      aborted = true
      finish()
    }

    unsub = svc.subscribeRunChanged(runId, (status) => {
      if (isWaitSettledStatus(status)) {
        finish()
      }
    })

    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    timer = setTimeout(() => {
      timedOut = true
      finish()
    }, timeoutMs)

    // Re-check immediately after subscribing to close any race between initial read and subscribe.
    void svc.api.getRun(runId).then((latest) => {
      if (!latest || isWaitSettledStatus(latest.run.status)) {
        finish()
      }
    })
  })

  const latest = await svc.api.getRun(runId)
  if (latest && isWaitSettledStatus(latest.run.status)) {
    timedOut = false
  }
  return { detail: latest, timedOut, aborted }
}

export interface CreateWorkflowBotToolsOptions {
  getService: () => WorkflowsService
}

export function createWorkflowBotTools(options: CreateWorkflowBotToolsOptions): CatalogTool[] {
  const { getService } = options

  const listWorkflowsTool: CatalogTool = {
    name: 'list_workflows',
    label: 'List workflows',
    category: 'retrieval',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Discover your owned durable workflows (name, description, owner, draft/enabled state, revision, permissions) with optional search/filter',
    description:
      'Discover durable code-mode workflows owned by this bot (plus any legacy workspace workflows configured to run as this bot). Returns each workflow’s id, name, description, ownerBotId/ownerBotName, enabled/draft state, authorKind, currentRevision, and declared permissions. Supports optional filters: mineOnly, query (matches name/description), enabled, and ownerBotId.',
    parameters: {
      type: 'object',
      properties: {
        mineOnly: {
          type: 'boolean',
          description: 'When true, return only workflows explicitly owned by this bot (excluding legacy unowned run-as workflows).',
        },
        query: {
          type: 'string',
          description: 'Optional case-insensitive substring filter matching workflow name or description.',
        },
        enabled: {
          type: 'boolean',
          description: 'Optional filter for enabled (true) or disabled/draft (false) workflows.',
        },
        ownerBotId: {
          type: 'string',
          description: 'Optional owner bot ID filter (bot callers may only filter to their own bot ID).',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      const parts: string[] = []
      const q = stringParam(p.query)
      if (q) parts.push(`"${q}"`)
      if (p.mineOnly === true) parts.push('mine')
      if (typeof p.enabled === 'boolean') parts.push(p.enabled ? 'enabled' : 'draft')
      return parts.join(' ')
    },
    async handler(ctx: ToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const p = asRecord(args)
      const { isBot, callerBotId } = resolveCaller(ctx)
      const requestedOwner = stringParam(p.ownerBotId)
      const mineOnly = p.mineOnly === true
      const query = stringParam(p.query)
      const enabled = typeof p.enabled === 'boolean' ? p.enabled : undefined

      if (isBot) {
        if (!callerBotId) {
          return { text: 'Bot context is required to list workflows.', details: { count: 0, workflows: [] }, isError: true }
        }
        if (requestedOwner && requestedOwner !== callerBotId) {
          return {
            text: `Access denied: bots can only inspect workflows they own (${callerBotId}), not workflows owned by "${requestedOwner}".`,
            details: { denied: true, count: 0, workflows: [] },
            isError: true,
          }
        }
      }

      const svc = getService()
      const all = await svc.api.list({
        ...(query ? { query } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
        ...(!isBot && requestedOwner ? { ownerBotId: requestedOwner } : {}),
      })

      const workflows = isBot && callerBotId
        ? all.filter((wf) =>
            mineOnly || requestedOwner ? wf.ownerBotId === callerBotId : canBotAccessWorkflow(wf, callerBotId),
          )
        : all

      if (workflows.length === 0) {
        return { text: 'No matching workflows found.', details: { count: 0, workflows: [] } }
      }
      const lines = workflows.map((wf) => {
        const descPart = wf.description ? ` — ${wf.description}` : ''
        return `- ${wf.name}${descPart} (id: ${wf.id}, owner: ${formatOwnerTag(wf)}, rev ${wf.currentRevision}, ${wf.enabled ? 'enabled' : 'draft/disabled'}, author: ${wf.authorKind}, permissions: ${wf.permissions.join(', ') || 'none'})`
      })
      return {
        text: `Found ${workflows.length} workflow(s):\n${lines.join('\n')}`,
        details: { count: workflows.length, workflows },
      }
    },
  }

  const getWorkflowTool: CatalogTool = {
    name: 'get_workflow',
    label: 'Get workflow',
    category: 'retrieval',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Read a workflow’s full description, owner, code, permissions, and recent runs by id',
    description:
      'Inspect a single durable workflow by its id, including its full description, owner info, JavaScript source code, declared permissions, enabled/draft state, current revision, and recent runs. Bots can inspect workflows they own or legacy workflows configured to run as them.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Workflow ID (from list_workflows).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    summarize(args) {
      return stringParam(asRecord(args).id) ?? ''
    },
    async handler(ctx: ToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const id = stringParam(asRecord(args).id)
      if (!id) return { text: 'Provide a non-empty workflow id.', details: { found: false }, isError: true }
      const svc = getService()
      const workflow = await svc.api.get(id)
      if (!workflow) {
        return { text: `Workflow "${id}" was not found.`, details: { found: false }, isError: true }
      }
      const { isBot, callerBotId } = resolveCaller(ctx)
      if (isBot) {
        if (!callerBotId || !canBotAccessWorkflow(workflow, callerBotId)) {
          return {
            text: `Access denied: workflow "${workflow.name}" (${id}) is not owned by or runnable by this bot.`,
            details: { found: false, denied: true },
            isError: true,
          }
        }
      }

      const recentRuns = (await svc.api.listRuns({ workflowId: id, limit: 10 })).map(formatBoundedRunSummary)
      const text = [
        `Workflow "${workflow.name}" (id: ${workflow.id}, owner: ${formatOwnerTag(workflow)}, rev ${workflow.currentRevision}, ${workflow.enabled ? 'enabled' : 'draft/disabled'}, author: ${workflow.authorKind})`,
        `Description: ${workflow.description || '(none)'}`,
        `Permissions: ${workflow.permissions.join(', ') || '(none)'}`,
        `Recent runs: ${recentRuns.length}`,
        `Code:\n\`\`\`js\n${workflow.code}\n\`\`\``,
      ].join('\n')
      return {
        text,
        details: { found: true, workflow, recentRuns },
      }
    },
  }

  const createWorkflowTool: CatalogTool = {
    name: 'create_workflow',
    label: 'Create workflow',
    category: 'retrieval',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Create a bot-owned durable JavaScript workflow (requires name + description; starts disabled draft)',
    description:
      'Create a new durable JavaScript workflow owned by this bot (`ownerBotId` and `runAsBotId` are set to this bot). Requires non-empty `name`, non-empty `description`, and valid JavaScript `code` running in QuickJS-WASI with `ctx` and `input`. Bot-authored workflows start as disabled drafts until enabled by the user, and can be tested directly with `run_workflow`.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Required non-empty human-readable workflow name.' },
        description: { type: 'string', description: 'Required non-empty description of what the workflow does.' },
        code: { type: 'string', description: 'JavaScript workflow program (async/await and top-level await supported).' },
        permissions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Allowed tool names or category patterns (defaults to ["opengit-read:*"]).',
        },
        runAsBotId: {
          type: 'string',
          description: 'Optional bot ID for non-bot callers. For bot-owned workflows, runAsBotId is locked to the owner bot.',
        },
      },
      required: ['name', 'description', 'code'],
      additionalProperties: false,
    },
    summarize(args) {
      return stringParam(asRecord(args).name) ?? ''
    },
    async handler(ctx: ToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const p = asRecord(args)
      const name = stringParam(p.name)
      const description = stringParam(p.description)
      const code = typeof p.code === 'string' ? p.code : ''
      if (!name) return { text: 'Provide a non-empty workflow name.', details: { created: false }, isError: true }
      if (!description) {
        return {
          text: 'Provide a non-empty workflow description explaining what this workflow does.',
          details: { created: false },
          isError: true,
        }
      }
      if (!code.trim()) return { text: 'Provide non-empty JavaScript code.', details: { created: false }, isError: true }

      const { isBot, callerBotId } = resolveCaller(ctx)
      if (isBot && !callerBotId) {
        return { text: 'Bot context is required to create a bot-owned workflow.', details: { created: false }, isError: true }
      }
      const requestedRunAs = stringParam(p.runAsBotId)
      if (isBot && requestedRunAs && requestedRunAs !== callerBotId) {
        return {
          text: `Bot-owned workflows always run as their owning bot (${callerBotId}); cannot set runAsBotId to "${requestedRunAs}".`,
          details: { created: false, denied: true },
          isError: true,
        }
      }

      try {
        const workflow = await getService().api.create({
          name,
          description,
          code,
          permissions: stringArrayParam(p.permissions),
          authorKind: isBot ? 'bot' : 'user',
          authorBotId: isBot ? callerBotId : null,
          ownerBotId: isBot ? callerBotId : null,
          runAsBotId: isBot ? callerBotId : (requestedRunAs ?? null),
          enabled: !isBot,
        })
        return {
          text: `Created workflow "${workflow.name}" (id: ${workflow.id}, owner: ${formatOwnerTag(workflow)}, rev ${workflow.currentRevision}, ${workflow.enabled ? 'enabled' : 'disabled draft'}).`,
          activityDetail: `Created workflow "${workflow.name}" (${workflow.id})`,
          details: { created: true, workflow },
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          text: `Failed to create workflow: ${message}`,
          details: { created: false, validationError: message },
          isError: true,
        }
      }
    },
  }

  const updateWorkflowTool: CatalogTool = {
    name: 'update_workflow',
    label: 'Update workflow',
    category: 'retrieval',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Update one of your workflows (owner locked; creates revision; bot edits reset to disabled draft)',
    description:
      'Update an owned workflow’s name, description, JavaScript code, or declared permissions. Editing code or permissions creates a new revision without affecting in-flight runs. Owner and runAsBotId stay locked for bots, name/description cannot be blank when provided, and bot edits reset the workflow to disabled/draft until the user enables it.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Workflow ID to update.' },
        name: { type: 'string', description: 'Optional updated non-empty workflow name.' },
        description: { type: 'string', description: 'Optional updated non-empty workflow description.' },
        code: { type: 'string' },
        permissions: { type: 'array', items: { type: 'string' } },
        runAsBotId: { type: 'string', description: 'Only for non-bot callers on unowned workflows.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return stringParam(p.name) ?? stringParam(p.id) ?? ''
    },
    async handler(ctx: ToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const p = asRecord(args)
      const id = stringParam(p.id)
      if (!id) return { text: 'Provide a non-empty workflow id.', details: { updated: false }, isError: true }

      const svc = getService()
      const existing = await svc.api.get(id)
      if (!existing) {
        return { text: `Workflow "${id}" was not found.`, details: { updated: false }, isError: true }
      }
      if (existing.authorKind === 'system') {
        return {
          text: 'System workflows are read-only and cannot be modified.',
          details: { updated: false, denied: true },
          isError: true,
        }
      }

      const { isBot, callerBotId } = resolveCaller(ctx)
      if (isBot) {
        if (!callerBotId || !canBotAccessWorkflow(existing, callerBotId)) {
          return {
            text: `Access denied: you can only update workflows owned by or runnable by your bot (workflow "${existing.name}" is owned by ${formatOwnerTag(existing)}).`,
            details: { updated: false, denied: true },
            isError: true,
          }
        }
        if (p.runAsBotId !== undefined) {
          const requestedRunAs = stringParam(p.runAsBotId)
          if (requestedRunAs && requestedRunAs !== callerBotId) {
            return {
              text: `Cannot change runAsBotId to "${requestedRunAs}"; bot-owned workflows always run as their owner bot (${callerBotId}).`,
              details: { updated: false, denied: true },
              isError: true,
            }
          }
        }
      }

      if (p.name !== undefined && !stringParam(p.name)) {
        return { text: 'Workflow name cannot be empty.', details: { updated: false }, isError: true }
      }
      if (p.description !== undefined && !stringParam(p.description)) {
        return { text: 'Workflow description cannot be empty.', details: { updated: false }, isError: true }
      }

      try {
        const workflow = await svc.api.update(id, {
          ...(p.name !== undefined ? { name: stringParam(p.name) } : {}),
          ...(p.description !== undefined ? { description: stringParam(p.description) } : {}),
          ...(p.code !== undefined ? { code: typeof p.code === 'string' ? p.code : '' } : {}),
          ...(p.permissions !== undefined ? { permissions: stringArrayParam(p.permissions) ?? [] } : {}),
          ...(!isBot && p.runAsBotId !== undefined ? { runAsBotId: stringParam(p.runAsBotId) ?? null } : {}),
          ...(isBot ? { enabled: false } : {}),
        })
        return {
          text: `Updated workflow "${workflow.name}" (id: ${workflow.id}, owner: ${formatOwnerTag(workflow)}, rev ${workflow.currentRevision}, ${workflow.enabled ? 'enabled' : 'disabled draft'}).`,
          activityDetail: `Updated workflow "${workflow.name}" rev ${workflow.currentRevision}`,
          details: { updated: true, workflow },
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          text: `Failed to update workflow: ${message}`,
          details: { updated: false, validationError: message },
          isError: true,
        }
      }
    },
  }

  const deleteWorkflowTool: CatalogTool = {
    name: 'delete_workflow',
    label: 'Delete workflow',
    category: 'retrieval',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Delete a durable workflow owned by this bot (system and other-owner workflows are protected)',
    description:
      'Permanently delete a durable workflow owned by this bot, cancelling any active runs and removing its revisions, bound actions, and run history. System workflows, workspace workflows, and workflows owned by other bots cannot be deleted by a bot.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Workflow ID to delete.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    summarize(args) {
      return stringParam(asRecord(args).id) ?? ''
    },
    async handler(ctx: ToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const id = stringParam(asRecord(args).id)
      if (!id) return { text: 'Provide a non-empty workflow id.', details: { deleted: false }, isError: true }

      const svc = getService()
      const existing = await svc.api.get(id)
      if (!existing) {
        return { text: `Workflow "${id}" was not found.`, details: { deleted: false }, isError: true }
      }
      if (existing.authorKind === 'system') {
        return {
          text: 'System workflows cannot be deleted.',
          details: { deleted: false, denied: true },
          isError: true,
        }
      }

      const { isBot, callerBotId } = resolveCaller(ctx)
      if (isBot) {
        if (!callerBotId || existing.ownerBotId !== callerBotId) {
          const reason = existing.ownerBotId
            ? `it is owned by ${formatOwnerTag(existing)}`
            : 'it is a workspace workflow not owned by this bot'
          return {
            text: `Access denied: cannot delete workflow "${existing.name}" (${id}) because ${reason}.`,
            details: { deleted: false, denied: true },
            isError: true,
          }
        }
      }

      try {
        const deleted = await svc.api.delete(id)
        return {
          text: deleted
            ? `Deleted workflow "${existing.name}" (id: ${id}).`
            : `Workflow "${id}" was not found.`,
          activityDetail: `Deleted workflow "${existing.name}" (${id})`,
          details: { deleted, workflowId: id, workflowName: existing.name },
          ...(!deleted ? { isError: true } : {}),
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          text: `Failed to delete workflow: ${message}`,
          details: { deleted: false },
          isError: true,
        }
      }
    },
  }

  const runWorkflowTool: CatalogTool = {
    name: 'run_workflow',
    label: 'Run workflow',
    category: 'retrieval',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Test or execute a durable workflow (including own drafts) with optional JSON input and bounded wait',
    description:
      'Start a new durable run of an owned (or assigned) workflow with optional JSON input, including disabled drafts for testing within declared permissions. Pass `wait: true` (and optional `timeoutMs`, default 15000, max 60000) to wait boundedly until the run finishes, suspends on sleep/askUser/waitFor, or reaches timeout without hanging the turn.',
    parameters: {
      type: 'object',
      properties: {
        workflowId: { type: 'string', description: 'Workflow ID to run.' },
        input: { type: 'object', description: 'Optional JSON input object passed as `input` to the workflow.' },
        wait: {
          type: 'boolean',
          description: 'When true, wait up to timeoutMs for the run to reach a terminal or waiting/paused state.',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Maximum wait duration in ms when wait is true (50–60000, default 15000).',
        },
      },
      required: ['workflowId'],
      additionalProperties: false,
    },
    summarize(args) {
      return stringParam(asRecord(args).workflowId) ?? ''
    },
    async handler(ctx: ToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const p = asRecord(args)
      const workflowId = stringParam(p.workflowId)
      if (!workflowId) return { text: 'Provide a non-empty workflowId.', details: { started: false }, isError: true }

      const svc = getService()
      const workflow = await svc.api.get(workflowId)
      if (!workflow) {
        return { text: `Workflow "${workflowId}" was not found.`, details: { started: false }, isError: true }
      }
      const { isBot, callerBotId } = resolveCaller(ctx)
      if (isBot) {
        if (!callerBotId || !canBotAccessWorkflow(workflow, callerBotId)) {
          return {
            text: `Access denied: cannot run workflow "${workflow.name}" (${workflowId}) because it is not owned by or runnable by this bot.`,
            details: { started: false, denied: true },
            isError: true,
          }
        }
      }

      try {
        const run = await svc.api.run(workflowId, p.input ?? {}, {
          trigger: {
            kind: 'bot',
            ...(callerBotId ? { actorBotId: callerBotId } : {}),
          },
        })

        if (p.wait === true) {
          const timeoutMs = clampWaitTimeoutMs(p.timeoutMs)
          const waited = await waitForWorkflowRunToSettle(svc, run.id, timeoutMs, ctx.signal)
          if (waited.aborted) {
            return {
              text: `Started workflow run ${run.id}, wait aborted.`,
              activityDetail: `Started workflow ${run.workflowName ?? run.workflowId} (run ${run.id})`,
              details: { started: true, aborted: true, run: formatBoundedRunSummary(waited.detail?.run ?? run) },
            }
          }
          if (waited.detail) {
            const formatted = formatRunDetailTextAndPayload(waited.detail, {
              includeSteps: true,
              timedOut: waited.timedOut,
            })
            return {
              text: formatted.text,
              activityDetail: `Ran workflow ${run.workflowName ?? run.workflowId} (run ${run.id}, ${waited.detail.run.status})`,
              details: { started: true, ...formatted.details },
            }
          }
        }

        return {
          text: `Started workflow run ${run.id} for "${run.workflowName ?? run.workflowId}" (rev ${run.revision}, status: ${run.status}).`,
          activityDetail: `Started workflow ${run.workflowName ?? run.workflowId} (run ${run.id})`,
          details: { started: true, run },
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { text: `Failed to start workflow: ${message}`, details: { started: false }, isError: true }
      }
    },
  }

  const listDurableWorkflowRunsTool: CatalogTool = {
    name: 'list_durable_workflow_runs',
    label: 'List durable workflow runs',
    category: 'retrieval',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'List recent OpenGit durable workflow runs for your owned workflows with status and output/error summary',
    description:
      'List recent OpenGit durable workflow runs for workflows owned by (or assigned to run as) this bot, optionally filtered by workflowId or status. Distinct from GitHub Actions `list_workflow_runs`.',
    parameters: {
      type: 'object',
      properties: {
        workflowId: { type: 'string', description: 'Optional workflow ID to filter runs.' },
        status: {
          type: 'string',
          enum: [...WORKFLOW_RUN_STATUSES],
          description: 'Optional run status filter.',
        },
        limit: {
          type: 'integer',
          description: `Optional maximum runs to return (1–${MAX_RUN_LIST_LIMIT}, default ${DEFAULT_RUN_LIST_LIMIT}).`,
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return [stringParam(p.workflowId), stringParam(p.status)].filter(Boolean).join(' ')
    },
    async handler(ctx: ToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const p = asRecord(args)
      const workflowId = stringParam(p.workflowId)
      const rawStatus = stringParam(p.status)
      if (rawStatus && !isWorkflowRunStatus(rawStatus)) {
        return {
          text: `Invalid status "${rawStatus}". Allowed statuses: ${WORKFLOW_RUN_STATUSES.join(', ')}.`,
          details: { count: 0, runs: [] },
          isError: true,
        }
      }
      const status = rawStatus as WorkflowRunStatus | undefined
      const rawLimit = typeof p.limit === 'number' && Number.isFinite(p.limit) ? Math.trunc(p.limit) : DEFAULT_RUN_LIST_LIMIT
      const limit = Math.max(1, Math.min(MAX_RUN_LIST_LIMIT, rawLimit))

      const svc = getService()
      const { isBot, callerBotId } = resolveCaller(ctx)

      if (workflowId) {
        const wf = await svc.api.get(workflowId)
        if (!wf) {
          return { text: `Workflow "${workflowId}" was not found.`, details: { count: 0, runs: [] }, isError: true }
        }
        if (isBot && (!callerBotId || !canBotAccessWorkflow(wf, callerBotId))) {
          return {
            text: `Access denied: cannot inspect runs for workflow "${wf.name}" (${workflowId}) because it is not owned by or runnable by this bot.`,
            details: { denied: true, count: 0, runs: [] },
            isError: true,
          }
        }
        const runs = await svc.api.listRuns({
          workflowId,
          ...(status ? { statuses: [status] } : {}),
          limit,
        })
        const summaries = runs.map(formatBoundedRunSummary)
        if (summaries.length === 0) {
          return { text: `No runs found for workflow "${wf.name}".`, details: { count: 0, runs: [] } }
        }
        const lines = runs.map(
          (r) => `- ${r.id} [${r.status}] "${r.workflowName ?? r.workflowId}" rev ${r.revision}${r.error ? ` — error: ${truncatePreview(r.error, 160).text}` : ''}`,
        )
        return {
          text: `Found ${runs.length} workflow run(s):\n${lines.join('\n')}`,
          details: { count: runs.length, runs: summaries },
        }
      }

      if (isBot) {
        if (!callerBotId) {
          return { text: 'Bot context is required to list workflow runs.', details: { count: 0, runs: [] }, isError: true }
        }
        const accessibleIds = new Set(
          (await svc.api.list())
            .filter((wf) => canBotAccessWorkflow(wf, callerBotId))
            .map((wf) => wf.id),
        )
        if (accessibleIds.size === 0) {
          return { text: 'No workflow runs found for your workflows.', details: { count: 0, runs: [] } }
        }
        const allRuns = await svc.api.listRuns({
          ...(status ? { statuses: [status] } : {}),
          limit: 200,
        })
        const scopedRuns = allRuns.filter((r) => accessibleIds.has(r.workflowId)).slice(0, limit)
        if (scopedRuns.length === 0) {
          return { text: 'No matching workflow runs found.', details: { count: 0, runs: [] } }
        }
        const lines = scopedRuns.map(
          (r) => `- ${r.id} [${r.status}] "${r.workflowName ?? r.workflowId}" rev ${r.revision}${r.error ? ` — error: ${truncatePreview(r.error, 160).text}` : ''}`,
        )
        return {
          text: `Found ${scopedRuns.length} workflow run(s):\n${lines.join('\n')}`,
          details: { count: scopedRuns.length, runs: scopedRuns.map(formatBoundedRunSummary) },
        }
      }

      const runs = await svc.api.listRuns({
        ...(status ? { statuses: [status] } : {}),
        limit,
      })
      if (runs.length === 0) {
        return { text: 'No workflow runs found.', details: { count: 0, runs: [] } }
      }
      const lines = runs.map(
        (r) => `- ${r.id} [${r.status}] "${r.workflowName ?? r.workflowId}" rev ${r.revision}${r.error ? ` — error: ${truncatePreview(r.error, 160).text}` : ''}`,
      )
      return {
        text: `Found ${runs.length} workflow run(s):\n${lines.join('\n')}`,
        details: { count: runs.length, runs: runs.map(formatBoundedRunSummary) },
      }
    },
  }

  const getWorkflowRunTool: CatalogTool = {
    name: 'get_workflow_run',
    label: 'Get workflow run',
    category: 'retrieval',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Inspect one durable workflow run’s status, output, error, wait state, and bounded step/tool timeline',
    description:
      'Inspect a single OpenGit durable workflow run by runId, returning its status, bounded output/error, wait state, and step/tool execution timeline. Scoped to workflows owned by or runnable by this bot.',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Durable workflow run ID.' },
        includeSteps: { type: 'boolean', description: 'Include step/tool timeline (default true).' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    summarize(args) {
      return stringParam(asRecord(args).runId) ?? ''
    },
    async handler(ctx: ToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const p = asRecord(args)
      const runId = stringParam(p.runId)
      if (!runId) return { text: 'Provide a non-empty runId.', details: { found: false }, isError: true }

      const svc = getService()
      const detail = await svc.api.getRun(runId)
      if (!detail) {
        return { text: `Workflow run "${runId}" was not found.`, details: { found: false }, isError: true }
      }
      const { isBot, callerBotId } = resolveCaller(ctx)
      if (isBot) {
        if (!callerBotId || !detail.workflow || !canBotAccessWorkflow(detail.workflow, callerBotId)) {
          return {
            text: `Access denied: workflow run "${runId}" belongs to a workflow not owned by or runnable by this bot.`,
            details: { found: false, denied: true },
            isError: true,
          }
        }
      }

      return formatRunDetailTextAndPayload(detail, { includeSteps: p.includeSteps !== false })
    },
  }

  const waitForWorkflowRunTool: CatalogTool = {
    name: 'wait_for_workflow_run',
    label: 'Wait for workflow run',
    category: 'retrieval',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Wait boundedly for a workflow run to finish or suspend (returns cleanly on waiting/paused/timeout)',
    description:
      'Wait up to `timeoutMs` (default 15000, max 60000) for a durable workflow run to reach a terminal state (`succeeded`, `failed`, `cancelled`) or a suspended state (`waiting` on sleep/askUser/waitFor, or `paused`). Returns cleanly at timeout without hanging the turn.',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Durable workflow run ID to wait for.' },
        timeoutMs: {
          type: 'integer',
          description: 'Maximum wait time in milliseconds (50–60000, default 15000).',
        },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    summarize(args) {
      return stringParam(asRecord(args).runId) ?? ''
    },
    async handler(ctx: ToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const p = asRecord(args)
      const runId = stringParam(p.runId)
      if (!runId) return { text: 'Provide a non-empty runId.', details: { found: false }, isError: true }

      const svc = getService()
      const initial = await svc.api.getRun(runId)
      if (!initial) {
        return { text: `Workflow run "${runId}" was not found.`, details: { found: false }, isError: true }
      }
      const { isBot, callerBotId } = resolveCaller(ctx)
      if (isBot) {
        if (!callerBotId || !initial.workflow || !canBotAccessWorkflow(initial.workflow, callerBotId)) {
          return {
            text: `Access denied: workflow run "${runId}" belongs to a workflow not owned by or runnable by this bot.`,
            details: { found: false, denied: true },
            isError: true,
          }
        }
      }

      const timeoutMs = clampWaitTimeoutMs(p.timeoutMs)
      const waited = await waitForWorkflowRunToSettle(svc, runId, timeoutMs, ctx.signal)
      if (waited.aborted) {
        return {
          text: `Wait aborted for workflow run ${runId}.`,
          details: { found: true, aborted: true, run: waited.detail ? formatBoundedRunSummary(waited.detail.run) : null },
        }
      }
      if (!waited.detail) {
        return { text: `Workflow run "${runId}" was not found.`, details: { found: false }, isError: true }
      }
      return formatRunDetailTextAndPayload(waited.detail, { includeSteps: true, timedOut: waited.timedOut })
    },
  }

  const cancelWorkflowRunTool: CatalogTool = {
    name: 'cancel_workflow_run',
    label: 'Cancel workflow run',
    category: 'retrieval',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Cancel an active, queued, waiting, or paused durable workflow run owned by this bot',
    description: 'Cancel a non-terminal durable workflow run by its runId (scoped to owned/runnable workflows for bots).',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Workflow run ID to cancel.' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    summarize(args) {
      return stringParam(asRecord(args).runId) ?? ''
    },
    async handler(ctx: ToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const runId = stringParam(asRecord(args).runId)
      if (!runId) return { text: 'Provide a non-empty runId.', details: { cancelled: false }, isError: true }

      const svc = getService()
      const detail = await svc.api.getRun(runId)
      if (!detail) {
        return { text: `Workflow run "${runId}" was not found.`, details: { cancelled: false }, isError: true }
      }
      const { isBot, callerBotId } = resolveCaller(ctx)
      if (isBot) {
        if (!callerBotId || !detail.workflow || !canBotAccessWorkflow(detail.workflow, callerBotId)) {
          return {
            text: `Access denied: you can only cancel runs of workflows owned by or runnable by this bot.`,
            details: { cancelled: false, denied: true },
            isError: true,
          }
        }
      }

      const run = await svc.api.cancelRun(runId)
      if (!run) {
        return { text: `Workflow run "${runId}" was not found.`, details: { cancelled: false }, isError: true }
      }
      return {
        text: `Cancelled workflow run ${run.id}.`,
        activityDetail: `Cancelled run ${run.id}`,
        details: { cancelled: true, run },
      }
    },
  }

  const listWorkflowActionsTool: CatalogTool = {
    name: 'list_workflow_actions',
    label: 'List workflow actions',
    category: 'retrieval',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'List UI actions binding your workflows to placements (e.g. issue.context-menu)',
    description:
      'List configured workflow UI actions, optionally filtered by placement (e.g. "issue.context-menu") or workflowId. Scoped to workflows owned by or runnable by this bot.',
    parameters: {
      type: 'object',
      properties: {
        placement: { type: 'string', enum: [...WORKFLOW_PLACEMENTS] },
        workflowId: { type: 'string', description: 'Optional workflow ID filter.' },
      },
      additionalProperties: false,
    },
    async handler(ctx: ToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const p = asRecord(args)
      const rawPlacement = stringParam(p.placement)
      const placement: WorkflowPlacement | undefined =
        rawPlacement && isWorkflowPlacement(rawPlacement) ? rawPlacement : undefined
      const workflowId = stringParam(p.workflowId)

      const svc = getService()
      const { isBot, callerBotId } = resolveCaller(ctx)
      let actions = await svc.api.listActions(placement)

      if (workflowId) {
        const wf = await svc.api.get(workflowId)
        if (!wf) {
          return { text: `Workflow "${workflowId}" was not found.`, details: { count: 0, actions: [] }, isError: true }
        }
        if (isBot && (!callerBotId || !canBotAccessWorkflow(wf, callerBotId))) {
          return {
            text: `Access denied: cannot inspect actions for workflow "${wf.name}" (${workflowId}).`,
            details: { denied: true, count: 0, actions: [] },
            isError: true,
          }
        }
        actions = actions.filter((a) => a.workflowId === workflowId)
      } else if (isBot) {
        if (!callerBotId) {
          return { text: 'Bot context is required to list workflow actions.', details: { count: 0, actions: [] }, isError: true }
        }
        const accessibleIds = new Set(
          (await svc.api.list())
            .filter((wf) => canBotAccessWorkflow(wf, callerBotId))
            .map((wf) => wf.id),
        )
        actions = actions.filter((a) => accessibleIds.has(a.workflowId))
      }

      if (actions.length === 0) {
        return { text: 'No workflow actions found.', details: { count: 0, actions: [] } }
      }
      const lines = actions.map(
        (a) =>
          `- ${a.name} (id: ${a.id}, placement: ${a.placement}, workflow: ${a.workflowId}, ${a.enabled ? 'enabled' : 'disabled'}, author: ${a.authorKind})`,
      )
      return {
        text: `Found ${actions.length} workflow action(s):\n${lines.join('\n')}`,
        details: { count: actions.length, actions },
      }
    },
  }

  const createWorkflowActionTool: CatalogTool = {
    name: 'create_workflow_action',
    label: 'Create workflow action',
    category: 'retrieval',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Bind one of your workflows to a UI placement such as issue.context-menu (starts disabled draft)',
    description:
      'Create a custom UI action binding an owned (or assigned) workflow to a placement (v1: "issue.context-menu"). Agent-created actions start disabled/draft until enabled by the user.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Menu item / button label.' },
        description: { type: 'string' },
        icon: { type: 'string' },
        placement: {
          type: 'string',
          enum: [...WORKFLOW_PLACEMENTS],
          description: 'Target UI placement ("issue.context-menu").',
        },
        workflowId: { type: 'string', description: 'Target workflow ID.' },
        order: { type: 'integer', description: 'Optional display order (lower appears first).' },
      },
      required: ['name', 'placement', 'workflowId'],
      additionalProperties: false,
    },
    summarize(args) {
      return stringParam(asRecord(args).name) ?? ''
    },
    async handler(ctx: ToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const p = asRecord(args)
      const name = stringParam(p.name)
      const rawPlacement = stringParam(p.placement)
      const workflowId = stringParam(p.workflowId)
      if (!name) return { text: 'Provide a non-empty action name.', details: { created: false }, isError: true }
      if (!rawPlacement || !isWorkflowPlacement(rawPlacement)) {
        return {
          text: `Invalid placement "${String(p.placement)}". Supported placements: ${WORKFLOW_PLACEMENTS.join(', ')}.`,
          details: { created: false },
          isError: true,
        }
      }
      if (!workflowId) return { text: 'Provide a non-empty workflowId.', details: { created: false }, isError: true }

      const svc = getService()
      const targetWf = await svc.api.get(workflowId)
      if (!targetWf) {
        return { text: `Target workflow "${workflowId}" was not found.`, details: { created: false }, isError: true }
      }
      const { isBot, callerBotId } = resolveCaller(ctx)
      if (isBot) {
        if (targetWf.authorKind === 'system') {
          return {
            text: 'Cannot bind bot-created actions to system workflows.',
            details: { created: false, denied: true },
            isError: true,
          }
        }
        if (!callerBotId || !canBotAccessWorkflow(targetWf, callerBotId)) {
          return {
            text: `Access denied: you can only create actions for workflows owned by or runnable by your bot (workflow "${targetWf.name}" is owned by ${formatOwnerTag(targetWf)}).`,
            details: { created: false, denied: true },
            isError: true,
          }
        }
      }

      try {
        const action = await svc.api.createAction({
          name,
          description: stringParam(p.description) ?? '',
          icon: stringParam(p.icon) ?? null,
          placement: rawPlacement,
          workflowId,
          order: typeof p.order === 'number' && Number.isFinite(p.order) ? Math.trunc(p.order) : undefined,
          authorKind: isBot ? 'bot' : 'user',
          authorBotId: isBot ? callerBotId : null,
          enabled: !isBot,
        })
        return {
          text: `Created workflow action "${action.name}" (id: ${action.id}, placement: ${action.placement}, ${action.enabled ? 'enabled' : 'disabled draft'}).`,
          activityDetail: `Created action "${action.name}" (${action.placement})`,
          details: { created: true, action },
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          text: `Failed to create workflow action: ${message}`,
          details: { created: false, validationError: message },
          isError: true,
        }
      }
    },
  }

  return [
    listWorkflowsTool,
    getWorkflowTool,
    createWorkflowTool,
    updateWorkflowTool,
    deleteWorkflowTool,
    runWorkflowTool,
    listDurableWorkflowRunsTool,
    getWorkflowRunTool,
    waitForWorkflowRunTool,
    cancelWorkflowRunTool,
    listWorkflowActionsTool,
    createWorkflowActionTool,
  ]
}

export function registerWorkflowBotTools(
  catalog: ToolCatalog,
  options: CreateWorkflowBotToolsOptions,
): void {
  catalog.registerAll(createWorkflowBotTools(options), { replace: true })
}
