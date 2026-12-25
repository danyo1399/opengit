/**
 * Shared types, sizing/formatting helpers, and structured request/response
 * parsing for Bot AI exchange capture and the activity-log inspector.
 *
 * Pure and runtime-agnostic (used in both main process and renderer).
 */
import type { ActivityEntry } from './activity'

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

/** Complete persisted exchange fetched lazily by id when the inspector opens. */
export interface BotAiExchangeDetail extends BotAiExchangeSummary {
  /** Exact provider-specific request payload captured at `before_provider_request` (base64 images elided). */
  providerPayload: unknown | null
  /** Full canonical request context captured via `context_with_system` or helper context (base64 images elided). */
  canonicalContext: unknown | null
  /** Complete final assistant response (text, thinking, tool calls, usage, stop reason, model/id, errors). */
  response: unknown | null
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
  /** Optional logical sub-sections (e.g. `## Profile`, `## Rules` inside `AGENTS.md`). */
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
  kind: 'origin' | 'quote' | 'attachments_manifest' | 'inline_file' | 'git_context' | 'user_text'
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
 * Parse a user message's text into structured prompt additions (attachments manifest,
 * inline file/git-context blocks, origin wrapper, quote wrapper, and plain user text)
 * while preserving every character verbatim.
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

  // 3. Origin wrapper: [Message from bot "...":] or [System message (...):]
  const originMatch = /^(\[(?:Message from bot [^\]]+|System message[^\]]*):\])\s*\n\n?/.exec(remaining)
  if (originMatch) {
    pushPart('origin', 'Origin wrapper', originMatch[1])
    remaining = remaining.slice(originMatch[0].length)
  }

  // 4. Quote wrapper: [Replying to earlier message from ... (id: ...):]\n> ...
  const quoteMatch = /^(\[Replying to earlier message from [^\]]+:\]\n(?:>[^\n]*(?:\n|$))+)\n?/.exec(remaining)
  if (quoteMatch) {
    pushPart('quote', 'Quoted message', quoteMatch[1].trimEnd())
    remaining = remaining.slice(quoteMatch[0].length)
  }

  // 5. Remaining user prompt text
  if (remaining.length > 0) {
    pushPart('user_text', parts.length > 0 ? 'User message' : 'Prompt text', remaining)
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
      error: detail.error,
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
