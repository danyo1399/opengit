/**
 * 22 verb-first Team Cards / Boards bot tools registered identically into:
 * - per-session Pi `BotToolRegistry`, and
 * - workspace `sharedCatalog` (exposed to CLI-backed bots via the MCP bridge).
 *
 * Actor identity is derived strictly from `ctx.botId` (never from tool args).
 * All 22 tools use `category: 'communication'`, `scope: 'bot'`, `botEligible: true`,
 * `workflowEligible: false`, and `approval: 'none'`.
 */
import {
  BOT_BOARD_DESCRIPTION_MAX_BYTES,
  BOT_BOARD_MAX_LABELS,
  BOT_BOARD_NAME_MAX_CHARS,
  BOT_CARD_COLOR_TOKENS,
  BOT_CARD_COMMENT_MAX_BYTES,
  BOT_CARD_DESCRIPTION_MAX_BYTES,
  BOT_CARD_HISTORY_DEFAULT_LIMIT,
  BOT_CARD_HISTORY_MAX_LIMIT,
  BOT_CARD_LABEL_MAX_CHARS,
  BOT_CARD_LIST_DEFAULT_LIMIT,
  BOT_CARD_LIST_MAX_LIMIT,
  BOT_CARD_MAX_ASSIGNEES,
  BOT_CARD_MAX_LABELS,
  BOT_CARD_MAX_REMINDERS,
  BOT_CARD_RECURRENCE_FREQUENCIES,
  BOT_CARD_RECURRENCE_MAX_INTERVAL,
  BOT_CARD_RECURRENCE_MIN_INTERVAL,
  BOT_CARD_REMINDER_MAX_OFFSET_MINUTES,
  BOT_CARD_REMINDER_MIN_OFFSET_MINUTES,
  BOT_CARD_TITLE_MAX_CHARS,
  BOT_COLUMN_NAME_MAX_CHARS,
  BotTeamCardError,
  formatCardRecurrenceLabel,
  formatCardReminderOffsetLabel,
  type BotCardColorToken,
  type BotCardRecurrence,
  type BotTeamBoardDetail,
  type BotTeamBoardSummary,
  type BotTeamCardDetail,
  type BotTeamCardSummary,
  type ProjectedTeamCardAssignee,
  type ProjectedTeamCardMention,
  type ProjectedTeamCardWatcher,
} from '../shared/botCards'
import { DEFAULT_BOT_TEAM_MAX_FANOUT } from '../shared/botMentions'
import type { BotTeamCardsService } from './botTeamCards'
import type { BotTool, BotToolContext, BotToolRegistry, BotToolResult } from './botToolRegistry'

export interface RegisterTeamCardBotToolsOptions {
  teamCards: BotTeamCardsService
}

function parseArgsObject(
  args: unknown,
  allowedKeys: readonly string[],
): Record<string, unknown> {
  if (args === undefined || args === null) return {}
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new BotTeamCardError('invalid_input', 'Tool arguments must be a JSON object.')
  }
  const record = args as Record<string, unknown>
  const allowed = new Set(allowedKeys)
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new BotTeamCardError('invalid_input', `Unknown parameter "${key}".`)
    }
  }
  return record
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {}
}

function formatErrorResult(error: unknown): BotToolResult {
  if (error instanceof BotTeamCardError) {
    const details: Record<string, unknown> = {
      code: error.code,
      reason: error.message,
      ...(error.conflict ? { conflict: error.conflict } : {}),
    }
    let text = error.message
    if (error.conflict) {
      text += ` (currentVersion=${error.conflict.currentVersion})`
    }
    return { text, details, isError: true }
  }
  const message = error instanceof Error ? error.message : String(error)
  return {
    text: message,
    details: { code: 'error', reason: message },
    isError: true,
  }
}

function formatAssigneeChip(a: ProjectedTeamCardAssignee): string {
  return a.deleted ? `${a.displayName} (deleted)` : `${a.mention} (${a.displayName})`
}

function formatWatcherChip(w: ProjectedTeamCardWatcher): string {
  return w.deleted ? `${w.displayName} (deleted)` : `${w.mention} (${w.displayName})`
}

function formatCardSummaryLine(card: BotTeamCardSummary): string {
  const parts: string[] = [`- [${card.id}] "${card.title}" (v${card.version})`]
  if (card.archived) parts.push('[archived]')
  if (card.hasDescription) parts.push('[desc]')
  if (card.labels.length > 0) {
    parts.push(`labels: ${card.labels.map((l) => `${l.name} (${l.color})`).join(', ')}`)
  }
  if (card.assignees.length > 0) {
    parts.push(`assignees: ${card.assignees.map(formatAssigneeChip).join(', ')}`)
  }
  if (card.watchers.length > 0) {
    parts.push(
      `${card.watchers.length} watcher${card.watchers.length === 1 ? '' : 's'}${card.isWatching ? ' (watching)' : ''}`,
    )
  }
  if (card.dueAt !== null) {
    const dueStr = new Date(card.dueAt).toISOString()
    const statusStr = card.dueStatus ? ` (${card.dueStatus})` : ''
    const recStr = card.recurrence ? `, ${formatCardRecurrenceLabel(card.recurrence)}` : ''
    parts.push(`due: ${dueStr}${statusStr}${recStr}`)
  }
  if (card.commentCount > 0) {
    parts.push(`${card.commentCount} comment${card.commentCount === 1 ? '' : 's'}`)
  }
  return parts.join(' · ')
}

function formatBoardSummaryLine(board: BotTeamBoardSummary): string {
  const flags: string[] = [`v${board.version}`, `${board.activeColumnCount} cols`, `${board.activeCardCount} active cards`]
  if (board.color) flags.push(`color: ${board.color}`)
  if (board.archived) flags.push('archived')
  return `- [${board.id}] "${board.name}" (${flags.join(', ')})`
}

function formatBoardDetailText(detail: BotTeamBoardDetail): string {
  const lines: string[] = [
    `Board "${detail.board.name}" [${detail.board.id}] (v${detail.board.version}${detail.board.archived ? ', archived' : ''}${detail.board.color ? `, color: ${detail.board.color}` : ''})`,
  ]
  if (detail.board.description) {
    lines.push(`Description: ${detail.board.description}`)
  }
  if (detail.labels.length > 0) {
    lines.push(
      `Labels (${detail.labels.length}): ${detail.labels.map((l) => `"${l.name}" [${l.id}, ${l.color}, v${l.version}]`).join(', ')}`,
    )
  } else {
    lines.push('Labels (0): none')
  }
  lines.push(`Columns (${detail.columns.length} active):`)
  for (const col of detail.columns) {
    lines.push(
      `\n### ${col.name} [${col.id}] (v${col.version}, ${col.cards.length} card${col.cards.length === 1 ? '' : 's'}${col.color ? `, color: ${col.color}` : ''})`,
    )
    if (col.cards.length === 0) {
      lines.push('  (no active cards)')
    } else {
      for (const card of col.cards) {
        lines.push(`  ${formatCardSummaryLine(card)}`)
      }
    }
  }
  if (detail.archivedColumns.length > 0) {
    lines.push(`\nArchived columns (${detail.archivedColumns.length}):`)
    for (const col of detail.archivedColumns) {
      lines.push(`- [${col.id}] "${col.name}" (v${col.version}, archived)`)
    }
  }
  if (detail.archivedCards.length > 0) {
    lines.push(`\nArchived cards (${detail.archivedCards.length}):`)
    for (const card of detail.archivedCards) {
      lines.push(`  ${formatCardSummaryLine(card)}`)
    }
  }
  return lines.join('\n')
}

