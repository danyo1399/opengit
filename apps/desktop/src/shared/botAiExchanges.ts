/**
 * Shared types, sizing/formatting helpers, and structured request/response
 * parsing for Bot AI exchange capture and the activity-log inspector.
 *
 * Pure and runtime-agnostic (used in both main process and renderer).
 */
import type { ActivityEntry } from './activity'
import type { MessageOrigin } from './agentChat'

/** Per-bot retained exchange count cap. */
export const BOT_AI_EXCHANGE_MAX_PER_BOT = 200
/** Per-bot retained exchange age cap (7 days). */
export const BOT_AI_EXCHANGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000

export type BotAiExchangeSource = 'chat' | 'compaction' | 'image_description' | (string & {})
export type BotAiExchangeStatus = 'ok' | 'error' | 'aborted'

/** One HTTP response attempt recorded for a logical AI exchange (never contains headers/auth/cookies). */
export interface BotAiExchangeAttempt {
  attempt: number
  status: number | null
  at: number
  error?: string
}

/** Maximum serialized HTTP attempt diagnostics retained for one exchange. */
export const BOT_AI_EXCHANGE_MAX_HTTP_ATTEMPTS = 20
/** Maximum retained characters for one allowlisted header value. */
export const BOT_AI_EXCHANGE_MAX_HEADER_VALUE_CHARS = 512

/** Sanitized wire headers for one actual HTTP attempt. Null means unavailable, not empty. */
export interface BotAiExchangeHttpAttemptDiagnostics {
  attempt: number
  requestHeaders: Record<string, string> | null
  responseHeaders: Record<string, string> | null
  transport?: 'fetch' | 'onResponse' | 'unavailable'
}

/** Prompt-cache affinity dispatch/suppression/fallback outcome for one exchange. */
export type BotAiExchangeAffinityStatus =
  | 'sent'
  | 'omitted'
  | 'disabled'
  | 'suppressed'
  | 'fallback_succeeded'
  | 'fallback_failed'
  | 'unsupported'

/** Effective prompt-cache affinity mode configured on the provider for this exchange. */
export type BotAiExchangeAffinityMode = 'auto' | 'openai' | 'openrouter' | 'off'

/** Effective session-affinity header format when dispatched or configured. */
export type BotAiExchangeAffinityFormat = 'openai' | 'openai-nosession' | 'openrouter'

/** Structured reason explaining why affinity was omitted, suppressed, disabled, or retried. */
export type BotAiExchangeAffinityReason =
  | 'configured_off'
  | 'learned_suppression'
  | 'unsupported_api'
  | 'no_session'
  | 'compaction'
  | 'auto_inactive'
  | 'rejected_400'
  | 'rejected_422'

/** Sanitized prompt-cache affinity diagnostics stored alongside lazy-detail HTTP diagnostics. */
export interface BotAiExchangeAffinityDiagnostics {
  status: BotAiExchangeAffinityStatus
  mode: BotAiExchangeAffinityMode
  format?: BotAiExchangeAffinityFormat
  promptCacheKeySent?: boolean
  affinityHeadersSent?: string[]
  reason?: BotAiExchangeAffinityReason
  matchedToken?: string
  rejectedStatus?: number
  retriedWithoutAffinity?: boolean
  learnedSuppression?: boolean
}

/** Lazy-detail-only HTTP diagnostics. Null means the exchange predates header capture. */
export interface BotAiExchangeHttpDiagnostics {
  version: 1
  attempts: BotAiExchangeHttpAttemptDiagnostics[]
  /** True when no usable HTTP transport observation was available. */
  unavailable?: boolean
  /** Optional sanitized prompt-cache affinity dispatch/suppression/fallback status. */
  affinity?: BotAiExchangeAffinityDiagnostics
}

/** Replacement metadata stored in place of base64 image payloads. */
export interface BotAiExchangeElidedImage {
  type: 'image_elided'
  mimeType: string
  bytes: number
  sha256: string
  label?: string
}

/** Provider usage breakdown when returned by the model. */
export interface BotAiExchangeUsage {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
  totalTokens?: number
  cost?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
    total?: number
  }
}

/** Lightweight exchange summary used for activity-log hydration and listing (never includes raw payloads). */
export interface BotAiExchangeSummary {
  id: string
  botId: string
  botName: string
  sessionId: string | null
  source: BotAiExchangeSource
  provider: string | null
  model: string | null
  api: string | null
  reasoningLevel: string | null
  status: BotAiExchangeStatus
  createdAt: number
  completedAt: number
  durationMs: number
  httpStatuses: BotAiExchangeAttempt[]
  error: string | null
  messageCount: number
  toolCount: number
  requestChars: number
  responseChars: number
  requestEstTokens: number
  responseEstTokens: number
}

/** Trigger classification for one captured AI exchange. */
export type BotAiExchangeTriggerKind =
  | 'user'
  | 'tool_result'
  | 'system'
  | 'bot'
  | 'compaction'
  | 'image_description'
  | 'helper'

/** One newly added tool result recorded as part of an exchange's trigger metadata. */
export interface BotAiExchangeTriggerToolResult {
  messageIndex: number
  toolName: string
  toolCallId?: string
  isError?: boolean
}

/** Prompt wrapper kinds detected on a triggering user/origin message. */
export type BotAiExchangeTriggerWrapperKind =
  | 'turn_instructions'
  | 'origin'
  | 'quote'
  | 'attachments_manifest'
  | 'inline_file'
  | 'git_context'

/**
 * Persisted or deterministically derived trigger and delta metadata describing
 * what caused this LLM API request and which messages in the full context are
 * new for this request vs earlier context.
 */
export interface BotAiExchangeTrigger {
  version: 1
  kind: BotAiExchangeTriggerKind
  /** Concise human-readable trigger title (e.g. "User prompt", "Tool continuation", "Routine wake", "Compaction summarization"). */
  label: string
  /** Optional origin subtype for system/bot wakes (e.g. "routine", "background-job", "team-settle", "sub-bot-settle", "bot", "system"). */
  originKind?: string
  /** Optional human-readable origin label (e.g. "Routine: Daily check", "Background job", "Sub-bot Worker", "Bot: Reviewer"). */
  originLabel?: string
  /** Bounded single-line preview of the triggering input / tool names / helper reason. */
  preview: string
  /** Bounded preview of plain user text when the triggering message also includes wrappers. */
  userTextPreview?: string
  /** Prompt wrappers present on the triggering message(s). */
  wrappers?: BotAiExchangeTriggerWrapperKind[]
  /** 0-based indices into `parsed.messages` of the triggering message(s) (empty for compaction/helper calls). */
  triggerMessageIndices: number[]
  /** 0-based index in `parsed.messages` where newly added messages for this request begin. */
  newMessageStartIndex: number
  /** Count of messages newly added for this request. */
  newMessageCount: number
  /** Count of earlier-context messages preceding `newMessageStartIndex`. */
  earlierMessageCount: number
  /** Tool result messages newly added for this request. */
  toolResults?: BotAiExchangeTriggerToolResult[]
  /** True when a steered user/origin prompt arrived alongside tool result(s) in the same request. */
  steered?: boolean
  /** True when this request begins after a compaction boundary (`compactionSummary` or diverged prefix). */
  afterCompaction?: boolean
  /** True when this is the first exchange of a new/empty session. */
  isNewSession?: boolean
  /** How the delta was determined. */
  derivation: 'previous_exchange' | 'role_boundary' | 'helper'
  /** Explicit explanation shown when no chat user message triggered this call (compaction/helper). */
  noMessageNote?: string
}

/** Complete persisted exchange fetched lazily by id when the inspector opens. */
export interface BotAiExchangeDetail extends BotAiExchangeSummary {
  /** Exact provider-specific request payload captured at `before_provider_request` (base64 images elided). */
  providerPayload: unknown | null
  /** Full canonical request context captured via `context_with_system` or helper context (base64 images elided). */
  canonicalContext: unknown | null
  /** Complete final assistant response (text, thinking, tool calls, usage, stop reason, model/id, errors). */
  response: unknown | null
  /** Persisted trigger & delta metadata (null/undefined on legacy pre-v21 rows; inspector derives fallback). */
  trigger?: BotAiExchangeTrigger | null
  /** Sanitized per-attempt wire headers; absent/null on legacy rows. Never part of summaries. */
  httpHeaders?: BotAiExchangeHttpDiagnostics | null
}

/** Conservative chars/4 token estimate consistent across Bots. */
export function estimateExchangeTokens(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0
  return Math.ceil(chars / 4)
}

/** Measure exact string length and estimated token count. */
export function measureExchangeText(text: string): { chars: number; estTokens: number } {
  const chars = text.length
  return { chars, estTokens: estimateExchangeTokens(chars) }
}

