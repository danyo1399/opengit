/**
 * Bot tool platform compatibility facade over the workspace-level `ToolCatalog`.
 *
 * Preserves the full `BotToolRegistry`, `BotTool`, `BotToolContext`, and
 * policy/auditing API used by bot sessions and unit tests while delegating
 * registration, execution, and auditing to `ToolCatalog`.
 */
import type { ActivityEntry } from '../shared/activity'
import type { AgentChatEvent } from '../shared/agentChat'
import type { AgentSessionToolSet } from './aiBackend'
import {
  BOT_TOOL_APPROVAL_POLICIES,
  BOT_TOOL_CATEGORIES,
  classifyMcpToolMutating,
  DEFAULT_CATEGORY_APPROVAL,
  DEFAULT_COMMUNICATION_MAX_DEPTH,
  defaultApprovalForCategory,
  defaultBotProfileIdentity,
  defaultScopeForCategory,
  evaluateRegisteredToolPolicy,
  isBotToolMutating,
  isBotToolReadOnlySafe,
  isSandboxToolName,
  recordToolActivity,
  SANDBOX_BUILTIN_TOOL_NAMES,
  SANDBOX_MUTATING_TOOLS,
  SANDBOX_READ_ONLY_TOOLS,
  sandboxNormalActiveTools,
  ToolCatalog,
  type BotProfileIdentity,
  type BotToolApprovalPolicy,
  type BotToolCategory,
  type BotToolPolicyBlock,
  type BotToolPolicyResult,
  type CatalogTool,
  type CommunicationLimits,
  type EvaluateBotToolPolicyOptions,
  type JSONSchema,
  type McpToolPolicyMetadata,
  type RegisterBuiltinSandboxToolsOptions,
  type RegisteredCatalogTool,
  type SandboxBuiltinToolName,
  type ToolActor,
  type ToolContext,
  type ToolResult,
  type ToolScope,
} from './toolCatalog'

export {
  BOT_TOOL_APPROVAL_POLICIES,
  BOT_TOOL_CATEGORIES,
  classifyMcpToolMutating,
  DEFAULT_CATEGORY_APPROVAL,
  DEFAULT_COMMUNICATION_MAX_DEPTH,
  defaultApprovalForCategory,
  defaultBotProfileIdentity,
  defaultScopeForCategory,
  isBotToolMutating,
  isBotToolReadOnlySafe,
  isSandboxToolName,
  SANDBOX_BUILTIN_TOOL_NAMES,
  SANDBOX_MUTATING_TOOLS,
  SANDBOX_READ_ONLY_TOOLS,
  sandboxNormalActiveTools,
  ToolCatalog,
}

export type {
  BotProfileIdentity,
  BotToolApprovalPolicy,
  BotToolCategory,
  BotToolPolicyBlock,
  BotToolPolicyResult,
  CatalogTool,
  CommunicationLimits,
  EvaluateBotToolPolicyOptions,
  JSONSchema,
  McpToolPolicyMetadata,
  RegisterBuiltinSandboxToolsOptions,
  SandboxBuiltinToolName,
  ToolActor,
  ToolContext,
  ToolResult,
  ToolScope,
}

/** Shared execution context passed to every registered `BotTool` handler. */
export interface BotToolContext {
  actor?: ToolActor
  botId: string
  botName?: string
  homeDir?: string
  toolCallId?: string
  profileIdentity: BotProfileIdentity
  emit: (event: AgentChatEvent) => void
  signal?: AbortSignal
}

/** Result returned by a `BotTool` handler. */
export type BotToolResult = ToolResult

/** Formal bot tool declaration registered in `BotToolRegistry` / `ToolCatalog`. */
export interface BotTool {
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
  handler: (ctx: BotToolContext, args: unknown) => Promise<ToolResult>
  /** Approval policy override; defaults from `category` when omitted. */
  approval?: BotToolApprovalPolicy
  /** Override whether this tool stays enabled in `readonly` access mode. */
  readOnlySafe?: boolean
  /** Override whether executing this tool is audited in `recordActivity` with `scope: 'bot'`. */
  mutating?: boolean
  /** Scope override (`'workspace'` or `'bot'`). Defaults from category. */
  scope?: ToolScope
  /** Whether workflows may invoke this tool (defaults to true for non-sandbox/non-mcp). */
  workflowEligible?: boolean
  /** Whether bot sessions expose this tool (defaults to true). */
  botEligible?: boolean
  /** Optional formatter for concise transcript chips and activity log details. */
  summarize?: (args: unknown) => string
}

