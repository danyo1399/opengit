/**
 * Retrieval, rule, and skill tools for long-lived Bots, registered in
 * `BotToolRegistry` under category `'retrieval'`:
 * - `bot_search_history`: FTS5 BM25 search over the bot's own SQLite message history.
 * - `bot_read_message`: read one full message by ID (tool output included; thinking excluded).
 * - `add_rule`: upsert a deduplicated rule entry into `bot_knowledge` (`kind='rule'`) with 500-item LRU pruning.
 * - `list_rules`: FTS5 search (or recent listing) over the bot's saved rules.
 * - `update_rule`: update one saved rule in place by `#id` scoped to the calling bot (mutating, audited).
 * - `remove_rule`: delete one saved rule by `#id` scoped to the calling bot.
 * - `list_skills`: FTS5 search (or recent listing) over the bot's saved skills (`kind='skill'`).
 * - `get_skill`: load a skill's full Markdown instructions and attachment manifest by name or id.
 * - `add_skill`: validate and upsert a skill by normalized name (mutating, audited).
 * - `remove_skill`: delete a skill by id or name along with any linked attachments (mutating, audited).
 *
 * All tools operate strictly within `ctx.botId`'s own SQLite rows.
 */
import { formatBotSearchHistorySummary, toolSummary } from '../shared/agentChat'
import {
  BOT_MEMORY_TAG_MAX_CHARS,
  BOT_SKILL_AMENDMENT_CONTENT_MAX_CHARS,
  BOT_SKILL_AMENDMENT_SUMMARY_MAX_CHARS,
  BOT_SKILL_DESCRIPTION_MAX_CHARS,
  BOT_SKILL_NAME_MAX_CHARS,
  EXTERNAL_FILE_HANDLE_PREFIX,
  LIBRARY_ATTACHMENT_HANDLE_PREFIX,
  detectSkillScriptRuntime,
  evaluateEffectiveSkillInclusion,
  extractSkillScriptManifest,
  formatAttachmentBytes,
  formatLibraryAttachmentHandle,
  formatSkillHandle,
  normalizeSkillNameKey,
  parseSkillHandle,
  resolveMemoryOutgoingLinks,
  skillContentError,
  skillNameError,
  unwrapWikilinkTarget,
  validateBotSkillAmendmentContent,
  validateBotSkillAmendmentSummary,
  validateMemoryTag,
  validateSkillDescription,
  type BotAttachmentRecord,
  type BotKnowledgeKind,
  type BotMemoryOutgoingLink,
  type BotMessagePinAttribution,
} from '../shared/bots'
import type { SkillSourceKind } from '../shared/skillLibrary'
import type { AgentCustomTool } from './aiBackend'
import { hardDeleteBotKnowledge, removeAttachmentFilesFromDisk } from './botAttachmentStore'
import type { BotMessageRole, BotMessageSearchKind, BotsDb } from './botsDb'
import { resolveOwnedTargetBot } from './botSubBots'
import { BotToolRegistry, recordBotToolActivity, type BotTool, type BotToolContext } from './botToolRegistry'
import {
  checkBotLocalSkillNameCollision,
  computeExternalSkillFingerprint,
  computeLibrarySkillFingerprint,
  computeLocalSkillFingerprint,
  resolveEffectiveSkillsForBot,
  resolveSingleEffectiveSkill,
  searchEffectiveSkillsForBot,
} from './effectiveSkills'
import { scanExternalSkillBundle } from './externalSkillSources'
import { redact } from './logFile'

export const BOT_RETRIEVAL_TOOL_NAMES: readonly string[] = [
  'bot_search_history',
  'bot_read_message',
  'list_pinned_messages',
  'pin_message',
  'unpin_message',
  'add_rule',
  'list_rules',
  'update_rule',
  'remove_rule',
  'list_skills',
  'get_skill',
  'add_skill',
  'remove_skill',
  'amend_skill',
  'remove_skill_amendment',
  'list_skill_amendments',
  'save_memory',
  'list_memories',
  'get_memory',
  'remove_memory',
  'list_memory_tags',
  'manage_memory_tags',
]

export const BOT_INTERNAL_TOOL_NAMES: ReadonlySet<string> = new Set(BOT_RETRIEVAL_TOOL_NAMES)

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
}

function optionalInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value)
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed)) return Math.floor(parsed)
  }
  return undefined
}

function parsePositiveIntId(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 ? value : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed)
      return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null
    }
  }
  return null
}

const VALID_SEARCH_ROLES: ReadonlySet<BotMessageRole> = new Set(['user', 'assistant', 'system'])
const VALID_SEARCH_KINDS: ReadonlySet<BotMessageSearchKind> = new Set(['text', 'tool', 'approval', 'notice', 'notification'])
const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:([Zz])|([+-])(\d{2}):?(\d{2}))?$/

/**
 * Parse an ISO 8601 date (`YYYY-MM-DD`, interpreted as local start/end of day)
 * or full ISO 8601 timestamp (with or without timezone offset) into epoch ms.
 * Returns `null` for non-strings, unparseable formats, or invalid calendar dates/times.
 */
export function parseIsoDateBound(raw: unknown, edge: 'start' | 'end'): number | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!value) return null

  const dateOnly = DATE_ONLY_PATTERN.exec(value)
  if (dateOnly) {
    const year = Number(dateOnly[1])
    const month = Number(dateOnly[2])
    const day = Number(dateOnly[3])
    if (month < 1 || month > 12 || day < 1 || day > 31) return null
    const d =
      edge === 'start'
        ? new Date(year, month - 1, day, 0, 0, 0, 0)
        : new Date(year, month - 1, day, 23, 59, 59, 999)
    if (
      Number.isNaN(d.getTime()) ||
      d.getFullYear() !== year ||
      d.getMonth() !== month - 1 ||
      d.getDate() !== day
    ) {
      return null
    }
    return d.getTime()
  }

  const ts = ISO_TIMESTAMP_PATTERN.exec(value)
  if (!ts) return null

  const year = Number(ts[1])
  const month = Number(ts[2])
  const day = Number(ts[3])
  const hour = Number(ts[4])
  const minute = Number(ts[5])
  const second = ts[6] !== undefined ? Number(ts[6]) : 0
  const fracRaw = ts[7] ?? ''
  const ms = fracRaw ? Number(fracRaw.slice(0, 3).padEnd(3, '0')) : 0

  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  if (hour > 23 || minute > 59 || second > 59) return null

  const calCheck = new Date(Date.UTC(year, month - 1, day))
  if (
    calCheck.getUTCFullYear() !== year ||
    calCheck.getUTCMonth() !== month - 1 ||
    calCheck.getUTCDate() !== day
  ) {
    return null
  }

  if (ts[8]) {
    return Date.UTC(year, month - 1, day, hour, minute, second, ms)
  }

  if (ts[9]) {
    const sign = ts[9] === '+' ? 1 : -1
    const offH = Number(ts[10])
    const offM = Number(ts[11])
    if (offH > 23 || offM > 59) return null
    const offsetMs = sign * (offH * 60 + offM) * 60_000
    return Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMs
  }

  const local = new Date(year, month - 1, day, hour, minute, second, ms)
  return Number.isNaN(local.getTime()) ? null : local.getTime()
}

export interface CreateRetrievalBotToolsOptions {
  getDb: () => BotsDb
  /** Optional lookup for the latest persisted message ID in this bot's transcript (default sourceMessageId for `add_rule` / `add_skill`). */
  getLatestMessageId?: (botId?: string) => number | null
  /** Optional callback fired after rules are added, updated, or removed (compatibility hook). */
  onRulesChanged?: (botId: string) => void | Promise<void>
  /** Optional callback fired after rules or skills change so UI panes and `AGENTS.md` refresh. */
  onKnowledgeChanged?: (
    botId: string,
    kind: BotKnowledgeKind,
    meta?: { metadataChanged?: boolean },
  ) => void | Promise<void>
  /** Optional callback fired when skill attachments are linked via `add_skill` so UI/attachments views refresh. */
  onAttachmentsLinked?: (botId: string, attachments: BotAttachmentRecord[]) => void
  /** Optional callback fired when deleting a knowledge entry or removing skill attachments deletes stored attachments. */
  onAttachmentsRemoved?: (botId: string, attachments: BotAttachmentRecord[]) => void
  /** Optional callback fired after pinned messages change so UI panes update live. */
  onPinsChanged?: (botId: string) => void | Promise<void>
  /** Optional callback fired when a bot loads or self-mutates a skill so active turns can suppress stale pending notices. */
  onSkillLoaded?: (event: {
    botId: string
    source: SkillSourceKind
    skillRef: string
    loadedHash: string | null
  }) => void
  /** Optional callback fired when a bot saves or removes a per-bot Skill Library amendment (broadcasts Knowledge + Skill Library without rewriting AGENTS.md). */
  onSkillAmendmentChanged?: (event: {
    botId: string
    profileSkillId: number
    action: 'saved' | 'removed'
  }) => void | Promise<void>
}

function formatAttachmentAuditList(attachments: readonly Pick<BotAttachmentRecord, 'id' | 'originalName'>[]): string {
  return attachments.map((att) => `${att.originalName} (${att.id})`).join(', ')
}

function parseOptionalStringIdArray(
  raw: unknown,
  fieldName: string,
): { ok: true; ids: string[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, ids: [] }
  if (!Array.isArray(raw)) {
    return { ok: false, error: `Invalid ${fieldName}: expected an array of non-empty attachment ID strings.` }
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string' || !entry.trim()) {
      return { ok: false, error: `Invalid ${fieldName}: every attachment ID must be a non-empty string.` }
    }
    const trimmed = entry.trim()
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return { ok: true, ids: out }
}

function formatPinAttributionForTool(pinnedBy: BotMessagePinAttribution): string {
  if (pinnedBy.kind === 'user') return 'user'
  return `bot "${pinnedBy.name}" (${pinnedBy.botId})`
}

function formatTargetSuffix(targetBotId: string, targetName: string | undefined, isSelf: boolean): string {
  if (isSelf) return ''
  return targetName ? ` for "${targetName}" (${targetBotId})` : ` for ${targetBotId}`
}

function resolveOptionalSourceMessageId(
  db: BotsDb,
  targetBotId: string,
  targetName: string | undefined,
  rawSourceMessageId: unknown,
  getLatestMessageId?: (botId?: string) => number | null,
): { ok: true; sourceMessageId: number | null } | { ok: false; error: string } {
  if (rawSourceMessageId === undefined || rawSourceMessageId === null) {
    const latest = getLatestMessageId ? getLatestMessageId(targetBotId) : db.getLatestMessageId(targetBotId)
    return { ok: true, sourceMessageId: latest ?? null }
  }
  const explicit = parsePositiveIntId(rawSourceMessageId)
  if (explicit === null) {
    return { ok: false, error: 'Invalid sourceMessageId: provide a positive integer message ID.' }
  }
  const persisted = db.getPersistedMessageItem(targetBotId, explicit)
  if (!persisted) {
    const label = targetName ? `"${targetName}" (${targetBotId})` : targetBotId
    return {
      ok: false,
      error: `Source message #${explicit} was not found in target bot ${label}’s transcript.`,
    }
  }
  return { ok: true, sourceMessageId: explicit }
}

const OPTIONAL_TARGET_BOT_ID_SCHEMA = {
  type: 'string',
  description:
    'Optional target bot (`@<id>`, `@<name-slug>`, or bare ID/slug). Omit to operate on yourself; team leaders may specify one of their direct team members.',
} as const

