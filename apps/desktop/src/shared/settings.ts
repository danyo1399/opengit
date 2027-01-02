import type {
  AgentConfig,
  AgentSettings,
  AiApiProtocol,
  AiChatModelSetting,
  AiChatReasoningEffortSetting,
  AiCustomModel,
  AiModelRef,
  AiPromptCacheAffinity,
  AiProviderConfig,
  AiReasoningEffort,
  AiSettings,
  AiWindowsShellTool,
  AppSettings,
  BotsSettings,
  ConflictPreventionRepoSettings,
  CustomTerminalConfig,
  GraphSettings,
  IssuesFilterScope,
  LeftPanelSettings,
  MergeMethod,
  NotificationCategorySettings,
  PreviewFeatureSettings,
  RemoteWebSettings,
  ThemeId,
  UserContextSettings,
} from './types'
import {
  DEFAULT_NOTIFICATION_CATEGORY_SETTINGS,
  normalizeNotificationCategorySettings,
} from './notifications'
import { DEFAULT_REMOTE_WEB_SETTINGS, normalizeRemoteWebSettings } from './remoteWeb'
import {
  DEFAULT_USER_CONTEXT_SETTINGS,
  DEFAULT_USER_CONTEXT_TIMEZONE,
  USER_CONTEXT_ABOUT_MAX_CHARS,
  USER_CONTEXT_NAME_MAX_CHARS,
  defaultUserContextSettings,
  listIanaTimezones,
  normalizeIanaTimezone,
  normalizeUserContextAboutMe,
  normalizeUserContextName,
  normalizeUserContextSettings,
  resolveSystemTimezone,
  sanitizeUserContextNameForPrompt,
} from './userContext'
import { normalizeAiPromptOverrides } from './aiPrompts'
import {
  DEFAULT_BOT_MESSAGE_COLLAPSE_MAX_LINES,
  DEFAULT_BOT_MESSAGE_MAX_HOPS,
  DEFAULT_BOT_PROACTIVE_IDLE_COMPACT,
  DEFAULT_BOT_RECORD_AI_EXCHANGES,
  DEFAULT_BOT_RECORD_AI_METRICS,
  DEFAULT_BOT_RESUME_COMPACT_IDLE_MS,
  DEFAULT_BOT_RESUME_COMPACT_MIN_TOKENS,
} from './bots'
import { DEFAULT_IGNORED_ARTIFACT_PATTERNS, normalizeIgnoredArtifactPatterns } from './worktreeStatus'

export {
  DEFAULT_IGNORED_ARTIFACT_PATTERNS,
  DEFAULT_NOTIFICATION_CATEGORY_SETTINGS,
  DEFAULT_REMOTE_WEB_SETTINGS,
  DEFAULT_USER_CONTEXT_SETTINGS,
  DEFAULT_USER_CONTEXT_TIMEZONE,
  USER_CONTEXT_ABOUT_MAX_CHARS,
  USER_CONTEXT_NAME_MAX_CHARS,
  defaultUserContextSettings,
  listIanaTimezones,
  normalizeAiPromptOverrides,
  normalizeIanaTimezone,
  normalizeIgnoredArtifactPatterns,
  normalizeNotificationCategorySettings,
  normalizeRemoteWebSettings,
  normalizeUserContextAboutMe,
  normalizeUserContextName,
  normalizeUserContextSettings,
  resolveSystemTimezone,
  sanitizeUserContextNameForPrompt,
}

/** A settings update: every part is optional, including the nested groups. */
export type SettingsPatch = Partial<
  Omit<
    AppSettings,
    | 'graph'
    | 'ai'
    | 'agents'
    | 'bots'
    | 'userContext'
    | 'remoteWeb'
    | 'customTerminal'
    | 'previewFeatures'
    | 'leftPanel'
    | 'notificationCategories'
  >
> & {
  graph?: Partial<GraphSettings>
  ai?: Partial<AiSettings>
  agents?: Partial<AgentSettings>
  bots?: Partial<BotsSettings>
  userContext?: Partial<UserContextSettings>
  remoteWeb?: Partial<RemoteWebSettings>
  customTerminal?: Partial<CustomTerminalConfig>
  previewFeatures?: Partial<PreviewFeatureSettings>
  leftPanel?: Partial<LeftPanelSettings>
  notificationCategories?: Partial<NotificationCategorySettings>
}

/** `current` with `patch` on top, the nested groups merged key by key. */
export function mergeSettings(current: AppSettings, patch: SettingsPatch): AppSettings {
  const ai: AiSettings = { ...current.ai, ...(patch.ai ?? {}) }
  const chatDisabledModels = normalizeModelRefKeys(ai.chatDisabledModels)
  if (chatDisabledModels) ai.chatDisabledModels = chatDisabledModels
  else delete ai.chatDisabledModels
  const disabledModels = normalizeModelRefKeys(ai.disabledModels)
  if (disabledModels) ai.disabledModels = disabledModels
  else delete ai.disabledModels
  if (ai.knownBuiltinModels !== undefined) {
    const knownBuiltinModels = normalizeModelRefKeys(ai.knownBuiltinModels, { preserveEmpty: true })
    if (knownBuiltinModels !== undefined) ai.knownBuiltinModels = knownBuiltinModels
    else delete ai.knownBuiltinModels
  } else {
    delete ai.knownBuiltinModels
  }
  const promptOverrides = normalizeAiPromptOverrides(ai.promptOverrides)
  if (promptOverrides) ai.promptOverrides = promptOverrides
  else delete ai.promptOverrides
  const reasoningEffort = validReasoningEffort(ai.reasoningEffort)
  if (reasoningEffort) ai.reasoningEffort = reasoningEffort
  else delete ai.reasoningEffort
  const chatReasoningEffort = validChatReasoningEffortSetting(ai.chatReasoningEffort)
  if (chatReasoningEffort) ai.chatReasoningEffort = chatReasoningEffort
  else delete ai.chatReasoningEffort
  const windowsShellTool = validWindowsShellTool(ai.windowsShellTool)
  if (windowsShellTool) ai.windowsShellTool = windowsShellTool
  else delete ai.windowsShellTool
  if (patch.ai?.providers !== undefined) {
    ai.providers = ai.providers.map((provider) => {
      const promptCacheAffinity = validPromptCacheAffinity(provider.promptCacheAffinity)
      const { promptCacheAffinity: _previousAffinity, ...providerRest } = provider
      return {
        ...providerRest,
        ...(promptCacheAffinity ? { promptCacheAffinity } : {}),
        models: provider.models.map((model) => {
          const reasoningLevels = normalizeCustomModelReasoningLevels(model.reasoning, model.reasoningLevels)
          const { reasoningLevels: _previous, ...rest } = model
          return reasoningLevels ? { ...rest, reasoningLevels } : rest
        }),
      }
    })
  }
  const agents: AgentSettings = {
    ...current.agents,
    ...(patch.agents ?? {}),
    recordConversations:
      typeof patch.agents?.recordConversations === 'boolean'
        ? patch.agents.recordConversations
        : current.agents.recordConversations,
  }
  if (patch.agents?.configs !== undefined) {
    agents.configs = normalizeAgentConfigs(patch.agents.configs)
  }
  if (patch.agents?.autoInstalledPlugins !== undefined) {
    agents.autoInstalledPlugins = normalizeAutoInstalledPlugins(patch.agents.autoInstalledPlugins)
  }
  const conflictPrevention =
    patch.conflictPrevention !== undefined ? normalizeConflictPrevention(patch.conflictPrevention) : current.conflictPrevention
  const repoAliases = patch.repoAliases !== undefined ? normalizeRepoAliases(patch.repoAliases) : current.repoAliases
  const liveServerRoots =
    patch.liveServerRoots !== undefined ? normalizeLiveServerRoots(patch.liveServerRoots) : current.liveServerRoots
  const leftPanel = normalizeLeftPanelSettings({
    ...current.leftPanel,
    ...(patch.leftPanel ?? {}),
  })
  const bots = patch.bots !== undefined ? normalizeBotsSettings(patch.bots, current.bots) : current.bots
  const userContext =
    patch.userContext !== undefined
      ? normalizeUserContextSettings(patch.userContext, current.userContext)
      : normalizeUserContextSettings(current.userContext)
  const remoteWeb = patch.remoteWeb !== undefined ? normalizeRemoteWebSettings(patch.remoteWeb, current.remoteWeb) : current.remoteWeb
  const notificationCategories =
    patch.notificationCategories !== undefined
      ? normalizeNotificationCategorySettings(patch.notificationCategories, current.notificationCategories)
      : normalizeNotificationCategorySettings(current.notificationCategories)
  return {
    ...current,
    ...patch,
    issuesScope: patch.issuesScope !== undefined ? validIssuesScope(patch.issuesScope) : current.issuesScope,
    autoFetchInterval: validAutoFetchInterval(patch.autoFetchInterval ?? current.autoFetchInterval),
    pullRequestMergeMethod:
      patch.pullRequestMergeMethod !== undefined
        ? validPullRequestMergeMethod(patch.pullRequestMergeMethod)
        : current.pullRequestMergeMethod,
    liveServerUsePreferredPort:
      typeof patch.liveServerUsePreferredPort === 'boolean'
        ? patch.liveServerUsePreferredPort
        : current.liveServerUsePreferredPort,
    smartAmendHint: typeof patch.smartAmendHint === 'boolean' ? patch.smartAmendHint : current.smartAmendHint,
    liveServerRoots,
    notificationCategories,
    graph: { ...current.graph, ...(patch.graph ?? {}) },
    ai,
    agents,
    bots,
    userContext,
    remoteWeb,
    conflictPrevention,
    repoAliases,
    customTerminal: { ...current.customTerminal, ...(patch.customTerminal ?? {}) },
    previewFeatures: { ...current.previewFeatures, ...(patch.previewFeatures ?? {}) },
    leftPanel,
  }
}

