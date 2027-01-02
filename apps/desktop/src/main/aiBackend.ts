/**
 * Black-box interface for opengit's AI completions and agent chat sessions.
 *
 * The rest of the application talks only to this interface so the underlying
 * model/agent engine can be swapped without changing callers, IPC, or the UI.
 */
import type {
  AgentAttachment,
  AgentAttachmentInfo,
  AgentChatEvent,
  AgentModelInfo,
  MessageOrigin,
} from '../shared/agentChat'
import type {
  BotAiExchangeAttempt,
  BotAiExchangeHttpDiagnostics,
  BotAiExchangeSource,
  BotAiExchangeStatus,
} from '../shared/botAiExchanges'
import type { BotTurnLineage, ModelPricingRates } from '../shared/botMetrics'
import type { BotCompactionResult } from '../shared/bots'
import type { McpServerConfig } from '../shared/mcp'
import type { AiCatalogProvider, AiCatalogRefreshStatus, AiModelRef, AiReasoningEffort, AiSettings, AiWindowsShellTool } from '../shared/types'

/** Read-only captured record of one logical AI provider exchange (bot sessions and bot helper calls). */
export interface AiExchangeCaptureRecord {
  source: BotAiExchangeSource
  sessionId?: string | null
  provider?: string | null
  model?: string | null
  api?: string | null
  reasoningLevel?: string | null
  status: BotAiExchangeStatus
  createdAt: number
  completedAt: number
  durationMs: number
  httpStatuses: BotAiExchangeAttempt[]
  /** Lazy-detail-only sanitized wire diagnostics; never included in summaries. */
  httpHeaders?: BotAiExchangeHttpDiagnostics | null
  canonicalContext: unknown | null
  providerPayload: unknown | null
  response: unknown | null
  error?: string | null
  imageLabels?: readonly string[]
  /** Active turn origin snapshotted when the chat request started (user/bot/system). */
  activeOrigin?: MessageOrigin | null
  /** Active turn correlation/causation lineage snapshotted when the request started. */
  activeLineage?: BotTurnLineage | null
  /** Known model catalog pricing rates (USD per 1M tokens), or null for unpriced/custom models. */
  modelPricing?: ModelPricingRates | null
  /** Bounded, sorted, deduplicated tool names offered to the model for this request (no schemas/descriptions). */
  offeredTools?: string[]
}

/** Read-only captured metadata for one bot-scoped tool execution (no arguments or raw outputs persisted). */
export interface AiToolCallCaptureRecord {
  toolCallId: string
  toolName: string
  startedAt: number
  completedAt: number
  durationMs: number
  isError: boolean
  /** True when the tool execution was aborted or cancelled. */
  aborted?: boolean
  /** In-memory structured details returned by the tool (used solely to extract allowlisted skill/error metadata; never persisted raw). */
  resultDetails?: unknown
  /** In-memory error summary (used solely to classify a bounded error category; never persisted raw). */
  errorText?: string | null
  provider?: string | null
  model?: string | null
  api?: string | null
  reasoningLevel?: string | null
  activeLineage?: BotTurnLineage | null
}

/** Optional read-only sink observing bot AI provider exchanges without altering requests or responses. */
export interface AiExchangeTraceSink {
  /** Return false to skip capturing new exchanges (e.g. when both full capture and metrics are disabled). */
  isEnabled?: () => boolean
  /** True only when full exchange persistence (and therefore wire headers) is enabled. */
  isFullCaptureEnabled?: () => boolean
  /** Snapshot the active turn origin when a chat request begins. */
  getActiveOrigin?: () => MessageOrigin | undefined
  /** Snapshot the active turn lineage when a chat or helper request begins. */
  getActiveLineage?: () => BotTurnLineage | null | undefined
  /** Persist/record one completed logical exchange. Must never throw. */
  recordExchange: (record: AiExchangeCaptureRecord) => void | Promise<void>
  /** Observe one completed/aborted/blocked bot tool call for lightweight metrics. Must never throw. */
  recordToolCall?: (record: AiToolCallCaptureRecord) => void
}