/** Build the SQLite-backed retrieval, pin, rule, and skill `BotTool` definitions. */
export function createRetrievalBotTools(options: CreateRetrievalBotToolsOptions): BotTool[] {
  const {
    getDb,
    getLatestMessageId,
    onRulesChanged,
    onKnowledgeChanged,
    onAttachmentsLinked,
    onAttachmentsRemoved,
    onPinsChanged,
    onSkillLoaded,
    onSkillAmendmentChanged,
  } = options

  const searchHistoryTool: BotTool = {
    name: 'bot_search_history',
    label: 'Search bot history',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet:
      'Search or filter this bot’s past conversation messages and stored attachments in SQLite (including pre-compaction history)',
    description:
      'Search or filter this bot’s full persisted conversation history and durable attachment index. Supports full-text search (BM25 ranked) via query and/or structured metadata filters (role, kind, toolName, from/to time range, beforeMessageId/afterMessageId). Omit query when at least one filter or ID bound is provided to list matching messages newest-first. Date-only from/to strings (YYYY-MM-DD) are interpreted in local time as start/end of day (inclusive); full ISO 8601 timestamps are parsed as given. Useful when older turns were compacted into a summary and you need exact wording, earlier decisions, specific tool calls, attachment names, extracted document text, image descriptions, or numeric message IDs (for bot_read_message or message_bot quotedMessageId). Returns matching message hits (with numeric id) and an additive attachments array (suppressed when message-level filters role, kind, or toolName are set).',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Optional full-text search terms or phrases. Required unless at least one filter or ID bound (role, kind, toolName, from, to, beforeMessageId, afterMessageId) is provided.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of matching messages to return (1–50, default 10).',
          minimum: 1,
          maximum: 50,
        },
        beforeMessageId: {
          type: 'integer',
          description: 'Optional upper bound: only return messages with id strictly less than this message ID.',
        },
        afterMessageId: {
          type: 'integer',
          description: 'Optional lower bound: only return messages with id strictly greater than this message ID.',
        },
        role: {
          type: 'string',
          enum: ['user', 'assistant', 'system'],
          description: 'Optional filter by message role (user, assistant, or system). Suppresses attachment hits.',
        },
        kind: {
          type: 'string',
          enum: ['text', 'tool', 'approval', 'notice', 'notification'],
          description:
            'Optional filter by message kind (text, tool, approval, notice, or notification; thinking is excluded). Suppresses attachment hits.',
        },
        toolName: {
          type: 'string',
          description:
            'Optional exact, case-insensitive match against the tool name of tool messages (e.g. "bash", "list_issues"). Suppresses attachment hits.',
        },
        from: {
          type: 'string',
          description:
            'Optional inclusive lower time bound (ISO 8601 date YYYY-MM-DD as local day start, or full ISO 8601 timestamp). Filters messages by timestamp and attachments by creation time.',
        },
        to: {
          type: 'string',
          description:
            'Optional inclusive upper time bound (ISO 8601 date YYYY-MM-DD as local day end, or full ISO 8601 timestamp). Filters messages by timestamp and attachments by creation time.',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return formatBotSearchHistorySummary(args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)

      if (params.query !== undefined && typeof params.query !== 'string') {
        return { text: 'Invalid query: expected a string.', details: { count: 0, hits: [] }, isError: true }
      }
      const query = typeof params.query === 'string' ? params.query.trim() : ''

      let role: BotMessageRole | undefined
      if (params.role !== undefined) {
        if (typeof params.role !== 'string' || !VALID_SEARCH_ROLES.has(params.role as BotMessageRole)) {
          return {
            text: `Invalid role "${String(params.role)}". Expected one of: user, assistant, system.`,
            details: { count: 0, hits: [] },
            isError: true,
          }
        }
        role = params.role as BotMessageRole
      }

      let kind: BotMessageSearchKind | undefined
      if (params.kind !== undefined) {
        if (typeof params.kind !== 'string' || !VALID_SEARCH_KINDS.has(params.kind as BotMessageSearchKind)) {
          return {
            text: `Invalid kind "${String(params.kind)}". Expected one of: text, tool, approval, notice, notification.`,
            details: { count: 0, hits: [] },
            isError: true,
          }
        }
        kind = params.kind as BotMessageSearchKind
      }

      let toolName: string | undefined
      if (params.toolName !== undefined) {
        if (typeof params.toolName !== 'string' || !params.toolName.trim()) {
          return {
            text: 'Invalid toolName: provide a non-empty tool name string.',
            details: { count: 0, hits: [] },
            isError: true,
          }
        }
        toolName = params.toolName.trim()
      }

      let fromMs: number | undefined
      if (params.from !== undefined) {
        const parsed = parseIsoDateBound(params.from, 'start')
        if (parsed === null) {
          return {
            text: `Invalid "from" timestamp "${String(params.from)}". Use ISO 8601 date (YYYY-MM-DD) or timestamp.`,
            details: { count: 0, hits: [] },
            isError: true,
          }
        }
        fromMs = parsed
      }

      let toMs: number | undefined
      if (params.to !== undefined) {
        const parsed = parseIsoDateBound(params.to, 'end')
        if (parsed === null) {
          return {
            text: `Invalid "to" timestamp "${String(params.to)}". Use ISO 8601 date (YYYY-MM-DD) or timestamp.`,
            details: { count: 0, hits: [] },
            isError: true,
          }
        }
        toMs = parsed
      }

      if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
        return {
          text: 'Invalid time range: "from" must be less than or equal to "to".',
          details: { count: 0, hits: [] },
          isError: true,
        }
      }

      const limit = optionalInt(params.limit)
      const beforeMessageId = optionalInt(params.beforeMessageId)
      const afterMessageId = optionalInt(params.afterMessageId)

      const hasFilterOrBound =
        role !== undefined ||
        kind !== undefined ||
        toolName !== undefined ||
        fromMs !== undefined ||
        toMs !== undefined ||
        beforeMessageId !== undefined ||
        afterMessageId !== undefined

      if (!query && !hasFilterOrBound) {
        return {
          text: 'Provide a non-empty search query or at least one filter (role, kind, toolName, from, to, beforeMessageId, afterMessageId).',
          details: { count: 0, hits: [] },
          isError: true,
        }
      }

      const hits = getDb().searchMessages(ctx.botId, {
        query: query || undefined,
        limit,
        beforeMessageId,
        afterMessageId,
        role,
        kind,
        toolName,
        from: fromMs,
        to: toMs,
      })

      const suppressAttachments = role !== undefined || kind !== undefined || toolName !== undefined
      const attachments = suppressAttachments
        ? []
        : getDb().searchAttachments(ctx.botId, {
            query: query || undefined,
            limit,
            from: fromMs,
            to: toMs,
          })

      if (hits.length === 0 && attachments.length === 0) {
        return {
          text: query
            ? `No earlier messages or attachments matched "${query}".`
            : 'No earlier messages or attachments matched the filters.',
          details: { count: 0, hits: [], attachmentCount: 0, attachments: [] },
        }
      }

      const sections: string[] = []
      if (hits.length > 0) {
        const lines = hits.map((hit) => {
          const ts = new Date(hit.at).toISOString()
          const label =
            hit.kind === 'tool'
              ? hit.toolName
                ? `${hit.role} tool (${hit.toolName})`
                : `${hit.role} tool`
              : hit.kind === 'notification'
                ? `${hit.role} notification`
                : hit.role
          const excerpt = hit.excerpt.replace(/\s+/g, ' ').trim()
          return `- id: ${hit.id} | ${ts} | ${label}: ${excerpt}`
        })
        sections.push(`Found ${hits.length} matching ${hits.length === 1 ? 'message' : 'messages'}:\n${lines.join('\n')}`)
      }
      if (attachments.length > 0) {
        const lines = attachments.map((att) => {
          const ref =
            att.messageId !== null
              ? `messageId: ${att.messageId}`
              : att.knowledgeId !== null && att.knowledgeId !== undefined
                ? `knowledgeId: ${att.knowledgeId}`
                : 'unlinked'
          const excerpt = att.excerpt.replace(/\s+/g, ' ').trim()
          return `- attachmentId: ${att.attachmentId} | ${att.kind} | ${att.name} (${ref}): ${excerpt}`
        })
        sections.push(
          `Found ${attachments.length} matching ${attachments.length === 1 ? 'attachment' : 'attachments'} (use bot_read_attachment to inspect):\n${lines.join('\n')}`,
        )
      }
      return {
        text: sections.join('\n\n'),
        details: { count: hits.length, hits, attachmentCount: attachments.length, attachments },
      }
    },
  }

  const readMessageTool: BotTool = {
    name: 'bot_read_message',
    label: 'Read bot message',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Read the full text (and tool output) of one earlier message by messageId',
    description:
      'Read one full persisted message from this bot’s conversation history by its numeric messageId. Includes full tool output for tool messages and excludes internal model thinking.',
    parameters: {
      type: 'object',
      properties: {
        messageId: {
          type: 'integer',
          description:
            'The numeric ID of the message to read (e.g. from an inbound message #<id> header or returned by bot_search_history).',
        },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      return params.messageId !== undefined ? `#${String(params.messageId)}` : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const messageId = optionalInt(params.messageId)
      if (messageId === undefined || messageId <= 0) {
        return { text: 'Provide a valid positive numeric messageId.', details: { found: false }, isError: true }
      }
      const message = getDb().readMessage(ctx.botId, messageId)
      if (!message) {
        return { text: `Message #${messageId} was not found in this bot’s history.`, details: { found: false } }
      }

      const ts = new Date(message.at).toISOString()
      const sections: string[] = [`Message #${message.id} (${message.role}, ${message.kind}, ${ts})`]
      if (message.origin?.kind === 'bot') {
        const sender = message.origin.botName ? `${message.origin.botName} (${message.origin.botId})` : message.origin.botId
        const hopSuffix = message.chain ? `, hop ${message.chain.hops}` : ''
        sections.push(`Origin: bot ${sender}${hopSuffix}`)
      } else if (message.origin?.kind === 'system') {
        const label = message.origin.label || message.origin.source || 'system'
        sections.push(`Origin: system (${label})`)
      } else if (message.outgoing) {
        const target = message.outgoing.targetBotName
          ? `${message.outgoing.targetBotName} (${message.outgoing.targetBotId})`
          : message.outgoing.targetBotId
        const roleSuffix = message.outgoing.targetRole ? `, ${message.outgoing.targetRole}` : ''
        const statusLabel =
          message.outgoing.deliveryStatus === 'queued' ? 'queued behind active run' : 'delivered'
        const hopSuffix = message.chain ? `, hop ${message.chain.hops}` : ''
        sections.push(
          `Outgoing direct message to: ${target}${roleSuffix} (${statusLabel}, via ${message.outgoing.toolName}${hopSuffix})`,
        )
      } else if (message.outgoingCliAgent) {
        const cli = message.outgoingCliAgent
        const target =
          cli.cliAgentName && cli.cliAgentName !== cli.cliAgentId
            ? `${cli.cliAgentName} (${cli.cliAgentId})`
            : cli.cliAgentId
        const metaParts = [cli.deliveryKind, `via ${cli.toolName}`]
        if (cli.templateName) metaParts.push(`template: ${cli.templateName}`)
        else if (cli.harnessName) metaParts.push(cli.harnessName)
        if (cli.branch) metaParts.push(`branch: ${cli.branch}`)
        sections.push(`Outgoing CLI agent prompt to: ${target} (${metaParts.join(', ')})`)
      }
      if (message.quote) {
        const quoteWho =
          message.quote.author === 'user'
            ? 'user'
            : message.quote.authorBotName
              ? `bot ${message.quote.authorBotName}${message.quote.authorBotId ? ` (${message.quote.authorBotId})` : ''}`
              : message.quote.authorBotId
                ? `bot ${message.quote.authorBotId}`
                : 'bot'
        const sourceScope =
          message.quote.sourceBotId && message.quote.sourceBotId !== ctx.botId
            ? ` from ${message.quote.sourceBotName || message.quote.sourceBotId}'s transcript`
            : ''
        sections.push(`Quoted message #${message.quote.messageId} (${quoteWho}${sourceScope}): ${message.quote.excerpt}`)
      }
      if (message.attachments?.length) {
        sections.push(`Attachments: ${message.attachments.join(', ')}`)
      }
      if (message.tool) {
        sections.push(
          `Tool: ${message.tool.name} (${message.tool.status}${message.tool.durationMs !== undefined ? `, ${message.tool.durationMs}ms` : ''})`,
        )
        if (message.tool.summary) sections.push(`Summary: ${message.tool.summary}`)
        sections.push(`Output:\n${message.tool.output || '(no output)'}`)
      } else if (message.notification) {
        sections.push(`Notification ID: ${message.notification.notificationId}`)
        if (message.notification.title) sections.push(`Title: ${message.notification.title}`)
        if (message.notification.message) sections.push(message.notification.message)
      } else {
        if (message.text) sections.push(message.text)
        if (message.error) sections.push(`Error: ${message.error}`)
      }

      return {
        text: sections.join('\n\n'),
        details: { found: true, message },
      }
    },
  }

  const listPinnedMessagesTool: BotTool = {
    name: 'list_pinned_messages',
    label: 'List pinned messages',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'List pinned messages in this conversation with attribution and excerpts',
    description:
      'List pinned messages in this bot’s own conversation ordered newest-pinned first. Returns each pin’s numeric messageId, role, message timestamp (at), pinnedAt, pinnedBy attribution (user vs bot name/id), and a short excerpt. Call bot_read_message(messageId) when you need the full message content, and inspect pinnedBy before calling unpin_message (user-pinned messages are protected).',
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: 'Maximum number of pinned messages to return (1–100, default 50).',
          minimum: 1,
          maximum: 100,
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const limit = optionalInt(params.limit)
      return limit !== undefined ? `limit ${Math.max(1, Math.min(100, limit))}` : 'recent'
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const rawLimit = optionalInt(params.limit)
      const limit = rawLimit === undefined ? 50 : Math.max(1, Math.min(100, rawLimit))
      const pins = getDb().listPinnedMessages(ctx.botId, { limit })

      if (pins.length === 0) {
        return {
          text: 'No pinned messages in this conversation.',
          details: { count: 0, pins: [] },
        }
      }

      const lines = pins.map((pin) => {
        const msgTs = new Date(pin.at).toISOString()
        const pinTs = new Date(pin.pinnedAt).toISOString()
        const byLabel = formatPinAttributionForTool(pin.pinnedBy)
        const excerpt = pin.excerpt.replace(/\s+/g, ' ').trim()
        return `- id: ${pin.messageId} | ${msgTs} | ${pin.role} | pinned ${pinTs} by ${byLabel}: ${excerpt}`
      })
      return {
        text: `Found ${pins.length} pinned ${pins.length === 1 ? 'message' : 'messages'} (use bot_read_message for full content):\n${lines.join('\n')}`,
        details: { count: pins.length, pins },
      }
    },
  }

  const pinMessageTool: BotTool = {
    name: 'pin_message',
    label: 'Pin message',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Pin an important user or assistant text message in this conversation by messageId',
    description:
      'Pin a persisted user or assistant text message in this bot’s own conversation by its numeric messageId, recording this bot as the pinner. System, thinking-only, tool, approval, and notice messages cannot be pinned. Idempotent: if the message is already pinned, leaves the original pinner intact and returns the existing pin.',
    parameters: {
      type: 'object',
      properties: {
        messageId: {
          type: 'integer',
          description: 'The numeric ID of the user or assistant text message to pin.',
        },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      return params.messageId !== undefined ? `#${String(params.messageId)}` : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const messageId = optionalInt(params.messageId)
      if (messageId === undefined || messageId <= 0) {
        return { text: 'Provide a valid positive numeric messageId.', details: { pinned: false }, isError: true }
      }

      const db = getDb()
      const botName = ctx.botName?.trim() || db.getBot(ctx.botId)?.name?.trim() || ctx.botId
      try {
        const result = db.pinMessage(ctx.botId, messageId, {
          kind: 'bot',
          botId: ctx.botId,
          name: botName,
        })
        const byLabel = formatPinAttributionForTool(result.pin.pinnedBy)
        if (!result.alreadyPinned) {
          await onPinsChanged?.(ctx.botId)
        }
        return {
          text: result.alreadyPinned
            ? `Message #${result.pin.messageId} is already pinned (pinned by ${byLabel}).`
            : `Pinned message #${result.pin.messageId} (pinned by ${byLabel}): ${result.pin.excerpt}`,
          activityDetail: result.alreadyPinned
            ? `Message #${result.pin.messageId} already pinned (${byLabel})`
            : `Pinned message #${result.pin.messageId}`,
          details: {
            pinned: true,
            alreadyPinned: result.alreadyPinned,
            pin: result.pin,
            pinnedBy: result.pin.pinnedBy,
          },
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          text: message,
          details: { pinned: false, messageId },
          isError: true,
        }
      }
    },
  }

  const unpinMessageTool: BotTool = {
    name: 'unpin_message',
    label: 'Unpin message',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Unpin a pinned message in this conversation by messageId',
    description:
      'Unpin a pinned message in this bot’s own conversation by its numeric messageId. Bot-created pins can be unpinned normally. User-pinned messages are protected and will be refused unless unpinUserPin: true is explicitly passed — only set unpinUserPin: true when the user explicitly asked you to unpin that message.',
    parameters: {
      type: 'object',
      properties: {
        messageId: {
          type: 'integer',
          description: 'The numeric ID of the pinned message to unpin.',
        },
        unpinUserPin: {
          type: 'boolean',
          description:
            'Must be set to true to unpin a message that was pinned by the user. Only set this when the user explicitly asked to unpin it.',
        },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      return params.messageId !== undefined ? `#${String(params.messageId)}` : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const messageId = optionalInt(params.messageId)
      if (messageId === undefined || messageId <= 0) {
        return { text: 'Provide a valid positive numeric messageId.', details: { removed: false }, isError: true }
      }
      const unpinUserPin = params.unpinUserPin === true
      const result = getDb().unpinMessage(ctx.botId, messageId, { unpinUserPin })
      if (!result.removed) {
        if (result.reason === 'user_pin_protected') {
          return {
            text: `Cannot unpin message #${messageId} because it was pinned by the user. Only call unpin_message with unpinUserPin: true when the user explicitly asked you to unpin it.`,
            activityDetail: `Refused to unpin user-pinned message #${messageId}`,
            details: {
              removed: false,
              reason: 'user_pin_protected',
              pin: result.pin,
              pinnedBy: result.pin?.pinnedBy,
            },
            isError: true,
          }
        }
        return {
          text: `Message #${messageId} is not currently pinned in this conversation.`,
          details: { removed: false, reason: 'not_pinned', messageId },
          isError: true,
        }
      }
      await onPinsChanged?.(ctx.botId)
      const byLabel = result.pin ? formatPinAttributionForTool(result.pin.pinnedBy) : 'unknown'
      return {
        text: `Unpinned message #${messageId} (previously pinned by ${byLabel}).`,
        activityDetail: `Unpinned message #${messageId}`,
        details: {
          removed: true,
          pin: result.pin,
          pinnedBy: result.pin?.pinnedBy,
        },
      }
    },
  }

  const addRuleTool: BotTool = {
    name: 'add_rule',
    label: 'Add rule',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet:
      'Save or update a concise, standalone rule for stable cross-session context only (user preference, standing instruction, enduring constraint/convention, recurring entity, or reference fact — not specs, plans, or task details)',
    description:
      'Save a rule for stable cross-session context only as a concise, standalone statement (one or two sentences), upserting matching rules instead of duplicating. Use only for user preferences, standing instructions, enduring project constraints or conventions, recurring entities, and reference facts (repo paths, project keys, procedures). Before saving, verify all three hold: (1) it will still matter in future sessions unrelated to the current task, (2) it is not already recorded in a GitHub issue, doc, or attachment, and (3) it is a single concise, standalone preference, instruction, constraint, or fact — not a feature spec, design, or narrative. Do not save feature or issue specifications, acceptance criteria, implementation plans, open questions, deliberation notes, one-off task details, or information already recorded in issues, docs, or attachments; when unsure, skip adding a rule. Use list_rules with update_rule to revise existing rules in place, or remove_rule to clean up outdated or obsolete rules. Team leaders may pass optional botId to manage a direct team member’s rules.',
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        content: {
          type: 'string',
          description:
            'Concise, standalone statement (one or two sentences) of stable cross-session context only (user preference, standing instruction, enduring constraint/convention, recurring entity, or reference fact) — never feature/issue specifications, acceptance criteria, implementation plans, open questions, deliberation notes, one-off task details, or duplicates of issues/docs/attachments.',
        },
        sourceMessageId: {
          type: 'integer',
          description: 'Optional numeric message ID in the target bot’s transcript where this rule came from.',
        },
      },
      required: ['content'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('add_rule', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const db = getDb()
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { saved: false, code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const content = typeof params.content === 'string' ? params.content.trim() : ''
      if (!content) {
        return { text: 'Provide non-empty rule content to save.', details: { saved: false }, isError: true }
      }
      const sourceCheck = resolveOptionalSourceMessageId(
        db,
        targetBotId,
        target.name,
        params.sourceMessageId,
        getLatestMessageId,
      )
      if (!sourceCheck.ok) {
        return { text: sourceCheck.error, details: { saved: false }, isError: true }
      }
      const startedAt = Date.now()
      const result = db.addRule(targetBotId, { content, sourceMessageId: sourceCheck.sourceMessageId })
      await onKnowledgeChanged?.(targetBotId, 'rule')
      await onRulesChanged?.(targetBotId)
      const verb = result.updated ? 'Updated' : 'Saved'
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)
      if (!isSelf) {
        recordBotToolActivity({
          botId: ctx.botId,
          botName: ctx.botName,
          toolName: 'add_rule',
          toolLabel: 'Add rule',
          category: 'retrieval',
          detail: redact(`${verb} rule #${result.rule.id}${targetSuffix}`),
          at: startedAt,
          durationMs: Math.max(0, Date.now() - startedAt),
          ok: true,
        })
      }
      return {
        text: `${verb} rule #${result.rule.id}${targetSuffix}: ${result.rule.content}`,
        details: { ...result, ...(isSelf ? {} : { targetBotId }) },
      }
    },
  }

  const listRulesTool: BotTool = {
    name: 'list_rules',
    label: 'List rules',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Search or list saved rules for this bot (or an owned direct sub-bot via botId)',
    description:
      'Search saved rules using full-text search, or omit query to list the most recently used rules. Output includes each rule’s numeric #id for use with update_rule and remove_rule. Team leaders may pass optional botId to inspect a direct team member’s rules.',
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        query: {
          type: 'string',
          description: 'Optional search query over saved rules. Omit to list the most recently used rules.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of rules to return (1–50, default 20).',
          minimum: 1,
          maximum: 50,
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('list_rules', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const db = getDb()
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { count: 0, rules: [], code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const query = typeof params.query === 'string' ? params.query.trim() : undefined
      const limit = optionalInt(params.limit)
      const rules = db.searchRules(targetBotId, { query: query || undefined, limit })
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)

      if (rules.length === 0) {
        return {
          text: query ? `No saved rules matched "${query}"${targetSuffix}.` : `No rules saved yet${targetSuffix}.`,
          details: { count: 0, rules: [], ...(isSelf ? {} : { targetBotId }) },
        }
      }

      const lines = rules.map((rule) => {
        const updated = new Date(rule.updatedAt).toISOString().slice(0, 10)
        return `- #${rule.id} ${rule.content} (updated ${updated})`
      })
      return {
        text: `Found ${rules.length} ${rules.length === 1 ? 'rule' : 'rules'}${targetSuffix}:\n${lines.join('\n')}`,
        details: { count: rules.length, rules, ...(isSelf ? {} : { targetBotId }) },
      }
    },
  }

  const updateRuleTool: BotTool = {
    name: 'update_rule',
    label: 'Update rule',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Update one saved rule in place by its numeric #id while preserving its #id and source message',
    description:
      'Update a single saved rule belonging to this bot (or an owned direct team member when botId is passed by its team leader) in place by its numeric #id (discover rule IDs via list_rules), preserving its #id and source message. Follow the same stable cross-session rule-worthiness policy as add_rule: store only concise, standalone statements (one or two sentences) for user preferences, standing instructions, enduring project constraints or conventions, recurring entities, and reference facts that will still matter in future sessions unrelated to the current task and are not already recorded in a GitHub issue, doc, or attachment — never feature or issue specifications, acceptance criteria, implementation plans, open questions, deliberation notes, or one-off task details. Rejects missing or cross-bot IDs, empty content, and duplicate collisions with another existing rule; updating with the same normalized content is an idempotent no-op.',
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        id: {
          type: 'integer',
          minimum: 1,
          description: 'The numeric #id of the rule to update (as shown in list_rules output).',
        },
        content: {
          type: 'string',
          minLength: 1,
          description:
            'Trimmed replacement content: a concise, standalone statement (one or two sentences) of stable cross-session context only — never feature or issue specifications, acceptance criteria, implementation plans, open questions, deliberation notes, one-off task details, or duplicates of issues/docs/attachments.',
        },
      },
      required: ['id', 'content'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('update_rule', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const db = getDb()
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { updated: false, code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const id = parsePositiveIntId(params.id)
      if (id === null) {
        return {
          text: 'Provide a valid positive integer rule id.',
          details: { updated: false },
          isError: true,
        }
      }
      const content = typeof params.content === 'string' ? params.content.trim() : ''
      if (!content) {
        return {
          text: 'Provide non-empty rule content to save.',
          details: { updated: false, id },
          isError: true,
        }
      }

      let result
      try {
        result = db.updateRule(targetBotId, { id, content })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const conflictRuleId =
          error && typeof error === 'object' && typeof (error as { conflictRuleId?: unknown }).conflictRuleId === 'number'
            ? (error as { conflictRuleId: number }).conflictRuleId
            : undefined
        return {
          text: message,
          details: {
            updated: false,
            id,
            ...(conflictRuleId !== undefined ? { conflictRuleId } : {}),
          },
          isError: true,
        }
      }

      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)
      if (!result.updated) {
        return {
          text: `Rule #${result.rule.id}${targetSuffix} is unchanged: ${result.rule.content}`,
          activityDetail: `Rule #${result.rule.id}${targetSuffix} unchanged`,
          details: { ...result, unchanged: true, ...(isSelf ? {} : { targetBotId }) },
        }
      }

      await onKnowledgeChanged?.(targetBotId, 'rule')
      await onRulesChanged?.(targetBotId)
      return {
        text: `Updated rule #${result.rule.id}${targetSuffix}: ${result.rule.content}`,
        ...(isSelf ? {} : { activityDetail: redact(`Updated rule #${result.rule.id}${targetSuffix}`) }),
        details: { ...result, ...(isSelf ? {} : { targetBotId }) },
      }
    },
  }

  const removeRuleTool: BotTool = {
    name: 'remove_rule',
    label: 'Remove rule',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Delete one saved rule by its numeric #id',
    description:
      'Delete a single saved rule belonging to this bot (or an owned direct team member when botId is passed by its team leader) by its numeric #id (as shown in list_rules output). Use to remove outdated or obsolete rules, or anything the user asks you to forget.',
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        id: {
          type: 'integer',
          description: 'The numeric #id of the rule to remove (e.g. from list_rules output).',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('remove_rule', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const db = getDb()
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { removed: false, code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const id = optionalInt(params.id)
      if (id === undefined || id <= 0) {
        return { text: 'Provide a valid positive numeric rule id.', details: { removed: false }, isError: true }
      }
      const deleted = db.deleteRule(targetBotId, id)
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)
      if (!deleted) {
        return {
          text: `Rule #${id} was not found${targetSuffix || ' for this bot'}.`,
          details: { removed: false, id },
          isError: true,
        }
      }
      await onKnowledgeChanged?.(targetBotId, 'rule')
      await onRulesChanged?.(targetBotId)
      return {
        text: `Removed rule #${deleted.id}${targetSuffix}: ${deleted.content}`,
        ...(isSelf ? {} : { activityDetail: redact(`Removed rule #${deleted.id}${targetSuffix}`) }),
        details: { removed: true, rule: deleted, ...(isSelf ? {} : { targetBotId }) },
      }
    },
  }

  const listSkillsTool: BotTool = {
    name: 'list_skills',
    label: 'List skills',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Search or list effective skills (bot-local and included Skill Library/external) for this bot or an owned direct sub-bot',
    description:
      'Search effective skills (bot-local skills plus included profile Skill Library and external folder skills) by name, description, or instructions using full-text search, or omit query to list the most recently used skills. Returns summaries with unambiguous skill handles; call get_skill to load full instructions, scripts, and attached files. Team leaders may pass optional botId to inspect a direct team member’s effective skills.',
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        query: {
          type: 'string',
          description: 'Optional search query over skill names, descriptions, and instructions. Omit to list recent skills.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of skills to return (1–50, default 20).',
          minimum: 1,
          maximum: 50,
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('list_skills', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const db = getDb()
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { count: 0, skills: [], code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const query = typeof params.query === 'string' ? params.query.trim() : undefined
      const limit = optionalInt(params.limit)
      const skills = searchEffectiveSkillsForBot(db, targetBotId, {
        query: query || undefined,
        limit,
        touch: true,
      })
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)

      if (skills.length === 0) {
        return {
          text: query ? `No saved skills matched "${query}"${targetSuffix}.` : `No skills saved yet${targetSuffix}.`,
          details: { count: 0, skills: [], ...(isSelf ? {} : { targetBotId }) },
        }
      }

      const lines = skills.map((skill) => {
        const desc = (skill.description ?? '').replace(/\s+/g, ' ').trim()
        if (skill.source === 'local') {
          return `- ${skill.name}: ${desc} (id: ${skill.localId})`
        }
        if (skill.source === 'library') {
          const amendedNote = skill.amendment
            ? `, amended${skill.amendment.summary ? `: ${skill.amendment.summary}` : ''}`
            : ''
          return `- ${skill.name}: ${desc} (id: ${skill.handle}, source: library${amendedNote})`
        }
        return `- ${skill.name}: ${desc} (id: ${skill.handle}, source: external, origin: ${skill.sourceLabel}/${skill.relativePath})`
      })
      return {
        text: `Found ${skills.length} ${skills.length === 1 ? 'skill' : 'skills'}${targetSuffix}:\n${lines.join('\n')}`,
        details: {
          count: skills.length,
          ...(isSelf ? {} : { targetBotId }),
          skills: skills.map((skill) => ({
            id: skill.source === 'local' ? skill.localId : skill.handle,
            handle: skill.handle,
            source: skill.source,
            readOnly: skill.readOnly,
            inclusionOrigin: skill.inclusionOrigin,
            name: skill.name,
            description: skill.description,
            ...(skill.source === 'library'
              ? {
                  amended: Boolean(skill.amendment),
                  ...(skill.amendment
                    ? {
                        amendment: {
                          summary: skill.amendment.summary,
                          updatedAt: skill.amendment.updatedAt,
                        },
                      }
                    : {}),
                }
              : {}),
            ...(skill.source === 'external'
              ? { sourceId: skill.sourceId, sourceLabel: skill.sourceLabel, relativePath: skill.relativePath }
              : {}),
            updatedAt: skill.updatedAt,
            lastUsedAt: skill.lastUsedAt,
          })),
        },
      }
    },
  }

  const getSkillTool: BotTool = {
    name: 'get_skill',
    label: 'Get skill',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Load an effective skill’s full Markdown instructions, scripts, and file/attachment manifest by name, handle, or id',
    description:
      'Load one effective skill available to this bot (or an owned direct sub-bot via optional botId) — bot-local, included Skill Library, or included external skill — by its slug name, unambiguous handle (local:<id>, library:<id>, external:<id>), or numeric local id. Returns the full Markdown instructions, source metadata, any runnable scripts/executables (execute with run_skill_script — never construct shell commands manually), and the full attachment/file manifest (use bot_read_attachment(attachmentId) for text/reference files).',
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        name: {
          type: 'string',
          description: 'Slug name or handle (e.g. "release-checklist", "library:4", "external:ext-...") of the skill to load.',
        },
        id: {
          oneOf: [{ type: 'integer' }, { type: 'string' }],
          description: 'Numeric local id or skill handle (e.g. 4, "library:4", "external:ext-...") from list_skills.',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('get_skill', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const db = getDb()
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { found: false, code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf } = targetCheck
      const rawName = typeof params.name === 'string' ? params.name.trim() : ''
      const hasIdArg = params.id !== undefined && params.id !== null && params.id !== ''
      let idArg: number | string | undefined
      if (hasIdArg) {
        if (typeof params.id === 'string') {
          const trimmedId = params.id.trim()
          if (parseSkillHandle(trimmedId)) {
            idArg = trimmedId
          } else {
            const parsedNum = optionalInt(trimmedId)
            if (parsedNum === undefined || parsedNum <= 0) {
              return { text: 'Provide a valid positive numeric skill id or skill handle.', details: { found: false }, isError: true }
            }
            idArg = parsedNum
          }
        } else {
          const parsedNum = optionalInt(params.id)
          if (parsedNum === undefined || parsedNum <= 0) {
            return { text: 'Provide a valid positive numeric skill id or skill handle.', details: { found: false }, isError: true }
          }
          idArg = parsedNum
        }
      }

      if (!rawName && !hasIdArg) {
        return { text: 'Provide either a skill name, handle, or numeric id.', details: { found: false }, isError: true }
      }

      const resolved = resolveSingleEffectiveSkill(db, targetBotId, {
        ...(idArg !== undefined ? { id: idArg } : {}),
        ...(rawName ? { name: rawName } : {}),
        touch: true,
      })

      if (!resolved.ok) {
        return {
          text: resolved.error,
          details: {
            found: false,
            ...(isSelf ? {} : { targetBotId }),
            ...(resolved.ambiguous ? { ambiguous: true } : {}),
            ...(resolved.skillSource ? { skillSource: resolved.skillSource } : {}),
            ...(resolved.skillRefId ? { skillRefId: resolved.skillRefId } : {}),
          },
          isError: true,
        }
      }

      const effective = resolved.skill

      if (effective.source === 'local') {
        const skill = effective.knowledgeItem
        const attachments = db.listAttachmentsByKnowledge(targetBotId, skill.id)
        if (isSelf) {
          const loadedHash = computeLocalSkillFingerprint(skill, attachments)
          db.upsertLoadedSkill({
            botId: targetBotId,
            source: 'local',
            skillRef: String(skill.id),
            skillNameAtLoad: skill.name ?? String(skill.id),
            loadedHash,
          })
          onSkillLoaded?.({
            botId: targetBotId,
            source: 'local',
            skillRef: String(skill.id),
            loadedHash,
          })
        }
        const sections: string[] = [
          `Skill "${skill.name}" (id: ${skill.id})`,
          ...(skill.description ? [`Description: ${skill.description}`] : []),
          skill.content,
        ]
        const manifest = attachments.map((att) => ({
          id: att.id,
          originalName: att.originalName,
          storedPath: att.storedPath,
          mimeType: att.mimeType,
          size: att.sizeBytes,
        }))
        const scripts = extractSkillScriptManifest(attachments)
        if (scripts.length > 0) {
          const scriptLines = scripts.map(
            (script) =>
              `- ${script.originalName} (id: ${script.id}, runtime: ${script.runtime}, mimeType: ${script.mimeType}, size: ${formatAttachmentBytes(script.size)} [${script.size} bytes], storedPath: ${script.storedPath})`,
          )
          sections.push(
            `Scripts (execute with run_skill_script(skill="${skill.name ?? skill.id}", script="<filename or id>", args=[...]) — do not construct shell commands manually):\n${scriptLines.join('\n')}`,
          )
        }
        if (manifest.length > 0) {
          const attLines = manifest.map(
            (att) =>
              `- ${att.originalName} (id: ${att.id}, mimeType: ${att.mimeType}, size: ${formatAttachmentBytes(att.size)} [${att.size} bytes], storedPath: ${att.storedPath})`,
          )
          const attHeader =
            scripts.length > 0
              ? 'Attachments (use bot_read_attachment(attachmentId) to read text/reference files; execute scripts with run_skill_script):'
              : 'Attachments (use bot_read_attachment(attachmentId) for extracted text/descriptions):'
          sections.push(`${attHeader}\n${attLines.join('\n')}`)
        }
        return {
          text: sections.join('\n\n'),
          details: {
            found: true,
            ...(isSelf ? {} : { targetBotId }),
            source: 'local',
            skillSource: 'local',
            handle: effective.handle,
            readOnly: false,
            inclusionOrigin: 'local',
            skill,
            scripts,
            attachments: manifest,
          },
        }
      }

      if (effective.source === 'library') {
        const lib = effective.profileSkill
        const amendment = effective.amendment
        const attachments = db.skillLibrary.listProfileAttachments(lib.id)
        if (isSelf) {
          const loadedHash = computeLibrarySkillFingerprint(lib, attachments, amendment)
          db.upsertLoadedSkill({
            botId: targetBotId,
            source: 'library',
            skillRef: String(lib.id),
            skillNameAtLoad: lib.name,
            loadedHash,
          })
          onSkillLoaded?.({
            botId: targetBotId,
            source: 'library',
            skillRef: String(lib.id),
            loadedHash,
          })
        }
        const sections: string[] = [
          ...(amendment
            ? [
                'NOTICE: This bot has a bot-specific amendment attached to this shared Skill Library skill. Where the amendment at the end conflicts with the original skill below, the amendment supersedes conflicting original details.',
              ]
            : []),
          `Skill "${lib.name}" (handle: ${effective.handle}, source: Skill Library [read-only${amendment ? ', amended' : ''}])`,
          ...(lib.description ? [`Description: ${lib.description}`] : []),
          lib.content,
        ]
        const manifest = attachments.map((att) => ({
          id: formatLibraryAttachmentHandle(att.id),
          rawAttachmentId: att.id,
          originalName: att.originalName,
          storedPath: att.storedPath,
          mimeType: att.mimeType,
          size: att.sizeBytes,
          source: 'library' as const,
        }))
        const scripts = extractSkillScriptManifest(
          attachments.map((att) => ({
            id: formatLibraryAttachmentHandle(att.id),
            originalName: att.originalName,
            mimeType: att.mimeType,
            sizeBytes: att.sizeBytes,
            storedPath: att.storedPath,
          })),
        )
        if (scripts.length > 0) {
          const scriptLines = scripts.map(
            (script) =>
              `- ${script.originalName} (id: ${script.id}, runtime: ${script.runtime}, mimeType: ${script.mimeType}, size: ${formatAttachmentBytes(script.size)} [${script.size} bytes])`,
          )
          sections.push(
            `Scripts (execute with run_skill_script(skill="${lib.name}", script="<filename or id>", args=[...]) — do not construct shell commands manually):\n${scriptLines.join('\n')}`,
          )
        }
        if (manifest.length > 0) {
          const attLines = manifest.map(
            (att) =>
              `- ${att.originalName} (id: ${att.id}, mimeType: ${att.mimeType}, size: ${formatAttachmentBytes(att.size)} [${att.size} bytes])`,
          )
          const attHeader =
            scripts.length > 0
              ? 'Attachments (use bot_read_attachment(attachmentId) to read text/reference files; execute scripts with run_skill_script):'
              : 'Attachments (use bot_read_attachment(attachmentId) for extracted text/descriptions):'
          sections.push(`${attHeader}\n${attLines.join('\n')}`)
        }
        if (amendment) {
          const amendmentLines: string[] = [
            '---',
            '',
            '## Bot-specific amendment (supersedes conflicting details in the original skill above)',
            '',
            'Precedence rule: Where this amendment conflicts with the original shared skill above, follow this amendment. For all non-conflicting details, follow both the original skill and this amendment.',
            ...(amendment.summary ? [`Summary: ${amendment.summary}`] : []),
            `Updated: ${new Date(amendment.updatedAt).toISOString()}`,
            '',
            amendment.content,
          ]
          sections.push(amendmentLines.join('\n'))
        }
        return {
          text: sections.join('\n\n'),
          details: {
            found: true,
            ...(isSelf ? {} : { targetBotId }),
            source: 'library',
            skillSource: 'library',
            skillRefId: String(lib.id),
            handle: effective.handle,
            readOnly: true,
            amended: Boolean(amendment),
            ...(amendment
              ? {
                  amendment: {
                    summary: amendment.summary,
                    content: amendment.content,
                    createdAt: amendment.createdAt,
                    updatedAt: amendment.updatedAt,
                  },
                }
              : {}),
            inclusionOrigin: effective.inclusionOrigin,
            skill: {
              id: lib.id,
              handle: effective.handle,
              source: 'library',
              name: lib.name,
              description: lib.description,
              content: lib.content,
              readOnly: true,
              updatedAt: lib.updatedAt,
            },
            scripts,
            attachments: manifest,
          },
        }
      }

      // External read-only folder skill: resolve fresh files from disk on every get_skill call (FR-20).
      const sourceRec = db.skillLibrary.getSource(effective.sourceId)
      const freshBundle = await scanExternalSkillBundle({
        sourceId: effective.sourceId,
        sourceRootReal: sourceRec?.rootPath ?? effective.folderPath,
        relativePath: effective.relativePath,
        folderPath: effective.folderPath,
      })

      if (freshBundle.status !== 'valid') {
        return {
          text: `External skill "${effective.name}" (${effective.handle}) is currently invalid or unavailable on disk: ${freshBundle.validationError ?? 'unreadable SKILL.md'}.`,
          details: {
            found: false,
            ...(isSelf ? {} : { targetBotId }),
            source: 'external',
            skillSource: 'external',
            skillRefId: effective.externalId,
            sourceId: effective.sourceId,
            sourceLabel: effective.sourceLabel,
            relativePath: effective.relativePath,
            validationError: freshBundle.validationError,
          },
          isError: true,
        }
      }

      const freshName = freshBundle.name ?? effective.name
      const freshDesc = freshBundle.description ?? effective.description
      const freshContent = freshBundle.content
      const freshFiles = freshBundle.manifest
      const freshScripts = freshFiles.filter((f) => f.isScript)

      const freshFingerprint = computeExternalSkillFingerprint(freshBundle)
      const cachedFingerprint = computeExternalSkillFingerprint(effective.externalSkill)
      if (freshFingerprint !== cachedFingerprint) {
        db.skillLibrary.upsertExternalSkill({
          id: effective.externalId,
          sourceId: effective.sourceId,
          relativePath: effective.relativePath,
          folderPath: effective.folderPath,
          skillMdPath: effective.skillMdPath,
          name: freshBundle.name,
          description: freshBundle.description,
          content: freshBundle.content,
          status: freshBundle.status,
          validationError: freshBundle.validationError,
          contentHash: freshBundle.contentHash,
          manifest: freshBundle.manifest,
          fileCount: freshBundle.fileCount,
          scriptCount: freshBundle.scriptCount,
          manifestTruncated: freshBundle.manifestTruncated,
        })
      }
      if (isSelf) {
        db.upsertLoadedSkill({
          botId: targetBotId,
          source: 'external',
          skillRef: effective.externalId,
          skillNameAtLoad: freshName,
          loadedHash: freshFingerprint,
        })
        onSkillLoaded?.({
          botId: targetBotId,
          source: 'external',
          skillRef: effective.externalId,
          loadedHash: freshFingerprint,
        })
      }

      const sections: string[] = [
        `Skill "${freshName}" (handle: ${effective.handle}, source: External [${effective.sourceLabel}/${effective.relativePath}], read-only)`,
        `Source folder: ${effective.folderPath}`,
        ...(freshDesc ? [`Description: ${freshDesc}`] : []),
        freshContent,
      ]

      if (freshScripts.length > 0) {
        const scriptLines = freshScripts.map(
          (s) =>
            `- ${s.relativePath} (id: ${s.handle}, runtime: ${s.runtime ?? 'unknown'}, executable: ${s.executable ? 'yes' : 'no'}, size: ${formatAttachmentBytes(s.sizeBytes)} [${s.sizeBytes} bytes]${s.shebang ? `, shebang: ${s.shebang}` : ''})`,
        )
        sections.push(
          `Scripts & Executables (execute with run_skill_script(skill="${freshName}", script="<relativePath or id>", args=[...]) — stages the full skill folder preserving nested paths):\n${scriptLines.join('\n')}`,
        )
      }

      if (freshFiles.length > 0) {
        const fileLines = freshFiles.map(
          (f) =>
            `- ${f.relativePath} (id: ${f.handle}, kind: ${f.kind}, mimeType: ${f.mimeType}, size: ${formatAttachmentBytes(f.sizeBytes)} [${f.sizeBytes} bytes]${f.executable ? ', executable' : ''}${f.runtime ? `, runtime: ${f.runtime}` : ''})`,
        )
        const truncatedNote = freshBundle.manifestTruncated
          ? '\n(manifest truncated at bounded file/depth limit)'
          : ''
        sections.push(
          `Bundle files (use bot_read_attachment(attachmentId) to read text/reference files; execute scripts/binaries with run_skill_script):\n${fileLines.join('\n')}${truncatedNote}`,
        )
      }

      return {
        text: sections.join('\n\n'),
        details: {
          found: true,
          ...(isSelf ? {} : { targetBotId }),
          source: 'external',
          skillSource: 'external',
          skillRefId: effective.externalId,
          sourceId: effective.sourceId,
          sourceLabel: effective.sourceLabel,
          relativePath: effective.relativePath,
          handle: effective.handle,
          readOnly: true,
          inclusionOrigin: effective.inclusionOrigin,
          skill: {
            id: effective.externalId,
            handle: effective.handle,
            source: 'external',
            sourceId: effective.sourceId,
            sourceLabel: effective.sourceLabel,
            relativePath: effective.relativePath,
            folderPath: effective.folderPath,
            name: freshName,
            description: freshDesc,
            content: freshContent,
            readOnly: true,
            updatedAt: effective.updatedAt,
          },
          scripts: freshScripts.map((s) => ({
            id: s.handle,
            originalName: s.relativePath,
            relativePath: s.relativePath,
            runtime: s.runtime,
            executable: s.executable,
            shebang: s.shebang ?? null,
            mimeType: s.mimeType,
            size: s.sizeBytes,
          })),
          attachments: freshFiles.map((f) => ({
            id: f.handle,
            originalName: f.relativePath,
            relativePath: f.relativePath,
            kind: f.kind,
            mimeType: f.mimeType,
            size: f.sizeBytes,
            executable: f.executable,
            runtime: f.runtime,
          })),
        },
      }
    },
  }

  const addSkillTool: BotTool = {
    name: 'add_skill',
    label: 'Add skill',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: `Save or update a reusable skill (name, ≤${BOT_SKILL_DESCRIPTION_MAX_CHARS}-char description, instructions, and optional linked/removed attachments)`,
    description:
      `Save a reusable skill for this bot (or an owned direct team member when botId is passed by its team leader), or update an existing skill with the same normalized name. Follow Agent Skills conventions: name must be lowercase letters/digits/single hyphens (≤${BOT_SKILL_NAME_MAX_CHARS} chars), description is a required concise single-line routing summary (≤${BOT_SKILL_DESCRIPTION_MAX_CHARS} chars) shown verbatim in AGENTS.md explaining when to use the skill, and content is the full Markdown instructions. Optionally pass attachmentIds (existing unattached target-bot-owned attachment IDs — e.g. files stored via bot_attachment_add for that bot — or attachments already linked to this skill) to link files/scripts to the skill, and removeAttachmentIds to permanently delete attachments currently linked to this skill. Message-owned attachments cannot be stolen directly (create an unattached copy with bot_attachment_add(..., dedupe: false) first); all validations are atomic.`,
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        name: {
          type: 'string',
          description: `Unique skill slug: lowercase letters, digits, and single internal hyphens (≤${BOT_SKILL_NAME_MAX_CHARS} chars), e.g. "release-checklist".`,
        },
        description: {
          type: 'string',
          description: `Concise single-line routing summary of what the skill does and when to use it (required, ≤${BOT_SKILL_DESCRIPTION_MAX_CHARS} chars; rendered verbatim in AGENTS.md).`,
        },
        content: {
          type: 'string',
          description: 'Full Markdown instructions for carrying out the skill (required).',
        },
        sourceMessageId: {
          type: 'integer',
          description: 'Optional numeric message ID in the target bot’s transcript where this skill came from.',
        },
        attachmentIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional array of existing unattached target-bot-owned attachment IDs (e.g. from bot_attachment_add) or IDs already linked to this skill to link additively.',
        },
        removeAttachmentIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional array of attachment IDs currently linked to this skill to permanently remove (deletes DB row, search entry, and stored file).',
        },
      },
      required: ['name', 'description', 'content'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('add_skill', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const db = getDb()
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { saved: false, code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const name = typeof params.name === 'string' ? params.name.trim() : ''
      const rawDescription = typeof params.description === 'string' ? params.description : ''
      const content = typeof params.content === 'string' ? params.content.trim() : ''

      const descResult = validateSkillDescription(rawDescription)
      const validationError =
        skillNameError(name) ?? (descResult.ok ? undefined : descResult.error) ?? skillContentError(content)
      if (validationError || !descResult.ok) {
        return { text: validationError ?? 'Skill description is required.', details: { saved: false }, isError: true }
      }

      const parsedLinkIds = parseOptionalStringIdArray(params.attachmentIds, 'attachmentIds')
      if (!parsedLinkIds.ok) {
        return { text: parsedLinkIds.error, details: { saved: false }, isError: true }
      }
      const parsedRemoveIds = parseOptionalStringIdArray(params.removeAttachmentIds, 'removeAttachmentIds')
      if (!parsedRemoveIds.ok) {
        return { text: parsedRemoveIds.error, details: { saved: false }, isError: true }
      }

      // FR-9: reject Skill Library or external attachment handles in bot-local add_skill.
      for (const attId of [...(parsedLinkIds.ids ?? []), ...(parsedRemoveIds.ids ?? [])]) {
        if (attId.startsWith(LIBRARY_ATTACHMENT_HANDLE_PREFIX) || attId.startsWith(EXTERNAL_FILE_HANDLE_PREFIX)) {
          return {
            text: `Attachment "${attId}" belongs to the profile Skill Library or an external skill and cannot be linked to or removed from a bot-local skill.`,
            details: { saved: false, error: 'library-attachment-forbidden' },
            isError: true,
          }
        }
      }

      const sourceCheck = resolveOptionalSourceMessageId(
        db,
        targetBotId,
        target.name,
        params.sourceMessageId,
        getLatestMessageId,
      )
      if (!sourceCheck.ok) {
        return { text: sourceCheck.error, details: { saved: false }, isError: true }
      }

      // FR-8: block bot-local skill creation/update when name collides with an included library or external skill for target bot.
      const collision = checkBotLocalSkillNameCollision(db, targetBotId, name)
      if (!collision.ok) {
        return {
          text: collision.error,
          details: { saved: false, error: 'effective-name-collision', conflictingSource: collision.conflictingSource },
          isError: true,
        }
      }

      let result
      try {
        result = db.upsertSkillWithAttachments(targetBotId, {
          name,
          description: descResult.description,
          content,
          sourceMessageId: sourceCheck.sourceMessageId,
          attachmentIds: parsedLinkIds.ids,
          removeAttachmentIds: parsedRemoveIds.ids,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { text: message, details: { saved: false, error: message }, isError: true }
      }

      if (result.removedAttachments.length > 0) {
        await removeAttachmentFilesFromDisk(result.removedAttachments)
        onAttachmentsRemoved?.(targetBotId, result.removedAttachments)
      }
      if (result.linkedAttachments.length > 0) {
        onAttachmentsLinked?.(targetBotId, result.linkedAttachments)
      }
      await onKnowledgeChanged?.(targetBotId, 'skill', { metadataChanged: result.metadataChanged })

      const verb = result.updated ? 'Updated' : 'Saved'
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)
      const textLines = [`${verb} skill "${result.item.name}" (id: ${result.item.id})${targetSuffix}: ${result.item.description}`]
      const auditParts = [`${verb} skill "${result.item.name}" (#${result.item.id})${targetSuffix}`]

      if (result.linkedAttachments.length > 0) {
        const summary = formatAttachmentAuditList(result.linkedAttachments)
        textLines.push(`Linked attachments: ${summary}`)
        auditParts.push(`linked: ${summary}`)
      }
      if (result.alreadyLinkedAttachments.length > 0) {
        const summary = formatAttachmentAuditList(result.alreadyLinkedAttachments)
        textLines.push(`Already linked attachments: ${summary}`)
      }
      if (result.removedAttachments.length > 0) {
        const summary = formatAttachmentAuditList(result.removedAttachments)
        textLines.push(`Removed attachments: ${summary}`)
        auditParts.push(`removed: ${summary}`)
      }

      const toBrief = (att: BotAttachmentRecord) => {
        const runtime = detectSkillScriptRuntime(att.originalName)
        return {
          id: att.id,
          originalName: att.originalName,
          mimeType: att.mimeType,
          size: att.sizeBytes,
          storedPath: att.storedPath,
          ...(runtime ? { runtime } : {}),
        }
      }
      const currentAttachments = db.listAttachmentsByKnowledge(targetBotId, result.item.id)
      if (isSelf) {
        const updatedHash = computeLocalSkillFingerprint(result.item, currentAttachments)
        db.updateLoadedSkillIfPresent({
          botId: targetBotId,
          source: 'local',
          skillRef: String(result.item.id),
          skillNameAtLoad: result.item.name ?? String(result.item.id),
          loadedHash: updatedHash,
        })
        onSkillLoaded?.({
          botId: targetBotId,
          source: 'local',
          skillRef: String(result.item.id),
          loadedHash: updatedHash,
        })
      }

      return {
        text: textLines.join('\n'),
        activityDetail: redact(auditParts.join('; ')),
        details: {
          saved: true,
          updated: result.updated,
          metadataChanged: result.metadataChanged,
          ...(isSelf ? {} : { targetBotId }),
          skill: result.item,
          linkedAttachments: result.linkedAttachments.map(toBrief),
          alreadyLinkedAttachments: result.alreadyLinkedAttachments.map(toBrief),
          removedAttachments: result.removedAttachments.map(toBrief),
          attachments: currentAttachments.map(toBrief),
          scripts: extractSkillScriptManifest(currentAttachments),
        },
      }
    },
  }

  const removeSkillTool: BotTool = {
    name: 'remove_skill',
    label: 'Remove skill',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Delete one saved skill by its numeric id or slug name',
    description:
      'Permanently delete a saved bot-local skill belonging to this bot (or an owned direct team member when botId is passed by its team leader) by its numeric id or slug name (and any attachments linked to that skill).',
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        id: {
          type: 'integer',
          description: 'Numeric id of the skill to remove (e.g. from list_skills).',
        },
        name: {
          type: 'string',
          description: 'Slug name of the skill to remove.',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('remove_skill', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const db = getDb()
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { removed: false, code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)
      const rawName = typeof params.name === 'string' ? params.name.trim() : ''
      const hasIdArg = params.id !== undefined && params.id !== null && params.id !== ''

      // FR-8 / FR-9 / FR-20: reject Skill Library and External skill handles immediately.
      const rawIdStr = typeof params.id === 'string' ? params.id.trim() : ''
      const parsedIdHandle = rawIdStr ? parseSkillHandle(rawIdStr) : null
      const parsedNameHandle = rawName ? parseSkillHandle(rawName) : null
      if (
        (parsedIdHandle && parsedIdHandle.source !== 'local') ||
        (parsedNameHandle && parsedNameHandle.source !== 'local')
      ) {
        const rejected =
          parsedIdHandle && parsedIdHandle.source !== 'local' ? parsedIdHandle : parsedNameHandle!
        return {
          text: 'Skill Library and External skills are user-managed and cannot be modified or removed by bot tools. Manage library inclusions in the Knowledge panel or Skill Library UI.',
          details: {
            removed: false,
            error: 'library-skill-readonly',
            skillSource: rejected.source,
            skillRefId: rejected.id,
          },
          isError: true,
        }
      }

      const id = hasIdArg ? optionalInt(parsedIdHandle ? parsedIdHandle.id : params.id) : undefined

      if (!rawName && !hasIdArg) {
        return { text: 'Provide either a skill id or name to remove.', details: { removed: false }, isError: true }
      }
      if (hasIdArg && (id === undefined || id <= 0)) {
        return { text: 'Provide a valid positive numeric skill id.', details: { removed: false }, isError: true }
      }

      let targetSkill = null
      if (id !== undefined && rawName) {
        const byId = db.getKnowledge(targetBotId, { id, kind: 'skill', touch: false })
        const byName = db.getKnowledge(targetBotId, { name: rawName, kind: 'skill', touch: false })
        if (!byId && !byName) {
          const eff = resolveSingleEffectiveSkill(db, targetBotId, { name: rawName, touch: false })
          if (eff.ok && eff.skill.source !== 'local') {
            return {
              text: `Skill "${rawName}" (${eff.skill.handle}) is a user-managed ${eff.skill.source === 'library' ? 'Skill Library' : 'External'} skill and cannot be removed with remove_skill.`,
              details: {
                removed: false,
                error: 'library-skill-readonly',
                skillSource: eff.skill.source,
                skillRefId: eff.skill.source === 'library' ? String(eff.skill.libraryId) : eff.skill.externalId,
              },
              isError: true,
            }
          }
          return {
            text: `Skill "${rawName}" (#${id}) was not found${targetSuffix || ' for this bot'}.`,
            details: { removed: false },
            isError: true,
          }
        }
        if (!byId || !byName || byId.id !== byName.id) {
          return {
            text: `Ambiguous skill removal: id #${id} and name "${rawName}" do not refer to the same skill.`,
            details: { removed: false, ambiguous: true },
            isError: true,
          }
        }
        targetSkill = byId
      } else {
        targetSkill = db.getKnowledge(targetBotId, {
          ...(id !== undefined ? { id } : { name: rawName }),
          kind: 'skill',
          touch: false,
        })
      }

      if (!targetSkill) {
        if (rawName) {
          const eff = resolveSingleEffectiveSkill(db, targetBotId, { name: rawName, touch: false })
          if (eff.ok && eff.skill.source !== 'local') {
            return {
              text: `Skill "${rawName}" (${eff.skill.handle}) is a user-managed ${eff.skill.source === 'library' ? 'Skill Library' : 'External'} skill and cannot be removed with remove_skill.`,
              details: {
                removed: false,
                error: 'library-skill-readonly',
                skillSource: eff.skill.source,
                skillRefId: eff.skill.source === 'library' ? String(eff.skill.libraryId) : eff.skill.externalId,
              },
              isError: true,
            }
          }
        }
        const label = rawName ? `"${rawName}"` : `#${id}`
        return { text: `Skill ${label} was not found${targetSuffix || ' for this bot'}.`, details: { removed: false }, isError: true }
      }

      const deleted = await hardDeleteBotKnowledge(db, targetBotId, targetSkill.id, 'skill')
      if (!deleted) {
        return { text: `Skill #${targetSkill.id} was not found${targetSuffix || ' for this bot'}.`, details: { removed: false }, isError: true }
      }
      if (isSelf) {
        db.deleteLoadedSkill(targetBotId, 'local', String(deleted.item.id))
        onSkillLoaded?.({
          botId: targetBotId,
          source: 'local',
          skillRef: String(deleted.item.id),
          loadedHash: null,
        })
      }
      if (deleted.removedAttachments.length > 0) {
        onAttachmentsRemoved?.(targetBotId, deleted.removedAttachments)
      }
      await onKnowledgeChanged?.(targetBotId, 'skill', { metadataChanged: true })
      const deletedAttSummary =
        deleted.removedAttachments.length > 0
          ? `; deleted attachments: ${formatAttachmentAuditList(deleted.removedAttachments)}`
          : ''
      return {
        text: `Removed skill "${deleted.item.name}" (id: ${deleted.item.id})${targetSuffix}.`,
        activityDetail: redact(`Removed skill "${deleted.item.name}" (#${deleted.item.id})${targetSuffix}${deletedAttSummary}`),
        details: {
          removed: true,
          ...(isSelf ? {} : { targetBotId }),
          skill: deleted.item,
          removedAttachments: deleted.removedAttachments.length,
        },
      }
    },
  }

  const formatOutgoingLinksText = (links: readonly BotMemoryOutgoingLink[]): string[] => {
    if (links.length === 0) return []
    const lines = [`Outgoing wikilinks (${links.length}):`]
    for (const link of links) {
      const labelPart = link.label ? ` as "${link.label}"` : ''
      if (link.status === 'resolved' && link.resolvedId !== null) {
        lines.push(`- [[${link.target}]]${labelPart} -> #${link.resolvedId} "${link.resolvedName}" (resolved)`)
      } else {
        lines.push(`- [[${link.target}]]${labelPart} -> unresolved`)
      }
    }
    return lines
  }

  const resolveMemoryByIdOrName = (
    db: BotsDb,
    targetBotId: string,
    targetSuffix: string,
    rawId: unknown,
    rawName: unknown,
    actionLabel: string,
  ):
    | { ok: true; memory: NonNullable<ReturnType<BotsDb['getKnowledge']>> }
    | { ok: false; text: string; details: Record<string, unknown> } => {
    const hasIdArg = rawId !== undefined && rawId !== null && rawId !== ''
    const parsedId = hasIdArg ? parsePositiveIntId(rawId) : null
    const rawNameStr = typeof rawName === 'string' ? rawName.trim() : ''
    const unwrappedName = rawNameStr ? unwrapWikilinkTarget(rawNameStr) : ''

    if (!hasIdArg && !unwrappedName) {
      return {
        ok: false,
        text: `Provide a memory id or title to ${actionLabel}.`,
        details: { ok: false },
      }
    }
    if (hasIdArg && parsedId === null) {
      return {
        ok: false,
        text: 'Provide a valid positive numeric memory id.',
        details: { ok: false },
      }
    }

    if (parsedId !== null && unwrappedName) {
      const byId = db.getKnowledge(targetBotId, { id: parsedId, kind: 'memory', touch: false })
      const byName = db.getKnowledge(targetBotId, { name: unwrappedName, kind: 'memory', touch: false })
      if (!byId && !byName) {
        return {
          ok: false,
          text: `Memory "${unwrappedName}" (#${parsedId}) was not found${targetSuffix || ' for this bot'}.`,
          details: { ok: false },
        }
      }
      if (!byId || !byName || byId.id !== byName.id) {
        return {
          ok: false,
          text: `Ambiguous memory reference: id #${parsedId} and title "${unwrappedName}" do not refer to the same memory.`,
          details: { ok: false, ambiguous: true },
        }
      }
      return { ok: true, memory: byId }
    }

    const found = db.getKnowledge(targetBotId, {
      ...(parsedId !== null ? { id: parsedId } : { name: unwrappedName }),
      kind: 'memory',
      touch: false,
    })
    if (!found) {
      const label = unwrappedName ? `"${unwrappedName}"` : `#${parsedId}`
      return {
        ok: false,
        text: `Memory ${label} was not found${targetSuffix || ' for this bot'}.`,
        details: { ok: false },
      }
    }
    return { ok: true, memory: found }
  }

  const saveMemoryTool: BotTool = {
    name: 'save_memory',
    label: 'Save memory',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Create or update a tagged Markdown memory document (supports [[Wikilinks]])',
    description:
      'Create or update a durable per-bot Markdown memory document (for this bot, or an owned direct team member when botId is passed by its team leader). Creating requires `name` (title) and `content`. Updating by `id` may rename the document and atomically updates matching [[Wikilinks]] across the bot’s memory documents (preserving aliases and code spans). When `tags` is provided, replaces the document’s tags atomically using existing tags (unknown tags fail instead of being silently created); omit `tags` to preserve existing tags.',
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        id: {
          type: 'integer',
          description: 'Optional numeric memory id to update (allows renaming via `name`).',
        },
        name: {
          type: 'string',
          description: 'Memory document title (unique per bot after case/whitespace normalization).',
        },
        summary: {
          type: 'string',
          description: 'Optional concise summary shown in memory listings (pass empty string to clear).',
        },
        content: {
          type: 'string',
          description: 'Markdown document body (required when creating; omit when updating to keep existing body).',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional list of existing tag names to replace the document’s tag set atomically; omit to preserve existing tags.',
        },
        sourceMessageId: {
          type: 'integer',
          description: 'Optional numeric message id from the target bot’s transcript that prompted this memory.',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('save_memory', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const db = getDb()
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { saved: false, code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)

      const hasIdArg = params.id !== undefined && params.id !== null && params.id !== ''
      const id = hasIdArg ? parsePositiveIntId(params.id) : null
      if (hasIdArg && id === null) {
        return { text: 'Provide a valid positive numeric memory id.', details: { saved: false }, isError: true }
      }

      const name = typeof params.name === 'string' ? params.name : undefined
      if (params.name !== undefined && typeof params.name !== 'string') {
        return { text: 'Memory title (`name`) must be a string.', details: { saved: false }, isError: true }
      }
      const summary =
        params.summary === undefined
          ? undefined
          : params.summary === null
            ? null
            : typeof params.summary === 'string'
              ? params.summary
              : (() => undefined)()
      if (params.summary !== undefined && params.summary !== null && typeof params.summary !== 'string') {
        return { text: 'Memory `summary` must be a string or null.', details: { saved: false }, isError: true }
      }
      const content = typeof params.content === 'string' ? params.content : undefined
      if (params.content !== undefined && typeof params.content !== 'string') {
        return { text: 'Memory `content` must be a string.', details: { saved: false }, isError: true }
      }

      let tags: string[] | undefined
      if (params.tags !== undefined) {
        if (!Array.isArray(params.tags) || params.tags.some((t) => typeof t !== 'string')) {
          return {
            text: 'Invalid `tags`: expected an array of tag name strings.',
            details: { saved: false },
            isError: true,
          }
        }
        tags = params.tags as string[]
      }

      const sourceMsg = resolveOptionalSourceMessageId(
        db,
        targetBotId,
        target.name,
        params.sourceMessageId,
        getLatestMessageId,
      )
      if (!sourceMsg.ok) {
        return { text: sourceMsg.error, details: { saved: false }, isError: true }
      }

      let result: ReturnType<BotsDb['saveMemory']>
      try {
        result = db.saveMemory(targetBotId, {
          ...(id !== null ? { id } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(summary !== undefined ? { description: summary } : {}),
          ...(content !== undefined ? { content } : {}),
          ...(tags !== undefined ? { tags } : {}),
          sourceMessageId: sourceMsg.sourceMessageId,
        })
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        return { text: message, details: { saved: false, error: message }, isError: true }
      }

      await onKnowledgeChanged?.(targetBotId, 'memory', { metadataChanged: false })

      const tagNames = (result.item.tags ?? []).map((t) => `#${t.name}`)
      const lines = [
        `${result.updated ? 'Updated' : 'Saved'} memory "${result.item.name}" (id: #${result.item.id})${targetSuffix}.`,
      ]
      if (result.renamedFrom) {
        const rewrittenNote =
          result.rewrittenDocumentIds.length > 0
            ? ` (updated wikilinks in ${result.rewrittenDocumentIds.length} ${result.rewrittenDocumentIds.length === 1 ? 'document' : 'documents'})`
            : ''
        lines.push(`Renamed from "${result.renamedFrom}"${rewrittenNote}.`)
      }
      if (result.item.description) {
        lines.push(`Summary: ${result.item.description}`)
      }
      lines.push(`Tags: ${tagNames.length > 0 ? tagNames.join(', ') : '(none)'}`)
      lines.push(...formatOutgoingLinksText(result.outgoingLinks))

      const auditParts = [
        `${result.updated ? 'Updated' : 'Saved'} memory "${result.item.name}" (#${result.item.id})${targetSuffix}`,
      ]
      if (result.renamedFrom) auditParts.push(`renamed from "${result.renamedFrom}"`)
      if (tags !== undefined) auditParts.push(`tags: ${tagNames.length > 0 ? tagNames.join(', ') : 'none'}`)

      return {
        text: lines.join('\n'),
        activityDetail: redact(auditParts.join('; ')),
        details: {
          saved: true,
          updated: result.updated,
          ...(isSelf ? {} : { targetBotId }),
          memory: result.item,
          tags: result.item.tags ?? [],
          renamedFrom: result.renamedFrom ?? null,
          rewrittenDocumentIds: result.rewrittenDocumentIds,
          outgoingLinks: result.outgoingLinks,
        },
      }
    },
  }

  const listMemoriesTool: BotTool = {
    name: 'list_memories',
    label: 'List memories',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Search or list saved memory documents by query and/or tags',
    description:
      'List or full-text search durable memory documents for this bot (or an owned direct team member when botId is passed by its team leader). Filter optionally by `query`, `tag`, and/or `tags` (AND semantics across tags via tag links). Returns ids, titles, summaries, tags, and timestamps without touching last_used_at.',
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        query: {
          type: 'string',
          description: 'Optional full-text search query across titles, summaries, and Markdown content.',
        },
        tag: {
          type: 'string',
          description: 'Optional single tag name to filter by (optional leading #).',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of tag names (memories must have all specified tags).',
        },
        limit: {
          type: 'integer',
          description: 'Max number of memory documents to return (1–50, default 20).',
          minimum: 1,
          maximum: 50,
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('list_memories', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const db = getDb()
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { count: 0, memories: [], code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)

      const query = typeof params.query === 'string' ? params.query.trim() : ''
      const limit = Math.max(1, Math.min(50, optionalInt(params.limit) ?? 20))
      const filterTags: string[] = []
      if (params.tag !== undefined) {
        if (typeof params.tag !== 'string') {
          return { text: 'Invalid `tag`: expected a string.', details: { count: 0, memories: [] }, isError: true }
        }
        const parsed = validateMemoryTag(params.tag)
        if (!parsed.ok) {
          return { text: parsed.error, details: { count: 0, memories: [] }, isError: true }
        }
        filterTags.push(parsed.name)
      }
      if (params.tags !== undefined) {
        if (!Array.isArray(params.tags) || params.tags.some((t) => typeof t !== 'string')) {
          return {
            text: 'Invalid `tags`: expected an array of strings.',
            details: { count: 0, memories: [] },
            isError: true,
          }
        }
        for (const rawTag of params.tags as string[]) {
          const parsed = validateMemoryTag(rawTag)
          if (!parsed.ok) {
            return { text: parsed.error, details: { count: 0, memories: [] }, isError: true }
          }
          filterTags.push(parsed.name)
        }
      }

      const items = db.listKnowledge(targetBotId, {
        kind: 'memory',
        ...(query ? { query } : {}),
        ...(filterTags.length > 0 ? { tags: filterTags } : {}),
        limit,
      })

      const memories = items.map((item) => ({
        id: item.id,
        name: item.name ?? `Memory #${item.id}`,
        summary: item.description,
        tags: (item.tags ?? []).map((t) => t.name),
        tagRefs: item.tags ?? [],
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        lastUsedAt: item.lastUsedAt,
        sourceMessageId: item.sourceMessageId,
      }))

      if (memories.length === 0) {
        const filterDesc = [
          query ? `query "${query}"` : '',
          filterTags.length > 0 ? `tags [${filterTags.map((t) => `#${t}`).join(', ')}]` : '',
        ]
          .filter(Boolean)
          .join(' and ')
        return {
          text: filterDesc
            ? `No memory documents matched ${filterDesc}${targetSuffix}.`
            : `No memory documents saved${targetSuffix} yet.`,
          details: { count: 0, ...(isSelf ? {} : { targetBotId }), memories: [] },
        }
      }

      const lines = [
        `Found ${memories.length} memory ${memories.length === 1 ? 'document' : 'documents'}${targetSuffix}:`,
      ]
      for (const mem of memories) {
        const tagText = mem.tags.length > 0 ? ` [${mem.tags.map((t) => `#${t}`).join(', ')}]` : ''
        const summaryText = mem.summary ? ` — ${mem.summary}` : ''
        lines.push(`- #${mem.id} "${mem.name}"${tagText}${summaryText}`)
      }
      return {
        text: lines.join('\n'),
        details: {
          count: memories.length,
          ...(isSelf ? {} : { targetBotId }),
          memories,
        },
      }
    },
  }

  const getMemoryTool: BotTool = {
    name: 'get_memory',
    label: 'Get memory',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Read a full memory document by id, title, or [[Wikilink]] target',
    description:
      'Read the full Markdown content, tags, timestamps, and resolved outgoing [[Wikilink]] metadata for one memory document belonging to this bot (or an owned direct team member when botId is passed by its team leader). Accepts numeric `id`, title, or wikilink target (`[[Title]]` / `[[Title|Label]]`). Touches last_used_at; never creates missing targets.',
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        id: {
          type: 'integer',
          description: 'Numeric id of the memory document.',
        },
        name: {
          type: 'string',
          description: 'Memory title or wikilink target (e.g. "Auth Flow" or "[[Auth Flow|login]]").',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('get_memory', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const db = getDb()
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { found: false, code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)

      const hasIdArg = params.id !== undefined && params.id !== null && params.id !== ''
      const parsedId = hasIdArg ? parsePositiveIntId(params.id) : null
      const rawName = typeof params.name === 'string' ? params.name.trim() : ''
      const targetName = rawName ? unwrapWikilinkTarget(rawName) : ''

      if (!hasIdArg && !targetName) {
        return {
          text: 'Provide a memory id, title, or wikilink target to read.',
          details: { found: false },
          isError: true,
        }
      }
      if (hasIdArg && parsedId === null) {
        return { text: 'Provide a valid positive numeric memory id.', details: { found: false }, isError: true }
      }

      const memory = db.getKnowledge(targetBotId, {
        ...(parsedId !== null ? { id: parsedId } : { name: targetName }),
        kind: 'memory',
        touch: true,
      })

      if (!memory) {
        const label = targetName ? `"${targetName}"` : `#${parsedId}`
        return {
          text: `Memory ${label} was not found${targetSuffix || ' for this bot'}.`,
          details: { found: false, ...(isSelf ? {} : { targetBotId }) },
          isError: true,
        }
      }

      const allBotMemories = db.listKnowledge(targetBotId, { kind: 'memory' })
      const outgoingLinks = resolveMemoryOutgoingLinks(memory.content, allBotMemories)
      const tagNames = (memory.tags ?? []).map((t) => `#${t.name}`)

      const lines = [
        `# ${memory.name ?? `Memory #${memory.id}`} (#${memory.id})`,
        ...(memory.description ? [`Summary: ${memory.description}`] : []),
        `Tags: ${tagNames.length > 0 ? tagNames.join(', ') : '(none)'}`,
        ...formatOutgoingLinksText(outgoingLinks),
        '',
        memory.content,
      ]

      return {
        text: lines.join('\n'),
        details: {
          found: true,
          ...(isSelf ? {} : { targetBotId }),
          memory,
          tags: memory.tags ?? [],
          outgoingLinks,
        },
      }
    },
  }

  const removeMemoryTool: BotTool = {
    name: 'remove_memory',
    label: 'Remove memory',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Delete one saved memory document by id or title',
    description:
      'Permanently delete a saved memory document belonging to this bot (or an owned direct team member when botId is passed by its team leader) by numeric `id` or title (`name`), removing its FTS entry, tag links, and any linked attachments.',
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        id: {
          type: 'integer',
          description: 'Numeric id of the memory document to remove.',
        },
        name: {
          type: 'string',
          description: 'Title (or wikilink target) of the memory document to remove.',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('remove_memory', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const db = getDb()
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { removed: false, code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)

      const resolved = resolveMemoryByIdOrName(db, targetBotId, targetSuffix, params.id, params.name, 'remove')
      if (!resolved.ok) {
        return { text: resolved.text, details: { removed: false, ...resolved.details }, isError: true }
      }

      const deleted = await hardDeleteBotKnowledge(db, targetBotId, resolved.memory.id, 'memory')
      if (!deleted) {
        return {
          text: `Memory #${resolved.memory.id} was not found${targetSuffix || ' for this bot'}.`,
          details: { removed: false },
          isError: true,
        }
      }
      if (deleted.removedAttachments.length > 0) {
        onAttachmentsRemoved?.(targetBotId, deleted.removedAttachments)
      }
      await onKnowledgeChanged?.(targetBotId, 'memory', { metadataChanged: false })
      const deletedAttSummary =
        deleted.removedAttachments.length > 0
          ? `; deleted attachments: ${formatAttachmentAuditList(deleted.removedAttachments)}`
          : ''
      return {
        text: `Removed memory "${deleted.item.name}" (id: #${deleted.item.id})${targetSuffix}.`,
        activityDetail: redact(
          `Removed memory "${deleted.item.name}" (#${deleted.item.id})${targetSuffix}${deletedAttSummary}`,
        ),
        details: {
          removed: true,
          ...(isSelf ? {} : { targetBotId }),
          memory: deleted.item,
          removedAttachments: deleted.removedAttachments.length,
        },
      }
    },
  }

  const listMemoryTagsTool: BotTool = {
    name: 'list_memory_tags',
    label: 'List memory tags',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'List all memory tags and their document counts',
    description:
      'List all memory tags defined for this bot (or an owned direct team member when botId is passed by its team leader), including the number of memory documents linked to each tag.',
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('list_memory_tags', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const db = getDb()
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { count: 0, tags: [], code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)

      const tags = db.listMemoryTags(targetBotId)
      if (tags.length === 0) {
        return {
          text: `No memory tags defined${targetSuffix} yet.`,
          details: { count: 0, ...(isSelf ? {} : { targetBotId }), tags: [] },
        }
      }
      const lines = [`Memory tags (${tags.length})${targetSuffix}:`]
      for (const tag of tags) {
        lines.push(
          `- #${tag.name} (id: ${tag.id}, ${tag.memoryCount} ${tag.memoryCount === 1 ? 'memory' : 'memories'})`,
        )
      }
      return {
        text: lines.join('\n'),
        details: {
          count: tags.length,
          ...(isSelf ? {} : { targetBotId }),
          tags,
        },
      }
    },
  }

  const manageMemoryTagsTool: BotTool = {
    name: 'manage_memory_tags',
    label: 'Manage memory tags',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Create, assign, remove, rename, or delete memory tags',
    description:
      `Manage per-bot memory tags (for this bot, or an owned direct team member when botId is passed by its team leader). Actions: "create" (explicit & idempotent, max ${BOT_MEMORY_TAG_MAX_CHARS} chars, no newlines/commas), "add" (assign existing tag to a memory by memoryId/memoryName; errors on unknown tag), "remove" (unassign tag from a memory), "rename" (rename tag preserving all links via newName), "delete" (delete tag and its links atomically).`,
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        action: {
          type: 'string',
          enum: ['create', 'add', 'remove', 'rename', 'delete'],
          description: 'Tag action to perform.',
        },
        tag: {
          type: 'string',
          description: 'Tag name (optional leading # is normalized; display casing is preserved).',
        },
        memoryId: {
          type: 'integer',
          description: 'Numeric memory id (for action "add" or "remove").',
        },
        memoryName: {
          type: 'string',
          description: 'Memory title or wikilink target (for action "add" or "remove").',
        },
        newName: {
          type: 'string',
          description: 'New tag name (required when action is "rename").',
        },
      },
      required: ['action', 'tag'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('manage_memory_tags', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const db = getDb()
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { ok: false, code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)

      const action = typeof params.action === 'string' ? params.action.trim() : ''
      if (!['create', 'add', 'remove', 'rename', 'delete'].includes(action)) {
        return {
          text: 'Invalid action. Use one of: create, add, remove, rename, delete.',
          details: { ok: false },
          isError: true,
        }
      }
      if (typeof params.tag !== 'string' || !params.tag.trim()) {
        return { text: 'Provide a non-empty `tag` name.', details: { ok: false }, isError: true }
      }
      const parsedTag = validateMemoryTag(params.tag)
      if (!parsedTag.ok) {
        return { text: parsedTag.error, details: { ok: false }, isError: true }
      }

      try {
        if (action === 'create') {
          const res = db.createMemoryTag(targetBotId, parsedTag.name)
          if (res.created) {
            await onKnowledgeChanged?.(targetBotId, 'memory', { metadataChanged: false })
          }
          const msg = res.created
            ? `Created tag #${res.tag.name} (id: ${res.tag.id})${targetSuffix}.`
            : `Tag #${res.tag.name} (id: ${res.tag.id}) already exists${targetSuffix}.`
          return {
            text: msg,
            activityDetail: redact(msg),
            details: { ok: true, action, created: res.created, ...(isSelf ? {} : { targetBotId }), tag: res.tag },
          }
        }

        if (action === 'rename') {
          if (typeof params.newName !== 'string' || !params.newName.trim()) {
            return { text: 'Provide a non-empty `newName` to rename the tag.', details: { ok: false }, isError: true }
          }
          const res = db.renameMemoryTag(targetBotId, { name: parsedTag.name }, params.newName)
          if (res.updated) {
            await onKnowledgeChanged?.(targetBotId, 'memory', { metadataChanged: false })
          }
          const msg = res.updated
            ? `Renamed tag #${res.previousName} to #${res.tag.name} (id: ${res.tag.id}, ${res.tag.memoryCount} ${res.tag.memoryCount === 1 ? 'memory' : 'memories'} preserved)${targetSuffix}.`
            : `Tag #${res.tag.name} already has that name${targetSuffix}.`
          return {
            text: msg,
            activityDetail: redact(msg),
            details: {
              ok: true,
              action,
              updated: res.updated,
              previousName: res.previousName,
              ...(isSelf ? {} : { targetBotId }),
              tag: res.tag,
            },
          }
        }

        if (action === 'delete') {
          const res = db.deleteMemoryTag(targetBotId, { name: parsedTag.name })
          if (!res) {
            return {
              text: `Tag #${parsedTag.name} was not found${targetSuffix || ' for this bot'}.`,
              details: { ok: false, action },
              isError: true,
            }
          }
          await onKnowledgeChanged?.(targetBotId, 'memory', { metadataChanged: false })
          const msg = `Deleted tag #${res.tag.name} (id: ${res.tag.id}, unlinked from ${res.unlinkedCount} ${res.unlinkedCount === 1 ? 'memory' : 'memories'})${targetSuffix}.`
          return {
            text: msg,
            activityDetail: redact(msg),
            details: {
              ok: true,
              action,
              deleted: true,
              unlinkedCount: res.unlinkedCount,
              ...(isSelf ? {} : { targetBotId }),
              tag: res.tag,
            },
          }
        }

        // action === 'add' | 'remove'
        const resolvedMem = resolveMemoryByIdOrName(
          db,
          targetBotId,
          targetSuffix,
          params.memoryId,
          params.memoryName,
          `${action} tag`,
        )
        if (!resolvedMem.ok) {
          return { text: resolvedMem.text, details: { ok: false, action, ...resolvedMem.details }, isError: true }
        }

        if (action === 'add') {
          const res = db.addTagToMemory(targetBotId, resolvedMem.memory.id, { name: parsedTag.name })
          if (res.added) {
            await onKnowledgeChanged?.(targetBotId, 'memory', { metadataChanged: false })
          }
          const msg = res.added
            ? `Added tag #${res.tag.name} to memory "${res.memory.name}" (#${res.memory.id})${targetSuffix}.`
            : `Memory "${res.memory.name}" (#${res.memory.id}) already has tag #${res.tag.name}${targetSuffix}.`
          return {
            text: msg,
            activityDetail: redact(msg),
            details: {
              ok: true,
              action,
              added: res.added,
              ...(isSelf ? {} : { targetBotId }),
              tag: res.tag,
              memory: res.memory,
            },
          }
        }

        const res = db.removeTagFromMemory(targetBotId, resolvedMem.memory.id, { name: parsedTag.name })
        if (res.removed) {
          await onKnowledgeChanged?.(targetBotId, 'memory', { metadataChanged: false })
        }
        const msg = res.removed
          ? `Removed tag #${res.tag.name} from memory "${res.memory.name}" (#${res.memory.id})${targetSuffix}.`
          : `Memory "${res.memory.name}" (#${res.memory.id}) did not have tag #${res.tag.name}${targetSuffix}.`
        return {
          text: msg,
          activityDetail: redact(msg),
          details: {
            ok: true,
            action,
            removed: res.removed,
            ...(isSelf ? {} : { targetBotId }),
            tag: res.tag,
            memory: res.memory,
          },
        }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        return { text: message, details: { ok: false, action, error: message }, isError: true }
      }
    },
  }

  const resolveManagedLibrarySkillForAmendment = (
    db: BotsDb,
    targetBotId: string,
    targetSuffix: string,
    params: Record<string, unknown>,
    opts: { allowInactiveAmendment?: boolean } = {},
  ):
    | { ok: true; profileSkill: ReturnType<BotsDb['skillLibrary']['getProfileSkill']> & object; active: boolean }
    | { ok: false; text: string; details: Record<string, unknown> } => {
    const rawName = typeof params.name === 'string' ? params.name.trim() : ''
    const hasIdArg = params.id !== undefined && params.id !== null && params.id !== ''
    const rawIdStr =
      typeof params.id === 'number'
        ? String(params.id)
        : typeof params.id === 'string'
          ? params.id.trim()
          : ''

    if (!rawName && !hasIdArg) {
      return {
        ok: false,
        text: 'Provide either a managed Skill Library skill name, handle (e.g. "library:4"), or numeric id.',
        details: { error: 'missing-skill-identifier' },
      }
    }

    const parsedIdHandle = rawIdStr ? parseSkillHandle(rawIdStr) : null
    const parsedNameHandle = rawName ? parseSkillHandle(rawName) : null

    for (const parsed of [parsedIdHandle, parsedNameHandle]) {
      if (!parsed) continue
      if (parsed.source === 'external') {
        return {
          ok: false,
          text: `External skill "${formatSkillHandle('external', parsed.id)}" is read-only and cannot be amended. Only included managed Skill Library skills support per-bot amendments.`,
          details: { error: 'external-skill-readonly', skillSource: 'external', skillRefId: parsed.id },
        }
      }
      if (parsed.source === 'local') {
        return {
          ok: false,
          text: `Skill "${formatSkillHandle('local', parsed.id)}" is a bot-local skill; edit it directly with add_skill instead of using skill amendments.`,
          details: { error: 'local-skill-not-amendable', skillSource: 'local', skillRefId: parsed.id },
        }
      }
    }

    let explicitLibraryId: number | null = null
    const isBareNumericId = hasIdArg && !parsedIdHandle
    if (parsedIdHandle?.source === 'library') {
      explicitLibraryId = Number(parsedIdHandle.id)
    } else if (hasIdArg) {
      const parsedNum = parsePositiveIntId(params.id)
      if (parsedNum === null) {
        return {
          ok: false,
          text: 'Provide a valid positive numeric library skill id or "library:<id>" handle.',
          details: { error: 'invalid-skill-id' },
        }
      }
      explicitLibraryId = parsedNum
    }
    if (parsedNameHandle?.source === 'library') {
      const nameLibId = Number(parsedNameHandle.id)
      if (explicitLibraryId !== null && explicitLibraryId !== nameLibId) {
        return {
          ok: false,
          text: `Ambiguous skill reference: id "${rawIdStr}" and name "${rawName}" do not refer to the same skill.`,
          details: { error: 'ambiguous-skill', ambiguous: true },
        }
      }
      explicitLibraryId = nameLibId
    }

    const { effective } = resolveEffectiveSkillsForBot(db, targetBotId)
    const slugName = parsedNameHandle ? '' : rawName
    const slugNameKey = slugName ? normalizeSkillNameKey(slugName) : ''
    const hasBothIdAndName = explicitLibraryId !== null && slugName !== ''

    type ResolvedCandidate =
      | {
          kind: 'library'
          profileSkill: NonNullable<ReturnType<BotsDb['skillLibrary']['getProfileSkill']>>
          active: boolean
        }
      | { kind: 'local'; entry: Extract<(typeof effective)[number], { source: 'local' }> }
      | { kind: 'external'; entry: Extract<(typeof effective)[number], { source: 'external' }> }

    // Scope inactive-amendment lookup strictly to targetBotId's own saved amendments (never probe profile_skills globally).
    const ownInactiveLibrarySkills: Array<NonNullable<ReturnType<BotsDb['skillLibrary']['getProfileSkill']>>> = []
    if (opts.allowInactiveAmendment) {
      const activeLibraryIds = new Set<number>()
      for (const entry of effective) {
        if (entry.source === 'library') activeLibraryIds.add(entry.libraryId)
      }
      for (const am of db.skillLibrary.listAmendmentsForBot(targetBotId)) {
        if (activeLibraryIds.has(am.profileSkillId)) continue
        const lib = db.skillLibrary.getProfileSkill(am.profileSkillId)
        if (lib) ownInactiveLibrarySkills.push(lib)
      }
    }

    // Resolve the id side strictly within targetBotId's effective skills (+ own inactive amendments when removing).
    let idResolved: ResolvedCandidate | null = null
    if (explicitLibraryId !== null) {
      const byIdEffectiveLib = effective.find(
        (e): e is Extract<(typeof effective)[number], { source: 'library' }> =>
          e.source === 'library' && e.libraryId === explicitLibraryId,
      )
      if (byIdEffectiveLib) {
        idResolved = { kind: 'library', profileSkill: byIdEffectiveLib.profileSkill, active: true }
      } else {
        const byIdInactive = ownInactiveLibrarySkills.find((lib) => lib.id === explicitLibraryId) ?? null
        if (byIdInactive) {
          idResolved = { kind: 'library', profileSkill: byIdInactive, active: false }
        } else if (isBareNumericId) {
          const localMatch = effective.find(
            (e): e is Extract<(typeof effective)[number], { source: 'local' }> =>
              e.source === 'local' && e.localId === explicitLibraryId,
          )
          if (localMatch) {
            idResolved = { kind: 'local', entry: localMatch }
          }
        }
      }
    }

    // Resolve the name side strictly within targetBotId's effective skills (+ own inactive amendments when removing).
    let nameResolved: ResolvedCandidate | null = null
    if (slugName) {
      const effRes = resolveSingleEffectiveSkill(db, targetBotId, { name: slugName, touch: false })
      if (effRes.ok) {
        if (effRes.skill.source === 'library') {
          nameResolved = { kind: 'library', profileSkill: effRes.skill.profileSkill, active: true }
        } else if (effRes.skill.source === 'external') {
          nameResolved = { kind: 'external', entry: effRes.skill }
        } else {
          nameResolved = { kind: 'local', entry: effRes.skill }
        }
      } else if (opts.allowInactiveAmendment) {
        const byNameInactive =
          ownInactiveLibrarySkills.find(
            (lib) => lib.name === slugName || (slugNameKey !== '' && lib.nameKey === slugNameKey),
          ) ?? null
        if (byNameInactive) {
          nameResolved = { kind: 'library', profileSkill: byNameInactive, active: false }
        }
      }
    }

    const rejectNonLibrary = (resolved: Exclude<ResolvedCandidate, { kind: 'library' }>) => {
      if (resolved.kind === 'external') {
        return {
          ok: false as const,
          text: `External skill "${resolved.entry.name}" (${resolved.entry.handle}) is read-only and cannot be amended. Only included managed Skill Library skills support per-bot amendments.`,
          details: { error: 'external-skill-readonly', skillSource: 'external', skillRefId: resolved.entry.externalId },
        }
      }
      return {
        ok: false as const,
        text: `Skill "${resolved.entry.name}" (${resolved.entry.handle}) is a bot-local skill; edit it directly with add_skill instead of using skill amendments.`,
        details: { error: 'local-skill-not-amendable', skillSource: 'local', skillRefId: String(resolved.entry.localId) },
      }
    }

    const buildNotFoundOrNotIncluded = () => {
      const hasExplicitLibraryHandle =
        parsedIdHandle?.source === 'library' || parsedNameHandle?.source === 'library'
      const callerLabel = hasBothIdAndName
        ? `"${slugName}" (${rawIdStr})`
        : hasExplicitLibraryHandle
          ? `"${formatSkillHandle('library', explicitLibraryId!)}"`
          : slugName
            ? `"${slugName}"`
            : rawIdStr || rawName

      if (opts.allowInactiveAmendment) {
        return {
          ok: false as const,
          text: `Managed Skill Library skill ${callerLabel} was not found or has no amendment${targetSuffix || ' for this bot'}.`,
          details: {
            error: 'skill-not-found',
            ...(hasExplicitLibraryHandle
              ? { skillSource: 'library', skillRefId: String(explicitLibraryId!) }
              : {}),
          },
        }
      }

      return {
        ok: false as const,
        text: `Managed Skill Library skill ${callerLabel} is not effectively included${targetSuffix || ' for this bot'}. Only effectively included managed Skill Library skills can be amended.`,
        details: {
          error: 'skill-not-included',
          ...(hasExplicitLibraryHandle
            ? { skillSource: 'library', skillRefId: String(explicitLibraryId!) }
            : {}),
        },
      }
    }

    if (hasBothIdAndName) {
      if (!idResolved && !nameResolved) {
        return buildNotFoundOrNotIncluded()
      }
      if (
        idResolved?.kind === 'library' &&
        nameResolved?.kind === 'library' &&
        idResolved.profileSkill.id === nameResolved.profileSkill.id
      ) {
        return { ok: true, profileSkill: idResolved.profileSkill, active: idResolved.active }
      }
      if (
        idResolved?.kind === 'local' &&
        nameResolved?.kind === 'local' &&
        idResolved.entry.localId === nameResolved.entry.localId
      ) {
        return rejectNonLibrary(idResolved)
      }
      return {
        ok: false,
        text: `Ambiguous skill reference: id "${rawIdStr}" and name "${rawName}" do not refer to the same skill.`,
        details: { error: 'ambiguous-skill', ambiguous: true },
      }
    }

    const singleResolved = explicitLibraryId !== null ? idResolved : nameResolved
    if (!singleResolved) {
      return buildNotFoundOrNotIncluded()
    }
    if (singleResolved.kind !== 'library') {
      return rejectNonLibrary(singleResolved)
    }
    return { ok: true, profileSkill: singleResolved.profileSkill, active: singleResolved.active }
  }

  const amendSkillTool: BotTool = {
    name: 'amend_skill',
    label: 'Amend skill',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: `Attach or update a removable bot-specific text amendment on an included managed Skill Library skill (≤${BOT_SKILL_AMENDMENT_CONTENT_MAX_CHARS} chars)`,
    description:
      `Attach or update a single bot-specific Markdown text amendment on an effectively included managed Skill Library skill for this bot (or an owned direct team member when botId is passed by its team leader). Amendments layer onto this bot’s effective skill view (with explicit precedence over conflicting original details) without mutating the shared Skill Library skill or affecting other bots. External folder skills and bot-local skills cannot be amended. Calling amend_skill again for the same skill replaces the bot’s amendment. Content is required non-empty Markdown (≤${BOT_SKILL_AMENDMENT_CONTENT_MAX_CHARS} chars); summary is an optional single-line summary (≤${BOT_SKILL_AMENDMENT_SUMMARY_MAX_CHARS} chars).`,
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        name: {
          type: 'string',
          description: 'Slug name or handle (e.g. "release-checklist" or "library:4") of the included managed Skill Library skill.',
        },
        id: {
          oneOf: [{ type: 'integer' }, { type: 'string' }],
          description: 'Numeric library skill id or handle (e.g. 4 or "library:4") from list_skills.',
        },
        summary: {
          type: 'string',
          description: `Optional concise single-line summary of what this amendment changes (≤${BOT_SKILL_AMENDMENT_SUMMARY_MAX_CHARS} chars).`,
        },
        content: {
          type: 'string',
          description: `Required Markdown amendment instructions superseding conflicting details in the shared skill (≤${BOT_SKILL_AMENDMENT_CONTENT_MAX_CHARS} chars).`,
        },
      },
      required: ['content'],
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('amend_skill', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      let db: BotsDb
      try {
        db = getDb()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { text: message, details: { saved: false, error: message }, isError: true }
      }
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { saved: false, code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)

      const contentCheck = validateBotSkillAmendmentContent(params.content)
      if (!contentCheck.ok) {
        return { text: contentCheck.error, details: { saved: false, error: 'invalid-content' }, isError: true }
      }
      const summaryCheck = validateBotSkillAmendmentSummary(params.summary)
      if (!summaryCheck.ok) {
        return { text: summaryCheck.error, details: { saved: false, error: 'invalid-summary' }, isError: true }
      }

      const resolved = resolveManagedLibrarySkillForAmendment(db, targetBotId, targetSuffix, params)
      if (!resolved.ok) {
        return {
          text: resolved.text,
          details: { saved: false, ...(isSelf ? {} : { targetBotId }), ...resolved.details },
          isError: true,
        }
      }

      const lib = resolved.profileSkill
      let saved
      try {
        saved = db.skillLibrary.upsertAmendment({
          botId: targetBotId,
          profileSkillId: lib.id,
          summary: summaryCheck.summary,
          content: contentCheck.content,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { text: message, details: { saved: false, error: message }, isError: true }
      }

      if (isSelf) {
        const attachments = db.skillLibrary.listProfileAttachments(lib.id)
        const updatedHash = computeLibrarySkillFingerprint(lib, attachments, saved.amendment)
        db.updateLoadedSkillIfPresent({
          botId: targetBotId,
          source: 'library',
          skillRef: String(lib.id),
          skillNameAtLoad: lib.name,
          loadedHash: updatedHash,
        })
        onSkillLoaded?.({
          botId: targetBotId,
          source: 'library',
          skillRef: String(lib.id),
          loadedHash: updatedHash,
        })
      }

      await onSkillAmendmentChanged?.({
        botId: targetBotId,
        profileSkillId: lib.id,
        action: 'saved',
      })

      const handle = formatSkillHandle('library', lib.id)
      const verb = saved.updated ? 'Updated' : 'Saved'
      const summarySuffix = saved.amendment.summary ? `: ${saved.amendment.summary}` : ''
      const msg = `${verb} bot-specific amendment for Skill Library skill "${lib.name}" (${handle})${targetSuffix}${summarySuffix}.`
      return {
        text: msg,
        activityDetail: redact(msg),
        details: {
          saved: true,
          updated: saved.updated,
          ...(isSelf ? {} : { targetBotId }),
          handle,
          profileSkillId: lib.id,
          skillName: lib.name,
          amendment: saved.amendment,
        },
      }
    },
  }

  const removeSkillAmendmentTool: BotTool = {
    name: 'remove_skill_amendment',
    label: 'Remove skill amendment',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    promptSnippet: 'Remove this bot’s text amendment from a managed Skill Library skill without affecting the shared skill',
    description:
      'Delete this bot’s (or an owned direct team member’s via optional botId) bot-specific amendment from a managed Skill Library skill. Leaves the shared Skill Library skill and inclusion unchanged and reverts the bot’s effective view to the original shared skill.',
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
        name: {
          type: 'string',
          description: 'Slug name or handle (e.g. "release-checklist" or "library:4") of the managed Skill Library skill.',
        },
        id: {
          oneOf: [{ type: 'integer' }, { type: 'string' }],
          description: 'Numeric library skill id or handle (e.g. 4 or "library:4").',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('remove_skill_amendment', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      let db: BotsDb
      try {
        db = getDb()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { text: message, details: { removed: false, error: message }, isError: true }
      }
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { removed: false, code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)

      const resolved = resolveManagedLibrarySkillForAmendment(db, targetBotId, targetSuffix, params, {
        allowInactiveAmendment: true,
      })
      if (!resolved.ok) {
        return {
          text: resolved.text,
          details: { removed: false, ...(isSelf ? {} : { targetBotId }), ...resolved.details },
          isError: true,
        }
      }

      const lib = resolved.profileSkill
      const handle = formatSkillHandle('library', lib.id)
      const deleted = db.skillLibrary.deleteAmendment(targetBotId, lib.id)
      if (!deleted) {
        return {
          text: `No amendment exists for Skill Library skill "${lib.name}" (${handle})${targetSuffix}.`,
          details: { removed: false, ...(isSelf ? {} : { targetBotId }), handle, profileSkillId: lib.id },
          isError: true,
        }
      }

      if (isSelf) {
        const attachments = db.skillLibrary.listProfileAttachments(lib.id)
        const updatedHash = computeLibrarySkillFingerprint(lib, attachments, null)
        db.updateLoadedSkillIfPresent({
          botId: targetBotId,
          source: 'library',
          skillRef: String(lib.id),
          skillNameAtLoad: lib.name,
          loadedHash: updatedHash,
        })
        onSkillLoaded?.({
          botId: targetBotId,
          source: 'library',
          skillRef: String(lib.id),
          loadedHash: updatedHash,
        })
      }

      await onSkillAmendmentChanged?.({
        botId: targetBotId,
        profileSkillId: lib.id,
        action: 'removed',
      })

      const msg = `Removed bot-specific amendment from Skill Library skill "${lib.name}" (${handle})${targetSuffix}.`
      return {
        text: msg,
        activityDetail: redact(msg),
        details: {
          removed: true,
          ...(isSelf ? {} : { targetBotId }),
          handle,
          profileSkillId: lib.id,
          skillName: lib.name,
          amendment: deleted,
        },
      }
    },
  }

  const listSkillAmendmentsTool: BotTool = {
    name: 'list_skill_amendments',
    label: 'List skill amendments',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'List this bot’s (or an owned direct team member’s) saved Skill Library amendments',
    description:
      'List all bot-specific amendments saved for this bot (or an owned direct team member when botId is passed by its team leader), including skill handle, name, summary, updated timestamp, and whether the amendment is currently active (skill effectively included) or inactive (skill currently excluded).',
    parameters: {
      type: 'object',
      properties: {
        botId: OPTIONAL_TARGET_BOT_ID_SCHEMA,
      },
      additionalProperties: false,
    },
    summarize(args) {
      return toolSummary('list_skill_amendments', args)
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      let db: BotsDb
      try {
        db = getDb()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { text: message, details: { count: 0, amendments: [], error: message }, isError: true }
      }
      const targetCheck = resolveOwnedTargetBot(ctx.botId, params.botId, db.listBots())
      if (!targetCheck.allowed) {
        return {
          text: targetCheck.reason,
          details: { count: 0, amendments: [], code: targetCheck.code, denied: targetCheck.code === 'access_denied' },
          isError: true,
        }
      }
      const { targetBotId, isSelf, target } = targetCheck
      const targetSuffix = formatTargetSuffix(targetBotId, target.name, isSelf)

      const rows = db.skillLibrary.listAmendmentsForBot(targetBotId)
      if (rows.length === 0) {
        return {
          text: `No Skill Library amendments saved${targetSuffix}.`,
          details: { count: 0, amendments: [], ...(isSelf ? {} : { targetBotId }) },
        }
      }

      const inclusions = db.skillLibrary.listInclusionsForBot(targetBotId)
      const modeBySkillId = new Map<string, 'inherit' | 'include' | 'exclude'>()
      for (const inc of inclusions) {
        if (inc.skillSource === 'library') modeBySkillId.set(inc.skillRefId, inc.mode)
      }

      const items = rows.flatMap((am) => {
        const lib = db.skillLibrary.getProfileSkill(am.profileSkillId)
        if (!lib) return []
        const mode = modeBySkillId.get(String(lib.id)) ?? 'inherit'
        const active = evaluateEffectiveSkillInclusion(lib.includeInAllBots, mode).effective
        return [
          {
            handle: formatSkillHandle('library', lib.id),
            profileSkillId: lib.id,
            name: lib.name,
            summary: am.summary,
            active,
            createdAt: am.createdAt,
            updatedAt: am.updatedAt,
          },
        ]
      })

      const lines = items.map((item) => {
        const status = item.active ? 'active' : 'inactive'
        const summaryPart = item.summary ? ` — ${item.summary}` : ''
        return `- ${item.name} (${item.handle}, ${status}, updated: ${new Date(item.updatedAt).toISOString()})${summaryPart}`
      })

      return {
        text: `Found ${items.length} skill ${items.length === 1 ? 'amendment' : 'amendments'}${targetSuffix}:\n${lines.join('\n')}`,
        details: {
          count: items.length,
          ...(isSelf ? {} : { targetBotId }),
          amendments: items,
        },
      }
    },
  }

  return [
    searchHistoryTool,
    readMessageTool,
    listPinnedMessagesTool,
    pinMessageTool,
    unpinMessageTool,
    addRuleTool,
    listRulesTool,
    updateRuleTool,
    removeRuleTool,
    listSkillsTool,
    getSkillTool,
    addSkillTool,
    removeSkillTool,
    amendSkillTool,
    removeSkillAmendmentTool,
    listSkillAmendmentsTool,
    saveMemoryTool,
    listMemoriesTool,
    getMemoryTool,
    removeMemoryTool,
    listMemoryTagsTool,
    manageMemoryTagsTool,
  ]
}

/** Register the five retrieval and rule tools into `registry`. */
export function registerRetrievalBotTools(
  registry: BotToolRegistry,
  options: CreateRetrievalBotToolsOptions,
): void {
  registry.registerAll(createRetrievalBotTools(options))
}

export interface CreateBotSessionToolsOptions extends CreateRetrievalBotToolsOptions {
  botId: string
  homeDir?: string
}

/**
 * Build the five SQLite-backed retrieval and rule tools as
 * `AgentCustomTool[]` through `BotToolRegistry` (kept for backward compatibility
 * with #60 callers and tests).
 */
export function createBotSessionTools(options: CreateBotSessionToolsOptions): AgentCustomTool[] {
  const registry = new BotToolRegistry()
  registerRetrievalBotTools(registry, options)
  return registry.buildSessionToolSet({
    botId: options.botId,
    homeDir: options.homeDir ?? process.cwd(),
  }).customTools
}