export type RegisteredBotTool = RegisteredCatalogTool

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
  return recordToolActivity({
    actor: { kind: 'bot', botId: input.botId, botName: input.botName },
    botId: input.botId,
    botName: input.botName,
    toolName: input.toolName,
    toolLabel: input.toolLabel,
    category: input.category,
    detail: input.detail,
    repoPath: input.repoPath,
    at: input.at,
    durationMs: input.durationMs,
    ok: input.ok,
    error: input.error,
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
  /** Optional tool names to omit from this bot session's active/readOnly/custom tool lists. */
  excludeTools?: ReadonlySet<string>
}

/** Evaluate permission and approval policy for one registered tool entry. */
export function evaluateRegisteredBotToolPolicy(
  entry: RegisteredBotTool | undefined,
  toolName: string,
  input: unknown,
  options: EvaluateBotToolPolicyOptions,
): BotToolPolicyResult {
  return evaluateRegisteredToolPolicy(entry, toolName, input, options)
}

function adaptBotToolToCatalogTool(tool: BotTool): CatalogTool {
  return {
    ...tool,
    handler: (ctx, args) =>
      tool.handler(
        {
          ...ctx,
          botId: ctx.botId ?? '',
          botName: ctx.botName,
          homeDir: ctx.homeDir,
          ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
          profileIdentity: ctx.profileIdentity,
          emit: ctx.emit ?? (() => undefined),
          signal: ctx.signal,
        },
        args,
      ),
  }
}

/**
 * Registry of tools available to a bot session, backed by `ToolCatalog`.
 */
export class BotToolRegistry extends ToolCatalog {
  override register(tool: BotTool, options?: { replace?: boolean }): void
  override register(tool: CatalogTool, options?: { replace?: boolean }): void
  override register(tool: BotTool | CatalogTool, options?: { replace?: boolean }): void {
    super.register(adaptBotToolToCatalogTool(tool as BotTool), options)
  }

  override registerAll(tools: readonly BotTool[], options?: { replace?: boolean }): void
  override registerAll(tools: readonly CatalogTool[], options?: { replace?: boolean }): void
  override registerAll(tools: readonly (BotTool | CatalogTool)[], options?: { replace?: boolean }): void {
    for (const tool of tools) this.register(tool as BotTool, options)
  }

  /**
   * Execute a registered custom `BotTool` with `BotToolContext` and
   * automatically emit a `scope: 'bot'` activity record for mutating actions.
   */
  async executeTool(
    name: string,
    args: unknown,
    ctx: BotToolContext,
    options?: { recordAudit?: BotToolAuditSink },
  ): Promise<BotToolResult> {
    const wrappedAudit = options?.recordAudit
      ? (entry: Parameters<typeof recordToolActivity>[0]) =>
          options.recordAudit!({
            botId: entry.botId ?? ctx.botId,
            botName: entry.botName ?? ctx.botName,
            toolName: entry.toolName,
            toolLabel: entry.toolLabel,
            category: entry.category,
            detail: entry.detail,
            repoPath: entry.repoPath,
            at: entry.at,
            durationMs: entry.durationMs,
            ok: entry.ok,
            error: entry.error,
          })
      : undefined
    return this.executeCatalogTool(
      name,
      args,
      {
        actor: ctx.actor ?? { kind: 'bot', botId: ctx.botId, botName: ctx.botName },
        botId: ctx.botId,
        botName: ctx.botName,
        homeDir: ctx.homeDir,
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
        profileIdentity: ctx.profileIdentity,
        emit: ctx.emit,
        signal: ctx.signal,
      },
      { recordAudit: wrappedAudit, enforceWorkflowEligible: false },
    )
  }

  /**
   * Compile this registry into an `AgentSessionToolSet` that `piBackend` uses
   * directly to configure a bot session's active tools, read-only tools, custom
   * tool handlers, and tool summaries.
   */
  buildSessionToolSet(options: BuildSessionToolSetOptions): AgentSessionToolSet {
    const wrappedAudit = options.recordAudit
      ? (entry: Parameters<typeof recordToolActivity>[0]) =>
          options.recordAudit!({
            botId: entry.botId ?? options.botId,
            botName: entry.botName,
            toolName: entry.toolName,
            toolLabel: entry.toolLabel,
            category: entry.category,
            detail: entry.detail,
            repoPath: entry.repoPath,
            at: entry.at,
            durationMs: entry.durationMs,
            ok: entry.ok,
            error: entry.error,
          })
      : undefined
    return this.compileBotSessionToolSet({
      botId: options.botId,
      botName: options.botName,
      homeDir: options.homeDir,
      getProfileIdentity: options.getProfileIdentity,
      emit: options.emit,
      recordAudit: wrappedAudit,
      excludeTools: options.excludeTools,
    })
  }
}
