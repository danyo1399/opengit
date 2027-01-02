/**
 * Encapsulated AI backend powered by `@earendil-works/pi-coding-agent`.
 *
 * Strictly app-only: never reads `~/.pi/agent`, `PI_CODING_AGENT_DIR`, or
 * ambient provider API keys from `process.env`. All providers, models, and
 * credentials come exclusively from opengit's own `AiSettings`.
 */
import { existsSync, promises as fs, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import type { AgentSessionEvent, ExtensionFactory, ModelRuntime, ProviderConfig, SessionEntry, ToolDefinition } from '@earendil-works/pi-coding-agent'
import {
  COMPACTION_START_NOTICE_TEXT,
  extractFullToolOutput,
  serializeToolRawArgs,
  toolInput,
  toolOutput,
  toolSummary,
  type AgentChatEvent,
  type AgentModelInfo,
  type MessageOrigin,
} from '../shared/agentChat'
import { formatMcpToolLabel, isMcpResourceToolName, isMcpToolName } from '../shared/mcp'
import {
  canonicalizeBotToolName,
  getLegacyAliasesForTeamTool,
  isLegacyChannelToolAlias,
} from '../shared/botTeams'
import {
  clampReasoningEffort,
  customModelThinkingLevelMap,
  DEFAULT_AI_SETTINGS,
  effectiveAiReasoningEffort,
  effectivePiShellTool,
  effectivePromptCacheAffinity,
  isChatModelDisabled,
  isExplicitModelRef,
  isModelDisabled,
  isPromptCacheAffinityApi,
  isProviderUsable,
  modelRefKey,
  parseModelRefKey,
  reconcileBuiltinCatalogSettings,
  supportedReasoningLevels,
} from '../shared/settings'
import type {
  AiCatalogChangedEvent,
  AiCatalogProvider,
  AiCatalogRefreshProviderError,
  AiCatalogRefreshStatus,
  AiCustomModel,
  AiModelRef,
  AiPromptCacheAffinity,
  AiReasoningEffort,
  AiSettings,
  AiWindowsShellTool,
  IssueDetails,
} from '../shared/types'
import { readAttachments, type AttachmentImageTools } from './agentAttachments'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AgentCustomTool,
  AgentToolMetadata,
  AiBackend,
  AiCompleteOptions,
  AiCompleteResult,
  AiExchangeCaptureRecord,
  AiExchangeTraceSink,
  AiReadOnlyTaskOptions,
  AiToolCallCaptureRecord,
  CreateChatSessionOptions,
  RefreshModelCatalogOptions,
  SessionMcpConfig,
} from './aiBackend'
import type {
  BotAiExchangeAffinityDiagnostics,
  BotAiExchangeAttempt,
  BotAiExchangeHttpDiagnostics,
  BotAiExchangeSource,
  BotAiExchangeStatus,
} from '../shared/botAiExchanges'
import {
  extractOfferedToolNamesFromPayload,
  normalizeOfferedToolNames,
  type BotTurnLineage,
  type ModelPricingRates,
} from '../shared/botMetrics'
import { recordActivityError } from './activity'
import { logger } from './log'
import { createMcpCliAdapter } from './mcpCli'
import { createFileModelsStore } from './piModelsStore'
import { createReadOnlyGitTool } from './readOnlyGitTool'
import {
  BotAiHttpCaptureRecorder,
  createSessionModelRuntime,
  isCacheWarmingExecution,
  shouldObserveHttpFetch,
  type BotAiHttpCaptureTarget,
  type SessionContext,
  type SessionModel,
  type SessionRequestCapture,
  type SessionStreamOptions,
} from './botAiHeaders'
import {
  AFFINITY_SUPPRESSION_FILENAME,
  containsAffinityToken,
  createAffinitySuppressionStore,
  mergePromptCacheAffinityCompat,
  planRequestAffinity,
  REDACTED_AFFINITY_ERROR_TEXT,
  sanitizeNonLazyAffinityError,
  withAffinityDisabledModel,
  withAffinityDisabledOptions,
} from './promptCacheAffinity'

const log = logger('ai-backend')

type PiSdk = typeof import('@earendil-works/pi-coding-agent')

const DEFAULT_TIMEOUT_MS = 90_000
const DEFAULT_TASK_TIMEOUT_MS = 180_000
const DEFAULT_MAX_TOOL_CALLS = 50
const DEFAULT_CATALOG_REFRESH_TIMEOUT_MS = 10_000
const READ_ONLY_TASK_TOOLS = ['read', 'grep', 'find', 'ls', 'git'] as const
const READ_ONLY_TASK_TOOL_SET: ReadonlySet<string> = new Set(READ_ONLY_TASK_TOOLS)
const READ_ONLY_NON_GIT_TOOLS = ['read', 'grep', 'find', 'ls'] as const

function codingChatTools(shellTool: AiWindowsShellTool): readonly string[] {
  return ['read', shellTool, 'edit', 'write']
}

/**
 * Combine base coding/custom active tools with any currently active MCP tools
 * (`mcp__*` and MCP resource tools) so `applyToolMode` / `syncShellTool` never drop
 * MCP tools that the MCP extension registered and activated.
 */
export function mergeActiveToolsPreservingMcp(
  baseTools: readonly string[],
  currentActiveTools: readonly string[],
  options?: { allowMcpTool?: (toolName: string) => boolean },
): string[] {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const name of baseTools) {
    if (seen.has(name)) continue
    seen.add(name)
    merged.push(name)
  }
  for (const name of currentActiveTools) {
    if (!isMcpToolName(name) || seen.has(name)) continue
    if (options?.allowMcpTool && !options.allowMcpTool(name)) continue
    seen.add(name)
    merged.push(name)
  }
  return merged
}

function createSilentExtensionUiContext(
  onNotice?: (message: string, level?: 'info' | 'warning' | 'error') => void,
): Record<string, unknown> {
  return {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify: (message: string, type?: 'info' | 'warning' | 'error') => {
      onNotice?.(message, type)
    },
    onTerminalInput: () => () => undefined,
    setStatus: () => undefined,
    setWorkingMessage: () => undefined,
    setWorkingVisible: () => undefined,
    setWorkingIndicator: () => undefined,
    setHiddenThinkingLabel: () => undefined,
    setWidget: () => undefined,
    setFooter: () => undefined,
    setHeader: () => undefined,
    setTitle: () => undefined,
    custom: async () => undefined,
    pasteToEditor: () => undefined,
    setEditorText: () => undefined,
    getEditorText: () => '',
    editor: async () => undefined,
    addAutocompleteProvider: () => undefined,
    setEditorComponent: () => undefined,
    getEditorComponent: () => undefined,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: 'UI not available' }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => undefined,
  }
}

function summarizeMcpToolCall(
  toolName: string,
  args: unknown,
  metadata?: AgentToolMetadata,
): string {
  const label = formatMcpToolLabel(toolName, metadata)
  const fallback = toolSummary(toolName, args)
  if (!fallback || fallback === toolName) return label
  const rawArgs =
    args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : null
  if (!rawArgs || Object.keys(rawArgs).length === 0) return label
  const detail = fallback.startsWith(`${toolName} `) ? fallback.slice(toolName.length + 1) : fallback
  return detail && detail !== label ? `${label} · ${detail}` : label
}

function swapShellTool(tools: readonly string[], nextShell: AiWindowsShellTool): string[] {
  const otherShell: AiWindowsShellTool = nextShell === 'powershell' ? 'bash' : 'powershell'
  let replaced = false
  const result: string[] = []
  for (const name of tools) {
    if (name === otherShell || name === nextShell) {
      if (!replaced) {
        result.push(nextShell)
        replaced = true
      }
    } else {
      result.push(name)
    }
  }
  return result
}
const READ_ONLY_CHAT_PROMPT =
  'Read-only mode is active. You only have read-only inspection tools (read, grep, find, ls, git) and cannot modify files, write code to disk, or run shell commands. Answer questions, explain code, or outline plans without attempting to edit files or run commands.'
const READ_ONLY_NO_GIT_CHAT_PROMPT =
  'Read-only mode is active. You only have read-only inspection tools (read, grep, find, ls) and cannot modify files, write code to disk, or run shell commands. Answer questions, explain code, or outline plans without attempting to edit files or run commands.'

/** Well-known providers listed first in the Preferences picker. */
const FEATURED_PROVIDERS: readonly string[] = [
  'anthropic',
  'openai',
  'google',
  'openrouter',
  'groq',
  'deepseek',
  'mistral',
  'xai',
  'fireworks',
  'together',
  'cerebras',
]

/** Internal/test or OAuth-only built-in providers hidden from API-key setup. */
const EXCLUDED_CATALOG_PROVIDERS: ReadonlySet<string> = new Set(['faux', 'radius', 'typesafe'])

/** Escape a literal header value so pi's config resolver never expands `$ENV` or executes `!cmd`. */
function escapeLiteralConfigValue(value: string): string {
  const escapedDollars = value.split('$').join('$$')
  return escapedDollars.startsWith('!') ? `$!${escapedDollars.slice(1)}` : escapedDollars
}

function escapeHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined
  const entries = Object.entries(headers)
    .map(([k, v]) => [k.trim(), escapeLiteralConfigValue(v)] as const)
    .filter(([k]) => k.length > 0)
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

/**
 * In-memory CredentialStore fed strictly by opengit's `AiSettings`.
 * Never touches `~/.pi/agent/auth.json`.
 */
class AppCredentialStore {
  private keys = new Map<string, string>()

  replace(next: Map<string, string>): void {
    this.keys = new Map(next)
  }

  async read(providerId: string): Promise<{ type: 'api_key'; key: string } | undefined> {
    const key = this.keys.get(providerId)
    return key ? { type: 'api_key', key } : undefined
  }

  async list(): Promise<readonly { providerId: string; type: 'api_key' }[]> {
    return [...this.keys.keys()].map((providerId) => ({ providerId, type: 'api_key' as const }))
  }

  async modify(
    providerId: string,
    fn: (current: { type: 'api_key'; key: string } | undefined) => Promise<{ type: 'api_key'; key: string } | undefined>,
  ): Promise<{ type: 'api_key'; key: string } | undefined> {
    const current = await this.read(providerId)
    const next = await fn(current)
    if (next?.key) this.keys.set(providerId, next.key)
    else this.keys.delete(providerId)
    return next
  }

  async delete(providerId: string): Promise<void> {
    this.keys.delete(providerId)
  }
}

interface RawModelLike {
  provider: string
  id: string
  name?: string
  input?: readonly string[]
  reasoning?: boolean
  thinkingLevelMap?: Partial<Record<AiReasoningEffort, string | null>>
  compat?: unknown
  headers?: Record<string, string>
  promptCache?: unknown
  inputLimits?: unknown
  samplingParams?: unknown
  samplingParamsByThinkingLevel?: unknown
  api?: string
  baseUrl?: string
  contextWindow?: number
  maxTokens?: number
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number }
}

function toModelInfo(model: RawModelLike | undefined | null, providerNames: ReadonlyMap<string, string>): AgentModelInfo | null {
  if (!model) return null
  const reasoning = Boolean(model.reasoning)
  return {
    provider: model.provider,
    providerName: providerNames.get(model.provider) ?? model.provider,
    id: model.id,
    name: model.name || model.id,
    images: model.input?.includes('image') ?? false,
    reasoning,
    ...(reasoning ? { reasoningLevels: supportedReasoningLevels(model) } : {}),
  }
}

