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
import type { MessageChainMeta } from '../shared/agentChat'
import {
  BOT_BOARD_DEFAULT_COLUMN_NAMES,
  BOT_BOARD_MAX_COLUMNS,
  BOT_BOARD_MAX_LABELS,
  BOT_CARD_MAX_WATCHERS,
  BOT_CARD_RANK_STEP,
  BOT_TEAM_MAX_BOARDS,
  BotTeamCardError,
  areCardRecurrencesEqual,
  areCardRemindersEqual,
  boundTeamCardWakePreview,
  clampTeamCardsHistoryLimit,
  clampTeamCardsListLimit,
  compareBinaryString,
  computeRelativeRank,
  formatCardReminderOffsetLabel,
  formatTeamCardEventSummary,
  isValidBotCardColorToken,
  isValidBotTeamCardEventType,
  mergeCardNotificationReasons,
  pickDefaultBoardLabelColor,
  projectTeamCardActor,
  projectTeamCardAssignee,
  projectTeamCardMention,
  replayTeamCardEvents,
  resolveTeamCardWakeMeta,
  validateCardRecurrence,
  validateCardReminders,
  type BotCardColorToken,
  type BotCardMoveAnchor,
  type BotCardRecurrence,
  type BotTeamBoardColumnRecord,
  type BotTeamBoardLabelRecord,
  type BotTeamBoardRecord,
  type BotTeamCardActor,
  type BotTeamCardActorKind,
  type BotTeamCardAssigneeRecord,
  type BotTeamCardCommentRecord,
  type BotTeamCardEvent,
  type BotTeamCardEventType,
  type BotTeamCardLabelSnapshot,
  type BotTeamCardNotificationReason,
  type BotTeamCardNotificationRecord,
  type BotTeamCardNotificationStatus,
  type BotTeamCardPayloadMap,
  type BotTeamCardRecord,
  type BotTeamCardReminderOccurrenceRecord,
  type BotTeamCardWakeChangeDetail,
  type BotTeamCardWakeEventType,
  type BotTeamCardWakeItem,
  type BotTeamCardWatcherRecord,
  type CardRecurrenceCompletedInfo,
  type InitialBoardColumnSpec,
  type ListTeamCardsOptions,
  type ReplayedTeamCardsState,
  type StoredCardAssigneeSnapshot,
  type TeamCardOwnerReminderNotification,
} from '../shared/botCards'
import { formatLocalDateTimeWithZone, safeRoutineTimezone } from '../shared/routines'
import {
  projectTeamMessageText,
  type BotTeamMention,
} from '../shared/botMentions'
import {
  createChildQueuedLineage,
  parseBotQueuedLineage,
  type BotQueuedLineage,
  type BotTurnLineage,
} from '../shared/botMetrics'
import { withTransaction, type SqliteDatabase } from './db/sqlite'

function generateEntityId(prefix: 'brd' | 'col' | 'crd' | 'cmt' | 'lbl'): string {
  return `${prefix}-${randomBytes(6).toString('hex')}`
}

function parseColorToken(raw: unknown): BotCardColorToken | null {
  return isValidBotCardColorToken(raw) ? raw : null
}

function parseRequiredColorToken(raw: unknown): BotCardColorToken {
  return isValidBotCardColorToken(raw) ? raw : 'slate'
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
  labels: BotTeamCardLabelSnapshot[]
  assignees: BotTeamCardAssigneeRecord[]
  watchers: BotTeamCardWatcherRecord[]
  commentCount: number
  nextReminderAt: number | null
}

export interface BotTeamCardReminderDeliveryRecord {
  teamId: string
  cardId: string
  occurrenceDueAt: number
  offsetMinutes: number
  recipientKind: 'bot' | 'user'
  recipientId: string
  missed: boolean
  deliveredAt: number
}

export interface FireDueTeamCardRemindersResult {
  firedCount: number
  cancelledCount: number
  enqueuedRecipientBotIds: string[]
  ownerNotifications: TeamCardOwnerReminderNotification[]
}

export interface TeamCardNotificationGuardDecision {
  allowed: boolean
  nextChain?: MessageChainMeta | null
  code?: 'depth_cap' | 'cycle_detected' | 'self_message'
  reason?: string
}

export interface SuppressedTeamCardNotification {
  teamId: string
  boardId: string
  cardId: string
  eventSeq: number
  eventType: BotTeamCardEventType
  actorBotId: string
  recipientBotId: string
  code: 'depth_cap' | 'cycle_detected' | 'self_message'
  reason: string
}

export interface TeamCardNotificationTxContext {
  currentNameById: ReadonlyMap<string, string>
  activeLineage?: BotTurnLineage | null
  evaluateWatcherGuard?: (recipientBotId: string) => TeamCardNotificationGuardDecision
}

export interface TeamCardMutationResult<T> {
  event: BotTeamCardEvent
  data: T
  enqueuedRecipientBotIds?: string[]
  suppressedNotifications?: SuppressedTeamCardNotification[]
}

export interface DeleteLabelMutationResult {
  event: BotTeamCardEvent<'label.deleted'>
  /** Highest committed event in the transaction (last `card.updated` or `label.deleted` if 0 cards affected). */
  lastEvent: BotTeamCardEvent
  data: {
    deletedLabel: BotTeamBoardLabelRecord
    affectedCardIds: string[]
  }
  enqueuedRecipientBotIds?: string[]
  suppressedNotifications?: SuppressedTeamCardNotification[]
}

export interface BotTeamCardsDb {
  getLatestSeq(teamId: string): number
  listAllEvents(teamId: string): BotTeamCardEvent[]
  listEventsAfterSeq(teamId: string, afterSeq: number): BotTeamCardEvent[]
  readProjectionSnapshot(teamId: string): ReplayedTeamCardsState
  rebuildProjectionsFromEvents(teamId: string): ReplayedTeamCardsState

  listBoards(teamId: string, options?: { includeArchived?: boolean }): RawBoardWithCounts[]
  getBoard(teamId: string, boardId: string): BotTeamBoardRecord | null
  getBoardWithCounts(teamId: string, boardId: string): RawBoardWithCounts | null
  listColumnsForBoard(teamId: string, boardId: string, options?: { includeArchived?: boolean }): BotTeamBoardColumnRecord[]
  getColumn(teamId: string, columnId: string): BotTeamBoardColumnRecord | null
  listLabelsForBoard(teamId: string, boardId: string): BotTeamBoardLabelRecord[]
  getLabel(teamId: string, labelId: string): BotTeamBoardLabelRecord | null
  listCardsForBoard(teamId: string, boardId: string, options?: { includeArchived?: boolean }): RawCardListRow[]
  listCards(
    teamId: string,
    options?: ListTeamCardsOptions,
  ): { rows: RawCardListRow[]; total: number; offset: number; limit: number; hasMore: boolean }
  getCard(teamId: string, cardId: string): BotTeamCardRecord | null
  getCardNextReminderAt(teamId: string, cardId: string): number | null
  getCardLabels(teamId: string, cardId: string): BotTeamCardLabelSnapshot[]
  getCardAssignees(teamId: string, cardId: string): BotTeamCardAssigneeRecord[]
  getCardWatchers(teamId: string, cardId: string): BotTeamCardWatcherRecord[]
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

  createLabel(input: {
    teamId: string
    boardId: string
    actor: BotTeamCardActor
    name: string
    color?: BotCardColorToken
    at: number
  }): TeamCardMutationResult<{ label: BotTeamBoardLabelRecord }>

  updateLabel(input: {
    teamId: string
    labelId: string
    actor: BotTeamCardActor
    name?: string
    color?: BotCardColorToken
    expectedVersion?: number
    at: number
  }): TeamCardMutationResult<{ label: BotTeamBoardLabelRecord }> | { unchanged: true; label: BotTeamBoardLabelRecord }

  deleteLabel(input: {
    teamId: string
    labelId: string
    actor: BotTeamCardActor
    expectedVersion?: number
    notificationContext?: TeamCardNotificationTxContext
    at: number
  }): DeleteLabelMutationResult

  createCard(input: {
    teamId: string
    boardId: string
    columnId: string
    actor: BotTeamCardActor
    title: string
    description: string
    labelIds?: string[]
    labelNames?: string[]
    assignees: StoredCardAssigneeSnapshot[]
    dueAt?: number | null
    dueComplete?: boolean
    recurrence?: BotCardRecurrence | null
    dueAnchorAt?: number | null
    reminders?: number[]
    anchor?: BotCardMoveAnchor
    expectedVersion?: number
    at: number
  }): TeamCardMutationResult<{ card: BotTeamCardRecord; labels: BotTeamCardLabelSnapshot[]; assignees: BotTeamCardAssigneeRecord[] }>

  updateCard(input: {
    teamId: string
    cardId: string
    actor: BotTeamCardActor
    title?: string
    description?: string
    labelIds?: string[]
    labelNames?: string[]
    nextAssignees?: StoredCardAssigneeSnapshot[]
    nextDueAt?: number | null
    nextDueComplete?: boolean
    nextRecurrence?: BotCardRecurrence | null
    nextDueAnchorAt?: number | null
    nextReminders?: number[]
    recurrenceCompleted?: CardRecurrenceCompletedInfo
    schedulingChanged?: boolean
    timezone?: string
    expectedVersion?: number
    notificationContext?: TeamCardNotificationTxContext
    at: number
  }):
    | TeamCardMutationResult<{ card: BotTeamCardRecord; labels: BotTeamCardLabelSnapshot[]; assignees: BotTeamCardAssigneeRecord[] }>
    | { unchanged: true; card: BotTeamCardRecord; labels: BotTeamCardLabelSnapshot[]; assignees: BotTeamCardAssigneeRecord[] }

  moveCard(input: {
    teamId: string
    cardId: string
    targetColumnId: string
    actor: BotTeamCardActor
    anchor?: BotCardMoveAnchor
    expectedVersion?: number
    expectedColumnVersion?: number
    notificationContext?: TeamCardNotificationTxContext
    at: number
  }): TeamCardMutationResult<{ card: BotTeamCardRecord }>

  setCardArchived(input: {
    teamId: string
    cardId: string
    actor: BotTeamCardActor
    archived: boolean
    targetColumnId?: string
    expectedVersion?: number
    notificationContext?: TeamCardNotificationTxContext
    at: number
  }): TeamCardMutationResult<{ card: BotTeamCardRecord }> | { unchanged: true; card: BotTeamCardRecord }

  addComment(input: {
    teamId: string
    cardId: string
    actor: BotTeamCardActor
    body: string
    mentions?: BotTeamMention[]
    mentionAll?: boolean
    expectedVersion?: number
    notificationContext?: TeamCardNotificationTxContext
    at: number
  }): TeamCardMutationResult<{ comment: BotTeamCardCommentRecord; card: BotTeamCardRecord }>

  watchCard(input: {
    teamId: string
    cardId: string
    actor: BotTeamCardActor
    botId: string
    nameAtWatch: string
    at: number
  }):
    | TeamCardMutationResult<{ card: BotTeamCardRecord; watchers: BotTeamCardWatcherRecord[] }>
    | { unchanged: true; card: BotTeamCardRecord; watchers: BotTeamCardWatcherRecord[] }

  unwatchCard(input: {
    teamId: string
    cardId: string
    actor: BotTeamCardActor
    botId: string
    at: number
  }):
    | TeamCardMutationResult<{ card: BotTeamCardRecord; watchers: BotTeamCardWatcherRecord[] }>
    | { unchanged: true; card: BotTeamCardRecord; watchers: BotTeamCardWatcherRecord[] }

  listPendingNotificationRecipients(): string[]
  listPendingNotificationsForRecipient(recipientBotId: string, limit?: number): BotTeamCardNotificationRecord[]
  listNotificationsForTeam(
    teamId: string,
    options?: { recipientBotId?: string; status?: BotTeamCardNotificationStatus },
  ): BotTeamCardNotificationRecord[]
  markNotificationsDelivered(ids: readonly number[], inboxMessageId: string, deliveredAt: number): number
  markNotificationsDropped(ids: readonly number[], reason: string, droppedAt: number): number
  deletePendingNotificationsForRecipient(recipientBotId: string): number