/** Safely stringify an arbitrary JSON-like value without throwing. */
export function safeFormatJson(value: unknown, indent = 2): string {
  if (value === undefined) return 'null'
  try {
    return JSON.stringify(value, null, indent) ?? 'null'
  } catch {
    return String(value)
  }
}

/** Human-readable label for an exchange source/purpose. */
export function formatAiExchangeSourceLabel(source: BotAiExchangeSource): string {
  switch (source) {
    case 'chat':
      return 'Chat'
    case 'compaction':
      return 'Compaction'
    case 'image_description':
      return 'Image description'
    default:
      return source ? source.replace(/[_-]+/g, ' ') : 'Chat'
  }
}

/** Activity-log label for an AI exchange entry. */
export function formatAiExchangeActivityLabel(status: BotAiExchangeStatus): string {
  if (status === 'error') return 'AI request failed'
  if (status === 'aborted') return 'AI request aborted'
  return 'AI request'
}

/** Compact count formatter for activity summaries and inspector badges. */
export function formatCompactTokenEstimate(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens))
  if (safe >= 1_000_000) return `~${(safe / 1_000_000).toFixed(1).replace(/\.0$/, '')}M tok`
  if (safe >= 1_000) return `~${(safe / 1_000).toFixed(1).replace(/\.0$/, '')}k tok`
  return `~${safe} tok`
}

/** Format byte size for elided image metadata. */
export function formatElidedImageBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) ? Math.max(0, bytes) : 0
  if (safe < 1024) return `${Math.round(safe)} B`
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(safe < 10 * 1024 ? 1 : 0)} KB`
  return `${(safe / (1024 * 1024)).toFixed(1)} MB`
}

/** Format concise single-line activity detail for one bot AI exchange. */
export function formatAiExchangeActivityDetail(
  summary: Pick<
    BotAiExchangeSummary,
    'botName' | 'botId' | 'source' | 'provider' | 'model' | 'status' | 'httpStatuses' | 'requestChars' | 'responseChars' | 'requestEstTokens' | 'responseEstTokens'
  >,
): string {
  const botLabel = summary.botName.trim() || summary.botId
  const sourceLabel = formatAiExchangeSourceLabel(summary.source)
  const modelLabel =
    summary.provider && summary.model
      ? `${summary.provider}/${summary.model}`
      : summary.model || summary.provider || 'unknown model'
  const lastHttp = summary.httpStatuses.at(-1)?.status
  const attemptsNote =
    summary.httpStatuses.length > 1
      ? `${summary.httpStatuses.length} attempts (${summary.httpStatuses.map((a) => a.status ?? 'err').join(' → ')})`
      : typeof lastHttp === 'number'
        ? `HTTP ${lastHttp}`
        : summary.status
  const sizePart = `in ${formatCompactTokenEstimate(summary.requestEstTokens)} / out ${formatCompactTokenEstimate(summary.responseEstTokens)}`
  return [botLabel, sourceLabel, modelLabel, attemptsNote, sizePart].filter(Boolean).join(' · ')
}

/** Convert a persisted `BotAiExchangeSummary` into a lightweight `ActivityEntry` for hydration. */
export function aiExchangeSummaryToActivityEntry(summary: BotAiExchangeSummary, id: number): ActivityEntry {
  return {
    id,
    scope: 'bot',
    repoPath: null,
    botId: summary.botId,
    aiExchangeId: summary.id,
    at: summary.createdAt,
    label: formatAiExchangeActivityLabel(summary.status),
    detail: formatAiExchangeActivityDetail(summary),
    durationMs: Math.max(0, summary.durationMs),
    ok: summary.status === 'ok',
    error: summary.error ?? '',
  }
}

// ============================================================================
// Structured Request / Response Inspector Model
// ============================================================================

export type InspectorSystemGroup = 'system' | 'context_files' | 'persona_origin' | 'rules_skills'

export interface InspectorSubSection {
  id: string
  title: string
  text: string
  chars: number
  estTokens: number
}

export interface InspectorSystemSection {
  id: string
  group: InspectorSystemGroup
  key: string
  title: string
  subtitle?: string
  text: string
  chars: number
  estTokens: number
  /** Optional logical sub-sections (e.g. `## About`, `## Rules` inside `AGENTS.md`). */
  subSections?: InspectorSubSection[]
}

export interface InspectorToolDeclaration {
  name: string
  description: string
  parameters: unknown
  parametersJson: string
  descriptionChars: number
  parametersChars: number
  totalChars: number
  estTokens: number
}

export interface InspectorUserPromptAddition {
  id: string
  kind: 'turn_instructions' | 'origin' | 'quote' | 'attachments_manifest' | 'inline_file' | 'git_context' | 'user_text'
  label: string
  text: string
  chars: number
  estTokens: number
}

export type InspectorMessageBlock =
  | { kind: 'text'; text: string; chars: number; estTokens: number }
  | { kind: 'thinking'; text: string; chars: number; estTokens: number }
  | { kind: 'tool_call'; id: string; name: string; arguments: unknown; argumentsJson: string; chars: number; estTokens: number }
  | { kind: 'image_elided'; image: BotAiExchangeElidedImage }

export interface InspectorMessage {
  id: string
  index: number
  role: string
  timestamp?: number
  toolName?: string
  toolCallId?: string
  isError?: boolean
  /** Original pre-compaction token count when `role === 'compactionSummary'`. */
  tokensBefore?: number
  blocks: InspectorMessageBlock[]
  /** Structured breakdown of user-prompt additions when `role === 'user'`. */
  promptAdditions?: InspectorUserPromptAddition[]
  rawText: string
  totalChars: number
  estTokens: number
}

export interface InspectorParsedResponse {
  textBlocks: Array<{ text: string; chars: number; estTokens: number }>
  thinkingBlocks: Array<{ text: string; chars: number; estTokens: number }>
  toolCalls: Array<{ id: string; name: string; arguments: unknown; argumentsJson: string; chars: number; estTokens: number }>
  elidedImages: BotAiExchangeElidedImage[]
  usage: BotAiExchangeUsage | null
  stopReason: string | null
  responseModel: string | null
  responseId: string | null
  provider: string | null
  api: string | null
  errorMessage: string | null
  totalChars: number
  estTokens: number
}

export interface ParsedBotAiExchange {
  /** Whether the request structure was parsed from canonicalContext or fell back to providerPayload. */
  requestSource: 'canonical' | 'provider' | 'empty'
  systemSections: InspectorSystemSection[]
  systemTotalChars: number
  systemEstTokens: number
  tools: InspectorToolDeclaration[]
  toolsTotalChars: number
  toolsEstTokens: number
  messages: InspectorMessage[]
  messagesTotalChars: number
  messagesEstTokens: number
  /** Tool results present in the canonical/request transcript so authors can trace multi-step loops. */
  transcriptToolResults: InspectorMessage[]
  /** Resolved trigger & new-vs-earlier delta metadata (persisted when available, deterministically derived for legacy rows). */
  trigger: BotAiExchangeTrigger
  response: InspectorParsedResponse
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isElidedImage(value: unknown): value is BotAiExchangeElidedImage {
  return (
    isRecord(value) &&
    value.type === 'image_elided' &&
    typeof value.mimeType === 'string' &&
    typeof value.bytes === 'number' &&
    typeof value.sha256 === 'string'
  )
}

function stripOuterTag(text: string, tagName: string): string {
  const open = `<${tagName}>`
  const close = `</${tagName}>`
  const trimmed = text.trim()
  if (trimmed.startsWith(open) && trimmed.endsWith(close)) {
    return trimmed.slice(open.length, trimmed.length - close.length).replace(/^\n|\n$/g, '')
  }
  return text
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (isRecord(part) && typeof part.text === 'string') return part.text
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function parseMarkdownSubSections(markdown: string, prefixId: string): InspectorSubSection[] {
  const normalized = markdown.replace(/\r\n/g, '\n')
  const headingRegex = /^## ([^\n]+)$/gm
  const matches: Array<{ title: string; index: number }> = []
  let m: RegExpExecArray | null
  while ((m = headingRegex.exec(normalized)) !== null) {
    matches.push({ title: m[1].trim(), index: m.index })
  }
  if (matches.length === 0) return []
  const subs: InspectorSubSection[] = []
  if (matches[0].index > 0) {
    const intro = normalized.slice(0, matches[0].index).trim()
    if (intro) {
      const sized = measureExchangeText(intro)
      subs.push({ id: `${prefixId}:intro`, title: 'Frontmatter & intro', text: intro, ...sized })
    }
  }
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index
    const end = i + 1 < matches.length ? matches[i + 1].index : normalized.length
    const body = normalized.slice(start, end).trim()
    const sized = measureExchangeText(body)
    subs.push({
      id: `${prefixId}:h${i}`,
      title: matches[i].title,
      text: body,
      ...sized,
    })
  }
  return subs
}

function parseProjectContextSection(sectionId: string, rawText: string): InspectorSystemSection[] {
  const inner = stripOuterTag(rawText, 'project_context')
  const blockRegex = /<project_instructions\s+path="([^"]+)">\n?([\s\S]*?)\n?<\/project_instructions>/g
  const results: InspectorSystemSection[] = []
  let match: RegExpExecArray | null
  let index = 0
  while ((match = blockRegex.exec(inner)) !== null) {
    const filePath = match[1]
    const fileContent = match[2]
    const baseName = filePath.replace(/\\/g, '/').split('/').pop() || filePath
    const sized = measureExchangeText(fileContent)
    const subSections = parseMarkdownSubSections(fileContent, `${sectionId}:file-${index}`)
    results.push({
      id: `${sectionId}:file-${index}`,
      group: 'context_files',
      key: `project_context:${baseName}`,
      title: baseName,
      subtitle: filePath,
      text: fileContent,
      ...sized,
      ...(subSections.length > 0 ? { subSections } : {}),
    })
    index++
  }
  if (results.length > 0) return results
  const sized = measureExchangeText(rawText)
  return [
    {
      id: sectionId,
      group: 'context_files',
      key: 'project_context',
      title: 'Project context files',
      text: rawText,
      ...sized,
    },
  ]
}

