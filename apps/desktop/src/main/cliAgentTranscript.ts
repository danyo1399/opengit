/**
 * Transcript adapter registry, incremental byte-offset reader, and lossless
 * hook-payload fallback for recording CLI agent conversations into `opengit.sqlite`.
 *
 * Covers all seven supported harnesses:
 * `claude`, `codex`, `copilot`, `cursor`, `antigravity`, `pi`, and `opencode`.
 *
 * All message text, thinking/reasoning, tool inputs, and tool outputs are
 * preserved completely without truncation. System/developer prompts and harness
 * housekeeping metadata are excluded.
 */
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import type {
  AgentAssistantMessagePayload,
  AgentThinkingPayload,
  AgentToolCallPayload,
  AgentToolResultPayload,
  AgentTurnCompletedPayload,
  AgentUserMessagePayload,
  CliAgentMessageStatus,
  CliAgentTurnStatus,
} from '../shared/cliAgents'
import type { AppendEventInput } from './db/opengitDb'

export type CanonicalTimelineItem =
  | {
      kind: 'user_message'
      role: 'user'
      text: string
      turnId: string | null
      sourceKey: string
      at: number
    }
  | {
      kind: 'assistant_message'
      role: 'assistant'
      text: string
      intermediate?: boolean
      turnId: string | null
      sourceKey: string
      at: number
    }
  | {
      kind: 'thinking'
      role: 'assistant'
      text: string
      turnId: string | null
      sourceKey: string
      at: number
    }
  | {
      kind: 'tool_call'
      role: 'assistant'
      toolName: string
      toolCallId: string | null
      input: string
      turnId: string | null
      sourceKey: string
      at: number
    }
  | {
      kind: 'tool_result'
      role: 'tool'
      toolName: string | null
      toolCallId: string | null
      output: string
      isError: boolean
      status: CliAgentMessageStatus
      error: string | null
      turnId: string | null
      sourceKey: string
      at: number
    }
  | {
      kind: 'turn_completed'
      turnId: string | null
      status: CliAgentTurnStatus
      error: string | null
      sourceKey: string
      at: number
    }

export interface PendingTranscriptToolCall {
  toolCallId: string
  toolName: string
}

const SYNTHETIC_TRANSCRIPT_TOOL_CALL_ID_RE = /^(?:step|line):\d+(?::tc:\d+)?$/

/**
 * Return true when `toolCallId` was synthesized from transcript line/step indices
 * because the harness omitted a provider call ID in the transcript entry.
 */
export function isSyntheticTranscriptToolCallId(toolCallId: string | null | undefined): boolean {
  return typeof toolCallId === 'string' && SYNTHETIC_TRANSCRIPT_TOOL_CALL_ID_RE.test(toolCallId)
}

export interface TranscriptParseContext {
  /** 0-based line index of the first line in `lines`. */
  startLineIndex: number
  /** Active `turnId` carried over from earlier incremental reads. */
  initialTurnId: string | null
  /** Fallback epoch ms timestamp when a transcript entry omits one. */
  fallbackTimestamp: number
  /** Pending tool calls carried over from earlier incremental reads for step-ordered pairing. */
  pendingToolCalls?: readonly PendingTranscriptToolCall[]
}

export interface TranscriptParseResult {
  items: CanonicalTimelineItem[]
  nextLineIndex: number
  nextTurnId: string | null
  nextPendingToolCalls?: PendingTranscriptToolCall[]
  parseErrors: string[]
}

export interface TranscriptAdapter {
  readonly harnessId: string
  /**
   * Monotonic positive integer version of this adapter's parsing semantics.
   *
   * Bump this version (increment by 1 in `TRANSCRIPT_PARSER_VERSIONS`) whenever
   * changes to this adapter alter how historical transcript lines are parsed or
   * classified (e.g. supporting a new native record schema or fixing dropped
   * fields). On the next sync (startup catch-up, live watch, hook sync, or
   * read/wait flush), any persisted `cli_agent_sync_state` row for this harness
   * with a missing or older `parser_version` resets its read watermark to byte 0,
   * re-reads once with the current parser, deduplicates against stored `sourceKey`
   * / turn-completion records, and persists the new version.
   */
  readonly parserVersion: number
  /** Optionally upgrade a reported transcript path (e.g. preferring `transcript_full.jsonl`). */
  resolveTranscriptPath?(reportedPath: string): string
  /** Parse complete JSONL lines incrementally into canonical timeline items. */
  parseLines(lines: readonly string[], context: TranscriptParseContext): TranscriptParseResult
}

export const DEFAULT_TRANSCRIPT_PARSER_VERSION = 1

/**
 * Current per-harness transcript parser versions.
 *
 * When upgrading a harness's transcript parser in a way that should backfill
 * already-synced sessions, increment ONLY that harness's version here so
 * unrelated harnesses are not unnecessarily reset.
 */
export const TRANSCRIPT_PARSER_VERSIONS: Readonly<Record<string, number>> = {
  claude: 1,
  codex: 1,
  copilot: 1,
  cursor: 1,
  // v3: Antigravity CLI step format (USER_INPUT / PLANNER_RESPONSE / GENERIC / SYSTEM_MESSAGE + MCP call_mcp_tool / MCP_TOOL normalization).
  antigravity: 3,
  pi: 1,
  opencode: 1,
  custom: DEFAULT_TRANSCRIPT_PARSER_VERSION,
}

export interface TranscriptWatermark {
  byteOffset: number
  lineCount: number
  lastTurnId: string | null
  pendingToolCalls?: readonly PendingTranscriptToolCall[]
}

export interface TranscriptReadChunkResult {
  status: 'ok' | 'missing' | 'unchanged' | 'error'
  resolvedPath: string
  items: CanonicalTimelineItem[]
  nextByteOffset: number
  nextLineCount: number
  nextTurnId: string | null
  nextPendingToolCalls?: PendingTranscriptToolCall[]
  /** True when this read started from byte 0 (initial read, reset, or file shrink/rewrite). */
  readFromStart?: boolean
  parseErrors: string[]
  error?: string
}

export interface HookFallbackState {
  turnSeq: number
  currentTurnId: string | null
  itemSeq: number
  seenToolCallIds: Set<string>
}

export function createHookFallbackState(): HookFallbackState {
  return {
    turnSeq: 0,
    currentTurnId: null,
    itemSeq: 0,
    seenToolCallIds: new Set<string>(),
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function parseTimestamp(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? Math.trunc(value) : Math.trunc(value * 1000)
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value)
    if (Number.isFinite(numeric) && /^\d+(\.\d+)?$/.test(value.trim())) {
      return numeric > 1e12 ? Math.trunc(numeric) : Math.trunc(numeric * 1000)
    }
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

export function stringifyToolValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) {
    const rec = asRecord(content)
    if (rec && typeof rec.text === 'string') return rec.text
    return ''
  }
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part)
      continue
    }
    const rec = asRecord(part)
    if (!rec) continue
    const type = asString(rec.type)
    if (
      (type === 'text' || type === 'input_text' || type === 'output_text' || type === undefined || type === null) &&
      typeof rec.text === 'string' &&
      rec.thought !== true
    ) {
      parts.push(rec.text)
    }
  }
  return parts.join('\n')
}

function extractToolResultOutput(content: unknown): string {
  if (typeof content === 'string') return content
  if (content === null || content === undefined) return ''
  if (Array.isArray(content)) {
    const textParts: string[] = []
    let allText = true
    for (const part of content) {
      if (typeof part === 'string') {
        textParts.push(part)
        continue
      }
      const rec = asRecord(part)
      if (rec && (rec.type === 'text' || rec.type === 'output_text') && typeof rec.text === 'string') {
        textParts.push(rec.text)
      } else {
        allText = false
        break
      }
    }
    if (allText) return textParts.join('\n')
    return stringifyToolValue(content)
  }
  const rec = asRecord(content)
  if (rec) {
    if (typeof rec.text === 'string' && Object.keys(rec).length === 1) return rec.text
    if (Array.isArray(rec.content)) return extractToolResultOutput(rec.content)
    if (typeof rec.content === 'string') return rec.content
  }
  return stringifyToolValue(content)
}

function isExcludedRole(role: string | null): boolean {
  if (!role) return false
  const lower = role.toLowerCase()
  return lower === 'system' || lower === 'developer' || lower === 'metadata'
}

/**
 * Shared parser for Anthropic/Claude-like and OpenAI-like role+content messages
 * (used by `claude`, `cursor`, `copilot` fallback, `opencode` fallback, and custom transcripts).
 */
