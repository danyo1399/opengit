/**
 * Workspace-level shared tool catalog: single-source registration of all tools
 * (OpenGit read/action tools, bot retrieval/attachment/communication/sub-bot
 * tools, workflow authoring/host tools, and future MCP tools) with a generalized
 * `ToolContext`, workflow permission gating, bot-context enforcement, and
 * uniform activity-log auditing.
 *
 * Both bot sessions (`bots.ts` / `BotToolRegistry`) and durable workflow runs
 * (`workflows.ts`) compile from this catalog so names, descriptions, schemas,
 * and execution behavior stay single-source.
 */
import type { ActivityEntry } from '../shared/activity'
import { isAdminToolName, sanitizeToolArgsForPersistence, toolSummary, type AgentChatEvent } from '../shared/agentChat'
import { canonicalizeBotToolName } from '../shared/botTeams'
import {
  formatMcpToolLabel,
  isMcpResourceToolName,
  isMcpToolName,
  mcpServerNamespace,
  mcpToolBelongsToServer,
} from '../shared/mcp'
import { DEFAULT_PROFILE } from '../shared/profiles'
import { effectivePiShellTool } from '../shared/settings'
import type { AiWindowsShellTool } from '../shared/types'
import {
  isToolAllowedByPermissions,
  toWorkflowToolIdentifier,
  type WorkflowAuthorKind,
  type WorkflowToolDescriptor,
} from '../shared/workflows'
import { recordActivity } from './activity'
import type { AgentCustomTool, AgentCustomToolResult, AgentSessionToolSet } from './aiBackend'

export const BOT_TOOL_CATEGORIES = [
  'sandbox',
  'retrieval',
  'communication',
  'routines',
  'jobs',
  'opengit-read',
  'opengit-action',
  'agent-management',
  'cli-agents',
  'mcp',
  'admin',
] as const

export type BotToolCategory = (typeof BOT_TOOL_CATEGORIES)[number]
export type ToolCategory = BotToolCategory

export const BOT_TOOL_APPROVAL_POLICIES = ['none', 'once', 'always', 'required'] as const
export type BotToolApprovalPolicy = (typeof BOT_TOOL_APPROVAL_POLICIES)[number]

export type ToolScope = 'workspace' | 'bot'
export type JSONSchema = Record<string, unknown>

/** Active profile's git identity exposed to tool handlers for attribution. */
export interface BotProfileIdentity {
  profileId: string
  profileName: string
  authorName: string
  email: string
  /** Path to the profile's generated `GIT_CONFIG_GLOBAL` file, when configured. */
  gitConfigGlobal?: string
}

export function defaultBotProfileIdentity(): BotProfileIdentity {
  return {
    profileId: DEFAULT_PROFILE.id,
    profileName: DEFAULT_PROFILE.name,
    authorName: DEFAULT_PROFILE.authorName,
    email: DEFAULT_PROFILE.email,
    ...(process.env.GIT_CONFIG_GLOBAL ? { gitConfigGlobal: process.env.GIT_CONFIG_GLOBAL } : {}),
  }
}

/** Actor executing a tool call through the workspace tool catalog. */
export type ToolActor =
  | {
      kind: 'bot'
      botId: string
      botName?: string
    }
  | {
      kind: 'workflow'
      workflowId: string
      workflowName?: string
      runId: string
      authorKind: WorkflowAuthorKind
      authorBotId?: string | null
      runAsBotId?: string | null
      /** Originating bot that invoked `run_workflow` (e.g. root bot running a direct sub-bot's workflow). */
      triggerActorBotId?: string | null
    }
  | {
      kind: 'user'
    }
  | {
      kind: 'system'
    }

/** Audit record emitted when a mutating tool executes via `ToolCatalog`. */
export interface ToolAuditInput {
  actor: ToolActor
  botId?: string
  botName?: string
  toolName: string
  toolLabel?: string
  category: BotToolCategory
  detail: string
  repoPath?: string | null
  at: number
  durationMs: number
  ok: boolean
  error?: string
}

export type ToolAuditSink = (entry: ToolAuditInput) => void

/** Generalized execution context passed to every registered tool handler. */
export interface ToolContext {
  actor?: ToolActor
  /** Present when running as a bot or as a workflow bound via `runAsBotId`. */
  botId?: string
  botName?: string
  homeDir?: string
  /** Originating tool call ID when invoked via Pi or the CLI MCP bridge. */
  toolCallId?: string
  profileIdentity: BotProfileIdentity
  emit?: (event: AgentChatEvent) => void
  signal?: AbortSignal
  auditSink?: ToolAuditSink
}

/** Result returned by a catalog tool handler. */
export interface ToolResult extends AgentCustomToolResult {
  /** Optional repository path associated with this tool execution (for activity-log attribution). */
  repoPath?: string | null
  /** Optional concise detail line override for the activity log when mutating. */
  activityDetail?: string
  /** Optional concise, secret-safe error override for the activity log when `isError` is true. */
  activityError?: string
}