function classifyNamedSystemSection(
  key: string,
  text: string,
  idPrefix: string,
): InspectorSystemSection[] {
  if (key === 'project_context') {
    return parseProjectContextSection(idPrefix, text)
  }
  const sized = measureExchangeText(text)
  if (key === 'bot_persona') {
    return [{ id: idPrefix, group: 'persona_origin', key, title: 'Persona & active-turn origin additions', text, ...sized }]
  }
  if (key === 'read_only') {
    return [{ id: idPrefix, group: 'persona_origin', key, title: 'Read-only mode notice', text, ...sized }]
  }
  if (key === 'skills') {
    return [{ id: idPrefix, group: 'rules_skills', key, title: 'Skills guidance', text, ...sized }]
  }
  if (key === 'rules' || key === 'guidelines') {
    return [{ id: idPrefix, group: 'rules_skills', key, title: 'System rules & guidelines', text, ...sized }]
  }
  const labelMap: Record<string, string> = {
    preamble: 'System prompt preamble',
    tools: 'Tools overview',
    docs: 'Harness documentation',
    pi_docs: 'Harness documentation',
    addendum: 'Appended system prompt',
    cwd: 'Working directory',
  }
  return [
    {
      id: idPrefix,
      group: 'system',
      key,
      title: labelMap[key] ?? key.replace(/[_-]+/g, ' '),
      text,
      ...sized,
    },
  ]
}

/**
 * Parse a user message's text into structured prompt additions (turn instructions,
 * attachments manifest, inline file/git-context blocks, origin wrapper, quote wrapper,
 * and plain user text) while preserving every character verbatim.
 */
export function parseUserPromptAdditions(text: string, idPrefix: string): InspectorUserPromptAddition[] {
  const parts: InspectorUserPromptAddition[] = []
  let remaining = text
  let idx = 0
  const pushPart = (kind: InspectorUserPromptAddition['kind'], label: string, body: string) => {
    if (!body) return
    const sized = measureExchangeText(body)
    parts.push({ id: `${idPrefix}:add-${idx++}`, kind, label, text: body, ...sized })
  }

  // 0. Leading <turn-instructions>...</turn-instructions>
  const turnInstructionsMatch = /^\s*(<turn-instructions>[\s\S]*?<\/turn-instructions>)\s*/.exec(remaining)
  if (turnInstructionsMatch) {
    pushPart('turn_instructions', 'Turn instructions', turnInstructionsMatch[1])
    remaining = remaining.slice(turnInstructionsMatch[0].length)
  }

  // 1. Leading <attachments-manifest>...</attachments-manifest>
  const manifestMatch = /^\s*(<attachments-manifest>[\s\S]*?<\/attachments-manifest>)\s*/.exec(remaining)
  if (manifestMatch) {
    pushPart('attachments_manifest', 'Attachments manifest', manifestMatch[1])
    remaining = remaining.slice(manifestMatch[0].length)
  }

  // 2. Leading <file name="...">...</file> and <git-context ...>...</git-context> blocks
  while (true) {
    const fileMatch = /^\s*(<file\s+name="([^"]*)">[\s\S]*?<\/file>)\s*/.exec(remaining)
    if (fileMatch) {
      pushPart('inline_file', `Inline file: ${fileMatch[2]}`, fileMatch[1])
      remaining = remaining.slice(fileMatch[0].length)
      continue
    }
    const gitMatch = /^\s*(<git-context\b[^>]*>[\s\S]*?<\/git-context>)\s*/.exec(remaining)
    if (gitMatch) {
      pushPart('git_context', 'Git context', gitMatch[1])
      remaining = remaining.slice(gitMatch[0].length)
      continue
    }
    break
  }

  // 3. Origin wrapper: [Message from user "...":], [Message from the user:], [Message from bot "...":], [Direct reply from bot "...":], [System message (...):], or routine prompt header
  const originMatch =
    /^(\[(?:(?:(?:Message|Direct reply) from bot [^\]]+|System message[^\]]*):[^\]]*|Message from (?:the user|user "[^"\]]+"):)\])(?:\s*\n+|$)/.exec(
      remaining,
    )
  if (originMatch) {
    pushPart('origin', 'Origin wrapper', originMatch[1])
    remaining = remaining.slice(originMatch[0].length)
  } else {
    const routineHeaderMatch = /^(Routine:\s+[^\n]+\nRun:\s+[^\n]+(?:\n(?!\nInstructions:)[^\n]*)*)\n\n(?=Instructions:\n)/.exec(remaining)
    if (routineHeaderMatch) {
      pushPart('origin', 'Origin wrapper (Routine)', routineHeaderMatch[1])
      remaining = remaining.slice(routineHeaderMatch[0].length)
    }
  }

  // 4. Quote wrapper: [Replying to earlier message from ... (id: ...):]\n> ...
  const quoteMatch = /^(\[Replying to earlier message from [^\]]+:\]\n(?:>[^\n]*(?:\n|$))+)\n?/.exec(remaining)
  if (quoteMatch) {
    pushPart('quote', 'Quoted message', quoteMatch[1].trimEnd())
    remaining = remaining.slice(quoteMatch[0].length)
  }

  // 5. Remaining user prompt text
  if (remaining.length > 0) {
    pushPart('user_text', parts.length > 0 ? 'User text' : 'Prompt text', remaining)
  }

  return parts
}

function normalizeToolDecl(raw: unknown): InspectorToolDeclaration | null {
  if (!isRecord(raw)) return null
  // OpenAI chat completions shape: { type: 'function', function: { name, description, parameters } }
  const fn = isRecord(raw.function) ? raw.function : raw
  const name = typeof fn.name === 'string' && fn.name.trim() ? fn.name.trim() : null
  if (!name) return null
  const description = typeof fn.description === 'string' ? fn.description : ''
  const parameters = fn.parameters ?? fn.input_schema ?? {}
  const parametersJson = safeFormatJson(parameters, 2)
  const descriptionChars = description.length
  const parametersChars = parametersJson.length
  const totalChars = name.length + descriptionChars + parametersChars
  return {
    name,
    description,
    parameters,
    parametersJson,
    descriptionChars,
    parametersChars,
    totalChars,
    estTokens: estimateExchangeTokens(totalChars),
  }
}

