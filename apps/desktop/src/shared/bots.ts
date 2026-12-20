/**
 * Persistent, profile-scoped AI bots: shared types, `agents.md` generation
 * and parsing helpers, persona prompt rendering, and message quoting helpers.
 */
import { parse as parseYaml } from 'yaml'
import type { AgentAccessMode, AgentAttachment, AgentModelInfo, AgentTranscript, MessageQuote } from './agentChat'
import { slug } from './slug'
import type { AiModelRef, AiReasoningEffort } from './types'

export type { MessageQuote }

export interface BotSummary {
  id: string
  name: string
  instructions: string
  createdAt: number
  updatedAt: number
  /** Optional explicit model override stored on this bot; null means app default. */
  model: AiModelRef | null
  /** Resolved usable model for display, or null when no model is configured. */
  resolvedModel: AgentModelInfo | null
  reasoningEffort: AiReasoningEffort | null
  accessMode: AgentAccessMode
  /** Absolute path to the bot's home folder under the active profile. */
  homeDir: string
  /** Path to the pi session `.jsonl` file relative to `homeDir`, or null before the first message. */
  piSessionFile: string | null
  greeted: boolean
  lastMessage: string | null
  lastMessageAt: number | null
  unread: number
  busy: boolean
  waitingApproval: boolean
}

export interface BotListInfo {
  bots: BotSummary[]
  defaultModel: AgentModelInfo | null
  defaultReasoningEffort: AiReasoningEffort
  models: AgentModelInfo[]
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
  instructions: string
  model?: AiModelRef | null
  reasoningEffort?: AiReasoningEffort | null
  accessMode?: AgentAccessMode
}

export interface UpdateBotInput {
  name?: string
  instructions?: string
  model?: AiModelRef | null
  reasoningEffort?: AiReasoningEffort | null
  accessMode?: AgentAccessMode
}

export interface BotPromptOptions {
  quote?: MessageQuote
  attachments?: AgentAttachment[]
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
  instructions: string
  model?: AiModelRef | null
}

/**
 * Render a bot's generated `agents.md` file from its SQLite record.
 * SQLite is the single source of truth; this output is never read back.
 */
export function renderBotAgentsMd(bot: BotAgentsMdData): string {
  const created = new Date(bot.createdAt).toISOString().slice(0, 10)
  const lines = ['---', `id: ${formatYamlScalar(bot.id)}`, `name: ${formatYamlScalar(bot.name.trim())}`, `created: ${created}`]
  if (bot.model && bot.model.provider.trim() && bot.model.id.trim()) {
    lines.push(`model: { provider: ${formatYamlScalar(bot.model.provider.trim())}, id: ${formatYamlScalar(bot.model.id.trim())} }`)
  }
  lines.push('---')
  const body = bot.instructions.replace(/\r\n/g, '\n')
  if (!body) return `${lines.join('\n')}\n`
  return `${lines.join('\n')}\n${body.endsWith('\n') ? body : `${body}\n`}`
}

export interface ParsedBotAgentsMd {
  id: string
  name: string
  created: string
  model: AiModelRef | null
  instructions: string
}

/** Parse a generated `agents.md` file back into its frontmatter and instructions body (used for verification). */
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
  let model: AiModelRef | null = null
  if (raw.model && typeof raw.model === 'object') {
    const m = raw.model as { provider?: unknown; id?: unknown }
    if (typeof m.provider === 'string' && typeof m.id === 'string' && m.provider.trim() && m.id.trim()) {
      model = { provider: m.provider.trim(), id: m.id.trim() }
    }
  }
  const instructions = match[2].endsWith('\n') ? match[2].slice(0, -1) : match[2]
  return { id, name, created, model, instructions }
}

/**
 * Render the bot's system persona prompt directly from its database record.
 * Passed explicitly into the AI backend so persona never depends on filesystem `AGENTS.md` discovery.
 */
export function renderBotPersonaPrompt(bot: { name: string; instructions: string; homeDir?: string }): string {
  const sections: string[] = [`You are "${bot.name.trim()}", a persistent AI assistant inside opengit.`]
  if (bot.homeDir) {
    sections.push(`Your dedicated home folder is ${bot.homeDir}. You are not tied to a Git repository unless the user asks you to work with a specific path.`)
  }
  const body = bot.instructions.trim()
  if (body) {
    sections.push(`Follow these role instructions:\n${body}`)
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