/** A single-turn text (or vision) completion request (commit messages, stash messages, connection test, session naming, image descriptions). */
export interface AiCompleteOptions {
  system: string
  prompt: string
  /** Optional image content blocks sent alongside `prompt` for vision-capable models. */
  images?: Array<{ type: 'image'; data: string; mimeType: string }>
  /** Specific model to use; when omitted, uses the configured default model. */
  model?: AiModelRef
  /** Reasoning effort override for reasoning-capable models; omitted uses configured default. */
  reasoningEffort?: AiReasoningEffort
  /** Sampling temperature; omitted by default so each model uses its own default. */
  temperature?: number
  /** Optional request timeout in milliseconds. */
  timeoutMs?: number
  /** Optional read-only exchange trace wiring (used exclusively for bot helper completions such as image descriptions). */
  trace?: {
    source: BotAiExchangeSource
    sink: AiExchangeTraceSink
    imageLabels?: readonly string[]
  }
}

/** A codebase-aware, read-only agent task rooted in `cwd`. */
export interface AiReadOnlyTaskOptions extends AiCompleteOptions {
  /** Repository or worktree root directory the read-only agent can inspect. */
  cwd: string
  /** Maximum number of tool calls allowed before instructing the model to emit its final answer. */
  maxToolCalls?: number
}

export interface AiCompleteResult {
  text: string
  model: AgentModelInfo
  /** True when the model stopped because it hit the output token limit. */
  truncated?: boolean
}

/** Decision returned by the host before an agent tool runs. */
export type AgentToolDecision = { block: true; reason: string } | undefined

/** Callback invoked before a tool executes in an interactive agent chat session. */
export type AgentToolApprovalHook = (call: {
  toolCallId: string
  toolName: string
  input: unknown
}) => Promise<AgentToolDecision>

/** Outcome reported to the optional `beforeSettle` boundary hook before a run settles. */
export type AgentBeforeSettleOutcome = 'completed' | 'aborted' | 'error'

/** Decision returned by `beforeSettle`: return `{ continueMessage }` to append an internal continuation prompt and keep the turn running, or `undefined` to settle. */
export type AgentBeforeSettleDecision = { continueMessage: string; customType?: string } | undefined

/** Optional hook invoked right before an agent run settles (wired to Pi SDK's `agent_before_settle` boundary). */
export type AgentBeforeSettleHook = (context: {
  outcome: AgentBeforeSettleOutcome
}) => Promise<AgentBeforeSettleDecision> | AgentBeforeSettleDecision

/** Attachment content prepared for sending to an agent session. */
export interface PreparedAttachments {
  text: string
  images: Array<{ type: 'image'; data: string; mimeType: string }>
  shown: AgentAttachmentInfo[]
}

/** Normalized events emitted by an `AgentChatSessionHandle` to the chat session manager. */
export type AgentChatSessionEvent = AgentChatEvent | { type: 'steer_delivered' }

/** Result returned by a backend-agnostic custom tool registered on a chat session. */
export interface AgentCustomToolResult {
  text: string
  /** Optional image content blocks returned alongside `text` (supported by Pi SDK image tool-results). */
  images?: Array<{ type: 'image'; data: string; mimeType: string }>
  details?: unknown
  isError?: boolean
}

/** Backend-agnostic custom tool registered on an interactive chat session (e.g. bot history/memory tools). */
export interface AgentCustomTool {
  name: string
  label: string
  description: string
  promptSnippet?: string
  /** JSON Schema object describing the tool's input parameters. */
  parameters: Record<string, unknown>
  /** Optional compatibility shim normalizing legacy argument shapes before Pi schema validation. */
  prepareArguments?: (args: unknown) => unknown
  /** When true, remains active and allowed even when the session is in read-only tool mode. */
  readOnlySafe?: boolean
  execute(params: Record<string, unknown>, signal?: AbortSignal, toolCallId?: string): Promise<AgentCustomToolResult>
}

/** Local context token estimate and compaction eligibility for a chat session (never calls a provider). */
export interface AgentSessionContextStats {
  /** Estimated active context size in tokens. */
  estimatedTokens: number
  /** True when no reliable local token estimate is available (e.g. non-text CLI turns), treating non-empty uncompacted history as eligible. */
  estimatedTokensUnknown?: boolean
  /** True when the latest branch entry is already a compaction entry with no newer turns. */
  alreadyCompacted: boolean
  /** True when the session has enough conversation history to compact. */
  hasHistory: boolean
}

/** Optional metadata exposed by registered session tools (including MCP tools). */
export interface AgentToolMetadata {
  label?: string
  description?: string
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
}

/** One resolved MCP server entry handed to a bot session's MCP extension. */
export interface SessionMcpServerEntry {
  name: string
  config: McpServerConfig
  source: string
  scope?: 'global' | 'project' | 'extension'
}

/** Snapshot of resolved MCP server entries and config errors for a session. */
export interface SessionMcpConfig {
  servers: SessionMcpServerEntry[]
  errors: string[]
}

