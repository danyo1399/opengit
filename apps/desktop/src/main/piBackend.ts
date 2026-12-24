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
import { toolInput, toolOutput, toolSummary, type AgentChatEvent, type AgentModelInfo } from '../shared/agentChat'
import { formatMcpToolLabel, isMcpResourceToolName, isMcpToolName } from '../shared/mcp'
import {
  clampReasoningEffort,
  customModelThinkingLevelMap,
  DEFAULT_AI_SETTINGS,
  effectiveAiReasoningEffort,
  effectivePiShellTool,
  isChatModelDisabled,
  isExplicitModelRef,
  isProviderUsable,
  supportedReasoningLevels,
} from '../shared/settings'
import type { AiCatalogProvider, AiCustomModel, AiModelRef, AiReasoningEffort, AiSettings, AiWindowsShellTool, IssueDetails } from '../shared/types'
import { readAttachments, type AttachmentImageTools } from './agentAttachments'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AgentCustomTool,
  AgentToolMetadata,
  AiBackend,
  AiCompleteOptions,
  AiCompleteResult,
  AiReadOnlyTaskOptions,
  CreateChatSessionOptions,
  SessionMcpConfig,
} from './aiBackend'
import { recordActivityError } from './activity'
import { logger } from './log'
import { createMcpCliAdapter } from './mcpCli'
import { createReadOnlyGitTool } from './readOnlyGitTool'

const log = logger('ai-backend')

type PiSdk = typeof import('@earendil-works/pi-coding-agent')

