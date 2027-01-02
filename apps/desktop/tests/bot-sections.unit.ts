import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentModelInfo } from '../src/shared/agentChat'
import {
  BOT_GROUP_NAME_MAX_CHARS,
  botGroupNameError,
  buildBotListViewModel,
  BUILTIN_BOT_GROUP_PINNED,
  BUILTIN_BOT_GROUP_UNGROUPED,
  defaultBotBuiltinGroupCollapseState,
  defaultBotSettings,
  moveBotGroupInOrder,
  nextDefaultBotGroupName,
  parseBotAgentsMd,
  reorderBotGroupIds,
  resolveBotRenderDestination,
  type BotGroup,
  type BotSummary,
} from '../src/shared/bots'
import type { AppEvents } from '../src/shared/types'
import type { AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, hasColumn, openSqliteConnection } from '../src/main/db/sqlite'

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-bot-sections-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    await close()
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
  reasoning: true,
  reasoningLevels: ['off', 'low', 'medium', 'high'],
}

function makeFakeBackend(): AiBackend {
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

function makeBotSummary(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: 'bot-a',
    name: 'Bot A',
    parentBotId: null,
    groupId: null,
    about: 'About',
    createdAt: 1_000,
    updatedAt: 1_000,
    model: null,
    resolvedModel: TEST_MODEL,
    reasoningEffort: null,
    settings: defaultBotSettings(),
    mcpServers: [],
    homeDir: '/tmp/bots/bot-a',
    piSessionFile: null,
    greeted: false,
    lastMessage: null,
    lastMessageAt: null,
    unread: 0,
    pinned: false,
    avatarKind: 'emoji',
    avatarColor: 'blue',
    avatarEmoji: '🤖',
    avatarImageVersion: null,
    busy: false,
    compacting: false,
    waitingApproval: false,
    ...overrides,
  }
}