export type PreviewFeatureKey = keyof PreviewFeatureSettings

export interface PreviewFeatureDescriptor {
  key: PreviewFeatureKey
  label: string
  hint: string
}

/** Default profile-level settings for persistent AI bots. */
export const DEFAULT_BOTS_SETTINGS: BotsSettings = {
  resumeCompactIdleMs: DEFAULT_BOT_RESUME_COMPACT_IDLE_MS,
  resumeCompactMinTokens: DEFAULT_BOT_RESUME_COMPACT_MIN_TOKENS,
  proactiveIdleCompact: DEFAULT_BOT_PROACTIVE_IDLE_COMPACT,
  recordAiExchanges: DEFAULT_BOT_RECORD_AI_EXCHANGES,
  recordAiMetrics: DEFAULT_BOT_RECORD_AI_METRICS,
  messageMaxHops: DEFAULT_BOT_MESSAGE_MAX_HOPS,
  messageCollapseMaxLines: DEFAULT_BOT_MESSAGE_COLLAPSE_MAX_LINES,
}

/** Default state for all experimental preview features (every toggle off by default). */
export const DEFAULT_PREVIEW_FEATURES: PreviewFeatureSettings = {
  overlappingLinesWarning: false,
  oneClickUpdates: false,
}

/** Minimum body height in pixels for an expanded left panel section. */
export const MIN_LEFT_PANEL_SECTION_HEIGHT = 80

/** Default left side panel customization (all sections shown in default order). */
export const DEFAULT_LEFT_PANEL_SETTINGS: LeftPanelSettings = {
  hiddenSections: [],
  sectionOrder: [],
  sectionOpen: {},
  sectionHeights: {},
}

/** Registry of experimental preview feature toggles rendered on Preferences > Preview features. */
export const PREVIEW_FEATURES: readonly PreviewFeatureDescriptor[] = [
  {
    key: 'overlappingLinesWarning',
    label: 'Overlapping lines warning',
    hint: 'Warn when sibling worktrees or active branches modify overlapping files or line ranges.',
  },
  {
    key: 'oneClickUpdates',
    label: 'One-click updates',
    hint: 'Download and install updates directly inside opengit instead of showing a link to the latest GitHub release.',
  },
]

export const DEFAULT_AI_SETTINGS: AiSettings = {
  providers: [],
  defaultModel: null,
  chatModel: null,
}

/** Sentinel value for `AiSettings.chatModel` meaning "reuse the last model used in Agent chat". */
export const CHAT_MODEL_LAST_USED = 'last' as const

/** Ordered reasoning / thinking effort levels supported by AI models. */
export const AI_REASONING_EFFORTS: readonly AiReasoningEffort[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Default reasoning effort levels assumed for reasoning models without explicit `thinkingLevelMap` overrides. */
export const DEFAULT_MODEL_REASONING_LEVELS: readonly AiReasoningEffort[] = ['off', 'minimal', 'low', 'medium', 'high']

/** Default reasoning effort used when none is configured. */
export const DEFAULT_AI_REASONING_EFFORT: AiReasoningEffort = 'medium'

/** Human-readable labels for each reasoning effort level. */
export const AI_REASONING_EFFORT_LABELS: Readonly<Record<AiReasoningEffort, string>> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
}

const VALID_REASONING_EFFORTS: ReadonlySet<string> = new Set(AI_REASONING_EFFORTS)

/** Return a validated reasoning effort level, or undefined for missing/invalid values. */
export function validReasoningEffort(value: unknown): AiReasoningEffort | undefined {
  return typeof value === 'string' && VALID_REASONING_EFFORTS.has(value) ? (value as AiReasoningEffort) : undefined
}

/** Normalize the `chatReasoningEffort` preference (a valid effort level, or `null`). */
export function validChatReasoningEffortSetting(value: unknown): AiChatReasoningEffortSetting {
  return validReasoningEffort(value) ?? null
}

/** Effective default reasoning effort from AI settings, falling back to `'medium'`. */
export function effectiveAiReasoningEffort(ai: Pick<AiSettings, 'reasoningEffort'> | undefined): AiReasoningEffort {
  return validReasoningEffort(ai?.reasoningEffort) ?? DEFAULT_AI_REASONING_EFFORT
}

/** Effective Agent chat reasoning effort from AI settings, falling back to `reasoningEffort` → `'medium'`. */
export function effectiveChatReasoningEffort(
  ai: Pick<AiSettings, 'reasoningEffort' | 'chatReasoningEffort'> | undefined,
): AiReasoningEffort {
  return validReasoningEffort(ai?.chatReasoningEffort) ?? effectiveAiReasoningEffort(ai)
}

/** Supported prompt-cache session affinity modes for OpenAI-compatible provider APIs. */
export const AI_PROMPT_CACHE_AFFINITY_MODES: readonly AiPromptCacheAffinity[] = ['auto', 'openai', 'openrouter', 'off']

