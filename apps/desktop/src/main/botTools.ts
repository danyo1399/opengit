/**
 * Retrieval and rule tools for long-lived Bots, registered as the
 * first residents of `BotToolRegistry` under category `'retrieval'`:
 * - `bot_search_history`: FTS5 BM25 search over the bot's own SQLite message history.
 * - `bot_read_message`: read one full message by ID (tool output included; thinking excluded).
 * - `add_rule`: upsert a deduplicated rule entry into `bot_rules` with LRU pruning.
 * - `list_rules`: FTS5 search (or recent listing) over the bot's saved rules.
 * - `remove_rule`: delete one saved rule by `#id` scoped to the calling bot.
 *
 * All five tools operate strictly within `ctx.botId`'s own SQLite rows.
 */
import type { AgentCustomTool } from './aiBackend'
import type { BotsDb } from './botsDb'
import { BotToolRegistry, type BotTool, type BotToolContext } from './botToolRegistry'

export const BOT_RETRIEVAL_TOOL_NAMES: readonly string[] = [
  'bot_search_history',
  'bot_read_message',
  'add_rule',
  'list_rules',
  'remove_rule',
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

export interface CreateRetrievalBotToolsOptions {
  getDb: () => BotsDb
  /** Optional lookup for the latest persisted message ID in this bot's transcript (default sourceMessageId for `add_rule`). */
  getLatestMessageId?: () => number | null
  /** Optional callback fired after rules are added, updated, or removed so open UI panes and `AGENTS.md` refresh. */
  onRulesChanged?: (botId: string) => void | Promise<void>
}

/** Build the five SQLite-backed retrieval and rule `BotTool` definitions. */
export function createRetrievalBotTools(options: CreateRetrievalBotToolsOptions): BotTool[] {
  const { getDb, getLatestMessageId, onRulesChanged } = options

  const searchHistoryTool: BotTool = {
    name: 'bot_search_history',
    label: 'Search bot history',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet: 'Search this bot’s past conversation messages and stored attachments in SQLite (including pre-compaction history)',
    description:
      'Search this bot’s full persisted conversation history and durable attachment index using full-text search (BM25 ranked). Useful when older turns were compacted into a summary and you need exact wording, earlier decisions, attachment names, extracted document text, or image descriptions. Returns matching message hits and an additive attachments array.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search terms or phrases to find in past messages.',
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
      },
      required: ['query'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      return typeof params.query === 'string' ? params.query : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const query = typeof params.query === 'string' ? params.query.trim() : ''
      if (!query) {
        return { text: 'Provide a non-empty search query.', details: { count: 0, hits: [] }, isError: true }
      }
      const limit = optionalInt(params.limit)
      const beforeMessageId = optionalInt(params.beforeMessageId)
      const afterMessageId = optionalInt(params.afterMessageId)
      const hits = getDb().searchMessages(ctx.botId, { query, limit, beforeMessageId, afterMessageId })
      const attachments = getDb().searchAttachments(ctx.botId, { query, limit })

      if (hits.length === 0 && attachments.length === 0) {
        return {
          text: `No earlier messages or attachments matched "${query}".`,
          details: { count: 0, hits: [], attachmentCount: 0, attachments: [] },
        }
      }

      const sections: string[] = []
      if (hits.length > 0) {
        const lines = hits.map((hit) => {
          const ts = new Date(hit.at).toISOString()
          const label = hit.kind === 'tool' ? 'tool' : hit.role
          const excerpt = hit.excerpt.replace(/\s+/g, ' ').trim()
          return `- id: ${hit.id} | ${ts} | ${label}: ${excerpt}`
        })
        sections.push(`Found ${hits.length} matching ${hits.length === 1 ? 'message' : 'messages'}:\n${lines.join('\n')}`)
      }
      if (attachments.length > 0) {
        const lines = attachments.map((att) => {
          const msgRef = att.messageId !== null ? `messageId: ${att.messageId}` : 'unlinked'
          const excerpt = att.excerpt.replace(/\s+/g, ' ').trim()
          return `- attachmentId: ${att.attachmentId} | ${att.kind} | ${att.name} (${msgRef}): ${excerpt}`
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
          description: 'The numeric ID of the message to read (e.g. returned by bot_search_history).',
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
      }
      if (message.quote) {
        sections.push(`Quoted message #${message.quote.messageId} (${message.quote.author}): ${message.quote.excerpt}`)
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

  const addRuleTool: BotTool = {
    name: 'add_rule',
    label: 'Add rule',
    category: 'retrieval',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    promptSnippet:
      'Save or update a concise, standalone durable rule (user preference, standing instruction, decision, entity, or reference fact)',
    description:
      'Save a durable rule for this bot as a concise, standalone statement (one or two sentences), upserting matching rules instead of duplicating. Use to remember user preferences, standing instructions, project decisions, recurring names or entities, and reference facts (repo paths, project keys, procedures) across sessions. Do not save open questions, deliberation notes, or issue-design logs; use list_rules and remove_rule to clean up outdated or obsolete rules.',
    parameters: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description:
            'Concise, standalone statement (one or two sentences) of the durable rule to save — not open questions, deliberation notes, or issue-design logs.',
        },
        sourceMessageId: {
          type: 'integer',
          description: 'Optional numeric message ID where this rule came from.',
        },
      },
      required: ['content'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      const content = typeof params.content === 'string' ? params.content.replace(/\s+/g, ' ').trim() : ''
      return content.length > 120 ? `${content.slice(0, 119).trimEnd()}…` : content
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const content = typeof params.content === 'string' ? params.content.trim() : ''
      if (!content) {
        return { text: 'Provide non-empty rule content to save.', details: { saved: false }, isError: true }
      }
      const explicitSource = optionalInt(params.sourceMessageId)
      const sourceMessageId = explicitSource ?? getLatestMessageId?.() ?? null
      const result = getDb().addRule(ctx.botId, { content, sourceMessageId })
      await onRulesChanged?.(ctx.botId)
      const verb = result.updated ? 'Updated' : 'Saved'
      return {
        text: `${verb} rule #${result.rule.id}: ${result.rule.content}`,
        details: result,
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
    promptSnippet: 'Search or list saved rules for this bot',
    description:
      'Search this bot’s saved rules using full-text search, or omit query to list the most recently used rules. Output includes each rule’s numeric #id for use with remove_rule.',
    parameters: {
      type: 'object',
      properties: {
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
      const params = asRecord(args)
      return typeof params.query === 'string' && params.query ? params.query : 'recent'
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const query = typeof params.query === 'string' ? params.query.trim() : undefined
      const limit = optionalInt(params.limit)
      const rules = getDb().searchRules(ctx.botId, { query: query || undefined, limit })

      if (rules.length === 0) {
        return {
          text: query ? `No saved rules matched "${query}".` : 'No rules saved yet.',
          details: { count: 0, rules: [] },
        }
      }

      const lines = rules.map((rule) => {
        const updated = new Date(rule.updatedAt).toISOString().slice(0, 10)
        return `- #${rule.id} ${rule.content} (updated ${updated})`
      })
      return {
        text: `Found ${rules.length} ${rules.length === 1 ? 'rule' : 'rules'}:\n${lines.join('\n')}`,
        details: { count: rules.length, rules },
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
      'Delete a single saved rule belonging to this bot by its numeric #id (as shown in list_rules output). Use to remove outdated or obsolete rules, or anything the user asks you to forget.',
    parameters: {
      type: 'object',
      properties: {
        id: {
          type: 'integer',
          description: 'The numeric #id of the rule to remove (e.g. from list_rules output).',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    summarize(args) {
      const params = asRecord(args)
      return params.id !== undefined ? `#${String(params.id)}` : ''
    },
    async handler(ctx: BotToolContext, args: unknown) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const params = asRecord(args)
      const id = optionalInt(params.id)
      if (id === undefined || id <= 0) {
        return { text: 'Provide a valid positive numeric rule id.', details: { removed: false }, isError: true }
      }
      const deleted = getDb().deleteRule(ctx.botId, id)
      if (!deleted) {
        return {
          text: `Rule #${id} was not found for this bot.`,
          details: { removed: false, id },
          isError: true,
        }
      }
      await onRulesChanged?.(ctx.botId)
      return {
        text: `Removed rule #${deleted.id}: ${deleted.content}`,
        details: { removed: true, rule: deleted },
      }
    },
  }

  return [searchHistoryTool, readMessageTool, addRuleTool, listRulesTool, removeRuleTool]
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
