/**
 * Persistent, profile-scoped AI bots: shared types, `agents.md` generation
 * and parsing helpers, persona prompt rendering, and message quoting helpers.
 */
import { parse as parseYaml } from 'yaml'
import type {
  AgentAttachment,
  AgentModelInfo,
  AgentTranscript,
  MessageChainMeta,
  MessageOrigin,
  MessageQuote,
} from './agentChat'
import { slug } from './slug'
import type { AiModelRef, AiReasoningEffort } from './types'

export type { MessageChainMeta, MessageOrigin, MessageQuote }

export interface BotCompactionSettings {
  /** Whether automatic threshold compaction is enabled (defaults to true). */
  enabled: boolean
  /**
   * Optional explicit `reserveTokens` override for threshold compaction (`contextWindow - reserveTokens`).
   * When omitted or null, defaults to `16_384` clamped to `floor(contextWindow * 0.25)` on smaller windows.
   */
  reserveTokens?: number | null
  /** Approximate recent token tail kept verbatim during compaction (defaults to 20_000). */
  keepRecentTokens: number
}

export interface BotSettings {
  compaction: BotCompactionSettings
  /**
   * Idle threshold in milliseconds after which resuming a bot compacts its session before
   * dispatching the next user prompt (defaults to 60 minutes). Set to `0` to disable idle compaction.
   */
  resumeCompactIdleMs: number
  /**
   * Estimated active context token floor below which idle compaction is skipped
   * (defaults to 100,000 tokens).
   */
  resumeCompactMinTokens: number
  /**
   * Optional proactive idle compaction (off by default): when enabled, the bot manager arms a timer
   * when a run settles and compacts in the background once the idle threshold elapses.
   */
  proactiveIdleCompact: boolean
  /**
   * Whether thinking traces and non-interactive tool-call chips are shown in the bot chat
   * transcript (defaults to `false`). Actionable approvals and denied/failed approval results
   * always remain visible regardless of this setting.
   */
  showThinkingAndTools: boolean
}

export interface BotSettingsPatch {
  compaction?: Partial<BotCompactionSettings>
  resumeCompactIdleMs?: number
  resumeCompactMinTokens?: number
  proactiveIdleCompact?: boolean
  showThinkingAndTools?: boolean
}

export interface ResumeCompactionCheckInput {
  now: number
  lastActivityAt: number | null
  idleThresholdMs: number
  estimatedTokens: number
  minTokens: number
  alreadyCompacted?: boolean
  hasHistory?: boolean
}

export type ResumeCompactionSkipReason =
  | 'disabled'
  | 'no_activity'
  | 'short_idle'
  | 'no_history'
  | 'already_compacted'
  | 'below_token_floor'

export interface ResumeCompactionDecision {
  shouldCompact: boolean
  reason: 'compact' | ResumeCompactionSkipReason
  idleMs: number | null
}

export interface BotCompactionResult {
  summary: string
  tokensBefore: number
  estimatedTokensAfter?: number
}

export type BotMemoryKind = 'fact' | 'preference' | 'decision' | 'entity'
export const BOT_MEMORY_KINDS: readonly BotMemoryKind[] = ['fact', 'preference', 'decision', 'entity']

export interface BotMemoryItem {
  id: number
  botId: string
  kind: BotMemoryKind
  content: string
  sourceMessageId: number | null
  createdAt: number
  updatedAt: number
  lastUsedAt: number | null
}

export interface BotPromptMemory {
  kind: BotMemoryKind
  content: string
}

export const DEFAULT_BOT_COMPACTION_RESERVE_TOKENS = 16_384
export const DEFAULT_BOT_COMPACTION_KEEP_RECENT_TOKENS = 20_000
export const DEFAULT_BOT_RESUME_COMPACT_IDLE_MS = 60 * 60 * 1_000
export const DEFAULT_BOT_RESUME_COMPACT_MIN_TOKENS = 100_000
export const DEFAULT_BOT_PROACTIVE_IDLE_COMPACT = false
export const DEFAULT_BOT_SHOW_THINKING_AND_TOOLS = false
export const BOT_RESUME_COMPACTION_INSTRUCTIONS =
  'Preserve durable user facts, preferences, decisions, constraints, and standing rules in the summary so the resumed conversation retains key context without re-sending older turns.'