function makeGroup(overrides: Partial<BotGroup> = {}): BotGroup {
  return {
    id: 'grp-1',
    name: 'Work',
    position: 0,
    collapsed: false,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

describe('Shared bot section helpers', () => {
  it('validates section names and generates case-insensitive default names', () => {
    expect(botGroupNameError('')).toBeTruthy()
    expect(botGroupNameError('   ')).toBeTruthy()
    expect(botGroupNameError('a'.repeat(BOT_GROUP_NAME_MAX_CHARS + 1))).toBeTruthy()
    expect(botGroupNameError('a'.repeat(BOT_GROUP_NAME_MAX_CHARS))).toBeUndefined()

    expect(nextDefaultBotGroupName([])).toBe('New section')
    expect(nextDefaultBotGroupName(['new section'])).toBe('New section 2')
    expect(nextDefaultBotGroupName(['New section', 'NEW SECTION 2'])).toBe('New section 3')
    expect(nextDefaultBotGroupName(['New section', 'New section 3'])).toBe('New section 2')
  })

  it('computes moveBotGroupInOrder and reorderBotGroupIds deterministically', () => {
    const groups = [
      makeGroup({ id: 'grp-b', name: 'B', position: 1 }),
      makeGroup({ id: 'grp-a', name: 'A', position: 0 }),
      makeGroup({ id: 'grp-c', name: 'C', position: 2 }),
    ]
    expect(moveBotGroupInOrder(groups, 'grp-a', 'up')).toBeNull()
    expect(moveBotGroupInOrder(groups, 'grp-c', 'down')).toBeNull()
    expect(moveBotGroupInOrder(groups, 'grp-b', 'up')).toEqual(['grp-b', 'grp-a', 'grp-c'])
    expect(moveBotGroupInOrder(groups, 'grp-b', 'down')).toEqual(['grp-a', 'grp-c', 'grp-b'])
    expect(reorderBotGroupIds(groups, 'grp-c', 'grp-a', 'before')).toEqual(['grp-c', 'grp-a', 'grp-b'])
    expect(reorderBotGroupIds(groups, 'grp-a', 'grp-c', 'after')).toEqual(['grp-b', 'grp-c', 'grp-a'])
    expect(reorderBotGroupIds(groups, 'grp-a', 'grp-b', 'before')).toBeNull()
  })

  it('derives flat list with grouped sub-bot children and recency-only ordering when no custom sections or pinned bots exist', () => {
    const alpha = makeBotSummary({ id: 'a', name: 'Alpha', createdAt: 1000, lastMessageAt: 1000 })
    const beta = makeBotSummary({ id: 'b', name: 'Beta', createdAt: 2000, lastMessageAt: 2000 })
    const childOlderPinned = makeBotSummary({
      id: 'c1',
      name: 'Child Older Pinned',
      parentBotId: 'a',
      pinned: true,
      createdAt: 3000,
      lastMessageAt: 3000,
      unread: 2,
    })
    const childNewer = makeBotSummary({
      id: 'c2',
      name: 'Child Newer',
      parentBotId: 'a',
      createdAt: 4000,
      lastMessageAt: 5000,
      busy: true,
    })
    const legacyGrandchild = makeBotSummary({
      id: 'c3',
      name: 'Legacy Grandchild',
      parentBotId: 'c1',
      createdAt: 4500,
      lastMessageAt: 4500,
      waitingApproval: true,
      unread: 1,
    })
    const orphan = makeBotSummary({
      id: 'orphan',
      name: 'Orphan Sub',
      parentBotId: 'missing-parent',
      createdAt: 9000,
      lastMessageAt: 9000,
    })

    const vm = buildBotListViewModel(
      [alpha, beta, childOlderPinned, childNewer, legacyGrandchild, orphan],
      [],
      defaultBotBuiltinGroupCollapseState(),
    )
    expect(vm.isFlat).toBe(true)
    expect(vm.sections).toEqual([])
    expect(vm.flatBots.map((b) => b.id)).toEqual(['b', 'a'])
    expect(vm.flatRows.map((r) => r.bot.id)).toEqual(['b', 'a'])
    expect(vm.flatRows[0].children).toEqual([])
    // Children sort strictly by recency (ignoring pinned on c1), legacy grandchild attaches flat under root 'a', orphan is omitted
    expect(vm.flatRows[1].children.map((c) => [c.bot.id, c.depth, c.parentName])).toEqual([
      ['c2', 1, 'Alpha'],
      ['c3', 1, 'Child Older Pinned'],
      ['c1', 1, 'Alpha'],
    ])
    expect(vm.flatRows[1].childActivity).toEqual({
      count: 3,
      unreadCount: 3,
      hasBusy: true,
      hasWaitingApproval: true,
      activeTaskCount: 0,
    })
  })

  it('derives Pinned -> custom -> Ungrouped sections with top-level rows carrying sub-bot children and child-inclusive activity aggregation', () => {
    const gWork = makeGroup({ id: 'grp-work', name: 'Work', position: 0, collapsed: false })
    const gEmpty = makeGroup({ id: 'grp-empty', name: 'Empty', position: 1, collapsed: false })

    const pinnedInWork = makeBotSummary({
      id: 'bot-pin',
      name: 'Pinned Bot',
      pinned: true,
      groupId: 'grp-work',
      lastMessageAt: 1000,
      unread: 2,
      busy: false,
    })
    const pinnedChild = makeBotSummary({
      id: 'bot-pin-child',
      name: 'Pinned Child',
      parentBotId: 'bot-pin',
      lastMessageAt: 5000,
      busy: true,
      unread: 1,
    })
    const workParent = makeBotSummary({
      id: 'bot-work',
      name: 'Work Parent',
      groupId: 'grp-work',
      lastMessageAt: 2000,
      unread: 3,
      waitingApproval: false,
    })
    const workChild = makeBotSummary({
      id: 'bot-work-child',
      name: 'Work Child',
      parentBotId: 'bot-work',
      lastMessageAt: 6000,
      waitingApproval: true,
      unread: 4,
    })
    const ungroupedBot = makeBotSummary({
      id: 'bot-free',
      name: 'Free Bot',
      groupId: null,
      lastMessageAt: 1500,
    })

    const all = [pinnedInWork, pinnedChild, workParent, workChild, ungroupedBot]
    const map = new Map(all.map((b) => [b.id, b]))
    const groupIds = new Set(['grp-work', 'grp-empty'])

    expect(resolveBotRenderDestination(pinnedInWork, map, groupIds)).toEqual({
      kind: 'pinned',
      id: BUILTIN_BOT_GROUP_PINNED,
      ownerBotId: null,
    })
    expect(resolveBotRenderDestination(pinnedChild, map, groupIds)).toEqual({
      kind: 'pinned',
      id: BUILTIN_BOT_GROUP_PINNED,
      ownerBotId: 'bot-pin',
    })

    const vm = buildBotListViewModel(all, [gEmpty, gWork], { pinned: false, ungrouped: true })
    expect(vm.isFlat).toBe(false)
    expect(vm.sections.map((s) => s.id)).toEqual([
      BUILTIN_BOT_GROUP_PINNED,
      'grp-work',
      'grp-empty',
      BUILTIN_BOT_GROUP_UNGROUPED,
    ])

    const [pinnedSec, workSec, emptySec, ungroupedSec] = vm.sections
    // Pinned section keeps top-level row only while attaching pinnedChild and aggregating its unread/busy
    expect(pinnedSec.rows.map((r) => [r.bot.id, r.depth, r.parentName])).toEqual([['bot-pin', 0, null]])
    expect(pinnedSec.rows[0].children.map((c) => [c.bot.id, c.depth, c.parentName])).toEqual([
      ['bot-pin-child', 1, 'Pinned Bot'],
    ])
    expect(pinnedSec.topLevelCount).toBe(1)
    expect(pinnedSec.totalBotCount).toBe(2)
    expect(pinnedSec.unreadCount).toBe(3)
    expect(pinnedSec.hasBusy).toBe(true)

    // Work section keeps top-level count=1 (assignedCount=2 including pinnedInWork), attaches workChild, aggregates unread/waiting
    expect(workSec.rows.map((r) => [r.bot.id, r.depth, r.parentName])).toEqual([['bot-work', 0, null]])
    expect(workSec.rows[0].children.map((c) => [c.bot.id, c.depth, c.parentName])).toEqual([
      ['bot-work-child', 1, 'Work Parent'],
    ])
    expect(workSec.topLevelCount).toBe(1)
    expect(workSec.totalBotCount).toBe(2)
    expect(workSec.assignedCount).toBe(2)
    expect(workSec.unreadCount).toBe(7)
    expect(workSec.hasWaitingApproval).toBe(true)

    // Empty custom section remains visible
    expect(emptySec.rows).toEqual([])
    expect(emptySec.topLevelCount).toBe(0)
    expect(emptySec.totalBotCount).toBe(0)

    // Ungrouped preserves persisted collapse state
    expect(ungroupedSec.collapsed).toBe(true)
    expect(ungroupedSec.rows.map((r) => r.bot.id)).toEqual(['bot-free'])
  })
})

describe('bots.sqlite v16 -> v17 migration and BotsDb group operations', () => {
  it('migrates a real v16 database to v17 preserving all existing data and is replay-safe', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')

    // Seed a real v16 database with bots, sub-bots, messages, knowledge, pins, attachments
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 16) })
    raw
      .prepare(
        `INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, profile, settings, greeted, unread, pinned)
         VALUES (?, ?, ?, 1000, 1000, 'Lead profile', '{"showThinkingAndTools":true}', 1, 2, 1)`,
      )
      .run('bot-lead', 'Lead Bot', null)
    raw
      .prepare(
        `INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, profile, settings, greeted, unread, pinned)
         VALUES (?, ?, ?, 2000, 2000, 'Child profile', '{}', 0, 0, 0)`,
      )
      .run('bot-sub', 'Child Bot', 'bot-lead')
    raw
      .prepare(
        `INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at)
         VALUES ('bot-lead', 'user', 'text', '{"kind":"user","text":"preserve me","at":1500}', 'preserve me', 1500)`,
      )
      .run()
    raw.exec("INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('rebuild');")
    raw
      .prepare(
        `INSERT INTO bot_knowledge (bot_id, kind, content, created_at, updated_at)
         VALUES ('bot-lead', 'rule', 'Always preserve data', 1600, 1600)`,
      )
      .run()
    raw.exec("INSERT INTO bot_knowledge_fts(bot_knowledge_fts) VALUES('rebuild');")
    const msgId = Number(raw.prepare('SELECT id FROM bot_messages LIMIT 1').get()?.id)
    raw
      .prepare(
        `INSERT INTO bot_message_pins (bot_id, message_id, pinned_at, pinned_by_kind, pinned_by_name)
         VALUES ('bot-lead', ?, 1700, 'user', 'You')`,
      )
      .run(msgId)
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())

    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(44)
    expect(db.getBot('bot-lead')).toMatchObject({
      id: 'bot-lead',
      groupId: null,
      pinned: true,
      settings: { showThinkingAndTools: true },
    })
    expect(db.getBot('bot-sub')).toMatchObject({ id: 'bot-sub', parentBotId: 'bot-lead', groupId: null })
    expect(db.listMessages('bot-lead')).toHaveLength(1)
    expect(db.listKnowledge('bot-lead')).toHaveLength(1)
    expect(db.listPinnedMessages('bot-lead')).toHaveLength(1)
    expect(db.listGroups()).toEqual([])
    expect(db.getBuiltinGroupCollapsed()).toEqual({ pinned: false, ungrouped: false })
    expect(() => db.verifyFtsIntegrity()).not.toThrow()

    // Replay-safe check: running v17 migration up() again on an already-migrated connection must succeed idempotently
    const check = openSqliteConnection(dbPath)
    try {
      configureSqliteConnection(check)
      expect(hasColumn(check, 'bots', 'group_id')).toBe(true)
      const m17 = BOTS_MIGRATIONS.find((m) => m.version === 17)!
      expect(() =>
        m17.up({
          db: check,
          fromVersion: 16,
          toVersion: 17,
          log: () => {},
        }),
      ).not.toThrow()
    } finally {
      check.close()
    }
  })

  it('enforces CRUD, case-insensitive uniqueness, atomic reorder permutation, collapse persistence, top-level assignment, delete-to-Ungrouped, and profile isolation', async () => {
    const dirA = await makeTempDir('opengit-bot-sections-a-')
    const dirB = await makeTempDir('opengit-bot-sections-b-')
    const dbPathA = path.join(dirA, 'bots.sqlite')
    const dbPathB = path.join(dirB, 'bots.sqlite')

    const dbA = openBotsDb(dbPathA)
    const dbB = openBotsDb(dbPathB)
    closeables.push(() => dbB.close())

    dbA.insertBot({
      id: 'bot-1',
      name: 'Bot One',
      parentBotId: null,
      createdAt: 1000,
      updatedAt: 1000,
      about: 'P1',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
      pinned: true,
    })
    dbA.insertBot({
      id: 'bot-child',
      name: 'Sub One',
      parentBotId: 'bot-1',
      createdAt: 2000,
      updatedAt: 2000,
      about: 'Child',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    // Default generated names
    const g1 = dbA.createGroup({ id: 'grp-1', now: 100 })
    expect(g1).toMatchObject({ id: 'grp-1', name: 'New section', position: 0, collapsed: false })
    const g2 = dbA.createGroup({ id: 'grp-2', now: 200 })
    expect(g2).toMatchObject({ id: 'grp-2', name: 'New section 2', position: 1, collapsed: false })

    // Case-insensitive unique names
    expect(() => dbA.createGroup({ id: 'grp-dup', name: '  NEW SECTION  ', now: 300 })).toThrow(/already exists/i)
    expect(() => dbA.createGroup({ id: 'grp-empty', name: '   ', now: 300 })).toThrow(/enter a name/i)
    expect(() => dbA.createGroup({ id: 'grp-long', name: 'x'.repeat(61), now: 300 })).toThrow(/60 characters/i)

    // Profile isolation: profile B can create same name independently
    const gB = dbB.createGroup({ id: 'grp-b1', name: 'New section', now: 100 })
    expect(gB.name).toBe('New section')
    expect(dbB.listGroups()).toHaveLength(1)

    // Rename validation & case-only self-rename
    expect(dbA.renameGroup('grp-1', 'Work', 400).name).toBe('Work')
    expect(dbA.renameGroup('grp-1', 'work', 450).name).toBe('work')
    expect(() => dbA.renameGroup('grp-2', 'WORK', 500)).toThrow(/already exists/i)
    expect(() => dbA.renameGroup('pinned', 'Renamed', 500)).toThrow(/built-in/i)
    expect(() => dbA.renameGroup('ungrouped', 'Renamed', 500)).toThrow(/built-in/i)

    // Reorder permutation & atomicity
    expect(() => dbA.reorderGroups(['grp-1'])).toThrow(/complete permutation/i)
    expect(() => dbA.reorderGroups(['grp-1', 'grp-1'])).toThrow(/duplicate/i)
    expect(() => dbA.reorderGroups(['grp-1', 'grp-missing'])).toThrow(/unknown/i)
    expect(() => dbA.reorderGroups(['grp-1', 'pinned'])).toThrow(/built-in/i)
    expect(dbA.listGroups().map((g) => [g.id, g.position])).toEqual([
      ['grp-1', 0],
      ['grp-2', 1],
    ])

    const reordered = dbA.reorderGroups(['grp-2', 'grp-1'], 600)
    expect(reordered.map((g) => [g.id, g.position])).toEqual([
      ['grp-2', 0],
      ['grp-1', 1],
    ])

    // Top-level-only assignment & sub-bot rejection
    expect(() => dbA.setBotGroup('bot-child', 'grp-1')).toThrow(/sub-bots cannot/i)
    expect(() => dbA.setBotGroup('bot-1', 'pinned')).toThrow(/built-in/i)
    expect(() => dbA.setBotGroup('bot-1', 'grp-nope')).toThrow(/no longer exists/i)

    // Assign pinned bot keeps pinned=true and updatedAt intact
    const assignedPinned = dbA.setBotGroup('bot-1', 'grp-1')
    expect(assignedPinned).toMatchObject({ id: 'bot-1', groupId: 'grp-1', pinned: true, updatedAt: 1000 })

    // Move with atomic unpin
    const movedUnpinned = dbA.setBotGroup('bot-1', 'grp-2', { unpin: true })
    expect(movedUnpinned).toMatchObject({ id: 'bot-1', groupId: 'grp-2', pinned: false, updatedAt: 1000 })

    // Collapse persistence for custom and built-in Pinned/Ungrouped across reopen
    dbA.setGroupCollapsed('grp-2', true, 700)
    dbA.setGroupCollapsed('pinned', true, 710)
    dbA.setGroupCollapsed('ungrouped', true, 720)
    dbA.close()

    const reopened = openBotsDb(dbPathA)
    closeables.push(() => reopened.close())
    expect(reopened.getGroup('grp-2')?.collapsed).toBe(true)
    expect(reopened.getBuiltinGroupCollapsed()).toEqual({ pinned: true, ungrouped: true })

    // Delete section moves bots to Ungrouped without deleting bots and re-densifies positions
    expect(() => reopened.deleteGroup('pinned')).toThrow(/built-in/i)
    const deleted = reopened.deleteGroup('grp-2')
    expect(deleted).toEqual({ deleted: true, ungroupedBotIds: ['bot-1'] })
    expect(reopened.getBot('bot-1')).toMatchObject({ id: 'bot-1', groupId: null })
    expect(reopened.listGroups().map((g) => [g.id, g.position])).toEqual([['grp-1', 0]])

    // Deleting a bot cleans up membership cleanly without touching section
    reopened.setBotGroup('bot-1', 'grp-1')
    expect(reopened.deleteBot('bot-1')).toBe(true)
    expect(reopened.getGroup('grp-1')).not.toBeNull()
  })
})

