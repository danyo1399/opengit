/**
 * Managed CLI agent lifecycle tools for Bots (and permission-gated workflows),
 * registered into `BotToolRegistry` / `ToolCatalog` under category `'cli-agents'`:
 *
 * Read-only tools (`readOnlySafe: true`, `mutating: false`):
 * - `list_cli_agents`: list/filter/paginate profile CLI agent sessions + installed `availableAgents`.
 * - `get_cli_agent`: inspect full session metadata, frozen redacted launch config, and live/resumable state.
 * - `read_cli_agent_messages`: read paginated structured transcript messages (never raw ANSI/secrets).
 * - `wait_cli_agent`: bounded long-poll waiting for idle/ended or status/activity change.
 *
 * Mutating tools (`readOnlySafe: false`, `mutating: true`, audited with `scope: 'bot'`):
 * - `start_cli_agent`: start a managed CLI agent in a new worktree or existing checkout (inheriting Preferences).
 * - `send_cli_agent_message`: send a follow-up prompt safely to a live idle CLI agent.
 * - `resume_cli_agent`: resume a paused/ended session (with optional initial follow-up message).
 * - `stop_cli_agent`: idempotently stop a live CLI agent terminal while preserving history and resumability, with optional guarded removal of its managed worktree and local branch.
 * - `remove_cli_worktree`: remove a linked CLI agent worktree (and optionally branches) with safety guards.
 */
import {
  CUSTOM_AGENT,
  MAX_SESSION_NAME_LENGTH,
  findAgentById,
  validateSessionName,
} from '../shared/agents'
import {
  toolSummary,
  type OutgoingCliAgentMessageDeliveryKind,
  type OutgoingCliAgentMessageToolName,
} from '../shared/agentChat'
import {
  cliAgentLaunchedByBotIdOf,
  cliAgentOriginOf,
  normalizeCliAgentRecord,
  redactCliConfigText,
  type CliAgentLaunchConfig,
  type CliAgentMessageKind,
  type CliAgentMessageRecord,
  type CliAgentMessageRole,
  type CliAgentRecord,
  type CliAgentStatus,
  type CliAgentTurnCompletionRecord,
} from '../shared/cliAgents'
import type { BotTool, BotToolContext, BotToolRegistry, BotToolResult } from './botToolRegistry'
import type { CliAgentsService } from './cliAgents'
import {
  CliAgentRuntimeError,
  DEFAULT_WAIT_TIMEOUT_SECONDS,
  MAX_WAIT_TIMEOUT_SECONDS,
  deriveRuntimeSessionState,
  resolveCliAgentCallerFromToolContext,
  type CliAgentCaller,
  type CliAgentRuntime,
} from './cliAgentRuntime'

export const CLI_AGENT_READ_TOOL_NAMES: readonly string[] = [
  'list_cli_agent_templates',
  'list_cli_agents',
  'get_cli_agent',
  'read_cli_agent_messages',
  'wait_cli_agent',
]

export const CLI_AGENT_MUTATING_TOOL_NAMES: readonly string[] = [
  'start_cli_agent',
  'send_cli_agent_message',
  'resume_cli_agent',
  'stop_cli_agent',
  'remove_cli_worktree',
]

export const CLI_AGENT_BOT_TOOL_NAMES: readonly string[] = [
  ...CLI_AGENT_READ_TOOL_NAMES,
  ...CLI_AGENT_MUTATING_TOOL_NAMES,
]

const ALLOWED_BOT_START_PARAM_KEYS: ReadonlySet<string> = new Set([
  'repoPath',
  'template',
  'task',
  'prompt',
  'sessionName',
  'worktreePath',
  'cwd',
  'baseBranch',
  'newBranch',
  'baseCommit',
])

const MAX_OUTPUT_BYTES = 24_576
const MAX_OUTPUT_LINES = 300
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

const VALID_MESSAGE_KINDS: ReadonlySet<string> = new Set([
  'text',
  'thinking',
  'tool_call',
  'tool_result',
  'turn_completed',
])
const VALID_MESSAGE_ROLES: ReadonlySet<string> = new Set(['user', 'assistant', 'tool'])

export interface CreateCliAgentBotToolsOptions {
  cliAgents: Pick<CliAgentsService, 'cliAgentsApi' | 'isRecordingEnabled' | 'getSyncStateInfo' | 'syncAgentTranscript'>
  runtime: CliAgentRuntime
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
}

function stringParam(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  let parsed: number | undefined
  if (typeof value === 'number' && Number.isFinite(value)) parsed = Math.floor(value)
  else if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim())
    if (Number.isFinite(n)) parsed = Math.floor(n)
  }
  if (parsed === undefined) return fallback
  return Math.max(min, Math.min(max, parsed))
}

function sanitizeText(text: string): string {
  return redactCliConfigText(text.replace(ANSI_ESCAPE_RE, ''))
}

function sanitizeNullableText(text: string | null | undefined): string | null {
  if (typeof text !== 'string') return null
  const cleaned = sanitizeText(text)
  return cleaned
}

function pathBaseLabel(rawPath: string | null | undefined): string | undefined {
  if (typeof rawPath !== 'string') return undefined
  const trimmed = rawPath.trim()
  if (!trimmed) return undefined
  const segments = trimmed.split(/[\\/]+/).filter(Boolean)
  return segments.at(-1) || undefined
}

function shouldEmitOutgoingCliAgentMessage(ctx: BotToolContext, caller: CliAgentCaller): boolean {
  return caller.kind === 'bot' && ctx.actor?.kind !== 'workflow' && typeof ctx.emit === 'function'
}

function emitOutgoingCliAgentMessage(
  ctx: BotToolContext,
  caller: CliAgentCaller,
  input: {
    text: string
    cliAgentId: string
    sessionName?: string | null
    harnessId?: string | null
    harnessName?: string | null
    templateName?: string | null
    branch?: string | null
    repoPath?: string | null
    worktreePath?: string | null
    deliveryKind: OutgoingCliAgentMessageDeliveryKind
    toolName: OutgoingCliAgentMessageToolName
  },
): void {
  if (!shouldEmitOutgoingCliAgentMessage(ctx, caller)) return
  const trimmedText = input.text.trim()
  if (!trimmedText) return
  const harnessId = typeof input.harnessId === 'string' && input.harnessId.trim() ? input.harnessId.trim() : undefined
  const harnessName =
    (typeof input.harnessName === 'string' && input.harnessName.trim() ? input.harnessName.trim() : undefined) ??
    (harnessId ? findAgentById(harnessId)?.name : undefined)
  const sessionName =
    typeof input.sessionName === 'string' && input.sessionName.trim() ? input.sessionName.trim() : undefined
  const cliAgentName = sessionName || harnessName || input.cliAgentId
  const templateName =
    typeof input.templateName === 'string' && input.templateName.trim() ? input.templateName.trim() : undefined
  const branch = typeof input.branch === 'string' && input.branch.trim() ? input.branch.trim() : undefined
  const repoLabel = pathBaseLabel(input.repoPath)
  const worktreeLabel =
    input.worktreePath && input.worktreePath !== input.repoPath ? pathBaseLabel(input.worktreePath) : undefined

  ctx.emit({
    type: 'outgoing_cli_agent_message',
    text: trimmedText,
    cliAgentId: input.cliAgentId,
    ...(cliAgentName ? { cliAgentName } : {}),
    ...(harnessId ? { harnessId } : {}),
    ...(harnessName ? { harnessName } : {}),
    ...(templateName ? { templateName } : {}),
    ...(branch ? { branch } : {}),
    ...(repoLabel ? { repoLabel } : {}),
    ...(worktreeLabel ? { worktreeLabel } : {}),
    deliveryKind: input.deliveryKind,
    toolName: input.toolName,
    ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
    at: Date.now(),
  })
}

function truncateText(text: string, maxLines = MAX_OUTPUT_LINES, maxBytes = MAX_OUTPUT_BYTES): { text: string; truncated: boolean } {
  const lines = text.split('\n')
  let truncated = false
  let output = text
  if (lines.length > maxLines) {
    output = lines.slice(0, maxLines).join('\n')
    truncated = true
  }
  if (Buffer.byteLength(output, 'utf8') > maxBytes) {
    output = output.slice(0, maxBytes)
    while (Buffer.byteLength(output, 'utf8') > maxBytes && output.length > 0) {
      output = output.slice(0, Math.floor(output.length * 0.9))
    }
    truncated = true
  }
  return truncated ? { text: `${output}\n\n[truncated]`, truncated: true } : { text: output, truncated: false }
}

function errorResult(message: string, details: Record<string, unknown> = {}, repoPath?: string | null): BotToolResult {
  return {
    text: sanitizeText(message),
    details: { error: true, ...details },
    isError: true,
    ...(repoPath !== undefined ? { repoPath } : {}),
  }
}

function runtimeErrorResult(error: unknown, repoPath?: string | null): BotToolResult {
  if (error instanceof CliAgentRuntimeError) {
    return errorResult(error.message, { code: error.code, ...error.details }, repoPath)
  }
  return errorResult(error instanceof Error ? error.message : String(error), {}, repoPath)
}

function abortedResult(): BotToolResult {
  return { text: 'Aborted.', details: { aborted: true } }
}