export const DEFAULT_MODEL_CONTEXT_WINDOW = 128_000
export const BOT_MEMORY_MAX_PER_BOT = 500
export const BOT_MEMORY_PROMPT_MAX_ITEMS = 50
export const BOT_MEMORY_PROMPT_MAX_TOKENS = 2_000
export const DEFAULT_BOT_MESSAGE_MAX_HOPS = 5
export const DEFAULT_BOT_MAX_SUB_BOT_DEPTH = 2
export const DEFAULT_BOT_HOURLY_CALL_BUDGET = 30
export const DEFAULT_BOT_HOURLY_TOKEN_BUDGET = 100_000
export const DEFAULT_BOT_BUDGET_WINDOW_MS = 60 * 60 * 1_000

export function validBotMemoryKind(value: unknown): BotMemoryKind {
  if (value === 'preference' || value === 'decision' || value === 'entity') return value
  return 'fact'
}

export function defaultBotSettings(): BotSettings {
  return {
    compaction: {
      enabled: true,
      reserveTokens: null,
      keepRecentTokens: DEFAULT_BOT_COMPACTION_KEEP_RECENT_TOKENS,
    },
    resumeCompactIdleMs: DEFAULT_BOT_RESUME_COMPACT_IDLE_MS,
    resumeCompactMinTokens: DEFAULT_BOT_RESUME_COMPACT_MIN_TOKENS,
    proactiveIdleCompact: DEFAULT_BOT_PROACTIVE_IDLE_COMPACT,
    showThinkingAndTools: DEFAULT_BOT_SHOW_THINKING_AND_TOOLS,
  }
}

function parseNonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value)
  }
  return null
}

/** Merge a partial or untrusted settings object into normalized `BotSettings`. */
export function normalizeBotSettings(raw?: unknown, base: BotSettings = defaultBotSettings()): BotSettings {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  const compactionRaw = obj?.compaction && typeof obj.compaction === 'object' ? (obj.compaction as Record<string, unknown>) : null
  const enabled = typeof compactionRaw?.enabled === 'boolean' ? compactionRaw.enabled : base.compaction.enabled
  let reserveTokens: number | null = base.compaction.reserveTokens ?? null
  if (compactionRaw && 'reserveTokens' in compactionRaw) {
    reserveTokens = compactionRaw.reserveTokens === null || compactionRaw.reserveTokens === undefined
      ? null
      : (parseNonNegativeInt(compactionRaw.reserveTokens) ?? reserveTokens)
  }
  const keepRecentTokens =
    compactionRaw && 'keepRecentTokens' in compactionRaw
      ? (parseNonNegativeInt(compactionRaw.keepRecentTokens) ?? base.compaction.keepRecentTokens)
      : base.compaction.keepRecentTokens
  const resumeCompactIdleMs =
    obj && 'resumeCompactIdleMs' in obj
      ? (parseNonNegativeInt(obj.resumeCompactIdleMs) ?? base.resumeCompactIdleMs)
      : base.resumeCompactIdleMs
  const resumeCompactMinTokens =
    obj && 'resumeCompactMinTokens' in obj
      ? (parseNonNegativeInt(obj.resumeCompactMinTokens) ?? base.resumeCompactMinTokens)
      : base.resumeCompactMinTokens
  const proactiveIdleCompact =
    typeof obj?.proactiveIdleCompact === 'boolean' ? obj.proactiveIdleCompact : base.proactiveIdleCompact
  const showThinkingAndTools =
    typeof obj?.showThinkingAndTools === 'boolean' ? obj.showThinkingAndTools : base.showThinkingAndTools
  return {
    compaction: {
      enabled,
      reserveTokens,
      keepRecentTokens,
    },
    resumeCompactIdleMs,
    resumeCompactMinTokens,
    proactiveIdleCompact,
    showThinkingAndTools,
  }
}