describe('Main Bots service (createBotsApi) section APIs, broadcasts, and degraded mode', () => {
  it('exposes groupId + groups + builtinGroupCollapsed on list and broadcasts bots:list on every mutation', async () => {
    const dir = await makeTempDir('opengit-bots-svc-sections-')
    const events: Array<AppEvents['bots:list']> = []
    const mgr = createBotsApi({
      dataDir: () => dir,
      backend: makeFakeBackend(),
      emitEvent: (name, payload) => {
        if (name === 'bots:list') events.push(payload as AppEvents['bots:list'])
      },
    })
    closeables.push(() => mgr.shutdown())

    const alpha = await mgr.api.create({ name: 'Alpha', about: 'One' })
    const child = await mgr.api.create({ name: 'Child', about: 'Sub', parentBotId: alpha.id })
    expect(alpha.groupId).toBeNull()
    expect(child.groupId).toBeNull()

    const work = await mgr.api.createGroup('Work')
    const ops = await mgr.api.createGroup('Ops')
    await mgr.api.renameGroup(ops.id, 'Operations')
    await mgr.api.reorderGroups([ops.id, work.id])
    await mgr.api.setGroupCollapsed(work.id, true)
    await mgr.api.setGroupCollapsed('pinned', true)
    await mgr.api.setGroupCollapsed('ungrouped', true)

    // Assign Alpha to Work, then pin Alpha -> stays in Work while pinned
    const inWork = await mgr.api.setBotGroup(alpha.id, work.id)
    expect(inWork.groupId).toBe(work.id)
    const pinnedAlpha = await mgr.api.setPinned(alpha.id, true)
    expect(pinnedAlpha).toMatchObject({ pinned: true, groupId: work.id })

    // Sub-bot rejected
    await expect(mgr.api.setBotGroup(child.id, work.id)).rejects.toThrow(/sub-bots cannot/i)

    // Drag out of Pinned onto Operations moves + unpins atomically
    const movedOut = await mgr.api.setBotGroup(alpha.id, ops.id, { unpin: true })
    expect(movedOut).toMatchObject({ pinned: false, groupId: ops.id })

    const list = await mgr.api.list()
    expect(list.groups.map((g) => [g.name, g.position, g.collapsed])).toEqual([
      ['Operations', 0, false],
      ['Work', 1, true],
    ])
    expect(list.builtinGroupCollapsed).toEqual({ pinned: true, ungrouped: true })
    expect(list.bots.find((b) => b.id === alpha.id)?.groupId).toBe(ops.id)

    // Delete Operations -> Alpha becomes Ungrouped, never deleted
    await mgr.api.deleteGroup(ops.id)
    const afterDelete = await mgr.api.list()
    expect(afterDelete.groups.map((g) => g.name)).toEqual(['Work'])
    expect(afterDelete.bots.find((b) => b.id === alpha.id)?.groupId).toBeNull()

    // Wait a tick for async broadcastList() microtasks
    await new Promise((r) => setTimeout(r, 20))
    expect(events.length).toBeGreaterThanOrEqual(5)
    const lastBroadcast = events.at(-1)!
    expect(lastBroadcast.groups?.map((g) => g.name)).toEqual(['Work'])
    expect(lastBroadcast.builtinGroupCollapsed).toEqual({ pinned: true, ungrouped: true })
  })

  it('blocks all section mutations when bots.sqlite is in degraded mode', async () => {
    const dir = await makeTempDir('opengit-bots-degraded-sections-')
    const dbPath = path.join(dir, 'bots.sqlite')
    const raw = openSqliteConnection(dbPath)
    raw.exec('CREATE TABLE future_table (id TEXT PRIMARY KEY); PRAGMA user_version = 999;')
    raw.close()

    const mgr = createBotsApi({
      dataDir: () => dir,
      backend: makeFakeBackend(),
    })
    closeables.push(() => mgr.shutdown())

    const list = await mgr.api.list()
    expect(list.degraded?.reason).toBe('newer-version')
    expect(list.groups).toEqual([])
    expect(list.builtinGroupCollapsed).toEqual({ pinned: false, ungrouped: false })

    await expect(mgr.api.createGroup('Work')).rejects.toThrow(/degraded mode/i)
    await expect(mgr.api.renameGroup('grp-1', 'Work')).rejects.toThrow(/degraded mode/i)
    await expect(mgr.api.deleteGroup('grp-1')).rejects.toThrow(/degraded mode/i)
    await expect(mgr.api.reorderGroups(['grp-1'])).rejects.toThrow(/degraded mode/i)
    await expect(mgr.api.setGroupCollapsed('ungrouped', true)).rejects.toThrow(/degraded mode/i)
    await expect(mgr.api.setBotGroup('bot-1', null)).rejects.toThrow(/degraded mode/i)
  })

  it('refreshes AGENTS.md on move, rename, and delete for affected top-level bots and all descendants, skips unchanged/non-section mutations, and isolates write failures', async () => {
    const dir = await makeTempDir('opengit-bots-section-agents-md-')
    const writtenPaths: string[] = []
    let failWriteForPath: ((filePath: string) => boolean) | null = null

    const writeAgentsMd = async (filePath: string, content: string): Promise<void> => {
      if (failWriteForPath?.(filePath)) {
        throw new Error(`Simulated write failure for ${filePath}`)
      }
      writtenPaths.push(filePath)
      const tmp = `${filePath}.tmp-${Date.now()}-${Math.random().toString(16).slice(2)}`
      await fs.writeFile(tmp, content, 'utf8')
      await fs.rename(tmp, filePath)
    }

    const mgr = createBotsApi({
      dataDir: () => dir,
      backend: makeFakeBackend(),
      writeAgentsMd,
    })
    closeables.push(() => mgr.shutdown())
    await mgr.ready

    const readAgents = (bot: BotSummary) => fs.readFile(path.join(bot.homeDir, 'AGENTS.md'), 'utf8')
    const botAgentsPath = (bot: BotSummary) => path.join(bot.homeDir, 'AGENTS.md')

    const alpha = await mgr.api.create({ name: 'Alpha', about: 'Top-level Alpha' })
    const alphaChild = await mgr.api.create({ name: 'Alpha Child', about: 'Child of Alpha', parentBotId: alpha.id })
    const alphaChildB = await mgr.api.create({
      name: 'Alpha Child B',
      about: 'Sibling child of Alpha',
      parentBotId: alpha.id,
    })
    const beta = await mgr.api.create({ name: 'Beta', about: 'Top-level Beta' })
    const gamma = await mgr.api.create({ name: 'Gamma', about: 'Ungrouped Gamma' })

    // Initially all bots are Ungrouped -> no section in frontmatter or intro
    for (const bot of [alpha, alphaChild, alphaChildB, beta, gamma]) {
      const md = await readAgents(bot)
      expect(md).not.toContain('\nsection:')
      expect(md).not.toContain('You belong to the')
      expect(parseBotAgentsMd(md).section).toBeUndefined()
    }

    // Create sections, reorder, collapse/expand, and pin/unpin must NOT rewrite AGENTS.md
    writtenPaths.length = 0
    const secEng = await mgr.api.createGroup('Release Engineering')
    const secOps = await mgr.api.createGroup('Operations')
    const secEmpty = await mgr.api.createGroup('Empty Section')
    await mgr.api.reorderGroups([secOps.id, secEng.id, secEmpty.id])
    await mgr.api.setGroupCollapsed(secEng.id, true)
    await mgr.api.setGroupCollapsed('pinned', true)
    await mgr.api.setGroupCollapsed('ungrouped', true)
    await mgr.api.setPinned(gamma.id, true)
    expect(writtenPaths).toEqual([])
    // Pinned ungrouped bot must never render "Pinned"
    const pinnedGammaMd = await readAgents(gamma)
    expect(pinnedGammaMd).not.toContain('Pinned')
    expect(pinnedGammaMd).not.toContain('\nsection:')
    await mgr.api.setPinned(gamma.id, false)
    expect(writtenPaths).toEqual([])

    // Move Alpha into Release Engineering -> refreshes Alpha + its direct sub-bots, not Beta or Gamma
    writtenPaths.length = 0
    await mgr.api.setBotGroup(alpha.id, secEng.id)
    expect(writtenPaths.sort()).toEqual(
      [botAgentsPath(alpha), botAgentsPath(alphaChild), botAgentsPath(alphaChildB)].sort(),
    )
    for (const bot of [alpha, alphaChild, alphaChildB]) {
      const md = await readAgents(bot)
      expect(parseBotAgentsMd(md).section).toBe('Release Engineering')
      expect(md).toContain('You belong to the "Release Engineering" section.')
    }
    expect(parseBotAgentsMd(await readAgents(alphaChild)).parentBotId).toBe(alpha.id)
    expect(parseBotAgentsMd(await readAgents(alphaChildB)).parentBotId).toBe(alpha.id)
    expect(parseBotAgentsMd(await readAgents(beta)).section).toBeUndefined()

    // Newly created sub-bot under a grouped parent immediately inherits the parent's section
    const alphaChild2 = await mgr.api.create({ name: 'Alpha Child 2', about: 'Second child', parentBotId: alpha.id })
    expect(parseBotAgentsMd(await readAgents(alphaChild2)).section).toBe('Release Engineering')

    // Pinning Alpha does NOT rewrite AGENTS.md and keeps its custom section (never "Pinned")
    writtenPaths.length = 0
    await mgr.api.setPinned(alpha.id, true)
    expect(writtenPaths).toEqual([])
    expect(parseBotAgentsMd(await readAgents(alpha)).section).toBe('Release Engineering')
    expect(await readAgents(alpha)).not.toContain('section: Pinned')

    // Dragging pinned Alpha onto the SAME section with unpin=true does NOT rewrite AGENTS.md
    writtenPaths.length = 0
    await mgr.api.setBotGroup(alpha.id, secEng.id, { unpin: true })
    expect(writtenPaths).toEqual([])

    // Move Beta into Release Engineering too, and keep Alpha pinned
    await mgr.api.setBotGroup(beta.id, secEng.id)
    await mgr.api.setPinned(alpha.id, true)

    // No-op exact same-name rename does NOT rewrite AGENTS.md
    writtenPaths.length = 0
    await mgr.api.renameGroup(secEng.id, '  Release Engineering  ')
    expect(writtenPaths).toEqual([])

    // Rename Release Engineering -> Core Platform refreshes Alpha (+ direct sub-bots) and Beta, NOT Gamma
    writtenPaths.length = 0
    await mgr.api.renameGroup(secEng.id, 'Core Platform')
    expect(writtenPaths.sort()).toEqual(
      [
        botAgentsPath(alpha),
        botAgentsPath(alphaChild),
        botAgentsPath(alphaChildB),
        botAgentsPath(alphaChild2),
        botAgentsPath(beta),
      ].sort(),
    )
    for (const bot of [alpha, alphaChild, alphaChildB, alphaChild2, beta]) {
      const md = await readAgents(bot)
      expect(parseBotAgentsMd(md).section).toBe('Core Platform')
      expect(md).toContain('You belong to the "Core Platform" section.')
      expect(md).not.toContain('Pinned')
    }
    expect(parseBotAgentsMd(await readAgents(gamma)).section).toBeUndefined()

    // Case-only rename refreshes affected bots
    writtenPaths.length = 0
    await mgr.api.renameGroup(secEng.id, 'core platform')
    expect(writtenPaths).toHaveLength(5)
    expect(parseBotAgentsMd(await readAgents(alpha)).section).toBe('core platform')

    // Move Beta to Operations -> only Beta refreshes
    writtenPaths.length = 0
    await mgr.api.setBotGroup(beta.id, secOps.id)
    expect(writtenPaths).toEqual([botAgentsPath(beta)])
    expect(parseBotAgentsMd(await readAgents(beta)).section).toBe('Operations')

    // Deleting an empty section does NOT rewrite any AGENTS.md
    writtenPaths.length = 0
    await mgr.api.deleteGroup(secEmpty.id)
    expect(writtenPaths).toEqual([])

    // Failure isolation on deleteGroup: failing write for Alpha leaves SQLite updated, Alpha's old file intact,
    // and still refreshes all sub-bots cleanly
    const alphaBeforeFailedDelete = await readAgents(alpha)
    writtenPaths.length = 0
    failWriteForPath = (filePath) => filePath === botAgentsPath(alpha)
    await expect(mgr.api.deleteGroup(secEng.id)).resolves.toBeUndefined()
    failWriteForPath = null

    // SQLite state reflects deletion (Alpha is now Ungrouped, section gone)
    const afterDeleteList = await mgr.api.list()
    expect(afterDeleteList.groups.map((g) => g.id)).toEqual([secOps.id])
    expect(afterDeleteList.bots.find((b) => b.id === alpha.id)?.groupId).toBeNull()
    // Alpha's file was left intact on write error, while all sub-bots were updated to omit section
    expect(await readAgents(alpha)).toBe(alphaBeforeFailedDelete)
    for (const desc of [alphaChild, alphaChildB, alphaChild2]) {
      const md = await readAgents(desc)
      expect(parseBotAgentsMd(md).section).toBeUndefined()
      expect(md).not.toContain('You belong to the')
    }
    // Beta (in Operations) remained untouched
    expect(parseBotAgentsMd(await readAgents(beta)).section).toBe('Operations')

    // Layout-ensure / open refreshes Alpha's stale AGENTS.md and content-diff skips unchanged bots
    writtenPaths.length = 0
    await mgr.api.open(alpha.id)
    expect(writtenPaths).toEqual([botAgentsPath(alpha)])
    expect(parseBotAgentsMd(await readAgents(alpha)).section).toBeUndefined()

    // Second refreshAll skips every already-up-to-date file
    writtenPaths.length = 0
    await mgr.refreshAgentsMd()
    expect(writtenPaths).toEqual([])

    // Startup refresh on a fresh manager picks up current section when AGENTS.md is stale
    await fs.writeFile(botAgentsPath(beta), 'stale content\n', 'utf8')
    const mgr2Writes: string[] = []
    const mgr2 = createBotsApi({
      dataDir: () => dir,
      backend: makeFakeBackend(),
      writeAgentsMd: async (filePath, content) => {
        mgr2Writes.push(filePath)
        await fs.writeFile(filePath, content, 'utf8')
      },
    })
    closeables.push(() => mgr2.shutdown())
    await mgr2.ready
    expect(mgr2Writes).toEqual([botAgentsPath(beta)])
    expect(parseBotAgentsMd(await readAgents(beta)).section).toBe('Operations')

    // Failure isolation on setBotGroup and renameGroup leaves SQLite state intact
    const gammaBeforeFailMove = await readAgents(gamma)
    failWriteForPath = (filePath) => filePath === botAgentsPath(gamma)
    await expect(mgr.api.setBotGroup(gamma.id, secOps.id)).resolves.toMatchObject({ id: gamma.id, groupId: secOps.id })
    expect((await mgr.api.list()).bots.find((b) => b.id === gamma.id)?.groupId).toBe(secOps.id)
    expect(await readAgents(gamma)).toBe(gammaBeforeFailMove)

    await expect(mgr.api.renameGroup(secOps.id, 'Site Reliability')).resolves.toMatchObject({
      id: secOps.id,
      name: 'Site Reliability',
    })
    failWriteForPath = null
    expect((await mgr.api.list()).groups.find((g) => g.id === secOps.id)?.name).toBe('Site Reliability')
    // Beta (sibling in same section) still refreshed despite Gamma's write failure
    expect(parseBotAgentsMd(await readAgents(beta)).section).toBe('Site Reliability')
    expect(await readAgents(gamma)).toBe(gammaBeforeFailMove)

    // Deleting a grouped root bot cascades deletion of its direct sub-bots (and their homes)
    await mgr.api.setBotGroup(alpha.id, secOps.id)
    expect(parseBotAgentsMd(await readAgents(alphaChild)).section).toBe('Site Reliability')
    expect(parseBotAgentsMd(await readAgents(alphaChildB)).section).toBe('Site Reliability')
    await mgr.api.delete(alpha.id)
    const remainingIds = (await mgr.api.list()).bots.map((b) => b.id)
    expect(remainingIds).not.toContain(alpha.id)
    expect(remainingIds).not.toContain(alphaChild.id)
    expect(remainingIds).not.toContain(alphaChildB.id)
  })
})

