/**
 * Shared Team Cards / Boards domain service backing:
 * - all 20 Pi & CLI MCP bot tools (`botTeamCardTools.ts`),
 * - Desktop IPC (`BotsApi` in `bots.ts`), and
 * - Remote Web REST endpoints (`remoteWebServer.ts`).
 *
 * Enforces flat-team scoping, leader-vs-member authorization, non-spoofable
 * actor attribution, input validation & bounds, board-scoped label management,
 * active-member assignee resolution (with deleted-member snapshot preservation),
 * degraded-DB guards, and minimal sanitized `bots:team-cards` live invalidation broadcasts.
 */
import type { MessageChainMeta } from '../shared/agentChat'
import {
  BOT_BOARD_DESCRIPTION_MAX_BYTES,
  BOT_BOARD_NAME_MAX_CHARS,
  BOT_CARD_COMMENT_MAX_BYTES,
  BOT_CARD_DESCRIPTION_MAX_BYTES,
  BOT_CARD_LABEL_MAX_CHARS,
  BOT_CARD_MAX_ASSIGNEES,
  BOT_CARD_TITLE_MAX_CHARS,
  BOT_COLUMN_NAME_MAX_CHARS,
  BotTeamCardError,
  areCardRecurrencesEqual,
  deriveCardDueStatus,
  formatTeamCardEventSummary,
  projectTeamCardActor,
  projectTeamCardAssignee,
  projectTeamCardMention,
  projectTeamCardWatcher,
  validateCardLabelIds,
  validateCardLabels,
  validateCardRecurrence,
  validateCardReminders,
  validateMarkdownBoundedText,
  validateOptionalColorToken,
  validateRequiredColorToken,
  validateSingleLineBoundedText,
  type AddTeamCardCommentInput,
  type BotCardColorToken,
  type BotCardRecurrence,
  type BotTeamBoardColumnRecord,
  type BotTeamBoardColumnView,
  type BotTeamBoardDetail,
  type BotTeamBoardLabelView,
  type BotTeamBoardRecord,
  type BotTeamBoardSummary,
  type BotTeamCardActor,
  type BotTeamCardAssigneeRecord,
  type BotTeamCardCommentView,
  type BotTeamCardDetail,
  type BotTeamCardEvent,
  type BotTeamCardHistoryItem,
  type BotTeamCardHistoryPage,
  type BotTeamCardLabelSnapshot,
  type BotTeamCardRecord,
  type BotTeamCardSummary,
  type BotTeamCardWatcherRecord,
  type BotTeamCardsListPage,
  type BotTeamCardsLiveEventPayload,
  type BotTeamBoardsListResult,
  type CardRecurrenceCompletedInfo,
  type CreateTeamBoardInput,
  type CreateTeamCardInput,
  type CreateTeamColumnInput,
  type CreateTeamLabelInput,
  type DeleteTeamLabelInput,
  type DeleteTeamLabelResult,
  type GetTeamBoardOptions,
  type GetTeamCardHistoryOptions,
  type ListTeamBoardsOptions,
  type ListTeamCardsOptions,
  type MoveTeamCardInput,
  type MoveTeamColumnInput,
  type SetTeamBoardArchivedInput,
  type SetTeamCardArchivedInput,
  type SetTeamColumnArchivedInput,
  type StoredCardAssigneeSnapshot,
  type UpdateTeamBoardInput,
  type UpdateTeamCardInput,
  type UpdateTeamColumnInput,
  type UpdateTeamLabelInput,
} from '../shared/botCards'
import { safeRoutineTimezone } from '../shared/routines'
import { computeNextRecurringDueAt, parseZonedDateTimeInput } from '../shared/zonedSchedule'
import type { BotTurnLineage } from '../shared/botMetrics'
import {
  matchBotCandidatesByRef,
  parseBotTargetInput,
} from '../shared/botHandles'
import {
  DEFAULT_BOT_TEAM_MAX_FANOUT,
  listTeamMembers,
  projectTeamMessageText,
  resolveBotTeamId,
  resolveTeamCardCommentMentions,
} from '../shared/botMentions'
import type { BotRecord, BotsDb } from './botsDb'
import type {
  SuppressedTeamCardNotification,
  TeamCardNotificationGuardDecision,
  TeamCardNotificationTxContext,
} from './botTeamCardsDb'

export type BotTeamCardsCaller =
  | { kind: 'bot'; callerBotId: string }
  | { kind: 'user'; teamId: string; userName?: string }

export interface BotTeamCardsTurnContext {
  activeChain?: MessageChainMeta | null
  activeLineage?: BotTurnLineage | null
}

export interface BotTeamCardsServiceOptions {
  /** Return active `BotsDb` handle, or `null` when unavailable/degraded. */
  getDb: () => BotsDb | null
  /** Optional clock override for deterministic tests. */
  now?: () => number
  /** Active profile IANA timezone provider used for local due-date parsing and recurrence advancement. */
  getTimezone?: () => string
  /** Optional live-event callback emitted after committed mutations. */
  onEvent?: (payload: BotTeamCardsLiveEventPayload) => void
  /** Optional callback triggered after commit when card/board reminder schedules changed. */
  onScheduleChanged?: () => void
  /** Optional live turn context lookup for bot callers (Pi & CLI MCP). */
  getBotTurnContext?: (botId: string) => BotTeamCardsTurnContext | null
  /** Optional budget-free chain/hop/cycle evaluator for bot-caused watcher notifications. */
  evaluateWatcherChain?: (input: {
    actorBotId: string
    recipientBotId: string
    activeChain?: MessageChainMeta | null
  }) => TeamCardNotificationGuardDecision
  /** Optional callback triggered after commit when outbox notifications were enqueued for recipients. */
  onNotificationsEnqueued?: (recipientBotIds: readonly string[]) => void
  /** Optional callback triggered after commit when watcher notifications were suppressed by hop/cycle guards. */
  onNotificationsSuppressed?: (suppressed: readonly SuppressedTeamCardNotification[]) => void
}

export interface BotTeamCardsService {
  listBoards(caller: BotTeamCardsCaller, options?: ListTeamBoardsOptions): BotTeamBoardsListResult
  getBoard(caller: BotTeamCardsCaller, boardId: string, options?: GetTeamBoardOptions): BotTeamBoardDetail
  listCards(caller: BotTeamCardsCaller, options?: ListTeamCardsOptions): BotTeamCardsListPage
  getCard(caller: BotTeamCardsCaller, cardId: string): BotTeamCardDetail
  getCardHistory(
    caller: BotTeamCardsCaller,
    cardId: string,
    options?: GetTeamCardHistoryOptions,
  ): BotTeamCardHistoryPage

  createBoard(caller: BotTeamCardsCaller, input: CreateTeamBoardInput): BotTeamBoardDetail
  updateBoard(caller: BotTeamCardsCaller, boardId: string, input: UpdateTeamBoardInput): BotTeamBoardSummary
  setBoardArchived(
    caller: BotTeamCardsCaller,
    boardId: string,
    input: SetTeamBoardArchivedInput,
  ): BotTeamBoardSummary

  createColumn(
    caller: BotTeamCardsCaller,
    boardId: string,
    input: CreateTeamColumnInput,
  ): BotTeamBoardColumnView
  updateColumn(
    caller: BotTeamCardsCaller,
    columnId: string,
    input: UpdateTeamColumnInput,
  ): BotTeamBoardColumnView
  moveColumn(
    caller: BotTeamCardsCaller,
    columnId: string,
    input: MoveTeamColumnInput,
  ): BotTeamBoardDetail
  setColumnArchived(
    caller: BotTeamCardsCaller,
    columnId: string,
    input: SetTeamColumnArchivedInput,
  ): BotTeamBoardColumnView

  createLabel(
    caller: BotTeamCardsCaller,
    boardId: string,
    input: CreateTeamLabelInput,
  ): BotTeamBoardLabelView
  updateLabel(
    caller: BotTeamCardsCaller,
    labelId: string,
    input: UpdateTeamLabelInput,
  ): BotTeamBoardLabelView
  deleteLabel(
    caller: BotTeamCardsCaller,
    labelId: string,
    input?: DeleteTeamLabelInput,
  ): DeleteTeamLabelResult