const DEFAULT_TIMEOUT_MS = 90_000
const DEFAULT_TASK_TIMEOUT_MS = 180_000
const DEFAULT_MAX_TOOL_CALLS = 50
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
  const escapedDollars = value.replace(/\$/g, '$$')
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
  defaults: { api?: string; baseUrl?: string },
): NonNullable<ProviderConfig['models']>[number] {
  const reasoning = model.reasoning ?? false
  const thinkingLevelMap = reasoning ? customModelThinkingLevelMap(model) : undefined
  const hasExtendedEffort = Boolean(thinkingLevelMap?.xhigh || thinkingLevelMap?.max)
  return {
    id: model.id.trim(),
    name: model.name?.trim() || model.id.trim(),
    ...(defaults.api ? { api: defaults.api as never } : {}),
    ...(defaults.baseUrl ? { baseUrl: defaults.baseUrl } : {}),
    input: model.images ? ['text', 'image'] : ['text'],
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(defaults.api === 'anthropic-messages' && hasExtendedEffort
      ? { compat: { forceAdaptiveThinking: true } as never }
      : {}),
    contextWindow: model.contextWindow ?? 128_000,
    maxTokens: model.maxTokens ?? 16_384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
}

function builtinModelToConfig(model: RawModelLike, baseUrl?: string): NonNullable<ProviderConfig['models']>[number] {
  return {
    id: model.id,
    name: model.name || model.id,
    api: model.api as never,
    baseUrl: baseUrl ?? model.baseUrl,
    input: (model.input?.includes('image') ? ['text', 'image'] : ['text']) as ('text' | 'image')[],
    reasoning: Boolean(model.reasoning),
    ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
    ...(model.compat ? { compat: model.compat as never } : {}),
    contextWindow: model.contextWindow ?? 128_000,
    maxTokens: model.maxTokens ?? 16_384,
    cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
}

function formatCompletionError(error: unknown): Error {
  if (error instanceof Error) {
    const cause = error.cause
    if (error.message === 'fetch failed' && cause instanceof Error) {
      return new Error(`The AI endpoint could not be reached: ${cause.message}`)
    }
    return error
  }
  return new Error(String(error))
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
    throw new Error(detail)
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
      emit({
        type: 'tool_start',
        id: event.toolCallId,
        name: event.toolName,
        summary,
        ...(input !== undefined ? { input } : {}),
      })
      break
    }
    case 'tool_execution_end':
      emit({
        type: 'tool_end',
        id: event.toolCallId,
        isError: event.isError,
        output: toolOutput(event.result),
        durationMs: (event as { durationMs?: number }).durationMs,
      })
      break
    case 'auto_retry_start':
      emit({ type: 'notice', tone: 'info', text: `Retrying (${event.attempt} of ${event.maxAttempts}): ${event.errorMessage}` })
      break
    case 'compaction_start':
      emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…' })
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

function wrapAgentCustomTool(tool: AgentCustomTool): ToolDefinition {
  return {
    name: tool.name,
    label: tool.label,
    description: tool.description,
    ...(tool.promptSnippet ? { promptSnippet: tool.promptSnippet } : {}),
    parameters: tool.parameters as ToolDefinition['parameters'],
    async execute(_toolCallId, params, signal) {
      const input = params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
      const result = await tool.execute(input, signal)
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

export interface CreatePiBackendOptions {
  /** Directory inside opengit's userData folder for any runtime scratch files (never `~/.pi/agent`). */
  agentDir: () => string
  /** Initial AI settings loaded from disk. */
  initialSettings?: AiSettings
  /** Optional GitHub issue reader used to enrich attached GitHub issues with body and comments. */
  readGitHubIssue?: (repoPath: string, number: number) => Promise<IssueDetails>
  /** Optional platform override (defaults to `process.platform`), used by tests. */
  platform?: NodeJS.Platform
}

export function createPiBackend(options: CreatePiBackendOptions): AiBackend {
  const runtimePlatform = options.platform ?? process.platform
  let sdkPromise: Promise<PiSdk> | null = null
  let runtimePromise: Promise<ModelRuntime> | null = null
  let currentSettings: AiSettings = options.initialSettings ?? DEFAULT_AI_SETTINGS
  let syncQueue: Promise<void> = Promise.resolve()

  const credentialStore = new AppCredentialStore()
  /** Provider ids registered via `runtime.registerProvider`, tracked so removals can unregister cleanly. */
  const registeredProviderIds = new Set<string>()
  /** Provider ids explicitly enabled and usable in app settings. */
  const activeProviderIds = new Set<string>()
  /** Display names for configured providers (and built-ins). */
  const providerNames = new Map<string, string>()
  /** Snapshot of original unmodified built-in catalog models, captured before any user overrides. */
  const builtinCatalogModels = new Map<string, RawModelLike[]>()
  let catalogSnapshot: AiCatalogProvider[] | null = null

  const loadSdk = (): Promise<PiSdk> => (sdkPromise ??= import('@earendil-works/pi-coding-agent'))

  async function initRuntime(): Promise<ModelRuntime> {
    const sdk = await loadSdk()
    const runtime = await sdk.ModelRuntime.create({
      credentials: credentialStore as never,
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    })

    // Capture the unmodified built-in catalog once, before applying user overrides.
    const catalog: AiCatalogProvider[] = []
    for (const provider of runtime.getProviders()) {
      const models = runtime.getModels(provider.id) as unknown as RawModelLike[]
      builtinCatalogModels.set(provider.id, models)
      providerNames.set(provider.id, provider.name || provider.id)
      // Exclude OAuth-only providers (OAuth sign-in is out of scope for now) and internal/test providers.
      const hasApiKeyAuth = Boolean((provider as { auth?: { apiKey?: unknown } }).auth?.apiKey)
      if (!hasApiKeyAuth || EXCLUDED_CATALOG_PROVIDERS.has(provider.id) || models.length === 0) continue
      const defaultBaseUrl = (provider as { baseUrl?: string }).baseUrl || models[0]?.baseUrl
      catalog.push({
        id: provider.id,
        name: provider.name || provider.id,
        ...(defaultBaseUrl ? { defaultBaseUrl } : {}),
        models: models.map((m) => toModelInfo(m, providerNames)!),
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

    await applySettingsToRuntime(runtime, currentSettings)
    return runtime
  }

  const ensureRuntime = async (): Promise<ModelRuntime> => {
    await syncQueue
    if (!runtimePromise) {
      runtimePromise = initRuntime().catch((error) => {
        runtimePromise = null
        throw error
      })
    }
    return runtimePromise
  }

  async function applySettingsToRuntime(runtime: ModelRuntime, ai: AiSettings): Promise<void> {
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

        if (baseUrl || headers || extraModels.length > 0) {
          const config: ProviderConfig = {
            ...(baseUrl ? { baseUrl } : {}),
            ...(headers ? { headers } : {}),
          }
          if (extraModels.length > 0) {
            // `registerProvider` replaces the model list when `models` is provided,
            // so preserve the built-in catalog and merge user-added models on top.
            const defaultApi = baseModels[0]?.api
            const defaultBaseUrl = baseUrl ?? baseModels[0]?.baseUrl
            const merged = new Map<string, NonNullable<ProviderConfig['models']>[number]>()
            for (const m of baseModels) merged.set(m.id, builtinModelToConfig(m, baseUrl))
            for (const m of extraModels) merged.set(m.id.trim(), customModelConfig(m, { api: defaultApi, baseUrl: defaultBaseUrl }))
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
        // Keyless local servers (Ollama, LM Studio, etc.) still need a non-empty placeholder for SDK clients.
        nextKeys.set(provider.id, provider.apiKey.trim() || 'unused')
        const headers = escapeHeaders(provider.headers)
        try {
          runtime.registerProvider(provider.id, {
            name: provider.name || provider.id,
            baseUrl,
            api,
            ...(headers ? { headers } : {}),
            models: models.map((m) => customModelConfig(m, { api, baseUrl })),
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
  }

  function getAppModels(runtime: ModelRuntime): RawModelLike[] {
    const models: RawModelLike[] = []
    for (const provider of currentSettings.providers) {
      if (!activeProviderIds.has(provider.id)) continue
      const providerModels = runtime.getModels(provider.id) as unknown as RawModelLike[]
      models.push(...providerModels)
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
    const candidates: Array<AiModelRef | null | undefined> = [preferred, currentSettings.defaultModel]
    for (const ref of candidates) {
      if (!ref || !activeProviderIds.has(ref.provider)) continue
      if (skipChatDisabled && isChatModelDisabled(currentSettings, ref)) continue
      const found = runtime.getModel(ref.provider, ref.id) as unknown as RawModelLike | undefined
      if (found) return found
    }
    const models = getAppModels(runtime)
    return (skipChatDisabled ? models.find((model) => !isChatModelDisabled(currentSettings, model)) : models[0]) ?? null
  }

  async function syncSettings(ai: AiSettings): Promise<void> {
    currentSettings = ai
    if (!runtimePromise) return
    const task = syncQueue.then(async () => {
      const runtime = await runtimePromise!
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

  async function listAvailableModels(): Promise<AgentModelInfo[]> {
    const runtime = await ensureRuntime()
    return getAppModels(runtime)
      .map((model) => toModelInfo(model, providerNames))
      .filter((model): model is AgentModelInfo => model !== null)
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
    const rawModel = model
      ? activeProviderIds.has(model.provider)
        ? (runtime.getModel(model.provider, model.id) as unknown as RawModelLike | undefined)
        : undefined
      : resolveRawModel(runtime)
    if (!rawModel) {
      throw new Error(
        model
          ? `The model ${model.provider}/${model.id} is not configured.`
          : 'No AI model is configured. Add a provider and model in Preferences › AI.',
      )
    }
    return rawModel
  }

  async function complete(req: AiCompleteOptions): Promise<AiCompleteResult> {
    const runtime = await ensureRuntime()
    const rawModel = requireRawModel(runtime, req.model)
    const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const effectiveReasoning = resolveReasoningForModel(rawModel, req.reasoningEffort)
    const reasoning = effectiveReasoning === 'off' ? undefined : effectiveReasoning
    const userContent = req.images?.length
      ? [{ type: 'text' as const, text: req.prompt }, ...req.images]
      : req.prompt
    let assistant
    try {
      assistant = await runtime.completeSimple(
        rawModel as never,
        {
          systemPrompt: req.system,
          messages: [{ role: 'user', content: userContent, timestamp: Date.now() }],
        },
        {
          signal: AbortSignal.timeout(timeoutMs),
          maxRetries: 0,
          ...(reasoning ? { reasoning } : {}),
          ...(req.temperature !== undefined && !rawModel.reasoning ? { temperature: req.temperature } : {}),
        },
      )
    } catch (error) {
      throw formatCompletionError(error)
    }

    return extractAssistantResult(assistant as unknown as AssistantMessageLike, rawModel, providerNames)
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
    const { session: agent } = await sdk.createAgentSession({
      cwd: req.cwd,
      agentDir: options.agentDir(),
      modelRuntime: runtime,
      model: rawModel as never,
      thinkingLevel,
      tools: [...READ_ONLY_TASK_TOOLS],
      customTools: [gitTool],
      settingsManager,
      resourceLoader,
      sessionManager: sdk.SessionManager.inMemory(req.cwd),
    })

    const temperature = req.temperature
    if (temperature !== undefined && !rawModel.reasoning) {
      const baseStreamFn = agent.agent.streamFunction
      agent.agent.streamFunction = (model, context, streamOptions) =>
        baseStreamFn(model, context, { ...streamOptions, temperature })
    }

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
  ): void {
    forwardAgentSessionEvent(event, emit, summarizeTool)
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
    let personaPrompt = sessionOptions.personaPrompt?.trim() ?? ''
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
        if (personaPrompt) {
          event.systemPromptOptions.sections.bot_persona = personaPrompt
        } else {
          delete event.systemPromptOptions.sections.bot_persona
        }
        if (readOnly) {
          event.systemPromptOptions.sections.read_only = readOnlyPrompt
        } else {
          delete event.systemPromptOptions.sections.read_only
        }
      })
      agentExt.on('tool_call', async (event) => {
        if (readOnly && !readOnlyToolSet.has(event.toolName)) {
          return { block: true, reason: `Tool "${event.toolName}" is not available in read-only mode.` }
        }
        return sessionOptions.beforeToolCall({
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          input: event.input,
        })
      })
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
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd: sessionOptions.cwd,
      agentDir,
      settingsManager,
      extensionFactories: [
        { name: 'opengit-approvals', factory: approvalsExtension, hidden: true },
        ...(mcpExtensionFactory ? [{ name: 'opengit-mcp', factory: mcpExtensionFactory, hidden: true }] : []),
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

    const customTools: ToolDefinition[] = [
      ...(includeGitTool ? [createReadOnlyGitTool(sessionOptions.cwd, sdk.truncateHead)] : []),
      ...extraTools.map(wrapAgentCustomTool),
    ]
    let desiredReasoningEffort: AiReasoningEffort = sessionOptions.reasoningEffort ?? configuredDefaultReasoningEffort()
    const explicitInitialThinking =
      sessionOptions.reasoningEffort || !hasExistingHistory
        ? (initialModel ? clampReasoningEffort(desiredReasoningEffort, supportedReasoningLevels(initialModel)) : ('off' as const))
        : undefined
    let agent: Awaited<ReturnType<typeof sdk.createAgentSession>>['session']
    try {
      ;({ session: agent } = await sdk.createAgentSession({
        cwd: sessionOptions.cwd,
        agentDir,
        modelRuntime: runtime,
        ...(customTools.length > 0 ? { customTools } : {}),
        settingsManager,
        resourceLoader,
        ...(initialModel ? { model: initialModel as never } : {}),
        ...(explicitInitialThinking !== undefined ? { thinkingLevel: explicitInitialThinking } : {}),
        sessionManager,
      }))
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
      agent.setActiveToolsByName(nextTools)
    }
    applyToolMode(readOnly)

    // Strictly expose only app-configured models (never an ambient env-var model picked by the SDK).
    const activeModel = (): AgentModelInfo | null => {
      const m = agent.model as unknown as RawModelLike | undefined
      if (!m || !activeProviderIds.has(m.provider) || isChatModelDisabled(currentSettings, m)) return null
      // Re-resolve from runtime so updated names/capabilities are reflected.
      const latest = (runtime.getModel(m.provider, m.id) as unknown as RawModelLike | undefined) ?? m
      return toModelInfo(latest, providerNames)
    }

    const activeReasoningEffort = (): AiReasoningEffort => {
      const m = agent.model as unknown as RawModelLike | undefined
      if (!m || !activeProviderIds.has(m.provider) || isChatModelDisabled(currentSettings, m)) return 'off'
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
          forwardEvent(event, listener, effectiveSummarizeTool)
        })
      },
      prepareAttachments(attachments) {
        return readAttachments(imageTools, attachments, sessionOptions.cwd, {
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
        await agent.prompt(message, images ? { images } : undefined)
      },
      async steer(message, images) {
        if (!activeModel()) {
          throw new Error('No AI model is configured. Add a provider and model in Preferences › AI.')
        }
        await agent.steer(message, images)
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
        // A model turned off for chat is left behind, even mid-session.
        if (current && activeProviderIds.has(current.provider) && !isChatModelDisabled(currentSettings, current)) {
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
      setPersonaPrompt(nextPrompt) {
        personaPrompt = nextPrompt.trim()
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
      dispose() {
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
    listAvailableModels,
    listChatModels,
    resolveModel,
    complete,
    runReadOnlyTask,
    syncSettings,
    createChatSession,
    shutdown() {
      // Sessions are disposed by the chat manager; nothing extra to tear down here.
    },
  }
}
