/**
 * Unit, replay, concurrency, authorization, migration, and MCP-bridge parity tests
 * for the Team-Scoped Cards / Boards app (issue #240).
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentModelInfo } from '../src/shared/agentChat'
import {
  BOT_BOARD_DEFAULT_COLUMN_NAMES,
  BOT_BOARD_MAX_COLUMNS,
  BOT_BOARD_MAX_LABELS,
  BOT_CARD_COLOR_TOKENS,
  BOT_CARD_MAX_LABELS,
  BOT_TEAM_CARD_EVENT_TYPES,
  BOT_TEAM_CARD_TOOL_NAMES,
  BOT_TEAM_MAX_BOARDS,
  BotTeamCardError,
  computeRelativeRank,
  formatTeamCardEventSummary,
  getBotCardLabelColorToken,
  pickDefaultBoardLabelColor,
  reconcileCardDetailRefresh,
  replayTeamCardEvents,
  resolveVerticalCardMoveAnchor,
  validateCardLabelIds,
  validateCardLabels,
  type BotTeamCardDetail,
  type BotTeamCardEvent,
  type BotTeamCardsLiveEventPayload,
} from '../src/shared/botCards'
import { renderBotAgentsMd } from '../src/shared/bots'
import type { AiBackend } from '../src/main/aiBackend'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb, type BotsDb } from '../src/main/botsDb'
import { createBotTeamCardsService } from '../src/main/botTeamCards'
import { registerTeamCardBotTools } from '../src/main/botTeamCardTools'
import { BotToolRegistry, defaultBotProfileIdentity } from '../src/main/botToolRegistry'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, hasColumn, openSqliteConnection } from '../src/main/db/sqlite'

const tempDirs: string[] = []
const closeables: Array<() => void> = []

async function makeTempDir(prefix = 'opengit-team-cards-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    try {
      close()
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  images: false,
}

function createMinimalBackend(): AiBackend {
  return {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [TEST_MODEL]
    },
    async listChatModels() {
      return [TEST_MODEL]
    },
    async resolveModel() {
      return TEST_MODEL
    },
    async complete() {
      throw new Error('not implemented')
    },
    async runReadOnlyTask() {
      throw new Error('not implemented')
    },
    async syncSettings() {},
    async createChatSession() {
      throw new Error('not implemented')
    },
    shutdown() {},
  }
}

function seedBot(
  db: BotsDb,
  input: { id: string; name: string; parentBotId?: string | null },
) {
  const now = 1_700_000_000_000
  db.insertBot({
    id: input.id,
    name: input.name,
    parentBotId: input.parentBotId ?? null,
    createdAt: now,
    updatedAt: now,
    about: `${input.name} role`,
    model: null,
    reasoningEffort: 'medium',
    settings: { showThinkingAndTools: false },
    piSessionFile: null,
    greeted: false,
    lastMessage: '',
    lastMessageAt: null,
    unread: 0,
  })
  return db.getBot(input.id)!
}

async function createTestHarness() {
  const dir = await makeTempDir()
  const dbPath = path.join(dir, 'bots.sqlite')
  const db = openBotsDb(dbPath)
  closeables.push(() => db.close())

  const leaderA = seedBot(db, { id: 'leader-alpha', name: 'Leader Alpha' })
  const memberA1 = seedBot(db, {
    id: 'worker-qa',
    name: 'QA Helper',
    parentBotId: leaderA.id,
  })
  const memberA2 = seedBot(db, {
    id: 'worker-dev',
    name: 'Dev Helper',
    parentBotId: leaderA.id,
  })

  const leaderB = seedBot(db, { id: 'leader-beta', name: 'Leader Beta' })
  const memberB1 = seedBot(db, {
    id: 'worker-beta',
    name: 'Beta Worker',
    parentBotId: leaderB.id,
  })

  let tick = 1_700_000_100_000
  const events: BotTeamCardsLiveEventPayload[] = []
  const service = createBotTeamCardsService({
    getDb: () => db,
    now: () => (tick += 100),
    onEvent: (ev) => events.push(ev),
  })

  const registry = new BotToolRegistry()
  registerTeamCardBotTools(registry, { teamCards: service })

  return {
    db,
    dbPath,
    service,
    registry,
    events,
    leaderA,
    memberA1,
    memberA2,
    leaderB,
    memberB1,
  }
}

async function invokeTool(
  registry: BotToolRegistry,
  botId: string,
  toolName: string,
  args: Record<string, unknown> = {},
) {
  const tool = registry.get(toolName)
  if (!tool || tool.kind !== 'custom') throw new Error(`Custom tool ${toolName} not registered`)
  return tool.tool.handler(
    {
      actor: { kind: 'bot', botId },
      botId,
      profileIdentity: defaultBotProfileIdentity(),
      emit: () => {},
    },
    args,
  )
}

describe('Team Cards / Boards domain, replay, concurrency, authorization, and tools (#240)', () => {
  it('replays all runtime event types deterministically and matches live SQLite projection tables identically', async () => {
    const { db, service, leaderA, memberA1, memberA2, events } = await createTestHarness()
    const leaderCaller = { kind: 'bot' as const, callerBotId: leaderA.id }
    const memberCaller = { kind: 'bot' as const, callerBotId: memberA1.id }
    const userCaller = { kind: 'user' as const, teamId: leaderA.id, userName: 'Ada' }

    const teamSeqBefore = db.getTeamLatestSeq(leaderA.id)

    // 1. board.created (creates default To do, Doing, Done)
    const boardDetail = service.createBoard(leaderCaller, {
      name: 'Release v2',
      description: 'Core release board',
      color: 'blue',
    })
    expect(boardDetail.columns.map((c) => c.name)).toEqual([...BOT_BOARD_DEFAULT_COLUMN_NAMES])
    expect(boardDetail.board.version).toBe(1)

    const [todoCol, doingCol, doneCol] = boardDetail.columns

    // 2. board.updated
    const updatedBoard = service.updateBoard(leaderCaller, boardDetail.board.id, {
      name: 'Release v2.0',
      description: 'Updated description',
      color: 'teal',
      expectedVersion: boardDetail.board.version,
    })
    expect(updatedBoard.version).toBe(2)

    // 3. column.created (placed before Done)
    const reviewCol = service.createColumn(leaderCaller, boardDetail.board.id, {
      name: 'In Review',
      color: 'purple',
      beforeId: doneCol.id,
      expectedVersion: updatedBoard.version,
    })
    expect(reviewCol.name).toBe('In Review')

    // 4. column.updated
    const renamedCol = service.updateColumn(leaderCaller, reviewCol.id, {
      name: 'Code Review',
      color: 'indigo',
      expectedVersion: reviewCol.version,
    })
    expect(renamedCol.name).toBe('Code Review')

    // 5. column.moved (move Code Review to start)
    const afterColMove = service.moveColumn(leaderCaller, renamedCol.id, {
      position: 'start',
      expectedVersion: updatedBoard.version + 1,
    })
    expect(afterColMove.columns.map((c) => c.id)).toEqual([
      renamedCol.id,
      todoCol.id,
      doingCol.id,
      doneCol.id,
    ])

    // 6. column.archived + 7. column.restored (empty column)
    const archivedCol = service.setColumnArchived(leaderCaller, renamedCol.id, {
      archived: true,
      expectedVersion: afterColMove.columns[0].version,
    })
    expect(archivedCol.archived).toBe(true)
    const restoredCol = service.setColumnArchived(leaderCaller, renamedCol.id, {
      archived: false,
      expectedVersion: archivedCol.version,
    })
    expect(restoredCol.archived).toBe(false)

    // 7b. Board labels: label.created, label.updated, label.deleted (board.version unchanged!)
    const boardVersionBeforeLabels = service.getBoard(leaderCaller, boardDetail.board.id).board.version
    const lblBackend = service.createLabel(leaderCaller, boardDetail.board.id, {
      name: 'backend',
      color: 'blue',
    })
    const lblP1 = service.createLabel(leaderCaller, boardDetail.board.id, {
      name: 'P1',
      color: 'red',
    })
    const lblSqlite = service.createLabel(leaderCaller, boardDetail.board.id, {
      name: 'sqlite',
      color: 'green',
    })
    const lblTemp = service.createLabel(leaderCaller, boardDetail.board.id, {
      name: 'temp',
    })
    const lblTempUpdated = service.updateLabel(leaderCaller, lblTemp.id, {
      name: 'temporary',
      color: 'amber',
      expectedVersion: lblTemp.version,
    })
    expect(lblTempUpdated.version).toBe(2)
    expect(service.getBoard(leaderCaller, boardDetail.board.id).board.version).toBe(
      boardVersionBeforeLabels,
    )

    // 8. card.created (by sub-bot member with board labelIds + @slug assignee)
    const card1 = service.createCard(memberCaller, {
      boardId: boardDetail.board.id,
      columnId: todoCol.id,
      title: 'Implement event log',
      description: '## Details\n\nWrite `bot_team_card_events`.',
      labelIds: [lblBackend.id, lblP1.id, lblTempUpdated.id],
      assigneeBotIds: ['@qa-helper', memberA2.id],
    })
    expect(card1.assignees.map((a) => a.botId).sort()).toEqual([memberA1.id, memberA2.id].sort())
    expect(card1.assignees.find((a) => a.botId === memberA1.id)?.mention).toBe('@qa-helper')
    expect(card1.labels.map((l) => l.name)).toEqual(['backend', 'P1', 'temporary'])

    // Deleting lblTemp detaches it from card1, bumps card1 version, and emits 1 board-scoped live event
    const liveCountBeforeDelete = events.length
    const deletedRes = service.deleteLabel(leaderCaller, lblTempUpdated.id, {
      expectedVersion: lblTempUpdated.version,
    })
    expect(deletedRes.affectedCardIds).toEqual([card1.id])
    expect(events.length).toBe(liveCountBeforeDelete + 1)
    expect(events.at(-1)?.type).toBe('label.deleted')
    expect(events.at(-1)?.cardId).toBeNull()

    const card1AfterDelete = service.getCard(leaderCaller, card1.id)
    expect(card1AfterDelete.version).toBe(2)
    expect(card1AfterDelete.labels.map((l) => l.id)).toEqual([lblBackend.id, lblP1.id])

    const card2 = service.createCard(userCaller, {
      boardId: boardDetail.board.id,
      columnId: todoCol.id,
      title: 'Build Boards UI',
      position: 'start',
    })

    // 9. card.updated (labels via legacy case-insensitive names + assignees delta)
    const card1Updated = service.updateCard(memberCaller, card1.id, {
      title: 'Implement event log & projections',
      labels: ['BACKEND', 'sqlite'],
      removeAssigneeBotIds: [memberA2.id],
      expectedVersion: card1AfterDelete.version,
    })
    expect(card1Updated.version).toBe(3)
    expect(card1Updated.labels).toEqual([
      { id: lblBackend.id, name: 'backend', color: 'blue' },
      { id: lblSqlite.id, name: 'sqlite', color: 'green' },
    ])
    expect(card1Updated.assignees.map((a) => a.botId)).toEqual([memberA1.id])

    // 10. card.moved (cross-column)
    const card1Moved = service.moveCard(memberCaller, card1.id, {
      columnId: doingCol.id,
      position: 'end',
      expectedVersion: card1Updated.version,
    })
    expect(card1Moved.columnId).toBe(doingCol.id)

    // 11. card.watch_added + card.watch_removed (do not bump card version or emit notifications)
    const verBeforeWatch = card1Moved.version
    const watched = service.watchCard(memberCaller, card1.id)
    expect(watched.changed).toBe(true)
    expect(watched.card.version).toBe(verBeforeWatch)
    expect(watched.card.isWatching).toBe(true)
    expect(watched.card.watchers.map((w) => w.botId)).toEqual([memberA1.id])
    const unwatched = service.unwatchCard(memberCaller, card1.id)
    expect(unwatched.changed).toBe(true)
    expect(unwatched.card.version).toBe(verBeforeWatch)
    expect(unwatched.card.isWatching).toBe(false)
    expect(unwatched.card.watchers).toEqual([])

    // 12. comment.added (by bot and by human user)
    service.addComment(memberCaller, card1.id, { body: 'Event schema merged.' })
    service.addComment(userCaller, card1.id, { body: 'Looks great!' })

    // 12. card.archived + 13. card.restored
    const card2Archived = service.setCardArchived(memberCaller, card2.id, {
      archived: true,
      expectedVersion: card2.version,
    })
    expect(card2Archived.archived).toBe(true)
    const card2Restored = service.setCardArchived(memberCaller, card2.id, {
      archived: false,
      expectedVersion: card2Archived.version,
    })
    expect(card2Restored.archived).toBe(false)

    // 14. board.archived + 15. board.restored
    const latestBoard = service.getBoard(leaderCaller, boardDetail.board.id)
    const boardArchived = service.setBoardArchived(leaderCaller, boardDetail.board.id, {
      archived: true,
      expectedVersion: latestBoard.board.version,
    })
    expect(boardArchived.archived).toBe(true)
    const boardRestored = service.setBoardArchived(leaderCaller, boardDetail.board.id, {
      archived: false,
      expectedVersion: boardArchived.version,
    })
    expect(boardRestored.archived).toBe(false)

    // Verify all runtime event types (every event type except migration-only `board.labels_migrated`) were recorded
    const allEvents = db.teamCards.listAllEvents(leaderA.id)
    const recordedTypes = new Set(allEvents.map((e) => e.type))
    for (const expectedType of BOT_TEAM_CARD_EVENT_TYPES) {
      if (expectedType === 'board.labels_migrated') continue
      expect(recordedTypes.has(expectedType), `missing event type ${expectedType}`).toBe(true)
    }

    // Verify exact live projection === pure replayTeamCardEvents(allEvents)
    const liveSnapshot = db.teamCards.readProjectionSnapshot(leaderA.id)
    const replayed = replayTeamCardEvents(allEvents)
    expect(liveSnapshot).toEqual(replayed)

    // Verify rebuildProjectionsFromEvents reproduces identical state
    db.teamCards.rebuildProjectionsFromEvents(leaderA.id)
    expect(db.teamCards.readProjectionSnapshot(leaderA.id)).toEqual(replayed)

    // Verify zero bot_team_events chat rows were created by card/label mutations!
    expect(db.getTeamLatestSeq(leaderA.id)).toBe(teamSeqBefore)

    // Verify latest broadcast event carries the highest committed seq
    expect(events.at(-1)?.seq).toBe(allEvents.at(-1)?.seq)
  })

  it('enforces archive/restore invariants (last active column, non-empty column, restoring card from archived column)', async () => {
    const { service, leaderA } = await createTestHarness()
    const leaderCaller = { kind: 'bot' as const, callerBotId: leaderA.id }

    const board = service.createBoard(leaderCaller, { name: 'Invariants' })
    const [todo, doing, done] = board.columns

    const card = service.createCard(leaderCaller, {
      boardId: board.board.id,
      columnId: todo.id,
      title: 'Blocker card',
    })

    // Reject archiving a column that still contains active cards
    expect(() =>
      service.setColumnArchived(leaderCaller, todo.id, { archived: true }),
    ).toThrowError(BotTeamCardError)
    try {
      service.setColumnArchived(leaderCaller, todo.id, { archived: true })
    } catch (err) {
      expect((err as BotTeamCardError).code).toBe('column_not_empty')
    }

    // Archive the card -> now archiving its column succeeds
    const archivedCard = service.setCardArchived(leaderCaller, card.id, { archived: true })
    service.setColumnArchived(leaderCaller, todo.id, { archived: true })

    // Restoring card whose original column is archived fails without columnId override
    try {
      service.setCardArchived(leaderCaller, archivedCard.id, { archived: false })
      expect.unreachable('should fail when original column is archived')
    } catch (err) {
      expect(err).toBeInstanceOf(BotTeamCardError)
      expect((err as BotTeamCardError).code).toBe('column_archived')
    }

    // Restoring card WITH active columnId override succeeds!
    const restored = service.setCardArchived(leaderCaller, archivedCard.id, {
      archived: false,
      columnId: doing.id,
    })
    expect(restored.archived).toBe(false)
    expect(restored.columnId).toBe(doing.id)

    // Archive Done (empty) -> Doing is now the only active column; archiving Doing fails (last_active_column)
    service.setCardArchived(leaderCaller, restored.id, { archived: true })
    service.setColumnArchived(leaderCaller, done.id, { archived: true })
    try {
      service.setColumnArchived(leaderCaller, doing.id, { archived: true })
      expect.unreachable('should reject archiving last active column')
    } catch (err) {
      expect(err).toBeInstanceOf(BotTeamCardError)
      expect((err as BotTeamCardError).code).toBe('last_active_column')
    }
  })

  it('rejects stale expectedVersion atomically with zero partial events and handles relative rank rebalancing', async () => {
    const { db, service, leaderA } = await createTestHarness()
    const leaderCaller = { kind: 'bot' as const, callerBotId: leaderA.id }

    const board = service.createBoard(leaderCaller, { name: 'Concurrency' })
    const todo = board.columns[0]
    const cardA = service.createCard(leaderCaller, {
      boardId: board.board.id,
      columnId: todo.id,
      title: 'Card A',
    })
    const cardB = service.createCard(leaderCaller, {
      boardId: board.board.id,
      columnId: todo.id,
      title: 'Card B',
    })

    const updatedA = service.updateCard(leaderCaller, cardA.id, {
      title: 'Card A v2',
      expectedVersion: 1,
    })
    expect(updatedA.version).toBe(2)

    const seqBeforeConflict = db.teamCards.getLatestSeq(leaderA.id)
    try {
      service.updateCard(leaderCaller, cardA.id, {
        title: 'Stale write',
        expectedVersion: 1,
      })
      expect.unreachable('should reject stale expectedVersion')
    } catch (err) {
      expect(err).toBeInstanceOf(BotTeamCardError)
      const cardErr = err as BotTeamCardError
      expect(cardErr.code).toBe('version_conflict')
      expect(cardErr.conflict?.currentVersion).toBe(2)
      expect(cardErr.conflict?.expectedVersion).toBe(1)
    }
    expect(db.teamCards.getLatestSeq(leaderA.id)).toBe(seqBeforeConflict)

    // Reject self-anchor and conflicting anchors
    expect(
      computeRelativeRank({
        siblings: [{ id: 'a', rank: 1024 }],
        movingId: 'a',
        anchor: { beforeId: 'a' },
      }).ok,
    ).toBe(false)
    expect(
      computeRelativeRank({
        siblings: [
          { id: 'a', rank: 1024 },
          { id: 'b', rank: 2048 },
        ],
        anchor: { beforeId: 'a', afterId: 'b' },
      }).ok,
    ).toBe(false)

    // Repeated narrow insertions between Card A and Card B force rank rebalancing while preserving exact order & replay parity
    let anchorId = cardB.id
    const insertedIds: string[] = []
    for (let i = 0; i < 16; i++) {
      const c = service.createCard(leaderCaller, {
        boardId: board.board.id,
        columnId: todo.id,
        title: `Mid ${i}`,
        beforeId: anchorId,
      })
      insertedIds.unshift(c.id)
      anchorId = c.id
    }
    const finalBoard = service.getBoard(leaderCaller, board.board.id)
    const finalOrder = finalBoard.columns[0].cards.map((c) => c.id)
    expect(finalOrder).toEqual([cardA.id, ...insertedIds, cardB.id])
    expect(db.teamCards.readProjectionSnapshot(leaderA.id)).toEqual(
      replayTeamCardEvents(db.teamCards.listAllEvents(leaderA.id)),
    )
  })

  it('enforces team isolation, leader-only board/column/label permissions, non-spoofable actor attribution, and all 22 tools', async () => {
    const { registry, leaderA, memberA1, leaderB, memberB1 } = await createTestHarness()

    // Verify exact 22 tools registered with required metadata
    expect(BOT_TEAM_CARD_TOOL_NAMES).toHaveLength(22)
    for (const name of BOT_TEAM_CARD_TOOL_NAMES) {
      const tool = registry.get(name)
      expect(tool, `missing tool ${name}`).toBeDefined()
      expect(tool!.category).toBe('communication')
      expect(tool!.scope).toBe('bot')
      expect(tool!.botEligible).toBe(true)
      expect(tool!.workflowEligible).toBe(false)
      expect(tool!.approval).toBe('none')
    }
    // Verify read-only vs mutating flags
    const readTools = new Set([
      'list_team_boards',
      'get_team_board',
      'list_team_cards',
      'get_team_card',
      'get_team_card_history',
    ])
    for (const name of BOT_TEAM_CARD_TOOL_NAMES) {
      const tool = registry.get(name)!
      if (readTools.has(name)) {
        expect(tool.readOnlySafe).toBe(true)
        expect(tool.mutating).toBe(false)
      } else {
        expect(tool.readOnlySafe).toBe(false)
        expect(tool.mutating).toBe(true)
      }
    }

    // Leader creates board & board label
    const createRes = await invokeTool(registry, leaderA.id, 'create_team_board', {
      name: 'Alpha Board',
      color: 'green',
    })
    expect(createRes.isError).toBeFalsy()
    const createdBoardId = (createRes.details as { board: { id: string } }).board.id
    const todoColId = (createRes.details as { columns: Array<{ id: string }> }).columns[0].id

    const qaLabelRes = await invokeTool(registry, leaderA.id, 'create_team_label', {
      boardId: createdBoardId,
      name: 'qa',
      color: 'teal',
    })
    expect(qaLabelRes.isError).toBeFalsy()
    const qaLabelId = (qaLabelRes.details as { id: string }).id

    // Non-leader sub-bot CANNOT manage boards/columns/labels
    for (const [toolName, args] of [
      ['create_team_board', { name: 'Unauthorized' }],
      ['update_team_board', { boardId: createdBoardId, name: 'Hacked' }],
      ['set_team_board_archived', { boardId: createdBoardId, archived: true }],
      ['create_team_column', { boardId: createdBoardId, name: 'Nope' }],
      ['update_team_column', { columnId: todoColId, name: 'Nope' }],
      ['move_team_column', { columnId: todoColId, position: 'end' }],
      ['set_team_column_archived', { columnId: todoColId, archived: true }],
      ['create_team_label', { boardId: createdBoardId, name: 'Nope' }],
      ['update_team_label', { labelId: qaLabelId, name: 'Nope' }],
      ['delete_team_label', { labelId: qaLabelId }],
    ] as const) {
      const res = await invokeTool(registry, memberA1.id, toolName, args as Record<string, unknown>)
      expect(res.isError).toBe(true)
      expect((res.details as { code?: string })?.code).toBe('forbidden')
    }

    // Sub-bot CAN read boards and create/update/comment on cards using board labels
    const cardRes = await invokeTool(registry, memberA1.id, 'create_team_card', {
      boardId: createdBoardId,
      columnId: todoColId,
      title: 'Sub-bot task',
      description: 'Full markdown body',
      labelIds: [qaLabelId],
      assigneeBotIds: ['@qa-helper'],
    })
    expect(cardRes.isError).toBeFalsy()
    const cardId = (cardRes.details as { id: string }).id

    // get_team_board includes board labels in creation order and omits full description
    const boardRead = await invokeTool(registry, memberA1.id, 'get_team_board', {
      boardId: createdBoardId,
    })
    expect(boardRead.isError).toBeFalsy()
    const boardReadDetails = boardRead.details as {
      labels: Array<{ id: string; name: string; color: string }>
      columns: Array<{ cards: Array<Record<string, unknown>> }>
    }
    expect(boardReadDetails.labels).toHaveLength(1)
    expect(boardReadDetails.labels[0]).toMatchObject({ id: qaLabelId, name: 'qa', color: 'teal' })
    const compactCard = boardReadDetails.columns[0].cards[0]
    expect(compactCard.hasDescription).toBe(true)
    expect('description' in compactCard).toBe(false)
    expect(compactCard.labels).toEqual([{ id: qaLabelId, name: 'qa', color: 'teal' }])

    // Foreign team leader and foreign team member get generic not_found with zero data leakage
    for (const outsiderId of [leaderB.id, memberB1.id]) {
      const bRes = await invokeTool(registry, outsiderId, 'get_team_board', {
        boardId: createdBoardId,
      })
      expect(bRes.isError).toBe(true)
      expect((bRes.details as { code?: string })?.code).toBe('not_found')

      const cRes = await invokeTool(registry, outsiderId, 'get_team_card', { cardId })
      expect(cRes.isError).toBe(true)
      expect((cRes.details as { code?: string })?.code).toBe('not_found')

      const mRes = await invokeTool(registry, outsiderId, 'add_team_card_comment', {
        cardId,
        body: 'Intrusion',
      })
      expect(mRes.isError).toBe(true)
      expect((mRes.details as { code?: string })?.code).toBe('not_found')

      // Foreign labelId filter returns empty results with zero leakage
      const lRes = await invokeTool(registry, outsiderId, 'list_team_cards', {
        labelId: qaLabelId,
      })
      expect(lRes.isError).toBeFalsy()
      expect((lRes.details as { cards: unknown[] }).cards).toEqual([])
    }

    // Card history records canonical actorBotId from ctx.botId (memberA1)
    const histRes = await invokeTool(registry, leaderA.id, 'get_team_card_history', { cardId })
    expect(histRes.isError).toBeFalsy()
    const histEvents = (histRes.details as { events: Array<{ actor: { botId: string | null; mention: string | null } }> }).events
    expect(histEvents).toHaveLength(1)
    expect(histEvents[0].actor.botId).toBe(memberA1.id)
    expect(histEvents[0].actor.mention).toBe('@qa-helper')
  })

  it('preserves deleted sub-bot history & (deleted) assignees without blocking edits, and cascades on team leader delete', async () => {
    const { db, service, leaderA, memberA1, memberA2 } = await createTestHarness()
    const leaderCaller = { kind: 'bot' as const, callerBotId: leaderA.id }
    const memberCaller = { kind: 'bot' as const, callerBotId: memberA1.id }

    const board = service.createBoard(leaderCaller, { name: 'Lifecycle' })
    const card = service.createCard(memberCaller, {
      boardId: board.board.id,
      columnId: board.columns[0].id,
      title: 'Assigned to QA',
      assigneeBotIds: [memberA1.id],
    })
    service.addComment(memberCaller, card.id, { body: 'Working on this.' })

    // Delete sub-bot memberA1
    db.deleteBot(memberA1.id)

    // Reading card shows deleted assignee snapshot cleanly
    const afterSubDelete = service.getCard(leaderCaller, card.id)
    expect(afterSubDelete.assignees).toHaveLength(1)
    expect(afterSubDelete.assignees[0]).toMatchObject({
      botId: memberA1.id,
      displayName: 'QA Helper',
      deleted: true,
    })
    expect(afterSubDelete.comments[0].author).toMatchObject({
      botId: memberA1.id,
      displayName: 'QA Helper',
      deleted: true,
    })

    // Unrelated card edits are NOT blocked by the deleted assignee
    const edited = service.updateCard(leaderCaller, card.id, {
      title: 'Still editable after assignee deleted',
      expectedVersion: afterSubDelete.version,
    })
    expect(edited.title).toBe('Still editable after assignee deleted')
    expect(edited.assignees[0].deleted).toBe(true)

    // Adding a live member while keeping the deleted assignee also works
    const edited2 = service.updateCard(leaderCaller, card.id, {
      addAssigneeBotIds: [memberA2.id],
      expectedVersion: edited.version,
    })
    expect(edited2.assignees.map((a) => a.botId).sort()).toEqual([memberA1.id, memberA2.id].sort())

    // Deleting team leader cascades ALL card events and projection rows!
    db.deleteBot(leaderA.id)
    expect(db.teamCards.listAllEvents(leaderA.id)).toEqual([])
    expect(db.teamCards.listBoards(leaderA.id, { includeArchived: true })).toEqual([])
  })

  it('enforces validation bounds, color tokens, and degraded-DB guards', async () => {
    const { service, leaderA } = await createTestHarness()
    const leaderCaller = { kind: 'bot' as const, callerBotId: leaderA.id }

    // Reject arbitrary hex colors (strict CSP palette tokens only)
    expect(() =>
      service.createBoard(leaderCaller, { name: 'Bad Color', color: '#ff0000' as never }),
    ).toThrow(/palette/i)

    // Valid palette tokens & deterministic label color tokens
    for (const token of BOT_CARD_COLOR_TOKENS) {
      expect(getBotCardLabelColorToken(`label-${token}`)).toBeTruthy()
    }

    const board = service.createBoard(leaderCaller, { name: 'Bounds' })
    // Reject > 20 labels per card (using real board label IDs)
    const createdLabelIds: string[] = []
    for (let i = 0; i < BOT_CARD_MAX_LABELS + 1; i++) {
      createdLabelIds.push(
        service.createLabel(leaderCaller, board.board.id, { name: `lbl-${i}` }).id,
      )
    }
    expect(() =>
      service.createCard(leaderCaller, {
        boardId: board.board.id,
        columnId: board.columns[0].id,
        title: 'Labels overflow',
        labelIds: createdLabelIds,
      }),
    ).toThrow(/at most 20 labels/i)

    // Max active labels per board (50)
    for (let i = createdLabelIds.length; i < BOT_BOARD_MAX_LABELS; i++) {
      service.createLabel(leaderCaller, board.board.id, { name: `lbl-${i}` })
    }
    expect(() =>
      service.createLabel(leaderCaller, board.board.id, { name: 'Overflow Label' }),
    ).toThrow(/maximum of 50 labels/i)

    // Max active columns (30)
    for (let i = 3; i < BOT_BOARD_MAX_COLUMNS; i++) {
      service.createColumn(leaderCaller, board.board.id, { name: `Col ${i + 1}` })
    }
    expect(() =>
      service.createColumn(leaderCaller, board.board.id, { name: 'Overflow Col' }),
    ).toThrow(/maximum of 30/i)

    // Max active boards (50)
    for (let i = 1; i < BOT_TEAM_MAX_BOARDS; i++) {
      service.createBoard(leaderCaller, { name: `Board ${i + 1}` })
    }
    expect(() =>
      service.createBoard(leaderCaller, { name: 'Overflow Board' }),
    ).toThrow(/maximum of 50/i)

    // Degraded DB mode: reads report degraded cleanly; writes fail with code 'degraded'
    const degradedService = createBotTeamCardsService({ getDb: () => null })
    const listRes = degradedService.listBoards({ kind: 'user', teamId: leaderA.id })
    expect(listRes.degraded).toBe(true)
    expect(listRes.boards).toEqual([])
    try {
      degradedService.createBoard({ kind: 'user', teamId: leaderA.id }, { name: 'Fail' })
      expect.unreachable('should fail in degraded mode')
    } catch (err) {
      expect(err).toBeInstanceOf(BotTeamCardError)
      expect((err as BotTeamCardError).code).toBe('degraded')
    }
  })

  it('registers all 22 tools in workspace sharedCatalog (CLI MCP bridge) and keeps AGENTS.md <= 275 words', async () => {
    const dir = await makeTempDir()
    const sharedCatalog = new BotToolRegistry()
    const botsMgr = createBotsApi({
      backend: createMinimalBackend(),
      dataDir: () => dir,
      toolCatalog: sharedCatalog,
    })
    closeables.push(() => botsMgr.shutdown())

    const mcpEligibleNames = new Set(
      sharedCatalog.list({ botEligible: true }).map((t) => t.name),
    )
    const workflowEligibleNames = new Set(
      sharedCatalog.list({ workflowEligible: true }).map((t) => t.name),
    )
    for (const name of BOT_TEAM_CARD_TOOL_NAMES) {
      expect(mcpEligibleNames.has(name), `MCP bridge missing ${name}`).toBe(true)
      expect(workflowEligibleNames.has(name), `Workflow must exclude ${name}`).toBe(false)
    }

    // AGENTS.md pointer fits cleanly inside the 275-word Pi static guidance cap
    const piMd = renderBotAgentsMd({
      id: 'leader-1',
      name: 'Team Leader',
      createdAt: Date.UTC(2027, 0, 1),
      about: 'Leads the team.',
    })
    expect(piMd).toContain('list_team_boards')
    const guidanceStart = piMd.indexOf('## Conversation history and rules')
    const words = piMd.slice(guidanceStart).trim().split(/\s+/).filter(Boolean)
    expect(words.length).toBeLessThanOrEqual(275)
  })

  it('upgrades a real v37 bots.sqlite database cleanly to v41', async () => {
    expect(BOTS_SCHEMA_VERSION).toBe(43)
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'v37.sqlite')

    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'bots',
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 37),
    })
    raw
      .prepare(
        `INSERT INTO bots (
          id, name, parent_bot_id, group_id, created_at, updated_at, about, instructions,
          backend, model, reasoning_effort, settings, mcp_servers, pi_session_file, greeted, unread, pinned,
          avatar_kind, avatar_color, avatar_emoji, avatar_image_version
        ) VALUES (?, ?, NULL, NULL, 100, 100, 'About', '', 'pi', NULL, 'medium', '{}', '[]', NULL, 0, 0, 0, 'emoji', 'blue', '🤖', NULL)`,
      )
      .run('existing-leader', 'Existing Leader')
    raw.close()

    const upgraded = openBotsDb(dbPath)
    closeables.push(() => upgraded.close())
    expect(upgraded.getSchemaVersion()).toBe(43)
    expect(upgraded.getBot('existing-leader')?.name).toBe('Existing Leader')

    const svc = createBotTeamCardsService({ getDb: () => upgraded })
    const board = svc.createBoard({ kind: 'user', teamId: 'existing-leader' }, { name: 'Migrated Board' })
    expect(board.columns).toHaveLength(3)
    expect(board.labels).toEqual([])
  })

  it('sorts same-millisecond comments by createdAt then id identically to SQLite projections (finding #1)', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'same-ms-comments.sqlite')
    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    const leader = seedBot(db, { id: 'leader-same-ms', name: 'Leader' })

    // Fixed clock so multiple comments land on the exact same millisecond timestamp
    const fixedNow = 1_700_000_555_555
    const svc = createBotTeamCardsService({ getDb: () => db, now: () => fixedNow })
    const caller = { kind: 'bot' as const, callerBotId: leader.id }

    const board = svc.createBoard(caller, { name: 'Same-ms Board' })
    const card = svc.createCard(caller, {
      boardId: board.board.id,
      columnId: board.columns[0].id,
      title: 'Concurrent Comments',
    })

    // Add several comments on the exact same timestamp; random IDs will often sort out of insertion order
    for (let i = 0; i < 8; i++) {
      svc.addComment(caller, card.id, { body: `Comment ${i}` })
    }
    const liveEvents = db.teamCards.listAllEvents(leader.id)
    expect(db.teamCards.readProjectionSnapshot(leader.id)).toEqual(replayTeamCardEvents(liveEvents))

    // Explicit deterministic reverse-ID same-timestamp test against replayTeamCardEvents
    const syntheticEvents: BotTeamCardEvent[] = [
      {
        teamId: leader.id,
        seq: 1,
        type: 'board.created',
        actorKind: 'bot',
        actorBotId: leader.id,
        actorNameAtEvent: 'Leader',
        boardId: 'brd-1',
        columnId: null,
        cardId: null,
        payload: {
          name: 'B',
          description: '',
          color: null,
          columns: [{ id: 'col-1', name: 'To do', rank: 1024, color: null }],
        },
        at: fixedNow,
      },
      {
        teamId: leader.id,
        seq: 2,
        type: 'card.created',
        actorKind: 'bot',
        actorBotId: leader.id,
        actorNameAtEvent: 'Leader',
        boardId: 'brd-1',
        columnId: 'col-1',
        cardId: 'crd-1',
        payload: { title: 'C', description: '', labels: [], assignees: [], rank: 1024 },
        at: fixedNow,
      },
      {
        teamId: leader.id,
        seq: 3,
        type: 'comment.added',
        actorKind: 'bot',
        actorBotId: leader.id,
        actorNameAtEvent: 'Leader',
        boardId: 'brd-1',
        columnId: 'col-1',
        cardId: 'crd-1',
        payload: { commentId: 'cmt-zzzz', body: 'Inserted first, sorts second' },
        at: fixedNow,
      },
      {
        teamId: leader.id,
        seq: 4,
        type: 'comment.added',
        actorKind: 'bot',
        actorBotId: leader.id,
        actorNameAtEvent: 'Leader',
        boardId: 'brd-1',
        columnId: 'col-1',
        cardId: 'crd-1',
        payload: { commentId: 'cmt-aaaa', body: 'Inserted second, sorts first' },
        at: fixedNow,
      },
    ]
    const replayed = replayTeamCardEvents(syntheticEvents)
    expect(replayed.comments['crd-1'].map((c) => c.id)).toEqual(['cmt-aaaa', 'cmt-zzzz'])
  })

  it('preserves unsaved edits and base expectedVersion on live refresh, and resolves vertical moves over visibleCards (findings #2, #4, #5)', async () => {
    const { service, leaderA } = await createTestHarness()
    const leaderCaller = { kind: 'bot' as const, callerBotId: leaderA.id }

    const board = service.createBoard(leaderCaller, { name: 'UI Helpers' })
    const [todo, doing] = board.columns
    const cardA = service.createCard(leaderCaller, {
      boardId: board.board.id,
      columnId: todo.id,
      title: 'Alpha',
    })
    const cardHidden = service.createCard(leaderCaller, {
      boardId: board.board.id,
      columnId: todo.id,
      title: 'Hidden Middle',
    })
    const cardB = service.createCard(leaderCaller, {
      boardId: board.board.id,
      columnId: todo.id,
      title: 'Alpha Two',
    })

    // Finding #2: live refresh while editing must NOT overwrite unsaved drafts or editBaseVersion,
    // while pruning any live-deleted board label IDs from cardLabelIdsDraft!
    const lblKeep = service.createLabel(leaderCaller, board.board.id, { name: 'Keep', color: 'blue' })
    const lblDelete = service.createLabel(leaderCaller, board.board.id, { name: 'RemoveMe', color: 'red' })
    const remoteUpdated: BotTeamCardDetail = service.updateCard(leaderCaller, cardA.id, {
      title: 'Alpha Remote v2',
      description: 'Updated remotely',
      expectedVersion: 1,
    })
    const unsavedDraft = {
      title: 'My Unsaved Draft Title',
      description: 'Unsaved markdown draft',
      labelIds: [lblKeep.id, lblDelete.id],
      assigneeBotIds: [leaderA.id],
      dueLocalInput: '2027-05-10T14:30',
      dueComplete: false,
      recurrenceFrequency: 'weekly' as const,
      recurrenceInterval: '2',
      reminders: [15, 60],
    }
    const whileEditing = reconcileCardDetailRefresh({
      incoming: remoteUpdated,
      editing: true,
      currentDraft: unsavedDraft,
      editBaseVersion: 1,
      validBoardLabelIds: new Set([lblKeep.id]),
    })
    expect(whileEditing.draft).toEqual({
      ...unsavedDraft,
      labelIds: [lblKeep.id],
    })
    expect(whileEditing.editBaseVersion).toBe(1)
    expect(whileEditing.remoteChangedWhileEditing).toBe(true)
    expect(whileEditing.cardDetail.version).toBe(2)

    // Saving with preserved editBaseVersion=1 MUST still fail with version_conflict
    expect(() =>
      service.updateCard(leaderCaller, cardA.id, {
        title: whileEditing.draft.title,
        expectedVersion: whileEditing.editBaseVersion!,
      }),
    ).toThrow(BotTeamCardError)

    // Non-editing live refresh updates detail & drafts normally
    const whileViewing = reconcileCardDetailRefresh({
      incoming: remoteUpdated,
      editing: false,
      currentDraft: unsavedDraft,
      editBaseVersion: null,
      validBoardLabelIds: new Set([lblKeep.id]),
    })
    expect(whileViewing.draft.title).toBe('Alpha Remote v2')
    expect(whileViewing.draft.labelIds).toEqual([])
    expect(whileViewing.editBaseVersion).toBeNull()
    expect(whileViewing.remoteChangedWhileEditing).toBe(false)

    // Finding #4: moveColumn with includeArchived: true preserves archived columns and cards
    service.setCardArchived(leaderCaller, cardHidden.id, { archived: true })
    const movedBoard = service.moveColumn(leaderCaller, doing.id, {
      beforeId: todo.id,
      includeArchived: true,
    })
    expect(movedBoard.columns[0].id).toBe(doing.id)
    expect(movedBoard.archivedCards.map((c) => c.id)).toContain(cardHidden.id)

    // Finding #5: resolveVerticalCardMoveAnchor operates on filtered visibleCards (skipping hidden siblings)
    const visibleCards = [{ id: cardA.id }, { id: cardB.id }]
    expect(resolveVerticalCardMoveAnchor(visibleCards, cardA.id, 'up')).toBeNull()
    expect(resolveVerticalCardMoveAnchor(visibleCards, cardA.id, 'down')).toEqual({
      afterId: cardB.id,
    })
    expect(resolveVerticalCardMoveAnchor(visibleCards, cardB.id, 'up')).toEqual({
      beforeId: cardA.id,
    })
    expect(resolveVerticalCardMoveAnchor(visibleCards, cardB.id, 'down')).toBeNull()
  })

  it('rejects defined malformed tool arguments and executes all 22 tools over real CLI MCP bridge (findings #3 & #6)', async () => {
    const dir = await makeTempDir()
    const { db, service, registry, leaderA, memberA1 } = await createTestHarness()

    const mcpBridge = createBotMcpBridgeServer()
    closeables.push(() => {
      void mcpBridge.close()
    })

    const leaderSession = await mcpBridge.registerSession({
      botId: leaderA.id,
      getBotName: () => leaderA.name,
      homeDir: dir,
      registry,
      getProfileIdentity: () => defaultBotProfileIdentity(),
      emit: () => undefined,
    })
    const memberSession = await mcpBridge.registerSession({
      botId: memberA1.id,
      getBotName: () => memberA1.name,
      homeDir: dir,
      registry,
      getProfileIdentity: () => defaultBotProfileIdentity(),
      emit: () => undefined,
    })

    const rpc = async (
      session: { endpointUrl: string; token: string },
      method: string,
      params: Record<string, unknown>,
    ) => {
      const resp = await fetch(session.endpointUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      expect(resp.status).toBe(200)
      return (await resp.json()) as {
        result?: {
          tools?: Array<{ name: string }>
          content?: Array<{ text: string }>
          isError?: boolean
        }
      }
    }

    // 1. tools/list over MCP bridge exposes all 17 Team Cards tools
    const listJson = await rpc(leaderSession, 'tools/list', {})
    const advertisedNames = new Set((listJson.result?.tools ?? []).map((t) => t.name))
    for (const name of BOT_TEAM_CARD_TOOL_NAMES) {
      expect(advertisedNames.has(name), `MCP tools/list missing ${name}`).toBe(true)
    }

    // 2. Valid tools/call workflow over MCP bridge (leader creates board, sub-bot creates/updates/comments card)
    const boardCall = await rpc(leaderSession, 'tools/call', {
      name: 'create_team_board',
      arguments: { name: 'MCP Board', color: 'blue' },
    })
    expect(boardCall.result?.isError).toBeFalsy()
    expect(boardCall.result?.content?.[0]?.text).toContain('MCP Board')

    const boards = db.teamCards.listBoards(leaderA.id)
    expect(boards).toHaveLength(1)
    const boardId = boards[0].board.id
    const cols = db.teamCards.listColumnsForBoard(leaderA.id, boardId)
    const todoColId = cols[0].id

    // Sub-bot blocked on leader-only board creation over MCP bridge
    const deniedBoardCall = await rpc(memberSession, 'tools/call', {
      name: 'create_team_board',
      arguments: { name: 'Unauthorized MCP Board' },
    })
    expect(deniedBoardCall.result?.isError).toBe(true)
    expect(deniedBoardCall.result?.content?.[0]?.text).toMatch(/team leader/i)

    // Leader creates board label 'mcp' via MCP bridge before sub-bot assigns it
    const mcpLabelCall = await rpc(leaderSession, 'tools/call', {
      name: 'create_team_label',
      arguments: { boardId, name: 'mcp', color: 'purple' },
    })
    expect(mcpLabelCall.result?.isError).toBeFalsy()
    const mcpLabelId = db.teamCards.listLabelsForBoard(leaderA.id, boardId)[0].id

    // Sub-bot creates card via MCP bridge using legacy labels alias
    const cardCall = await rpc(memberSession, 'tools/call', {
      name: 'create_team_card',
      arguments: {
        boardId,
        columnId: todoColId,
        title: 'MCP Task',
        labels: ['mcp'],
        assigneeBotIds: ['@qa-helper'],
      },
    })
    expect(cardCall.result?.isError).toBeFalsy()
    const cardId = db.teamCards.listCardsForBoard(leaderA.id, boardId)[0].card.id

    // 3. Malformed defined arguments MUST be rejected with invalid_input over MCP bridge (never coerced to undefined!)
    const seqBeforeInvalid = db.teamCards.getLatestSeq(leaderA.id)

    const malformedCases: Array<{
      session: typeof leaderSession
      name: string
      args: Record<string, unknown>
    }> = [
      // String expectedVersion must NOT bypass optimistic concurrency!
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, title: 'Bypass Attempt', expectedVersion: '1' },
      },
      // Null expectedVersion must NOT bypass optimistic concurrency!
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, title: 'Null Bypass Attempt', expectedVersion: null },
      },
      // Invalid position on create_team_column must NOT silently become undefined/end!
      {
        session: leaderSession,
        name: 'create_team_column',
        args: { boardId, name: 'Bad Pos Col', position: 'middle' },
      },
      // Non-array labelIds / labels and non-string entries must NOT be silently dropped!
      {
        session: memberSession,
        name: 'create_team_card',
        args: { boardId, columnId: todoColId, title: 'Bad Labels', labels: 'bug' },
      },
      {
        session: memberSession,
        name: 'create_team_card',
        args: { boardId, columnId: todoColId, title: 'Null Labels', labels: null },
      },
      {
        session: memberSession,
        name: 'create_team_card',
        args: { boardId, columnId: todoColId, title: 'Null LabelIds', labelIds: null },
      },
      {
        session: memberSession,
        name: 'create_team_card',
        args: { boardId, columnId: todoColId, title: 'Both Labels', labelIds: [mcpLabelId], labels: ['mcp'] },
      },
      {
        session: memberSession,
        name: 'create_team_card',
        args: { boardId, columnId: todoColId, title: 'Numeric Label Entry', labels: [123] },
      },
      {
        session: memberSession,
        name: 'create_team_card',
        args: { boardId, columnId: todoColId, title: 'Numeric LabelId Entry', labelIds: [123] },
      },
      {
        session: memberSession,
        name: 'create_team_card',
        args: { boardId, columnId: todoColId, title: 'Null Assignees', assigneeBotIds: null },
      },
      {
        session: memberSession,
        name: 'create_team_card',
        args: { boardId, columnId: todoColId, title: 'Null Assignee Entry', assigneeBotIds: [null] },
      },
      // Non-array / null labels & labelIds & assignees on update_team_card must NOT clear existing data!
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, labels: null },
      },
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, labelIds: null },
      },
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, labelIds: [mcpLabelId], labels: ['mcp'] },
      },
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, labels: [42] },
      },
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, labelIds: [42] },
      },
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, assigneeBotIds: '@qa-helper' },
      },
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, assigneeBotIds: null },
      },
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, addAssigneeBotIds: null },
      },
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, removeAssigneeBotIds: null },
      },
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, addAssigneeBotIds: [42] },
      },
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, removeAssigneeBotIds: [null] },
      },
      // Non-boolean includeArchived must be rejected!
      {
        session: leaderSession,
        name: 'list_team_boards',
        args: { includeArchived: 'true' },
      },
      // Supplying both labelId and label filter must be rejected!
      {
        session: memberSession,
        name: 'list_team_cards',
        args: { labelId: mcpLabelId, label: 'mcp' },
      },
      // Unknown/spoofed parameter must be rejected!
      {
        session: memberSession,
        name: 'add_team_card_comment',
        args: { cardId, body: 'Hi', actorBotId: leaderA.id },
      },
    ]

    for (const tc of malformedCases) {
      const res = await rpc(tc.session, 'tools/call', {
        name: tc.name,
        arguments: tc.args,
      })
      expect(res.result?.isError, `Expected error for ${tc.name} ${JSON.stringify(tc.args)}`).toBe(
        true,
      )

      // Also verify direct handler returns code: 'invalid_input'
      const direct = await invokeTool(
        registry,
        tc.session === leaderSession ? leaderA.id : memberA1.id,
        tc.name,
        tc.args,
      )
      expect(direct.isError).toBe(true)
      expect((direct.details as { code?: string })?.code).toBe('invalid_input')
    }

    // Zero events were appended by any of the malformed calls, and existing labels/assignees remain intact!
    expect(db.teamCards.getLatestSeq(leaderA.id)).toBe(seqBeforeInvalid)
    const intactCard = service.getCard({ kind: 'user', teamId: leaderA.id }, cardId)
    expect(intactCard.labels).toEqual([{ id: mcpLabelId, name: 'mcp', color: 'purple' }])
    expect(intactCard.assignees.map((a) => a.botId)).toEqual([memberA1.id])

    // 4. Direct service & validator consistency: null fails with invalid_input, explicit [] clears cleanly
    expect(validateCardLabels(undefined)).toEqual({ ok: true, value: [] })
    expect(validateCardLabels([])).toEqual({ ok: true, value: [] })
    expect(validateCardLabels(null).ok).toBe(false)
    expect(validateCardLabelIds(undefined)).toEqual({ ok: true, value: [] })
    expect(validateCardLabelIds([])).toEqual({ ok: true, value: [] })
    expect(validateCardLabelIds(null).ok).toBe(false)

    const expectServiceInvalid = (fn: () => unknown) => {
      try {
        fn()
        throw new Error('Expected BotTeamCardError')
      } catch (err) {
        expect(err).toBeInstanceOf(BotTeamCardError)
        expect((err as BotTeamCardError).code).toBe('invalid_input')
      }
    }

    expectServiceInvalid(() =>
      service.createCard({ kind: 'user', teamId: leaderA.id }, {
        boardId,
        columnId: todoColId,
        title: 'Direct null labels',
        labels: null as unknown as string[],
      }),
    )
    expectServiceInvalid(() =>
      service.createCard({ kind: 'user', teamId: leaderA.id }, {
        boardId,
        columnId: todoColId,
        title: 'Direct null labelIds',
        labelIds: null as unknown as string[],
      }),
    )
    expectServiceInvalid(() =>
      service.createCard({ kind: 'user', teamId: leaderA.id }, {
        boardId,
        columnId: todoColId,
        title: 'Direct null assignees',
        assigneeBotIds: null as unknown as string[],
      }),
    )
    expectServiceInvalid(() =>
      service.updateCard({ kind: 'user', teamId: leaderA.id }, cardId, {
        labels: null as unknown as string[],
      }),
    )
    expectServiceInvalid(() =>
      service.updateCard({ kind: 'user', teamId: leaderA.id }, cardId, {
        labelIds: null as unknown as string[],
      }),
    )
    expectServiceInvalid(() =>
      service.updateCard({ kind: 'user', teamId: leaderA.id }, cardId, {
        assigneeBotIds: null as unknown as string[],
      }),
    )
    expectServiceInvalid(() =>
      service.updateCard({ kind: 'user', teamId: leaderA.id }, cardId, {
        addAssigneeBotIds: null as unknown as string[],
      }),
    )
    expectServiceInvalid(() =>
      service.updateCard({ kind: 'user', teamId: leaderA.id }, cardId, {
        removeAssigneeBotIds: null as unknown as string[],
      }),
    )

    // Still intact after direct service rejections
    const stillIntact = service.getCard({ kind: 'user', teamId: leaderA.id }, cardId)
    expect(stillIntact.labels).toEqual([{ id: mcpLabelId, name: 'mcp', color: 'purple' }])
    expect(stillIntact.assignees.map((a) => a.botId)).toEqual([memberA1.id])

    // Explicit empty arrays [] still work on create_team_card and clear labels/assignees on update_team_card
    const emptyCreateRes = await rpc(memberSession, 'tools/call', {
      name: 'create_team_card',
      arguments: {
        boardId,
        columnId: todoColId,
        title: 'Explicit Empty Arrays',
        labelIds: [],
        assigneeBotIds: [],
      },
    })
    expect(emptyCreateRes.result?.isError).toBeFalsy()

    const clearRes = await rpc(memberSession, 'tools/call', {
      name: 'update_team_card',
      arguments: {
        cardId,
        labelIds: [],
        assigneeBotIds: [],
        expectedVersion: stillIntact.version,
      },
    })
    expect(clearRes.result?.isError).toBeFalsy()
    const clearedCard = service.getCard({ kind: 'user', teamId: leaderA.id }, cardId)
    expect(clearedCard.labels).toEqual([])
    expect(clearedCard.assignees).toEqual([])
  })

  it('supports board label CRUD, default color cycling/wrap, uniqueness, archived-board guards, optimistic concurrency, atomic deletion across active & archived cards, legacy-name resolution, and EXISTS query search (#245)', async () => {
    const { db, service, events, leaderA, memberA1 } = await createTestHarness()
    const leaderCaller = { kind: 'bot' as const, callerBotId: leaderA.id }
    const memberCaller = { kind: 'bot' as const, callerBotId: memberA1.id }

    const board1 = service.createBoard(leaderCaller, { name: 'Board One' })
    const board2 = service.createBoard(leaderCaller, { name: 'Board Two' })

    // 1. Default color cycling across all 10 tokens then deterministic wrap mod 10
    const createdColors: string[] = []
    for (let i = 0; i < 12; i++) {
      const lbl = service.createLabel(leaderCaller, board1.board.id, { name: `Auto ${i}` })
      expect(lbl.id).toMatch(/^lbl-[0-9a-f]{12}$/)
      createdColors.push(lbl.color)
    }
    expect(createdColors.slice(0, 10)).toEqual([...BOT_CARD_COLOR_TOKENS])
    expect(createdColors[10]).toBe(BOT_CARD_COLOR_TOKENS[10 % 10])
    expect(createdColors[11]).toBe(BOT_CARD_COLOR_TOKENS[11 % 10])
    expect(pickDefaultBoardLabelColor([])).toBe('slate')

    // Clean up auto labels to test explicit lifecycle cleanly
    for (const lbl of service.getBoard(leaderCaller, board1.board.id).labels) {
      service.deleteLabel(leaderCaller, lbl.id)
    }

    // 2. Uniqueness (case-insensitive per board), same name allowed on another board, case-only self-rename allowed
    const bugLabel = service.createLabel(leaderCaller, board1.board.id, {
      name: 'Bug',
      color: 'red',
    })
    const featLabel = service.createLabel(leaderCaller, board1.board.id, {
      name: 'Feature',
      color: 'green',
    })
    const otherBoardBug = service.createLabel(leaderCaller, board2.board.id, {
      name: 'Bug',
      color: 'orange',
    })
    expect(otherBoardBug.boardId).toBe(board2.board.id)

    try {
      service.createLabel(leaderCaller, board1.board.id, { name: '  BUG  ', color: 'blue' })
      expect.unreachable('duplicate case-insensitive name should fail')
    } catch (err) {
      expect((err as BotTeamCardError).code).toBe('label_name_conflict')
    }

    // Case-only rename on self succeeds; renaming to another existing label fails
    const bugLower = service.updateLabel(leaderCaller, bugLabel.id, {
      name: 'bug',
      expectedVersion: bugLabel.version,
    })
    expect(bugLower.name).toBe('bug')
    expect(bugLower.version).toBe(2)

    try {
      service.updateLabel(leaderCaller, bugLower.id, {
        name: 'FEATURE',
        expectedVersion: bugLower.version,
      })
      expect.unreachable('conflicting rename should fail')
    } catch (err) {
      expect((err as BotTeamCardError).code).toBe('label_name_conflict')
    }

    // Stale expectedVersion on updateLabel and deleteLabel returns conflict.entityType === 'label'
    try {
      service.updateLabel(leaderCaller, bugLower.id, {
        color: 'pink',
        expectedVersion: 1,
      })
      expect.unreachable('stale expectedVersion on updateLabel should fail')
    } catch (err) {
      const cardErr = err as BotTeamCardError
      expect(cardErr.code).toBe('version_conflict')
      expect(cardErr.conflict?.entityType).toBe('label')
      expect(cardErr.conflict?.currentVersion).toBe(2)
    }

    try {
      service.deleteLabel(leaderCaller, bugLower.id, { expectedVersion: 1 })
      expect.unreachable('stale expectedVersion on deleteLabel should fail')
    } catch (err) {
      const cardErr = err as BotTeamCardError
      expect(cardErr.code).toBe('version_conflict')
      expect(cardErr.conflict?.entityType).toBe('label')
      expect(cardErr.conflict?.currentVersion).toBe(2)
    }

    // 3. Reject assigning foreign-board label ID, unknown ID, or unknown legacy label name (no auto-creation!)
    try {
      service.createCard(memberCaller, {
        boardId: board1.board.id,
        columnId: board1.columns[0].id,
        title: 'Cross-board label',
        labelIds: [otherBoardBug.id],
      })
      expect.unreachable('cross-board labelId should fail')
    } catch (err) {
      expect((err as BotTeamCardError).code).toBe('invalid_input')
    }

    try {
      service.createCard(memberCaller, {
        boardId: board1.board.id,
        columnId: board1.columns[0].id,
        title: 'Unknown legacy label',
        labels: ['does-not-exist'],
      })
      expect.unreachable('unknown legacy label name should fail')
    } catch (err) {
      expect((err as BotTeamCardError).code).toBe('invalid_input')
    }
    expect(service.getBoard(leaderCaller, board1.board.id).labels).toHaveLength(2)

    // 4. Assign labels to active and archived cards on board1 + active card on board2
    const activeCard = service.createCard(memberCaller, {
      boardId: board1.board.id,
      columnId: board1.columns[0].id,
      title: 'Fix crash',
      labelIds: [bugLower.id, featLabel.id],
    })
    const archivedCard = service.createCard(memberCaller, {
      boardId: board1.board.id,
      columnId: board1.columns[0].id,
      title: 'Old archived crash',
      labels: ['BUG'],
    })
    service.setCardArchived(memberCaller, archivedCard.id, { archived: true })
    const board2Card = service.createCard(memberCaller, {
      boardId: board2.board.id,
      columnId: board2.columns[0].id,
      title: 'Board 2 bug',
      labelIds: [otherBoardBug.id],
    })

    // Rename bugLower -> 'Defect' (orange) -> immediately reflected on cards & EXISTS query search!
    const renamedDefect = service.updateLabel(leaderCaller, bugLower.id, {
      name: 'Defect',
      color: 'orange',
      expectedVersion: bugLower.version,
    })
    expect(service.getCard(memberCaller, activeCard.id).labels[0]).toEqual({
      id: bugLower.id,
      name: 'Defect',
      color: 'orange',
    })

    // EXISTS query matches new name 'defect', does NOT match old name 'bug' on board1, and NEVER matches raw label ID!
    const searchNew = service.listCards(memberCaller, { boardId: board1.board.id, query: 'defect' })
    expect(searchNew.cards.map((c) => c.id)).toEqual([activeCard.id])
    const searchRawId = service.listCards(memberCaller, {
      boardId: board1.board.id,
      query: bugLower.id,
    })
    expect(searchRawId.cards).toEqual([])

    // Cross-board legacy `label` filter matches across boards in the same team; `labelId` matches exact label
    service.updateLabel(leaderCaller, otherBoardBug.id, { name: 'Defect' })
    const crossBoardByName = service.listCards(memberCaller, { label: 'DEFECT' })
    expect(crossBoardByName.cards.map((c) => c.id).sort()).toEqual(
      [activeCard.id, board2Card.id].sort(),
    )
    const exactById = service.listCards(memberCaller, { labelId: renamedDefect.id })
    expect(exactById.cards.map((c) => c.id)).toEqual([activeCard.id])

    // 5. Deleting a label atomically detaches from BOTH active AND archived cards, bumps versions, appends per-card card.updated, emits 1 board-scoped live event
    const eventsBeforeDelete = events.length
    const activeVerBefore = service.getCard(leaderCaller, activeCard.id).version
    const archivedVerBefore = service.getCard(leaderCaller, archivedCard.id).version

    const delRes = service.deleteLabel(leaderCaller, renamedDefect.id, {
      expectedVersion: renamedDefect.version,
    })
    expect(delRes.affectedCardIds.sort()).toEqual([activeCard.id, archivedCard.id].sort())
    expect(events.length).toBe(eventsBeforeDelete + 1)
    expect(events.at(-1)).toMatchObject({
      teamId: leaderA.id,
      type: 'label.deleted',
      boardId: board1.board.id,
      cardId: null,
      seq: db.teamCards.getLatestSeq(leaderA.id),
    })

    const activeAfter = service.getCard(leaderCaller, activeCard.id)
    const archivedAfter = service.getCard(leaderCaller, archivedCard.id)
    expect(activeAfter.version).toBe(activeVerBefore + 1)
    expect(archivedAfter.version).toBe(archivedVerBefore + 1)
    expect(activeAfter.labels.map((l) => l.id)).toEqual([featLabel.id])
    expect(archivedAfter.labels).toEqual([])

    // Card history shows removed label name cleanly
    const hist = service.getCardHistory(leaderCaller, activeCard.id)
    expect(hist.events.at(-1)?.summary).toContain('removed labels: Defect')

    // Zero dangling links & 100% replay + rebuild parity
    const replayed = replayTeamCardEvents(db.teamCards.listAllEvents(leaderA.id))
    expect(db.teamCards.readProjectionSnapshot(leaderA.id)).toEqual(replayed)
    db.teamCards.rebuildProjectionsFromEvents(leaderA.id)
    expect(db.teamCards.readProjectionSnapshot(leaderA.id)).toEqual(replayed)

    // 6. Archived board rejects create/update/delete label with board_archived while retaining read access
    service.setBoardArchived(leaderCaller, board1.board.id, { archived: true })
    expect(service.getBoard(leaderCaller, board1.board.id).labels.map((l) => l.id)).toEqual([
      featLabel.id,
    ])
    for (const fn of [
      () => service.createLabel(leaderCaller, board1.board.id, { name: 'Archived Create' }),
      () => service.updateLabel(leaderCaller, featLabel.id, { name: 'Archived Rename' }),
      () => service.deleteLabel(leaderCaller, featLabel.id),
    ]) {
      try {
        fn()
        expect.unreachable('label mutation on archived board should fail')
      } catch (err) {
        expect((err as BotTeamCardError).code).toBe('board_archived')
      }
    }
  })

  it('migrates v38 and v39 databases with legacy labels_json (>50 labels, active & archived cards) to v40 with 100% deterministic replay parity and legacy history rendering (#245)', async () => {
    for (const fromVersion of [38, 39] as const) {
      const dir = await makeTempDir(`opengit-v${fromVersion}-to-v40-`)
      const dbPath = path.join(dir, `bots-v${fromVersion}.sqlite`)

      const raw = openSqliteConnection(dbPath)
      configureSqliteConnection(raw)
      migrateDatabase(raw, {
        name: 'bots',
        migrations: BOTS_MIGRATIONS.filter((m) => m.version <= fromVersion),
      })

      // Seed a leader bot and a board with pre-v40 events + legacy labels_json (including >50 distinct labels on board 2)
      const t0 = 1_700_000_000_000
      raw
        .prepare(
          `INSERT INTO bots (
            id, name, parent_bot_id, group_id, created_at, updated_at, about, instructions,
            backend, model, reasoning_effort, settings, mcp_servers, pi_session_file, greeted, unread, pinned,
            avatar_kind, avatar_color, avatar_emoji, avatar_image_version
          ) VALUES ('mig-leader', 'Migration Leader', NULL, NULL, ?, ?, '', '', 'pi', NULL, 'medium', '{}', '[]', NULL, 0, 0, 0, 'emoji', 'blue', '🤖', NULL)`,
        )
        .run(t0, t0)

      // Board 1: case-insensitive dedupe across active + archived cards + legacy string card.updated history
      const b1At = t0 + 10
      const c1At = t0 + 20
      const c1UpdatedAt = t0 + 30
      const c2At = t0 + 40
      const c2ArchivedAt = t0 + 50
      raw
        .prepare(
          `INSERT INTO bot_team_boards (id, team_id, name, description, color, archived, version, created_at, updated_at, archived_at)
           VALUES ('brd-mig-1', 'mig-leader', 'Legacy Board', '', 'teal', 0, 1, ?, ?, NULL)`,
        )
        .run(b1At, c2ArchivedAt)
      raw
        .prepare(
          `INSERT INTO bot_team_board_columns (id, team_id, board_id, name, rank, color, archived, version, created_at, updated_at, archived_at)
           VALUES ('col-mig-1', 'mig-leader', 'brd-mig-1', 'To do', 1024, NULL, 0, 4, ?, ?, NULL)`,
        )
        .run(b1At, c2ArchivedAt)
      raw
        .prepare(
          `INSERT INTO bot_team_cards (id, team_id, board_id, column_id, rank, title, description, labels_json, archived, version, created_at, updated_at, archived_at)
           VALUES ('crd-mig-1', 'mig-leader', 'brd-mig-1', 'col-mig-1', 1024, 'Active Legacy Card', '', ?, 0, 2, ?, ?, NULL)`,
        )
        .run(JSON.stringify(['Bug', 'Frontend']), c1At, c1UpdatedAt)
      raw
        .prepare(
          `INSERT INTO bot_team_cards (id, team_id, board_id, column_id, rank, title, description, labels_json, archived, version, created_at, updated_at, archived_at)
           VALUES ('crd-mig-2', 'mig-leader', 'brd-mig-1', 'col-mig-1', 2048, 'Archived Legacy Card', '', ?, 1, 2, ?, ?, ?)`,
        )
        .run(JSON.stringify(['bug', 'Urgent']), c2At, c2ArchivedAt, c2ArchivedAt)

      // Matching pre-v40 events for Board 1
      const insertEv = raw.prepare(`
        INSERT INTO bot_team_card_events (team_id, seq, type, actor_kind, actor_bot_id, actor_name_at_event, board_id, column_id, card_id, payload, at)
        VALUES ('mig-leader', ?, ?, 'bot', 'mig-leader', 'Migration Leader', ?, ?, ?, ?, ?)
      `)
      insertEv.run(
        1,
        'board.created',
        'brd-mig-1',
        null,
        null,
        JSON.stringify({
          name: 'Legacy Board',
          description: '',
          color: 'teal',
          columns: [{ id: 'col-mig-1', name: 'To do', rank: 1024, color: null }],
        }),
        b1At,
      )
      insertEv.run(
        2,
        'card.created',
        'brd-mig-1',
        'col-mig-1',
        'crd-mig-1',
        JSON.stringify({
          title: 'Active Legacy Card',
          description: '',
          labels: ['Bug', 'OldTag'],
          assignees: [],
          rank: 1024,
        }),
        c1At,
      )
      insertEv.run(
        3,
        'card.updated',
        'brd-mig-1',
        'col-mig-1',
        'crd-mig-1',
        JSON.stringify({
          changes: {
            labels: {
              added: ['Frontend'],
              removed: ['OldTag'],
              old: ['Bug', 'OldTag'],
              new: ['Bug', 'Frontend'],
            },
          },
        }),
        c1UpdatedAt,
      )
      insertEv.run(
        4,
        'card.created',
        'brd-mig-1',
        'col-mig-1',
        'crd-mig-2',
        JSON.stringify({
          title: 'Archived Legacy Card',
          description: '',
          labels: ['bug', 'Urgent'],
          assignees: [],
          rank: 2048,
        }),
        c2At,
      )
      insertEv.run(
        5,
        'card.archived',
        'brd-mig-1',
        'col-mig-1',
        'crd-mig-2',
        JSON.stringify({ title: 'Archived Legacy Card', columnId: 'col-mig-1' }),
        c2ArchivedAt,
      )

      // Board 2: >50 distinct legacy labels across 3 cards (55 distinct labels preserved without data loss!)
      const b2At = t0 + 100
      raw
        .prepare(
          `INSERT INTO bot_team_boards (id, team_id, name, description, color, archived, version, created_at, updated_at, archived_at)
           VALUES ('brd-mig-2', 'mig-leader', 'Many Labels Board', '', NULL, 0, 1, ?, ?, NULL)`,
        )
        .run(b2At, b2At + 30)
      raw
        .prepare(
          `INSERT INTO bot_team_board_columns (id, team_id, board_id, name, rank, color, archived, version, created_at, updated_at, archived_at)
           VALUES ('col-mig-2', 'mig-leader', 'brd-mig-2', 'To do', 1024, NULL, 0, 4, ?, ?, NULL)`,
        )
        .run(b2At, b2At + 30)
      insertEv.run(
        6,
        'board.created',
        'brd-mig-2',
        null,
        null,
        JSON.stringify({
          name: 'Many Labels Board',
          description: '',
          color: null,
          columns: [{ id: 'col-mig-2', name: 'To do', rank: 1024, color: null }],
        }),
        b2At,
      )
      const slices = [
        Array.from({ length: 20 }, (_, i) => `Legacy-${i}`),
        Array.from({ length: 20 }, (_, i) => `Legacy-${20 + i}`),
        Array.from({ length: 15 }, (_, i) => `Legacy-${40 + i}`),
      ]
      slices.forEach((lblSlice, idx) => {
        const cid = `crd-many-${idx + 1}`
        const cat = b2At + (idx + 1) * 10
        raw
          .prepare(
            `INSERT INTO bot_team_cards (id, team_id, board_id, column_id, rank, title, description, labels_json, archived, version, created_at, updated_at, archived_at)
             VALUES (?, 'mig-leader', 'brd-mig-2', 'col-mig-2', ?, ?, '', ?, 0, 1, ?, ?, NULL)`,
          )
          .run(cid, (idx + 1) * 1024, `Card ${idx + 1}`, JSON.stringify(lblSlice), cat, cat)
        insertEv.run(
          7 + idx,
          'card.created',
          'brd-mig-2',
          'col-mig-2',
          cid,
          JSON.stringify({
            title: `Card ${idx + 1}`,
            description: '',
            labels: lblSlice,
            assignees: [],
            rank: (idx + 1) * 1024,
          }),
          cat,
        )
      })
      raw.close()

      // Upgrade via openBotsDb -> runs v40 migration!
      const migrated = openBotsDb(dbPath)
      closeables.push(() => migrated.close())
      expect(migrated.getSchemaVersion()).toBe(43)

      // labels_json column is dropped
      const checkRaw = openSqliteConnection(dbPath)
      try {
        expect(hasColumn(checkRaw, 'bot_team_cards', 'labels_json')).toBe(false)
      } finally {
        checkRaw.close()
      }

      const svc = createBotTeamCardsService({ getDb: () => migrated })
      const caller = { kind: 'bot' as const, callerBotId: 'mig-leader' }

      // Board 1: 3 deduplicated labels retaining first-seen casing ('Bug', 'Frontend', 'Urgent') and deterministic legacy colors
      const b1 = svc.getBoard(caller, 'brd-mig-1', { includeArchived: true })
      expect(b1.board.version).toBe(1)
      expect(b1.board.updatedAt).toBe(c2ArchivedAt)
      expect(b1.labels.map((l) => l.name).sort()).toEqual(['Bug', 'Frontend', 'Urgent'])
      for (const lbl of b1.labels) {
        expect(lbl.color).toBe(getBotCardLabelColorToken(lbl.name))
      }

      // Active & archived card assignments preserved, card versions & updatedAt untouched!
      const c1 = svc.getCard(caller, 'crd-mig-1')
      const c2 = svc.getCard(caller, 'crd-mig-2')
      expect(c1.version).toBe(2)
      expect(c1.updatedAt).toBe(c1UpdatedAt)
      expect(c1.labels.map((l) => l.name).sort()).toEqual(['Bug', 'Frontend'])
      expect(c2.version).toBe(2)
      expect(c2.updatedAt).toBe(c2ArchivedAt)
      expect(c2.labels.map((l) => l.name).sort()).toEqual(['Bug', 'Urgent'])

      // Legacy pre-v40 card history renders cleanly without crashing!
      const c1Hist = svc.getCardHistory(caller, 'crd-mig-1')
      expect(c1Hist.events).toHaveLength(2)
      expect(c1Hist.events[1].summary).toContain('added labels: Frontend')
      expect(c1Hist.events[1].summary).toContain('removed labels: OldTag')

      // Migration events attributed to actor_kind='user', actor_name_at_event='System migration'
      const allEvs = migrated.teamCards.listAllEvents('mig-leader')
      const migEvs = allEvs.filter(
        (e) => (e.type === 'label.created' && e.payload.migrated) || e.type === 'board.labels_migrated',
      )
      expect(migEvs.length).toBeGreaterThan(0)
      for (const mev of migEvs) {
        expect(mev.actorKind).toBe('user')
        expect(mev.actorBotId).toBeNull()
        expect(mev.actorNameAtEvent).toBe('System migration')
        expect(formatTeamCardEventSummary(mev)).toBeTruthy()
      }

      // Board 2: all 55 legacy labels preserved without data loss, while creating a 56th is blocked until count < 50!
      const b2 = svc.getBoard(caller, 'brd-mig-2')
      expect(b2.labels).toHaveLength(55)
      expect(() => svc.createLabel(caller, 'brd-mig-2', { name: 'One Too Many' })).toThrow(
        /maximum of 50 labels/i,
      )

      // Post-migration writes work seamlessly alongside migrated events
      const postLbl = svc.createLabel(caller, 'brd-mig-1', { name: 'PostMig', color: 'indigo' })
      svc.updateCard(caller, 'crd-mig-1', {
        labelIds: [...c1.labels.map((l) => l.id), postLbl.id],
        expectedVersion: c1.version,
      })

      // 100% deterministic replayTeamCardEvents + rebuildProjectionsFromEvents parity across mixed pre-v40 + migration + post-v40 stream!
      const mixedEvents = migrated.teamCards.listAllEvents('mig-leader')
      const liveSnap = migrated.teamCards.readProjectionSnapshot('mig-leader')
      const replayed = replayTeamCardEvents(mixedEvents)
      expect(liveSnap).toEqual(replayed)

      migrated.teamCards.rebuildProjectionsFromEvents('mig-leader')
      expect(migrated.teamCards.readProjectionSnapshot('mig-leader')).toEqual(replayed)
    }
  })
})

describe('Team Card Watchers, Outbox, Migrations v40->v41 & Shared Helpers (#246)', () => {
  it('enforces watcher CRUD, idempotency, 50-watcher cap, archived card/board rules, team isolation, and DTO projection', async () => {
    const { db, service, registry, leaderA, memberA1, memberA2, leaderB } =
      await createTestHarness()
    const leaderCaller = { kind: 'bot' as const, callerBotId: leaderA.id }
    const member1Caller = { kind: 'bot' as const, callerBotId: memberA1.id }
    const member2Caller = { kind: 'bot' as const, callerBotId: memberA2.id }
    const userCaller = { kind: 'user' as const, teamId: leaderA.id, userName: 'Owner' }
    const foreignCaller = { kind: 'bot' as const, callerBotId: leaderB.id }

    const board = service.createBoard(leaderCaller, { name: 'Watch Board' })
    const [todo] = board.columns
    const card = service.createCard(leaderCaller, {
      boardId: board.board.id,
      columnId: todo.id,
      title: 'Watched Card',
    })
    const initialVersion = card.version

    // User caller cannot watch/unwatch directly in v1
    expect(() => service.watchCard(userCaller, card.id)).toThrow(BotTeamCardError)
    try {
      service.watchCard(userCaller, card.id)
    } catch (err) {
      expect((err as BotTeamCardError).code).toBe('forbidden')
    }
    expect(() => service.unwatchCard(userCaller, card.id)).toThrow(BotTeamCardError)

    // Foreign team / peer rejected with not_found (zero leakage)
    for (const toolName of ['watch_team_card', 'unwatch_team_card'] as const) {
      const res = await invokeTool(registry, leaderB.id, toolName, { cardId: card.id })
      expect(res.isError).toBe(true)
      expect((res.details as { code?: string }).code).toBe('not_found')
    }
    expect(() => service.watchCard(foreignCaller, card.id)).toThrow(BotTeamCardError)

    // Active team members watch via Pi tool & service; idempotent repeat produces no duplicate event
    const watchRes1 = await invokeTool(registry, memberA1.id, 'watch_team_card', { cardId: card.id })
    expect(watchRes1.isError).toBeUndefined()
    const seqAfterWatch1 = db.teamCards.getLatestSeq(leaderA.id)

    const watchResRepeat = service.watchCard(member1Caller, card.id)
    expect(watchResRepeat.changed).toBe(false)
    expect(db.teamCards.getLatestSeq(leaderA.id)).toBe(seqAfterWatch1)

    // Second member watches; version stays untouched
    const watchRes2 = service.watchCard(member2Caller, card.id)
    expect(watchRes2.changed).toBe(true)
    expect(watchRes2.card.version).toBe(initialVersion)

    // Read DTOs expose resolved watchers + viewer-specific isWatching (false for user)
    const asMember1 = service.getCard(member1Caller, card.id)
    expect(asMember1.isWatching).toBe(true)
    expect(asMember1.watchers).toHaveLength(2)
    expect(asMember1.watchers[0]).toMatchObject({
      botId: memberA1.id,
      displayName: memberA1.name,
      deleted: false,
    })
    expect(asMember1.watchers[0].mention).toMatch(/^@/)

    const asLeader = service.getCard(leaderCaller, card.id)
    expect(asLeader.isWatching).toBe(false)
    expect(asLeader.watchers).toHaveLength(2)

    const asUser = service.getCard(userCaller, card.id)
    expect(asUser.isWatching).toBe(false)
    expect(asUser.watchers).toHaveLength(2)

    const listedAsMember1 = service.listCards(member1Caller, { boardId: board.board.id })
    expect(listedAsMember1.cards[0].isWatching).toBe(true)
    expect(listedAsMember1.cards[0].watchers).toHaveLength(2)

    const boardAsUser = service.getBoard(userCaller, board.board.id)
    expect(boardAsUser.columns[0].cards[0].isWatching).toBe(false)
    expect(boardAsUser.columns[0].cards[0].watchers).toHaveLength(2)

    // Watch/unwatch never enqueue notifications
    expect(db.teamCards.listNotificationsForTeam(leaderA.id)).toEqual([])

    // Archived card rejects watch_team_card with `card_archived`, allows unwatch_team_card, and preserves remaining watchers on restore
    service.setCardArchived(leaderCaller, card.id, { archived: true })
    try {
      service.watchCard(leaderCaller, card.id)
      expect.unreachable('should reject watching archived card')
    } catch (err) {
      expect(err).toBeInstanceOf(BotTeamCardError)
      expect((err as BotTeamCardError).code).toBe('card_archived')
    }

    const unwatchArchived = service.unwatchCard(member2Caller, card.id)
    expect(unwatchArchived.changed).toBe(true)
    expect(unwatchArchived.card.watchers.map((w) => w.botId)).toEqual([memberA1.id])

    // Idempotent unwatch when not watching appends zero events
    const seqBeforeNoopUnwatch = db.teamCards.getLatestSeq(leaderA.id)
    const noopUnwatch = service.unwatchCard(member2Caller, card.id)
    expect(noopUnwatch.changed).toBe(false)
    expect(db.teamCards.getLatestSeq(leaderA.id)).toBe(seqBeforeNoopUnwatch)

    // Restore card -> memberA1 is still watching!
    const restored = service.setCardArchived(leaderCaller, card.id, { archived: false })
    expect(restored.watchers.map((w) => w.botId)).toEqual([memberA1.id])

    // Archived board rejects watch_team_card with `board_archived`, allows unwatch_team_card
    service.setBoardArchived(leaderCaller, board.board.id, { archived: true })
    try {
      service.watchCard(member2Caller, card.id)
      expect.unreachable('should reject watching card on archived board')
    } catch (err) {
      expect(err).toBeInstanceOf(BotTeamCardError)
      expect((err as BotTeamCardError).code).toBe('board_archived')
    }
    const unwatchOnArchivedBoard = service.unwatchCard(member1Caller, card.id)
    expect(unwatchOnArchivedBoard.changed).toBe(true)
    expect(unwatchOnArchivedBoard.card.watchers).toEqual([])
    service.setBoardArchived(leaderCaller, board.board.id, { archived: false })

    // Enforce BOT_CARD_MAX_WATCHERS = 50 cap
    const extraBots: Array<ReturnType<typeof seedBot>> = []
    for (let i = 0; i < 51; i++) {
      extraBots.push(seedBot(db, { id: `watcher-cap-${i}`, name: `Watcher ${i}`, parentBotId: leaderA.id }))
    }
    for (let i = 0; i < 50; i++) {
      const res = service.watchCard({ kind: 'bot', callerBotId: extraBots[i].id }, card.id)
      expect(res.changed).toBe(true)
    }
    try {
      service.watchCard({ kind: 'bot', callerBotId: extraBots[50].id }, card.id)
      expect.unreachable('should reject 51st watcher')
    } catch (err) {
      expect(err).toBeInstanceOf(BotTeamCardError)
      expect((err as BotTeamCardError).code).toBe('limit_exceeded')
    }
  })

  it('enqueues self-suppressed outbox rows on notifying events (including deleteLabel multi-card fan-out) and never on non-notifying events', async () => {
    const { db, service, leaderA, memberA1, memberA2 } = await createTestHarness()
    const leaderCaller = { kind: 'bot' as const, callerBotId: leaderA.id }
    const member1Caller = { kind: 'bot' as const, callerBotId: memberA1.id }
    const member2Caller = { kind: 'bot' as const, callerBotId: memberA2.id }
    const userCaller = { kind: 'user' as const, teamId: leaderA.id, userName: 'Owner' }
    const teamSeqBefore = db.getTeamLatestSeq(leaderA.id)

    const board = service.createBoard(leaderCaller, { name: 'Notify Board' })
    const [todo, doing] = board.columns
    const lbl = service.createLabel(leaderCaller, board.board.id, { name: 'Backend', color: 'blue' })
    const card1 = service.createCard(leaderCaller, {
      boardId: board.board.id,
      columnId: todo.id,
      title: 'Active Card',
      labelIds: [lbl.id],
    })
    const card2 = service.createCard(leaderCaller, {
      boardId: board.board.id,
      columnId: todo.id,
      title: 'Archived Card',
      labelIds: [lbl.id],
    })

    // Both memberA1 and memberA2 watch card1; memberA1 watches card2
    service.watchCard(member1Caller, card1.id)
    service.watchCard(member2Caller, card1.id)
    service.watchCard(member1Caller, card2.id)

    // Non-notifying mutations: board/column/label update
    service.updateBoard(leaderCaller, board.board.id, { description: 'Updated desc' })
    service.updateLabel(leaderCaller, lbl.id, { name: 'API' })
    expect(db.teamCards.listNotificationsForTeam(leaderA.id)).toEqual([])

    // Self-change suppression: memberA1 updates card1 -> ONLY memberA2 notified (NOT memberA1!)
    service.updateCard(member1Caller, card1.id, { title: 'Active Card v2', description: 'New details' })
    const afterUpdate = db.teamCards.listNotificationsForTeam(leaderA.id)
    expect(afterUpdate).toHaveLength(1)
    expect(afterUpdate[0].recipientBotId).toBe(memberA2.id)
    expect(afterUpdate[0].eventType).toBe('card.updated')
    expect(afterUpdate[0].reasons).toEqual(['watch'])
    expect(afterUpdate[0].payload.card.labels).toEqual([{ id: lbl.id, name: 'API', color: 'blue' }])
    expect(afterUpdate[0].payload.change.titleDiff).toEqual({
      old: 'Active Card',
      new: 'Active Card v2',
    })

    // User-origin move notifies BOTH watchers
    service.moveCard(userCaller, card1.id, { columnId: doing.id })
    const moveNotifs = db.teamCards
      .listNotificationsForTeam(leaderA.id)
      .filter((n) => n.eventType === 'card.moved')
    expect(moveNotifs.map((n) => n.recipientBotId).sort()).toEqual([memberA1.id, memberA2.id].sort())
    expect(moveNotifs[0].payload.change.move).toMatchObject({
      fromColumnName: 'To do',
      toColumnName: 'Doing',
    })

    // Comment by memberA2 notifies ONLY memberA1
    service.addComment(member2Caller, card1.id, { body: 'Ready for review.' })
    const commentNotifs = db.teamCards
      .listNotificationsForTeam(leaderA.id)
      .filter((n) => n.eventType === 'comment.added')
    expect(commentNotifs).toHaveLength(1)
    expect(commentNotifs[0].recipientBotId).toBe(memberA1.id)
    expect(commentNotifs[0].payload.change.comment?.body).toBe('Ready for review.')

    // Commit-time recipient snapshot: memberA2 unwatches card1 -> previously committed rows stay; future edits skip memberA2
    service.unwatchCard(member2Caller, card1.id)
    expect(
      db.teamCards.listNotificationsForTeam(leaderA.id, { recipientBotId: memberA2.id }),
    ).toHaveLength(2)

    // Archive + restore card2 by leader -> notifies memberA1 for both card.archived & card.restored
    service.setCardArchived(leaderCaller, card2.id, { archived: true })
    const archivedNotifs = db.teamCards
      .listNotificationsForTeam(leaderA.id)
      .filter((n) => n.eventType === 'card.archived')
    expect(archivedNotifs).toHaveLength(1)
    expect(archivedNotifs[0].recipientBotId).toBe(memberA1.id)

    // Keep card2 archived and delete board label `lbl` -> MUST fan out card.updated notifications for BOTH active card1 AND archived card2!
    service.deleteLabel(leaderCaller, lbl.id)
    const labelDeleteNotifs = db.teamCards
      .listNotificationsForTeam(leaderA.id)
      .filter((n) => n.eventType === 'card.updated' && n.payload.change.labelsDiff?.removed.length === 1)
    expect(labelDeleteNotifs).toHaveLength(2)
    expect(labelDeleteNotifs.map((n) => n.cardId).sort()).toEqual([card1.id, card2.id].sort())
    expect(labelDeleteNotifs.every((n) => n.recipientBotId === memberA1.id)).toBe(true)

    // Restore card2 -> notifies memberA1
    service.setCardArchived(leaderCaller, card2.id, { archived: false })
    expect(
      db.teamCards.listNotificationsForTeam(leaderA.id).filter((n) => n.eventType === 'card.restored'),
    ).toHaveLength(1)

    // Zero bot_team_events chat rows emitted across all card/watcher/notification operations
    expect(db.getTeamLatestSeq(leaderA.id)).toBe(teamSeqBefore)
  })

  it('preserves 100% replay parity and drops pending outbox rows on sub-bot deletion, and cascades everything on leader deletion', async () => {
    const { db, service, leaderA, memberA1, memberA2 } = await createTestHarness()
    const leaderCaller = { kind: 'bot' as const, callerBotId: leaderA.id }
    const member1Caller = { kind: 'bot' as const, callerBotId: memberA1.id }
    const member2Caller = { kind: 'bot' as const, callerBotId: memberA2.id }

    const board = service.createBoard(leaderCaller, { name: 'Cleanup Board' })
    const card = service.createCard(leaderCaller, {
      boardId: board.board.id,
      columnId: board.columns[0].id,
      title: 'Cleanup Card',
    })
    service.watchCard(member1Caller, card.id)
    service.watchCard(member2Caller, card.id)
    service.updateCard(leaderCaller, card.id, { title: 'Trigger Outbox' })

    expect(db.teamCards.listPendingNotificationsForRecipient(memberA1.id)).toHaveLength(1)
    expect(db.teamCards.listPendingNotificationsForRecipient(memberA2.id)).toHaveLength(1)

    // Delete individual sub-bot memberA1 while leader survives
    const deleted = db.deleteBot(memberA1.id)
    expect(deleted).toBe(true)

    // memberA1 removed from watchers; card.watch_removed (reason: 'bot_deleted') appended; no new notification triggered; memberA1 pending outbox dropped!
    expect(db.teamCards.getCardWatchers(leaderA.id, card.id).map((w) => w.botId)).toEqual([memberA2.id])
    expect(db.teamCards.listPendingNotificationsForRecipient(memberA1.id)).toEqual([])
    expect(db.teamCards.listPendingNotificationsForRecipient(memberA2.id)).toHaveLength(1)

    const allEvents = db.teamCards.listAllEvents(leaderA.id)
    const watchRemoved = allEvents.find(
      (e) => e.type === 'card.watch_removed' && e.payload.botId === memberA1.id,
    )
    expect(watchRemoved).toBeDefined()
    expect(watchRemoved?.type === 'card.watch_removed' && watchRemoved.payload.reason).toBe('bot_deleted')

    // 100% deterministic replay & rebuild parity after sub-bot deletion!
    const liveSnap = db.teamCards.readProjectionSnapshot(leaderA.id)
    const replayed = replayTeamCardEvents(allEvents)
    expect(liveSnap).toEqual(replayed)
    db.teamCards.rebuildProjectionsFromEvents(leaderA.id)
    expect(db.teamCards.readProjectionSnapshot(leaderA.id)).toEqual(replayed)

    // Deleting team leader cascades ALL team card tables including watchers & notifications
    expect(db.deleteBot(leaderA.id)).toBe(true)
    expect(db.teamCards.listAllEvents(leaderA.id)).toEqual([])
    expect(db.teamCards.listPendingNotificationsForRecipient(memberA2.id)).toEqual([])
  })

  it('bounds wake prompt to <= 12,000 chars with get_team_card pointer and formats legacy/v40 label diffs cleanly', async () => {
    const {
      MAX_TEAM_CARD_WAKE_CHARS,
      formatTeamCardWatchWakeMessage,
      selectStrictestChainMeta,
    } = await import('../src/shared/botCards')

    const longItems = Array.from({ length: 12 }, (_, idx) => ({
      sourceKey: `evt:${idx + 1}`,
      teamId: 'team-1',
      boardId: 'brd-1',
      boardName: 'Main Board',
      columnId: 'col-1',
      columnName: 'Doing',
      cardId: `crd-${idx + 1}`,
      cardTitle: `Card ${idx + 1}`,
      teamEventSeq: idx + 1,
      eventType: 'comment.added' as const,
      reasons: ['watch' as const],
      at: 1_700_000_000_000 + idx * 1000,
      actor: { kind: 'bot' as const, botId: 'bot-a', displayName: 'Alice', mention: '@alice', deleted: false },
      card: {
        cardId: `crd-${idx + 1}`,
        title: `Card ${idx + 1}`,
        boardId: 'brd-1',
        boardName: 'Main Board',
        columnId: 'col-1',
        columnName: 'Doing',
        labels: [{ id: 'lbl-1', name: 'Urgent', color: 'red' as const }],
        assignees: [],
        archived: false,
        version: 2,
      },
      change: {
        summary: 'Commented',
        labelsDiff: {
          added: [{ id: 'lbl-1', name: 'Urgent', color: 'red' as const }, 'LegacyTag'],
          removed: [],
        },
        comment: {
          commentId: `cmt-${idx + 1}`,
          body: 'X'.repeat(1800),
          truncated: true,
        },
      },
    }))

    const formatted = formatTeamCardWatchWakeMessage(longItems)
    expect(formatted.length).toBeLessThanOrEqual(MAX_TEAM_CARD_WAKE_CHARS)
    expect(formatted).toContain('get_team_card')
    expect(formatted).toContain('get_team_card_history')
    expect(formatted).toContain('Urgent (red)')
    expect(formatted).toContain('LegacyTag')

    // Strictest chain selection retains highest hops + union of coalesced paths
    const mergedChain = selectStrictestChainMeta([
      { chainId: 'c1', hops: 1, path: ['bot-a', 'bot-c'] },
      { chainId: 'c2', hops: 3, path: ['bot-x', 'bot-y', 'bot-z', 'bot-c'] },
    ])
    expect(mergedChain?.chainId).toBe('c2')
    expect(mergedChain?.hops).toBe(3)
    expect(mergedChain?.path).toEqual(['bot-x', 'bot-y', 'bot-z', 'bot-c'])
    expect(mergedChain?.coalescedPaths).toEqual([['bot-a', 'bot-c']])
  })

  it('enforces budget-free chain-only hop & directed-edge cycle checks even when hourly budgets are exhausted', async () => {
    const { BotCommunicationGuard } = await import('../src/main/botCommunication')
    const guard = new BotCommunicationGuard({
      maxHops: 4,
      maxCallsPerHour: 1,
      maxTokensPerHour: 10,
    })

    // Exhaust hourly call & token budget on bot-a
    const used = guard.checkAndRecordCall({
      senderBotId: 'bot-a',
      targetBotId: 'bot-z',
      estimatedTokens: 10,
    })
    expect(used.allowed).toBe(true)
    expect(guard.getUsage('bot-a').remainingCalls).toBe(0)
    expect(guard.getUsage('bot-a').remainingTokens).toBe(0)

    // Budget-free evaluateChainOnly STILL allows A -> B -> A and charges ZERO calls/tokens
    const hop1 = guard.evaluateChainOnly({ senderBotId: 'bot-a', targetBotId: 'bot-b' })
    expect(hop1.allowed).toBe(true)
    if (!hop1.allowed) return
    expect(hop1.nextChain.hops).toBe(1)

    const hop2 = guard.evaluateChainOnly({
      senderBotId: 'bot-b',
      targetBotId: 'bot-a',
      activeChain: hop1.nextChain,
    })
    expect(hop2.allowed).toBe(true)
    if (!hop2.allowed) return
    expect(hop2.nextChain.hops).toBe(2)

    // A -> B -> A -> B is stopped by directed-edge cycle detection (allowDirectContinuation: false)
    const hop3Cycle = guard.evaluateChainOnly({
      senderBotId: 'bot-a',
      targetBotId: 'bot-b',
      activeChain: hop2.nextChain,
    })
    expect(hop3Cycle.allowed).toBe(false)
    if (!hop3Cycle.allowed) {
      expect(hop3Cycle.code).toBe('cycle_detected')
    }

    // Also respects coalescedPaths from merged wakes
    const coalescedBlock = guard.evaluateChainOnly({
      senderBotId: 'bot-a',
      targetBotId: 'bot-b',
      activeChain: {
        chainId: 'merged',
        hops: 2,
        path: ['bot-x', 'bot-y', 'bot-a'],
        coalescedPaths: [['bot-a', 'bot-b']],
      },
    })
    expect(coalescedBlock.allowed).toBe(false)
    if (!coalescedBlock.allowed) {
      expect(coalescedBlock.code).toBe('cycle_detected')
    }

    // Depth cap (maxHops = 2) blocks 3rd hop; maxHops = 0 is unlimited
    guard.setMaxHops(2)
    const depthBlocked = guard.evaluateChainOnly({
      senderBotId: 'bot-a',
      targetBotId: 'bot-c',
      activeChain: hop2.nextChain,
    })
    expect(depthBlocked.allowed).toBe(false)
    if (!depthBlocked.allowed) expect(depthBlocked.code).toBe('depth_cap')

    guard.setMaxHops(0)
    const unlimitedOk = guard.evaluateChainOnly({
      senderBotId: 'bot-a',
      targetBotId: 'bot-c',
      activeChain: hop2.nextChain,
    })
    expect(unlimitedOk.allowed).toBe(true)

    // Usage counters remain completely untouched by evaluateChainOnly
    expect(guard.getUsage('bot-a').callsUsed).toBe(1)
    expect(guard.getUsage('bot-a').tokensUsed).toBe(10)
  })

  it('verifies shared inbox, notifications, idle-compaction anchor, metrics, AI inspector, and turn-instructions contracts for team-card-watch', async () => {
    const {
      BOT_INBOX_PAYLOAD_VERSION,
      formatQueuedOriginLabel,
      inboxPromptKindFromOrigin,
      isBotInboxItem,
    } = await import('../src/shared/botInbox')
    const { classifyBotCompletionCategory } = await import('../src/shared/notifications')
    const {
      TEAM_CARD_WATCH_ORIGIN_SOURCE,
      renderBotTurnInstructions,
      resetsIdleCompactionAnchor,
    } = await import('../src/shared/bots')
    const {
      BOT_ROOT_TRIGGER_KINDS,
      BOT_TURN_CAUSE_KINDS,
      formatCauseKindLabel,
      formatTriggerKindLabel,
    } = await import('../src/shared/botMetrics')
    const { deriveBotAiExchangeTrigger } = await import('../src/shared/botAiExchanges')

    const origin = {
      kind: 'system' as const,
      source: TEAM_CARD_WATCH_ORIGIN_SOURCE,
      label: 'Card watch: Ship #246',
      teamId: 'team-1',
    }
    expect(inboxPromptKindFromOrigin(origin)).toBe('team-card-watch')
    expect(formatQueuedOriginLabel(origin)).toBe('Card watch: Ship #246')
    expect(
      isBotInboxItem({
        version: BOT_INBOX_PAYLOAD_VERSION,
        botId: 'bot-1',
        kind: 'team-card-watch',
        text: 'Watched team card updated',
        origin,
        createdAt: 1000,
      }),
    ).toBe(true)
    expect(classifyBotCompletionCategory(origin, false)).toBe('automated-completion')
    expect(classifyBotCompletionCategory(origin, true)).toBe('system-warning-error')
    expect(resetsIdleCompactionAnchor(origin)).toBe(false)

    expect(BOT_TURN_CAUSE_KINDS).toContain('team_card_watch')
    expect(BOT_ROOT_TRIGGER_KINDS).toContain('team_card_watch')
    expect(formatCauseKindLabel('team_card_watch')).toBe('Team card watch')
    expect(formatTriggerKindLabel('team_card_watch')).toBe('Team card watch')

    const turnInstructions = renderBotTurnInstructions({
      activeSystemOrigin: origin,
    })
    expect(turnInstructions).toContain('informational card watcher notification')
    expect(turnInstructions).toContain('NO `respond_to_team_message` obligation')
    expect(turnInstructions).toContain('get_team_card')
    expect(turnInstructions).not.toContain('read_team')

    const trigger = deriveBotAiExchangeTrigger({
      source: 'chat',
      messages: [
        {
          id: 'msg-1',
          index: 0,
          role: 'user',
          rawText: '[System message (Card watch: Ship #246):]\nWatched team card updated',
          blocks: [
            {
              kind: 'text',
              text: '[System message (Card watch: Ship #246):]\nWatched team card updated',
              chars: 66,
              estTokens: 17,
            },
          ],
          totalChars: 70,
          estTokens: 17,
        },
      ],
      activeOrigin: origin,
    })
    expect(trigger.label).toBe('Card watch wake')
  })

  it('upgrades real v38, v39, and v40 bots.sqlite databases cleanly to v41 with watcher and outbox tables', async () => {
    for (const startVersion of [38, 39, 40]) {
      const dir = await makeTempDir()
      const dbPath = path.join(dir, `v${startVersion}-to-v41.sqlite`)
      const raw = openSqliteConnection(dbPath)
      configureSqliteConnection(raw)
      migrateDatabase(raw, {
        name: 'bots',
        migrations: BOTS_MIGRATIONS.filter((m) => m.version <= startVersion),
      })
      raw
        .prepare(
          `INSERT INTO bots (
            id, name, parent_bot_id, group_id, created_at, updated_at, about, instructions,
            backend, model, reasoning_effort, settings, mcp_servers, pi_session_file, greeted, unread, pinned,
            avatar_kind, avatar_color, avatar_emoji, avatar_image_version
          ) VALUES (?, ?, NULL, NULL, 100, 100, 'About', '', 'pi', NULL, 'medium', '{}', '[]', NULL, 0, 0, 0, 'emoji', 'blue', '🤖', NULL)`,
        )
        .run('mig-v41-leader', 'Leader')
      raw.close()

      const upgraded = openBotsDb(dbPath)
      closeables.push(() => upgraded.close())
      expect(upgraded.getSchemaVersion()).toBe(43)

      const svc = createBotTeamCardsService({ getDb: () => upgraded })
      const leaderCaller = { kind: 'bot' as const, callerBotId: 'mig-v41-leader' }
      const b = svc.createBoard(leaderCaller, { name: `From v${startVersion}` })
      const c = svc.createCard(leaderCaller, {
        boardId: b.board.id,
        columnId: b.columns[0].id,
        title: 'Post-v41 Card',
      })
      const w = svc.watchCard(leaderCaller, c.id)
      expect(w.changed).toBe(true)
      expect(w.card.watchers).toHaveLength(1)
    }
  })
})
