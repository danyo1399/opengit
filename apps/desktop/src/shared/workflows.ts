/**
 * Shared types, constants, permission matching, and validation helpers for
 * code-mode durable workflows and custom UI actions.
 *
 * Pure module free of Node, Electron, and DOM APIs.
 */
import { canonicalizeBotToolName, LEGACY_CHANNEL_TOOL_ALIASES } from './botTeams'
import type { IssueProviderKind } from './issueTriage'
import type { Issue, IssueDetails } from './types'

/** Durable #103 queue name carrying all per-run workflow inbox transitions. */
export const WORKFLOW_INBOX_QUEUE = 'workflow.inbox'

/** Durable #105 background job kind executing one deterministic workflow slice. */
export const WORKFLOW_ADVANCE_JOB_KIND = 'workflow.advance'

/** Maximum workflow source code size in UTF-8 bytes (128 KiB). */
export const WORKFLOW_MAX_CODE_BYTES = 128 * 1024

/** Maximum serialized JSON output size for a step or run return value (256 KiB). */
export const WORKFLOW_MAX_OUTPUT_BYTES = 256 * 1024

/** Default execution time limit for a single workflow slice in milliseconds. */
export const WORKFLOW_DEFAULT_SLICE_TIMEOUT_MS = 30_000

/** Maximum durable steps (steps + tool calls + waits) per workflow run. */
export const WORKFLOW_MAX_STEPS = 500

/** Default retention age for terminal workflow runs (30 days). */
export const WORKFLOW_RETENTION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** Default maximum number of retained terminal workflow runs. */
export const WORKFLOW_RETENTION_MAX_RUNS = 500

/** Default declared tool permissions for newly created workflows. */
export const WORKFLOW_DEFAULT_PERMISSIONS: readonly string[] = ['opengit-read:*']

/** Well-known shipped system workflow & action IDs for "Assign to Agent". */
export const SYSTEM_ASSIGN_WORKFLOW_ID = 'system.assign-issue-to-agent'
export const SYSTEM_ASSIGN_ACTION_ID = 'system.assign-issue-to-agent'

export const WORKFLOW_AUTHOR_KINDS = ['system', 'user', 'bot'] as const
export type WorkflowAuthorKind = (typeof WORKFLOW_AUTHOR_KINDS)[number]

export const WORKFLOW_PLACEMENTS = ['issue.context-menu'] as const
export type WorkflowPlacement = (typeof WORKFLOW_PLACEMENTS)[number]

export const WORKFLOW_RUN_STATUSES = [
  'queued',
  'running',
  'waiting',
  'paused',
  'succeeded',
  'failed',
  'cancelled',
] as const
export type WorkflowRunStatus = (typeof WORKFLOW_RUN_STATUSES)[number]

export const WORKFLOW_STEP_KINDS = ['step', 'tool_call', 'wait'] as const
export type WorkflowStepKind = (typeof WORKFLOW_STEP_KINDS)[number]

export const WORKFLOW_STEP_STATUSES = ['running', 'succeeded', 'failed', 'waiting', 'cancelled'] as const
export type WorkflowStepStatus = (typeof WORKFLOW_STEP_STATUSES)[number]

export function isWorkflowAuthorKind(value: unknown): value is WorkflowAuthorKind {
  return value === 'system' || value === 'user' || value === 'bot'
}

export function isWorkflowPlacement(value: unknown): value is WorkflowPlacement {
  return value === 'issue.context-menu'
}

export function isWorkflowRunStatus(value: unknown): value is WorkflowRunStatus {
  return (
    value === 'queued' ||
    value === 'running' ||
    value === 'waiting' ||
    value === 'paused' ||
    value === 'succeeded' ||
    value === 'failed' ||
    value === 'cancelled'
  )
}

export function isTerminalWorkflowRunStatus(status: WorkflowRunStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled'
}

export interface WorkflowRevisionRecord {
  workflowId: string
  revision: number
  code: string
  permissions: string[]
  createdAt: number
}

export interface WorkflowRecord {
  id: string
  name: string
  description: string
  enabled: boolean
  authorKind: WorkflowAuthorKind
  authorBotId: string | null
  ownerBotId: string | null
  ownerBotName: string | null
  runAsBotId: string | null
  sourceMessageId: number | null
  currentRevision: number
  code: string
  permissions: string[]
  createdAt: number
  updatedAt: number
}

export interface WorkflowActionRecord {
  id: string
  name: string
  description: string
  icon: string | null
  placement: WorkflowPlacement
  workflowId: string
  enabled: boolean
  order: number
  authorKind: WorkflowAuthorKind
  authorBotId: string | null
  createdAt: number
  updatedAt: number
}