/** Formal tool declaration registered in `ToolCatalog`. */
export interface CatalogTool {
  name: string
  /** Optional human-readable display label (defaults to `name`). */
  label?: string
  description: string
  /** Optional concise prompt snippet shown in pi's tool list. */
  promptSnippet?: string
  parameters: JSONSchema
  /** Optional caller-specific schema exposed to bot sessions (including the CLI MCP bridge). */
  botParameters?: JSONSchema
  /** Optional compatibility shim normalizing legacy argument shapes before Pi schema validation. */
  prepareArguments?: (args: unknown) => unknown
  category: BotToolCategory
  /** Execution handler receiving the generalized `ToolContext`. */
  handler: (ctx: ToolContext, args: unknown) => Promise<ToolResult>
  /** Approval policy override; defaults from `category` when omitted. */
  approval?: BotToolApprovalPolicy
  /** Override whether this tool stays enabled in `readonly` access mode. */
  readOnlySafe?: boolean
  /** Override whether executing this tool is audited in the activity log. */
  mutating?: boolean
  /** Whether this tool requires a bot context (`bot`) or works for any actor (`workspace`). */
  scope?: ToolScope
  /** Whether this tool is callable from durable code-mode workflows (default: true for non-sandbox, non-mcp). */
  workflowEligible?: boolean
  /** Whether this tool is exposed to Pi bot sessions (default: true). */
  botEligible?: boolean
  /** Optional formatter for concise transcript chips and activity log details. */
  summarize?: (args: unknown) => string
}

export const SANDBOX_READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls'] as const
export const SANDBOX_MUTATING_TOOLS = ['edit', 'write', 'bash', 'powershell'] as const
export const SANDBOX_BUILTIN_TOOL_NAMES = [
  ...SANDBOX_READ_ONLY_TOOLS,
  ...SANDBOX_MUTATING_TOOLS,
] as const

export type SandboxBuiltinToolName = (typeof SANDBOX_BUILTIN_TOOL_NAMES)[number]

const SANDBOX_READ_ONLY_SET: ReadonlySet<string> = new Set(SANDBOX_READ_ONLY_TOOLS)
const SANDBOX_MUTATING_SET: ReadonlySet<string> = new Set(SANDBOX_MUTATING_TOOLS)
const SANDBOX_BUILTIN_SET: ReadonlySet<string> = new Set(SANDBOX_BUILTIN_TOOL_NAMES)

export interface RegisterBuiltinSandboxToolsOptions {
  /** Active shell tool in normal mode (defaults to `effectivePiShellTool(undefined)`). */
  shellTool?: AiWindowsShellTool
}

export function sandboxNormalActiveTools(shellTool: AiWindowsShellTool = effectivePiShellTool(undefined)): ReadonlySet<string> {
  return new Set(['read', shellTool, 'edit', 'write'])
}

const VALID_CATEGORY_SET: ReadonlySet<string> = new Set(BOT_TOOL_CATEGORIES)
const VALID_APPROVAL_SET: ReadonlySet<string> = new Set(BOT_TOOL_APPROVAL_POLICIES)

/** Default approval policy per permission category. */
export const DEFAULT_CATEGORY_APPROVAL: Readonly<Record<BotToolCategory, BotToolApprovalPolicy>> = {
  sandbox: 'none',
  retrieval: 'none',
  communication: 'none',
  routines: 'none',
  jobs: 'none',
  'opengit-read': 'none',
  'opengit-action': 'none',
  'agent-management': 'none',
  'cli-agents': 'none',
  mcp: 'none',
  admin: 'none',
}

export function defaultApprovalForCategory(category: BotToolCategory): BotToolApprovalPolicy {
  return DEFAULT_CATEGORY_APPROVAL[category]
}

export function defaultScopeForCategory(category: BotToolCategory): ToolScope {
  switch (category) {
    case 'opengit-read':
    case 'opengit-action':
    case 'cli-agents':
      return 'workspace'
    case 'sandbox':
    case 'retrieval':
    case 'communication':
    case 'routines':
    case 'jobs':
    case 'agent-management':
    case 'mcp':
    case 'admin':
      return 'bot'
  }
}

export function isSandboxToolName(toolName: string): toolName is SandboxBuiltinToolName {
  return SANDBOX_BUILTIN_SET.has(toolName)
}

export function isBotToolMutating(tool: Pick<CatalogTool, 'name' | 'category' | 'mutating'>): boolean {
  if (typeof tool.mutating === 'boolean') return tool.mutating
  switch (tool.category) {
    case 'routines':
    case 'jobs':
    case 'opengit-action':
    case 'agent-management':
    case 'cli-agents':
    case 'mcp':
    case 'admin':
      return true
    case 'sandbox':
      return SANDBOX_MUTATING_SET.has(tool.name)
    case 'retrieval':
    case 'opengit-read':
    case 'communication':
      return false
  }
}

export function isBotToolReadOnlySafe(
  tool: Pick<CatalogTool, 'name' | 'category' | 'readOnlySafe' | 'mutating'>,
): boolean {
  if (typeof tool.readOnlySafe === 'boolean') return tool.readOnlySafe
  switch (tool.category) {
    case 'retrieval':
    case 'opengit-read':
      return true
    case 'communication':
    case 'routines':
    case 'jobs':
    case 'admin':
      return !isBotToolMutating(tool)
    case 'sandbox':
      return !isBotToolMutating(tool)
    case 'opengit-action':
    case 'agent-management':
    case 'cli-agents':
    case 'mcp':
      return false
  }
}