function isoTime(epochMs: number | null | undefined): string | null {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs) || epochMs <= 0) return null
  return new Date(epochMs).toISOString()
}

function sanitizeLaunchConfigForTool(config: CliAgentLaunchConfig | null): Record<string, unknown> | null {
  if (!config) return null
  return {
    harnessId: config.harnessId,
    agentName: config.agentName,
    customCommand: config.customCommand ? sanitizeText(config.customCommand) : null,
    customArgs: config.customArgs.map(sanitizeText),
    launchCommand: config.launchCommand ? sanitizeText(config.launchCommand) : null,
    model: config.model ? sanitizeText(config.model) : null,
    ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
    usesDefaultModel: config.usesDefaultModel,
    allowAllTools: config.allowAllTools,
    setupCommands: config.setupCommands.map(sanitizeText),
    trustPathCount: config.trustPaths.length,
    attachments: config.attachments.map((att) => ({
      name: att.name,
      ...(att.image !== undefined ? { image: att.image } : {}),
    })),
    task: config.task ? sanitizeText(config.task) : null,
    sessionName: config.sessionName,
    harnessSessionId: config.harnessSessionId,
    resumed: config.resumed,
    hooksKind: config.hooksKind,
    hookSettingsCreated: config.hookSettingsCreated,
    ...(config.origin ? { origin: config.origin } : {}),
    ...(config.launchedByBotId !== undefined ? { launchedByBotId: config.launchedByBotId } : {}),
    ...(typeof config.managedWorktree === 'boolean' ? { managedWorktree: config.managedWorktree } : {}),
    ...(config.template
      ? {
          template: {
            templateId: config.template.templateId,
            templateName: config.template.templateName,
            revisionId: config.template.revisionId,
            revision: config.template.revision,
            effectiveConfigHash: config.template.effectiveConfigHash,
            harnessId: config.template.harnessId,
            model: sanitizeText(config.template.model),
            reasoningEffort: config.template.reasoningEffort,
            hasSystemPromptAddition: config.template.systemPromptBytes > 0,
            systemPromptHash: config.template.systemPromptHash,
            systemPromptBytes: config.template.systemPromptBytes,
            skills: config.template.skills.map((s) => ({
              id: s.id,
              name: s.name,
              fingerprint: s.fingerprint,
            })),
            mcpServerNames: [...config.template.mcpServerNames],
          },
        }
      : {}),
  }
}

function sanitizeMessageForTool(msg: CliAgentMessageRecord): Record<string, unknown> {
  return {
    id: msg.id,
    role: msg.role,
    kind: msg.kind,
    text: sanitizeText(msg.text),
    ...(msg.toolName ? { toolName: msg.toolName } : {}),
    ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
    ...(msg.toolInput !== null ? { toolInput: sanitizeText(msg.toolInput) } : {}),
    ...(msg.toolOutput !== null ? { toolOutput: sanitizeText(msg.toolOutput) } : {}),
    ...(msg.status ? { status: msg.status } : {}),
    ...(msg.error ? { error: sanitizeText(msg.error) } : {}),
    ...(msg.turnId ? { turnId: msg.turnId } : {}),
    at: msg.at,
  }
}

function formatMessageLine(msg: CliAgentMessageRecord): string {
  const ts = isoTime(msg.at) ?? String(msg.at)
  switch (msg.kind) {
    case 'text': {
      const content = sanitizeText(msg.text).trim()
      return `[#${msg.id} ${ts}] ${msg.role}: ${content}`
    }
    case 'thinking': {
      const content = sanitizeText(msg.text).trim()
      const preview = content.length > 400 ? `${content.slice(0, 399)}…` : content
      return `[#${msg.id} ${ts}] thinking: ${preview}`
    }
    case 'tool_call': {
      const input = msg.toolInput ? sanitizeText(msg.toolInput).trim() : ''
      const preview = input.length > 400 ? `${input.slice(0, 399)}…` : input
      return `[#${msg.id} ${ts}] tool_call ${msg.toolName || 'tool'}${preview ? `: ${preview}` : ''}`
    }
    case 'tool_result': {
      const output = msg.toolOutput ? sanitizeText(msg.toolOutput).trim() : ''
      const preview = output.length > 600 ? `${output.slice(0, 599)}…` : output
      const status = msg.status ? ` (${msg.status})` : ''
      return `[#${msg.id} ${ts}] tool_result ${msg.toolName || msg.toolCallId || 'tool'}${status}${preview ? `: ${preview}` : ''}`
    }
  }
}

function formatTurnCompletionLine(tc: CliAgentTurnCompletionRecord): string {
  const ts = isoTime(tc.at) ?? String(tc.at)
  const err = tc.error ? ` — ${sanitizeText(tc.error)}` : ''
  return `[turn_completed ${ts}] status=${tc.status}${tc.turnId ? ` turnId=${tc.turnId}` : ''}${err}`
}

function summarizeRecord(record: CliAgentRecord, runtime: CliAgentRuntime): Record<string, unknown> {
  const normalized = normalizeCliAgentRecord(record)
  const liveInfo = runtime.getLiveInfo(normalized.id)
  const resumableInfo = runtime.isResumable(normalized)
  const known = findAgentById(normalized.harnessId)
  const derived = deriveRuntimeSessionState(normalized, liveInfo)
  const ended = derived.lifecycle === 'ended'
  return {
    cliAgentId: normalized.id,
    harnessId: normalized.harnessId,
    agentName: normalized.config?.agentName || known?.name || normalized.harnessId,
    isCustom: normalized.harnessId === CUSTOM_AGENT,
    repoPath: normalized.repoPath,
    worktreePath: normalized.worktreePath,
    branch: normalized.branch,
    cwd: normalized.cwd,
    task: sanitizeNullableText(normalized.task),
    sessionName: normalized.sessionName,
    status: derived.status,
    lifecycle: derived.lifecycle,
    startupState: derived.startupState,
    activity: sanitizeNullableText(derived.activity),
    liveActivity: derived.liveActivity,
    live: derived.live,
    ended,
    resumable: resumableInfo.resumable,
    messageCount: normalized.messageCount,
    createdAt: normalized.createdAt,
    updatedAt: normalized.updatedAt,
    lastMessageAt: normalized.lastMessageAt,
    endedAt: normalized.endedAt,
    exitCode: normalized.exitCode,
    exitReason: normalized.exitReason,
    origin: cliAgentOriginOf(normalized),
    launchedByBotId: cliAgentLaunchedByBotIdOf(normalized),
    ...(normalized.config?.template
      ? {
          templateId: normalized.config.template.templateId,
          templateName: normalized.config.template.templateName,
          templateRevision: normalized.config.template.revision,
        }
      : {}),
  }
}