/** Default prompt-cache session affinity mode when omitted or invalid. */
export const DEFAULT_AI_PROMPT_CACHE_AFFINITY: AiPromptCacheAffinity = 'auto'

const VALID_PROMPT_CACHE_AFFINITIES: ReadonlySet<string> = new Set(AI_PROMPT_CACHE_AFFINITY_MODES)

/** OpenAI-compatible APIs that support prompt-cache session affinity settings. */
const PROMPT_CACHE_AFFINITY_APIS: ReadonlySet<string> = new Set(['openai-completions', 'openai-responses'])

/** Return a validated prompt-cache affinity mode, or undefined for missing/invalid values. */
export function validPromptCacheAffinity(value: unknown): AiPromptCacheAffinity | undefined {
  return typeof value === 'string' && VALID_PROMPT_CACHE_AFFINITIES.has(value)
    ? (value as AiPromptCacheAffinity)
    : undefined
}

/** Resolve the effective prompt-cache affinity mode for a provider, defaulting to `'auto'`. */
export function effectivePromptCacheAffinity(
  provider: Pick<AiProviderConfig, 'promptCacheAffinity'> | undefined,
): AiPromptCacheAffinity {
  return validPromptCacheAffinity(provider?.promptCacheAffinity) ?? DEFAULT_AI_PROMPT_CACHE_AFFINITY
}

/** Whether a Pi model API supports OpenAI prompt-cache session affinity configuration. */
export function isPromptCacheAffinityApi(api: string | null | undefined): api is 'openai-completions' | 'openai-responses' {
  return typeof api === 'string' && PROMPT_CACHE_AFFINITY_APIS.has(api)
}

/** Supported Pi SDK coding shell tool choices on Windows. */
export const AI_WINDOWS_SHELL_TOOLS: readonly AiWindowsShellTool[] = ['powershell', 'bash']

/** Default Pi SDK coding shell tool on Windows when none is configured. */
export const DEFAULT_AI_WINDOWS_SHELL_TOOL: AiWindowsShellTool = 'powershell'

const VALID_WINDOWS_SHELL_TOOLS: ReadonlySet<string> = new Set(AI_WINDOWS_SHELL_TOOLS)

/** Return a validated Windows Pi SDK shell tool choice, or undefined for missing/invalid values. */
export function validWindowsShellTool(value: unknown): AiWindowsShellTool | undefined {
  return typeof value === 'string' && VALID_WINDOWS_SHELL_TOOLS.has(value)
    ? (value as AiWindowsShellTool)
    : undefined
}

function runtimePlatform(): string {
  const proc = (globalThis as { process?: { platform?: unknown } }).process
  return typeof proc?.platform === 'string' ? proc.platform : 'linux'
}

/**
 * Effective Pi SDK coding shell tool for the target platform.
 * On Windows (`win32`), uses `ai.windowsShellTool` when valid or defaults to `'powershell'`.
 * On all non-Windows platforms, always returns `'bash'` because Pi SDK's `powershell` tool is Windows-only.
 */
export function effectivePiShellTool(
  ai: Pick<AiSettings, 'windowsShellTool'> | undefined,
  platform: string = runtimePlatform(),
): AiWindowsShellTool {
  if (platform !== 'win32') return 'bash'
  return validWindowsShellTool(ai?.windowsShellTool) ?? DEFAULT_AI_WINDOWS_SHELL_TOOL
}

/** Supported reasoning effort levels for a raw backend model (matching pi-ai's `getSupportedThinkingLevels`). */
export function supportedReasoningLevels(
  model: { reasoning?: boolean; thinkingLevelMap?: Partial<Record<AiReasoningEffort, string | null>> } | null | undefined,
): AiReasoningEffort[] {
  if (!model?.reasoning) return ['off']
  return AI_REASONING_EFFORTS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return mapped !== undefined
    return true
  })
}

/**
 * Validate, deduplicate, and canonically order a custom model's explicit `reasoningLevels`.
 * Returns `undefined` when `reasoning` is not `true`, when empty/invalid, or when identical to
 * the default `off..high` set so defaults remain omitted cleanly.
 */
export function normalizeCustomModelReasoningLevels(reasoning: unknown, raw: unknown): AiReasoningEffort[] | undefined {
  if (reasoning !== true || !Array.isArray(raw)) return undefined
  const valid = new Set<AiReasoningEffort>()
  for (const item of raw) {
    const level = validReasoningEffort(item)
    if (level) valid.add(level)
  }
  const ordered = AI_REASONING_EFFORTS.filter((level) => valid.has(level))
  if (ordered.length === 0) return undefined
  if (
    ordered.length === DEFAULT_MODEL_REASONING_LEVELS.length &&
    DEFAULT_MODEL_REASONING_LEVELS.every((level, index) => ordered[index] === level)
  ) {
    return undefined
  }
  return ordered
}

/**
 * Build a `pi-ai` `thinkingLevelMap` for a custom model from its explicit `reasoningLevels`.
 * Returns `undefined` when `reasoning` is not `true` or when no non-default levels are configured.
 */
export function customModelThinkingLevelMap(
  model: Pick<AiCustomModel, 'reasoning' | 'reasoningLevels'> | null | undefined,
): Partial<Record<AiReasoningEffort, string | null>> | undefined {
  if (model?.reasoning !== true) return undefined
  const levels = normalizeCustomModelReasoningLevels(model.reasoning, model.reasoningLevels)
  if (!levels) return undefined
  const included = new Set<AiReasoningEffort>(levels)
  const map: Partial<Record<AiReasoningEffort, string | null>> = {}
  for (const level of AI_REASONING_EFFORTS) {
    if (level === 'xhigh' || level === 'max') {
      if (included.has(level)) map[level] = level
    } else if (!included.has(level)) {
      map[level] = null
    }
  }
  return Object.keys(map).length > 0 ? map : undefined
}

/** Supported reasoning effort levels for an `AgentModelInfo` exposed to the renderer / chat manager. */
export function modelReasoningLevels(
  model: { reasoning?: boolean; reasoningLevels?: readonly AiReasoningEffort[] } | null | undefined,
): AiReasoningEffort[] {
  if (!model?.reasoning) return ['off']
  if (Array.isArray(model.reasoningLevels)) {
    const valid = new Set(model.reasoningLevels.map((item) => validReasoningEffort(item)).filter((item): item is AiReasoningEffort => Boolean(item)))
    const ordered = AI_REASONING_EFFORTS.filter((level) => valid.has(level))
    if (ordered.length > 0) return ordered
  }
  return [...DEFAULT_MODEL_REASONING_LEVELS]
}

/** Clamp `effort` to the closest level in `supported` (matching pi-ai's `clampThinkingLevel`). */
export function clampReasoningEffort(effort: AiReasoningEffort, supported: readonly AiReasoningEffort[]): AiReasoningEffort {
  if (supported.includes(effort)) return effort
  const requestedIndex = AI_REASONING_EFFORTS.indexOf(effort)
  if (requestedIndex === -1) return supported[0] ?? 'off'
  for (let i = requestedIndex; i < AI_REASONING_EFFORTS.length; i++) {
    const candidate = AI_REASONING_EFFORTS[i]
    if (supported.includes(candidate)) return candidate
  }
  for (let i = requestedIndex - 1; i >= 0; i--) {
    const candidate = AI_REASONING_EFFORTS[i]
    if (supported.includes(candidate)) return candidate
  }
  return supported[0] ?? 'off'
}