  getNextPendingReminderFireAt(): number | null
  listCardReminders(teamId: string, cardId: string): BotTeamCardReminderOccurrenceRecord[]
  listCardReminderDeliveries(teamId: string, cardId: string): BotTeamCardReminderDeliveryRecord[]
  fireDueReminders(input: {
    nowMs: number
    timezone: string
    missedGraceMs: number
    startup?: boolean
    limit?: number
  }): FireDueTeamCardRemindersResult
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
  const stmtListEventsAfterSeq = db.prepare(
    'SELECT * FROM bot_team_card_events WHERE team_id = ? AND seq > ? ORDER BY seq ASC',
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

  const stmtInsertBoardLabel = db.prepare(`
    INSERT INTO bot_team_board_labels (
      id, team_id, board_id, name, color, version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtGetBoardLabel = db.prepare(
    'SELECT * FROM bot_team_board_labels WHERE team_id = ? AND id = ?',
  )
  const stmtListBoardLabels = db.prepare(
    'SELECT * FROM bot_team_board_labels WHERE team_id = ? AND board_id = ? ORDER BY created_at ASC, id ASC',
  )
  const stmtFindBoardLabelByLowerName = db.prepare(
    'SELECT * FROM bot_team_board_labels WHERE team_id = ? AND board_id = ? AND LOWER(name) = LOWER(?)',
  )
  const stmtFindOtherBoardLabelByLowerName = db.prepare(
    'SELECT * FROM bot_team_board_labels WHERE team_id = ? AND board_id = ? AND LOWER(name) = LOWER(?) AND id != ?',
  )
  const stmtUpdateBoardLabel = db.prepare(`
    UPDATE bot_team_board_labels
    SET name = ?, color = ?, version = ?, updated_at = ?
    WHERE team_id = ? AND id = ?
  `)
  const stmtDeleteBoardLabel = db.prepare(
    'DELETE FROM bot_team_board_labels WHERE team_id = ? AND id = ?',
  )

  const stmtInsertCard = db.prepare(`
    INSERT INTO bot_team_cards (
      id, team_id, board_id, column_id, rank, title, description,
      due_at, due_complete, recurrence_json, due_anchor_at, reminders_json,
      archived, version, created_at, updated_at, archived_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    SET column_id = ?, rank = ?, title = ?, description = ?,
        due_at = ?, due_complete = ?, recurrence_json = ?, due_anchor_at = ?, reminders_json = ?,
        archived = ?, version = ?, updated_at = ?, archived_at = ?
    WHERE team_id = ? AND id = ?
  `)
  const stmtBumpCardVersion = db.prepare(
    'UPDATE bot_team_cards SET version = version + 1, updated_at = ? WHERE team_id = ? AND id = ?',
  )
  const stmtSetCardRank = db.prepare(
    'UPDATE bot_team_cards SET rank = ? WHERE team_id = ? AND id = ?',
  )
  const stmtTouchCardUpdatedAt = db.prepare(
    'UPDATE bot_team_cards SET updated_at = ? WHERE team_id = ? AND id = ?',
  )

  const stmtInsertCardLabel = db.prepare(`
    INSERT OR IGNORE INTO bot_team_card_labels (team_id, board_id, card_id, label_id)
    VALUES (?, ?, ?, ?)
  `)
  const stmtDeleteCardLabel = db.prepare(
    'DELETE FROM bot_team_card_labels WHERE team_id = ? AND card_id = ? AND label_id = ?',
  )
  const stmtListCardLabelsResolved = db.prepare(`
    SELECT bl.id, bl.name, bl.color
    FROM bot_team_card_labels cl
    JOIN bot_team_board_labels bl ON bl.id = cl.label_id AND bl.team_id = cl.team_id
    WHERE cl.team_id = ? AND cl.card_id = ?
    ORDER BY bl.created_at ASC, bl.id ASC
  `)
  const stmtListCardsWithLabel = db.prepare(`
    SELECT c.*
    FROM bot_team_cards c
    JOIN bot_team_card_labels cl ON cl.card_id = c.id AND cl.team_id = c.team_id
    WHERE cl.team_id = ? AND cl.label_id = ?
    ORDER BY c.created_at ASC, c.id ASC
  `)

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

  const stmtInsertWatcher = db.prepare(`
    INSERT OR IGNORE INTO bot_team_card_watchers (team_id, card_id, bot_id, name_at_watch, watched_at)
    VALUES (?, ?, ?, ?, ?)
  `)
  const stmtDeleteWatcher = db.prepare(
    'DELETE FROM bot_team_card_watchers WHERE team_id = ? AND card_id = ? AND bot_id = ?',
  )
  const stmtGetWatcher = db.prepare(
    'SELECT * FROM bot_team_card_watchers WHERE team_id = ? AND card_id = ? AND bot_id = ?',
  )
  const stmtListCardWatchers = db.prepare(
    'SELECT * FROM bot_team_card_watchers WHERE team_id = ? AND card_id = ? ORDER BY watched_at ASC, bot_id ASC',
  )
  const stmtCountCardWatchers = db.prepare(
    'SELECT COUNT(*) AS count FROM bot_team_card_watchers WHERE team_id = ? AND card_id = ?',
  )

  const stmtGetNotificationByKey = db.prepare(
    'SELECT * FROM bot_team_card_notifications WHERE team_id = ? AND recipient_bot_id = ? AND source_key = ?',
  )
  const stmtInsertNotification = db.prepare(`
    INSERT INTO bot_team_card_notifications (
      team_id, board_id, card_id, recipient_bot_id, source_key, team_event_seq,
      event_type, reasons_json, payload_json, chain_json, lineage_json,
      status, status_reason, inbox_message_id, created_at, delivered_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL)
  `)
  const stmtUpdatePendingNotification = db.prepare(`
    UPDATE bot_team_card_notifications
    SET reasons_json = ?, payload_json = ?, chain_json = ?, lineage_json = ?
    WHERE id = ? AND status = 'pending'
  `)
  const stmtListPendingRecipients = db.prepare(`
    SELECT DISTINCT recipient_bot_id
    FROM bot_team_card_notifications
    WHERE status = 'pending'
    ORDER BY recipient_bot_id ASC
  `)
  const stmtListPendingForRecipient = db.prepare(`
    SELECT *
    FROM bot_team_card_notifications
    WHERE status = 'pending' AND recipient_bot_id = ?
    ORDER BY CASE WHEN team_event_seq IS NULL THEN 1 ELSE 0 END ASC,
             team_event_seq ASC,
             created_at ASC,
             id ASC
    LIMIT ?
  `)
  const stmtDeletePendingForRecipient = db.prepare(
    `DELETE FROM bot_team_card_notifications WHERE recipient_bot_id = ? AND status = 'pending'`,
  )

  const stmtListCardReminders = db.prepare(`
    SELECT * FROM bot_team_card_reminders
    WHERE team_id = ? AND card_id = ?
    ORDER BY occurrence_due_at ASC, offset_minutes DESC, id ASC
  `)
  const stmtGetCardNextPendingReminder = db.prepare(`
    SELECT MIN(fire_at) AS next_fire_at
    FROM bot_team_card_reminders
    WHERE team_id = ? AND card_id = ? AND status = 'pending'
  `)
  const stmtGetGlobalNextPendingReminder = db.prepare(`
    SELECT MIN(fire_at) AS next_fire_at
    FROM bot_team_card_reminders
    WHERE status = 'pending'
  `)
  const stmtGetReminderByOccurrence = db.prepare(`
    SELECT * FROM bot_team_card_reminders
    WHERE card_id = ? AND occurrence_due_at = ? AND offset_minutes = ?
  `)
  const stmtInsertReminder = db.prepare(`
    INSERT INTO bot_team_card_reminders (
      team_id, board_id, card_id, occurrence_due_at, offset_minutes,
      fire_at, status, missed, created_at, updated_at, fired_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, NULL)
  `)
  const stmtRearmReminder = db.prepare(`
    UPDATE bot_team_card_reminders
    SET fire_at = ?, status = 'pending', missed = 0, updated_at = ?, fired_at = NULL
    WHERE id = ? AND status = 'cancelled'
  `)
  const stmtCancelPendingRemindersForCard = db.prepare(`
    UPDATE bot_team_card_reminders
    SET status = 'cancelled', updated_at = ?
    WHERE card_id = ? AND status = 'pending'
  `)
  const stmtCancelPendingRemindersForBoard = db.prepare(`
    UPDATE bot_team_card_reminders
    SET status = 'cancelled', updated_at = ?
    WHERE team_id = ? AND board_id = ? AND status = 'pending'
  `)
  const stmtListPendingRemindersForCard = db.prepare(`
    SELECT * FROM bot_team_card_reminders
    WHERE card_id = ? AND status = 'pending'
  `)
  const stmtCancelReminderById = db.prepare(`
    UPDATE bot_team_card_reminders
    SET status = 'cancelled', updated_at = ?
    WHERE id = ? AND status = 'pending'
  `)
  const stmtMarkReminderFired = db.prepare(`
    UPDATE bot_team_card_reminders
    SET status = 'fired', missed = ?, fired_at = ?, updated_at = ?
    WHERE id = ? AND status = 'pending'
  `)
  const stmtListDuePendingReminders = db.prepare(`
    SELECT * FROM bot_team_card_reminders
    WHERE status = 'pending' AND fire_at <= ?
    ORDER BY fire_at ASC, id ASC
    LIMIT ?
  `)
  const stmtInsertReminderDelivery = db.prepare(`
    INSERT OR IGNORE INTO bot_team_card_reminder_deliveries (
      team_id, card_id, occurrence_due_at, offset_minutes,
      recipient_kind, recipient_id, missed, delivered_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtListCardReminderDeliveries = db.prepare(`
    SELECT * FROM bot_team_card_reminder_deliveries
    WHERE team_id = ? AND card_id = ?
    ORDER BY delivered_at ASC, occurrence_due_at ASC, offset_minutes ASC, recipient_kind ASC, recipient_id ASC
  `)
  const stmtListActiveCardsWithDueOnBoard = db.prepare(`
    SELECT * FROM bot_team_cards
    WHERE team_id = ? AND board_id = ? AND archived = 0 AND due_complete = 0 AND due_at IS NOT NULL
  `)
  const stmtListTeamBots = db.prepare(`
    SELECT id, name, parent_bot_id FROM bots WHERE id = ? OR parent_bot_id = ?
  `)

  const stmtInsertComment = db.prepare(`
    INSERT INTO bot_team_card_comments (
      id, team_id, board_id, card_id, author_kind, author_bot_id, author_name_at_event,
      body, mentions_json, mention_all, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

  function rowToBoardLabel(row: Record<string, unknown>): BotTeamBoardLabelRecord {
    return {
      id: String(row.id),
      teamId: String(row.team_id),
      boardId: String(row.board_id),
      name: String(row.name),
      color: parseRequiredColorToken(row.color),
      version: Number(row.version ?? 1),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  function rowToCardLabelSnapshot(row: Record<string, unknown>): BotTeamCardLabelSnapshot {
    return {
      id: String(row.id),
      name: String(row.name),
      color: parseRequiredColorToken(row.color),
    }
  }

  function parseStoredRecurrence(raw: unknown): BotCardRecurrence | null {
    if (typeof raw !== 'string' || !raw.trim()) return null
    try {
      const parsed = JSON.parse(raw) as unknown
      const checked = validateCardRecurrence(parsed)
      return checked.ok ? checked.value : null
    } catch {
      return null
    }
  }

  function parseStoredReminders(raw: unknown): number[] {
    if (typeof raw !== 'string' || !raw.trim()) return []
    try {
      const parsed = JSON.parse(raw) as unknown
      const checked = validateCardReminders(parsed)
      return checked.ok ? checked.value : []
    } catch {
      return []
    }
  }

  function rowToCard(row: Record<string, unknown>): BotTeamCardRecord {
    const dueAt = row.due_at != null && Number.isFinite(Number(row.due_at)) ? Number(row.due_at) : null
    const dueComplete = dueAt !== null && Number(row.due_complete ?? 0) !== 0
    const recurrence = dueAt !== null ? parseStoredRecurrence(row.recurrence_json) : null
    const dueAnchorAt =
      dueAt !== null
        ? row.due_anchor_at != null && Number.isFinite(Number(row.due_anchor_at))
          ? Number(row.due_anchor_at)
          : dueAt
        : null
    const reminders = dueAt !== null ? parseStoredReminders(row.reminders_json) : []
    return {
      id: String(row.id),
      teamId: String(row.team_id),
      boardId: String(row.board_id),
      columnId: String(row.column_id),
      rank: Number(row.rank),
      title: String(row.title),
      description: String(row.description ?? ''),
      dueAt,
      dueComplete,
      recurrence,
      dueAnchorAt,
      reminders,
      archived: Number(row.archived ?? 0) !== 0,
      version: Number(row.version ?? 1),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      archivedAt: row.archived_at != null ? Number(row.archived_at) : null,
    }
  }

  function rowToReminderOccurrence(row: Record<string, unknown>): BotTeamCardReminderOccurrenceRecord {
    const rawStatus = String(row.status ?? 'pending')
    const status: 'pending' | 'fired' | 'cancelled' =
      rawStatus === 'fired' || rawStatus === 'cancelled' ? rawStatus : 'pending'
    return {
      id: Number(row.id),
      teamId: String(row.team_id),
      boardId: String(row.board_id),
      cardId: String(row.card_id),
      occurrenceDueAt: Number(row.occurrence_due_at),
      offsetMinutes: Number(row.offset_minutes),
      fireAt: Number(row.fire_at),
      status,
      missed: Number(row.missed ?? 0) !== 0,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      firedAt: row.fired_at != null ? Number(row.fired_at) : null,
    }
  }

  function rowToReminderDelivery(row: Record<string, unknown>): BotTeamCardReminderDeliveryRecord {
    return {
      teamId: String(row.team_id),
      cardId: String(row.card_id),
      occurrenceDueAt: Number(row.occurrence_due_at),
      offsetMinutes: Number(row.offset_minutes),
      recipientKind: row.recipient_kind === 'user' ? 'user' : 'bot',
      recipientId: String(row.recipient_id),
      missed: Number(row.missed ?? 0) !== 0,
      deliveredAt: Number(row.delivered_at),
    }
  }

  /**
   * Reconcile `bot_team_card_reminders` rows for a single card inside an active transaction:
   * - Cancels all pending rows when the card/board is archived, complete, has no `dueAt`,
   *   or has no reminder offsets.
   * - Cancels pending rows whose `(occurrence_due_at, offset_minutes)` no longer matches
   *   the card's current due occurrence and offsets.
   * - Arms only strictly future offsets (`fireAt > at`) that have not already been `'fired'`,
   *   re-arming previously `'cancelled'` future rows on uncomplete/restore while never
   *   replaying elapsed reminders.
   */
  function syncCardRemindersInTx(
    card: BotTeamCardRecord,
    boardArchived: boolean,
    at: number,
  ): void {
    if (
      boardArchived ||
      card.archived ||
      card.dueComplete ||
      card.dueAt === null ||
      card.reminders.length === 0
    ) {
      stmtCancelPendingRemindersForCard.run(at, card.id)
      return
    }

    const offsetSet = new Set<number>(card.reminders)
    const existingPending = stmtListPendingRemindersForCard.all(card.id).map(rowToReminderOccurrence)
    for (const row of existingPending) {
      if (row.occurrenceDueAt !== card.dueAt || !offsetSet.has(row.offsetMinutes)) {
        stmtCancelReminderById.run(at, row.id)
      }
    }

    for (const offsetMinutes of card.reminders) {
      const fireAt = card.dueAt - offsetMinutes * 60_000
      if (fireAt <= at) continue
      const existingRow = stmtGetReminderByOccurrence.get(card.id, card.dueAt, offsetMinutes)
      if (!existingRow) {
        stmtInsertReminder.run(
          card.teamId,
          card.boardId,
          card.id,
          card.dueAt,
          offsetMinutes,
          fireAt,
          at,
          at,
        )
      } else {
        const existing = rowToReminderOccurrence(existingRow)
        if (existing.status === 'cancelled') {
          stmtRearmReminder.run(fireAt, at, existing.id)
        }
      }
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

  function rowToWatcher(row: Record<string, unknown>): BotTeamCardWatcherRecord {
    return {
      teamId: String(row.team_id),
      cardId: String(row.card_id),
      botId: String(row.bot_id),
      nameAtWatch: String(row.name_at_watch ?? ''),
      watchedAt: Number(row.watched_at),
    }
  }

  function parseWakeEventType(raw: unknown): BotTeamCardWakeEventType {
    if (raw === 'card.reminder') return 'card.reminder'
    return isValidBotTeamCardEventType(raw) ? raw : 'card.updated'
  }

  function rowToNotification(row: Record<string, unknown>): BotTeamCardNotificationRecord {
    let reasons: BotTeamCardNotificationReason[] = ['watch']
    try {
      const parsed = JSON.parse(String(row.reasons_json ?? '["watch"]'))
      if (Array.isArray(parsed)) {
        const merged = mergeCardNotificationReasons(parsed as BotTeamCardNotificationReason[])
        if (merged.length > 0) reasons = merged
      }
    } catch {
      reasons = ['watch']
    }

    const parsedEventType = parseWakeEventType(row.event_type)
    let payload: BotTeamCardWakeItem
    try {
      payload = JSON.parse(String(row.payload_json ?? '{}')) as BotTeamCardWakeItem
    } catch {
      payload = {
        sourceKey: String(row.source_key ?? ''),
        teamId: String(row.team_id),
        boardId: String(row.board_id),
        boardName: String(row.board_id),
        columnId: null,
        columnName: null,
        cardId: String(row.card_id),
        cardTitle: String(row.card_id),
        teamEventSeq: row.team_event_seq != null ? Number(row.team_event_seq) : null,
        eventType: parsedEventType,
        reasons,
        at: Number(row.created_at),
        actor: { kind: 'user', botId: null, displayName: 'You', mention: null, deleted: false },
        card: {
          cardId: String(row.card_id),
          title: String(row.card_id),
          boardId: String(row.board_id),
          boardName: String(row.board_id),
          columnId: '',
          columnName: '',
          labels: [],
          assignees: [],
          archived: false,
          version: 1,
        },
        change: { summary: 'Updated card' },
      }
    }

    let chain: MessageChainMeta | null = null
    if (typeof row.chain_json === 'string' && row.chain_json) {
      try {
        const parsed = JSON.parse(row.chain_json) as MessageChainMeta
        if (parsed && typeof parsed.chainId === 'string' && Array.isArray(parsed.path)) {
          chain = parsed
        }
      } catch {
        chain = null
      }
    }

    let lineage: BotQueuedLineage | null = null
    if (typeof row.lineage_json === 'string' && row.lineage_json) {
      try {
        lineage = parseBotQueuedLineage(JSON.parse(row.lineage_json)) ?? null
      } catch {
        lineage = null
      }
    }

    const rawStatus = String(row.status ?? 'pending')
    const status: BotTeamCardNotificationStatus =
      rawStatus === 'delivered' || rawStatus === 'dropped' ? rawStatus : 'pending'

    return {
      id: Number(row.id),
      teamId: String(row.team_id),
      boardId: String(row.board_id),
      cardId: String(row.card_id),
      recipientBotId: String(row.recipient_bot_id),
      sourceKey: String(row.source_key),
      teamEventSeq: row.team_event_seq != null ? Number(row.team_event_seq) : null,
      eventType: parsedEventType,
      reasons,
      payload: {
        ...payload,
        reasons,
        ...(chain ? { chain } : {}),
        ...(lineage ? { lineage } : {}),
      },
      chain,
      lineage,
      status,
      statusReason: row.status_reason != null ? String(row.status_reason) : null,
      inboxMessageId: row.inbox_message_id != null ? String(row.inbox_message_id) : null,
      createdAt: Number(row.created_at),
      deliveredAt: row.delivered_at != null ? Number(row.delivered_at) : null,
    }
  }

  function enqueueWatcherNotificationsInTx(input: {
    event: BotTeamCardEvent
    board: BotTeamBoardRecord
    card: BotTeamCardRecord
    columnName: string
    labels: readonly BotTeamCardLabelSnapshot[]
    assignees: readonly BotTeamCardAssigneeRecord[]
    change: BotTeamCardWakeChangeDetail
    mentionedBotIds?: readonly string[]
    notificationContext?: TeamCardNotificationTxContext
  }): { enqueuedRecipientBotIds: string[]; suppressedNotifications: SuppressedTeamCardNotification[] } {
    const watchers = stmtListCardWatchers
      .all(input.event.teamId, input.card.id)
      .map(rowToWatcher)
    const reasonsByRecipient = new Map<string, BotTeamCardNotificationReason[]>()

    const addReason = (botId: string, reason: BotTeamCardNotificationReason) => {
      const trimmed = botId.trim()
      if (!trimmed) return
      // Self-change suppression: never notify the acting bot for its own mutation.
      if (input.event.actorKind === 'bot' && input.event.actorBotId === trimmed) {
        return
      }
      const prev = reasonsByRecipient.get(trimmed)
      reasonsByRecipient.set(trimmed, mergeCardNotificationReasons(prev, [reason]))
    }

    for (const watcher of watchers) {
      addReason(watcher.botId, 'watch')
    }
    if (input.mentionedBotIds) {
      for (const mentionedBotId of input.mentionedBotIds) {
        addReason(mentionedBotId, 'mention')
      }
    }

    if (reasonsByRecipient.size === 0) {
      return { enqueuedRecipientBotIds: [], suppressedNotifications: [] }
    }

    const currentNameById = input.notificationContext?.currentNameById ?? new Map<string, string>()
    const projectedActor = projectTeamCardActor(
      {
        actorKind: input.event.actorKind,
        actorBotId: input.event.actorBotId,
        actorNameAtEvent: input.event.actorNameAtEvent,
      },
      currentNameById,
    )
    const projectedAssignees = input.assignees.map((a) => {
      const p = projectTeamCardAssignee(a.botId, a.nameAtAssign, currentNameById)
      return {
        botId: p.botId,
        displayName: p.displayName,
        mention: p.mention,
        deleted: p.deleted,
      }
    })

    const sourceKey = `evt:${input.event.seq}`
    const enqueuedRecipientBotIds: string[] = []
    const suppressedNotifications: SuppressedTeamCardNotification[] = []

    for (const [recipientBotId, reasons] of reasonsByRecipient.entries()) {
      let nextChain: MessageChainMeta | null = null
      if (
        input.event.actorKind === 'bot' &&
        input.event.actorBotId &&
        input.notificationContext?.evaluateWatcherGuard
      ) {
        const decision = input.notificationContext.evaluateWatcherGuard(recipientBotId)
        if (!decision.allowed) {
          suppressedNotifications.push({
            teamId: input.event.teamId,
            boardId: input.board.id,
            cardId: input.card.id,
            eventSeq: input.event.seq,
            eventType: input.event.type,
            actorBotId: input.event.actorBotId,
            recipientBotId,
            code: decision.code ?? 'cycle_detected',
            reason: decision.reason ?? 'Card notification suppressed by loop guard.',
          })
          continue
        }
        nextChain = decision.nextChain ?? null
      }

      const itemWakeMeta = resolveTeamCardWakeMeta([{ reasons }])
      const queuedLineage: BotQueuedLineage | null =
        input.event.actorKind === 'bot'
          ? createChildQueuedLineage({
              parent: input.notificationContext?.activeLineage,
              parentBotId: input.event.actorBotId,
              parentBotName: projectedActor.displayName,
              causeKind: itemWakeMeta.causeKind,
              causeRef: `card:${input.card.id}/evt:${input.event.seq}`,
              fallbackTriggerKind: itemWakeMeta.triggerKind,
              now: input.event.at,
            })
          : null

      const wakeItem: BotTeamCardWakeItem = {
        sourceKey,
        teamId: input.event.teamId,
        boardId: input.board.id,
        boardName: input.board.name,
        columnId: input.card.columnId,
        columnName: input.columnName,
        cardId: input.card.id,
        cardTitle: input.card.title,
        teamEventSeq: input.event.seq,
        eventType: input.event.type,
        reasons,
        at: input.event.at,
        actor: {
          kind: projectedActor.kind,
          botId: projectedActor.botId,
          displayName: projectedActor.displayName,
          mention: projectedActor.mention,
          deleted: projectedActor.deleted,
        },
        card: {
          cardId: input.card.id,
          title: input.card.title,
          boardId: input.board.id,
          boardName: input.board.name,
          columnId: input.card.columnId,
          columnName: input.columnName,
          labels: input.labels.map((l) => ({ ...l })),
          assignees: projectedAssignees,
          dueAt: input.card.dueAt,
          dueComplete: input.card.dueComplete,
          recurrence: input.card.recurrence,
          archived: input.card.archived,
          version: input.card.version,
        },
        change: input.change,
        ...(nextChain ? { chain: nextChain } : {}),
        ...(queuedLineage ? { lineage: queuedLineage } : {}),
      }

      const existingRow = stmtGetNotificationByKey.get(
        input.event.teamId,
        recipientBotId,
        sourceKey,
      ) as Record<string, unknown> | undefined
      if (existingRow) {
        if (String(existingRow.status ?? 'pending') === 'pending') {
          let existingReasons: BotTeamCardNotificationReason[] = []
          try {
            const parsed = JSON.parse(String(existingRow.reasons_json ?? '[]'))
            if (Array.isArray(parsed)) existingReasons = parsed as BotTeamCardNotificationReason[]
          } catch {
            existingReasons = []
          }
          const mergedReasons = mergeCardNotificationReasons(existingReasons, reasons)
          const mergedMeta = resolveTeamCardWakeMeta([{ reasons: mergedReasons }])
          const mergedLineage = queuedLineage
            ? { ...queuedLineage, causeKind: mergedMeta.causeKind }
            : (existingRow.lineage_json ?? null)
          const mergedPayload: BotTeamCardWakeItem = {
            ...wakeItem,
            reasons: mergedReasons,
            ...(queuedLineage ? { lineage: { ...queuedLineage, causeKind: mergedMeta.causeKind } } : {}),
          }
          stmtUpdatePendingNotification.run(
            JSON.stringify(mergedReasons),
            JSON.stringify(mergedPayload),
            nextChain ? JSON.stringify(nextChain) : (existingRow.chain_json ?? null),
            typeof mergedLineage === 'string'
              ? mergedLineage
              : mergedLineage
                ? JSON.stringify(mergedLineage)
                : null,
            Number(existingRow.id),
          )
          enqueuedRecipientBotIds.push(recipientBotId)
        }
      } else {
        stmtInsertNotification.run(
          input.event.teamId,
          input.board.id,
          input.card.id,
          recipientBotId,
          sourceKey,
          input.event.seq,
          input.event.type,
          JSON.stringify(reasons),
          JSON.stringify(wakeItem),
          nextChain ? JSON.stringify(nextChain) : null,
          queuedLineage ? JSON.stringify(queuedLineage) : null,
          input.event.at,
        )
        enqueuedRecipientBotIds.push(recipientBotId)
      }
    }

    return { enqueuedRecipientBotIds, suppressedNotifications }
  }

  function rowToComment(row: Record<string, unknown>): BotTeamCardCommentRecord {
    let mentions: BotTeamMention[] = []
    try {
      const parsed = JSON.parse(String(row.mentions_json ?? '[]'))
      if (Array.isArray(parsed)) {
        mentions = parsed
          .filter(
            (m): m is BotTeamMention =>
              Boolean(m && typeof m === 'object' && typeof (m as BotTeamMention).botId === 'string' && (m as BotTeamMention).botId.trim()),
          )
          .map((m) => ({
            botId: m.botId.trim(),
            nameAtSend:
              typeof m.nameAtSend === 'string' && m.nameAtSend.trim()
                ? m.nameAtSend
                : m.botId.trim(),
          }))
      }
    } catch {
      mentions = []
    }
    return {
      id: String(row.id),
      teamId: String(row.team_id),
      boardId: String(row.board_id),
      cardId: String(row.card_id),
      authorKind: row.author_kind === 'user' ? 'user' : 'bot',
      authorBotId: row.author_bot_id != null ? String(row.author_bot_id) : null,
      authorNameAtEvent: String(row.author_name_at_event ?? ''),
      body: String(row.body ?? ''),
      mentions,
      mentionAll: Number(row.mention_all ?? 0) !== 0,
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
    entityType: 'board' | 'column' | 'card' | 'label',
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

  function resolveBoardLabelsInTx(
    teamId: string,
    boardId: string,
    labelIds?: readonly string[],
    labelNames?: readonly string[],
  ): BotTeamCardLabelSnapshot[] {
    if (labelIds === undefined && labelNames === undefined) return []
    const boardLabels = stmtListBoardLabels.all(teamId, boardId).map(rowToBoardLabel)
    const chosen: BotTeamBoardLabelRecord[] = []
    const seen = new Set<string>()

    if (labelIds !== undefined) {
      const byId = new Map(boardLabels.map((l) => [l.id, l]))
      for (const rawId of labelIds) {
        const found = byId.get(rawId)
        if (!found) {
          throw new BotTeamCardError(
            'invalid_input',
            `Label "${rawId}" does not exist on board "${boardId}".`,
          )
        }
        if (seen.has(found.id)) continue
        seen.add(found.id)
        chosen.push(found)
      }
    } else if (labelNames !== undefined) {
      const byLower = new Map(boardLabels.map((l) => [l.name.toLowerCase(), l]))
      for (const rawName of labelNames) {
        const found = byLower.get(rawName.toLowerCase())
        if (!found) {
          throw new BotTeamCardError(
            'invalid_input',
            `Unknown board label "${rawName}". Create the label on the board first using create_team_label.`,
          )
        }
        if (seen.has(found.id)) continue
        seen.add(found.id)
        chosen.push(found)
      }
    }

    chosen.sort((a, b) => a.createdAt - b.createdAt || compareBinaryString(a.id, b.id))
    return chosen.map((l) => ({ id: l.id, name: l.name, color: l.color }))
  }

  function attachCardMeta(teamId: string, cards: BotTeamCardRecord[]): RawCardListRow[] {
    if (cards.length === 0) return []
    const cardIds = cards.map((c) => c.id)
    const placeholders = cardIds.map(() => '?').join(', ')

    const labelRows = db
      .prepare(
        `SELECT cl.card_id, bl.id, bl.name, bl.color
         FROM bot_team_card_labels cl
         JOIN bot_team_board_labels bl ON bl.id = cl.label_id AND bl.team_id = cl.team_id
         WHERE cl.team_id = ? AND cl.card_id IN (${placeholders})
         ORDER BY bl.created_at ASC, bl.id ASC`,
      )
      .all(teamId, ...cardIds)
    const labelsByCard = new Map<string, BotTeamCardLabelSnapshot[]>()
    for (const row of labelRows) {
      const cardId = String(row.card_id)
      const snap = rowToCardLabelSnapshot(row)
      const list = labelsByCard.get(cardId)
      if (list) list.push(snap)
      else labelsByCard.set(cardId, [snap])
    }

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

    const watcherRows = db
      .prepare(
        `SELECT * FROM bot_team_card_watchers WHERE team_id = ? AND card_id IN (${placeholders}) ORDER BY watched_at ASC, bot_id ASC`,
      )
      .all(teamId, ...cardIds)
    const watchersByCard = new Map<string, BotTeamCardWatcherRecord[]>()
    for (const row of watcherRows) {
      const rec = rowToWatcher(row)
      const list = watchersByCard.get(rec.cardId)
      if (list) list.push(rec)
      else watchersByCard.set(rec.cardId, [rec])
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

    const nextReminderRows = db
      .prepare(
        `SELECT card_id, MIN(fire_at) AS next_fire_at
         FROM bot_team_card_reminders
         WHERE team_id = ? AND status = 'pending' AND card_id IN (${placeholders})
         GROUP BY card_id`,
      )
      .all(teamId, ...cardIds)
    const nextReminderByCard = new Map<string, number>()
    for (const row of nextReminderRows) {
      if (row.next_fire_at != null && Number.isFinite(Number(row.next_fire_at))) {
        nextReminderByCard.set(String(row.card_id), Number(row.next_fire_at))
      }
    }

    return cards.map((card) => ({
      card,
      labels: labelsByCard.get(card.id) ?? [],
      assignees: assigneesByCard.get(card.id) ?? [],
      watchers: watchersByCard.get(card.id) ?? [],
      commentCount: commentCountByCard.get(card.id) ?? 0,
      nextReminderAt: nextReminderByCard.get(card.id) ?? null,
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

    listEventsAfterSeq(teamId, afterSeq) {
      return stmtListEventsAfterSeq.all(teamId, afterSeq).map(rowToEvent)
    },

    readProjectionSnapshot(teamId) {
      const latestSeq = Number(stmtLatestSeq.get(teamId)?.max_seq ?? 0)
      const boardRows = db
        .prepare('SELECT * FROM bot_team_boards WHERE team_id = ?')
        .all(teamId)
      const colRows = db
        .prepare('SELECT * FROM bot_team_board_columns WHERE team_id = ?')
        .all(teamId)
      const labelRows = db
        .prepare('SELECT * FROM bot_team_board_labels WHERE team_id = ?')
        .all(teamId)
      const cardRows = db
        .prepare('SELECT * FROM bot_team_cards WHERE team_id = ?')
        .all(teamId)
      const cardLabelRows = db
        .prepare(
          `SELECT cl.card_id, cl.label_id
           FROM bot_team_card_labels cl
           JOIN bot_team_board_labels bl ON bl.id = cl.label_id AND bl.team_id = cl.team_id
           WHERE cl.team_id = ?
           ORDER BY bl.created_at ASC, bl.id ASC`,
        )
        .all(teamId)
      const assigneeRows = db
        .prepare(
          'SELECT * FROM bot_team_card_assignees WHERE team_id = ? ORDER BY assigned_at ASC, bot_id ASC',
        )
        .all(teamId)
      const watcherRows = db
        .prepare(
          'SELECT * FROM bot_team_card_watchers WHERE team_id = ? ORDER BY watched_at ASC, bot_id ASC',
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
        labels: {},
        cards: {},
        cardLabels: {},
        assignees: {},
        watchers: {},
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
      for (const r of labelRows) {
        const l = rowToBoardLabel(r)
        state.labels[l.id] = l
      }
      for (const r of cardRows) {
        const card = rowToCard(r)
        state.cards[card.id] = card
        state.cardLabels[card.id] = []
        state.assignees[card.id] = []
        state.watchers[card.id] = []
        state.comments[card.id] = []
      }
      for (const r of cardLabelRows) {
        const cardId = String(r.card_id)
        const labelId = String(r.label_id)
        const list = state.cardLabels[cardId] ?? (state.cardLabels[cardId] = [])
        list.push(labelId)
      }
      for (const r of assigneeRows) {
        const a = rowToAssignee(r)
        const list = state.assignees[a.cardId] ?? (state.assignees[a.cardId] = [])
        list.push(a)
      }
      for (const r of watcherRows) {
        const w = rowToWatcher(r)
        const list = state.watchers[w.cardId] ?? (state.watchers[w.cardId] = [])
        list.push(w)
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
          db.prepare('DELETE FROM bot_team_card_watchers WHERE team_id = ?').run(teamId)
          db.prepare('DELETE FROM bot_team_card_assignees WHERE team_id = ?').run(teamId)
          db.prepare('DELETE FROM bot_team_card_labels WHERE team_id = ?').run(teamId)
          db.prepare('DELETE FROM bot_team_cards WHERE team_id = ?').run(teamId)
          db.prepare('DELETE FROM bot_team_board_labels WHERE team_id = ?').run(teamId)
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
          for (const lbl of Object.values(replayed.labels)) {
            stmtInsertBoardLabel.run(
              lbl.id,
              lbl.teamId,
              lbl.boardId,
              lbl.name,
              lbl.color,
              lbl.version,
              lbl.createdAt,
              lbl.updatedAt,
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
              card.dueAt,
              card.dueComplete ? 1 : 0,
              card.recurrence ? JSON.stringify(card.recurrence) : null,
              card.dueAnchorAt,
              JSON.stringify(card.reminders),
              card.archived ? 1 : 0,
              card.version,
              card.createdAt,
              card.updatedAt,
              card.archivedAt,
            )
          }
          for (const [cardId, labelIds] of Object.entries(replayed.cardLabels)) {
            const card = replayed.cards[cardId]
            if (!card) continue
            for (const labelId of labelIds) {
              if (!replayed.labels[labelId]) continue
              stmtInsertCardLabel.run(card.teamId, card.boardId, cardId, labelId)
            }
          }
          for (const list of Object.values(replayed.assignees)) {
            for (const a of list) {
              stmtInsertAssignee.run(a.teamId, a.cardId, a.botId, a.nameAtAssign, a.assignedAt)
            }
          }
          for (const list of Object.values(replayed.watchers)) {
            for (const w of list) {
              stmtInsertWatcher.run(w.teamId, w.cardId, w.botId, w.nameAtWatch, w.watchedAt)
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
                JSON.stringify(c.mentions),
                c.mentionAll ? 1 : 0,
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

    listLabelsForBoard(teamId, boardId) {
      return stmtListBoardLabels.all(teamId, boardId).map(rowToBoardLabel)
    },

    getLabel(teamId, labelId) {
      const row = stmtGetBoardLabel.get(teamId, labelId)
      return row ? rowToBoardLabel(row) : null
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
      if (options?.labelId && options.labelId.trim()) {
        clauses.push(
          'EXISTS (SELECT 1 FROM bot_team_card_labels cl WHERE cl.team_id = c.team_id AND cl.card_id = c.id AND cl.label_id = ?)',
        )
        params.push(options.labelId.trim())
      } else if (options?.label && options.label.trim()) {
        clauses.push(
          `EXISTS (
            SELECT 1 FROM bot_team_card_labels cl
            JOIN bot_team_board_labels bl ON bl.id = cl.label_id AND bl.team_id = cl.team_id
            WHERE cl.team_id = c.team_id AND cl.card_id = c.id AND LOWER(bl.name) = LOWER(?)
          )`,
        )
        params.push(options.label.trim())
      }
      if (options?.query && options.query.trim()) {
        const needle = `%${options.query.trim().toLowerCase()}%`
        clauses.push(
          `(LOWER(c.title) LIKE ? OR LOWER(c.description) LIKE ? OR EXISTS (
            SELECT 1 FROM bot_team_card_labels cl
            JOIN bot_team_board_labels bl ON bl.id = cl.label_id AND bl.team_id = cl.team_id
            WHERE cl.team_id = c.team_id AND cl.card_id = c.id AND LOWER(bl.name) LIKE ?
          ))`,
        )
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

      const total = allMatchingRows.length
      const pageCards = allMatchingRows.slice(offset, offset + limit)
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

    getCardNextReminderAt(teamId, cardId) {
      const row = stmtGetCardNextPendingReminder.get(teamId, cardId)
      return row?.next_fire_at != null && Number.isFinite(Number(row.next_fire_at))
        ? Number(row.next_fire_at)
        : null
    },

    getCardLabels(teamId, cardId) {
      return stmtListCardLabelsResolved.all(teamId, cardId).map(rowToCardLabelSnapshot)
    },

    getCardAssignees(teamId, cardId) {
      return stmtListCardAssignees.all(teamId, cardId).map(rowToAssignee)
    },

    getCardWatchers(teamId, cardId) {
      return stmtListCardWatchers.all(teamId, cardId).map(rowToWatcher)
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
          if (input.archived) {
            stmtCancelPendingRemindersForBoard.run(input.at, input.teamId, current.id)
          } else {
            const activeCardsWithDue = stmtListActiveCardsWithDueOnBoard
              .all(input.teamId, current.id)
              .map(rowToCard)
            for (const c of activeCardsWithDue) {
              syncCardRemindersInTx(c, false, input.at)
            }
          }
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

    createLabel(input) {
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
              `Board "${board.name}" is archived. Restore the board before creating labels.`,
            )
          }

          const existingLabels = stmtListBoardLabels
            .all(input.teamId, board.id)
            .map(rowToBoardLabel)
          if (existingLabels.length >= BOT_BOARD_MAX_LABELS) {
            throw new BotTeamCardError(
              'limit_exceeded',
              `Board "${board.name}" already has the maximum of ${BOT_BOARD_MAX_LABELS} labels. Delete an unused label before creating a new one.`,
            )
          }

          const duplicate = stmtFindBoardLabelByLowerName.get(input.teamId, board.id, input.name)
          if (duplicate) {
            throw new BotTeamCardError(
              'label_name_conflict',
              `Board "${board.name}" already has a label named "${String(duplicate.name)}". Label names must be unique per board (case-insensitive).`,
            )
          }

          const color: BotCardColorToken =
            input.color ?? pickDefaultBoardLabelColor(existingLabels.map((l) => l.color))
          const labelId = generateEntityId('lbl')

          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'label.created',
            actor: input.actor,
            boardId: board.id,
            columnId: null,
            cardId: null,
            payload: {
              labelId,
              name: input.name,
              color,
            },
            at: input.at,
          })

          stmtInsertBoardLabel.run(
            labelId,
            input.teamId,
            board.id,
            input.name,
            color,
            1,
            input.at,
            input.at,
          )
          stmtTouchBoardUpdatedAt.run(input.at, input.teamId, board.id)

          const label: BotTeamBoardLabelRecord = {
            id: labelId,
            teamId: input.teamId,
            boardId: board.id,
            name: input.name,
            color,
            version: 1,
            createdAt: input.at,
            updatedAt: input.at,
          }
          return { event, data: { label } }
        },
        'IMMEDIATE',
      )
    },

    updateLabel(input) {
      return withTransaction(
        db,
        () => {
          const labelRow = stmtGetBoardLabel.get(input.teamId, input.labelId)
          if (!labelRow) {
            throw new BotTeamCardError('not_found', `Label "${input.labelId}" was not found.`)
          }
          const current = rowToBoardLabel(labelRow)
          const boardRow = stmtGetBoard.get(input.teamId, current.boardId)
          if (!boardRow) {
            throw new BotTeamCardError('not_found', `Board "${current.boardId}" was not found.`)
          }
          const board = rowToBoard(boardRow)

          checkExpectedVersion(input.expectedVersion, 'label', current.id, current.version, {
            id: current.id,
            boardId: current.boardId,
            name: current.name,
            color: current.color,
            version: current.version,
          })

          if (board.archived) {
            throw new BotTeamCardError(
              'board_archived',
              `Board "${board.name}" is archived. Restore the board before editing labels.`,
            )
          }

          const nextName = input.name !== undefined ? input.name : current.name
          const nextColor = input.color !== undefined ? input.color : current.color

          if (input.name !== undefined) {
            const conflict = stmtFindOtherBoardLabelByLowerName.get(
              input.teamId,
              current.boardId,
              nextName,
              current.id,
            )
            if (conflict) {
              throw new BotTeamCardError(
                'label_name_conflict',
                `Board "${board.name}" already has a label named "${String(conflict.name)}". Label names must be unique per board (case-insensitive).`,
              )
            }
          }

          const changes: BotTeamCardPayloadMap['label.updated']['changes'] = {}
          if (nextName !== current.name) changes.name = { old: current.name, new: nextName }
          if (nextColor !== current.color) changes.color = { old: current.color, new: nextColor }

          if (Object.keys(changes).length === 0) {
            return { unchanged: true as const, label: current }
          }

          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'label.updated',
            actor: input.actor,
            boardId: current.boardId,
            columnId: null,
            cardId: null,
            payload: {
              labelId: current.id,
              changes,
            },
            at: input.at,
          })

          const nextVersion = current.version + 1
          stmtUpdateBoardLabel.run(
            nextName,
            nextColor,
            nextVersion,
            input.at,
            input.teamId,
            current.id,
          )
          stmtTouchBoardUpdatedAt.run(input.at, input.teamId, current.boardId)

          return {
            event,
            data: {
              label: {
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

    deleteLabel(input) {
      return withTransaction(
        db,
        () => {
          const labelRow = stmtGetBoardLabel.get(input.teamId, input.labelId)
          if (!labelRow) {
            throw new BotTeamCardError('not_found', `Label "${input.labelId}" was not found.`)
          }
          const current = rowToBoardLabel(labelRow)
          const boardRow = stmtGetBoard.get(input.teamId, current.boardId)
          if (!boardRow) {
            throw new BotTeamCardError('not_found', `Board "${current.boardId}" was not found.`)
          }
          const board = rowToBoard(boardRow)

          checkExpectedVersion(input.expectedVersion, 'label', current.id, current.version, {
            id: current.id,
            boardId: current.boardId,
            name: current.name,
            color: current.color,
            version: current.version,
          })

          if (board.archived) {
            throw new BotTeamCardError(
              'board_archived',
              `Board "${board.name}" is archived. Restore the board before deleting labels.`,
            )
          }

          const affectedCards = stmtListCardsWithLabel
            .all(input.teamId, current.id)
            .map(rowToCard)
          const affectedCardIds = affectedCards.map((c) => c.id)

          const deletedSnapshot: BotTeamCardLabelSnapshot = {
            id: current.id,
            name: current.name,
            color: current.color,
          }

          const oldSnapshotsByCard = new Map<string, BotTeamCardLabelSnapshot[]>()
          for (const card of affectedCards) {
            oldSnapshotsByCard.set(
              card.id,
              stmtListCardLabelsResolved.all(input.teamId, card.id).map(rowToCardLabelSnapshot),
            )
          }

          // Cascades `bot_team_card_labels` rows for this label.
          stmtDeleteBoardLabel.run(input.teamId, current.id)

          const deletedEvent = appendEventInTx({
            teamId: input.teamId,
            type: 'label.deleted',
            actor: input.actor,
            boardId: current.boardId,
            columnId: null,
            cardId: null,
            payload: {
              labelId: current.id,
              label: deletedSnapshot,
              affectedCardIds,
            },
            at: input.at,
          })
          stmtTouchBoardUpdatedAt.run(input.at, input.teamId, current.boardId)

          let lastEvent: BotTeamCardEvent = deletedEvent
          const enqueuedRecipientSet = new Set<string>()
          const allSuppressed: SuppressedTeamCardNotification[] = []
          const boardColumns = stmtListBoardColumns.all(input.teamId, board.id).map(rowToColumn)
          const columnNameById = new Map<string, string>(boardColumns.map((c) => [c.id, c.name]))
          for (const card of affectedCards) {
            const oldSnapshots = oldSnapshotsByCard.get(card.id) ?? []
            const newSnapshots = oldSnapshots.filter((l) => l.id !== current.id)
            stmtBumpCardVersion.run(input.at, input.teamId, card.id)
            const cardUpdatedEvent = appendEventInTx({
              teamId: input.teamId,
              type: 'card.updated',
              actor: input.actor,
              boardId: card.boardId,
              columnId: card.columnId,
              cardId: card.id,
              payload: {
                changes: {
                  labels: {
                    added: [],
                    removed: [deletedSnapshot],
                    old: oldSnapshots,
                    new: newSnapshots,
                    oldLabelIds: oldSnapshots.map((l) => l.id),
                    newLabelIds: newSnapshots.map((l) => l.id),
                  },
                },
              },
              at: input.at,
            })
            lastEvent = cardUpdatedEvent

            const updatedCard: BotTeamCardRecord = {
              ...card,
              version: card.version + 1,
              updatedAt: input.at,
            }
            const cardAssignees = stmtListCardAssignees
              .all(input.teamId, card.id)
              .map(rowToAssignee)
            const notifyRes = enqueueWatcherNotificationsInTx({
              event: cardUpdatedEvent,
              board,
              card: updatedCard,
              columnName: columnNameById.get(card.columnId) ?? card.columnId,
              labels: newSnapshots,
              assignees: cardAssignees,
              change: {
                summary: formatTeamCardEventSummary(cardUpdatedEvent, {
                  columnNameById,
                  currentNameById: input.notificationContext?.currentNameById,
                }),
                labelsDiff: {
                  added: [],
                  removed: [deletedSnapshot],
                },
              },
              notificationContext: input.notificationContext,
            })
            for (const recipientId of notifyRes.enqueuedRecipientBotIds) {
              enqueuedRecipientSet.add(recipientId)
            }
            allSuppressed.push(...notifyRes.suppressedNotifications)
          }

          return {
            event: deletedEvent,
            lastEvent,
            data: {
              deletedLabel: current,
              affectedCardIds,
            },
            enqueuedRecipientBotIds: [...enqueuedRecipientSet],
            suppressedNotifications: allSuppressed,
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

          const resolvedLabels = resolveBoardLabelsInTx(
            input.teamId,
            board.id,
            input.labelIds,
            input.labelNames,
          )
          const resolvedLabelIds = resolvedLabels.map((l) => l.id)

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

          const createdDueAt =
            typeof input.dueAt === 'number' && Number.isFinite(input.dueAt) ? input.dueAt : null
          const createdDueComplete = createdDueAt !== null && input.dueComplete === true
          const createdRecurrence = createdDueAt !== null ? (input.recurrence ?? null) : null
          const createdDueAnchorAt =
            createdDueAt !== null
              ? typeof input.dueAnchorAt === 'number' && Number.isFinite(input.dueAnchorAt)
                ? input.dueAnchorAt
                : createdDueAt
              : null
          const createdReminders = createdDueAt !== null ? [...(input.reminders ?? [])] : []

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
              labelIds: resolvedLabelIds,
              labels: resolvedLabels,
              assignees: input.assignees.map((a) => ({
                botId: a.botId,
                nameAtAssign: a.nameAtAssign,
              })),
              ...(createdDueAt !== null ? { dueAt: createdDueAt } : {}),
              ...(createdDueComplete ? { dueComplete: true } : {}),
              ...(createdRecurrence ? { recurrence: createdRecurrence } : {}),
              ...(createdDueAnchorAt !== null && createdDueAnchorAt !== createdDueAt
                ? { dueAnchorAt: createdDueAnchorAt }
                : {}),
              ...(createdReminders.length > 0 ? { reminders: createdReminders } : {}),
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
            createdDueAt,
            createdDueComplete ? 1 : 0,
            createdRecurrence ? JSON.stringify(createdRecurrence) : null,
            createdDueAnchorAt,
            JSON.stringify(createdReminders),
            0,
            1,
            input.at,
            input.at,
            null,
          )
          for (const lbl of resolvedLabels) {
            stmtInsertCardLabel.run(input.teamId, board.id, cardId, lbl.id)
          }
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
          assigneeRecords.sort((a, b) => a.assignedAt - b.assignedAt || compareBinaryString(a.botId, b.botId))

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
            dueAt: createdDueAt,
            dueComplete: createdDueComplete,
            recurrence: createdRecurrence,
            dueAnchorAt: createdDueAnchorAt,
            reminders: createdReminders,
            archived: false,
            version: 1,
            createdAt: input.at,
            updatedAt: input.at,
            archivedAt: null,
          }
          syncCardRemindersInTx(card, board.archived, input.at)
          return { event, data: { card, labels: resolvedLabels, assignees: assigneeRecords } }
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
          const currentLabels = stmtListCardLabelsResolved
            .all(input.teamId, current.id)
            .map(rowToCardLabelSnapshot)
          const currentAssignees = stmtListCardAssignees
            .all(input.teamId, current.id)
            .map(rowToAssignee)

          checkExpectedVersion(input.expectedVersion, 'card', current.id, current.version, {
            id: current.id,
            boardId: current.boardId,
            columnId: current.columnId,
            title: current.title,
            labels: currentLabels,
            labelIds: currentLabels.map((l) => l.id),
            assigneeBotIds: currentAssignees.map((a) => a.botId),
            dueAt: current.dueAt,
            dueComplete: current.dueComplete,
            recurrence: current.recurrence,
            reminders: current.reminders,
            archived: current.archived,
            version: current.version,
          })

          const changes: BotTeamCardPayloadMap['card.updated']['changes'] = {}
          const nextTitle = input.title !== undefined ? input.title : current.title
          const nextDescription =
            input.description !== undefined ? input.description : current.description
          const nextDueAt = input.nextDueAt !== undefined ? input.nextDueAt : current.dueAt
          const nextDueComplete =
            input.nextDueComplete !== undefined ? input.nextDueComplete : current.dueComplete
          const nextRecurrence =
            input.nextRecurrence !== undefined ? input.nextRecurrence : current.recurrence
          const nextDueAnchorAt =
            input.nextDueAnchorAt !== undefined ? input.nextDueAnchorAt : current.dueAnchorAt
          const nextReminders =
            input.nextReminders !== undefined ? [...input.nextReminders] : [...current.reminders]

          if (nextTitle !== current.title) changes.title = { old: current.title, new: nextTitle }
          if (nextDescription !== current.description) {
            changes.description = { old: current.description, new: nextDescription }
          }
          if (nextDueAt !== current.dueAt) {
            changes.dueAt = { old: current.dueAt, new: nextDueAt }
          }
          if (nextDueComplete !== current.dueComplete) {
            changes.dueComplete = { old: current.dueComplete, new: nextDueComplete }
          }
          if (!areCardRecurrencesEqual(current.recurrence, nextRecurrence)) {
            changes.recurrence = { old: current.recurrence, new: nextRecurrence }
          }
          if (nextDueAnchorAt !== current.dueAnchorAt) {
            changes.dueAnchorAt = { old: current.dueAnchorAt, new: nextDueAnchorAt }
          }
          if (!areCardRemindersEqual(current.reminders, nextReminders)) {
            changes.reminders = { old: current.reminders, new: nextReminders }
          }
          if (input.recurrenceCompleted) {
            changes.recurrenceCompleted = input.recurrenceCompleted
          }

          let nextLabels = currentLabels
          let addedLabels: BotTeamCardLabelSnapshot[] = []
          let removedLabels: BotTeamCardLabelSnapshot[] = []
          if (input.labelIds !== undefined || input.labelNames !== undefined) {
            nextLabels = resolveBoardLabelsInTx(
              input.teamId,
              current.boardId,
              input.labelIds,
              input.labelNames,
            )
            const currentIdSet = new Set(currentLabels.map((l) => l.id))
            const nextIdSet = new Set(nextLabels.map((l) => l.id))
            addedLabels = nextLabels.filter((l) => !currentIdSet.has(l.id))
            removedLabels = currentLabels.filter((l) => !nextIdSet.has(l.id))
            if (addedLabels.length > 0 || removedLabels.length > 0) {
              changes.labels = {
                added: addedLabels,
                removed: removedLabels,
                old: currentLabels,
                new: nextLabels,
                oldLabelIds: currentLabels.map((l) => l.id),
                newLabelIds: nextLabels.map((l) => l.id),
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
            return {
              unchanged: true as const,
              card: current,
              labels: currentLabels,
              assignees: currentAssignees,
            }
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
            nextDueAt,
            nextDueComplete ? 1 : 0,
            nextRecurrence ? JSON.stringify(nextRecurrence) : null,
            nextDueAnchorAt,
            JSON.stringify(nextReminders),
            current.archived ? 1 : 0,
            nextVersion,
            input.at,
            current.archivedAt,
            input.teamId,
            current.id,
          )
          for (const rem of removedLabels) {
            stmtDeleteCardLabel.run(input.teamId, current.id, rem.id)
          }
          for (const add of addedLabels) {
            stmtInsertCardLabel.run(input.teamId, current.boardId, current.id, add.id)
          }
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
          const updatedCard: BotTeamCardRecord = {
            ...current,
            title: nextTitle,
            description: nextDescription,
            dueAt: nextDueAt,
            dueComplete: nextDueComplete,
            recurrence: nextRecurrence,
            dueAnchorAt: nextDueAnchorAt,
            reminders: nextReminders,
            version: nextVersion,
            updatedAt: input.at,
          }
          const boardRowForNotify = stmtGetBoard.get(input.teamId, current.boardId)
          const colRowForNotify = stmtGetColumn.get(input.teamId, current.columnId)
          const boardForNotify = boardRowForNotify
            ? rowToBoard(boardRowForNotify)
            : ({
                id: current.boardId,
                teamId: input.teamId,
                name: current.boardId,
                description: '',
                color: null,
                archived: false,
                version: 1,
                createdAt: input.at,
                updatedAt: input.at,
                archivedAt: null,
              } satisfies BotTeamBoardRecord)
          const schedulingMutated = Boolean(
            input.schedulingChanged ||
              changes.dueAt ||
              changes.dueComplete ||
              changes.recurrence ||
              changes.reminders ||
              changes.recurrenceCompleted,
          )
          if (schedulingMutated) {
            syncCardRemindersInTx(updatedCard, boardForNotify.archived, input.at)
          }
          const colNameForNotify = colRowForNotify ? rowToColumn(colRowForNotify).name : current.columnId
          const currentNameMap = input.notificationContext?.currentNameById ?? new Map<string, string>()
          const changeDetail: BotTeamCardWakeChangeDetail = {
            summary: formatTeamCardEventSummary(event, {
              columnNameById: new Map([[current.columnId, colNameForNotify]]),
              currentNameById: currentNameMap,
              timezone: input.timezone,
            }),
          }
          if (changes.title) {
            changeDetail.titleDiff = { old: changes.title.old, new: changes.title.new }
          }
          if (changes.description) {
            const oldB = boundTeamCardWakePreview(changes.description.old)
            const newB = boundTeamCardWakePreview(changes.description.new)
            changeDetail.descriptionDiff = {
              oldPreview: oldB.text,
              newPreview: newB.text,
              truncated: oldB.truncated || newB.truncated,
            }
          }
          if (changes.labels) {
            changeDetail.labelsDiff = {
              added: [...changes.labels.added],
              removed: [...changes.labels.removed],
            }
          }
          if (changes.assignees) {
            changeDetail.assigneesDiff = {
              added: changes.assignees.added.map((a) => {
                const p = projectTeamCardAssignee(a.botId, a.nameAtAssign, currentNameMap)
                return { botId: p.botId, displayName: p.displayName, mention: p.mention, deleted: p.deleted }
              }),
              removed: changes.assignees.removed.map((a) => {
                const p = projectTeamCardAssignee(a.botId, a.nameAtAssign, currentNameMap)
                return { botId: p.botId, displayName: p.displayName, mention: p.mention, deleted: p.deleted }
              }),
            }
          }
          if (changes.dueAt) {
            changeDetail.dueDiff = { old: changes.dueAt.old, new: changes.dueAt.new }
          }
          if (changes.dueComplete) {
            changeDetail.dueCompleteDiff = { old: changes.dueComplete.old, new: changes.dueComplete.new }
          }
          if (changes.recurrence) {
            changeDetail.recurrenceDiff = { old: changes.recurrence.old, new: changes.recurrence.new }
          }
          if (changes.reminders) {
            changeDetail.remindersDiff = { old: [...changes.reminders.old], new: [...changes.reminders.new] }
          }
          if (changes.recurrenceCompleted) {
            changeDetail.recurrenceCompleted = changes.recurrenceCompleted
          }
          const notifyRes = enqueueWatcherNotificationsInTx({
            event,
            board: boardForNotify,
            card: updatedCard,
            columnName: colNameForNotify,
            labels: nextLabels,
            assignees: finalAssignees,
            change: changeDetail,
            notificationContext: input.notificationContext,
          })

          return {
            event,
            data: {
              card: updatedCard,
              labels: nextLabels,
              assignees: finalAssignees,
            },
            enqueuedRecipientBotIds: notifyRes.enqueuedRecipientBotIds,
            suppressedNotifications: notifyRes.suppressedNotifications,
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
            current.dueAt,
            current.dueComplete ? 1 : 0,
            current.recurrence ? JSON.stringify(current.recurrence) : null,
            current.dueAnchorAt,
            JSON.stringify(current.reminders),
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

          const movedCard: BotTeamCardRecord = {
            ...current,
            columnId: targetCol.id,
            rank: placement.rank,
            version: nextVersion,
            updatedAt: input.at,
          }
          const fromColRow = stmtGetColumn.get(input.teamId, current.columnId)
          const fromColName = fromColRow ? rowToColumn(fromColRow).name : current.columnId
          const colMap = new Map<string, string>([
            [current.columnId, fromColName],
            [targetCol.id, targetCol.name],
          ])
          const movedLabels = stmtListCardLabelsResolved
            .all(input.teamId, current.id)
            .map(rowToCardLabelSnapshot)
          const movedAssignees = stmtListCardAssignees
            .all(input.teamId, current.id)
            .map(rowToAssignee)
          const notifyRes = enqueueWatcherNotificationsInTx({
            event,
            board,
            card: movedCard,
            columnName: targetCol.name,
            labels: movedLabels,
            assignees: movedAssignees,
            change: {
              summary: formatTeamCardEventSummary(event, {
                columnNameById: colMap,
                currentNameById: input.notificationContext?.currentNameById,
              }),
              move: {
                fromColumnId: current.columnId,
                fromColumnName: fromColName,
                toColumnId: targetCol.id,
                toColumnName: targetCol.name,
              },
            },
            notificationContext: input.notificationContext,
          })

          return {
            event,
            data: {
              card: movedCard,
            },
            enqueuedRecipientBotIds: notifyRes.enqueuedRecipientBotIds,
            suppressedNotifications: notifyRes.suppressedNotifications,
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
              current.dueAt,
              current.dueComplete ? 1 : 0,
              current.recurrence ? JSON.stringify(current.recurrence) : null,
              current.dueAnchorAt,
              JSON.stringify(current.reminders),
              1,
              nextVersion,
              input.at,
              input.at,
              input.teamId,
              current.id,
            )
            stmtCancelPendingRemindersForCard.run(input.at, current.id)
            stmtBumpColumnVersion.run(input.at, input.teamId, current.columnId)
            stmtTouchBoardUpdatedAt.run(input.at, input.teamId, current.boardId)
            const archivedCard: BotTeamCardRecord = {
              ...current,
              archived: true,
              archivedAt: input.at,
              version: nextVersion,
              updatedAt: input.at,
            }
            const boardRow = stmtGetBoard.get(input.teamId, current.boardId)
            const colRow = stmtGetColumn.get(input.teamId, current.columnId)
            const colName = colRow ? rowToColumn(colRow).name : current.columnId
            const boardObj = boardRow
              ? rowToBoard(boardRow)
              : ({
                  id: current.boardId,
                  teamId: input.teamId,
                  name: current.boardId,
                  description: '',
                  color: null,
                  archived: false,
                  version: 1,
                  createdAt: input.at,
                  updatedAt: input.at,
                  archivedAt: null,
                } satisfies BotTeamBoardRecord)
            const cardLabels = stmtListCardLabelsResolved
              .all(input.teamId, current.id)
              .map(rowToCardLabelSnapshot)
            const cardAssignees = stmtListCardAssignees
              .all(input.teamId, current.id)
              .map(rowToAssignee)
            const notifyRes = enqueueWatcherNotificationsInTx({
              event,
              board: boardObj,
              card: archivedCard,
              columnName: colName,
              labels: cardLabels,
              assignees: cardAssignees,
              change: {
                summary: formatTeamCardEventSummary(event, {
                  columnNameById: new Map([[current.columnId, colName]]),
                  currentNameById: input.notificationContext?.currentNameById,
                }),
              },
              notificationContext: input.notificationContext,
            })
            return {
              event,
              data: {
                card: archivedCard,
              },
              enqueuedRecipientBotIds: notifyRes.enqueuedRecipientBotIds,
              suppressedNotifications: notifyRes.suppressedNotifications,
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
            current.dueAt,
            current.dueComplete ? 1 : 0,
            current.recurrence ? JSON.stringify(current.recurrence) : null,
            current.dueAnchorAt,
            JSON.stringify(current.reminders),
            0,
            nextVersion,
            input.at,
            null,
            input.teamId,
            current.id,
          )
          stmtBumpColumnVersion.run(input.at, input.teamId, targetCol.id)
          stmtTouchBoardUpdatedAt.run(input.at, input.teamId, current.boardId)
          const restoredCard: BotTeamCardRecord = {
            ...current,
            columnId: targetCol.id,
            rank: placement.rank,
            archived: false,
            archivedAt: null,
            version: nextVersion,
            updatedAt: input.at,
          }
          const boardRow = stmtGetBoard.get(input.teamId, current.boardId)
          const boardObj = boardRow
            ? rowToBoard(boardRow)
            : ({
                id: current.boardId,
                teamId: input.teamId,
                name: current.boardId,
                description: '',
                color: null,
                archived: false,
                version: 1,
                createdAt: input.at,
                updatedAt: input.at,
                archivedAt: null,
              } satisfies BotTeamBoardRecord)
          syncCardRemindersInTx(restoredCard, boardObj.archived, input.at)
          const cardLabels = stmtListCardLabelsResolved
            .all(input.teamId, current.id)
            .map(rowToCardLabelSnapshot)
          const cardAssignees = stmtListCardAssignees
            .all(input.teamId, current.id)
            .map(rowToAssignee)
          const notifyRes = enqueueWatcherNotificationsInTx({
            event,
            board: boardObj,
            card: restoredCard,
            columnName: targetCol.name,
            labels: cardLabels,
            assignees: cardAssignees,
            change: {
              summary: formatTeamCardEventSummary(event, {
                columnNameById: new Map([[targetCol.id, targetCol.name]]),
                currentNameById: input.notificationContext?.currentNameById,
              }),
            },
            notificationContext: input.notificationContext,
          })
          return {
            event,
            data: {
              card: restoredCard,
            },
            enqueuedRecipientBotIds: notifyRes.enqueuedRecipientBotIds,
            suppressedNotifications: notifyRes.suppressedNotifications,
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

          const mentions: BotTeamMention[] = Array.isArray(input.mentions)
            ? input.mentions.map((m) => ({ botId: m.botId, nameAtSend: m.nameAtSend }))
            : []
          const mentionAll = input.mentionAll === true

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
              ...(mentions.length > 0 ? { mentions } : {}),
              ...(mentionAll ? { mentionAll: true } : {}),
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
            JSON.stringify(mentions),
            mentionAll ? 1 : 0,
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
            mentions,
            mentionAll,
            createdAt: input.at,
          }
          const updatedCard: BotTeamCardRecord = { ...current, updatedAt: input.at }
          const boardRow = stmtGetBoard.get(input.teamId, current.boardId)
          const colRow = stmtGetColumn.get(input.teamId, current.columnId)
          const colName = colRow ? rowToColumn(colRow).name : current.columnId
          const boardObj = boardRow
            ? rowToBoard(boardRow)
            : ({
                id: current.boardId,
                teamId: input.teamId,
                name: current.boardId,
                description: '',
                color: null,
                archived: false,
                version: 1,
                createdAt: input.at,
                updatedAt: input.at,
                archivedAt: null,
              } satisfies BotTeamBoardRecord)
          const cardLabels = stmtListCardLabelsResolved
            .all(input.teamId, current.id)
            .map(rowToCardLabelSnapshot)
          const cardAssignees = stmtListCardAssignees
            .all(input.teamId, current.id)
            .map(rowToAssignee)
          const currentNameById =
            input.notificationContext?.currentNameById ?? new Map<string, string>()
          const projectedCommentBody =
            mentions.length > 0
              ? projectTeamMessageText(input.body, mentions, currentNameById)
              : input.body
          const boundedComment = boundTeamCardWakePreview(projectedCommentBody, 2_000)
          const projectedCommentMentions = mentions.map((m) => {
            const p = projectTeamCardMention(m, currentNameById)
            return {
              botId: p.botId,
              displayName: p.displayName,
              mention: p.mention,
              deleted: p.deleted,
            }
          })
          const notifyRes = enqueueWatcherNotificationsInTx({
            event,
            board: boardObj,
            card: updatedCard,
            columnName: colName,
            labels: cardLabels,
            assignees: cardAssignees,
            mentionedBotIds: mentions.map((m) => m.botId),
            change: {
              summary: formatTeamCardEventSummary(event, {
                columnNameById: new Map([[current.columnId, colName]]),
                currentNameById,
              }),
              comment: {
                commentId,
                body: boundedComment.text,
                truncated: boundedComment.truncated,
                ...(projectedCommentMentions.length > 0
                  ? { mentions: projectedCommentMentions }
                  : {}),
                ...(mentionAll ? { mentionAll: true } : {}),
              },
            },
            notificationContext: input.notificationContext,
          })
          return {
            event,
            data: {
              comment,
              card: updatedCard,
            },
            enqueuedRecipientBotIds: notifyRes.enqueuedRecipientBotIds,
            suppressedNotifications: notifyRes.suppressedNotifications,
          }
        },
        'IMMEDIATE',
      )
    },

    watchCard(input) {
      return withTransaction(
        db,
        () => {
          const cardRow = stmtGetCard.get(input.teamId, input.cardId)
          if (!cardRow) {
            throw new BotTeamCardError('not_found', `Card "${input.cardId}" was not found.`)
          }
          const card = rowToCard(cardRow)
          const boardRow = stmtGetBoard.get(input.teamId, card.boardId)
          if (!boardRow) {
            throw new BotTeamCardError('not_found', `Board "${card.boardId}" was not found.`)
          }
          const board = rowToBoard(boardRow)
          if (board.archived) {
            throw new BotTeamCardError(
              'board_archived',
              `Board "${board.name}" is archived. Restore the board before watching cards on it.`,
            )
          }
          if (card.archived) {
            throw new BotTeamCardError(
              'card_archived',
              `Card "${card.title}" is archived. Restore the card before watching it.`,
            )
          }

          const existingWatcher = stmtGetWatcher.get(input.teamId, card.id, input.botId)
          if (existingWatcher) {
            const watchers = stmtListCardWatchers.all(input.teamId, card.id).map(rowToWatcher)
            return { unchanged: true as const, card, watchers }
          }

          const countRow = stmtCountCardWatchers.get(input.teamId, card.id)
          const watcherCount = Number(countRow?.count ?? 0)
          if (watcherCount >= BOT_CARD_MAX_WATCHERS) {
            throw new BotTeamCardError(
              'limit_exceeded',
              `Card "${card.title}" already has the maximum of ${BOT_CARD_MAX_WATCHERS} watchers.`,
            )
          }

          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'card.watch_added',
            actor: input.actor,
            boardId: card.boardId,
            columnId: card.columnId,
            cardId: card.id,
            payload: {
              botId: input.botId,
              nameAtWatch: input.nameAtWatch,
            },
            at: input.at,
          })

          stmtInsertWatcher.run(input.teamId, card.id, input.botId, input.nameAtWatch, input.at)
          const watchers = stmtListCardWatchers.all(input.teamId, card.id).map(rowToWatcher)
          return {
            event,
            data: {
              card,
              watchers,
            },
          }
        },
        'IMMEDIATE',
      )
    },

    unwatchCard(input) {
      return withTransaction(
        db,
        () => {
          const cardRow = stmtGetCard.get(input.teamId, input.cardId)
          if (!cardRow) {
            throw new BotTeamCardError('not_found', `Card "${input.cardId}" was not found.`)
          }
          const card = rowToCard(cardRow)
          // Unwatching is always allowed on archived cards and archived boards so bots can opt out cleanly.
          const existingRow = stmtGetWatcher.get(input.teamId, card.id, input.botId)
          if (!existingRow) {
            const watchers = stmtListCardWatchers.all(input.teamId, card.id).map(rowToWatcher)
            return { unchanged: true as const, card, watchers }
          }
          const existing = rowToWatcher(existingRow)

          const event = appendEventInTx({
            teamId: input.teamId,
            type: 'card.watch_removed',
            actor: input.actor,
            boardId: card.boardId,
            columnId: card.columnId,
            cardId: card.id,
            payload: {
              botId: input.botId,
              nameAtWatch: existing.nameAtWatch,
              reason: 'unwatched',
            },
            at: input.at,
          })

          stmtDeleteWatcher.run(input.teamId, card.id, input.botId)
          const watchers = stmtListCardWatchers.all(input.teamId, card.id).map(rowToWatcher)
          return {
            event,
            data: {
              card,
              watchers,
            },
          }
        },
        'IMMEDIATE',
      )
    },

    listPendingNotificationRecipients() {
      return stmtListPendingRecipients
        .all()
        .map((r) => String(r.recipient_bot_id))
        .filter(Boolean)
    },

    listPendingNotificationsForRecipient(recipientBotId, limit = 100) {
      const clamped = Math.max(1, Math.min(500, Math.floor(limit)))
      return stmtListPendingForRecipient.all(recipientBotId, clamped).map(rowToNotification)
    },

    listNotificationsForTeam(teamId, options) {
      const clauses = ['team_id = ?']
      const params: unknown[] = [teamId]
      if (options?.recipientBotId) {
        clauses.push('recipient_bot_id = ?')
        params.push(options.recipientBotId)
      }
      if (options?.status) {
        clauses.push('status = ?')
        params.push(options.status)
      }
      return db
        .prepare(
          `SELECT * FROM bot_team_card_notifications
           WHERE ${clauses.join(' AND ')}
           ORDER BY CASE WHEN team_event_seq IS NULL THEN 1 ELSE 0 END ASC,
                    team_event_seq ASC,
                    created_at ASC,
                    id ASC`,
        )
        .all(...params)
        .map(rowToNotification)
    },

    markNotificationsDelivered(ids, inboxMessageId, deliveredAt) {
      if (ids.length === 0) return 0
      const placeholders = ids.map(() => '?').join(', ')
      const res = db
        .prepare(
          `UPDATE bot_team_card_notifications
           SET status = 'delivered', status_reason = NULL, inbox_message_id = ?, delivered_at = ?
           WHERE status = 'pending' AND id IN (${placeholders})`,
        )
        .run(inboxMessageId, deliveredAt, ...ids)
      return Number(res.changes ?? 0)
    },

    markNotificationsDropped(ids, reason, droppedAt) {
      if (ids.length === 0) return 0
      const placeholders = ids.map(() => '?').join(', ')
      const res = db
        .prepare(
          `UPDATE bot_team_card_notifications
           SET status = 'dropped', status_reason = ?, delivered_at = ?
           WHERE status = 'pending' AND id IN (${placeholders})`,
        )
        .run(reason, droppedAt, ...ids)
      return Number(res.changes ?? 0)
    },

    deletePendingNotificationsForRecipient(recipientBotId) {
      const res = stmtDeletePendingForRecipient.run(recipientBotId)
      return Number(res.changes ?? 0)
    },

    getNextPendingReminderFireAt() {
      const row = stmtGetGlobalNextPendingReminder.get()
      return row?.next_fire_at != null && Number.isFinite(Number(row.next_fire_at))
        ? Number(row.next_fire_at)
        : null
    },

    listCardReminders(teamId, cardId) {
      return stmtListCardReminders.all(teamId, cardId).map(rowToReminderOccurrence)
    },

    listCardReminderDeliveries(teamId, cardId) {
      return stmtListCardReminderDeliveries.all(teamId, cardId).map(rowToReminderDelivery)
    },

    fireDueReminders(input) {
      const tz = safeRoutineTimezone(input.timezone)
      const limit = Math.max(1, Math.min(500, Math.floor(input.limit ?? 100)))
      const graceMs = Math.max(0, Math.floor(input.missedGraceMs))
      return withTransaction(
        db,
        () => {
          const dueRows = stmtListDuePendingReminders
            .all(input.nowMs, limit)
            .map(rowToReminderOccurrence)
          let firedCount = 0
          let cancelledCount = 0
          const enqueuedBotSet = new Set<string>()
          const ownerNotifications: TeamCardOwnerReminderNotification[] = []

          for (const rem of dueRows) {
            const cardRow = stmtGetCard.get(rem.teamId, rem.cardId)
            const boardRow = cardRow ? stmtGetBoard.get(rem.teamId, rem.boardId) : undefined
            if (!cardRow || !boardRow) {
              stmtCancelReminderById.run(input.nowMs, rem.id)
              cancelledCount += 1
              continue
            }
            const card = rowToCard(cardRow)
            const board = rowToBoard(boardRow)
            if (
              card.archived ||
              board.archived ||
              card.dueComplete ||
              card.dueAt !== rem.occurrenceDueAt ||
              !card.reminders.includes(rem.offsetMinutes)
            ) {
              stmtCancelReminderById.run(input.nowMs, rem.id)
              cancelledCount += 1
              continue
            }

            const missed =
              input.nowMs - rem.fireAt >= graceMs || (Boolean(input.startup) && rem.fireAt < input.nowMs)
            const firedRes = stmtMarkReminderFired.run(
              missed ? 1 : 0,
              input.nowMs,
              input.nowMs,
              rem.id,
            )
            if (Number(firedRes.changes ?? 0) === 0) continue
            firedCount += 1

            const colRow = stmtGetColumn.get(rem.teamId, card.columnId)
            const colName = colRow ? rowToColumn(colRow).name : card.columnId
            const labels = stmtListCardLabelsResolved
              .all(rem.teamId, card.id)
              .map(rowToCardLabelSnapshot)
            const assignees = stmtListCardAssignees.all(rem.teamId, card.id).map(rowToAssignee)
            const watchers = stmtListCardWatchers.all(rem.teamId, card.id).map(rowToWatcher)

            const teamBotRows = stmtListTeamBots.all(rem.teamId, rem.teamId)
            const activeTeamBotIds = new Set<string>()
            const currentNameById = new Map<string, string>()
            let teamName = rem.teamId
            for (const bRow of teamBotRows) {
              const id = String(bRow.id)
              const name = String(bRow.name ?? id)
              activeTeamBotIds.add(id)
              currentNameById.set(id, name)
              if (id === rem.teamId) teamName = name
            }

            const projectedAssignees = assignees.map((a) => {
              const p = projectTeamCardAssignee(a.botId, a.nameAtAssign, currentNameById)
              return {
                botId: p.botId,
                displayName: p.displayName,
                mention: p.mention,
                deleted: p.deleted,
              }
            })

            const dueFormatted = formatLocalDateTimeWithZone(rem.occurrenceDueAt, tz)
            const offsetLabel = formatCardReminderOffsetLabel(rem.offsetMinutes)
            const summary = missed
              ? `Missed reminder (${offsetLabel}) for due ${dueFormatted}`
              : `Reminder (${offsetLabel}) for due ${dueFormatted}`

            // Deduplicated active bot recipients: watchers U assignees
            const botRecipientSet = new Set<string>()
            for (const w of watchers) {
              if (activeTeamBotIds.has(w.botId)) botRecipientSet.add(w.botId)
            }
            for (const a of assignees) {
              if (activeTeamBotIds.has(a.botId)) botRecipientSet.add(a.botId)
            }
            const botRecipients = [...botRecipientSet].sort(compareBinaryString)
            const sourceKey = `rem:${card.id}:${rem.occurrenceDueAt}:${rem.offsetMinutes}`

            for (const recipientBotId of botRecipients) {
              const deliveryRes = stmtInsertReminderDelivery.run(
                rem.teamId,
                card.id,
                rem.occurrenceDueAt,
                rem.offsetMinutes,
                'bot',
                recipientBotId,
                missed ? 1 : 0,
                input.nowMs,
              )
              if (Number(deliveryRes.changes ?? 0) === 0) continue

              const wakeItem: BotTeamCardWakeItem = {
                sourceKey,
                teamId: rem.teamId,
                boardId: board.id,
                boardName: board.name,
                columnId: card.columnId,
                columnName: colName,
                cardId: card.id,
                cardTitle: card.title,
                teamEventSeq: null,
                eventType: 'card.reminder',
                reasons: ['reminder'],
                at: input.nowMs,
                actor: {
                  kind: 'system',
                  botId: null,
                  displayName: 'Card reminder',
                  mention: null,
                  deleted: false,
                },
                card: {
                  cardId: card.id,
                  title: card.title,
                  boardId: board.id,
                  boardName: board.name,
                  columnId: card.columnId,
                  columnName: colName,
                  labels: labels.map((l) => ({ ...l })),
                  assignees: projectedAssignees,
                  dueAt: card.dueAt,
                  dueComplete: card.dueComplete,
                  recurrence: card.recurrence,
                  archived: card.archived,
                  version: card.version,
                },
                change: {
                  summary,
                  reminder: {
                    occurrenceDueAt: rem.occurrenceDueAt,
                    offsetMinutes: rem.offsetMinutes,
                    fireAt: rem.fireAt,
                    missed,
                    dueFormatted,
                    timezone: tz,
                    recurrence: card.recurrence,
                  },
                },
              }

              const existingNotif = stmtGetNotificationByKey.get(
                rem.teamId,
                recipientBotId,
                sourceKey,
              )
              if (!existingNotif) {
                stmtInsertNotification.run(
                  rem.teamId,
                  board.id,
                  card.id,
                  recipientBotId,
                  sourceKey,
                  null,
                  'card.reminder',
                  JSON.stringify(['reminder']),
                  JSON.stringify(wakeItem),
                  null,
                  null,
                  input.nowMs,
                )
                enqueuedBotSet.add(recipientBotId)
              }
            }

            // Owner recipient exact-once delivery
            const ownerRes = stmtInsertReminderDelivery.run(
              rem.teamId,
              card.id,
              rem.occurrenceDueAt,
              rem.offsetMinutes,
              'user',
              'owner',
              missed ? 1 : 0,
              input.nowMs,
            )
            if (Number(ownerRes.changes ?? 0) > 0) {
              ownerNotifications.push({
                notificationId: `card-rem:${card.id}:${rem.occurrenceDueAt}:${rem.offsetMinutes}`,
                teamId: rem.teamId,
                teamName,
                boardId: board.id,
                boardName: board.name,
                columnId: card.columnId,
                columnName: colName,
                cardId: card.id,
                cardTitle: card.title,
                occurrenceDueAt: rem.occurrenceDueAt,
                offsetMinutes: rem.offsetMinutes,
                fireAt: rem.fireAt,
                firedAt: input.nowMs,
                missed,
                dueFormatted,
                timezone: tz,
                recurrence: card.recurrence,
              })
            }
          }

          return {
            firedCount,
            cancelledCount,
            enqueuedRecipientBotIds: [...enqueuedBotSet].sort(compareBinaryString),
            ownerNotifications,
          }
        },
        'IMMEDIATE',
      )
    },
  }
}