export type RegisteredCatalogTool =
  | {
      kind: 'builtin'
      name: SandboxBuiltinToolName
      label: string
      category: 'sandbox'
      scope: 'bot'
      workflowEligible: false
      botEligible: true
      approval: BotToolApprovalPolicy
      readOnlySafe: boolean
      mutating: boolean
      activeInNormal: boolean
      activeInReadOnly: boolean
      summarize?: (args: unknown) => string
    }
  | {
      kind: 'custom'
      tool: CatalogTool
      name: string
      label: string
      category: BotToolCategory
      scope: ToolScope
      workflowEligible: boolean
      botEligible: boolean
      approval: BotToolApprovalPolicy
      readOnlySafe: boolean
      mutating: boolean
      activeInNormal: boolean
      activeInReadOnly: boolean
      summarize?: (args: unknown) => string
    }

export const DEFAULT_COMMUNICATION_MAX_DEPTH = 5

export interface CommunicationLimits {
  /** Current hop depth in a bot-to-bot message chain (0 for user-initiated runs). */
  depth?: number
  /** Maximum allowed hops before refusing further communication (defaults to 5; `0` = unlimited). */
  maxDepth?: number
  /** Remaining call/token budget for the current window; <= 0 refuses communication. */
  budgetRemaining?: number
}

export interface BotToolPolicyBlock {
  reason: string
}

/** Optional tool metadata exposed by MCP tool definitions (e.g. `readOnlyHint`). */
export interface McpToolPolicyMetadata {
  label?: string
  description?: string
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
}

export function classifyMcpToolMutating(toolName: string, metadata?: McpToolPolicyMetadata): boolean {
  if (isMcpResourceToolName(toolName)) return false
  if (metadata?.annotations?.readOnlyHint === true) return false
  return true
}

export interface EvaluateBotToolPolicyOptions {
  botId: string
  alwaysAllowedTools?: ReadonlySet<string>
  assignedMcpServers?: ReadonlySet<string>
  getMcpToolMetadata?: (toolName: string) => McpToolPolicyMetadata | undefined
  communicationLimits?: CommunicationLimits
  checkCommunicationPolicy?: (call: {
    botId: string
    toolName: string
    input: unknown
  }) => BotToolPolicyBlock | null
  checkAgentManagementPolicy?: (call: {
    botId: string
    toolName: string
    input: unknown
  }) => BotToolPolicyBlock | null
  /** Live adminAccess flag for this bot (checked server-side for `admin` category tools). */
  adminAccess?: boolean
  /** Optional policy hook for `admin` category tools (overrides default `adminAccess` check when provided). */
  checkAdminAccess?: (call: {
    botId: string
    toolName: string
    input: unknown
  }) => BotToolPolicyBlock | null
}

export type BotToolPolicyResult =
  | {
      decision: 'allow'
      category: BotToolCategory
      effectiveApproval: BotToolApprovalPolicy
      mutating: boolean
      reason?: string
    }
  | {
      decision: 'ask'
      category: BotToolCategory
      effectiveApproval: BotToolApprovalPolicy
      mutating: boolean
      persistAlways: boolean
    }
  | {
      decision: 'block'
      category?: BotToolCategory
      reason: string
    }

/** Record a mutating catalog tool execution in the application/bot activity log. */
export function recordToolActivity(input: ToolAuditInput): ActivityEntry {
  const action = input.toolLabel?.trim() || input.toolName
  if (input.actor.kind === 'bot') {
    const actor = input.botName?.trim() || input.actor.botName?.trim() || input.actor.botId
    return recordActivity({
      scope: 'bot',
      botId: input.actor.botId,
      repoPath: input.repoPath ?? null,
      at: input.at,
      label: `Bot (${actor}): ${action}`,
      detail: input.detail,
      durationMs: Math.max(0, input.durationMs),
      ok: input.ok,
      error: input.ok ? '' : (input.error ?? 'Tool execution failed.'),
    })
  }

  if (input.actor.kind === 'workflow') {
    const wfName = input.actor.workflowName?.trim() || input.actor.workflowId
    const authorPart =
      input.actor.authorKind === 'bot' && input.actor.authorBotId
        ? `bot:${input.actor.authorBotId}`
        : input.actor.authorKind
    const attribution = [`run:${input.actor.runId}`, `author:${authorPart}`]
    if (input.actor.runAsBotId) attribution.push(`as:${input.actor.runAsBotId}`)
    const detail = input.detail ? `${input.detail} (${attribution.join(', ')})` : attribution.join(', ')
    return recordActivity({
      scope: 'application',
      repoPath: input.repoPath ?? null,
      at: input.at,
      label: `Workflow (${wfName}): ${action}`,
      detail,
      durationMs: Math.max(0, input.durationMs),
      ok: input.ok,
      error: input.ok ? '' : (input.error ?? 'Tool execution failed.'),
    })
  }

  return recordActivity({
    scope: 'application',
    repoPath: input.repoPath ?? null,
    at: input.at,
    label: action,
    detail: input.detail,
    durationMs: Math.max(0, input.durationMs),
    ok: input.ok,
    error: input.ok ? '' : (input.error ?? 'Tool execution failed.'),
  })
}

export interface ExecuteCatalogToolOptions {
  /** Override audit sink (falls back to `ctx.auditSink`, then `recordToolActivity`). */
  recordAudit?: ToolAuditSink
  /** When set, enforces that the tool matches at least one declared workflow permission pattern. */
  allowedPermissions?: readonly string[]
  /** When true (default for workflow actors), blocks sandbox built-ins and MCP tools. */
  enforceWorkflowEligible?: boolean
}

