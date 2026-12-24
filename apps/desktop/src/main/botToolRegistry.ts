/**
 * Bot tool platform: declarative tool registry, permission categories, default
 * policy evaluation, shared execution context, and mutating-action activity auditing.
 *
 * Every custom bot tool (and built-in sandbox tool descriptor) registers here
 * so `piBackend` builds bot sessions from the registry rather than hard-coded
 * lists, and `bots.ts` enforces approvals and audit rules uniformly across all
 * categories.
 */
import type { ActivityEntry } from '../shared/activity'
import { toolSummary, type AgentChatEvent } from '../shared/agentChat'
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
import { recordActivity } from './activity'
import type { AgentCustomTool, AgentCustomToolResult, AgentSessionToolSet } from './aiBackend'

export const BOT_TOOL_CATEGORIES = [
  'sandbox',
  'retrieval',
  'communication',
  'opengit-read',
  'opengit-action',
  'agent-management',
  'mcp',
] as const

export type BotToolCategory = (typeof BOT_TOOL_CATEGORIES)[number]

export const BOT_TOOL_APPROVAL_POLICIES = ['none', 'once', 'always', 'required'] as const

export type BotToolApprovalPolicy = (typeof BOT_TOOL_APPROVAL_POLICIES)[number]

export type JSONSchema = Record<string, unknown>

/** Active profile's git identity exposed to bot tool handlers for attribution. */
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

/** Shared execution context passed to every registered `BotTool` handler. */
export interface BotToolContext {
  botId: string
  botName?: string
  homeDir?: string
  profileIdentity: BotProfileIdentity
  emit: (event: AgentChatEvent) => void
  signal?: AbortSignal
}

/** Result returned by a `BotTool` handler. */
export interface BotToolResult extends AgentCustomToolResult {
  /** Optional repository path associated with this tool execution (for activity-log attribution). */
  repoPath?: string | null
  /** Optional concise detail line override for the activity log when mutating. */
  activityDetail?: string
}

export type ToolResult = BotToolResult

/** Formal bot tool declaration registered in `BotToolRegistry`. */
export interface BotTool {
  name: string
  /** Optional human-readable display label (defaults to `name`). */
  label?: string
  description: string
  /** Optional concise prompt snippet shown in pi's tool list. */
  promptSnippet?: string
  parameters: JSONSchema
  category: BotToolCategory
  handler: (ctx: BotToolContext, args: unknown) => Promise<ToolResult>
  /** Approval policy override; defaults from `category` when omitted. */
  approval?: BotToolApprovalPolicy
  /** Override whether this tool stays enabled in `readonly` access mode. */
  readOnlySafe?: boolean
  /** Override whether executing this tool is audited in `recordActivity` with `scope: 'bot'`. */
  mutating?: boolean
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
  'opengit-read': 'none',
  'opengit-action': 'none',
  'agent-management': 'none',
  mcp: 'none',
}

export function defaultApprovalForCategory(category: BotToolCategory): BotToolApprovalPolicy {
  return DEFAULT_CATEGORY_APPROVAL[category]
}

export function isSandboxToolName(toolName: string): toolName is SandboxBuiltinToolName {
  return SANDBOX_BUILTIN_SET.has(toolName)
}