export function parseBotSettingsJson(raw: unknown): BotSettings {
  if (typeof raw !== 'string' || !raw.trim()) return defaultBotSettings()
  try {
    return normalizeBotSettings(JSON.parse(raw))
  } catch {
    return defaultBotSettings()
  }
}

export function serializeBotSettingsJson(settings: BotSettings): string {
  const normalized = normalizeBotSettings(settings)
  return JSON.stringify({
    compaction: {
      enabled: normalized.compaction.enabled,
      ...(normalized.compaction.reserveTokens !== null && normalized.compaction.reserveTokens !== undefined
        ? { reserveTokens: normalized.compaction.reserveTokens }
        : {}),
      keepRecentTokens: normalized.compaction.keepRecentTokens,
    },
    resumeCompactIdleMs: normalized.resumeCompactIdleMs,
    resumeCompactMinTokens: normalized.resumeCompactMinTokens,
    proactiveIdleCompact: normalized.proactiveIdleCompact,
    showThinkingAndTools: normalized.showThinkingAndTools,
  })
}

/**
 * Evaluate whether an idle bot session should be compacted before resuming (or proactively).
 * Purely local and deterministic so short-idle cache hits and small transcripts are preserved.
 */
export function evaluateResumeCompaction(input: ResumeCompactionCheckInput): ResumeCompactionDecision {
  if (!Number.isFinite(input.idleThresholdMs) || input.idleThresholdMs <= 0) {
    return { shouldCompact: false, reason: 'disabled', idleMs: null }
  }
  if (input.lastActivityAt === null || !Number.isFinite(input.lastActivityAt)) {
    return { shouldCompact: false, reason: 'no_activity', idleMs: null }
  }
  const idleMs = Math.max(0, input.now - input.lastActivityAt)
  if (idleMs < input.idleThresholdMs) {
    return { shouldCompact: false, reason: 'short_idle', idleMs }
  }
  if (input.hasHistory === false) {
    return { shouldCompact: false, reason: 'no_history', idleMs }
  }
  if (input.alreadyCompacted) {
    return { shouldCompact: false, reason: 'already_compacted', idleMs }
  }
  const tokens = Number.isFinite(input.estimatedTokens) ? Math.max(0, input.estimatedTokens) : 0
  const floor = Number.isFinite(input.minTokens) ? Math.max(0, input.minTokens) : 0
  if (tokens <= 0 || tokens < floor) {
    return { shouldCompact: false, reason: 'below_token_floor', idleMs }
  }
  return { shouldCompact: true, reason: 'compact', idleMs }
}

/**
 * Resolve effective pi SDK `CompactionSettings` for a bot given the active model's context window.
 *
 * When `reserveTokens` is explicitly set, clamps it below the model's context window and uses it as-is.
 * When unset, uses the standard near-full reserve (`16_384`), clamped to `floor(window * 0.25)` for
 * smaller windows so tiny custom models never end up with a zero/negative trigger threshold.
 */
export function resolveBotCompactionSettings(
  compaction: BotCompactionSettings,
  contextWindow?: number | null,
): { enabled: boolean; reserveTokens: number; keepRecentTokens: number } {
  const windowTokens =
    typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow >= 1_024
      ? Math.floor(contextWindow)
      : DEFAULT_MODEL_CONTEXT_WINDOW
  const requestedKeep = parseNonNegativeInt(compaction.keepRecentTokens) ?? DEFAULT_BOT_COMPACTION_KEEP_RECENT_TOKENS

  let reserveTokens: number
  const explicitReserve = parseNonNegativeInt(compaction.reserveTokens)
  if (explicitReserve !== null) {
    reserveTokens = Math.min(explicitReserve, Math.max(0, windowTokens - 1))
  } else {
    reserveTokens = Math.min(DEFAULT_BOT_COMPACTION_RESERVE_TOKENS, Math.floor(windowTokens * 0.25))
  }

  const triggerThreshold = Math.max(1, windowTokens - reserveTokens)
  const maxKeepRecent = Math.max(0, Math.floor(triggerThreshold * 0.6))
  const keepRecentTokens = Math.min(requestedKeep, maxKeepRecent)

  return {
    enabled: Boolean(compaction.enabled),
    reserveTokens,
    keepRecentTokens,
  }
}