/** Whether an `AiChatModelSetting` is an explicit `AiModelRef` (as opposed to `null` or `'last'`). */
export function isExplicitModelRef(value: AiChatModelSetting | undefined): value is AiModelRef {
  return value !== null && value !== undefined && typeof value === 'object'
}

export type GraphColumnKey = 'showRefs' | 'showGraph' | 'showMessage' | 'showAuthor' | 'showDate' | 'showSha'

export const GRAPH_COLUMN_KEYS: readonly GraphColumnKey[] = [
  'showRefs',
  'showGraph',
  'showMessage',
  'showAuthor',
  'showDate',
  'showSha',
]

export type GraphLayoutPreset = Pick<GraphSettings, GraphColumnKey | 'compactGraph'>

/** Standard commit graph column layout. */
export const DEFAULT_GRAPH_LAYOUT: GraphLayoutPreset = {
  showRefs: true,
  showGraph: true,
  showMessage: true,
  showAuthor: false,
  showDate: true,
  showSha: false,
  compactGraph: false,
}

/** Compact commit graph column layout with narrow dot lanes and fewer columns. */
export const COMPACT_GRAPH_LAYOUT: GraphLayoutPreset = {
  showRefs: true,
  showGraph: true,
  showMessage: true,
  showAuthor: false,
  showDate: false,
  showSha: false,
  compactGraph: true,
}

/** Count how many commit graph columns are currently visible. */
export function visibleGraphColumnCount(graph: Pick<GraphSettings, GraphColumnKey>): number {
  let count = 0
  for (const key of GRAPH_COLUMN_KEYS) {
    if (graph[key]) count++
  }
  return count
}

/** First TCP port tried when `liveServerUsePreferredPort` is enabled (scans upward before falling back to an ephemeral port). */
export const LIVE_SERVER_PREFERRED_PORT = 5500

/** Settings on a fresh profile; also fills in any key missing from an older settings file. */
export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  uiScale: 'md',
  zoom: 100,
  diffLayout: 'hunk',
  wordDiff: true,
  ignoreWhitespace: false,
  diffWordWrap: false,
  editorWordWrap: false,
  contextLines: 3,
  defaultPull: 'merge',
  autoFetch: true,
  autoFetchInterval: 3,
  pruneOnFetch: false,
  graph: {
    showRemoteBranches: true,
    showTags: true,
    showStashes: true,
    showHeadRefs: true,
    colorByLane: true,
    ...DEFAULT_GRAPH_LAYOUT,
    useAuthorDate: false,
    relativeDates: true,
    pageSize: 500,
  },
  terminal: '',
  terminalInApp: true,
  customTerminal: {
    command: '',
    args: '',
    commandArgs: '',
  },
  editor: '',
  diffTool: '',
  gitPath: '',
  confirmDiscardAll: true,
  confirmForcePush: true,
  changesView: 'path',
  issuesScope: 'mine',
  pullRequestMergeMethod: 'merge',
  pushAfterCommit: false,
  smartAmendHint: true,
  startInLaunchpad: false,
  reopenLastTabs: true,
  extendedActivityLog: false,
  systemNotifications: false,
  notificationCategories: DEFAULT_NOTIFICATION_CATEGORY_SETTINGS,
  liveServerUsePreferredPort: false,
  liveServerRoots: {},
  predictTargetConflicts: true,
  conflictPrevention: {},
  repoAliases: {},
  previewFeatures: DEFAULT_PREVIEW_FEATURES,
  leftPanel: DEFAULT_LEFT_PANEL_SETTINGS,
  ai: DEFAULT_AI_SETTINGS,
  agents: {
    showWorktreeWip: true,
    switchWorktreeOnSessionStart: true,
    recordConversations: true,
    setupCommands: {},
    defaultAgent: '',
    chatAccess: 'ask',
    chatMinimalView: false,
    chatSessionsSidebar: false,
    ignoredArtifactPatterns: [...DEFAULT_IGNORED_ARTIFACT_PATTERNS],
    configs: {},
    autoInstalledPlugins: [],
  },
  bots: DEFAULT_BOTS_SETTINGS,
  userContext: DEFAULT_USER_CONTEXT_SETTINGS,
  remoteWeb: DEFAULT_REMOTE_WEB_SETTINGS,
}

const VALID_PROTOCOLS: ReadonlySet<string> = new Set(['openai-completions', 'openai-responses', 'anthropic-messages'])

function validProtocol(value: unknown): AiApiProtocol {
  return typeof value === 'string' && VALID_PROTOCOLS.has(value) ? (value as AiApiProtocol) : 'openai-completions'
}

function validModelRef(value: unknown): AiModelRef | null {
  if (!value || typeof value !== 'object') return null
  const { provider, id } = value as { provider?: unknown; id?: unknown }
  if (typeof provider !== 'string' || !provider.trim() || typeof id !== 'string' || !id.trim()) return null
  return { provider: provider.trim(), id: id.trim() }
}

function validChatModelSetting(value: unknown): AiChatModelSetting {
  if (value === CHAT_MODEL_LAST_USED) return CHAT_MODEL_LAST_USED
  return validModelRef(value)
}

function normalizeCustomModel(raw: unknown): AiCustomModel | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const id = typeof item.id === 'string' ? item.id.trim() : ''
  if (!id) return null
  const reasoningLevels = normalizeCustomModelReasoningLevels(item.reasoning, item.reasoningLevels)
  return {
    id,
    ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}),
    ...(typeof item.images === 'boolean' ? { images: item.images } : {}),
    ...(typeof item.reasoning === 'boolean' ? { reasoning: item.reasoning } : {}),
    ...(reasoningLevels ? { reasoningLevels } : {}),
    ...(typeof item.contextWindow === 'number' && item.contextWindow > 0 ? { contextWindow: Math.floor(item.contextWindow) } : {}),
    ...(typeof item.maxTokens === 'number' && item.maxTokens > 0 ? { maxTokens: Math.floor(item.maxTokens) } : {}),
  }
}

function normalizeHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const entries = Object.entries(raw as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[0] === 'string' && entry[0].trim().length > 0 && typeof entry[1] === 'string',
  )
  return entries.length > 0 ? Object.fromEntries(entries.map(([k, v]) => [k.trim(), v])) : undefined
}

function normalizeProvider(raw: unknown, decryptedKeys?: Record<string, string>): AiProviderConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const id = typeof item.id === 'string' ? item.id.trim() : ''
  if (!id) return null
  const kind = item.kind === 'builtin' ? 'builtin' : 'custom'
  const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id
  const baseUrl = typeof item.baseUrl === 'string' && item.baseUrl.trim() ? item.baseUrl.trim() : undefined
  const apiKey = decryptedKeys?.[id] ?? (typeof item.apiKey === 'string' ? item.apiKey : '')
  const models = Array.isArray(item.models) ? item.models.map(normalizeCustomModel).filter((m): m is AiCustomModel => m !== null) : []
  const headers = normalizeHeaders(item.headers)
  const promptCacheAffinity = validPromptCacheAffinity(item.promptCacheAffinity)
  return {
    id,
    name,
    kind,
    enabled: item.enabled !== false,
    ...(kind === 'custom' ? { api: validProtocol(item.api) } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    apiKey,
    ...(headers ? { headers } : {}),
    ...(promptCacheAffinity ? { promptCacheAffinity } : {}),
    models,
  }
}