export function isBotToolMutating(tool: Pick<BotTool, 'name' | 'category' | 'mutating'>): boolean {
  if (typeof tool.mutating === 'boolean') return tool.mutating
  switch (tool.category) {
    case 'opengit-action':
    case 'agent-management':
    case 'mcp':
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
  tool: Pick<BotTool, 'name' | 'category' | 'readOnlySafe' | 'mutating'>,
): boolean {
  if (typeof tool.readOnlySafe === 'boolean') return tool.readOnlySafe
  switch (tool.category) {
    case 'retrieval':
    case 'opengit-read':
      return true
    case 'communication':
      return !isBotToolMutating(tool)
    case 'sandbox':
      return !isBotToolMutating(tool)
    case 'opengit-action':
    case 'agent-management':
    case 'mcp':
      return false
  }
}

export type RegisteredBotTool =
  | {
      kind: 'builtin'
      name: SandboxBuiltinToolName
      label: string
      category: 'sandbox'
      approval: BotToolApprovalPolicy
      readOnlySafe: boolean
      mutating: boolean
      activeInNormal: boolean
      activeInReadOnly: boolean
      summarize?: (args: unknown) => string
    }
  | {
      kind: 'custom'
      tool: BotTool
      name: string
      label: string
      category: BotToolCategory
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
  /** Maximum allowed hops before refusing further communication (defaults to 5). */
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

/**
 * Classify whether an MCP tool call is mutating for activity-log auditing.
 * - MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`) are read-only.
 * - Tools with explicit `annotations.readOnlyHint === true` are read-only.
 * - Tools with `readOnlyHint === false` or unknown/missing annotations are treated as mutating.
 */
export function classifyMcpToolMutating(toolName: string, metadata?: McpToolPolicyMetadata): boolean {
  if (isMcpResourceToolName(toolName)) return false
  if (metadata?.annotations?.readOnlyHint === true) return false
  return true
}

export interface EvaluateBotToolPolicyOptions {
  botId: string
  /** Tool names permanently granted "always" approval for this bot. */
  alwaysAllowedTools?: ReadonlySet<string>
  /** Enabled MCP server names assigned to this bot (MCP tools outside this set are blocked). */
  assignedMcpServers?: ReadonlySet<string>
  /** Optional MCP tool metadata lookup used to inspect `readOnlyHint` annotations. */
  getMcpToolMetadata?: (toolName: string) => McpToolPolicyMetadata | undefined
  /** Optional depth/budget limits applied to `communication` tools. */
  communicationLimits?: CommunicationLimits
  /** Optional custom communication guard callback (e.g. cycle detection / hourly budget from #62). */
  checkCommunicationPolicy?: (call: {
    botId: string
    toolName: string
    input: unknown
  }) => BotToolPolicyBlock | null
  /** Optional guard callback for `agent-management` tools (e.g. depth cap / descendant checks from #64). */
  checkAgentManagementPolicy?: (call: {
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
      /** Whether answering "always" should persist for this tool on this bot. */
      persistAlways: boolean
    }
  | {
      decision: 'block'
      category?: BotToolCategory
      reason: string
    }

export interface BotToolAuditInput {
  botId: string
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

export type BotToolAuditSink = (entry: BotToolAuditInput) => void

/** Record a mutating bot tool action in the application activity log under `scope: 'bot'`. */
export function recordBotToolActivity(input: BotToolAuditInput): ActivityEntry {
  const actor = input.botName?.trim() || input.botId
  const action = input.toolLabel?.trim() || input.toolName
  return recordActivity({
    scope: 'bot',
    botId: input.botId,
    repoPath: input.repoPath ?? null,
    at: input.at,
    label: `Bot (${actor}): ${action}`,
    detail: input.detail,
    durationMs: Math.max(0, input.durationMs),
    ok: input.ok,
    error: input.ok ? '' : (input.error ?? 'Tool execution failed.'),
  })
}

export interface BuildSessionToolSetOptions {
  botId: string
  botName?: string | (() => string)
  homeDir: string
  getProfileIdentity?: () => BotProfileIdentity
  emit?: (event: AgentChatEvent) => void
  /** Optional audit sink override; defaults to `recordBotToolActivity` (`recordActivity` with `scope: 'bot'`). */
  recordAudit?: BotToolAuditSink
}

/** Evaluate permission and approval policy for one registered tool entry. */
export function evaluateRegisteredBotToolPolicy(
  entry: RegisteredBotTool | undefined,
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
    const limits = options.communicationLimits
    if (limits) {
      const maxDepth = limits.maxDepth ?? DEFAULT_COMMUNICATION_MAX_DEPTH
      if (typeof limits.depth === 'number' && limits.depth >= maxDepth) {
        return {
          decision: 'block',
          category: 'communication',
          reason: `Communication depth limit (${maxDepth}) reached.`,
        }
      }
      if (typeof limits.budgetRemaining === 'number' && limits.budgetRemaining <= 0) {
        return {
          decision: 'block',
          category: 'communication',
          reason: 'Communication budget exhausted.',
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

  if (effectiveApproval === 'always') {
    return {
      decision: 'allow',
      category: entry.category,
      effectiveApproval,
      mutating: entry.mutating,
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
 * Registry of tools available to a bot session.
 *
 * Holds both built-in sandbox tool descriptors (`read`, `grep`, `find`, `ls`,
 * `edit`, `write`, `bash`, `powershell`) and custom `BotTool` definitions across
 * all permission categories.
 */
export class BotToolRegistry {
  private readonly entries = new Map<string, RegisteredBotTool>()

  /** Register a custom `BotTool` with validated metadata. */
  register(tool: BotTool, options?: { replace?: boolean }): void {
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

    this.entries.set(name, {
      kind: 'custom',
      tool: { ...tool, name },
      name,
      label: tool.label?.trim() || name,
      category: tool.category,
      approval,
      readOnlySafe,
      mutating,
      activeInNormal: true,
      activeInReadOnly: readOnlySafe,
      summarize: tool.summarize,
    })
  }

  /** Register multiple custom `BotTool`s in order. */
  registerAll(tools: readonly BotTool[], options?: { replace?: boolean }): void {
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
    return this.entries.has(name)
  }

  get(name: string): RegisteredBotTool | undefined {
    return this.entries.get(name)
  }

  list(filter?: { category?: BotToolCategory; kind?: 'builtin' | 'custom' }): RegisteredBotTool[] {
    const all = [...this.entries.values()]
    return all.filter((entry) => {
      if (filter?.category && entry.category !== filter.category) return false
      if (filter?.kind && entry.kind !== filter.kind) return false
      return true
    })
  }

  names(filter?: { category?: BotToolCategory; kind?: 'builtin' | 'custom' }): string[] {
    return this.list(filter).map((entry) => entry.name)
  }

  /** Format a concise summary for a tool call using the registered formatter or shared fallback. */
  summarizeTool(toolName: string, args: unknown, mcpMetadata?: McpToolPolicyMetadata): string {
    const entry = this.entries.get(toolName)
    const customSummary = entry?.summarize?.(args)
    if (customSummary !== undefined) return customSummary
    if (isMcpToolName(toolName)) {
      const label = formatMcpToolLabel(toolName, mcpMetadata)
      const fallback = toolSummary(toolName, args)
      if (!fallback || fallback === toolName) return label
      const rawArgs =
        args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : null
      if (!rawArgs || Object.keys(rawArgs).length === 0) return label
      const detail = fallback.startsWith(`${toolName} `) ? fallback.slice(toolName.length + 1) : fallback
      return detail && detail !== label ? `${label} · ${detail}` : label
    }
    return toolSummary(toolName, args)
  }

  /** Evaluate permission category, read-only, communication, and approval policy for one call. */
  evaluatePolicy(toolName: string, input: unknown, options: EvaluateBotToolPolicyOptions): BotToolPolicyResult {
    return evaluateRegisteredBotToolPolicy(this.entries.get(toolName), toolName, input, options)
  }

  /**
   * Execute a registered custom `BotTool` with the shared `BotToolContext` and
   * automatically emit a `scope: 'bot'` activity record for mutating actions.
   */
  async executeTool(
    name: string,
    args: unknown,
    ctx: BotToolContext,
    options?: { recordAudit?: BotToolAuditSink },
  ): Promise<BotToolResult> {
    const entry = this.entries.get(name)
    if (!entry || entry.kind !== 'custom') {
      throw new Error(`Custom bot tool "${name}" is not registered.`)
    }
    const auditSink = options?.recordAudit ?? recordBotToolActivity
    const startedAt = Date.now()
    const summary = this.summarizeTool(entry.name, args)

    try {
      const result = await entry.tool.handler(ctx, args)
      if (entry.mutating) {
        auditSink({
          botId: ctx.botId,
          botName: ctx.botName,
          toolName: entry.name,
          toolLabel: entry.label,
          category: entry.category,
          detail: result.activityDetail ?? summary,
          repoPath: result.repoPath ?? null,
          at: startedAt,
          durationMs: Date.now() - startedAt,
          ok: !result.isError,
          error: result.isError ? result.text : '',
        })
      }
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (entry.mutating) {
        const argRepoPath =
          args && typeof args === 'object' && typeof (args as { repoPath?: unknown }).repoPath === 'string'
            ? (args as { repoPath: string }).repoPath
            : null
        auditSink({
          botId: ctx.botId,
          botName: ctx.botName,
          toolName: entry.name,
          toolLabel: entry.label,
          category: entry.category,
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
   * Compile this registry into an `AgentSessionToolSet` that `piBackend` uses
   * directly to configure a bot session's active tools, read-only tools, custom
   * tool handlers, and tool summaries.
   */
  buildSessionToolSet(options: BuildSessionToolSetOptions): AgentSessionToolSet {
    const activeTools: string[] = []
    const readOnlyTools: string[] = []
    const customTools: AgentCustomTool[] = []

    const getProfileIdentity = options.getProfileIdentity ?? defaultBotProfileIdentity
    const resolveBotName = () =>
      typeof options.botName === 'function' ? options.botName() : options.botName
    const emit = options.emit ?? (() => undefined)

    for (const entry of this.entries.values()) {
      if (entry.activeInNormal) activeTools.push(entry.name)
      if (entry.activeInReadOnly) readOnlyTools.push(entry.name)

      if (entry.kind === 'custom') {
        const tool = entry.tool
        customTools.push({
          name: entry.name,
          label: entry.label,
          description: tool.description,
          ...(tool.promptSnippet ? { promptSnippet: tool.promptSnippet } : {}),
          parameters: tool.parameters,
          readOnlySafe: entry.readOnlySafe,
          execute: (params, signal) =>
            this.executeTool(
              entry.name,
              params,
              {
                botId: options.botId,
                botName: resolveBotName(),
                homeDir: options.homeDir,
                profileIdentity: getProfileIdentity(),
                emit,
                signal,
              },
              { recordAudit: options.recordAudit },
            ),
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
        const entry = this.entries.get(toolName)
        return entry?.summarize?.(args)
      },
    }
  }
}