export interface BotSummary {
  id: string
  name: string
  parentBotId: string | null
  profile: string
  createdAt: number
  updatedAt: number
  /** Optional explicit model override stored on this bot; null means app default. */
  model: AiModelRef | null
  /** Resolved usable model for display, or null when no model is configured. */
  resolvedModel: AgentModelInfo | null
  reasoningEffort: AiReasoningEffort | null
  /** Per-bot settings persisted in SQLite (compaction policy, etc.). */
  settings: BotSettings
  /** Absolute path to the bot's home folder under the active profile. */
  homeDir: string
  /** Path to the pi session `.jsonl` file relative to `homeDir`, or null before the first message. */
  piSessionFile: string | null
  greeted: boolean
  lastMessage: string | null
  lastMessageAt: number | null
  unread: number
  busy: boolean
  compacting: boolean
  waitingApproval: boolean
}

export type BotsDatabaseDegradedReason = 'newer-version' | 'migration-failed' | 'corrupt' | 'open-failed'

export interface BotsDatabaseDegradedInfo {
  reason: BotsDatabaseDegradedReason
  message: string
  currentVersion?: number
  maxKnownVersion?: number
  quarantinePath?: string
}

export interface BotListInfo {
  bots: BotSummary[]
  defaultModel: AgentModelInfo | null
  defaultReasoningEffort: AiReasoningEffort
  models: AgentModelInfo[]
  /** Present when `bots.sqlite` entered degraded mode and writes are disabled. */
  degraded?: BotsDatabaseDegradedInfo | null
}

export interface BotDetail {
  bot: BotSummary
  transcript: AgentTranscript
  model: AgentModelInfo | null
  reasoningEffort: AiReasoningEffort
  models: AgentModelInfo[]
}

export interface CreateBotInput {
  name: string
  profile: string
  parentBotId?: string | null
  model?: AiModelRef | null
  reasoningEffort?: AiReasoningEffort | null
  settings?: BotSettingsPatch
}

export interface UpdateBotInput {
  name?: string
  profile?: string
  model?: AiModelRef | null
  reasoningEffort?: AiReasoningEffort | null
  settings?: BotSettingsPatch
}

export interface BotPromptOptions {
  quote?: MessageQuote
  attachments?: AgentAttachment[]
  origin?: MessageOrigin
}

/** Valid bot IDs: lowercase ASCII letters, digits, and internal hyphens, starting and ending with alphanumeric. */
export const BOT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/

export function isValidBotId(id: string): boolean {
  return id.length > 0 && id.length <= 64 && BOT_ID_PATTERN.test(id)
}

/** Readable slug prefix for minting a new bot ID from its display name. */
export function botIdPrefix(name: string): string {
  const base = slug(name).slice(0, 32).replace(/-+$/g, '')
  return base || 'bot'
}

/** Validate a bot's name before creation or update; returns an error message or undefined. */
export function botNameError(name: string): string | undefined {
  const trimmed = name.trim()
  if (!trimmed) return 'Enter a name for the bot.'
  if (trimmed.length > 80) return 'Bot name must be 80 characters or fewer.'
  return undefined
}

/** One or two uppercase initials for a bot's circular avatar. */
export function botInitials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (words.length === 0) return 'B'
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase()
  return `${words[0][0] ?? ''}${words[1][0] ?? ''}`.toUpperCase()
}

const AVATAR_TONES = ['var(--branch-0)', 'var(--branch-1)', 'var(--branch-2)', 'var(--branch-3)', 'var(--branch-4)', 'var(--branch-5)'] as const

/** Deterministic accent colour for a bot avatar, derived from its ID. */
export function botAvatarColor(id: string): string {
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0
  return AVATAR_TONES[hash % AVATAR_TONES.length]
}