export interface BuildBotSessionToolSetOptions {
  botId: string
  botName?: string | (() => string)
  homeDir: string
  getProfileIdentity?: () => BotProfileIdentity
  emit?: (event: AgentChatEvent) => void
  recordAudit?: ToolAuditSink
  /** Optional shell tool for built-in sandbox descriptors when compiling from a workspace catalog. */
  shellTool?: AiWindowsShellTool
  /** Whether to include built-in sandbox descriptors if not already registered on this catalog instance. */
  includeBuiltinSandbox?: boolean
  /** Optional tool names to omit from this bot session's active/readOnly/custom tool lists (e.g. `message_bot` for sub-bots). */
  excludeTools?: ReadonlySet<string>
}

export function evaluateRegisteredToolPolicy(
  entry: RegisteredCatalogTool | undefined,
  toolName: string,
  input: unknown,
  options: EvaluateBotToolPolicyOptions,
): BotToolPolicyResult {
  if (!entry) {
    if (isMcpToolName(toolName)) {
      const assigned = options.assignedMcpServers
      if (isMcpResourceToolName(toolName)) {
        if (!assigned || assigned.size === 0) {
          return {
            decision: 'block',
            category: 'mcp',
            reason: `MCP resource tool "${toolName}" is not available because no enabled MCP servers are assigned to this bot.`,
          }
        }
        const requestedServer =
          input && typeof input === 'object' && typeof (input as { server?: unknown }).server === 'string'
            ? (input as { server: string }).server.trim()
            : ''
        if (requestedServer) {
          const requestedNs = mcpServerNamespace(requestedServer)
          const allowed = [...assigned].some(
            (name) => name === requestedServer || mcpServerNamespace(name) === requestedNs,
          )
          if (!allowed) {
            return {
              decision: 'block',
              category: 'mcp',
              reason: `MCP server "${requestedServer}" is not enabled or assigned to this bot.`,
            }
          }
        }
        return {
          decision: 'allow',
          category: 'mcp',
          effectiveApproval: 'none',
          mutating: false,
        }
      }

      const assignedMatch = assigned
        ? [...assigned].some((serverName) => mcpToolBelongsToServer(toolName, serverName))
        : false
      if (!assignedMatch) {
        return {
          decision: 'block',
          category: 'mcp',
          reason: `MCP tool "${toolName}" belongs to a server that is not enabled or assigned to this bot.`,
        }
      }

      const metadata = options.getMcpToolMetadata?.(toolName)
      return {
        decision: 'allow',
        category: 'mcp',
        effectiveApproval: 'none',
        mutating: classifyMcpToolMutating(toolName, metadata),
      }
    }
    return {
      decision: 'block',
      reason: `Tool "${toolName}" is not registered in the bot tool registry.`,
    }
  }

  if (entry.category === 'communication') {
    const isNoResponseClose =
      (entry.name === 'respond_to_message' || entry.name === 'respond_to_team_message') &&
      Boolean(input && typeof input === 'object' && (input as { noResponse?: unknown }).noResponse === true)
    const isExemptReadOrNotify =
      entry.name === 'notify_user' ||
      entry.name === 'read_team' ||
      entry.name === 'get_team_event' ||
      entry.name === 'search_team'
    const limits =
      !isExemptReadOrNotify && !isNoResponseClose
        ? options.communicationLimits
        : undefined
    if (limits) {
      const maxDepth =
        typeof limits.maxDepth === 'number' && Number.isSafeInteger(limits.maxDepth) && limits.maxDepth >= 0
          ? limits.maxDepth
          : DEFAULT_COMMUNICATION_MAX_DEPTH
      if (maxDepth > 0 && typeof limits.depth === 'number' && limits.depth >= maxDepth) {
        const suffix =
          entry.name === 'respond_to_message'
            ? ' Call respond_to_message with { noResponse: true } to close this turn without sending another message.'
            : entry.name === 'respond_to_team_message'
              ? ' Call respond_to_team_message with { noResponse: true } to close this turn without posting.'
              : ''
        return {
          decision: 'block',
          category: 'communication',
          reason: `Communication depth limit (${maxDepth}) reached.${suffix}`,
        }
      }
      if (typeof limits.budgetRemaining === 'number' && limits.budgetRemaining <= 0) {
        const suffix =
          entry.name === 'respond_to_message'
            ? ' Call respond_to_message with { noResponse: true } to close this turn without sending another message.'
            : entry.name === 'respond_to_team_message'
              ? ' Call respond_to_team_message with { noResponse: true } to close this turn without posting.'
              : ''
        return {
          decision: 'block',
          category: 'communication',
          reason: `Communication budget exhausted.${suffix}`,
        }
      }
    }
    const guardBlock = options.checkCommunicationPolicy?.({
      botId: options.botId,
      toolName: entry.name,
      input,
    })
    if (guardBlock) {
      return {
        decision: 'block',
        category: 'communication',
        reason: guardBlock.reason,
      }
    }
  }

  if (entry.category === 'agent-management') {
    const guardBlock = options.checkAgentManagementPolicy?.({
      botId: options.botId,
      toolName: entry.name,
      input,
    })
    if (guardBlock) {
      return {
        decision: 'block',
        category: 'agent-management',
        reason: guardBlock.reason,
      }
    }
  }

  if (entry.category === 'admin' || isAdminToolName(entry.name)) {
    if (options.checkAdminAccess) {
      const guardBlock = options.checkAdminAccess({
        botId: options.botId,
        toolName: entry.name,
        input,
      })
      if (guardBlock) {
        return {
          decision: 'block',
          category: 'admin',
          reason: guardBlock.reason,
        }
      }
    } else if (options.adminAccess !== true) {
      return {
        decision: 'block',
        category: 'admin',
        reason: `Permission denied: tool "${entry.name}" requires user-granted Admin access.`,
      }
    }
  }

  const effectiveApproval = entry.approval
  if (effectiveApproval === 'once') {
    return {
      decision: 'ask',
      category: entry.category,
      effectiveApproval,
      mutating: entry.mutating,
      persistAlways: false,
    }
  }

  if (effectiveApproval === 'required') {
    if (options.alwaysAllowedTools?.has(entry.name)) {
      return {
        decision: 'allow',
        category: entry.category,
        effectiveApproval,
        mutating: entry.mutating,
        reason: 'persisted-always',
      }
    }
    return {
      decision: 'ask',
      category: entry.category,
      effectiveApproval,
      mutating: entry.mutating,
      persistAlways: true,
    }
  }

  return {
    decision: 'allow',
    category: entry.category,
    effectiveApproval,
    mutating: entry.mutating,
  }
}