function parseContentBlocks(content: unknown): InspectorMessageBlock[] {
  const blocks: InspectorMessageBlock[] = []
  if (typeof content === 'string') {
    if (content.length > 0) {
      blocks.push({ kind: 'text', text: content, ...measureExchangeText(content) })
    }
    return blocks
  }
  if (!Array.isArray(content)) {
    if (isElidedImage(content)) {
      blocks.push({ kind: 'image_elided', image: content })
    }
    return blocks
  }
  for (const part of content) {
    if (typeof part === 'string') {
      if (part.length > 0) blocks.push({ kind: 'text', text: part, ...measureExchangeText(part) })
      continue
    }
    if (isElidedImage(part)) {
      blocks.push({ kind: 'image_elided', image: part })
      continue
    }
    if (!isRecord(part)) continue
    const type = typeof part.type === 'string' ? part.type : ''
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      const text = typeof part.text === 'string' ? part.text : ''
      blocks.push({ kind: 'text', text, ...measureExchangeText(text) })
    } else if (type === 'thinking' || type === 'reasoning') {
      const text =
        typeof part.thinking === 'string'
          ? part.thinking
          : typeof part.text === 'string'
            ? part.text
            : ''
      blocks.push({ kind: 'thinking', text, ...measureExchangeText(text) })
    } else if (type === 'toolCall' || type === 'tool_use' || type === 'function_call') {
      const id = typeof part.id === 'string' ? part.id : typeof part.call_id === 'string' ? part.call_id : ''
      const name = typeof part.name === 'string' ? part.name : 'tool'
      const args = part.arguments ?? part.input ?? {}
      const argumentsJson = typeof args === 'string' ? args : safeFormatJson(args, 2)
      const chars = name.length + argumentsJson.length
      blocks.push({
        kind: 'tool_call',
        id,
        name,
        arguments: args,
        argumentsJson,
        chars,
        estTokens: estimateExchangeTokens(chars),
      })
    } else if (isRecord(part.image_url) && isElidedImage(part.image_url)) {
      blocks.push({ kind: 'image_elided', image: part.image_url })
    } else if (isRecord(part.source) && isElidedImage(part.source)) {
      blocks.push({ kind: 'image_elided', image: part.source })
    } else if (type === 'image_url' && isRecord(part.image_url) && typeof part.image_url.url === 'string') {
      const text = `[image_url: ${part.image_url.url}]`
      blocks.push({ kind: 'text', text, ...measureExchangeText(text) })
    } else if (typeof part.text === 'string') {
      blocks.push({ kind: 'text', text: part.text, ...measureExchangeText(part.text) })
    }
  }
  return blocks
}

function parseCanonicalMessages(
  canonical: Record<string, unknown>,
): {
  systemSections: InspectorSystemSection[]
  tools: InspectorToolDeclaration[]
  messages: InspectorMessage[]
} {
  const systemSections: InspectorSystemSection[] = []
  const toolsByName = new Map<string, InspectorToolDeclaration>()
  const messages: InspectorMessage[] = []

  // Top-level systemPrompt (e.g. helper `complete` or compaction normalized context)
  if (typeof canonical.systemPrompt === 'string' && canonical.systemPrompt.length > 0) {
    const sized = measureExchangeText(canonical.systemPrompt)
    systemSections.push({
      id: 'sys-top',
      group: 'system',
      key: 'systemPrompt',
      title: 'System prompt',
      text: canonical.systemPrompt,
      ...sized,
    })
  }

  // Top-level tools (if present)
  if (Array.isArray(canonical.tools)) {
    for (const rawTool of canonical.tools) {
      const parsed = normalizeToolDecl(rawTool)
      if (parsed) toolsByName.set(parsed.name, parsed)
    }
  }

  // Replay Pi `SystemMessage` sections in order across all system messages
  const rawMessages = Array.isArray(canonical.messages) ? canonical.messages : []
  const replayedSections = new Map<string, string>()
  const extraSystemContents: Array<{ index: number; text: string }> = []

  for (let i = 0; i < rawMessages.length; i++) {
    const msg = rawMessages[i]
    if (!isRecord(msg)) continue
    const role = typeof msg.role === 'string' ? msg.role : 'unknown'
    if (role === 'system' || role === 'developer') {
      const text = extractTextFromContent(msg.content)
      if (text) extraSystemContents.push({ index: i, text })
      if (isRecord(msg.sections)) {
        for (const [key, value] of Object.entries(msg.sections)) {
          if (value === null) {
            replayedSections.delete(key)
          } else if (typeof value === 'string' && value.length > 0) {
            replayedSections.set(key, value)
          }
        }
      }
      if (Array.isArray(msg.toolsAdded)) {
        for (const rawTool of msg.toolsAdded) {
          const parsed = normalizeToolDecl(rawTool)
          if (parsed) toolsByName.set(parsed.name, parsed)
        }
      }
      if (Array.isArray(msg.toolsRemoved)) {
        for (const removed of msg.toolsRemoved) {
          const name = typeof removed === 'string' ? removed : isRecord(removed) && typeof removed.name === 'string' ? removed.name : null
          if (name) toolsByName.delete(name)
        }
      }
      continue
    }

    const blocks = parseContentBlocks(msg.content)
    // Pi compactionSummary and branchSummary messages carry their text in `summary` rather than `content`.
    if (
      blocks.length === 0 &&
      (role === 'compactionSummary' || role === 'branchSummary') &&
      typeof msg.summary === 'string' &&
      msg.summary.length > 0
    ) {
      blocks.push({ kind: 'text', text: msg.summary, ...measureExchangeText(msg.summary) })
    }
    // OpenAI-style assistant tool_calls field on messages
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (!isRecord(tc)) continue
        const fn = isRecord(tc.function) ? tc.function : tc
        const name = typeof fn.name === 'string' ? fn.name : 'tool'
        const rawArgs = fn.arguments ?? {}
        const argumentsJson = typeof rawArgs === 'string' ? rawArgs : safeFormatJson(rawArgs, 2)
        const chars = name.length + argumentsJson.length
        blocks.push({
          kind: 'tool_call',
          id: typeof tc.id === 'string' ? tc.id : '',
          name,
          arguments: rawArgs,
          argumentsJson,
          chars,
          estTokens: estimateExchangeTokens(chars),
        })
      }
    }

    const rawText = blocks
      .map((block) => {
        if (block.kind === 'text' || block.kind === 'thinking') return block.text
        if (block.kind === 'tool_call') return `${block.name}(${block.argumentsJson})`
        return `[image ${block.image.mimeType} ${formatElidedImageBytes(block.image.bytes)}]`
      })
      .join('\n')

    const totalChars = blocks.reduce((sum, block) => {
      if (block.kind === 'image_elided') return sum
      return sum + block.chars
    }, 0)

    const id = `msg-${messages.length}`
    const userText =
      role === 'user'
        ? blocks
            .filter((b): b is Extract<InspectorMessageBlock, { kind: 'text' }> => b.kind === 'text')
            .map((b) => b.text)
            .join('\n')
        : ''
    const promptAdditions = role === 'user' && userText ? parseUserPromptAdditions(userText, id) : undefined

    messages.push({
      id,
      index: messages.length,
      role,
      ...(typeof msg.timestamp === 'number' ? { timestamp: msg.timestamp } : {}),
      ...(typeof msg.toolName === 'string' ? { toolName: msg.toolName } : typeof msg.name === 'string' ? { toolName: msg.name } : {}),
      ...(typeof msg.toolCallId === 'string'
        ? { toolCallId: msg.toolCallId }
        : typeof msg.tool_call_id === 'string'
          ? { toolCallId: msg.tool_call_id }
          : {}),
      ...(typeof msg.isError === 'boolean' ? { isError: msg.isError } : {}),
      ...(typeof msg.tokensBefore === 'number' && Number.isFinite(msg.tokensBefore) && msg.tokensBefore >= 0
        ? { tokensBefore: Math.round(msg.tokensBefore) }
        : {}),
      blocks,
      ...(promptAdditions && promptAdditions.length > 0 ? { promptAdditions } : {}),
      rawText,
      totalChars,
      estTokens: estimateExchangeTokens(totalChars),
    })
  }

  for (let i = 0; i < extraSystemContents.length; i++) {
    const item = extraSystemContents[i]
    const sized = measureExchangeText(item.text)
    systemSections.push({
      id: `sys-content-${i}`,
      group: 'system',
      key: i === 0 ? 'base' : `system_update_${i}`,
      title: i === 0 ? 'System prompt' : `System update #${i}`,
      text: item.text,
      ...sized,
    })
  }

  let sectionIdx = 0
  for (const [key, value] of replayedSections.entries()) {
    const classified = classifyNamedSystemSection(key, value, `sys-sec-${sectionIdx++}`)
    systemSections.push(...classified)
  }

  return {
    systemSections,
    tools: [...toolsByName.values()],
    messages,
  }
}

function parseProviderPayloadFallback(
  payload: Record<string, unknown>,
): {
  systemSections: InspectorSystemSection[]
  tools: InspectorToolDeclaration[]
  messages: InspectorMessage[]
} {
  const systemSections: InspectorSystemSection[] = []
  const tools: InspectorToolDeclaration[] = []
  const messages: InspectorMessage[] = []

  // Anthropic `system` or OpenAI Responses `instructions`
  if (typeof payload.instructions === 'string' && payload.instructions.length > 0) {
    systemSections.push({
      id: 'prov-instructions',
      group: 'system',
      key: 'instructions',
      title: 'Instructions',
      text: payload.instructions,
      ...measureExchangeText(payload.instructions),
    })
  }
  if (payload.system !== undefined) {
    const sysText = extractTextFromContent(payload.system)
    if (sysText) {
      systemSections.push({
        id: 'prov-system',
        group: 'system',
        key: 'system',
        title: 'System prompt',
        text: sysText,
        ...measureExchangeText(sysText),
      })
    }
  }

  if (Array.isArray(payload.tools)) {
    for (const rawTool of payload.tools) {
      const parsed = normalizeToolDecl(rawTool)
      if (parsed) tools.push(parsed)
    }
  }

  const msgArray = Array.isArray(payload.messages)
    ? payload.messages
    : Array.isArray(payload.input)
      ? payload.input
      : []

  if (msgArray.length > 0) {
    const parsed = parseCanonicalMessages({ messages: msgArray })
    systemSections.push(...parsed.systemSections)
    if (tools.length === 0) tools.push(...parsed.tools)
    messages.push(...parsed.messages)
  }

  return { systemSections, tools, messages }
}