/** Validated list of `provider/modelId` keys, or undefined when there are none to keep (unless `preserveEmpty` is true). */
function normalizeModelRefKeys(raw: unknown, options?: { preserveEmpty?: boolean }): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const keys: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const parsed = parseModelRefKey(item.trim())
    if (!parsed) continue
    const provider = parsed.provider.trim()
    const id = parsed.id.trim()
    if (!provider || !id) continue
    const key = modelRefKey({ provider, id })
    if (!keys.includes(key)) keys.push(key)
  }
  if (keys.length > 0) return keys
  return options?.preserveEmpty ? [] : undefined
}

/**
 * Normalize AI settings from disk, migrating the legacy single-provider shape
 * (`{ provider: 'openai' | 'anthropic' | 'none', baseUrl, model, apiKey }`) automatically.
 */
export function normalizeAiSettings(raw: unknown, options: { decryptedKeys?: Record<string, string>; legacyApiKey?: string } = {}): AiSettings {
  if (!raw || typeof raw !== 'object') return DEFAULT_AI_SETTINGS
  const obj = raw as Record<string, unknown>
  if (Array.isArray(obj.providers)) {
    const providers = obj.providers
      .map((entry) => normalizeProvider(entry, options.decryptedKeys))
      .filter((entry): entry is AiProviderConfig => entry !== null)
    const chatDisabledModels = normalizeModelRefKeys(obj.chatDisabledModels)
    const disabledModels = normalizeModelRefKeys(obj.disabledModels)
    const knownBuiltinModels = normalizeModelRefKeys(obj.knownBuiltinModels, { preserveEmpty: true })
    const promptOverrides = normalizeAiPromptOverrides(obj.promptOverrides)
    const reasoningEffort = validReasoningEffort(obj.reasoningEffort)
    const chatReasoningEffort = validChatReasoningEffortSetting(obj.chatReasoningEffort)
    const windowsShellTool = validWindowsShellTool(obj.windowsShellTool)
    return {
      providers,
      defaultModel: validModelRef(obj.defaultModel),
      chatModel: validChatModelSetting(obj.chatModel),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(chatReasoningEffort ? { chatReasoningEffort } : {}),
      ...(windowsShellTool ? { windowsShellTool } : {}),
      ...(disabledModels ? { disabledModels } : {}),
      ...(knownBuiltinModels !== undefined ? { knownBuiltinModels } : {}),
      ...(chatDisabledModels ? { chatDisabledModels } : {}),
      ...(promptOverrides ? { promptOverrides } : {}),
    }
  }
  // Legacy single-provider migration.
  const legacyProvider = obj.provider
  if (legacyProvider === 'openai' || legacyProvider === 'anthropic') {
    const baseUrl = typeof obj.baseUrl === 'string' ? obj.baseUrl.trim() : ''
    const model = typeof obj.model === 'string' ? obj.model.trim() : ''
    const apiKey = options.legacyApiKey ?? (typeof obj.apiKey === 'string' ? obj.apiKey : '')
    const id = 'custom'
    const provider: AiProviderConfig = {
      id,
      name: legacyProvider === 'anthropic' ? 'Anthropic (migrated)' : 'OpenAI-compatible (migrated)',
      kind: 'custom',
      enabled: true,
      api: legacyProvider === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
      baseUrl: baseUrl || (legacyProvider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'),
      apiKey,
      models: model ? [{ id: model, name: model, images: true }] : [],
    }
    return {
      providers: [provider],
      defaultModel: model ? { provider: id, id: model } : null,
      chatModel: null,
    }
  }
  return DEFAULT_AI_SETTINGS
}

/** Whether a single configured provider has enough information to serve requests. */
export function isProviderUsable(provider: AiProviderConfig): boolean {
  if (!provider.enabled || !provider.id.trim()) return false
  if (provider.kind === 'builtin') return provider.apiKey.trim().length > 0
  return Boolean(provider.baseUrl?.trim()) && provider.models.some((model) => model.id.trim().length > 0)
}

/** Whether at least one AI provider is enabled and ready to use. */
export function isAiConfigured(ai: AiSettings): boolean {
  return ai.providers.some(isProviderUsable)
}

/** Stable string key for a model reference (provider IDs cannot contain `/`). */
export function modelRefKey(ref: AiModelRef): string {
  return `${ref.provider}/${ref.id}`
}

/** Whether a model has been turned off globally across all pickers and automatic resolution. */
export function isModelDisabled(ai: Pick<AiSettings, 'disabledModels'>, ref: AiModelRef): boolean {
  return (ai.disabledModels ?? []).includes(modelRefKey(ref))
}

/** Whether a model has been turned off for agent chat. */
export function isChatModelDisabled(ai: Pick<AiSettings, 'chatDisabledModels'>, ref: AiModelRef): boolean {
  return (ai.chatDisabledModels ?? []).includes(modelRefKey(ref))
}

export interface ReconcileBuiltinCatalogResult {
  /** Updated `AiSettings` when `knownBuiltinModels` or `disabledModels` changed, otherwise `null`. */
  nextAi: AiSettings | null
  /** Model keys newly added to `knownBuiltinModels` as enabled (rollout or first-time provider setup). */
  seededEnabled: string[]
  /** Model keys newly discovered and auto-disabled (added to both `knownBuiltinModels` and `disabledModels`). */
  autoDisabled: string[]
}

/**
 * Reconcile the profile's persisted `knownBuiltinModels` baseline and global `disabledModels`
 * against the currently available built-in Pi catalog models for configured built-in providers.
 *
 * Rules:
 * - Pre-feature rollout (`knownBuiltinModels === undefined`): seeds all currently available built-in
 *   models for configured built-in providers into `knownBuiltinModels` as enabled (or `[]` when none).
 * - First setup of a built-in provider (no keys for that provider in `knownBuiltinModels` yet):
 *   seeds that provider's current built-in catalog models into `knownBuiltinModels` as enabled.
 * - Subsequent discovery (remote refresh OR bundled/cached Pi SDK upgrade, including offline):
 *   any built-in catalog model key absent from `knownBuiltinModels` (and not a user-added model in
 *   `provider.models`) is added to BOTH `knownBuiltinModels` and `disabledModels`.
 * - Existing `knownBuiltinModels` entries are always retained (so temporarily removed then
 *   reappearing models are never treated as newly discovered again).
 * - Custom providers (`kind: 'custom'`) and user-added models (`provider.models`) are exempt.
 */
export function reconcileBuiltinCatalogSettings(
  ai: AiSettings,
  builtinCatalogModelIdsByProvider: ReadonlyMap<string, readonly string[]>,
  options?: { providerIds?: readonly string[] },
): ReconcileBuiltinCatalogResult {
  const isRollout = ai.knownBuiltinModels === undefined
  const existingKnown = ai.knownBuiltinModels ?? []
  const knownSet = new Set(existingKnown)
  const knownProviders = new Set<string>()
  for (const key of existingKnown) {
    const parsed = parseModelRefKey(key)
    if (parsed) knownProviders.add(parsed.provider)
  }

  const existingDisabled = ai.disabledModels ?? []
  const disabledSet = new Set(existingDisabled)
  const nextKnown = [...existingKnown]
  const nextDisabled = [...existingDisabled]
  const seededEnabled: string[] = []
  const autoDisabled: string[] = []

  const filterSet = !isRollout && options?.providerIds ? new Set(options.providerIds) : null

  for (const provider of ai.providers) {
    if (provider.kind !== 'builtin' || !isProviderUsable(provider)) continue
    if (filterSet && !filterSet.has(provider.id)) continue
    const catalogIds = builtinCatalogModelIdsByProvider.get(provider.id)
    if (!catalogIds || catalogIds.length === 0) continue

    const userModelIds = new Set(provider.models.map((m) => m.id.trim()).filter((id) => id.length > 0))
    const isInitialProviderSeed = isRollout || !knownProviders.has(provider.id)

    for (const rawId of catalogIds) {
      const id = rawId.trim()
      if (!id) continue
      const key = modelRefKey({ provider: provider.id, id })
      if (knownSet.has(key)) continue

      knownSet.add(key)
      nextKnown.push(key)

      if (isInitialProviderSeed || userModelIds.has(id)) {
        seededEnabled.push(key)
      } else {
        autoDisabled.push(key)
        if (!disabledSet.has(key)) {
          disabledSet.add(key)
          nextDisabled.push(key)
        }
      }
    }
  }

  const knownChanged = isRollout || nextKnown.length !== existingKnown.length
  const disabledChanged = nextDisabled.length !== existingDisabled.length

  if (!knownChanged && !disabledChanged) {
    return { nextAi: null, seededEnabled, autoDisabled }
  }

  const nextAi: AiSettings = {
    ...ai,
    knownBuiltinModels: nextKnown,
    ...(nextDisabled.length > 0 ? { disabledModels: nextDisabled } : {}),
  }
  if (nextDisabled.length === 0) delete nextAi.disabledModels

  return { nextAi, seededEnabled, autoDisabled }
}

/** Parse a `provider/modelId` key back into a model reference. */
export function parseModelRefKey(key: string): AiModelRef | null {
  const slash = key.indexOf('/')
  if (slash <= 0 || slash === key.length - 1) return null
  return { provider: key.slice(0, slash), id: key.slice(slash + 1) }
}

/** Slugify a user-chosen name into a safe custom provider id. */
export function slugifyProviderId(name: string, existing: ReadonlySet<string>): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'custom'
  if (!existing.has(base)) return base
  let n = 2
  while (existing.has(`${base}-${n}`)) n++
  return `${base}-${n}`
}