/**
 * Workspace-level tool catalog shared across bot sessions and durable workflow runs.
 */
export class ToolCatalog {
  protected readonly entries = new Map<string, RegisteredCatalogTool>()
  private readonly parent: ToolCatalog | null

  constructor(parent?: ToolCatalog | null) {
    this.parent = parent ?? null
  }

  private mergedEntries(): Map<string, RegisteredCatalogTool> {
    if (!this.parent) return this.entries
    const merged = new Map<string, RegisteredCatalogTool>(this.parent.mergedEntries())
    for (const [name, entry] of this.entries) {
      merged.set(name, entry)
    }
    return merged
  }

  /** Register a custom tool with validated metadata. */
  register(tool: CatalogTool, options?: { replace?: boolean }): void {
    const name = typeof tool.name === 'string' ? tool.name.trim() : ''
    if (!name) throw new Error('Bot tool name must be a non-empty string.')
    if (!VALID_CATEGORY_SET.has(tool.category)) {
      throw new Error(`Invalid bot tool category "${String(tool.category)}" for tool "${name}".`)
    }
    if (tool.approval !== undefined && !VALID_APPROVAL_SET.has(tool.approval)) {
      throw new Error(`Invalid bot tool approval policy "${String(tool.approval)}" for tool "${name}".`)
    }
    if (!tool.parameters || typeof tool.parameters !== 'object' || Array.isArray(tool.parameters)) {
      throw new Error(`Bot tool "${name}" must declare a JSON-schema object for parameters.`)
    }
    if (typeof tool.handler !== 'function') {
      throw new Error(`Bot tool "${name}" must provide a handler function.`)
    }
    if (!options?.replace && this.entries.has(name)) {
      throw new Error(`Bot tool "${name}" is already registered.`)
    }

    const approval = tool.approval ?? defaultApprovalForCategory(tool.category)
    const mutating = isBotToolMutating(tool)
    const readOnlySafe = isBotToolReadOnlySafe(tool)
    const scope = tool.scope ?? defaultScopeForCategory(tool.category)
    const workflowEligible =
      tool.category === 'sandbox' ||
      tool.category === 'mcp' ||
      tool.category === 'routines' ||
      tool.category === 'jobs' ||
      tool.category === 'admin' ||
      isAdminToolName(name) ||
      isSandboxToolName(name) ||
      isMcpToolName(name)
        ? false
        : (tool.workflowEligible ?? true)
    const botEligible = tool.botEligible ?? true

    this.entries.set(name, {
      kind: 'custom',
      tool: { ...tool, name },
      name,
      label: tool.label?.trim() || name,
      category: tool.category,
      scope,
      workflowEligible,
      botEligible,
      approval,
      readOnlySafe,
      mutating,
      activeInNormal: botEligible,
      activeInReadOnly: botEligible && readOnlySafe,
      summarize: tool.summarize,
    })
  }

  /** Register multiple custom tools in order. */
  registerAll(tools: readonly CatalogTool[], options?: { replace?: boolean }): void {
    for (const tool of tools) this.register(tool, options)
  }

  /** Register pi's built-in file and shell tools under the `sandbox` category. */
  registerBuiltinSandboxTools(
    names: readonly SandboxBuiltinToolName[] = SANDBOX_BUILTIN_TOOL_NAMES,
    options?: RegisterBuiltinSandboxToolsOptions,
  ): void {
    const normalActiveSet = sandboxNormalActiveTools(options?.shellTool ?? effectivePiShellTool(undefined))
    for (const name of names) {
      if (!SANDBOX_BUILTIN_SET.has(name)) {
        throw new Error(`Unknown built-in sandbox tool "${String(name)}".`)
      }
      const readOnlySafe = SANDBOX_READ_ONLY_SET.has(name)
      const mutating = SANDBOX_MUTATING_SET.has(name)
      this.entries.set(name, {
        kind: 'builtin',
        name,
        label: name,
        category: 'sandbox',
        scope: 'bot',
        workflowEligible: false,
        botEligible: true,
        approval: defaultApprovalForCategory('sandbox'),
        readOnlySafe,
        mutating,
        activeInNormal: normalActiveSet.has(name),
        activeInReadOnly: readOnlySafe,
      })
    }
  }