function parseRoleMessageEntry(
  prefix: string,
  entryId: string,
  role: string,
  content: unknown,
  rawMessage: Record<string, unknown>,
  at: number,
  currentTurnId: string | null,
  items: CanonicalTimelineItem[],
): string | null {
  if (isExcludedRole(role)) return currentTurnId
  let turnId = currentTurnId
  const lowerRole = role.toLowerCase()

  if (lowerRole === 'user') {
    if (typeof content === 'string') {
      if (content.length > 0) {
        turnId = entryId
        items.push({
          kind: 'user_message',
          role: 'user',
          text: content,
          turnId,
          sourceKey: `${prefix}:${entryId}:user`,
          at,
        })
      }
      return turnId
    }
    if (Array.isArray(content)) {
      const userTextParts: string[] = []
      const toolResults: Array<{ idx: number; block: Record<string, unknown> }> = []
      for (let i = 0; i < content.length; i++) {
        const part = content[i]
        if (typeof part === 'string') {
          userTextParts.push(part)
          continue
        }
        const block = asRecord(part)
        if (!block) continue
        const blockType = asString(block.type)
        if (blockType === 'tool_result' || blockType === 'toolResult') {
          toolResults.push({ idx: i, block })
        } else if ((blockType === 'text' || blockType === 'input_text' || !blockType) && typeof block.text === 'string') {
          userTextParts.push(block.text)
        }
      }
      const userText = userTextParts.join('\n')
      if (userText.length > 0) {
        turnId = entryId
        items.push({
          kind: 'user_message',
          role: 'user',
          text: userText,
          turnId,
          sourceKey: `${prefix}:${entryId}:user`,
          at,
        })
      }
      for (const { idx, block } of toolResults) {
        const toolCallId = asString(block.tool_use_id) ?? asString(block.toolCallId) ?? asString(block.id)
        const isError = Boolean(block.is_error ?? block.isError)
        const output = extractToolResultOutput(block.content ?? block.output ?? block.result)
        const explicitError = nonEmptyString(block.error)
        items.push({
          kind: 'tool_result',
          role: 'tool',
          toolName: asString(block.name) ?? asString(block.tool_name),
          toolCallId,
          output,
          isError,
          status: isError ? 'error' : 'done',
          error: explicitError ?? (isError && output ? output : null),
          turnId,
          sourceKey: `${prefix}:tool_result:${toolCallId ?? `${entryId}:${idx}`}`,
          at,
        })
      }
    }
    return turnId
  }

  if (lowerRole === 'assistant' || lowerRole === 'model') {
    const openaiToolCalls = Array.isArray(rawMessage.tool_calls) ? rawMessage.tool_calls : []
    const stopReason = asString(rawMessage.stop_reason) ?? asString(rawMessage.stopReason) ?? asString(rawMessage.finish_reason)
    if (typeof content === 'string') {
      if (content.length > 0) {
        items.push({
          kind: 'assistant_message',
          role: 'assistant',
          text: content,
          intermediate: openaiToolCalls.length > 0 || stopReason === 'tool_use' || stopReason === 'tool_calls',
          turnId,
          sourceKey: `${prefix}:${entryId}:assistant:0`,
          at,
        })
      }
    } else if (Array.isArray(content)) {
      const hasToolBlock =
        openaiToolCalls.length > 0 ||
        stopReason === 'tool_use' ||
        stopReason === 'toolUse' ||
        stopReason === 'tool_calls' ||
        content.some((part) => {
          const rec = asRecord(part)
          const t = asString(rec?.type)
          return t === 'tool_use' || t === 'tool_call' || t === 'toolCall' || Boolean(rec?.functionCall)
        })
      for (let i = 0; i < content.length; i++) {
        const part = content[i]
        if (typeof part === 'string') {
          if (part.length > 0) {
            items.push({
              kind: 'assistant_message',
              role: 'assistant',
              text: part,
              intermediate: hasToolBlock,
              turnId,
              sourceKey: `${prefix}:${entryId}:assistant:${i}`,
              at,
            })
          }
          continue
        }
        const block = asRecord(part)
        if (!block) continue
        const blockType = asString(block.type)
        if (blockType === 'thinking' || blockType === 'reasoning' || block.thought === true) {
          const thought = asString(block.thinking) ?? asString(block.reasoning) ?? asString(block.text) ?? ''
          if (thought.length > 0) {
            items.push({
              kind: 'thinking',
              role: 'assistant',
              text: thought,
              turnId,
              sourceKey: `${prefix}:${entryId}:thinking:${i}`,
              at,
            })
          }
        } else if (blockType === 'text' || blockType === 'output_text' || (!blockType && typeof block.text === 'string')) {
          const text = asString(block.text) ?? ''
          if (text.length > 0) {
            items.push({
              kind: 'assistant_message',
              role: 'assistant',
              text,
              intermediate: hasToolBlock,
              turnId,
              sourceKey: `${prefix}:${entryId}:assistant:${i}`,
              at,
            })
          }
        } else if (blockType === 'tool_use' || blockType === 'tool_call' || blockType === 'toolCall') {
          const toolCallId = asString(block.id) ?? asString(block.toolCallId) ?? asString(block.call_id)
          const toolName = asString(block.name) ?? asString(block.toolName) ?? 'tool'
          const rawInput = block.input ?? block.arguments ?? block.args ?? {}
          items.push({
            kind: 'tool_call',
            role: 'assistant',
            toolName,
            toolCallId,
            input: stringifyToolValue(rawInput),
            turnId,
            sourceKey: `${prefix}:tool_call:${toolCallId ?? `${entryId}:${i}`}`,
            at,
          })
        } else if (asRecord(block.functionCall)) {
          const fc = asRecord(block.functionCall)!
          const toolCallId = asString(fc.id) ?? asString(block.id)
          const toolName = asString(fc.name) ?? 'tool'
          items.push({
            kind: 'tool_call',
            role: 'assistant',
            toolName,
            toolCallId,
            input: stringifyToolValue(fc.args ?? fc.arguments ?? {}),
            turnId,
            sourceKey: `${prefix}:tool_call:${toolCallId ?? `${entryId}:${i}`}`,
            at,
          })
        }
      }
    }

    for (let i = 0; i < openaiToolCalls.length; i++) {
      const call = asRecord(openaiToolCalls[i])
      if (!call) continue
      const fn = asRecord(call.function)
      const toolCallId = asString(call.id) ?? asString(call.call_id)
      const toolName = asString(fn?.name) ?? asString(call.name) ?? 'tool'
      const rawArgs = fn?.arguments ?? call.arguments ?? call.input ?? {}
      items.push({
        kind: 'tool_call',
        role: 'assistant',
        toolName,
        toolCallId,
        input: stringifyToolValue(rawArgs),
        turnId,
        sourceKey: `${prefix}:tool_call:${toolCallId ?? `${entryId}:tc:${i}`}`,
        at,
      })
    }
    return turnId
  }

  if (lowerRole === 'tool' || lowerRole === 'toolresult' || lowerRole === 'tool_result') {
    const toolCallId =
      asString(rawMessage.tool_call_id) ?? asString(rawMessage.toolCallId) ?? asString(rawMessage.call_id) ?? asString(rawMessage.id)
    const toolName = asString(rawMessage.tool_name) ?? asString(rawMessage.toolName) ?? asString(rawMessage.name)
    const isError = Boolean(rawMessage.is_error ?? rawMessage.isError ?? (asString(rawMessage.status) === 'error'))
    const output = extractToolResultOutput(rawMessage.content ?? rawMessage.output ?? rawMessage.result)
    const explicitError = nonEmptyString(rawMessage.error)
    items.push({
      kind: 'tool_result',
      role: 'tool',
      toolName,
      toolCallId,
      output,
      isError,
      status: isError ? 'error' : 'done',
      error: explicitError ?? (isError && output ? output : null),
      turnId,
      sourceKey: `${prefix}:tool_result:${toolCallId ?? entryId}`,
      at,
    })
    return turnId
  }

  return turnId
}

