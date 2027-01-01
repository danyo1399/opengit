/**
 * Read-only trace sanitization, base64 image elision, and exchange record
 * preparation for Bot AI provider exchanges.
 *
 * Guarantees:
 * - Never truncates request/response text, system prompts, tool declarations,
 *   tool arguments, or tool results.
 * - Replaces base64 image bytes with `{ type: 'image_elided', mimeType, bytes, sha256, label? }`.
 * - Never retains raw/non-allowlisted HTTP headers, authorization values, API keys, or cookies.
 * - Redacts error/status strings through `redact()`.
 * - Never throws on circular structures, BigInts, or unexpected values.
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  computeExchangeMetrics,
  deriveBotAiExchangeTrigger,
  parseExchangeMessages,
  type BotAiExchangeAttempt,
  BOT_AI_EXCHANGE_MAX_HTTP_ATTEMPTS,
  type BotAiExchangeElidedImage,
  type BotAiExchangeHttpDiagnostics,
  type BotAiExchangeSource,
  type BotAiExchangeStatus,
  type BotAiExchangeTrigger,
} from '../shared/botAiExchanges'
import type { MessageOrigin } from '../shared/agentChat'
import { redact } from './logFile'
import { sanitizeHttpDiagnostics } from './botAiHeaders'
import { containsAffinityToken, sanitizeNonLazyAffinityError } from './promptCacheAffinity'

const DATA_IMAGE_URI_RE = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n\s]+)$/

export interface PreparedBotAiExchangeInsert {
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
  httpHeadersJson: string | null
  canonicalContextJson: string | null
  providerPayloadJson: string | null
  responseJson: string | null
  error: string | null
  messageCount: number
  toolCount: number
  requestChars: number
  responseChars: number
  requestEstTokens: number
  responseEstTokens: number
  triggerJson: string | null
}

export interface BuildBotAiExchangeInput {
  id?: string
  botId: string
  botName: string
  sessionId?: string | null
  source: BotAiExchangeSource
  provider?: string | null
  model?: string | null
  api?: string | null
  reasoningLevel?: string | null
  status: BotAiExchangeStatus
  createdAt: number
  completedAt: number
  durationMs?: number
  httpStatuses?: readonly BotAiExchangeAttempt[]
  httpHeaders?: BotAiExchangeHttpDiagnostics | null
  canonicalContext?: unknown | null
  providerPayload?: unknown | null
  response?: unknown | null
  error?: string | null
  /** Optional ordered labels for inline images (e.g. attachment filenames). */
  imageLabels?: readonly string[]
  /** Previous chat exchange's canonical context (same bot & session) for exact delta computation. */
  previousCanonicalContext?: unknown | null
  /** Previous chat exchange's provider payload fallback (same bot & session). */
  previousProviderPayload?: unknown | null
  /** Active turn origin snapshotted at request start. */
  activeOrigin?: MessageOrigin | null
  /** Optional pre-computed trigger metadata override. */
  trigger?: BotAiExchangeTrigger | null
}

function makeElidedImage(base64: string, mimeType: string, label?: string): BotAiExchangeElidedImage {
  const cleaned = base64.replace(/\s+/g, '')
  const buffer = Buffer.from(cleaned, 'base64')
  const sha256 = createHash('sha256').update(buffer).digest('hex')
  const normalizedMime = mimeType.trim() || 'image/unknown'
  const cleanLabel = label?.trim()
  return {
    type: 'image_elided',
    mimeType: normalizedMime,
    bytes: buffer.byteLength,
    sha256,
    ...(cleanLabel ? { label: cleanLabel } : {}),
  }
}

/** Extract image attachment filenames from an `<attachments-manifest>` block if present in a message. */
function extractImageLabelsFromManifestText(text: string): string[] {
  if (!text.includes('<attachments-manifest>')) return []
  const labels: string[] = []
  const re = /<attachment\b[^>]*\bname="([^"]+)"[^>]*\bkind="image"[^>]*>|<attachment\b[^>]*\bkind="image"[^>]*\bname="([^"]+)"[^>]*>/g
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const raw = match[1] ?? match[2] ?? ''
    if (raw) {
      labels.push(
        raw
          .replace(/&quot;/g, '"')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&amp;/g, '&'),
      )
    }
  }
  return labels
}