/** Optional MCP extension wiring for interactive bot sessions. */
export interface CreateChatSessionMcpOptions {
  /** Initial resolved MCP servers (direct exposure, secrets already resolved in memory). */
  config: SessionMcpConfig
  /** Optional sink for MCP extension notices and connection errors. */
  onNotice?: (message: string, level?: 'info' | 'warning' | 'error') => void
  /** Optional browser opener for OAuth prompts. */
  openUrl?: (url: string) => void
  /** Optional startup wait timeout in ms for direct MCP servers. */
  startupWaitMs?: number
}

/** Resolved tool set for an interactive chat session (e.g. built from `BotToolRegistry`). */
export interface AgentSessionToolSet {
  /** Custom tools to register on the session. */
  customTools: AgentCustomTool[]
  /** Tool names active in normal (non-read-only) mode (built-ins + custom tools). */
  activeTools: string[]
  /** Tool names active and allowed when the session is in read-only mode. */
  readOnlyTools: string[]
  /** Optional system prompt notice describing available read-only tools. */
  readOnlyPrompt?: string
  /** Optional per-tool summary formatter used for `tool_start` transcript items. */
  summarizeTool?: (toolName: string, args: unknown) => string | undefined
}

/** Live handle to one interactive agent chat session. */
export interface AgentChatSessionHandle {
  /** Currently active model for this session, or null when none is configured. */
  readonly model: AgentModelInfo | null
  /** Currently active reasoning effort for this session. */
  readonly reasoningEffort?: AiReasoningEffort
  /** Whether the agent is currently streaming a turn. */
  readonly isStreaming: boolean
  /** Whether compaction is currently running on this session. */
  readonly isCompacting?: boolean
  /** Path to the persisted pi session file, if file-backed persistence is enabled. */
  readonly sessionFile?: string
  /** Subscribe to normalized chat events emitted during turns. */
  subscribe(listener: (event: AgentChatSessionEvent) => void): () => void
  /** Prepare file/image attachments for a prompt. */
  prepareAttachments(attachments: AgentAttachment[]): Promise<PreparedAttachments>
  /** Convert/resize an image file on disk for model limits (returns null when unsupported or unreadable). */
  prepareImageForModel?(filePath: string): Promise<{ data: string; mimeType: string; dimensionNote?: string } | null>
  /** Send a new user message (or steer an active run). */
  prompt(message: string, images?: PreparedAttachments['images']): Promise<void>
  /** Steer an in-progress run with additional input. */
  steer(message: string, images?: PreparedAttachments['images']): Promise<void>
  /** Clear any pending steered messages queued inside the backend session. */
  clearQueue?(): void
  /** Abort the current run. */
  abort(): Promise<void>
  /** Estimate current active context size and compaction eligibility locally without provider calls. */
  getContextStats?(): AgentSessionContextStats
  /** Manually compact the session context with optional focus instructions. */
  compact?(customInstructions?: string): Promise<BotCompactionResult>
  /** Switch the session's model to a configured model. */
  setModel(provider: string, id: string): Promise<AgentModelInfo>
  /** Re-validate or adopt a model after app AI settings change. */
  syncModel(preferred: AiModelRef | null): Promise<void>
  /** Set the session's reasoning effort level, returning the effective clamped effort. */
  setReasoningEffort?(effort: AiReasoningEffort): AiReasoningEffort
  /** Sync a live session's reasoning effort when app AI settings change. */
  syncReasoningEffort?(preferred: AiReasoningEffort): void
  /** Sync a live session's active coding shell tool (`'powershell'` or `'bash'`) for subsequent turns. */
  syncShellTool?(shellTool: AiWindowsShellTool): void
  /** Toggle read-only mode on a live session so active tools and system instructions update for subsequent turns. */
  setReadOnly?(readOnly: boolean): void
  /** Update explicit context file paths reloaded before subsequent turns. */
  setContextFiles?(paths: string[]): void
  /** Reload session extensions (e.g. after MCP config, assignment, or OAuth changes). Requires an idle session. */
  reloadExtensions?(nextMcpConfig?: SessionMcpConfig): Promise<void>
  /** Inspect metadata (label, description, MCP annotations) for a currently registered tool. */
  getToolInfo?(toolName: string): AgentToolMetadata | undefined
  /** Return the normalized list of currently active/offered tool names on this session. */
  getActiveToolNames?(): string[]
  /** Release resources held by this session. */
  dispose(): void
}