function parseUsage(raw: unknown): BotAiExchangeUsage | null {
  if (!isRecord(raw)) return null
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const input = num(raw.input) ?? num(raw.input_tokens) ?? num(raw.prompt_tokens)
  const output = num(raw.output) ?? num(raw.output_tokens) ?? num(raw.completion_tokens)
  const cacheRead = num(raw.cacheRead) ?? num(raw.cache_read_input_tokens)
  const cacheWrite = num(raw.cacheWrite) ?? num(raw.cache_creation_input_tokens)
  const reasoning = num(raw.reasoning)
  const totalTokens = num(raw.totalTokens) ?? num(raw.total_tokens)
  let cost: BotAiExchangeUsage['cost']
  if (isRecord(raw.cost)) {
    cost = {
      ...(num(raw.cost.input) !== undefined ? { input: num(raw.cost.input) } : {}),
      ...(num(raw.cost.output) !== undefined ? { output: num(raw.cost.output) } : {}),
      ...(num(raw.cost.cacheRead) !== undefined ? { cacheRead: num(raw.cost.cacheRead) } : {}),
      ...(num(raw.cost.cacheWrite) !== undefined ? { cacheWrite: num(raw.cost.cacheWrite) } : {}),
      ...(num(raw.cost.total) !== undefined ? { total: num(raw.cost.total) } : {}),
    }
  }
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    reasoning === undefined &&
    totalTokens === undefined &&
    !cost
  ) {
    return null
  }
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cost ? { cost } : {}),
  }
}

function parseResponseObject(raw: unknown, fallbackError: string | null): InspectorParsedResponse {
  const empty: InspectorParsedResponse = {
    textBlocks: [],
    thinkingBlocks: [],
    toolCalls: [],
    elidedImages: [],
    usage: null,
    stopReason: null,
    responseModel: null,
    responseId: null,
    provider: null,
    api: null,
    errorMessage: fallbackError,
    totalChars: 0,
    estTokens: 0,
  }
  if (!isRecord(raw)) return empty

  const blocks = parseContentBlocks(raw.content)
  const textBlocks: InspectorParsedResponse['textBlocks'] = []
  const thinkingBlocks: InspectorParsedResponse['thinkingBlocks'] = []
  const toolCalls: InspectorParsedResponse['toolCalls'] = []
  const elidedImages: BotAiExchangeElidedImage[] = []

  for (const block of blocks) {
    if (block.kind === 'text') {
      textBlocks.push({ text: block.text, chars: block.chars, estTokens: block.estTokens })
    } else if (block.kind === 'thinking') {
      thinkingBlocks.push({ text: block.text, chars: block.chars, estTokens: block.estTokens })
    } else if (block.kind === 'tool_call') {
      toolCalls.push({
        id: block.id,
        name: block.name,
        arguments: block.arguments,
        argumentsJson: block.argumentsJson,
        chars: block.chars,
        estTokens: block.estTokens,
      })
    } else if (block.kind === 'image_elided') {
      elidedImages.push(block.image)
    }
  }

  const totalChars =
    textBlocks.reduce((s, b) => s + b.chars, 0) +
    thinkingBlocks.reduce((s, b) => s + b.chars, 0) +
    toolCalls.reduce((s, b) => s + b.chars, 0)

  const errorMessage =
    typeof raw.errorMessage === 'string' && raw.errorMessage.trim()
      ? raw.errorMessage.trim()
      : fallbackError

  return {
    textBlocks,
    thinkingBlocks,
    toolCalls,
    elidedImages,
    usage: parseUsage(raw.usage),
    stopReason: typeof raw.stopReason === 'string' ? raw.stopReason : null,
    responseModel:
      typeof raw.responseModel === 'string'
        ? raw.responseModel
        : typeof raw.model === 'string'
          ? raw.model
          : null,
    responseId: typeof raw.responseId === 'string' ? raw.responseId : null,
    provider: typeof raw.provider === 'string' ? raw.provider : null,
    api: typeof raw.api === 'string' ? raw.api : null,
    errorMessage,
    totalChars,
    estTokens: estimateExchangeTokens(totalChars),
  }
}

const TRIGGER_PREVIEW_MAX_CHARS = 180
const VALID_TRIGGER_KINDS = new Set<BotAiExchangeTriggerKind>([
  'user',
  'tool_result',
  'system',
  'bot',
  'compaction',
  'image_description',
  'helper',
])
const VALID_WRAPPER_KINDS = new Set<BotAiExchangeTriggerWrapperKind>([
  'turn_instructions',
  'origin',
  'quote',
  'attachments_manifest',
  'inline_file',
  'git_context',
])

function compactSingleLinePreview(text: string, maxChars = TRIGGER_PREVIEW_MAX_CHARS): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function messageSignature(msg: InspectorMessage): string {
  return `${msg.role}\0${msg.toolName ?? ''}\0${msg.toolCallId ?? ''}\0${msg.isError ? '1' : '0'}\0${msg.rawText}`
}

function findLastAssistantIndex(messages: readonly InspectorMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') return i
  }
  return -1
}

function findFirstNonSummaryIndex(messages: readonly InspectorMessage[]): number {
  let idx = 0
  while (
    idx < messages.length &&
    (messages[idx].role === 'compactionSummary' || messages[idx].role === 'branchSummary')
  ) {
    idx++
  }
  return idx
}

function extractElidedImageLabels(messages: readonly InspectorMessage[], fallbackLabels?: readonly string[]): string[] {
  const labels: string[] = []
  const seen = new Set<string>()
  const push = (label?: string) => {
    const clean = label?.trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    labels.push(clean)
  }
  for (const msg of messages) {
    for (const block of msg.blocks) {
      if (block.kind === 'image_elided' && block.image.label) {
        push(block.image.label)
      }
    }
  }
  if (fallbackLabels) {
    for (const label of fallbackLabels) push(label)
  }
  return labels
}

function extractCompactionFocus(messages: readonly InspectorMessage[]): string | null {
  for (const msg of messages) {
    const match = /\bAdditional focus:\s*([^\n]+(?:\n(?!\n)[^\n]+)*)/.exec(msg.rawText)
    if (match?.[1]?.trim()) {
      return compactSingleLinePreview(match[1].trim(), 120)
    }
  }
  return null
}