/** Claude Code JSONL transcript adapter (`~/.claude/projects/<slug>/<session>.jsonl`). */
const claudeAdapter: TranscriptAdapter = {
  harnessId: 'claude',
  parserVersion: TRANSCRIPT_PARSER_VERSIONS.claude,
  parseLines(lines, context) {
    const items: CanonicalTimelineItem[] = []
    const parseErrors: string[] = []
    let turnId = context.initialTurnId
    let lineIndex = context.startLineIndex

    for (const rawLine of lines) {
      const idx = lineIndex++
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (error) {
        parseErrors.push(`line ${idx + 1}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const entry = asRecord(parsed)
      if (!entry) continue
      const entryType = asString(entry.type)
      if (entry.isMeta === true || entry.isSidechain === true) continue
      if (
        entryType === 'system' ||
        entryType === 'developer' ||
        entryType === 'summary' ||
        entryType === 'progress' ||
        entryType === 'queue-operation' ||
        entryType === 'file-history-snapshot'
      ) {
        continue
      }
      const message = asRecord(entry.message)
      const role = asString(message?.role) ?? (entryType === 'user' || entryType === 'assistant' ? entryType : null)
      if (!role || isExcludedRole(role)) continue
      const entryId = asString(entry.uuid) ?? asString(entry.id) ?? asString(message?.id) ?? `line:${idx}`
      const at = parseTimestamp(entry.timestamp ?? entry.at, context.fallbackTimestamp)
      const content = message ? message.content : entry.content
      turnId = parseRoleMessageEntry('claude', entryId, role, content, message ?? entry, at, turnId, items)
    }

    return { items, nextLineIndex: lineIndex, nextTurnId: turnId, parseErrors }
  },
}

/** Codex rollout JSONL transcript adapter (`~/.codex/sessions/.../rollout-*.jsonl`). */
const codexAdapter: TranscriptAdapter = {
  harnessId: 'codex',
  parserVersion: TRANSCRIPT_PARSER_VERSIONS.codex,
  parseLines(lines, context) {
    const items: CanonicalTimelineItem[] = []
    const parseErrors: string[] = []
    let turnId = context.initialTurnId
    let lineIndex = context.startLineIndex

    for (const rawLine of lines) {
      const idx = lineIndex++
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (error) {
        parseErrors.push(`line ${idx + 1}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const entry = asRecord(parsed)
      if (!entry) continue
      const entryType = asString(entry.type)
      const at = parseTimestamp(entry.timestamp ?? entry.at, context.fallbackTimestamp)
      const payload = asRecord(entry.payload)

      if (entryType === 'session_meta' || entryType === 'turn_context') continue

      if (entryType === 'response_item' && payload) {
        const itemType = asString(payload.type)
        const itemId = asString(payload.id) ?? asString(entry.id) ?? `line:${idx}`
        if (itemType === 'message') {
          const role = asString(payload.role)
          if (!role || isExcludedRole(role)) continue
          const text = extractTextFromContent(payload.content)
          if (!text) continue
          if (role === 'user') {
            turnId = itemId
            items.push({
              kind: 'user_message',
              role: 'user',
              text,
              turnId,
              sourceKey: `codex:${itemId}:user`,
              at,
            })
          } else if (role === 'assistant') {
            items.push({
              kind: 'assistant_message',
              role: 'assistant',
              text,
              intermediate: asString(payload.phase) === 'commentary',
              turnId,
              sourceKey: `codex:${itemId}:assistant`,
              at,
            })
          }
          continue
        }
        if (itemType === 'reasoning') {
          const parts: string[] = []
          if (Array.isArray(payload.summary)) {
            for (const item of payload.summary) {
              const rec = asRecord(item)
              if (rec && typeof rec.text === 'string' && rec.text) parts.push(rec.text)
            }
          }
          if (Array.isArray(payload.content)) {
            for (const item of payload.content) {
              const rec = asRecord(item)
              if (rec && typeof rec.text === 'string' && rec.text) parts.push(rec.text)
            }
          } else if (typeof payload.text === 'string' && payload.text) {
            parts.push(payload.text)
          }
          const thought = parts.join('\n')
          if (thought) {
            items.push({
              kind: 'thinking',
              role: 'assistant',
              text: thought,
              turnId,
              sourceKey: `codex:${itemId}:reasoning`,
              at,
            })
          }
          continue
        }
        if (itemType === 'function_call' || itemType === 'custom_tool_call' || itemType === 'local_shell_call') {
          const toolCallId = asString(payload.call_id) ?? asString(payload.id)
          const toolName = asString(payload.name) ?? (itemType === 'local_shell_call' ? 'shell' : 'tool')
          const rawInput =
            payload.arguments !== undefined
              ? payload.arguments
              : payload.input !== undefined
                ? payload.input
                : payload.action ?? {}
          items.push({
            kind: 'tool_call',
            role: 'assistant',
            toolName,
            toolCallId,
            input: stringifyToolValue(rawInput),
            turnId,
            sourceKey: `codex:tool_call:${toolCallId ?? `line:${idx}`}`,
            at,
          })
          continue
        }
        if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output' || itemType === 'local_shell_call_output') {
          const toolCallId = asString(payload.call_id) ?? asString(payload.id)
          const output = stringifyToolValue(payload.output ?? payload.result ?? '')
          const isError = Boolean(payload.is_error || asString(payload.status) === 'error' || asString(payload.status) === 'failed')
          const explicitError = nonEmptyString(payload.error)
          items.push({
            kind: 'tool_result',
            role: 'tool',
            toolName: asString(payload.name),
            toolCallId,
            output,
            isError,
            status: isError ? 'error' : 'done',
            error: explicitError ?? (isError && output ? output : null),
            turnId,
            sourceKey: `codex:tool_result:${toolCallId ?? `line:${idx}`}`,
            at,
          })
          continue
        }
        continue
      }

      if (entryType === 'event_msg' && payload) {
        const msgType = asString(payload.type)
        if (msgType === 'task_complete') {
          items.push({
            kind: 'turn_completed',
            turnId,
            status: 'done',
            error: null,
            sourceKey: `codex:turn:${asString(payload.turn_id) ?? `line:${idx}`}`,
            at,
          })
        } else if (msgType === 'turn_aborted') {
          items.push({
            kind: 'turn_completed',
            turnId,
            status: 'aborted',
            error: nonEmptyString(payload.reason),
            sourceKey: `codex:turn:${asString(payload.turn_id) ?? `line:${idx}`}`,
            at,
          })
        } else if (msgType === 'error') {
          items.push({
            kind: 'turn_completed',
            turnId,
            status: 'failed',
            error: nonEmptyString(payload.message) ?? nonEmptyString(payload.error),
            sourceKey: `codex:turn:err:${`line:${idx}`}`,
            at,
          })
        }
        continue
      }

      // Fallback for simpler role-based Codex JSONL formats.
      const role = asString(entry.role)
      if (role) {
        const entryId = asString(entry.id) ?? `line:${idx}`
        turnId = parseRoleMessageEntry('codex', entryId, role, entry.content, entry, at, turnId, items)
      }
    }

    return { items, nextLineIndex: lineIndex, nextTurnId: turnId, parseErrors }
  },
}

/** GitHub Copilot CLI session JSONL adapter (`~/.copilot/session-state/<id>/events.jsonl`). */
const copilotAdapter: TranscriptAdapter = {
  harnessId: 'copilot',
  parserVersion: TRANSCRIPT_PARSER_VERSIONS.copilot,
  parseLines(lines, context) {
    const items: CanonicalTimelineItem[] = []
    const parseErrors: string[] = []
    let turnId = context.initialTurnId
    let lineIndex = context.startLineIndex

    for (const rawLine of lines) {
      const idx = lineIndex++
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (error) {
        parseErrors.push(`line ${idx + 1}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const entry = asRecord(parsed)
      if (!entry) continue
      const entryType = asString(entry.type)
      const entryId = asString(entry.id) ?? asString(entry.uuid) ?? `line:${idx}`
      const at = parseTimestamp(entry.timestamp ?? entry.at, context.fallbackTimestamp)
      const data = asRecord(entry.data) ?? entry

      if (entryType === 'user.message') {
        const text = asString(data.content) ?? asString(data.text) ?? asString(data.prompt) ?? ''
        if (text) {
          turnId = entryId
          items.push({
            kind: 'user_message',
            role: 'user',
            text,
            turnId,
            sourceKey: `copilot:${entryId}:user`,
            at,
          })
        }
        continue
      }
      if (entryType === 'assistant.reasoning') {
        const thought = asString(data.content) ?? asString(data.reasoningText) ?? asString(data.text) ?? ''
        if (thought) {
          items.push({
            kind: 'thinking',
            role: 'assistant',
            text: thought,
            turnId,
            sourceKey: `copilot:${asString(data.reasoningId) ?? entryId}:thinking`,
            at,
          })
        }
        continue
      }
      if (entryType === 'assistant.message') {
        const msgId = asString(data.messageId) ?? entryId
        const reasoning = asString(data.reasoningText)
        if (reasoning) {
          items.push({
            kind: 'thinking',
            role: 'assistant',
            text: reasoning,
            turnId,
            sourceKey: `copilot:${msgId}:thinking`,
            at,
          })
        }
        const toolRequests = Array.isArray(data.toolRequests) ? data.toolRequests : []
        const text = asString(data.content) ?? ''
        if (text) {
          items.push({
            kind: 'assistant_message',
            role: 'assistant',
            text,
            intermediate: toolRequests.length > 0,
            turnId,
            sourceKey: `copilot:${msgId}:assistant`,
            at,
          })
        }
        for (let i = 0; i < toolRequests.length; i++) {
          const req = asRecord(toolRequests[i])
          if (!req) continue
          const toolCallId = asString(req.toolCallId) ?? asString(req.id)
          const toolName = asString(req.name) ?? 'tool'
          items.push({
            kind: 'tool_call',
            role: 'assistant',
            toolName,
            toolCallId,
            input: stringifyToolValue(req.arguments ?? req.input ?? {}),
            turnId,
            sourceKey: `copilot:tool_call:${toolCallId ?? `${msgId}:${i}`}`,
            at,
          })
        }
        continue
      }
      if (entryType === 'tool.execution_start') {
        const toolCallId = asString(data.toolCallId) ?? asString(data.id)
        const toolName = asString(data.toolName) ?? asString(data.name) ?? 'tool'
        items.push({
          kind: 'tool_call',
          role: 'assistant',
          toolName,
          toolCallId,
          input: stringifyToolValue(data.arguments ?? data.input ?? {}),
          turnId,
          sourceKey: `copilot:tool_call:${toolCallId ?? entryId}`,
          at,
        })
        continue
      }
      if (entryType === 'tool.execution_complete') {
        const toolCallId = asString(data.toolCallId) ?? asString(data.id)
        const toolName = asString(data.toolName) ?? asString(data.name)
        const resultObj = asRecord(data.result)
        const output =
          resultObj !== null && resultObj.content !== undefined
            ? stringifyToolValue(resultObj.content)
            : stringifyToolValue(data.result ?? data.output ?? '')
        const errRec = asRecord(data.error)
        const errMsg = nonEmptyString(errRec?.message) ?? nonEmptyString(data.error)
        const isError = data.success === false || Boolean(errMsg)
        items.push({
          kind: 'tool_result',
          role: 'tool',
          toolName,
          toolCallId,
          output,
          isError,
          status: isError ? 'error' : 'done',
          error: errMsg ?? (isError && output ? output : null),
          turnId,
          sourceKey: `copilot:tool_result:${toolCallId ?? entryId}`,
          at,
        })
        continue
      }
      if (entryType === 'assistant.turn_end') {
        items.push({
          kind: 'turn_completed',
          turnId: asString(data.turnId) ?? turnId,
          status: 'done',
          error: null,
          sourceKey: `copilot:turn:${asString(data.turnId) ?? entryId}`,
          at,
        })
        continue
      }
      if (entryType === 'session.error' || entryType === 'abort') {
        const isAbort = entryType === 'abort'
        items.push({
          kind: 'turn_completed',
          turnId,
          status: isAbort ? 'aborted' : 'failed',
          error: nonEmptyString(data.message) ?? nonEmptyString(data.reason) ?? nonEmptyString(data.error),
          sourceKey: `copilot:turn:${entryId}`,
          at,
        })
        continue
      }
      if (
        entryType &&
        (entryType.startsWith('session.') ||
          entryType.startsWith('system.') ||
          entryType.endsWith('_delta') ||
          entryType === 'assistant.turn_start' ||
          entryType === 'tool.execution_progress')
      ) {
        continue
      }

      const role = asString(entry.role) ?? asString(asRecord(entry.message)?.role)
      if (role) {
        const msg = asRecord(entry.message) ?? entry
        turnId = parseRoleMessageEntry('copilot', entryId, role, msg.content, msg, at, turnId, items)
      }
    }

    return { items, nextLineIndex: lineIndex, nextTurnId: turnId, parseErrors }
  },
}

/** Cursor CLI transcript JSONL adapter (`~/.cursor/.../*.jsonl`). */
const cursorAdapter: TranscriptAdapter = {
  harnessId: 'cursor',
  parserVersion: TRANSCRIPT_PARSER_VERSIONS.cursor,
  parseLines(lines, context) {
    const items: CanonicalTimelineItem[] = []
    const parseErrors: string[] = []
    let turnId = context.initialTurnId
    let lineIndex = context.startLineIndex

    for (const rawLine of lines) {
      const idx = lineIndex++
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (error) {
        parseErrors.push(`line ${idx + 1}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const entry = asRecord(parsed)
      if (!entry) continue
      const message = asRecord(entry.message) ?? entry
      const role = asString(message.role) ?? asString(entry.role)
      if (!role || isExcludedRole(role)) continue
      const entryId = asString(entry.uuid) ?? asString(entry.id) ?? asString(message.id) ?? `line:${idx}`
      const at = parseTimestamp(entry.timestamp ?? entry.at ?? message.timestamp, context.fallbackTimestamp)
      turnId = parseRoleMessageEntry('cursor', entryId, role, message.content, message, at, turnId, items)
    }

    return { items, nextLineIndex: lineIndex, nextTurnId: turnId, parseErrors }
  },
}

/**
 * Unwrap Antigravity CLI's `<USER_REQUEST>...</USER_REQUEST>` envelope (and any
 * trailing `<ADDITIONAL_METADATA>` / `<USER_SETTINGS_CHANGE>` tags) so recorded
 * prompts match the actual user request and deduplicate cleanly against `initial-task`.
 */
function unwrapAntigravityUserRequest(raw: string): string {
  const trimmedStart = raw.trimStart()
  if (!trimmedStart.startsWith('<USER_REQUEST>')) return raw
  const afterOpen = trimmedStart.slice('<USER_REQUEST>'.length)
  const closeIdx = afterOpen.lastIndexOf('</USER_REQUEST>')
  const inner = closeIdx >= 0 ? afterOpen.slice(0, closeIdx) : afterOpen
  return inner.replace(/^\r?\n/, '').replace(/\r?\n$/, '')
}

/** Antigravity CLI transcript JSONL adapter (prefers sibling `transcript_full.jsonl` over compact `transcript.jsonl`). */
const antigravityAdapter: TranscriptAdapter = {
  harnessId: 'antigravity',
  parserVersion: TRANSCRIPT_PARSER_VERSIONS.antigravity,
  resolveTranscriptPath(reportedPath) {
    if (path.basename(reportedPath) === 'transcript.jsonl') {
      const fullPath = path.join(path.dirname(reportedPath), 'transcript_full.jsonl')
      if (existsSync(fullPath)) return fullPath
    }
    return reportedPath
  },
  parseLines(lines, context) {
    const items: CanonicalTimelineItem[] = []
    const parseErrors: string[] = []
    let turnId = context.initialTurnId
    let lineIndex = context.startLineIndex
    const pendingToolCalls: PendingTranscriptToolCall[] = context.pendingToolCalls
      ? context.pendingToolCalls.map((tc) => ({ ...tc }))
      : []

    for (const rawLine of lines) {
      const idx = lineIndex++
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (error) {
        parseErrors.push(`line ${idx + 1}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const entry = asRecord(parsed)
      if (!entry) continue
      const entryType = asString(entry.type) ?? asString(entry.kind)
      const normalizedType = entryType ? entryType.toUpperCase() : null
      const normalizedSource = asString(entry.source)?.toUpperCase() ?? null
      const role = asString(entry.role) ?? asString(asRecord(entry.message)?.role)
      if (
        isExcludedRole(role) ||
        entryType === 'system' ||
        entryType === 'developer' ||
        entryType === 'metadata' ||
        entryType === 'session_meta' ||
        normalizedType === 'SYSTEM_MESSAGE' ||
        normalizedSource === 'SYSTEM'
      ) {
        continue
      }
      const stepNum =
        typeof entry.step_index === 'number'
          ? `step:${entry.step_index}`
          : typeof entry.stepIdx === 'number'
            ? `step:${entry.stepIdx}`
            : null
      const entryId = asString(entry.id) ?? asString(entry.uuid) ?? stepNum ?? asString(entry.response_id) ?? `line:${idx}`
      const at = parseTimestamp(
        entry.timestamp ?? entry.at ?? entry.created_at ?? entry.createdAt,
        context.fallbackTimestamp,
      )

      // Current Antigravity CLI step format: USER_INPUT / USER_EXPLICIT.
      if (
        normalizedType === 'USER_INPUT' ||
        (!role && normalizedSource === 'USER_EXPLICIT' && normalizedType !== 'PLANNER_RESPONSE' && normalizedType !== 'GENERIC') ||
        (!role && typeof entry.userInput === 'string')
      ) {
        const rawUserText =
          typeof entry.content === 'string'
            ? entry.content
            : asString(entry.userInput) ?? asString(entry.text) ?? extractTextFromContent(entry.content)
        const text = unwrapAntigravityUserRequest(rawUserText)
        if (text.trim().length > 0) {
          pendingToolCalls.length = 0
          turnId = entryId
          items.push({
            kind: 'user_message',
            role: 'user',
            text,
            turnId,
            sourceKey: `antigravity:${entryId}:user`,
            at,
          })
        }
        continue
      }

      // Current Antigravity CLI step format: PLANNER_RESPONSE (thinking, assistant content, tool_calls).
      if (normalizedType === 'PLANNER_RESPONSE') {
        pendingToolCalls.length = 0
        const thinking = asString(entry.thinking) ?? asString(entry.thought) ?? ''
        const rawContent =
          typeof entry.content === 'string'
            ? entry.content
            : asString(entry.text) ?? asString(entry.response) ?? extractTextFromContent(entry.content)
        const rawToolCalls = Array.isArray(entry.tool_calls)
          ? entry.tool_calls
          : Array.isArray(entry.toolCalls)
            ? entry.toolCalls
            : []

        if (thinking.trim().length > 0) {
          items.push({
            kind: 'thinking',
            role: 'assistant',
            text: thinking,
            turnId,
            sourceKey: `antigravity:${entryId}:thinking`,
            at,
          })
        }
        if (rawContent.trim().length > 0) {
          items.push({
            kind: 'assistant_message',
            role: 'assistant',
            text: rawContent,
            intermediate: rawToolCalls.length > 0,
            turnId,
            sourceKey: `antigravity:${entryId}:assistant`,
            at,
          })
        }
        for (let i = 0; i < rawToolCalls.length; i++) {
          const call = asRecord(rawToolCalls[i])
          if (!call) continue
          const rawToolName = asString(call.name) ?? asString(call.toolName) ?? asString(call.tool_name) ?? 'tool'
          const explicitCallId =
            asString(call.id) ?? asString(call.call_id) ?? asString(call.tool_call_id) ?? asString(call.toolCallId)
          const toolCallId = explicitCallId ?? `${entryId}:tc:${i}`
          let rawInput =
            call.args !== undefined
              ? call.args
              : call.arguments !== undefined
                ? call.arguments
                : call.input !== undefined
                  ? call.input
                  : {}
          let toolName = rawToolName
          // Unwrap Antigravity's `call_mcp_tool` wrapper so MCP tool calls record their actual tool name and arguments.
          if (rawToolName === 'call_mcp_tool') {
            const argsRec = asRecord(rawInput)
            const mcpToolName =
              asString(argsRec?.ToolName) ?? asString(argsRec?.toolName) ?? asString(argsRec?.tool_name)
            const mcpServerName =
              asString(argsRec?.ServerName) ?? asString(argsRec?.serverName) ?? asString(argsRec?.server_name)
            if (mcpToolName) {
              toolName = mcpServerName ? `mcp:${mcpServerName}/${mcpToolName}` : `mcp:${mcpToolName}`
              if (argsRec?.Arguments !== undefined) rawInput = argsRec.Arguments
              else if (argsRec?.arguments !== undefined) rawInput = argsRec.arguments
              else if (argsRec?.args !== undefined) rawInput = argsRec.args
            }
          }
          pendingToolCalls.push({ toolCallId, toolName })
          items.push({
            kind: 'tool_call',
            role: 'assistant',
            toolName,
            toolCallId,
            input: stringifyToolValue(rawInput),
            turnId,
            sourceKey: `antigravity:tool_call:${toolCallId}`,
            at,
          })
        }
        continue
      }

      // Dedicated Antigravity MCP tool step format (when emitted as its own step type).
      if (normalizedType === 'MCP_TOOL' || normalizedType === 'CALL_MCP_TOOL') {
        const mcpServer =
          asString(entry.server_name) ?? asString(entry.serverName) ?? asString(entry.ServerName)
        const mcpTool =
          asString(entry.tool_name) ?? asString(entry.toolName) ?? asString(entry.ToolName) ?? asString(entry.name) ?? 'mcp_tool'
        const toolName = mcpServer ? `mcp:${mcpServer}/${mcpTool}` : `mcp:${mcpTool}`
        const toolCallId =
          asString(entry.tool_call_id) ?? asString(entry.toolCallId) ?? asString(entry.call_id) ?? entryId
        const rawInput = entry.arguments ?? entry.Arguments ?? entry.args ?? entry.input ?? {}
        items.push({
          kind: 'tool_call',
          role: 'assistant',
          toolName,
          toolCallId,
          input: stringifyToolValue(rawInput),
          turnId,
          sourceKey: `antigravity:tool_call:${toolCallId}`,
          at,
        })
        const rawOutput =
          entry.output !== undefined
            ? entry.output
            : entry.result !== undefined
              ? entry.result
              : entry.content !== undefined
                ? entry.content
                : entry.response
        if (rawOutput !== undefined || entry.error !== undefined) {
          const errRec = asRecord(entry.error)
          const explicitError = nonEmptyString(errRec?.message) ?? nonEmptyString(entry.error)
          const entryStatus = asString(entry.status)?.toUpperCase() ?? null
          const isError = Boolean(
            entry.is_error === true ||
              entry.isError === true ||
              entryStatus === 'ERROR' ||
              entryStatus === 'FAILED' ||
              explicitError,
          )
          const output = extractToolResultOutput(rawOutput ?? '')
          items.push({
            kind: 'tool_result',
            role: 'tool',
            toolName,
            toolCallId,
            output,
            isError,
            status: isError ? 'error' : 'done',
            error: explicitError ?? (isError && output ? output : null),
            turnId,
            sourceKey: `antigravity:tool_result:${toolCallId}`,
            at,
          })
        }
        continue
      }

      // Current Antigravity CLI step format: GENERIC tool outputs (never misclassified as assistant prose).
      if (normalizedType === 'GENERIC') {
        const explicitCallId = asString(entry.tool_call_id) ?? asString(entry.toolCallId) ?? asString(entry.call_id)
        const rawEntryToolName = asString(entry.tool_name) ?? asString(entry.toolName) ?? asString(entry.name)
        let pairedCall: PendingTranscriptToolCall | undefined
        if (explicitCallId) {
          const matchIdx = pendingToolCalls.findIndex((c) => c.toolCallId === explicitCallId)
          if (matchIdx >= 0) {
            pairedCall = pendingToolCalls.splice(matchIdx, 1)[0]
          }
        } else if (pendingToolCalls.length > 0) {
          if (rawEntryToolName) {
            const matchIdx = pendingToolCalls.findIndex(
              (c) =>
                c.toolName === rawEntryToolName ||
                (rawEntryToolName === 'call_mcp_tool' && c.toolName.startsWith('mcp:')),
            )
            if (matchIdx >= 0) {
              pairedCall = pendingToolCalls.splice(matchIdx, 1)[0]
            }
          }
          if (!pairedCall) {
            pairedCall = pendingToolCalls.shift()
          }
        }
        const toolCallId = explicitCallId ?? pairedCall?.toolCallId ?? entryId
        const toolName =
          pairedCall?.toolName && (!rawEntryToolName || rawEntryToolName === 'call_mcp_tool')
            ? pairedCall.toolName
            : rawEntryToolName ?? pairedCall?.toolName ?? null
        const exitCode =
          typeof entry.exit_code === 'number' && Number.isFinite(entry.exit_code)
            ? entry.exit_code
            : typeof entry.exitCode === 'number' && Number.isFinite(entry.exitCode)
              ? entry.exitCode
              : null
        const entryStatus = asString(entry.status)?.toUpperCase() ?? null
        const errRec = asRecord(entry.error)
        const explicitError = nonEmptyString(errRec?.message) ?? nonEmptyString(entry.error)
        const isAborted = entryStatus === 'CANCELLED' || entryStatus === 'CANCELED' || entryStatus === 'ABORTED'
        const isError = Boolean(
          entry.is_error === true ||
            entry.isError === true ||
            (exitCode !== null && exitCode !== 0) ||
            entryStatus === 'ERROR' ||
            entryStatus === 'FAILED' ||
            explicitError,
        )
        const status: CliAgentMessageStatus = isAborted ? 'aborted' : isError ? 'error' : 'done'
        const rawOutput =
          entry.content !== undefined
            ? entry.content
            : entry.output !== undefined
              ? entry.output
              : entry.result !== undefined
                ? entry.result
                : entry.response !== undefined
                  ? entry.response
                  : ''
        const output = extractToolResultOutput(rawOutput)
        const error =
          explicitError ??
          (exitCode !== null && exitCode !== 0
            ? `Command exited with code ${exitCode}`
            : isError && output
              ? output
              : null)
        items.push({
          kind: 'tool_result',
          role: 'tool',
          toolName,
          toolCallId,
          output,
          isError,
          status,
          error,
          turnId,
          sourceKey: `antigravity:tool_result:${explicitCallId ?? entryId}`,
          at,
        })
        continue
      }

      // Handle flat Antigravity step/log shapes (toolCall, toolResult, thinking, response).
      if (normalizedType === 'TOOL_CALL' || normalizedType === 'TOOL_USE' || (!role && asRecord(entry.toolCall))) {
        const tc = asRecord(entry.toolCall) ?? entry
        const toolCallId = asString(tc.id) ?? asString(tc.toolCallId) ?? asString(entry.toolCallId)
        const toolName = asString(tc.name) ?? asString(tc.toolName) ?? 'tool'
        items.push({
          kind: 'tool_call',
          role: 'assistant',
          toolName,
          toolCallId,
          input: stringifyToolValue(tc.args ?? tc.arguments ?? tc.input ?? {}),
          turnId,
          sourceKey: `antigravity:tool_call:${toolCallId ?? entryId}`,
          at,
        })
        continue
      }
      if (normalizedType === 'TOOL_RESULT' || normalizedType === 'TOOL_RESPONSE' || (!role && asRecord(entry.toolResult))) {
        const tr = asRecord(entry.toolResult) ?? entry
        const toolCallId = asString(tr.id) ?? asString(tr.toolCallId) ?? asString(entry.toolCallId)
        const toolName = asString(tr.name) ?? asString(tr.toolName)
        const errMsg = nonEmptyString(tr.error) ?? nonEmptyString(entry.error)
        const isError = Boolean(tr.isError ?? tr.is_error ?? errMsg)
        const output = extractToolResultOutput(tr.output ?? tr.response ?? tr.result ?? tr.content ?? '')
        items.push({
          kind: 'tool_result',
          role: 'tool',
          toolName,
          toolCallId,
          output,
          isError,
          status: isError ? 'error' : 'done',
          error: errMsg ?? (isError && output ? output : null),
          turnId,
          sourceKey: `antigravity:tool_result:${toolCallId ?? entryId}`,
          at,
        })
        continue
      }
      if (normalizedType === 'THINKING' || normalizedType === 'THOUGHT') {
        const thought = asString(entry.thinking) ?? asString(entry.thought) ?? asString(entry.text) ?? ''
        if (thought) {
          items.push({
            kind: 'thinking',
            role: 'assistant',
            text: thought,
            turnId,
            sourceKey: `antigravity:${entryId}:thinking`,
            at,
          })
        }
        continue
      }

      // Gemini/Antigravity structured `parts` or `content` array.
      const msg = asRecord(entry.message) ?? entry
      const parts = Array.isArray(msg.parts) ? msg.parts : Array.isArray(msg.content) ? msg.content : null
      const effectiveRole = role ?? (entryType === 'user' ? 'user' : entryType === 'assistant' || entryType === 'model' ? 'assistant' : null)
      if (parts && effectiveRole) {
        if (effectiveRole === 'user') {
          const userTexts: string[] = []
          for (let i = 0; i < parts.length; i++) {
            const p = asRecord(parts[i])
            if (!p) continue
            const fr = asRecord(p.functionResponse)
            if (fr) {
              const toolCallId = asString(fr.id) ?? asString(p.id)
              const toolName = asString(fr.name)
              const responseObj = asRecord(fr.response)
              const errMsg = nonEmptyString(responseObj?.error)
              const isError = Boolean(errMsg || responseObj?.isError === true)
              const output = extractToolResultOutput(responseObj?.output ?? responseObj?.result ?? fr.response)
              items.push({
                kind: 'tool_result',
                role: 'tool',
                toolName,
                toolCallId,
                output,
                isError,
                status: isError ? 'error' : 'done',
                error: errMsg ?? (isError && output ? output : null),
                turnId,
                sourceKey: `antigravity:tool_result:${toolCallId ?? `${entryId}:${i}`}`,
                at,
              })
            } else if (typeof p.text === 'string') {
              userTexts.push(p.text)
            }
          }
          if (userTexts.length > 0) {
            const combined = userTexts.join('\n')
            if (combined) {
              turnId = entryId
              items.push({
                kind: 'user_message',
                role: 'user',
                text: combined,
                turnId,
                sourceKey: `antigravity:${entryId}:user`,
                at,
              })
            }
          }
          continue
        }
        turnId = parseRoleMessageEntry('antigravity', entryId, effectiveRole, parts, msg, at, turnId, items)
        continue
      }

      if (effectiveRole) {
        const text = asString(msg.content) ?? asString(msg.text) ?? asString(msg.response) ?? ''
        turnId = parseRoleMessageEntry('antigravity', entryId, effectiveRole, text, msg, at, turnId, items)
      }
    }

    return { items, nextLineIndex: lineIndex, nextTurnId: turnId, nextPendingToolCalls: pendingToolCalls, parseErrors }
  },
}

/** pi session JSONL adapter (`SessionManager` JSONL format). */
const piAdapter: TranscriptAdapter = {
  harnessId: 'pi',
  parserVersion: TRANSCRIPT_PARSER_VERSIONS.pi,
  parseLines(lines, context) {
    const items: CanonicalTimelineItem[] = []
    const parseErrors: string[] = []
    let turnId = context.initialTurnId
    let lineIndex = context.startLineIndex

    for (const rawLine of lines) {
      const idx = lineIndex++
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (error) {
        parseErrors.push(`line ${idx + 1}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const entry = asRecord(parsed)
      if (!entry) continue
      const entryType = asString(entry.type)
      if (entryType !== 'message') continue
      const message = asRecord(entry.message)
      if (!message) continue
      const role = asString(message.role)
      if (!role || isExcludedRole(role)) continue
      const entryId = asString(entry.id) ?? `line:${idx}`
      const at = parseTimestamp(entry.timestamp ?? message.timestamp, context.fallbackTimestamp)
      turnId = parseRoleMessageEntry('pi', entryId, role, message.content, message, at, turnId, items)
    }

    return { items, nextLineIndex: lineIndex, nextTurnId: turnId, parseErrors }
  },
}

/** OpenCode transcript / event-stream JSONL adapter. */
const opencodeAdapter: TranscriptAdapter = {
  harnessId: 'opencode',
  parserVersion: TRANSCRIPT_PARSER_VERSIONS.opencode,
  parseLines(lines, context) {
    const items: CanonicalTimelineItem[] = []
    const parseErrors: string[] = []
    let turnId = context.initialTurnId
    let lineIndex = context.startLineIndex
    const toolNames = new Map<string, string>()

    for (const rawLine of lines) {
      const idx = lineIndex++
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (error) {
        parseErrors.push(`line ${idx + 1}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const entry = asRecord(parsed)
      if (!entry) continue
      const entryId = asString(entry.id) ?? `line:${idx}`
      const at = parseTimestamp(entry.timestamp ?? entry.at, context.fallbackTimestamp)

      // OpenCode event-stream JSONL shape: `{ type: 'session.*', data: { ... } }`
      const eventType = asString(entry.type)
      const data = asRecord(entry.data)
      if (eventType && data) {
        if (eventType === 'session.inbox.enqueued') {
          const item = asRecord(data.item)
          const itemPayload = asRecord(item?.payload)
          if (item?.type === 'user' && typeof itemPayload?.text === 'string' && itemPayload.text) {
            turnId = asString(item.id) ?? entryId
            items.push({
              kind: 'user_message',
              role: 'user',
              text: itemPayload.text,
              turnId,
              sourceKey: `opencode:${turnId}:user`,
              at,
            })
          }
          continue
        }
        if (eventType === 'session.tool.input.started') {
          const id = asString(data.id)
          const name = asString(data.name)
          if (id && name) toolNames.set(id, name)
          continue
        }
        if (eventType === 'session.tool.called') {
          const toolCallId = asString(data.id)
          const toolName = (toolCallId ? toolNames.get(toolCallId) : null) ?? asString(data.name) ?? 'tool'
          items.push({
            kind: 'tool_call',
            role: 'assistant',
            toolName,
            toolCallId,
            input: stringifyToolValue(data.input ?? {}),
            turnId,
            sourceKey: `opencode:tool_call:${toolCallId ?? entryId}`,
            at,
          })
          continue
        }
        if (
          eventType === 'session.tool.succeeded' ||
          eventType === 'session.tool.completed' ||
          eventType === 'session.tool.result' ||
          eventType === 'session.tool.output' ||
          eventType === 'session.tool.failed' ||
          eventType === 'session.tool.errored'
        ) {
          const toolCallId = asString(data.id) ?? asString(data.callID)
          const toolName = (toolCallId ? toolNames.get(toolCallId) : null) ?? asString(data.name)
          const errRec = asRecord(data.error)
          const errMsg = nonEmptyString(errRec?.message) ?? nonEmptyString(data.error)
          const isError =
            eventType === 'session.tool.failed' ||
            eventType === 'session.tool.errored' ||
            Boolean(data.isError ?? data.is_error ?? errMsg)
          const output = stringifyToolValue(data.output ?? data.result ?? data.content ?? '')
          items.push({
            kind: 'tool_result',
            role: 'tool',
            toolName,
            toolCallId,
            output,
            isError,
            status: isError ? 'error' : 'done',
            error: errMsg ?? (isError && output ? output : null),
            turnId,
            sourceKey: `opencode:tool_result:${toolCallId ?? entryId}`,
            at,
          })
          continue
        }
        if (eventType === 'session.reasoning.ended' || eventType === 'session.thinking.ended') {
          const text = asString(data.text) ?? asString(data.reasoning) ?? ''
          if (text) {
            items.push({
              kind: 'thinking',
              role: 'assistant',
              text,
              turnId,
              sourceKey: `opencode:${entryId}:thinking`,
              at,
            })
          }
          continue
        }
        if (eventType === 'session.text.ended') {
          const text = asString(data.text) ?? ''
          if (text) {
            items.push({
              kind: 'assistant_message',
              role: 'assistant',
              text,
              turnId,
              sourceKey: `opencode:${entryId}:assistant`,
              at,
            })
          }
          continue
        }
        if (eventType === 'session.execution.succeeded' || eventType === 'session.execution.interrupted' || eventType === 'session.execution.failed') {
          const status: CliAgentTurnStatus =
            eventType === 'session.execution.succeeded'
              ? 'done'
              : eventType === 'session.execution.interrupted'
                ? 'aborted'
                : 'failed'
          const errRec = asRecord(data.error)
          const error = nonEmptyString(errRec?.message) ?? nonEmptyString(data.error)
          items.push({
            kind: 'turn_completed',
            turnId,
            status,
            error,
            sourceKey: `opencode:turn:${entryId}`,
            at,
          })
          continue
        }
        continue
      }

      // OpenCode stored message shape: `{ info: { id, role, time }, parts: [...] }`
      const info = asRecord(entry.info)
      const parts = Array.isArray(entry.parts) ? entry.parts : null
      if (info && parts) {
        const role = asString(info.role)
        if (!role || isExcludedRole(role)) continue
        const msgId = asString(info.id) ?? entryId
        const timeRec = asRecord(info.time)
        const msgAt = parseTimestamp(timeRec?.created ?? entry.timestamp, context.fallbackTimestamp)
        if (role === 'user') {
          const text = parts
            .map((p) => {
              const rec = asRecord(p)
              return rec?.type === 'text' && typeof rec.text === 'string' ? rec.text : ''
            })
            .filter(Boolean)
            .join('\n')
          if (text) {
            turnId = msgId
            items.push({
              kind: 'user_message',
              role: 'user',
              text,
              turnId,
              sourceKey: `opencode:${msgId}:user`,
              at: msgAt,
            })
          }
          continue
        }
        if (role === 'assistant') {
          const hasTool = parts.some((p) => asRecord(p)?.type === 'tool')
          for (let i = 0; i < parts.length; i++) {
            const p = asRecord(parts[i])
            if (!p) continue
            const partId = asString(p.id) ?? `${msgId}:${i}`
            if (p.type === 'reasoning' && typeof p.text === 'string' && p.text) {
              items.push({
                kind: 'thinking',
                role: 'assistant',
                text: p.text,
                turnId,
                sourceKey: `opencode:${partId}:thinking`,
                at: msgAt,
              })
            } else if (p.type === 'text' && typeof p.text === 'string' && p.text) {
              items.push({
                kind: 'assistant_message',
                role: 'assistant',
                text: p.text,
                intermediate: hasTool,
                turnId,
                sourceKey: `opencode:${partId}:assistant`,
                at: msgAt,
              })
            } else if (p.type === 'tool') {
              const toolCallId = asString(p.callID) ?? asString(p.id) ?? partId
              const toolName = asString(p.tool) ?? asString(p.name) ?? 'tool'
              const state = asRecord(p.state)
              items.push({
                kind: 'tool_call',
                role: 'assistant',
                toolName,
                toolCallId,
                input: stringifyToolValue(state?.input ?? p.input ?? {}),
                turnId,
                sourceKey: `opencode:tool_call:${toolCallId}`,
                at: msgAt,
              })
              if (state && (state.status === 'completed' || state.status === 'error')) {
                const isError = state.status === 'error'
                const output = stringifyToolValue(state.output ?? '')
                const errMsg = nonEmptyString(state.error)
                items.push({
                  kind: 'tool_result',
                  role: 'tool',
                  toolName,
                  toolCallId,
                  output,
                  isError,
                  status: isError ? 'error' : 'done',
                  error: errMsg ?? (isError && output ? output : null),
                  turnId,
                  sourceKey: `opencode:tool_result:${toolCallId}`,
                  at: msgAt,
                })
              }
            }
          }
        }
        continue
      }

      // Generic role-based JSONL fallback.
      const role = asString(entry.role)
      if (role) {
        turnId = parseRoleMessageEntry('opencode', entryId, role, entry.content, entry, at, turnId, items)
      }
    }

    return { items, nextLineIndex: lineIndex, nextTurnId: turnId, parseErrors }
  },
}

const ADAPTER_REGISTRY: ReadonlyMap<string, TranscriptAdapter> = new Map<string, TranscriptAdapter>([
  [claudeAdapter.harnessId, claudeAdapter],
  [codexAdapter.harnessId, codexAdapter],
  [copilotAdapter.harnessId, copilotAdapter],
  [cursorAdapter.harnessId, cursorAdapter],
  [antigravityAdapter.harnessId, antigravityAdapter],
  [piAdapter.harnessId, piAdapter],
  [opencodeAdapter.harnessId, opencodeAdapter],
])

const genericAdapter: TranscriptAdapter = {
  harnessId: 'custom',
  parserVersion: TRANSCRIPT_PARSER_VERSIONS.custom,
  parseLines(lines, context) {
    return cursorAdapter.parseLines(lines, context)
  },
}

/** Return the list of registered native harness transcript adapter IDs. */
export function listRegisteredTranscriptAdapters(): readonly string[] {
  return [...ADAPTER_REGISTRY.keys()]
}

/** Look up the transcript adapter for `harnessId`, falling back to the generic role-based JSONL adapter. */
export function getTranscriptAdapter(harnessId: string): TranscriptAdapter {
  return ADAPTER_REGISTRY.get(harnessId) ?? genericAdapter
}

/** Return the current transcript parser version for `harnessId`. */
export function getTranscriptParserVersion(harnessId: string): number {
  return getTranscriptAdapter(harnessId).parserVersion
}

/**
 * Extract a native transcript file path from a raw hook payload, if present.
 * Inspects `transcript_path`, `transcriptPath`, and Antigravity's `artifactDirectoryPath`.
 */
export function extractTranscriptPathFromHook(note: Record<string, unknown>, harnessId?: string): string | null {
  const candidates = [note.transcript_path, note.transcriptPath]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      const trimmed = candidate.trim()
      const adapter = harnessId ? getTranscriptAdapter(harnessId) : undefined
      return adapter?.resolveTranscriptPath ? adapter.resolveTranscriptPath(trimmed) : trimmed
    }
  }
  const artifactDir = asString(note.artifactDirectoryPath)?.trim()
  if (artifactDir) {
    const fullPath = path.join(artifactDir, '.system_generated', 'logs', 'transcript_full.jsonl')
    if (existsSync(fullPath)) return fullPath
    const compactPath = path.join(artifactDir, '.system_generated', 'logs', 'transcript.jsonl')
    if (existsSync(compactPath)) return compactPath
  }
  return null
}

/**
 * Incrementally read and parse newly appended JSONL lines from a transcript file,
 * starting at `watermark.byteOffset`.
 *
 * Safely leaves incomplete trailing lines unread while live (`isFinal = false`),
 * resets to byte 0 if the file shrank/rotated, and avoids reading unchanged files.
 */
export async function readTranscriptIncremental(
  harnessId: string,
  reportedPath: string,
  watermark: TranscriptWatermark,
  options: { isFinal?: boolean; now?: () => number } = {},
): Promise<TranscriptReadChunkResult> {
  const now = options.now ?? Date.now
  const adapter = getTranscriptAdapter(harnessId)
  const resolvedPath = adapter.resolveTranscriptPath ? adapter.resolveTranscriptPath(reportedPath) : reportedPath

  let size: number
  try {
    const st = await fs.stat(resolvedPath)
    if (!st.isFile()) {
      return {
        status: 'error',
        resolvedPath,
        items: [],
        nextByteOffset: watermark.byteOffset,
        nextLineCount: watermark.lineCount,
        nextTurnId: watermark.lastTurnId,
        parseErrors: [],
        error: `Transcript path is not a regular file: ${resolvedPath}`,
      }
    }
    size = st.size
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      return {
        status: 'missing',
        resolvedPath,
        items: [],
        nextByteOffset: watermark.byteOffset,
        nextLineCount: watermark.lineCount,
        nextTurnId: watermark.lastTurnId,
        parseErrors: [],
      }
    }
    return {
      status: 'error',
      resolvedPath,
      items: [],
      nextByteOffset: watermark.byteOffset,
      nextLineCount: watermark.lineCount,
      nextTurnId: watermark.lastTurnId,
      parseErrors: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }

  let byteOffset = watermark.byteOffset
  let lineCount = watermark.lineCount
  let lastTurnId = watermark.lastTurnId
  let pendingToolCalls = watermark.pendingToolCalls ? [...watermark.pendingToolCalls] : undefined

  // File was truncated or replaced (or switched from compact to full transcript).
  if (size < byteOffset) {
    byteOffset = 0
    lineCount = 0
    lastTurnId = null
    pendingToolCalls = []
  }
  if (size === byteOffset) {
    return {
      status: 'unchanged',
      resolvedPath,
      items: [],
      nextByteOffset: byteOffset,
      nextLineCount: lineCount,
      nextTurnId: lastTurnId,
      ...(pendingToolCalls ? { nextPendingToolCalls: pendingToolCalls } : {}),
      parseErrors: [],
    }
  }

  let buffer: Buffer
  try {
    const length = size - byteOffset
    const handle = await fs.open(resolvedPath, 'r')
    try {
      buffer = Buffer.allocUnsafe(length)
      let total = 0
      while (total < length) {
        const { bytesRead } = await handle.read(buffer, total, length - total, byteOffset + total)
        if (bytesRead <= 0) break
        total += bytesRead
      }
      if (total < length) buffer = buffer.subarray(0, total)
    } finally {
      await handle.close()
    }
  } catch (error) {
    return {
      status: 'error',
      resolvedPath,
      items: [],
      nextByteOffset: byteOffset,
      nextLineCount: lineCount,
      nextTurnId: lastTurnId,
      parseErrors: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }

  const lastNewline = buffer.lastIndexOf(0x0a)
  let consumedBytes = 0
  if (lastNewline >= 0) {
    consumedBytes = lastNewline + 1
  }
  const trailing = buffer.subarray(consumedBytes)
  const trailingStr = trailing.toString('utf8').trim()
  if (trailingStr.length > 0) {
    let trailingComplete = false
    try {
      JSON.parse(trailingStr)
      trailingComplete = true
    } catch {
      trailingComplete = Boolean(options.isFinal)
    }
    if (trailingComplete) {
      consumedBytes = buffer.length
    }
  } else if (trailing.length > 0) {
    // Only trailing whitespace after newline; safe to advance past it.
    consumedBytes = buffer.length
  }

  if (consumedBytes === 0) {
    return {
      status: 'unchanged',
      resolvedPath,
      items: [],
      nextByteOffset: byteOffset,
      nextLineCount: lineCount,
      nextTurnId: lastTurnId,
      ...(pendingToolCalls ? { nextPendingToolCalls: pendingToolCalls } : {}),
      parseErrors: [],
    }
  }

  const chunkText = buffer.subarray(0, consumedBytes).toString('utf8')
  const rawLines = chunkText.split(/\r?\n/)
  // Drop the empty trailing element produced by a final newline so lineCount stays exact.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop()
  }

  const parsed = adapter.parseLines(rawLines, {
    startLineIndex: lineCount,
    initialTurnId: lastTurnId,
    fallbackTimestamp: now(),
    ...(pendingToolCalls ? { pendingToolCalls } : {}),
  })

  const nonEmptyLines = rawLines.filter((line) => line.trim().length > 0).length
  const allUnparseable = nonEmptyLines > 0 && parsed.parseErrors.length >= nonEmptyLines && parsed.items.length === 0

  return {
    status: allUnparseable ? 'error' : 'ok',
    resolvedPath,
    items: parsed.items,
    nextByteOffset: byteOffset + consumedBytes,
    nextLineCount: parsed.nextLineIndex,
    nextTurnId: parsed.nextTurnId,
    ...(parsed.nextPendingToolCalls !== undefined ? { nextPendingToolCalls: parsed.nextPendingToolCalls } : {}),
    readFromStart: byteOffset === 0,
    parseErrors: parsed.parseErrors,
    ...(allUnparseable ? { error: `Failed to parse transcript ${resolvedPath}: ${parsed.parseErrors[0]}` } : {}),
  }
}

/** Resolve the canonical event name of a raw hook payload across Claude, Cursor, Antigravity, Copilot, pi, and OpenCode. */
function resolveHookEventName(note: Record<string, unknown>): string {
  if (typeof note.hook_event_name === 'string') return note.hook_event_name
  if (typeof note.hookEventName === 'string') return note.hookEventName
  if ('terminationReason' in note || 'fullyIdle' in note) return 'Stop'
  if (asRecord(note.toolCall)) return 'error' in note ? 'PostToolUse' : 'PreToolUse'
  if (typeof note.invocationNum === 'number') return 'PreInvocation'
  if (typeof note.conversationId === 'string') return 'SessionStart'
  return ''
}

/**
 * Extract canonical conversation items directly from a lossless hook/plugin payload.
 * Used as the primary capture path for `opencode` (standalone event stream) and as
 * a graceful fallback for harnesses whose transcript file is unavailable or unparseable.
 */
export function extractItemsFromHookPayload(
  harnessId: string,
  note: Record<string, unknown>,
  state: HookFallbackState,
  at: number,
): CanonicalTimelineItem[] {
  const eventName = resolveHookEventName(note)
  if (!eventName) return []
  const items: CanonicalTimelineItem[] = []
  const eventId = asString(note.event_id) ?? asString(note.uuid) ?? `seq:${++state.itemSeq}`

  switch (eventName) {
    case 'UserPromptSubmit':
    case 'beforeSubmitPrompt':
    case 'PreInvocation': {
      if (note.status_only === true) return []
      const text =
        eventName === 'PreInvocation'
          ? asString(note.lastUserInput) ?? ''
          : asString(note.prompt) ?? ''
      if (!text.trim()) return []
      state.turnSeq += 1
      const turnId = `hook-turn-${state.turnSeq}`
      state.currentTurnId = turnId
      items.push({
        kind: 'user_message',
        role: 'user',
        text,
        turnId,
        sourceKey: `hook:${harnessId}:${eventId}:user`,
        at,
      })
      return items
    }

    case 'AgentThinking': {
      const text = asString(note.text) ?? ''
      if (!text) return []
      items.push({
        kind: 'thinking',
        role: 'assistant',
        text,
        turnId: state.currentTurnId,
        sourceKey: `hook:${harnessId}:${eventId}:thinking`,
        at,
      })
      return items
    }

    case 'AgentAssistantMessage': {
      const text = asString(note.text) ?? ''
      if (!text) return []
      items.push({
        kind: 'assistant_message',
        role: 'assistant',
        text,
        ...(note.intermediate === true ? { intermediate: true } : {}),
        turnId: state.currentTurnId,
        sourceKey: `hook:${harnessId}:${eventId}:assistant`,
        at,
      })
      return items
    }

    case 'PreToolUse': {
      const agyTool = asRecord(note.toolCall)
      const toolName =
        asString(note.raw_tool_name) ??
        asString(note.tool_name) ??
        asString(agyTool?.name) ??
        'tool'
      const toolCallId =
        asString(note.tool_call_id) ??
        asString(note.tool_use_id) ??
        asString(agyTool?.id)
      const rawInput =
        note.full_tool_input !== undefined
          ? note.full_tool_input
          : note.tool_input !== undefined
            ? note.tool_input
            : agyTool?.args ?? {}
      if (toolCallId) state.seenToolCallIds.add(toolCallId)
      items.push({
        kind: 'tool_call',
        role: 'assistant',
        toolName,
        toolCallId,
        input: stringifyToolValue(rawInput),
        turnId: state.currentTurnId,
        sourceKey: `hook:${harnessId}:tool_call:${toolCallId ?? eventId}`,
        at,
      })
      return items
    }

    case 'PostToolUse':
    case 'postToolUse':
    case 'PostToolUseFailure': {
      const agyTool = asRecord(note.toolCall)
      const toolName =
        asString(note.raw_tool_name) ??
        asString(note.tool_name) ??
        asString(agyTool?.name)
      const toolCallId =
        asString(note.tool_call_id) ??
        asString(note.tool_use_id) ??
        asString(agyTool?.id)
      const rawInput =
        note.full_tool_input !== undefined
          ? note.full_tool_input
          : note.tool_input !== undefined
            ? note.tool_input
            : agyTool?.args
      // For Cursor (`postToolUse` without `preToolUse`) or harnesses that skipped `PreToolUse`,
      // synthesize the paired `tool_call` before the `tool_result` so tool inputs are never dropped.
      if (toolName && (!toolCallId || !state.seenToolCallIds.has(toolCallId)) && (eventName === 'postToolUse' || rawInput !== undefined)) {
        if (toolCallId) state.seenToolCallIds.add(toolCallId)
        items.push({
          kind: 'tool_call',
          role: 'assistant',
          toolName,
          toolCallId,
          input: stringifyToolValue(rawInput ?? {}),
          turnId: state.currentTurnId,
          sourceKey: `hook:${harnessId}:tool_call:${toolCallId ?? eventId}`,
          at,
        })
      }
      const errRec = asRecord(note.error)
      const errMsg = nonEmptyString(errRec?.message) ?? nonEmptyString(note.error)
      const isError = Boolean(
        eventName === 'PostToolUseFailure' ||
          note.is_error === true ||
          note.isError === true ||
          errMsg,
      )
      const rawOutput =
        note.tool_output !== undefined
          ? note.tool_output
          : note.tool_response !== undefined
            ? note.tool_response
            : note.result !== undefined
              ? note.result
              : note.output !== undefined
                ? note.output
                : ''
      const output = extractToolResultOutput(rawOutput)
      items.push({
        kind: 'tool_result',
        role: 'tool',
        toolName,
        toolCallId,
        output,
        isError,
        status: isError ? 'error' : 'done',
        error: errMsg ?? (isError && output ? output : null),
        turnId: state.currentTurnId,
        sourceKey: `hook:${harnessId}:tool_result:${toolCallId ?? eventId}`,
        at,
      })
      return items
    }

    case 'Stop':
    case 'stop': {
      const turnStatus: CliAgentTurnStatus =
        note.turn_status === 'aborted' || note.status === 'aborted'
          ? 'aborted'
          : note.turn_status === 'failed' || note.status === 'error' || note.terminationReason === 'error' || nonEmptyString(note.error)
            ? 'failed'
            : 'done'
      const lastMessage = asString(note.last_assistant_message) ?? ''
      if (lastMessage && note.assistant_already_emitted !== true && turnStatus !== 'aborted') {
        items.push({
          kind: 'assistant_message',
          role: 'assistant',
          text: lastMessage,
          intermediate: false,
          turnId: state.currentTurnId,
          sourceKey: `hook:${harnessId}:${eventId}:assistant`,
          at,
        })
      }
      const errRec = asRecord(note.error)
      const error = nonEmptyString(errRec?.message) ?? nonEmptyString(note.error)
      items.push({
        kind: 'turn_completed',
        turnId: state.currentTurnId,
        status: turnStatus,
        error,
        sourceKey: `hook:${harnessId}:${eventId}:turn_completed`,
        at,
      })
      return items
    }

    case 'StopFailure':
    case 'ErrorOccurred': {
      const errRec = asRecord(note.error)
      const parts = [
        nonEmptyString(errRec?.message) ?? nonEmptyString(note.error),
        nonEmptyString(note.error_details),
      ].filter((part): part is string => Boolean(part))
      items.push({
        kind: 'turn_completed',
        turnId: state.currentTurnId,
        status: 'failed',
        error: parts.join(': ') || 'The turn failed',
        sourceKey: `hook:${harnessId}:${eventId}:turn_completed`,
        at,
      })
      return items
    }

    default:
      return []
  }
}

/**
 * Extract an `agent_turn_completed` canonical item from a terminal turn-ending
 * hook payload (`Stop`, `stop`, `StopFailure`, `ErrorOccurred`), or `null` when
 * the hook does not represent turn completion (e.g. background tasks still running).
 */
export function extractTurnCompletedFromHook(
  harnessId: string,
  note: Record<string, unknown>,
  turnId: string | null,
  at: number,
  seq = 0,
): Extract<CanonicalTimelineItem, { kind: 'turn_completed' }> | null {
  const eventName = resolveHookEventName(note)
  const eventId = asString(note.event_id) ?? asString(note.uuid) ?? `${at}:${seq}`
  if (eventName === 'Stop' || eventName === 'stop') {
    const bgTasks = Array.isArray(note.background_tasks) ? note.background_tasks.length : 0
    if (bgTasks > 0 || note.fullyIdle === false) return null
    const errRec = asRecord(note.error)
    const error = nonEmptyString(errRec?.message) ?? nonEmptyString(note.error)
    const status: CliAgentTurnStatus =
      note.turn_status === 'aborted' || note.status === 'aborted'
        ? 'aborted'
        : note.turn_status === 'failed' || note.status === 'error' || note.terminationReason === 'error' || Boolean(error)
          ? 'failed'
          : 'done'
    return {
      kind: 'turn_completed',
      turnId,
      status,
      error,
      sourceKey: `hook-turn:${harnessId}:${turnId ?? 'none'}:${status}:${eventId}`,
      at,
    }
  }
  if (eventName === 'StopFailure' || eventName === 'ErrorOccurred') {
    const errRec = asRecord(note.error)
    const parts = [
      nonEmptyString(errRec?.message) ?? nonEmptyString(note.error),
      nonEmptyString(note.error_details),
    ].filter((part): part is string => Boolean(part))
    return {
      kind: 'turn_completed',
      turnId,
      status: 'failed',
      error: parts.join(': ') || 'The turn failed',
      sourceKey: `hook-turn:${harnessId}:${turnId ?? 'none'}:failed:${eventId}`,
      at,
    }
  }
  return null
}

/** Convert a `CanonicalTimelineItem` into a persisted `cli_agent` event payload for `OpengitDb.appendEvents()`. */
export function canonicalItemToAppendEvent(item: CanonicalTimelineItem): AppendEventInput {
  switch (item.kind) {
    case 'user_message': {
      const payload: AgentUserMessagePayload = {
        text: item.text,
        turnId: item.turnId,
        sourceKey: item.sourceKey,
      }
      return { type: 'agent_user_message', payload: { ...payload }, at: item.at }
    }
    case 'assistant_message': {
      const payload: AgentAssistantMessagePayload = {
        text: item.text,
        turnId: item.turnId,
        ...(item.intermediate !== undefined ? { intermediate: item.intermediate } : {}),
        sourceKey: item.sourceKey,
      }
      return { type: 'agent_assistant_message', payload: { ...payload }, at: item.at }
    }
    case 'thinking': {
      const payload: AgentThinkingPayload = {
        text: item.text,
        turnId: item.turnId,
        sourceKey: item.sourceKey,
      }
      return { type: 'agent_thinking', payload: { ...payload }, at: item.at }
    }
    case 'tool_call': {
      const payload: AgentToolCallPayload = {
        toolName: item.toolName,
        toolCallId: item.toolCallId,
        input: item.input,
        turnId: item.turnId,
        sourceKey: item.sourceKey,
      }
      return { type: 'agent_tool_call', payload: { ...payload }, at: item.at }
    }
    case 'tool_result': {
      const payload: AgentToolResultPayload = {
        toolCallId: item.toolCallId,
        ...(item.toolName ? { toolName: item.toolName } : {}),
        output: item.output,
        isError: item.isError,
        status: item.status,
        ...(item.error ? { error: item.error } : {}),
        turnId: item.turnId,
        sourceKey: item.sourceKey,
      }
      return { type: 'agent_tool_result', payload: { ...payload }, at: item.at }
    }
    case 'turn_completed': {
      const payload: AgentTurnCompletedPayload = {
        turnId: item.turnId,
        status: item.status,
        ...(item.error ? { error: item.error } : {}),
        ...(item.sourceKey ? { sourceKey: item.sourceKey } : {}),
      }
      return { type: 'agent_turn_completed', payload: { ...payload }, at: item.at }
    }
  }
}