/** The zooms the window can be at, in percent, smallest first. */
export const ZOOM_LEVELS: readonly number[] = [50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 175, 200, 250, 300]

/** Chromium zoom factor applied at 100% so the former 110% size is the new 100% baseline. */
export const ZOOM_BASE_FACTOR = 1.1

/** Convert a zoom percentage setting into the Chromium zoom factor to apply. */
export function zoomToFactor(zoom: number): number {
  return Number(((validZoom(zoom) / 100) * ZOOM_BASE_FACTOR).toFixed(4))
}

/** The zoom one step in or out of `current`, which stays where it is at either end. */
export function stepZoom(current: number, direction: 1 | -1): number {
  const next = direction > 0 ? ZOOM_LEVELS.find((level) => level > current) : ZOOM_LEVELS.findLast((level) => level < current)
  return next ?? current
}

/** Normalize per-agent settings from disk, discarding unknown or default-only entries. */
export function normalizeAgentConfigs(raw: unknown): Record<string, AgentConfig> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, AgentConfig> = {}
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    const key = id.trim()
    if (!key || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const obj = entry as { allowAllTools?: unknown; defaultModel?: unknown }
    const allowAllTools = obj.allowAllTools === true
    const defaultModel = typeof obj.defaultModel === 'string' ? obj.defaultModel.trim() : ''
    if (allowAllTools || defaultModel) {
      result[key] = { allowAllTools, ...(defaultModel ? { defaultModel } : {}) }
    }
  }
  return result
}

/** Normalize handled agent plugin ids from disk, trimming and deduplicating entries. */
export function normalizeAutoInstalledPlugins(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

/** Normalize a custom terminal emulator configuration from disk. */
export function normalizeCustomTerminal(raw: unknown): CustomTerminalConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { command: '', args: '', commandArgs: '' }
  }
  const item = raw as Record<string, unknown>
  return {
    command: typeof item.command === 'string' ? item.command : '',
    args: typeof item.args === 'string' ? item.args : '',
    commandArgs: typeof item.commandArgs === 'string' ? item.commandArgs : '',
  }
}

/** Default base-branch glob patterns for Conflict Prevention. */
export const DEFAULT_CONFLICT_BASE_BRANCHES: readonly string[] = ['**']

/** Default per-repository Conflict Prevention configuration. */
export const DEFAULT_CONFLICT_PREVENTION_REPO: ConflictPreventionRepoSettings = {
  enabled: true,
  baseBranches: ['**'],
}

/** Canonical string key for a repository path or commonDir in Conflict Prevention settings. */
export function normalizeConflictRepoKey(repoPath: string): string {
  return repoPath.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
}

/** Canonical string key for a repository commonDir or path in per-repository alias settings. */
export const normalizeRepoAliasKey = normalizeConflictRepoKey

/** Normalize per-repository display aliases from disk, trimming values and dropping empty or invalid entries. */
export function normalizeRepoAliases(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, string> = {}
  for (const [rawKey, rawValue] of Object.entries(raw as Record<string, unknown>)) {
    const trimmedKey = rawKey.trim()
    if (!trimmedKey || typeof rawValue !== 'string') continue
    const trimmedValue = rawValue.trim()
    if (!trimmedValue) continue
    result[normalizeRepoAliasKey(trimmedKey)] = trimmedValue
  }
  return result
}

/** Read the configured display alias for a repository commonDir, if any. */
export function repoAliasFor(
  settings: Pick<AppSettings, 'repoAliases'>,
  commonDir: string | undefined | null,
): string | undefined {
  if (!commonDir) return undefined
  const value = settings.repoAliases?.[normalizeRepoAliasKey(commonDir)]?.trim()
  return value || undefined
}

/** Return an updated `repoAliases` map with `alias` set for `commonDir`, or removed when empty/whitespace. */
export function setRepoAlias(
  settings: Pick<AppSettings, 'repoAliases'>,
  commonDir: string,
  alias: string,
): Record<string, string> {
  const next = normalizeRepoAliases(settings.repoAliases)
  const trimmedKey = commonDir.trim()
  if (!trimmedKey) return next
  const key = normalizeRepoAliasKey(trimmedKey)
  const trimmed = alias.trim()
  if (trimmed) next[key] = trimmed
  else delete next[key]
  return next
}

export interface RepoAliasLookup {
  repoPath: string
  commonDir?: string | null
  commonDirs?: Readonly<Record<string, string>>
  fallbackName?: string | null
}

/** Return the matching normalized key and alias for a repository, if one is configured. */
export function findRepoAlias(
  repoAliases: Readonly<Record<string, string>> | undefined,
  lookup: Pick<RepoAliasLookup, 'repoPath' | 'commonDir' | 'commonDirs'>,
): { key: string; alias: string } | null {
  if (!repoAliases) return null
  const read = (candidate: string): { key: string; alias: string } | null => {
    const key = normalizeRepoAliasKey(candidate)
    const value = repoAliases[key]?.trim()
    return value ? { key, alias: value } : null
  }
  if (lookup.commonDir) return read(lookup.commonDir)
  const normalizedPath = normalizeRepoAliasKey(lookup.repoPath)
  const mappedCommonDir = lookup.commonDirs?.[normalizedPath]
  if (mappedCommonDir) return read(mappedCommonDir)
  // Fallback for unopened repos before commonDir resolution finishes (or when unavailable on disk).
  const dotGitKey = normalizedPath === '/' ? '/.git' : `${normalizedPath}/.git`
  return read(dotGitKey) ?? read(normalizedPath)
}