  /** Switch which registered built-in shell tool (`'powershell'` or `'bash'`) is active in normal mode. */
  setActiveShellTool(shellTool: AiWindowsShellTool): void {
    const normalActiveSet = sandboxNormalActiveTools(shellTool)
    for (const [name, entry] of this.entries) {
      if (entry.kind === 'builtin') {
        this.entries.set(name, {
          ...entry,
          activeInNormal: normalActiveSet.has(name),
        })
      }
    }
  }

  unregister(name: string): boolean {
    return this.entries.delete(name)
  }

  has(name: string): boolean {
    const canonical = canonicalizeBotToolName(name)
    return (
      this.entries.has(name) ||
      (canonical !== name && this.entries.has(canonical)) ||
      (this.parent?.has(name) ?? false)
    )
  }

  get(name: string): RegisteredCatalogTool | undefined {
    const direct = this.entries.get(name)
    if (direct) return direct
    const canonical = canonicalizeBotToolName(name)
    if (canonical !== name) {
      const aliased = this.entries.get(canonical)
      if (aliased) return aliased
    }
    return this.parent?.get(name)
  }

  list(filter?: { category?: BotToolCategory; kind?: 'builtin' | 'custom'; workflowEligible?: boolean; botEligible?: boolean }): RegisteredCatalogTool[] {
    const all = [...this.mergedEntries().values()]
    return all.filter((entry) => {
      if (filter?.category && entry.category !== filter.category) return false
      if (filter?.kind && entry.kind !== filter.kind) return false
      if (filter?.workflowEligible !== undefined && entry.workflowEligible !== filter.workflowEligible) return false
      if (filter?.botEligible !== undefined && entry.botEligible !== filter.botEligible) return false
      return true
    })
  }

  names(filter?: { category?: BotToolCategory; kind?: 'builtin' | 'custom'; workflowEligible?: boolean; botEligible?: boolean }): string[] {
    return this.list(filter).map((entry) => entry.name)
  }

  /** List all workflow-eligible tools with Pi-codemode-compatible identifiers and schemas. */
  listWorkflowTools(): WorkflowToolDescriptor[] {
    const out: WorkflowToolDescriptor[] = []
    for (const entry of this.mergedEntries().values()) {
      if (entry.kind !== 'custom' || !entry.workflowEligible) continue
      out.push({
        name: entry.name,
        identifier: toWorkflowToolIdentifier(entry.name),
        label: entry.label,
        description: entry.tool.description,
        category: entry.category,
        scope: entry.scope,
        mutating: entry.mutating,
        readOnlySafe: entry.readOnlySafe,
        parameters: entry.tool.parameters,
      })
    }
    return out
  }

  /** Resolve either a canonical tool name, deprecated legacy channel alias, or Pi-codemode identifier to a registered entry. */
  resolveWorkflowTool(nameOrIdentifier: string): Extract<RegisteredCatalogTool, { kind: 'custom' }> | undefined {
    const trimmed = nameOrIdentifier.trim()
    if (!trimmed) return undefined
    const direct = this.get(trimmed)
    if (direct && direct.kind === 'custom') return direct
    const canonical = canonicalizeBotToolName(trimmed)
    if (canonical !== trimmed) {
      const aliased = this.get(canonical)
      if (aliased && aliased.kind === 'custom') return aliased
    }
    for (const entry of this.mergedEntries().values()) {
      if (entry.kind === 'custom' && toWorkflowToolIdentifier(entry.name) === trimmed) {
        return entry
      }
    }
    return undefined
  }

  /** Search workflow-eligible tools by query across name, identifier, label, description, and category. */
  searchWorkflowTools(
    query: string,
    allowedPermissions?: readonly string[],
  ): Array<WorkflowToolDescriptor & { allowed: boolean }> {
    const q = query.trim().toLowerCase()
    const terms = q ? q.split(/\s+/).filter(Boolean) : []
    const results: Array<{ descriptor: WorkflowToolDescriptor & { allowed: boolean }; score: number }> = []

    for (const tool of this.listWorkflowTools()) {
      const allowed = allowedPermissions ? isToolAllowedByPermissions(allowedPermissions, tool.name, tool.category) : true
      if (terms.length === 0) {
        results.push({ descriptor: { ...tool, allowed }, score: 0 })
        continue
      }
      const haystack = `${tool.name} ${tool.identifier} ${tool.label} ${tool.category} ${tool.description}`.toLowerCase()
      let score = 0
      let matchedAll = true
      for (const term of terms) {
        if (tool.name.toLowerCase() === term || tool.identifier.toLowerCase() === term) {
          score += 100
        } else if (tool.name.toLowerCase().includes(term) || tool.identifier.toLowerCase().includes(term)) {
          score += 40
        } else if (tool.category.toLowerCase().includes(term)) {
          score += 20
        } else if (haystack.includes(term)) {
          score += 10
        } else {
          matchedAll = false
          break
        }
      }
      if (matchedAll) {
        results.push({ descriptor: { ...tool, allowed }, score })
      }
    }

    results.sort((a, b) => b.score - a.score || a.descriptor.name.localeCompare(b.descriptor.name))
    return results.map((item) => item.descriptor)
  }