function customModelConfig(
  model: AiCustomModel,
  defaults: {
    providerKind: 'builtin' | 'custom'
    api?: string
    baseUrl?: string
    affinityMode: AiPromptCacheAffinity
  },
): NonNullable<ProviderConfig['models']>[number] {
  const reasoning = model.reasoning ?? false
  const thinkingLevelMap = reasoning ? customModelThinkingLevelMap(model) : undefined
  const hasExtendedEffort = Boolean(thinkingLevelMap?.xhigh || thinkingLevelMap?.max)
  const existingCompat =
    defaults.api === 'anthropic-messages' && hasExtendedEffort ? { forceAdaptiveThinking: true } : undefined
  const compat = mergePromptCacheAffinityCompat({
    providerKind: defaults.providerKind,
    api: defaults.api,
    mode: defaults.affinityMode,
    baseUrl: defaults.baseUrl,
    existingCompat,
  })
  return {
    id: model.id.trim(),
    name: model.name?.trim() || model.id.trim(),
    ...(defaults.api ? { api: defaults.api as never } : {}),
    ...(defaults.baseUrl ? { baseUrl: defaults.baseUrl } : {}),
    input: model.images ? ['text', 'image'] : ['text'],
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(compat ? { compat: compat as never } : {}),
    contextWindow: model.contextWindow ?? 128_000,
    maxTokens: model.maxTokens ?? 16_384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
}

function builtinModelToConfig(
  model: RawModelLike,
  options: { baseUrl?: string; affinityMode: AiPromptCacheAffinity },
): NonNullable<ProviderConfig['models']>[number] {
  const effectiveBaseUrl = options.baseUrl ?? model.baseUrl
  const headers = escapeHeaders(model.headers)
  const compat = mergePromptCacheAffinityCompat({
    providerKind: 'builtin',
    api: model.api,
    mode: options.affinityMode,
    baseUrl: effectiveBaseUrl,
    existingCompat: model.compat,
  })
  return {
    id: model.id,
    name: model.name || model.id,
    api: model.api as never,
    baseUrl: effectiveBaseUrl,
    input: (model.input?.includes('image') ? ['text', 'image'] : ['text']) as ('text' | 'image')[],
    reasoning: Boolean(model.reasoning),
    ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
    ...(compat ? { compat: compat as never } : {}),
    ...(headers ? { headers } : {}),
    ...(model.promptCache !== undefined ? { promptCache: model.promptCache as never } : {}),
    ...(model.inputLimits !== undefined ? { inputLimits: model.inputLimits as never } : {}),
    ...(model.samplingParams !== undefined ? { samplingParams: model.samplingParams as never } : {}),
    ...(model.samplingParamsByThinkingLevel !== undefined
      ? { samplingParamsByThinkingLevel: model.samplingParamsByThinkingLevel as never }
      : {}),
    contextWindow: model.contextWindow ?? 128_000,
    maxTokens: model.maxTokens ?? 16_384,
    cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
}

function extractModelPricing(model: RawModelLike | undefined | null): ModelPricingRates | null {
  if (!model?.cost) return null
  const input = typeof model.cost.input === 'number' && Number.isFinite(model.cost.input) && model.cost.input >= 0 ? model.cost.input : 0
  const output = typeof model.cost.output === 'number' && Number.isFinite(model.cost.output) && model.cost.output >= 0 ? model.cost.output : 0
  const cacheRead = typeof model.cost.cacheRead === 'number' && Number.isFinite(model.cost.cacheRead) && model.cost.cacheRead >= 0 ? model.cost.cacheRead : 0
  const cacheWrite = typeof model.cost.cacheWrite === 'number' && Number.isFinite(model.cost.cacheWrite) && model.cost.cacheWrite >= 0 ? model.cost.cacheWrite : 0
  if (input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0) {
    return { input, output, cacheRead, cacheWrite }
  }
  return null
}

function safeTraceClone(value: unknown): unknown {
  if (value === null || value === undefined) return value
  try {
    return structuredClone(value)
  } catch {
    try {
      return JSON.parse(JSON.stringify(value))
    } catch {
      return value
    }
  }
}

function isFullCaptureEnabled(sink: AiExchangeTraceSink | undefined): boolean {
  try {
    return sink?.isFullCaptureEnabled?.() === true
  } catch {
    return false
  }
}

function emitTraceRecordSafely(sink: AiExchangeTraceSink, record: AiExchangeCaptureRecord): void {
  try {
    const res = sink.recordExchange(record)
    if (res && typeof (res as Promise<unknown>).catch === 'function') {
      void (res as Promise<unknown>).catch((error) => {
        log.debug('bot AI trace sink rejected', { error })
      })
    }
  } catch (error) {
    log.debug('bot AI trace sink threw', { error })
  }
}

function emitToolCallMetricSafely(sink: AiExchangeTraceSink, record: AiToolCallCaptureRecord): void {
  if (!sink.recordToolCall) return
  try {
    sink.recordToolCall(record)
  } catch (error) {
    log.debug('bot tool call metric sink threw', { error })
  }
}

function statusFromAssistantMessage(
  message: { stopReason?: string; errorMessage?: string } | null | undefined,
  fallbackError?: unknown,
): { status: BotAiExchangeStatus; error: string | null } {
  if (message?.stopReason === 'aborted') {
    return {
      status: 'aborted',
      error: typeof message.errorMessage === 'string' && message.errorMessage.trim() ? message.errorMessage.trim() : null,
    }
  }
  if (message?.stopReason === 'error') {
    return {
      status: 'error',
      error:
        typeof message.errorMessage === 'string' && message.errorMessage.trim()
          ? message.errorMessage.trim()
          : fallbackError instanceof Error
            ? fallbackError.message
            : fallbackError
              ? String(fallbackError)
              : 'The AI request failed.',
    }
  }
  if (fallbackError) {
    const msg = fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
    const isAbort =
      (fallbackError instanceof Error && (fallbackError.name === 'AbortError' || fallbackError.name === 'TimeoutError')) ||
      /aborted|timed out/i.test(msg)
    return { status: isAbort ? 'aborted' : 'error', error: msg }
  }
  return { status: 'ok', error: null }
}

function formatCompletionError(error: unknown): Error {
  if (error instanceof Error) {
    const cause = error.cause
    if (error.message === 'fetch failed' && cause instanceof Error) {
      const sanitizedCause = sanitizeNonLazyAffinityError(cause.message) ?? cause.message
      return new Error(`The AI endpoint could not be reached: ${sanitizedCause}`)
    }
    const hasAffinityInName = typeof error.name === 'string' && containsAffinityToken(error.name)
    const hasAffinityInMessage = typeof error.message === 'string' && containsAffinityToken(error.message)
    const hasAffinityInStack = typeof error.stack === 'string' && containsAffinityToken(error.stack)
    const hasAffinityInCause =
      cause instanceof Error
        ? containsAffinityToken(cause.message) || containsAffinityToken(cause.name)
        : typeof cause === 'string' && containsAffinityToken(cause)
    if (hasAffinityInName || hasAffinityInMessage || hasAffinityInStack || hasAffinityInCause) {
      const safeMessage =
        sanitizeNonLazyAffinityError(error.message) ?? REDACTED_AFFINITY_ERROR_TEXT
      const sanitized = new Error(safeMessage)
      if (!hasAffinityInName && error.name && error.name !== 'Error') {
        sanitized.name = error.name
      }
      return sanitized
    }
    return error
  }
  const raw = String(error)
  return new Error(sanitizeNonLazyAffinityError(raw) ?? 'The AI request failed.')
}

interface AssistantMessageLike {
  role?: string
  stopReason?: string
  errorMessage?: string
  content: ReadonlyArray<{ type: string; text?: string; thinking?: string }>
}

function extractAssistantResult(
  assistant: AssistantMessageLike,
  rawModel: RawModelLike,
  providerNames: ReadonlyMap<string, string>,
  timedOut = false,
): AiCompleteResult {
  if (timedOut || assistant.stopReason === 'aborted') {
    throw new Error(timedOut ? 'The AI request timed out before finishing.' : 'The AI request was aborted.')
  }

  if (assistant.stopReason === 'error') {
    const detail = assistant.errorMessage?.trim() || 'The AI request failed.'
    if (detail === 'fetch failed') throw new Error('The AI endpoint could not be reached.')
    throw new Error(sanitizeNonLazyAffinityError(detail) ?? 'The AI request failed.')
  }

  const text = assistant.content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')

  if (!text.trim()) {
    if (assistant.stopReason === 'length') {
      const hadThinking = assistant.content.some(
        (part) => part.type === 'thinking' && typeof part.thinking === 'string' && part.thinking.trim().length > 0,
      )
      throw new Error(
        hadThinking
          ? "The model reached the server's output limit while reasoning and never answered. Raise the limit on the server, or turn the model's reasoning down."
          : "The model reached the server's output limit without answering. Raise the limit on the server.",
      )
    }
    throw new Error('The model returned an empty answer.')
  }

  return {
    text,
    model: toModelInfo(rawModel, providerNames)!,
    ...(assistant.stopReason === 'length' ? { truncated: true } : {}),
  }
}

function formatCompactTokenCount(tokens: number): string {
  const rounded = Math.max(0, Math.round(tokens))
  if (rounded >= 1_000) {
    return `${(rounded / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  }
  return String(rounded)
}

function formatCompactionEndNotice(result: { tokensBefore?: number; estimatedTokensAfter?: number } | undefined): string {
  const before = typeof result?.tokensBefore === 'number' && result.tokensBefore > 0 ? result.tokensBefore : null
  const after =
    typeof result?.estimatedTokensAfter === 'number' && result.estimatedTokensAfter > 0
      ? result.estimatedTokensAfter
      : null
  if (before !== null && after !== null) {
    return `Compacted conversation (~${formatCompactTokenCount(before)} → ~${formatCompactTokenCount(after)} tokens).`
  }
  if (before !== null) {
    return `Compacted conversation (from ~${formatCompactTokenCount(before)} tokens).`
  }
  return 'Conversation compacted.'
}

/** Map a pi `AgentSessionEvent` into opengit's normalized `AgentChatEvent` stream. */
export function forwardAgentSessionEvent(
  event: AgentSessionEvent,
  emit: (event: AgentChatEvent) => void,
  summarizeTool?: (toolName: string, args: unknown) => string | undefined,
  options?: { captureFullDetails?: boolean },
): void {
  switch (event.type) {
    case 'message_update': {
      const part = event.assistantMessageEvent
      if (part.type === 'text_delta') emit({ type: 'text', delta: part.delta })
      else if (part.type === 'thinking_start') emit({ type: 'thinking_start' })
      else if (part.type === 'thinking_delta') emit({ type: 'thinking', delta: part.delta })
      else if (part.type === 'thinking_end') emit({ type: 'thinking_end' })
      else if (part.type === 'toolcall_start') emit({ type: 'toolcall_start' })
      break
    }
    case 'message_end': {
      const message = event.message as { role?: string; stopReason?: string; errorMessage?: string }
      if (message.role !== 'assistant') break
      emit({ type: 'message_end', error: message.stopReason === 'error' ? (message.errorMessage ?? 'The model failed.') : undefined })
      break
    }
    case 'tool_execution_start': {
      const customSummary = summarizeTool?.(event.toolName, event.args)
      const summary = customSummary !== undefined ? customSummary : toolSummary(event.toolName, event.args)
      const input = toolInput(event.toolName, event.args, summary)
      const raw = options?.captureFullDetails ? serializeToolRawArgs(event.toolName, event.args) : undefined
      emit({
        type: 'tool_start',
        id: event.toolCallId,
        name: event.toolName,
        summary,
        ...(input !== undefined ? { input } : {}),
        ...(raw
          ? {
              rawArgs: raw.text,
              hasRawArgs: true,
              rawArgsTotalChars: raw.totalChars,
              ...(raw.truncated ? { rawArgsTruncated: true } : {}),
            }
          : {}),
      })
      break
    }
    case 'tool_execution_end': {
      const durationMs = (event as { durationMs?: number }).durationMs
      if (options?.captureFullDetails) {
        const fullOut = extractFullToolOutput(event.result)
        emit({
          type: 'tool_end',
          id: event.toolCallId,
          isError: event.isError,
          output: fullOut.text,
          outputTotalChars: fullOut.totalChars,
          ...(fullOut.truncated ? { outputStorageTruncated: true } : {}),
          durationMs,
        })
      } else {
        emit({
          type: 'tool_end',
          id: event.toolCallId,
          isError: event.isError,
          output: toolOutput(event.result),
          durationMs,
        })
      }
      break
    }
    case 'auto_retry_start':
      emit({ type: 'notice', tone: 'info', text: `Retrying (${event.attempt} of ${event.maxAttempts}): ${event.errorMessage}` })
      break
    case 'compaction_start':
      emit({ type: 'notice', tone: 'info', text: COMPACTION_START_NOTICE_TEXT, transient: true })
      break
    case 'compaction_end':
      if (event.aborted) {
        emit({ type: 'notice', tone: 'info', text: 'Compaction cancelled.' })
      } else if (event.errorMessage) {
        emit({ type: 'notice', tone: 'error', text: event.errorMessage })
      } else {
        emit({ type: 'notice', tone: 'info', text: formatCompactionEndNotice(event.result) })
      }
      break
    case 'agent_settled':
      emit({ type: 'settled', aborted: event.aborted })
      break
  }
}

export function wrapAgentCustomTool(
  tool: AgentCustomTool,
  options?: { overrideName?: string; hiddenDeclarations?: readonly string[] },
): ToolDefinition {
  const hidden = options?.hiddenDeclarations
  return {
    name: options?.overrideName ?? tool.name,
    label: tool.label,
    description: tool.description,
    ...(tool.promptSnippet && !options?.overrideName ? { promptSnippet: tool.promptSnippet } : {}),
    parameters: tool.parameters as ToolDefinition['parameters'],
    ...(tool.prepareArguments
      ? { prepareArguments: tool.prepareArguments as ToolDefinition['prepareArguments'] }
      : {}),
    ...(hidden && hidden.length > 0
      ? {
          prepareLoadout: () => ({ hiddenDeclarations: [...hidden] }),
        }
      : {}),
    async execute(toolCallId, params, signal) {
      const input = params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
      const result = await tool.execute(input, signal, toolCallId)
      const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
        { type: 'text', text: result.text },
        ...(result.images ?? []),
      ]
      return {
        content,
        details: result.details ?? {},
        ...(result.isError ? { isError: true } : {}),
      } as ReturnType<ToolDefinition['execute']> extends Promise<infer R> ? R : never
    },
  }
}

/**
 * When a user invokes manual compaction on a short session whose total token count
 * is still smaller than `keepRecentTokens`, derive a smaller temporary keep budget so
 * earlier turns can actually be summarized (keeping the latest turn intact when 2+ turns
 * exist, or falling back to 0 for a single completed turn). Returns `null` when the
 * configured `keepRecentTokens` already applies or there is nothing to compact.
 */
function computeShortSessionKeepRecentTokens(
  sdk: PiSdk,
  branch: SessionEntry[],
  configuredKeepRecentTokens: number,
): number | null {
  if (branch.length === 0 || branch[branch.length - 1]?.type === 'compaction') return null
  const projection = sdk.buildSessionProjection(branch)
  const projectedEntries = projection.entries
  const prevCompactionIndex = projectedEntries.findIndex(
    (entry) => entry.sourceEntry.type === 'compaction' && entry.messages.length > 0,
  )
  const boundaryStart = prevCompactionIndex >= 0 ? prevCompactionIndex + 1 : 0

  let totalTokens = 0
  let visibleCount = 0
  let lastUserIndex = -1
  let visibleBeforeLastUser = 0
  let runningVisible = 0

  for (let i = boundaryStart; i < projectedEntries.length; i++) {
    const entry = projectedEntries[i]
    if (entry.sourceEntry.type === 'compaction') continue
    const convMsgs = entry.messages.filter((m) => m.role !== 'system')
    if (convMsgs.length === 0) continue
    const entryTokens = entry.messages.reduce((sum, m) => sum + sdk.estimateTokens(m), 0)
    totalTokens += entryTokens
    visibleCount++
    if (convMsgs.some((m) => m.role === 'user')) {
      lastUserIndex = i
      visibleBeforeLastUser = runningVisible
    }
    runningVisible++
  }

  if (visibleCount < 2 || totalTokens > configuredKeepRecentTokens) {
    return null
  }

  if (lastUserIndex >= boundaryStart && visibleBeforeLastUser > 0) {
    let lastTurnTokens = 0
    for (let i = lastUserIndex; i < projectedEntries.length; i++) {
      const entry = projectedEntries[i]
      if (entry.sourceEntry.type === 'compaction') continue
      lastTurnTokens += entry.messages.reduce((sum, m) => sum + sdk.estimateTokens(m), 0)
    }
    if (lastTurnTokens > 0 && lastTurnTokens < totalTokens) {
      return lastTurnTokens
    }
  }

  return 0
}

function formatCatalogRefreshError(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause
    if (error.message === 'fetch failed' && cause instanceof Error && cause.message.trim()) {
      return cause.message.trim()
    }
    const msg = error.message.trim()
    if (msg) return msg
  }
  const text = String(error).trim()
  return text || 'Unknown error'
}

function providersConfigFingerprint(providers: readonly AiSettings['providers'][number][]): string {
  return JSON.stringify(providers)
}

function catalogModelsFingerprint(modelsByProvider: ReadonlyMap<string, RawModelLike[]>): string {
  const entries = [...modelsByProvider.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([providerId, models]) => [
      providerId,
      models.map((m) => [
        m.id,
        m.name ?? '',
        Boolean(m.reasoning),
        Boolean(m.input?.includes('image')),
        m.contextWindow ?? 0,
        m.maxTokens ?? 0,
        m.api ?? '',
        m.baseUrl ?? '',
        m.thinkingLevelMap ? JSON.stringify(m.thinkingLevelMap) : '',
      ]),
    ])
  return JSON.stringify(entries)
}

export interface CreatePiBackendOptions {
  /** Directory inside opengit's userData folder for any runtime scratch files (never `~/.pi/agent`). */
  agentDir: () => string
  /** Initial AI settings loaded from disk. */
  initialSettings?: AiSettings
  /** Optional GitHub issue reader used to enrich attached GitHub issues with body and comments. */
  readGitHubIssue?: (repoPath: string, number: number) => Promise<IssueDetails>
  /** Optional platform override (defaults to `process.platform`), used by tests. */
  platform?: NodeJS.Platform
  /** Optional override for Pi's remote model catalog base URL (defaults to Pi's `https://pi.dev`). */
  catalogBaseUrl?: string
  /** Optional timeout in milliseconds for bounded built-in model catalog refresh requests. */
  catalogRefreshTimeoutMs?: number
  /** Optional observer notified whenever built-in catalog refresh status or models change. */
  onCatalogChanged?: (event: AiCatalogChangedEvent) => void
  /**
   * Optional serialized persistence callback invoked when built-in catalog capture/refresh
   * updates `knownBuiltinModels` and/or `disabledModels`. Receives a pure mutator that runs
   * atomically against the latest persisted `AiSettings` and returns the updated `AiSettings`
   * (or `null` when unchanged). Must return the committed `AiSettings`.
   */
  persistCatalogSettings?: (
    mutate: (latest: AiSettings) => AiSettings | null,
  ) => Promise<AiSettings>
  /**
   * Optional reader returning the latest committed `AiSettings` from the settings store.
   * Used inside `syncSettings` so an earlier user update never overwrites a newer catalog
   * persistence write.
   */
  readLatestSettings?: () => Promise<AiSettings>
}

export function createPiBackend(options: CreatePiBackendOptions): AiBackend {
  const runtimePlatform = options.platform ?? process.platform
  const modelsStore = createFileModelsStore(() => path.join(options.agentDir(), 'models-store.json'))
  const affinitySuppressionStore = createAffinitySuppressionStore(() =>
    path.join(options.agentDir(), AFFINITY_SUPPRESSION_FILENAME),
  )
  let sdkPromise: Promise<PiSdk> | null = null
  let runtimePromise: Promise<ModelRuntime> | null = null
  let activeRuntime: ModelRuntime | null = null
  let currentSettings: AiSettings = options.initialSettings ?? DEFAULT_AI_SETTINGS
  let previousAppliedSettings: AiSettings | null = null
  let syncQueue: Promise<void> = Promise.resolve()
  let shutDown = false
  /** Monotonic counter incremented whenever `applySettingsToRuntime` mutates/refreshes the runtime. */
  let runtimeSyncSeq = 0
  /** Fingerprint of `ai.providers` last applied to `ModelRuntime`. */
  let appliedProvidersFingerprint: string | null = null

  const credentialStore = new AppCredentialStore()
  /** Provider ids registered via `runtime.registerProvider`, tracked so removals can unregister cleanly. */
  const registeredProviderIds = new Set<string>()
  /** Provider ids explicitly enabled and usable in app settings. */
  const activeProviderIds = new Set<string>()
  /** Display names for configured providers (and built-ins). */
  const providerNames = new Map<string, string>()
  /** Snapshot of original unmodified built-in catalog models, captured before any user overrides. */
  const builtinCatalogModels = new Map<string, RawModelLike[]>()
  /** Unmodified metadata for each built-in provider from Pi's catalog. */
  const builtinProviderMeta = new Map<string, { name: string; defaultBaseUrl?: string; selectable: boolean }>()
  let catalogSnapshot: AiCatalogProvider[] | null = null
  let catalogStatus: AiCatalogRefreshStatus = {
    state: 'idle',
    refreshing: false,
    lastAttemptAt: null,
    lastSuccessAt: null,
    hasCachedCatalog: false,
    message: null,
    error: null,
  }
  let activeCatalogRefresh: {
    force: boolean
    providers: ReadonlySet<string>
    controller: AbortController
    superseded: boolean
    supersededBy: Promise<AiCatalogRefreshStatus> | null
    promise: Promise<AiCatalogRefreshStatus>
  } | null = null

  const cloneCatalogStatus = (status: AiCatalogRefreshStatus = catalogStatus): AiCatalogRefreshStatus => ({
    ...status,
    ...(status.providerErrors ? { providerErrors: status.providerErrors.map((item) => ({ ...item })) } : {}),
  })

  const emitCatalogChanged = (catalogChanged: boolean): void => {
    try {
      options.onCatalogChanged?.({ status: cloneCatalogStatus(), catalogChanged })
    } catch (error) {
      log.debug('catalog change observer threw', { error })
    }
  }

  const loadSdk = (): Promise<PiSdk> => (sdkPromise ??= import('@earendil-works/pi-coding-agent'))

  function rebuildCatalogSnapshot(): void {
    const builtinDisplayNames = new Map<string, string>()
    for (const [id, meta] of builtinProviderMeta) builtinDisplayNames.set(id, meta.name)

    const catalog: AiCatalogProvider[] = []
    for (const [id, meta] of builtinProviderMeta) {
      const models = builtinCatalogModels.get(id) ?? []
      if (!meta.selectable || models.length === 0) continue
      const defaultBaseUrl = meta.defaultBaseUrl || models[0]?.baseUrl
      const supportsPromptCacheAffinity = models.some((m) => isPromptCacheAffinityApi(m.api))
      catalog.push({
        id,
        name: meta.name,
        ...(defaultBaseUrl ? { defaultBaseUrl } : {}),
        supportsPromptCacheAffinity,
        models: models.map((m) => toModelInfo(m, builtinDisplayNames)!),
      })
    }
    catalog.sort((a, b) => {
      const ai = FEATURED_PROVIDERS.indexOf(a.id)
      const bi = FEATURED_PROVIDERS.indexOf(b.id)
      if (ai >= 0 && bi >= 0) return ai - bi
      if (ai >= 0) return -1
      if (bi >= 0) return 1
      return a.name.localeCompare(b.name)
    })
    catalogSnapshot = catalog
  }

  /**
   * Capture unmodified built-in catalog models from `runtime`.
   * When `providerIds` is supplied (post-refresh), any overridden built-in provider
   * in that set is synchronously unregistered just long enough to read Pi's
   * unmodified built-in catalog; callers MUST immediately call `applySettingsToRuntime`
   * in the same synchronous turn to re-layer user overrides and custom models.
   */
  function captureBuiltinCatalog(runtime: ModelRuntime, providerIds?: readonly string[]): boolean {
    const before = catalogModelsFingerprint(builtinCatalogModels)
    if (!providerIds) {
      builtinCatalogModels.clear()
      builtinProviderMeta.clear()
      for (const provider of runtime.getProviders()) {
        const models = [...(runtime.getModels(provider.id) as unknown as RawModelLike[])]
        const name = provider.name || provider.id
        const hasApiKeyAuth = Boolean((provider as { auth?: { apiKey?: unknown } }).auth?.apiKey)
        const defaultBaseUrl = (provider as { baseUrl?: string }).baseUrl || models[0]?.baseUrl
        builtinCatalogModels.set(provider.id, models)
        builtinProviderMeta.set(provider.id, {
          name,
          ...(defaultBaseUrl ? { defaultBaseUrl } : {}),
          selectable: hasApiKeyAuth && !EXCLUDED_CATALOG_PROVIDERS.has(provider.id),
        })
        providerNames.set(provider.id, name)
      }
    } else {
      for (const id of providerIds) {
        if (!builtinProviderMeta.has(id)) continue
        if (registeredProviderIds.has(id)) {
          try {
            runtime.unregisterProvider(id)
          } catch (error) {
            log.warn('failed to temporarily unregister overridden built-in provider during catalog capture', {
              providerId: id,
              error,
            })
            continue
          }
          registeredProviderIds.delete(id)
        }
        const provider = runtime.getProvider(id)
        const models = [...(runtime.getModels(id) as unknown as RawModelLike[])]
        builtinCatalogModels.set(id, models)
        const existingMeta = builtinProviderMeta.get(id)
        if (existingMeta) {
          const defaultBaseUrl = (provider as { baseUrl?: string } | undefined)?.baseUrl || models[0]?.baseUrl || existingMeta.defaultBaseUrl
          builtinProviderMeta.set(id, {
            ...existingMeta,
            ...(defaultBaseUrl ? { defaultBaseUrl } : {}),
          })
        }
      }
    }
    rebuildCatalogSnapshot()
    return before !== catalogModelsFingerprint(builtinCatalogModels)
  }

  function buildBuiltinCatalogModelIdMap(): Map<string, string[]> {
    const map = new Map<string, string[]>()
    for (const [providerId, models] of builtinCatalogModels) {
      map.set(providerId, models.map((m) => m.id))
    }
    return map
  }

  /**
   * Reconcile `knownBuiltinModels` and `disabledModels` against the captured built-in catalog.
   * MUST only be called from `initRuntime()` or inside a `syncQueue` task so baseline/disabled
   * updates serialize with settings sync and catalog refresh before UIs or callers observe new models.
   */
  async function reconcileBuiltinCatalog(providerIds?: readonly string[]): Promise<boolean> {
    if (shutDown) return false
    const catalogIdsByProvider = buildBuiltinCatalogModelIdMap()
    let mutated = false
    const runMutator = (latest: AiSettings): AiSettings | null => {
      const result = reconcileBuiltinCatalogSettings(latest, catalogIdsByProvider, { providerIds })
      if (result.nextAi) mutated = true
      return result.nextAi
    }
    if (options.persistCatalogSettings) {
      try {
        const committed = await options.persistCatalogSettings(runMutator)
        currentSettings = committed
      } catch (error) {
        log.warn('failed to persist built-in model catalog baseline', { error })
        recordActivityError({ label: 'AI: Persist model catalog baseline', error })
        const fallback = reconcileBuiltinCatalogSettings(currentSettings, catalogIdsByProvider, { providerIds })
        if (fallback.nextAi) {
          currentSettings = fallback.nextAi
          mutated = true
        }
      }
    } else {
      const result = reconcileBuiltinCatalogSettings(currentSettings, catalogIdsByProvider, { providerIds })
      if (result.nextAi) {
        currentSettings = result.nextAi
        mutated = true
      }
    }
    return mutated
  }

  function getKnownBaselineSets(ai: AiSettings): {
    knownSet: ReadonlySet<string> | null
    knownProviders: ReadonlySet<string> | null
  } {
    if (ai.knownBuiltinModels === undefined) {
      return { knownSet: null, knownProviders: null }
    }
    const knownSet = new Set(ai.knownBuiltinModels)
    const knownProviders = new Set<string>()
    for (const key of ai.knownBuiltinModels) {
      const parsed = parseModelRefKey(key)
      if (parsed) knownProviders.add(parsed.provider)
    }
    return { knownSet, knownProviders }
  }

  function isUserAddedModel(ai: AiSettings, ref: AiModelRef): boolean {
    const provider = ai.providers.find((p) => p.id === ref.provider)
    if (!provider) return false
    return provider.models.some((m) => m.id.trim() === ref.id)
  }

  function isBuiltinCatalogModel(ai: AiSettings, ref: AiModelRef): boolean {
    const provider = ai.providers.find((p) => p.id === ref.provider)
    if (!provider || provider.kind !== 'builtin') return false
    return !isUserAddedModel(ai, ref)
  }

  /**
   * Whether `ref` is globally excluded from selectable pickers and automatic resolution.
   * Also acts as a zero-flash guard during an in-flight `runtime.refresh`: if a built-in provider
   * already has an initialized baseline and a model suddenly appears in Pi's `ModelRuntime` before
   * baseline reconciliation completes, never expose it as enabled unless it is user-added.
   */
  function isModelGloballyExcluded(
    ai: AiSettings,
    ref: AiModelRef,
    baseline?: { knownSet: ReadonlySet<string> | null; knownProviders: ReadonlySet<string> | null },
  ): boolean {
    if (isModelDisabled(ai, ref)) return true
    const { knownSet, knownProviders } = baseline ?? getKnownBaselineSets(ai)
    if (knownSet && knownProviders && knownProviders.has(ref.provider) && !knownSet.has(modelRefKey(ref))) {
      if (isBuiltinCatalogModel(ai, ref)) {
        return true
      }
    }
    return false
  }

  const disposedRuntimes = new WeakSet<ModelRuntime>()
  const disposeRuntime = (runtime: ModelRuntime | null): void => {
    if (!runtime || typeof runtime.dispose !== 'function' || disposedRuntimes.has(runtime)) return
    disposedRuntimes.add(runtime)
    void runtime.dispose().catch((error) => {
      log.debug('failed to dispose Pi ModelRuntime on shutdown', { error })
    })
  }

  async function initRuntime(): Promise<ModelRuntime> {
    const sdk = await loadSdk()
    const summary = await modelsStore.inspectSummary().catch(() => ({
      hasCachedCatalog: false,
      lastSuccessAt: null,
      providerIds: [],
    }))
    catalogStatus = {
      ...catalogStatus,
      hasCachedCatalog: summary.hasCachedCatalog,
      lastSuccessAt: catalogStatus.lastSuccessAt ?? summary.lastSuccessAt,
    }

    const runtime = await sdk.ModelRuntime.create({
      credentials: credentialStore as never,
      modelsPath: null,
      modelsStore: modelsStore as never,
      allowModelNetwork: false,
      refreshOnCreate: true,
      ...(options.catalogBaseUrl ? { catalogBaseUrl: options.catalogBaseUrl } : {}),
    })

    if (shutDown) {
      disposeRuntime(runtime)
      return runtime
    }
    activeRuntime = runtime

    // Capture the unmodified built-in catalog (including any cached models restored
    // from OpenGit's profile `agent-runtime/models-store.json`) before applying user overrides.
    captureBuiltinCatalog(runtime)

    // Reconcile the persisted known built-in baseline and auto-disable any newly appearing
    // built-in models (e.g. bundled/cached SDK upgrade, including offline) BEFORE exposing
    // models to callers.
    await reconcileBuiltinCatalog()
    if (shutDown) {
      if (activeRuntime === runtime) activeRuntime = null
      disposeRuntime(runtime)
      return runtime
    }

    await affinitySuppressionStore.ensureLoaded().catch((error) => {
      log.debug('failed to preload affinity suppression store', { error })
    })

    await applySettingsToRuntime(runtime, currentSettings)
    if (shutDown) {
      if (activeRuntime === runtime) activeRuntime = null
      disposeRuntime(runtime)
    }
    return runtime
  }

  const ensureRuntime = async (): Promise<ModelRuntime> => {
    await syncQueue
    if (!runtimePromise) {
      const pending = initRuntime().catch((error) => {
        if (runtimePromise === pending) runtimePromise = null
        throw error
      })
      runtimePromise = pending
    }
    return runtimePromise
  }

  async function applySettingsToRuntime(runtime: ModelRuntime, ai: AiSettings): Promise<void> {
    runtimeSyncSeq++
    const nextKeys = new Map<string, string>()
    const nextRegistered = new Set<string>()
    const nextActive = new Set<string>()

    // Reset display names to built-ins before layering user provider names.
    for (const entry of catalogSnapshot ?? []) providerNames.set(entry.id, entry.name)

    const usableProviders = ai.providers.filter(isProviderUsable)

    // Unregister any previously registered provider that is no longer active.
    const nextUsableIds = new Set(usableProviders.map((p) => p.id))
    for (const oldId of [...registeredProviderIds]) {
      if (!nextUsableIds.has(oldId)) {
        try {
          runtime.unregisterProvider(oldId)
        } catch (error) {
          log.warn('failed to unregister removed provider', { providerId: oldId, error })
        }
        registeredProviderIds.delete(oldId)
      }
    }

    for (const provider of usableProviders) {
      providerNames.set(provider.id, provider.name || provider.id)
      if (provider.kind === 'builtin') {
        const baseModels = builtinCatalogModels.get(provider.id)
        if (!baseModels) {
          log.warn('unknown built-in provider in settings; skipping', { providerId: provider.id })
          continue
        }
        nextKeys.set(provider.id, provider.apiKey.trim())
        const baseUrl = provider.baseUrl?.trim().replace(/\/+$/, '') || undefined
        const headers = escapeHeaders(provider.headers)
        const extraModels = provider.models.filter((m) => m.id.trim().length > 0)
        const affinityMode = effectivePromptCacheAffinity(provider)
        const hasAffinityOverride =
          affinityMode !== 'auto' && baseModels.some((m) => isPromptCacheAffinityApi(m.api))

        if (baseUrl || headers || extraModels.length > 0 || hasAffinityOverride) {
          const config: ProviderConfig = {
            ...(baseUrl ? { baseUrl } : {}),
            ...(headers ? { headers } : {}),
          }
          if (extraModels.length > 0 || hasAffinityOverride) {
            // `registerProvider` replaces the model list when `models` is provided,
            // so preserve the built-in catalog and merge user-added models on top.
            const defaultApi = baseModels[0]?.api
            const defaultBaseUrl = baseUrl ?? baseModels[0]?.baseUrl
            const merged = new Map<string, NonNullable<ProviderConfig['models']>[number]>()
            for (const m of baseModels) {
              merged.set(m.id, builtinModelToConfig(m, { baseUrl, affinityMode }))
            }
            for (const m of extraModels) {
              merged.set(
                m.id.trim(),
                customModelConfig(m, {
                  providerKind: 'builtin',
                  api: defaultApi,
                  baseUrl: defaultBaseUrl,
                  affinityMode,
                }),
              )
            }
            config.models = [...merged.values()]
          }
          try {
            runtime.registerProvider(provider.id, config)
            nextRegistered.add(provider.id)
          } catch (error) {
            log.warn('failed to apply built-in provider overrides', { providerId: provider.id, error })
            continue
          }
        } else if (registeredProviderIds.has(provider.id)) {
          runtime.unregisterProvider(provider.id)
          registeredProviderIds.delete(provider.id)
        }
        nextActive.add(provider.id)
      } else {
        const baseUrl = provider.baseUrl?.trim().replace(/\/+$/, '')
        const models = provider.models.filter((m) => m.id.trim().length > 0)
        if (!baseUrl || models.length === 0) continue
        const api = provider.api ?? 'openai-completions'
        const affinityMode = effectivePromptCacheAffinity(provider)
        // Keyless local servers (Ollama, LM Studio, etc.) still need a non-empty placeholder for SDK clients.
        nextKeys.set(provider.id, provider.apiKey.trim() || 'unused')
        const headers = escapeHeaders(provider.headers)
        try {
          runtime.registerProvider(provider.id, {
            name: provider.name || provider.id,
            baseUrl,
            api,
            ...(headers ? { headers } : {}),
            models: models.map((m) =>
              customModelConfig(m, {
                providerKind: 'custom',
                api,
                baseUrl,
                affinityMode,
              }),
            ),
          })
          nextRegistered.add(provider.id)
          nextActive.add(provider.id)
        } catch (error) {
          log.warn('failed to register custom provider', { providerId: provider.id, error })
        }
      }
    }

    registeredProviderIds.clear()
    for (const id of nextRegistered) registeredProviderIds.add(id)
    activeProviderIds.clear()
    for (const id of nextActive) activeProviderIds.add(id)

    credentialStore.replace(nextKeys)
    await runtime.refresh({ allowNetwork: false })

    const builtinDefaultBaseUrls = new Map<string, string>()
    const builtinModelApis = new Map<string, Map<string, string>>()
    for (const [providerId, meta] of builtinProviderMeta) {
      if (meta.defaultBaseUrl) builtinDefaultBaseUrls.set(providerId, meta.defaultBaseUrl)
      const apiMap = new Map<string, string>()
      for (const m of builtinCatalogModels.get(providerId) ?? []) {
        if (m.api) apiMap.set(m.id, m.api)
      }
      builtinModelApis.set(providerId, apiMap)
    }
    await affinitySuppressionStore
      .reconcileWithSettings(ai, previousAppliedSettings, {
        defaultBaseUrls: builtinDefaultBaseUrls,
        modelApis: builtinModelApis,
      })
      .catch((error) => {
        log.debug('failed to reconcile affinity suppression store', { error })
      })
    previousAppliedSettings = ai

    appliedProvidersFingerprint = providersConfigFingerprint(ai.providers)
    runtimeSyncSeq++
  }

  function getAppModels(runtime: ModelRuntime, opts?: { includeDisabled?: boolean }): RawModelLike[] {
    const includeDisabled = Boolean(opts?.includeDisabled)
    const baseline = includeDisabled ? undefined : getKnownBaselineSets(currentSettings)
    const models: RawModelLike[] = []
    for (const provider of currentSettings.providers) {
      if (!activeProviderIds.has(provider.id)) continue
      const providerModels = runtime.getModels(provider.id) as unknown as RawModelLike[]
      for (const model of providerModels) {
        if (!includeDisabled && isModelGloballyExcluded(currentSettings, model, baseline)) continue
        models.push(model)
      }
    }
    return models
  }

  const configuredChatModel = (): AiModelRef | null =>
    isExplicitModelRef(currentSettings.chatModel) ? currentSettings.chatModel : null

  const configuredDefaultReasoningEffort = (): AiReasoningEffort =>
    effectiveAiReasoningEffort(currentSettings)

  const configuredShellTool = (): AiWindowsShellTool =>
    effectivePiShellTool(currentSettings, runtimePlatform)

  function resolveReasoningForModel(rawModel: RawModelLike, requested?: AiReasoningEffort | null): AiReasoningEffort {
    return clampReasoningEffort(requested ?? configuredDefaultReasoningEffort(), supportedReasoningLevels(rawModel))
  }

  function resolveRawModel(runtime: ModelRuntime, preferred?: AiModelRef | null, skipChatDisabled = false): RawModelLike | null {
    const baseline = getKnownBaselineSets(currentSettings)
    const candidates: Array<AiModelRef | null | undefined> = [preferred, currentSettings.defaultModel]
    for (const ref of candidates) {
      if (!ref || !activeProviderIds.has(ref.provider)) continue
      if (isModelGloballyExcluded(currentSettings, ref, baseline)) continue
      if (skipChatDisabled && isChatModelDisabled(currentSettings, ref)) continue
      const found = runtime.getModel(ref.provider, ref.id) as unknown as RawModelLike | undefined
      if (found) return found
    }
    const models = getAppModels(runtime)
    return (skipChatDisabled ? models.find((model) => !isChatModelDisabled(currentSettings, model)) : models[0]) ?? null
  }

  async function syncSettings(ai: AiSettings): Promise<void> {
    if (shutDown) return
    const task = syncQueue.then(async () => {
      if (shutDown) return
      if (options.readLatestSettings) {
        try {
          currentSettings = await options.readLatestSettings()
        } catch {
          currentSettings = ai
        }
      } else {
        currentSettings = ai
      }
      const pendingRuntime = runtimePromise
      if (!pendingRuntime || shutDown) return
      const runtime = await pendingRuntime
      if (shutDown) return
      // Seed initial built-in models for any newly configured/enabled built-in provider
      // before any subsequent catalog refresh runs.
      await reconcileBuiltinCatalog()
      if (shutDown) return
      const nextFingerprint = providersConfigFingerprint(currentSettings.providers)
      if (appliedProvidersFingerprint === nextFingerprint) return
      await applySettingsToRuntime(runtime, currentSettings)
    })
    syncQueue = task.catch((error) => {
      log.error('failed to sync AI settings', { error })
      recordActivityError({ label: 'AI: Sync settings', error })
    })
    await task
  }

  async function listCatalogProviders(): Promise<AiCatalogProvider[]> {
    await ensureRuntime()
    return catalogSnapshot ?? []
  }

  async function getCatalogRefreshStatus(): Promise<AiCatalogRefreshStatus> {
    await ensureRuntime()
    return cloneCatalogStatus()
  }

  async function refreshModelCatalog(refreshOptions: RefreshModelCatalogOptions = {}): Promise<AiCatalogRefreshStatus> {
    if (shutDown) return cloneCatalogStatus()
    const force = Boolean(refreshOptions.force)
    const runtime = await ensureRuntime()
    if (shutDown) return cloneCatalogStatus()

    const configuredBuiltins = currentSettings.providers
      .filter((p) => p.kind === 'builtin' && isProviderUsable(p) && builtinCatalogModels.has(p.id))
      .map((p) => p.id)
    const configuredBuiltinSet = new Set(configuredBuiltins)

    const requested = refreshOptions.providers ? new Set(refreshOptions.providers) : null
    const requestedTargetProviders = requested
      ? configuredBuiltins.filter((id) => requested.has(id))
      : configuredBuiltins

    if (requestedTargetProviders.length === 0) {
      if (force) {
        catalogStatus = {
          state: 'idle',
          refreshing: false,
          lastAttemptAt: Date.now(),
          lastSuccessAt: catalogStatus.lastSuccessAt,
          hasCachedCatalog: catalogStatus.hasCachedCatalog,
          message: 'No built-in providers configured to refresh.',
          error: null,
        }
        emitCatalogChanged(false)
      }
      return cloneCatalogStatus()
    }

    if (process.env.PI_OFFLINE !== undefined) {
      if (force) {
        const offlineError = catalogStatus.hasCachedCatalog
          ? 'Offline mode is active (PI_OFFLINE). Using cached built-in models.'
          : 'Offline mode is active (PI_OFFLINE). Using bundled built-in models.'
        catalogStatus = {
          state: 'error',
          refreshing: false,
          lastAttemptAt: Date.now(),
          lastSuccessAt: catalogStatus.lastSuccessAt,
          hasCachedCatalog: catalogStatus.hasCachedCatalog,
          message: offlineError,
          error: offlineError,
        }
        emitCatalogChanged(false)
      }
      return cloneCatalogStatus()
    }

    let effectiveForce = force
    let effectiveTargetProviders = [...requestedTargetProviders]
    let supersededRefresh: typeof activeCatalogRefresh = null

    if (activeCatalogRefresh) {
      const coversAllTargets = effectiveTargetProviders.every((id) => activeCatalogRefresh!.providers.has(id))
      if (!effectiveForce && coversAllTargets) {
        return activeCatalogRefresh.promise
      }
      if (effectiveForce && activeCatalogRefresh.force && coversAllTargets) {
        return activeCatalogRefresh.promise
      }
      // Merge still-configured built-in providers from the superseded refresh and
      // preserve `force` semantics so neither earlier providers nor a forced check
      // are silently dropped when refreshes overlap.
      effectiveForce = effectiveForce || activeCatalogRefresh.force
      const mergedProviders = new Set<string>(effectiveTargetProviders)
      for (const prevId of activeCatalogRefresh.providers) {
        if (configuredBuiltinSet.has(prevId)) mergedProviders.add(prevId)
      }
      effectiveTargetProviders = [...mergedProviders]
      supersededRefresh = activeCatalogRefresh
    }

    const controller = new AbortController()
    const timeoutMs = Math.max(
      100,
      refreshOptions.timeoutMs ?? options.catalogRefreshTimeoutMs ?? DEFAULT_CATALOG_REFRESH_TIMEOUT_MS,
    )
    const deadlineAt = Date.now() + timeoutMs
    let timedOut = false

    const refreshEntry: NonNullable<typeof activeCatalogRefresh> = {
      force: effectiveForce,
      providers: new Set(effectiveTargetProviders),
      controller,
      superseded: false,
      supersededBy: null,
      promise: Promise.resolve(cloneCatalogStatus()),
    }

    const run = (async (): Promise<AiCatalogRefreshStatus> => {
      catalogStatus = {
        ...catalogStatus,
        state: 'refreshing',
        refreshing: true,
        message: 'Refreshing built-in model catalog…',
        error: null,
        providerErrors: undefined,
      }
      emitCatalogChanged(false)

      const timer = setTimeout(() => {
        timedOut = true
        controller.abort(new Error(`Model catalog refresh timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      const MAX_SYNC_RETRIES = 5
      let syncRetries = 0
      let interruptedWithoutCompletion = false
      let attemptProviders = [...effectiveTargetProviders]
      let resultErrors: ReadonlyMap<string, Error> = new Map()
      let aborted = false
      let unexpectedError: unknown = null

      try {
        while (true) {
          await syncQueue
          if (shutDown || refreshEntry.superseded || timedOut || controller.signal.aborted) break

          const stillConfigured = new Set(
            currentSettings.providers
              .filter((p) => p.kind === 'builtin' && isProviderUsable(p) && builtinCatalogModels.has(p.id))
              .map((p) => p.id),
          )
          attemptProviders = attemptProviders.filter((id) => stillConfigured.has(id))
          if (attemptProviders.length === 0) {
            resultErrors = new Map()
            aborted = false
            break
          }

          if (deadlineAt - Date.now() <= 0) {
            timedOut = true
            break
          }

          const seqBefore = runtimeSyncSeq
          try {
            const result = await runtime.refresh({
              allowNetwork: true,
              force: effectiveForce,
              providers: attemptProviders,
              signal: controller.signal,
            })
            resultErrors = result.errors
            aborted = result.aborted
          } catch (error) {
            unexpectedError = error
            break
          }

          if (shutDown || refreshEntry.superseded || timedOut || controller.signal.aborted) break

          // Pi SDK's `applySettingsToRuntime()` -> `runtime.refresh({ allowNetwork: false })`
          // calls `clearProviders()` -> `supersedeProviderRefresh()`, which silently aborts
          // an in-flight network refresh while returning `{ aborted: false, errors: Map(0) }`.
          // Detect that via `runtimeSyncSeq` and retry within the remaining timeout budget.
          if (runtimeSyncSeq !== seqBefore) {
            if (syncRetries < MAX_SYNC_RETRIES && deadlineAt - Date.now() > 0) {
              syncRetries++
              continue
            }
            interruptedWithoutCompletion = true
            break
          }

          break
        }
      } finally {
        clearTimeout(timer)
      }

      if (refreshEntry.supersededBy) {
        return refreshEntry.supersededBy
      }
      if (shutDown || refreshEntry.superseded) {
        return cloneCatalogStatus()
      }

      // Synchronize refreshed built-in models (if any provider succeeded or updated)
      // while preserving all user overrides, custom models, and custom providers.
      // Reconcile baseline + auto-disable newly discovered built-in models BEFORE
      // re-applying runtime overrides or emitting catalog notifications.
      let catalogChanged = false
      let baselineChanged = false
      const succeededProviders = attemptProviders.filter((id) => !resultErrors.has(id))
      if (!unexpectedError && !interruptedWithoutCompletion && (succeededProviders.length > 0 || !aborted)) {
        const providersToCapture = timedOut ? attemptProviders : succeededProviders
        if (providersToCapture.length > 0) {
          const task = syncQueue.then(async () => {
            if (shutDown) return
            const needsReapply = providersToCapture.some((id) => registeredProviderIds.has(id))
            const changed = captureBuiltinCatalog(runtime, providersToCapture)
            catalogChanged = changed
            baselineChanged = await reconcileBuiltinCatalog(providersToCapture)
            if (needsReapply || changed) {
              await applySettingsToRuntime(runtime, currentSettings)
            }
          })
          syncQueue = task.catch((error) => {
            log.error('failed to apply refreshed built-in model catalog', { error })
            recordActivityError({ label: 'AI: Apply refreshed model catalog', error })
          })
          await task
        }
      }

      if (refreshEntry.supersededBy) {
        return refreshEntry.supersededBy
      }
      if (shutDown || refreshEntry.superseded) {
        return cloneCatalogStatus()
      }

      const now = Date.now()
      const summary = await modelsStore.inspectSummary().catch(() => ({
        hasCachedCatalog: catalogStatus.hasCachedCatalog,
        lastSuccessAt: catalogStatus.lastSuccessAt,
        providerIds: [],
      }))
      const fallbackLabel = summary.hasCachedCatalog ? 'cached' : 'bundled'

      const providerErrors: AiCatalogRefreshProviderError[] = []
      for (const [providerId, err] of resultErrors.entries()) {
        providerErrors.push({
          providerId,
          providerName: providerNames.get(providerId) ?? providerId,
          message: formatCatalogRefreshError(err),
        })
      }

      if (timedOut || (aborted && !refreshEntry.superseded && !shutDown)) {
        const message = `Model catalog refresh timed out. Using ${fallbackLabel} built-in models.`
        log.warn('built-in model catalog refresh timed out', { timeoutMs, providers: attemptProviders })
        catalogStatus = {
          state: 'error',
          refreshing: false,
          lastAttemptAt: now,
          lastSuccessAt: catalogStatus.lastSuccessAt ?? summary.lastSuccessAt,
          hasCachedCatalog: summary.hasCachedCatalog,
          message,
          error: message,
          ...(providerErrors.length > 0 ? { providerErrors } : {}),
        }
      } else if (interruptedWithoutCompletion) {
        const message = `Built-in model catalog refresh was interrupted by settings changes. Using ${fallbackLabel} built-in models.`
        log.warn('built-in model catalog refresh interrupted by concurrent settings sync', { providers: attemptProviders })
        catalogStatus = {
          state: 'error',
          refreshing: false,
          lastAttemptAt: now,
          lastSuccessAt: catalogStatus.lastSuccessAt ?? summary.lastSuccessAt,
          hasCachedCatalog: summary.hasCachedCatalog,
          message,
          error: message,
        }
      } else if (unexpectedError) {
        const detail = formatCatalogRefreshError(unexpectedError)
        const message = `Could not refresh built-in model catalog (${detail}). Using ${fallbackLabel} built-in models.`
        log.warn('built-in model catalog refresh failed', { error: unexpectedError, providers: attemptProviders })
        catalogStatus = {
          state: 'error',
          refreshing: false,
          lastAttemptAt: now,
          lastSuccessAt: catalogStatus.lastSuccessAt ?? summary.lastSuccessAt,
          hasCachedCatalog: summary.hasCachedCatalog,
          message,
          error: message,
        }
      } else if (providerErrors.length > 0) {
        const message =
          providerErrors.length === 1
            ? `Could not refresh ${providerErrors[0].providerName} catalog (${providerErrors[0].message}). Using ${fallbackLabel} models.`
            : `Could not refresh ${providerErrors.length} provider catalogs (${providerErrors.map((e) => e.providerName).join(', ')}). Using ${fallbackLabel} models.`
        log.warn('built-in model catalog refresh failed for providers', { providerErrors })
        catalogStatus = {
          state: 'error',
          refreshing: false,
          lastAttemptAt: now,
          lastSuccessAt: succeededProviders.length > 0 ? now : (catalogStatus.lastSuccessAt ?? summary.lastSuccessAt),
          hasCachedCatalog: summary.hasCachedCatalog,
          message,
          error: message,
          providerErrors,
        }
      } else if (attemptProviders.length === 0) {
        catalogStatus = {
          state: 'idle',
          refreshing: false,
          lastAttemptAt: now,
          lastSuccessAt: catalogStatus.lastSuccessAt ?? summary.lastSuccessAt,
          hasCachedCatalog: summary.hasCachedCatalog,
          message: 'No built-in providers configured to refresh.',
          error: null,
        }
      } else {
        const message = catalogChanged ? 'Built-in model catalog updated.' : 'Built-in model catalog is up to date.'
        catalogStatus = {
          state: 'ready',
          refreshing: false,
          lastAttemptAt: now,
          lastSuccessAt: now,
          hasCachedCatalog: summary.hasCachedCatalog,
          message,
          error: null,
        }
      }

      emitCatalogChanged(catalogChanged || baselineChanged)
      return cloneCatalogStatus()
    })().finally(() => {
      if (activeCatalogRefresh === refreshEntry) {
        activeCatalogRefresh = null
      }
    })

    refreshEntry.promise = run
    activeCatalogRefresh = refreshEntry
    if (supersededRefresh) {
      supersededRefresh.superseded = true
      supersededRefresh.supersededBy = run
      supersededRefresh.controller.abort(new Error('Superseded by newer catalog refresh'))
    }
    return run
  }

  async function listAvailableModels(): Promise<AgentModelInfo[]> {
    const runtime = await ensureRuntime()
    return getAppModels(runtime)
      .map((model) => toModelInfo(model, providerNames))
      .filter((model): model is AgentModelInfo => model !== null)
  }

  async function listManageableModels(): Promise<AgentModelInfo[]> {
    const runtime = await ensureRuntime()
    const baseline = getKnownBaselineSets(currentSettings)
    const models: AgentModelInfo[] = []
    for (const rawModel of getAppModels(runtime, { includeDisabled: true })) {
      const info = toModelInfo(rawModel, providerNames)
      if (!info) continue
      models.push({
        ...info,
        disabled: isModelGloballyExcluded(currentSettings, rawModel, baseline),
        isBuiltinCatalog: isBuiltinCatalogModel(currentSettings, rawModel),
      })
    }
    return models
  }

  async function listChatModels(): Promise<AgentModelInfo[]> {
    const models = await listAvailableModels()
    return models.filter((model) => !isChatModelDisabled(currentSettings, model))
  }

  async function resolveModel(preferred?: AiModelRef | null): Promise<AgentModelInfo | null> {
    const runtime = await ensureRuntime()
    return toModelInfo(resolveRawModel(runtime, preferred), providerNames)
  }

  function requireRawModel(runtime: ModelRuntime, model?: AiModelRef): RawModelLike {
    const excluded = model ? isModelGloballyExcluded(currentSettings, model) : false
    const rawModel = model
      ? activeProviderIds.has(model.provider) && !excluded
        ? (runtime.getModel(model.provider, model.id) as unknown as RawModelLike | undefined)
        : undefined
      : resolveRawModel(runtime)
    if (!rawModel) {
      if (model && activeProviderIds.has(model.provider) && excluded) {
        throw new Error(`The model ${model.provider}/${model.id} is disabled in Preferences › AI.`)
      }
      throw new Error(
        model
          ? `The model ${model.provider}/${model.id} is not configured.`
          : 'No AI model is configured. Add a provider and model in Preferences › AI.',
      )
    }
    return rawModel
  }

  function prepareSessionAffinityCapture(params: {
    model: SessionModel
    options: SessionStreamOptions
    isCompaction: boolean
    wrapBaseOptions?: (opts: SessionStreamOptions) => SessionStreamOptions
    onAffinityDiagnostics?: (diagnostics: BotAiExchangeAffinityDiagnostics) => void
  }): SessionRequestCapture {
    const modelLike = params.model as unknown as RawModelLike | undefined
    const providerConfig = modelLike?.provider
      ? currentSettings.providers.find((p) => p.id === modelLike.provider)
      : undefined
    const mode = effectivePromptCacheAffinity(providerConfig)
    const suppressionKey =
      modelLike?.provider && modelLike?.id && isPromptCacheAffinityApi(modelLike.api)
        ? {
            providerId: modelLike.provider,
            baseUrl: modelLike.baseUrl ?? '',
            api: modelLike.api,
            modelId: modelLike.id,
          }
        : null
    const suppression = suppressionKey ? affinitySuppressionStore.lookup(suppressionKey, mode) : null
    const plan = planRequestAffinity({
      model: modelLike,
      provider: providerConfig,
      options: params.options,
      isCompaction: params.isCompaction,
      suppression,
    })

    const diagnostics: BotAiExchangeAffinityDiagnostics = {
      ...plan.diagnostics,
      ...(plan.diagnostics.affinityHeadersSent
        ? { affinityHeadersSent: [...plan.diagnostics.affinityHeadersSent] }
        : {}),
    }
    const publishDiagnostics = (): void => {
      try {
        params.onAffinityDiagnostics?.({
          ...diagnostics,
          ...(diagnostics.affinityHeadersSent ? { affinityHeadersSent: [...diagnostics.affinityHeadersSent] } : {}),
        })
      } catch {
        // Diagnostics must never interfere with requests.
      }
    }
    publishDiagnostics()

    const wrapBase = params.wrapBaseOptions ?? ((opts: SessionStreamOptions) => opts)

    if (plan.suppressRequest) {
      return {
        model: withAffinityDisabledModel(params.model as unknown as { api?: string; compat?: unknown }) as SessionModel,
        options: wrapBase(withAffinityDisabledOptions(params.options)),
      }
    }

    if (!plan.willSendAffinity) {
      return {
        model: params.model,
        options: wrapBase(params.options),
      }
    }

    // Wrap base transport options once per logical request so BotAiHttpCaptureRecorder
    // records Attempt 1 and Attempt 2 cleanly on the same exchange without double-wrapping.
    const baseWrappedOptions = wrapBase(params.options)
    let attempt1HttpStatus: number | null = null
    const recordAttempt1Status = (value: unknown): void => {
      try {
        const status =
          value && typeof value === 'object' && 'status' in value
            ? (value as { status?: unknown }).status
            : null
        if (typeof status === 'number' && Number.isFinite(status)) {
          attempt1HttpStatus = Math.floor(status)
        }
      } catch {
        // Best-effort status observation.
      }
    }

    const baseFetch = baseWrappedOptions?.fetch ?? globalThis.fetch
    const spyFetch: typeof fetch = function (this: unknown, input: unknown, init?: unknown) {
      const result = Reflect.apply(baseFetch, this, [input, init]) as ReturnType<typeof fetch>
      return Promise.resolve(result).then((response) => {
        recordAttempt1Status(response)
        return response
      })
    } as typeof fetch
    const origOnResponse = baseWrappedOptions?.onResponse
    const spyOnResponse = function (this: unknown, response: unknown, ...args: unknown[]) {
      recordAttempt1Status(response)
      return origOnResponse ? Reflect.apply(origOnResponse, this, [response, ...args]) : undefined
    }

    const attempt1Options: SessionStreamOptions = {
      ...(baseWrappedOptions ?? {}),
      fetch: spyFetch,
      onResponse: spyOnResponse as NonNullable<SessionStreamOptions>['onResponse'],
    }

    return {
      model: params.model,
      options: attempt1Options,
      fallback: {
        getAttempt1HttpStatus: () => attempt1HttpStatus,
        prepareRetry: (origModel) => ({
          model: withAffinityDisabledModel(origModel as unknown as { api?: string; compat?: unknown }) as SessionModel,
          options: withAffinityDisabledOptions(baseWrappedOptions),
        }),
        onFallbackTriggered: (match) => {
          diagnostics.reason = match.httpStatus === 422 ? 'rejected_422' : 'rejected_400'
          diagnostics.matchedToken = match.matchedToken
          diagnostics.rejectedStatus = match.httpStatus
          diagnostics.retriedWithoutAffinity = true
          diagnostics.learnedSuppression = true
          diagnostics.status = 'fallback_failed'
          publishDiagnostics()
          if (plan.key) {
            void affinitySuppressionStore.record({
              ...plan.key,
              mode: plan.mode,
              httpStatus: match.httpStatus,
              matchedToken: match.matchedToken,
            })
          }
        },
        onFallbackSettled: (succeeded) => {
          diagnostics.status = succeeded ? 'fallback_succeeded' : 'fallback_failed'
          publishDiagnostics()
        },
      },
    }
  }

  async function complete(req: AiCompleteOptions): Promise<AiCompleteResult> {
    const runtime = await ensureRuntime()
    const rawModel = requireRawModel(runtime, req.model)
    const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const effectiveReasoning = resolveReasoningForModel(rawModel, req.reasoningEffort)
    const reasoning = effectiveReasoning === 'off' ? undefined : effectiveReasoning
    const startedAt = Date.now()
    const userContent = req.images?.length
      ? [{ type: 'text' as const, text: req.prompt }, ...req.images]
      : req.prompt
    const trace = (() => {
      if (!req.trace) return undefined
      try {
        return req.trace.sink.isEnabled?.() !== false ? req.trace : undefined
      } catch {
        return undefined
      }
    })()
    const completeModelPricing = extractModelPricing(rawModel)
    const completeActiveLineage = trace?.sink.getActiveLineage?.() ?? null
    const canonicalContext = trace
      ? safeTraceClone({
          systemPrompt: req.system,
          messages: [{ role: 'user', content: userContent, timestamp: startedAt }],
        })
      : null
    let providerPayload: unknown | null = null
    const httpStatuses: BotAiExchangeAttempt[] = []
    const httpCaptureTarget: BotAiHttpCaptureTarget = { httpStatuses, httpHeaders: null }
    const captureHttpHeaders = Boolean(trace && isFullCaptureEnabled(trace.sink))
    const httpCapture = trace
      ? new BotAiHttpCaptureRecorder(httpCaptureTarget, () => isFullCaptureEnabled(trace.sink))
      : null
    if (httpCapture && captureHttpHeaders) {
      const providerConfig = currentSettings.providers.find((p) => p.id === rawModel.provider)
      const completeAffinityPlan = planRequestAffinity({
        model: rawModel,
        provider: providerConfig,
        options: {},
        isCompaction: false,
      })
      httpCapture.setAffinity(completeAffinityPlan.diagnostics)
    }
    const observingFetch =
      httpCapture && shouldObserveHttpFetch(rawModel.api, captureHttpHeaders)
        ? httpCapture.wrapFetch(globalThis.fetch)
        : undefined
    let assistant: unknown = null
    let thrownError: unknown = null

    const completeModel = isPromptCacheAffinityApi(rawModel.api)
      ? withAffinityDisabledModel(rawModel as RawModelLike & { headers?: Record<string, string | null> })
      : rawModel
    const completeBaseOptions: SessionStreamOptions = {
      signal: AbortSignal.timeout(timeoutMs),
      maxRetries: 0,
      ...(reasoning ? { reasoning } : {}),
      ...(req.temperature !== undefined && !rawModel.reasoning ? { temperature: req.temperature } : {}),
      ...(observingFetch ? { fetch: observingFetch } : {}),
      ...(trace
        ? {
            onPayload: (payload: unknown) => {
              try {
                providerPayload = safeTraceClone(payload)
              } catch {
                // Read-only capture must never interfere with the request.
              }
              return undefined
            },
            onResponse: (response: { status?: unknown; headers?: unknown }) => {
              httpCapture?.onResponse(response)
            },
          }
        : {}),
    }
    const completeOptions = isPromptCacheAffinityApi(rawModel.api)
      ? withAffinityDisabledOptions(completeBaseOptions)
      : completeBaseOptions

    try {
      assistant = await runtime.completeSimple(
        completeModel as never,
        {
          systemPrompt: req.system,
          messages: [{ role: 'user', content: userContent, timestamp: startedAt }],
        },
        completeOptions,
      )
    } catch (error) {
      thrownError = formatCompletionError(error)
      if (trace) {
        const completedAt = Date.now()
        const { status, error: errMsg } = statusFromAssistantMessage(null, thrownError)
        emitTraceRecordSafely(trace.sink, {
          source: trace.source,
          provider: rawModel.provider,
          model: rawModel.id,
          api: rawModel.api ?? null,
          reasoningLevel: effectiveReasoning,
          status,
          createdAt: startedAt,
          completedAt,
          durationMs: Math.max(0, completedAt - startedAt),
          httpStatuses,
          httpHeaders: trace && isFullCaptureEnabled(trace.sink) ? httpCaptureTarget.httpHeaders : null,
          canonicalContext,
          providerPayload,
          response: null,
          error: errMsg,
          activeLineage: completeActiveLineage,
          modelPricing: completeModelPricing,
          ...(trace.imageLabels?.length ? { imageLabels: trace.imageLabels } : {}),
        })
      }
      throw thrownError
    }

    let extractedError: unknown = null
    try {
      const result = extractAssistantResult(assistant as unknown as AssistantMessageLike, rawModel, providerNames)
      if (trace) {
        const completedAt = Date.now()
        const msg = assistant as Record<string, unknown> | null
        emitTraceRecordSafely(trace.sink, {
          source: trace.source,
          provider: typeof msg?.provider === 'string' ? msg.provider : rawModel.provider,
          model: typeof msg?.model === 'string' ? msg.model : rawModel.id,
          api: typeof msg?.api === 'string' ? msg.api : (rawModel.api ?? null),
          reasoningLevel: effectiveReasoning,
          status: 'ok',
          createdAt: startedAt,
          completedAt,
          durationMs: Math.max(0, completedAt - startedAt),
          httpStatuses,
          httpHeaders: trace && isFullCaptureEnabled(trace.sink) ? httpCaptureTarget.httpHeaders : null,
          canonicalContext,
          providerPayload,
          response: safeTraceClone(assistant),
          error: null,
          activeLineage: completeActiveLineage,
          modelPricing: completeModelPricing,
          ...(trace.imageLabels?.length ? { imageLabels: trace.imageLabels } : {}),
        })
      }
      return result
    } catch (error) {
      extractedError = error
      if (trace) {
        const completedAt = Date.now()
        const msg = assistant as (AssistantMessageLike & Record<string, unknown>) | null
        const { status, error: errMsg } = statusFromAssistantMessage(msg, extractedError)
        emitTraceRecordSafely(trace.sink, {
          source: trace.source,
          provider: typeof msg?.provider === 'string' ? msg.provider : rawModel.provider,
          model: typeof msg?.model === 'string' ? msg.model : rawModel.id,
          api: typeof msg?.api === 'string' ? msg.api : (rawModel.api ?? null),
          reasoningLevel: effectiveReasoning,
          status,
          createdAt: startedAt,
          completedAt,
          durationMs: Math.max(0, completedAt - startedAt),
          httpStatuses,
          httpHeaders: trace && isFullCaptureEnabled(trace.sink) ? httpCaptureTarget.httpHeaders : null,
          canonicalContext,
          providerPayload,
          response: safeTraceClone(assistant),
          error: errMsg,
          activeLineage: completeActiveLineage,
          modelPricing: completeModelPricing,
          ...(trace.imageLabels?.length ? { imageLabels: trace.imageLabels } : {}),
        })
      }
      throw error
    }
  }

  async function runReadOnlyTask(req: AiReadOnlyTaskOptions): Promise<AiCompleteResult> {
    const sdk = await loadSdk()
    const runtime = await ensureRuntime()
    const rawModel = requireRawModel(runtime, req.model)
    const maxToolCalls = req.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS
    const timeoutMs = req.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS

    let toolCalls = 0
    let timedOut = false

    const guardExtension: ExtensionFactory = (agentExt) => {
      agentExt.on('tool_call', async (event) => {
        if (!READ_ONLY_TASK_TOOL_SET.has(event.toolName)) {
          return { block: true, reason: `Tool "${event.toolName}" is not allowed in read-only mode.` }
        }
        if (toolCalls >= maxToolCalls) {
          return {
            block: true,
            reason: `Tool call limit (${maxToolCalls}) reached. Stop calling tools and produce your final answer now using the context already gathered.`,
          }
        }
        toolCalls++
        return undefined
      })
    }

    const settingsManager = sdk.SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false, provider: { maxRetries: 0 } },
    })
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd: req.cwd,
      agentDir: options.agentDir(),
      settingsManager,
      extensionFactories: [{ name: 'opengit-readonly-guard', factory: guardExtension, hidden: true }],
      disabledBuiltinExtensions: ['mcp'],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: req.system,
      packageCommandOutput: 'capture',
    })
    await resourceLoader.reload()

    const gitTool = createReadOnlyGitTool(req.cwd, sdk.truncateHead)
    const thinkingLevel = resolveReasoningForModel(rawModel, req.reasoningEffort)
    const temperature = req.temperature
    const sessionRuntime = createSessionModelRuntime(runtime, {
      transformRequest: (model, _context, streamOptions) =>
        prepareSessionAffinityCapture({
          model,
          options:
            temperature !== undefined && !rawModel.reasoning
              ? { ...streamOptions, temperature }
              : streamOptions,
          isCompaction: false,
        }),
    })
    const { session: agent } = await sdk.createAgentSession({
      cwd: req.cwd,
      agentDir: options.agentDir(),
      modelRuntime: sessionRuntime,
      model: rawModel as never,
      thinkingLevel,
      tools: [...READ_ONLY_TASK_TOOLS],
      customTools: [gitTool],
      settingsManager,
      resourceLoader,
      sessionManager: sdk.SessionManager.inMemory(req.cwd),
    })

    const timer = setTimeout(() => {
      timedOut = true
      void agent.abort()
    }, timeoutMs)

    try {
      try {
        await agent.prompt(req.prompt, { expandPromptTemplates: false })
      } catch (error) {
        if (timedOut) throw new Error('The AI request timed out before finishing.')
        throw formatCompletionError(error)
      }

      if (timedOut) {
        throw new Error('The AI request timed out before finishing.')
      }

      let lastAssistant: AssistantMessageLike | null = null
      for (let i = agent.messages.length - 1; i >= 0; i--) {
        const msg = agent.messages[i] as unknown as AssistantMessageLike
        if (msg?.role === 'assistant') {
          lastAssistant = msg
          break
        }
      }

      if (!lastAssistant) {
        throw new Error('The model returned an empty answer.')
      }

      return extractAssistantResult(lastAssistant, rawModel, providerNames, timedOut)
    } finally {
      clearTimeout(timer)
      agent.dispose()
    }
  }

  function forwardEvent(
    event: AgentSessionEvent,
    emit: (event: AgentChatEvent) => void,
    summarizeTool?: (toolName: string, args: unknown) => string | undefined,
    captureFullDetails?: boolean,
  ): void {
    forwardAgentSessionEvent(
      event,
      emit,
      summarizeTool,
      captureFullDetails ? { captureFullDetails: true } : undefined,
    )
  }

  async function createChatSession(sessionOptions: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
    const sdk = await loadSdk()
    const runtime = await ensureRuntime()
    const agentDir = options.agentDir()

    let readOnly = Boolean(sessionOptions.readOnly)
    const toolSet = sessionOptions.toolSet
    const includeGitTool = toolSet ? false : sessionOptions.includeGitTool !== false
    const extraTools = toolSet ? toolSet.customTools : (sessionOptions.customTools ?? [])
    const extraToolNames = extraTools.map((tool) => tool.name)
    const extraReadOnlyToolNames = extraTools.filter((tool) => tool.readOnlySafe).map((tool) => tool.name)
    const baseReadOnlyTools = includeGitTool ? READ_ONLY_TASK_TOOLS : READ_ONLY_NON_GIT_TOOLS
    const initialShellTool = configuredShellTool()
    let activeTools = toolSet ? [...toolSet.activeTools] : [...codingChatTools(initialShellTool), ...extraToolNames]
    const readOnlyTools = toolSet ? [...toolSet.readOnlyTools] : [...baseReadOnlyTools, ...extraReadOnlyToolNames]
    const readOnlyToolSet = new Set<string>(readOnlyTools)
    const summarizeTool = toolSet?.summarizeTool
    const readOnlyPrompt =
      toolSet?.readOnlyPrompt ??
      (extraReadOnlyToolNames.length > 0
        ? `Read-only mode is active. You only have read-only inspection and bot-database tools (${readOnlyTools.join(', ')}) and cannot modify files, write code to disk, or run shell commands. Answer questions, explain code, or outline plans without attempting to edit files or run commands.`
        : includeGitTool
          ? READ_ONLY_CHAT_PROMPT
          : READ_ONLY_NO_GIT_CHAT_PROMPT)
    let explicitContextFiles = sessionOptions.contextFiles ? [...sessionOptions.contextFiles] : null

    const loadExplicitContextFiles = (filePaths: readonly string[]): Array<{ path: string; content: string }> => {
      const seen = new Set<string>()
      const loaded: Array<{ path: string; content: string }> = []
      for (const filePath of filePaths) {
        const resolved = path.resolve(filePath)
        if (seen.has(resolved)) continue
        seen.add(resolved)
        if (!existsSync(resolved)) continue
        try {
          if (!statSync(resolved).isFile()) continue
          const content = readFileSync(resolved, 'utf8').replace(/^\uFEFF/, '')
          loaded.push({ path: resolved, content })
        } catch (error) {
          log.warn('failed to read explicit context file', { path: resolved, error })
        }
      }
      return loaded
    }

    const approvalsExtension: ExtensionFactory = (agentExt) => {
      agentExt.on('before_agent_start', (event) => {
        if (explicitContextFiles !== null) {
          event.systemPromptOptions.contextFiles = loadExplicitContextFiles(explicitContextFiles)
        }
        if (readOnly) {
          event.systemPromptOptions.sections.read_only = readOnlyPrompt
        } else {
          delete event.systemPromptOptions.sections.read_only
        }
      })
      agentExt.on('tool_call', async (event) => {
        const canonicalName = canonicalizeBotToolName(event.toolName)
        if (readOnly && !readOnlyToolSet.has(canonicalName)) {
          return { block: true, reason: `Tool "${event.toolName}" is not available in read-only mode.` }
        }
        return sessionOptions.beforeToolCall({
          toolCallId: event.toolCallId,
          toolName: canonicalName,
          input: event.input,
        })
      })
      if (sessionOptions.beforeSettle) {
        agentExt.on('agent_before_settle', async (event) => {
          const decision = await sessionOptions.beforeSettle!({ outcome: event.outcome })
          if (!decision || !decision.continueMessage.trim()) return undefined
          return {
            entries: [
              {
                type: 'custom_message' as const,
                customType: decision.customType ?? 'opengit-before-settle-reminder',
                content: decision.continueMessage,
                display: false,
              },
            ],
            continue: true,
          }
        })
      }
    }

    const initialModel = resolveRawModel(runtime, sessionOptions.preferredModel ?? configuredChatModel(), true)
    const settingsManager = sdk.SettingsManager.inMemory({
      ...(!toolSet ? { defaultTools: [...codingChatTools(initialShellTool)] } : {}),
    })
    const customAppendPrompt = sessionOptions.appendSystemPrompt?.trim()
    let currentMcpConfig: SessionMcpConfig | null = sessionOptions.mcp
      ? {
          servers: [...sessionOptions.mcp.config.servers],
          errors: [...sessionOptions.mcp.config.errors],
        }
      : null
    let mcpExtensionFactory: ExtensionFactory | null = null
    if (sessionOptions.mcp) {
      const mcpCredentials = await createMcpCliAdapter()
        .createCredentialStore(agentDir)
        .catch((error) => {
          log.warn('failed to initialize profile-scoped MCP credential store', { agentDir, error })
          return null
        })
      mcpExtensionFactory = sdk.createMcpExtension({
        loadConfig: () => ({
          servers: (currentMcpConfig?.servers ?? []) as never,
          errors: [...(currentMcpConfig?.errors ?? [])],
          autoEnableCodemode: false,
        }),
        ...(mcpCredentials ? { credentials: mcpCredentials as never } : {}),
        logPath: path.join(agentDir, 'mcp.log'),
        ...(sessionOptions.mcp.openUrl ? { openUrl: sessionOptions.mcp.openUrl } : {}),
        ...(sessionOptions.mcp.startupWaitMs !== undefined ? { startupWaitMs: sessionOptions.mcp.startupWaitMs } : {}),
      })
    }
    const traceSink = sessionOptions.traceSink
    interface PendingTraceExchange {
      source: BotAiExchangeSource
      startedAt: number
      canonicalContext: unknown | null
      providerPayload: unknown | null
      httpStatuses: BotAiExchangeAttempt[]
      httpHeaders: BotAiExchangeHttpDiagnostics | null
      provider: string | null
      model: string | null
      api: string | null
      reasoningLevel: string | null
      promptFingerprint?: string
      activeOrigin?: MessageOrigin | null
      activeLineage?: BotTurnLineage | null
      modelPricing?: ModelPricingRates | null
      offeredTools?: string[]
    }
    interface HeldTraceCandidate {
      exchange: PendingTraceExchange
      response: unknown | null
      completedAt: number
      status: BotAiExchangeStatus
      error: string | null
    }
    interface PendingToolCallTrace {
      toolCallId: string
      toolName: string
      startedAt: number
      provider: string | null
      model: string | null
      api: string | null
      reasoningLevel: string | null
      activeLineage: BotTurnLineage | null
    }

    let pendingChatExchange: PendingTraceExchange | null = null
    let chatRetryCandidate: HeldTraceCandidate | null = null
    let activeChatRetryExchange: PendingTraceExchange | null = null
    let pendingCompactionCandidate: HeldTraceCandidate | null = null
    const pendingToolCalls = new Map<string, PendingToolCallTrace>()
    let readCurrentModelMeta: () => {
      provider: string | null
      model: string | null
      api: string | null
      reasoningLevel: string | null
      sessionId: string | null
      modelPricing: ModelPricingRates | null
    } = () => ({ provider: null, model: null, api: null, reasoningLevel: null, sessionId: sessionOptions.sessionId ?? null, modelPricing: null })
    let readCurrentActiveToolNames: () => string[] = () => []

    const traceEnabled = (): boolean => {
      if (isCacheWarmingExecution()) return false
      try {
        return Boolean(traceSink && traceSink.isEnabled?.() !== false)
      } catch {
        return false
      }
    }
    const httpRecorders = new WeakMap<PendingTraceExchange, { fullCapture: boolean; recorder: BotAiHttpCaptureRecorder }>()
    const recorderFor = (exchange: PendingTraceExchange): BotAiHttpCaptureRecorder => {
      const fullCapture = isFullCaptureEnabled(traceSink)
      const existing = httpRecorders.get(exchange)
      if (existing && existing.fullCapture === fullCapture) return existing.recorder
      if (!fullCapture) {
        existing?.recorder.deactivate()
        exchange.httpHeaders = null
      }
      const recorder = new BotAiHttpCaptureRecorder(exchange, () => isFullCaptureEnabled(traceSink))
      httpRecorders.set(exchange, { fullCapture, recorder })
      return recorder
    }
    const withHttpCapture = (
      exchange: PendingTraceExchange,
      options: SessionStreamOptions,
      api?: string | null,
    ): SessionStreamOptions => {
      const recorder = recorderFor(exchange)
      const next: Record<string, unknown> = { ...(options ?? {}) }
      if (shouldObserveHttpFetch(api, recorder.fullCapture)) {
        next.fetch = recorder.wrapFetch(options?.fetch ?? globalThis.fetch)
      }
      next.onResponse = recorder.wrapOnResponse(options?.onResponse)
      return next as SessionStreamOptions
    }

    const flushExchange = (
      exchange: PendingTraceExchange,
      response: unknown | null,
      status: BotAiExchangeStatus,
      error: string | null,
      completedAt: number = Date.now(),
    ): void => {
      if (!traceSink) return
      const respRec = response && typeof response === 'object' && !Array.isArray(response)
        ? (response as Record<string, unknown>)
        : null
      const meta = readCurrentModelMeta()
      emitTraceRecordSafely(traceSink, {
        source: exchange.source,
        sessionId: meta.sessionId,
        provider: (typeof respRec?.provider === 'string' && respRec.provider) || exchange.provider || meta.provider,
        model: (typeof respRec?.model === 'string' && respRec.model) || exchange.model || meta.model,
        api: (typeof respRec?.api === 'string' && respRec.api) || exchange.api || meta.api,
        reasoningLevel:
          (typeof respRec?.thinkingLevel === 'string' && respRec.thinkingLevel) ||
          exchange.reasoningLevel ||
          meta.reasoningLevel,
        status,
        createdAt: exchange.startedAt,
        completedAt,
        durationMs: Math.max(0, completedAt - exchange.startedAt),
        httpStatuses: exchange.httpStatuses.map((item) => ({ ...item })),
        httpHeaders: isFullCaptureEnabled(traceSink) && exchange.httpHeaders
          ? (safeTraceClone(exchange.httpHeaders) as BotAiExchangeHttpDiagnostics)
          : null,
        canonicalContext: exchange.canonicalContext,
        providerPayload: exchange.providerPayload,
        response,
        error,
        ...(exchange.activeOrigin !== undefined ? { activeOrigin: exchange.activeOrigin } : {}),
        ...(exchange.activeLineage !== undefined ? { activeLineage: exchange.activeLineage } : {}),
        modelPricing: exchange.modelPricing ?? meta.modelPricing ?? null,
        ...(exchange.offeredTools && exchange.offeredTools.length > 0 ? { offeredTools: exchange.offeredTools } : {}),
      })
    }

    const flushHeldChatCandidate = (): void => {
      if (!chatRetryCandidate) return
      const held = chatRetryCandidate
      chatRetryCandidate = null
      flushExchange(held.exchange, held.response, held.status, held.error, held.completedAt)
    }

    const flushHeldCompactionCandidate = (): void => {
      if (!pendingCompactionCandidate) return
      const held = pendingCompactionCandidate
      pendingCompactionCandidate = null
      flushExchange(held.exchange, held.response, held.status, held.error, held.completedAt)
    }

    const startPendingChatExchange = (canonicalContext: unknown | null): PendingTraceExchange => {
      if (activeChatRetryExchange) {
        const reused = activeChatRetryExchange
        activeChatRetryExchange = null
        if (canonicalContext !== null) reused.canonicalContext = canonicalContext
        pendingChatExchange = reused
        return reused
      }
      flushHeldChatCandidate()
      if (pendingChatExchange) {
        const orphaned = pendingChatExchange
        pendingChatExchange = null
        flushExchange(orphaned, null, 'error', 'Previous AI request did not finish cleanly.')
      }
      const meta = readCurrentModelMeta()
      let activeOrigin: MessageOrigin | null = null
      try {
        activeOrigin = traceSink?.getActiveOrigin?.() ?? null
      } catch {
        activeOrigin = null
      }
      let activeLineage: BotTurnLineage | null = null
      try {
        activeLineage = traceSink?.getActiveLineage?.() ?? null
      } catch {
        activeLineage = null
      }
      const created: PendingTraceExchange = {
        source: 'chat',
        startedAt: Date.now(),
        canonicalContext,
        providerPayload: null,
        httpStatuses: [],
        httpHeaders: null,
        provider: meta.provider,
        model: meta.model,
        api: meta.api,
        reasoningLevel: meta.reasoningLevel,
        activeOrigin,
        activeLineage,
        modelPricing: meta.modelPricing,
        offeredTools: normalizeOfferedToolNames(readCurrentActiveToolNames()),
      }
      pendingChatExchange = created
      return created
    }

    const botTraceExtension: ExtensionFactory | null = traceSink
      ? (agentExt) => {
          agentExt.on('context_with_system', (event) => {
            if (!traceEnabled()) return undefined
            try {
              startPendingChatExchange({
                messages: safeTraceClone(event.messages),
              })
            } catch (error) {
              log.debug('bot trace context_with_system capture failed', { error })
            }
            return undefined
          })
          agentExt.on('before_provider_request', (event) => {
            if (!traceEnabled()) return undefined
            try {
              const target = pendingChatExchange ?? startPendingChatExchange(null)
              target.providerPayload = safeTraceClone(event.payload)
              const payloadTools = extractOfferedToolNamesFromPayload(event.payload)
              if (payloadTools.length > 0) {
                target.offeredTools = payloadTools
              } else if (!target.offeredTools || target.offeredTools.length === 0) {
                target.offeredTools = normalizeOfferedToolNames(readCurrentActiveToolNames())
              }
            } catch (error) {
              log.debug('bot trace before_provider_request capture failed', { error })
            }
            return undefined
          })
          agentExt.on('message_end', (event) => {
            try {
              const message = event.message as (AssistantMessageLike & Record<string, unknown>) | undefined
              if (!message || message.role !== 'assistant') return undefined
              const target = pendingChatExchange
              if (!target) return undefined
              pendingChatExchange = null
              const clonedResponse = safeTraceClone(message)
              const completedAt = Date.now()
              const { status, error } = statusFromAssistantMessage(message)
              if (status === 'error') {
                // Hold briefly in case AgentSession immediately initiates auto-retry for this logical request.
                if (error && target.httpStatuses.length > 0) {
                  const last = target.httpStatuses[target.httpStatuses.length - 1]
                  if (last && !last.error) last.error = error
                }
                chatRetryCandidate = {
                  exchange: target,
                  response: clonedResponse,
                  completedAt,
                  status,
                  error,
                }
              } else {
                flushExchange(target, clonedResponse, status, error, completedAt)
              }
            } catch (error) {
              log.debug('bot trace message_end capture failed', { error })
            }
            return undefined
          })
        }
      : null

    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd: sessionOptions.cwd,
      agentDir,
      settingsManager,
      extensionFactories: [
        { name: 'opengit-approvals', factory: approvalsExtension, hidden: true },
        ...(mcpExtensionFactory ? [{ name: 'opengit-mcp', factory: mcpExtensionFactory, hidden: true }] : []),
        ...(botTraceExtension ? [{ name: 'opengit-bot-trace', factory: botTraceExtension, hidden: true }] : []),
      ],
      // Strictly app-only: never discover external ~/.pi/agent extensions, skills, prompts, or themes.
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      ...(explicitContextFiles !== null
        ? {
            noContextFiles: true,
            agentsFilesOverride: () => ({ agentsFiles: loadExplicitContextFiles(explicitContextFiles!) }),
          }
        : sessionOptions.noContextFiles
          ? { noContextFiles: true }
          : {}),
      ...(customAppendPrompt ? { appendSystemPromptOverride: (base: string[]) => [...base, customAppendPrompt] } : {}),
      packageCommandOutput: 'capture',
    })
    await resourceLoader.reload()

    let sessionManager
    const hasExistingSessionFile = Boolean(sessionOptions.sessionFile && existsSync(sessionOptions.sessionFile))
    const forkSource = sessionOptions.forkFrom
    // A fork whose source is gone or cannot be stored must not silently become an empty session.
    if (forkSource && !sessionOptions.sessionDir) throw new Error('A session folder is required to fork a session.')
    if (forkSource && !existsSync(forkSource)) throw new Error(`The session this fork starts from is gone: ${forkSource}`)
    const hasExistingHistory = hasExistingSessionFile || Boolean(forkSource)
    if (sessionOptions.sessionFile && !forkSource) {
      const sessionDir = sessionOptions.sessionDir ?? path.dirname(sessionOptions.sessionFile)
      await fs.mkdir(sessionDir, { recursive: true })
      sessionManager = sdk.SessionManager.open(sessionOptions.sessionFile, sessionDir, sessionOptions.cwd)
      if (!hasExistingSessionFile && sessionOptions.sessionId) {
        const explicitPath = sessionManager.getSessionFile()
        sessionManager.newSession({ id: sessionOptions.sessionId })
        if (explicitPath) {
          ;(sessionManager as unknown as { sessionFile: string }).sessionFile = explicitPath
        }
      }
    } else if (sessionOptions.sessionDir) {
      await fs.mkdir(sessionOptions.sessionDir, { recursive: true })
      if (forkSource) {
        // A new session file with the source's history, rooted in this cwd and linked to the file it came from.
        sessionManager = sdk.SessionManager.forkFrom(
          forkSource,
          sessionOptions.cwd,
          sessionOptions.sessionDir,
          sessionOptions.sessionId ? { id: sessionOptions.sessionId } : undefined,
        )
      } else {
        sessionManager = sdk.SessionManager.create(
          sessionOptions.cwd,
          sessionOptions.sessionDir,
          sessionOptions.sessionId ? { id: sessionOptions.sessionId } : undefined,
        )
      }
    } else {
      sessionManager = sdk.SessionManager.inMemory(sessionOptions.cwd)
    }

    const hiddenLegacyAliasesByCanonical = new Map<string, string[]>()
    const wrappedExtraTools: ToolDefinition[] = []
    for (const tool of extraTools) {
      const aliases = getLegacyAliasesForTeamTool(tool.name)
      if (aliases.length > 0) {
        hiddenLegacyAliasesByCanonical.set(tool.name, aliases)
        wrappedExtraTools.push(wrapAgentCustomTool(tool, { hiddenDeclarations: aliases }))
        for (const alias of aliases) {
          wrappedExtraTools.push(wrapAgentCustomTool(tool, { overrideName: alias }))
        }
      } else {
        wrappedExtraTools.push(wrapAgentCustomTool(tool))
      }
    }

    const customTools: ToolDefinition[] = [
      ...(includeGitTool ? [createReadOnlyGitTool(sessionOptions.cwd, sdk.truncateHead)] : []),
      ...wrappedExtraTools,
    ]
    let desiredReasoningEffort: AiReasoningEffort = sessionOptions.reasoningEffort ?? configuredDefaultReasoningEffort()
    const explicitInitialThinking =
      sessionOptions.reasoningEffort || !hasExistingHistory
        ? (initialModel ? clampReasoningEffort(desiredReasoningEffort, supportedReasoningLevels(initialModel)) : ('off' as const))
        : undefined
    const sessionRuntime = createSessionModelRuntime(runtime, {
      transformRequest: prepareBotSessionRequest,
    })
    let liveAgent: Awaited<ReturnType<typeof sdk.createAgentSession>>['session'] | undefined
    let agent: Awaited<ReturnType<typeof sdk.createAgentSession>>['session']
    try {
      ;({ session: agent } = await sdk.createAgentSession({
        cwd: sessionOptions.cwd,
        agentDir,
        modelRuntime: sessionRuntime,
        ...(customTools.length > 0 ? { customTools } : {}),
        settingsManager,
        resourceLoader,
        ...(initialModel ? { model: initialModel as never } : {}),
        ...(explicitInitialThinking !== undefined ? { thinkingLevel: explicitInitialThinking } : {}),
        sessionManager,
      }))
      liveAgent = agent
    } catch (error) {
      if (forkSource) {
        const forkedFile = sessionManager.getSessionFile()
        if (forkedFile) await fs.rm(forkedFile, { force: true }).catch(() => undefined)
      }
      throw error
    }

    let mcpBound = false
    if (sessionOptions.mcp) {
      await agent.bindExtensions({
        uiContext: createSilentExtensionUiContext(sessionOptions.mcp.onNotice) as never,
        onError: (err) => {
          const message = err?.error ? String(err.error) : 'MCP extension error'
          log.warn('MCP extension error in bot session', {
            extensionPath: err?.extensionPath,
            event: err?.event,
            error: message,
          })
          sessionOptions.mcp?.onNotice?.(message, 'error')
        },
      })
      mcpBound = true
    }

    if (!sessionOptions.reasoningEffort && hasExistingHistory && initialModel?.reasoning && agent.thinkingLevel) {
      desiredReasoningEffort = agent.thinkingLevel as AiReasoningEffort
    }

    let unsubscribeInternalTrace: (() => void) | null = null
    if (traceSink) {
      readCurrentModelMeta = () => {
        const m = agent.model as unknown as RawModelLike | undefined
        return {
          provider: m?.provider ?? null,
          model: m?.id ?? null,
          api: m?.api ?? null,
          reasoningLevel: (agent.thinkingLevel as string | undefined) ?? null,
          sessionId: sessionManager.getSessionId() ?? sessionOptions.sessionId ?? null,
          modelPricing: extractModelPricing(m),
        }
      }
      readCurrentActiveToolNames = () => {
        try {
          return agent.getActiveToolNames().filter((name) => !isLegacyChannelToolAlias(name))
        } catch {
          return []
        }
      }

      // Observe session-level retry, tool execution, settle, and compaction completion events to keep retries
      // grouped onto one logical exchange and ensure aborted/errored calls and tool metrics always flush.
      unsubscribeInternalTrace = agent.subscribe((event) => {
        try {
          if (event.type === 'tool_execution_start') {
            if (traceEnabled()) {
              const meta = readCurrentModelMeta()
              let activeLineage: BotTurnLineage | null = null
              try {
                activeLineage = traceSink.getActiveLineage?.() ?? null
              } catch {
                activeLineage = null
              }
              pendingToolCalls.set(event.toolCallId, {
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                startedAt: Date.now(),
                provider: meta.provider,
                model: meta.model,
                api: meta.api,
                reasoningLevel: meta.reasoningLevel,
                activeLineage,
              })
            }
          } else if (event.type === 'tool_execution_end') {
            const pending = pendingToolCalls.get(event.toolCallId)
            pendingToolCalls.delete(event.toolCallId)
            if (traceEnabled()) {
              const completedAt = Date.now()
              const startedAt = pending?.startedAt ?? completedAt
              const rawDur = (event as { durationMs?: number }).durationMs
              const durationMs =
                typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur >= 0
                  ? Math.round(rawDur)
                  : Math.max(0, completedAt - startedAt)
              const resultObj =
                event.result && typeof event.result === 'object' && !Array.isArray(event.result)
                  ? (event.result as Record<string, unknown>)
                  : null
              const resultDetails = resultObj?.details
              const detRec =
                resultDetails && typeof resultDetails === 'object' && !Array.isArray(resultDetails)
                  ? (resultDetails as Record<string, unknown>)
                  : null
              const errorText = event.isError ? toolOutput(event.result) : null
              const aborted =
                detRec?.cancelled === true ||
                detRec?.aborted === true ||
                (event.isError && typeof errorText === 'string' && /^operation aborted\b/i.test(errorText.trim()))
              const meta = pending ?? readCurrentModelMeta()
              let activeLineage: BotTurnLineage | null = pending?.activeLineage ?? null
              if (!activeLineage) {
                try {
                  activeLineage = traceSink.getActiveLineage?.() ?? null
                } catch {
                  activeLineage = null
                }
              }
              emitToolCallMetricSafely(traceSink, {
                toolCallId: event.toolCallId,
                toolName: canonicalizeBotToolName(event.toolName),
                startedAt,
                completedAt,
                durationMs,
                isError: Boolean(event.isError),
                aborted,
                resultDetails,
                errorText,
                provider: meta.provider,
                model: meta.model,
                api: meta.api,
                reasoningLevel: meta.reasoningLevel,
                activeLineage,
              })
            }
          } else if (event.type === 'auto_retry_start') {
            if (chatRetryCandidate) {
              const held = chatRetryCandidate
              chatRetryCandidate = null
              if (event.errorMessage) {
                const last = held.exchange.httpStatuses[held.exchange.httpStatuses.length - 1]
                if (last && !last.error) {
                  last.error = event.errorMessage
                } else if (!last) {
                  held.exchange.httpStatuses.push({
                    attempt: 1,
                    status: null,
                    at: held.completedAt,
                    error: event.errorMessage,
                  })
                }
              }
              activeChatRetryExchange = held.exchange
            }
          } else if (event.type === 'agent_settled') {
            if (pendingToolCalls.size > 0) {
              const settledAt = Date.now()
              const leftovers = [...pendingToolCalls.values()]
              pendingToolCalls.clear()
              if (traceEnabled()) {
                for (const item of leftovers) {
                  emitToolCallMetricSafely(traceSink, {
                    toolCallId: item.toolCallId,
                    toolName: item.toolName,
                    startedAt: item.startedAt,
                    completedAt: settledAt,
                    durationMs: Math.max(0, settledAt - item.startedAt),
                    isError: true,
                    aborted: Boolean(event.aborted),
                    errorText: event.aborted ? 'Operation aborted' : 'Tool execution did not complete',
                    provider: item.provider,
                    model: item.model,
                    api: item.api,
                    reasoningLevel: item.reasoningLevel,
                    activeLineage: item.activeLineage,
                  })
                }
              }
            }
            if (activeChatRetryExchange) {
              const abandoned = activeChatRetryExchange
              activeChatRetryExchange = null
              flushExchange(abandoned, null, event.aborted ? 'aborted' : 'error', event.aborted ? 'Request aborted during retry.' : 'Retry did not complete.')
            }
            flushHeldChatCandidate()
            if (pendingChatExchange) {
              const unfinished = pendingChatExchange
              pendingChatExchange = null
              flushExchange(
                unfinished,
                null,
                event.aborted ? 'aborted' : 'error',
                event.aborted ? 'Request aborted before assistant response completed.' : 'Request ended without assistant response.',
              )
            }
          } else if (event.type === 'compaction_end') {
            flushHeldCompactionCandidate()
          }
        } catch (error) {
          log.debug('bot trace lifecycle observer failed', { error })
        }
      })

    }

      // Compaction calls streamFunction directly without the Agent context hooks.
      // The per-session runtime Proxy enforces prompt-cache affinity policy,
      // strict fallback, compaction omission, and (for bot sessions) read-only trace capture.
      function prepareBotSessionRequest(
        model: SessionModel,
        context: SessionContext,
        streamOptions: SessionStreamOptions,
      ): SessionRequestCapture {
        const modelLike = model as unknown as RawModelLike | undefined
        const isCompactionCall =
          Boolean(liveAgent?.isCompacting) ||
          (streamOptions?.cacheRetention === 'none' && !streamOptions?.onPayload)
        if (!isCompactionCall) {
          if (!traceEnabled()) {
            return prepareSessionAffinityCapture({
              model,
              options: streamOptions,
              isCompaction: false,
            })
          }
          const exchange = pendingChatExchange ?? startPendingChatExchange(null)
          const recorder = recorderFor(exchange)
          return prepareSessionAffinityCapture({
            model,
            options: streamOptions,
            isCompaction: false,
            wrapBaseOptions: (opts) => withHttpCapture(exchange, opts, modelLike?.api),
            onAffinityDiagnostics: (affinity) => recorder.setAffinity(affinity),
          })
        }
        if (!traceEnabled()) {
          return prepareSessionAffinityCapture({
            model,
            options: streamOptions,
            isCompaction: true,
          })
        }
        const clonedContext = safeTraceClone(context)
        const promptFingerprint = (() => {
          try {
            return JSON.stringify(clonedContext)
          } catch {
            return ''
          }
        })()

        let exchange: PendingTraceExchange
        if (
          pendingCompactionCandidate &&
          pendingCompactionCandidate.exchange.promptFingerprint &&
          pendingCompactionCandidate.exchange.promptFingerprint === promptFingerprint
        ) {
          exchange = pendingCompactionCandidate.exchange
          pendingCompactionCandidate = null
        } else {
          flushHeldCompactionCandidate()
          let activeLineage: BotTurnLineage | null = null
          try {
            activeLineage = traceSink?.getActiveLineage?.() ?? null
          } catch {
            activeLineage = null
          }
          exchange = {
            source: 'compaction',
            startedAt: Date.now(),
            canonicalContext: clonedContext,
            providerPayload: null,
            httpStatuses: [],
            httpHeaders: null,
            provider: modelLike?.provider ?? null,
            model: modelLike?.id ?? null,
            api: modelLike?.api ?? null,
            reasoningLevel:
              (typeof streamOptions?.reasoning === 'string' ? streamOptions.reasoning : null) ??
              ((liveAgent?.thinkingLevel as string | undefined) ?? null),
            promptFingerprint,
            activeLineage,
            modelPricing: extractModelPricing(modelLike),
          }
        }

        const recorder = recorderFor(exchange)
        const origOnPayload = streamOptions?.onPayload
        const compactionCapture = prepareSessionAffinityCapture({
          model,
          options: {
            ...streamOptions,
            onPayload: async (payload: unknown, m: never) => {
              try {
                exchange.providerPayload = safeTraceClone(payload)
              } catch {
                // Read-only capture must never interfere.
              }
              return origOnPayload ? await origOnPayload(payload, m) : undefined
            },
          } as SessionStreamOptions,
          isCompaction: true,
          wrapBaseOptions: (opts) => withHttpCapture(exchange, opts, modelLike?.api),
          onAffinityDiagnostics: (affinity) => recorder.setAffinity(affinity),
        })

        return {
          ...compactionCapture,
          onResult: (finalMsg: unknown): void => {
            try {
              const completedAt = Date.now()
              const msgLike = finalMsg as unknown as (AssistantMessageLike & Record<string, unknown>) | null
              const { status, error } = statusFromAssistantMessage(msgLike)
              if (status === 'error' && liveAgent?.isCompacting) {
                if (error && exchange.httpStatuses.length > 0) {
                  const last = exchange.httpStatuses[exchange.httpStatuses.length - 1]
                  if (last && !last.error) last.error = error
                }
                pendingCompactionCandidate = {
                  exchange,
                  response: safeTraceClone(finalMsg),
                  completedAt,
                  status,
                  error,
                }
              } else {
                flushExchange(exchange, safeTraceClone(finalMsg), status, error, completedAt)
              }
            } catch (err) {
              log.debug('bot trace compaction result capture failed', { error: err })
            }
          },
          onError: (err: unknown): void => {
            try {
              const completedAt = Date.now()
              const { status, error } = statusFromAssistantMessage(null, err)
              flushExchange(exchange, null, status, error, completedAt)
            } catch {
              // Ignore capture failures.
            }
          },
        }
      }

    const readToolMetadata = (toolName: string): AgentToolMetadata | undefined => {
      const def = agent.getToolDefinition(toolName)
      if (!def) return undefined
      return {
        ...(typeof def.label === 'string' && def.label ? { label: def.label } : {}),
        ...(typeof def.description === 'string' && def.description ? { description: def.description } : {}),
        ...(def.annotations ? { annotations: { ...def.annotations } } : {}),
      }
    }

    const effectiveSummarizeTool = (toolName: string, args: unknown): string | undefined => {
      const custom = summarizeTool?.(toolName, args)
      if (custom !== undefined) return custom
      if (isMcpToolName(toolName)) {
        return summarizeMcpToolCall(toolName, args, readToolMetadata(toolName))
      }
      return undefined
    }

    const applyToolMode = (nextReadOnly: boolean): void => {
      readOnly = nextReadOnly
      const baseTools = nextReadOnly ? readOnlyTools : activeTools
      const nextTools = mergeActiveToolsPreservingMcp(
        baseTools,
        agent.getActiveToolNames(),
        nextReadOnly
          ? {
              allowMcpTool: (name) =>
                isMcpResourceToolName(name) || agent.getToolDefinition(name)?.annotations?.readOnlyHint === true,
            }
          : undefined,
      )
      const withHiddenAliases = [...nextTools]
      for (const toolName of nextTools) {
        const aliases = hiddenLegacyAliasesByCanonical.get(toolName)
        if (!aliases) continue
        for (const alias of aliases) {
          if (!withHiddenAliases.includes(alias)) {
            withHiddenAliases.push(alias)
          }
        }
      }
      agent.setActiveToolsByName(withHiddenAliases)
    }
    applyToolMode(readOnly)

    // Strictly expose only app-configured enabled models (never an ambient env-var or disabled model).
    const activeModel = (): AgentModelInfo | null => {
      const m = agent.model as unknown as RawModelLike | undefined
      if (
        !m ||
        !activeProviderIds.has(m.provider) ||
        isModelGloballyExcluded(currentSettings, m) ||
        isChatModelDisabled(currentSettings, m)
      ) {
        return null
      }
      // Re-resolve from runtime so updated names/capabilities are reflected.
      const latest = (runtime.getModel(m.provider, m.id) as unknown as RawModelLike | undefined) ?? m
      return toModelInfo(latest, providerNames)
    }

    const activeReasoningEffort = (): AiReasoningEffort => {
      const m = agent.model as unknown as RawModelLike | undefined
      if (
        !m ||
        !activeProviderIds.has(m.provider) ||
        isModelGloballyExcluded(currentSettings, m) ||
        isChatModelDisabled(currentSettings, m)
      ) {
        return 'off'
      }
      const latest = (runtime.getModel(m.provider, m.id) as unknown as RawModelLike | undefined) ?? m
      return clampReasoningEffort(agent.thinkingLevel as AiReasoningEffort, supportedReasoningLevels(latest))
    }

    const applyDesiredReasoning = (modelLike: RawModelLike | undefined): void => {
      const next = modelLike ? clampReasoningEffort(desiredReasoningEffort, supportedReasoningLevels(modelLike)) : 'off'
      agent.setThinkingLevel(next)
    }

    const imageTools: AttachmentImageTools = {
      detectSupportedImageMimeTypeFromFile: sdk.detectSupportedImageMimeTypeFromFile,
      convertToPng: sdk.convertToPng,
      resizeImage: sdk.resizeImage,
      formatDimensionNote: sdk.formatDimensionNote,
    }

    let clearingQueue = false
    let lastSteeringCount = 0

    const handle: AgentChatSessionHandle = {
      get model() {
        return activeModel()
      },
      get reasoningEffort() {
        return activeReasoningEffort()
      },
      get isStreaming() {
        return agent.isStreaming
      },
      get isCompacting() {
        return agent.isCompacting
      },
      get sessionFile() {
        return sessionManager.getSessionFile()
      },
      subscribe(listener: (event: AgentChatSessionEvent) => void) {
        return agent.subscribe((event) => {
          if (event.type === 'queue_update') {
            if (!clearingQueue && event.steering.length < lastSteeringCount) {
              const deliveredCount = lastSteeringCount - event.steering.length
              for (let i = 0; i < deliveredCount; i++) {
                listener({ type: 'steer_delivered' })
              }
            }
            lastSteeringCount = event.steering.length
            return
          }
          forwardEvent(event, listener, effectiveSummarizeTool, Boolean(sessionOptions.captureFullToolDetails))
        })
      },
      prepareAttachments(attachments) {
        return readAttachments(imageTools, attachments, sessionOptions.checkoutPath ?? sessionOptions.cwd, {
          readGitHubIssue: options.readGitHubIssue,
        })
      },
      async prepareImageForModel(filePath) {
        const mimeType = await imageTools.detectSupportedImageMimeTypeFromFile(filePath).catch(() => null)
        if (!mimeType) return null
        const rawBytes = await fs.readFile(filePath).catch(() => null)
        if (!rawBytes) return null
        let data = rawBytes.toString('base64')
        let type = mimeType
        if (type !== 'image/png' && type !== 'image/jpeg' && type !== 'image/gif' && type !== 'image/webp') {
          const png = await imageTools.convertToPng(data, type).catch(() => null)
          if (!png) return null
          ;({ data, mimeType: type } = png)
        }
        const resized = await imageTools.resizeImage(Buffer.from(data, 'base64'), type).catch(() => null)
        if (!resized) return null
        const dimensionNote = imageTools.formatDimensionNote(resized)
        return {
          data: resized.data,
          mimeType: resized.mimeType,
          ...(dimensionNote ? { dimensionNote } : {}),
        }
      },
      async prompt(message, images) {
        if (!activeModel()) {
          throw new Error('No AI model is configured. Add a provider and model in Preferences › AI.')
        }
        try {
          await agent.prompt(message, images ? { images } : undefined)
        } catch (error) {
          throw formatCompletionError(error)
        }
      },
      async steer(message, images) {
        if (!activeModel()) {
          throw new Error('No AI model is configured. Add a provider and model in Preferences › AI.')
        }
        try {
          await agent.steer(message, images)
        } catch (error) {
          throw formatCompletionError(error)
        }
      },
      clearQueue() {
        clearingQueue = true
        try {
          agent.clearQueue()
          lastSteeringCount = 0
        } finally {
          clearingQueue = false
        }
      },
      async abort() {
        handle.clearQueue?.()
        if (agent.isCompacting) agent.abortCompaction()
        await agent.abort()
      },
      getContextStats() {
        const branch = sessionManager.getBranch()
        const alreadyCompacted = branch.length > 0 && branch[branch.length - 1]?.type === 'compaction'
        const projection = sdk.buildSessionProjection(branch)
        let nonSystemCount = 0
        let latestSystemTokens = 0
        let conversationTokens = 0
        for (const message of projection.messages) {
          if (message.role === 'system') {
            latestSystemTokens = sdk.estimateTokens(message)
          } else {
            nonSystemCount++
            conversationTokens += sdk.estimateTokens(message)
          }
        }
        const hasHistory = nonSystemCount >= 2
        if (!hasHistory) {
          return { estimatedTokens: 0, alreadyCompacted, hasHistory: false }
        }
        const usage = agent.getContextUsage()
        if (typeof usage?.tokens === 'number' && Number.isFinite(usage.tokens) && usage.tokens > 0) {
          return { estimatedTokens: Math.round(usage.tokens), alreadyCompacted, hasHistory: true }
        }
        return {
          estimatedTokens: latestSystemTokens + conversationTokens,
          alreadyCompacted,
          hasHistory: true,
        }
      },
      async compact(customInstructions) {
        if (!activeModel()) {
          throw new Error('No AI model is configured. Add a provider and model in Preferences › AI.')
        }
        const currentModel = agent.model as unknown as RawModelLike | undefined
        const effective = settingsManager.getCompactionSettings(currentModel as never)
        const branch = sessionManager.getBranch()
        const shortSessionKeep = computeShortSessionKeepRecentTokens(sdk, branch, effective.keepRecentTokens)
        let adjusted = false
        try {
          if (shortSessionKeep !== null) {
            settingsManager.applyOverrides({
              compaction: {
                ...effective,
                keepRecentTokens: shortSessionKeep,
              },
            })
            adjusted = true
          }
          const result = await agent.compact(customInstructions?.trim() || undefined)
          return {
            summary: result.summary,
            tokensBefore: result.tokensBefore,
            ...(result.estimatedTokensAfter !== undefined ? { estimatedTokensAfter: result.estimatedTokensAfter } : {}),
          }
        } catch (error) {
          throw formatCompletionError(error)
        } finally {
          if (adjusted) {
            settingsManager.applyOverrides({ compaction: effective })
          }
        }
      },
      async setModel(provider, id) {
        if (!activeProviderIds.has(provider)) {
          throw new Error(`The model ${provider}/${id} is not configured.`)
        }
        if (isModelGloballyExcluded(currentSettings, { provider, id })) {
          throw new Error(`The model ${provider}/${id} is disabled in Preferences › AI.`)
        }
        if (isChatModelDisabled(currentSettings, { provider, id })) {
          throw new Error(`The model ${provider}/${id} is turned off for Agent chat.`)
        }
        const model = runtime.getModel(provider, id)
        if (!model) throw new Error(`The model ${provider}/${id} is not available.`)
        await agent.setModel(model)
        applyDesiredReasoning(model as unknown as RawModelLike)
        return toModelInfo(model as unknown as RawModelLike, providerNames)!
      },
      async syncModel(preferred) {
        const current = agent.model as unknown as RawModelLike | undefined
        // A model turned off globally or for chat is left behind, even mid-session.
        if (
          current &&
          activeProviderIds.has(current.provider) &&
          !isModelGloballyExcluded(currentSettings, current) &&
          !isChatModelDisabled(currentSettings, current)
        ) {
          const refreshed = runtime.getModel(current.provider, current.id)
          if (refreshed) {
            await agent.setModel(refreshed)
            applyDesiredReasoning(refreshed as unknown as RawModelLike)
            return
          }
        }
        const next = resolveRawModel(runtime, preferred ?? configuredChatModel(), true)
        if (next) {
          await agent.setModel(next as never)
          applyDesiredReasoning(next)
        }
      },
      setReasoningEffort(effort) {
        desiredReasoningEffort = effort
        applyDesiredReasoning(agent.model as unknown as RawModelLike | undefined)
        return activeReasoningEffort()
      },
      syncReasoningEffort(preferred) {
        desiredReasoningEffort = preferred
        applyDesiredReasoning(agent.model as unknown as RawModelLike | undefined)
      },
      syncShellTool(requested) {
        const nextShell = effectivePiShellTool({ windowsShellTool: requested }, runtimePlatform)
        const nextActive = swapShellTool(activeTools, nextShell)
        const changed =
          nextActive.length !== activeTools.length ||
          nextActive.some((name, index) => name !== activeTools[index])
        if (!changed) return
        activeTools = nextActive
        if (!readOnly) {
          applyToolMode(false)
        }
      },
      setReadOnly(nextReadOnly) {
        if (readOnly === nextReadOnly) return
        applyToolMode(nextReadOnly)
      },
      setContextFiles(paths) {
        explicitContextFiles = [...paths]
      },
      async reloadExtensions(nextMcpConfig) {
        if (nextMcpConfig) {
          currentMcpConfig = {
            servers: [...nextMcpConfig.servers],
            errors: [...nextMcpConfig.errors],
          }
        }
        if (!mcpBound) return
        if (agent.isStreaming || agent.isCompacting) {
          throw new Error('Cannot reload extensions while the session is busy.')
        }
        await agent.reload()
        applyToolMode(readOnly)
      },
      getToolInfo(toolName) {
        return readToolMetadata(toolName)
      },
      getActiveToolNames() {
        return agent.getActiveToolNames()
      },
      dispose() {
        try {
          flushHeldChatCandidate()
          flushHeldCompactionCandidate()
          unsubscribeInternalTrace?.()
          unsubscribeInternalTrace = null
        } catch {
          // Ignore trace teardown errors.
        }
        if (mcpBound) {
          mcpBound = false
          void agent.extensionRunner
            .emit({ type: 'session_shutdown', reason: 'exit' } as never)
            .catch(() => undefined)
            .finally(() => {
              agent.dispose()
            })
          return
        }
        agent.dispose()
      },
    }

    return handle
  }

  return {
    listCatalogProviders,
    getCatalogRefreshStatus,
    refreshModelCatalog,
    listAvailableModels,
    listManageableModels,
    listChatModels,
    resolveModel,
    complete,
    runReadOnlyTask,
    syncSettings,
    createChatSession,
    shutdown() {
      shutDown = true
      if (activeCatalogRefresh) {
        activeCatalogRefresh.superseded = true
        activeCatalogRefresh.controller.abort(new Error('AI backend shutting down'))
        activeCatalogRefresh = null
      }
      const runtime = activeRuntime
      activeRuntime = null
      const pending = runtimePromise
      runtimePromise = null
      if (runtime) {
        disposeRuntime(runtime)
      } else if (pending) {
        void pending.then((rt) => disposeRuntime(rt)).catch(() => undefined)
      }
    },
  }
}