export type WorkflowWaitState =
  | {
      kind: 'sleep'
      seq: number
      name: string
      resumeAt: number
      inboxMessageId?: string
      resolved?: boolean
      resolvedValue?: unknown
    }
  | {
      kind: 'askUser'
      seq: number
      name: string
      prompt: string
      choices?: string[]
      placeholder?: string
      resolved?: boolean
      resolvedValue?: unknown
    }
  | {
      kind: 'waitFor'
      seq: number
      name: string
      event: string
      subscriberId: string
      timeoutAt?: number | null
      timeoutMessageId?: string
      pendingEvent?: { topic: string; seq: number | null; payload: unknown; at: number } | null
      timedOut?: boolean
      resolved?: boolean
      resolvedValue?: unknown
    }

export interface WorkflowTrigger {
  kind: 'manual' | 'action' | 'bot' | 'rerun'
  actionId?: string
  actionName?: string
  placement?: WorkflowPlacement
  actorBotId?: string
  parentRunId?: string
}

export interface WorkflowRunRecord {
  id: string
  workflowId: string
  workflowName?: string
  revision: number
  codeSnapshot: string
  permissionsSnapshot: string[]
  runAsBotId: string | null
  status: WorkflowRunStatus
  input: unknown
  output: unknown
  error: string | null
  trigger: WorkflowTrigger
  waitState: WorkflowWaitState | null
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  updatedAt: number
}

export interface WorkflowStepRecord {
  runId: string
  seq: number
  name: string
  kind: WorkflowStepKind
  status: WorkflowStepStatus
  toolName: string | null
  argsSummary: string | null
  result: unknown
  error: string | null
  attempts: number
  startedAt: number
  finishedAt: number | null
}

export interface WorkflowRunDetail {
  run: WorkflowRunRecord
  steps: WorkflowStepRecord[]
  workflow: WorkflowRecord | null
}

/** Issue context payload passed to `issue.context-menu` workflow actions. */
export interface WorkflowIssueContextInput {
  repoPath?: string
  repoSlug?: string
  provider: IssueProviderKind
  issue: {
    number?: number
    key?: string
    id?: string
    title: string
    state?: string
    labels?: string[]
    url?: string
  }
  details?: {
    body: string
    comments: Array<{
      author: string
      createdAt?: number
      body: string
      url?: string
    }>
  }
}

/** Host UI action broadcast from main-process workflow tools to the renderer. */
export type WorkflowHostActionEvent =
  | {
      kind: 'open-agent-session-dialog'
      runId: string
      workflowId: string
      repoPath?: string
      options: {
        title: string
        submitLabel?: string
        initialPrompt: string
        initialSessionName?: string
        initialNewBranch?: string
        issueContext?: {
          ref: string
          title: string
          provider: string
        }
        contextNotice?: string
      }
    }
  | {
      kind: 'toast'
      runId: string
      workflowId: string
      level: 'info' | 'warning' | 'error' | 'success'
      message: string
      detail?: string
      /** Optional stable key scoped to `runId` so repeated calls update in place and `dismiss-toast` can clear it. */
      key?: string
      /** Keep the toast visible until explicitly dismissed (or until the workflow run finishes). */
      sticky?: boolean
      /** Optional auto-dismiss duration in ms for non-sticky, non-error toasts. */
      durationMs?: number
    }
  | {
      kind: 'dismiss-toast'
      runId: string
      workflowId: string
      /** Stable key previously passed to a `toast` host action for `runId`. When omitted, dismisses all keyed toasts for `runId`. */
      key?: string
    }

/** Lightweight change notification pushed over `workflows:changed`. */
export interface WorkflowsChangedPayload {
  kind: 'workflows' | 'actions' | 'run'
  workflowId?: string
  actionId?: string
  runId?: string
  status?: WorkflowRunStatus
  ownerBotId?: string | null
  previousOwnerBotId?: string | null
  at: number
}

/** Descriptor of one workflow-eligible tool from the shared workspace tool catalog. */
export interface WorkflowToolDescriptor {
  name: string
  identifier: string
  label: string
  description: string
  category: string
  scope: 'workspace' | 'bot'
  mutating: boolean
  readOnlySafe: boolean
  parameters: Record<string, unknown>
}

export interface CreateWorkflowInput {
  name: string
  description?: string
  code: string
  permissions?: readonly string[]
  enabled?: boolean
  authorKind?: WorkflowAuthorKind
  authorBotId?: string | null
  ownerBotId?: string | null
  runAsBotId?: string | null
  sourceMessageId?: number | null
}