/** Build the 10 managed CLI agent tools in category `'cli-agents'`. */
export function createCliAgentBotTools(options: CreateCliAgentBotToolsOptions): BotTool[] {
  const { cliAgents, runtime } = options

  // -------------------------------------------------------------------------
  // Read-only tools (`readOnlySafe: true`, `mutating: false`)
  // -------------------------------------------------------------------------

  const listCliAgentTemplatesTool: BotTool = {
    name: 'list_cli_agent_templates',
    label: 'List CLI agent templates',
    category: 'cli-agents',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'List the CLI Agent Templates currently assigned to this bot for launching managed CLI agents',
    description:
      'List the CLI Agent Templates currently assigned to this bot (the only configurations you are allowed to launch with start_cli_agent). Returns each template’s immutable ID, name, guidance (about), harness, model, reasoning effort, availability, and safe capability counts (never prompt text, skill contents, MCP configs/secrets, or local paths).',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    summarize: (args) => toolSummary('list_cli_agent_templates', args),
    async handler(ctx: BotToolContext) {
      if (ctx.signal?.aborted) return abortedResult()
      let caller: CliAgentCaller
      try {
        caller = resolveCliAgentCallerFromToolContext(ctx)
      } catch (error) {
        return runtimeErrorResult(error)
      }
      try {
        const templates = await runtime.listAllowedTemplatesForCaller(caller)
        if (templates.length === 0) {
          return {
            text: 'No CLI Agent Templates are currently assigned to this bot. Ask the owner to create a template in Preferences › CLI Agent Templates and assign it in Edit bot (or enable "Assign to all bots").',
            details: { templates: [], count: 0 },
          }
        }
        const lines: string[] = [
          `Assigned CLI Agent Templates (${templates.length}):`,
          ...templates.map((t) => {
            const effortPart = t.reasoningEffort ? `, effort=${t.reasoningEffort}` : ''
            const caps: string[] = []
            if (t.hasSystemPromptAddition) caps.push('prompt')
            if (t.skillCount > 0) caps.push(`${t.skillCount} skill${t.skillCount === 1 ? '' : 's'}`)
            if (t.mcpServerCount > 0) caps.push(`${t.mcpServerCount} MCP`)
            const capPart = caps.length > 0 ? ` [${caps.join(', ')}]` : ''
            const availPart = t.harnessAvailable ? '' : ' (harness not installed)'
            const aboutPart = t.about ? ` — ${sanitizeText(t.about)}` : ''
            return `- ${t.name} (id: ${t.id}) | ${t.harnessName} (${t.harnessId}) | model=${sanitizeText(t.model)}${effortPart}${capPart}${availPart}${aboutPart}`
          }),
        ]
        const { text } = truncateText(lines.join('\n'))
        return {
          text,
          details: {
            templates: templates.map((t) => ({
              id: t.id,
              name: t.name,
              about: sanitizeText(t.about),
              harnessId: t.harnessId,
              harnessName: t.harnessName,
              harnessAvailable: t.harnessAvailable,
              model: sanitizeText(t.model),
              reasoningEffort: t.reasoningEffort,
              hasSystemPromptAddition: t.hasSystemPromptAddition,
              skillCount: t.skillCount,
              mcpServerCount: t.mcpServerCount,
            })),
            count: templates.length,
          },
        }
      } catch (error) {
        return runtimeErrorResult(error)
      }
    },
  }

  const listCliAgentsTool: BotTool = {
    name: 'list_cli_agents',
    label: 'List CLI agents',
    category: 'cli-agents',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'List managed CLI agent sessions (live or historical); use list_cli_agent_templates to discover launchable templates',
    description:
      'List managed CLI agent sessions in this profile with optional filters (repoPath, worktreePath, status, liveOnly, includeEnded, search) and pagination (limit/offset). To discover which CLI Agent Templates you are allowed to launch with start_cli_agent, call list_cli_agent_templates (raw harness IDs in availableAgents cannot be launched directly by bots).',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Optional repository path or alias to filter sessions.' },
        worktreePath: { type: 'string', description: 'Optional worktree or checkout path to filter sessions.' },
        status: { type: 'string', enum: ['idle', 'working'], description: 'Optional status filter (idle or working).' },
        liveOnly: { type: 'boolean', description: 'When true, return only currently live (non-ended) sessions.' },
        includeEnded: {
          type: 'boolean',
          description: 'Include ended historical sessions (default true unless liveOnly is true).',
        },
        search: { type: 'string', description: 'Case-insensitive substring search across title, task, branch, paths, and harness.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum rows to return (1–100, default 20).' },
        offset: { type: 'integer', minimum: 0, description: 'Number of matching rows to skip (default 0).' },
      },
      additionalProperties: false,
    },
    summarize: (args) => toolSummary('list_cli_agents', args),
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)

      let repoPathFilter = stringParam(params.repoPath)
      if (repoPathFilter) {
        const resolved = await runtime.resolveRepoTarget(repoPathFilter).catch(() => null)
        if (resolved) repoPathFilter = resolved.mainRepoPath
      }
      const worktreePathFilter = stringParam(params.worktreePath)
      const statusRaw = stringParam(params.status)
      if (statusRaw && statusRaw !== 'idle' && statusRaw !== 'working') {
        return errorResult(`Invalid status "${statusRaw}". Expected "idle" or "working".`)
      }
      const status = statusRaw as CliAgentStatus | undefined
      const liveOnlyParam = optionalBoolean(params.liveOnly)
      const includeEndedParam = optionalBoolean(params.includeEnded)
      const liveOnly = liveOnlyParam === true || includeEndedParam === false
      const search = stringParam(params.search)
      const limit = clampInt(params.limit, 20, 1, 100)
      const offset = clampInt(params.offset, 0, 0, 100_000)

      const [allMatching, installedList] = await Promise.all([
        cliAgents.cliAgentsApi.list({
          ...(repoPathFilter ? { repoPath: repoPathFilter } : {}),
          ...(worktreePathFilter ? { worktreePath: worktreePathFilter } : {}),
          ...(liveOnly ? { liveOnly: true } : {}),
          ...(search ? { query: search } : {}),
        }),
        runtime.listAvailableAgents(),
      ])

      const allSummaries = allMatching
        .map((rec) => summarizeRecord(rec, runtime))
        .filter((item) => (!status || item.status === status) && (!liveOnly || item.live === true))
      const total = allSummaries.length
      const summaries = allSummaries.slice(offset, offset + limit)
      const hasMore = offset + summaries.length < total
      const availableAgents = installedList
        .filter((a) => a.available)
        .map((a) => ({ id: a.id, name: a.name }))

      const lines: string[] = []
      if (summaries.length === 0) {
        lines.push('No matching CLI agent sessions found.')
      } else {
        lines.push(`CLI agent sessions (showing ${summaries.length} of ${total}${hasMore ? ', more available' : ''}):`)
        for (const item of summaries) {
          const title = (item.sessionName as string) || (item.task as string) || '(untitled)'
          const branchPart = item.branch ? ` on ${item.branch}` : ''
          const statePart = item.ended
            ? `ended${item.exitCode !== null ? ` (exit ${item.exitCode})` : ''}${item.resumable ? ', resumable' : ''}`
            : `${item.lifecycle}${item.live ? '' : ' (detached)'}`
          const originPart = item.origin ? ` [${item.origin}]` : ''
          lines.push(
            `- ${item.cliAgentId} | ${item.agentName} | ${statePart}${originPart} | ${title}${branchPart} | msgs: ${item.messageCount} | cwd: ${item.cwd}`,
          )
        }
      }
      lines.push(
        '',
        availableAgents.length > 0
          ? `Installed harnesses (informational only; use list_cli_agent_templates to discover templates assignable to start_cli_agent): ${availableAgents.map((a) => `${a.id} (${a.name})`).join(', ')}`
          : 'Installed harnesses: none detected. Call list_cli_agent_templates to view assigned CLI Agent Templates.',
      )

      const { text } = truncateText(lines.join('\n'))
      return {
        text,
        details: {
          agents: summaries,
          total,
          limit,
          offset,
          hasMore,
          availableAgents,
        },
      }
    },
  }

  const getCliAgentTool: BotTool = {
    name: 'get_cli_agent',
    label: 'Get CLI agent',
    category: 'cli-agents',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Inspect one managed CLI agent session’s metadata, frozen redacted launch config, status, and resumability',
    description:
      'Return full metadata, frozen secret-redacted launch configuration snapshot, live/lifecycle status, activity, exit details, transcript recording availability, and resumability for one CLI agent session.',
    parameters: {
      type: 'object',
      properties: {
        cliAgentId: { type: 'string', description: 'The CLI agent session ID (UUIDv7).' },
      },
      required: ['cliAgentId'],
      additionalProperties: false,
    },
    summarize: (args) => toolSummary('get_cli_agent', args),
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const cliAgentId = stringParam(params.cliAgentId)
      if (!cliAgentId) return errorResult('cliAgentId is required.')

      const rawRecord = await cliAgents.cliAgentsApi.get(cliAgentId)
      if (!rawRecord) return errorResult(`CLI agent session "${cliAgentId}" was not found.`, { cliAgentId })
      const record = normalizeCliAgentRecord(rawRecord)

      const liveInfo = runtime.getLiveInfo(record.id)
      const resumableInfo = runtime.isResumable(record)
      const syncInfo = cliAgents.getSyncStateInfo(record.id)
      const recordingEnabled = cliAgents.isRecordingEnabled()
      const known = findAgentById(record.harnessId)
      const agentName = record.config?.agentName || known?.name || record.harnessId
      const derived = deriveRuntimeSessionState(record, liveInfo)
      const ended = derived.lifecycle === 'ended'
      const lifecycle = derived.lifecycle
      const status = derived.status
      const live = derived.live
      const liveActivity = derived.liveActivity
      const startupState = derived.startupState
      const activity = derived.activity
      const sanitizedConfig = sanitizeLaunchConfigForTool(record.config)
      const origin = cliAgentOriginOf(record)
      const launchedByBotId = cliAgentLaunchedByBotIdOf(record)
      const liveQualifier = liveActivity
        ? ` (${liveActivity})`
        : startupState && startupState !== 'ready'
          ? ` (${startupState})`
          : ''

      const lines: string[] = [
        `CLI Agent ${record.id} (${agentName}, harness=${record.harnessId})`,
        `Lifecycle: ${lifecycle} | Live terminal: ${live ? 'yes' : 'no'}${liveQualifier}`,
        `Repository: ${record.repoPath}`,
        `Checkout (cwd): ${record.cwd}${record.worktreePath ? ' (linked worktree)' : ' (main checkout)'}`,
        ...(record.branch ? [`Branch: ${record.branch}`] : []),
        ...(record.sessionName ? [`Session name: ${record.sessionName}`] : []),
        ...(record.task ? [`Task: ${sanitizeText(record.task)}`] : []),
        ...(activity ? [`Activity: ${sanitizeText(activity)}`] : []),
        ...(origin ? [`Origin: ${origin}${launchedByBotId ? ` (botId: ${launchedByBotId})` : ''}`] : []),
        `Resumable: ${resumableInfo.resumable ? 'yes' : `no (${resumableInfo.reason ?? 'unavailable'})`}`,
        `Messages: ${record.messageCount} | Recording enabled: ${recordingEnabled ? 'yes' : 'no'}`,
        `Created: ${isoTime(record.createdAt) ?? record.createdAt} | Updated: ${isoTime(record.updatedAt) ?? record.updatedAt}`,
        ...(record.endedAt !== null
          ? [
              `Ended: ${isoTime(record.endedAt) ?? record.endedAt}${record.exitCode !== null ? ` | Exit code: ${record.exitCode}` : ''}${record.exitReason ? ` | Reason: ${record.exitReason}` : ''}`,
            ]
          : []),
      ]
      if (sanitizedConfig) {
        const tpl = sanitizedConfig.template as Record<string, unknown> | undefined
        lines.push(
          '',
          'Frozen launch config:',
          ...(tpl ? [`- template: ${String(tpl.templateName)} (id: ${String(tpl.templateId)}, rev ${String(tpl.revision)})`] : []),
          `- model: ${sanitizedConfig.model ?? '(agent default)'}`,
          ...(sanitizedConfig.reasoningEffort ? [`- reasoningEffort: ${String(sanitizedConfig.reasoningEffort)}`] : []),
          `- allowAllTools: ${sanitizedConfig.allowAllTools ? 'true' : 'false'}`,
          `- resumed: ${sanitizedConfig.resumed ? 'true' : 'false'}`,
          ...(sanitizedConfig.customCommand ? [`- customCommand: ${sanitizedConfig.customCommand}`] : []),
          ...(sanitizedConfig.launchCommand ? [`- launchCommand: ${sanitizedConfig.launchCommand}`] : []),
        )
      } else {
        lines.push('', 'Frozen launch config: not recorded.')
      }

      const { text } = truncateText(lines.join('\n'))
      return {
        text,
        repoPath: record.repoPath,
        details: {
          cliAgentId: record.id,
          harnessId: record.harnessId,
          agentName,
          isCustom: record.harnessId === CUSTOM_AGENT,
          repoPath: record.repoPath,
          worktreePath: record.worktreePath,
          cwd: record.cwd,
          branch: record.branch,
          task: sanitizeNullableText(record.task),
          sessionName: record.sessionName,
          harnessSessionId: record.harnessSessionId,
          status,
          lifecycle,
          startupState,
          pendingTurn: derived.pendingTurn,
          activity: sanitizeNullableText(activity),
          liveActivity,
          live,
          hasLiveTerminal: liveInfo.live,
          ended,
          exitCode: record.exitCode,
          exitReason: record.exitReason,
          resumable: resumableInfo.resumable,
          ...(resumableInfo.reason ? { resumableReason: resumableInfo.reason } : {}),
          recordingEnabled,
          transcriptAvailable: Boolean(syncInfo?.hasTranscript || record.messageCount > 0),
          transcriptSync: syncInfo,
          messageCount: record.messageCount,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          lastMessageAt: record.lastMessageAt,
          endedAt: record.endedAt,
          origin,
          launchedByBotId,
          config: sanitizedConfig,
        },
      }
    },
  }

  const readCliAgentMessagesTool: BotTool = {
    name: 'read_cli_agent_messages',
    label: 'Read CLI agent messages',
    category: 'cli-agents',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Read paginated recorded conversation messages from a managed CLI agent session',
    description:
      'Read structured recorded conversation messages (user, assistant, thinking, tool_call, tool_result, and turn_completed markers) for a CLI agent session with pagination (afterId, beforeId, order, limit) and optional kinds/roles filters. Never returns raw terminal ANSI output or secrets.',
    parameters: {
      type: 'object',
      properties: {
        cliAgentId: { type: 'string', description: 'The CLI agent session ID.' },
        afterId: { type: 'integer', description: 'Return messages with id strictly greater than afterId.' },
        beforeId: { type: 'integer', description: 'Return older messages with id strictly less than beforeId.' },
        order: { type: 'string', enum: ['asc', 'desc'], description: 'Sort order (default asc).' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum messages to return (1–200, default 50).' },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: ['text', 'thinking', 'tool_call', 'tool_result', 'turn_completed'] },
          description: 'Optional filter for message kinds.',
        },
        roles: {
          type: 'array',
          items: { type: 'string', enum: ['user', 'assistant', 'tool'] },
          description: 'Optional filter for message roles.',
        },
      },
      required: ['cliAgentId'],
      additionalProperties: false,
    },
    summarize: (args) => toolSummary('read_cli_agent_messages', args),
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const cliAgentId = stringParam(params.cliAgentId)
      if (!cliAgentId) return errorResult('cliAgentId is required.')

      const record = await cliAgents.cliAgentsApi.get(cliAgentId)
      if (!record) return errorResult(`CLI agent session "${cliAgentId}" was not found.`, { cliAgentId })

      const afterId = typeof params.afterId === 'number' && Number.isFinite(params.afterId) ? Math.floor(params.afterId) : undefined
      const beforeId = typeof params.beforeId === 'number' && Number.isFinite(params.beforeId) ? Math.floor(params.beforeId) : undefined
      const orderRaw = stringParam(params.order)
      if (orderRaw && orderRaw !== 'asc' && orderRaw !== 'desc') {
        return errorResult(`Invalid order "${orderRaw}". Expected "asc" or "desc".`)
      }
      const order = (orderRaw as 'asc' | 'desc' | undefined) ?? 'asc'
      const limit = clampInt(params.limit, 50, 1, 200)

      let kindsFilter: Set<string> | null = null
      if (params.kinds !== undefined) {
        if (!Array.isArray(params.kinds)) return errorResult('kinds must be an array of message kinds.')
        kindsFilter = new Set<string>()
        for (const entry of params.kinds) {
          if (typeof entry !== 'string' || !VALID_MESSAGE_KINDS.has(entry)) {
            return errorResult(`Invalid kind "${String(entry)}". Expected one of: ${[...VALID_MESSAGE_KINDS].join(', ')}.`)
          }
          kindsFilter.add(entry)
        }
      }

      let rolesFilter: Set<CliAgentMessageRole> | null = null
      if (params.roles !== undefined) {
        if (!Array.isArray(params.roles)) return errorResult('roles must be an array of roles.')
        rolesFilter = new Set<CliAgentMessageRole>()
        for (const entry of params.roles) {
          if (typeof entry !== 'string' || !VALID_MESSAGE_ROLES.has(entry)) {
            return errorResult(`Invalid role "${String(entry)}". Expected one of: user, assistant, tool.`)
          }
          rolesFilter.add(entry as CliAgentMessageRole)
        }
      }

      await cliAgents.syncAgentTranscript(cliAgentId, { isFinal: record.endedAt !== null }).catch(() => undefined)
      const recordingEnabled = cliAgents.isRecordingEnabled()
      const page = await cliAgents.cliAgentsApi.messages(cliAgentId, {
        ...(afterId !== undefined ? { afterId } : {}),
        ...(beforeId !== undefined ? { beforeId } : {}),
        order,
        limit,
      })

      const filteredMessages = page.messages.filter((msg) => {
        if (kindsFilter && !kindsFilter.has(msg.kind as CliAgentMessageKind)) return false
        if (rolesFilter && !rolesFilter.has(msg.role)) return false
        return true
      })

      const includeTurns = !kindsFilter || kindsFilter.has('turn_completed')
      const turnCompletions = includeTurns ? (page.turnCompletions ?? []) : []

      const sanitizedMessages = filteredMessages.map(sanitizeMessageForTool)
      const sanitizedTurns = turnCompletions.map((tc) => ({
        eventSeq: tc.eventSeq,
        turnId: tc.turnId,
        status: tc.status,
        error: tc.error ? sanitizeText(tc.error) : null,
        at: tc.at,
      }))

      if (filteredMessages.length === 0 && turnCompletions.length === 0) {
        const notice = !recordingEnabled && record.messageCount === 0
          ? `No recorded messages for CLI agent ${cliAgentId}: conversation recording is currently disabled in Preferences.`
          : `No recorded messages matched for CLI agent ${cliAgentId}.`
        return {
          text: notice,
          repoPath: record.repoPath,
          details: {
            cliAgentId,
            messages: [],
            turnCompletions: [],
            hasMore: page.hasMore,
            nextAfterId: page.nextAfterId,
            nextBeforeId: page.nextBeforeId ?? null,
            recordingEnabled,
            recordingDisabled: !recordingEnabled && record.messageCount === 0,
          },
        }
      }

      const lines: string[] = [
        `Recorded messages for ${cliAgentId} (${filteredMessages.length} returned${page.hasMore ? ', more available' : ''}):`,
        ...filteredMessages.map(formatMessageLine),
      ]
      if (turnCompletions.length > 0) {
        lines.push('', 'Turn completions:', ...turnCompletions.map(formatTurnCompletionLine))
      }

      const { text } = truncateText(lines.join('\n'))
      return {
        text,
        repoPath: record.repoPath,
        details: {
          cliAgentId,
          messages: sanitizedMessages,
          turnCompletions: sanitizedTurns,
          hasMore: page.hasMore,
          nextAfterId: page.nextAfterId,
          nextBeforeId: page.nextBeforeId ?? null,
          recordingEnabled,
        },
      }
    },
  }

  const waitCliAgentTool: BotTool = {
    name: 'wait_cli_agent',
    label: 'Wait for CLI agent',
    category: 'cli-agents',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet:
      'Bounded long-poll (default 30s, max 600s / 10 minutes) for a CLI agent; prefer watch_cli_agent for longer-running sessions instead of polling in a loop',
    description:
      'Bounded long-poll (default 30s, max 600s / 10 minutes) that blocks the current turn waiting for a CLI agent session to finish any pending initial or follow-up task and become idle/ended (default, ignoring boot-time SessionStart/ready while a task is pending and resolving promptly on failure, exit, or recorded transcript turn completion) or to wake on any startup/status/activity transition (until: "status_change"). Pass a timeout up to 600s (10 minutes) for tasks expected to finish within that window; for longer-running CLI agent sessions or routines, use watch_cli_agent instead of calling wait_cli_agent repeatedly in a loop so your turn ends immediately and you are woken automatically on completion/transition. Returns current status, lifecycle, startupState, pendingTurn, activity, recent message excerpts, recent turn completion statuses, and timedOut/changed flags.',
    parameters: {
      type: 'object',
      properties: {
        cliAgentId: { type: 'string', description: 'The CLI agent session ID.' },
        timeoutSeconds: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_WAIT_TIMEOUT_SECONDS,
          description: `Maximum wait duration in seconds (1–${MAX_WAIT_TIMEOUT_SECONDS}, default ${DEFAULT_WAIT_TIMEOUT_SECONDS}).`,
        },
        until: {
          type: 'string',
          enum: ['idle_or_ended', 'status_change'],
          description: 'Wait condition: "idle_or_ended" (default) or "status_change".',
        },
      },
      required: ['cliAgentId'],
      additionalProperties: false,
    },
    summarize: (args) => toolSummary('wait_cli_agent', args),
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const cliAgentId = stringParam(params.cliAgentId)
      if (!cliAgentId) return errorResult('cliAgentId is required.')

      const untilRaw = stringParam(params.until)
      if (untilRaw && untilRaw !== 'idle_or_ended' && untilRaw !== 'status_change') {
        return errorResult(`Invalid until condition "${untilRaw}". Expected "idle_or_ended" or "status_change".`)
      }
      const timeoutSeconds = clampInt(
        params.timeoutSeconds,
        DEFAULT_WAIT_TIMEOUT_SECONDS,
        1,
        MAX_WAIT_TIMEOUT_SECONDS,
      )

      try {
        const result = await runtime.waitSession(cliAgentId, {
          timeoutSeconds,
          until: (untilRaw as 'idle_or_ended' | 'status_change' | undefined) ?? 'idle_or_ended',
          signal: ctx.signal,
        })
        const recordingEnabled = cliAgents.isRecordingEnabled()
        const sanitizedRecent = result.recentMessages.map(sanitizeMessageForTool)
        const sanitizedTurns = result.recentTurnCompletions.map((tc) => ({
          eventSeq: tc.eventSeq,
          turnId: tc.turnId,
          status: tc.status,
          error: tc.error ? sanitizeText(tc.error) : null,
          at: tc.at,
        }))
        const liveQualifier = result.liveActivity
          ? ` (${result.liveActivity})`
          : result.startupState && result.startupState !== 'ready'
            ? ` (${result.startupState})`
            : ''
        const lines: string[] = [
          `CLI agent ${result.cliAgentId}: ${result.lifecycle}${liveQualifier} | timedOut=${result.timedOut ? 'true' : 'false'} | changed=${result.changed ? 'true' : 'false'}`,
          ...(result.activity ? [`Activity: ${sanitizeText(result.activity)}`] : []),
          ...(result.exitCode !== null || result.exitReason
            ? [`Exit: code=${result.exitCode ?? 'unknown'}${result.exitReason ? ` reason=${result.exitReason}` : ''}`]
            : []),
          `Pending turn: ${result.pendingTurn ? 'yes' : 'no'} | Messages recorded: ${result.messageCount} | Resumable: ${result.resumable ? 'yes' : 'no'}`,
        ]
        if (!recordingEnabled && result.messageCount === 0) {
          lines.push('Note: conversation recording is currently disabled in Preferences.')
        }
        if (result.recentMessages.length > 0) {
          lines.push('', 'Recent messages:', ...result.recentMessages.map(formatMessageLine))
        }
        if (result.recentTurnCompletions.length > 0) {
          lines.push('', 'Recent turn completions:', ...result.recentTurnCompletions.map(formatTurnCompletionLine))
        }
        const { text } = truncateText(lines.join('\n'))
        return {
          text,
          details: {
            ...result,
            activity: sanitizeNullableText(result.activity),
            recentMessages: sanitizedRecent,
            recentTurnCompletions: sanitizedTurns,
            recordingEnabled,
            ...(!recordingEnabled && result.messageCount === 0 ? { recordingDisabled: true } : {}),
          },
        }
      } catch (error) {
        return runtimeErrorResult(error)
      }
    },
  }

  // -------------------------------------------------------------------------
  // Mutating tools (`readOnlySafe: false`, `mutating: true`, audited)
  // -------------------------------------------------------------------------

  const startCliAgentTool: BotTool = {
    name: 'start_cli_agent',
    label: 'Start CLI agent',
    category: 'cli-agents',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet:
      'Start a managed CLI agent from an assigned CLI Agent Template in a new worktree (default) or existing checkout (optional sessionName)',
    description:
      'Launch a managed CLI coding agent from one of your assigned CLI Agent Templates (discoverable via list_cli_agent_templates; pass the template ID or unique name in `template`). Raw harness IDs, custom commands, and per-call model/effort/prompt/skill/MCP/allowAllTools overrides are not allowed for bots. Waits for shell readiness and writes the launch command before returning. Pass optional sessionName for a clear single-line display name (otherwise derived from task). Defaults to creating a new worktree off the repository’s effective default branch (or baseBranch/baseCommit with optional newBranch); pass worktreePath to run in an existing checkout without switching its branch.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Repository path or alias.' },
        template: {
          type: 'string',
          description: 'Assigned CLI Agent Template ID (preferred) or unique name from list_cli_agent_templates.',
        },
        task: {
          type: 'string',
          description: 'Initial task/prompt. Required and non-empty for bot callers; only owner interactive launches may omit it.',
        },
        prompt: { type: 'string', description: 'Alias for task; also required and non-empty for bot callers.' },
        sessionName: {
          type: 'string',
          maxLength: MAX_SESSION_NAME_LENGTH,
          description: `Optional single-line display name for the session (max ${MAX_SESSION_NAME_LENGTH} characters; blank/omitted falls back to a task-derived name).`,
        },
        worktreePath: {
          type: 'string',
          description: 'Optional existing checkout path (main checkout or linked worktree). Omit to create a new worktree.',
        },
        cwd: { type: 'string', description: 'Alias for worktreePath.' },
        baseBranch: {
          type: 'string',
          description: 'Base local branch/ref for new-worktree mode (defaults to effective default branch).',
        },
        newBranch: {
          type: 'string',
          description: 'New branch name for new-worktree mode (auto-generated when omitted).',
        },
        baseCommit: {
          type: 'string',
          description: 'Optional base commit SHA for new-worktree mode.',
        },
      },
      required: ['repoPath', 'template'],
      additionalProperties: false,
    },
    summarize: (args) => toolSummary('start_cli_agent', args),
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)

      let caller: CliAgentCaller
      try {
        caller = resolveCliAgentCallerFromToolContext(ctx)
      } catch (error) {
        return runtimeErrorResult(error)
      }

      if (caller.kind === 'bot') {
        for (const key of Object.keys(params)) {
          if (!ALLOWED_BOT_START_PARAM_KEYS.has(key) && params[key] !== undefined) {
            return errorResult(
              `Parameter "${key}" is not allowed on start_cli_agent for bots. Choose an assigned CLI Agent Template via "template" (call list_cli_agent_templates to see your assigned templates).`,
              { code: 'invalid_input', parameter: key },
            )
          }
        }
      } else if ('model' in params || 'allowAllTools' in params) {
        return errorResult(
          'Per-call model and allowAllTools overrides are not supported; CLI agents inherit user Preferences automatically.',
          { code: 'invalid_input' },
        )
      }

      const repoPath = stringParam(params.repoPath)
      const template = stringParam(params.template)
      const agent = caller.kind === 'owner' ? stringParam(params.agent) : undefined
      if (!repoPath) return errorResult('repoPath is required.', { code: 'invalid_input' })
      if (caller.kind === 'bot' && !template) {
        return errorResult(
          'template is required. Call list_cli_agent_templates to see the CLI Agent Templates assigned to this bot.',
          { code: 'invalid_input' },
          repoPath,
        )
      }
      if (caller.kind === 'owner' && !template && !agent) {
        return errorResult('template or agent is required.', { code: 'invalid_input' }, repoPath)
      }

      if (params.sessionName !== undefined && params.sessionName !== null && typeof params.sessionName !== 'string') {
        return errorResult('sessionName must be a string.', { code: 'invalid_input' }, repoPath)
      }
      const validatedSessionName = validateSessionName(typeof params.sessionName === 'string' ? params.sessionName : undefined)
      if (validatedSessionName.error) {
        return errorResult(
          validatedSessionName.error,
          { code: 'invalid_input', maxLength: MAX_SESSION_NAME_LENGTH },
          repoPath,
        )
      }

      const command = caller.kind === 'owner' ? stringParam(params.command) : undefined
      const task =
        typeof params.task === 'string' && params.task.trim()
          ? params.task
          : typeof params.prompt === 'string' && params.prompt.trim()
            ? params.prompt
            : typeof params.task === 'string'
              ? params.task
              : typeof params.prompt === 'string'
                ? params.prompt
                : undefined
      const sessionName = validatedSessionName.value
      const worktreePath = stringParam(params.worktreePath) ?? stringParam(params.cwd)
      const baseBranch = stringParam(params.baseBranch)
      const newBranch = stringParam(params.newBranch)
      const baseCommit = stringParam(params.baseCommit)

      try {
        const result = await runtime.startSession(
          {
            repoPath,
            ...(template ? { template } : {}),
            ...(agent ? { agent } : {}),
            ...(command ? { command } : {}),
            ...(task !== undefined ? { task } : {}),
            ...(sessionName ? { sessionName } : {}),
            ...(worktreePath ? { worktreePath } : {}),
            ...(baseBranch ? { baseBranch } : {}),
            ...(newBranch ? { newBranch } : {}),
            ...(baseCommit ? { baseCommit } : {}),
          },
          caller,
        )

        const sanitizedConfig = sanitizeLaunchConfigForTool(result.config)
        const tpl = result.config?.template ?? null
        if (typeof task === 'string' && task.trim()) {
          emitOutgoingCliAgentMessage(ctx, caller, {
            text: task,
            cliAgentId: result.cliAgentId,
            sessionName: result.sessionName,
            harnessId: result.harnessId,
            harnessName: result.agentName,
            templateName: tpl?.templateName ?? null,
            branch: result.branch,
            repoPath: result.repoPath,
            worktreePath: result.worktreePath,
            deliveryKind: 'started',
            toolName: 'start_cli_agent',
          })
        }
        const lines: string[] = [
          `Started ${result.agentName} (${result.harnessId})`,
          ...(tpl ? [`Template: ${tpl.templateName} (id: ${tpl.templateId}, rev ${tpl.revision})`] : []),
          `cliAgentId: ${result.cliAgentId}`,
          `terminalId: ${result.terminalId}`,
          `Repository: ${result.repoPath}`,
          `Checkout (cwd): ${result.cwd}${result.worktreePath ? ' (new/linked worktree)' : ' (main checkout)'}`,
          ...(result.branch ? [`Branch: ${result.branch}`] : []),
          ...(result.sessionName ? [`Session name: ${result.sessionName}`] : []),
          `Status: ${result.status}`,
          ...(sanitizedConfig?.launchCommand ? [`Launch command: ${sanitizedConfig.launchCommand}`] : []),
        ]

        return {
          text: lines.join('\n'),
          repoPath: result.repoPath,
          activityDetail: `${result.agentName}${tpl ? ` [${tpl.templateName}]` : ''} in ${result.cwd}${result.branch ? ` (${result.branch})` : ''}`,
          details: {
            cliAgentId: result.cliAgentId,
            terminalId: result.terminalId,
            harnessId: result.harnessId,
            agentName: result.agentName,
            ...(tpl
              ? {
                  templateId: tpl.templateId,
                  templateName: tpl.templateName,
                  templateRevision: tpl.revision,
                }
              : {}),
            repoPath: result.repoPath,
            worktreePath: result.worktreePath,
            cwd: result.cwd,
            branch: result.branch,
            sessionName: result.sessionName,
            task: sanitizeNullableText(result.task),
            status: result.status,
            startupState: result.startupState ?? null,
            origin: result.origin,
            launchedByBotId: result.launchedByBotId,
            config: sanitizedConfig,
          },
        }
      } catch (error) {
        return runtimeErrorResult(error, repoPath)
      }
    },
  }

  // Bot sessions require an actual initial task. Keep the base schema
  // owner-compatible for interactive desktop/workflow callers, while exposing
  // the stricter contract through both bot tool sessions and the CLI MCP bridge.
  startCliAgentTool.botParameters = {
    ...startCliAgentTool.parameters,
    properties: {
      ...(startCliAgentTool.parameters.properties as Record<string, unknown>),
      task: {
        type: 'string',
        description: 'Initial task/prompt; a blank value is allowed only when prompt is non-blank.',
      },
      prompt: {
        type: 'string',
        description: 'Alias for task; required and non-blank when task is blank or omitted.',
      },
    },
    anyOf: [
      {
        required: ['task'],
        properties: { task: { type: 'string', minLength: 1, pattern: '\\S' } },
      },
      {
        required: ['prompt'],
        properties: { prompt: { type: 'string', minLength: 1, pattern: '\\S' } },
      },
    ],
  }

  const sendCliAgentMessageTool: BotTool = {
    name: 'send_cli_agent_message',
    label: 'Send message to CLI agent',
    category: 'cli-agents',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Send a follow-up prompt to a live idle/ready managed CLI agent session',
    description:
      'Send a follow-up prompt safely to a live interactive CLI agent session once it is ready/idle after startup and any pending task has settled. Rejects with structured status/startup/resumable details if the session is still starting or awaiting first readiness, actively working/settling a pending task, waiting on interactive approval, or ended (use watch_cli_agent for long waits, wait_cli_agent for short waits, or resume_cli_agent if ended).',
    parameters: {
      type: 'object',
      properties: {
        cliAgentId: { type: 'string', description: 'The live CLI agent session ID.' },
        text: { type: 'string', description: 'Non-empty follow-up prompt to submit to the agent.' },
      },
      required: ['cliAgentId', 'text'],
      additionalProperties: false,
    },
    summarize: (args) => toolSummary('send_cli_agent_message', args),
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const cliAgentId = stringParam(params.cliAgentId)
      const text = typeof params.text === 'string' ? params.text : ''
      if (!cliAgentId) return errorResult('cliAgentId is required.', { code: 'invalid_input' })
      if (!text.trim()) return errorResult('text must be a non-empty string.', { code: 'invalid_input' })

      let caller: CliAgentCaller
      try {
        caller = resolveCliAgentCallerFromToolContext(ctx)
      } catch (error) {
        return runtimeErrorResult(error)
      }

      const existing = await cliAgents.cliAgentsApi.get(cliAgentId)
      try {
        const result = await runtime.sendMessage(cliAgentId, text, caller)
        const targetRecord = (await cliAgents.cliAgentsApi.get(cliAgentId)) ?? existing
        emitOutgoingCliAgentMessage(ctx, caller, {
          text,
          cliAgentId: result.cliAgentId,
          sessionName: targetRecord?.sessionName ?? null,
          harnessId: targetRecord?.harnessId ?? null,
          harnessName: targetRecord?.config?.agentName ?? null,
          templateName: targetRecord?.config?.template?.templateName ?? null,
          branch: targetRecord?.branch ?? null,
          repoPath: targetRecord?.repoPath ?? null,
          worktreePath: targetRecord?.worktreePath ?? null,
          deliveryKind: 'sent',
          toolName: 'send_cli_agent_message',
        })
        return {
          text: `Sent follow-up prompt to CLI agent ${result.cliAgentId} (status: ${result.status}${result.activity ? `, activity: ${sanitizeText(result.activity)}` : ''}). Use watch_cli_agent to be woken automatically when it finishes (or wait_cli_agent for a short wait) and read_cli_agent_messages to inspect output.`,
          repoPath: existing?.repoPath ?? null,
          activityDetail: `Prompted ${cliAgentId}: ${sanitizeText(text.replace(/\s+/g, ' ').trim()).slice(0, 100)}`,
          details: {
            ...result,
            activity: sanitizeNullableText(result.activity),
          },
        }
      } catch (error) {
        return runtimeErrorResult(error, existing?.repoPath ?? null)
      }
    },
  }

  const resumeCliAgentTool: BotTool = {
    name: 'resume_cli_agent',
    label: 'Resume CLI agent',
    category: 'cli-agents',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Resume a paused or ended CLI agent session (optionally sending an initial follow-up message)',
    description:
      'Resume an ended/paused CLI agent session that has a recorded harnessSessionId and existing checkout folder. Reopens the existing session record and continues its event stream and transcript timeline in a new terminal.',
    parameters: {
      type: 'object',
      properties: {
        cliAgentId: { type: 'string', description: 'The ended/paused CLI agent session ID to resume.' },
        message: { type: 'string', description: 'Optional follow-up prompt to submit once the resumed session is ready.' },
      },
      required: ['cliAgentId'],
      additionalProperties: false,
    },
    summarize: (args) => toolSummary('resume_cli_agent', args),
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const cliAgentId = stringParam(params.cliAgentId)
      if (!cliAgentId) return errorResult('cliAgentId is required.', { code: 'invalid_input' })
      const message = typeof params.message === 'string' && params.message.trim() ? params.message : undefined

      let caller: CliAgentCaller
      try {
        caller = resolveCliAgentCallerFromToolContext(ctx)
      } catch (error) {
        return runtimeErrorResult(error)
      }

      const existing = await cliAgents.cliAgentsApi.get(cliAgentId)
      try {
        const result = await runtime.resumeSession(
          {
            cliAgentId,
            ...(message ? { message } : {}),
          },
          caller,
        )
        const sanitizedConfig = sanitizeLaunchConfigForTool(result.config)
        if (message && result.messageSent === true) {
          emitOutgoingCliAgentMessage(ctx, caller, {
            text: message,
            cliAgentId: result.cliAgentId,
            sessionName: result.sessionName ?? existing?.sessionName ?? null,
            harnessId: result.harnessId,
            harnessName: result.agentName,
            templateName: result.config?.template?.templateName ?? existing?.config?.template?.templateName ?? null,
            branch: result.branch,
            repoPath: result.repoPath,
            worktreePath: result.worktreePath,
            deliveryKind: 'resumed',
            toolName: 'resume_cli_agent',
          })
        }
        const lines: string[] = [
          `Resumed ${result.agentName} (${result.harnessId})`,
          `cliAgentId: ${result.cliAgentId}`,
          `terminalId: ${result.terminalId}`,
          `Checkout (cwd): ${result.cwd}`,
          ...(result.branch ? [`Branch: ${result.branch}`] : []),
          ...(result.sessionName ? [`Session name: ${result.sessionName}`] : []),
          `Status: ${result.status}`,
          ...(message ? [`Initial message sent: ${result.messageSent ? 'yes' : 'no'}`] : []),
        ]
        return {
          text: lines.join('\n'),
          repoPath: result.repoPath,
          activityDetail: `Resumed ${result.agentName} (${result.cliAgentId})`,
          details: {
            cliAgentId: result.cliAgentId,
            previousCliAgentId: result.previousCliAgentId ?? cliAgentId,
            terminalId: result.terminalId,
            harnessId: result.harnessId,
            agentName: result.agentName,
            repoPath: result.repoPath,
            worktreePath: result.worktreePath,
            cwd: result.cwd,
            branch: result.branch,
            sessionName: result.sessionName,
            harnessSessionId: result.harnessSessionId,
            status: result.status,
            startupState: result.startupState ?? null,
            resumed: true,
            messageSent: Boolean(result.messageSent),
            origin: result.origin,
            launchedByBotId: result.launchedByBotId,
            config: sanitizedConfig,
          },
        }
      } catch (error) {
        return runtimeErrorResult(error, existing?.repoPath ?? null)
      }
    },
  }

  const stopCliAgentTool: BotTool = {
    name: 'stop_cli_agent',
    label: 'Stop CLI agent',
    category: 'cli-agents',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet:
      'Stop a managed CLI agent (stop-only by default to preserve worktree for inspection/resume; pass removeWorktree: true to clean up completed worktree/branch safely)',
    description:
      'Terminate a live CLI agent terminal cleanly (idempotent if already ended) while preserving its conversation history as an ended record. By default (removeWorktree omitted/false), stops only the agent to free concurrency slots while preserving its worktree, branch, and resumability for follow-up or inspection. After coding work is merged or no longer needed, pass removeWorktree: true to stop the session and remove its own managed linked worktree and local branch (deleteBranch defaults to true when removeWorktree is true; set deleteBranch: false only when you need to keep the local branch). Cleanup preflights safety guards BEFORE stopping — refusing dirty/untracked/conflicted/locked worktrees, unmerged/unpushed branches (when deleteBranch is true), or other running agents/chats in the same worktree without stopping the target agent. Main checkouts, existing checkouts started via worktreePath, and unregistered paths are never removed. Never pass force: true unless explicitly authorized to discard uncommitted changes or unmerged commits. Remote branches are never deleted by stop_cli_agent; use remove_cli_worktree with explicit deleteRemoteBranches if remote deletion is needed.',
    parameters: {
      type: 'object',
      properties: {
        cliAgentId: { type: 'string', description: 'The CLI agent session ID to stop.' },
        removeWorktree: {
          type: 'boolean',
          description:
            'When true, preflight safety guards and remove the session’s own managed linked worktree after stopping (default false; never removes main checkouts, existing checkouts used via worktreePath, or unregistered paths).',
        },
        deleteBranch: {
          type: 'boolean',
          description:
            'When removeWorktree is true, delete the local branch checked out in that worktree (default true when removeWorktree is true; set false to keep the local branch). Rejected if true without removeWorktree: true.',
        },
        force: {
          type: 'boolean',
          description:
            'When removeWorktree is true, override dirty/untracked, unmerged/unpushed, locked, and other-running-agent guards (default false; never implicitly defaulted and never overrides main-checkout/existing-checkout/unregistered protection). Never pass force: true unless explicitly authorized to discard uncommitted changes or unmerged commits.',
        },
      },
      required: ['cliAgentId'],
      additionalProperties: false,
    },
    summarize: (args) => toolSummary('stop_cli_agent', args),
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const cliAgentId = stringParam(params.cliAgentId)
      if (!cliAgentId) return errorResult('cliAgentId is required.', { code: 'invalid_input' })

      if ('deleteRemoteBranches' in params) {
        return errorResult(
          'Remote branch deletion is not supported by stop_cli_agent; use remove_cli_worktree with explicit deleteRemoteBranches instead.',
          { code: 'invalid_input' },
        )
      }
      if (params.removeWorktree !== undefined && typeof params.removeWorktree !== 'boolean') {
        return errorResult('removeWorktree must be a boolean.', { code: 'invalid_input' })
      }
      if (params.deleteBranch !== undefined && typeof params.deleteBranch !== 'boolean') {
        return errorResult('deleteBranch must be a boolean.', { code: 'invalid_input' })
      }
      if (params.force !== undefined && typeof params.force !== 'boolean') {
        return errorResult('force must be a boolean.', { code: 'invalid_input' })
      }

      const removeWorktree = params.removeWorktree === true
      if (!removeWorktree && params.deleteBranch === true) {
        return errorResult('deleteBranch: true requires removeWorktree: true.', { code: 'invalid_input' })
      }
      if (!removeWorktree && params.force === true) {
        return errorResult('force: true requires removeWorktree: true.', { code: 'invalid_input' })
      }

      let caller: CliAgentCaller
      try {
        caller = resolveCliAgentCallerFromToolContext(ctx)
      } catch (error) {
        return runtimeErrorResult(error)
      }

      const existing = await cliAgents.cliAgentsApi.get(cliAgentId)
      try {
        const result = await runtime.stopSession(
          cliAgentId,
          {
            reason: 'stopped',
            ...(removeWorktree ? { removeWorktree: true } : {}),
            ...(params.deleteBranch !== undefined ? { deleteBranch: params.deleteBranch } : {}),
            ...(params.force !== undefined ? { force: params.force } : {}),
          },
          caller,
        )

        // 1. Preflight guard refusal (agent was NOT stopped).
        if (result.refused && result.guard) {
          const reasonList = result.guard.reasons.map((r) => `- ${r}`).join('\n')
          const heading = result.alreadyEnded
            ? `CLI agent ${result.cliAgentId} was already ended, and worktree cleanup was refused without force: true:`
            : `Refused to stop CLI agent ${result.cliAgentId} with worktree cleanup without force: true (agent left running; no files or branches changed):`
          const targetLine = result.worktreePath
            ? `Worktree: ${result.worktreePath}${result.branchName ? ` (branch: ${result.branchName})` : ''}`
            : ''
          const lines = [
            heading,
            ...(targetLine ? [targetLine] : []),
            reasonList,
            'Resolve the issues above, stop without removeWorktree to preserve the worktree, or re-run with force: true only if explicitly authorized to discard uncommitted changes or unmerged commits.',
          ]
          return errorResult(
            lines.join('\n'),
            {
              code: 'guard_refused',
              ...result,
            },
            existing?.repoPath ?? null,
          )
        }

        // 2. Post-stop cleanup partial failure (agent stopped, cleanup failed — never claim full success).
        if (result.partialFailure) {
          const sanitizedError = result.cleanupError ? sanitizeText(result.cleanupError) : 'Worktree cleanup failed.'
          const sanitizedFailures = (result.partialFailures ?? []).map((pf) => ({
            ...pf,
            error: sanitizeText(pf.error),
          }))
          const lines: string[] = [
            `${
              result.alreadyEnded
                ? `CLI agent ${result.cliAgentId} was already ended`
                : `Stopped CLI agent ${result.cliAgentId}`
            }, but post-stop worktree cleanup failed: ${sanitizedError}`,
            `Stopped: ${result.stopped ? 'true' : 'false'}${result.alreadyEnded ? ' (already ended)' : ''}`,
            `Worktree removed: ${result.worktreeRemoved ? 'yes' : 'no'}${result.worktreePath ? ` (${result.worktreePath})` : ''}`,
            ...(result.branchName
              ? [`Local branch (${result.branchName}): ${result.branchDeleted ? 'deleted' : 'retained'}`]
              : []),
            `Resumable: ${result.resumable ? 'yes' : 'no'}`,
          ]
          if (sanitizedFailures.length > 0) {
            lines.push(
              '',
              'Cleanup errors:',
              ...sanitizedFailures.map((pf) => `- ${pf.step} (${pf.target}): ${pf.error}`),
            )
          }
          return errorResult(
            lines.join('\n'),
            {
              code: 'cleanup_failed',
              ...result,
              cleanupError: sanitizedError,
              partialFailures: sanitizedFailures,
            },
            existing?.repoPath ?? null,
          )
        }

        // 3. Cleanup skipped (no managed linked worktree — main checkout, existing checkout, or unregistered path).
        if (result.cleanupSkippedReason) {
          const stopLine = result.alreadyEnded
            ? `CLI agent ${result.cliAgentId} was already ended (resumable: ${result.resumable ? 'yes' : 'no'}).`
            : `Stopped CLI agent ${result.cliAgentId} (resumable: ${result.resumable ? 'yes' : 'no'}).`
          const skipLine = `Worktree cleanup skipped (${result.cleanupSkippedReason}): ${result.cleanupSkippedMessage ?? 'No session-managed linked worktree to remove.'}`
          return {
            text: `${stopLine}\n${skipLine}`,
            repoPath: existing?.repoPath ?? null,
            activityDetail: `${result.alreadyEnded ? `${cliAgentId} (already ended)` : `Stopped ${cliAgentId}`}; cleanup skipped (${result.cleanupSkippedReason})`,
            details: { ...result },
          }
        }

        // 4. Full stop + cleanup success.
        if (result.cleanupRequested && result.worktreeRemoved) {
          const lines: string[] = [
            `${
              result.alreadyEnded
                ? `CLI agent ${result.cliAgentId} was already ended`
                : `Stopped CLI agent ${result.cliAgentId}`
            } and removed its managed worktree (${result.worktreePath}).`,
            ...(result.branchName
              ? [
                  result.branchDeleted
                    ? `Deleted local branch: ${result.branchName} (remote branches untouched).`
                    : `Kept local branch: ${result.branchName}.`,
                ]
              : []),
            ...(result.closedCliAgentIds && result.closedCliAgentIds.length > 0
              ? [`Closed other live CLI agents in worktree: ${result.closedCliAgentIds.join(', ')}`]
              : []),
            ...(result.stoppedAgentChats && result.stoppedAgentChats > 0
              ? [`Stopped/relocated built-in agent chats: ${result.stoppedAgentChats}`]
              : []),
            ...(result.dismissedSavedSessions && result.dismissedSavedSessions > 0
              ? [`Dismissed paused sessions: ${result.dismissedSavedSessions}`]
              : []),
            ...(result.clearedPinnedWorktree ? ['Cleared pinned worktree metadata.'] : []),
            `Conversation history preserved as ended record (resumable: ${result.resumable ? 'yes' : 'no'}).`,
          ]
          return {
            text: lines.join('\n'),
            repoPath: existing?.repoPath ?? null,
            activityDetail: `${result.alreadyEnded ? `${cliAgentId} (already ended)` : `Stopped ${cliAgentId}`}; removed worktree${result.branchDeleted && result.branchName ? ` + branch ${result.branchName}` : ''}`,
            details: { ...result },
          }
        }

        // 5. Stop-only (default).
        const summary = result.alreadyEnded
          ? `CLI agent ${result.cliAgentId} was already ended (resumable: ${result.resumable ? 'yes' : 'no'}).`
          : `Stopped CLI agent ${result.cliAgentId} (resumable: ${result.resumable ? 'yes' : 'no'}).`
        return {
          text: summary,
          repoPath: existing?.repoPath ?? null,
          activityDetail: result.alreadyEnded ? `${cliAgentId} (already ended)` : `Stopped ${cliAgentId}`,
          details: { ...result },
        }
      } catch (error) {
        return runtimeErrorResult(error, existing?.repoPath ?? null)
      }
    },
  }

  const removeCliWorktreeTool: BotTool = {
    name: 'remove_cli_worktree',
    label: 'Remove CLI worktree',
    category: 'cli-agents',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet:
      'Remove a linked CLI agent worktree (and optionally local/explicit remote branches) with safety guards; prefer stop_cli_agent with removeWorktree: true when stopping a finished session',
    description:
      'Remove a linked Git worktree used by CLI agents (main repository checkout is always rejected). To stop a finished managed CLI agent and clean up its own worktree and local branch in one step after coding work is merged or no longer needed, you can call stop_cli_agent with removeWorktree: true (keep branches only when needed). Use remove_cli_worktree directly for standalone/existing linked worktrees or when explicit remote branch deletion via deleteRemoteBranches is required. Without force: true, refuses if the worktree has uncommitted/untracked changes, conflicts, is locked, has unmerged/unpushed commits (when deleteBranch is true), or has running CLI agents / built-in agent chats. Never pass force: true unless explicitly authorized to discard uncommitted changes or unmerged commits. Preserves CLI conversation history as ended records, stops/relocates chats, dismisses paused sessions, and clears pinned worktree metadata. Never deletes remote branches unless explicitly listed in deleteRemoteBranches.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Repository path or alias.' },
        worktreePath: { type: 'string', description: 'Path of the linked worktree to remove (main checkout rejected).' },
        deleteBranch: {
          type: 'boolean',
          description: 'Also delete the local branch checked out in the worktree (default false).',
        },
        deleteRemoteBranches: {
          type: 'array',
          items: { type: 'string' },
          description: 'Explicit linked remote branch names (e.g. ["origin/feat-x"]) to delete.',
        },
        force: {
          type: 'boolean',
          description:
            'Override dirty, unmerged/unpushed, locked, and running-agent safety guards (default false). Never use force: true unless explicitly authorized to discard uncommitted changes or unmerged commits.',
        },
      },
      required: ['repoPath', 'worktreePath'],
      additionalProperties: false,
    },
    summarize: (args) => toolSummary('remove_cli_worktree', args),
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return abortedResult()
      const params = asRecord(args)
      const repoPath = stringParam(params.repoPath)
      const worktreePath = stringParam(params.worktreePath)
      if (!repoPath) return errorResult('repoPath is required.', { code: 'invalid_input' })
      if (!worktreePath) return errorResult('worktreePath is required.', { code: 'invalid_input' })

      const deleteBranch = optionalBoolean(params.deleteBranch) ?? false
      const force = optionalBoolean(params.force) ?? false
      let deleteRemoteBranches: string[] | undefined
      if (params.deleteRemoteBranches !== undefined) {
        if (!Array.isArray(params.deleteRemoteBranches)) {
          return errorResult('deleteRemoteBranches must be an array of remote branch names.', { code: 'invalid_input' })
        }
        deleteRemoteBranches = params.deleteRemoteBranches
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean)
      }

      let caller: CliAgentCaller
      try {
        caller = resolveCliAgentCallerFromToolContext(ctx)
      } catch (error) {
        return runtimeErrorResult(error, repoPath)
      }

      try {
        const result = await runtime.removeWorktree(
          {
            repoPath,
            worktreePath,
            deleteBranch,
            ...(deleteRemoteBranches ? { deleteRemoteBranches } : {}),
            force,
          },
          caller,
        )

        if (result.refused && result.guard) {
          const reasonList = result.guard.reasons.map((r) => `- ${r}`).join('\n')
          return errorResult(
            `Refused to remove worktree "${result.worktreeName}" (${result.worktreePath}) without force: true:\n${reasonList}\nRe-run with force: true to override safety guards.`,
            {
              code: 'guard_refused',
              refused: true,
              guard: result.guard,
              worktreePath: result.worktreePath,
              branch: result.branch,
            },
            result.repoPath,
          )
        }

        const lines: string[] = [
          `Removed worktree "${result.worktreeName}" (${result.worktreePath}).`,
          ...(result.deletedBranch ? [`Deleted local branch: ${result.deletedBranch}`] : []),
          ...(result.deletedRemoteBranches.length > 0
            ? [`Deleted remote branches: ${result.deletedRemoteBranches.join(', ')}`]
            : []),
          ...(result.closedCliAgentIds.length > 0
            ? [`Closed live CLI agents: ${result.closedCliAgentIds.join(', ')}`]
            : []),
          ...(result.stoppedAgentChats > 0 ? [`Stopped/relocated built-in agent chats: ${result.stoppedAgentChats}`] : []),
          ...(result.dismissedSavedSessions > 0 ? [`Dismissed paused sessions: ${result.dismissedSavedSessions}`] : []),
          ...(result.clearedPinnedWorktree ? ['Cleared pinned worktree metadata.'] : []),
        ]
        if (result.partialFailures.length > 0) {
          lines.push(
            '',
            'Partial failures:',
            ...result.partialFailures.map((pf) => `- ${pf.step} (${pf.target}): ${sanitizeText(pf.error)}`),
          )
        }

        return {
          text: lines.join('\n'),
          repoPath: result.repoPath,
          activityDetail: `Removed worktree ${result.worktreeName}${result.deletedBranch ? ` + branch ${result.deletedBranch}` : ''}`,
          details: { ...result },
        }
      } catch (error) {
        return runtimeErrorResult(error, repoPath)
      }
    },
  }

  return [
    listCliAgentTemplatesTool,
    listCliAgentsTool,
    getCliAgentTool,
    readCliAgentMessagesTool,
    waitCliAgentTool,
    startCliAgentTool,
    sendCliAgentMessageTool,
    resumeCliAgentTool,
    stopCliAgentTool,
    removeCliWorktreeTool,
  ]
}

/** Register all 10 `cli-agents` tools into `registry`. */
export function registerCliAgentBotTools(
  registry: BotToolRegistry,
  options: CreateCliAgentBotToolsOptions,
): BotTool[] {
  const tools = createCliAgentBotTools(options)
  registry.registerAll(tools)
  return tools
}
