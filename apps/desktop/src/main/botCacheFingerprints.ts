/**
 * Capture-time content-free SHA-256 request fingerprinting for input-cache
 * observability and deterministic cache-miss diagnosis.
 *
 * Guarantees:
 * - Zero prompt text, tool schemas, or message bodies are returned or stored;
 *   only 64-char SHA-256 hex digests and boolean structural markers.
 * - Strictly best-effort: never throws on malformed or circular payloads.
 * - Extracts primarily from exact provider-facing wire payloads (`providerPayload`
 *   from `before_provider_request`), preserving tool declaration order, schemas,
 *   Anthropic `cache_control` breakpoints, OpenAI Responses `instructions`, and
 *   Gemini `systemInstruction`, falling back to `canonicalContext` when unavailable.
 * - Produces dual conversation hashes (`conversationPrefixHash` for earlier
 *   messages before the new trigger and `conversationPostResponseHash` for
 *   `[...requestMessages, normalizedAssistantResponse]`) so normal turn-to-turn
 *   appends satisfy `N.conversationPrefixHash === (N-1).conversationPostResponseHash`
 *   across all provider wire formats without false-positive prefix changes.
 */
import { createHash } from 'node:crypto'
import { EMPTY_CONVERSATION_PREFIX_HASH } from '../shared/botCacheMetrics'

export interface ExchangeCacheFingerprints {
  systemPromptHash: string | null
  toolsHash: string | null
  conversationPrefixHash: string | null
  conversationPostResponseHash: string | null
  /** True when the request messages start with a compaction/branch summary entry. */
  hasLeadingCompactionSummary: boolean
  /** Count of earlier messages before the new trigger (0 when empty prefix). */
  prefixMessageCount: number
  /** Count of request conversation messages (excluding system/developer). */
  requestMessageCount: number
}

const DATA_IMAGE_URI_RE = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n\s]+)$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

function hashImageBase64(mimeType: string, base64: string): { kind: 'image'; mimeType: string; bytes: number; sha256: string } {
  const cleaned = base64.replace(/\s+/g, '')
  const buf = Buffer.from(cleaned, 'base64')
  return {
    kind: 'image',
    mimeType: mimeType.trim() || 'image/unknown',
    bytes: buf.byteLength,
    sha256: createHash('sha256').update(buf).digest('hex'),
  }
}

/**
 * Deterministic JSON serialization that sorts object keys stably while strictly
 * preserving array order (never sorting away tool declaration or message order).
 */
