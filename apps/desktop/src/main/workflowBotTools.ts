/**
 * Bot authoring tools for code-mode durable workflows and custom UI actions,
 * registered once in the shared workspace `ToolCatalog` under `category: 'retrieval'`,
 * `approval: 'none'`:
 * - `list_workflows`
 * - `get_workflow`
 * - `create_workflow` (agent-created workflows start disabled/draft, default runAsBotId = author)
 * - `update_workflow` (agent-edited workflows revert to disabled/draft until user enables)
 * - `run_workflow` (agents may run workflows directly within declared permissions)
 * - `cancel_workflow_run`
 * - `list_workflow_actions`
 * - `create_workflow_action` (agent-created actions start disabled/draft)
 */
import {
  isWorkflowPlacement,
  WORKFLOW_PLACEMENTS,
  type WorkflowPlacement,
} from '../shared/workflows'
import type { CatalogTool, ToolCatalog, ToolContext } from './toolCatalog'
import type { WorkflowsService } from './workflows'

export const WORKFLOW_BOT_TOOL_NAMES: readonly string[] = [
  'list_workflows',
  'get_workflow',
  'create_workflow',
  'update_workflow',
  'run_workflow',
  'cancel_workflow_run',
  'list_workflow_actions',
  'create_workflow_action',
]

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
  return value.filter((item): item is string => typeof item === 'string').map((s) => s.trim()).filter(Boolean)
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
    promptSnippet: 'List saved durable workflows with their enabled state, author, permissions, and revision',
    description:
      'List all durable code-mode workflows in this OpenGit profile, including id, name, description, enabled state, authorKind, currentRevision, and declared permissions.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    async handler(ctx: ToolContext) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const workflows = await getService().api.list()
      if (workflows.length === 0) {
        return { text: 'No workflows found.', details: { count: 0, workflows: [] } }
      }
      const lines = workflows.map(
        (wf) =>
          `- ${wf.name} (id: ${wf.id}, rev ${wf.currentRevision}, ${wf.enabled ? 'enabled' : 'disabled'}, author: ${wf.authorKind}, permissions: ${wf.permissions.join(', ') || 'none'})`,
      )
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
    promptSnippet: 'Read a durable workflow’s full code, permissions, metadata, and recent runs by id',
    description:
      'Inspect a single durable workflow by its id, including its JavaScript source code, declared permissions, enabled state, current revision, and recent runs.',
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
      const recentRuns = await svc.api.listRuns({ workflowId: id, limit: 10 })
      const text = [
        `Workflow "${workflow.name}" (id: ${workflow.id}, rev ${workflow.currentRevision}, ${workflow.enabled ? 'enabled' : 'disabled'}, author: ${workflow.authorKind})`,
        ...(workflow.description ? [`Description: ${workflow.description}`] : []),
        `Permissions: ${workflow.permissions.join(', ') || '(none)'}`,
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
    promptSnippet: 'Create a durable JavaScript workflow (agent-authored drafts start disabled until user enables)',
    description:
      'Create a new code-mode durable JavaScript workflow. Code runs in QuickJS-WASI with `ctx` (`ctx.step`, `ctx.tools.*`, `ctx.tools.call`, `ctx.sleep`, `ctx.askUser`, `ctx.waitFor`, `ctx.now()`, `ctx.random()`, `ctx.searchTools`, `ctx.describeTool`) and `input`. Syntax and size are validated before saving; agent-created workflows start disabled/draft until enabled by the user.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Human-readable workflow name.' },
        description: { type: 'string', description: 'Optional description of what the workflow does.' },
        code: { type: 'string', description: 'JavaScript workflow program (async/await and top-level await supported).' },
        permissions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Allowed tool names or category patterns (defaults to ["opengit-read:*"]).',
        },
        runAsBotId: {
          type: 'string',
          description: 'Optional bot ID to run bot-scoped tools as (defaults to the authoring bot).',
        },
      },
      required: ['name', 'code'],
      additionalProperties: false,
    },
    summarize(args) {
      return stringParam(asRecord(args).name) ?? ''
    },
    async handler(ctx: ToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const p = asRecord(args)
      const name = stringParam(p.name)
      const code = typeof p.code === 'string' ? p.code : ''
      if (!name) return { text: 'Provide a non-empty workflow name.', details: { created: false }, isError: true }
      if (!code.trim()) return { text: 'Provide non-empty JavaScript code.', details: { created: false }, isError: true }

      const isBot = ctx.actor?.kind === 'bot' || Boolean(ctx.botId)
      const authorBotId = ctx.botId?.trim() || null
      try {
        const workflow = await getService().api.create({
          name,
          description: stringParam(p.description) ?? '',
          code,
          permissions: stringArrayParam(p.permissions),
          authorKind: isBot ? 'bot' : 'user',
          authorBotId,
          runAsBotId: stringParam(p.runAsBotId) ?? authorBotId,
          enabled: !isBot,
        })
        return {
          text: `Created workflow "${workflow.name}" (id: ${workflow.id}, rev ${workflow.currentRevision}, ${workflow.enabled ? 'enabled' : 'disabled draft'}).`,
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
    promptSnippet: 'Update an existing non-system workflow (creates a new revision; bot edits reset to draft/disabled)',
    description:
      'Update an existing workflow’s name, description, JavaScript code, or declared permissions. Editing code or permissions creates a new revision without affecting in-flight runs. Agent edits leave the workflow disabled/draft until the user reviews and enables it.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Workflow ID to update.' },
        name: { type: 'string' },
        description: { type: 'string' },
        code: { type: 'string' },
        permissions: { type: 'array', items: { type: 'string' } },
        runAsBotId: { type: 'string' },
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

      const isBot = ctx.actor?.kind === 'bot' || Boolean(ctx.botId)
      try {
        const workflow = await getService().api.update(id, {
          ...(p.name !== undefined ? { name: stringParam(p.name) } : {}),
          ...(p.description !== undefined ? { description: typeof p.description === 'string' ? p.description : '' } : {}),
          ...(p.code !== undefined ? { code: typeof p.code === 'string' ? p.code : '' } : {}),
          ...(p.permissions !== undefined ? { permissions: stringArrayParam(p.permissions) ?? [] } : {}),
          ...(p.runAsBotId !== undefined ? { runAsBotId: stringParam(p.runAsBotId) ?? null } : {}),
          ...(isBot ? { enabled: false } : {}),
        })
        return {
          text: `Updated workflow "${workflow.name}" (id: ${workflow.id}, rev ${workflow.currentRevision}, ${workflow.enabled ? 'enabled' : 'disabled draft'}).`,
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

  const runWorkflowTool: CatalogTool = {
    name: 'run_workflow',
    label: 'Run workflow',
    category: 'retrieval',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Start a durable workflow run with optional JSON input',
    description:
      'Start a new durable run of a workflow with optional JSON input. Executes asynchronously on the workflow engine within the workflow’s declared permissions and returns the created run record (including runId and status).',
    parameters: {
      type: 'object',
      properties: {
        workflowId: { type: 'string', description: 'Workflow ID to run.' },
        input: { type: 'object', description: 'Optional JSON input object passed as `input` to the workflow.' },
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
      try {
        const run = await getService().api.run(workflowId, p.input ?? {}, {
          trigger: {
            kind: 'bot',
            ...(ctx.botId ? { actorBotId: ctx.botId } : {}),
          },
        })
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

  const cancelWorkflowRunTool: CatalogTool = {
    name: 'cancel_workflow_run',
    label: 'Cancel workflow run',
    category: 'retrieval',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Cancel an active, queued, waiting, or paused workflow run by runId',
    description: 'Cancel a non-terminal durable workflow run by its runId.',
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
      const run = await getService().api.cancelRun(runId)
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
    promptSnippet: 'List UI actions binding workflows to placements (e.g. issue.context-menu)',
    description: 'List configured workflow UI actions, optionally filtered by placement (e.g. "issue.context-menu").',
    parameters: {
      type: 'object',
      properties: {
        placement: { type: 'string', enum: [...WORKFLOW_PLACEMENTS] },
      },
      additionalProperties: false,
    },
    async handler(ctx: ToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const rawPlacement = stringParam(asRecord(args).placement)
      const placement: WorkflowPlacement | undefined = rawPlacement && isWorkflowPlacement(rawPlacement) ? rawPlacement : undefined
      const actions = await getService().api.listActions(placement)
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
    promptSnippet: 'Bind a workflow to a UI placement such as issue.context-menu (agent drafts start disabled)',
    description:
      'Create a custom UI action binding a workflow to a placement (v1: "issue.context-menu"). Agent-created actions start disabled/draft until enabled by the user.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Menu item / button label.' },
        description: { type: 'string' },
        icon: { type: 'string' },
        placement: { type: 'string', enum: [...WORKFLOW_PLACEMENTS], description: 'Target UI placement ("issue.context-menu").' },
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

      const isBot = ctx.actor?.kind === 'bot' || Boolean(ctx.botId)
      try {
        const action = await getService().api.createAction({
          name,
          description: stringParam(p.description) ?? '',
          icon: stringParam(p.icon) ?? null,
          placement: rawPlacement,
          workflowId,
          order: typeof p.order === 'number' && Number.isFinite(p.order) ? Math.trunc(p.order) : undefined,
          authorKind: isBot ? 'bot' : 'user',
          authorBotId: ctx.botId?.trim() || null,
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
    runWorkflowTool,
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