  createCard(caller: BotTeamCardsCaller, input: CreateTeamCardInput): BotTeamCardDetail
  updateCard(caller: BotTeamCardsCaller, cardId: string, input: UpdateTeamCardInput): BotTeamCardDetail
  moveCard(caller: BotTeamCardsCaller, cardId: string, input: MoveTeamCardInput): BotTeamCardDetail
  setCardArchived(
    caller: BotTeamCardsCaller,
    cardId: string,
    input: SetTeamCardArchivedInput,
  ): BotTeamCardDetail
  addComment(
    caller: BotTeamCardsCaller,
    cardId: string,
    input: AddTeamCardCommentInput,
  ): { comment: BotTeamCardCommentView; card: BotTeamCardDetail }
  watchCard(
    caller: BotTeamCardsCaller,
    cardId: string,
  ): { card: BotTeamCardDetail; changed: boolean }
  unwatchCard(
    caller: BotTeamCardsCaller,
    cardId: string,
  ): { card: BotTeamCardDetail; changed: boolean }
}

interface ResolvedTeamContext {
  db: BotsDb
  teamId: string
  actor: BotTeamCardActor
  isLeaderOrUser: boolean
  allBots: BotRecord[]
  teamMembers: BotRecord[]
  currentNameById: Map<string, string>
}