const YAML_SAFE_BARE = /^[A-Za-z0-9][A-Za-z0-9 ._/-]*[A-Za-z0-9]$|^[A-Za-z0-9]$/
const YAML_KEYWORDS = /^(?:true|false|yes|no|on|off|null|~|y|n)$/i
const YAML_NUMBER = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+|0x[0-9a-f]+|0o[0-7]+)$/i

function formatYamlScalar(value: string): string {
  if (YAML_SAFE_BARE.test(value) && !YAML_KEYWORDS.test(value) && !YAML_NUMBER.test(value) && !value.includes(': ') && !value.includes(' #')) {
    return value
  }
  return JSON.stringify(value)
}

export interface BotAgentsMdData {
  id: string
  name: string
  createdAt: number
  profile: string
  parentBotId?: string | null
  model?: AiModelRef | null
}

/**
 * Render a bot's generated `agents.md` file from its SQLite record.
 * SQLite is the single source of truth; this output is never read back.
 */
export function renderBotAgentsMd(bot: BotAgentsMdData): string {
  const created = new Date(bot.createdAt).toISOString().slice(0, 10)
  const lines = ['---', `id: ${formatYamlScalar(bot.id)}`, `name: ${formatYamlScalar(bot.name.trim())}`, `created: ${created}`]
  if (bot.parentBotId && bot.parentBotId.trim()) {
    lines.push(`parent: ${formatYamlScalar(bot.parentBotId.trim())}`)
  }
  if (bot.model && bot.model.provider.trim() && bot.model.id.trim()) {
    lines.push(`model: { provider: ${formatYamlScalar(bot.model.provider.trim())}, id: ${formatYamlScalar(bot.model.id.trim())} }`)
  }
  lines.push('---')
  const sections: string[] = []
  const profileBody = bot.profile.replace(/\r\n/g, '\n')
  if (profileBody) {
    const normalizedProfile = profileBody.endsWith('\n') ? profileBody.slice(0, -1) : profileBody
    sections.push(`## Profile\n\n${normalizedProfile}`)
  }
  if (sections.length === 0) return `${lines.join('\n')}\n`
  return `${lines.join('\n')}\n\n${sections.join('\n\n')}\n`
}

export interface ParsedBotAgentsMd {
  id: string
  name: string
  created: string
  parentBotId?: string
  model: AiModelRef | null
  profile: string
}

/** Parse a generated `agents.md` file back into its frontmatter and profile section (used for verification). */
export function parseBotAgentsMd(content: string): ParsedBotAgentsMd {
  const normalized = content.replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized)
  if (!match) {
    throw new Error('agents.md is missing valid YAML frontmatter.')
  }
  const raw = parseYaml(match[1]) as Record<string, unknown> | null
  if (!raw || typeof raw !== 'object') {
    throw new Error('agents.md frontmatter is not a YAML mapping.')
  }
  const id = typeof raw.id === 'string' ? raw.id : String(raw.id ?? '')
  const name = typeof raw.name === 'string' ? raw.name : String(raw.name ?? '')
  const created =
    raw.created instanceof Date
      ? raw.created.toISOString().slice(0, 10)
      : typeof raw.created === 'string'
        ? raw.created
        : String(raw.created ?? '')
  const parentBotId = typeof raw.parent === 'string' && raw.parent.trim() ? raw.parent.trim() : undefined
  let model: AiModelRef | null = null
  if (raw.model && typeof raw.model === 'object') {
    const m = raw.model as { provider?: unknown; id?: unknown }
    if (typeof m.provider === 'string' && typeof m.id === 'string' && m.provider.trim() && m.id.trim()) {
      model = { provider: m.provider.trim(), id: m.id.trim() }
    }
  }
  const rawBody = match[2]
  let profile = ''
  const profileHeading = /(?:^|\n)## Profile[ \t]*(?:\n|$)/.exec(rawBody)
  if (profileHeading) {
    let after = rawBody.slice(profileHeading.index + profileHeading[0].length)
    if (after.startsWith('\n')) after = after.slice(1)
    const nextSibling = /\n## [^\n]+/.exec(after)
    if (nextSibling) {
      after = after.slice(0, nextSibling.index)
      if (after.endsWith('\n')) after = after.slice(0, -1)
    } else if (after.endsWith('\n')) {
      after = after.slice(0, -1)
    }
    profile = after
  } else {
    profile = rawBody.endsWith('\n') ? rawBody.slice(0, -1) : rawBody
  }
  return { id, name, created, ...(parentBotId ? { parentBotId } : {}), model, profile }
}