  /** Describe one workflow-eligible tool by canonical name or identifier. */
  describeWorkflowTool(
    nameOrIdentifier: string,
    allowedPermissions?: readonly string[],
  ): (WorkflowToolDescriptor & { allowed: boolean }) | null {
    const entry = this.resolveWorkflowTool(nameOrIdentifier)
    if (!entry || !entry.workflowEligible) return null
    return {
      name: entry.name,
      identifier: toWorkflowToolIdentifier(entry.name),
      label: entry.label,
      description: entry.tool.description,
      category: entry.category,
      scope: entry.scope,
      mutating: entry.mutating,
      readOnlySafe: entry.readOnlySafe,
      parameters: entry.tool.parameters,
      allowed: allowedPermissions ? isToolAllowedByPermissions(allowedPermissions, entry.name, entry.category) : true,
    }
  }

  /** Format a concise summary for a tool call using the registered formatter or shared fallback. */
  summarizeTool(toolName: string, args: unknown, mcpMetadata?: McpToolPolicyMetadata): string {
    const safeArgs = sanitizeToolArgsForPersistence(toolName, args)
    const entry = this.get(toolName)
    const customSummary = entry?.summarize?.(safeArgs)
    if (customSummary !== undefined) return customSummary
    if (isMcpToolName(toolName)) {
      const label = formatMcpToolLabel(toolName, mcpMetadata)
      const fallback = toolSummary(toolName, safeArgs)
      if (!fallback || fallback === toolName) return label
      const rawArgs =
        safeArgs && typeof safeArgs === 'object' && !Array.isArray(safeArgs)
          ? (safeArgs as Record<string, unknown>)
          : null
      if (!rawArgs || Object.keys(rawArgs).length === 0) return label
      const detail = fallback.startsWith(`${toolName} `) ? fallback.slice(toolName.length + 1) : fallback
      return detail && detail !== label ? `${label} · ${detail}` : label
    }
    return toolSummary(toolName, safeArgs)
  }

  /** Evaluate permission category, read-only, communication, and approval policy for one bot tool call. */
  evaluatePolicy(toolName: string, input: unknown, options: EvaluateBotToolPolicyOptions): BotToolPolicyResult {
    const canonicalName = canonicalizeBotToolName(toolName)
    return evaluateRegisteredToolPolicy(this.get(canonicalName), canonicalName, input, options)
  }

  /**
   * Execute a registered tool with generalized `ToolContext`, enforcing
   * workflow eligibility, declared permissions, bot-context scoping, and
   * automatic activity-log auditing for mutating actions.
   */
  async executeCatalogTool(
    nameOrIdentifier: string,
    args: unknown,
    ctx: ToolContext,
    options?: ExecuteCatalogToolOptions,
  ): Promise<ToolResult> {
    const resolvedActor: ToolActor =
      ctx.actor ?? (ctx.botId ? { kind: 'bot', botId: ctx.botId, botName: ctx.botName } : { kind: 'system' })
    const enforceWorkflow = options?.enforceWorkflowEligible ?? resolvedActor.kind === 'workflow'
    const direct = this.get(nameOrIdentifier)
    const resolvedEntry = direct ?? (enforceWorkflow ? this.resolveWorkflowTool(nameOrIdentifier) : undefined)

    if (enforceWorkflow) {
      if (isSandboxToolName(nameOrIdentifier) || (resolvedEntry && resolvedEntry.category === 'sandbox')) {
        return {
          text: `Tool "${nameOrIdentifier}" is a sandbox built-in and is not available in workflows.`,
          details: { denied: true, reason: 'sandbox-excluded' },
          isError: true,
        }
      }
      if (isMcpToolName(nameOrIdentifier) || (resolvedEntry && resolvedEntry.category === 'mcp')) {
        return {
          text: `Tool "${nameOrIdentifier}" is an MCP tool and is not available in workflows in v1.`,
          details: { denied: true, reason: 'mcp-excluded' },
          isError: true,
        }
      }
      if (isAdminToolName(nameOrIdentifier) || (resolvedEntry && (resolvedEntry.category === 'admin' || isAdminToolName(resolvedEntry.name)))) {
        return {
          text: `Tool "${resolvedEntry?.name ?? nameOrIdentifier}" is an admin tool and is not available in workflows.`,
          details: { denied: true, reason: 'admin-excluded' },
          isError: true,
        }
      }
    }

    if (!resolvedEntry || resolvedEntry.kind !== 'custom') {
      if (enforceWorkflow) {
        return {
          text: `Tool "${nameOrIdentifier}" is not registered in the tool catalog.`,
          details: { denied: true, reason: 'not-found' },
          isError: true,
        }
      }
      throw new Error(`Custom bot tool "${nameOrIdentifier}" is not registered.`)
    }

    if (enforceWorkflow && !resolvedEntry.workflowEligible) {
      return {
        text: `Tool "${resolvedEntry.name}" is not available in workflows.`,
        details: { denied: true, reason: 'not-workflow-eligible' },
        isError: true,
      }
    }

    if (options?.allowedPermissions !== undefined) {
      if (!isToolAllowedByPermissions(options.allowedPermissions, resolvedEntry.name, resolvedEntry.category)) {
        return {
          text: `Permission denied: workflow is not permitted to call tool "${resolvedEntry.name}" (category: ${resolvedEntry.category}). Declare "${resolvedEntry.name}" or "${resolvedEntry.category}:*" in workflow permissions.`,
          details: {
            denied: true,
            reason: 'permission-denied',
            toolName: resolvedEntry.name,
            category: resolvedEntry.category,
          },
          isError: true,
        }
      }
    }

    if (resolvedEntry.scope === 'bot' && (!ctx.botId || !ctx.botId.trim())) {
      return {
        text: `Tool "${resolvedEntry.name}" requires a bot context (set runAsBotId on the workflow or run).`,
        details: {
          denied: true,
          reason: 'bot-context-required',
          toolName: resolvedEntry.name,
        },
        isError: true,
      }
    }

    const auditSink = options?.recordAudit ?? ctx.auditSink ?? recordToolActivity
    const startedAt = Date.now()
    const summary = this.summarizeTool(resolvedEntry.name, args)

    const effectiveCtx: ToolContext = {
      ...ctx,
      actor: resolvedActor,
      emit: ctx.emit ?? (() => undefined),
    }

    try {
      const result = await resolvedEntry.tool.handler(effectiveCtx, args)
      if (resolvedEntry.mutating) {
        auditSink({
          actor: resolvedActor,
          botId: effectiveCtx.botId,
          botName: effectiveCtx.botName,
          toolName: resolvedEntry.name,
          toolLabel: resolvedEntry.label,
          category: resolvedEntry.category,
          detail: result.activityDetail ?? summary,
          repoPath: result.repoPath ?? null,
          at: startedAt,
          durationMs: Date.now() - startedAt,
          ok: !result.isError,
          error: result.isError ? (result.activityError ?? result.text) : '',
        })
      }
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (resolvedEntry.mutating) {
        const argRepoPath =
          args && typeof args === 'object' && typeof (args as { repoPath?: unknown }).repoPath === 'string'
            ? (args as { repoPath: string }).repoPath
            : null
        auditSink({
          actor: resolvedActor,
          botId: effectiveCtx.botId,
          botName: effectiveCtx.botName,
          toolName: resolvedEntry.name,
          toolLabel: resolvedEntry.label,
          category: resolvedEntry.category,
          detail: summary,
          repoPath: argRepoPath,
          at: startedAt,
          durationMs: Date.now() - startedAt,
          ok: false,
          error: message,
        })
      }
      return {
        text: message,
        details: { error: true },
        isError: true,
      }
    }
  }

