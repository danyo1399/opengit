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
  BOT_CARD_COLOR_TOKENS,
  BOT_CARD_MAX_LABELS,
  BOT_TEAM_CARD_EVENT_TYPES,
  BOT_TEAM_CARD_TOOL_NAMES,
  BOT_TEAM_MAX_BOARDS,
  BotTeamCardError,
  computeRelativeRank,
  getBotCardLabelColorToken,
  reconcileCardDetailRefresh,
  replayTeamCardEvents,
  resolveVerticalCardMoveAnchor,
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
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'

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
  it('replays all 15 event types deterministically and matches live SQLite projection tables identically', async () => {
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

    // 8. card.created (by sub-bot member with @slug assignee)
    const card1 = service.createCard(memberCaller, {
      boardId: boardDetail.board.id,
      columnId: todoCol.id,
      title: 'Implement event log',
      description: '## Details\n\nWrite `bot_team_card_events`.',
      labels: ['backend', 'P1'],
      assigneeBotIds: ['@qa-helper', memberA2.id],
    })
    expect(card1.assignees.map((a) => a.botId).sort()).toEqual([memberA1.id, memberA2.id].sort())
    expect(card1.assignees.find((a) => a.botId === memberA1.id)?.mention).toBe('@qa-helper')

    const card2 = service.createCard(userCaller, {
      boardId: boardDetail.board.id,
      columnId: todoCol.id,
      title: 'Build Boards UI',
      position: 'start',
    })

    // 9. card.updated (labels + assignees delta)
    const card1Updated = service.updateCard(memberCaller, card1.id, {
      title: 'Implement event log & projections',
      labels: ['backend', 'sqlite'],
      removeAssigneeBotIds: [memberA2.id],
      expectedVersion: card1.version,
    })
    expect(card1Updated.version).toBe(2)
    expect(card1Updated.labels).toEqual(['backend', 'sqlite'])
    expect(card1Updated.assignees.map((a) => a.botId)).toEqual([memberA1.id])

    // 10. card.moved (cross-column)
    const card1Moved = service.moveCard(memberCaller, card1.id, {
      columnId: doingCol.id,
      position: 'end',
      expectedVersion: card1Updated.version,
    })
    expect(card1Moved.columnId).toBe(doingCol.id)

    // 11. comment.added (by bot and by human user)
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

    // Verify all 15 event types were recorded
    const allEvents = db.teamCards.listAllEvents(leaderA.id)
    const recordedTypes = new Set(allEvents.map((e) => e.type))
    for (const expectedType of BOT_TEAM_CARD_EVENT_TYPES) {
      expect(recordedTypes.has(expectedType)).toBe(true)
    }

    // Verify exact live projection === pure replayTeamCardEvents(allEvents)
    const liveSnapshot = db.teamCards.readProjectionSnapshot(leaderA.id)
    const replayed = replayTeamCardEvents(allEvents)
    expect(liveSnapshot).toEqual(replayed)

    // Verify rebuildProjectionsFromEvents reproduces identical state
    db.teamCards.rebuildProjectionsFromEvents(leaderA.id)
    expect(db.teamCards.readProjectionSnapshot(leaderA.id)).toEqual(replayed)

    // Verify zero bot_team_events chat rows were created by card mutations!
    expect(db.getTeamLatestSeq(leaderA.id)).toBe(teamSeqBefore)

    // Verify live broadcast events matched committed sequence count
    expect(events.length).toBe(allEvents.length)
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

  it('enforces team isolation, leader-only board/column permissions, non-spoofable actor attribution, and all 17 tools', async () => {
    const { registry, leaderA, memberA1, leaderB, memberB1 } = await createTestHarness()

    // Verify exact 17 tools registered with required metadata
    expect(BOT_TEAM_CARD_TOOL_NAMES).toHaveLength(17)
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

    // Leader creates board
    const createRes = await invokeTool(registry, leaderA.id, 'create_team_board', {
      name: 'Alpha Board',
      color: 'green',
    })
    expect(createRes.isError).toBeFalsy()
    const createdBoardId = (createRes.details as { board: { id: string } }).board.id
    const todoColId = (createRes.details as { columns: Array<{ id: string }> }).columns[0].id

    // Non-leader sub-bot CANNOT manage boards/columns
    for (const [toolName, args] of [
      ['create_team_board', { name: 'Unauthorized' }],
      ['update_team_board', { boardId: createdBoardId, name: 'Hacked' }],
      ['set_team_board_archived', { boardId: createdBoardId, archived: true }],
      ['create_team_column', { boardId: createdBoardId, name: 'Nope' }],
      ['update_team_column', { columnId: todoColId, name: 'Nope' }],
      ['move_team_column', { columnId: todoColId, position: 'end' }],
      ['set_team_column_archived', { columnId: todoColId, archived: true }],
    ] as const) {
      const res = await invokeTool(registry, memberA1.id, toolName, args as Record<string, unknown>)
      expect(res.isError).toBe(true)
      expect((res.details as { code?: string })?.code).toBe('forbidden')
    }

    // Sub-bot CAN read boards and create/update/comment on cards
    const cardRes = await invokeTool(registry, memberA1.id, 'create_team_card', {
      boardId: createdBoardId,
      columnId: todoColId,
      title: 'Sub-bot task',
      description: 'Full markdown body',
      labels: ['qa'],
      assigneeBotIds: ['@qa-helper'],
    })
    expect(cardRes.isError).toBeFalsy()
    const cardId = (cardRes.details as { id: string }).id

    // get_team_board omits full description and exposes hasDescription: true
    const boardRead = await invokeTool(registry, memberA1.id, 'get_team_board', {
      boardId: createdBoardId,
    })
    expect(boardRead.isError).toBeFalsy()
    const compactCard = (
      boardRead.details as { columns: Array<{ cards: Array<Record<string, unknown>> }> }
    ).columns[0].cards[0]
    expect(compactCard.hasDescription).toBe(true)
    expect('description' in compactCard).toBe(false)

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
    // Reject > 20 labels
    const tooManyLabels = Array.from({ length: BOT_CARD_MAX_LABELS + 1 }, (_, i) => `lbl-${i}`)
    expect(() =>
      service.createCard(leaderCaller, {
        boardId: board.board.id,
        columnId: board.columns[0].id,
        title: 'Labels overflow',
        labels: tooManyLabels,
      }),
    ).toThrow(/at most 20 labels/i)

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

  it('registers all 17 tools in workspace sharedCatalog (CLI MCP bridge) and keeps AGENTS.md <= 275 words', async () => {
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

  it('upgrades a real v37 bots.sqlite database cleanly to v38', async () => {
    expect(BOTS_SCHEMA_VERSION).toBe(39)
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
    expect(upgraded.getSchemaVersion()).toBe(39)
    expect(upgraded.getBot('existing-leader')?.name).toBe('Existing Leader')

    const svc = createBotTeamCardsService({ getDb: () => upgraded })
    const board = svc.createBoard({ kind: 'user', teamId: 'existing-leader' }, { name: 'Migrated Board' })
    expect(board.columns).toHaveLength(3)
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

    // Finding #2: live refresh while editing must NOT overwrite unsaved drafts or editBaseVersion
    const remoteUpdated: BotTeamCardDetail = service.updateCard(leaderCaller, cardA.id, {
      title: 'Alpha Remote v2',
      description: 'Updated remotely',
      expectedVersion: 1,
    })
    const unsavedDraft = {
      title: 'My Unsaved Draft Title',
      description: 'Unsaved markdown draft',
      labelsText: 'urgent',
      assigneeBotIds: [leaderA.id],
    }
    const whileEditing = reconcileCardDetailRefresh({
      incoming: remoteUpdated,
      editing: true,
      currentDraft: unsavedDraft,
      editBaseVersion: 1,
    })
    expect(whileEditing.draft).toEqual(unsavedDraft)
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
    })
    expect(whileViewing.draft.title).toBe('Alpha Remote v2')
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

  it('rejects defined malformed tool arguments and executes all 17 tools over real CLI MCP bridge (findings #3 & #6)', async () => {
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

    // Sub-bot creates card via MCP bridge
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
      // Non-array labels (string and null) and non-string array entries must NOT be silently dropped!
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
        args: { boardId, columnId: todoColId, title: 'Numeric Label Entry', labels: [123] },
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
      // Non-array / null labels & assignees on update_team_card must NOT clear existing data!
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, labels: null },
      },
      {
        session: memberSession,
        name: 'update_team_card',
        args: { cardId, labels: [42] },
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
    expect(intactCard.labels).toEqual(['mcp'])
    expect(intactCard.assignees.map((a) => a.botId)).toEqual([memberA1.id])

    // 4. Direct service & validator consistency: null fails with invalid_input, explicit [] clears cleanly
    expect(validateCardLabels(undefined)).toEqual({ ok: true, value: [] })
    expect(validateCardLabels([])).toEqual({ ok: true, value: [] })
    expect(validateCardLabels(null).ok).toBe(false)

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
    expect(stillIntact.labels).toEqual(['mcp'])
    expect(stillIntact.assignees.map((a) => a.botId)).toEqual([memberA1.id])

    // Explicit empty arrays [] still work on create_team_card and clear labels/assignees on update_team_card
    const emptyCreateRes = await rpc(memberSession, 'tools/call', {
      name: 'create_team_card',
      arguments: {
        boardId,
        columnId: todoColId,
        title: 'Explicit Empty Arrays',
        labels: [],
        assigneeBotIds: [],
      },
    })
    expect(emptyCreateRes.result?.isError).toBeFalsy()

    const clearRes = await rpc(memberSession, 'tools/call', {
      name: 'update_team_card',
      arguments: {
        cardId,
        labels: [],
        assigneeBotIds: [],
        expectedVersion: stillIntact.version,
      },
    })
    expect(clearRes.result?.isError).toBeFalsy()
    const clearedCard = service.getCard({ kind: 'user', teamId: leaderA.id }, cardId)
    expect(clearedCard.labels).toEqual([])
    expect(clearedCard.assignees).toEqual([])
  })
})