/** Estimate token count for plain prompt text using the conservative chars/4 heuristic. */
export function estimatePromptTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

/**
 * Render the `## Long-term memory` persona section from pre-ordered memories,
 * capped by both item count (default 50) and token budget (default 2,000 tokens).
 */
export function renderBotMemorySection(
  memories: readonly BotPromptMemory[],
  options: { maxItems?: number; maxTokens?: number } = {},
): string {
  const maxItems = Math.max(0, options.maxItems ?? BOT_MEMORY_PROMPT_MAX_ITEMS)
  const maxTokens = Math.max(0, options.maxTokens ?? BOT_MEMORY_PROMPT_MAX_TOKENS)
  if (memories.length === 0 || maxItems === 0 || maxTokens === 0) return ''

  const header = '## Long-term memory'
  let usedTokens = estimatePromptTokens(`${header}\n`)
  const lines: string[] = []

  for (const memory of memories) {
    if (lines.length >= maxItems) break
    const text = memory.content.replace(/\s+/g, ' ').trim()
    if (!text) continue
    const line = `- [${validBotMemoryKind(memory.kind)}] ${text}`
    const lineTokens = estimatePromptTokens(`${line}\n`)
    if (usedTokens + lineTokens > maxTokens) {
      if (lines.length === 0) {
        const remainingChars = Math.max(0, (maxTokens - usedTokens) * 4)
        if (remainingChars > 16) {
          lines.push(`${line.slice(0, remainingChars - 1).trimEnd()}…`)
        }
      }
      break
    }
    lines.push(line)
    usedTokens += lineTokens
  }

  if (lines.length === 0) return ''
  return `${header}\n${lines.join('\n')}`
}

/**
 * Render the bot's system persona prompt directly from its database record.
 * Passed explicitly into the AI backend so persona never depends on filesystem `AGENTS.md` discovery.
 */