export interface UpdateWorkflowInput {
  name?: string
  description?: string
  code?: string
  permissions?: readonly string[]
  enabled?: boolean
  ownerBotId?: string | null
  runAsBotId?: string | null
}

export interface ListWorkflowsOptions {
  /** Filter by owner: bot ID string for one bot's owned workflows, `null` for unowned (workspace/system) workflows, omit for all. */
  ownerBotId?: string | null
  /** Optional case-insensitive substring query across name and description. */
  query?: string
  /** Optional enabled state filter. */
  enabled?: boolean
}

export interface CreateWorkflowActionInput {
  name: string
  description?: string
  icon?: string | null
  placement: WorkflowPlacement
  workflowId: string
  enabled?: boolean
  order?: number
  authorKind?: WorkflowAuthorKind
  authorBotId?: string | null
}

export interface UpdateWorkflowActionInput {
  name?: string
  description?: string
  icon?: string | null
  placement?: WorkflowPlacement
  workflowId?: string
  enabled?: boolean
  order?: number
}

export interface ListWorkflowRunsOptions {
  workflowId?: string
  ownerBotId?: string
  /** Filter runs owned by or executed as `botId` (`w.owner_bot_id = ? OR r.run_as_bot_id = ?`). */
  botId?: string
  statuses?: readonly WorkflowRunStatus[]
  limit?: number
}

export interface RunWorkflowOptions {
  runAsBotId?: string | null
  trigger?: WorkflowTrigger
}

/** Typed IPC surface exposed under `api.workflows`. */
export interface WorkflowsApi {
  list(options?: ListWorkflowsOptions): Promise<WorkflowRecord[]>
  get(id: string): Promise<WorkflowRecord | null>
  listRevisions(workflowId: string): Promise<WorkflowRevisionRecord[]>
  create(input: CreateWorkflowInput): Promise<WorkflowRecord>
  update(id: string, patch: UpdateWorkflowInput): Promise<WorkflowRecord>
  delete(id: string): Promise<boolean>
  listActions(placement?: WorkflowPlacement): Promise<WorkflowActionRecord[]>
  createAction(input: CreateWorkflowActionInput): Promise<WorkflowActionRecord>
  updateAction(id: string, patch: UpdateWorkflowActionInput): Promise<WorkflowActionRecord>
  deleteAction(id: string): Promise<boolean>
  invokeAction(actionId: string, input: unknown): Promise<WorkflowRunRecord>
  run(workflowId: string, input?: unknown, options?: RunWorkflowOptions): Promise<WorkflowRunRecord>
  listRuns(options?: ListWorkflowRunsOptions): Promise<WorkflowRunRecord[]>
  getRun(runId: string): Promise<WorkflowRunDetail | null>
  pauseRun(runId: string): Promise<WorkflowRunRecord | null>
  resumeRun(runId: string): Promise<WorkflowRunRecord | null>
  cancelRun(runId: string): Promise<WorkflowRunRecord | null>
  retryRun(runId: string): Promise<WorkflowRunRecord>
  rerun(runId: string): Promise<WorkflowRunRecord>
  answerWait(runId: string, answer: unknown): Promise<WorkflowRunRecord | null>
  listTools(): Promise<WorkflowToolDescriptor[]>
}

/**
 * Convert any tool name into a Pi-codemode-compatible JavaScript identifier
 * (`my-tool` -> `my_tool`, `view_issue` -> `view_issue`).
 */
export function toWorkflowToolIdentifier(name: string): string {
  let identifier = ''
  for (const char of name) {
    const valid = identifier === '' ? /^[A-Za-z_$]$/.test(char) : /^[A-Za-z0-9_$]$/.test(char)
    identifier += valid ? char : '_'
  }
  return identifier === '' ? '_' : identifier
}

/** Normalize a list of declared permission patterns (trimmed, non-empty, deduplicated). */
export function normalizeWorkflowPermissions(permissions: readonly string[] | undefined): string[] {
  if (!permissions) return [...WORKFLOW_DEFAULT_PERMISSIONS]
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of permissions) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/**
 * Test whether a single permission pattern grants access to `(toolName, category)`.
 *
 * Supported patterns:
 * - `*` (all workflow-eligible tools)
 * - `<category>:*` or `<category>` (e.g. `opengit-read:*`, `opengit-action:*`, `retrieval:*`)
 * - `<prefix>*` (glob prefix on tool name, e.g. `git_*`, `bot_*`)
 * - exact tool name (e.g. `comment_on_issue`)
 */