function classifyOriginFromMessageAndMeta(
  msg: InspectorMessage,
  activeOrigin?: MessageOrigin | null,
): {
  kind: 'user' | 'bot' | 'system'
  originKind?: string
  originLabel?: string
  routineInstructionsPreview?: string
} {
  const originPart = msg.promptAdditions?.find((a) => a.kind === 'origin')
  const originText = originPart?.text?.trim() ?? ''

  // 1. Explicit [Message from bot "...":] or [Direct reply from bot "...":] wrapper in message text
  const botMatch = /^\[(?:Message|Direct reply) from bot "([^"]+)"(?:\s*\(id:\s*([^,)]+)[^)]*\))?[^:\]]*:[^\]]*\]$/.exec(originText)
  if (botMatch) {
    const senderName = botMatch[1].trim()
    return {
      kind: 'bot',
      originKind: 'bot',
      originLabel: `Bot: ${senderName}`,
    }
  }

  // 2. Explicit [System message (...):] wrapper in message text
  const sysMatch = /^\[System message(?:\s*\(([^)]+)\))?(?:\s*—\s*[^\]]+)?:\]$/.exec(originText)
  if (sysMatch) {
    const rawLabel = sysMatch[1]?.trim() || 'System'
    const lower = rawLabel.toLowerCase()
    const originKind = lower.startsWith('card mention')
      ? 'team-card-mention'
      : lower.startsWith('card reminder')
        ? 'team-card-reminder'
        : lower.startsWith('card watch')
          ? 'team-card-watch'
          : lower.includes('background job')
          ? 'background-job'
          : lower.includes('cli agent')
            ? 'cli-agent-watch'
            : lower.startsWith('team') || lower.startsWith('channel')
              ? 'team-settle'
              : lower.includes('sub-bot')
                ? 'sub-bot-settle'
                : lower.includes('routine')
                  ? 'routine'
                  : 'system'
    return {
      kind: 'system',
      originKind,
      originLabel: rawLabel,
    }
  }

  // 2b. Explicit [Message from user "...":] or [Message from the user:] wrapper in message text
  if (/^\[Message from (?:the user|user "[^"\]]+"):]$/.test(originText)) {
    return { kind: 'user' }
  }

  // 3. Routine prompt header (formatOriginPrompt omits [System message] wrapper for routines)
  const routineNameMatch = /^Routine:\s+([^\n(]+?)\s*\(id:\s*[^)]+\)\nRun:\s+/m.exec(msg.rawText)
  if (routineNameMatch) {
    const routineName = routineNameMatch[1].trim()
    const instrMatch = /\n\nInstructions:\n([\s\S]*?)(?:\n\n(?:Note:|When you finish)|$)/.exec(msg.rawText)
    const routineInstructionsPreview = instrMatch?.[1]?.trim()
      ? compactSingleLinePreview(instrMatch[1].trim())
      : undefined
    return {
      kind: 'system',
      originKind: 'routine',
      originLabel: `Routine: ${routineName}`,
      routineInstructionsPreview,
    }
  }

  // 4. Fallback to capture-time activeOrigin metadata when message text had no explicit wrapper
  if (activeOrigin?.kind === 'bot') {
    const sender = activeOrigin.botName?.trim() || activeOrigin.botId
    return {
      kind: 'bot',
      originKind: 'bot',
      originLabel: `Bot: ${sender}`,
    }
  }
  if (activeOrigin?.kind === 'system') {
    const rawOriginKind = activeOrigin.source?.trim() || 'system'
    const originKind = rawOriginKind === 'channel-settle' ? 'team-settle' : rawOriginKind
    const originLabel =
      activeOrigin.label?.trim() ||
      (originKind === 'routine' && activeOrigin.routineName?.trim()
        ? `Routine: ${activeOrigin.routineName.trim()}`
        : originKind === 'background-job'
          ? 'Background job'
          : originKind === 'cli-agent-watch'
            ? 'CLI agent'
            : originKind === 'team-card-mention'
              ? 'Card mention'
              : originKind === 'team-card-reminder'
                ? 'Card reminder'
                : originKind === 'team-card-watch'
                  ? 'Card watch'
                : originKind === 'team-settle'
                ? 'Team settle'
                : originKind === 'sub-bot-settle'
                  ? 'Sub-bot settle'
                  : 'System')
    return {
      kind: 'system',
      originKind,
      originLabel,
    }
  }

  return { kind: 'user' }
}

function formatSystemTriggerLabel(originKind?: string): string {
  switch (originKind) {
    case 'routine':
      return 'Routine wake'
    case 'background-job':
      return 'Background job wake'
    case 'cli-agent-watch':
      return 'CLI agent watch wake'
    case 'team-card-mention':
      return 'Card mention wake'
    case 'team-card-reminder':
      return 'Card reminder wake'
    case 'team-card-watch':
      return 'Card watch wake'
    case 'team-settle':
    case 'channel-settle':
      return 'Team settle wake'
    case 'sub-bot-settle':
      return 'Sub-bot settle wake'
    default:
      return 'System wake'
  }
}

function formatToolResultsPreview(toolResults: readonly BotAiExchangeTriggerToolResult[]): string {
  if (toolResults.length === 0) return ''
  if (toolResults.length === 1) {
    const item = toolResults[0]
    const parts = [item.toolName]
    if (item.toolCallId) parts.push(`(${item.toolCallId})`)
    if (item.isError) parts.push('[error]')
    return compactSingleLinePreview(parts.join(' '))
  }
  const summary = toolResults
    .map((item) => `${item.toolName}${item.isError ? ' (error)' : ''}`)
    .join(', ')
  return compactSingleLinePreview(summary)
}

/**
 * Extract only the non-system conversation messages from canonicalContext (or
 * providerPayload fallback). Used at capture time to diff against the previous
 * exchange without re-parsing responses.
 */
export function parseExchangeMessages(input: {
  canonicalContext: unknown | null
  providerPayload: unknown | null
}): InspectorMessage[] {
  if (isRecord(input.canonicalContext)) {
    return parseCanonicalMessages(input.canonicalContext).messages
  }
  if (isRecord(input.providerPayload)) {
    return parseProviderPayloadFallback(input.providerPayload).messages
  }
  return []
}

/**
 * Deterministically derive trigger & new-vs-earlier delta metadata for an AI
 * exchange. Uses exact prefix comparison against `previousMessages` when
 * available (same bot & session) and cleanly handles tool continuations,
 * steered prompts, compaction boundaries, new sessions, helper calls, and
 * legacy rows without stored trigger metadata.
 */