export function renderBotPersonaPrompt(bot: {
  name: string
  profile: string
  homeDir?: string
  memories?: readonly BotPromptMemory[]
  peerBots?: ReadonlyArray<{ id: string; name: string }>
  parentBot?: { id: string; name: string }
  childBots?: ReadonlyArray<{ id: string; name: string }>
  maxSubBotDepth?: number
  activeBotOrigin?: { botId: string; botName?: string; hops: number; maxHops: number }
  activeSystemOrigin?: { source?: string; label?: string; hops?: number; maxHops?: number }
}): string {
  const sections: string[] = [`You are "${bot.name.trim()}", a persistent AI assistant inside opengit.`]
  if (bot.homeDir) {
    sections.push(`Your dedicated home folder is ${bot.homeDir}. You are not tied to a Git repository unless the user asks you to work with a specific path.`)
  }
  const body = bot.profile.trim()
  if (body) {
    sections.push(`Follow your bot profile:\n${body}`)
  }
  sections.push(
    [
      '## Conversation history and memory',
      '- Older conversation turns may be summarized to keep your active context compact. When you need exact wording, earlier decisions, or details from before the summary, use `bot_search_history` to find relevant messages and `bot_read_message` to read a specific message in full.',
      '- Save durable details as they come up using `remember` (user preferences, project decisions, recurring names or entities, and standing rules). Use `recall_memories` to search your saved memories when needed.',
    ].join('\n'),
  )
  const messagingLines = [
    '## Bot-to-bot messaging',
    '- You can message another bot with `message_bot(botId, text)` when collaboration is explicitly requested or needed. Messages are guarded by a hop limit, cycle detection, and an hourly per-bot budget.',
    '- When replying to a message from another bot, answer once directly in your response and do not continue a back-and-forth loop or send acknowledgements with `message_bot`.',
  ]
  if (bot.peerBots?.length) {
    messagingLines.push('Available peer bots:')
    for (const peer of bot.peerBots) {
      messagingLines.push(`- ${peer.name} (id: ${peer.id})`)
    }
  }
  sections.push(messagingLines.join('\n'))
  const maxDepth = bot.maxSubBotDepth ?? DEFAULT_BOT_MAX_SUB_BOT_DEPTH
  const subBotLines = [
    '## Sub-bots and monitoring',
    `- You can create child sub-bots with \`create_bot(name, profile, model?)\` (approval required, max creation depth ${maxDepth} levels).`,
    '- Use `list_bots()` to list your child bots and `bot_status(botId)` to inspect a descendant’s state (running/idle, last message, unread count).',
    '- Use `stop_bot(botId)` (approval required) to abort a live run on one of your descendants.',
    '- When a child sub-bot settles a run, its parent is automatically notified via a system summary message.',
    '- You may only inspect or stop your own descendants, and sub-bot messaging is restricted to descendants.',
  ]
  if (bot.parentBot) {
    subBotLines.push(
      `You are a sub-bot of "${bot.parentBot.name}" (id: ${bot.parentBot.id}). When you finish a run, a summary of your response is automatically sent to your parent.`,
    )
  }
  if (bot.childBots?.length) {
    subBotLines.push('Your child bots:')
    for (const child of bot.childBots) {
      subBotLines.push(`- ${child.name} (id: ${child.id})`)
    }
  }
  sections.push(subBotLines.join('\n'))
  sections.push(
    [
      '## OpenGit tools',
      '- You have read-only OpenGit tools to inspect repositories, git status/history/branches/tags/commits, pull requests, and issues across connected integrations (GitHub, GitLab, Azure DevOps, and Jira). Start with `list_repositories` (optionally filtering by `query` or status flags) when you need a repository path.',
      '- You also have approval-gated OpenGit action tools to create, label, or comment on issues, merge pull requests, stage and commit changes (using the user’s active profile git identity), and open files in the editor. Always ask by invoking the appropriate tool when the user wants a mutating action; the app will prompt for approval before executing it.',
    ].join('\n'),
  )
  if (bot.activeBotOrigin) {
    const senderLabel = bot.activeBotOrigin.botName?.trim() || bot.activeBotOrigin.botId
    sections.push(
      [
        '## Active turn: replying to a bot-origin message',
        `This message came from bot "${senderLabel}" (id: ${bot.activeBotOrigin.botId}, hop ${bot.activeBotOrigin.hops} of ${bot.activeBotOrigin.maxHops}).`,
        'Answer once directly in your response. Do NOT call `message_bot` to reply back, thank, acknowledge, or continue a ping-pong loop unless a genuinely new escalation is strictly required.',
      ].join('\n'),
    )
  } else if (bot.activeSystemOrigin) {
    const label = bot.activeSystemOrigin.label?.trim() || bot.activeSystemOrigin.source?.trim() || 'system'
    const hopSuffix =
      typeof bot.activeSystemOrigin.hops === 'number' && typeof bot.activeSystemOrigin.maxHops === 'number'
        ? `, hop ${bot.activeSystemOrigin.hops} of ${bot.activeSystemOrigin.maxHops}`
        : ''
    sections.push(
      [
        '## Active turn: system notification',
        `This message is a system notification (${label}${hopSuffix}).`,
        'Summarize or act on it cleanly for the user. Do not bounce unnecessary follow-up messages back to child bots.',
      ].join('\n'),
    )
  }
  const memorySection = bot.memories?.length ? renderBotMemorySection(bot.memories) : ''
  if (memorySection) {
    sections.push(memorySection)
  }
  return sections.join('\n\n')
}