function pickOwnLabel(obj: Record<string, unknown>): string | undefined {
  for (const key of ['label', 'name', 'filename', 'fileName', 'originalName']) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

interface ElisionCursor {
  labels: readonly string[]
  index: number
}

function nextCursorLabel(cursor: ElisionCursor | null): string | undefined {
  if (!cursor || cursor.index >= cursor.labels.length) return undefined
  const label = cursor.labels[cursor.index]
  cursor.index++
  return label
}

/**
 * Recursively clone any value into JSON-safe data while replacing base64 image
 * payloads (Pi canonical, OpenAI Chat/Responses, Anthropic, Gemini, and data URIs)
 * with `{ type: 'image_elided', mimeType, bytes, sha256, label? }`.
 */
export function elideBase64Images(
  value: unknown,
  options: { imageLabels?: readonly string[] } = {},
): unknown {
  const globalCursor: ElisionCursor | null =
    options.imageLabels && options.imageLabels.length > 0
      ? { labels: options.imageLabels, index: 0 }
      : null

  const walk = (
    node: unknown,
    seen: WeakSet<object>,
    localCursor: ElisionCursor | null,
  ): unknown => {
    if (node === null || node === undefined) return node
    if (typeof node === 'string') {
      const dataMatch = DATA_IMAGE_URI_RE.exec(node)
      if (dataMatch) {
        const label = nextCursorLabel(localCursor) ?? nextCursorLabel(globalCursor)
        return makeElidedImage(dataMatch[2], dataMatch[1], label)
      }
      return node
    }
    if (typeof node === 'number' || typeof node === 'boolean') return node
    if (typeof node === 'bigint') return node.toString()
    if (typeof node === 'function' || typeof node === 'symbol') return undefined
    if (node instanceof Date) return node.toISOString()
    if (node instanceof Error) {
      return { name: node.name, message: node.message }
    }
    if (typeof node !== 'object') return String(node)

    if (seen.has(node)) return '[Circular]'
    seen.add(node)

    try {
      if (Array.isArray(node)) {
        // If this array is a message content array containing an <attachments-manifest> text block,
        // derive per-message image attachment labels for sibling image blocks.
        let arrayCursor = localCursor
        if (!arrayCursor) {
          const manifestLabels: string[] = []
          for (const item of node) {
            if (item && typeof item === 'object' && !Array.isArray(item)) {
              const rec = item as Record<string, unknown>
              if (typeof rec.text === 'string') {
                manifestLabels.push(...extractImageLabelsFromManifestText(rec.text))
              }
            }
          }
          if (manifestLabels.length > 0) {
            arrayCursor = { labels: manifestLabels, index: 0 }
          }
        }
        return node.map((item) => walk(item, seen, arrayCursor))
      }

      const obj = node as Record<string, unknown>

      // Already elided
      if (
        obj.type === 'image_elided' &&
        typeof obj.mimeType === 'string' &&
        typeof obj.bytes === 'number' &&
        typeof obj.sha256 === 'string'
      ) {
        return {
          type: 'image_elided',
          mimeType: obj.mimeType,
          bytes: obj.bytes,
          sha256: obj.sha256,
          ...(typeof obj.label === 'string' && obj.label.trim() ? { label: obj.label.trim() } : {}),
        }
      }

      // 1. Pi canonical image block: { type: 'image', data: '<base64>', mimeType: 'image/...' }
      if (obj.type === 'image' && typeof obj.data === 'string' && typeof obj.mimeType === 'string') {
        const label = pickOwnLabel(obj) ?? nextCursorLabel(localCursor) ?? nextCursorLabel(globalCursor)
        return makeElidedImage(obj.data, obj.mimeType, label)
      }

      // 2. Anthropic image block: { type: 'image', source: { type: 'base64', media_type: 'image/...', data: '<base64>' } }
      if (obj.type === 'image' && obj.source && typeof obj.source === 'object' && !Array.isArray(obj.source)) {
        const source = obj.source as Record<string, unknown>
        if (source.type === 'base64' && typeof source.data === 'string') {
          const mimeType = typeof source.media_type === 'string' ? source.media_type : 'image/unknown'
          const label =
            pickOwnLabel(obj) ??
            pickOwnLabel(source) ??
            nextCursorLabel(localCursor) ??
            nextCursorLabel(globalCursor)
          return makeElidedImage(source.data, mimeType, label)
        }
      }

      // 3. OpenAI Chat Completions image_url block: { type: 'image_url', image_url: { url: 'data:image/...;base64,...' } }
      if (obj.type === 'image_url' && obj.image_url && typeof obj.image_url === 'object' && !Array.isArray(obj.image_url)) {
        const imgUrl = obj.image_url as Record<string, unknown>
        if (typeof imgUrl.url === 'string') {
          const m = DATA_IMAGE_URI_RE.exec(imgUrl.url)
          if (m) {
            const label =
              pickOwnLabel(obj) ??
              pickOwnLabel(imgUrl) ??
              nextCursorLabel(localCursor) ??
              nextCursorLabel(globalCursor)
            return makeElidedImage(m[2], m[1], label)
          }
        }
      }

      // 4. OpenAI Responses input_image block: { type: 'input_image', image_url: 'data:image/...;base64,...' | { url } }
      if (obj.type === 'input_image') {
        const urlStr =
          typeof obj.image_url === 'string'
            ? obj.image_url
            : obj.image_url && typeof obj.image_url === 'object' && !Array.isArray(obj.image_url) && typeof (obj.image_url as Record<string, unknown>).url === 'string'
              ? ((obj.image_url as Record<string, unknown>).url as string)
              : null
        if (urlStr) {
          const m = DATA_IMAGE_URI_RE.exec(urlStr)
          if (m) {
            const label = pickOwnLabel(obj) ?? nextCursorLabel(localCursor) ?? nextCursorLabel(globalCursor)
            return makeElidedImage(m[2], m[1], label)
          }
        }
      }

      // 5. Gemini inlineData / inline_data block
      if (obj.inlineData && typeof obj.inlineData === 'object' && !Array.isArray(obj.inlineData)) {
        const inline = obj.inlineData as Record<string, unknown>
        if (typeof inline.data === 'string' && typeof inline.mimeType === 'string' && inline.mimeType.startsWith('image/')) {
          const label = pickOwnLabel(obj) ?? nextCursorLabel(localCursor) ?? nextCursorLabel(globalCursor)
          return makeElidedImage(inline.data, inline.mimeType, label)
        }
      }
      if (obj.inline_data && typeof obj.inline_data === 'object' && !Array.isArray(obj.inline_data)) {
        const inline = obj.inline_data as Record<string, unknown>
        if (typeof inline.data === 'string' && typeof inline.mime_type === 'string' && inline.mime_type.startsWith('image/')) {
          const label = pickOwnLabel(obj) ?? nextCursorLabel(localCursor) ?? nextCursorLabel(globalCursor)
          return makeElidedImage(inline.data, inline.mime_type, label)
        }
      }

      const out: Record<string, unknown> = {}
      for (const [key, val] of Object.entries(obj)) {
        const nextVal = walk(val, seen, localCursor)
        if (nextVal !== undefined) out[key] = nextVal
      }
      return out
    } finally {
      seen.delete(node)
    }
  }

  return walk(value, new WeakSet<object>(), null)
}

/** Sanitize HTTP attempts: strictly keep only attempt index, numeric status (or null), timestamp, and redacted non-affinity error. */
export function sanitizeHttpAttempts(attempts?: readonly BotAiExchangeAttempt[]): BotAiExchangeAttempt[] {
  if (!attempts || attempts.length === 0) return []
  return attempts.slice(0, BOT_AI_EXCHANGE_MAX_HTTP_ATTEMPTS).map((item, idx) => {
    const record = item && typeof item === 'object' ? item : ({} as BotAiExchangeAttempt)
    const status = typeof record.status === 'number' && Number.isFinite(record.status) ? Math.floor(record.status) : null
    const at = typeof record.at === 'number' && Number.isFinite(record.at) ? Math.floor(record.at) : Date.now()
    const rawError = typeof record.error === 'string' && record.error.trim() ? redact(record.error.trim()) : undefined
    // Never retain affinity field/header rejection text in summary-visible httpStatuses[].error.
    const error = rawError && !containsAffinityToken(rawError) ? rawError : undefined
    return {
      attempt: typeof record.attempt === 'number' && record.attempt > 0 ? Math.floor(record.attempt) : idx + 1,
      status,
      at,
      ...(error ? { error } : {}),
    }
  })
}

function safeJsonStringify(value: unknown): string | null {
  if (value === null || value === undefined) return null
  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

/**
 * Prepare a sanitized, image-elided, metrics-computed exchange record ready for
 * SQLite insertion into `bot_ai_exchanges`.
 */
export function prepareBotAiExchangeInsert(input: BuildBotAiExchangeInput): PreparedBotAiExchangeInsert {
  const elidedCanonical =
    input.canonicalContext !== null && input.canonicalContext !== undefined
      ? elideBase64Images(input.canonicalContext, { imageLabels: input.imageLabels })
      : null
  const elidedProviderPayload =
    input.providerPayload !== null && input.providerPayload !== undefined
      ? elideBase64Images(input.providerPayload, { imageLabels: input.imageLabels })
      : null
  const elidedResponse =
    input.response !== null && input.response !== undefined
      ? elideBase64Images(input.response, { imageLabels: input.imageLabels })
      : null

  // Redact errorMessage on response object if present without altering normal text/tool content.
  if (elidedResponse && typeof elidedResponse === 'object' && !Array.isArray(elidedResponse)) {
    const respRec = elidedResponse as Record<string, unknown>
    if (typeof respRec.errorMessage === 'string' && respRec.errorMessage.trim()) {
      respRec.errorMessage = redact(respRec.errorMessage)
    }
  }

  const metrics = computeExchangeMetrics({
    canonicalContext: elidedCanonical,
    providerPayload: elidedProviderPayload,
    response: elidedResponse,
  })

  const createdAt = Math.floor(input.createdAt)
  const completedAt = Math.max(createdAt, Math.floor(input.completedAt))
  const durationMs =
    typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
      ? Math.max(0, Math.round(input.durationMs))
      : Math.max(0, completedAt - createdAt)

  const redactedError =
    typeof input.error === 'string' && input.error.trim()
      ? sanitizeNonLazyAffinityError(redact(input.error.trim()))
      : null

  let triggerJson: string | null = null
  try {
    if (input.trigger !== undefined) {
      triggerJson = input.trigger ? safeJsonStringify(input.trigger) : null
    } else {
      const currentMessages = parseExchangeMessages({
        canonicalContext: elidedCanonical,
        providerPayload: elidedProviderPayload,
      })
      const previousMessages =
        input.previousCanonicalContext !== undefined || input.previousProviderPayload !== undefined
          ? parseExchangeMessages({
              canonicalContext: input.previousCanonicalContext ?? null,
              providerPayload: input.previousProviderPayload ?? null,
            })
          : null
      const derived = deriveBotAiExchangeTrigger({
        source: input.source || 'chat',
        messages: currentMessages,
        previousMessages,
        activeOrigin: input.activeOrigin ?? null,
        imageLabels: input.imageLabels,
      })
      triggerJson = safeJsonStringify(derived)
    }
  } catch {
    triggerJson = null
  }

  return {
    id: input.id?.trim() || randomUUID(),
    botId: input.botId,
    botName: input.botName.trim() || input.botId,
    sessionId: input.sessionId?.trim() || null,
    source: input.source || 'chat',
    provider: input.provider?.trim() || null,
    model: input.model?.trim() || null,
    api: input.api?.trim() || null,
    reasoningLevel: input.reasoningLevel?.trim() || null,
    status: input.status,
    createdAt,
    completedAt,
    durationMs,
    httpStatuses: sanitizeHttpAttempts(input.httpStatuses),
    httpHeadersJson: safeJsonStringify(sanitizeHttpDiagnostics(input.httpHeaders)),
    canonicalContextJson: safeJsonStringify(elidedCanonical),
    providerPayloadJson: safeJsonStringify(elidedProviderPayload),
    responseJson: safeJsonStringify(elidedResponse),
    error: redactedError,
    messageCount: metrics.messageCount,
    toolCount: metrics.toolCount,
    requestChars: metrics.requestChars,
    responseChars: metrics.responseChars,
    requestEstTokens: metrics.requestEstTokens,
    responseEstTokens: metrics.responseEstTokens,
    triggerJson,
  }
}