export function deriveBotAiExchangeTrigger(input: {
  source: BotAiExchangeSource
  messages: readonly InspectorMessage[]
  previousMessages?: readonly InspectorMessage[] | null
  activeOrigin?: MessageOrigin | null
  imageLabels?: readonly string[]
}): BotAiExchangeTrigger {
  const { source, messages } = input

  // 1. Non-chat helper calls: never imply a chat user message triggered these.
  if (source === 'compaction') {
    const focus = extractCompactionFocus(messages)
    return {
      version: 1,
      kind: 'compaction',
      label: 'Compaction summarization',
      preview: focus
        ? `Summarizing earlier conversation history (focus: ${focus})`
        : 'Summarizing earlier conversation history into a compactionSummary entry.',
      triggerMessageIndices: [],
      newMessageStartIndex: 0,
      newMessageCount: messages.length,
      earlierMessageCount: 0,
      derivation: 'helper',
      noMessageNote:
        'No user chat prompt triggered this request. This standalone summarization call compresses older session history into a compactionSummary message.',
    }
  }

  if (source === 'image_description') {
    const labels = extractElidedImageLabels(messages, input.imageLabels)
    const preview =
      labels.length > 0
        ? compactSingleLinePreview(`Describing attached image${labels.length > 1 ? 's' : ''}: ${labels.join(', ')}`)
        : 'Describing an attached image for search indexing and non-vision fallback.'
    return {
      version: 1,
      kind: 'image_description',
      label: 'Image description helper',
      preview,
      triggerMessageIndices: [],
      newMessageStartIndex: 0,
      newMessageCount: messages.length,
      earlierMessageCount: 0,
      derivation: 'helper',
      noMessageNote:
        'No user chat prompt triggered this request. This background helper call generates a searchable text description of an attached image.',
    }
  }

  if (source !== 'chat') {
    const sourceLabel = formatAiExchangeSourceLabel(source)
    const firstPreview = messages[0]?.rawText ? compactSingleLinePreview(messages[0].rawText) : `${sourceLabel} helper request.`
    return {
      version: 1,
      kind: 'helper',
      label: `${sourceLabel} helper`,
      preview: firstPreview,
      triggerMessageIndices: [],
      newMessageStartIndex: 0,
      newMessageCount: messages.length,
      earlierMessageCount: 0,
      derivation: 'helper',
      noMessageNote: `No user chat prompt triggered this request (${sourceLabel} helper call).`,
    }
  }

  // 2. Chat exchanges: determine exact newMessageStartIndex without relying on timestamps.
  const prev = input.previousMessages ?? null
  const lastAssistantIdx = findLastAssistantIndex(messages)
  const firstNonSummaryIdx = findFirstNonSummaryIndex(messages)
  const startsWithCompaction = messages[0]?.role === 'compactionSummary'

  let prefixMatchesPrev = false
  if (prev && prev.length > 0 && prev.length <= messages.length) {
    prefixMatchesPrev = true
    for (let i = 0; i < prev.length; i++) {
      if (messageSignature(prev[i]) !== messageSignature(messages[i])) {
        prefixMatchesPrev = false
        break
      }
    }
  }

  let newMessageStartIndex: number
  let derivation: BotAiExchangeTrigger['derivation']
  let afterCompaction = startsWithCompaction

  if (prefixMatchesPrev && prev) {
    derivation = 'previous_exchange'
    const prefixLen = prev.length
    if (prefixLen === messages.length) {
      // Exact resend / retry of same message list after an earlier failure: keep trailing input marked new.
      newMessageStartIndex = Math.max(lastAssistantIdx + 1, firstNonSummaryIdx)
    } else if (lastAssistantIdx >= prefixLen) {
      // Normal next turn or tool continuation (or capture gap): skip prior assistant response(s).
      newMessageStartIndex = lastAssistantIdx + 1
    } else {
      // No assistant message was appended since the previous exchange (e.g. queued follow-up after failed request).
      newMessageStartIndex = Math.max(prefixLen, firstNonSummaryIdx)
    }
  } else {
    derivation = 'role_boundary'
    newMessageStartIndex = Math.max(lastAssistantIdx + 1, firstNonSummaryIdx)
    if (prev && prev.length > 0 && startsWithCompaction) {
      afterCompaction = true
    }
  }

  newMessageStartIndex = Math.max(0, Math.min(messages.length, newMessageStartIndex))
  const earlierMessageCount = newMessageStartIndex
  const newMessages = messages.slice(newMessageStartIndex)
  const newMessageCount = newMessages.length
  const isNewSession =
    earlierMessageCount === 0 && !startsWithCompaction && (!prev || prev.length === 0) && newMessageCount > 0

  const deltaToolResults = newMessages.filter((m) => m.role === 'toolResult' || m.role === 'tool')
  const deltaUsers = newMessages.filter((m) => m.role === 'user')

  const toolResultsMeta: BotAiExchangeTriggerToolResult[] = deltaToolResults.map((m) => ({
    messageIndex: m.index,
    toolName: m.toolName || 'tool',
    ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
    ...(m.isError ? { isError: true } : {}),
  }))

  // Case A: Tool continuation only (one or more toolResult messages added)
  if (deltaToolResults.length > 0 && deltaUsers.length === 0) {
    return {
      version: 1,
      kind: 'tool_result',
      label:
        deltaToolResults.length === 1
          ? 'Tool continuation'
          : `Tool continuation (${deltaToolResults.length} results)`,
      preview: formatToolResultsPreview(toolResultsMeta),
      triggerMessageIndices: deltaToolResults.map((m) => m.index),
      newMessageStartIndex,
      newMessageCount,
      earlierMessageCount,
      toolResults: toolResultsMeta,
      ...(afterCompaction ? { afterCompaction: true } : {}),
      ...(isNewSession ? { isNewSession: true } : {}),
      derivation,
    }
  }

  // Case B: User / Bot / System-origin prompt (optionally steered alongside tool results)
  if (deltaUsers.length > 0) {
    const steered = deltaToolResults.length > 0
    const primaryUser = deltaUsers[deltaUsers.length - 1]
    const originInfo = classifyOriginFromMessageAndMeta(primaryUser, input.activeOrigin)

    const wrappers: BotAiExchangeTriggerWrapperKind[] = []
    if (primaryUser.promptAdditions) {
      for (const add of primaryUser.promptAdditions) {
        if (add.kind !== 'user_text' && !wrappers.includes(add.kind)) {
          wrappers.push(add.kind)
        }
      }
    }

    const userTextPart = primaryUser.promptAdditions?.find((a) => a.kind === 'user_text')
    const rawUserText = userTextPart
      ? userTextPart.text
      : primaryUser.promptAdditions && primaryUser.promptAdditions.length > 0
        ? ''
        : primaryUser.rawText
    const userTextPreview =
      originInfo.routineInstructionsPreview ??
      (rawUserText.trim() ? compactSingleLinePreview(rawUserText) : undefined)

    const hasImageOnly =
      !userTextPreview && primaryUser.blocks.some((b) => b.kind === 'image_elided')
    const fallbackPreview = hasImageOnly
      ? 'Image attachment prompt'
      : wrappers.includes('quote')
        ? 'Quoted message reply'
        : wrappers.includes('attachments_manifest') || wrappers.includes('inline_file')
          ? 'Attachment prompt'
          : compactSingleLinePreview(primaryUser.rawText) || 'Empty prompt'

    let preview = userTextPreview || fallbackPreview
    if (originInfo.kind === 'system' && originInfo.originKind === 'routine' && originInfo.originLabel) {
      preview = userTextPreview
        ? compactSingleLinePreview(`${originInfo.originLabel} — ${userTextPreview}`)
        : originInfo.originLabel
    }

    let label: string
    if (steered) {
      const toolSuffix = deltaToolResults.length === 1 ? 'tool result' : `${deltaToolResults.length} tool results`
      if (originInfo.kind === 'bot') {
        label = `Steered bot message + ${toolSuffix}`
      } else if (originInfo.kind === 'system') {
        label = `Steered ${formatSystemTriggerLabel(originInfo.originKind).toLowerCase()} + ${toolSuffix}`
      } else {
        label = `Steered user prompt + ${toolSuffix}`
      }
    } else if (originInfo.kind === 'bot') {
      label = 'Bot message'
    } else if (originInfo.kind === 'system') {
      label = formatSystemTriggerLabel(originInfo.originKind)
    } else {
      label = deltaUsers.length > 1 ? `User prompts (${deltaUsers.length})` : 'User prompt'
    }

    const triggerMessageIndices = steered
      ? [...deltaToolResults.map((m) => m.index), ...deltaUsers.map((m) => m.index)].sort((a, b) => a - b)
      : deltaUsers.map((m) => m.index)

    return {
      version: 1,
      kind: originInfo.kind,
      label,
      ...(originInfo.originKind ? { originKind: originInfo.originKind } : {}),
      ...(originInfo.originLabel ? { originLabel: originInfo.originLabel } : {}),
      preview,
      ...(userTextPreview ? { userTextPreview } : {}),
      ...(wrappers.length > 0 ? { wrappers } : {}),
      triggerMessageIndices,
      newMessageStartIndex,
      newMessageCount,
      earlierMessageCount,
      ...(toolResultsMeta.length > 0 ? { toolResults: toolResultsMeta } : {}),
      ...(steered ? { steered: true } : {}),
      ...(afterCompaction ? { afterCompaction: true } : {}),
      ...(isNewSession ? { isNewSession: true } : {}),
      derivation,
    }
  }

  // Case C: Non-empty delta with custom/other message roles, or empty context
  if (newMessages.length > 0) {
    const first = newMessages[0]
    return {
      version: 1,
      kind: 'helper',
      label: `Context update (${first.role})`,
      preview: compactSingleLinePreview(first.rawText) || `Added ${newMessages.length} ${first.role} message(s).`,
      triggerMessageIndices: newMessages.map((m) => m.index),
      newMessageStartIndex,
      newMessageCount,
      earlierMessageCount,
      ...(afterCompaction ? { afterCompaction: true } : {}),
      ...(isNewSession ? { isNewSession: true } : {}),
      derivation,
    }
  }

  return {
    version: 1,
    kind: 'helper',
    label: 'Context replay',
    preview: 'No new input messages detected beyond earlier context.',
    triggerMessageIndices: [],
    newMessageStartIndex: messages.length,
    newMessageCount: 0,
    earlierMessageCount: messages.length,
    ...(afterCompaction ? { afterCompaction: true } : {}),
    derivation,
    noMessageNote: 'No newly added input message was found in the captured request context.',
  }
}

/** Validate and parse a stored `trigger_json` value into `BotAiExchangeTrigger | null`. */
export function parseStoredExchangeTrigger(raw: unknown): BotAiExchangeTrigger | null {
  let obj: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    try {
      obj = JSON.parse(trimmed)
    } catch {
      return null
    }
  }
  if (!isRecord(obj)) return null
  if (obj.version !== 1) return null
  if (typeof obj.kind !== 'string' || !VALID_TRIGGER_KINDS.has(obj.kind as BotAiExchangeTriggerKind)) return null
  if (typeof obj.label !== 'string' || !obj.label.trim()) return null
  if (typeof obj.preview !== 'string') return null
  if (
    obj.derivation !== 'previous_exchange' &&
    obj.derivation !== 'role_boundary' &&
    obj.derivation !== 'helper'
  ) {
    return null
  }
  const toNonNegInt = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null

  const newMessageStartIndex = toNonNegInt(obj.newMessageStartIndex)
  const newMessageCount = toNonNegInt(obj.newMessageCount)
  const earlierMessageCount = toNonNegInt(obj.earlierMessageCount)
  if (newMessageStartIndex === null || newMessageCount === null || earlierMessageCount === null) return null

  const triggerMessageIndices = Array.isArray(obj.triggerMessageIndices)
    ? obj.triggerMessageIndices
        .map(toNonNegInt)
        .filter((n): n is number => n !== null)
    : []

  const wrappers = Array.isArray(obj.wrappers)
    ? obj.wrappers.filter(
        (w): w is BotAiExchangeTriggerWrapperKind =>
          typeof w === 'string' && VALID_WRAPPER_KINDS.has(w as BotAiExchangeTriggerWrapperKind),
      )
    : undefined

  let toolResults: BotAiExchangeTriggerToolResult[] | undefined
  if (Array.isArray(obj.toolResults)) {
    const parsedResults: BotAiExchangeTriggerToolResult[] = []
    for (const item of obj.toolResults) {
      if (!isRecord(item)) continue
      const messageIndex = toNonNegInt(item.messageIndex)
      const toolName = typeof item.toolName === 'string' && item.toolName.trim() ? item.toolName.trim() : null
      if (messageIndex === null || !toolName) continue
      parsedResults.push({
        messageIndex,
        toolName,
        ...(typeof item.toolCallId === 'string' && item.toolCallId.trim() ? { toolCallId: item.toolCallId.trim() } : {}),
        ...(item.isError === true ? { isError: true } : {}),
      })
    }
    if (parsedResults.length > 0) toolResults = parsedResults
  }

  const rawOriginKind =
    typeof obj.originKind === 'string' && obj.originKind.trim() ? obj.originKind.trim() : undefined
  const normalizedOriginKind = rawOriginKind === 'channel-settle' ? 'team-settle' : rawOriginKind

  return {
    version: 1,
    kind: obj.kind as BotAiExchangeTriggerKind,
    label: obj.label.trim(),
    ...(normalizedOriginKind ? { originKind: normalizedOriginKind } : {}),
    ...(typeof obj.originLabel === 'string' && obj.originLabel.trim() ? { originLabel: obj.originLabel.trim() } : {}),
    preview: obj.preview,
    ...(typeof obj.userTextPreview === 'string' && obj.userTextPreview.trim() ? { userTextPreview: obj.userTextPreview } : {}),
    ...(wrappers && wrappers.length > 0 ? { wrappers } : {}),
    triggerMessageIndices,
    newMessageStartIndex,
    newMessageCount,
    earlierMessageCount,
    ...(toolResults ? { toolResults } : {}),
    ...(obj.steered === true ? { steered: true } : {}),
    ...(obj.afterCompaction === true ? { afterCompaction: true } : {}),
    ...(obj.isNewSession === true ? { isNewSession: true } : {}),
    derivation: obj.derivation,
    ...(typeof obj.noMessageNote === 'string' && obj.noMessageNote.trim() ? { noMessageNote: obj.noMessageNote } : {}),
  }
}