  /**
   * Compile this catalog into an `AgentSessionToolSet` that `piBackend` uses
   * directly to configure a bot session.
   */
  compileBotSessionToolSet(options: BuildBotSessionToolSetOptions): AgentSessionToolSet {
    const activeTools: string[] = []
    const readOnlyTools: string[] = []
    const customTools: AgentCustomTool[] = []

    const getProfileIdentity = options.getProfileIdentity ?? defaultBotProfileIdentity
    const resolveBotName = () =>
      typeof options.botName === 'function' ? options.botName() : options.botName
    const emit = options.emit ?? (() => undefined)

    const allEntries = this.mergedEntries()
    let hasBuiltinSandbox = false
    for (const entry of allEntries.values()) {
      if (entry.kind === 'builtin') {
        hasBuiltinSandbox = true
        break
      }
    }

    const excluded = options.excludeTools
    if (!hasBuiltinSandbox && options.includeBuiltinSandbox) {
      const normalActiveSet = sandboxNormalActiveTools(options.shellTool ?? effectivePiShellTool(undefined))
      for (const name of SANDBOX_BUILTIN_TOOL_NAMES) {
        if (excluded?.has(name)) continue
        if (normalActiveSet.has(name)) activeTools.push(name)
        if (SANDBOX_READ_ONLY_SET.has(name)) readOnlyTools.push(name)
      }
    }

    for (const entry of allEntries.values()) {
      if (excluded?.has(entry.name)) continue
      if (entry.kind === 'custom' && !entry.botEligible) continue
      if (entry.activeInNormal) activeTools.push(entry.name)
      if (entry.activeInReadOnly) readOnlyTools.push(entry.name)

      if (entry.kind === 'custom') {
        const tool = entry.tool
        customTools.push({
          name: entry.name,
          label: entry.label,
          description: tool.description,
          ...(tool.promptSnippet ? { promptSnippet: tool.promptSnippet } : {}),
          parameters: tool.botParameters ?? tool.parameters,
          ...(tool.prepareArguments ? { prepareArguments: tool.prepareArguments } : {}),
          readOnlySafe: entry.readOnlySafe,
          execute: (params, signal, toolCallId) => {
            const botName = resolveBotName()
            return this.executeCatalogTool(
              entry.name,
              params,
              {
                actor: { kind: 'bot', botId: options.botId, botName },
                botId: options.botId,
                botName,
                homeDir: options.homeDir,
                ...(toolCallId ? { toolCallId } : {}),
                profileIdentity: getProfileIdentity(),
                emit,
                signal,
              },
              { recordAudit: options.recordAudit, enforceWorkflowEligible: false },
            )
          },
        })
      }
    }

    const readOnlyPrompt =
      readOnlyTools.length > 0
        ? `Read-only mode is active. You only have read-only tools (${readOnlyTools.join(', ')}) and cannot modify files, run shell commands, or perform mutating actions. Answer questions, inspect files or history, or outline plans without attempting mutating operations.`
        : 'Read-only mode is active. No mutating tools are available.'

    return {
      customTools,
      activeTools,
      readOnlyTools,
      readOnlyPrompt,
      summarizeTool: (toolName, args) => {
        const entry = this.get(toolName)
        const safeArgs = sanitizeToolArgsForPersistence(toolName, args)
        return entry?.summarize?.(safeArgs)
      },
    }
  }
}