export function matchesWorkflowPermission(pattern: string, toolName: string, category: string): boolean {
  const p = pattern.trim()
  if (!p) return false
  if (p === '*') return true
  const canonicalTool = canonicalizeBotToolName(toolName)
  const canonicalPattern = canonicalizeBotToolName(p)
  if (p === toolName || canonicalPattern === canonicalTool) return true
  if (p === category) return true
  if (p.endsWith(':*')) {
    const cat = p.slice(0, -2)
    return cat.length > 0 && cat === category
  }
  if (p.endsWith('*')) {
    const prefix = p.slice(0, -1)
    if (prefix.length === 0) return false
    if (canonicalTool.startsWith(prefix) || toolName.startsWith(prefix)) return true
    for (const [legacy, canonical] of Object.entries(LEGACY_CHANNEL_TOOL_ALIASES)) {
      if (canonical === canonicalTool && legacy.startsWith(prefix)) return true
    }
    return false
  }
  return false
}

/** Return true when `permissions` grants access to a tool with `(toolName, category)`. */
export function isToolAllowedByPermissions(
  permissions: readonly string[],
  toolName: string,
  category: string,
): boolean {
  for (const pattern of permissions) {
    if (matchesWorkflowPermission(pattern, toolName, category)) return true
  }
  return false
}

/** Return the list of mutating catalog tools granted by `permissions`. */
export function mutatingToolsGrantedByPermissions(
  permissions: readonly string[],
  tools: readonly Pick<WorkflowToolDescriptor, 'name' | 'category' | 'mutating'>[],
): string[] {
  return tools
    .filter((tool) => tool.mutating && isToolAllowedByPermissions(permissions, tool.name, tool.category))
    .map((tool) => tool.name)
}

/** Map a renderer `Issue` + optional `IssueDetails` into the canonical `issue.context-menu` input object. */
export function buildWorkflowIssueInput(options: {
  repoPath?: string
  repoSlug?: string
  provider: IssueProviderKind
  issue: Pick<Issue, 'number' | 'key' | 'id' | 'title' | 'state' | 'labels' | 'url'>
  details?: Pick<IssueDetails, 'body' | 'comments'>
}): WorkflowIssueContextInput {
  const repoPath = options.repoPath?.trim() || undefined
  const repoSlug = options.repoSlug?.trim() || undefined
  return {
    ...(repoPath ? { repoPath } : {}),
    ...(repoSlug ? { repoSlug } : {}),
    provider: options.provider,
    issue: {
      ...(typeof options.issue.number === 'number' ? { number: options.issue.number } : {}),
      ...(options.issue.key ? { key: options.issue.key } : {}),
      ...(options.issue.id ? { id: options.issue.id } : {}),
      title: options.issue.title,
      ...(options.issue.state ? { state: options.issue.state } : {}),
      labels: [...(options.issue.labels ?? [])],
      ...(options.issue.url ? { url: options.issue.url } : {}),
    },
    ...(options.details
      ? {
          details: {
            body: options.details.body,
            comments: options.details.comments.map((c) => ({
              author: c.author,
              createdAt: c.createdAt,
              body: c.body,
              ...(c.url ? { url: c.url } : {}),
            })),
          },
        }
      : {}),
  }
}

/** Fallback display label for a workflow whose owner bot no longer exists. */
export const DELETED_WORKFLOW_OWNER_LABEL = 'Deleted bot'

/** Resolve display label for a workflow's owner bot given optional resolved name. */
export function resolveWorkflowOwnerDisplayName(
  ownerBotId: string | null | undefined,
  resolvedBotName: string | null | undefined,
): string | null {
  const id = typeof ownerBotId === 'string' ? ownerBotId.trim() : ''
  if (!id) return null
  const name = typeof resolvedBotName === 'string' ? resolvedBotName.trim() : ''
  return name || DELETED_WORKFLOW_OWNER_LABEL
}

/** Built-in default descriptor for the shipped "Assign to agent…" action so synchronous menu builders stay deterministic before IPC hydrates. */
export function defaultSystemAssignAction(): WorkflowActionRecord {
  return {
    id: SYSTEM_ASSIGN_ACTION_ID,
    name: 'Assign to agent…',
    description: 'Fetch issue details, summarize with AI if configured, and open a pre-filled coding agent session dialog.',
    icon: 'bot',
    placement: 'issue.context-menu',
    workflowId: SYSTEM_ASSIGN_WORKFLOW_ID,
    enabled: true,
    order: 0,
    authorKind: 'system',
    authorBotId: null,
    createdAt: 0,
    updatedAt: 0,
  }
}