/**
 * Resolve trigger & delta metadata for an exchange detail: returns the
 * persisted `detail.trigger` (clamped safely to `messages.length`) when
 * available, or falls back deterministically for legacy pre-v21 exchanges.
 */
export function resolveBotAiExchangeTrigger(
  detail: Pick<BotAiExchangeDetail, 'source' | 'trigger'>,
  messages: readonly InspectorMessage[],
): BotAiExchangeTrigger {
  const stored = detail.trigger ? parseStoredExchangeTrigger(detail.trigger) : null
  if (stored) {
    const maxLen = messages.length
    const clampedStart = Math.max(0, Math.min(maxLen, stored.newMessageStartIndex))
    const clampedIndices = stored.triggerMessageIndices.filter((idx) => idx >= 0 && idx < maxLen)
    const clampedTools = stored.toolResults?.filter((t) => t.messageIndex >= 0 && t.messageIndex < maxLen)
    return {
      ...stored,
      triggerMessageIndices: clampedIndices,
      newMessageStartIndex: clampedStart,
      earlierMessageCount: clampedStart,
      newMessageCount: Math.max(0, maxLen - clampedStart),
      ...(clampedTools && clampedTools.length > 0 ? { toolResults: clampedTools } : {}),
    }
  }
  return deriveBotAiExchangeTrigger({
    source: detail.source,
    messages,
  })
}

/**
 * Parse a `BotAiExchangeDetail` into structured Request/Response sections with
 * per-section, per-message, and per-tool character and estimated-token counts.
 */
export function parseExchangeForInspector(detail: BotAiExchangeDetail): ParsedBotAiExchange {
  let requestSource: ParsedBotAiExchange['requestSource'] = 'empty'
  let parsedReq: {
    systemSections: InspectorSystemSection[]
    tools: InspectorToolDeclaration[]
    messages: InspectorMessage[]
  } = { systemSections: [], tools: [], messages: [] }

  if (isRecord(detail.canonicalContext)) {
    requestSource = 'canonical'
    parsedReq = parseCanonicalMessages(detail.canonicalContext)
    // If canonical context lacked tool declarations (e.g. legacy/partial snapshot) but provider payload has them, surface them.
    if (parsedReq.tools.length === 0 && isRecord(detail.providerPayload) && Array.isArray(detail.providerPayload.tools)) {
      for (const rawTool of detail.providerPayload.tools) {
        const normalized = normalizeToolDecl(rawTool)
        if (normalized) parsedReq.tools.push(normalized)
      }
    }
  } else if (isRecord(detail.providerPayload)) {
    requestSource = 'provider'
    parsedReq = parseProviderPayloadFallback(detail.providerPayload)
  }

  const systemTotalChars = parsedReq.systemSections.reduce((sum, sec) => sum + sec.chars, 0)
  const toolsTotalChars = parsedReq.tools.reduce((sum, tool) => sum + tool.totalChars, 0)
  const messagesTotalChars = parsedReq.messages.reduce((sum, msg) => sum + msg.totalChars, 0)
  const transcriptToolResults = parsedReq.messages.filter(
    (msg) => msg.role === 'toolResult' || msg.role === 'tool',
  )
  const trigger = resolveBotAiExchangeTrigger(detail, parsedReq.messages)

  return {
    requestSource,
    systemSections: parsedReq.systemSections,
    systemTotalChars,
    systemEstTokens: estimateExchangeTokens(systemTotalChars),
    tools: parsedReq.tools,
    toolsTotalChars,
    toolsEstTokens: estimateExchangeTokens(toolsTotalChars),
    messages: parsedReq.messages,
    messagesTotalChars,
    messagesEstTokens: estimateExchangeTokens(messagesTotalChars),
    transcriptToolResults,
    trigger,
    response: parseResponseObject(detail.response, detail.error),
  }
}

/** Build the complete untruncated downloadable JSON document for an exchange. */
export function buildExchangeDownloadJson(detail: BotAiExchangeDetail): string {
  return safeFormatJson(
    {
      id: detail.id,
      botId: detail.botId,
      botName: detail.botName,
      sessionId: detail.sessionId,
      source: detail.source,
      provider: detail.provider,
      model: detail.model,
      api: detail.api,
      reasoningLevel: detail.reasoningLevel,
      status: detail.status,
      createdAt: detail.createdAt,
      completedAt: detail.completedAt,
      durationMs: detail.durationMs,
      httpStatuses: detail.httpStatuses,
      httpHeaders: detail.httpHeaders ?? null,
      error: detail.error,
      trigger: detail.trigger ?? null,
      counts: {
        messages: detail.messageCount,
        tools: detail.toolCount,
        requestChars: detail.requestChars,
        responseChars: detail.responseChars,
        requestEstTokens: detail.requestEstTokens,
        responseEstTokens: detail.responseEstTokens,
      },
      providerPayload: detail.providerPayload,
      canonicalContext: detail.canonicalContext,
      response: detail.response,
    },
    2,
  )
}

/** Deterministic filename for downloading an exchange's JSON snapshot. */
export function exchangeDownloadFilename(detail: Pick<BotAiExchangeSummary, 'botId' | 'source' | 'id' | 'createdAt'>): string {
  const stamp = new Date(detail.createdAt).toISOString().replace(/[:.]/g, '-')
  const safeBot = detail.botId.replace(/[^a-zA-Z0-9_-]/g, '_')
  const safeSource = String(detail.source || 'chat').replace(/[^a-zA-Z0-9_-]/g, '_')
  const safeId = detail.id.slice(0, 12).replace(/[^a-zA-Z0-9_-]/g, '_')
  return `bot-ai-exchange-${safeBot}-${safeSource}-${stamp}-${safeId}.json`
}

/** Compute diagnostic counts (`messageCount`, `toolCount`, request/response chars & est. tokens) for storage. */
export function computeExchangeMetrics(input: {
  canonicalContext: unknown | null
  providerPayload: unknown | null
  response: unknown | null
}): {
  messageCount: number
  toolCount: number
  requestChars: number
  responseChars: number
  requestEstTokens: number
  responseEstTokens: number
} {
  const dummyDetail: BotAiExchangeDetail = {
    id: '',
    botId: '',
    botName: '',
    sessionId: null,
    source: 'chat',
    provider: null,
    model: null,
    api: null,
    reasoningLevel: null,
    status: 'ok',
    createdAt: 0,
    completedAt: 0,
    durationMs: 0,
    httpStatuses: [],
    error: null,
    messageCount: 0,
    toolCount: 0,
    requestChars: 0,
    responseChars: 0,
    requestEstTokens: 0,
    responseEstTokens: 0,
    canonicalContext: input.canonicalContext,
    providerPayload: input.providerPayload,
    response: input.response,
  }
  const parsed = parseExchangeForInspector(dummyDetail)
  const requestChars = parsed.systemTotalChars + parsed.toolsTotalChars + parsed.messagesTotalChars
  const responseChars = parsed.response.totalChars
  return {
    messageCount: parsed.messages.length,
    toolCount: parsed.tools.length,
    requestChars,
    responseChars,
    requestEstTokens: estimateExchangeTokens(requestChars),
    responseEstTokens: estimateExchangeTokens(responseChars),
  }
}