/** Resolve the display name for a repository: alias, then stored snapshot/fallback name, then folder name. */
export function resolveRepoDisplayName(
  repoAliases: Readonly<Record<string, string>> | undefined,
  lookup: RepoAliasLookup,
): string {
  const matched = findRepoAlias(repoAliases, lookup)
  if (matched) return matched.alias
  const fallback = lookup.fallbackName?.trim()
  if (fallback) return fallback
  const normalized = normalizeRepoAliasKey(lookup.repoPath)
  return normalized.split('/').filter(Boolean).at(-1) ?? lookup.repoPath
}

/** Format a repository tab label, appending the linked worktree name as `name · worktree`. */
export function formatRepoTabLabel(displayName: string, worktree?: string | null): string {
  return worktree ? `${displayName} · ${worktree}` : displayName
}

/** Canonical string key for a repository commonDir or path in Live Server known-roots settings. */
export const normalizeLiveServerRootsKey = normalizeConflictRepoKey

/**
 * Normalize a repo-relative Live Server root folder to a canonical POSIX path
 * (`""` for the repository root), or return `null` when invalid (traversal, null bytes, or `.git`).
 */
export function normalizeLiveServerRoot(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.includes('\0')) return null
  let normalized = trimmed.replace(/\\/g, '/')
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  if (normalized === '.') normalized = ''
  normalized = normalized.replace(/^\/+|\/+$/g, '')
  if (!normalized) return ''
  const segments = normalized.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git')) {
    return null
  }
  return segments.join('/')
}

/** Composite string key identifying a Live Server instance by `(repoPath, root)`. */
export function liveServerInstanceKey(repoPath: string, root = ''): string {
  const repoKey = normalizeLiveServerRootsKey(repoPath)
  const rootKey = normalizeLiveServerRoot(root) ?? ''
  return `${repoKey}\0${rootKey}`
}

/** Normalize per-repository known Live Server root lists from disk, dropping invalid or empty entries. */
export function normalizeLiveServerRoots(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, string[]> = {}
  for (const [rawKey, rawValue] of Object.entries(raw as Record<string, unknown>)) {
    const trimmedKey = rawKey.trim()
    if (!trimmedKey || !Array.isArray(rawValue)) continue
    const seen = new Set<string>()
    const roots: string[] = []
    for (const item of rawValue) {
      const normalized = normalizeLiveServerRoot(item)
      if (normalized === null || seen.has(normalized)) continue
      seen.add(normalized)
      roots.push(normalized)
    }
    if (roots.length > 0) result[normalizeLiveServerRootsKey(trimmedKey)] = roots
  }
  return result
}

export type LiveServerRootsLookup = Pick<RepoAliasLookup, 'repoPath' | 'commonDir' | 'commonDirs'>

/** Read the known Live Server roots for a repository commonDir (exact key lookup). */
export function liveServerRootsFor(
  settings: Pick<AppSettings, 'liveServerRoots'>,
  commonDir: string | undefined | null,
): string[] {
  if (!commonDir) return []
  const stored = settings.liveServerRoots?.[normalizeLiveServerRootsKey(commonDir)]
  return stored ? [...stored] : []
}

/**
 * Find the matching normalized key and known Live Server roots for a repository,
 * using the fallback chain: `commonDir` -> `commonDirs[repoPath]` -> `${repoPath}/.git` -> `repoPath`.
 */
export function findLiveServerRoots(
  liveServerRoots: Readonly<Record<string, string[]>> | undefined,
  lookup: LiveServerRootsLookup,
): { key: string; roots: string[] } | null {
  if (!liveServerRoots) return null
  const candidates: string[] = []
  if (lookup.commonDir) candidates.push(lookup.commonDir)
  const normalizedPath = normalizeLiveServerRootsKey(lookup.repoPath)
  const mappedCommonDir = lookup.commonDirs?.[normalizedPath]
  if (mappedCommonDir) candidates.push(mappedCommonDir)
  const dotGitKey = normalizedPath === '/' ? '/.git' : `${normalizedPath}/.git`
  candidates.push(dotGitKey, normalizedPath)

  const seen = new Set<string>()
  for (const candidate of candidates) {
    const key = normalizeLiveServerRootsKey(candidate)
    if (seen.has(key)) continue
    seen.add(key)
    const value = liveServerRoots[key]
    if (value && value.length > 0) return { key, roots: [...value] }
  }
  return null
}

/** Return an updated `liveServerRoots` map with `root` recorded (deduplicated) for `commonDir`. */
export function addLiveServerRoot(
  settings: Pick<AppSettings, 'liveServerRoots'>,
  commonDir: string,
  root: string,
): Record<string, string[]> {
  const next = normalizeLiveServerRoots(settings.liveServerRoots)
  const trimmedKey = commonDir.trim()
  if (!trimmedKey) return next
  const normalizedRoot = normalizeLiveServerRoot(root)
  if (normalizedRoot === null) return next
  const key = normalizeLiveServerRootsKey(trimmedKey)
  const existing = next[key] ?? []
  if (!existing.includes(normalizedRoot)) {
    next[key] = [...existing, normalizedRoot]
  }
  return next
}

/** Return an updated `liveServerRoots` map with `root` removed for `commonDir`. */
export function removeLiveServerRoot(
  settings: Pick<AppSettings, 'liveServerRoots'>,
  commonDir: string,
  root: string,
): Record<string, string[]> {
  const next = normalizeLiveServerRoots(settings.liveServerRoots)
  const trimmedKey = commonDir.trim()
  if (!trimmedKey) return next
  const normalizedRoot = normalizeLiveServerRoot(root)
  if (normalizedRoot === null) return next
  const key = normalizeLiveServerRootsKey(trimmedKey)
  const existing = next[key]
  if (!existing) return next
  const filtered = existing.filter((item) => item !== normalizedRoot)
  if (filtered.length > 0) next[key] = filtered
  else delete next[key]
  return next
}