function stableStringify(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') {
    return Number.isFinite(value as number) || typeof value === 'boolean' ? JSON.stringify(value) : 'null'
  }
  if (typeof value === 'bigint') return JSON.stringify(value.toString())
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value !== 'object') return 'null'
  if (seen.has(value)) return '"[Circular]"'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableStringify(item, seen)).join(',')}]`
    }
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj).sort()
    const parts: string[] = []
    for (const k of keys) {
      const v = obj[k]
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue
      parts.push(`${JSON.stringify(k)}:${stableStringify(v, seen)}`)
    }
    return `{${parts.join(',')}}`
  } finally {
    seen.delete(value)
  }
}

function parseJsonArgsCanonical(raw: unknown): unknown {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return {}
    try {
      return JSON.parse(trimmed)
    } catch {
      return trimmed
    }
  }
  if (raw === null || raw === undefined) return {}
  return raw
}

// ============================================================================
// System Prompt & Tools Extraction (Wire-first, exact order/breakpoints)
// ============================================================================

function extractSystemPromptRepresentation(
  providerPayload: unknown,
  canonicalContext: unknown,
): { present: boolean; value: unknown } {
  if (isRecord(providerPayload)) {
    // 1. Anthropic Messages: top-level `system` (string or block array with `cache_control`)
    if (providerPayload.system !== undefined && providerPayload.system !== null) {
      return { present: true, value: { wire: 'anthropic_system', system: providerPayload.system } }
    }
    // 2. Gemini: `systemInstruction` or `system_instruction`
    if (providerPayload.systemInstruction !== undefined && providerPayload.systemInstruction !== null) {
      return { present: true, value: { wire: 'gemini_system', systemInstruction: providerPayload.systemInstruction } }
    }
    if (providerPayload.system_instruction !== undefined && providerPayload.system_instruction !== null) {
      return { present: true, value: { wire: 'gemini_system', systemInstruction: providerPayload.system_instruction } }
    }
    // 3. OpenAI Responses: `instructions` + any system/developer items in `input`
    if (typeof providerPayload.instructions === 'string' || Array.isArray(providerPayload.input)) {
      const sysItems: unknown[] = []
      if (Array.isArray(providerPayload.input)) {
        for (const item of providerPayload.input) {
          if (isRecord(item) && (item.role === 'system' || item.role === 'developer')) {
            sysItems.push(item)
          }
        }
      }
      if (providerPayload.instructions !== undefined || sysItems.length > 0) {
        return {
          present: true,
          value: {
            wire: 'openai_responses_system',
            instructions: providerPayload.instructions ?? null,
            items: sysItems,
          },
        }
      }
    }
    // 4. OpenAI Chat Completions: system/developer messages inside `messages`
    if (Array.isArray(providerPayload.messages)) {
      const sysMsgs = providerPayload.messages.filter(
        (m) => isRecord(m) && (m.role === 'system' || m.role === 'developer'),
      )
      if (sysMsgs.length > 0) {
        return { present: true, value: { wire: 'openai_chat_system', messages: sysMsgs } }
      }
      // Wire payload explicitly sent messages without any system message
      return { present: true, value: { wire: 'empty_system' } }
    }
  }

  // Fallback to canonicalContext
  if (isRecord(canonicalContext)) {
    const parts: unknown[] = []
    if (typeof canonicalContext.systemPrompt === 'string' && canonicalContext.systemPrompt.length > 0) {
      parts.push({ top: canonicalContext.systemPrompt })
    }
    if (Array.isArray(canonicalContext.messages)) {
      const replayedSections = new Map<string, string>()
      const rawSysTexts: unknown[] = []
      for (const m of canonicalContext.messages) {
        if (!isRecord(m)) continue
        if (m.role !== 'system' && m.role !== 'developer') continue
        if (m.content !== undefined && m.content !== null) {
          rawSysTexts.push({ role: m.role, content: m.content })
        }
        if (isRecord(m.sections)) {
          for (const [key, val] of Object.entries(m.sections)) {
            if (val === null) replayedSections.delete(key)
            else if (typeof val === 'string') replayedSections.set(key, val)
          }
        }
      }
      if (replayedSections.size > 0) {
        parts.push({ sections: [...replayedSections.entries()] })
      } else if (rawSysTexts.length > 0) {
        parts.push({ messages: rawSysTexts })
      }
    }
    if (parts.length > 0) {
      return { present: true, value: { canonical: parts } }
    }
    return { present: true, value: { canonical: 'empty_system' } }
  }

  return { present: false, value: null }
}

function extractToolsRepresentation(
  providerPayload: unknown,
  canonicalContext: unknown,
): { present: boolean; value: unknown } {
  if (isRecord(providerPayload)) {
    if (Array.isArray(providerPayload.tools)) {
      // Preserve exact array order, parameter schemas, descriptions, and cache_control breakpoints!
      return { present: true, value: { wire: 'tools', tools: providerPayload.tools } }
    }
    // Wire payload exists with no tools field (explicitly empty tool set)
    if (
      Array.isArray(providerPayload.messages) ||
      Array.isArray(providerPayload.input) ||
      Array.isArray(providerPayload.contents)
    ) {
      return { present: true, value: { wire: 'tools', tools: [] } }
    }
  }

  if (isRecord(canonicalContext)) {
    if (Array.isArray(canonicalContext.tools)) {
      return { present: true, value: { canonical: 'tools', tools: canonicalContext.tools } }
    }
    if (Array.isArray(canonicalContext.messages)) {
      // Replay toolsAdded/toolsRemoved in exact declaration order
      const orderedTools: Array<{ name: string; raw: unknown }> = []
      const indexByName = new Map<string, number>()
      for (const m of canonicalContext.messages) {
        if (!isRecord(m) || (m.role !== 'system' && m.role !== 'developer')) continue
        if (Array.isArray(m.toolsAdded)) {
          for (const rawTool of m.toolsAdded) {
            if (!isRecord(rawTool)) continue
            const fn = isRecord(rawTool.function) ? rawTool.function : rawTool
            const name = typeof fn.name === 'string' ? fn.name.trim() : ''
            if (!name) continue
            const existingIdx = indexByName.get(name)
            if (existingIdx !== undefined) {
              orderedTools[existingIdx] = { name, raw: rawTool }
            } else {
              indexByName.set(name, orderedTools.length)
              orderedTools.push({ name, raw: rawTool })
            }
          }
        }
        if (Array.isArray(m.toolsRemoved)) {
          const removedSet = new Set<string>()
          for (const rem of m.toolsRemoved) {
            const name =
              typeof rem === 'string'
                ? rem.trim()
                : isRecord(rem) && typeof rem.name === 'string'
                  ? rem.name.trim()
                  : ''
            if (name) removedSet.add(name)
          }
          if (removedSet.size > 0) {
            const kept = orderedTools.filter((item) => !removedSet.has(item.name))
            orderedTools.length = 0
            indexByName.clear()
            for (const item of kept) {
              indexByName.set(item.name, orderedTools.length)
              orderedTools.push(item)
            }
          }
        }
      }
      return {
        present: true,
        value: { canonical: 'tools', tools: orderedTools.map((t) => t.raw) },
      }
    }
  }

  return { present: false, value: null }
}

// ============================================================================
// Canonical Conversation Message Normalization (Dual-Hash Continuity)
// ============================================================================

type CanonicalBlock =
  | { kind: 'text'; text: string }
  | { kind: 'tool_call'; name: string; args: unknown }
  | { kind: 'tool_result'; toolCallId: string; isError: boolean; blocks: CanonicalBlock[] }
  | { kind: 'image'; mimeType: string; bytes: number; sha256: string }
  | { kind: 'image_url'; url: string }

interface CanonicalConversationMessage {
  role: string
  blocks: CanonicalBlock[]
}

function normalizeContentPart(part: unknown, isAssistant: boolean): CanonicalBlock[] {
  if (typeof part === 'string') {
    if (!part) return []
    const dataUri = DATA_IMAGE_URI_RE.exec(part)
    if (dataUri) return [hashImageBase64(dataUri[1], dataUri[2])]
    return [{ kind: 'text', text: part }]
  }
  if (!isRecord(part)) return []

  // Already elided image block
  if (
    part.type === 'image_elided' &&
    typeof part.mimeType === 'string' &&
    typeof part.bytes === 'number' &&
    typeof part.sha256 === 'string'
  ) {
    return [{ kind: 'image', mimeType: part.mimeType, bytes: part.bytes, sha256: part.sha256 }]
  }

  // Pi canonical image
  if (part.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string') {
    return [hashImageBase64(part.mimeType, part.data)]
  }

  // Anthropic image block
  if (part.type === 'image' && isRecord(part.source)) {
    if (part.source.type === 'image_elided' && typeof part.source.sha256 === 'string') {
      return [
        {
          kind: 'image',
          mimeType: String(part.source.mimeType ?? 'image/unknown'),
          bytes: Number(part.source.bytes ?? 0),
          sha256: part.source.sha256,
        },
      ]
    }
    if (part.source.type === 'base64' && typeof part.source.data === 'string') {
      return [hashImageBase64(String(part.source.media_type ?? 'image/unknown'), part.source.data)]
    }
  }

  // OpenAI Chat image_url
  if (part.type === 'image_url' && isRecord(part.image_url)) {
    if (part.image_url.type === 'image_elided' && typeof part.image_url.sha256 === 'string') {
      return [
        {
          kind: 'image',
          mimeType: String(part.image_url.mimeType ?? 'image/unknown'),
          bytes: Number(part.image_url.bytes ?? 0),
          sha256: part.image_url.sha256,
        },
      ]
    }
    if (typeof part.image_url.url === 'string') {
      const m = DATA_IMAGE_URI_RE.exec(part.image_url.url)
      return m ? [hashImageBase64(m[1], m[2])] : [{ kind: 'image_url', url: part.image_url.url }]
    }
  }

  // OpenAI Responses input_image
  if (part.type === 'input_image') {
    if (isRecord(part.image_url) && part.image_url.type === 'image_elided' && typeof part.image_url.sha256 === 'string') {
      return [
        {
          kind: 'image',
          mimeType: String(part.image_url.mimeType ?? 'image/unknown'),
          bytes: Number(part.image_url.bytes ?? 0),
          sha256: part.image_url.sha256,
        },
      ]
    }
    const urlStr =
      typeof part.image_url === 'string'
        ? part.image_url
        : isRecord(part.image_url) && typeof part.image_url.url === 'string'
          ? part.image_url.url
          : null
    if (urlStr) {
      const m = DATA_IMAGE_URI_RE.exec(urlStr)
      return m ? [hashImageBase64(m[1], m[2])] : [{ kind: 'image_url', url: urlStr }]
    }
  }

  // Gemini inlineData / inline_data
  const inline = isRecord(part.inlineData) ? part.inlineData : isRecord(part.inline_data) ? part.inline_data : null
  if (inline) {
    if (inline.type === 'image_elided' && typeof inline.sha256 === 'string') {
      return [
        {
          kind: 'image',
          mimeType: String(inline.mimeType ?? 'image/unknown'),
          bytes: Number(inline.bytes ?? 0),
          sha256: inline.sha256,
        },
      ]
    }
    const mime = typeof inline.mimeType === 'string' ? inline.mimeType : typeof inline.mime_type === 'string' ? inline.mime_type : null
    if (mime && typeof inline.data === 'string') {
      return [hashImageBase64(mime, inline.data)]
    }
  }

  const type = typeof part.type === 'string' ? part.type : ''

  // Ignore thinking/reasoning blocks on assistant messages so Turn N's Pi response
  // matches Turn N+1's provider wire history (most providers strip reasoning on replay).
  if (isAssistant && (type === 'thinking' || type === 'reasoning' || type === 'redacted_thinking' || part.thought === true)) {
    return []
  }

  // Text blocks (Pi, Anthropic, OpenAI Chat, OpenAI Responses, Gemini)
  if (type === 'text' || type === 'input_text' || type === 'output_text') {
    const text = typeof part.text === 'string' ? part.text : ''
    return text.length > 0 ? [{ kind: 'text', text }] : []
  }

  // Tool call blocks (Pi `toolCall`, Anthropic `tool_use`, OpenAI Responses `function_call`)
  if (type === 'toolCall' || type === 'tool_use' || type === 'function_call') {
    const name = typeof part.name === 'string' ? part.name.trim() : ''
    if (!name) return []
    const rawArgs = part.arguments ?? part.input ?? {}
    return [{ kind: 'tool_call', name, args: parseJsonArgsCanonical(rawArgs) }]
  }

  // Gemini `functionCall`
  if (isRecord(part.functionCall) && typeof part.functionCall.name === 'string') {
    return [
      {
        kind: 'tool_call',
        name: part.functionCall.name.trim(),
        args: parseJsonArgsCanonical(part.functionCall.args ?? {}),
      },
    ]
  }

  // Anthropic `tool_result` block inside user message
  if (type === 'tool_result') {
    const toolCallId = typeof part.tool_use_id === 'string' ? part.tool_use_id : ''
    const isError = part.is_error === true
    const inner = normalizeContentBlocks(part.content, false)
    return [{ kind: 'tool_result', toolCallId, isError, blocks: inner }]
  }

  // Gemini `functionResponse`
  if (isRecord(part.functionResponse)) {
    const name = typeof part.functionResponse.name === 'string' ? part.functionResponse.name : ''
    const resp = part.functionResponse.response
    const text = typeof resp === 'string' ? resp : stableStringify(resp ?? {})
    return [
      {
        kind: 'tool_result',
        toolCallId: name,
        isError: false,
        blocks: text ? [{ kind: 'text', text }] : [],
      },
    ]
  }

  // Gemini bare `{ text: "..." }` part
  if (typeof part.text === 'string' && part.text.length > 0) {
    return [{ kind: 'text', text: part.text }]
  }

  return []
}

function normalizeContentBlocks(content: unknown, isAssistant: boolean): CanonicalBlock[] {
  if (typeof content === 'string') {
    return normalizeContentPart(content, isAssistant)
  }
  if (!Array.isArray(content)) {
    return normalizeContentPart(content, isAssistant)
  }
  const out: CanonicalBlock[] = []
  for (const part of content) {
    out.push(...normalizeContentPart(part, isAssistant))
  }
  return out
}

function normalizeOpenAiToolCalls(rawToolCalls: unknown): CanonicalBlock[] {
  if (!Array.isArray(rawToolCalls)) return []
  const out: CanonicalBlock[] = []
  for (const tc of rawToolCalls) {
    if (!isRecord(tc)) continue
    const fn = isRecord(tc.function) ? tc.function : tc
    const name = typeof fn.name === 'string' ? fn.name.trim() : ''
    if (!name) continue
    out.push({
      kind: 'tool_call',
      name,
      args: parseJsonArgsCanonical(fn.arguments ?? fn.input ?? {}),
    })
  }
  return out
}

function pushOrMergeAssistant(
  out: CanonicalConversationMessage[],
  blocks: CanonicalBlock[],
): void {
  const prev = out.at(-1)
  if (prev && prev.role === 'assistant') {
    prev.blocks.push(...blocks)
  } else {
    out.push({ role: 'assistant', blocks: [...blocks] })
  }
}

function extractMessagesFromProviderPayload(payload: Record<string, unknown>): {
  messages: CanonicalConversationMessage[]
  hasLeadingCompactionSummary: boolean
} | null {
  // Incremental OpenAI Responses continuation payload omits earlier messages;
  // caller should fall back to canonicalContext for conversation prefix hashing.
  if (typeof payload.previous_response_id === 'string' && payload.previous_response_id.trim()) {
    return null
  }

  // 1. OpenAI Chat Completions or Anthropic Messages (`payload.messages`)
  if (Array.isArray(payload.messages)) {
    const out: CanonicalConversationMessage[] = []
    let hasLeadingCompactionSummary = false
    for (const raw of payload.messages) {
      if (!isRecord(raw)) continue
      const role = typeof raw.role === 'string' ? raw.role : ''
      if (!role || role === 'system' || role === 'developer') continue
      if (role === 'compactionSummary' || role === 'branchSummary') {
        if (out.length === 0) hasLeadingCompactionSummary = true
        const text = typeof raw.summary === 'string' ? raw.summary : ''
        const blocks = normalizeContentBlocks(raw.content, false)
        if (blocks.length === 0 && text) blocks.push({ kind: 'text', text })
        out.push({ role, blocks })
        continue
      }
      if (role === 'assistant' || role === 'model') {
        const blocks = [
          ...normalizeContentBlocks(raw.content, true),
          ...normalizeOpenAiToolCalls(raw.tool_calls),
        ]
        out.push({ role: 'assistant', blocks })
        continue
      }
      if (role === 'tool' || role === 'toolResult') {
        const blocks = normalizeContentBlocks(raw.content, false)
        out.push({ role: 'toolResult', blocks })
        continue
      }
      const blocks = normalizeContentBlocks(raw.content, false)
      out.push({ role, blocks })
    }
    return { messages: out, hasLeadingCompactionSummary }
  }

  // 2. OpenAI Responses API (`payload.input`)
  if (Array.isArray(payload.input)) {
    const out: CanonicalConversationMessage[] = []
    for (const item of payload.input) {
      if (!isRecord(item)) continue
      const type = typeof item.type === 'string' ? item.type : ''
      const role = typeof item.role === 'string' ? item.role : ''
      if (role === 'system' || role === 'developer') continue
      if (type === 'reasoning') continue
      if (type === 'function_call') {
        const name = typeof item.name === 'string' ? item.name.trim() : ''
        if (name) {
          pushOrMergeAssistant(out, [
            { kind: 'tool_call', name, args: parseJsonArgsCanonical(item.arguments ?? {}) },
          ])
        }
        continue
      }
      if (type === 'function_call_output') {
        const blocks = normalizeContentBlocks(item.output, false)
        out.push({ role: 'toolResult', blocks })
        continue
      }
      if (role === 'assistant') {
        const blocks = normalizeContentBlocks(item.content, true)
        pushOrMergeAssistant(out, blocks)
        continue
      }
      if (role === 'user') {
        const blocks = normalizeContentBlocks(item.content, false)
        out.push({ role: 'user', blocks })
        continue
      }
    }
    return { messages: out, hasLeadingCompactionSummary: false }
  }

  // 3. Google Gemini API (`payload.contents`)
  if (Array.isArray(payload.contents)) {
    const out: CanonicalConversationMessage[] = []
    for (const item of payload.contents) {
      if (!isRecord(item)) continue
      const rawRole = typeof item.role === 'string' ? item.role : 'user'
      const isAsst = rawRole === 'model' || rawRole === 'assistant'
      const parts = Array.isArray(item.parts) ? item.parts : item.content
      const blocks = normalizeContentBlocks(parts, isAsst)
      out.push({ role: isAsst ? 'assistant' : rawRole, blocks })
    }
    return { messages: out, hasLeadingCompactionSummary: false }
  }

  return null
}

function extractMessagesFromCanonicalContext(canonical: Record<string, unknown>): {
  messages: CanonicalConversationMessage[]
  hasLeadingCompactionSummary: boolean
} {
  const out: CanonicalConversationMessage[] = []
  let hasLeadingCompactionSummary = false
  const rawMessages = Array.isArray(canonical.messages) ? canonical.messages : []
  for (const raw of rawMessages) {
    if (!isRecord(raw)) continue
    const role = typeof raw.role === 'string' ? raw.role : ''
    if (!role || role === 'system' || role === 'developer') continue
    if (role === 'compactionSummary' || role === 'branchSummary') {
      if (out.length === 0) hasLeadingCompactionSummary = true
      const blocks = normalizeContentBlocks(raw.content, false)
      if (blocks.length === 0 && typeof raw.summary === 'string' && raw.summary.length > 0) {
        blocks.push({ kind: 'text', text: raw.summary })
      }
      out.push({ role, blocks })
      continue
    }
    if (role === 'assistant' || role === 'model') {
      const blocks = [
        ...normalizeContentBlocks(raw.content, true),
        ...normalizeOpenAiToolCalls(raw.tool_calls),
      ]
      out.push({ role: 'assistant', blocks })
      continue
    }
    if (role === 'tool' || role === 'toolResult') {
      const blocks = normalizeContentBlocks(raw.content, false)
      out.push({ role: 'toolResult', blocks })
      continue
    }
    const blocks = normalizeContentBlocks(raw.content, false)
    out.push({ role, blocks })
  }
  return { messages: out, hasLeadingCompactionSummary }
}

function normalizeAssistantResponseMessage(response: unknown): CanonicalConversationMessage | null {
  if (!isRecord(response)) return null
  const blocks = [
    ...normalizeContentBlocks(response.content, true),
    ...normalizeOpenAiToolCalls(response.tool_calls),
  ]
  if (blocks.length === 0) {
    // Include assistant message even if empty so post-response prefix advances cleanly
    // when an assistant response completed without text/tool_call blocks.
    if (response.role === 'assistant' || response.stopReason !== undefined) {
      return { role: 'assistant', blocks: [] }
    }
    return null
  }
  return { role: 'assistant', blocks }
}

function hashConversationMessages(messages: readonly CanonicalConversationMessage[]): string {
  if (messages.length === 0) return EMPTY_CONVERSATION_PREFIX_HASH
  return sha256Hex(stableStringify(messages))
}

/**
 * Compute all 4 content-free SHA-256 cache fingerprints for one AI exchange.
 * Strictly best-effort: never throws and never retains any prompt text.
 */
export function computeExchangeCacheFingerprints(input: {
  providerPayload?: unknown | null
  canonicalContext?: unknown | null
  response?: unknown | null
}): ExchangeCacheFingerprints {
  try {
    const sysRep = extractSystemPromptRepresentation(input.providerPayload, input.canonicalContext)
    const systemPromptHash = sysRep.present ? sha256Hex(stableStringify(sysRep.value)) : null

    const toolsRep = extractToolsRepresentation(input.providerPayload, input.canonicalContext)
    const toolsHash = toolsRep.present ? sha256Hex(stableStringify(toolsRep.value)) : null

    let extracted: { messages: CanonicalConversationMessage[]; hasLeadingCompactionSummary: boolean } | null = null
    if (isRecord(input.providerPayload)) {
      extracted = extractMessagesFromProviderPayload(input.providerPayload)
    }
    if (!extracted && isRecord(input.canonicalContext)) {
      extracted = extractMessagesFromCanonicalContext(input.canonicalContext)
    }

    // Also inspect canonicalContext for leading compactionSummary if wire payload flattened it into a user message
    let hasLeadingCompactionSummary = extracted?.hasLeadingCompactionSummary ?? false
    if (!hasLeadingCompactionSummary && isRecord(input.canonicalContext) && Array.isArray(input.canonicalContext.messages)) {
      for (const m of input.canonicalContext.messages) {
        if (!isRecord(m)) continue
        const role = typeof m.role === 'string' ? m.role : ''
        if (role === 'system' || role === 'developer') continue
        if (role === 'compactionSummary' || role === 'branchSummary') {
          hasLeadingCompactionSummary = true
        }
        break
      }
    }

    if (!extracted) {
      return {
        systemPromptHash,
        toolsHash,
        conversationPrefixHash: null,
        conversationPostResponseHash: null,
        hasLeadingCompactionSummary,
        prefixMessageCount: 0,
        requestMessageCount: 0,
      }
    }

    const requestMessages = extracted.messages
    let lastAssistantIdx = -1
    for (let i = requestMessages.length - 1; i >= 0; i--) {
      if (requestMessages[i].role === 'assistant') {
        lastAssistantIdx = i
        break
      }
    }

    let earlierPrefix: CanonicalConversationMessage[]
    if (lastAssistantIdx >= 0) {
      // If assistant prefill is the final message, prefix is everything before it;
      // otherwise everything up to and including the last assistant message.
      earlierPrefix =
        lastAssistantIdx === requestMessages.length - 1
          ? requestMessages.slice(0, lastAssistantIdx)
          : requestMessages.slice(0, lastAssistantIdx + 1)
    } else if (
      requestMessages.length > 0 &&
      (requestMessages[0].role === 'compactionSummary' || requestMessages[0].role === 'branchSummary')
    ) {
      let summaryEnd = 0
      while (
        summaryEnd < requestMessages.length &&
        (requestMessages[summaryEnd].role === 'compactionSummary' ||
          requestMessages[summaryEnd].role === 'branchSummary')
      ) {
        summaryEnd++
      }
      earlierPrefix = requestMessages.slice(0, summaryEnd)
    } else {
      earlierPrefix = []
    }

    const conversationPrefixHash = hashConversationMessages(earlierPrefix)

    const assistantResponse = normalizeAssistantResponseMessage(input.response)
    const postResponseMessages = assistantResponse
      ? [...requestMessages, assistantResponse]
      : requestMessages
    const conversationPostResponseHash = hashConversationMessages(postResponseMessages)

    return {
      systemPromptHash,
      toolsHash,
      conversationPrefixHash,
      conversationPostResponseHash,
      hasLeadingCompactionSummary,
      prefixMessageCount: earlierPrefix.length,
      requestMessageCount: requestMessages.length,
    }
  } catch {
    return {
      systemPromptHash: null,
      toolsHash: null,
      conversationPrefixHash: null,
      conversationPostResponseHash: null,
      hasLeadingCompactionSummary: false,
      prefixMessageCount: 0,
      requestMessageCount: 0,
    }
  }
}