/** Trim and bound a message's text into a concise quote excerpt. */
export function makeQuoteExcerpt(text: string, maxChars = 240): string {
  const normalized = text
    .replace(/\r\n/g, '\n')
    .trim()
    .replace(/\n{3,}/g, '\n\n')
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

/** Validate and normalize a persisted `quote` object from `bot_messages.payload`. */
export function parseMessageQuote(raw: unknown): MessageQuote | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const item = raw as { messageId?: unknown; author?: unknown; excerpt?: unknown }
  const messageId = typeof item.messageId === 'string' ? item.messageId.trim() : typeof item.messageId === 'number' ? String(item.messageId) : ''
  const author = item.author === 'user' || item.author === 'bot' ? item.author : null
  const excerpt = typeof item.excerpt === 'string' ? item.excerpt.trim() : ''
  if (!messageId || !author || !excerpt) return undefined
  return { messageId, author, excerpt }
}

/** Validate and normalize a persisted `origin` object from `bot_messages.payload`. */
export function parseMessageOrigin(raw: unknown): MessageOrigin | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const item = raw as { kind?: unknown; botId?: unknown; botName?: unknown; source?: unknown; label?: unknown }
  if (item.kind === 'user') return { kind: 'user' }
  if (item.kind === 'bot') {
    const botId = typeof item.botId === 'string' ? item.botId.trim() : ''
    if (!botId) return undefined
    const botName = typeof item.botName === 'string' && item.botName.trim() ? item.botName.trim() : undefined
    return botName ? { kind: 'bot', botId, botName } : { kind: 'bot', botId }
  }
  if (item.kind === 'system') {
    const source = typeof item.source === 'string' && item.source.trim() ? item.source.trim() : undefined
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : undefined
    return {
      kind: 'system',
      ...(source ? { source } : {}),
      ...(label ? { label } : {}),
    }
  }
  return undefined
}

/** Validate and normalize persisted chain metadata from `bot_messages.payload`. */
export function parseMessageChain(raw: unknown): MessageChainMeta | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const item = raw as { chainId?: unknown; hops?: unknown; path?: unknown }
  const chainId = typeof item.chainId === 'string' ? item.chainId.trim() : ''
  const hops = typeof item.hops === 'number' && Number.isFinite(item.hops) && item.hops >= 0 ? Math.floor(item.hops) : -1
  const path = Array.isArray(item.path)
    ? item.path.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim())
    : []
  if (!chainId || hops < 0 || path.length === 0) return undefined
  return { chainId, hops, path }
}

/** Prefix an inbound bot- or system-origin prompt with explicit attribution for the model. */
export function formatOriginPrompt(
  text: string,
  origin?: MessageOrigin,
  chain?: MessageChainMeta,
  maxHops = DEFAULT_BOT_MESSAGE_MAX_HOPS,
): string {
  if (origin?.kind === 'bot') {
    const sender = origin.botName?.trim() || origin.botId
    const hopInfo = chain ? `, hop ${chain.hops}/${maxHops}` : ''
    return `[Message from bot "${sender}" (id: ${origin.botId}${hopInfo}):]\n\n${text}`
  }
  if (origin?.kind === 'system') {
    const label = origin.label?.trim()
    return `[System message${label ? ` (${label})` : ''}:]\n\n${text}`
  }
  return text
}

/** Format a user prompt with an attached quoted message as explicit context for the model. */
export function formatQuotedPrompt(text: string, quote?: MessageQuote): string {
  const trimmed = text.trim()
  if (!quote) return trimmed
  const who = quote.author === 'user' ? 'the user' : 'you (the assistant)'
  const quotedLines = quote.excerpt
    .replace(/\r\n/g, '\n')
    .trim()
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n')
  const header = `[Replying to earlier message from ${who} (id: ${quote.messageId}):]`
  return trimmed ? `${header}\n${quotedLines}\n\n${trimmed}` : `${header}\n${quotedLines}`
}

/** Collapse text into a single-line preview for the bots list. */
export function botMessagePreview(text: string, maxChars = 120): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

/** Concise timestamp displayed beside chat bubbles. */
export function formatBotMessageTime(timestamp: number, now: number = Date.now()): string {
  const date = new Date(timestamp)
  const current = new Date(now)
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate()
  const time = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  if (sameDay) return time
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((startOfDay(current) - startOfDay(date)) / 86_400_000)
  if (days === 1) return `Yesterday ${time}`
  return `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${time}`
}