/** Parse newline-separated base-branch glob patterns from the Preferences textarea. */
export function parseBaseBranchPatternsText(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

function isDefaultBaseBranches(patterns: readonly string[]): boolean {
  return patterns.length === 1 && patterns[0] === '**'
}

/** Normalize per-repository Conflict Prevention settings from disk, dropping default-only entries. */
export function normalizeConflictPrevention(raw: unknown): Record<string, ConflictPreventionRepoSettings> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, ConflictPreventionRepoSettings> = {}
  for (const [rawKey, entry] of Object.entries(raw as Record<string, unknown>)) {
    const trimmedKey = rawKey.trim()
    if (!trimmedKey || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const key = normalizeConflictRepoKey(trimmedKey)
    const obj = entry as { enabled?: unknown; baseBranches?: unknown }
    const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : true
    const baseBranches = Array.isArray(obj.baseBranches)
      ? obj.baseBranches
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : [...DEFAULT_CONFLICT_BASE_BRANCHES]
    if (enabled && isDefaultBaseBranches(baseBranches)) continue
    result[key] = { enabled, baseBranches }
  }
  return result
}

/** Read effective Conflict Prevention settings for a repository, falling back to defaults. */
export function conflictPreventionFor(
  settings: Pick<AppSettings, 'conflictPrevention'>,
  repoKey: string,
): ConflictPreventionRepoSettings {
  const key = normalizeConflictRepoKey(repoKey)
  const stored = settings.conflictPrevention?.[key]
  if (!stored) return { enabled: true, baseBranches: [...DEFAULT_CONFLICT_BASE_BRANCHES] }
  return { enabled: stored.enabled, baseBranches: [...stored.baseBranches] }
}

/** Return an updated `conflictPrevention` map with `pattern` appended as an exclusion rule for `repoKey`. */
export function addConflictExclusionPattern(
  settings: Pick<AppSettings, 'conflictPrevention'>,
  repoKey: string,
  pattern: string,
): Record<string, ConflictPreventionRepoSettings> {
  const key = normalizeConflictRepoKey(repoKey)
  const trimmed = pattern.trim()
  const current = conflictPreventionFor(settings, key)
  const nextBranches = trimmed
    ? [...current.baseBranches.filter((item) => item !== trimmed), trimmed]
    : [...current.baseBranches]
  return normalizeConflictPrevention({
    ...settings.conflictPrevention,
    [key]: { enabled: current.enabled, baseBranches: nextBranches },
  })
}

function parseNonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value)
  }
  return null
}

function parseNonNegativeSafeInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value
  }
  return null
}

/** Normalize profile-level Bots settings from disk or a partial patch, falling back to `base`. */
export function normalizeBotsSettings(raw: unknown, base: BotsSettings = DEFAULT_BOTS_SETTINGS): BotsSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...base }
  }
  const obj = raw as Record<string, unknown>
  const resumeCompactIdleMs =
    'resumeCompactIdleMs' in obj
      ? (parseNonNegativeInt(obj.resumeCompactIdleMs) ?? base.resumeCompactIdleMs)
      : base.resumeCompactIdleMs
  const resumeCompactMinTokens =
    'resumeCompactMinTokens' in obj
      ? (parseNonNegativeInt(obj.resumeCompactMinTokens) ?? base.resumeCompactMinTokens)
      : base.resumeCompactMinTokens
  const proactiveIdleCompact =
    typeof obj.proactiveIdleCompact === 'boolean' ? obj.proactiveIdleCompact : base.proactiveIdleCompact
  const recordAiExchanges =
    typeof obj.recordAiExchanges === 'boolean' ? obj.recordAiExchanges : base.recordAiExchanges
  const recordAiMetrics =
    typeof obj.recordAiMetrics === 'boolean' ? obj.recordAiMetrics : base.recordAiMetrics
  const messageMaxHops =
    'messageMaxHops' in obj
      ? (parseNonNegativeSafeInt(obj.messageMaxHops) ?? base.messageMaxHops)
      : base.messageMaxHops
  const messageCollapseMaxLines =
    'messageCollapseMaxLines' in obj
      ? (parseNonNegativeSafeInt(obj.messageCollapseMaxLines) ?? base.messageCollapseMaxLines)
      : base.messageCollapseMaxLines
  return {
    resumeCompactIdleMs,
    resumeCompactMinTokens,
    proactiveIdleCompact,
    recordAiExchanges,
    recordAiMetrics,
    messageMaxHops,
    messageCollapseMaxLines,
  }
}

/** Normalize preview feature toggles from disk, defaulting missing or invalid flags to off. */
export function normalizePreviewFeatures(raw: unknown): PreviewFeatureSettings {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return {
    overlappingLinesWarning:
      typeof obj.overlappingLinesWarning === 'boolean'
        ? obj.overlappingLinesWarning
        : DEFAULT_PREVIEW_FEATURES.overlappingLinesWarning,
    oneClickUpdates:
      typeof obj.oneClickUpdates === 'boolean'
        ? obj.oneClickUpdates
        : DEFAULT_PREVIEW_FEATURES.oneClickUpdates,
  }
}

function normalizeStringIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

function normalizeSectionOpen(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim()
    if (key && typeof v === 'boolean') result[key] = v
  }
  return result
}

function normalizeSectionHeights(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim()
    if (key && typeof v === 'number' && Number.isFinite(v) && v >= MIN_LEFT_PANEL_SECTION_HEIGHT) {
      result[key] = Math.round(v)
    }
  }
  return result
}

/** Normalize left side panel visibility, ordering, collapse, and height settings from disk. */
export function normalizeLeftPanelSettings(raw: unknown): LeftPanelSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { hiddenSections: [], sectionOrder: [], sectionOpen: {}, sectionHeights: {} }
  }
  const obj = raw as Record<string, unknown>
  return {
    hiddenSections: normalizeStringIdList(obj.hiddenSections),
    sectionOrder: normalizeStringIdList(obj.sectionOrder),
    sectionOpen: normalizeSectionOpen(obj.sectionOpen),
    sectionHeights: normalizeSectionHeights(obj.sectionHeights),
  }
}

/** Valid issues filter scope (`'mine'` or `'all'`), falling back to `'mine'` for missing or unknown values. */
export function validIssuesScope(value: unknown): IssuesFilterScope {
  return value === 'all' ? 'all' : 'mine'
}

const VALID_PULL_REQUEST_MERGE_METHODS: ReadonlySet<string> = new Set<MergeMethod>(['merge', 'squash', 'rebase'])

/** Valid pull request merge method (`'merge'`, `'squash'`, or `'rebase'`), falling back to `'merge'` for missing or unknown values. */
export function validPullRequestMergeMethod(value: unknown): MergeMethod {
  return typeof value === 'string' && VALID_PULL_REQUEST_MERGE_METHODS.has(value) ? (value as MergeMethod) : 'merge'
}

/** Pick the effective merge method for a pull request: the preferred one when the repository allows it, otherwise the repository's first allowed method. */
export function resolvePullRequestMergeMethod(preferred: MergeMethod, allowed: readonly MergeMethod[]): MergeMethod {
  if (allowed.includes(preferred)) return preferred
  return allowed[0] ?? preferred
}

/** A zoom fit to apply: a stored one that is not a number, or is out of range, is the default. */
export function validZoom(zoom: unknown): number {
  const lowest = ZOOM_LEVELS[0]
  const highest = ZOOM_LEVELS[ZOOM_LEVELS.length - 1]
  return typeof zoom === 'number' && zoom >= lowest && zoom <= highest ? zoom : DEFAULT_SETTINGS.zoom
}

/** The auto-fetch intervals offered in Preferences > Fetch. */
export const AUTO_FETCH_INTERVALS: readonly number[] = [3, 15, 30, 60, 180]

/** An auto-fetch interval fit to apply: anything not one of the offered options (for example a removed legacy choice) falls back to the default. */
export function validAutoFetchInterval(interval: unknown): number {
  return typeof interval === 'number' && AUTO_FETCH_INTERVALS.includes(interval) ? interval : DEFAULT_SETTINGS.autoFetchInterval
}

/** Native window background color matching the active theme before HTML paints. */
export function themeBackgroundColor(theme: ThemeId): string {
  return theme === 'light' ? '#f3f4f7' : '#1c1e22'
}