describe('Desktop BotListView renderer output', () => {
  it('renders flat list when no custom sections or pins exist, grouped sections when present, collapsed hiding with aggregated indicators, and disabled degraded state', async () => {
    vi.resetModules()
    // Ensure window.opengit exists for renderer client import in Node test environment
    const prevWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = {
      opengit: {
        invoke: vi.fn(),
        on: vi.fn(() => () => {}),
        log: vi.fn(),
        pathForFile: vi.fn(() => ''),
      },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    }
    try {
      const storeState = {
        loaded: true,
        error: null as string | null,
        degraded: null as { reason: 'corrupt'; message: string } | null,
        groups: [] as BotGroup[],
        builtinGroupCollapsed: { pinned: false, ungrouped: false },
        expandedParentIds: {} as Record<string, true>,
        teamLastViewedSeqById: {} as Record<string, number>,
        bots: [
          makeBotSummary({ id: 'bot-a', name: 'Alpha' }),
          makeBotSummary({ id: 'bot-b', name: 'Beta' }),
        ],
        openBot: vi.fn(),
        toggleParentExpanded: vi.fn(),
        setBotPinned: vi.fn(),
        createGroup: vi.fn(),
        renameGroup: vi.fn(),
        reorderGroups: vi.fn(),
        setGroupCollapsed: vi.fn(),
        setBotGroup: vi.fn(),
      }
      const mockUseBots = Object.assign(
        <T,>(selector: (s: typeof storeState) => T): T => selector(storeState),
        { getState: () => storeState },
      )
      vi.doMock('@renderer/state/botStore', () => ({ useBots: mockUseBots }))
      closeables.push(() => vi.doUnmock('@renderer/state/botStore'))

      const { BotListView } = await import('@renderer/components/bots/BotsPane')

      // 1. Flat headerless list (no sections, no pins)
      const flatHtml = renderToStaticMarkup(createElement(BotListView))
      expect(flatHtml).toContain('data-testid="bot-new-section"')
      expect(flatHtml).toContain('data-testid="bots-list"')
      expect(flatHtml).not.toContain('data-testid="bot-group"')
      expect(flatHtml).toContain('Alpha')
      expect(flatHtml).toContain('Beta')

      // 2. Grouped view: Pinned -> custom (one collapsed with sub-bot & unread/busy, one empty) -> Ungrouped (empty)
      Object.assign(storeState, {
        loaded: true,
        degraded: null,
        groups: [
          makeGroup({ id: 'grp-work', name: 'Work', position: 0, collapsed: true }),
          makeGroup({ id: 'grp-empty', name: 'Empty Section', position: 1, collapsed: false }),
        ],
        builtinGroupCollapsed: { pinned: false, ungrouped: false },
        bots: [
          makeBotSummary({ id: 'bot-pin', name: 'Pinned Bot', pinned: true, groupId: 'grp-work' }),
          makeBotSummary({ id: 'bot-work', name: 'Work Bot', groupId: 'grp-work', unread: 2, busy: true }),
          makeBotSummary({ id: 'bot-sub', name: 'Work Sub', parentBotId: 'bot-work', unread: 3 }),
        ],
      })
      const groupedHtml = renderToStaticMarkup(createElement(BotListView))
      expect(groupedHtml).toContain('data-builtin-group="pinned"')
      expect(groupedHtml).toContain('data-group-id="grp-work"')
      expect(groupedHtml).toContain('data-group-id="grp-empty"')
      expect(groupedHtml).toContain('data-builtin-group="ungrouped"')
      // Pinned row is visible; collapsed Work row is hidden while header keeps top-level count=1 and aggregates child unread (2+3=5) & busy
      expect(groupedHtml).toContain('Pinned Bot')
      expect(groupedHtml).not.toContain('Work Bot')
      expect(groupedHtml).not.toContain('Work Sub')
      expect(groupedHtml).toContain('aria-expanded="false"')
      expect(groupedHtml).toContain('data-bot-count="1"')
      expect(groupedHtml).toContain('data-testid="bot-group-unread"')
      expect(groupedHtml).toContain('5 unread')
      expect(groupedHtml).toContain('data-testid="bot-group-busy"')
      // Empty custom section + empty Ungrouped show empty placeholders
      expect(groupedHtml).toContain('Drop a bot here')
      expect(groupedHtml).toContain('No ungrouped bots')

      // 3. Expanded Work shows collapsed parent group by default (leading toggle + collapsed sub-bot activity without mutating parent unread=2)
      storeState.groups = [makeGroup({ id: 'grp-work', name: 'Work', position: 0, collapsed: false })]
      const collapsedParentHtml = renderToStaticMarkup(createElement(BotListView))
      expect(collapsedParentHtml).toContain('Work Bot')
      expect(collapsedParentHtml).toContain('data-testid="bot-parent-group"')
      expect(collapsedParentHtml).toContain('data-testid="bot-row-expand-toggle"')
      expect(collapsedParentHtml).toContain('aria-controls="og-bot-sublist-bot-work"')
      expect(collapsedParentHtml).toContain('data-testid="bot-row-subbot-activity"')
      expect(collapsedParentHtml).toContain('data-child-unread="3"')
      expect(collapsedParentHtml).toContain('data-unread="2"')
      expect(collapsedParentHtml).not.toContain('Work Sub')
      expect(collapsedParentHtml).not.toContain('data-sub-bot="true"')
      expect(collapsedParentHtml.match(/data-testid="bot-group-menu"/g)?.length).toBe(1)
      expect(collapsedParentHtml.match(/data-testid="bot-group-drag-handle"/g)?.length).toBe(1)

      // 4. Expanding the parent group reveals Work Sub as sibling of parent bot-row with Team member badge,
      // keeps existing class names / data-testids intact with zero inline styles, and hides collapsed-only sub-bot activity
      storeState.expandedParentIds = { 'bot-work': true }
      const expandedParentHtml = renderToStaticMarkup(createElement(BotListView))
      expect(expandedParentHtml).toContain('og-bots__parent-group--expanded')
      expect(expandedParentHtml).toContain('og-bots__list-item--sub-bot')
      expect(expandedParentHtml).toContain('data-testid="bot-sublist"')
      expect(expandedParentHtml).toContain('id="og-bot-sublist-bot-work"')
      expect(expandedParentHtml).toContain('Work Sub')
      expect(expandedParentHtml).toContain('Team member of Work Bot')
      expect(expandedParentHtml).toContain('data-sub-bot="true"')
      expect(expandedParentHtml).not.toContain('data-testid="bot-row-subbot-activity"')
      expect(expandedParentHtml).not.toContain('style="')

      // 5. Degraded mode disables bot-new-section
      Object.assign(storeState, {
        degraded: { reason: 'corrupt' as const, message: 'Corrupt DB' },
        bots: [],
        groups: [],
        expandedParentIds: {},
      })
      const degradedHtml = renderToStaticMarkup(createElement(BotListView))
      expect(degradedHtml).toContain('data-testid="bots-degraded-banner"')
      expect(degradedHtml).toMatch(/disabled=""[^>]*data-testid="bot-new-section"|data-testid="bot-new-section"[^>]*disabled=""/)
    } finally {
      ;(globalThis as { window?: unknown }).window = prevWindow
    }
  })
})