function formatMentionChip(mention: ProjectedTeamCardMention): string {
  return mention.deleted ? `${mention.displayName} (deleted)` : mention.mention
}

function formatCardDetailText(card: BotTeamCardDetail): string {
  const lines: string[] = [
    `Card "${card.title}" [${card.id}] (v${card.version}${card.archived ? ', archived' : ''})`,
    `Board: ${card.boardId} · Column: "${card.columnName}" [${card.columnId}]${card.columnArchived ? ' (archived)' : ''}`,
  ]
  if (card.labels.length > 0) {
    lines.push(`Labels: ${card.labels.map((l) => `${l.name} [${l.id}, ${l.color}]`).join(', ')}`)
  }
  if (card.assignees.length > 0) {
    lines.push(
      `Assignees: ${card.assignees.map((a) => `${formatAssigneeChip(a)} [${a.botId}]`).join(', ')}`,
    )
  }
  if (card.watchers.length > 0) {
    lines.push(
      `Watchers (${card.watchers.length}${card.isWatching ? ', you are watching' : ''}): ${card.watchers.map((w) => `${formatWatcherChip(w)} [${w.botId}]`).join(', ')}`,
    )
  }
  if (card.dueAt !== null) {
    const statusTag = card.dueStatus ? ` [${card.dueStatus}]` : ''
    lines.push(`Due: ${new Date(card.dueAt).toISOString()}${statusTag}`)
    if (card.recurrence) {
      lines.push(`Recurrence: ${formatCardRecurrenceLabel(card.recurrence)}`)
    }
    if (card.reminders.length > 0) {
      const nextStr =
        card.nextReminderAt !== null
          ? ` (next: ${new Date(card.nextReminderAt).toISOString()})`
          : ''
      lines.push(
        `Reminders: ${card.reminders.map(formatCardReminderOffsetLabel).join(', ')}${nextStr}`,
      )
    }
  }
  if (card.description) {
    lines.push('', 'Description:', card.description)
  }
  if (card.comments.length > 0) {
    lines.push('', `Comments (${card.comments.length}):`)
    for (const c of card.comments) {
      const authorLabel =
        c.author.kind === 'user'
          ? c.author.displayName
          : c.author.deleted
            ? `${c.author.displayName} (deleted)`
            : `${c.author.mention ?? c.author.displayName} (${c.author.displayName})`
      const mentionNames = c.mentions.map(formatMentionChip)
      const mentionTag = c.mentionAll
        ? mentionNames.length > 0
          ? ` → @all (${mentionNames.join(', ')})`
          : ' → @all'
        : mentionNames.length > 0
          ? ` → ${mentionNames.join(', ')}`
          : ''
      lines.push(
        `- [${c.id}] ${authorLabel}${mentionTag} (${new Date(c.createdAt).toISOString()}): ${c.projectedBody}`,
      )
    }
  }
  return lines.join('\n')
}

function runBotTool(
  ctx: BotToolContext,
  fn: () => BotToolResult,
): Promise<BotToolResult> {
  if (ctx.signal?.aborted) {
    return Promise.resolve({ text: 'Aborted.', details: { aborted: true }, isError: true })
  }
  try {
    return Promise.resolve(fn())
  } catch (error) {
    return Promise.resolve(formatErrorResult(error))
  }
}

function requiredColorSchemaProperty(description: string) {
  return {
    type: 'string' as const,
    enum: [...BOT_CARD_COLOR_TOKENS],
    description,
  }
}

function colorSchemaProperty(description: string) {
  return {
    type: ['string', 'null'] as const,
    enum: [...BOT_CARD_COLOR_TOKENS, null],
    description,
  }
}

/**
 * Strict pass-through helpers for bot tool parameters:
 * - Only `undefined` (absent key) is omitted.
 * - Any defined malformed value (e.g. `expectedVersion: "1"`, `expectedVersion: null`,
 *   `position: "middle"`, `labels: "bug"`, `assigneeBotIds: "bot-1"`, `includeArchived: "yes"`)
 *   is either rejected directly here or forwarded verbatim to `botTeamCards.ts` /
 *   `computeRelativeRank` so it ALWAYS fails with `code: 'invalid_input'`.
 */
function requireStringArg(p: Record<string, unknown>, field: string): string {
  const v = p[field]
  if (typeof v !== 'string') {
    throw new BotTeamCardError('invalid_input', `${field} must be a non-empty string.`)
  }
  return v
}

function passOptionalString(p: Record<string, unknown>, field: string): string | undefined {
  const v = p[field]
  if (v === undefined) return undefined
  if (typeof v !== 'string') {
    throw new BotTeamCardError('invalid_input', `${field} must be a string.`)
  }
  return v
}

function passOptionalStringArray(p: Record<string, unknown>, field: string): string[] | undefined {
  const v = p[field]
  if (v === undefined) return undefined
  if (!Array.isArray(v)) {
    throw new BotTeamCardError('invalid_input', `${field} must be an array of strings.`)
  }
  for (const item of v) {
    if (typeof item !== 'string') {
      throw new BotTeamCardError('invalid_input', `${field} entries must be strings.`)
    }
  }
  return v
}

function passOptionalNumber(p: Record<string, unknown>, field: string): number | undefined {
  const v = p[field]
  if (v === undefined) return undefined
  return v as number
}

function passOptionalBoolean(p: Record<string, unknown>, field: string): boolean | undefined {
  const v = p[field]
  if (v === undefined) return undefined
  if (typeof v !== 'boolean') {
    throw new BotTeamCardError('invalid_input', `${field} must be a boolean.`)
  }
  return v
}

function passOptionalLabelColor(
  p: Record<string, unknown>,
  field: string,
): BotCardColorToken | undefined {
  const v = p[field]
  if (v === undefined) return undefined
  return v as BotCardColorToken
}

function passOptionalColor(
  p: Record<string, unknown>,
  field: string,
): BotCardColorToken | null | undefined {
  const v = p[field]
  if (v === undefined) return undefined
  return v as BotCardColorToken | null
}

function passOptionalPosition(
  p: Record<string, unknown>,
  field: string,
): 'start' | 'end' | undefined {
  const v = p[field]
  if (v === undefined) return undefined
  if (v === null) {
    throw new BotTeamCardError('invalid_input', `${field} must be "start" or "end".`)
  }
  return v as 'start' | 'end'
}