export function createBotTeamCardsService(
  options: BotTeamCardsServiceOptions,
): BotTeamCardsService {
  const now = options.now ?? (() => Date.now())
  const activeTimezone = (): string => safeRoutineTimezone(options.getTimezone?.())

  function requireDbForWrite(): BotsDb {
    const db = options.getDb()
    if (!db) {
      throw new BotTeamCardError(
        'degraded',
        'Bots database is unavailable (degraded mode, writes disabled).',
      )
    }
    return db
  }

  function requireDbForRead(): BotsDb {
    const db = options.getDb()
    if (!db) {
      throw new BotTeamCardError(
        'degraded',
        'Bots database is unavailable (degraded mode).',
      )
    }
    return db
  }

  function resolveContext(
    caller: BotTeamCardsCaller,
    mode: 'read' | 'write',
    requireLeaderForBot = false,
  ): ResolvedTeamContext {
    const db = mode === 'write' ? requireDbForWrite() : requireDbForRead()
    const allBots = db.listBots()

    if (caller.kind === 'user') {
      const teamId = caller.teamId.trim()
      const leader = allBots.find((b) => b.id === teamId)
      if (!leader) {
        throw new BotTeamCardError('not_found', `Team "${teamId}" was not found.`)
      }
      if (leader.parentBotId !== null) {
        throw new BotTeamCardError(
          'forbidden',
          'Team Boards are scoped to the team leader bot (sub-bots share their leader’s boards).',
        )
      }
      const teamMembers = listTeamMembers(leader.id, allBots)
      const currentNameById = new Map<string, string>(
        teamMembers.map((m) => [m.id, m.name]),
      )
      return {
        db,
        teamId: leader.id,
        actor: {
          actorKind: 'user',
          actorBotId: null,
          actorNameAtEvent: caller.userName?.trim() || 'You',
        },
        isLeaderOrUser: true,
        allBots,
        teamMembers,
        currentNameById,
      }
    }

    const callerBot = allBots.find((b) => b.id === caller.callerBotId)
    if (!callerBot) {
      throw new BotTeamCardError('not_found', 'Calling bot was not found.')
    }
    const teamId = resolveBotTeamId(callerBot.id, allBots)
    if (!teamId) {
      throw new BotTeamCardError('not_found', 'Calling bot does not belong to an active team.')
    }
    const isLeader = callerBot.parentBotId === null
    if (requireLeaderForBot && !isLeader) {
      throw new BotTeamCardError(
        'forbidden',
        'Only the team leader may create, edit, reorder, archive, or restore boards, columns, and board labels. Team members may read boards and manage cards and comments.',
      )
    }

    const teamMembers = listTeamMembers(teamId, allBots)
    const currentNameById = new Map<string, string>(
      teamMembers.map((m) => [m.id, m.name]),
    )
    return {
      db,
      teamId,
      actor: {
        actorKind: 'bot',
        actorBotId: callerBot.id,
        actorNameAtEvent: callerBot.name?.trim() || callerBot.id,
      },
      isLeaderOrUser: isLeader,
      allBots,
      teamMembers,
      currentNameById,
    }
  }

  function emitLiveEvent(ev: BotTeamCardEvent): void {
    options.onEvent?.({
      teamId: ev.teamId,
      seq: ev.seq,
      type: ev.type,
      boardId: ev.boardId,
      cardId: ev.cardId,
      at: ev.at,
    })
  }

  function buildNotificationContext(ctx: ResolvedTeamContext): TeamCardNotificationTxContext {
    if (ctx.actor.actorKind !== 'bot' || !ctx.actor.actorBotId) {
      return { currentNameById: ctx.currentNameById }
    }
    const actorBotId = ctx.actor.actorBotId
    const turnCtx = options.getBotTurnContext?.(actorBotId) ?? null
    const activeChain = turnCtx?.activeChain ?? null
    const activeLineage = turnCtx?.activeLineage ?? null
    return {
      currentNameById: ctx.currentNameById,
      activeLineage,
      ...(options.evaluateWatcherChain
        ? {
            evaluateWatcherGuard: (recipientBotId: string) =>
              options.evaluateWatcherChain!({
                actorBotId,
                recipientBotId,
                activeChain,
              }),
          }
        : {}),
    }
  }

  function dispatchPostCommitNotifications(result: {
    enqueuedRecipientBotIds?: string[]
    suppressedNotifications?: SuppressedTeamCardNotification[]
  }): void {
    if (result.suppressedNotifications && result.suppressedNotifications.length > 0) {
      options.onNotificationsSuppressed?.(result.suppressedNotifications)
    }
    if (result.enqueuedRecipientBotIds && result.enqueuedRecipientBotIds.length > 0) {
      options.onNotificationsEnqueued?.(result.enqueuedRecipientBotIds)
    }
  }

  function toBoardSummary(
    board: BotTeamBoardRecord,
    counts: { columnCount: number; activeColumnCount: number; cardCount: number; activeCardCount: number },
  ): BotTeamBoardSummary {
    return {
      ...board,
      ...counts,
    }
  }

  function toCardSummary(
    card: BotTeamCardRecord,
    labels: BotTeamCardLabelSnapshot[],
    assignees: BotTeamCardAssigneeRecord[],
    watchers: BotTeamCardWatcherRecord[],
    commentCount: number,
    nextReminderAt: number | null,
    currentNameById: ReadonlyMap<string, string>,
    viewerBotId: string | null,
    nowMs: number,
  ): BotTeamCardSummary {
    const projectedWatchers = watchers.map((w) =>
      projectTeamCardWatcher(w.botId, w.nameAtWatch, currentNameById),
    )
    return {
      id: card.id,
      teamId: card.teamId,
      boardId: card.boardId,
      columnId: card.columnId,
      rank: card.rank,
      title: card.title,
      hasDescription: card.description.trim().length > 0,
      labels: labels.map((l) => ({ ...l })),
      assignees: assignees.map((a) =>
        projectTeamCardAssignee(a.botId, a.nameAtAssign, currentNameById),
      ),
      watchers: projectedWatchers,
      isWatching: viewerBotId ? projectedWatchers.some((w) => w.botId === viewerBotId) : false,
      dueAt: card.dueAt,
      dueComplete: card.dueComplete,
      dueStatus: deriveCardDueStatus(card.dueAt, card.dueComplete, nowMs),
      recurrence: card.recurrence ? { ...card.recurrence } : null,
      reminders: [...card.reminders],
      nextReminderAt,
      commentCount,
      archived: card.archived,
      version: card.version,
      createdAt: card.createdAt,
      updatedAt: card.updatedAt,
      archivedAt: card.archivedAt,
    }
  }

  function buildBoardDetail(
    ctx: ResolvedTeamContext,
    boardId: string,
    includeArchived = false,
  ): BotTeamBoardDetail {
    const withCounts = ctx.db.teamCards.getBoardWithCounts(ctx.teamId, boardId)
    if (!withCounts) {
      throw new BotTeamCardError('not_found', `Board "${boardId}" was not found.`)
    }
    const boardLabels = ctx.db.teamCards.listLabelsForBoard(ctx.teamId, boardId)
    const allCols = ctx.db.teamCards.listColumnsForBoard(ctx.teamId, boardId, {
      includeArchived: true,
    })
    const allCards = ctx.db.teamCards.listCardsForBoard(ctx.teamId, boardId, {
      includeArchived: true,
    })

    const activeCardsByCol = new Map<string, BotTeamCardSummary[]>()
    const allCardCountByCol = new Map<string, number>()
    const archivedCards: BotTeamCardSummary[] = []

    const viewerBotId = ctx.actor.actorKind === 'bot' ? ctx.actor.actorBotId : null
    const nowMs = now()
    for (const row of allCards) {
      allCardCountByCol.set(
        row.card.columnId,
        (allCardCountByCol.get(row.card.columnId) ?? 0) + 1,
      )
      const summary = toCardSummary(
        row.card,
        row.labels,
        row.assignees,
        row.watchers,
        row.commentCount,
        row.nextReminderAt,
        ctx.currentNameById,
        viewerBotId,
        nowMs,
      )
      if (row.card.archived) {
        archivedCards.push(summary)
      } else {
        const list = activeCardsByCol.get(row.card.columnId)
        if (list) list.push(summary)
        else activeCardsByCol.set(row.card.columnId, [summary])
      }
    }

    const toColumnView = (col: BotTeamBoardColumnRecord): BotTeamBoardColumnView => {
      const colCards = activeCardsByCol.get(col.id) ?? []
      return {
        ...col,
        cardCount: allCardCountByCol.get(col.id) ?? 0,
        activeCardCount: colCards.length,
        cards: colCards,
      }
    }

    const activeColumns = allCols.filter((c) => !c.archived).map(toColumnView)
    const archivedColumns = includeArchived
      ? allCols.filter((c) => c.archived).map(toColumnView)
      : []

    return {
      board: toBoardSummary(withCounts.board, withCounts),
      labels: boardLabels,
      columns: activeColumns,
      archivedColumns,
      archivedCards: includeArchived ? archivedCards : [],
      latestSeq: ctx.db.teamCards.getLatestSeq(ctx.teamId),
    }
  }

  function buildCardDetail(ctx: ResolvedTeamContext, cardId: string): BotTeamCardDetail {
    const card = ctx.db.teamCards.getCard(ctx.teamId, cardId)
    if (!card) {
      throw new BotTeamCardError('not_found', `Card "${cardId}" was not found.`)
    }
    const col = ctx.db.teamCards.getColumn(ctx.teamId, card.columnId)
    const labels = ctx.db.teamCards.getCardLabels(ctx.teamId, card.id)
    const assignees = ctx.db.teamCards.getCardAssignees(ctx.teamId, card.id)
    const watchers = ctx.db.teamCards.getCardWatchers(ctx.teamId, card.id)
    const comments = ctx.db.teamCards.listCardComments(ctx.teamId, card.id)
    const nextReminderAt = ctx.db.teamCards.getCardNextReminderAt(ctx.teamId, card.id)
    const projectedWatchers = watchers.map((w) =>
      projectTeamCardWatcher(w.botId, w.nameAtWatch, ctx.currentNameById),
    )
    const viewerBotId = ctx.actor.actorKind === 'bot' ? ctx.actor.actorBotId : null
    const nowMs = now()
    return {
      id: card.id,
      teamId: card.teamId,
      boardId: card.boardId,
      columnId: card.columnId,
      columnName: col?.name ?? card.columnId,
      columnArchived: col?.archived ?? false,
      rank: card.rank,
      title: card.title,
      description: card.description,
      labels: labels.map((l) => ({ ...l })),
      assignees: assignees.map((a) =>
        projectTeamCardAssignee(a.botId, a.nameAtAssign, ctx.currentNameById),
      ),
      watchers: projectedWatchers,
      isWatching: viewerBotId ? projectedWatchers.some((w) => w.botId === viewerBotId) : false,
      dueAt: card.dueAt,
      dueComplete: card.dueComplete,
      dueStatus: deriveCardDueStatus(card.dueAt, card.dueComplete, nowMs),
      recurrence: card.recurrence ? { ...card.recurrence } : null,
      reminders: [...card.reminders],
      nextReminderAt,
      comments: comments.map((c) => ({
        id: c.id,
        teamId: c.teamId,
        boardId: c.boardId,
        cardId: c.cardId,
        author: projectTeamCardActor(
          {
            actorKind: c.authorKind,
            actorBotId: c.authorBotId,
            actorNameAtEvent: c.authorNameAtEvent,
          },
          ctx.currentNameById,
        ),
        body: c.body,
        projectedBody:
          c.mentions.length > 0
            ? projectTeamMessageText(c.body, c.mentions, ctx.currentNameById)
            : c.body,
        mentions: c.mentions.map((m) => projectTeamCardMention(m, ctx.currentNameById)),
        mentionAll: c.mentionAll,
        createdAt: c.createdAt,
      })),
      commentCount: comments.length,
      archived: card.archived,
      version: card.version,
      createdAt: card.createdAt,
      updatedAt: card.updatedAt,
      archivedAt: card.archivedAt,
    }
  }

  function resolveActiveTeamMemberRef(
    rawRef: unknown,
    teamMembers: readonly BotRecord[],
  ): BotRecord {
    const parsed = parseBotTargetInput(rawRef)
    if (!parsed.ok) {
      throw new BotTeamCardError('invalid_input', `Invalid assignee reference: ${parsed.reason}`)
    }
    const matched = matchBotCandidatesByRef(parsed.value, teamMembers, {
      allowDisplayName: true,
    })
    if (matched.status === 'matched') {
      return matched.bot
    }
    if (matched.status === 'ambiguous') {
      const choices = matched.matches.map((m) => `"${m.name}" (@${m.id})`).join(', ')
      throw new BotTeamCardError(
        'invalid_input',
        `Assignee "${parsed.value.raw}" is ambiguous among team members: ${choices}. Specify the canonical botId.`,
      )
    }
    throw new BotTeamCardError(
      'invalid_input',
      `Assignee "${parsed.value.raw}" is not an active member of this team.`,
    )
  }

  function resolveAssigneeListForCreate(
    rawRefs: unknown,
    teamMembers: readonly BotRecord[],
  ): StoredCardAssigneeSnapshot[] {
    if (rawRefs === undefined) return []
    if (!Array.isArray(rawRefs)) {
      throw new BotTeamCardError('invalid_input', 'assigneeBotIds must be an array of team member IDs or @handles.')
    }
    const out: StoredCardAssigneeSnapshot[] = []
    const seen = new Set<string>()
    for (const ref of rawRefs) {
      const member = resolveActiveTeamMemberRef(ref, teamMembers)
      if (seen.has(member.id)) continue
      seen.add(member.id)
      out.push({ botId: member.id, nameAtAssign: member.name?.trim() || member.id })
      if (out.length > BOT_CARD_MAX_ASSIGNEES) {
        throw new BotTeamCardError(
          'invalid_input',
          `A card may have at most ${BOT_CARD_MAX_ASSIGNEES} assignees.`,
        )
      }
    }
    return out
  }

  function resolveAssigneeFilterBotId(
    rawRef: string | undefined,
    teamMembers: readonly BotRecord[],
  ): string | undefined {
    if (!rawRef || !rawRef.trim()) return undefined
    const parsed = parseBotTargetInput(rawRef)
    if (!parsed.ok) {
      throw new BotTeamCardError('invalid_input', `Invalid assignee filter: ${parsed.reason}`)
    }
    const matched = matchBotCandidatesByRef(parsed.value, teamMembers, {
      allowDisplayName: true,
    })
    if (matched.status === 'matched') {
      return matched.bot.id
    }
    // Allow filtering by canonical botId of a previously assigned deleted member.
    return parsed.value.stripped
  }

  function validateExpectedVersionParam(value: unknown, fieldName = 'expectedVersion'): number | undefined {
    if (value === undefined) return undefined
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw new BotTeamCardError('invalid_input', `${fieldName} must be a positive integer.`)
    }
    return value
  }

  function validateOptionalPositiveIntParam(value: unknown, fieldName: string): number | undefined {
    if (value === undefined) return undefined
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw new BotTeamCardError('invalid_input', `${fieldName} must be a positive integer.`)
    }
    return value
  }

  function validateOptionalNonNegativeIntParam(value: unknown, fieldName: string): number | undefined {
    if (value === undefined) return undefined
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new BotTeamCardError('invalid_input', `${fieldName} must be a non-negative integer.`)
    }
    return value
  }

  function validateOptionalBooleanParam(value: unknown, fieldName: string): boolean | undefined {
    if (value === undefined) return undefined
    if (typeof value !== 'boolean') {
      throw new BotTeamCardError('invalid_input', `${fieldName} must be a boolean.`)
    }
    return value
  }

  function validateOptionalStringParam(value: unknown, fieldName: string): string | undefined {
    if (value === undefined) return undefined
    if (typeof value !== 'string') {
      throw new BotTeamCardError('invalid_input', `${fieldName} must be a string.`)
    }
    return value
  }

  return {
    listBoards(caller, opts) {
      const includeArchived = validateOptionalBooleanParam(opts?.includeArchived, 'includeArchived') ?? false
      const db = options.getDb()
      if (!db) {
        const teamId = caller.kind === 'user' ? caller.teamId : ''
        return { teamId, boards: [], latestSeq: 0, degraded: true }
      }
      const ctx = resolveContext(caller, 'read')
      const rows = ctx.db.teamCards.listBoards(ctx.teamId, {
        includeArchived,
      })
      return {
        teamId: ctx.teamId,
        boards: rows.map((r) => toBoardSummary(r.board, r)),
        latestSeq: ctx.db.teamCards.getLatestSeq(ctx.teamId),
      }
    },

    getBoard(caller, boardId, opts) {
      const ctx = resolveContext(caller, 'read')
      const includeArchived = validateOptionalBooleanParam(opts?.includeArchived, 'includeArchived') ?? false
      const trimmed = typeof boardId === 'string' ? boardId.trim() : ''
      if (!trimmed) {
        throw new BotTeamCardError('invalid_input', 'boardId is required.')
      }
      return buildBoardDetail(ctx, trimmed, includeArchived)
    },

    listCards(caller, opts) {
      const ctx = resolveContext(caller, 'read')
      const boardIdOpt = validateOptionalStringParam(opts?.boardId, 'boardId')?.trim() || undefined
      const columnIdOpt = validateOptionalStringParam(opts?.columnId, 'columnId')?.trim() || undefined
      const assigneeOpt = validateOptionalStringParam(opts?.assigneeBotId, 'assigneeBotId')
      const labelIdOpt = validateOptionalStringParam(opts?.labelId, 'labelId')?.trim() || undefined
      const labelOpt = validateOptionalStringParam(opts?.label, 'label')?.trim() || undefined
      const queryOpt = validateOptionalStringParam(opts?.query, 'query')?.trim() || undefined
      const limitOpt = validateOptionalPositiveIntParam(opts?.limit, 'limit')
      const offsetOpt = validateOptionalNonNegativeIntParam(opts?.offset, 'offset')
      if (labelIdOpt && labelOpt) {
        throw new BotTeamCardError(
          'invalid_input',
          'Provide either labelId or label filter, not both.',
        )
      }
      let archived: 'active' | 'archived' | 'all' = 'active'
      if (opts?.archived !== undefined) {
        if (opts.archived !== 'active' && opts.archived !== 'archived' && opts.archived !== 'all') {
          throw new BotTeamCardError(
            'invalid_input',
            'archived filter must be "active", "archived", or "all".',
          )
        }
        archived = opts.archived
      }

      if (boardIdOpt) {
        const board = ctx.db.teamCards.getBoard(ctx.teamId, boardIdOpt)
        if (!board) {
          throw new BotTeamCardError('not_found', `Board "${boardIdOpt}" was not found.`)
        }
      }
      if (columnIdOpt) {
        const col = ctx.db.teamCards.getColumn(ctx.teamId, columnIdOpt)
        if (!col) {
          throw new BotTeamCardError('not_found', `Column "${columnIdOpt}" was not found.`)
        }
      }
      const assigneeBotId = resolveAssigneeFilterBotId(assigneeOpt, ctx.teamMembers)

      const page = ctx.db.teamCards.listCards(ctx.teamId, {
        boardId: boardIdOpt,
        columnId: columnIdOpt,
        assigneeBotId,
        labelId: labelIdOpt,
        label: labelOpt,
        archived,
        query: queryOpt,
        limit: limitOpt,
        offset: offsetOpt,
      })

      const viewerBotId = ctx.actor.actorKind === 'bot' ? ctx.actor.actorBotId : null
      const nowMs = now()
      return {
        teamId: ctx.teamId,
        cards: page.rows.map((r) =>
          toCardSummary(
            r.card,
            r.labels,
            r.assignees,
            r.watchers,
            r.commentCount,
            r.nextReminderAt,
            ctx.currentNameById,
            viewerBotId,
            nowMs,
          ),
        ),
        total: page.total,
        hasMore: page.hasMore,
        offset: page.offset,
        limit: page.limit,
      }
    },

    getCard(caller, cardId) {
      const ctx = resolveContext(caller, 'read')
      const trimmed = typeof cardId === 'string' ? cardId.trim() : ''
      if (!trimmed) {
        throw new BotTeamCardError('invalid_input', 'cardId is required.')
      }
      return buildCardDetail(ctx, trimmed)
    },

    getCardHistory(caller, cardId, opts) {
      const ctx = resolveContext(caller, 'read')
      const trimmed = typeof cardId === 'string' ? cardId.trim() : ''
      if (!trimmed) {
        throw new BotTeamCardError('invalid_input', 'cardId is required.')
      }
      const beforeSeq = validateOptionalPositiveIntParam(opts?.beforeSeq, 'beforeSeq')
      const limit = validateOptionalPositiveIntParam(opts?.limit, 'limit')
      const card = ctx.db.teamCards.getCard(ctx.teamId, trimmed)
      if (!card) {
        throw new BotTeamCardError('not_found', `Card "${trimmed}" was not found.`)
      }
      const cols = ctx.db.teamCards.listColumnsForBoard(ctx.teamId, card.boardId, {
        includeArchived: true,
      })
      const columnNameById = new Map<string, string>(cols.map((c) => [c.id, c.name]))
      const page = ctx.db.teamCards.listCardHistory(ctx.teamId, card.id, { beforeSeq, limit })

      const events: BotTeamCardHistoryItem[] = page.events.map((ev) => ({
        teamId: ev.teamId,
        seq: ev.seq,
        type: ev.type,
        actor: projectTeamCardActor(
          {
            actorKind: ev.actorKind,
            actorBotId: ev.actorBotId,
            actorNameAtEvent: ev.actorNameAtEvent,
          },
          ctx.currentNameById,
        ),
        boardId: ev.boardId,
        columnId: ev.columnId,
        cardId: ev.cardId,
        payload: ev.payload,
        summary: formatTeamCardEventSummary(ev, {
          columnNameById,
          currentNameById: ctx.currentNameById,
          timezone: activeTimezone(),
        }),
        at: ev.at,
      }))

      return {
        teamId: ctx.teamId,
        cardId: card.id,
        events,
        hasMore: page.hasMore,
        nextBeforeSeq: page.nextBeforeSeq,
        totalEvents: page.totalEvents,
      }
    },

    createBoard(caller, input) {
      const ctx = resolveContext(caller, 'write', true)
      const nameCheck = validateSingleLineBoundedText(
        input?.name,
        'Board name',
        BOT_BOARD_NAME_MAX_CHARS,
      )
      if (!nameCheck.ok) throw new BotTeamCardError('invalid_input', nameCheck.error)
      const descCheck = validateMarkdownBoundedText(
        input?.description,
        'Board description',
        BOT_BOARD_DESCRIPTION_MAX_BYTES,
      )
      if (!descCheck.ok) throw new BotTeamCardError('invalid_input', descCheck.error)
      const colorCheck = validateOptionalColorToken(input?.color, 'Board color')
      if (!colorCheck.ok) throw new BotTeamCardError('invalid_input', colorCheck.error)

      const result = ctx.db.teamCards.createBoard({
        teamId: ctx.teamId,
        actor: ctx.actor,
        name: nameCheck.value,
        description: descCheck.value,
        color: colorCheck.value,
        at: now(),
      })
      emitLiveEvent(result.event)
      return buildBoardDetail(ctx, result.data.board.id, false)
    },

    updateBoard(caller, boardId, input) {
      const ctx = resolveContext(caller, 'write', true)
      const trimmedId = typeof boardId === 'string' ? boardId.trim() : ''
      if (!trimmedId) throw new BotTeamCardError('invalid_input', 'boardId is required.')

      let name: string | undefined
      if (input?.name !== undefined) {
        const check = validateSingleLineBoundedText(
          input.name,
          'Board name',
          BOT_BOARD_NAME_MAX_CHARS,
        )
        if (!check.ok) throw new BotTeamCardError('invalid_input', check.error)
        name = check.value
      }
      let description: string | undefined
      if (input?.description !== undefined) {
        const check = validateMarkdownBoundedText(
          input.description,
          'Board description',
          BOT_BOARD_DESCRIPTION_MAX_BYTES,
        )
        if (!check.ok) throw new BotTeamCardError('invalid_input', check.error)
        description = check.value
      }
      let color: BotCardColorToken | null | undefined
      if (input?.color !== undefined) {
        const check = validateOptionalColorToken(input.color, 'Board color')
        if (!check.ok) throw new BotTeamCardError('invalid_input', check.error)
        color = check.value
      }
      const expectedVersion = validateExpectedVersionParam(input?.expectedVersion)

      const result = ctx.db.teamCards.updateBoard({
        teamId: ctx.teamId,
        boardId: trimmedId,
        actor: ctx.actor,
        name,
        description,
        color,
        expectedVersion,
        at: now(),
      })
      if (!('unchanged' in result)) {
        emitLiveEvent(result.event)
        options.onScheduleChanged?.()
      }
      const refreshed = ctx.db.teamCards.getBoardWithCounts(ctx.teamId, trimmedId)
      if (!refreshed) {
        throw new BotTeamCardError('not_found', `Board "${trimmedId}" was not found.`)
      }
      return toBoardSummary(refreshed.board, refreshed)
    },

    setBoardArchived(caller, boardId, input) {
      const ctx = resolveContext(caller, 'write', true)
      const trimmedId = typeof boardId === 'string' ? boardId.trim() : ''
      if (!trimmedId) throw new BotTeamCardError('invalid_input', 'boardId is required.')
      if (typeof input?.archived !== 'boolean') {
        throw new BotTeamCardError('invalid_input', 'archived must be a boolean.')
      }
      const expectedVersion = validateExpectedVersionParam(input?.expectedVersion)

      const result = ctx.db.teamCards.setBoardArchived({
        teamId: ctx.teamId,
        boardId: trimmedId,
        actor: ctx.actor,
        archived: input.archived,
        expectedVersion,
        at: now(),
      })
      if (!('unchanged' in result)) {
        emitLiveEvent(result.event)
        options.onScheduleChanged?.()
      }
      const refreshed = ctx.db.teamCards.getBoardWithCounts(ctx.teamId, trimmedId)
      if (!refreshed) {
        throw new BotTeamCardError('not_found', `Board "${trimmedId}" was not found.`)
      }
      return toBoardSummary(refreshed.board, refreshed)
    },

    createColumn(caller, boardId, input) {
      const ctx = resolveContext(caller, 'write', true)
      const trimmedBoardId = typeof boardId === 'string' ? boardId.trim() : ''
      if (!trimmedBoardId) throw new BotTeamCardError('invalid_input', 'boardId is required.')
      const nameCheck = validateSingleLineBoundedText(
        input?.name,
        'Column name',
        BOT_COLUMN_NAME_MAX_CHARS,
      )
      if (!nameCheck.ok) throw new BotTeamCardError('invalid_input', nameCheck.error)
      const colorCheck = validateOptionalColorToken(input?.color, 'Column color')
      if (!colorCheck.ok) throw new BotTeamCardError('invalid_input', colorCheck.error)
      const expectedVersion = validateExpectedVersionParam(input?.expectedVersion)

      const result = ctx.db.teamCards.createColumn({
        teamId: ctx.teamId,
        boardId: trimmedBoardId,
        actor: ctx.actor,
        name: nameCheck.value,
        color: colorCheck.value,
        anchor: {
          beforeId: input?.beforeId,
          afterId: input?.afterId,
          position: input?.position,
        },
        expectedVersion,
        at: now(),
      })
      emitLiveEvent(result.event)
      return {
        ...result.data.column,
        cardCount: 0,
        activeCardCount: 0,
        cards: [],
      }
    },

    updateColumn(caller, columnId, input) {
      const ctx = resolveContext(caller, 'write', true)
      const trimmedColId = typeof columnId === 'string' ? columnId.trim() : ''
      if (!trimmedColId) throw new BotTeamCardError('invalid_input', 'columnId is required.')

      let name: string | undefined
      if (input?.name !== undefined) {
        const check = validateSingleLineBoundedText(
          input.name,
          'Column name',
          BOT_COLUMN_NAME_MAX_CHARS,
        )
        if (!check.ok) throw new BotTeamCardError('invalid_input', check.error)
        name = check.value
      }
      let color: BotCardColorToken | null | undefined
      if (input?.color !== undefined) {
        const check = validateOptionalColorToken(input.color, 'Column color')
        if (!check.ok) throw new BotTeamCardError('invalid_input', check.error)
        color = check.value
      }
      const expectedVersion = validateExpectedVersionParam(input?.expectedVersion)

      const result = ctx.db.teamCards.updateColumn({
        teamId: ctx.teamId,
        columnId: trimmedColId,
        actor: ctx.actor,
        name,
        color,
        expectedVersion,
        at: now(),
      })
      if (!('unchanged' in result)) {
        emitLiveEvent(result.event)
      }
      const col = 'unchanged' in result ? result.column : result.data.column
      const detail = buildBoardDetail(ctx, col.boardId, true)
      const found =
        detail.columns.find((c) => c.id === col.id) ??
        detail.archivedColumns.find((c) => c.id === col.id)
      return (
        found ?? {
          ...col,
          cardCount: 0,
          activeCardCount: 0,
          cards: [],
        }
      )
    },

    moveColumn(caller, columnId, input) {
      const ctx = resolveContext(caller, 'write', true)
      const trimmedColId = typeof columnId === 'string' ? columnId.trim() : ''
      if (!trimmedColId) throw new BotTeamCardError('invalid_input', 'columnId is required.')
      const expectedVersion = validateExpectedVersionParam(input?.expectedVersion)
      const expectedColumnVersion = validateExpectedVersionParam(
        input?.expectedColumnVersion,
        'expectedColumnVersion',
      )

      const includeArchived = validateOptionalBooleanParam(input?.includeArchived, 'includeArchived') ?? false
      const result = ctx.db.teamCards.moveColumn({
        teamId: ctx.teamId,
        columnId: trimmedColId,
        actor: ctx.actor,
        anchor: {
          beforeId: input?.beforeId,
          afterId: input?.afterId,
          position: input?.position,
        },
        expectedVersion,
        expectedColumnVersion,
        at: now(),
      })
      emitLiveEvent(result.event)
      return buildBoardDetail(ctx, result.data.board.id, includeArchived)
    },

    setColumnArchived(caller, columnId, input) {
      const ctx = resolveContext(caller, 'write', true)
      const trimmedColId = typeof columnId === 'string' ? columnId.trim() : ''
      if (!trimmedColId) throw new BotTeamCardError('invalid_input', 'columnId is required.')
      if (typeof input?.archived !== 'boolean') {
        throw new BotTeamCardError('invalid_input', 'archived must be a boolean.')
      }
      const expectedVersion = validateExpectedVersionParam(input?.expectedVersion)

      const result = ctx.db.teamCards.setColumnArchived({
        teamId: ctx.teamId,
        columnId: trimmedColId,
        actor: ctx.actor,
        archived: input.archived,
        expectedVersion,
        at: now(),
      })
      if (!('unchanged' in result)) {
        emitLiveEvent(result.event)
      }
      const col = 'unchanged' in result ? result.column : result.data.column
      const detail = buildBoardDetail(ctx, col.boardId, true)
      const found =
        detail.columns.find((c) => c.id === col.id) ??
        detail.archivedColumns.find((c) => c.id === col.id)
      return (
        found ?? {
          ...col,
          cardCount: 0,
          activeCardCount: 0,
          cards: [],
        }
      )
    },

    createLabel(caller, boardId, input) {
      const ctx = resolveContext(caller, 'write', true)
      const trimmedBoardId = typeof boardId === 'string' ? boardId.trim() : ''
      if (!trimmedBoardId) throw new BotTeamCardError('invalid_input', 'boardId is required.')
      const nameCheck = validateSingleLineBoundedText(
        input?.name,
        'Label name',
        BOT_CARD_LABEL_MAX_CHARS,
      )
      if (!nameCheck.ok) throw new BotTeamCardError('invalid_input', nameCheck.error)

      let color: BotCardColorToken | undefined
      if (input?.color !== undefined) {
        const colorCheck = validateRequiredColorToken(input.color, 'Label color')
        if (!colorCheck.ok) throw new BotTeamCardError('invalid_input', colorCheck.error)
        color = colorCheck.value
      }

      const result = ctx.db.teamCards.createLabel({
        teamId: ctx.teamId,
        boardId: trimmedBoardId,
        actor: ctx.actor,
        name: nameCheck.value,
        color,
        at: now(),
      })
      emitLiveEvent(result.event)
      return result.data.label
    },

    updateLabel(caller, labelId, input) {
      const ctx = resolveContext(caller, 'write', true)
      const trimmedLabelId = typeof labelId === 'string' ? labelId.trim() : ''
      if (!trimmedLabelId) throw new BotTeamCardError('invalid_input', 'labelId is required.')

      let name: string | undefined
      if (input?.name !== undefined) {
        const check = validateSingleLineBoundedText(
          input.name,
          'Label name',
          BOT_CARD_LABEL_MAX_CHARS,
        )
        if (!check.ok) throw new BotTeamCardError('invalid_input', check.error)
        name = check.value
      }
      let color: BotCardColorToken | undefined
      if (input?.color !== undefined) {
        const check = validateRequiredColorToken(input.color, 'Label color')
        if (!check.ok) throw new BotTeamCardError('invalid_input', check.error)
        color = check.value
      }
      const expectedVersion = validateExpectedVersionParam(input?.expectedVersion)

      const result = ctx.db.teamCards.updateLabel({
        teamId: ctx.teamId,
        labelId: trimmedLabelId,
        actor: ctx.actor,
        name,
        color,
        expectedVersion,
        at: now(),
      })
      if (!('unchanged' in result)) {
        emitLiveEvent(result.event)
        return result.data.label
      }
      return result.label
    },

    deleteLabel(caller, labelId, input) {
      const ctx = resolveContext(caller, 'write', true)
      const trimmedLabelId = typeof labelId === 'string' ? labelId.trim() : ''
      if (!trimmedLabelId) throw new BotTeamCardError('invalid_input', 'labelId is required.')
      const expectedVersion = validateExpectedVersionParam(input?.expectedVersion)

      const result = ctx.db.teamCards.deleteLabel({
        teamId: ctx.teamId,
        labelId: trimmedLabelId,
        actor: ctx.actor,
        expectedVersion,
        notificationContext: buildNotificationContext(ctx),
        at: now(),
      })
      // Emit a single board-scoped invalidation at the highest committed seq
      // (avoiding N-event IPC/SSE storms when a widely-used label is deleted).
      options.onEvent?.({
        teamId: result.event.teamId,
        seq: result.lastEvent.seq,
        type: 'label.deleted',
        boardId: result.event.boardId,
        cardId: null,
        at: result.event.at,
      })
      dispatchPostCommitNotifications(result)
      return result.data
    },

    createCard(caller, input) {
      const ctx = resolveContext(caller, 'write', false)
      const boardId = typeof input?.boardId === 'string' ? input.boardId.trim() : ''
      const columnId = typeof input?.columnId === 'string' ? input.columnId.trim() : ''
      if (!boardId) throw new BotTeamCardError('invalid_input', 'boardId is required.')
      if (!columnId) throw new BotTeamCardError('invalid_input', 'columnId is required.')

      const titleCheck = validateSingleLineBoundedText(
        input?.title,
        'Card title',
        BOT_CARD_TITLE_MAX_CHARS,
      )
      if (!titleCheck.ok) throw new BotTeamCardError('invalid_input', titleCheck.error)
      const descCheck = validateMarkdownBoundedText(
        input?.description,
        'Card description',
        BOT_CARD_DESCRIPTION_MAX_BYTES,
      )
      if (!descCheck.ok) throw new BotTeamCardError('invalid_input', descCheck.error)

      if (input?.labelIds !== undefined && input?.labels !== undefined) {
        throw new BotTeamCardError(
          'invalid_input',
          'Provide either labelIds or labels, not both.',
        )
      }
      let labelIds: string[] | undefined
      if (input?.labelIds !== undefined) {
        const check = validateCardLabelIds(input.labelIds)
        if (!check.ok) throw new BotTeamCardError('invalid_input', check.error)
        labelIds = check.value
      }
      let labelNames: string[] | undefined
      if (input?.labels !== undefined) {
        const check = validateCardLabels(input.labels)
        if (!check.ok) throw new BotTeamCardError('invalid_input', check.error)
        labelNames = check.value
      }

      const assignees = resolveAssigneeListForCreate(input?.assigneeBotIds, ctx.teamMembers)
      const expectedVersion = validateExpectedVersionParam(input?.expectedVersion)
      const tz = activeTimezone()

      let dueAt: number | null = null
      if (input?.dueAt !== undefined && input.dueAt !== null) {
        const parsedDue = parseZonedDateTimeInput(input.dueAt, tz, 'dueAt')
        if (!parsedDue.ok) throw new BotTeamCardError('invalid_input', parsedDue.error)
        dueAt = parsedDue.epochMs
      }

      let dueComplete = false
      if (input?.dueComplete !== undefined) {
        if (typeof input.dueComplete !== 'boolean') {
          throw new BotTeamCardError('invalid_input', 'dueComplete must be a boolean.')
        }
        dueComplete = input.dueComplete
      }

      let recurrence: BotCardRecurrence | null = null
      if (input?.recurrence !== undefined) {
        const recCheck = validateCardRecurrence(input.recurrence)
        if (!recCheck.ok) throw new BotTeamCardError('invalid_input', recCheck.error)
        recurrence = recCheck.value
      }

      let reminders: number[] = []
      if (input?.reminders !== undefined) {
        const remCheck = validateCardReminders(input.reminders)
        if (!remCheck.ok) throw new BotTeamCardError('invalid_input', remCheck.error)
        reminders = remCheck.value
      }

      if (dueAt === null) {
        if (dueComplete) {
          throw new BotTeamCardError(
            'invalid_input',
            'dueComplete cannot be true without a non-null dueAt.',
          )
        }
        if (recurrence !== null) {
          throw new BotTeamCardError(
            'invalid_input',
            'recurrence requires a non-null dueAt.',
          )
        }
        if (reminders.length > 0) {
          throw new BotTeamCardError(
            'invalid_input',
            'reminders require a non-null dueAt.',
          )
        }
      } else if (dueComplete && recurrence !== null) {
        throw new BotTeamCardError(
          'invalid_input',
          'Cannot create a recurring card with dueComplete: true; create it incomplete and mark complete to advance.',
        )
      }

      const result = ctx.db.teamCards.createCard({
        teamId: ctx.teamId,
        boardId,
        columnId,
        actor: ctx.actor,
        title: titleCheck.value,
        description: descCheck.value,
        labelIds,
        labelNames,
        assignees,
        dueAt,
        dueComplete,
        recurrence,
        dueAnchorAt: dueAt,
        reminders,
        anchor: {
          beforeId: input?.beforeId,
          afterId: input?.afterId,
          position: input?.position,
        },
        expectedVersion,
        at: now(),
      })
      emitLiveEvent(result.event)
      if (dueAt !== null && reminders.length > 0) {
        options.onScheduleChanged?.()
      }
      return buildCardDetail(ctx, result.data.card.id)
    },

    updateCard(caller, cardId, input) {
      const ctx = resolveContext(caller, 'write', false)
      const trimmedId = typeof cardId === 'string' ? cardId.trim() : ''
      if (!trimmedId) throw new BotTeamCardError('invalid_input', 'cardId is required.')

      const existingCard = ctx.db.teamCards.getCard(ctx.teamId, trimmedId)
      if (!existingCard) {
        throw new BotTeamCardError('not_found', `Card "${trimmedId}" was not found.`)
      }

      let title: string | undefined
      if (input?.title !== undefined) {
        const check = validateSingleLineBoundedText(
          input.title,
          'Card title',
          BOT_CARD_TITLE_MAX_CHARS,
        )
        if (!check.ok) throw new BotTeamCardError('invalid_input', check.error)
        title = check.value
      }
      let description: string | undefined
      if (input?.description !== undefined) {
        const check = validateMarkdownBoundedText(
          input.description,
          'Card description',
          BOT_CARD_DESCRIPTION_MAX_BYTES,
        )
        if (!check.ok) throw new BotTeamCardError('invalid_input', check.error)
        description = check.value
      }

      if (input?.labelIds !== undefined && input?.labels !== undefined) {
        throw new BotTeamCardError(
          'invalid_input',
          'Provide either labelIds or labels, not both.',
        )
      }
      let labelIds: string[] | undefined
      if (input?.labelIds !== undefined) {
        const check = validateCardLabelIds(input.labelIds)
        if (!check.ok) throw new BotTeamCardError('invalid_input', check.error)
        labelIds = check.value
      }
      let labelNames: string[] | undefined
      if (input?.labels !== undefined) {
        const check = validateCardLabels(input.labels)
        if (!check.ok) throw new BotTeamCardError('invalid_input', check.error)
        labelNames = check.value
      }

      if (
        input?.assigneeBotIds !== undefined &&
        (input?.addAssigneeBotIds !== undefined || input?.removeAssigneeBotIds !== undefined)
      ) {
        throw new BotTeamCardError(
          'invalid_input',
          'Provide either assigneeBotIds (replace) or addAssigneeBotIds/removeAssigneeBotIds (delta), not both.',
        )
      }

      let nextAssignees: StoredCardAssigneeSnapshot[] | undefined
      if (
        input?.assigneeBotIds !== undefined ||
        input?.addAssigneeBotIds !== undefined ||
        input?.removeAssigneeBotIds !== undefined
      ) {
        const currentAssignees = ctx.db.teamCards.getCardAssignees(ctx.teamId, existingCard.id)
        const currentById = new Map<string, BotTeamCardAssigneeRecord>(
          currentAssignees.map((a) => [a.botId, a]),
        )

        if (input?.assigneeBotIds !== undefined) {
          if (!Array.isArray(input.assigneeBotIds)) {
            throw new BotTeamCardError(
              'invalid_input',
              'assigneeBotIds must be an array of team member IDs or @handles.',
            )
          }
          const resolved: StoredCardAssigneeSnapshot[] = []
          const seen = new Set<string>()
          for (const rawRef of input.assigneeBotIds) {
            const parsed = parseBotTargetInput(rawRef)
            if (!parsed.ok) {
              throw new BotTeamCardError('invalid_input', `Invalid assignee reference: ${parsed.reason}`)
            }
            // Allow keeping an already-assigned deleted member by its canonical botId.
            const existingDeletedOrLive = currentById.get(parsed.value.stripped)
            if (existingDeletedOrLive && !ctx.currentNameById.has(existingDeletedOrLive.botId)) {
              if (!seen.has(existingDeletedOrLive.botId)) {
                seen.add(existingDeletedOrLive.botId)
                resolved.push({
                  botId: existingDeletedOrLive.botId,
                  nameAtAssign: existingDeletedOrLive.nameAtAssign,
                })
              }
              continue
            }
            const member = resolveActiveTeamMemberRef(rawRef, ctx.teamMembers)
            if (seen.has(member.id)) continue
            seen.add(member.id)
            resolved.push({
              botId: member.id,
              nameAtAssign: member.name?.trim() || member.id,
            })
          }
          if (resolved.length > BOT_CARD_MAX_ASSIGNEES) {
            throw new BotTeamCardError(
              'invalid_input',
              `A card may have at most ${BOT_CARD_MAX_ASSIGNEES} assignees.`,
            )
          }
          nextAssignees = resolved
        } else {
          const map = new Map<string, StoredCardAssigneeSnapshot>(
            currentAssignees.map((a) => [a.botId, { botId: a.botId, nameAtAssign: a.nameAtAssign }]),
          )
          if (input?.removeAssigneeBotIds !== undefined) {
            if (!Array.isArray(input.removeAssigneeBotIds)) {
              throw new BotTeamCardError(
                'invalid_input',
                'removeAssigneeBotIds must be an array of bot IDs or @handles.',
              )
            }
            for (const rawRef of input.removeAssigneeBotIds) {
              const parsed = parseBotTargetInput(rawRef)
              if (!parsed.ok) {
                throw new BotTeamCardError(
                  'invalid_input',
                  `Invalid removeAssigneeBotIds entry: ${parsed.reason}`,
                )
              }
              if (map.has(parsed.value.stripped)) {
                map.delete(parsed.value.stripped)
                continue
              }
              const matched = matchBotCandidatesByRef(parsed.value, ctx.teamMembers, {
                allowDisplayName: true,
              })
              if (matched.status === 'matched') {
                map.delete(matched.bot.id)
              }
            }
          }
          if (input?.addAssigneeBotIds !== undefined) {
            if (!Array.isArray(input.addAssigneeBotIds)) {
              throw new BotTeamCardError(
                'invalid_input',
                'addAssigneeBotIds must be an array of team member IDs or @handles.',
              )
            }
            for (const rawRef of input.addAssigneeBotIds) {
              const member = resolveActiveTeamMemberRef(rawRef, ctx.teamMembers)
              if (!map.has(member.id)) {
                map.set(member.id, {
                  botId: member.id,
                  nameAtAssign: member.name?.trim() || member.id,
                })
              }
            }
          }
          if (map.size > BOT_CARD_MAX_ASSIGNEES) {
            throw new BotTeamCardError(
              'invalid_input',
              `A card may have at most ${BOT_CARD_MAX_ASSIGNEES} assignees.`,
            )
          }
          nextAssignees = [...map.values()]
        }
      }

      const expectedVersion = validateExpectedVersionParam(input?.expectedVersion)
      const tz = activeTimezone()
      const at = now()

      const hasSchedulingInput =
        input?.dueAt !== undefined ||
        input?.dueComplete !== undefined ||
        input?.recurrence !== undefined ||
        input?.reminders !== undefined

      let parsedDueAt: number | null | undefined = undefined
      if (input?.dueAt !== undefined) {
        if (input.dueAt === null) {
          parsedDueAt = null
        } else {
          const parsed = parseZonedDateTimeInput(input.dueAt, tz, 'dueAt')
          if (!parsed.ok) throw new BotTeamCardError('invalid_input', parsed.error)
          parsedDueAt = parsed.epochMs
        }
      }

      let parsedDueComplete: boolean | undefined = undefined
      if (input?.dueComplete !== undefined) {
        if (typeof input.dueComplete !== 'boolean') {
          throw new BotTeamCardError('invalid_input', 'dueComplete must be a boolean.')
        }
        parsedDueComplete = input.dueComplete
      }

      let parsedRecurrence: BotCardRecurrence | null | undefined = undefined
      if (input?.recurrence !== undefined) {
        const recCheck = validateCardRecurrence(input.recurrence)
        if (!recCheck.ok) throw new BotTeamCardError('invalid_input', recCheck.error)
        parsedRecurrence = recCheck.value
      }

      let parsedReminders: number[] | undefined = undefined
      if (input?.reminders !== undefined) {
        const remCheck = validateCardReminders(input.reminders)
        if (!remCheck.ok) throw new BotTeamCardError('invalid_input', remCheck.error)
        parsedReminders = remCheck.value
      }

      let nextDueAt: number | null | undefined = undefined
      let nextDueComplete: boolean | undefined = undefined
      let nextRecurrence: BotCardRecurrence | null | undefined = undefined
      let nextDueAnchorAt: number | null | undefined = undefined
      let nextReminders: number[] | undefined = undefined
      let recurrenceCompleted: CardRecurrenceCompletedInfo | undefined = undefined

      if (hasSchedulingInput) {
        if (parsedDueAt === null) {
          if (parsedDueComplete === true) {
            throw new BotTeamCardError(
              'invalid_input',
              'Cannot set dueComplete: true while clearing dueAt.',
            )
          }
          if (parsedRecurrence !== undefined && parsedRecurrence !== null) {
            throw new BotTeamCardError(
              'invalid_input',
              'Cannot set recurrence while clearing dueAt.',
            )
          }
          if (parsedReminders !== undefined && parsedReminders.length > 0) {
            throw new BotTeamCardError(
              'invalid_input',
              'Cannot set reminders while clearing dueAt.',
            )
          }
          nextDueAt = null
          nextDueComplete = false
          nextRecurrence = null
          nextDueAnchorAt = null
          nextReminders = []
        } else {
          const effDueAt = parsedDueAt !== undefined ? parsedDueAt : existingCard.dueAt
          const effRecurrence =
            parsedRecurrence !== undefined ? parsedRecurrence : existingCard.recurrence
          const effReminders =
            parsedReminders !== undefined ? parsedReminders : existingCard.reminders
          const effDueComplete =
            parsedDueComplete !== undefined ? parsedDueComplete : existingCard.dueComplete

          if (effDueAt === null) {
            if (effDueComplete) {
              throw new BotTeamCardError(
                'invalid_input',
                'dueComplete cannot be true without a non-null dueAt.',
              )
            }
            if (effRecurrence !== null) {
              throw new BotTeamCardError(
                'invalid_input',
                'recurrence requires a non-null dueAt.',
              )
            }
            if (effReminders.length > 0) {
              throw new BotTeamCardError(
                'invalid_input',
                'reminders require a non-null dueAt.',
              )
            }
            nextDueAt = null
            nextDueComplete = false
            nextRecurrence = null
            nextDueAnchorAt = null
            nextReminders = []
          } else {
            const dueManuallyChanged = parsedDueAt !== undefined && parsedDueAt !== existingCard.dueAt
            const recurrenceChanged =
              parsedRecurrence !== undefined &&
              !areCardRecurrencesEqual(existingCard.recurrence, effRecurrence)
            const effAnchorAt =
              dueManuallyChanged || recurrenceChanged
                ? effDueAt
                : (existingCard.dueAnchorAt ?? effDueAt)

            if (effRecurrence !== null && effDueComplete) {
              if (parsedDueComplete === true) {
                // Completion-driven recurrence advancement: atomically advance dueAt past
                // max(currentDueAt, completedAt), reset dueComplete: false, and keep wall-clock anchor!
                let advancedDueAt: number
                try {
                  advancedDueAt = computeNextRecurringDueAt({
                    currentDueAt: effDueAt,
                    anchorAt: effAnchorAt,
                    recurrence: effRecurrence,
                    timezone: tz,
                    completedAt: at,
                  })
                } catch (err) {
                  throw new BotTeamCardError(
                    'invalid_input',
                    err instanceof Error ? err.message : 'Failed to advance recurring due date.',
                  )
                }
                nextDueAt = advancedDueAt
                nextDueComplete = false
                nextRecurrence = effRecurrence
                nextDueAnchorAt = effAnchorAt
                nextReminders = effReminders
                recurrenceCompleted = {
                  completedDueAt: effDueAt,
                  nextDueAt: advancedDueAt,
                  recurrence: effRecurrence,
                }
              } else {
                throw new BotTeamCardError(
                  'invalid_input',
                  'Cannot add recurrence to an already-completed card; set dueComplete: false first.',
                )
              }
            } else {
              nextDueAt = effDueAt
              nextDueComplete = effDueComplete
              nextRecurrence = effRecurrence
              nextDueAnchorAt = effAnchorAt
              nextReminders = effReminders
            }
          }
        }
      }

      const result = ctx.db.teamCards.updateCard({
        teamId: ctx.teamId,
        cardId: trimmedId,
        actor: ctx.actor,
        title,
        description,
        labelIds,
        labelNames,
        nextAssignees,
        nextDueAt,
        nextDueComplete,
        nextRecurrence,
        nextDueAnchorAt,
        nextReminders,
        recurrenceCompleted,
        schedulingChanged: hasSchedulingInput,
        timezone: tz,
        expectedVersion,
        notificationContext: buildNotificationContext(ctx),
        at,
      })
      if (!('unchanged' in result)) {
        emitLiveEvent(result.event)
        dispatchPostCommitNotifications(result)
        if (hasSchedulingInput) {
          options.onScheduleChanged?.()
        }
      }
      return buildCardDetail(ctx, trimmedId)
    },

    moveCard(caller, cardId, input) {
      const ctx = resolveContext(caller, 'write', false)
      const trimmedId = typeof cardId === 'string' ? cardId.trim() : ''
      const targetColumnId = typeof input?.columnId === 'string' ? input.columnId.trim() : ''
      if (!trimmedId) throw new BotTeamCardError('invalid_input', 'cardId is required.')
      if (!targetColumnId) throw new BotTeamCardError('invalid_input', 'columnId is required.')
      const expectedVersion = validateExpectedVersionParam(input?.expectedVersion)
      const expectedColumnVersion = validateExpectedVersionParam(
        input?.expectedColumnVersion,
        'expectedColumnVersion',
      )

      const result = ctx.db.teamCards.moveCard({
        teamId: ctx.teamId,
        cardId: trimmedId,
        targetColumnId,
        actor: ctx.actor,
        anchor: {
          beforeId: input?.beforeId,
          afterId: input?.afterId,
          position: input?.position,
        },
        expectedVersion,
        expectedColumnVersion,
        notificationContext: buildNotificationContext(ctx),
        at: now(),
      })
      emitLiveEvent(result.event)
      dispatchPostCommitNotifications(result)
      return buildCardDetail(ctx, result.data.card.id)
    },

    setCardArchived(caller, cardId, input) {
      const ctx = resolveContext(caller, 'write', false)
      const trimmedId = typeof cardId === 'string' ? cardId.trim() : ''
      if (!trimmedId) throw new BotTeamCardError('invalid_input', 'cardId is required.')
      if (typeof input?.archived !== 'boolean') {
        throw new BotTeamCardError('invalid_input', 'archived must be a boolean.')
      }
      const expectedVersion = validateExpectedVersionParam(input?.expectedVersion)
      let targetColumnId: string | undefined
      if (input?.columnId !== undefined) {
        if (typeof input.columnId !== 'string' || !input.columnId.trim()) {
          throw new BotTeamCardError('invalid_input', 'columnId must be a non-empty string.')
        }
        targetColumnId = input.columnId.trim()
      }

      const result = ctx.db.teamCards.setCardArchived({
        teamId: ctx.teamId,
        cardId: trimmedId,
        actor: ctx.actor,
        archived: input.archived,
        targetColumnId,
        expectedVersion,
        notificationContext: buildNotificationContext(ctx),
        at: now(),
      })
      if (!('unchanged' in result)) {
        emitLiveEvent(result.event)
        dispatchPostCommitNotifications(result)
        options.onScheduleChanged?.()
      }
      return buildCardDetail(ctx, trimmedId)
    },

    addComment(caller, cardId, input) {
      const ctx = resolveContext(caller, 'write', false)
      const trimmedId = typeof cardId === 'string' ? cardId.trim() : ''
      if (!trimmedId) throw new BotTeamCardError('invalid_input', 'cardId is required.')
      const bodyCheck = validateMarkdownBoundedText(
        input?.body,
        'Comment body',
        BOT_CARD_COMMENT_MAX_BYTES,
        { required: true },
      )
      if (!bodyCheck.ok) throw new BotTeamCardError('invalid_input', bodyCheck.error)
      const expectedVersion = validateExpectedVersionParam(input?.expectedVersion)

      const mentionRes = resolveTeamCardCommentMentions({
        actorKind: ctx.actor.actorKind,
        senderBotId: ctx.actor.actorBotId,
        text: bodyCheck.value,
        teamMembers: ctx.teamMembers,
        allBots: ctx.allBots,
        maxFanout: DEFAULT_BOT_TEAM_MAX_FANOUT,
      })
      if (!mentionRes.ok) {
        throw new BotTeamCardError(
          mentionRes.code === 'fanout_cap' ? 'limit_exceeded' : 'invalid_input',
          mentionRes.reason,
        )
      }

      const result = ctx.db.teamCards.addComment({
        teamId: ctx.teamId,
        cardId: trimmedId,
        actor: ctx.actor,
        body: bodyCheck.value,
        mentions: mentionRes.mentions,
        mentionAll: mentionRes.mentionAll,
        expectedVersion,
        notificationContext: buildNotificationContext(ctx),
        at: now(),
      })
      emitLiveEvent(result.event)
      dispatchPostCommitNotifications(result)
      const detail = buildCardDetail(ctx, result.data.card.id)
      const comment = detail.comments.find((c) => c.id === result.data.comment.id) ?? {
        id: result.data.comment.id,
        teamId: result.data.comment.teamId,
        boardId: result.data.comment.boardId,
        cardId: result.data.comment.cardId,
        author: projectTeamCardActor(ctx.actor, ctx.currentNameById),
        body: result.data.comment.body,
        projectedBody:
          result.data.comment.mentions.length > 0
            ? projectTeamMessageText(
                result.data.comment.body,
                result.data.comment.mentions,
                ctx.currentNameById,
              )
            : result.data.comment.body,
        mentions: result.data.comment.mentions.map((m) =>
          projectTeamCardMention(m, ctx.currentNameById),
        ),
        mentionAll: result.data.comment.mentionAll,
        createdAt: result.data.comment.createdAt,
      }
      return { comment, card: detail }
    },

    watchCard(caller, cardId) {
      if (caller.kind !== 'bot') {
        throw new BotTeamCardError(
          'forbidden',
          'Only active team bots may watch cards.',
        )
      }
      const ctx = resolveContext(caller, 'write', false)
      const trimmedId = typeof cardId === 'string' ? cardId.trim() : ''
      if (!trimmedId) throw new BotTeamCardError('invalid_input', 'cardId is required.')

      const result = ctx.db.teamCards.watchCard({
        teamId: ctx.teamId,
        cardId: trimmedId,
        actor: ctx.actor,
        botId: ctx.actor.actorBotId!,
        nameAtWatch: ctx.actor.actorNameAtEvent,
        at: now(),
      })
      const changed = !('unchanged' in result)
      if (changed) {
        emitLiveEvent(result.event)
      }
      return { card: buildCardDetail(ctx, trimmedId), changed }
    },

    unwatchCard(caller, cardId) {
      if (caller.kind !== 'bot') {
        throw new BotTeamCardError(
          'forbidden',
          'Only active team bots may unwatch cards.',
        )
      }
      const ctx = resolveContext(caller, 'write', false)
      const trimmedId = typeof cardId === 'string' ? cardId.trim() : ''
      if (!trimmedId) throw new BotTeamCardError('invalid_input', 'cardId is required.')

      const result = ctx.db.teamCards.unwatchCard({
        teamId: ctx.teamId,
        cardId: trimmedId,
        actor: ctx.actor,
        botId: ctx.actor.actorBotId!,
        at: now(),
      })
      const changed = !('unchanged' in result)
      if (changed) {
        emitLiveEvent(result.event)
      }
      return { card: buildCardDetail(ctx, trimmedId), changed }
    },
  }
}
