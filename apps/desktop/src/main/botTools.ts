/**
 * Custom session tools for long-lived Bots:
 * - `bot_search_history`: FTS5 BM25 search over the bot's own SQLite message history.
 * - `bot_read_message`: read one full message by ID (tool output included; thinking excluded).
 * - `remember`: upsert a deduplicated long-term memory entry into `bot_memory` with LRU pruning.
 * - `recall_memories`: FTS5 search (or recent listing) over the bot's saved long-term memories.
 *
 * All four tools operate strictly within the requesting bot's own SQLite rows and remain
 * allowed even in read-only tool access mode.
 */
import { BOT_MEMORY_KINDS, validBotMemoryKind, type BotMemoryKind } from '../shared/bots'
import type { AgentCustomTool } from './aiBackend'
import type { BotsDb } from './botsDb'

export const BOT_INTERNAL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'bot_search_history',
  'bot_read_message',
  'remember',
  'recall_memories',
])

function optionalInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value)
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed)) return Math.floor(parsed)
  }
  return undefined
}

function optionalKind(value: unknown): BotMemoryKind | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const lower = value.trim().toLowerCase()
  return (BOT_MEMORY_KINDS as readonly string[]).includes(lower) ? (lower as BotMemoryKind) : undefined
}

export interface CreateBotSessionToolsOptions {
  botId: string
  getDb: () => BotsDb
  /** Optional lookup for the latest persisted message ID in this bot's transcript (default sourceMessageId for `remember`). */
  getLatestMessageId?: () => number | null
}

/** Build the four SQLite-backed retrieval and long-term memory tools for one bot session. */
export function createBotSessionTools(options: CreateBotSessionToolsOptions): AgentCustomTool[] {
  const { botId, getDb, getLatestMessageId } = options

  const searchHistoryTool: AgentCustomTool = {
    name: 'bot_search_history',
    label: 'Search bot history',
    promptSnippet: 'Search this bot’s past conversation messages in SQLite (including pre-compaction history)',
    description:
      'Search this bot’s full persisted conversation history using full-text search (BM25 ranked). Useful when older turns were compacted into a summary and you need exact wording, earlier decisions, or details. Returns matching message IDs, timestamps, roles, and excerpts.',
    readOnlySafe: true,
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
    async execute(params, signal) {
      if (signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const query = typeof params.query === 'string' ? params.query.trim() : ''
      if (!query) {
        return { text: 'Provide a non-empty search query.', details: { count: 0, hits: [] }, isError: true }
      }
      const limit = optionalInt(params.limit)
      const beforeMessageId = optionalInt(params.beforeMessageId)
      const afterMessageId = optionalInt(params.afterMessageId)
      const hits = getDb().searchMessages(botId, { query, limit, beforeMessageId, afterMessageId })

      if (hits.length === 0) {
        return {
          text: `No earlier messages matched "${query}".`,
          details: { count: 0, hits: [] },
        }
      }

      const lines = hits.map((hit) => {
        const ts = new Date(hit.at).toISOString()
        const label = hit.kind === 'tool' ? 'tool' : hit.role
        const excerpt = hit.excerpt.replace(/\s+/g, ' ').trim()
        return `- id: ${hit.id} | ${ts} | ${label}: ${excerpt}`
      })
      return {
        text: `Found ${hits.length} matching ${hits.length === 1 ? 'message' : 'messages'}:\n${lines.join('\n')}`,
        details: { count: hits.length, hits },
      }
    },
  }

  const readMessageTool: AgentCustomTool = {
    name: 'bot_read_message',
    label: 'Read bot message',
    promptSnippet: 'Read the full text (and tool output) of one earlier message by messageId',
    description:
      'Read one full persisted message from this bot’s conversation history by its numeric messageId. Includes full tool output for tool messages and excludes internal model thinking.',
    readOnlySafe: true,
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
    async execute(params, signal) {
      if (signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const messageId = optionalInt(params.messageId)
      if (messageId === undefined || messageId <= 0) {
        return { text: 'Provide a valid positive numeric messageId.', details: { found: false }, isError: true }
      }
      const message = getDb().readMessage(botId, messageId)
      if (!message) {
        return { text: `Message #${messageId} was not found in this bot’s history.`, details: { found: false } }
      }

      const ts = new Date(message.at).toISOString()
      const sections: string[] = [`Message #${message.id} (${message.role}, ${message.kind}, ${ts})`]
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

  const rememberTool: AgentCustomTool = {
    name: 'remember',
    label: 'Remember fact',
    promptSnippet: 'Save or update a durable fact, preference, decision, or entity in long-term memory',
    description:
      'Save a durable detail into this bot’s long-term memory (upserting matching facts instead of duplicating). Use for user preferences, project decisions, recurring names/entities, and standing rules that should carry across future sessions.',
    readOnlySafe: true,
    parameters: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: 'Concise, standalone statement of the fact, preference, decision, or entity to remember.',
        },
        kind: {
          type: 'string',
          enum: [...BOT_MEMORY_KINDS],
          description: 'Category of memory: fact (default), preference, decision, or entity.',
        },
        sourceMessageId: {
          type: 'integer',
          description: 'Optional numeric message ID where this detail came from.',
        },
      },
      required: ['content'],
      additionalProperties: false,
    },
    async execute(params, signal) {
      if (signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const content = typeof params.content === 'string' ? params.content.trim() : ''
      if (!content) {
        return { text: 'Provide non-empty memory content to remember.', details: { saved: false }, isError: true }
      }
      const kind = validBotMemoryKind(params.kind)
      const explicitSource = optionalInt(params.sourceMessageId)
      const sourceMessageId = explicitSource ?? getLatestMessageId?.() ?? null
      const result = getDb().rememberMemory(botId, { content, kind, sourceMessageId })
      const verb = result.updated ? 'Updated' : 'Saved'
      return {
        text: `${verb} memory #${result.memory.id} [${result.memory.kind}]: ${result.memory.content}`,
        details: result,
      }
    },
  }

  const recallMemoriesTool: AgentCustomTool = {
    name: 'recall_memories',
    label: 'Recall memories',
    promptSnippet: 'Search or list saved long-term memories for this bot',
    description:
      'Search this bot’s long-term memories using full-text search, or omit query to retrieve the most recently used memories.',
    readOnlySafe: true,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional search query over saved memories. Omit to list the most recently used memories.',
        },
        kind: {
          type: 'string',
          enum: [...BOT_MEMORY_KINDS],
          description: 'Optional filter by memory kind (fact, preference, decision, entity).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of memories to return (1–50, default 20).',
          minimum: 1,
          maximum: 50,
        },
      },
      additionalProperties: false,
    },
    async execute(params, signal) {
      if (signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const query = typeof params.query === 'string' ? params.query.trim() : undefined
      const kind = optionalKind(params.kind)
      const limit = optionalInt(params.limit)
      const memories = getDb().recallMemories(botId, { query: query || undefined, kind, limit })

      if (memories.length === 0) {
        return {
          text: query ? `No saved memories matched "${query}".` : 'No long-term memories saved yet.',
          details: { count: 0, memories: [] },
        }
      }

      const lines = memories.map((mem) => {
        const updated = new Date(mem.updatedAt).toISOString().slice(0, 10)
        return `- #${mem.id} [${mem.kind}] ${mem.content} (updated ${updated})`
      })
      return {
        text: `Found ${memories.length} ${memories.length === 1 ? 'memory' : 'memories'}:\n${lines.join('\n')}`,
        details: { count: memories.length, memories },
      }
    },
  }

  return [searchHistoryTool, readMessageTool, rememberTool, recallMemoriesTool]
}
