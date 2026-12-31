/**
 * 17 verb-first Team Cards / Boards bot tools registered identically into:
 * - per-session Pi `BotToolRegistry`, and
 * - workspace `sharedCatalog` (exposed to CLI-backed bots via the MCP bridge).
 *
 * Actor identity is derived strictly from `ctx.botId` (never from tool args).
 * All 17 tools use `category: 'communication'`, `scope: 'bot'`, `botEligible: true`,
 * `workflowEligible: false`, and `approval: 'none'`.
 */
import {
  BOT_BOARD_DESCRIPTION_MAX_BYTES,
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
  BOT_CARD_TITLE_MAX_CHARS,
  BOT_COLUMN_NAME_MAX_CHARS,
  BotTeamCardError,
  type BotCardColorToken,
  type BotTeamBoardDetail,
  type BotTeamBoardSummary,
  type BotTeamCardDetail,
  type BotTeamCardSummary,
  type ProjectedTeamCardAssignee,
} from '../shared/botCards'
import type { BotTeamCardsService } from './botTeamCards'
import type { BotTool, BotToolContext, BotToolRegistry, BotToolResult } from './botToolRegistry'

export interface RegisterTeamCardBotToolsOptions {
  teamCards: BotTeamCardsService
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

function formatCardSummaryLine(card: BotTeamCardSummary): string {
  const parts: string[] = [`- [${card.id}] "${card.title}" (v${card.version})`]
  if (card.archived) parts.push('[archived]')
  if (card.hasDescription) parts.push('[desc]')
  if (card.labels.length > 0) parts.push(`labels: ${card.labels.join(', ')}`)
  if (card.assignees.length > 0) {
    parts.push(`assignees: ${card.assignees.map(formatAssigneeChip).join(', ')}`)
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

function formatCardDetailText(card: BotTeamCardDetail): string {
  const lines: string[] = [
    `Card "${card.title}" [${card.id}] (v${card.version}${card.archived ? ', archived' : ''})`,
    `Board: ${card.boardId} · Column: "${card.columnName}" [${card.columnId}]${card.columnArchived ? ' (archived)' : ''}`,
  ]
  if (card.labels.length > 0) {
    lines.push(`Labels: ${card.labels.join(', ')}`)
  }
  if (card.assignees.length > 0) {
    lines.push(
      `Assignees: ${card.assignees.map((a) => `${formatAssigneeChip(a)} [${a.botId}]`).join(', ')}`,
    )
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
      lines.push(`- [${c.id}] ${authorLabel} (${new Date(c.createdAt).toISOString()}): ${c.body}`)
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

function colorSchemaProperty(description: string) {
  return {
    type: ['string', 'null'] as const,
    enum: [...BOT_CARD_COLOR_TOKENS, null],
    description,
  }
}

function asOptionalString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

function asOptionalStringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) ? (v as string[]) : undefined
}

function asOptionalNumber(v: unknown): number | undefined {
  return typeof v === 'number' ? v : undefined
}

function asOptionalColor(v: unknown): BotCardColorToken | null | undefined {
  if (v === undefined) return undefined
  if (v === null) return null
  return v as BotCardColorToken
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
        const p = asRecord(args)
        const result = teamCards.listBoards(botCaller(ctx), {
          includeArchived: p.includeArchived === true,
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
        const p = asRecord(args)
        const detail = teamCards.getBoard(botCaller(ctx), String(p.boardId ?? ''), {
          includeArchived: p.includeArchived === true,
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
      `List and filter cards in your team’s Cards app by boardId, columnId, assigneeBotId (canonical botId or @<slug>), label, archived status ("active" | "archived" | "all"), or text query. Bounded pagination (default ${BOT_CARD_LIST_DEFAULT_LIMIT}, max ${BOT_CARD_LIST_MAX_LIMIT}).`,
    parameters: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: 'Optional board ID filter.' },
        columnId: { type: 'string', description: 'Optional column ID filter.' },
        assigneeBotId: {
          type: 'string',
          description: 'Optional assignee filter (canonical botId or @<slug>).',
        },
        label: { type: 'string', description: 'Optional case-insensitive label filter.' },
        archived: {
          type: 'string',
          enum: ['active', 'archived', 'all'],
          description: 'Card archive filter (default "active").',
        },
        query: {
          type: 'string',
          description: 'Optional case-insensitive text search across title, description, and labels.',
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
        typeof p.label === 'string' ? `label=${p.label}` : '',
      ].filter(Boolean)
      return bits.length > 0 ? `list_team_cards (${bits.join(', ')})` : 'list_team_cards'
    },
    handler(ctx, args) {
      return runBotTool(ctx, () => {
        const p = asRecord(args)
        const archived =
          p.archived === 'archived' || p.archived === 'all' ? p.archived : 'active'
        const page = teamCards.listCards(botCaller(ctx), {
          boardId: asOptionalString(p.boardId),
          columnId: asOptionalString(p.columnId),
          assigneeBotId: asOptionalString(p.assigneeBotId),
          label: asOptionalString(p.label),
          archived,
          query: asOptionalString(p.query),
          limit: asOptionalNumber(p.limit),
          offset: asOptionalNumber(p.offset),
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
        const p = asRecord(args)
        const card = teamCards.getCard(botCaller(ctx), String(p.cardId ?? ''))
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
        const p = asRecord(args)
        const page = teamCards.getCardHistory(botCaller(ctx), String(p.cardId ?? ''), {
          beforeSeq: asOptionalNumber(p.beforeSeq),
          limit: asOptionalNumber(p.limit),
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
        const p = asRecord(args)
        const detail = teamCards.createBoard(botCaller(ctx), {
          name: String(p.name ?? ''),
          description: asOptionalString(p.description),
          color: asOptionalColor(p.color),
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
        const p = asRecord(args)
        const board = teamCards.updateBoard(botCaller(ctx), String(p.boardId ?? ''), {
          name: asOptionalString(p.name),
          description: asOptionalString(p.description),
          color: asOptionalColor(p.color),
          expectedVersion: asOptionalNumber(p.expectedVersion),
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
        const p = asRecord(args)
        const board = teamCards.setBoardArchived(botCaller(ctx), String(p.boardId ?? ''), {
          archived: p.archived as boolean,
          expectedVersion: asOptionalNumber(p.expectedVersion),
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
        const p = asRecord(args)
        const col = teamCards.createColumn(botCaller(ctx), String(p.boardId ?? ''), {
          name: String(p.name ?? ''),
          color: asOptionalColor(p.color),
          beforeId: asOptionalString(p.beforeId),
          afterId: asOptionalString(p.afterId),
          position: (p.position === 'start' || p.position === 'end' ? p.position : undefined),
          expectedVersion: asOptionalNumber(p.expectedVersion),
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
        const p = asRecord(args)
        const col = teamCards.updateColumn(botCaller(ctx), String(p.columnId ?? ''), {
          name: asOptionalString(p.name),
          color: asOptionalColor(p.color),
          expectedVersion: asOptionalNumber(p.expectedVersion),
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
        const p = asRecord(args)
        const board = teamCards.moveColumn(botCaller(ctx), String(p.columnId ?? ''), {
          beforeId: asOptionalString(p.beforeId),
          afterId: asOptionalString(p.afterId),
          position: p.position as 'start' | 'end' | undefined,
          expectedVersion: asOptionalNumber(p.expectedVersion),
          expectedColumnVersion: asOptionalNumber(p.expectedColumnVersion),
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
        const p = asRecord(args)
        const col = teamCards.setColumnArchived(botCaller(ctx), String(p.columnId ?? ''), {
          archived: p.archived as boolean,
          expectedVersion: asOptionalNumber(p.expectedVersion),
        })
        return {
          text: `${col.archived ? 'Archived' : 'Restored'} column "${col.name}" [${col.id}] (v${col.version}).`,
          details: col as unknown as Record<string, unknown>,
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
      `Create a card in an active column of a board in your team’s Cards app. Title ≤${BOT_CARD_TITLE_MAX_CHARS} chars, Markdown description ≤${BOT_CARD_DESCRIPTION_MAX_BYTES} bytes, up to ${BOT_CARD_MAX_LABELS} labels (≤${BOT_CARD_LABEL_MAX_CHARS} chars each), up to ${BOT_CARD_MAX_ASSIGNEES} active team-member assignees (canonical botId or @<slug>). Optional relative anchor (beforeId / afterId / position) and expectedVersion (column version).`,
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
        labels: {
          type: 'array',
          items: { type: 'string' },
          description: `Optional labels (≤${BOT_CARD_MAX_LABELS} items, ≤${BOT_CARD_LABEL_MAX_CHARS} chars each).`,
        },
        assigneeBotIds: {
          type: 'array',
          items: { type: 'string' },
          description: `Optional active team-member botIds or @<slug> handles (≤${BOT_CARD_MAX_ASSIGNEES}).`,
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
        const p = asRecord(args)
        const card = teamCards.createCard(botCaller(ctx), {
          boardId: String(p.boardId ?? ''),
          columnId: String(p.columnId ?? ''),
          title: String(p.title ?? ''),
          description: asOptionalString(p.description),
          labels: asOptionalStringArray(p.labels),
          assigneeBotIds: asOptionalStringArray(p.assigneeBotIds),
          beforeId: asOptionalString(p.beforeId),
          afterId: asOptionalString(p.afterId),
          position: p.position as 'start' | 'end' | undefined,
          expectedVersion: asOptionalNumber(p.expectedVersion),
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
    promptSnippet: 'Edit a card’s title, Markdown description, labels, or assignees',
    description:
      'Update a team card’s title, Markdown description, labels, or assignees (either replace with assigneeBotIds or modify incrementally with addAssigneeBotIds/removeAssigneeBotIds). Accepts optional expectedVersion (card version).',
    parameters: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Card ID to update.' },
        title: { type: 'string', description: `Updated card title (≤${BOT_CARD_TITLE_MAX_CHARS} chars).` },
        description: {
          type: 'string',
          description: `Updated Markdown description (≤${BOT_CARD_DESCRIPTION_MAX_BYTES} bytes).`,
        },
        labels: {
          type: 'array',
          items: { type: 'string' },
          description: `Replacement labels array (≤${BOT_CARD_MAX_LABELS} items).`,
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
        const p = asRecord(args)
        const card = teamCards.updateCard(botCaller(ctx), String(p.cardId ?? ''), {
          title: asOptionalString(p.title),
          description: asOptionalString(p.description),
          labels: asOptionalStringArray(p.labels),
          assigneeBotIds: asOptionalStringArray(p.assigneeBotIds),
          addAssigneeBotIds: asOptionalStringArray(p.addAssigneeBotIds),
          removeAssigneeBotIds: asOptionalStringArray(p.removeAssigneeBotIds),
          expectedVersion: asOptionalNumber(p.expectedVersion),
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
        const p = asRecord(args)
        const card = teamCards.moveCard(botCaller(ctx), String(p.cardId ?? ''), {
          columnId: String(p.columnId ?? ''),
          beforeId: asOptionalString(p.beforeId),
          afterId: asOptionalString(p.afterId),
          position: p.position as 'start' | 'end' | undefined,
          expectedVersion: asOptionalNumber(p.expectedVersion),
          expectedColumnVersion: asOptionalNumber(p.expectedColumnVersion),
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
        const p = asRecord(args)
        const card = teamCards.setCardArchived(botCaller(ctx), String(p.cardId ?? ''), {
          archived: p.archived as boolean,
          columnId: asOptionalString(p.columnId),
          expectedVersion: asOptionalNumber(p.expectedVersion),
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
    promptSnippet: 'Append a Markdown comment to a team card',
    description:
      `Append a Markdown comment (≤${BOT_CARD_COMMENT_MAX_BYTES} bytes) to a card in your team’s Cards app. Does not post to team chat or wake other bots. Accepts optional expectedVersion.`,
    parameters: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Card ID to comment on.' },
        body: {
          type: 'string',
          description: `Markdown comment text (non-empty, ≤${BOT_CARD_COMMENT_MAX_BYTES} bytes).`,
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
        const p = asRecord(args)
        const result = teamCards.addComment(botCaller(ctx), String(p.cardId ?? ''), {
          body: String(p.body ?? ''),
          expectedVersion: asOptionalNumber(p.expectedVersion),
        })
        return {
          text: `Added comment [${result.comment.id}] to card "${result.card.title}" [${result.card.id}].`,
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
    createTeamCardTool,
    updateTeamCardTool,
    moveTeamCardTool,
    setTeamCardArchivedTool,
    addTeamCardCommentTool,
  ]
}

/** Register all 17 Team Cards bot tools into a `BotToolRegistry` or workspace `ToolCatalog`. */
export function registerTeamCardBotTools(
  registry: BotToolRegistry,
  options: RegisterTeamCardBotToolsOptions,
): void {
  for (const tool of createTeamCardBotTools(options)) {
    registry.register(tool)
  }
}