export function createTeamCardBotTools(options: RegisterTeamCardBotToolsOptions): BotTool[] {
  const { teamCards } = options
  const botCaller = (ctx: BotToolContext) => ({ kind: 'bot' as const, callerBotId: ctx.botId })

  const listTeamBoardsTool: BotTool = {
    name: 'list_team_boards',
    label: 'List team boards',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'List your team’s Trello-style boards with column/card counts',
    description:
      'List all boards in your flat team’s Cards app (summaries with column/card counts and versions). Available to the team leader and all direct team members. By default returns active boards only; set includeArchived: true to include archived boards.',
    parameters: {
      type: 'object',
      properties: {
        includeArchived: {
          type: 'boolean',
          description: 'Include archived boards (default false).',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return p.includeArchived ? 'list_team_boards (including archived)' : 'list_team_boards'
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['includeArchived'])
        const result = teamCards.listBoards(botCaller(ctx), {
          includeArchived: passOptionalBoolean(p, 'includeArchived'),
        })
        if (result.degraded) {
          return {
            text: 'Bots database is unavailable (degraded mode); team boards cannot be read right now.',
            details: { code: 'degraded', ...result },
            isError: true,
          }
        }
        const text =
          result.boards.length === 0
            ? 'No boards found for this team.'
            : `Team boards (${result.boards.length}):\n${result.boards.map(formatBoardSummaryLine).join('\n')}`
        return { text, details: result as unknown as Record<string, unknown> }
      })
    },
  }

  const getTeamBoardTool: BotTool = {
    name: 'get_team_board',
    label: 'Get team board',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Read a team board with ordered columns and compact card summaries',
    description:
      'Read one board in your team’s Cards app, returning ordered columns and compact card summaries (with hasDescription, labels, assignees, comment counts, and versions, omitting full Markdown descriptions). Use get_team_card for full card descriptions and comments.',
    parameters: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: 'Board ID returned by list_team_boards.' },
        includeArchived: {
          type: 'boolean',
          description: 'Include archived columns and archived cards (default false).',
        },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `get_team_board ${typeof p.boardId === 'string' ? p.boardId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['boardId', 'includeArchived'])
        const detail = teamCards.getBoard(botCaller(ctx), requireStringArg(p, 'boardId'), {
          includeArchived: passOptionalBoolean(p, 'includeArchived'),
        })
        return {
          text: formatBoardDetailText(detail),
          details: detail as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const listTeamCardsTool: BotTool = {
    name: 'list_team_cards',
    label: 'List team cards',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Search and filter cards across your team’s boards with pagination',
    description:
      `List and filter cards in your team’s Cards app by boardId, columnId, assigneeBotId (canonical botId or @<slug>), labelId (canonical board label ID) or legacy label (case-insensitive name; not both), archived status ("active" | "archived" | "all"), or text query. Bounded pagination (default ${BOT_CARD_LIST_DEFAULT_LIMIT}, max ${BOT_CARD_LIST_MAX_LIMIT}).`,
    parameters: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: 'Optional board ID filter.' },
        columnId: { type: 'string', description: 'Optional column ID filter.' },
        assigneeBotId: {
          type: 'string',
          description: 'Optional assignee filter (canonical botId or @<slug>).',
        },
        labelId: {
          type: 'string',
          description: 'Optional canonical board label ID filter (cannot be combined with label).',
        },
        label: {
          type: 'string',
          description: 'Optional legacy case-insensitive label name filter (cannot be combined with labelId).',
        },
        archived: {
          type: 'string',
          enum: ['active', 'archived', 'all'],
          description: 'Card archive filter (default "active").',
        },
        query: {
          type: 'string',
          description: 'Optional case-insensitive text search across title, description, and assigned board label names.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: BOT_CARD_LIST_MAX_LIMIT,
          description: `Page size (1–${BOT_CARD_LIST_MAX_LIMIT}, default ${BOT_CARD_LIST_DEFAULT_LIMIT}).`,
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Pagination offset (default 0).',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      const bits = [
        typeof p.boardId === 'string' ? `board=${p.boardId}` : '',
        typeof p.query === 'string' ? `q="${p.query}"` : '',
        typeof p.labelId === 'string' ? `labelId=${p.labelId}` : '',
        typeof p.label === 'string' ? `label=${p.label}` : '',
      ].filter(Boolean)
      return bits.length > 0 ? `list_team_cards (${bits.join(', ')})` : 'list_team_cards'
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, [
          'boardId',
          'columnId',
          'assigneeBotId',
          'labelId',
          'label',
          'archived',
          'query',
          'limit',
          'offset',
        ])
        const page = teamCards.listCards(botCaller(ctx), {
          boardId: passOptionalString(p, 'boardId'),
          columnId: passOptionalString(p, 'columnId'),
          assigneeBotId: passOptionalString(p, 'assigneeBotId'),
          labelId: passOptionalString(p, 'labelId'),
          label: passOptionalString(p, 'label'),
          archived: p.archived as 'active' | 'archived' | 'all' | undefined,
          query: passOptionalString(p, 'query'),
          limit: passOptionalNumber(p, 'limit'),
          offset: passOptionalNumber(p, 'offset'),
        })
        const text =
          page.cards.length === 0
            ? 'No matching cards found.'
            : `Showing ${page.cards.length} of ${page.total} cards (offset ${page.offset}${page.hasMore ? ', more available' : ''}):\n${page.cards.map(formatCardSummaryLine).join('\n')}`
        return { text, details: page as unknown as Record<string, unknown> }
      })
    },
  }

  const getTeamCardTool: BotTool = {
    name: 'get_team_card',
    label: 'Get team card',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Read full card details, Markdown description, assignees, comments, and version',
    description:
      'Retrieve full details for one card in your team’s Cards app, including full Markdown description, labels, assignees (canonical botId + current name/@<slug> + deleted indicator), comments, and current optimistic-concurrency version.',
    parameters: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Card ID to inspect.' },
      },
      required: ['cardId'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `get_team_card ${typeof p.cardId === 'string' ? p.cardId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['cardId'])
        const card = teamCards.getCard(botCaller(ctx), requireStringArg(p, 'cardId'))
        return {
          text: formatCardDetailText(card),
          details: card as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const getTeamCardHistoryTool: BotTool = {
    name: 'get_team_card_history',
    label: 'Get team card history',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Read paginated chronological audit history for a team card',
    description:
      `Read paginated chronological event history for a card in your team’s Cards app (actors, timestamps, field diffs, moves, archive/restore, and comments). Default ${BOT_CARD_HISTORY_DEFAULT_LIMIT}, max ${BOT_CARD_HISTORY_MAX_LIMIT} events per page.`,
    parameters: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Card ID whose history to read.' },
        beforeSeq: {
          type: 'integer',
          minimum: 1,
          description: 'Optional pagination cursor to load older events strictly before this seq.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: BOT_CARD_HISTORY_MAX_LIMIT,
          description: `Events per page (1–${BOT_CARD_HISTORY_MAX_LIMIT}, default ${BOT_CARD_HISTORY_DEFAULT_LIMIT}).`,
        },
      },
      required: ['cardId'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `get_team_card_history ${typeof p.cardId === 'string' ? p.cardId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['cardId', 'beforeSeq', 'limit'])
        const page = teamCards.getCardHistory(botCaller(ctx), requireStringArg(p, 'cardId'), {
          beforeSeq: passOptionalNumber(p, 'beforeSeq'),
          limit: passOptionalNumber(p, 'limit'),
        })
        const lines = page.events.map((ev) => {
          const actorLabel =
            ev.actor.kind === 'user'
              ? ev.actor.displayName
              : ev.actor.deleted
                ? `${ev.actor.displayName} (deleted)`
                : `${ev.actor.mention ?? ev.actor.displayName}`
          return `- #${ev.seq} [${ev.type}] ${actorLabel} (${new Date(ev.at).toISOString()}): ${ev.summary}`
        })
        const text =
          lines.length === 0
            ? `No history events found for card ${page.cardId}.`
            : `Card ${page.cardId} history (${lines.length} of ${page.totalEvents} events${page.hasMore ? `, nextBeforeSeq=${page.nextBeforeSeq}` : ''}):\n${lines.join('\n')}`
        return { text, details: page as unknown as Record<string, unknown> }
      })
    },
  }

  /* ---- Board & Column management (team leader only for bot callers) ---- */

  const createTeamBoardTool: BotTool = {
    name: 'create_team_board',
    label: 'Create team board',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Create a new board in your team’s Cards app (team leader only)',
    description:
      `Team leader only. Create a new board in your team’s Cards app with default editable columns ("To do", "Doing", "Done"). Name ≤${BOT_BOARD_NAME_MAX_CHARS} chars, optional description ≤${BOT_BOARD_DESCRIPTION_MAX_BYTES} bytes, optional semantic palette color token.`,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: `Board name (≤${BOT_BOARD_NAME_MAX_CHARS} chars).` },
        description: {
          type: 'string',
          description: `Optional board description (≤${BOT_BOARD_DESCRIPTION_MAX_BYTES} bytes).`,
        },
        color: colorSchemaProperty(
          `Optional semantic palette color token (${BOT_CARD_COLOR_TOKENS.join(', ')}).`,
        ),
      },
      required: ['name'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `create_team_board "${typeof p.name === 'string' ? p.name : ''}"`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['name', 'description', 'color'])
        const detail = teamCards.createBoard(botCaller(ctx), {
          name: requireStringArg(p, 'name'),
          description: passOptionalString(p, 'description'),
          color: passOptionalColor(p, 'color'),
        })
        return {
          text: `Created ${formatBoardDetailText(detail)}`,
          details: detail as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const updateTeamBoardTool: BotTool = {
    name: 'update_team_board',
    label: 'Update team board',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Update a team board’s name, description, or color (team leader only)',
    description:
      'Team leader only. Update a board’s name, description, or semantic palette color token (pass null to clear color). Accepts optional expectedVersion for optimistic concurrency.',
    parameters: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: 'Board ID to update.' },
        name: { type: 'string', description: `Updated board name (≤${BOT_BOARD_NAME_MAX_CHARS} chars).` },
        description: {
          type: 'string',
          description: `Updated description (≤${BOT_BOARD_DESCRIPTION_MAX_BYTES} bytes).`,
        },
        color: colorSchemaProperty(
          `Updated semantic color token (${BOT_CARD_COLOR_TOKENS.join(', ')}) or null to clear.`,
        ),
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency version from the current board.',
        },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `update_team_board ${typeof p.boardId === 'string' ? p.boardId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['boardId', 'name', 'description', 'color', 'expectedVersion'])
        const board = teamCards.updateBoard(botCaller(ctx), requireStringArg(p, 'boardId'), {
          name: passOptionalString(p, 'name'),
          description: passOptionalString(p, 'description'),
          color: passOptionalColor(p, 'color'),
          expectedVersion: passOptionalNumber(p, 'expectedVersion'),
        })
        return {
          text: `Updated board: ${formatBoardSummaryLine(board)}`,
          details: board as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const setTeamBoardArchivedTool: BotTool = {
    name: 'set_team_board_archived',
    label: 'Archive or restore team board',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Archive or restore a team board (team leader only)',
    description:
      'Team leader only. Archive (archived: true) or restore (archived: false) a team board without deleting its event history. Accepts optional expectedVersion.',
    parameters: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: 'Board ID to archive or restore.' },
        archived: { type: 'boolean', description: 'true to archive, false to restore.' },
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency version from the current board.',
        },
      },
      required: ['boardId', 'archived'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `${p.archived ? 'archive' : 'restore'} board ${typeof p.boardId === 'string' ? p.boardId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['boardId', 'archived', 'expectedVersion'])
        const board = teamCards.setBoardArchived(botCaller(ctx), requireStringArg(p, 'boardId'), {
          archived: p.archived as boolean,
          expectedVersion: passOptionalNumber(p, 'expectedVersion'),
        })
        return {
          text: `${board.archived ? 'Archived' : 'Restored'} board: ${formatBoardSummaryLine(board)}`,
          details: board as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const createTeamColumnTool: BotTool = {
    name: 'create_team_column',
    label: 'Create team column',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Add an ordered column to a team board (team leader only)',
    description:
      `Team leader only. Create an active column on a board (name ≤${BOT_COLUMN_NAME_MAX_CHARS} chars, optional palette color token, optional relative anchor beforeId / afterId / position "start" | "end"). Accepts optional expectedVersion (board version).`,
    parameters: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: 'Board ID to add the column to.' },
        name: { type: 'string', description: `Column name (≤${BOT_COLUMN_NAME_MAX_CHARS} chars).` },
        color: colorSchemaProperty(
          `Optional semantic color token (${BOT_CARD_COLOR_TOKENS.join(', ')}).`,
        ),
        beforeId: { type: 'string', description: 'Optional sibling column ID to place before.' },
        afterId: { type: 'string', description: 'Optional sibling column ID to place after.' },
        position: {
          type: 'string',
          enum: ['start', 'end'],
          description: 'Optional position ("start" or "end"; defaults to "end").',
        },
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency board version.',
        },
      },
      required: ['boardId', 'name'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `create_team_column "${typeof p.name === 'string' ? p.name : ''}"`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, [
          'boardId',
          'name',
          'color',
          'beforeId',
          'afterId',
          'position',
          'expectedVersion',
        ])
        const col = teamCards.createColumn(botCaller(ctx), requireStringArg(p, 'boardId'), {
          name: requireStringArg(p, 'name'),
          color: passOptionalColor(p, 'color'),
          beforeId: passOptionalString(p, 'beforeId'),
          afterId: passOptionalString(p, 'afterId'),
          position: passOptionalPosition(p, 'position'),
          expectedVersion: passOptionalNumber(p, 'expectedVersion'),
        })
        return {
          text: `Created column "${col.name}" [${col.id}] (v${col.version}) on board ${col.boardId}.`,
          details: col as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const updateTeamColumnTool: BotTool = {
    name: 'update_team_column',
    label: 'Update team column',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Rename or recolor a board column (team leader only)',
    description:
      'Team leader only. Update a column’s name or semantic palette color token (pass null to clear). Accepts optional expectedVersion (column version).',
    parameters: {
      type: 'object',
      properties: {
        columnId: { type: 'string', description: 'Column ID to update.' },
        name: { type: 'string', description: `Updated column name (≤${BOT_COLUMN_NAME_MAX_CHARS} chars).` },
        color: colorSchemaProperty(
          `Updated semantic color token (${BOT_CARD_COLOR_TOKENS.join(', ')}) or null to clear.`,
        ),
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency column version.',
        },
      },
      required: ['columnId'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `update_team_column ${typeof p.columnId === 'string' ? p.columnId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['columnId', 'name', 'color', 'expectedVersion'])
        const col = teamCards.updateColumn(botCaller(ctx), requireStringArg(p, 'columnId'), {
          name: passOptionalString(p, 'name'),
          color: passOptionalColor(p, 'color'),
          expectedVersion: passOptionalNumber(p, 'expectedVersion'),
        })
        return {
          text: `Updated column "${col.name}" [${col.id}] (v${col.version}).`,
          details: col as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const moveTeamColumnTool: BotTool = {
    name: 'move_team_column',
    label: 'Move team column',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Reorder an active column on its board (team leader only)',
    description:
      'Team leader only. Reorder an active column on its board using exactly one relative anchor: beforeId, afterId, or position ("start" | "end"). Rejects self-moves and conflicting anchors. Accepts optional expectedVersion (board version) and expectedColumnVersion.',
    parameters: {
      type: 'object',
      properties: {
        columnId: { type: 'string', description: 'Column ID to move.' },
        beforeId: { type: 'string', description: 'Place immediately before this sibling column ID.' },
        afterId: { type: 'string', description: 'Place immediately after this sibling column ID.' },
        position: {
          type: 'string',
          enum: ['start', 'end'],
          description: 'Place at the start or end of active columns.',
        },
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency board version.',
        },
        expectedColumnVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency column version.',
        },
      },
      required: ['columnId'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `move_team_column ${typeof p.columnId === 'string' ? p.columnId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, [
          'columnId',
          'beforeId',
          'afterId',
          'position',
          'expectedVersion',
          'expectedColumnVersion',
        ])
        const board = teamCards.moveColumn(botCaller(ctx), requireStringArg(p, 'columnId'), {
          beforeId: passOptionalString(p, 'beforeId'),
          afterId: passOptionalString(p, 'afterId'),
          position: passOptionalPosition(p, 'position'),
          expectedVersion: passOptionalNumber(p, 'expectedVersion'),
          expectedColumnVersion: passOptionalNumber(p, 'expectedColumnVersion'),
        })
        const order = board.columns.map((c) => `${c.name} [${c.id}]`).join(' → ')
        return {
          text: `Reordered columns on "${board.board.name}" (v${board.board.version}): ${order}`,
          details: board as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const setTeamColumnArchivedTool: BotTool = {
    name: 'set_team_column_archived',
    label: 'Archive or restore team column',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Archive an empty column or restore an archived column (team leader only)',
    description:
      'Team leader only. Archive or restore a column. Rejects archiving the last active column on a board or any column that still contains active cards (move or archive cards first). Accepts optional expectedVersion (column version).',
    parameters: {
      type: 'object',
      properties: {
        columnId: { type: 'string', description: 'Column ID to archive or restore.' },
        archived: { type: 'boolean', description: 'true to archive, false to restore.' },
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency column version.',
        },
      },
      required: ['columnId', 'archived'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `${p.archived ? 'archive' : 'restore'} column ${typeof p.columnId === 'string' ? p.columnId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['columnId', 'archived', 'expectedVersion'])
        const col = teamCards.setColumnArchived(botCaller(ctx), requireStringArg(p, 'columnId'), {
          archived: p.archived as boolean,
          expectedVersion: passOptionalNumber(p, 'expectedVersion'),
        })
        return {
          text: `${col.archived ? 'Archived' : 'Restored'} column "${col.name}" [${col.id}] (v${col.version}).`,
          details: col as unknown as Record<string, unknown>,
        }
      })
    },
  }

  /* ---- Board Label management (team leader only for bot callers) ---- */

  const createTeamLabelTool: BotTool = {
    name: 'create_team_label',
    label: 'Create board label',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Define a colored label on a team board (team leader only)',
    description:
      `Team leader only. Define a board-scoped colored label (name ≤${BOT_CARD_LABEL_MAX_CHARS} chars, unique case-insensitively per board, up to ${BOT_BOARD_MAX_LABELS} labels per board). Optional semantic palette color token (${BOT_CARD_COLOR_TOKENS.join(', ')}); when omitted, picks the first unused palette token.`,
    parameters: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: 'Board ID to add the label to.' },
        name: { type: 'string', description: `Label name (≤${BOT_CARD_LABEL_MAX_CHARS} chars).` },
        color: requiredColorSchemaProperty(
          `Optional semantic palette color token (${BOT_CARD_COLOR_TOKENS.join(', ')}).`,
        ),
      },
      required: ['boardId', 'name'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `create_team_label "${typeof p.name === 'string' ? p.name : ''}"`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['boardId', 'name', 'color'])
        const label = teamCards.createLabel(botCaller(ctx), requireStringArg(p, 'boardId'), {
          name: requireStringArg(p, 'name'),
          color: passOptionalLabelColor(p, 'color'),
        })
        return {
          text: `Created label "${label.name}" [${label.id}] (${label.color}, v${label.version}) on board ${label.boardId}.`,
          details: label as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const updateTeamLabelTool: BotTool = {
    name: 'update_team_label',
    label: 'Update board label',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Rename or recolor a board label (team leader only)',
    description:
      `Team leader only. Rename or recolor an existing board label (propagates immediately to all cards using it). Accepts optional expectedVersion (label version).`,
    parameters: {
      type: 'object',
      properties: {
        labelId: { type: 'string', description: 'Board label ID to update.' },
        name: { type: 'string', description: `Updated label name (≤${BOT_CARD_LABEL_MAX_CHARS} chars).` },
        color: requiredColorSchemaProperty(
          `Updated semantic palette color token (${BOT_CARD_COLOR_TOKENS.join(', ')}).`,
        ),
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency label version.',
        },
      },
      required: ['labelId'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `update_team_label ${typeof p.labelId === 'string' ? p.labelId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['labelId', 'name', 'color', 'expectedVersion'])
        const label = teamCards.updateLabel(botCaller(ctx), requireStringArg(p, 'labelId'), {
          name: passOptionalString(p, 'name'),
          color: passOptionalLabelColor(p, 'color'),
          expectedVersion: passOptionalNumber(p, 'expectedVersion'),
        })
        return {
          text: `Updated label "${label.name}" [${label.id}] (${label.color}, v${label.version}).`,
          details: label as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const deleteTeamLabelTool: BotTool = {
    name: 'delete_team_label',
    label: 'Delete board label',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Delete a board label and detach it from all cards (team leader only)',
    description:
      'Team leader only. Delete a board label and atomically detach it from all active and archived cards on that board while preserving card audit history. Accepts optional expectedVersion (label version).',
    parameters: {
      type: 'object',
      properties: {
        labelId: { type: 'string', description: 'Board label ID to delete.' },
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency label version.',
        },
      },
      required: ['labelId'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `delete_team_label ${typeof p.labelId === 'string' ? p.labelId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['labelId', 'expectedVersion'])
        const result = teamCards.deleteLabel(botCaller(ctx), requireStringArg(p, 'labelId'), {
          expectedVersion: passOptionalNumber(p, 'expectedVersion'),
        })
        return {
          text: `Deleted label "${result.deletedLabel.name}" [${result.deletedLabel.id}] (detached from ${result.affectedCardIds.length} card${result.affectedCardIds.length === 1 ? '' : 's'}).`,
          details: result as unknown as Record<string, unknown>,
        }
      })
    },
  }

  /* ---- Card operations (all team members) ---- */

  const createTeamCardTool: BotTool = {
    name: 'create_team_card',
    label: 'Create team card',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Create a card in an active board column',
    description:
      `Create a card in an active column of a board in your team’s Cards app. Title ≤${BOT_CARD_TITLE_MAX_CHARS} chars, Markdown description ≤${BOT_CARD_DESCRIPTION_MAX_BYTES} bytes, up to ${BOT_CARD_MAX_LABELS} board labels via canonical labelIds (or legacy labels names matching existing board labels; never auto-created, cannot supply both), up to ${BOT_CARD_MAX_ASSIGNEES} active team-member assignees (canonical botId or @<slug>), and optional scheduling (dueAt as ISO-8601 with offset/Z or profile-local YYYY-MM-DDTHH:mm[:ss], dueComplete, structured recurrence {frequency, interval 1..${BOT_CARD_RECURRENCE_MAX_INTERVAL}}, and up to ${BOT_CARD_MAX_REMINDERS} reminder offsets ${BOT_CARD_REMINDER_MIN_OFFSET_MINUTES}..${BOT_CARD_REMINDER_MAX_OFFSET_MINUTES} min; recurrence/reminders/dueComplete:true require non-null dueAt). Optional relative anchor (beforeId / afterId / position) and expectedVersion (column version).`,
    parameters: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: 'Board ID.' },
        columnId: { type: 'string', description: 'Active column ID on that board.' },
        title: { type: 'string', description: `Card title (≤${BOT_CARD_TITLE_MAX_CHARS} chars).` },
        description: {
          type: 'string',
          description: `Optional Markdown description (≤${BOT_CARD_DESCRIPTION_MAX_BYTES} bytes).`,
        },
        labelIds: {
          type: 'array',
          items: { type: 'string' },
          description: `Optional canonical board label IDs on this board (≤${BOT_CARD_MAX_LABELS} items; cannot combine with labels).`,
        },
        labels: {
          type: 'array',
          items: { type: 'string' },
          description: `Optional legacy board label names matched case-insensitively against existing board labels (≤${BOT_CARD_MAX_LABELS} items; cannot combine with labelIds).`,
        },
        assigneeBotIds: {
          type: 'array',
          items: { type: 'string' },
          description: `Optional active team-member botIds or @<slug> handles (≤${BOT_CARD_MAX_ASSIGNEES}).`,
        },
        dueAt: {
          type: ['string', 'number', 'null'],
          description:
            'Optional due date/time: ISO-8601 timestamp with offset/Z, profile-local YYYY-MM-DDTHH:mm[:ss], UTC epoch ms, or null.',
        },
        dueComplete: {
          type: 'boolean',
          description: 'Optional due completion flag (requires non-null dueAt; cannot be true when recurrence is set).',
        },
        recurrence: {
          type: ['object', 'null'],
          properties: {
            frequency: {
              type: 'string',
              enum: [...BOT_CARD_RECURRENCE_FREQUENCIES],
            },
            interval: {
              type: 'integer',
              minimum: BOT_CARD_RECURRENCE_MIN_INTERVAL,
              maximum: BOT_CARD_RECURRENCE_MAX_INTERVAL,
            },
          },
          required: ['frequency', 'interval'],
          additionalProperties: false,
          description: `Optional recurring cadence { frequency, interval (${BOT_CARD_RECURRENCE_MIN_INTERVAL}..${BOT_CARD_RECURRENCE_MAX_INTERVAL}) } or null (requires non-null dueAt).`,
        },
        reminders: {
          type: 'array',
          items: {
            type: 'integer',
            minimum: BOT_CARD_REMINDER_MIN_OFFSET_MINUTES,
            maximum: BOT_CARD_REMINDER_MAX_OFFSET_MINUTES,
          },
          description: `Optional up to ${BOT_CARD_MAX_REMINDERS} reminder offsets in minutes before due (${BOT_CARD_REMINDER_MIN_OFFSET_MINUTES}..${BOT_CARD_REMINDER_MAX_OFFSET_MINUTES}; requires non-null dueAt).`,
        },
        beforeId: { type: 'string', description: 'Optional sibling card ID to place before.' },
        afterId: { type: 'string', description: 'Optional sibling card ID to place after.' },
        position: {
          type: 'string',
          enum: ['start', 'end'],
          description: 'Optional position ("start" or "end"; defaults to "end").',
        },
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency column version.',
        },
      },
      required: ['boardId', 'columnId', 'title'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `create_team_card "${typeof p.title === 'string' ? p.title : ''}"`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, [
          'boardId',
          'columnId',
          'title',
          'description',
          'labelIds',
          'labels',
          'assigneeBotIds',
          'dueAt',
          'dueComplete',
          'recurrence',
          'reminders',
          'beforeId',
          'afterId',
          'position',
          'expectedVersion',
        ])
        const card = teamCards.createCard(botCaller(ctx), {
          boardId: requireStringArg(p, 'boardId'),
          columnId: requireStringArg(p, 'columnId'),
          title: requireStringArg(p, 'title'),
          description: passOptionalString(p, 'description'),
          labelIds: passOptionalStringArray(p, 'labelIds'),
          labels: passOptionalStringArray(p, 'labels'),
          assigneeBotIds: passOptionalStringArray(p, 'assigneeBotIds'),
          ...(p.dueAt !== undefined ? { dueAt: p.dueAt as string | number | null } : {}),
          ...(p.dueComplete !== undefined ? { dueComplete: p.dueComplete as boolean } : {}),
          ...(p.recurrence !== undefined
            ? { recurrence: p.recurrence as BotCardRecurrence | null }
            : {}),
          ...(p.reminders !== undefined ? { reminders: p.reminders as number[] } : {}),
          beforeId: passOptionalString(p, 'beforeId'),
          afterId: passOptionalString(p, 'afterId'),
          position: passOptionalPosition(p, 'position'),
          expectedVersion: passOptionalNumber(p, 'expectedVersion'),
        })
        return {
          text: `Created ${formatCardDetailText(card)}`,
          details: card as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const updateTeamCardTool: BotTool = {
    name: 'update_team_card',
    label: 'Update team card',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Edit a card’s title, description, labels, assignees, due date, recurrence, or reminders',
    description:
      `Update a team card’s title, Markdown description, board labels (canonical labelIds or legacy labels matching existing board labels; pass [] to clear; cannot supply both), assignees (replace with assigneeBotIds or delta with addAssigneeBotIds/removeAssigneeBotIds), or scheduling (dueAt ISO-8601/profile-local/epoch ms or null to clear due/complete/recurrence/reminders; dueComplete toggling completion or advancing recurring dueAt; recurrence {frequency, interval 1..${BOT_CARD_RECURRENCE_MAX_INTERVAL}} or null; reminders array of up to ${BOT_CARD_MAX_REMINDERS} offsets ${BOT_CARD_REMINDER_MIN_OFFSET_MINUTES}..${BOT_CARD_REMINDER_MAX_OFFSET_MINUTES} min, [] clears). Accepts optional expectedVersion (card version).`,
    parameters: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Card ID to update.' },
        title: { type: 'string', description: `Updated card title (≤${BOT_CARD_TITLE_MAX_CHARS} chars).` },
        description: {
          type: 'string',
          description: `Updated Markdown description (≤${BOT_CARD_DESCRIPTION_MAX_BYTES} bytes).`,
        },
        labelIds: {
          type: 'array',
          items: { type: 'string' },
          description: `Replacement canonical board label IDs array (≤${BOT_CARD_MAX_LABELS} items; [] clears; cannot combine with labels).`,
        },
        labels: {
          type: 'array',
          items: { type: 'string' },
          description: `Replacement legacy board label names array matched case-insensitively (≤${BOT_CARD_MAX_LABELS} items; [] clears; cannot combine with labelIds).`,
        },
        assigneeBotIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Full replacement list of team-member botIds or @<slug> handles.',
        },
        addAssigneeBotIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Active team-member botIds or @<slug> handles to add as assignees.',
        },
        removeAssigneeBotIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Assignee botIds or @<slug> handles to remove.',
        },
        dueAt: {
          type: ['string', 'number', 'null'],
          description:
            'Updated due date/time (ISO-8601 with offset/Z, profile-local YYYY-MM-DDTHH:mm[:ss], UTC epoch ms) or null to clear due date, completion, recurrence, and reminders.',
        },
        dueComplete: {
          type: 'boolean',
          description:
            'Mark due complete (true) or incomplete (false). Marking a recurring card complete atomically advances dueAt to the next occurrence and resets dueComplete to false.',
        },
        recurrence: {
          type: ['object', 'null'],
          properties: {
            frequency: {
              type: 'string',
              enum: [...BOT_CARD_RECURRENCE_FREQUENCIES],
            },
            interval: {
              type: 'integer',
              minimum: BOT_CARD_RECURRENCE_MIN_INTERVAL,
              maximum: BOT_CARD_RECURRENCE_MAX_INTERVAL,
            },
          },
          required: ['frequency', 'interval'],
          additionalProperties: false,
          description: `Updated recurrence rule { frequency, interval (${BOT_CARD_RECURRENCE_MIN_INTERVAL}..${BOT_CARD_RECURRENCE_MAX_INTERVAL}) } or null to clear (requires non-null dueAt).`,
        },
        reminders: {
          type: 'array',
          items: {
            type: 'integer',
            minimum: BOT_CARD_REMINDER_MIN_OFFSET_MINUTES,
            maximum: BOT_CARD_REMINDER_MAX_OFFSET_MINUTES,
          },
          description: `Replacement array of up to ${BOT_CARD_MAX_REMINDERS} reminder offsets in minutes (${BOT_CARD_REMINDER_MIN_OFFSET_MINUTES}..${BOT_CARD_REMINDER_MAX_OFFSET_MINUTES}; [] clears; requires non-null dueAt).`,
        },
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency card version.',
        },
      },
      required: ['cardId'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `update_team_card ${typeof p.cardId === 'string' ? p.cardId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, [
          'cardId',
          'title',
          'description',
          'labelIds',
          'labels',
          'assigneeBotIds',
          'addAssigneeBotIds',
          'removeAssigneeBotIds',
          'dueAt',
          'dueComplete',
          'recurrence',
          'reminders',
          'expectedVersion',
        ])
        const card = teamCards.updateCard(botCaller(ctx), requireStringArg(p, 'cardId'), {
          title: passOptionalString(p, 'title'),
          description: passOptionalString(p, 'description'),
          labelIds: passOptionalStringArray(p, 'labelIds'),
          labels: passOptionalStringArray(p, 'labels'),
          assigneeBotIds: passOptionalStringArray(p, 'assigneeBotIds'),
          addAssigneeBotIds: passOptionalStringArray(p, 'addAssigneeBotIds'),
          removeAssigneeBotIds: passOptionalStringArray(p, 'removeAssigneeBotIds'),
          ...(p.dueAt !== undefined ? { dueAt: p.dueAt as string | number | null } : {}),
          ...(p.dueComplete !== undefined ? { dueComplete: p.dueComplete as boolean } : {}),
          ...(p.recurrence !== undefined
            ? { recurrence: p.recurrence as BotCardRecurrence | null }
            : {}),
          ...(p.reminders !== undefined ? { reminders: p.reminders as number[] } : {}),
          expectedVersion: passOptionalNumber(p, 'expectedVersion'),
        })
        return {
          text: `Updated ${formatCardDetailText(card)}`,
          details: card as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const moveTeamCardTool: BotTool = {
    name: 'move_team_card',
    label: 'Move team card',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Move a card to another column or reorder it within a column',
    description:
      'Move an active card to a target active column on the same board and/or reorder it using a relative anchor (beforeId, afterId, or position "start" | "end"; defaults to "end" when changing columns). Rejects self-moves and conflicting anchors. Accepts optional expectedVersion (card version) and expectedColumnVersion (target column version).',
    parameters: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Card ID to move.' },
        columnId: { type: 'string', description: 'Target active column ID on the same board.' },
        beforeId: { type: 'string', description: 'Optional sibling card ID to place before.' },
        afterId: { type: 'string', description: 'Optional sibling card ID to place after.' },
        position: {
          type: 'string',
          enum: ['start', 'end'],
          description: 'Optional position ("start" or "end").',
        },
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency card version.',
        },
        expectedColumnVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency target column version.',
        },
      },
      required: ['cardId', 'columnId'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `move_team_card ${typeof p.cardId === 'string' ? p.cardId : ''} -> ${typeof p.columnId === 'string' ? p.columnId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, [
          'cardId',
          'columnId',
          'beforeId',
          'afterId',
          'position',
          'expectedVersion',
          'expectedColumnVersion',
        ])
        const card = teamCards.moveCard(botCaller(ctx), requireStringArg(p, 'cardId'), {
          columnId: requireStringArg(p, 'columnId'),
          beforeId: passOptionalString(p, 'beforeId'),
          afterId: passOptionalString(p, 'afterId'),
          position: passOptionalPosition(p, 'position'),
          expectedVersion: passOptionalNumber(p, 'expectedVersion'),
          expectedColumnVersion: passOptionalNumber(p, 'expectedColumnVersion'),
        })
        return {
          text: `Moved card "${card.title}" [${card.id}] to column "${card.columnName}" [${card.columnId}] (v${card.version}).`,
          details: card as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const setTeamCardArchivedTool: BotTool = {
    name: 'set_team_card_archived',
    label: 'Archive or restore team card',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Archive or restore a team card (with optional columnId override on restore)',
    description:
      'Archive (archived: true) or restore (archived: false) a team card without losing its history. When restoring a card whose original column is archived, provide an active target columnId override (or restore the column first). Accepts optional expectedVersion (card version).',
    parameters: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Card ID to archive or restore.' },
        archived: { type: 'boolean', description: 'true to archive, false to restore.' },
        columnId: {
          type: 'string',
          description: 'Optional active target column ID override when restoring a card.',
        },
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency card version.',
        },
      },
      required: ['cardId', 'archived'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `${p.archived ? 'archive' : 'restore'} card ${typeof p.cardId === 'string' ? p.cardId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['cardId', 'archived', 'columnId', 'expectedVersion'])
        const card = teamCards.setCardArchived(botCaller(ctx), requireStringArg(p, 'cardId'), {
          archived: p.archived as boolean,
          columnId: passOptionalString(p, 'columnId'),
          expectedVersion: passOptionalNumber(p, 'expectedVersion'),
        })
        return {
          text: `${card.archived ? 'Archived' : 'Restored'} card "${card.title}" [${card.id}] (column "${card.columnName}", v${card.version}).`,
          details: card as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const addTeamCardCommentTool: BotTool = {
    name: 'add_team_card_comment',
    label: 'Add team card comment',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Append a Markdown comment (with optional @<slug> / @all mentions) to a team card',
    description:
      `Append a Markdown comment (≤${BOT_CARD_COMMENT_MAX_BYTES} bytes) to a card in your team’s Cards app. Supports team @<slug> mentions and @all broadcasts (same slug-only rules as team chat: case-insensitive @<slug>, backticks/fences ignored, no self-mentions, max ${DEFAULT_BOT_TEAM_MAX_FANOUT} mentioned recipients, solo-team @all rejected). Does not post to team chat; delivers informational durable wakes to mentioned teammates and other card watchers (deduplicated). Accepts optional expectedVersion.`,
    parameters: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Card ID to comment on.' },
        body: {
          type: 'string',
          description: `Markdown comment text (non-empty, ≤${BOT_CARD_COMMENT_MAX_BYTES} bytes). Use @<slug> or @all to mention active teammates; wrap literal @tokens in backticks.`,
        },
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency card version.',
        },
      },
      required: ['cardId', 'body'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `add_team_card_comment ${typeof p.cardId === 'string' ? p.cardId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['cardId', 'body', 'expectedVersion'])
        const result = teamCards.addComment(botCaller(ctx), requireStringArg(p, 'cardId'), {
          body: requireStringArg(p, 'body'),
          expectedVersion: passOptionalNumber(p, 'expectedVersion'),
        })
        const mentionSummary = result.comment.mentionAll
          ? ` (mentioned @all: ${result.comment.mentions.map(formatMentionChip).join(', ')})`
          : result.comment.mentions.length > 0
            ? ` (mentioned ${result.comment.mentions.map(formatMentionChip).join(', ')})`
            : ''
        return {
          text: `Added comment [${result.comment.id}] to card "${result.card.title}" [${result.card.id}]${mentionSummary}.`,
          details: result as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const watchTeamCardTool: BotTool = {
    name: 'watch_team_card',
    label: 'Watch team card',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Subscribe to durable inbox wake notifications for changes on a team card',
    description:
      'Subscribe to watch an active card on an active board in your team’s Cards app. You will receive durable self-suppressed inbox wakes whenever another team member or the user updates, moves, archives, restores, or comments on the card. Idempotent if already watching; rejects archived cards or archived boards.',
    parameters: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Card ID to watch.' },
      },
      required: ['cardId'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `watch_team_card ${typeof p.cardId === 'string' ? p.cardId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['cardId'])
        const result = teamCards.watchCard(botCaller(ctx), requireStringArg(p, 'cardId'))
        const verb = result.changed ? 'Now watching' : 'Already watching'
        return {
          text: `${verb} card "${result.card.title}" [${result.card.id}] (${result.card.watchers.length} watcher${result.card.watchers.length === 1 ? '' : 's'}).`,
          details: result as unknown as Record<string, unknown>,
        }
      })
    },
  }

  const unwatchTeamCardTool: BotTool = {
    name: 'unwatch_team_card',
    label: 'Unwatch team card',
    category: 'communication',
    scope: 'bot',
    approval: 'none',
    readOnlySafe: false,
    mutating: true,
    botEligible: true,
    workflowEligible: false,
    promptSnippet: 'Unsubscribe from inbox wake notifications for a team card',
    description:
      'Unsubscribe from watching a card in your team’s Cards app so future changes no longer wake you. Allowed on both active and archived cards/boards; idempotent if not currently watching.',
    parameters: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Card ID to unwatch.' },
      },
      required: ['cardId'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return `unwatch_team_card ${typeof p.cardId === 'string' ? p.cardId : ''}`.trim()
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = parseArgsObject(args, ['cardId'])
        const result = teamCards.unwatchCard(botCaller(ctx), requireStringArg(p, 'cardId'))
        const verb = result.changed ? 'Stopped watching' : 'Not watching'
        return {
          text: `${verb} card "${result.card.title}" [${result.card.id}] (${result.card.watchers.length} watcher${result.card.watchers.length === 1 ? '' : 's'}).`,
          details: result as unknown as Record<string, unknown>,
        }
      })
    },
  }

  return [
    listTeamBoardsTool,
    getTeamBoardTool,
    listTeamCardsTool,
    getTeamCardTool,
    getTeamCardHistoryTool,
    createTeamBoardTool,
    updateTeamBoardTool,
    setTeamBoardArchivedTool,
    createTeamColumnTool,
    updateTeamColumnTool,
    moveTeamColumnTool,
    setTeamColumnArchivedTool,
    createTeamLabelTool,
    updateTeamLabelTool,
    deleteTeamLabelTool,
    createTeamCardTool,
    updateTeamCardTool,
    moveTeamCardTool,
    setTeamCardArchivedTool,
    addTeamCardCommentTool,
    watchTeamCardTool,
    unwatchTeamCardTool,
  ]
}

/** Register all 22 Team Cards bot tools into a `BotToolRegistry` or workspace `ToolCatalog`. */
export function registerTeamCardBotTools(
  registry: BotToolRegistry,
  options: RegisterTeamCardBotToolsOptions,
): void {
  for (const tool of createTeamCardBotTools(options)) {
    registry.register(tool)
  }
}
