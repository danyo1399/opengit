/**
 * Event-sourced SQLite persistence layer for Team Cards / Boards (`bots.sqlite` schema v38+).
 *
 * Every mutation executes inside an atomic `BEGIN IMMEDIATE` transaction that:
 * 1. Validates invariants and optimistic concurrency (`expectedVersion`),
 * 2. Allocates the next monotonic per-team `seq` (`COALESCE(MAX(seq), 0) + 1`),
 * 3. Appends an immutable row to `bot_team_card_events`, and
 * 4. Updates derived projection tables (`bot_team_boards`, `bot_team_board_columns`,
 *    `bot_team_cards`, `bot_team_card_assignees`, `bot_team_card_comments`) in
 *    strict lockstep with `replayTeamCardEvents`.
 */
import { randomBytes } from 'node:crypto'
import {
  BOT_BOARD_DEFAULT_COLUMN_NAMES,
  BOT_BOARD_MAX_COLUMNS,
  BOT_CARD_RANK_STEP,
  BOT_TEAM_MAX_BOARDS,
  BotTeamCardError,
  clampTeamCardsHistoryLimit,
  clampTeamCardsListLimit,
  computeRelativeRank,
  isValidBotCardColorToken,
  isValidBotTeamCardEventType,
  replayTeamCardEvents,
  type BotCardColorToken,
  type BotCardMoveAnchor,
  type BotTeamBoardColumnRecord,
  type BotTeamBoardRecord,
  type BotTeamCardActor,
  type BotTeamCardActorKind,
  type BotTeamCardAssigneeRecord,
  type BotTeamCardCommentRecord,
  type BotTeamCardEvent,
  type BotTeamCardEventType,
  type BotTeamCardPayloadMap,
  type BotTeamCardRecord,
  type InitialBoardColumnSpec,
  type ListTeamCardsOptions,
  type ReplayedTeamCardsState,
  type StoredCardAssigneeSnapshot,
} from '../shared/botCards'
import { withTransaction, type SqliteDatabase } from './db/sqlite'

function generateEntityId(prefix: 'brd' | 'col' | 'crd' | 'cmt'): string {
  return `${prefix}-${randomBytes(6).toString('hex')}`
}

function parseColorToken(raw: unknown): BotCardColorToken | null {
  return isValidBotCardColorToken(raw) ? raw : null
}

function parseLabelsJson(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((x): x is string => typeof x === 'string')
  } catch {
    return []
  }
}

export interface RawBoardWithCounts {
  board: BotTeamBoardRecord
  columnCount: number
  activeColumnCount: number
  cardCount: number
  activeCardCount: number
}

export interface RawCardListRow {
  card: BotTeamCardRecord
  assignees: BotTeamCardAssigneeRecord[]
  commentCount: number
}

export interface TeamCardMutationResult<T> {
  event: BotTeamCardEvent
  data: T
}

export interface BotTeamCardsDb {
  getLatestSeq(teamId: string): number
  listAllEvents(teamId: string): BotTeamCardEvent[]
  readProjectionSnapshot(teamId: string): ReplayedTeamCardsState
  rebuildProjectionsFromEvents(teamId: string): ReplayedTeamCardsState

  listBoards(teamId: string, options?: { includeArchived?: boolean }): RawBoardWithCounts[]
  getBoard(teamId: string, boardId: string): BotTeamBoardRecord | null
  getBoardWithCounts(teamId: string, boardId: string): RawBoardWithCounts | null
  listColumnsForBoard(teamId: string, boardId: string, options?: { includeArchived?: boolean }): BotTeamBoardColumnRecord[]
  getColumn(teamId: string, columnId: string): BotTeamBoardColumnRecord | null
  listCardsForBoard(teamId: string, boardId: string, options?: { includeArchived?: boolean }): RawCardListRow[]
  listCards(
    teamId: string,
    options?: ListTeamCardsOptions,
  ): { rows: RawCardListRow[]; total: number; offset: number; limit: number; hasMore: boolean }
  getCard(teamId: string, cardId: string): BotTeamCardRecord | null
  getCardAssignees(teamId: string, cardId: string): BotTeamCardAssigneeRecord[]
  listCardComments(teamId: string, cardId: string): BotTeamCardCommentRecord[]
  listCardHistory(
    teamId: string,
    cardId: string,
    options?: { beforeSeq?: number; limit?: number },
  ): { events: BotTeamCardEvent[]; hasMore: boolean; nextBeforeSeq: number | null; totalEvents: number }

  createBoard(input: {
    teamId: string
    actor: BotTeamCardActor
    name: string
    description: string
    color: BotCardColorToken | null
    at: number
  }): TeamCardMutationResult<{ board: BotTeamBoardRecord; columns: BotTeamBoardColumnRecord[] }>

  updateBoard(input: {
    teamId: string
    boardId: string
    actor: BotTeamCardActor
    name?: string
    description?: string
    color?: BotCardColorToken | null
    expectedVersion?: number
    at: number
  }): TeamCardMutationResult<{ board: BotTeamBoardRecord }> | { unchanged: true; board: BotTeamBoardRecord }

  setBoardArchived(input: {
    teamId: string
    boardId: string
    actor: BotTeamCardActor
    archived: boolean
    expectedVersion?: number
    at: number
  }): TeamCardMutationResult<{ board: BotTeamBoardRecord }> | { unchanged: true; board: BotTeamBoardRecord }

  createColumn(input: {
    teamId: string
    boardId: string
    actor: BotTeamCardActor
    name: string
    color: BotCardColorToken | null
    anchor?: BotCardMoveAnchor
    expectedVersion?: number
    at: number
  }): TeamCardMutationResult<{ column: BotTeamBoardColumnRecord; board: BotTeamBoardRecord }>

  updateColumn(input: {
    teamId: string
    columnId: string
    actor: BotTeamCardActor
    name?: string
    color?: BotCardColorToken | null
    expectedVersion?: number
    at: number
  }): TeamCardMutationResult<{ column: BotTeamBoardColumnRecord }> | { unchanged: true; column: BotTeamBoardColumnRecord }

  moveColumn(input: {
    teamId: string
    columnId: string
    actor: BotTeamCardActor
    anchor: BotCardMoveAnchor
    expectedVersion?: number
    expectedColumnVersion?: number
    at: number
  }): TeamCardMutationResult<{ column: BotTeamBoardColumnRecord; board: BotTeamBoardRecord }>

  setColumnArchived(input: {
    teamId: string
    columnId: string
    actor: BotTeamCardActor
    archived: boolean
    expectedVersion?: number
    at: number
  }): TeamCardMutationResult<{ column: BotTeamBoardColumnRecord; board: BotTeamBoardRecord }> | { unchanged: true; column: BotTeamBoardColumnRecord; board: BotTeamBoardRecord }

  createCard(input: {
    teamId: string
    boardId: string
    columnId: string
    actor: BotTeamCardActor
    title: string
    description: string
    labels: string[]
    assignees: StoredCardAssigneeSnapshot[]
    anchor?: BotCardMoveAnchor
    expectedVersion?: number
    at: number
  }): TeamCardMutationResult<{ card: BotTeamCardRecord; assignees: BotTeamCardAssigneeRecord[] }>

  updateCard(input: {
    teamId: string
    cardId: string
    actor: BotTeamCardActor
    title?: string
    description?: string
    labels?: string[]
    nextAssignees?: StoredCardAssigneeSnapshot[]
    expectedVersion?: number
    at: number
  }): TeamCardMutationResult<{ card: BotTeamCardRecord; assignees: BotTeamCardAssigneeRecord[] }> | { unchanged: true; card: BotTeamCardRecord; assignees: BotTeamCardAssigneeRecord[] }

  moveCard(input: {
    teamId: string
    cardId: string
    targetColumnId: string
    actor: BotTeamCardActor
    anchor?: BotCardMoveAnchor
    expectedVersion?: number
    expectedColumnVersion?: number
    at: number
  }): TeamCardMutationResult<{ card: BotTeamCardRecord }>

  setCardArchived(input: {
    teamId: string
    cardId: string
    actor: BotTeamCardActor
    archived: boolean
    targetColumnId?: string
    expectedVersion?: number
    at: number
  }): TeamCardMutationResult<{ card: BotTeamCardRecord }> | { unchanged: true; card: BotTeamCardRecord }

  addComment(input: {
    teamId: string
    cardId: string
    actor: BotTeamCardActor
    body: string
    expectedVersion?: number
    at: number
  }): TeamCardMutationResult<{ comment: BotTeamCardCommentRecord; card: BotTeamCardRecord }>
}