export interface CreateChatSessionOptions {
  cwd: string
  /** Owning repository/worktree root used to resolve repository-relative attachments; defaults to `cwd`. */
  checkoutPath?: string
  preferredModel?: AiModelRef | null
  reasoningEffort?: AiReasoningEffort | null
  beforeToolCall: AgentToolApprovalHook
  /** Optional boundary hook invoked before final settlement (`agent_before_settle`) to enforce turn obligations with bounded continuations. */
  beforeSettle?: AgentBeforeSettleHook
  /** Optional custom instructions appended to the chat agent's default system prompt. */
  appendSystemPrompt?: string
  /** When false, omits opengit's repository-specific read-only `git` tool. Defaults to true. */
  includeGitTool?: boolean
  /** When true, skips project context file (`AGENTS.md`) auto-discovery in `cwd`. */
  noContextFiles?: boolean
  /**
   * Explicit context files to load instead of Pi SDK's default ancestor/global discovery.
   * When provided, only these files are loaded (when present on disk) as project context.
   */
  contextFiles?: string[]
  /**
   * Optional registry-built tool set defining active tools, read-only tools,
   * custom tools, and tool summaries.
   */
  toolSet?: AgentSessionToolSet
  /** Optional additional custom tools exposed on this chat session (used when `toolSet` is not provided). */
  customTools?: AgentCustomTool[]
  /** Directory where pi session files are stored when disk persistence is enabled. */
  sessionDir?: string
  /** Existing pi session file to resume, or an explicit fixed path for a new persisted session. */
  sessionFile?: string
  /**
   * Session file to copy the history of into a new session file at `cwd`.
   * The source is left untouched; the new session is a child of it.
   */
  forkFrom?: string
  /** Optional explicit session id for newly created persisted sessions. */
  sessionId?: string
  /** When true, only read-only inspection tools are exposed and write tools are disabled. */
  readOnly?: boolean
  /** Optional bot-session MCP configuration (omitted for Agent Chat so MCP stays off there). */
  mcp?: CreateChatSessionMcpOptions
  /** Optional read-only AI exchange trace sink (wired only for bot sessions; omitted for Agent Chat). */
  traceSink?: AiExchangeTraceSink
  /** When true, captures canonical raw tool arguments and full tool output up to the 262,144-char safety cap (used by Bots). */
  captureFullToolDetails?: boolean
}

/** Options for refreshing built-in Pi SDK model catalogs. */
export interface RefreshModelCatalogOptions {
  /** Bypass freshness window and force a new remote catalog check. */
  force?: boolean
  /** Optional subset of built-in provider IDs to refresh. */
  providers?: readonly string[]
  /** Optional timeout override in milliseconds. */
  timeoutMs?: number
}

/** Black-box AI and agent chat engine. */
export interface AiBackend {
  /** Built-in providers offered in Preferences (excluding OAuth-only providers). */
  listCatalogProviders(): Promise<AiCatalogProvider[]>
  /** Current non-blocking built-in catalog refresh status. */
  getCatalogRefreshStatus?(): Promise<AiCatalogRefreshStatus>
  /** Refresh configured built-in provider catalogs through Pi's ModelRuntime. */
  refreshModelCatalog?(options?: RefreshModelCatalogOptions): Promise<AiCatalogRefreshStatus>
  /** All enabled models currently usable from app-configured providers. */
  listAvailableModels(): Promise<AgentModelInfo[]>
  /**
   * Unfiltered management list of all configured models (including globally disabled ones),
   * annotated with `disabled` and `isBuiltinCatalog` for Preferences › AI.
   */
  listManageableModels?(): Promise<AgentModelInfo[]>
  /** Models offered in agent chat: the available ones, minus any turned off for chat. */
  listChatModels(): Promise<AgentModelInfo[]>
  /** Resolve a specific model or fall back to the active default model. */
  resolveModel(preferred?: AiModelRef | null): Promise<AgentModelInfo | null>
  /** Complete a single-turn prompt using a configured model. */
  complete(options: AiCompleteOptions): Promise<AiCompleteResult>
  /** Run a read-only agent session rooted in `cwd` with codebase and git inspection tools. */
  runReadOnlyTask(options: AiReadOnlyTaskOptions): Promise<AiCompleteResult>
  /** Synchronize runtime providers and credentials with app settings. */
  syncSettings(ai: AiSettings): Promise<void>
  /** Create a new interactive agent chat session rooted in `cwd`. */
  createChatSession(options: CreateChatSessionOptions): Promise<AgentChatSessionHandle>
  /** Clean up any resources held by the backend. */
  shutdown(): void
}