export function createBotTeamCardsDb(db: SqliteDatabase): BotTeamCardsDb {
  const stmtLatestSeq = db.prepare(
    'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM bot_team_card_events WHERE team_id = ?',
  )
  const stmtInsertEvent = db.prepare(`
    INSERT INTO bot_team_card_events (
      team_id, seq, type, actor_kind, actor_bot_id, actor_name_at_event,
      board_id, column_id, card_id, payload, at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtListAllEvents = db.prepare(
    'SELECT * FROM bot_team_card_events WHERE team_id = ? ORDER BY seq ASC',
  )

  const stmtInsertBoard = db.prepare(`
    INSERT INTO bot_team_boards (
      id, team_id, name, description, color, archived, version, created_at, updated_at, archived_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtGetBoard = db.prepare(
    'SELECT * FROM bot_team_boards WHERE team_id = ? AND id = ?',
  )
  const stmtCountActiveBoards = db.prepare(
    'SELECT COUNT(*) AS count FROM bot_team_boards WHERE team_id = ? AND archived = 0',
  )
  const stmtUpdateBoard = db.prepare(`
    UPDATE bot_team_boards
    SET name = ?, description = ?, color = ?, archived = ?, version = ?, updated_at = ?, archived_at = ?
    WHERE team_id = ? AND id = ?
  `)
  const stmtBumpBoardVersion = db.prepare(`
    UPDATE bot_team_boards SET version = version + 1, updated_at = ? WHERE team_id = ? AND id = ?
  `)
  const stmtTouchBoardUpdatedAt = db.prepare(`
    UPDATE bot_team_boards SET updated_at = ? WHERE team_id = ? AND id = ?
  `)

  const stmtInsertColumn = db.prepare(`
    INSERT INTO bot_team_board_columns (
      id, team_id, board_id, name, rank, color, archived, version, created_at, updated_at, archived_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtGetColumn = db.prepare(
    'SELECT * FROM bot_team_board_columns WHERE team_id = ? AND id = ?',
  )
  const stmtListBoardColumns = db.prepare(
    'SELECT * FROM bot_team_board_columns WHERE team_id = ? AND board_id = ? ORDER BY rank ASC, id ASC',
  )
  const stmtListActiveBoardColumns = db.prepare(
    'SELECT * FROM bot_team_board_columns WHERE team_id = ? AND board_id = ? AND archived = 0 ORDER BY rank ASC, id ASC',
  )
  const stmtUpdateColumn = db.prepare(`
    UPDATE bot_team_board_columns
    SET name = ?, rank = ?, color = ?, archived = ?, version = ?, updated_at = ?, archived_at = ?
    WHERE team_id = ? AND id = ?
  `)
  const stmtSetColumnRank = db.prepare(
    'UPDATE bot_team_board_columns SET rank = ? WHERE team_id = ? AND id = ?',
  )
  const stmtBumpColumnVersion = db.prepare(
    'UPDATE bot_team_board_columns SET version = version + 1, updated_at = ? WHERE team_id = ? AND id = ?',
  )

  const stmtInsertCard = db.prepare(`
    INSERT INTO bot_team_cards (
      id, team_id, board_id, column_id, rank, title, description, labels_json,
      archived, version, created_at, updated_at, archived_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtGetCard = db.prepare(
    'SELECT * FROM bot_team_cards WHERE team_id = ? AND id = ?',
  )
  const stmtListActiveColumnCards = db.prepare(
    'SELECT * FROM bot_team_cards WHERE team_id = ? AND column_id = ? AND archived = 0 ORDER BY rank ASC, id ASC',
  )
  const stmtCountActiveColumnCards = db.prepare(
    'SELECT COUNT(*) AS count FROM bot_team_cards WHERE team_id = ? AND column_id = ? AND archived = 0',
  )
  const stmtUpdateCard = db.prepare(`
    UPDATE bot_team_cards
    SET column_id = ?, rank = ?, title = ?, description = ?, labels_json = ?,
        archived = ?, version = ?, updated_at = ?, archived_at = ?
    WHERE team_id = ? AND id = ?
  `)
  const stmtSetCardRank = db.prepare(
    'UPDATE bot_team_cards SET rank = ? WHERE team_id = ? AND id = ?',
  )
  const stmtTouchCardUpdatedAt = db.prepare(
    'UPDATE bot_team_cards SET updated_at = ? WHERE team_id = ? AND id = ?',
  )

  const stmtInsertAssignee = db.prepare(`
    INSERT OR IGNORE INTO bot_team_card_assignees (team_id, card_id, bot_id, name_at_assign, assigned_at)
    VALUES (?, ?, ?, ?, ?)
  `)
  const stmtDeleteAssignee = db.prepare(
    'DELETE FROM bot_team_card_assignees WHERE team_id = ? AND card_id = ? AND bot_id = ?',
  )
  const stmtListCardAssignees = db.prepare(
    'SELECT * FROM bot_team_card_assignees WHERE team_id = ? AND card_id = ? ORDER BY assigned_at ASC, bot_id ASC',
  )

  const stmtInsertComment = db.prepare(`
    INSERT INTO bot_team_card_comments (
      id, team_id, board_id, card_id, author_kind, author_bot_id, author_name_at_event, body, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtListCardComments = db.prepare(
    'SELECT * FROM bot_team_card_comments WHERE team_id = ? AND card_id = ? ORDER BY created_at ASC, id ASC',
  )

  const stmtCountCardHistory = db.prepare(
    'SELECT COUNT(*) AS count FROM bot_team_card_events WHERE team_id = ? AND card_id = ?',
  )
  const stmtListCardHistoryLatest = db.prepare(
    'SELECT * FROM bot_team_card_events WHERE team_id = ? AND card_id = ? ORDER BY seq DESC LIMIT ?',
  )
  const stmtListCardHistoryBefore = db.prepare(
    'SELECT * FROM bot_team_card_events WHERE team_id = ? AND card_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
  )

  function rowToEvent(row: Record<string, unknown>): BotTeamCardEvent {
    const rawType = String(row.type ?? '')
    const type: BotTeamCardEventType = isValidBotTeamCardEventType(rawType) ? rawType : 'board.created'
    const actorKind: BotTeamCardActorKind = row.actor_kind === 'user' ? 'user' : 'bot'
    let payload: unknown = {}
    try {
      payload = JSON.parse(String(row.payload ?? '{}'))
    } catch {
      payload = {}
    }
    return {
      teamId: String(row.team_id),
      seq: Number(row.seq),
      type,
      actorKind,
      actorBotId: row.actor_bot_id != null ? String(row.actor_bot_id) : null,
      actorNameAtEvent: String(row.actor_name_at_event ?? ''),
      boardId: row.board_id != null ? String(row.board_id) : null,
      columnId: row.column_id != null ? String(row.column_id) : null,
      cardId: row.card_id != null ? String(row.card_id) : null,
      payload,
      at: Number(row.at),
    } as BotTeamCardEvent
  }

  function rowToBoard(row: Record<string, unknown>): BotTeamBoardRecord {
    return {
      id: String(row.id),
      teamId: String(row.team_id),
      name: String(row.name),
      description: String(row.description ?? ''),
      color: parseColorToken(row.color),
      archived: Number(row.archived ?? 0) !== 0,
      version: Number(row.version ?? 1),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      archivedAt: row.archived_at != null ? Number(row.archived_at) : null,
    }
  }

  function rowToColumn(row: Record<string, unknown>): BotTeamBoardColumnRecord {
    return {
      id: String(row.id),
      teamId: String(row.team_id),
      boardId: String(row.board_id),
      name: String(row.name),
      rank: Number(row.rank),
      color: parseColorToken(row.color),
      archived: Number(row.archived ?? 0) !== 0,
      version: Number(row.version ?? 1),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      archivedAt: row.archived_at != null ? Number(row.archived_at) : null,
    }
  }

  function rowToCard(row: Record<string, unknown>): BotTeamCardRecord {
    return {
      id: String(row.id),
      teamId: String(row.team_id),
      boardId: String(row.board_id),
      columnId: String(row.column_id),
      rank: Number(row.rank),
      title: String(row.title),
      description: String(row.description ?? ''),
      labels: parseLabelsJson(row.labels_json),
      archived: Number(row.archived ?? 0) !== 0,
      version: Number(row.version ?? 1),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      archivedAt: row.archived_at != null ? Number(row.archived_at) : null,
    }
  }

  function rowToAssignee(row: Record<string, unknown>): BotTeamCardAssigneeRecord {
    return {
      teamId: String(row.team_id),
      cardId: String(row.card_id),
      botId: String(row.bot_id),
      nameAtAssign: String(row.name_at_assign ?? ''),
      assignedAt: Number(row.assigned_at),
    }
  }

  function rowToComment(row: Record<string, unknown>): BotTeamCardCommentRecord {
    return {
      id: String(row.id),
      teamId: String(row.team_id),
      boardId: String(row.board_id),
      cardId: String(row.card_id),
      authorKind: row.author_kind === 'user' ? 'user' : 'bot',
      authorBotId: row.author_bot_id != null ? String(row.author_bot_id) : null,
      authorNameAtEvent: String(row.author_name_at_event ?? ''),
      body: String(row.body ?? ''),
      createdAt: Number(row.created_at),
    }
  }

  function appendEventInTx<T extends BotTeamCardEventType>(input: {
    teamId: string
    type: T
    actor: BotTeamCardActor
    boardId: string | null
    columnId: string | null
    cardId: string | null
    payload: BotTeamCardPayloadMap[T]
    at: number
  }): BotTeamCardEvent<T> {
    const seqRow = stmtLatestSeq.get(input.teamId)
    const nextSeq = Number(seqRow?.max_seq ?? 0) + 1
    stmtInsertEvent.run(
      input.teamId,
      nextSeq,
      input.type,
      input.actor.actorKind,
      input.actor.actorBotId,
      input.actor.actorNameAtEvent,
      input.boardId,
      input.columnId,
      input.cardId,
      JSON.stringify(input.payload),
      input.at,
    )
    return {
      teamId: input.teamId,
      seq: nextSeq,
      type: input.type,
      actorKind: input.actor.actorKind,
      actorBotId: input.actor.actorBotId,
      actorNameAtEvent: input.actor.actorNameAtEvent,
      boardId: input.boardId,
      columnId: input.columnId,
      cardId: input.cardId,
      payload: input.payload,
      at: input.at,
    } as BotTeamCardEvent<T>
  }

  function checkExpectedVersion(
    expectedVersion: number | undefined,
    entityType: 'board' | 'column' | 'card',
    entityId: string,
    currentVersion: number,
    currentState: Record<string, unknown>,
  ): void {
    if (expectedVersion === undefined) return
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      throw new BotTeamCardError('invalid_input', 'expectedVersion must be a positive integer.')
    }
    if (expectedVersion !== currentVersion) {
      throw new BotTeamCardError(
        'version_conflict',
        `Version conflict on ${entityType} "${entityId}": expected version ${expectedVersion}, but current version is ${currentVersion}. Re-read the latest state and retry.`,
        {
          entityType,
          entityId,
          expectedVersion,
          currentVersion,
          currentState,
        },
      )
    }
  }

  function attachCardMeta(teamId: string, cards: BotTeamCardRecord[]): RawCardListRow[] {
    if (cards.length === 0) return []
    const cardIds = cards.map((c) => c.id)
    const placeholders = cardIds.map(() => '?').join(', ')
    const assigneeRows = db
      .prepare(
        `SELECT * FROM bot_team_card_assignees WHERE team_id = ? AND card_id IN (${placeholders}) ORDER BY assigned_at ASC, bot_id ASC`,
      )
      .all(teamId, ...cardIds)
    const assigneesByCard = new Map<string, BotTeamCardAssigneeRecord[]>()
    for (const row of assigneeRows) {
      const rec = rowToAssignee(row)
      const list = assigneesByCard.get(rec.cardId)
      if (list) list.push(rec)
      else assigneesByCard.set(rec.cardId, [rec])
    }

    const commentCountRows = db
      .prepare(
        `SELECT card_id, COUNT(*) AS count FROM bot_team_card_comments WHERE team_id = ? AND card_id IN (${placeholders}) GROUP BY card_id`,
      )
      .all(teamId, ...cardIds)
    const commentCountByCard = new Map<string, number>()
    for (const row of commentCountRows) {
      commentCountByCard.set(String(row.card_id), Number(row.count ?? 0))
    }

    return cards.map((card) => ({
      card,
      assignees: assigneesByCard.get(card.id) ?? [],
      commentCount: commentCountByCard.get(card.id) ?? 0,
    }))
  }

  function getBoardCountsMap(teamId: string): Map<
    string,
    { columnCount: number; activeColumnCount: number; cardCount: number; activeCardCount: number }
  > {
    const map = new Map<
      string,
      { columnCount: number; activeColumnCount: number; cardCount: number; activeCardCount: number }
    >()
    const ensure = (boardId: string) => {
      let entry = map.get(boardId)
      if (!entry) {
        entry = { columnCount: 0, activeColumnCount: 0, cardCount: 0, activeCardCount: 0 }
        map.set(boardId, entry)
      }
      return entry
    }

    const colRows = db
      .prepare(
        'SELECT board_id, COUNT(*) AS total, SUM(CASE WHEN archived = 0 THEN 1 ELSE 0 END) AS active FROM bot_team_board_columns WHERE team_id = ? GROUP BY board_id',
      )
      .all(teamId)
    for (const r of colRows) {
      const entry = ensure(String(r.board_id))
      entry.columnCount = Number(r.total ?? 0)
      entry.activeColumnCount = Number(r.active ?? 0)
    }

    const cardRows = db
      .prepare(
        'SELECT board_id, COUNT(*) AS total, SUM(CASE WHEN archived = 0 THEN 1 ELSE 0 END) AS active FROM bot_team_cards WHERE team_id = ? GROUP BY board_id',
      )
      .all(teamId)
    for (const r of cardRows) {
      const entry = ensure(String(r.board_id))
      entry.cardCount = Number(r.total ?? 0)
      entry.activeCardCount = Number(r.active ?? 0)
    }
    return map
  }

  return {
    getLatestSeq(teamId) {
      const row = stmtLatestSeq.get(teamId)
      return Number(row?.max_seq ?? 0)
    },

    listAllEvents(teamId) {
      return stmtListAllEvents.all(teamId).map(rowToEvent)
    },

    readProjectionSnapshot(teamId) {
      const latestSeq = Number(stmtLatestSeq.get(teamId)?.max_seq ?? 0)
      const boardRows = db
        .prepare('SELECT * FROM bot_team_boards WHERE team_id = ?')
        .all(teamId)
      const colRows = db
        .prepare('SELECT * FROM bot_team_board_columns WHERE team_id = ?')
        .all(teamId)
      const cardRows = db
        .prepare('SELECT * FROM bot_team_cards WHERE team_id = ?')
        .all(teamId)
      const assigneeRows = db
        .prepare(
          'SELECT * FROM bot_team_card_assignees WHERE team_id = ? ORDER BY assigned_at ASC, bot_id ASC',
        )
        .all(teamId)
      const commentRows = db
        .prepare(
          'SELECT * FROM bot_team_card_comments WHERE team_id = ? ORDER BY created_at ASC, id ASC',
        )
        .all(teamId)

      const state: ReplayedTeamCardsState = {
        teamId: latestSeq > 0 ? teamId : null,
        latestSeq,
        boards: {},
        columns: {},
        cards: {},
        assignees: {},
        comments: {},
      }
      for (const r of boardRows) {
        const b = rowToBoard(r)
        state.boards[b.id] = b
      }
      for (const r of colRows) {
        const c = rowToColumn(r)
        state.columns[c.id] = c
      }
      for (const r of cardRows) {
        const card = rowToCard(r)
        state.cards[card.id] = card
        state.assignees[card.id] = []
        state.comments[card.id] = []
      }
      for (const r of assigneeRows) {
        const a = rowToAssignee(r)
        const list = state.assignees[a.cardId] ?? (state.assignees[a.cardId] = [])
        list.push(a)
      }
      for (const r of commentRows) {
        const c = rowToComment(r)
        const list = state.comments[c.cardId] ?? (state.comments[c.cardId] = [])
        list.push(c)
      }
      return state
    },

    rebuildProjectionsFromEvents(teamId) {
      return withTransaction(
        db,
        () => {
          const events = stmtListAllEvents.all(teamId).map(rowToEvent)
          const replayed = replayTeamCardEvents(events)

          db.prepare('DELETE FROM bot_team_card_comments WHERE team_id = ?').run(teamId)
          db.prepare('DELETE FROM bot_team_card_assignees WHERE team_id = ?').run(teamId)
          db.prepare('DELETE FROM bot_team_cards WHERE team_id = ?').run(teamId)
          db.prepare('DELETE FROM bot_team_board_columns WHERE team_id = ?').run(teamId)
          db.prepare('DELETE FROM bot_team_boards WHERE team_id = ?').run(teamId)

          for (const b of Object.values(replayed.boards)) {
            stmtInsertBoard.run(
              b.id,
              b.teamId,
              b.name,
              b.description,
              b.color,
              b.archived ? 1 : 0,
              b.version,
              b.createdAt,
              b.updatedAt,
              b.archivedAt,
            )
          }
          for (const col of Object.values(replayed.columns)) {
            stmtInsertColumn.run(
              col.id,
              col.teamId,
              col.boardId,
              col.name,
              col.rank,
              col.color,
              col.archived ? 1 : 0,
              col.version,
              col.createdAt,
              col.updatedAt,
              col.archivedAt,
            )
          }
          for (const card of Object.values(replayed.cards)) {
            stmtInsertCard.run(
              card.id,
              card.teamId,
              card.boardId,
              card.columnId,
              card.rank,
              card.title,
              card.description,
              JSON.stringify(card.labels),
              card.archived ? 1 : 0,
              card.version,
              card.createdAt,
              card.updatedAt,
              card.archivedAt,
            )
          }
          for (const list of Object.values(replayed.assignees)) {
            for (const a of list) {
              stmtInsertAssignee.run(a.teamId, a.cardId, a.botId, a.nameAtAssign, a.assignedAt)
            }
          }
          for (const list of Object.values(replayed.comments)) {
            for (const c of list) {
              stmtInsertComment.run(
                c.id,
                c.teamId,
                c.boardId,
                c.cardId,
                c.authorKind,
                c.authorBotId,
                c.authorNameAtEvent,
                c.body,
                c.createdAt,
              )
            }
          }
          return replayed
        },
        'IMMEDIATE',
      )
    },

    listBoards(teamId, options) {
      const includeArchived = Boolean(options?.includeArchived)
      const rows = includeArchived
        ? db
            .prepare(
              'SELECT * FROM bot_team_boards WHERE team_id = ? ORDER BY archived ASC, updated_at DESC, created_at ASC, id ASC',
            )
            .all(teamId)
        : db
            .prepare(
              'SELECT * FROM bot_team_boards WHERE team_id = ? AND archived = 0 ORDER BY updated_at DESC, created_at ASC, id ASC',
            )
            .all(teamId)
      const counts = getBoardCountsMap(teamId)
      return rows.map((row) => {
        const board = rowToBoard(row)
        const c = counts.get(board.id) ?? {
          columnCount: 0,
          activeColumnCount: 0,
          cardCount: 0,
          activeCardCount: 0,
        }
        return { board, ...c }
      })
    },

    getBoard(teamId, boardId) {
      const row = stmtGetBoard.get(teamId, boardId)
      return row ? rowToBoard(row) : null
    },

    getBoardWithCounts(teamId, boardId) {
      const row = stmtGetBoard.get(teamId, boardId)
      if (!row) return null
      const board = rowToBoard(row)
      const counts = getBoardCountsMap(teamId).get(board.id) ?? {
        columnCount: 0,
        activeColumnCount: 0,
        cardCount: 0,
        activeCardCount: 0,
      }
      return { board, ...counts }
    },

    listColumnsForBoard(teamId, boardId, options) {
      const rows = options?.includeArchived
        ? stmtListBoardColumns.all(teamId, boardId)
        : stmtListActiveBoardColumns.all(teamId, boardId)
      return rows.map(rowToColumn)
    },

    getColumn(teamId, columnId) {
      const row = stmtGetColumn.get(teamId, columnId)
      return row ? rowToColumn(row) : null
    },

    listCardsForBoard(teamId, boardId, options) {
      const rows = options?.includeArchived
        ? db
            .prepare(
              'SELECT * FROM bot_team_cards WHERE team_id = ? AND board_id = ? ORDER BY archived ASC, rank ASC, id ASC',
            )
            .all(teamId, boardId)
        : db
            .prepare(
              'SELECT * FROM bot_team_cards WHERE team_id = ? AND board_id = ? AND archived = 0 ORDER BY rank ASC, id ASC',
            )
            .all(teamId, boardId)
      return attachCardMeta(teamId, rows.map(rowToCard))
    },

    listCards(teamId, options) {
      const limit = clampTeamCardsListLimit(options?.limit)
      const offset =
        typeof options?.offset === 'number' && Number.isFinite(options.offset) && options.offset > 0
          ? Math.floor(options.offset)
          : 0
      const archivedMode = options?.archived ?? 'active'

      const clauses: string[] = ['c.team_id = ?']
      const params: unknown[] = [teamId]

      if (options?.boardId) {
        clauses.push('c.board_id = ?')
        params.push(options.boardId)
      }
      if (options?.columnId) {
        clauses.push('c.column_id = ?')
        params.push(options.columnId)
      }
      if (archivedMode === 'active') {
        clauses.push('c.archived = 0')
        clauses.push('b.archived = 0')
      } else if (archivedMode === 'archived') {
        clauses.push('c.archived = 1')
      }
      if (options?.assigneeBotId) {
        clauses.push(
          'EXISTS (SELECT 1 FROM bot_team_card_assignees a WHERE a.team_id = c.team_id AND a.card_id = c.id AND a.bot_id = ?)',
        )
        params.push(options.assigneeBotId)
      }
      if (options?.query && options.query.trim()) {
        const needle = `%${options.query.trim().toLowerCase()}%`
        clauses.push('(LOWER(c.title) LIKE ? OR LOWER(c.description) LIKE ? OR LOWER(c.labels_json) LIKE ?)')
        params.push(needle, needle, needle)
      }

      const whereSql = clauses.join(' AND ')
      const allMatchingRows = db
        .prepare(
          `SELECT c.* FROM bot_team_cards c
           JOIN bot_team_boards b ON b.id = c.board_id AND b.team_id = c.team_id
           WHERE ${whereSql}
           ORDER BY c.updated_at DESC, c.rank ASC, c.id ASC`,
        )
        .all(...params)
        .map(rowToCard)

      const labelFilter = options?.label?.trim().toLowerCase() || ''
      const filtered = labelFilter
        ? allMatchingRows.filter((card) =>
            card.labels.some((lbl) => lbl.toLowerCase() === labelFilter),
          )
        : allMatchingRows

      const total = filtered.length
      const pageCards = filtered.slice(offset, offset + limit)
      const rows = attachCardMeta(teamId, pageCards)
      return {
        rows,
        total,
        offset,
        limit,
        hasMore: offset + rows.length < total,
      }
    },

    getCard(teamId, cardId) {
      const row = stmtGetCard.get(teamId, cardId)
      return row ? rowToCard(row) : null
    },

    getCardAssignees(teamId, cardId) {
      return stmtListCardAssignees.all(teamId, cardId).map(rowToAssignee)
    },

    listCardComments(teamId, cardId) {
      return stmtListCardComments.all(teamId, cardId).map(rowToComment)
    },

    listCardHistory(teamId, cardId, options) {
      const limit = clampTeamCardsHistoryLimit(options?.limit)
      const totalEvents = Number(stmtCountCardHistory.get(teamId, cardId)?.count ?? 0)
      const fetchLimit = limit + 1
      const rawRows =
        typeof options?.beforeSeq === 'number' && Number.isFinite(options.beforeSeq)
          ? stmtListCardHistoryBefore.all(teamId, cardId, Math.floor(options.beforeSeq), fetchLimit)
          : stmtListCardHistoryLatest.all(teamId, cardId, fetchLimit)
      const hasMore = rawRows.length > limit
      const pageDesc = hasMore ? rawRows.slice(0, limit) : rawRows
      // Return chronological (ascending seq) within the page.
      const events = pageDesc.map(rowToEvent).reverse()
      const nextBeforeSeq = hasMore && events.length > 0 ? events[0].seq : null
      return { events, hasMore, nextBeforeSeq, totalEvents }
    },

    createBoard(input) {
      return withTransaction(
        db,
        () => {
          const activeCount = Number(stmtCountActiveBoards.get(input.teamId)?.count ?? 0)
          if (activeCount >= BOT_TEAM_MAX_BOARDS) {
            throw new BotTeamCardError(
              'limit_exceeded',
              `Team already has the maximum of ${BOT_TEAM_MAX_BOARDS} active boards. Archive an existing board before creating a new one.`,
            )
          }

          const boardId = generateEntityId('brd')
          const defaultCols: InitialBoardColumnSpec[] = BOT_BOARD_DEFAULT_COLUMN_NAMES.map(
            (colName, idx) => ({
              id: generateEntityId('col'),
              name: colName,
              rank: (idx + 1) * BOT_CARD_RANK_STEP,
              color: null,
            }),
          )

          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'board.created',
            actor: input.actor,
            boardId,
            columnId: null,
            cardId: null,
            payload: {
              name: input.name,
              description: input.description,
              color: input.color,
              columns: defaultCols,
            },
            at: input.at,
          })

          stmtInsertBoard.run(
            boardId,
            input.teamId,
            input.name,
            input.description,
            input.color,
            0,
            1,
            input.at,
            input.at,
            null,
          )

          const columns: BotTeamBoardColumnRecord[] = []
          for (const col of defaultCols) {
            stmtInsertColumn.run(
              col.id,
              input.teamId,
              boardId,
              col.name,
              col.rank,
              col.color,
              0,
              1,
              input.at,
              input.at,
              null,
            )
            columns.push({
              id: col.id,
              teamId: input.teamId,
              boardId,
              name: col.name,
              rank: col.rank,
              color: col.color,
              archived: false,
              version: 1,
              createdAt: input.at,
              updatedAt: input.at,
              archivedAt: null,
            })
          }

          const board: BotTeamBoardRecord = {
            id: boardId,
            teamId: input.teamId,
            name: input.name,
            description: input.description,
            color: input.color,
            archived: false,
            version: 1,
            createdAt: input.at,
            updatedAt: input.at,
            archivedAt: null,
          }
          return { event, data: { board, columns } }
        },
        'IMMEDIATE',
      )
    },

    updateBoard(input) {
      return withTransaction(
        db,
        () => {
          const row = stmtGetBoard.get(input.teamId, input.boardId)
          if (!row) {
            throw new BotTeamCardError('not_found', `Board "${input.boardId}" was not found.`)
          }
          const current = rowToBoard(row)
          checkExpectedVersion(input.expectedVersion, 'board', current.id, current.version, {
            id: current.id,
            name: current.name,
            description: current.description,
            color: current.color,
            archived: current.archived,
            version: current.version,
          })

          const changes: BotTeamCardPayloadMap['board.updated']['changes'] = {}
          const nextName = input.name !== undefined ? input.name : current.name
          const nextDescription =
            input.description !== undefined ? input.description : current.description
          const nextColor = input.color !== undefined ? input.color : current.color

          if (nextName !== current.name) changes.name = { old: current.name, new: nextName }
          if (nextDescription !== current.description) {
            changes.description = { old: current.description, new: nextDescription }
          }
          if (nextColor !== current.color) changes.color = { old: current.color, new: nextColor }

          if (Object.keys(changes).length === 0) {
            return { unchanged: true as const, board: current }
          }

          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'board.updated',
            actor: input.actor,
            boardId: current.id,
            columnId: null,
            cardId: null,
            payload: { changes },
            at: input.at,
          })

          const nextVersion = current.version + 1
          stmtUpdateBoard.run(
            nextName,
            nextDescription,
            nextColor,
            current.archived ? 1 : 0,
            nextVersion,
            input.at,
            current.archivedAt,
            input.teamId,
            current.id,
          )
          return {
            event,
            data: {
              board: {
                ...current,
                name: nextName,
                description: nextDescription,
                color: nextColor,
                version: nextVersion,
                updatedAt: input.at,
              },
            },
          }
        },
        'IMMEDIATE',
      )
    },

    setBoardArchived(input) {
      return withTransaction(
        db,
        () => {
          const row = stmtGetBoard.get(input.teamId, input.boardId)
          if (!row) {
            throw new BotTeamCardError('not_found', `Board "${input.boardId}" was not found.`)
          }
          const current = rowToBoard(row)
          checkExpectedVersion(input.expectedVersion, 'board', current.id, current.version, {
            id: current.id,
            name: current.name,
            archived: current.archived,
            version: current.version,
          })

          if (current.archived === input.archived) {
            return { unchanged: true as const, board: current }
          }

          if (!input.archived) {
            const activeCount = Number(stmtCountActiveBoards.get(input.teamId)?.count ?? 0)
            if (activeCount >= BOT_TEAM_MAX_BOARDS) {
              throw new BotTeamCardError(
                'limit_exceeded',
                `Team already has the maximum of ${BOT_TEAM_MAX_BOARDS} active boards. Archive another board before restoring "${current.name}".`,
              )
            }
          }

          const event = appendEventInTx({
            teamId: input.teamId,
            type: input.archived ? 'board.archived' : 'board.restored',
            actor: input.actor,
            boardId: current.id,
            columnId: null,
            cardId: null,
            payload: { name: current.name },
            at: input.at,
          })

          const nextVersion = current.version + 1
          const nextArchivedAt = input.archived ? input.at : null
          stmtUpdateBoard.run(
            current.name,
            current.description,
            current.color,
            input.archived ? 1 : 0,
            nextVersion,
            input.at,
            nextArchivedAt,
            input.teamId,
            current.id,
          )
          return {
            event,
            data: {
              board: {
                ...current,
                archived: input.archived,
                archivedAt: nextArchivedAt,
                version: nextVersion,
                updatedAt: input.at,
              },
            },
          }
        },
        'IMMEDIATE',
      )
    },

    createColumn(input) {
      return withTransaction(
        db,
        () => {
          const boardRow = stmtGetBoard.get(input.teamId, input.boardId)
          if (!boardRow) {
            throw new BotTeamCardError('not_found', `Board "${input.boardId}" was not found.`)
          }
          const board = rowToBoard(boardRow)
          checkExpectedVersion(input.expectedVersion, 'board', board.id, board.version, {
            id: board.id,
            name: board.name,
            archived: board.archived,
            version: board.version,
          })
          if (board.archived) {
            throw new BotTeamCardError(
              'board_archived',
              `Board "${board.name}" is archived. Restore the board before creating columns.`,
            )
          }

          const activeCols = stmtListActiveBoardColumns
            .all(input.teamId, board.id)
            .map(rowToColumn)
          if (activeCols.length >= BOT_BOARD_MAX_COLUMNS) {
            throw new BotTeamCardError(
              'limit_exceeded',
              `Board "${board.name}" already has the maximum of ${BOT_BOARD_MAX_COLUMNS} active columns.`,
            )
          }

          const placement = computeRelativeRank({
            siblings: activeCols.map((c) => ({ id: c.id, rank: c.rank })),
            anchor: input.anchor,
            defaultToEnd: true,
          })
          if (!placement.ok) {
            throw new BotTeamCardError(placement.code, placement.error)
          }

          const columnId = generateEntityId('col')
          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'column.created',
            actor: input.actor,
            boardId: board.id,
            columnId,
            cardId: null,
            payload: {
              name: input.name,
              color: input.color,
              rank: placement.rank,
              anchor: placement.resolvedAnchor,
              ...(placement.rebalancedRanks ? { rebalancedRanks: placement.rebalancedRanks } : {}),
            },
            at: input.at,
          })

          if (placement.rebalancedRanks) {
            for (const [id, rank] of Object.entries(placement.rebalancedRanks)) {
              stmtSetColumnRank.run(rank, input.teamId, id)
            }
          }

          stmtInsertColumn.run(
            columnId,
            input.teamId,
            board.id,
            input.name,
            placement.rank,
            input.color,
            0,
            1,
            input.at,
            input.at,
            null,
          )
          stmtBumpBoardVersion.run(input.at, input.teamId, board.id)

          const column: BotTeamBoardColumnRecord = {
            id: columnId,
            teamId: input.teamId,
            boardId: board.id,
            name: input.name,
            rank: placement.rank,
            color: input.color,
            archived: false,
            version: 1,
            createdAt: input.at,
            updatedAt: input.at,
            archivedAt: null,
          }
          return {
            event,
            data: {
              column,
              board: { ...board, version: board.version + 1, updatedAt: input.at },
            },
          }
        },
        'IMMEDIATE',
      )
    },

    updateColumn(input) {
      return withTransaction(
        db,
        () => {
          const colRow = stmtGetColumn.get(input.teamId, input.columnId)
          if (!colRow) {
            throw new BotTeamCardError('not_found', `Column "${input.columnId}" was not found.`)
          }
          const current = rowToColumn(colRow)
          checkExpectedVersion(input.expectedVersion, 'column', current.id, current.version, {
            id: current.id,
            boardId: current.boardId,
            name: current.name,
            color: current.color,
            archived: current.archived,
            version: current.version,
          })

          const changes: BotTeamCardPayloadMap['column.updated']['changes'] = {}
          const nextName = input.name !== undefined ? input.name : current.name
          const nextColor = input.color !== undefined ? input.color : current.color
          if (nextName !== current.name) changes.name = { old: current.name, new: nextName }
          if (nextColor !== current.color) changes.color = { old: current.color, new: nextColor }

          if (Object.keys(changes).length === 0) {
            return { unchanged: true as const, column: current }
          }

          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'column.updated',
            actor: input.actor,
            boardId: current.boardId,
            columnId: current.id,
            cardId: null,
            payload: { changes },
            at: input.at,
          })

          const nextVersion = current.version + 1
          stmtUpdateColumn.run(
            nextName,
            current.rank,
            nextColor,
            current.archived ? 1 : 0,
            nextVersion,
            input.at,
            current.archivedAt,
            input.teamId,
            current.id,
          )
          stmtTouchBoardUpdatedAt.run(input.at, input.teamId, current.boardId)
          return {
            event,
            data: {
              column: {
                ...current,
                name: nextName,
                color: nextColor,
                version: nextVersion,
                updatedAt: input.at,
              },
            },
          }
        },
        'IMMEDIATE',
      )
    },

    moveColumn(input) {
      return withTransaction(
        db,
        () => {
          const colRow = stmtGetColumn.get(input.teamId, input.columnId)
          if (!colRow) {
            throw new BotTeamCardError('not_found', `Column "${input.columnId}" was not found.`)
          }
          const current = rowToColumn(colRow)
          const boardRow = stmtGetBoard.get(input.teamId, current.boardId)
          if (!boardRow) {
            throw new BotTeamCardError('not_found', `Board "${current.boardId}" was not found.`)
          }
          const board = rowToBoard(boardRow)

          checkExpectedVersion(input.expectedVersion, 'board', board.id, board.version, {
            id: board.id,
            name: board.name,
            version: board.version,
          })
          checkExpectedVersion(input.expectedColumnVersion, 'column', current.id, current.version, {
            id: current.id,
            boardId: current.boardId,
            name: current.name,
            rank: current.rank,
            version: current.version,
          })

          if (board.archived) {
            throw new BotTeamCardError(
              'board_archived',
              `Board "${board.name}" is archived. Restore it before moving columns.`,
            )
          }
          if (current.archived) {
            throw new BotTeamCardError(
              'column_archived',
              `Column "${current.name}" is archived. Restore it before reordering.`,
            )
          }

          const activeCols = stmtListActiveBoardColumns
            .all(input.teamId, board.id)
            .map(rowToColumn)
          const placement = computeRelativeRank({
            siblings: activeCols.map((c) => ({ id: c.id, rank: c.rank })),
            movingId: current.id,
            anchor: input.anchor,
            defaultToEnd: false,
          })
          if (!placement.ok) {
            throw new BotTeamCardError(placement.code, placement.error)
          }

          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'column.moved',
            actor: input.actor,
            boardId: board.id,
            columnId: current.id,
            cardId: null,
            payload: {
              fromRank: current.rank,
              toRank: placement.rank,
              anchor: placement.resolvedAnchor,
              ...(placement.rebalancedRanks ? { rebalancedRanks: placement.rebalancedRanks } : {}),
            },
            at: input.at,
          })

          if (placement.rebalancedRanks) {
            for (const [id, rank] of Object.entries(placement.rebalancedRanks)) {
              stmtSetColumnRank.run(rank, input.teamId, id)
            }
          }

          const nextColVersion = current.version + 1
          stmtUpdateColumn.run(
            current.name,
            placement.rank,
            current.color,
            0,
            nextColVersion,
            input.at,
            null,
            input.teamId,
            current.id,
          )
          stmtBumpBoardVersion.run(input.at, input.teamId, board.id)

          return {
            event,
            data: {
              column: {
                ...current,
                rank: placement.rank,
                version: nextColVersion,
                updatedAt: input.at,
              },
              board: {
                ...board,
                version: board.version + 1,
                updatedAt: input.at,
              },
            },
          }
        },
        'IMMEDIATE',
      )
    },

    setColumnArchived(input) {
      return withTransaction(
        db,
        () => {
          const colRow = stmtGetColumn.get(input.teamId, input.columnId)
          if (!colRow) {
            throw new BotTeamCardError('not_found', `Column "${input.columnId}" was not found.`)
          }
          const current = rowToColumn(colRow)
          const boardRow = stmtGetBoard.get(input.teamId, current.boardId)
          if (!boardRow) {
            throw new BotTeamCardError('not_found', `Board "${current.boardId}" was not found.`)
          }
          const board = rowToBoard(boardRow)

          checkExpectedVersion(input.expectedVersion, 'column', current.id, current.version, {
            id: current.id,
            boardId: current.boardId,
            name: current.name,
            archived: current.archived,
            version: current.version,
          })

          if (current.archived === input.archived) {
            return { unchanged: true as const, column: current, board }
          }

          const activeCols = stmtListActiveBoardColumns
            .all(input.teamId, board.id)
            .map(rowToColumn)

          if (input.archived) {
            if (activeCols.length <= 1) {
              throw new BotTeamCardError(
                'last_active_column',
                `Cannot archive "${current.name}": a board must keep at least one active column.`,
              )
            }
            const activeCardsCount = Number(
              stmtCountActiveColumnCards.get(input.teamId, current.id)?.count ?? 0,
            )
            if (activeCardsCount > 0) {
              throw new BotTeamCardError(
                'column_not_empty',
                `Cannot archive column "${current.name}" while it still contains ${activeCardsCount} active card${activeCardsCount === 1 ? '' : 's'}. Move or archive those cards first.`,
              )
            }

            const event = appendEventInTx({
              teamId: input.teamId,
              type: 'column.archived',
              actor: input.actor,
              boardId: board.id,
              columnId: current.id,
              cardId: null,
              payload: { name: current.name },
              at: input.at,
            })

            const nextColVersion = current.version + 1
            stmtUpdateColumn.run(
              current.name,
              current.rank,
              current.color,
              1,
              nextColVersion,
              input.at,
              input.at,
              input.teamId,
              current.id,
            )
            stmtBumpBoardVersion.run(input.at, input.teamId, board.id)
            return {
              event,
              data: {
                column: {
                  ...current,
                  archived: true,
                  archivedAt: input.at,
                  version: nextColVersion,
                  updatedAt: input.at,
                },
                board: { ...board, version: board.version + 1, updatedAt: input.at },
              },
            }
          }

          // Restoring an archived column
          if (activeCols.length >= BOT_BOARD_MAX_COLUMNS) {
            throw new BotTeamCardError(
              'limit_exceeded',
              `Board "${board.name}" already has the maximum of ${BOT_BOARD_MAX_COLUMNS} active columns.`,
            )
          }

          const placement = computeRelativeRank({
            siblings: activeCols.map((c) => ({ id: c.id, rank: c.rank })),
            anchor: { position: 'end' },
            defaultToEnd: true,
          })
          if (!placement.ok) {
            throw new BotTeamCardError(placement.code, placement.error)
          }

          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'column.restored',
            actor: input.actor,
            boardId: board.id,
            columnId: current.id,
            cardId: null,
            payload: {
              name: current.name,
              rank: placement.rank,
              ...(placement.rebalancedRanks ? { rebalancedRanks: placement.rebalancedRanks } : {}),
            },
            at: input.at,
          })

          if (placement.rebalancedRanks) {
            for (const [id, rank] of Object.entries(placement.rebalancedRanks)) {
              stmtSetColumnRank.run(rank, input.teamId, id)
            }
          }

          const nextColVersion = current.version + 1
          stmtUpdateColumn.run(
            current.name,
            placement.rank,
            current.color,
            0,
            nextColVersion,
            input.at,
            null,
            input.teamId,
            current.id,
          )
          stmtBumpBoardVersion.run(input.at, input.teamId, board.id)
          return {
            event,
            data: {
              column: {
                ...current,
                archived: false,
                archivedAt: null,
                rank: placement.rank,
                version: nextColVersion,
                updatedAt: input.at,
              },
              board: { ...board, version: board.version + 1, updatedAt: input.at },
            },
          }
        },
        'IMMEDIATE',
      )
    },

    createCard(input) {
      return withTransaction(
        db,
        () => {
          const boardRow = stmtGetBoard.get(input.teamId, input.boardId)
          if (!boardRow) {
            throw new BotTeamCardError('not_found', `Board "${input.boardId}" was not found.`)
          }
          const board = rowToBoard(boardRow)
          if (board.archived) {
            throw new BotTeamCardError(
              'board_archived',
              `Board "${board.name}" is archived. Restore it before creating cards.`,
            )
          }

          const colRow = stmtGetColumn.get(input.teamId, input.columnId)
          if (!colRow) {
            throw new BotTeamCardError('not_found', `Column "${input.columnId}" was not found.`)
          }
          const col = rowToColumn(colRow)
          if (col.boardId !== board.id) {
            throw new BotTeamCardError(
              'invalid_input',
              `Column "${col.id}" does not belong to board "${board.id}".`,
            )
          }
          checkExpectedVersion(input.expectedVersion, 'column', col.id, col.version, {
            id: col.id,
            boardId: col.boardId,
            name: col.name,
            archived: col.archived,
            version: col.version,
          })
          if (col.archived) {
            throw new BotTeamCardError(
              'column_archived',
              `Column "${col.name}" is archived. Choose an active column or restore it first.`,
            )
          }

          const activeCards = stmtListActiveColumnCards
            .all(input.teamId, col.id)
            .map(rowToCard)
          const placement = computeRelativeRank({
            siblings: activeCards.map((c) => ({ id: c.id, rank: c.rank })),
            anchor: input.anchor,
            defaultToEnd: true,
          })
          if (!placement.ok) {
            throw new BotTeamCardError(placement.code, placement.error)
          }

          const cardId = generateEntityId('crd')
          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'card.created',
            actor: input.actor,
            boardId: board.id,
            columnId: col.id,
            cardId,
            payload: {
              title: input.title,
              description: input.description,
              labels: [...input.labels],
              assignees: input.assignees.map((a) => ({
                botId: a.botId,
                nameAtAssign: a.nameAtAssign,
              })),
              rank: placement.rank,
              anchor: placement.resolvedAnchor,
              ...(placement.rebalancedRanks ? { rebalancedRanks: placement.rebalancedRanks } : {}),
            },
            at: input.at,
          })

          if (placement.rebalancedRanks) {
            for (const [id, rank] of Object.entries(placement.rebalancedRanks)) {
              stmtSetCardRank.run(rank, input.teamId, id)
            }
          }

          stmtInsertCard.run(
            cardId,
            input.teamId,
            board.id,
            col.id,
            placement.rank,
            input.title,
            input.description,
            JSON.stringify(input.labels),
            0,
            1,
            input.at,
            input.at,
            null,
          )
          const assigneeRecords: BotTeamCardAssigneeRecord[] = []
          for (const a of input.assignees) {
            stmtInsertAssignee.run(input.teamId, cardId, a.botId, a.nameAtAssign, input.at)
            assigneeRecords.push({
              teamId: input.teamId,
              cardId,
              botId: a.botId,
              nameAtAssign: a.nameAtAssign,
              assignedAt: input.at,
            })
          }
          assigneeRecords.sort((a, b) => a.assignedAt - b.assignedAt || a.botId.localeCompare(b.botId))

          stmtBumpColumnVersion.run(input.at, input.teamId, col.id)
          stmtTouchBoardUpdatedAt.run(input.at, input.teamId, board.id)

          const card: BotTeamCardRecord = {
            id: cardId,
            teamId: input.teamId,
            boardId: board.id,
            columnId: col.id,
            rank: placement.rank,
            title: input.title,
            description: input.description,
            labels: [...input.labels],
            archived: false,
            version: 1,
            createdAt: input.at,
            updatedAt: input.at,
            archivedAt: null,
          }
          return { event, data: { card, assignees: assigneeRecords } }
        },
        'IMMEDIATE',
      )
    },

    updateCard(input) {
      return withTransaction(
        db,
        () => {
          const cardRow = stmtGetCard.get(input.teamId, input.cardId)
          if (!cardRow) {
            throw new BotTeamCardError('not_found', `Card "${input.cardId}" was not found.`)
          }
          const current = rowToCard(cardRow)
          const currentAssignees = stmtListCardAssignees
            .all(input.teamId, current.id)
            .map(rowToAssignee)

          checkExpectedVersion(input.expectedVersion, 'card', current.id, current.version, {
            id: current.id,
            boardId: current.boardId,
            columnId: current.columnId,
            title: current.title,
            labels: current.labels,
            assigneeBotIds: currentAssignees.map((a) => a.botId),
            archived: current.archived,
            version: current.version,
          })

          const changes: BotTeamCardPayloadMap['card.updated']['changes'] = {}
          const nextTitle = input.title !== undefined ? input.title : current.title
          const nextDescription =
            input.description !== undefined ? input.description : current.description
          const nextLabels = input.labels !== undefined ? input.labels : current.labels

          if (nextTitle !== current.title) changes.title = { old: current.title, new: nextTitle }
          if (nextDescription !== current.description) {
            changes.description = { old: current.description, new: nextDescription }
          }

          if (input.labels !== undefined) {
            const oldLower = new Set(current.labels.map((l) => l.toLowerCase()))
            const newLower = new Set(nextLabels.map((l) => l.toLowerCase()))
            const added = nextLabels.filter((l) => !oldLower.has(l.toLowerCase()))
            const removed = current.labels.filter((l) => !newLower.has(l.toLowerCase()))
            const exactSame =
              current.labels.length === nextLabels.length &&
              current.labels.every((l, idx) => l === nextLabels[idx])
            if (!exactSame) {
              changes.labels = {
                added,
                removed,
                old: [...current.labels],
                new: [...nextLabels],
              }
            }
          }

          let addedAssignees: StoredCardAssigneeSnapshot[] = []
          let removedAssignees: StoredCardAssigneeSnapshot[] = []
          if (input.nextAssignees !== undefined) {
            const currentById = new Map(currentAssignees.map((a) => [a.botId, a]))
            const nextById = new Map(input.nextAssignees.map((a) => [a.botId, a]))
            for (const [botId, snap] of nextById) {
              if (!currentById.has(botId)) {
                addedAssignees.push({ botId: snap.botId, nameAtAssign: snap.nameAtAssign })
              }
            }
            for (const [botId, existing] of currentById) {
              if (!nextById.has(botId)) {
                removedAssignees.push({
                  botId: existing.botId,
                  nameAtAssign: existing.nameAtAssign,
                })
              }
            }
            if (addedAssignees.length > 0 || removedAssignees.length > 0) {
              changes.assignees = { added: addedAssignees, removed: removedAssignees }
            }
          }

          if (Object.keys(changes).length === 0) {
            return { unchanged: true as const, card: current, assignees: currentAssignees }
          }

          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'card.updated',
            actor: input.actor,
            boardId: current.boardId,
            columnId: current.columnId,
            cardId: current.id,
            payload: { changes },
            at: input.at,
          })

          const nextVersion = current.version + 1
          stmtUpdateCard.run(
            current.columnId,
            current.rank,
            nextTitle,
            nextDescription,
            JSON.stringify(nextLabels),
            current.archived ? 1 : 0,
            nextVersion,
            input.at,
            current.archivedAt,
            input.teamId,
            current.id,
          )
          for (const rem of removedAssignees) {
            stmtDeleteAssignee.run(input.teamId, current.id, rem.botId)
          }
          for (const add of addedAssignees) {
            stmtInsertAssignee.run(input.teamId, current.id, add.botId, add.nameAtAssign, input.at)
          }
          stmtTouchBoardUpdatedAt.run(input.at, input.teamId, current.boardId)

          const finalAssignees = stmtListCardAssignees
            .all(input.teamId, current.id)
            .map(rowToAssignee)
          return {
            event,
            data: {
              card: {
                ...current,
                title: nextTitle,
                description: nextDescription,
                labels: [...nextLabels],
                version: nextVersion,
                updatedAt: input.at,
              },
              assignees: finalAssignees,
            },
          }
        },
        'IMMEDIATE',
      )
    },

    moveCard(input) {
      return withTransaction(
        db,
        () => {
          const cardRow = stmtGetCard.get(input.teamId, input.cardId)
          if (!cardRow) {
            throw new BotTeamCardError('not_found', `Card "${input.cardId}" was not found.`)
          }
          const current = rowToCard(cardRow)
          const boardRow = stmtGetBoard.get(input.teamId, current.boardId)
          if (!boardRow) {
            throw new BotTeamCardError('not_found', `Board "${current.boardId}" was not found.`)
          }
          const board = rowToBoard(boardRow)
          const targetColRow = stmtGetColumn.get(input.teamId, input.targetColumnId)
          if (!targetColRow) {
            throw new BotTeamCardError(
              'not_found',
              `Target column "${input.targetColumnId}" was not found.`,
            )
          }
          const targetCol = rowToColumn(targetColRow)
          if (targetCol.boardId !== current.boardId) {
            throw new BotTeamCardError(
              'invalid_input',
              `Target column "${targetCol.id}" belongs to a different board.`,
            )
          }

          checkExpectedVersion(input.expectedVersion, 'card', current.id, current.version, {
            id: current.id,
            boardId: current.boardId,
            columnId: current.columnId,
            rank: current.rank,
            archived: current.archived,
            version: current.version,
          })
          checkExpectedVersion(
            input.expectedColumnVersion,
            'column',
            targetCol.id,
            targetCol.version,
            {
              id: targetCol.id,
              boardId: targetCol.boardId,
              name: targetCol.name,
              archived: targetCol.archived,
              version: targetCol.version,
            },
          )

          if (board.archived) {
            throw new BotTeamCardError(
              'board_archived',
              `Board "${board.name}" is archived. Restore it before moving cards.`,
            )
          }
          if (current.archived) {
            throw new BotTeamCardError(
              'invalid_input',
              `Card "${current.title}" is archived. Restore it before moving.`,
            )
          }
          if (targetCol.archived) {
            throw new BotTeamCardError(
              'column_archived',
              `Target column "${targetCol.name}" is archived. Choose an active column or restore it first.`,
            )
          }

          const sameColumn = current.columnId === targetCol.id
          const activeCardsInTarget = stmtListActiveColumnCards
            .all(input.teamId, targetCol.id)
            .map(rowToCard)

          const placement = computeRelativeRank({
            siblings: activeCardsInTarget.map((c) => ({ id: c.id, rank: c.rank })),
            movingId: current.id,
            anchor: input.anchor,
            defaultToEnd: !sameColumn,
          })
          if (!placement.ok) {
            throw new BotTeamCardError(placement.code, placement.error)
          }

          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'card.moved',
            actor: input.actor,
            boardId: current.boardId,
            columnId: targetCol.id,
            cardId: current.id,
            payload: {
              fromColumnId: current.columnId,
              toColumnId: targetCol.id,
              fromRank: current.rank,
              toRank: placement.rank,
              anchor: placement.resolvedAnchor,
              ...(placement.rebalancedRanks ? { rebalancedRanks: placement.rebalancedRanks } : {}),
            },
            at: input.at,
          })

          if (placement.rebalancedRanks) {
            for (const [id, rank] of Object.entries(placement.rebalancedRanks)) {
              stmtSetCardRank.run(rank, input.teamId, id)
            }
          }

          const nextVersion = current.version + 1
          stmtUpdateCard.run(
            targetCol.id,
            placement.rank,
            current.title,
            current.description,
            JSON.stringify(current.labels),
            0,
            nextVersion,
            input.at,
            null,
            input.teamId,
            current.id,
          )
          stmtBumpColumnVersion.run(input.at, input.teamId, current.columnId)
          if (!sameColumn) {
            stmtBumpColumnVersion.run(input.at, input.teamId, targetCol.id)
          }
          stmtTouchBoardUpdatedAt.run(input.at, input.teamId, current.boardId)

          return {
            event,
            data: {
              card: {
                ...current,
                columnId: targetCol.id,
                rank: placement.rank,
                version: nextVersion,
                updatedAt: input.at,
              },
            },
          }
        },
        'IMMEDIATE',
      )
    },

    setCardArchived(input) {
      return withTransaction(
        db,
        () => {
          const cardRow = stmtGetCard.get(input.teamId, input.cardId)
          if (!cardRow) {
            throw new BotTeamCardError('not_found', `Card "${input.cardId}" was not found.`)
          }
          const current = rowToCard(cardRow)
          checkExpectedVersion(input.expectedVersion, 'card', current.id, current.version, {
            id: current.id,
            boardId: current.boardId,
            columnId: current.columnId,
            title: current.title,
            archived: current.archived,
            version: current.version,
          })

          if (current.archived === input.archived) {
            return { unchanged: true as const, card: current }
          }

          if (input.archived) {
            const event = appendEventInTx({
              teamId: input.teamId,
              type: 'card.archived',
              actor: input.actor,
              boardId: current.boardId,
              columnId: current.columnId,
              cardId: current.id,
              payload: { title: current.title, columnId: current.columnId },
              at: input.at,
            })

            const nextVersion = current.version + 1
            stmtUpdateCard.run(
              current.columnId,
              current.rank,
              current.title,
              current.description,
              JSON.stringify(current.labels),
              1,
              nextVersion,
              input.at,
              input.at,
              input.teamId,
              current.id,
            )
            stmtBumpColumnVersion.run(input.at, input.teamId, current.columnId)
            stmtTouchBoardUpdatedAt.run(input.at, input.teamId, current.boardId)
            return {
              event,
              data: {
                card: {
                  ...current,
                  archived: true,
                  archivedAt: input.at,
                  version: nextVersion,
                  updatedAt: input.at,
                },
              },
            }
          }

          // Restoring an archived card
          const requestedColId = input.targetColumnId?.trim() || current.columnId
          const targetColRow = stmtGetColumn.get(input.teamId, requestedColId)
          if (!targetColRow) {
            throw new BotTeamCardError(
              'not_found',
              `Target column "${requestedColId}" was not found.`,
            )
          }
          const targetCol = rowToColumn(targetColRow)
          if (targetCol.boardId !== current.boardId) {
            throw new BotTeamCardError(
              'invalid_input',
              `Target column "${targetCol.id}" belongs to a different board.`,
            )
          }
          if (targetCol.archived) {
            throw new BotTeamCardError(
              'column_archived',
              `Cannot restore card "${current.title}" because column "${targetCol.name}" is archived. Restore column "${targetCol.name}" first or specify an active columnId.`,
            )
          }

          const activeCardsInTarget = stmtListActiveColumnCards
            .all(input.teamId, targetCol.id)
            .map(rowToCard)
          const placement = computeRelativeRank({
            siblings: activeCardsInTarget.map((c) => ({ id: c.id, rank: c.rank })),
            movingId: current.id,
            anchor: { position: 'end' },
            defaultToEnd: true,
          })
          if (!placement.ok) {
            throw new BotTeamCardError(placement.code, placement.error)
          }

          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'card.restored',
            actor: input.actor,
            boardId: current.boardId,
            columnId: targetCol.id,
            cardId: current.id,
            payload: {
              title: current.title,
              fromColumnId: current.columnId,
              toColumnId: targetCol.id,
              rank: placement.rank,
              ...(placement.rebalancedRanks ? { rebalancedRanks: placement.rebalancedRanks } : {}),
            },
            at: input.at,
          })

          if (placement.rebalancedRanks) {
            for (const [id, rank] of Object.entries(placement.rebalancedRanks)) {
              stmtSetCardRank.run(rank, input.teamId, id)
            }
          }

          const nextVersion = current.version + 1
          stmtUpdateCard.run(
            targetCol.id,
            placement.rank,
            current.title,
            current.description,
            JSON.stringify(current.labels),
            0,
            nextVersion,
            input.at,
            null,
            input.teamId,
            current.id,
          )
          stmtBumpColumnVersion.run(input.at, input.teamId, targetCol.id)
          stmtTouchBoardUpdatedAt.run(input.at, input.teamId, current.boardId)
          return {
            event,
            data: {
              card: {
                ...current,
                columnId: targetCol.id,
                rank: placement.rank,
                archived: false,
                archivedAt: null,
                version: nextVersion,
                updatedAt: input.at,
              },
            },
          }
        },
        'IMMEDIATE',
      )
    },

    addComment(input) {
      return withTransaction(
        db,
        () => {
          const cardRow = stmtGetCard.get(input.teamId, input.cardId)
          if (!cardRow) {
            throw new BotTeamCardError('not_found', `Card "${input.cardId}" was not found.`)
          }
          const current = rowToCard(cardRow)
          checkExpectedVersion(input.expectedVersion, 'card', current.id, current.version, {
            id: current.id,
            boardId: current.boardId,
            columnId: current.columnId,
            title: current.title,
            archived: current.archived,
            version: current.version,
          })

          const commentId = generateEntityId('cmt')
          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'comment.added',
            actor: input.actor,
            boardId: current.boardId,
            columnId: current.columnId,
            cardId: current.id,
            payload: {
              commentId,
              body: input.body,
            },
            at: input.at,
          })

          stmtInsertComment.run(
            commentId,
            input.teamId,
            current.boardId,
            current.id,
            input.actor.actorKind,
            input.actor.actorBotId,
            input.actor.actorNameAtEvent,
            input.body,
            input.at,
          )
          stmtTouchCardUpdatedAt.run(input.at, input.teamId, current.id)
          stmtTouchBoardUpdatedAt.run(input.at, input.teamId, current.boardId)

          const comment: BotTeamCardCommentRecord = {
            id: commentId,
            teamId: input.teamId,
            boardId: current.boardId,
            cardId: current.id,
            authorKind: input.actor.actorKind,
            authorBotId: input.actor.actorBotId,
            authorNameAtEvent: input.actor.actorNameAtEvent,
            body: input.body,
            createdAt: input.at,
          }
          return {
            event,
            data: {
              comment,
              card: { ...current, updatedAt: input.at },
            },
          }
        },
        'IMMEDIATE',
      )
    },
  }
}
